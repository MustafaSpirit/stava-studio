import type { Attachment } from '../types.ts';
import type { Verdict } from '../policy.ts';

export type ErrorKind = 'auth' | 'rate_limit' | 'billing' | 'network' | 'timeout' | 'budget' | 'session_lost' | 'missing' | 'other';
export interface AgentError { kind: ErrorKind; message: string; resetsAt?: number }
export type AgentEvent =
  | { type: 'delta'; itemId: string; text: string }
  | { type: 'message'; itemId: string; text: string }
  | { type: 'tool'; itemId: string; name: string; summary: string; status: 'running' | 'done' | 'failed'; output?: string }
  | { type: 'notice'; text: string }
  | { type: 'activity' };
export interface TurnRequest {
  cwd: string; prompt: string; attachments: Attachment[]; sessionId: string | null; instructions: string;
  model: string; effort?: string; schema?: object; maxBudgetUsd?: number; allowPaid?: boolean;
  writePaths?: string[]; allowedDomains?: string[]; previousCostTotal?: number;
  onEvent: (e: AgentEvent) => void; onPid: (pid: number) => void; onSession: (id: string) => void;
  policy?: (tool: string, input: any) => Verdict;
  approve?: (tool: string, input: any, reason: string) => Promise<{ ok: boolean; note: string }>;
}
export interface TurnResult {
  status: 'completed' | 'interrupted' | 'failed'; text: string; error?: AgentError; model: string;
  usage: { input: number; cached: number; output: number; cost: number | null }; costTotal?: number;
}
export interface Interruption { verified: boolean; detail: string; pids?: number[] }
export interface Turn { result: Promise<TurnResult>; interrupt(): Promise<Interruption> }
export interface Health { ok: boolean; state: 'connected' | 'signed_out' | 'missing' | 'error' | 'checking' | 'limited' | 'billing_off'; detail: string; version?: string; checkedAt: number; verifiedByRequest?: boolean; loginCommand?: string }

/** Implement this interface to add another AI provider. */
export interface AgentProvider {
  id: string; label: string;
  startTurn(req: TurnRequest): Turn;
  /** `deep` performs a real model request, which uses a small amount of plan quota or API credit. */
  health(deep: boolean): Promise<Health>;
}
export function classify(message: string): ErrorKind {
  const m = message.toLowerCase();
  if (/401|unauthori[sz]ed|not logged in|log ?in|sign(ing)? in|authenticat|refresh token|oauth/.test(m)) return 'auth';
  if (/rate.?limit|usage limit|limit reached|429|quota|hit your limit/.test(m)) return 'rate_limit';
  if (/enoent|not found.*(codex|claude)/.test(m)) return 'missing';
  if (/network|econn|enotfound|etimedout|socket|fetch failed|connection|stream disconnected|overloaded|5\d\d|unavailable/.test(m)) return 'network';
  if (/(thread|conversation|session|rollout).*not found|no (conversation|rollout)/.test(m)) return 'session_lost';
  return 'other';
}
