# Agent protocol

Agents never address each other through the owner. The engine delivers each message into the other agent's persistent session.

| Step | From -> to | Content |
| --- | --- | --- |
| plan | Studio -> Codex | Objective, owner instructions, relevant memory, repository facts |
| | Codex -> Studio | `message, assessment, tasks[], test_command, assumptions[], risks[], owner_question` |
| implement | Codex -> Claude | Task, acceptance criteria, testing, or review feedback; owner words verbatim |
| | Claude -> Codex | Report: findings, changes, files, tests, results, remaining issues, questions |
| verify | Studio | Runs the test command itself |
| review | Studio -> Codex | Claude's report (as a claim), Git diff, test result |
| | Codex -> Claude | `message, decision, evidence[], issues[], risks[], remaining_tasks[], owner_question, memory_notes[]` |
| update | Owner -> Codex | Owner instruction plus the partial diff |
| | Codex -> Studio | `message, decision, tasks[], engineer_brief, owner_question` |
| finalize | Codex -> owner | Check against the objective, then the closing report |

Review decisions: `accept`, `request_changes`, `request_tests`, `revise_plan`, `ask_owner`. Update decisions: `continue`, `answer_only`, `ask_owner`, `finish`.

## Rules

- Undelivered owner instructions are handled before any other dispatch. They are marked delivered only after the receiving turn completes.
- Persistent sessions receive only new information. If a session is lost, a short recap replaces the history.
- Each turn is one exchange. Identical test failures (3), corrections without changes (2), and corrections over the limit (default 3) go to the owner.
- Sign-in, billing and usage-limit errors block at once. Network errors retry with increasing delays up to the failure limit.

## Session status

`paused` and `stopped` are saved only after the agent was interrupted and its processes were checked by process ID and start time. If that fails, the status is `uncertain`, and Resume is refused until the leftover processes are terminated. After a restart, work that was running becomes `needs_recovery` and never resumes by itself.
