import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { readFileSync, existsSync } from 'node:fs';
import { query } from '@anthropic-ai/claude-agent-sdk';
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { anthropicKey, claudeBinary, cleanEnv, DATA, dirs, ROOT, secretPaths } from '../config.ts';
import { getSettings } from '../db.ts';
import { TreeTracker } from '../procs.ts';
import { classify } from './types.ts';
import type { AgentError, AgentProvider, ErrorKind, Health, Turn, TurnRequest, TurnResult } from './types.ts';

const SETUP = `"${join(ROOT, 'bin/studio')}" key`;
const UNPAID = 'An API key is billed per use. Turn on "Allow paid API usage" in Settings to let Claude work.';
const KINDS: Record<string, ErrorKind> = { authentication_failed: 'auth', oauth_org_not_allowed: 'auth', account_on_hold: 'auth', verification_required: 'auth', billing_error: 'rate_limit', rate_limit: 'rate_limit', overloaded: 'network', server_error: 'network' };
const describe = (name: string, i: any) => String(i?.command ?? i?.file_path ?? i?.pattern ?? i?.path ?? (name === 'TodoWrite' ? `${i?.todos?.length ?? 0} checklist items` : '')).slice(0, 600);

export const claude: AgentProvider = {
  id: 'claude', label: 'Claude',
  startTurn(req: TurnRequest): Turn {
    const key = anthropicKey(), refused: AgentError | null = !key ? { kind: 'auth', message: 'No Anthropic API key has been added.' } : !req.allowPaid ? { kind: 'billing', message: UNPAID } : null;
    if (refused) return { result: Promise.resolve({ status: 'failed', text: '', error: refused, usage: { input: 0, cached: 0, output: 0, cost: null }, model: req.model }), interrupt: async () => ({ verified: true, detail: 'Claude had not started.' }) };
    let tree: TreeTracker | null = null, stopping = false, text = '', model = req.model, error: AgentError | undefined, finished = false;
    const usage = { input: 0, cached: 0, output: 0, cost: null as number | null };
    let costTotal = req.previousCostTotal ?? 0;
    const controller = new AbortController();
    let endInput!: () => void;
    const inputClosed = new Promise<void>(r => { endInput = r; });
    async function* input(): AsyncGenerator<SDKUserMessage> {
      const content: any[] = [{ type: 'text', text: req.prompt }];
      for (const a of req.attachments) if (a.mime.startsWith('image/')) content.push({ type: 'image', source: { type: 'base64', media_type: a.mime, data: readFileSync(a.path).toString('base64') } });
      yield { type: 'user', message: { role: 'user', content }, parent_tool_use_id: null } as SDKUserMessage;
      await inputClosed; // keeps the control channel open so that interrupt() and approvals work
    }
    const verdict = req.policy ?? (() => ({ action: 'deny' as const, reason: 'No tools in this turn.' }));
    const q = query({
      prompt: input(),
      options: {
        cwd: req.cwd, abortController: controller, env: { CLAUDE_CONFIG_DIR: dirs.claudeHome, ...cleanEnv(), ANTHROPIC_API_KEY: key, CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1', CLAUDE_AGENT_SDK_CLIENT_APP: 'stava-studio/0.1.0' },
        ...(req.sessionId ? { resume: req.sessionId } : {}), ...(req.model ? { model: req.model } : {}), ...(req.maxBudgetUsd ? { maxBudgetUsd: req.maxBudgetUsd } : {}),
        systemPrompt: { type: 'preset', preset: 'claude_code', append: req.instructions },
        tools: req.policy ? ['Read', 'Edit', 'Write', 'Glob', 'Grep', 'Bash', 'NotebookEdit', 'TodoWrite'] : [],
        settingSources: [], strictMcpConfig: true, permissionMode: 'default', includePartialMessages: true, settingsDelivery: 'initialize',
        sandbox: {
          enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: false, allowUnsandboxedCommands: true,
          network: { allowedDomains: req.allowedDomains ?? [], allowLocalBinding: true },
          filesystem: { allowWrite: req.writePaths ?? [], denyRead: secretPaths().filter(p => existsSync(p)) },
          // Claude needs the key to reach the model, but the commands it runs do not.
          credentials: { envVars: [{ name: 'ANTHROPIC_API_KEY', mode: 'deny' }] },
        },
        // The hook sees every call, including reads that would otherwise be allowed without asking.
        hooks: { PreToolUse: [{ hooks: [async (h: any) => {
          const v = verdict(h.tool_name, h.tool_input);
          return { hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: v.action, permissionDecisionReason: v.reason } };
        }] }] },
        canUseTool: async (name, toolInput) => {
          const v = verdict(name, toolInput);
          if (v.action === 'allow') return { behavior: 'allow', updatedInput: toolInput };
          if (v.action === 'deny' || !req.approve || stopping) return { behavior: 'deny', message: v.reason || 'Not permitted.' };
          const a = await req.approve(name, toolInput, v.reason);
          if (!a.ok) return { behavior: 'deny', message: `The Product Owner did not approve this.${a.note ? ` Note: ${a.note}` : ''} Do not try another way to do the same thing.` };
          return { behavior: 'allow', updatedInput: name === 'Bash' ? { ...toolInput, dangerouslyDisableSandbox: true } : toolInput };
        },
        spawnClaudeCodeProcess: o => {
          const c = spawn(o.command, o.args, { cwd: o.cwd, env: o.env as any, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
          c.stderr.resume();
          if (c.pid) { tree = new TreeTracker(c.pid); req.onPid(c.pid); }
          return c as any;
        },
      },
    });
    const result = (async (): Promise<TurnResult> => {
      let status: TurnResult['status'] = 'failed';
      try {
        for await (const m of q) {
          req.onEvent({ type: 'activity' });
          if (m.type === 'system' && m.subtype === 'init') { model = m.model; req.onSession(m.session_id); }
          else if (m.type === 'system' && (m as any).subtype === 'api_retry') {
            const x = m as any;
            // Waiting cannot fix a rejected sign-in, so report it after one retry instead of after several minutes.
            if (KINDS[x.error] === 'auth' && x.attempt >= 2) { error = { kind: 'auth', message: 'Anthropic rejected the API key.' }; controller.abort(); break; }
            req.onEvent({ type: 'notice', text: `Claude connection problem (${String(x.error).replaceAll('_', ' ')}), retry ${x.attempt} of ${x.max_retries}.` });
          } else if (m.type === 'stream_event') {
            const e: any = m.event;
            if (e.type === 'content_block_delta' && e.delta.type === 'text_delta') req.onEvent({ type: 'delta', itemId: 'live', text: e.delta.text });
          } else if (m.type === 'assistant') {
            if (m.error) error = { kind: KINDS[m.error] ?? 'other', message: m.message.content.map((c: any) => c.text ?? '').join(' ') || m.error };
            for (const c of m.message.content as any[]) {
              if (c.type === 'text' && c.text.trim() && !m.error) { text = c.text; req.onEvent({ type: 'message', itemId: 'live', text: c.text }); }
              if (c.type === 'tool_use') req.onEvent({ type: 'tool', itemId: c.id, name: c.name, summary: describe(c.name, c.input), status: 'running' });
            }
          } else if (m.type === 'user' && Array.isArray(m.message.content)) {
            for (const c of m.message.content as any[]) if (c.type === 'tool_result')
              req.onEvent({ type: 'tool', itemId: c.tool_use_id, name: '', summary: '', status: c.is_error ? 'failed' : 'done', output: (typeof c.content === 'string' ? c.content : (c.content ?? []).map((x: any) => x.text ?? '').join('\n')).slice(-4000) });
          } else if (m.type === 'rate_limit_event') {
            const i = m.rate_limit_info;
            if (i.status === 'rejected') error = { kind: 'rate_limit', message: 'Anthropic API limit reached.', resetsAt: i.resetsAt };
          } else if (m.type === 'result') {
            const u: any = m.usage;
            usage.input = (u?.input_tokens ?? 0) + (u?.cache_creation_input_tokens ?? 0) + (u?.cache_read_input_tokens ?? 0);
            usage.cached = u?.cache_read_input_tokens ?? 0; usage.output = u?.output_tokens ?? 0;
            const total = m.total_cost_usd ?? 0, prev = req.previousCostTotal ?? 0;
            usage.cost = total >= prev ? total - prev : total; costTotal = total;
            if (m.subtype === 'success' && !m.is_error) { status = 'completed'; text = m.result || text; error = undefined; }
            else if (m.subtype === 'error_max_budget_usd') error = { kind: 'budget', message: 'The session cost limit was reached.' };
            else error ??= { kind: classify((m as any).result ?? (m as any).errors?.join(' ') ?? ''), message: (m as any).result || (m as any).errors?.join(' ') || m.subtype };
            endInput(); break;
          }
        }
      } catch (e: any) { error ??= { kind: classify(e.message), message: e.message }; }
      endInput(); finished = true;
      try { q.close(); } catch { /* already closed */ }
      const k = await (tree as TreeTracker | null)?.kill(1500);
      if (k && !k.verified) req.onEvent({ type: 'notice', text: `Claude left processes running: ${k.survivors.map(p => p.pid).join(', ')}` });
      if (stopping) return { status: 'interrupted', text, usage, costTotal, model };
      return { status, text, error: status === 'completed' ? undefined : error ?? { kind: 'other', message: 'Claude ended without a result.' }, usage, costTotal, model };
    })();
    return {
      result,
      async interrupt() {
        stopping = true;
        let confirmed = false;
        if (!finished) await Promise.race([q.interrupt().then(() => { confirmed = true; }, () => {}), new Promise(r => setTimeout(r, 4000))]);
        await Promise.race([result, new Promise(r => setTimeout(r, 3000))]);
        endInput(); controller.abort();
        const k = await (tree as TreeTracker | null)?.kill() ?? { verified: true, survivors: [] };
        return { verified: k.verified, pids: k.survivors.map(p => p.pid), detail: confirmed ? 'Claude confirmed the interruption and all of its processes have exited.' : 'Claude processes were terminated and verified.' };
      },
    };
  },
  async health(deep): Promise<Health> {
    const checkedAt = Date.now(), bin = claudeBinary();
    if (!existsSync(bin)) return { ok: false, state: 'missing', detail: 'The Claude Agent SDK component is not installed. Run npm install.', checkedAt };
    if (!anthropicKey()) return { ok: false, state: 'signed_out', detail: 'Add an Anthropic API key. Usage is billed to your Anthropic Console account.', checkedAt, loginCommand: SETUP };
    if (!getSettings().allowPaid) return { ok: false, state: 'billing_off', detail: UNPAID, checkedAt };
    try {
      if (!deep) return { ok: true, state: 'connected', detail: 'API key saved, billed per use. Use Test to confirm with a real request.', checkedAt };
      const t = claude.startTurn({ cwd: DATA, prompt: 'Reply with the single word: ready', attachments: [], sessionId: null, instructions: '', model: getSettings().engineerModel, allowPaid: true, maxBudgetUsd: 0.5, onEvent() {}, onPid() {}, onSession() {} });
      const timer = setTimeout(() => void t.interrupt(), 60_000);
      const r = await t.result; clearTimeout(timer);
      if (r.status === 'completed') return { ok: true, state: 'connected', detail: `Real response received from ${r.model}.`, checkedAt, verifiedByRequest: true };
      const k = r.error?.kind;
      return { ok: false, state: k === 'auth' ? 'signed_out' : k === 'rate_limit' ? 'limited' : 'error', detail: r.error?.message ?? 'No response within 60 seconds.', checkedAt, loginCommand: k === 'auth' ? SETUP : undefined };
    } catch (e: any) { return { ok: false, state: 'error', detail: e.message, checkedAt }; }
  },
};
