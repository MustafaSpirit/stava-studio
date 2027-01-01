import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { dirs, cleanEnv } from './config.ts';
import type { Session } from './types.ts';
const run = promisify(execFile);

/** Hooks, pagers and fsmonitor are disabled so that repository content cannot run code through the Studio. */
const SAFE = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.pager=cat', '-c', 'commit.gpgsign=false'];
export async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await run('git', [...SAFE, ...args], { cwd, maxBuffer: 64 << 20, env: { ...cleanEnv(), GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' } });
  return stdout;
}
/** Uses the git directory recorded at creation, never the worktree's own (agent-writable) .git pointer. */
const wt = (s: Session, args: string[]) => git(s.worktree, [`--git-dir=${s.gitDir}`, `--work-tree=${s.worktree}`, ...args]);

export async function inspect(path: string) {
  try {
    const root = (await git(path, ['rev-parse', '--show-toplevel'])).trim();
    const [branch, head, status, remote, last] = await Promise.all([
      git(path, ['branch', '--show-current']), git(path, ['rev-parse', 'HEAD']), git(path, ['status', '--porcelain']),
      git(path, ['remote', 'get-url', 'origin']).catch(() => ''), git(path, ['log', '-1', '--format=%s (%cr)'])]);
    return { ok: true, root, branch: branch.trim(), head: head.trim(), dirty: status.split('\n').filter(Boolean).length, remote: remote.trim().replace(/\/\/[^@/]+@/, '//'), last: last.trim() };
  } catch (e: any) { return { ok: false, error: String(e.stderr || e.message).split('\n')[0] }; }
}
export async function createWorktree(repo: string, sessionId: string, slug: string) {
  const info = await inspect(repo);
  if (!info.ok) throw new Error(`This folder is not a Git repository with at least one commit: ${info.error}`);
  const worktree = join(dirs.worktrees, sessionId), branch = `studio/${slug}-${sessionId.slice(0, 6)}`;
  await git(repo, ['worktree', 'add', '-b', branch, worktree, 'HEAD']);
  const gitDir = (await git(worktree, ['rev-parse', '--absolute-git-dir'])).trim();
  return { worktree, branch, gitDir, baseCommit: info.head!, dirty: info.dirty! };
}
/** Stages everything in the isolated worktree and returns a tree hash identifying its exact content. */
export async function snapshot(s: Session) { await wt(s, ['add', '-A']); return (await wt(s, ['write-tree'])).trim(); }
export async function changes(s: Session, from = s.baseCommit) {
  if (!s.worktree || !existsSync(s.worktree)) return { files: [], diff: '' };
  await wt(s, ['add', '-A']);
  const [num, diff] = await Promise.all([wt(s, ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--numstat', from]), wt(s, ['diff', '--cached', '--no-ext-diff', '--no-textconv', from])]);
  const files = num.split('\n').filter(Boolean).map(l => { const [a, d, ...p] = l.split('\t'); return { path: p.join('\t'), added: a === '-' ? 0 : +a, removed: d === '-' ? 0 : +d }; });
  return { files, diff };
}
export async function commit(s: Session, message: string): Promise<string | null> {
  await wt(s, ['add', '-A']);
  if (!(await wt(s, ['diff', '--cached', '--name-only'])).trim()) return null;
  await wt(s, ['commit', '--no-verify', '-m', message]);
  return (await wt(s, ['rev-parse', 'HEAD'])).trim();
}
