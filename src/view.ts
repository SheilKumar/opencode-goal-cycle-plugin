/**
 * Pure presentation helpers shared by the server (status/history reports) and
 * the TUI (sidebar block and dialogs).
 */
import { elapsedMs, isResumableGoal } from "./state.ts";
import type {
  GoalCycleArchiveEntry,
  GoalCyclePhase,
  GoalCycleState,
  GoalCycleStatus,
} from "./types.ts";

/** A closed goal stays visible in the sidebar for this long after it closed. */
export const RECENT_CLOSED_WINDOW_MS = 5 * 60_000;

export const SIDEBAR_DETAIL_MAX_CHARS = 76;
export const DIALOG_DETAIL_MAX_CHARS = 160;

export function truncateLine(text: string, max: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= max) return normalized;
  return `${normalized.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

/** Format a duration in ms as `45s`, `2m 05s`, or `1h 02m`. */
export function formatElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const seconds = totalSeconds % 60;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const minutes = totalMinutes % 60;
  const hours = Math.floor(totalMinutes / 60);
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, "0")}m`;
  if (totalMinutes > 0) return `${totalMinutes}m ${String(seconds).padStart(2, "0")}s`;
  return `${seconds}s`;
}

export function goalStatusBadge(status: GoalCycleStatus): string {
  switch (status) {
    case "budgetLimited":
      return "BUDGET LIMITED";
    case "usageLimited":
      return "USAGE LIMITED";
    default:
      return status.toUpperCase();
  }
}

/** Compact label used by the prompt-footer pill, modelled after the built-in /goal indicator. */
export function promptStatusLabel(status: GoalCycleStatus): string {
  switch (status) {
    case "active":
      return "goal";
    case "paused":
      return "goal paused";
    case "budgetLimited":
    case "usageLimited":
      return "goal limited";
    case "complete":
      return "goal met";
    case "unmet":
      return "goal unmet";
    case "cancelled":
      return "goal cancelled";
  }
}

export type GoalStatusColor = "active" | "paused" | "limited" | "complete" | "unmet" | "cancelled";

export function goalStatusColor(goalOrStatus: GoalCycleStatus): GoalStatusColor {
  switch (goalOrStatus) {
    case "active":
      return "active";
    case "paused":
    case "complete":
    case "unmet":
    case "cancelled":
      return goalOrStatus;
    default:
      return "limited";
  }
}

function phaseLabel(goal: GoalCycleState): string {
  if (goal.status === "paused") return "paused";
  return goal.phase.replace(/_/g, " ");
}

function isRecentlyClosed(goal: GoalCycleState, now: number): boolean {
  if (goal.closedAt === null) return false;
  return now - goal.closedAt <= RECENT_CLOSED_WINDOW_MS;
}

export function isGoalVisibleInSidebar(goal: GoalCycleState | null, now: number): goal is GoalCycleState {
  if (!goal) return false;
  if (goal.closedAt === null) return true;
  return isRecentlyClosed(goal, now);
}

export interface SidebarViewModel {
  goalID: string;
  status: GoalCycleStatus;
  color: GoalStatusColor;
  badge: string;
  phase: string;
  /** e.g. `Goal Cycle · ACTIVE` */
  header: string;
  /** e.g. `implementing · Cycle 2 · 3 auto-turns · 1m 20s` */
  summaryLine: string;
  /** e.g. `Impl: a, b · Rev: skipped` */
  modelsLine: string;
  /** Latest cycle summary, stop reason, or objective (already truncated). */
  detailLine: string;
  /** Secondary detail (blocker, evidence, or objective when a stop reason is shown). */
  detailLine2: string | null;
}

export interface PromptStatusViewModel {
  goalID: string;
  status: GoalCycleStatus;
  color: GoalStatusColor;
  label: string;
  progress: string;
  /** Full single-line text rendered in the prompt footer, e.g. `◎ goal · implementing · cycle 2 · 1m 20s`. */
  text: string;
}

/**
 * Build the compact prompt-footer status pill, or null when the session has no
 * goal or the goal closed too long ago to keep showing.
 */
export function buildPromptStatusView(goal: GoalCycleState | null, now: number): PromptStatusViewModel | null {
  if (!isGoalVisibleInSidebar(goal, now)) return null;
  const label = promptStatusLabel(goal.status);
  const parts: string[] = [];
  const closed = goal.status === "complete" || goal.status === "unmet" || goal.status === "cancelled";
  if (!closed) parts.push(goal.phase.replace(/_/g, " "));
  parts.push(`cycle ${goal.cycle}`);
  parts.push(formatElapsed(elapsedMs(goal, now)));
  const progress = parts.join(" · ");
  return {
    goalID: goal.id,
    status: goal.status,
    color: goalStatusColor(goal.status),
    label,
    progress,
    text: `◎ ${label} · ${progress}`,
  };
}

export interface GoalDetailView {
  goalID: string;
  status: GoalCycleStatus;
  color: GoalStatusColor;
  header: string;
  statusLine: string;
  objective: string;
  lines: string[];
  canPause: boolean;
  canResume: boolean;
  canClear: boolean;
}

/** Build the detail-dialog view model for a goal. */
export function buildGoalDetailView(goal: GoalCycleState, now: number): GoalDetailView {
  const maxTurns = goal.maxAutoTurns === null ? "unlimited" : String(goal.maxAutoTurns);
  const maxCycles = goal.maxCycles === null ? "unlimited" : String(goal.maxCycles);
  const lines: string[] = [];
  lines.push(
    `Cycle ${goal.cycle} (max ${maxCycles}) · Auto-turns ${goal.autoTurns}/${maxTurns} · ` +
      `Elapsed ${formatElapsed(elapsedMs(goal, now))}`,
  );
  lines.push(`Models: ${formatModelsLine(goal)}`);
  lines.push(
    goal.plan.approved
      ? `Plan: approved · ${goal.plan.criteria.length} acceptance criteria · ${goal.plan.verificationCommands.length} verification command(s)`
      : goal.plan.criteria.length > 0
        ? `Plan: draft awaiting approval · ${goal.plan.criteria.length} acceptance criteria · ${goal.plan.verificationCommands.length} verification command(s)`
        : "Plan: not drafted yet",
  );

  const latest = goal.cycles.at(-1);
  if (latest) {
    const checks = latest.checksPassed ? "checks passed" : "checks failed";
    const issues = latest.materialIssues === 0 ? "review clean" : `${latest.materialIssues} material issue(s)`;
    lines.push(
      truncateLine(`Latest cycle (#${latest.cycle}): ${checks} · ${issues} · ${latest.summary}`, DIALOG_DETAIL_MAX_CHARS),
    );
  } else {
    lines.push("Latest cycle: none recorded yet");
  }

  switch (goal.status) {
    case "paused":
      lines.push(`Stop reason: ${goal.stopReason ?? "paused"}`);
      break;
    case "budgetLimited":
    case "usageLimited":
      lines.push(`Stop reason: ${goal.stopReason ?? goal.status}`);
      break;
    case "complete":
      lines.push(
        truncateLine(`Evidence: ${goal.completionEvidence ?? latest?.summary ?? "exit gate passed"}`, DIALOG_DETAIL_MAX_CHARS),
      );
      break;
    case "unmet":
      lines.push(truncateLine(`Blocker: ${goal.blocker ?? "blocker not recorded"}`, DIALOG_DETAIL_MAX_CHARS));
      break;
    case "cancelled":
      lines.push(`Stop reason: ${goal.stopReason ?? "stopped"}`);
      break;
    default:
      if (latest && !latest.checksPassed) {
        lines.push(
          `Checks failing${latest.blockers.length > 0 ? ` · ${latest.blockers.length} blocker(s)` : ""}`,
        );
      } else if (latest && latest.materialIssues > 0) {
        lines.push(`${latest.materialIssues} material issue(s) open`);
      }
      break;
  }

  return {
    goalID: goal.id,
    status: goal.status,
    color: goalStatusColor(goal.status),
    header: `Goal Cycle · ${goalStatusBadge(goal.status)}`,
    statusLine: `Status: ${goal.status} · Phase: ${goal.phase.replace(/_/g, " ")}`,
    objective: truncateLine(goal.objective, 400),
    lines,
    canPause: goal.status === "active",
    canResume: goal.status !== "active" && isResumableGoal(goal),
    canClear: true,
  };
}

export function formatModelsLine(goal: GoalCycleState): string {
  const implementers = goal.models.implementers.length > 0 ? goal.models.implementers.join(", ") : "(unset)";
  const reviewers = goal.models.skipReview
    ? "skipped"
    : goal.models.reviewers.length > 0
      ? goal.models.reviewers.join(", ")
      : "(unset)";
  return `Impl: ${implementers} · Rev: ${reviewers}`;
}

/**
 * Build the compact sidebar model, or null when the session has no goal or the
 * goal closed too long ago to keep showing.
 */
export function buildSidebarView(goal: GoalCycleState | null, now: number): SidebarViewModel | null {
  if (!isGoalVisibleInSidebar(goal, now)) return null;
  const latest = goal.cycles.at(-1);
  const badge = goalStatusBadge(goal.status);
  const phase = phaseLabel(goal);
  const turns = goal.autoTurns > 0 ? ` · ${goal.autoTurns} auto-turn${goal.autoTurns === 1 ? "" : "s"}` : "";
  const elapsed = formatElapsed(elapsedMs(goal, now));
  const summaryLine = `${phase} · Cycle ${goal.cycle}${turns} · ${elapsed}`;

  let detailLine: string;
  let detailLine2: string | null = null;
  const latestSummary = latest ? `Cycle ${latest.cycle}: ${latest.summary}` : null;

  switch (goal.status) {
    case "paused":
      detailLine = `Paused: ${goal.stopReason ?? "paused"}`;
      detailLine2 = latestSummary ?? `Objective: ${goal.objective}`;
      break;
    case "budgetLimited":
    case "usageLimited":
      detailLine = `Limited: ${goal.stopReason ?? goal.status}`;
      detailLine2 = latestSummary ?? `Objective: ${goal.objective}`;
      break;
    case "complete":
      detailLine = `Complete: ${goal.completionEvidence ?? latestSummary ?? "exit gate passed"}`;
      break;
    case "unmet":
      detailLine = `Unmet: ${goal.blocker ?? "blocker not recorded"}`;
      break;
    case "cancelled":
      detailLine = `Cancelled: ${goal.stopReason ?? "stopped"}`;
      detailLine2 = `Objective: ${goal.objective}`;
      break;
    default:
      detailLine = latestSummary ?? `Objective: ${goal.objective}`;
      if (latest && !latest.checksPassed) {
        detailLine2 = `Checks failing${latest.blockers.length > 0 ? ` · ${latest.blockers.length} blocker(s)` : ""}`;
      } else if (latest && latest.materialIssues > 0) {
        detailLine2 = `${latest.materialIssues} material issue(s) open`;
      }
      break;
  }

  return {
    goalID: goal.id,
    status: goal.status,
    color: goalStatusColor(goal.status),
    badge,
    phase,
    header: `Goal Cycle · ${badge}`,
    summaryLine,
    modelsLine: formatModelsLine(goal),
    detailLine: truncateLine(detailLine, SIDEBAR_DETAIL_MAX_CHARS),
    detailLine2: detailLine2 === null ? null : truncateLine(detailLine2, SIDEBAR_DETAIL_MAX_CHARS),
  };
}

// ---------------------------------------------------------------------------
// Full text reports (command prompts, TUI dialogs, tool responses)
// ---------------------------------------------------------------------------

function isoTimestamp(timestamp: number): string {
  return new Date(timestamp).toISOString();
}

function formatCycleRecord(record: GoalCycleState["cycles"][number], maxChars: number): string {
  const issues = record.materialIssues === 0 ? "clean" : `${record.materialIssues} material issue(s)`;
  const blockers = record.blockers.length > 0 ? `; blockers: ${record.blockers.join("; ")}` : "";
  const verification = record.verificationSummary ? `; verification: ${record.verificationSummary}` : "";
  return (
    `#${record.cycle} [${isoTimestamp(record.timestamp)}] checks=${record.checksPassed ? "passed" : "failed"}, ` +
    `review=${issues}${blockers}${verification} — ${truncateLine(record.summary, maxChars)}`
  );
}

/** Full multi-line status report for a goal. */
export function formatGoalCycleStatus(goal: GoalCycleState | null, now: number): string {
  if (!goal) return "No goal cycle is recorded for this session.";
  const lines: string[] = [];
  lines.push(`Goal cycle: ${truncateLine(goal.objective, 500)}`);
  lines.push(`- Goal ID: ${goal.id}`);
  lines.push(`- Status: ${goal.status} | Phase: ${goal.phase}`);
  const maxTurns = goal.maxAutoTurns === null ? "unlimited" : String(goal.maxAutoTurns);
  const maxCycles = goal.maxCycles === null ? "unlimited" : String(goal.maxCycles);
  const maxDuration = goal.maxDurationSeconds === null ? "unlimited" : `${goal.maxDurationSeconds}s`;
  lines.push(
    `- Cycle: ${goal.cycle} (max ${maxCycles}) | Auto-turns: ${goal.autoTurns}/${maxTurns} | ` +
      `Elapsed: ${formatElapsed(elapsedMs(goal, now))} (max ${maxDuration})`,
  );
  lines.push(`- Stop reason: ${goal.stopReason ?? "—"} | Blocker: ${goal.blocker ?? "—"}`);
  lines.push(`- Models: ${formatModelsLine(goal)} (skipReview=${goal.models.skipReview})`);
  const sessions = Object.entries(goal.implementerSessions);
  lines.push(
    `- Implementer sessions: ${
      sessions.length > 0 ? sessions.map(([role, sessionID]) => `${role}=${sessionID}`).join(", ") : "—"
    }`,
  );
  lines.push(
    `- Plan approved: ${
      goal.plan.approved
        ? `yes (${isoTimestamp(goal.plan.approvedAt ?? goal.createdAt)})${goal.plan.summary ? ` — ${truncateLine(goal.plan.summary, 300)}` : ""}`
        : "no"
    }`,
  );
  lines.push(`- Acceptance criteria (${goal.plan.criteria.length}):`);
  if (goal.plan.criteria.length === 0) {
    lines.push("  (none recorded)");
  } else {
    goal.plan.criteria.forEach((criterion, index) => lines.push(`  ${index + 1}. ${truncateLine(criterion, 300)}`));
  }
  lines.push(`- Verification commands (${goal.plan.verificationCommands.length}):`);
  if (goal.plan.verificationCommands.length === 0) {
    lines.push("  (none recorded)");
  } else {
    for (const command of goal.plan.verificationCommands) lines.push(`  - ${command}`);
  }
  lines.push(`- Cycles (${goal.cycles.length}):`);
  if (goal.cycles.length === 0) {
    lines.push("  (none recorded)");
  } else {
    for (const record of goal.cycles.slice(-10)) lines.push(`  ${formatCycleRecord(record, 300)}`);
    if (goal.cycles.length > 10) lines.push(`  … and ${goal.cycles.length - 10} earlier cycle(s)`);
  }
  if (goal.completionEvidence) lines.push(`- Completion evidence: ${truncateLine(goal.completionEvidence, 500)}`);
  if (goal.stuckDetected) lines.push("- Stuck loop detected: yes");
  lines.push(`- Created: ${isoTimestamp(goal.createdAt)} | Updated: ${isoTimestamp(goal.updatedAt)}`);
  if (goal.closedAt !== null) lines.push(`- Closed: ${isoTimestamp(goal.closedAt)}`);
  const recent = goal.history.slice(-5);
  if (recent.length > 0) {
    lines.push("- Recent events:");
    for (const event of recent) lines.push(`  - [${isoTimestamp(event.timestamp)}] ${event.type}: ${event.detail}`);
  }
  return lines.join("\n");
}

/** Plan-focused view of a goal: approval state, criteria, and verification commands. */
export function formatGoalCyclePlan(goal: GoalCycleState | null): string {
  if (!goal) return "No goal cycle is recorded for this session.";
  const lines: string[] = [];
  lines.push(`Goal cycle plan: ${truncateLine(goal.objective, 500)}`);
  lines.push(`- Status: ${goal.status} | Phase: ${goal.phase}`);
  lines.push(
    goal.plan.approved
      ? `- Approved: yes (${isoTimestamp(goal.plan.approvedAt ?? goal.createdAt)})`
      : goal.plan.criteria.length > 0
        ? "- Approved: no (draft plan awaiting explicit approval or edits)"
        : "- Approved: no (no plan drafted yet)",
  );
  if (goal.plan.summary) lines.push(`- Summary: ${truncateLine(goal.plan.summary, 1000)}`);
  lines.push(`- Acceptance criteria (${goal.plan.criteria.length}):`);
  if (goal.plan.criteria.length === 0) {
    lines.push("  (none recorded)");
  } else {
    goal.plan.criteria.forEach((criterion, index) => lines.push(`  ${index + 1}. ${truncateLine(criterion, 300)}`));
  }
  lines.push(`- Verification commands (${goal.plan.verificationCommands.length}):`);
  if (goal.plan.verificationCommands.length === 0) {
    lines.push("  (none recorded)");
  } else {
    for (const command of goal.plan.verificationCommands) lines.push(`  - ${command}`);
  }
  return lines.join("\n");
}

/** Multi-line history report including the current goal and archived lifecycle records. */
export function formatGoalCycleHistory(
  current: GoalCycleState | null,
  archived: GoalCycleArchiveEntry[],
  now: number,
): string {
  const lines: string[] = ["Goal cycle history"];
  if (current) {
    lines.push(
      `- Current: ${truncateLine(current.objective, 160)} — ${current.status}/${current.phase}, cycle ${current.cycle}, ` +
        `updated ${isoTimestamp(current.updatedAt)}`,
    );
  } else {
    lines.push("- Current: (none)");
  }
  if (archived.length === 0) {
    lines.push("- Archived: (none)");
    return lines.join("\n");
  }
  lines.push(`- Archived (${archived.length}, newest first):`);
  archived.forEach((entry, index) => {
    const goal = entry.goal;
    lines.push(
      `  ${index + 1}. [${isoTimestamp(entry.archivedAt)}] ${truncateLine(goal.objective, 160)} — ` +
        `final status ${goal.status}/${goal.phase}, cycles ${goal.cycle}, archived as "${entry.reason}"`,
    );
    const latest = goal.cycles.at(-1);
    if (latest) lines.push(`     latest: ${formatCycleRecord(latest, 200)}`);
    if (goal.blocker) lines.push(`     blocker: ${truncateLine(goal.blocker, 200)}`);
    if (goal.completionEvidence) lines.push(`     evidence: ${truncateLine(goal.completionEvidence, 200)}`);
  });
  void now;
  return lines.join("\n");
}

export type { GoalCyclePhase, GoalCycleStatus };
