import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from './config.ts';
import { MEMORY_CATEGORIES } from './types.ts';
import type { Mode, Project, Task, TestRun } from './types.ts';

const S = { type: 'string' }, A = { type: 'array', items: S };
const obj = (properties: any) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const task = obj({ title: S, description: S, acceptance: A, testing: S });
const notes = { type: 'array', items: obj({ category: { type: 'string', enum: MEMORY_CATEGORIES }, title: S, content: S }) };
/** `message` comes first so that it can be streamed to the dashboard while the rest is still being written. */
export const schemas = {
  plan: obj({ message: S, assessment: S, tasks: { type: 'array', items: task }, test_command: S, assumptions: A, risks: A, owner_question: S }),
  review: obj({ message: S, decision: { type: 'string', enum: ['accept', 'request_changes', 'request_tests', 'revise_plan', 'ask_owner'] }, evidence: A, issues: A, risks: A, remaining_tasks: { type: 'array', items: task }, owner_question: S, memory_notes: notes }),
  update: obj({ message: S, assessment: S, decision: { type: 'string', enum: ['continue', 'answer_only', 'ask_owner', 'finish'] }, tasks: { type: 'array', items: task }, engineer_brief: S, owner_question: S }),
  final: obj({ message: S, satisfied: { type: 'boolean' }, further_tasks: { type: 'array', items: task }, summary: S, completed: A, incomplete: A, risks: A, recommendations: A, memory_notes: notes }),
};
export type PmKind = keyof typeof schemas;

export const pmInstructions = () => readFileSync(join(ROOT, 'PROJECT_MANAGER_INSTRUCTIONS.md'), 'utf8');
export const engineerInstructions = (p: Project) => `
# Your role in Stava Studio
You are the software engineer. An OpenAI Codex agent is your Project Manager and technical reviewer; the human is the Product Owner. Messages you receive come from the Project Manager unless marked PRODUCT OWNER. Product Owner instructions always take priority.

- Work only in the current directory. It is an isolated Git worktree of "${p.name}". Before your first change, read CLAUDE.md and AGENTS.md if they exist and follow the project's conventions. If the repository has .claude/rules or .claude/skills files covering the area you are changing, read those too.
- Implement the assigned subtask completely, and nothing beyond it. Protect existing behavior.
- Add or update tests where the project supports them, and run the relevant ones.
- Leave changes uncommitted. The Studio commits accepted work. Do not push, merge, deploy or publish.
- Commands run in a sandbox with limited network access, in the foreground. If something is refused, do not work around it; report it.
- If the Project Manager is wrong or a requirement is unclear, say so with technical reasons.
- Never read or print credentials.

Finish every turn with a concise report using these headings: Findings, Changes made, Files modified, Tests executed, Results, Remaining issues, Questions. State plainly anything you did not do or could not verify.`;

const MODE: Record<Mode, string> = {
  supervised: 'Supervised. The owner approves the plan and each subtask before work starts.',
  semi: 'Semi-autonomous. Proceed with the approved requirements. Set owner_question only for a significant decision.',
  autonomous: 'Autonomous. Decide independently within the authorized scope. Set owner_question only when you cannot responsibly continue.',
};
const list = (a: string[]) => a.map(x => `- ${x}`).join('\n') || '- none';
export const ownerBlock = (texts: string[]) => texts.length ? `\n\nPRODUCT OWNER INSTRUCTIONS (highest priority, verbatim):\n${texts.map(t => `"""\n${t}\n"""`).join('\n')}` : '';

export const planPrompt = (o: { project: Project; objective: string; mode: Mode; memory: string; repo: string; owner: string[]; docs: string }) => `NEW ASSIGNMENT from the Product Owner for project "${o.project.name}".

Objective, verbatim:
"""
${o.objective}
"""
${ownerBlock(o.owner)}${o.docs}

Management mode: ${MODE[o.mode]}

Repository: ${o.repo}
Configured test command: ${o.project.testCommand || 'none. Propose one in test_command, or leave it empty if the project has no automated tests.'}
(The Studio runs the test command itself, in a sandbox without network access, after each implementation.)

Project memory:
${o.memory}

Inspect the relevant code now, then produce the plan. In "message", address the Product Owner: your understanding, the approach and the subtasks in order, in a few sentences. Use an empty string for owner_question when no decision is needed.`;

export const assignPrompt = (t: Task, n: string, first: string, owner: string[], docs: string, interrupted: boolean) => `${first ? first + '\n\n' : ''}ASSIGNMENT ${n}: ${t.title}

${t.description}

Acceptance criteria:
${list(t.acceptance)}

Testing: ${t.testing || 'Run the relevant existing tests.'}${ownerBlock(owner)}${docs}${interrupted ? '\n\nYour previous turn was interrupted before it finished. First inspect the current state of the working tree with git status and git diff. Keep what is still correct, and do not repeat completed work.' : ''}`;

export const correctionPrompt = (title: string, attempt: number, max: number, feedback: string, issues: string[], owner: string[], docs: string, interrupted: boolean) => `REVIEW RESULT for "${title}" (correction ${attempt} of ${max}).

${feedback}${issues.length ? `\n\nIssues to resolve:\n${list(issues)}` : ''}${ownerBlock(owner)}${docs}${interrupted ? '\n\nYour previous turn was interrupted. Inspect the working tree before continuing.' : ''}`;

export const testSummary = (r: TestRun | undefined) => !r ? 'No test command is configured, so the Studio ran no independent tests.' :
  `Command: ${r.command}\nOutcome: ${r.outcome}, exit code ${r.exitCode ?? 'none'}${r.passed != null ? `, ${r.passed} passed, ${r.failed} failed` : ''}, ${(r.durationMs / 1000).toFixed(1)}s\nOutput (end):\n${r.output.slice(-6000)}`;

export const reviewPrompt = (o: { task: Task; report: string; files: string; diff: string; truncated: boolean; base: string; test: string; fyi: string[]; remaining: string[] }) => `REVIEW NEEDED: "${o.task.title}" (correction rounds so far: ${o.task.corrections}).

Acceptance criteria:
${list(o.task.acceptance)}

Claude's report (a claim to verify, not evidence):
"""
${o.report.slice(0, 12000)}
"""

Independent test run by the Studio:
${o.test}

Actual changes since the last accepted state:
${o.files || 'No files changed.'}

Git diff${o.truncated ? ` (shortened here. Run: git diff --cached ${o.base})` : ''}:
\`\`\`diff
${o.diff}
\`\`\`
${o.fyi.length ? `\nThe owner also told Claude directly:\n${list(o.fyi)}\n` : ''}
Remaining subtasks after this one: ${o.remaining.join('; ') || 'none'}

Read the surrounding source where needed, then decide. In "message", address Claude directly. Put concrete evidence in "evidence". Fill remaining_tasks only when decision is revise_plan; it then replaces every subtask that is not yet accepted, including this one.`;

export const updatePrompt = (o: { owner: string[]; docs: string; fyi: string[]; done: string[]; open: Task[]; state: string; files: string; diff: string; interrupted: boolean }) => `THE PRODUCT OWNER HAS INTERVENED. Automatic dispatch is suspended until you respond.${ownerBlock(o.owner)}${o.docs}${o.fyi.length ? `\n\nSaid directly to Claude:\n${list(o.fyi)}` : ''}

Current state: ${o.state}${o.interrupted ? ' Work was interrupted partway, so the changes below may be incomplete.' : ''}
Accepted subtasks (kept): ${o.done.join('; ') || 'none'}
Open subtasks:
${o.open.map(t => `- ${t.title}: ${t.description}\n  Criteria: ${t.acceptance.join(' | ')}`).join('\n') || '- none'}

Changes not yet accepted:
${o.files || 'none'}
\`\`\`diff
${o.diff}
\`\`\`

Assess the partial work against the new instruction. Choose:
- continue: return the COMPLETE revised list of open subtasks in "tasks", with updated requirements and criteria. It replaces the open list. Put the first instruction to Claude in engineer_brief, and say what to keep or change.
- answer_only: the owner only asked a question. The plan is unchanged; leave tasks empty.
- ask_owner: you need a decision; put it in owner_question.
- finish: nothing further is needed.
In "message", address the Product Owner.`;

export const finalPrompt = (o: { objective: string; tasks: string; files: string; test: string }) => `All subtasks are accepted. Check the overall assignment against the original objective and any later owner instructions.

Objective: """${o.objective}"""
Subtasks:
${o.tasks}
All changes in this assignment:
${o.files}
Last independent test run:
${o.test}

If something required is missing, set satisfied to false and give further_tasks. Otherwise set it to true and leave further_tasks empty. Write the closing report. In "message", tell the Product Owner what now works, how it was verified and what remains.`;

/** Extracts the value of "message" from JSON that may still be incomplete. */
export function partialMessage(json: string): string {
  const m = json.match(/"message"\s*:\s*"((?:[^"\\]|\\.)*)/s);
  if (!m) return '';
  let s = m[1].replace(/\\u[\da-fA-F]{0,3}$/, '');
  try { return JSON.parse(`"${s}"`); } catch { return ''; }
}
