/** Runs the real Claude and Codex programs against a local stand-in for the model service. No account or quota is used. */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, existsSync, mkdirSync, realpathSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
const base = realpathSync(mkdtempSync(join(tmpdir(), 'adapt-')));
type Step = { text?: string; tool?: [string, any]; status?: number; hang?: boolean };
let steps: Step[] = [], bodies: any[] = [], seq = 0;
const srv = createServer((req, res) => {
  let b = ''; req.on('data', d => b += d); req.on('end', () => {
    const anthropic = req.url!.includes('/messages'), openai = req.url!.includes('/responses');
    if (!anthropic && !openai || req.url!.includes('count_tokens')) { res.writeHead(404); return res.end('{}'); }
    const body = JSON.parse(b || '{}');
    const main = openai || (body.tools?.length > 2); // ignore Claude's small background requests
    if (main) bodies.push(body);
    const s: Step = main ? steps.shift() ?? { text: 'done' } : { text: 'ok' };
    if (s.status) { res.writeHead(s.status, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid' } })); }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const ev = (type: string, d: any) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...d })}\n\n`), id = `x${++seq}`;
    if (s.hang) { res.write(': waiting\n\n'); return; }
    if (anthropic) {
      ev('message_start', { message: { id, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 1 } } });
      ev('content_block_start', { index: 0, content_block: s.tool ? { type: 'tool_use', id: `toolu_${id}`, name: s.tool[0], input: {} } : { type: 'text', text: '' } });
      ev('content_block_delta', { index: 0, delta: s.tool ? { type: 'input_json_delta', partial_json: JSON.stringify(s.tool[1]) } : { type: 'text_delta', text: s.text } });
      ev('content_block_stop', { index: 0 }); ev('message_delta', { delta: { stop_reason: s.tool ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 5 } }); ev('message_stop', {});
    } else {
      const item = s.tool ? { type: 'function_call', id, call_id: `c${id}`, name: s.tool[0], arguments: JSON.stringify(s.tool[1]) } : { type: 'message', id, role: 'assistant', content: [{ type: 'output_text', text: s.text }] };
      ev('response.created', { response: { id } });
      if (!s.tool) { ev('response.output_item.added', { output_index: 0, item: { ...item, content: [] } }); ev('response.output_text.delta', { item_id: id, output_index: 0, content_index: 0, delta: s.text }); }
      ev('response.output_item.done', { output_index: 0, item }); ev('response.completed', { response: { id, usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } });
    }
    res.end();
  });
});
await new Promise<void>(r => srv.listen(0, '127.0.0.1', r)); const port = (srv.address() as any).port; after(() => { srv.closeAllConnections(); srv.close(); });
const ch = join(base, 'codex'); mkdirSync(ch);
writeFileSync(join(ch, 'config.toml'), `model="gpt-5.4"\nmodel_provider="stub"\n[model_providers.stub]\nname="stub"\nbase_url="http://127.0.0.1:${port}/v1"\nwire_api="responses"\nrequest_max_retries=0\nstream_max_retries=0\n`);
process.env.STUDIO_HOME = join(base, 'home'); process.env.STUDIO_TEST = '1'; process.env.STUDIO_TEST_OFFLINE_MS = '3000';
process.env.STUDIO_TEST_ENV = JSON.stringify({ ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, CLAUDE_CONFIG_DIR: join(base, 'claude'), CODEX_HOME: ch, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' });
mkdirSync(process.env.STUDIO_HOME, { recursive: true }); writeFileSync(join(process.env.STUDIO_HOME, 'anthropic-api-key'), 'test-only\n', { mode: 0o600 });
const { claude } = await import('../server/agents/claude.ts'), { codex } = await import('../server/agents/codex.ts'), { decide } = await import('../server/policy.ts'), { findCodex } = await import('../server/config.ts');
const work = (n: string) => { const d = join(base, n, 'work'); mkdirSync(d, { recursive: true }); writeFileSync(join(d, 'a.txt'), 'hello'); return d; };
const req = (cwd: string, extra: any = {}) => { const events: any[] = []; let session = ''; return { events, get session() { return session; }, r: { cwd, prompt: 'go', attachments: [], sessionId: null, instructions: 'Test', model: '', allowPaid: true, onEvent: (e: any) => { if (e.type !== 'activity') events.push(e); }, onPid() {}, onSession(i: string) { session = i; }, ...extra } }; };
const alive = (s: string) => execFileSync('/bin/sh', ['-c', `pgrep -f "^(/bin/)?sleep ${s}" || true`]).toString().trim();
const until = async (f: () => any, ms = 25000) => { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) throw new Error('timeout: ' + f); await new Promise(r => setTimeout(r, 50)); } };

test('Claude: streaming, sandboxed commands, secret reads, owner approval, session id', async () => {
  const cwd = work('c1'), asked: string[] = [], x = req(cwd, { policy: (t: string, i: any) => decide(t, i, { worktree: cwd, readRoots: [] }), approve: async (_t: string, _i: any, why: string) => { asked.push(why); return { ok: false, note: 'no' }; } });
  bodies = []; steps = [{ tool: ['Bash', { command: 'echo in > in.txt; echo out > ../escape.txt; curl -sm 3 https://example.com && echo NETWORK', description: 'x' }] }, { tool: ['Read', { file_path: join(process.env.HOME!, '.ssh/config') }] }, { tool: ['Bash', { command: 'git push origin main', description: 'x' }] }, { text: 'Final report' }];
  const r = await claude.startTurn(x.r as any).result;
  assert.equal(r.status, 'completed', JSON.stringify(r.error)); assert.equal(r.text, 'Final report'); assert.ok(x.session);
  assert.ok(existsSync(join(cwd, 'in.txt'))); assert.ok(!existsSync(join(cwd, '../escape.txt')), 'the sandbox blocks writes outside the worktree');
  assert.deepEqual(asked, ['Connect to example.com', 'Push to a remote repository']); assert.ok(x.events.some(e => e.type === 'delta'));
  const results = JSON.stringify(bodies.at(-1).messages); assert.match(results, /credential or secret/); assert.match(results, /did not approve/); assert.doesNotMatch(results, /\bNETWORK\\n|"NETWORK"/);
  const offered = bodies[0].tools.map((t: any) => t.name); for (const t of ['WebFetch', 'Agent', 'Task']) assert.ok(!offered.includes(t), t);
  steps = [{ text: 'Second' }]; const y = req(cwd, { sessionId: x.session }); bodies = [];
  const r2 = await claude.startTurn({ ...y.r, policy: x.r.policy } as any).result; assert.equal(r2.text, 'Second'); assert.match(JSON.stringify(bodies[0].messages), /Final report/, 'the saved conversation is resumed');
});
test('Claude: interruption during a command ends every process', async () => {
  const cwd = work('c2'), x = req(cwd, { policy: () => ({ action: 'allow', reason: '' }) }); steps = [{ tool: ['Bash', { command: 'sleep 7651 & sleep 7652', description: 'x' }] }];
  const t = claude.startTurn(x.r as any); await until(() => alive('765[12]')); const i = await t.interrupt(), r = await t.result;
  assert.equal(i.verified, true); assert.equal(r.status, 'interrupted'); assert.equal(alive('765[12]'), '');
});
test('Claude: rejected credentials are reported as a sign-in problem', async () => {
  steps = Array(12).fill({ status: 401 }); const r = await claude.startTurn(req(work('c3'), { policy: () => ({ action: 'allow', reason: '' }) }).r as any).result; steps = [];
  assert.equal(r.status, 'failed'); assert.equal(r.error?.kind, 'auth', JSON.stringify(r.error));
});
test('Claude: commands it runs cannot see the API key', async () => {
  const cwd = work('c4'), x = req(cwd, { policy: () => ({ action: 'allow', reason: '' }) }); bodies = [];
  steps = [{ tool: ['Bash', { command: `echo "value=[$ANTHROPIC_API_KEY]"; cat "${process.env.STUDIO_HOME}/anthropic-api-key" || echo unreadable`, description: 'x' }] }, { text: 'ok' }];
  const r = await claude.startTurn(x.r as any).result; assert.equal(r.status, 'completed', JSON.stringify(r.error));
  const out = JSON.stringify(x.events.filter(e => e.type === 'tool')); assert.match(out, /value=\[\]/); assert.match(out, /unreadable/); assert.doesNotMatch(out, /test-only/);
});
test('paid usage is refused until it is allowed, before any request is sent', async () => {
  bodies = []; const r = await claude.startTurn(req(work('c5'), { allowPaid: false }).r as any).result; assert.equal(r.error?.kind, 'billing');
  // The built-in OpenAI provider is needed here, because Codex reports no account for a custom one.
  const home = join(base, 'codex-key'), before = process.env.STUDIO_TEST_ENV!; mkdirSync(home);
  writeFileSync(join(home, 'config.toml'), `model="gpt-5.4"\nopenai_base_url="http://127.0.0.1:${port}/v1"\n`);
  execFileSync(findCodex()!, ['login', '--with-api-key'], { env: { ...process.env, CODEX_HOME: home }, input: 'sk-test-only', stdio: ['pipe', 'ignore', 'ignore'] });
  process.env.STUDIO_TEST_ENV = JSON.stringify({ ...JSON.parse(before), CODEX_HOME: home });
  try {
    const c = await codex.startTurn(req(work('o5'), { allowPaid: false }).r as any).result; assert.equal(c.error?.kind, 'billing', JSON.stringify(c.error)); assert.equal(bodies.length, 0);
    assert.equal((await codex.health(false)).state, 'billing_off');
  } finally { process.env.STUDIO_TEST_ENV = before; }
});
test('Codex: structured output, read-only sandbox, persistent thread, no extra tools', async () => {
  const cwd = work('o1'), x = req(cwd, { schema: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'], additionalProperties: false } }); bodies = [];
  steps = [{ tool: ['exec_command', { cmd: 'cat a.txt; echo no > b.txt' }] }, { text: '{"message":"Reviewed"}' }];
  const r = await codex.startTurn(x.r as any).result; assert.equal(r.status, 'completed', JSON.stringify(r.error)); assert.equal(JSON.parse(r.text).message, 'Reviewed');
  assert.ok(!existsSync(join(cwd, 'b.txt')), 'the manager cannot write'); assert.match(JSON.stringify(bodies.at(-1).input), /hello/); assert.ok(bodies[0].text?.format?.schema); assert.ok(r.usage.input > 0);
  steps = [{ text: '{"message":"Again"}' }]; bodies = []; const r2 = await codex.startTurn({ ...x.r, sessionId: x.session } as any).result; assert.equal(r2.status, 'completed', JSON.stringify(r2.error)); assert.match(JSON.stringify(bodies[0].input), /Reviewed/);
});
test('Codex: interruption is verified, and a lost thread is recognised', async () => {
  const x = req(work('o2')); steps = [{ hang: true }]; bodies = []; const t = codex.startTurn(x.r as any); await until(() => bodies.length); const i = await t.interrupt(); assert.equal(i.verified, true); assert.match(i.detail, /confirmed/); assert.equal((await t.result).status, 'interrupted');
  const r = await codex.startTurn(req(work('o3'), { sessionId: '00000000-0000-7000-8000-000000000000' }).r as any).result; assert.equal(r.error?.kind, 'session_lost', JSON.stringify(r.error));
});
test('Codex: an unreachable service is reported as a network problem', async () => {
  writeFileSync(join(ch, 'config.toml'), `model="gpt-5.4"\nmodel_provider="stub"\n[model_providers.stub]\nname="stub"\nbase_url="http://127.0.0.1:9/v1"\nwire_api="responses"\nrequest_max_retries=0\nstream_max_retries=0\n`);
  const r = await codex.startTurn(req(work('o4')).r as any).result; assert.equal(r.status, 'failed'); assert.equal(r.error?.kind, 'network', JSON.stringify(r.error));
});
