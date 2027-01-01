import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { join } from 'node:path';
import readline from 'node:readline';
import { cleanEnv, dirs, findCodex, DATA, ROOT } from '../config.ts';
import { getSettings } from '../db.ts';
import { TreeTracker } from '../procs.ts';
import { classify } from './types.ts';
import type { AgentError, AgentProvider, Health, Turn, TurnRequest, TurnResult } from './types.ts';

/** The Project Manager only reads and reviews, so connectors and desktop control from the user's own setup stay off. */
const OFF = ['apps', 'browser_use', 'browser_use_external', 'computer_use', 'in_app_browser', 'plugins', 'image_generation', 'multi_agent', 'hooks', 'goals', 'memories'];

export class AppServer {
  child: ChildProcessWithoutNullStreams;
  tree: TreeTracker | null = null;
  seq = 0;
  pending = new Map<number, { ok: (v: any) => void; no: (e: Error) => void }>();
  onNotify: (method: string, params: any) => void = () => {};
  onClose: (why: string) => void = () => {};
  stderr = '';
  closed = false;
  constructor(bin: string, cwd: string) {
    this.child = spawn(bin, ['app-server', ...OFF.flatMap(f => ['--disable', f]), '-c', 'mcp_servers={}', '-c', 'web_search="disabled"'], {
      // Sign-in, configuration and state are all separate from any other Codex installation on this computer.
      cwd, env: { CODEX_HOME: dirs.codexHome, CODEX_SQLITE_HOME: dirs.codexState, ...cleanEnv() }, detached: true });
    if (this.child.pid) this.tree = new TreeTracker(this.child.pid);
    const end = (why: string) => {
      if (this.closed) return;
      this.closed = true;
      for (const p of this.pending.values()) p.no(new Error(why));
      this.pending.clear(); this.onClose(why);
    };
    this.child.on('error', e => end(e.message));
    this.child.on('exit', c => end(`Codex app-server exited (${c ?? 'signal'})`));
    this.child.stdin.on('error', () => {});
    this.child.stderr.on('data', b => { this.stderr = (this.stderr + b).slice(-4000); });
    readline.createInterface({ input: this.child.stdout }).on('line', line => {
      let m: any; try { m = JSON.parse(line); } catch { return; }
      if (m.id != null && m.method) {
        // Review-only: every request for more access is declined.
        const result = /commandExecution|fileChange/.test(m.method) ? { decision: 'decline' } : /Approval$/.test(m.method) ? { decision: 'denied' } : null;
        this.write(result ? { id: m.id, result } : { id: m.id, error: { code: -32601, message: 'Not available in review-only mode' } });
      } else if (m.id != null) {
        const p = this.pending.get(m.id); this.pending.delete(m.id);
        if (m.error) p?.no(new Error(m.error.message)); else p?.ok(m.result);
      } else this.onNotify(m.method, m.params);
    });
  }
  write(v: any) { if (!this.closed) this.child.stdin.write(JSON.stringify(v) + '\n'); }
  request(method: string, params: any = {}, timeoutMs = 60_000): Promise<any> {
    if (this.closed) return Promise.reject(new Error('Codex app-server is closed'));
    return new Promise((ok, no) => {
      const id = ++this.seq;
      const t = setTimeout(() => { this.pending.delete(id); no(new Error(`${method} timed out`)); }, timeoutMs);
      this.pending.set(id, { ok: v => { clearTimeout(t); ok(v); }, no: e => { clearTimeout(t); no(e); } });
      this.write({ id, method, params });
    });
  }
  async init() {
    await this.request('initialize', { clientInfo: { name: 'stava_studio', title: 'Stava Studio', version: '0.1.0' }, capabilities: { experimentalApi: true } });
    this.write({ method: 'initialized' });
  }
  async close() { return this.tree ? this.tree.kill() : { verified: true, survivors: [] }; }
}

function toError(e: any): AgentError {
  const info = e?.codexErrorInfo, message = String(e?.message ?? e);
  const kind = info === 'unauthorized' ? 'auth' : info === 'usageLimitExceeded' ? 'rate_limit'
    : info === 'serverOverloaded' || info === 'internalServerError' || /ConnectionFailed|StreamDisconnected|TooManyFailed/i.test(JSON.stringify(info ?? '')) ? 'network' : classify(message);
  return { kind, message };
}
/** Codex itself waits without limit for a lost connection. After this long the turn fails and the engine takes over. */
const OFFLINE_MS = Number(process.env.STUDIO_TEST && process.env.STUDIO_TEST_OFFLINE_MS) || 120_000;
const LOGIN = `"${join(ROOT, 'bin/studio')}" codex-login`;
const UNPAID = 'Codex is using an API key, which is billed per use. Turn on "Allow paid API usage" in Settings, or sign in with ChatGPT.';

export const codex: AgentProvider = {
  id: 'codex', label: 'OpenAI Codex',
  startTurn(req: TurnRequest): Turn {
    const bin = findCodex(getSettings().codexPath);
    let server: AppServer | null = null, threadId = '', turnId = '', text = '', model = req.model, stopping = false, offline: NodeJS.Timeout | null = null;
    const usage = { input: 0, cached: 0, output: 0, cost: null as number | null };
    let settle!: (r: TurnResult) => void;
    const ended = new Promise<TurnResult>(r => { settle = r; });
    const done = (status: TurnResult['status'], error?: AgentError) => settle({ status, text, error, usage, model });
    const main = (async (): Promise<TurnResult> => {
      if (!bin) return { status: 'failed', text, usage, model, error: { kind: 'missing', message: 'The Codex component was not found. Run bin/setup.' } };
      server = new AppServer(bin, req.cwd);
      if (server.child.pid) req.onPid(server.child.pid);
      server.onClose = why => done(stopping ? 'interrupted' : 'failed', stopping ? undefined : { kind: 'network', message: why });
      server.onNotify = (method, p) => {
        const retrying = method === 'error' && p.willRetry;
        if (retrying && !offline) {
          req.onEvent({ type: 'notice', text: `Codex lost its connection and is reconnecting: ${p.error.additionalDetails ?? p.error.message}` });
          offline = setTimeout(() => done('failed', { kind: 'network', message: `No connection to OpenAI for ${Math.round(OFFLINE_MS / 1000)} seconds.` }), OFFLINE_MS);
        }
        // Reconnect messages are not progress, so they must not hold off the idle timeout.
        if (/^(item|turn)\//.test(method)) { req.onEvent({ type: 'activity' }); if (offline) { clearTimeout(offline); offline = null; } }
        const it = p?.item;
        if (method === 'turn/started') turnId = p.turn.id;
        else if (method === 'item/agentMessage/delta') req.onEvent({ type: 'delta', itemId: p.itemId, text: p.delta });
        else if (method === 'item/completed' && it.type === 'agentMessage') { text = it.text; req.onEvent({ type: 'message', itemId: it.id, text: it.text }); }
        else if (/^item\/(started|completed)$/.test(method) && it.type === 'commandExecution')
          req.onEvent({ type: 'tool', itemId: it.id, name: 'Shell (read-only)', summary: it.command, output: it.aggregatedOutput?.slice(-4000), status: method === 'item/started' ? 'running' : it.exitCode === 0 ? 'done' : 'failed' });
        else if (method === 'item/completed' && it.type === 'contextCompaction') req.onEvent({ type: 'notice', text: 'Codex condensed its conversation history.' });
        else if (method === 'thread/tokenUsage/updated') {
          const u = p.tokenUsage.last; usage.input += u.inputTokens; usage.cached += u.cachedInputTokens; usage.output += u.outputTokens;
        } else if (method === 'turn/completed') done(p.turn.status === 'completed' ? 'completed' : p.turn.status === 'interrupted' ? 'interrupted' : 'failed', p.turn.error ? toError(p.turn.error) : undefined);
      };
      try {
        await server.init();
        if (!req.allowPaid && (await server.request('account/read', {})).account?.type === 'apiKey') { done('failed', { kind: 'billing', message: UNPAID }); return await ended; }
        const common = { cwd: req.cwd, sandbox: 'read-only', approvalPolicy: 'never', developerInstructions: req.instructions, ...(req.model ? { model: req.model } : {}) };
        const t = req.sessionId
          ? await server.request('thread/resume', { threadId: req.sessionId, ...common }).catch(e => { throw /not found|no rollout|invalid thread/i.test(e.message) ? Object.assign(e, { lost: true }) : e; })
          : await server.request('thread/start', common);
        threadId = t.thread.id; model = t.model ?? model; req.onSession(threadId);
        if (stopping) { done('interrupted'); return await ended; }
        const r = await server.request('turn/start', {
          threadId, effort: req.effort || null, outputSchema: req.schema ?? null, sandboxPolicy: { type: 'readOnly', networkAccess: false },
          input: [{ type: 'text', text: req.prompt, text_elements: [] }, ...req.attachments.filter(a => a.mime.startsWith('image/')).map(a => ({ type: 'localImage', path: a.path }))],
        });
        turnId ||= r.turn.id;
      } catch (e: any) { done(stopping ? 'interrupted' : 'failed', stopping ? undefined : e.lost ? { kind: 'session_lost', message: e.message } : toError(e)); }
      return await ended;
    })();
    const result = main.then(async r => { if (offline) clearTimeout(offline); await server?.close(); return r; });
    return {
      result,
      async interrupt() {
        stopping = true;
        if (server && threadId && turnId) {
          server.request('turn/interrupt', { threadId, turnId }, 5000).catch(() => {});
          const r = await Promise.race([ended, new Promise<null>(x => setTimeout(() => x(null), 6000))]);
          const k = await server.close();
          return { verified: k.verified, pids: k.survivors.map(p => p.pid), detail: r?.status === 'interrupted' ? 'Codex confirmed the interruption and its process has exited.' : 'Codex process was terminated and verified.' };
        }
        done('interrupted');
        const k = await server?.close() ?? { verified: true, survivors: [] };
        return { verified: k.verified, pids: k.survivors.map(p => p.pid), detail: 'Codex was stopped before its turn began.' };
      },
    };
  },
  async health(deep): Promise<Health> {
    const bin = findCodex(getSettings().codexPath), checkedAt = Date.now();
    if (!bin) return { ok: false, state: 'missing', detail: 'Codex is not installed. Run bin/setup.', checkedAt };
    if (deep) {
      const t = codex.startTurn({ cwd: DATA, prompt: 'Reply with the single word: ready', attachments: [], sessionId: null, instructions: 'Connection test. Do not use tools.', model: getSettings().pmModel, allowPaid: getSettings().allowPaid, effort: 'low', onEvent() {}, onPid() {}, onSession() {} });
      const timer = setTimeout(() => void t.interrupt(), 60_000);
      const r = await t.result; clearTimeout(timer);
      if (r.status === 'completed') return { ok: true, state: 'connected', detail: `Real response received from ${r.model}.`, checkedAt, verifiedByRequest: true };
      return { ok: false, state: r.error?.kind === 'auth' ? 'signed_out' : r.error?.kind === 'rate_limit' ? 'limited' : r.error?.kind === 'billing' ? 'billing_off' : 'error', detail: r.error?.message ?? 'No response within 60 seconds.', checkedAt, loginCommand: r.error?.kind === 'auth' ? LOGIN : undefined };
    }
    const s = new AppServer(bin, DATA);
    try {
      await s.init();
      const a = await s.request('account/read', {});
      if (!a.account) return { ok: false, state: 'signed_out', detail: 'Codex is not signed in.', checkedAt, loginCommand: LOGIN };
      if (a.account.type === 'apiKey') return getSettings().allowPaid ? { ok: true, state: 'connected', detail: 'API key saved, billed per use. Use Test to confirm with a real request.', checkedAt } : { ok: false, state: 'billing_off', detail: UNPAID, checkedAt };
      // account/read only shows a saved login. Reading the limits proves that the login still works.
      const l = await s.request('account/rateLimits/read', null, 20_000).catch(e => ({ error: e.message }));
      if (l.error) return { ok: false, state: classify(l.error) === 'auth' ? 'signed_out' : 'error', detail: classify(l.error) === 'auth' ? 'The saved ChatGPT sign-in has expired.' : l.error.slice(0, 300), checkedAt, loginCommand: LOGIN };
      const w = l.rateLimits?.primary;
      return { ok: true, state: 'connected', detail: `Signed in with ChatGPT${a.account.planType ? ` (${a.account.planType})` : ''}${w ? `, ${Math.round(w.usedPercent)}% of current limit used` : ''}`, checkedAt };
    } catch (e: any) { return { ok: false, state: 'error', detail: e.message, checkedAt }; }
    finally { await s.close(); }
  },
};
