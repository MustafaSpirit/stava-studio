import { useEffect, useState, useSyncExternalStore } from 'react';
import type { Approval, GlobalSettings, MemoryEntry, Project, Session, StudioEvent, Task, TestRun } from '../server/types.ts';
import type { Health } from '../server/agents/types.ts';
export type { Approval, GlobalSettings, MemoryEntry, Project, Session, StudioEvent, Task, TestRun, Health };
export type Report = { id: string; sessionId: string; title: string; markdown: string; createdAt: number };
export interface Detail { session: Session; tasks: Task[]; events: StudioEvent[]; approvals: Approval[]; tests: TestRun[]; usage: any[]; reports: Report[] }
interface State { ready: boolean; online: boolean; projects: Project[]; sessions: Session[]; approvals: Approval[]; settings: GlobalSettings; health: { pm: Health; engineer: Health }; categories: string[]; detail: Detail | null; deltas: Record<string, { actor: string; text: string }>; clocks: Record<string, number>; toast: { text: string; bad: boolean } | null }

let state = { ready: false, online: false, projects: [], sessions: [], approvals: [], categories: [], detail: null, deltas: {}, clocks: {}, toast: null } as unknown as State;
const subs = new Set<() => void>();
export const set = (p: Partial<State>) => { state = { ...state, ...p }; subs.forEach(f => f()); };
export const useStore = () => useSyncExternalStore(f => { subs.add(f); return () => subs.delete(f); }, () => state);

export const ownerName = () => state.settings?.ownerName?.trim() || 'You';

export async function api(method: string, path: string, body?: any): Promise<any> {
  const r = await fetch('/api/' + path, { method, headers: { 'x-studio': '1', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error ?? 'The request failed.');
  return j;
}
let tt: any;
export function toast(text: string, bad = false) { clearTimeout(tt); set({ toast: { text, bad } }); tt = setTimeout(() => set({ toast: null }), bad ? 7000 : 3500); }
export const act = async (f: () => Promise<any>, ok?: string) => { try { const v = await f(); if (ok) toast(ok); return v ?? true; } catch (e: any) { toast(e.message, true); return null; } };

const upsert = <T extends { id: any }>(a: T[], v: T) => { const i = a.findIndex(x => x.id === v.id); return i < 0 ? [...a, v] : a.map((x, k) => k === i ? v : x); };
let wanted: string | null = null;
export async function openSession(id: string | null) {
  wanted = id;
  if (!id) return set({ detail: null, deltas: {} });
  const d = await act(() => api('GET', 'sessions/' + id));
  if (d && wanted === id) set({ detail: d, deltas: {} });
}
const load = async () => { const s = await api('GET', 'state'); set({ ...s, ready: true }); if (wanted) await openSession(wanted); };
function onPush(m: any) {
  const d = state.detail, v = m.value, mine = d && v?.sessionId === d.session.id;
  switch (m.type) {
    case 'session': set({ sessions: upsert(state.sessions, v), clocks: { ...state.clocks, [v.id]: v.activeMs }, ...(d?.session.id === v.id ? { detail: { ...d!, session: v } } : {}) }); break;
    case 'clock': set({ clocks: { ...state.clocks, [m.id]: m.activeMs } }); break;
    case 'project': set({ projects: upsert(state.projects, v) }); break;
    case 'project_removed': set({ projects: state.projects.filter(p => p.id !== m.id) }); break;
    case 'settings': set({ settings: v }); break;
    case 'health': set({ health: v }); break;
    case 'event': if (mine) set({ detail: { ...d!, events: upsert(d!.events, v) } }); break;
    case 'task': if (mine) set({ detail: { ...d!, tasks: upsert(d!.tasks, v) } }); break;
    case 'test': if (mine) set({ detail: { ...d!, tests: upsert(d!.tests, v) } }); break;
    case 'report': if (mine) set({ detail: { ...d!, reports: upsert(d!.reports, v) } }); break;
    case 'approval': set({ approvals: v.status === 'pending' ? upsert(state.approvals, v) : state.approvals.filter(a => a.id !== v.id), ...(mine ? { detail: { ...d!, approvals: upsert(d!.approvals, v) } } : {}) }); break;
    case 'delta': if (d?.session.id === m.sessionId) { const n = { ...state.deltas }; if (m.text) n[m.key] = { actor: m.actor, text: m.text }; else delete n[m.key]; set({ deltas: n }); } break;
  }
}
export function connect() {
  const es = new EventSource('/api/stream');
  es.onopen = () => { set({ online: true }); void load().catch(() => {}); }; // reload after every reconnect so nothing is missed
  es.onerror = () => set({ online: false });
  es.onmessage = e => onPush(JSON.parse(e.data));
  return () => es.close();
}
export function useHash() {
  const [h, s] = useState(location.hash.slice(2));
  useEffect(() => { const f = () => s(location.hash.slice(2)); addEventListener('hashchange', f); return () => removeEventListener('hashchange', f); }, []);
  return h.split('/');
}
export const go = (p: string) => { location.hash = '#/' + p; };
export function useFetch<T>(path: string | null, deps: any[] = []): [T | null, () => void] {
  const [v, s] = useState<T | null>(null), [n, k] = useState(0);
  useEffect(() => { let on = true; if (path) api('GET', path).then(x => on && s(x), e => toast(e.message, true)); return () => { on = false; }; }, [path, n, ...deps]);
  return [v, () => k(x => x + 1)];
}
