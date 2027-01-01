// Shared dependency-free pure formatting helpers consumed by both the Desktop
// GUI (`gui/init.js`) and the TUI/shared view layer (`src/view.ts`). Keep this
// module free of imports and UI-specific layout/colors/labels.

"use strict";

const DIALOG_DETAIL_MAX_CHARS = 160;

function isClosedStatus(status) {
  return status === "complete" || status === "unmet" || status === "cancelled";
}

function formatElapsed(ms) {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const seconds = totalSeconds % 60;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const minutes = totalMinutes % 60;
  const hours = Math.floor(totalMinutes / 60);
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, "0")}m`;
  if (totalMinutes > 0) return `${totalMinutes}m ${String(seconds).padStart(2, "0")}s`;
  return `${seconds}s`;
}

function truncateLine(text, max) {
  const normalized = String(text ?? "").replace(/\s+/g, " ").trim();
  if (normalized.length <= max) return normalized;
  return `${normalized.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

function goalStatusBadge(status) {
  switch (status) {
    case "budgetLimited":
      return "BUDGET LIMITED";
    case "usageLimited":
      return "USAGE LIMITED";
    default:
      return String(status).toUpperCase();
  }
}

function formatProgress(status, phase, cycle) {
  if (isClosedStatus(status)) return `cycle ${cycle}`;
  return `${String(phase ?? "").replace(/_/g, " ")} · cycle ${cycle}`;
}

function formatModelsLine(goal) {
  const models = goal.models;
  const implementers = models.implementers.length > 0 ? models.implementers.join(", ") : "(unset)";
  const reviewers = models.skipReview
    ? "skipped"
    : models.reviewers.length > 0
      ? models.reviewers.join(", ")
      : "(unset)";
  return `Impl: ${implementers} · Rev: ${reviewers}`;
}

function formatPlanLine(goal) {
  const plan = goal.plan;
  const counts = `${plan.criteria.length} acceptance criteria · ${plan.verificationCommands.length} verification command(s)`;
  if (plan.approved) return `Plan: approved · ${counts}`;
  if (plan.criteria.length > 0) return `Plan: draft awaiting approval · ${counts}`;
  return "Plan: not drafted yet";
}

function formatLatestCycleLine(goal, maxChars) {
  const latest = goal.cycles.length > 0 ? goal.cycles[goal.cycles.length - 1] : null;
  if (!latest) return "Latest cycle: none recorded yet";
  const checks = latest.checksPassed ? "checks passed" : "checks failed";
  const issues = latest.materialIssues === 0 ? "review clean" : `${latest.materialIssues} material issue(s)`;
  const base = `Latest cycle (#${latest.cycle}): ${checks} · ${issues}`;
  const summary = String(latest.summary ?? "").trim();
  return truncateLine(summary ? `${base} · ${summary}` : base, maxChars);
}

module.exports = {
  DIALOG_DETAIL_MAX_CHARS,
  isClosedStatus,
  formatElapsed,
  truncateLine,
  goalStatusBadge,
  formatProgress,
  formatModelsLine,
  formatPlanLine,
  formatLatestCycleLine,
};
