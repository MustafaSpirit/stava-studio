import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { DATA, machine } from './config.ts';
import { DEFAULTS } from './types.ts';
import type { Actor, Approval, GlobalSettings, MemoryEntry, Project, Session, StudioEvent, Task, TestRun } from './types.ts';

export const db = new DatabaseSync(join(DATA, 'studio.db'));
db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
CREATE TABLE IF NOT EXISTS docs(kind TEXT NOT NULL, id TEXT NOT NULL, parent TEXT, ord REAL NOT NULL, body TEXT NOT NULL, PRIMARY KEY(kind,id));
CREATE INDEX IF NOT EXISTS docs_parent ON docs(kind,parent,ord);
CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, ts INTEGER NOT NULL, actor TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS events_session ON events(session_id,id);
CREATE TABLE IF NOT EXISTS inbox(id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, target TEXT NOT NULL, trigger INTEGER NOT NULL, text TEXT NOT NULL, attachments TEXT NOT NULL, delivered INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS dispatches(id TEXT PRIMARY KEY, session_id TEXT NOT NULL, agent TEXT NOT NULL, phase TEXT NOT NULL, state TEXT NOT NULL, pid INTEGER, pid_started TEXT, started INTEGER NOT NULL, ended INTEGER);
CREATE TABLE IF NOT EXISTS usage(id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, ts INTEGER NOT NULL, agent TEXT NOT NULL, model TEXT, input INTEGER, cached INTEGER, output INTEGER, cost REAL);
CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(id UNINDEXED, project UNINDEXED, title, content);`);

export const bus = new EventEmitter();
bus.setMaxListeners(100);
export const publish = (type: string, payload: any) => bus.emit('push', { type, ...payload });
export const uid = () => randomUUID().replaceAll('-', '').slice(0, 16);

function store<T extends { id: string }>(kind: string, parent: (v: T) => string | null, order: (v: T) => number) {
  const put = db.prepare('INSERT INTO docs(kind,id,parent,ord,body) VALUES(?,?,?,?,?) ON CONFLICT(kind,id) DO UPDATE SET parent=excluded.parent,ord=excluded.ord,body=excluded.body');
  const one = db.prepare('SELECT body FROM docs WHERE kind=? AND id=?');
  const all = db.prepare('SELECT body FROM docs WHERE kind=? ORDER BY ord');
  const by = db.prepare('SELECT body FROM docs WHERE kind=? AND parent=? ORDER BY ord');
  const del = db.prepare('DELETE FROM docs WHERE kind=? AND id=?');
  return {
    save(v: T) { put.run(kind, v.id, parent(v), order(v), JSON.stringify(v)); publish(kind, { value: v }); return v; },
    get(id: string): T | undefined { const r = one.get(kind, id) as any; return r && JSON.parse(r.body); },
    all(): T[] { return (all.all(kind) as any[]).map(r => JSON.parse(r.body)); },
    by(p: string): T[] { return (by.all(kind, p) as any[]).map(r => JSON.parse(r.body)); },
    remove(id: string) { del.run(kind, id); publish(kind + '_removed', { id }); },
  };
}
export const projects = store<Project>('project', () => null, v => v.createdAt);
export const sessions = store<Session>('session', v => v.projectId, v => v.createdAt);
export const tasks = store<Task>('task', v => v.sessionId, v => v.seq);
export const approvals = store<Approval>('approval', v => v.sessionId, v => v.createdAt);
export const testRuns = store<TestRun>('test', v => v.sessionId, v => v.startedAt);
export const reports = store<{ id: string; sessionId: string; title: string; markdown: string; createdAt: number }>('report', v => v.sessionId, v => v.createdAt);
export const attachments = store<any>('attachment', () => null, v => v.createdAt ?? 0);
export const memory = store<MemoryEntry>('memory', v => v.projectId, v => v.updatedAt);

export function getSettings(): GlobalSettings {
  const r = db.prepare("SELECT body FROM docs WHERE kind='settings' AND id='global'").get() as any;
  return { ...DEFAULTS, ...(r ? JSON.parse(r.body) : {}) };
}
const useSettings = (s: GlobalSettings) => { machine.toolPaths = s.toolPaths; machine.privatePaths = s.privatePaths; };
useSettings(getSettings());
export function saveSettings(s: Partial<GlobalSettings>) {
  const v = { ...getSettings(), ...s };
  db.prepare("INSERT INTO docs VALUES('settings','global',NULL,0,?) ON CONFLICT(kind,id) DO UPDATE SET body=excluded.body").run(JSON.stringify(v));
  useSettings(v);
  publish('settings', { value: v });
  return v;
}

const insEvent = db.prepare('INSERT INTO events(session_id,ts,actor,kind,text,data) VALUES(?,?,?,?,?,?)');
const updEvent = db.prepare('UPDATE events SET text=?, data=? WHERE id=?');
export function addEvent(sessionId: string, actor: Actor, kind: string, text: string, data: any = {}): StudioEvent {
  const ts = Date.now();
  const r = insEvent.run(sessionId, ts, actor, kind, text, JSON.stringify(data));
  const ev: StudioEvent = { id: Number(r.lastInsertRowid), sessionId, ts, actor, kind, text, data };
  publish('event', { value: ev });
  return ev;
}
export function updateEvent(ev: StudioEvent) { updEvent.run(ev.text, JSON.stringify(ev.data), ev.id); publish('event', { value: ev }); }
const row = (r: any): StudioEvent => ({ id: r.id, sessionId: r.session_id, ts: r.ts, actor: r.actor, kind: r.kind, text: r.text, data: JSON.parse(r.data) });
export const listEvents = (sessionId: string, before = Number.MAX_SAFE_INTEGER, limit = 400) =>
  (db.prepare('SELECT * FROM events WHERE session_id=? AND id<? ORDER BY id DESC LIMIT ?').all(sessionId, before, limit) as any[]).map(row).reverse();

export interface InboxItem { id: number; target: 'pm' | 'engineer'; trigger: number; text: string; attachments: string[] }
export const inbox = {
  add(sessionId: string, target: 'pm' | 'engineer', trigger: boolean, text: string, att: string[] = []) {
    db.prepare('INSERT INTO inbox(session_id,target,trigger,text,attachments) VALUES(?,?,?,?,?)').run(sessionId, target, trigger ? 1 : 0, text, JSON.stringify(att));
  },
  pending(sessionId: string, target: 'pm' | 'engineer'): InboxItem[] {
    return (db.prepare('SELECT * FROM inbox WHERE session_id=? AND target=? AND delivered=0 ORDER BY id').all(sessionId, target) as any[]).map(r => ({ ...r, attachments: JSON.parse(r.attachments) }));
  },
  markDelivered(items: InboxItem[]) { const q = db.prepare('UPDATE inbox SET delivered=1 WHERE id=?'); for (const i of items) q.run(i.id); },
};
export const dispatches = {
  start(sessionId: string, agent: string, phase: string) {
    const id = uid();
    db.prepare("INSERT INTO dispatches(id,session_id,agent,phase,state,started) VALUES(?,?,?,?,'started',?)").run(id, sessionId, agent, phase, Date.now());
    return id;
  },
  pid(id: string, pid: number, started: string) { db.prepare('UPDATE dispatches SET pid=?,pid_started=? WHERE id=?').run(pid, started, id); },
  end(id: string, state: string) { db.prepare('UPDATE dispatches SET state=?,ended=? WHERE id=?').run(state, Date.now(), id); },
  open(): any[] { return db.prepare("SELECT * FROM dispatches WHERE state='started'").all() as any[]; },
};
export function addUsage(sessionId: string, agent: string, model: string, u: { input: number; cached: number; output: number; cost: number | null }) {
  db.prepare('INSERT INTO usage(session_id,ts,agent,model,input,cached,output,cost) VALUES(?,?,?,?,?,?,?,?)').run(sessionId, Date.now(), agent, model, u.input, u.cached, u.output, u.cost);
}
export const listUsage = (sessionId?: string) => (sessionId
  ? db.prepare('SELECT * FROM usage WHERE session_id=? ORDER BY id').all(sessionId)
  : db.prepare('SELECT * FROM usage ORDER BY id DESC LIMIT 5000').all()) as any[];
