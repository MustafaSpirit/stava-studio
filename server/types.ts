export type Actor = 'owner' | 'pm' | 'engineer' | 'system';
export type Mode = 'supervised' | 'semi' | 'autonomous';
/** Statuses are only ever set after the corresponding execution state is known. */
export type Status =
  | 'running' | 'pausing' | 'paused' | 'stopping' | 'stopped' | 'awaiting_owner'
  | 'blocked' | 'completed' | 'failed' | 'needs_recovery' | 'uncertain';
export type Phase = 'plan' | 'update' | 'assign' | 'implement' | 'verify' | 'review' | 'finalize' | 'done';
export type TaskStatus = 'pending' | 'in_progress' | 'in_review' | 'correcting' | 'accepted' | 'superseded';

export interface SessionSettings {
  mode: Mode;
  durationMin: number;
  maxCorrections: number;
  maxExchanges: number;
  maxCostUsd: number;
  maxFailures: number;
  idleTimeoutMin: number;
  requirePlanApproval: boolean;
  commitAccepted: boolean;
}
export interface GlobalSettings extends SessionSettings {
  pmModel: string;
  pmEffort: string;
  engineerModel: string;
  notifications: boolean;
  keepAwake: boolean;
  /** Off until the user accepts that an API key is billed per use. */
  allowPaid: boolean;
  codexPath: string;
  ownerName: string;
  toolPaths: string;
  privatePaths: string;
}
export interface Project {
  id: string; name: string; path: string; description: string;
  testCommand: string; setupCommand: string; writePaths: string[]; allowedDomains: string[]; createdAt: number;
}
export interface PhaseData {
  interrupted?: boolean;
  approvedTask?: string;
  planApproved?: boolean;
  feedback?: string;
  lastReport?: string;
  lastTestRun?: string;
  noChange?: number;
  failureSig?: string;
  sameFailure?: number;
  reviewRequestsTests?: boolean;
  finalRounds?: number;
  brief?: string;
  returnTo?: Phase;
  wasInterrupted?: boolean;
  openItems?: boolean;
}
export interface Session {
  id: string; projectId: string; title: string; objective: string; status: Status; statusReason: string;
  phase: Phase; phaseData: PhaseData; currentTaskId: string | null; settings: SessionSettings;
  activeMs: number; limitMs: number; exchanges: number; limitExchanges: number; costUsd: number; limitCostUsd: number; failures: number;
  baseCommit: string; branch: string; worktree: string; gitDir: string;
  pmThreadId: string | null; engineerSessionId: string | null; engineerCostTotal: number;
  activeAgent: Actor | null; createdAt: number; updatedAt: number; completedAt: number | null;
}
export interface Task {
  id: string; sessionId: string; seq: number; title: string; description: string;
  acceptance: string[]; testing: string; status: TaskStatus; corrections: number; commitSha: string | null;
}
export interface StudioEvent {
  id: number; sessionId: string; ts: number; actor: Actor; kind: string; text: string; data: any;
}
export interface Approval {
  id: string; sessionId: string; kind: 'plan' | 'stage' | 'decision' | 'tool'; title: string; detail: string;
  status: 'pending' | 'approved' | 'rejected' | 'cancelled' | 'expired'; note: string; createdAt: number; resolvedAt: number | null;
}
export interface TestRun {
  id: string; sessionId: string; taskId: string | null; command: string; exitCode: number | null;
  passed: number | null; failed: number | null; output: string; startedAt: number; durationMs: number; outcome: 'passed' | 'failed' | 'timeout' | 'interrupted';
}
export interface MemoryEntry {
  id: string; projectId: string; category: string; status: 'confirmed' | 'suggestion' | 'assumption' | 'rejected';
  title: string; content: string; source: string; updatedAt: number;
}
export interface Attachment { id: string; name: string; mime: string; path: string; size: number }

export const DEFAULTS: GlobalSettings = {
  mode: 'semi', durationMin: 60, maxCorrections: 3, maxExchanges: 60, maxCostUsd: 20, maxFailures: 3, idleTimeoutMin: 10,
  requirePlanApproval: false, commitAccepted: true, pmModel: '', pmEffort: 'medium', engineerModel: '',
  notifications: true, keepAwake: true, allowPaid: false, codexPath: '', ownerName: 'You', toolPaths: '', privatePaths: '',
};
export const MEMORY_CATEGORIES = ['Product vision', 'Target customers', 'Business requirements', 'Technical architecture', 'Design preferences',
  'Existing features', 'Decisions', 'Rejected approaches', 'Known issues', 'Development history', 'Completed assignments', 'Pending assignments',
  'Testing conventions', 'Repository', 'Dependencies', 'Owner instructions', 'Reference'];
