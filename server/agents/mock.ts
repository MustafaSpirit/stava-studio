import type { AgentProvider, TurnRequest, TurnResult } from './types.ts';
/** Scripted agents for automated tests only. They are never selectable in the application. */
export type Script = (req: TurnRequest, n: number, signal: AbortSignal) => Promise<Partial<TurnResult> & { json?: any }>;
export const mock = (id: string, script: Script): AgentProvider & { calls: TurnRequest[] } => {
  const calls: TurnRequest[] = [];
  return {
    id, label: `Mock ${id}`, calls,
    startTurn(req) {
      const c = new AbortController(); calls.push(req); req.onSession(req.sessionId ?? `mock-${id}`);
      const aborted = new Promise<never>((_, no) => c.signal.addEventListener('abort', () => no(new Error('aborted'))));
      const base = { text: '', model: 'mock', usage: { input: 10, cached: 0, output: 5, cost: id === 'engineer' ? 0.01 : null } };
      const result = Promise.race([script(req, calls.length, c.signal), aborted]).then(
        r => ({ ...base, status: 'completed' as const, ...r, text: r.json ? JSON.stringify(r.json) : r.text ?? '' }),
        e => c.signal.aborted ? { ...base, status: 'interrupted' as const } : { ...base, status: 'failed' as const, error: { kind: 'other' as const, message: e.message } });
      return { result, async interrupt() { c.abort(); await result; return { verified: true, detail: 'Mock interrupted.' }; } };
    },
    async health() { return { ok: true, state: 'connected' as const, detail: 'Mock', checkedAt: Date.now() }; },
  };
};
