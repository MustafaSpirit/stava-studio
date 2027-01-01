# Security

## Report a vulnerability

Use **Report a vulnerability** on this repository's Security tab. Please do not open a public issue. Only the latest version receives fixes.

## Enforced by the operating system

- **Claude's commands** run in the Claude Agent SDK's macOS sandbox: writes only in the session worktree and configured folders, no listed credential locations, and network access only to domains you list or approve.
- **Test commands** run under `sandbox-exec` with the same idea, and with no external network. The one-time setup command may use the network.
- **Codex** runs its commands in its own read-only sandbox without network access.

## Enforced by the Studio

- Every Claude tool call is checked. Reading outside the project or opening credential files is denied. Claude gets file and shell tools only.
- These always ask you: push, force push, merge, GitHub commands, deploy and publish tools, infrastructure tools, recursive deletion, unlisted network hosts, and anything outside the sandbox. An approved command runs **outside the sandbox with your account's access**, once.
- Each session has its own worktree, so only one agent writes to a folder. Repository hooks are disabled for the Studio's own Git commands.
- The service listens on 127.0.0.1 and rejects foreign hosts, foreign origins and requests without its header.
- API keys in your shell environment are never passed to agents. A key you add is refused until you turn on **Allow paid API usage**.

## Credentials

- **Anthropic API key:** stored unencrypted in `~/.stava-studio/anthropic-api-key`, readable only by your macOS account. It is passed to the Claude process, and removed from the sandboxed commands Claude runs. It is not logged, shown in the dashboard or saved in the database.
- **Codex sign-in:** managed by Codex in `~/.stava-studio/codex`.
- Claude's file tools, its sandboxed commands and test commands cannot read either location. You can block more in **Settings > Private files and folders**.
- Memory entries that look like secrets are refused.

## Limits you should know

- The command checks read text and can be evaded; the sandbox is the real boundary.
- **Codex's read-only sandbox can read any file your account can read**, including credential files and the API key above. Its instructions forbid it, but nothing technical prevents it.
- Code and test output are sent to OpenAI and Anthropic under your accounts. Each provider's data terms apply.
- Text in a repository may try to manipulate an agent. Review the diff before merging.
- Any program running as you on this Mac can reach the local service. Do not expose its port to a network; it has no login.
- The Claude cost limit is an estimate checked by the Studio. Codex spending is not limited here. Set hard limits with the providers.
