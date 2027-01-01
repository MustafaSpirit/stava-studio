/** End-to-end acceptance with the REAL agents, on a temporary repository. Claude usage is billed to your API key. Start the Studio first, then run: npm run acceptance -- --spend */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
if (!process.argv.includes('--spend')) { console.log('This runs real agents and costs money. To continue: npm run acceptance -- --spend'); process.exit(2); }
const base = `http://localhost:${process.env.STUDIO_PORT || 4318}/api/`, sleep = ms => new Promise(r => setTimeout(r, ms));
const api = async (m, p, b) => { const r = await fetch(base + p, { method: m, headers: { 'x-studio': '1', 'content-type': 'application/json' }, body: b && JSON.stringify(b) }); const j = await r.json(); if (!r.ok) throw Error(j.error); return j; };
const results = [], ok = (n, v, d = '') => { results.push([n, !!v]); console.log(`${v ? 'PASS' : 'FAIL'}  ${n}${d ? `: ${d}` : ''}`); };
const get = id => api('GET', 'sessions/' + id);
async function until(id, f, min = 12) { const t = Date.now(); for (;;) { const d = await get(id); if (f(d)) return d; if (['blocked', 'failed', 'uncertain', 'awaiting_owner'].includes(d.session.status)) throw Error(`${d.session.status}: ${d.session.statusReason}`); if (Date.now() - t > min * 60000) throw Error('Timed out'); await sleep(700); } }
const has = (d, actor, kind) => d.events.some(e => e.actor === actor && e.kind === kind);

const [pm, en] = await Promise.all(['pm', 'engineer'].map(a => api('POST', 'health/' + a, { deep: true })));
ok('OpenAI answered a real request', pm.ok, pm.detail); ok('Claude answered a real request', en.ok, en.detail);
if (!pm.ok || !en.ok) { console.log('\nBLOCKED: both agents must be signed in.'); process.exit(2); }
const repo = mkdtempSync(join(homedir(), 'stava-studio-demo-'));
writeFileSync(join(repo, 'package.json'), '{"name":"demo","type":"module","scripts":{"test":"node --test"}}\n');
writeFileSync(join(repo, 'cart.js'), 'export const subtotalCents = items => items.reduce((sum, i) => sum + i.priceCents * i.quantity, 0);\n');
writeFileSync(join(repo, 'cart.test.js'), "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { subtotalCents } from './cart.js';\ntest('adds items', () => assert.equal(subtotalCents([{ priceCents: 250, quantity: 2 }]), 500));\n");
for (const a of [['init', '-q', '-b', 'main'], ['add', '.'], ['-c', 'user.name=Demo', '-c', 'user.email=demo@example.com', 'commit', '-qm', 'Start']]) execFileSync('git', a, { cwd: repo });
console.log('Demo repository', repo);
const p = await api('POST', 'projects', { name: 'Studio demo', path: repo, testCommand: 'npm test' });
const s = await api('POST', 'sessions', { projectId: p.id, settings: { durationMin: 30, mode: 'semi' }, objective: 'Add applyDiscount(subtotalCents, percent) to cart.js for the deli counter, with automated tests. Money stays in integer cents. Staff can mistype the percentage, so bad input must never produce a wrong total.' });
console.log('Session', s.id);
try {
  await until(s.id, d => d.session.activeAgent === 'engineer' && d.events.some(e => e.actor === 'engineer'));
  await api('POST', `sessions/${s.id}/pause`); let d = await get(s.id); ok('Pause verified during real work', d.session.status === 'paused' && d.events.some(e => e.data?.verified), d.events.findLast(e => e.data?.verified)?.text);
  const n = d.session.exchanges; await sleep(4000); ok('Nothing dispatched while paused', (await get(s.id)).session.exchanges === n);
  await api('POST', `sessions/${s.id}/resume`); await until(s.id, x => x.session.activeAgent === 'engineer');
  await sleep(3000);
  await api('POST', `sessions/${s.id}/message`, { target: 'pm', intervene: true, text: 'Stop. Also add formatCents(cents), which returns text such as "$12.05" and handles negative amounts as "-$1.50".' });
  d = await until(s.id, x => x.session.status === 'completed', 25);
  ok('OpenAI created a plan', has(d, 'pm', 'plan')); ok('OpenAI assigned work to Claude', has(d, 'pm', 'assignment')); ok('Claude reported', has(d, 'engineer', 'message'));
  ok('Intervention revised the plan', has(d, 'pm', 'update')); ok('OpenAI reviewed the real diff', has(d, 'pm', 'review'));
  ok('Independent tests ran and passed', d.tests.at(-1)?.outcome === 'passed', `${d.tests.at(-1)?.passed} passed`);
  const diff = await api('GET', `sessions/${s.id}/diff`); ok('Both requirements are implemented', /applyDiscount/.test(diff.diff) && /formatCents/.test(diff.diff), diff.files.map(f => f.path).join(', ')); ok('Final report created', d.reports.length > 0);
  const c = d.events.filter(e => e.kind === 'review' && e.data.decision !== 'accept').length; console.log(`INFO  corrections requested by OpenAI on its own judgment: ${c}`);
  if (!c) {
    await api('POST', `sessions/${s.id}/message`, { target: 'pm', text: 'Please re-check the delivered code yourself and assign Claude one correction: every error message must name the invalid argument and include the received value, with a test for each.' });
    d = await until(s.id, x => x.session.status === 'completed' && x.session.exchanges > d.session.exchanges, 20); ok('OpenAI assigned a correction and Claude implemented it', d.tasks.filter(t => t.status === 'accepted').length > 1);
  }
  const q = await api('POST', 'sessions', { projectId: p.id, settings: { durationMin: 15 }, objective: 'Add a taxCents(subtotalCents, ratePercent) helper with tests.' });
  await until(q.id, x => x.session.activeAgent); await sleep(3000); await api('POST', `sessions/${q.id}/stop`); const a = await get(q.id); await sleep(5000); const b = await get(q.id);
  ok('Stop prevents further dispatch', b.session.status === 'stopped' && a.session.exchanges === b.session.exchanges);
} catch (e) { ok('Run completed', false, e.message); }
console.log(`\n${results.filter(r => r[1]).length} of ${results.length} checks passed. Session ${s.id}`); process.exit(results.every(r => r[1]) ? 0 : 1);
