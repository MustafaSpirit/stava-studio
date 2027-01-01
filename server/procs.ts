import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const run = promisify(execFile);

export interface Proc { pid: number; ppid: number; started: string; command: string }
export async function table(): Promise<Proc[]> {
  const { stdout } = await run('/bin/ps', ['-axo', 'pid=,ppid=,lstart=,command='], { maxBuffer: 32 << 20, env: { LC_ALL: 'C', PATH: '/bin:/usr/bin' } });
  return stdout.split('\n').flatMap(l => {
    const m = l.match(/^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/);
    return m ? [{ pid: +m[1], ppid: +m[2], started: m[3].replace(/\s+/g, ' '), command: m[4] }] : [];
  });
}
export const identify = async (pid: number) => (await table()).find(p => p.pid === pid);

/** Follows one process tree, remembering children even after they are re-parented. */
export class TreeTracker {
  seen = new Map<number, Proc>();
  root: number;
  timer: NodeJS.Timeout;
  constructor(root: number) {
    this.root = root;
    void this.scan().catch(() => {});
    this.timer = setInterval(() => void this.scan().catch(() => {}), 1500);
    this.timer.unref();
  }
  /** Refreshes the tree and returns the members that are really still alive (pid and start time both match). */
  async scan(): Promise<Proc[]> {
    const t = await table();
    const byPid = new Map(t.map(p => [p.pid, p]));
    const same = (p: Proc) => byPid.get(p.pid)?.started === p.started;
    const r = byPid.get(this.root);
    if (r && !this.seen.has(r.pid)) this.seen.set(r.pid, r);
    for (let grew = true; grew;) {
      grew = false;
      for (const p of t) {
        const parent = this.seen.get(p.ppid);
        if (!this.seen.has(p.pid) && parent && same(parent)) { this.seen.set(p.pid, p); grew = true; }
      }
    }
    return [...this.seen.values()].filter(same);
  }
  /** Terminates everything in the tree and reports whether that was verified. */
  async kill(graceMs = 2000): Promise<{ verified: boolean; survivors: Proc[] }> {
    clearInterval(this.timer);
    let alive = await this.scan();
    for (const sig of ['SIGTERM', 'SIGKILL'] as const) {
      for (const p of alive) try { process.kill(p.pid, sig); } catch { /* already gone */ }
      const until = Date.now() + graceMs;
      do { await new Promise(r => setTimeout(r, 120)); alive = await this.scan(); } while (alive.length && Date.now() < until);
      if (!alive.length) return { verified: true, survivors: [] };
    }
    return { verified: false, survivors: alive };
  }
  stop() { clearInterval(this.timer); }
}
