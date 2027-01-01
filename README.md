# Stava Studio

A local macOS app in which an OpenAI Codex agent manages a Claude agent. You describe the outcome. Codex plans, assigns and reviews. Claude writes the code. You watch the conversation and can step in at any time.

**Beta.** The automated tests pass, but this public edition has not yet completed a full assignment with live, paid agents. The private version it is based on has. Expect rough edges, start with a test repository and a low spending limit, and review every branch before you merge it. Please [report problems](https://github.com/MustafaSpirit/stava-studio/issues).

![A finished assignment, shown with demo data](docs/screenshots/session.jpg)

## Before you install

- **It costs money.** Claude needs an Anthropic API key, which is billed per use. Codex uses your ChatGPT sign-in or an OpenAI API key. The Studio's cost limit is an estimate and covers Claude only, so also set a spending limit with each provider.
- **Codex can read any file your Mac account can read**, including credentials. It cannot write files, and it is told not to open credentials, but nothing technical stops it. Use a separate macOS account if that matters to you.
- **Your code is sent to OpenAI and Anthropic.**
- **macOS only.** The sandbox and launcher use macOS features. Tested on Apple silicon.

Read [SECURITY.md](SECURITY.md) for the full picture.

## Install

You need macOS, Git and [Node.js 24 or newer](https://nodejs.org).

```bash
git clone https://github.com/MustafaSpirit/stava-studio.git
cd stava-studio
bin/setup --launcher
```

This installs dependencies, builds the dashboard and adds **Stava Studio** to `~/Applications` and the Desktop. Leave out `--launcher` to skip the icon.

## Connect the agents

Sign in to Codex with ChatGPT, or add `--api-key` to use an OpenAI API key:

```bash
bin/studio codex-login
```

Add your Anthropic API key. It is not shown while you paste it:

```bash
bin/studio key
```

Open the dashboard:

```bash
bin/studio start
```

Then open **Settings**, turn on **Allow paid API usage**, save, and press **Test connection** on both agents. The Studio keeps these sign-ins separate from any other Codex or Claude installation on your Mac.

Claude subscription sign-in is not offered, because Anthropic does not allow third-party products to offer it without approval.

## Start an assignment

1. In **Projects**, add a folder that is a Git repository, with its test and setup commands.
2. Press **New assignment** and describe the outcome.
3. Choose a mode and limits. Supervised mode asks you before each stage and is the best place to begin.
4. Press **Start assignment**.

The result is a local branch named `studio/...`. Your own checkout is not edited, and nothing is merged or pushed.

## Step in

| Control | Effect |
| --- | --- |
| Project Manager, Claude, Both | Delivers your message when the current step ends |
| Intervene | Interrupts now, has the manager revise the plan, then continues |
| Pause / Resume | Interrupts and verifies that processes ended; Resume continues the same step |
| Stop | Ends the session. Nothing more is sent unless you press Resume |

## Commands

| Command | Purpose |
| --- | --- |
| `bin/studio start`, `stop`, `status` | Control the local service |
| `bin/studio key --remove` | Delete the saved Anthropic key from this Mac |
| `npm test` | Automated tests. No account or spending |
| `npm run build` | Rebuild the dashboard after changing `web/` |
| `npm run acceptance -- --spend` | Full run with real agents. Costs money |

Data is in `~/.stava-studio`. Set `STUDIO_HOME` and `STUDIO_PORT` to change the data folder and port (4318). Finished worktrees stay until you remove them with `git worktree remove`.

If a tool such as Flutter is not found, add its folder under **Settings > Extra tool folders**.

## Uninstall

Stop the Studio, then delete the project folder, `~/.stava-studio`, `~/Applications/Stava Studio.app` and its Desktop shortcut. Deleting the data folder also deletes unmerged worktrees, so check for work you want first.

## Extend it

[ARCHITECTURE.md](ARCHITECTURE.md) explains the design and how to add another AI provider. [AGENT_PROTOCOL.md](AGENT_PROTOCOL.md) lists the messages agents exchange. Edit `PROJECT_MANAGER_INSTRUCTIONS.md` to change how the manager behaves. To contribute, see [CONTRIBUTING.md](CONTRIBUTING.md).

## License and trademarks

[Apache License 2.0](LICENSE). Dependencies have their own terms; in particular, use of the Claude Agent SDK is governed by [Anthropic's Commercial Terms](https://www.anthropic.com/legal/commercial-terms).

This is an independent project. It is not made, endorsed or sponsored by OpenAI or Anthropic. Codex, ChatGPT, OpenAI, Claude and Anthropic are trademarks of their owners.
