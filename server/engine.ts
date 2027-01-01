import { spawn, execFile } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { addEvent, addUsage, approvals, attachments, dispatches, getSettings, inbox, listEvents, listUsage, memory, projects, publish, reports, sessions, tasks, testRuns, uid, updateEvent } from './db.ts';
import { dirs } from './config.ts';
import * as git from './git.ts';
import { decide } from './policy.ts';
import { identify, TreeTracker } from './procs.ts';
import { flutterWritePaths, parseCounts, runCommand } from './runner.ts';
import { contextFor, saveMemory } from './memory.ts';
import * as P from './prompts.ts';
import type { PmKind } from './prompts.ts';
import type { AgentError, AgentProvider, Interruption, TurnResult } from './agents/types.ts';
import type { Actor, Attachment, Phase, Session, SessionSettings, StudioEvent, Task, TestRun } from './types.ts';

type Halt = { to: 'paused' | 'stopped' | 'intervene' | 'timeout'; reason: string };
const ACTIVE = ['running', 'pausing', 'stopping'];
const clip = (s: string, n: number) => s.length > n ? s.slice(0, n) + '\n… (shortened)' : s;

/** Runs one assignment. A Runner exists only while work is being executed. */
class Runner {
  id: string;
  engine: Engine;
  halt: Halt | null = null;
  active: { interrupt(): Promise<Interruption> } | null = null;
  interruption: Promise<Interruption> | null = null;
  lastEvent = Date.now();
  toolWaits = 0;
  finished!: Promise<void>;
  wake: (() => void) | null = null;
  ticker: NodeJS.Timeout;
  constructor(engine: Engine, id: string) {
    this.engine = engine; this.id = id;
    let last = Date.now(), n = 0;
    this.ticker = setInterval(() => {
      const now = Date.now(), step = Math.min(now - last, 5000); last = now; // a sleeping Mac does not use up session time
      const s = this.s;
      if (this.toolWaits) { this.lastEvent = now; return; }
      s.activeMs += step;
      if (++n % 5 === 0) this.save(s); else sessions.get(this.id) && this.quiet(s);
      if (this.halt) return;
      if (s.activeMs >= s.limitMs) void this.stopWork({ to: 'stopped', reason: 'Session duration limit reached.' });
      else if (this.active && now - this.lastEvent > s.settings.idleTimeoutMin * 60_000) void this.stopWork({ to: 'timeout', reason: `No agent activity for ${s.settings.idleTimeoutMin} minutes.` });
    }, 1000);
  }
  cache: Session | null = null;
  get s(): Session { return this.cache ??= sessions.get(this.id)!; }
  quiet(s: Session) { this.cache = s; publish('clock', { id: s.id, activeMs: s.activeMs }); }
  save(patch: Partial<Session> = {}) { Object.assign(this.s, patch, { updatedAt: Date.now() }); sessions.save(this.s); }
  phase(phase: Phase, data: Partial<Session['phaseData']> = {}) { this.save({ phase, phaseData: { ...this.s.phaseData, interrupted: false, ...data } }); }
  log(text: string, data: any = {}, kind = 'status') { return addEvent(this.id, 'system', kind, text, data); }

  /** Requests a halt and interrupts the agent. Resolves only when the loop has ended. */
  async stopWork(h: Halt) {
    // A Stop always outranks a pause or an intervention that is still in progress.
    if (!this.halt || h.to === 'stopped') this.halt = h;
    this.wake?.();
    this.engine.cancelToolApprovals(this.id);
    if (h.to !== 'timeout') this.save({ status: h.to === 'stopped' ? 'stopping' : 'pausing', statusReason: h.reason });
    if (this.active) this.interruption = this.active.interrupt();
    await this.interruption;
    if (h.to !== 'timeout') await this.finished;
  }
  end(status: Session['status'], reason: string) {
    this.save({ status, statusReason: reason, activeAgent: null, completedAt: ['completed', 'stopped', 'failed'].includes(status) ? Date.now() : null });
    if (['awaiting_owner', 'blocked', 'completed', 'failed', 'uncertain'].includes(status)) this.engine.notify(this.s, reason);
  }

  async run() {
    try {
      for (;;) {
        if (this.halt) return this.settle();
        const s = this.s;
        // Owner instructions are handled at the first step boundary, before anything else is dispatched.
        if (s.phase !== 'plan' && s.phase !== 'update' && inbox.pending(s.id, 'pm').some(i => i.trigger)) { this.phase('update', { returnTo: s.phase, wasInterrupted: s.phaseData.interrupted }); continue; }
        if (s.phase === 'done') return this.end('completed', s.phaseData.openItems ? 'Finished with open items. See the report.' : 'Assignment completed.');
        if (s.exchanges >= s.limitExchanges) { await this.partialReport('Exchange limit reached.'); return this.end('stopped', `Exchange limit reached (${s.limitExchanges}).`); }
        if (s.costUsd >= s.limitCostUsd) { await this.partialReport('Cost limit reached.'); return this.end('stopped', `Estimated cost limit reached ($${s.limitCostUsd}).`); }
        if ((s.phase === 'verify' || s.phase === 'review') && inbox.pending(s.id, 'engineer').length) { this.phase('implement'); continue; }
        const next = await this.step(s);
        if (next === 'end') return;
      }
    } catch (e: any) {
      if (this.halt) return this.settle();
      console.error(e);
      this.log(`Studio error: ${e.message}`, {}, 'error');
      this.end('blocked', `Studio error: ${e.message}`);
    } finally { clearInterval(this.ticker); this.engine.runners.delete(this.id); this.engine.keepAwake(); }
  }
  async settle() {
    // Wait for verification before any Paused or Stopped status is recorded.
    const i = await this.interruption, h = this.halt!;
    if (i && !i.verified) {
      this.engine.orphans.set(this.id, i.pids ?? []);
      this.log(`Could not verify that every process stopped. Still running: ${i.pids?.join(', ')}.`, { pids: i.pids }, 'error');
      return this.end('uncertain', 'Execution state could not be verified.');
    }
    if (i) this.log(i.detail, { verified: true });
    if (h.to === 'stopped') { await this.partialReport(h.reason); return this.end('stopped', h.reason); }
    this.end('paused', h.reason);
  }
  async step(s: Session): Promise<'end' | void> {
    switch (s.phase) {
      case 'plan': return this.plan();
      case 'update': return this.update();
      case 'assign': return this.assign();
      case 'implement': return this.implement();
      case 'verify': return this.verify();
      case 'review': return this.review();
      case 'finalize': return this.finalize();
    }
  }
  ownerDocs(ids: string[]): { text: string; files: Attachment[] } {
    const files = ids.map(i => attachments.get(i)).filter(Boolean) as Attachment[];
    const text = files.filter(f => !f.mime.startsWith('image/')).map(f => `\n\nAttached document "${f.name}":\n"""\n${clip(readFileSync(f.path, 'utf8'), 40_000)}\n"""`).join('');
    return { text, files };
  }
  get project() { return projects.get(this.s.projectId)!; }
  current(): Task | undefined { return this.s.currentTaskId ? tasks.get(this.s.currentTaskId) : undefined; }
  setTasks(list: any[]) {
    const old = tasks.by(this.id);
    for (const t of old) if (t.status !== 'accepted' && t.status !== 'superseded') tasks.save({ ...t, status: 'superseded' });
    let seq = Math.max(0, ...old.map(t => t.seq));
    for (const t of list) tasks.save({ id: uid(), sessionId: this.id, seq: ++seq, title: t.title, description: t.description, acceptance: t.acceptance, testing: t.testing, status: 'pending', corrections: 0, commitSha: null });
    this.save({ currentTaskId: null });
  }
  /** Ends the loop and waits for the owner. Nothing executes while waiting. */
  ask(kind: 'plan' | 'stage' | 'decision', title: string, detail: string): 'end' {
    approvals.save({ id: uid(), sessionId: this.id, kind, title, detail, status: 'pending', note: '', createdAt: Date.now(), resolvedAt: null });
    addEvent(this.id, kind === 'decision' ? 'pm' : 'system', 'approval', `${title}\n\n${detail}`, {});
    this.end('awaiting_owner', title); return 'end';
  }

  /** One agent turn with live events, usage, retries and verified interruption. Returns null when the loop must re-check its state. */
  async turn(actor: 'pm' | 'engineer', o: { prompt: string; files: Attachment[]; kind?: PmKind }): Promise<{ r: TurnResult; json?: any } | 'end' | null> {
    const s = this.s, provider = this.engine.providers[actor], g = getSettings();
    this.save({ activeAgent: actor, exchanges: s.exchanges + 1, phaseData: { ...s.phaseData, interrupted: true } }); // stays true unless the turn is seen to finish
    const dispatch = dispatches.start(s.id, actor, s.phase);
    this.lastEvent = Date.now();
    const live = new Map<string, { raw: string; n: number }>(), toolEvents = new Map<string, StudioEvent>();
    const turnKey = dispatch;
    const flutter = existsSync(join(s.worktree, 'pubspec.yaml')) ? flutterWritePaths() : [];
    const turn = provider.startTurn({
      cwd: s.worktree, prompt: o.prompt, attachments: o.files,
      sessionId: actor === 'pm' ? s.pmThreadId : s.engineerSessionId,
      instructions: actor === 'pm' ? P.pmInstructions() : P.engineerInstructions(this.project),
      model: actor === 'pm' ? g.pmModel : g.engineerModel, effort: g.pmEffort, schema: o.kind && P.schemas[o.kind],
      maxBudgetUsd: actor === 'engineer' ? Math.max(0.05, s.limitCostUsd - s.costUsd) : undefined, allowPaid: g.allowPaid,
      writePaths: [...this.project.writePaths, ...flutter], allowedDomains: this.project.allowedDomains, previousCostTotal: s.engineerCostTotal,
      onPid: pid => void identify(pid).then(p => p && dispatches.pid(dispatch, pid, p.started)).catch(() => {}),
      onSession: id => this.save(actor === 'pm' ? { pmThreadId: id } : { engineerSessionId: id }),
      onEvent: e => {
        this.lastEvent = Date.now();
        if (e.type === 'delta') {
          const l = live.get(e.itemId) ?? { raw: '', n: 0 }; l.raw += e.text; live.set(e.itemId, l);
          const text = l.raw.trimStart().startsWith('{') && actor === 'pm' ? P.partialMessage(l.raw) : l.raw;
          publish('delta', { sessionId: s.id, actor, key: `${turnKey}:${e.itemId}`, text });
        } else if (e.type === 'message') {
          live.delete(e.itemId); publish('delta', { sessionId: s.id, actor, key: `${turnKey}:${e.itemId}`, text: '' });
          if (!(o.kind && e.text.trimStart().startsWith('{'))) addEvent(s.id, actor, 'message', e.text, { dispatch });
        } else if (e.type === 'tool') {
          const ev = toolEvents.get(e.itemId);
          if (!ev) toolEvents.set(e.itemId, addEvent(s.id, actor, 'tool', e.summary, { name: e.name, status: e.status, output: e.output ?? '' }));
          else { ev.data = { ...ev.data, status: e.status, output: e.output ?? ev.data.output }; updateEvent(ev); }
        } else if (e.type === 'notice') this.log(e.text);
      },
      policy: actor === 'engineer' ? (t, i) => decide(t, i, { worktree: s.worktree, readRoots: [...this.project.writePaths, ...flutter, '/private/tmp/claude'] }) : undefined,
      approve: async (tool, input, reason) => { this.toolWaits++; try { return await this.engine.askTool(this.id, tool, input, reason); } finally { this.toolWaits--; this.lastEvent = Date.now(); } },
    });
    this.active = turn;
    if (this.halt) this.interruption = turn.interrupt();
    const r = await turn.result;
    this.active = null;
    dispatches.end(dispatch, r.status);
    addUsage(s.id, actor, r.model, r.usage);
    this.save({ activeAgent: null, costUsd: this.s.costUsd + (r.usage.cost ?? 0), ...(actor === 'engineer' && r.costTotal != null ? { engineerCostTotal: r.costTotal } : {}) });
    if (this.halt && (this.halt as Halt).to !== 'timeout') return null;
    let json: any, error: AgentError | undefined = r.error;
    if (r.status === 'completed' && o.kind) try { json = JSON.parse(r.text); } catch { error = { kind: 'other', message: 'The Project Manager returned an unreadable response.' }; }
    if (this.halt) {
      if (!(await this.interruption)?.verified) return null; // settle() reports the uncertain state
      error = { kind: 'timeout', message: this.halt.reason }; this.halt = null; this.interruption = null;
    }
    if (r.status === 'completed' && !error) { this.save({ failures: 0, phaseData: { ...this.s.phaseData, interrupted: false } }); return { r, json }; }
    return this.fail(actor, error ?? { kind: 'other', message: 'The turn ended unexpectedly.' });
  }
  async fail(actor: Actor, e: AgentError): Promise<'end' | null> {
    const who = actor === 'pm' ? 'OpenAI Project Manager' : 'Claude', failures = this.s.failures + 1;
    this.save({ failures });
    this.log(`${who}: ${e.message}`, { errorKind: e.kind, resetsAt: e.resetsAt }, 'error');
    if (e.kind === 'auth' || e.kind === 'missing') { this.end('blocked', `${who} needs you to sign in. Open Settings for the steps, then press Resume.`); void this.engine.refreshHealth?.(); return 'end'; }
    if (e.kind === 'billing') { this.end('blocked', `${who}: ${e.message}`); return 'end'; }
    if (e.kind === 'rate_limit') { this.end('blocked', `${who}: ${e.message}${e.resetsAt ? ` Resets ${new Date(e.resetsAt * 1000).toLocaleString()}.` : ''} Press Resume when capacity is available.`); return 'end'; }
    if (e.kind === 'budget') { await this.partialReport(e.message); this.end('stopped', e.message); return 'end'; }
    if (e.kind === 'session_lost') {
      this.save(actor === 'pm' ? { pmThreadId: null } : { engineerSessionId: null, engineerCostTotal: 0 });
      this.log(`${who}'s saved conversation is no longer available. Continuing in a new one with a summary.`);
    }
    if (failures >= this.s.settings.maxFailures) { this.end('blocked', `${failures} consecutive failures. Last: ${e.message}`); return 'end'; }
    const wait = e.kind === 'network' ? Math.min(60_000, this.engine.backoffMs * 2 ** (failures - 1)) : 500;
    if (e.kind === 'network') this.log(`Retrying in ${Math.round(wait / 1000)} seconds (attempt ${failures + 1} of ${this.s.settings.maxFailures}).`);
    await new Promise<void>(r => { const t = setTimeout(r, wait); this.wake = () => { clearTimeout(t); r(); }; });
    this.wake = null;
    return null;
  }
  /** When a persistent conversation was lost, a compact recap replaces it instead of the full history. */
  recap(has: string | null) {
    if (has || !tasks.by(this.id).length) return '';
    return `CONTEXT RECAP (this continues earlier work)\nObjective: ${this.s.objective}\n${tasks.by(this.id).filter(t => t.status !== 'superseded').map(t => `- [${t.status}] ${t.title}`).join('\n')}\n\n`;
  }
  notes(list: any[]) { const known = new Set(memory.by(this.s.projectId).map(e => e.title.toLowerCase()));
    for (const n of list ?? []) if (!known.has(n.title.toLowerCase())) try { saveMemory({ projectId: this.s.projectId, category: n.category, title: n.title, content: n.content, status: 'suggestion', source: 'OpenAI Project Manager' }); } catch (e: any) { this.log(`A memory note was not saved: ${e.message}`); } }

  async plan() {
    const s = this.s, p = this.project;
    if (!s.worktree) {
      const slug = s.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'work';
      const w = await git.createWorktree(p.path, s.id, slug);
      this.save({ worktree: w.worktree, branch: w.branch, gitDir: w.gitDir, baseCommit: w.baseCommit });
      this.log(`Created isolated branch ${w.branch}. Your own checkout is untouched.${w.dirty ? ` It has ${w.dirty} uncommitted change(s), which are not included in this work.` : ''}`);
      if (p.setupCommand) {
        this.log(`Running project setup: ${p.setupCommand}`);
        const r = await this.command(p.setupCommand, true, 15);
        if (this.halt) return;
        if (r.outcome !== 'passed') this.log(`Setup did not succeed (${r.outcome}).`, { output: r.output.slice(-4000) }, 'error');
      }
    }
    const pending = inbox.pending(s.id, 'pm'), docs = this.ownerDocs(pending.flatMap(i => i.attachments)), owner = pending.filter(i => i.text !== s.objective).map(i => i.text);
    const info = await git.inspect(p.path);
    const t = await this.turn('pm', { kind: 'plan', files: docs.files, prompt: P.planPrompt({ project: p, objective: s.objective, mode: s.settings.mode, memory: contextFor(p.id, s.objective), owner, docs: docs.text, repo: `${p.description || p.name}. Started from branch ${info.branch}, commit ${s.baseCommit.slice(0, 8)} (${info.last}).` }) });
    if (t === 'end') return 'end'; if (!t) return;
    inbox.markDelivered(pending);
    addEvent(s.id, 'pm', 'plan', t.json.message, t.json);
    if (!t.json.tasks.length && !t.json.owner_question) { this.phase('done'); return; }
    this.setTasks(t.json.tasks);
    if (!p.testCommand && t.json.test_command) { projects.save({ ...p, testCommand: t.json.test_command }); this.log(`Test command set by the Project Manager: ${t.json.test_command}. You can change it in Projects.`); }
    this.phase('assign', { planApproved: false });
    if (t.json.owner_question && s.settings.mode !== 'autonomous') return this.ask('decision', 'The Project Manager needs a decision', t.json.owner_question);
    if (t.json.owner_question) this.log(`Open question, proceeding on the manager's assumption: ${t.json.owner_question}`);
    if (s.settings.mode === 'supervised' || s.settings.requirePlanApproval) return this.ask('plan', 'Approve the plan?', t.json.tasks.map((x: any, i: number) => `${i + 1}. ${x.title}`).join('\n'));
  }
  async pendingDiff(max: number) {
    const s = this.s, base = tasks.by(s.id).filter(t => t.commitSha).at(-1)?.commitSha ?? s.baseCommit;
    const c = await git.changes(s, base);
    return { base, files: c.files.map(f => `${f.path} (+${f.added} -${f.removed})`).join('\n'), diff: clip(c.diff, max), truncated: c.diff.length > max, list: c.files };
  }
  async update() {
    const s = this.s, { returnTo = 'assign', wasInterrupted = false } = s.phaseData, pending = inbox.pending(s.id, 'pm'), all = tasks.by(s.id), docs = this.ownerDocs(pending.flatMap(i => i.attachments));
    const d = await this.pendingDiff(30_000), cur = this.current();
    const t = await this.turn('pm', { kind: 'update', files: docs.files, prompt: this.recap(s.pmThreadId) + P.updatePrompt({
      owner: pending.filter(i => i.trigger).map(i => i.text), fyi: pending.filter(i => !i.trigger).map(i => i.text), docs: docs.text, done: all.filter(x => x.status === 'accepted').map(x => x.title),
      open: all.filter(x => !['accepted', 'superseded'].includes(x.status)), state: cur ? `"${cur.title}" is ${cur.status.replace('_', ' ')}.` : 'No subtask is in progress.', files: d.files, diff: d.diff, interrupted: wasInterrupted }) });
    if (t === 'end') return 'end'; if (!t) return;
    inbox.markDelivered(pending);
    const j = t.json;
    addEvent(s.id, 'pm', 'update', j.message, j);
    const open = all.some(x => !['accepted', 'superseded'].includes(x.status));
    if (j.decision === 'continue' && j.tasks.length) { this.setTasks(j.tasks); this.phase('assign', { brief: j.engineer_brief, noChange: 0, sameFailure: 0, feedback: '', approvedTask: '' }); }
    else if (j.decision === 'finish') { for (const x of all) if (!['accepted', 'superseded'].includes(x.status)) tasks.save({ ...x, status: 'superseded' }); this.phase('finalize'); }
    else if (j.decision === 'ask_owner') { this.phase(returnTo, { interrupted: wasInterrupted }); return this.ask('decision', 'The Project Manager needs a decision', j.owner_question || j.message); }
    else if (!open) this.phase(all.some(x => x.status === 'accepted') && !reports.by(s.id).length ? 'finalize' : 'done');
    else this.phase(returnTo, { interrupted: wasInterrupted }); // plan unchanged: continue exactly where it stopped
  }
  async assign() {
    const s = this.s, next = tasks.by(s.id).find(t => !['accepted', 'superseded'].includes(t.status));
    if (!next) { this.phase('finalize'); return; }
    if (s.settings.mode === 'supervised' && s.phaseData.approvedTask !== next.id) {
      const first = !tasks.by(s.id).some(t => t.status === 'accepted') && s.phaseData.planApproved;
      if (!first) { this.save({ currentTaskId: next.id }); return this.ask('stage', `Start "${next.title}"?`, next.description); }
    }
    this.save({ currentTaskId: next.id });
    this.phase('implement', { feedback: '', noChange: 0, sameFailure: 0, failureSig: '', interrupted: s.phaseData.interrupted });
  }
  async implement() {
    const s = this.s, t = this.current()!, d = s.phaseData, interrupted = !!d.interrupted;
    const items = inbox.pending(s.id, 'engineer'), docs = this.ownerDocs(items.flatMap(i => i.attachments)), owner = items.map(i => i.text);
    const open = tasks.by(s.id).filter(x => x.status !== 'superseded'), n = `${open.findIndex(x => x.id === t.id) + 1} of ${open.length}`;
    const issues = d.feedback ? JSON.parse(d.feedback) : null;
    const prompt = this.recap(s.engineerSessionId) + (issues ? P.correctionPrompt(t.title, t.corrections, s.settings.maxCorrections, issues.message, issues.issues, owner, docs.text, interrupted)
      : P.assignPrompt(t, n, d.brief ?? '', owner, docs.text, interrupted));
    const before = await git.snapshot(s);
    // The review message is already in the conversation, so only first assignments are shown again.
    if (!issues && !interrupted) addEvent(s.id, 'pm', 'assignment', `${d.brief ? d.brief + '\n\n' : ''}**${t.title}**\n\n${t.description}`, { taskId: t.id, acceptance: t.acceptance, testing: t.testing, n });
    tasks.save({ ...t, status: issues ? 'correcting' : 'in_progress' });
    const r = await this.turn('engineer', { prompt, files: docs.files });
    if (r === 'end') return 'end'; if (!r) return;
    inbox.markDelivered(items);
    const c = await this.pendingDiff(1);
    addEvent(s.id, 'system', 'files', `${c.list.length} file(s) changed in this subtask`, { files: c.list });
    const noChange = issues && (await git.snapshot(s)) === before ? (d.noChange ?? 0) + 1 : 0;
    tasks.save({ ...this.current()!, status: 'in_review' });
    this.phase('verify', { lastReport: r.r.text, noChange, brief: '' });
    if (noChange >= 2) { this.phase('assign'); return this.ask('decision', 'Work has stalled', `Claude has answered two corrections on "${t.title}" without changing any files. The agents may disagree. Reply with direction, or approve to let the manager revise the approach.`); }
  }
  async command(command: string, network: boolean, minutes: number) {
    const flutter = existsSync(join(this.s.worktree, 'pubspec.yaml')) ? flutterWritePaths() : [], id = dispatches.start(this.id, 'tests', this.s.phase);
    const c = runCommand({ command, cwd: this.s.worktree, writable: [...this.project.writePaths, ...flutter], network, timeoutMs: minutes * 60_000,
      onPid: pid => void identify(pid).then(p => p && dispatches.pid(id, pid, p.started)).catch(() => {}), onOutput: () => { this.lastEvent = Date.now(); } });
    this.active = { interrupt: async () => { const k = await c.interrupt(); return { verified: k.verified, pids: k.survivors.map(p => p.pid), detail: 'The running command was terminated and verified.' }; } };
    if (this.halt) this.interruption = this.active.interrupt();
    const r = await c.result; this.active = null; dispatches.end(id, r.outcome);
    if ((this.halt as Halt | null)?.to === 'timeout' && (await this.interruption)?.verified) { this.halt = null; this.interruption = null; r.outcome = 'timeout'; }
    return r;
  }
  async verify() {
    const s = this.s, command = this.project.testCommand;
    if (!command) { this.log('No test command is configured, so no independent tests were run.'); this.phase('review', { lastTestRun: '' }); return; }
    this.log(`Running independent tests: ${command}`);
    const startedAt = Date.now(), r = await this.command(command, false, 30);
    if (this.halt) return;
    const run: TestRun = testRuns.save({ id: uid(), sessionId: s.id, taskId: s.currentTaskId, command, startedAt, durationMs: r.durationMs, exitCode: r.exitCode, output: r.output.slice(-40_000), outcome: r.outcome, ...parseCounts(r.output) });
    addEvent(s.id, 'system', 'test', run.passed != null ? `${run.passed} passed, ${run.failed} failed` : `Tests ${r.outcome}`, { ...run, output: run.output.slice(-6000) });
    const sig = r.outcome === 'passed' ? '' : createHash('sha1').update(r.output.replace(/[\d.]+\s?m?s\b|0x\w+|\d\d:\d\d\S*/g, '')).digest('hex');
    const same = sig && sig === s.phaseData.failureSig ? (s.phaseData.sameFailure ?? 0) + 1 : 0;
    this.phase('review', { lastTestRun: run.id, failureSig: sig, sameFailure: same });
    if (same >= 2) { this.phase('assign', { sameFailure: 0 }); return this.ask('decision', 'The same test failure has occurred three times', `${command}\n\n${run.output.slice(-1200)}\n\nReply with direction, or approve to let the manager revise the approach.`); }
  }
  async review() {
    const s = this.s, t = this.current()!, d = await this.pendingDiff(60_000), fyi = inbox.pending(s.id, 'pm');
    const run = s.phaseData.lastTestRun ? testRuns.get(s.phaseData.lastTestRun) : undefined;
    const r = await this.turn('pm', { kind: 'review', files: [], prompt: this.recap(s.pmThreadId) + P.reviewPrompt({ task: t, report: s.phaseData.lastReport ?? '', files: d.files, diff: d.diff, truncated: d.truncated, base: d.base, test: P.testSummary(run), fyi: fyi.map(i => i.text),
      remaining: tasks.by(s.id).filter(x => x.status === 'pending').map(x => x.title) }) });
    if (r === 'end') return 'end'; if (!r) return;
    inbox.markDelivered(fyi);
    const j = r.json; this.notes(j.memory_notes);
    addEvent(s.id, 'pm', 'review', j.message, { ...j, taskTitle: t.title, testOutcome: run?.outcome ?? null });
    if (j.decision === 'accept') {
      const sha = s.settings.commitAccepted ? await git.commit(s, `${t.title}\n\nReviewed in Stava Studio, session ${s.id}.`) : null;
      if (sha) this.log(`Accepted work was committed locally as ${sha.slice(0, 8)} on ${s.branch}.`);
      tasks.save({ ...t, status: 'accepted', commitSha: sha }); this.save({ currentTaskId: null }); this.phase('assign', { feedback: '' }); return;
    }
    if (j.decision === 'revise_plan' && j.remaining_tasks.length) { this.setTasks(j.remaining_tasks); this.phase('assign', { feedback: '', brief: j.message }); return; }
    if (j.decision === 'ask_owner') { this.phase('assign'); return this.ask('decision', 'The Project Manager needs a decision', j.owner_question || j.message); }
    if (t.corrections >= s.settings.maxCorrections) {
      this.phase('assign');
      return this.ask('decision', `"${t.title}" still has problems after ${t.corrections} corrections`, `${j.issues.map((x: string) => `• ${x}`).join('\n')}\n\nReply with direction, or approve to let the manager revise the approach.`);
    }
    tasks.save({ ...t, corrections: t.corrections + 1 });
    this.phase('implement', { feedback: JSON.stringify({ message: j.message, issues: j.issues }) });
  }
  async finalize() {
    const s = this.s, c = await git.changes(s), all = tasks.by(s.id).filter(t => t.status !== 'superseded'), run = testRuns.by(s.id).at(-1);
    const r = await this.turn('pm', { kind: 'final', files: [], prompt: this.recap(s.pmThreadId) + P.finalPrompt({ objective: s.objective, tasks: all.map(t => `- [${t.status}] ${t.title}`).join('\n'), files: c.files.map(f => `${f.path} (+${f.added} -${f.removed})`).join('\n') || 'none', test: P.testSummary(run) }) });
    if (r === 'end') return 'end'; if (!r) return;
    const j = r.json, rounds = (s.phaseData.finalRounds ?? 0) + 1;
    if (!j.satisfied && j.further_tasks.length && rounds <= 2) {
      addEvent(s.id, 'pm', 'message', j.message, {}); this.setTasks(j.further_tasks); this.phase('assign', { finalRounds: rounds, feedback: '' }); return;
    }
    this.notes(j.memory_notes);
    addEvent(s.id, 'pm', 'final', j.message, j);
    await this.report(j, j.satisfied ? 'Completed' : 'Finished with open items');
    try { saveMemory({ projectId: s.projectId, category: 'Completed assignments', status: 'confirmed', title: s.title, content: `${j.summary}\nBranch: ${s.branch}`, source: `Session ${s.id}` }); } catch { /* contained a secret-like value */ }
    this.phase('done', { openItems: !j.satisfied });
  }
  async partialReport(reason: string) { await this.report(null, reason); }
  /** Facts come from the database and Git. The manager only contributes the narrative. */
  async report(j: any, outcome: string) {
    const s = this.s, c = await git.changes(s).catch(() => ({ files: [], diff: '' })), all = tasks.by(s.id).filter(t => t.status !== 'superseded'), runs = testRuns.by(s.id), use = listUsage(s.id);
    const sum = (a: string) => use.filter(u => u.agent === a).reduce((x, u) => ({ i: x.i + u.input, o: x.o + u.output }), { i: 0, o: 0 }), pm = sum('pm'), en = sum('engineer');
    const sec = (t: string, a: string[]) => a?.length ? `## ${t}\n\n${a.map(x => `- ${x}`).join('\n')}\n\n` : '';
    const md = `# ${s.title}\n\n**Outcome:** ${outcome}\n\n**Project:** ${this.project.name}  \n**Branch:** \`${s.branch || 'not created'}\`  \n**Worktree:** \`${s.worktree}\`  \n**Active time:** ${Math.round(s.activeMs / 60000)} min, ${s.exchanges} agent exchanges\n\n## Objective\n\n${s.objective}\n\n${j ? `## Summary\n\n${j.summary}\n\n` : ''}${j ? sec('Completed', j.completed) + sec('Incomplete', j.incomplete) : ''}## Subtasks\n\n${all.map(t => `- ${t.status === 'accepted' ? '[x]' : '[ ]'} ${t.title}${t.corrections ? ` (${t.corrections} correction round(s))` : ''}${t.commitSha ? ` \`${t.commitSha.slice(0, 8)}\`` : ''}`).join('\n') || '- none planned'}\n\n## Files changed\n\n${c.files.map(f => `- \`${f.path}\` +${f.added} -${f.removed}`).join('\n') || '- none'}\n\n## Independent test runs\n\n${runs.map(r => `- ${new Date(r.startedAt).toLocaleTimeString()} \`${r.command}\`: ${r.outcome}${r.passed != null ? `, ${r.passed} passed, ${r.failed} failed` : ''}`).join('\n') || '- none were run'}\n\n${j ? sec('Risks', j.risks) + sec('Recommendations', j.recommendations) : ''}## Usage\n\n- OpenAI: ${pm.i.toLocaleString()} input and ${pm.o.toLocaleString()} output tokens. Codex does not report a price\n- Claude: ${en.i.toLocaleString()} input and ${en.o.toLocaleString()} output tokens, estimated API cost $${s.costUsd.toFixed(2)}\n\nNothing was merged or pushed by the Studio. To review the work: \`git diff ${s.baseCommit.slice(0, 8)}...${s.branch}\`\n`;
    const id = `${s.id}-${reports.by(s.id).length + 1}`;
    reports.save({ id, sessionId: s.id, title: s.title, markdown: md, createdAt: Date.now() });
    writeFileSync(join(dirs.reports, `${id}.md`), md);
    addEvent(s.id, 'system', 'report', `Report ready: ${outcome}`, { reportId: id });
  }
}

export class Engine {
  providers: { pm: AgentProvider; engineer: AgentProvider };
  runners = new Map<string, Runner>();
  waits = new Map<string, (v: { ok: boolean; note: string }) => void>();
  backoffMs = 5000;
  awake: ChildProcess | null = null;
  refreshHealth?: () => void;
  constructor(providers: { pm: AgentProvider; engineer: AgentProvider }) { this.providers = providers; }

  create(projectId: string, objective: string, settings: Partial<SessionSettings> = {}, att: string[] = []): Session {
    if (!projects.get(projectId)) throw new Error('Choose a project first.');
    if (!objective.trim()) throw new Error('Describe the assignment.');
    const g = getSettings(), st = Object.fromEntries(['mode', 'durationMin', 'maxCorrections', 'maxExchanges', 'maxCostUsd', 'maxFailures', 'idleTimeoutMin', 'requirePlanApproval', 'commitAccepted'].map(k => [k, (settings as any)[k] ?? (g as any)[k]])) as unknown as SessionSettings;
    for (const k of ['durationMin', 'maxExchanges', 'maxCostUsd', 'maxFailures', 'idleTimeoutMin'] as const) if (!(st[k] > 0)) throw new Error(`${k} must be greater than zero.`);
    const now = Date.now(), title = objective.trim().split('\n')[0].slice(0, 80);
    const s = sessions.save({ id: uid(), projectId, title, objective: objective.trim(), status: 'paused', statusReason: '', phase: 'plan', phaseData: {}, currentTaskId: null, settings: st, activeMs: 0, limitMs: st.durationMin * 60_000, exchanges: 0, limitExchanges: st.maxExchanges, costUsd: 0, limitCostUsd: st.maxCostUsd, failures: 0,
      baseCommit: '', branch: '', worktree: '', gitDir: '', pmThreadId: null, engineerSessionId: null, engineerCostTotal: 0, activeAgent: null, createdAt: now, updatedAt: now, completedAt: null });
    addEvent(s.id, 'owner', 'assignment', s.objective, { attachments: att.map(a => attachments.get(a)).filter(Boolean) });
    inbox.add(s.id, 'pm', true, s.objective, att);
    this.start(s.id);
    return sessions.get(s.id)!;
  }
  start(id: string) {
    if (this.runners.has(id)) return; // one runner, and therefore one writer, per worktree
    const r = new Runner(this, id);
    this.runners.set(id, r);
    r.save({ status: 'running', statusReason: '', completedAt: null });
    r.finished = r.run();
    this.keepAwake();
  }
  get(id: string) { const s = sessions.get(id); if (!s) throw new Error('Session not found.'); return s; }

  async pause(id: string) {
    const r = this.runners.get(id);
    if (!r) { const s = this.get(id); if (s.status === 'awaiting_owner') return; throw new Error(`Nothing is running (${s.status.replace('_', ' ')}).`); }
    addEvent(id, 'owner', 'control', 'Pause requested', {});
    await r.stopWork({ to: 'paused', reason: 'Paused by you.' });
  }
  async stop(id: string) {
    const r = this.runners.get(id); this.get(id);
    addEvent(id, 'owner', 'control', 'Stop requested', {});
    this.closeApprovals(id, 'cancelled');
    await r?.stopWork({ to: 'stopped', reason: 'Stopped by you.' });
    const now = this.get(id); // a pause that was already finishing may have won the race
    if (['completed', 'stopped', 'failed'].includes(now.status)) return;
    if (now.status === 'uncertain') { if (r) return; throw new Error('Use "Terminate leftover processes" first.'); }
    sessions.save({ ...now, status: 'stopped', statusReason: 'Stopped by you.', completedAt: Date.now(), updatedAt: Date.now() });
  }
  resume(id: string) {
    const s = this.get(id);
    if (this.runners.has(id)) return;
    if (s.status === 'uncertain') throw new Error('Processes from the previous run may still be active. Terminate them first.');
    if (s.status === 'awaiting_owner' && approvals.by(id).some(a => a.status === 'pending')) throw new Error('Answer the pending decision to continue.');
    if (s.status === 'completed' && !inbox.pending(id, 'pm').length) throw new Error('This assignment is complete. Send a message to continue it.');
    const grow: Partial<Session> = {}; // pressing Resume after a limit authorizes one more allotment
    if (s.activeMs >= s.limitMs) grow.limitMs = s.activeMs + s.settings.durationMin * 60_000;
    if (s.exchanges >= s.limitExchanges) grow.limitExchanges = s.exchanges + s.settings.maxExchanges;
    if (s.costUsd >= s.limitCostUsd - 0.05) grow.limitCostUsd = s.costUsd + s.settings.maxCostUsd;
    sessions.save({ ...s, ...grow, failures: 0 });
    addEvent(id, 'owner', 'control', `Resume requested${Object.keys(grow).length ? '. The reached limit was extended by its original amount.' : ''}`, {});
    this.start(id);
  }
  /** target both: the manager revises the plan first, then Claude receives the same words with the revised assignment. */
  async message(id: string, target: 'pm' | 'engineer' | 'both', text: string, att: string[] = [], intervene = false) {
    const s = this.get(id);
    if (!text.trim() && !att.length) throw new Error('Write a message first.');
    const body = text.trim() || 'See the attached files.';
    const running = this.runners.get(id), wasLive = !!running && !running.halt;
    // Suspend dispatch before recording the instruction, so nothing new can start in between.
    const halting = intervene && running ? running.stopWork({ to: 'intervene', reason: 'Interrupted by your instruction.' }) : null;
    addEvent(id, 'owner', intervene ? 'intervention' : 'message', body, { target, attachments: att.map(a => attachments.get(a)).filter(Boolean) });
    if (target !== 'engineer' || intervene) inbox.add(id, 'pm', true, body, att);
    else inbox.add(id, 'pm', false, body);
    if (target !== 'pm') inbox.add(id, 'engineer', true, body, att);
    await halting;
    const now = this.get(id);
    if (this.runners.has(id)) return;
    if (now.status === 'awaiting_owner') { this.closeApprovals(id, 'cancelled', 'Answered by message'); this.toUpdate(id, now); return this.start(id); }
    if (now.status === 'completed' || (intervene && wasLive && now.status === 'paused')) {
      if (target === 'engineer' && now.status === 'completed') inbox.add(id, 'pm', true, `(Sent to Claude) ${body}`);
      if (now.activeMs >= now.limitMs) sessions.save({ ...now, limitMs: now.activeMs + now.settings.durationMin * 60_000 });
      this.toUpdate(id, this.get(id)); return this.start(id);
    }
    if (s.status !== 'running') addEvent(id, 'system', 'status', 'Your instruction is saved. It will be handled first when you press Resume.', {});
  }
  toUpdate(id: string, s: Session) { if (s.phase !== 'plan' && s.phase !== 'update') sessions.save({ ...s, phase: 'update', phaseData: { ...s.phaseData, returnTo: s.phase, wasInterrupted: s.phaseData.interrupted } }); }
  closeApprovals(id: string, status: 'cancelled' | 'expired', note = '') {
    for (const a of approvals.by(id)) if (a.status === 'pending') { approvals.save({ ...a, status, note, resolvedAt: Date.now() }); this.waits.get(a.id)?.({ ok: false, note: note || 'Cancelled' }); this.waits.delete(a.id); }
  }
  cancelToolApprovals(id: string) { this.closeApprovals(id, 'cancelled'); }
  askTool(id: string, tool: string, input: any, reason: string) {
    const a = approvals.save({ id: uid(), sessionId: id, kind: 'tool', title: reason, detail: tool === 'Bash' ? String(input.command) : `${tool}: ${JSON.stringify(input).slice(0, 2000)}`, status: 'pending', note: '', createdAt: Date.now(), resolvedAt: null });
    addEvent(id, 'system', 'approval', `Claude asks permission: ${reason}\n\n\`\`\`\n${a.detail}\n\`\`\``, { approvalId: a.id });
    this.notify(this.get(id), `Permission needed: ${reason}`);
    return new Promise<{ ok: boolean; note: string }>(r => this.waits.set(a.id, r));
  }
  resolve(approvalId: string, ok: boolean, note = '') {
    const a = approvals.get(approvalId);
    if (!a || a.status !== 'pending') throw new Error('This request was already resolved.');
    approvals.save({ ...a, status: ok ? 'approved' : 'rejected', note, resolvedAt: Date.now() });
    addEvent(a.sessionId, 'owner', 'control', `${ok ? 'Approved' : 'Rejected'}: ${a.title}${note ? `\n\n${note}` : ''}`, { approvalId });
    const w = this.waits.get(approvalId);
    if (w) { this.waits.delete(approvalId); w({ ok, note }); return; }
    if (a.kind === 'tool') return;
    const s = this.get(a.sessionId);
    if (a.kind === 'decision' || note) {
      inbox.add(s.id, 'pm', true, `Regarding "${a.title}" (${a.detail.slice(0, 600)}): ${ok ? 'APPROVED' : 'REJECTED'}. ${note || (ok ? 'Proceed with your recommendation.' : 'Do not proceed that way. Propose an alternative.')}`);
      if (a.kind !== 'decision' && ok) sessions.save({ ...s, phaseData: { ...s.phaseData, planApproved: true } });
      this.toUpdate(s.id, this.get(s.id)); return this.start(s.id);
    }
    if (!ok) { sessions.save({ ...s, status: 'paused', statusReason: `You rejected: ${a.title}. Send a message to change direction, then press Resume.` }); return; }
    sessions.save({ ...s, phaseData: { ...s.phaseData, planApproved: true, ...(a.kind === 'stage' ? { approvedTask: s.currentTaskId! } : {}) } });
    this.start(s.id);
  }
  stopAll() { return Promise.allSettled(sessions.all().filter(s => !['completed', 'stopped', 'failed', 'uncertain'].includes(s.status)).map(s => this.stop(s.id))); }

  /** After a restart nothing resumes by itself. Anything that was running is marked and waits for the owner. */
  async recover() {
    const left = new Map<string, number[]>();
    for (const d of dispatches.open()) {
      const p = d.pid ? await identify(d.pid) : undefined;
      if (p && p.started === d.pid_started) left.set(d.session_id, [...(left.get(d.session_id) ?? []), d.pid]);
      dispatches.end(d.id, 'abandoned');
    }
    for (const s of sessions.all()) {
      for (const a of approvals.by(s.id)) if (a.status === 'pending' && a.kind === 'tool') approvals.save({ ...a, status: 'expired', resolvedAt: Date.now() });
      if (!ACTIVE.includes(s.status)) continue;
      const pids = left.get(s.id);
      const reason = pids ? `The Studio closed while work was running, and processes are still active (${pids.join(', ')}).` : 'The Studio closed while work was running. Review the changes, then press Resume.';
      sessions.save({ ...s, status: pids ? 'uncertain' : 'needs_recovery', statusReason: reason, activeAgent: null, phaseData: { ...s.phaseData, interrupted: true } });
      addEvent(s.id, 'system', 'error', reason, { pids });
      if (pids) this.orphans.set(s.id, pids);
    }
  }
  orphans = new Map<string, number[]>();
  async terminateLeftovers(id: string) {
    const s = this.get(id), pids = this.orphans.get(id) ?? (listEvents(id).filter(e => e.kind === 'error' && e.data.pids).at(-1)?.data.pids as number[] ?? []);
    for (const pid of pids) { const k = await new TreeTracker(pid).kill(); if (!k.verified) throw new Error(`Process ${pid} could not be terminated.`); }
    this.orphans.delete(id);
    sessions.save({ ...s, status: 'needs_recovery', statusReason: 'Leftover processes were terminated. Review the changes, then press Resume.' });
    addEvent(id, 'system', 'status', 'Leftover processes were terminated and verified.', {});
  }
  async shutdown() { await Promise.allSettled([...this.runners.values()].map(r => r.stopWork({ to: 'paused', reason: 'Paused because the Studio was closed.' }))); this.awake?.kill(); }
  keepAwake() {
    const want = this.runners.size > 0 && getSettings().keepAwake && process.platform === 'darwin';
    if (want && !this.awake) { this.awake = spawn('/usr/bin/caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' }); this.awake.on('exit', () => { this.awake = null; }); }
    else if (!want && this.awake) { this.awake.kill(); this.awake = null; }
  }
  notify(s: Session, text: string) {
    publish('notify', { sessionId: s.id, title: s.title, text });
    if (getSettings().notifications && process.platform === 'darwin' && !process.env.STUDIO_TEST)
      execFile('/usr/bin/osascript', ['-e', 'on run a', '-e', 'display notification (item 1 of a) with title "Stava Studio" subtitle (item 2 of a)', '-e', 'end run', text.slice(0, 200), s.title.slice(0, 80)], () => {});
  }
}
