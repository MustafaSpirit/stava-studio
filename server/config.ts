import { mkdirSync, existsSync, chmodSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { join, dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const HOME = homedir();
export const DATA = process.env.STUDIO_HOME || join(HOME, '.stava-studio');
export const PORT = Number(process.env.STUDIO_PORT || 4318);
export const dirs = { worktrees: join(DATA, 'worktrees'), attachments: join(DATA, 'attachments'), reports: join(DATA, 'reports'), codexState: join(DATA, 'codex-state'), codexHome: join(DATA, 'codex'), claudeHome: join(DATA, 'claude') };
for (const d of [DATA, ...Object.values(dirs)]) mkdirSync(d, { recursive: true });
chmodSync(DATA, 0o700);

export function findCodex(custom = ''): string | null {
  const triple = process.arch === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin';
  let own = '';
  // The Codex version pinned by this project comes first: an outdated desktop app cannot use current models.
  try {
    const root = dirname(createRequire(createRequire(import.meta.url).resolve('@openai/codex/package.json')).resolve(`@openai/codex-${process.platform}-${process.arch}/package.json`));
    own = ['bin/codex', 'codex/codex'].map(f => join(root, 'vendor', triple, f)).find(existsSync) ?? '';
  } catch { /* not installed */ }
  for (const p of [custom, own, '/Applications/Codex.app/Contents/Resources/codex', '/opt/homebrew/bin/codex', '/usr/local/bin/codex', join(HOME, '.local/bin/codex')])
    if (p && existsSync(p)) return p;
  return null;
}
export const claudeBinary = () => join(ROOT, 'node_modules/@anthropic-ai', `claude-agent-sdk-${process.platform}-${process.arch}`, 'claude');

/** The key is saved by `bin/studio key` in a file only this user can read. Its value is never logged, returned by the API or stored in the database. */
export const KEY_FILE = join(DATA, 'anthropic-api-key');
export const anthropicKey = () => { try { return readFileSync(KEY_FILE, 'utf8').trim(); } catch { return ''; } };

/** Machine-specific settings. db.ts fills these in whenever settings are loaded or saved. */
export const machine = { toolPaths: '', privatePaths: '' };
const lines = (v: string) => v.split('\n').map(s => s.trim()).filter(Boolean).map(p => p.replace(/^~(?=\/|$)/, HOME)).map(p => isAbsolute(p) ? p : join(HOME, p));
const searchPath = () => [...new Set([dirname(process.execPath), ...lines(machine.toolPaths),
  ...['flutter/bin', 'development/flutter/bin', 'develop/flutter/bin', 'fvm/default/bin'].map(p => join(HOME, p)).filter(existsSync),
  '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'])];
export const findTool = (name: string) => searchPath().map(d => join(d, name)).find(existsSync) ?? null;

/** Whitelisted environment: API keys from the user's shell are never inherited. Each agent has its own sign-in folder, separate from other Codex and Claude installations. */
export function cleanEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of ['HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TMPDIR', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'JAVA_HOME', 'ANDROID_HOME'])
    if (process.env[k]) out[k] = process.env[k]!;
  out.HOME ||= HOME; out.LANG ||= 'en_US.UTF-8'; out.TMPDIR ||= tmpdir();
  out.PATH = searchPath().join(':');
  // Automated tests point the real agent programs at a local stand-in model server.
  if (process.env.STUDIO_TEST && process.env.STUDIO_TEST_ENV) Object.assign(out, JSON.parse(process.env.STUDIO_TEST_ENV));
  return out;
}

/** Locations agents and test commands may never read. Users add their own in Settings. */
const SECRET_PATHS = ['.ssh', '.aws', '.azure', '.gnupg', '.codex', '.netrc', '.npmrc', '.pypirc', '.git-credentials', '.config/gh', '.config/gcloud', '.config/configstore', '.docker', '.kube', '.claude.json', '.claude/.credentials.json', 'Library/Keychains']
  .map(p => join(HOME, p)).concat(join(DATA, 'studio.db'), KEY_FILE, dirs.codexHome);
export const secretPaths = () => [...SECRET_PATHS, ...lines(machine.privatePaths)];
