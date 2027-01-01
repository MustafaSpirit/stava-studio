import { useEffect, useId, useRef } from 'react';
import type { ReactNode, ButtonHTMLAttributes } from 'react';
import Markdown from 'react-markdown';
import gfm from 'remark-gfm';
import { X } from 'lucide-react';
import type { Session } from './store.ts';

export const cx = (...a: any[]) => a.filter(Boolean).join(' ');
const V = { main: 'bg-accent text-accent-ink hover:opacity-90', plain: 'border border-line bg-panel hover:bg-raise', quiet: 'text-dim hover:bg-raise hover:text-ink', bad: 'border border-bad/50 text-bad hover:bg-bad-bg', good: 'border border-good/50 text-good hover:bg-good-bg' };
export const Button = ({ v = 'plain', className, ...p }: ButtonHTMLAttributes<HTMLButtonElement> & { v?: keyof typeof V }) =>
  <button type="button" {...p} className={cx('inline-flex h-8 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-md px-3 text-[13px] font-medium transition-colors disabled:opacity-40', V[v], className)} />;
const field = 'w-full rounded-md border border-line bg-panel px-2.5 py-1.5 text-[13px] text-ink placeholder:text-faint';
export const Input = (p: any) => <input {...p} className={cx(field, 'h-8', p.className)} />;
export const Area = (p: any) => <textarea {...p} className={cx(field, p.className)} />;
export const Select = (p: any) => <select {...p} className={cx(field, 'h-8', p.className)} />;
export const Field = ({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) =>
  <label className="block"><span className="mb-1 block text-[13px] font-medium">{label}</span>{children}{hint && <span className="mt-1 block text-xs text-faint">{hint}</span>}</label>;
export const Check = ({ label, hint, checked, onChange }: { label: string; hint?: string; checked: boolean; onChange: (v: boolean) => void }) =>
  <label className="flex items-start gap-2.5"><input type="checkbox" className="mt-0.5 size-4 accent-[var(--accent)]" checked={checked} onChange={e => onChange(e.target.checked)} /><span><span className="block text-[13px] font-medium">{label}</span>{hint && <span className="block text-xs text-faint">{hint}</span>}</span></label>;
export const Panel = ({ children, className }: { children: ReactNode; className?: string }) => <section className={cx('rounded-lg border border-line bg-panel', className)}>{children}</section>;
export const Empty = ({ title, children }: { title: string; children?: ReactNode }) => <div className="px-6 py-12 text-center"><p className="font-medium">{title}</p><div className="mx-auto mt-1 max-w-md text-[13px] text-dim">{children}</div></div>;
export const Md = ({ children }: { children: string }) => <div className="md break-words"><Markdown remarkPlugins={[gfm]} components={{ a: p => <a href={p.href} target="_blank" rel="noreferrer noopener">{p.children}</a>, img: () => null }}>{children}</Markdown></div>;

export const ST: Record<Session['status'], [string, string]> = {
  running: ['Running', 'text-good bg-good-bg'], pausing: ['Pausing, not yet verified', 'text-warn bg-warn-bg'], paused: ['Paused', 'text-dim bg-raise'], stopping: ['Stopping, not yet verified', 'text-warn bg-warn-bg'], stopped: ['Stopped', 'text-dim bg-raise'],
  awaiting_owner: ['Needs you', 'text-warn bg-warn-bg'], blocked: ['Blocked', 'text-bad bg-bad-bg'], completed: ['Completed', 'text-good bg-good-bg'], failed: ['Failed', 'text-bad bg-bad-bg'], needs_recovery: ['Needs recovery', 'text-warn bg-warn-bg'], uncertain: ['State uncertain', 'text-bad bg-bad-bg'],
};
export const Status = ({ s }: { s: Session['status'] }) => <span className={cx('inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium', ST[s][1])}>{s === 'running' && <span className="live size-1.5 rounded-full bg-current" />}{ST[s][0]}</span>;
export const mins = (ms: number) => { const s = Math.max(0, Math.floor(ms / 1000)), h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60; return h ? `${h}h ${m}m` : `${m}m ${String(s % 60).padStart(2, '0')}s`; };
export const when = (t: number) => new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
export const clock = (t: number) => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
export const k = (n: number) => n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n);

export function Dialog({ title, onClose, children, wide }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null), id = useId();
  useEffect(() => { ref.current?.showModal(); }, []);
  return <dialog ref={ref} aria-labelledby={id} onClose={onClose} className={cx('m-auto max-h-[90vh] w-full rounded-xl border border-line bg-panel p-0 text-ink shadow-2xl backdrop:bg-black/40', wide ? 'max-w-2xl' : 'max-w-md')}>
    <header className="sticky top-0 z-10 flex items-center justify-between border-b border-line bg-panel px-5 py-3"><h2 id={id} className="text-[15px] font-semibold">{title}</h2><Button v="quiet" className="w-8 px-0!" aria-label="Close" onClick={() => ref.current?.close()}><X size={16} /></Button></header>
    <div className="p-5">{children}</div></dialog>;
}
export function Diff({ text }: { text: string }) {
  if (!text) return <Empty title="No changes yet">File changes appear here as Claude works.</Empty>;
  const files = text.split(/^(?=diff --git )/m).filter(Boolean);
  return <div className="space-y-3">{files.map((f, i) => { const name = f.match(/^\+\+\+ b\/(.*)$/m)?.[1] ?? f.match(/^diff --git a\/(.*?) b\//)?.[1] ?? 'File', lines = f.split('\n'), at = lines.findIndex(l => l.startsWith('@@'));
    return <details key={name + i} open={files.length < 12} className="overflow-hidden rounded-lg border border-line bg-panel"><summary className="cursor-pointer border-b border-line px-3 py-2 font-mono text-xs font-medium">{name}</summary>
      <pre className="overflow-x-auto py-1 font-mono text-xs leading-5">{(at < 0 ? ['Binary or metadata change'] : lines.slice(at, at + 1500)).map((l, j) => <div key={j} className={cx('w-max min-w-full px-3', l[0] === '+' ? 'bg-good-bg text-good' : l[0] === '-' ? 'bg-bad-bg text-bad' : l.startsWith('@@') ? 'text-faint' : '')}>{l || ' '}</div>)}</pre></details>; })}</div>;
}
