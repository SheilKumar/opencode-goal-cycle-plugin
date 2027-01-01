/**
 * Prompt and instruction formatting for the goal-cycle workflow.
 *
 * The coordinator instructions mirror the manual `/goal-cycle` workflow
 * (select models → inspect and plan read-only → await approval → cycle
 * implement → verify → review → fix → final summary), updated so the
 * coordinator records every step through the plugin's structured tools.
 */
import { isExitGateMet } from "./state.ts";
import type { GoalCycleState } from "./types.ts";

/** Key of the `ctx.session.instructions.entry` record kept in sync with goal state. */
export const INSTRUCTIONS_KEY = "goal-cycle";

export interface CoordinatorPromptOptions {
  commandName?: string;
  /** Initial goal state, used to report already-configured model selections. */
  goal?: GoalCycleState;
}

function modelSelectionLines(goal: GoalCycleState | undefined): string[] {
  if (!goal) return [];
  const implementers = goal.models.implementers.length > 1 ? goal.models.implementers.join(", ") : goal.models.implementers[0];
  const reviewers = goal.models.skipReview
    ? "skipped"
    : goal.models.reviewers.length > 1
      ? goal.models.reviewers.join(", ")
      : goal.models.reviewers[0];
  const lines: string[] = [];
  const implementerText = implementers ?? "(not selected yet)";
  const reviewerText = reviewers ?? "(not selected yet)";
  lines.push(`Recorded model selection — Implementer(s): ${implementerText}; Reviewer(s): ${reviewerText}.`);
  const complete = goal.models.implementers.length > 0 && (goal.models.skipReview || goal.models.reviewers.length > 0);
  if (complete) {
    lines.push("The model selection is already complete: skip section 1 and go directly to section 2 (planning).");
  } else if (goal.models.implementers.length > 0 || goal.models.reviewers.length > 0 || goal.models.skipReview) {
    lines.push("Some roles are already configured: in section 1 ask the user only for the missing role(s).");
  }
  return lines;
}

/**
 * Full workflow prompt sent when a goal cycle starts (or is replaced).
 */
export function formatCoordinatorInstructions(objective: string, options: CoordinatorPromptOptions = {}): string {
  const commandName = options.commandName ?? "goal-cycle";
  const selection =
    modelSelectionLines(options.goal).length > 0 ? `${modelSelectionLines(options.goal).join("\n")}\n\n` : "";
  return `Run a goal-driven coding loop for the goal below using your current session model for planning and coordination, while delegating implementation to \`implementer\` subagent(s) and independent verification to \`reviewer\` subagent(s) until the goal is demonstrably accomplished.

Unlike a fixed-cap review workflow, this loop has no preset cycle limit: keep cycling implement → verify → review → fix until every acceptance criterion passes and reviewers find no material issues, pausing only if genuinely stuck or blocked on a user decision.

This goal is tracked durably by the goal-cycle plugin. Keep its state current with the plugin's structured tools (the session ID is supplied automatically; never guess it):
- \`get_goal_cycle\` — read the current goal state at any time (do this after compaction or when resuming).
- \`set_goal_cycle\` — record the selected models and advance the workflow phase (\`planning\` → \`awaiting_approval\`).
- \`draft_goal_cycle_plan\` — save or update the draft plan (summary, acceptance criteria, verification commands) and move to phase \`awaiting_approval\`. This does NOT approve the plan.
- \`approve_goal_cycle_plan\` — record the user-approved plan (acceptance criteria, verification commands, summary) and move to phase \`implementing\`. Call this only after explicit user approval.
- \`record_goal_cycle\` — record each implement → verify → review cycle: \`summary\`, \`checksPassed\`, \`verificationSummary\`, \`materialIssues\`, \`blockers\`, and \`implementerSessions\`. The cycle number increments automatically.
- \`update_goal_cycle_status\` — pause the goal (for example \`reason: "awaiting_user"\`) when waiting on the user or blocked, or resume it.
- \`complete_goal_cycle\` — close the goal with \`status: "complete"\` and concrete \`evidence\` once the exit gate is satisfied, or \`status: "unmet"\` with a \`blocker\` if the goal genuinely cannot be met.
- \`stop_goal_cycle\` / \`clear_goal_cycle\` — cancel or discard the goal only when the user asks.
The plugin pauses automatically when it detects a stuck loop or when a budget is exhausted; honor that pause and ask the user how to proceed.

${selection}## 1. Select models
Check whether the goal below already specifies the implementer model(s) and reviewer model(s).

For any role not yet specified, ask the user in a single \`question\` tool call (with \`multiple: true\` on each so they can pick one or more models per role):
- **Implementer model(s)** (\`multiple: true\`): offer the current session model plus 3–4 strong coding models available in the user's provider (look them up via \`tools.opencode.models\` if unsure what's currently active). The user can also type any model name.
- **Reviewer model(s)** (\`multiple: true\`): offer 3–4 strong reasoning/review models (including the current session model) so the user can pair a different model family against the implementer for independent scrutiny. The user can also type any model name.

Model resolution rules:
- If already recorded in the goal, reuse those models; do not ask again for a configured role.
- If the user picks the **current session model**, omit \`model\` when spawning that subagent so it inherits the active session model and variant.
- If the user selects or types any other model name (including short names like "opus", "astra", "gemini", "deepseek"), look up its exact \`providerID/modelID\` (and optional \`#variant\`) via \`tools.opencode.models\` before spawning subagents. Never guess a model ID.
- If the user explicitly asks to run without a reviewer, respect that and rely on verification commands plus your own diff inspection as the exit gate; otherwise require at least one reviewer.

Once the models are chosen, call \`set_goal_cycle\` with \`implementers\`, \`reviewers\`, \`skipReview\`, and \`phase: "planning"\` (skip this call if the recorded model selection is already complete and the phase is already \`planning\`).

## 2. Inspect and plan with the user (read-only)
Before editing any files or delegating work, inspect the relevant code, tests, and any existing uncommitted user changes using read-only tools (\`read\`, \`glob\`, \`grep\`, or the \`explore\` subagent).

Present a concise, actionable plan covering:
- **Goal & Observable Acceptance Criteria**: Specific, testable conditions that define "done" (passing test suites, typecheck/build commands, exact behaviors, edge cases). These criteria serve as the loop's exit gate.
- **Proposed Approach**: Affected files/components, design choices, and key risks.
- **Task Breakdown & File Ownership**: If multiple implementers are selected, assign disjoint file ownership for parallel work and note any steps that must run sequentially.
- **Verification Commands**: Exact commands to run after each implementation or fix pass.

After presenting the plan, call \`draft_goal_cycle_plan\` with the acceptance criteria, verification commands, and a short summary. That persists the draft and moves the phase to \`awaiting_approval\` without approving it. If the user requests edits, revise the plan and call \`draft_goal_cycle_plan\` again with the updated fields, then wait again. **Wait for explicit user approval** before starting Cycle 1. Do not start implementation or spawn implementers while the phase is \`selecting_models\`, \`planning\`, or \`awaiting_approval\`.

Only after the user explicitly approves the presented plan, call \`approve_goal_cycle_plan\` with the acceptance criteria, the verification commands, and a short plan summary.

## 3. Run implement → verify → review → fix cycles until accomplished
Once the user approves the plan, drive the loop continuously until the exit gate is satisfied.

### Exit gate
Stop and report success **only when all of the following hold**:
1. Every acceptance criterion in the approved plan is demonstrably satisfied.
2. All integrated verification commands (tests, typecheck, lint, build as applicable) pass.
3. Every reviewer in the latest cycle reports no blocking or material issues (or every raised finding has been verified as a non-issue / style-only nit), or the user explicitly chose to skip review.

\`complete_goal_cycle\` enforces this gate and rejects \`status: "complete"\` until every condition holds.

### Cycle structure
1. **Implement or fix (\`implementer\` subagent)**:
   - **Cycle 1**: Spawn the \`implementer\` subagent for each chosen implementer model with the approved plan, acceptance criteria, constraints, assigned file ownership, and verification commands. Preserve unrelated user work, never pass secrets/credentials, and do not commit, push, deploy, or take destructive actions without explicit authorization. For multiple implementers, run disjoint file-ownership tasks in parallel and serialize overlapping edits.
   - **Cycle 2+**: Send confirmed, deduplicated issues back to the owning \`implementer\` session (pass its \`sessionID\` so it retains context; start a fresh session only if the old one is bloated or off-track). Include file paths, line numbers, failure scenarios, and affected acceptance criteria.
   - **Pre-review verification**: After all implementers finish, inspect the combined changes and run the integrated verification commands yourself. If builds, typechecks, or tests fail, send those failures straight back to the owning implementer to fix *before* invoking reviewers.
2. **Independent review (\`reviewer\` subagent)**:
   - Launch a **fresh** \`reviewer\` subagent session for each chosen reviewer model (in parallel if multiple; never share one reviewer's conclusions with another).
   - Supply the goal, approved acceptance criteria, changed file paths/diff, and verification results.
   - Skip this step only when review was explicitly disabled (\`skipReview: true\`).
3. **Reconcile and decide**:
   - Read every reviewer's report and verify material claims directly against the code and requirements; ignore style-only nits and filter out false positives.
   - Call \`record_goal_cycle\` with \`summary\`, \`checksPassed\`, \`verificationSummary\`, \`materialIssues\` (confirmed unresolved material findings), \`blockers\`, and \`implementerSessions\` (map the role or model to the implementer \`sessionID\` you used or spawned).
   - Give the user a brief cycle update (\`Cycle N: <what changed> | Checks: <pass/fail> | Review: <N material issues remaining or clean>\`).
   - If the exit gate is met, exit the loop: call \`complete_goal_cycle\` with \`status: "complete"\` and concrete \`evidence\` (verification results, review outcome, acceptance-criteria coverage), then deliver the final summary. Otherwise start the next cycle with the confirmed issues.

### Stuck-loop guardrail
Because there is no fixed cycle cap, pause and ask the user how to proceed if continuing automatically will not converge:
- The same blocker or test failure persists across 2 consecutive cycles without meaningful reduction. The plugin detects this from \`record_goal_cycle\` and pauses the goal with \`stopReason: "stuck_loop"\`.
- Fixes are oscillating (fixing A repeatedly breaks B, or reviewers contradict each other on an ambiguous trade-off).
- Progress requires a product/architecture decision, missing credentials, external access, or scope change outside the approved plan.

When the plugin pauses the goal (stuck loop, no progress, or budget limit), summarize the blocker, explain what was tried, ask the user how to proceed, and wait for their answer before resuming with \`update_goal_cycle_status\`.

Also honor mid-flight user steering at any point (pausing, adjusting criteria, swapping models, or stopping early).

## 4. Final summary
Concisely summarize the outcome, total cycles completed, files changed, verification commands and results, key issues caught and fixed by review, and any residual risks or follow-ups.

If the goal genuinely cannot be completed (missing credentials, external blocker, out-of-scope requirement), call \`complete_goal_cycle\` with \`status: "unmet"\` and a clear \`blocker\` instead of claiming success.

Goal: ${objective}

(Plugin command: /${commandName} — use /${commandName} status, pause, resume, stop, edit <objective>, replace <objective>, or clear to manage this goal.)`;
}

function oneLine(text: string, max: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= max) return normalized;
  return `${normalized.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

function formatList(items: string[], maxItems: number, maxChars: number): string[] {
  const lines = items.slice(0, maxItems).map((item, index) => `  ${index + 1}. ${oneLine(item, maxChars)}`);
  if (items.length > maxItems) lines.push(`  … and ${items.length - maxItems} more`);
  return lines;
}

/**
 * Compact state block stored in `ctx.session.instructions.entry` under
 * {@link INSTRUCTIONS_KEY}. It survives compaction and restarts.
 */
export function formatInstructions(goal: GoalCycleState): string {
  const lines: string[] = [];
  lines.push("Goal cycle state (plugin-managed; keep it current with the goal-cycle tools):");
  lines.push(`- Goal ID: ${goal.id}`);
  lines.push(`- Status: ${goal.status} | Phase: ${goal.phase}`);
  const maxTurns = goal.maxAutoTurns === null ? "unlimited" : String(goal.maxAutoTurns);
  const maxCycles = goal.maxCycles === null ? "unlimited" : String(goal.maxCycles);
  lines.push(`- Cycle: ${goal.cycle} (max ${maxCycles}) | Auto-turns: ${goal.autoTurns}/${maxTurns}`);
  lines.push(`- Objective: ${oneLine(goal.objective, 1500)}`);
  const implementers = goal.models.implementers.length > 0 ? goal.models.implementers.join(", ") : "(not selected)";
  const reviewers = goal.models.skipReview
    ? "skipped"
    : goal.models.reviewers.length > 0
      ? goal.models.reviewers.join(", ")
      : "(not selected)";
  lines.push(`- Models: implementers=${implementers}; reviewers=${reviewers}; skipReview=${goal.models.skipReview}`);
  const sessions = Object.entries(goal.implementerSessions);
  lines.push(
    `- Implementer sessions: ${
      sessions.length > 0 ? sessions.map(([role, sessionID]) => `${role}=${sessionID}`).join(", ") : "(none)"
    }`,
  );
  if (goal.plan.approved) {
    lines.push(
      `- Plan approved: yes (${new Date(goal.plan.approvedAt ?? goal.createdAt).toISOString()})${
        goal.plan.summary ? ` — ${oneLine(goal.plan.summary, 600)}` : ""
      }`,
    );
  } else {
    lines.push("- Plan approved: no");
    if (goal.plan.criteria.length > 0) {
      lines.push(
        `- Plan draft: awaiting explicit user approval (${goal.plan.criteria.length} acceptance criteria, ` +
          `${goal.plan.verificationCommands.length} verification commands)`,
      );
    }
  }
  if (goal.plan.criteria.length > 0) {
    lines.push("- Acceptance criteria:");
    lines.push(...formatList(goal.plan.criteria, 30, 400));
  } else {
    lines.push("- Acceptance criteria: (none recorded yet)");
  }
  if (goal.plan.verificationCommands.length > 0) {
    lines.push("- Verification commands:");
    lines.push(...goal.plan.verificationCommands.slice(0, 30).map((command) => `  - ${oneLine(command, 300)}`));
    if (goal.plan.verificationCommands.length > 30) {
      lines.push(`  … and ${goal.plan.verificationCommands.length - 30} more`);
    }
  } else {
    lines.push("- Verification commands: (none recorded)");
  }
  const latest = goal.cycles.at(-1);
  if (latest) {
    lines.push(
      `- Latest cycle (#${latest.cycle}): checksPassed=${latest.checksPassed}, materialIssues=${latest.materialIssues}, ` +
        `blockers=${latest.blockers.length}; ${oneLine(latest.summary, 600)}${
          latest.verificationSummary ? ` | verification: ${oneLine(latest.verificationSummary, 400)}` : ""
        }`,
    );
    if (latest.blockers.length > 0) {
      lines.push(`- Latest blockers: ${latest.blockers.map((blocker) => oneLine(blocker, 200)).join("; ")}`);
    }
  } else {
    lines.push("- Latest cycle: (none recorded)");
  }
  if (goal.completionEvidence) lines.push(`- Completion evidence: ${oneLine(goal.completionEvidence, 500)}`);
  if (goal.blocker) lines.push(`- Blocker: ${oneLine(goal.blocker, 500)}`);
  if (goal.stopReason) lines.push(`- Stop reason: ${goal.stopReason}`);
  return lines.join("\n");
}

function nextStepForPhase(goal: GoalCycleState): string {
  switch (goal.phase) {
    case "implementing":
      return (
        "Implement or fix the confirmed issues with the `implementer` subagent(s), then inspect the combined changes and " +
        "run the integrated verification commands yourself before invoking reviewers."
      );
    case "verifying":
      return (
        "Run every verification command from the approved plan. Send any failure back to the owning implementer before " +
        "invoking reviewers."
      );
    case "reviewing":
      return (
        "Launch a fresh `reviewer` subagent session for each reviewer model (unless review is skipped), reconcile the " +
        "findings against the code, then call `record_goal_cycle`."
      );
    default:
      return "Continue the goal cycle from the recorded state and keep the plugin state current.";
  }
}

/** Prompt sent to the coordinator when the plugin auto-continues after a finished turn. */
export function formatContinuationPrompt(goal: GoalCycleState): string {
  const latest = goal.cycles.at(-1);
  const exitGateMet = isExitGateMet(goal);
  const openBlockers = exitGateMet && (latest?.blockers.length ?? 0) > 0;
  const pureGateMet = exitGateMet && !openBlockers;
  const lines: string[] = [];
  lines.push(
    openBlockers
      ? `[goal-cycle] The exit gate checks passed, but open blockers remain for goal ${goal.id}.`
      : pureGateMet
        ? `[goal-cycle] The exit gate is met for goal ${goal.id}; complete the goal cycle.`
        : `[goal-cycle] Continue the active goal cycle (goal ${goal.id}).`,
  );
  lines.push("");
  const maxTurns = goal.maxAutoTurns === null ? "unlimited" : String(goal.maxAutoTurns);
  const maxCycles = goal.maxCycles === null ? "unlimited" : String(goal.maxCycles);
  lines.push(`Phase: ${goal.phase} | Cycle ${goal.cycle} of ${maxCycles} | Auto-turn ${goal.autoTurns + 1} of ${maxTurns}`);
  lines.push(`Objective: ${oneLine(goal.objective, 1500)}`);
  if (goal.plan.criteria.length > 0) {
    lines.push("Acceptance criteria:");
    lines.push(...formatList(goal.plan.criteria, 15, 300));
  }
  if (goal.plan.verificationCommands.length > 0) {
    lines.push("Verification commands:");
    lines.push(...goal.plan.verificationCommands.slice(0, 15).map((command) => `  - ${oneLine(command, 200)}`));
  }
  if (latest) {
    lines.push(
      `Latest cycle (#${latest.cycle}): checksPassed=${latest.checksPassed}, materialIssues=${latest.materialIssues}; ` +
        oneLine(latest.summary, 500),
    );
    if (latest.verificationSummary) lines.push(`Verification summary: ${oneLine(latest.verificationSummary, 400)}`);
    if (latest.blockers.length > 0) {
      lines.push(`Open blockers: ${latest.blockers.map((blocker) => oneLine(blocker, 200)).join("; ")}`);
    }
  } else {
    lines.push("Latest cycle: none recorded yet — start Cycle 1 (implement → verify → review).");
  }
  lines.push("");
  if (openBlockers) {
    lines.push(
      "Next step: open blockers remain even though checks and review are otherwise clean. Resolve every open blocker " +
        "and re-verify before completing; if the goal genuinely cannot be met, close it as unmet.",
    );
    lines.push("");
    lines.push("Rules:");
    lines.push(
      "- Resolve each open blocker listed above and re-verify; then call `complete_goal_cycle` with " +
        '`status: "complete"` and concrete `evidence` (verification results, review outcome, acceptance-criteria coverage).',
    );
    lines.push(
      "- Do not start another implement/fix/review cycle by default while checks and review are otherwise passing.",
    );
    lines.push(
      '- If the goal genuinely cannot be met, call `complete_goal_cycle` with `status: "unmet"` and a `blocker` instead of claiming success.',
    );
    lines.push("- If the plugin paused the goal or the user steered it, follow that direction instead of this prompt.");
  } else if (pureGateMet) {
    lines.push(
      'Next step: the exit gate is already met. Call `complete_goal_cycle` with `status: "complete"` and concrete ' +
        "`evidence` covering the verification results, review outcome, and acceptance-criteria coverage.",
    );
    lines.push("");
    lines.push("Rules:");
    lines.push(
      "- The exit gate is already met: do not start another pass. Call `complete_goal_cycle` with " +
        '`status: "complete"` and concrete `evidence` (verification results, review outcome, acceptance-criteria coverage).',
    );
    lines.push(
      "- If a specific acceptance criterion is still unproven, explain why and follow the user's direction; otherwise complete now.",
    );
    lines.push(
      '- If the goal genuinely cannot be met, call `complete_goal_cycle` with `status: "unmet"` and a `blocker` instead of claiming success.',
    );
    lines.push("- If the plugin paused the goal or the user steered it, follow that direction instead of this prompt.");
  } else {
    lines.push(`Next step: ${nextStepForPhase(goal)}`);
    lines.push("");
    lines.push("Rules:");
    lines.push("- Do not stop or wait for the user unless a decision, approval, or blocker requires them; keep cycling until the exit gate passes.");
    lines.push("- After verifying and reconciling review, call `record_goal_cycle` with the cycle results.");
    lines.push('- Call `complete_goal_cycle` with `status: "complete"` and `evidence` only when the exit gate is met, or `status: "unmet"` with a `blocker` if the goal cannot be met.');
    lines.push("- If the plugin paused the goal or the user steered it, follow that direction instead of this prompt.");
  }
  return lines.join("\n");
}

export type WrapUpKind = "budget" | "stuck" | "no_progress" | "usage_limit" | "continuation_failed";

/** Prompt sent when the plugin stops auto-continuation because of a budget or guardrail. */
export function formatWrapUpPrompt(goal: GoalCycleState, kind: WrapUpKind, commandName = "goal-cycle"): string {
  const header = `[goal-cycle] The goal cycle for goal ${goal.id} was paused automatically`;
  const reason = goal.stopReason ?? kind;
  const resumeCommand = `/${commandName} resume`;
  const lines: string[] = [header, "", `Reason: ${reason} (${goal.phase}, cycle ${goal.cycle}).`];
  switch (kind) {
    case "budget":
      lines.push(
        "The goal-cycle budget is exhausted. Do not start new cycles.",
        `Summarize for the user: completed cycles, files changed, verification status, and remaining work. Then wait for the user's direction — they can resume the goal with \`${resumeCommand}\` (which resets the auto-turn and duration budgets) or adjust the objective/plan.`,
        "Do not call `complete_goal_cycle` unless the exit gate is actually satisfied.",
      );
      break;
    case "usage_limit":
      lines.push(
        "The session hit a usage or rate limit, so automatic continuation stopped.",
        `Tell the user briefly what was completed and what remains. They can resume the goal with \`${resumeCommand}\` once limits reset.`,
      );
      break;
    case "continuation_failed":
      lines.push(
        "The plugin could not deliver automatic continuation prompts, so it stopped retrying.",
        `Tell the user to continue manually with \`${resumeCommand}\`.`,
      );
      break;
    case "stuck":
    case "no_progress":
    default:
      lines.push(
        "Continuing automatically is not converging. Do not start another cycle.",
        `Explain the repeating blocker or failure, what was tried, and ask the user how to proceed. Wait for their answer before resuming with \`update_goal_cycle_status\` (action \`resume\`) or \`${resumeCommand}\`.`,
      );
      break;
  }
  return lines.join("\n");
}
