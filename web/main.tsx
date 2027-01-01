import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Activity, BookOpen, ChartNoAxesColumn, FileText, FlaskConical, Folder, GitBranch, House, Moon, Plus, Settings as Gear, SquareKanban, Sun } from 'lucide-react';
import './style.css';
import { connect, useHash, useStore } from './store.ts';
import { Button, cx, Empty } from './ui.tsx';
import { Board, Dashboard, Git, Memory, NewAssignment, Projects, Reports, Sessions, Settings, Tests, Usage } from './pages.tsx';
import { SessionView } from './session.tsx';

const NAV: [string, string, any][] = [['', 'Dashboard', House], ['projects', 'Projects', Folder], ['sessions', 'Active sessions', Activity], ['board', 'Task board', SquareKanban], ['memory', 'Project memory', BookOpen], ['git', 'Git changes', GitBranch], ['tests', 'Test results', FlaskConical], ['reports', 'Reports', FileText], ['usage', 'Usage and costs', ChartNoAxesColumn], ['settings', 'Settings', Gear]];
function App() {
  const s = useStore(), [page, arg] = useHash(), [neu, setNew] = useState(false), [dark, setDark] = useState(localStorage.theme ? localStorage.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches);
  useEffect(connect, []);
  useEffect(() => { document.documentElement.classList.toggle('dark', dark); }, [dark]);
  if (!s.ready) return <Empty title="Connecting to the Studio">If this does not change, open Stava Studio again from Applications.</Empty>;
  const views: Record<string, any> = { '': <Dashboard onNew={() => setNew(true)} />, projects: <Projects />, sessions: <Sessions />, session: <SessionView key={arg} id={arg} />, board: <Board />, memory: <Memory key={arg} id={arg} />, git: <Git />, tests: <Tests />, reports: <Reports id={arg} />, usage: <Usage />, settings: <Settings /> };
  return <div className="flex h-full"><nav aria-label="Main" className="flex w-52 shrink-0 flex-col border-r border-line bg-panel"><div className="flex items-center gap-2.5 px-4 py-4"><img src="/icon.svg" alt="" className="size-7" /><span className="font-semibold tracking-tight">Stava Studio</span></div><div className="px-3 pb-3"><Button v="main" className="w-full" onClick={() => setNew(true)}><Plus size={14} />New assignment</Button></div>
    <ul className="flex-1 space-y-0.5 overflow-y-auto px-2">{NAV.map(([h, n, I]) => { const on = page === h || (h === 'sessions' && page === 'session'), run = s.sessions.filter(x => x.status === 'running').length; return <li key={h}><a href={'#/' + h} aria-current={on ? 'page' : undefined} className={cx('flex items-center gap-2.5 rounded-md px-2.5 py-1.5 text-[13px]', on ? 'bg-raise font-medium' : 'text-dim hover:bg-raise/60 hover:text-ink')}><I size={15} />{n}{h === '' && s.approvals.length > 0 && <span className="ml-auto rounded-full bg-warn-bg px-1.5 text-xs text-warn">{s.approvals.length}</span>}{h === 'sessions' && run > 0 && <span className="ml-auto rounded-full bg-good-bg px-1.5 text-xs text-good">{run}</span>}</a></li>; })}</ul>
    <div className="space-y-1.5 border-t border-line px-4 py-3 text-xs">{([['OpenAI', s.health.pm], ['Claude', s.health.engineer]] as const).map(([n, h]) => <a key={n} href="#/settings" title={h.detail} className="flex items-center gap-2"><span className={cx('size-2 rounded-full', h.ok ? 'bg-good' : h.state === 'checking' ? 'bg-faint' : 'bg-bad')} />{n}<span className="ml-auto text-faint">{h.ok ? 'Connected' : h.state === 'checking' ? 'Checking' : h.state === 'signed_out' ? 'Sign in' : h.state === 'billing_off' ? 'Billing off' : 'Problem'}</span></a>)}<button className="flex w-full items-center gap-2 pt-1 text-dim hover:text-ink" onClick={() => { localStorage.theme = dark ? 'light' : 'dark'; setDark(!dark); }}>{dark ? <Sun size={13} /> : <Moon size={13} />}{dark ? 'Light theme' : 'Dark theme'}</button></div></nav>
    <main className="relative min-w-0 flex-1">{!s.online && <p role="alert" className="absolute inset-x-0 top-0 z-20 bg-bad-bg py-1 text-center text-xs text-bad">Connection to the Studio was lost. Reconnecting.</p>}{views[page] ?? <Empty title="Page not found" />}</main>
    {neu && <NewAssignment onClose={() => setNew(false)} />}{s.toast && <p role="status" className={cx('fixed bottom-6 left-1/2 z-50 -translate-x-1/2 rounded-lg px-4 py-2 text-[13px] shadow-lg', s.toast.bad ? 'bg-bad text-panel' : 'bg-ink text-bg')}>{s.toast.text}</p>}</div>;
}
createRoot(document.getElementById('root')!).render(<App />);
