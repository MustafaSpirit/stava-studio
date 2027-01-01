import { realpathSync } from 'node:fs';
import { resolve, dirname, basename, join, sep } from 'node:path';
import { secretPaths, HOME } from './config.ts';

/**
 * First layer of control over the engineer's tools. It is a readable policy, not the security boundary:
 * shell text can always be obfuscated, so the operating-system sandbox underneath enforces file and network limits.
 */
export interface Verdict { action: 'allow' | 'ask' | 'deny'; reason: string }
const allow: Verdict = { action: 'allow', reason: '' };
const ask = (reason: string): Verdict => ({ action: 'ask', reason });
const deny = (reason: string): Verdict => ({ action: 'deny', reason });

export function real(p: string): string {
  let cur = resolve(p), tail = '';
  for (;;) {
    try { return tail ? join(realpathSync(cur), tail) : realpathSync(cur); }
    catch { const up = dirname(cur); if (up === cur) return resolve(p); tail = tail ? join(basename(cur), tail) : basename(cur); cur = up; }
  }
}
export const inside = (p: string, root: string) => { const a = real(p), b = real(root); return a === b || a.startsWith(b + sep); };
const SECRET_NAME = /(^|\/)(\.env(\.(?!example|sample|template)[^/]*)?|[^/]*\.(pem|p12|p8|jks|keystore|mobileprovision)|key\.properties|[^/]*service-?account[^/]*\.json|[^/]*adminsdk[^/]*\.json|id_(rsa|ed25519)[^/]*|credentials\.json)$/i;
export const isSecret = (p: string) => SECRET_NAME.test(p) || secretPaths().some(s => inside(p, s));

const GATED: [RegExp, string][] = [
  [/\bgit\b[^|;&]*\bpush\b[^|;&]*(--force|\s-f\b|\s\+)/, 'Force push'],
  [/\bgit\b[^|;&]*\bpush\b/, 'Push to a remote repository'],
  [/\bgit\b[^|;&]*\bmerge\b/, 'Merge branches'],
  [/\bgh\b\s+\w+/, 'GitHub command'],
  [/\b(firebase|vercel|netlify|wrangler|fly|heroku|eas|fastlane|shorebird)\b/, 'Deployment or publishing tool'],
  [/\b(gcloud|aws|az|kubectl|terraform|pulumi|helm|gsutil)\b/, 'Infrastructure tool'],
  [/\b(npm|pnpm|yarn|dart|flutter)\b[^|;&]*\bpublish\b/, 'Publish a package'],
  [/\b(npm|yarn)\s+(run\s+)?(deploy|release)\b/, 'Deployment script'],
  [/\b(deploy|release|publish)[\w-]*\.(sh|py|mjs|js|ts)\b/, 'Deployment or release script'],
  [/\b(drop\s+(table|database)|truncate\s+table)\b/i, 'Delete database content'],
  [/\b(sendmail|osascript|mail\s+-s)\b/, 'External communication or system automation'],
  [/\b(xcrun\s+(altool|notarytool|devicectl)|adb\s+install)\b/, 'Publish or install on a device'],
];
const SAFE_RM = /^(\.\/)?(build|dist|out|coverage|node_modules|\.dart_tool|\.cache|tmp|temp)(\/|$)/;

export function decide(tool: string, input: any, ctx: { worktree: string; readRoots: string[] }): Verdict {
  const path = input?.file_path ?? input?.notebook_path ?? input?.path;
  const abs = path ? resolve(ctx.worktree, String(path).replace(/^~(?=\/|$)/, HOME)) : ctx.worktree;
  switch (tool) {
    case 'TodoWrite': return allow;
    case 'Read': case 'Glob': case 'Grep': {
      if (isSecret(abs) || isSecret(real(abs))) return deny('Reading credential or secret files is not permitted.');
      return [ctx.worktree, ...ctx.readRoots].some(r => inside(abs, r)) ? allow : deny(`Reading outside the authorized project is not permitted: ${abs}`);
    }
    case 'Edit': case 'Write': case 'NotebookEdit': {
      if (!inside(abs, ctx.worktree)) return deny(`Writing outside the isolated worktree is not permitted: ${abs}`);
      if (/(^|\/)\.git(\/|$)/.test(abs.slice(ctx.worktree.length))) return deny('Editing Git internals is not permitted.');
      return isSecret(abs) ? ask('Create or change a credential file') : allow;
    }
    case 'Bash': {
      const cmd = String(input?.command ?? '');
      if (/(^|[\s;&|(])(sudo|su|doas)\s/.test(cmd)) return deny('Elevated privileges are not permitted.');
      if (input?.run_in_background) return deny('Background commands are disabled so that Pause and Stop can be verified. Run it in the foreground with a time limit.');
      for (const [re, why] of GATED) if (re.test(cmd)) return ask(why);
      if (/\bgit\b[^|;&]*\b(commit|checkout|switch|reset|rebase|stash|clean|worktree|branch\s+-[dD]|cherry-pick)\b/.test(cmd))
        return deny('The Studio owns branch and commit operations. Leave your changes uncommitted; accepted work is committed for you.');
      if (/\brm\s+(-\w*[rR]|--recursive)/.test(cmd)) {
        const targets = cmd.replace(/^.*?\brm\s+/s, '').split(/[;&|\n]/)[0].split(/\s+/).filter(t => t && !t.startsWith('-'));
        if (!targets.length || !targets.every(t => SAFE_RM.test(t) && !t.includes('..'))) return ask('Recursive deletion');
      }
      if (input?.dangerouslyDisableSandbox) return ask('Run outside the sandbox');
      return allow;
    }
    case 'SandboxNetworkAccess': return ask(`Connect to ${input?.host ?? 'an unlisted internet address'}`);
    default: return ask(`Use ${tool}`);
  }
}
