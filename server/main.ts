import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createReadStream, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import { dirs, HOME, PORT, ROOT } from './config.ts';
import * as D from './db.ts';
import { Engine } from './engine.ts';
import * as git from './git.ts';
import { codex } from './agents/codex.ts';
import { claude } from './agents/claude.ts';
import type { Health } from './agents/types.ts';
import { importDocument, removeMemory, saveMemory, search } from './memory.ts';
import { DEFAULTS, MEMORY_CATEGORIES } from './types.ts';
import { real } from './policy.ts';

if (process.platform !== 'darwin') { console.error('Stava Studio currently runs on macOS only. Its command sandbox uses macOS features.'); process.exit(1); }
const engine = new Engine({ pm: codex, engineer: claude });
const health: Record<'pm' | 'engineer', Health> = { pm: { ok: false, state: 'checking', detail: 'Checking', checkedAt: 0 }, engineer: { ok: false, state: 'checking', detail: 'Checking', checkedAt: 0 } };
async function check(which: 'pm' | 'engineer', deep = false) {
  const before = health[which];
  let h = await engine.providers[which].health(deep);
  // A routine check must not hide a failure that only a real request can reveal.
  if (!deep && h.ok && !['checking', 'billing_off'].includes(before.state) && !before.ok && before.verifiedByRequest === false) h = { ...before, checkedAt: h.checkedAt };
  if (deep && !h.ok) h.verifiedByRequest = false;
  health[which] = h; D.publish('health', { value: health });
  return h;
}
engine.refreshHealth = () => { void check('pm'); void check('engineer'); };

const body = (req: IncomingMessage, max: number) => new Promise<Buffer>((ok, no) => {
  const parts: Buffer[] = []; let n = 0;
  req.on('data', b => { n += b.length; if (n > max) { no(new Error('The upload is too large.')); req.destroy(); } else parts.push(b); });
  req.on('end', () => ok(Buffer.concat(parts))); req.on('error', no);
});
type Ctx = { id: string; sub: string; b: any; url: URL; req: IncomingMessage };
const need = <T>(v: T | undefined, what: string): T => { if (!v) throw new Error(`${what} not found.`); return v; };
const str = (v: any, max = 20_000) => String(v ?? '').slice(0, max);
function cleanProject(b: any) {
  const path = real(str(b.path, 1000).replace(/^~(?=\/|$)/, HOME));
  if (!existsSync(path) || !statSync(path).isDirectory()) throw new Error('That folder does not exist.');
  if (path === real(HOME) || path === '/') throw new Error('Choose a specific project folder.');
  const lines = (v: any) => (Array.isArray(v) ? v : str(v).split('\n')).map((x: any) => String(x).trim()).filter(Boolean);
  return { name: str(b.name, 100).trim() || path.split('/').at(-1)!, path, description: str(b.description, 2000), testCommand: str(b.testCommand, 1000).trim(), setupCommand: str(b.setupCommand, 1000).trim(), writePaths: lines(b.writePaths), allowedDomains: lines(b.allowedDomains) };
}
const IMAGE = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'], TEXT = /\.(md|markdown|txt|json|csv|ya?ml|log|ts|tsx|js|dart|html|css|py)$/i;

const routes: Record<string, (c: Ctx) => any> = {
  'GET state': () => ({ projects: D.projects.all(), sessions: D.sessions.all(), approvals: D.approvals.all().filter(a => a.status === 'pending'), settings: D.getSettings(), defaults: DEFAULTS, health, categories: MEMORY_CATEGORIES, home: HOME }),
  'GET sessions/:id': ({ id }) => ({ session: need(D.sessions.get(id), 'Session'), tasks: D.tasks.by(id), events: D.listEvents(id), approvals: D.approvals.by(id), tests: D.testRuns.by(id), usage: D.listUsage(id), reports: D.reports.by(id) }),
  'GET sessions/:id/events': ({ id, url }) => D.listEvents(id, Number(url.searchParams.get('before')) || undefined),
  'GET sessions/:id/diff': async ({ id }) => { const s = need(D.sessions.get(id), 'Session'), c = await git.changes(s); return { ...c, diff: c.diff.slice(0, 1_500_000), branch: s.branch, base: s.baseCommit, worktree: s.worktree }; },
  'POST sessions': ({ b }) => engine.create(str(b.projectId), str(b.objective), b.settings, b.attachments),
  'POST sessions/:id/message': ({ id, b }) => engine.message(id, ['pm', 'engineer', 'both'].includes(b.target) ? b.target : 'pm', str(b.text), b.attachments, !!b.intervene),
  'POST sessions/:id/pause': ({ id }) => engine.pause(id),
  'POST sessions/:id/resume': ({ id }) => engine.resume(id),
  'POST sessions/:id/stop': ({ id }) => engine.stop(id),
  'POST sessions/:id/terminate': ({ id }) => engine.terminateLeftovers(id),
  'POST stop-all': async () => { await engine.stopAll(); },
  'POST approvals/:id': ({ id, b }) => engine.resolve(id, b.approve === true, str(b.note, 4000)),
  'POST projects': async ({ b }) => { const p = cleanProject(b), i = await git.inspect(p.path); if (!i.ok) throw new Error('Choose a folder that is a Git repository with at least one commit.'); return D.projects.save({ id: D.uid(), createdAt: Date.now(), ...p, path: i.root! }); },
  'PUT projects/:id': ({ id, b }) => D.projects.save({ ...need(D.projects.get(id), 'Project'), ...cleanProject(b) }),
  'DELETE projects/:id': ({ id }) => { if (D.sessions.by(id).length) throw new Error('This project has sessions, so it is kept for history.'); D.projects.remove(id); },
  'GET projects/:id/info': ({ id }) => git.inspect(need(D.projects.get(id), 'Project').path),
  'GET memory/:id': ({ id, url }) => { const q = url.searchParams.get('q'); return q ? search(id, q, 50) : D.memory.by(id); },
  'POST memory/:id': ({ id, b }) => saveMemory({ ...(b.id ? need(D.memory.get(b.id), 'Entry') : {}), projectId: id, title: str(b.title, 200), content: str(b.content), category: str(b.category, 60), status: b.status }),
  'DELETE memory/:id': ({ id }) => removeMemory(id),
  'POST import/:id': ({ id, b }) => importDocument(id, str(b.name, 200), str(b.text, 2_000_000), b.confirmed ? 'confirmed' : 'assumption'),
  'GET tests': () => D.testRuns.all().slice(-200).reverse().map(t => ({ ...t, output: t.output.slice(-8000) })),
  'GET tasks': () => D.tasks.all(),
  'GET reports': () => D.reports.all().reverse(),
  'GET usage': () => D.listUsage(),
  'PUT settings': ({ b }) => { const next: any = {}; for (const [k, v] of Object.entries(DEFAULTS)) if (k in b) { if (typeof b[k] !== typeof v || (typeof v === 'number' && !(b[k] >= 0))) throw new Error(`Invalid value for ${k}.`); next[k] = b[k]; } const s = D.saveSettings(next); engine.keepAwake(); engine.refreshHealth!(); return s; },
  'POST health/:id': ({ id, b }) => check(id === 'pm' ? 'pm' : 'engineer', !!b.deep),
};

const MIME: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2' };
const DIST = join(ROOT, 'dist');
const hosts = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`]);

async function handle(req: IncomingMessage, res: ServerResponse) {
  const send = (code: number, v: any) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(v ?? { ok: true })); };
  // Host check stops DNS rebinding. The Origin and custom header checks stop other websites from sending commands.
  if (!hosts.has(req.headers.host ?? '')) return send(403, { error: 'Forbidden host' });
  const origin = req.headers.origin;
  if (origin && !hosts.has(origin.replace(/^http:\/\//, ''))) return send(403, { error: 'Forbidden origin' });
  res.setHeader('x-content-type-options', 'nosniff'); res.setHeader('x-frame-options', 'DENY'); res.setHeader('referrer-policy', 'no-referrer');
  res.setHeader('content-security-policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'");
  const url = new URL(req.url!, `http://localhost:${PORT}`), path = decodeURIComponent(url.pathname);
  if (path === '/api/ping') return send(200, { app: 'stava-studio', pid: process.pid });
  if (path === '/api/stream') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    res.write('retry: 1500\n\n');
    const push = (m: any) => { res.write(`data: ${JSON.stringify(m)}\n\n`); }, beat = setInterval(() => res.write(': ok\n\n'), 20_000);
    D.bus.on('push', push); req.on('close', () => { D.bus.off('push', push); clearInterval(beat); });
    return;
  }
  if (path.startsWith('/api/')) {
    if (req.method !== 'GET' && req.headers['x-studio'] !== '1') return send(403, { error: 'Missing request header' });
    if (path === '/api/attachments' && req.method === 'POST') {
      const name = str(url.searchParams.get('name'), 150).replace(/[^\w. -]/g, '_') || 'file', mime = str(req.headers['content-type'], 100);
      if (!IMAGE.includes(mime) && !TEXT.test(name)) throw new Error('Supported attachments: PNG, JPEG, WebP, GIF, and text files such as Markdown, TXT, JSON or CSV.');
      const data = await body(req, 10 << 20), id = D.uid(), file = join(dirs.attachments, `${id}-${name}`);
      writeFileSync(file, data, { mode: 0o600 });
      return send(200, D.attachments.save({ id, name, mime: IMAGE.includes(mime) ? mime : 'text/plain', path: file, size: data.length, createdAt: Date.now() }));
    }
    const at = path.match(/^\/api\/attachments\/(\w+)$/);
    if (at) { const a = need(D.attachments.get(at[1]), 'Attachment'); res.writeHead(200, { 'content-type': a.mime === 'text/plain' ? 'text/plain; charset=utf-8' : a.mime }); createReadStream(a.path).pipe(res); return; }
    const [, , r0, id = '', sub = ''] = path.split('/');
    const h = routes[`${req.method} ${r0}${id ? '/:id' : ''}${sub ? '/' + sub : ''}`];
    if (!h) return send(404, { error: 'Not found' });
    const raw = req.method === 'GET' ? null : await body(req, 4 << 20);
    return send(200, await h({ id, sub, b: raw?.length ? JSON.parse(raw.toString()) : {}, url, req }));
  }
  let file = resolve(DIST, '.' + path);
  if (!(file + sep).startsWith(DIST + sep) || !existsSync(file) || statSync(file).isDirectory()) file = join(DIST, 'index.html');
  if (!existsSync(file)) return send(503, { error: 'The dashboard has not been built. Run npm run build.' });
  res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream', 'cache-control': file.includes('/assets/') ? 'max-age=31536000, immutable' : 'no-store' });
  res.end(readFileSync(file));
}
const server = createServer((req, res) => { handle(req, res).catch(e => { if (!res.headersSent) { res.writeHead(400, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: e.message })); } else res.end(); }); });
server.on('error', (e: any) => { console.error(e.code === 'EADDRINUSE' ? `Port ${PORT} is already in use. The Studio may already be running.` : e); process.exit(1); });
server.listen(PORT, '127.0.0.1', async () => {
  await engine.recover(); // only after the port is ours, so a second copy can never disturb a running one
  console.log(`Stava Studio: http://localhost:${PORT}`);
  engine.refreshHealth!();
  setInterval(() => { if (!engine.runners.size) engine.refreshHealth!(); }, 10 * 60_000).unref();
});
let closing = false;
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(sig, async () => {
  if (closing) return; closing = true;
  console.log('Pausing active work before closing');
  await Promise.race([engine.shutdown(), new Promise(r => setTimeout(r, 25_000))]);
  process.exit(0);
});
process.on('unhandledRejection', e => console.error('Unhandled', e));
