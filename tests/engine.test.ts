import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
process.env.STUDIO_HOME = mkdtempSync(join(tmpdir(), 'studio-')); process.env.STUDIO_TEST = '1';
const { Engine } = await import('../server/engine.ts'), D = await import('../server/db.ts'), { mock } = await import('../server/agents/mock.ts');
const { decide } = await import('../server/policy.ts'), { runCommand, parseCounts } = await import('../server/runner.ts'), M = await import('../server/memory.ts'), { partialMessage } = await import('../server/prompts.ts'), { identify } = await import('../server/procs.ts');
type Script = import('../server/agents/mock.ts').Script;

const T = (title: string) => ({ title, description: `Do ${title}`, acceptance: ['works'], testing: '' });
const plan = (...t: string[]) => ({ message: 'Plan', assessment: '', tasks: t.map(T), test_command: '', assumptions: [], risks: [], owner_question: '' });
const rev = (decision: string, issues: string[] = []) => ({ message: decision, decision, evidence: [], issues, risks: [], remaining_tasks: [], owner_question: '', memory_notes: [] });
const upd = (decision: string, ...t: string[]) => ({ message: 'Understood', assessment: '', decision, tasks: t.map(T), engineer_brief: 'Revised', owner_question: '' });
const fin = { message: 'Done', satisfied: true, further_tasks: [], summary: 'S', completed: [], incomplete: [], risks: [], recommendations: [], memory_notes: [] };
const kind = (r: any) => r.schema.properties.satisfied ? 'final' : r.schema.properties.engineer_brief ? 'update' : r.schema.properties.evidence ? 'review' : 'plan';
const pm = (h: Record<string, (n: number, r: any) => any>): Script => { const n: any = {}; return async r => { const k = kind(r); n[k] = (n[k] ?? 0) + 1; const v = (h[k] ?? (() => fin))(n[k], r); if (v instanceof Error) throw v; return v.fail ? { status: 'failed', error: v.fail } : { json: v }; }; };
let edits = 0;
const writes: Script = async r => { writeFileSync(join(r.cwd, 'a.txt'), `edit ${++edits}`); return { text: 'Report: changed a.txt' }; };
const hang: Script = () => new Promise(() => {});
function repo(testCommand = '') {
  const path = mkdtempSync(join(tmpdir(), 'repo-')); writeFileSync(join(path, 'a.txt'), 'start');
  for (const a of [['init', '-q', '-b', 'main'], ['add', '.'], ['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-qm', 'init'], ['config', 'user.name', 'T'], ['config', 'user.email', 't@example.com']]) execFileSync('git', a, { cwd: path });
  return D.projects.save({ id: D.uid(), name: 'demo', path, description: '', testCommand, setupCommand: '', writePaths: [], allowedDomains: [], createdAt: Date.now() });
}
async function until(f: () => any, ms = 15000) { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) throw new Error('Timed out waiting for: ' + f); await new Promise(r => setTimeout(r, 15)); } }
const status = (id: string) => D.sessions.get(id)!.status;
const setup = (p: Script, e: Script, o: any = {}, cmd = '') => { const P = mock('pm', p), E = mock('engineer', e), g = new Engine({ pm: P, engineer: E }); g.backoffMs = 10; const pr = repo(cmd), s = g.create(pr.id, 'Build it', o); return { g, P, E, id: s.id, pr }; };
before(() => D.saveSettings({ keepAwake: false }));

test('full loop: plan, assign, correction, accept, commit, report', async () => {
  const x = setup(pm({ plan: () => plan('one', 'two'), review: n => n === 1 ? rev('request_changes', ['missing case']) : rev('accept') }), writes);
  await until(() => status(x.id) === 'completed');
  const t = D.tasks.by(x.id);
  assert.deepEqual(t.map(i => [i.status, i.corrections]), [['accepted', 1], ['accepted', 0]]);
  assert.ok(t[0].commitSha); assert.match(x.E.calls[1].prompt, /missing case/); assert.match(x.P.calls[1].prompt, /\+edit/);
  assert.equal(x.E.calls[1].sessionId, 'mock-engineer'); assert.equal(D.reports.by(x.id).length, 1);
  assert.equal(readFileSync(join(x.pr.path, 'a.txt'), 'utf8'), 'start', 'the owner checkout is untouched');
});
test('pause is verified, dispatches nothing, and resume continues the same step', async () => {
  let first = true; const x = setup(pm({ plan: () => plan('one'), review: () => rev('accept') }), (r, n, s) => first ? (first = false, hang(r, n, s)) : writes(r, n, s));
  await until(() => x.E.calls.length === 1); await x.g.pause(x.id);
  assert.equal(status(x.id), 'paused'); await new Promise(r => setTimeout(r, 150)); assert.equal(x.E.calls.length, 1);
  x.g.resume(x.id); await until(() => status(x.id) === 'completed'); assert.match(x.E.calls[1].prompt, /interrupted/);
});
test('intervention interrupts, goes to the manager first, then revised work reaches Claude', async () => {
  const x = setup(pm({ plan: () => plan('scanner'), update: () => upd('continue', 'draggable scanner'), review: () => rev('accept') }), (r, n, s) => n === 1 ? hang(r, n, s) : writes(r, n, s));
  await until(() => x.E.calls.length === 1);
  await x.g.message(x.id, 'pm', 'Stop. Make the button draggable.', [], true);
  await until(() => status(x.id) === 'completed');
  assert.match(x.P.calls[1].prompt, /Make the button draggable/); assert.match(x.E.calls[1].prompt, /draggable scanner/);
  assert.deepEqual(D.tasks.by(x.id).map(t => t.status), ['superseded', 'accepted']);
});
test('stop prevents dispatch, and later messages do not restart work', async () => {
  const x = setup(pm({ plan: () => plan('one') }), hang);
  await until(() => x.E.calls.length === 1); await x.g.stop(x.id); assert.equal(status(x.id), 'stopped');
  await x.g.message(x.id, 'both', 'hello'); await new Promise(r => setTimeout(r, 150));
  assert.equal(status(x.id), 'stopped'); assert.equal(x.E.calls.length + x.P.calls.length, 2);
});
test('stop during a pause still ends stopped', async () => {
  const x = setup(pm({ plan: () => plan('one') }), hang); await until(() => x.E.calls.length === 1);
  await Promise.all([x.g.pause(x.id), x.g.stop(x.id)]); assert.equal(status(x.id), 'stopped');
});
test('a question leaves the plan unchanged and work continues', async () => {
  const x = setup(pm({ plan: () => plan('one'), update: () => upd('answer_only'), review: () => rev('accept') }), (r, n, s) => n === 1 ? hang(r, n, s) : writes(r, n, s));
  await until(() => x.E.calls.length === 1); await x.g.message(x.id, 'pm', 'How is it going?', [], true);
  await until(() => status(x.id) === 'completed'); assert.deepEqual(D.tasks.by(x.id).map(t => t.status), ['accepted']);
});
test('corrections are limited and then escalated', async () => {
  const x = setup(pm({ plan: () => plan('one'), review: () => rev('request_changes', ['still wrong']) }), writes, { maxCorrections: 2 });
  await until(() => status(x.id) === 'awaiting_owner'); assert.equal(x.E.calls.length, 3);
});
test('corrections without any change are detected as a stall', async () => {
  const x = setup(pm({ plan: () => plan('one'), review: () => rev('request_changes', ['x']) }), async () => ({ text: 'I disagree' }), { maxCorrections: 9 });
  await until(() => status(x.id) === 'awaiting_owner'); assert.match(D.sessions.get(x.id)!.statusReason, /stalled/);
});
test('a failing test is reported to the manager; an identical failure three times escalates', async () => {
  const x = setup(pm({ plan: () => plan('one'), review: () => rev('request_changes', ['x']) }), writes, { maxCorrections: 9 }, 'echo broken; exit 1');
  await until(() => status(x.id) === 'awaiting_owner'); assert.match(x.P.calls[1].prompt, /Outcome: failed, exit code 1/);
  assert.equal(D.testRuns.by(x.id).length, 3); assert.match(D.sessions.get(x.id)!.statusReason, /same test failure/);
});
test('missing authentication blocks without retrying; resume recovers', async () => {
  let ok = false; const x = setup(pm({ plan: () => ok ? plan('one') : { fail: { kind: 'auth', message: 'signed out' } }, review: () => rev('accept') }), writes);
  await until(() => status(x.id) === 'blocked'); assert.equal(x.P.calls.length, 1); ok = true; x.g.resume(x.id); await until(() => status(x.id) === 'completed');
});
test('network failures retry, then block', async () => {
  const x = setup(pm({ plan: n => n < 3 ? { fail: { kind: 'network', message: 'offline' } } : plan('one'), review: () => rev('accept') }), writes); await until(() => status(x.id) === 'completed');
  const y = setup(pm({ plan: () => ({ fail: { kind: 'network', message: 'offline' } }) }), writes); await until(() => status(y.id) === 'blocked'); assert.equal(y.P.calls.length, 3);
});
test('silent agents time out', async () => {
  const x = setup(hang, writes, { idleTimeoutMin: 0.01, maxFailures: 1 }); await until(() => status(x.id) === 'blocked'); assert.match(D.sessions.get(x.id)!.statusReason, /No agent activity/);
});
test('duration, exchange and cost limits stop the session with a report', async () => {
  for (const o of [{ durationMin: 0.02 }, { maxExchanges: 1 }, { maxCostUsd: 0.005 }]) {
    const x = setup(pm({ plan: () => plan('one'), review: () => rev('accept') }), 'durationMin' in o ? hang : writes, o);
    await until(() => status(x.id) === 'stopped'); assert.match(D.sessions.get(x.id)!.statusReason, /limit/); assert.equal(D.reports.by(x.id).length, 1);
  }
});
test('gated tools wait for the owner; rejection reaches Claude', async () => {
  let got: any; const x = setup(pm({ plan: () => plan('one'), review: () => rev('accept') }), async (r, n, s) => { assert.equal(r.policy!('Bash', { command: 'git push' }).action, 'ask'); got = await r.approve!('Bash', { command: 'git push' }, 'Push'); return writes(r, n, s); });
  const open = () => D.approvals.by(x.id).find(a => a.status === 'pending');
  await until(open); x.g.resolve(open()!.id, false, 'not now'); await until(() => status(x.id) === 'completed'); assert.deepEqual(got, { ok: false, note: 'not now' });
});
test('supervised mode asks for the plan and each later stage', async () => {
  const x = setup(pm({ plan: () => plan('one', 'two'), review: () => rev('accept') }), writes, { mode: 'supervised' });
  for (const k of ['plan', 'stage']) { await until(() => status(x.id) === 'awaiting_owner'); const a = D.approvals.by(x.id).find(i => i.status === 'pending')!; assert.equal(a.kind, k); x.g.resolve(a.id, true); }
  await until(() => status(x.id) === 'completed');
});
test('restart never resumes by itself and detects leftover processes', async () => {
  const x = setup(pm({ plan: () => plan('one'), review: () => rev('accept') }), (r, n, s) => n === 1 ? hang(r, n, s) : writes(r, n, s)); await until(() => x.E.calls.length === 1);
  const child = spawn('/bin/sleep', ['60']); const d = D.dispatches.open().find(i => i.session_id === x.id)!; await until(() => child.pid); D.dispatches.pid(d.id, child.pid!, (await identify(child.pid!))!.started);
  clearInterval(x.g.runners.get(x.id)!.ticker);
  const g2 = new Engine(x.g.providers); await g2.recover(); assert.equal(status(x.id), 'uncertain'); assert.throws(() => g2.resume(x.id));
  await g2.terminateLeftovers(x.id); assert.equal(status(x.id), 'needs_recovery'); assert.equal(await identify(child.pid!), undefined);
  assert.equal(x.E.calls.length, 1); assert.ok(D.listEvents(x.id).length > 3);
  g2.resume(x.id); await until(() => status(x.id) === 'completed');
});
test('policy', () => {
  const ctx = { worktree: process.env.STUDIO_HOME!, readRoots: [] }, d = (t: string, i: any) => decide(t, i, ctx).action, b = (command: string) => d('Bash', { command });
  for (const c of ['git push origin x', 'cd a && git push --force', 'firebase deploy', 'npm publish', 'gh pr create', 'rm -rf lib', 'git merge main', 'rm -rf build/../..']) assert.equal(b(c), 'ask', c);
  for (const c of ['npm test', 'git diff', 'rm -rf build', 'flutter test']) assert.equal(b(c), 'allow', c);
  for (const c of ['sudo ls', 'git commit -m x', 'git reset --hard']) assert.equal(b(c), 'deny', c);
  assert.equal(d('Bash', { command: 'ls', dangerouslyDisableSandbox: true }), 'ask'); assert.equal(d('Write', { file_path: 'x.ts' }), 'allow'); assert.equal(d('Write', { file_path: '/etc/x' }), 'deny'); assert.equal(d('Write', { file_path: '../x' }), 'deny');
  assert.equal(d('Read', { file_path: '.env' }), 'deny'); assert.equal(d('Read', { file_path: '~/.ssh/id_rsa' }), 'deny'); assert.equal(d('WebFetch', {}), 'ask');
});
test('sandbox: outside writes, secrets and network are blocked; timeouts leave no processes', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'sb-')), go = (command: string, timeoutMs = 8000) => runCommand({ command, cwd, writable: [], network: false, timeoutMs }).result;
  const target = join(process.env.HOME!, `.studio-sandbox-${process.pid}`); await go(`echo x > "${target}"; echo y > in.txt`); assert.ok(!existsSync(target)); assert.ok(existsSync(join(cwd, 'in.txt')));
  assert.equal((await go('curl -sm 3 https://example.com')).outcome, 'failed'); const t = await go('sleep 987 & sleep 987', 700); assert.equal(t.outcome, 'timeout');
  assert.equal(execFileSync('/bin/sh', ['-c', 'pgrep -f "^sleep 98[7]" || true']).toString(), '');
});
test('memory: secrets refused, retrieval ranked, unconfirmed entries labelled', () => {
  assert.throws(() => M.saveMemory({ projectId: 'p', title: 'k', content: 'api_key = abcd1234efgh5678' }));
  M.saveMemory({ projectId: 'p', title: 'Offline checkout', content: 'Sales must work without a connection.', category: 'Business requirements', status: 'confirmed' }); M.saveMemory({ projectId: 'p', title: 'Barcode', content: 'Scanner idea' });
  assert.match(M.search('p', 'barcode scanner')[0].title, /Barcode/); const c = M.contextFor('p', 'barcode'); assert.match(c, /CONFIRMED\] Business/); assert.match(c, /AI SUGGESTION, not confirmed\] Reference: Barcode/);
  assert.equal(M.importDocument('p', 'x.md', '# One\ntext\n## Two\nmore', 'assumption').saved, 2);
});
test('parsers', () => {
  assert.deepEqual(parseCounts('ℹ pass 5\nℹ fail 1'), { passed: 5, failed: 1 }); assert.deepEqual(parseCounts('00:03 +12 -2: Some tests failed.'), { passed: 12, failed: 2 }); assert.deepEqual(parseCounts('ok'), { passed: null, failed: null });
  assert.equal(partialMessage('{"message":"Hi \\"there\\"\\nne'), 'Hi "there"\nne'); assert.equal(partialMessage('{"mess'), '');
});
test('private locations added in Settings are blocked for tools and test commands', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'private-')), file = join(dir, 'notes.txt'); writeFileSync(file, 'classified');
  D.saveSettings({ privatePaths: dir });
  try {
    assert.equal(decide('Read', { file_path: file }, { worktree: dir, readRoots: [] }).action, 'deny');
    const r = await runCommand({ command: `cat "${file}"`, cwd: mkdtempSync(join(tmpdir(), 'w-')), writable: [], network: false, timeoutMs: 5000 }).result;
    assert.equal(r.outcome, 'failed'); assert.doesNotMatch(r.output, /classified/);
  } finally { D.saveSettings({ privatePaths: '' }); }
});
