import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { cleanEnv, findTool, HOME, secretPaths } from './config.ts';
import { real } from './policy.ts';
import { TreeTracker } from './procs.ts';

const q = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
export function profile(writable: string[], network: boolean) {
  const w = [...writable, tmpdir(), '/private/tmp'].map(real);
  return `(version 1)(allow default)(deny file-write*)
(allow file-write* ${w.map(p => `(subpath ${q(p)})`).join(' ')} (literal "/dev/null") (literal "/dev/tty") (regex #"^/dev/fd/") (literal "/dev/dtracehelper"))
(deny file-read* ${secretPaths().map(p => `(subpath ${q(real(p))})`).join(' ')})
${network ? '' : '(deny network*)(allow network-bind network-inbound (local ip "localhost:*"))(allow network-outbound (remote ip "localhost:*"))'}`;
}
/** Folders the Flutter and Dart tools need to write to when a project uses them. */
export const flutterWritePaths = () => {
  const bin = findTool('flutter');
  return [...(bin ? [join(dirname(realpathSync(bin)), 'cache')] : []), ...['.pub-cache', '.dart-tool', '.dartServer', '.config/flutter', '.flutter'].map(p => join(HOME, p))];
};

export interface RunResult { exitCode: number | null; output: string; durationMs: number; outcome: 'passed' | 'failed' | 'timeout' | 'interrupted' }
/** Runs an independent verification command inside a macOS sandbox. */
export function runCommand(o: { command: string; cwd: string; writable: string[]; network: boolean; timeoutMs: number; onPid?: (pid: number) => void; onOutput?: () => void }) {
  const started = Date.now();
  let output = '', why: 'timeout' | 'interrupted' | null = null;
  const child = spawn('/usr/bin/sandbox-exec', ['-p', profile([o.cwd, ...o.writable], o.network), '/bin/zsh', '-f', '-c', o.command],
    { cwd: o.cwd, env: { ...cleanEnv(), CI: '1', NO_COLOR: '1' }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  const tree = child.pid ? new TreeTracker(child.pid) : null;
  if (child.pid) o.onPid?.(child.pid);
  const take = (b: Buffer) => { output = (output + b).slice(-200_000); o.onOutput?.(); };
  child.stdout.on('data', take); child.stderr.on('data', take);
  const stop = async (reason: 'timeout' | 'interrupted') => { why ??= reason; return tree ? tree.kill() : { verified: true, survivors: [] }; };
  const timer = setTimeout(() => void stop('timeout'), o.timeoutMs);
  const result = new Promise<RunResult>(res => {
    const finish = async (code: number | null) => {
      clearTimeout(timer); await tree?.kill(500).catch(() => {});
      res({ exitCode: code, output, durationMs: Date.now() - started, outcome: why ?? (code === 0 ? 'passed' : 'failed') });
    };
    child.on('error', e => { output += e.message; void finish(null); });
    child.on('exit', code => setTimeout(() => void finish(code), 80));
  });
  return { result, interrupt: () => stop('interrupted') };
}
/** Returns counts only when the output states them; otherwise null, never a guess. */
export function parseCounts(out: string): { passed: number | null; failed: number | null } {
  const t = out.replace(/\x1b\[[\d;]*m/g, '');
  const node = [t.match(/^(?:#|ℹ) pass (\d+)/m), t.match(/^(?:#|ℹ) fail (\d+)/m)];
  if (node[0] && node[1]) return { passed: +node[0][1], failed: +node[1][1] };
  const fl = [...t.matchAll(/\d\d:\d\d \+(\d+)(?: ~\d+)?(?: -(\d+))?:/g)].at(-1);
  if (fl) return { passed: +fl[1], failed: +(fl[2] ?? 0) };
  const line = t.match(/^\s*Tests:?\s+.*$/m)?.[0] ?? t.match(/^=+ .*(?:passed|failed).* =+$/m)?.[0];
  if (line) return { passed: +(line.match(/(\d+) passed/)?.[1] ?? 0), failed: +(line.match(/(\d+) failed/)?.[1] ?? 0) };
  return { passed: null, failed: null };
}
