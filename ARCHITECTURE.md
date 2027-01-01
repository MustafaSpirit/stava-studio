# Architecture

```
Browser (React) --HTTP + Server-Sent Events--> Node service on 127.0.0.1:4318
                                                 |-- Engine: one Runner per active session
                                                 |     |-- codex app-server (JSON-RPC, stdio), read-only
                                                 |     |-- Claude Agent SDK, sandboxed
                                                 |     `-- test command in sandbox-exec
                                                 |-- SQLite (sessions, events, tasks, memory, usage)
                                                 `-- Git worktree per session
```

| File | Responsibility |
| --- | --- |
| `server/engine.ts` | Workflow, intervention, limits, approvals, recovery |
| `server/agents/` | `AgentProvider` interface and the Codex and Claude adapters |
| `server/policy.ts` | What the engineer may do, must ask for, or may not do |
| `server/runner.ts` | Sandboxed independent test runs |
| `server/procs.ts` | Process tracking and verified termination |
| `server/git.ts` | Worktrees, diffs and local commits |
| `server/memory.ts` | Project memory, search and context selection |
| `server/prompts.ts` | Messages and structured response formats |
| `server/main.ts` | Local HTTP API |
| `web/` | Dashboard |

## Decisions

- **Codex app-server, from the version pinned in this project.** It offers persistent threads, streaming and `turn/interrupt`. The Studio sets its own `CODEX_HOME`, so its sign-in and settings are separate from any other Codex installation. OpenAI labels this interface experimental, so run `npm test` after changing the pinned version.
- **Claude Agent SDK.** It offers session resume, `interrupt()`, per-tool permission callbacks and an OS sandbox. It uses an Anthropic API key and its own `CLAUDE_CONFIG_DIR`. User and project Claude settings are not loaded, so their allow rules and hooks cannot widen access. Claude is told to read `CLAUDE.md` and `AGENTS.md` itself.
- **The Studio runs the tests.** The manager receives those results separately from Claude's report.
- **State machine with saved steps.** `plan -> assign -> implement -> verify -> review -> ... -> finalize`, with `update` whenever the owner speaks. Every step is saved, so Pause, restart and Resume share one path.
- **Node runs the TypeScript server directly.** Node 24 is required. Its built-in SQLite module is still marked experimental.

## Adding a provider

Implement `AgentProvider` (`startTurn`, `health`) in `server/agents/` and pass it to `Engine` in `server/main.ts`. A manager must support structured JSON output; an engineer must honour `policy` and `approve`. Return a `billing` error, before sending any request, when a paid credential is in use and `allowPaid` is false. `server/agents/mock.ts` is the smallest example, and `tests/adapters.test.ts` shows how to test an adapter without an account.
