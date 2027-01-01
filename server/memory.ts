import { db, memory, uid } from './db.ts';
import type { MemoryEntry } from './types.ts';

const SECRETS = [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, /\b(sk|rk|pk)-[A-Za-z0-9_-]{16,}/, /\bsk_(live|test)_\w{16,}/, /\bgh[pousr]_\w{20,}/, /\bAKIA[0-9A-Z]{16}\b/, /\bAIza[\w-]{30,}/, /\bxox[abprs]-[\w-]{10,}/, /\beyJ[\w-]{15,}\.[\w-]{15,}\.[\w-]{10,}/, /\b(password|passwd|secret|api[_-]?key|token)\b\s*[:=]\s*["']?(?!\s|<|\*|your|example|xxx)[^\s"']{8,}/i];
export const hasSecret = (s: string) => SECRETS.some(r => r.test(s));

const ins = db.prepare('INSERT INTO memory_fts(id,project,title,content) VALUES(?,?,?,?)'), del = db.prepare('DELETE FROM memory_fts WHERE id=?');
export function saveMemory(e: Partial<MemoryEntry> & Pick<MemoryEntry, 'projectId' | 'title' | 'content'>): MemoryEntry {
  if (hasSecret(`${e.title}\n${e.content}`)) throw new Error('This looks like it contains a password, key or token. Secrets are not stored in project memory.');
  const v: MemoryEntry = { category: 'Reference', status: 'suggestion', source: 'Product Owner', ...e, id: e.id ?? uid(), updatedAt: Date.now() };
  memory.save(v); del.run(v.id); ins.run(v.id, v.projectId, v.title, v.content);
  return v;
}
export function removeMemory(id: string) { memory.remove(id); del.run(id); }

/** Splits a document at its headings so that only the relevant parts are sent to the agents later. */
export function importDocument(projectId: string, name: string, text: string, status: MemoryEntry['status']) {
  const parts = text.replace(/\r/g, '').split(/^(?=#{1,3} )/m).flatMap(p => {
    const head = p.match(/^#{1,3} (.*)/)?.[1]?.trim() ?? name, body = p.replace(/^#{1,3} .*\n?/, '').trim(), out: [string, string][] = [];
    for (let i = 0; i < body.length; i += 3000) out.push([i ? `${head} (continued)` : head, body.slice(i, i + 3000)]);
    return out;
  }).slice(0, 300);
  let saved = 0, refused = 0;
  for (const [title, content] of parts) try { saveMemory({ projectId, title: title.slice(0, 160), content, category: 'Reference', status, source: `Imported: ${name}` }); saved++; } catch { refused++; }
  return { saved, refused };
}
export function search(projectId: string, text: string, limit = 12): MemoryEntry[] {
  const words = [...new Set(text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [])].slice(0, 40);
  if (!words.length) return [];
  const hits = db.prepare('SELECT id FROM memory_fts WHERE memory_fts MATCH ? AND project=? ORDER BY rank LIMIT ?').all(words.map(w => `"${w}"`).join(' OR '), projectId, limit) as any[];
  return hits.map(h => memory.get(h.id)).filter(e => !!e);
}
const CORE = ['Product vision', 'Business requirements', 'Owner instructions', 'Decisions', 'Rejected approaches', 'Technical architecture', 'Testing conventions'];
/** Confirmed core knowledge first, then entries relevant to this objective, within a fixed size. */
export function contextFor(projectId: string, objective: string, budget = 14_000): string {
  const all = memory.by(projectId).filter(e => e.status !== 'rejected');
  const core = all.filter(e => e.status === 'confirmed' && CORE.includes(e.category)).sort((a, b) => CORE.indexOf(a.category) - CORE.indexOf(b.category));
  const recent = all.filter(e => e.category === 'Completed assignments').slice(-5).reverse();
  const label = { confirmed: 'CONFIRMED', suggestion: 'AI SUGGESTION, not confirmed', assumption: 'UNVERIFIED', rejected: 'REJECTED' };
  const seen = new Set<string>(); let out = '', omitted = 0;
  for (const e of [...core, ...search(projectId, objective), ...recent]) {
    if (seen.has(e.id) || e.status === 'rejected') continue;
    seen.add(e.id);
    const line = `- [${label[e.status]}] ${e.category}: ${e.title}. ${e.content.slice(0, 1500)}\n`;
    if (out.length + line.length > budget) { omitted++; continue; }
    out += line;
  }
  return (out || '- No memory has been recorded yet.\n') + (omitted ? `(${omitted} further relevant entries were left out for length.)` : '');
}
