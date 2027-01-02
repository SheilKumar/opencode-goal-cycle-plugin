/**
 * Core domain types for the goal-cycle plugin.
 *
 * A goal cycle is a durable, per-session state machine that drives an
 * implement → verify → review → fix loop until an explicit exit gate passes.
 */

export const GOAL_CYCLE_STATUSES = [
  "active",
  "paused",
  "budgetLimited",
  "usageLimited",
  "complete",
  "unmet",
  "cancelled",
] as const;

export type GoalCycleStatus = (typeof GOAL_CYCLE_STATUSES)[number];

export const GOAL_CYCLE_PHASES = [
  "selecting_models",
  "planning",
  "awaiting_approval",
  "implementing",
  "verifying",
  "reviewing",
  "complete",
  "unmet",
  "cancelled",
] as const;

export type GoalCyclePhase = (typeof GOAL_CYCLE_PHASES)[number];

export interface GoalCycleModelSelection {
  /** Selected implementer models (provider/model or user-facing names). */
  implementers: string[];
  /** Selected reviewer models. Ignored when `skipReview` is true. */
  reviewers: string[];
  /** True when the user explicitly asked to run without independent reviewers. */
  skipReview: boolean;
}

export interface GoalCyclePlan {
  approved: boolean;
  approvedAt: number | null;
  criteria: string[];
  verificationCommands: string[];
  summary: string | null;
}

export interface CycleRecord {
  cycle: number;
  summary: string;
  checksPassed: boolean;
  verificationSummary: string | null;
  materialIssues: number;
  blockers: string[];
  timestamp: number;
}

export interface GoalCycleLifecycleEvent {
  type: string;
  detail: string;
  timestamp: number;
}

export interface GoalCycleState {
  id: string;
  sessionID: string;
  objective: string;
  status: GoalCycleStatus;
  phase: GoalCyclePhase;
  models: GoalCycleModelSelection;
  plan: GoalCyclePlan;
  /** Model or role -> implementer subagent sessionID. */
  implementerSessions: Record<string, string>;
  /** 0 during planning, 1+ once implement → verify → review cycles are recorded. */
  cycle: number;
  cycles: CycleRecord[];
  autoTurns: number;
  maxAutoTurns: number | null;
  maxCycles: number | null;
  maxDurationSeconds: number | null;
  noProgressTurns: number;
  maxNoProgressTurns: number;
  continuationFailures: number;
  maxPromptFailures: number;
  stopReason: string | null;
  completionEvidence: string | null;
  blocker: string | null;
  /** Set when the same issue persisted across two consecutive cycles without reduction. */
  stuckDetected: boolean;
  createdAt: number;
  updatedAt: number;
  closedAt: number | null;
  /** Start of the current active budget window; reset when the goal is resumed. */
  activeSince: number;
  lastContinuationAt: number | null;
  /** The status the goal had before its most recent status transition (null until it changes). */
  lastStatus: GoalCycleStatus | null;
  /** Bounded log of lifecycle events (oldest first). */
  history: GoalCycleLifecycleEvent[];
}

export interface GoalCycleArchiveEntry {
  goal: GoalCycleState;
  archivedAt: number;
  reason: string;
}

export interface GoalCycleOptions {
  autoContinue: boolean;
  maxAutoTurns: number | null;
  maxCycles: number | null;
  minContinueIntervalSeconds: number;
  maxDurationSeconds: number | null;
  maxNoProgressTurns: number;
  maxPromptFailures: number;
  restrictedAgents: string[];
  allowGoalExecutionFromPlan: boolean;
  registerCommand: boolean;
  commandName: string;
  /** Expose the official OpenCode Mobile Goal UI compatibility bridge (`opencode.goal` RPC/event + `/goal` override). */
  mobileGoalCompat: boolean;
  defaultImplementers: string[];
  defaultReviewers: string[];
  maxObjectiveChars: number;
}

export const DEFAULT_GOAL_CYCLE_OPTIONS: Readonly<GoalCycleOptions> = Object.freeze({
  autoContinue: true,
  maxAutoTurns: 25,
  maxCycles: null,
  minContinueIntervalSeconds: 3,
  maxDurationSeconds: null,
  maxNoProgressTurns: 2,
  maxPromptFailures: 3,
  restrictedAgents: ["plan"],
  allowGoalExecutionFromPlan: false,
  registerCommand: true,
  commandName: "goal-cycle",
  mobileGoalCompat: true,
  defaultImplementers: [],
  defaultReviewers: [],
  maxObjectiveChars: 100_000,
});

function readBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function readNullablePositiveInteger(value: unknown, fallback: number | null): number | null {
  if (value === null) return null;
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return Math.floor(value);
  return fallback;
}

/** Reads an integer option that must be at least 1; anything else falls back to the default. */
function readAtLeastOneInteger(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value) && value >= 1) return Math.floor(value);
  return fallback;
}

function readNonNegativeNumber(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  return fallback;
}

function readStringArray(value: unknown, fallback: string[]): string[] {
  if (!Array.isArray(value)) return [...fallback];
  return value.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter(Boolean);
}

function readCommandName(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  return /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(trimmed) ? trimmed : fallback;
}

/** Parse plugin options (`ctx.options`, snake_case keys) into a typed options object. */
export function parseGoalCycleOptions(raw: Readonly<Record<string, unknown>> | undefined): GoalCycleOptions {
  const source = raw ?? {};
  const defaults = DEFAULT_GOAL_CYCLE_OPTIONS;
  return {
    autoContinue: readBoolean(source.auto_continue, defaults.autoContinue),
    maxAutoTurns: readNullablePositiveInteger(source.max_auto_turns, defaults.maxAutoTurns),
    maxCycles: readNullablePositiveInteger(source.max_cycles, defaults.maxCycles),
    minContinueIntervalSeconds: readNonNegativeNumber(
      source.min_continue_interval_seconds,
      defaults.minContinueIntervalSeconds,
    ),
    maxDurationSeconds: readNullablePositiveInteger(source.max_duration_seconds, defaults.maxDurationSeconds),
    maxNoProgressTurns: readAtLeastOneInteger(source.max_no_progress_turns, defaults.maxNoProgressTurns),
    maxPromptFailures: readAtLeastOneInteger(source.max_prompt_failures, defaults.maxPromptFailures),
    restrictedAgents: readStringArray(source.restricted_agents, defaults.restrictedAgents),
    allowGoalExecutionFromPlan: readBoolean(
      source.allow_goal_execution_from_plan,
      defaults.allowGoalExecutionFromPlan,
    ),
    registerCommand: readBoolean(source.register_command, defaults.registerCommand),
    commandName: readCommandName(source.command_name, defaults.commandName),
    mobileGoalCompat: readBoolean(source.mobile_goal_compat, defaults.mobileGoalCompat),
    defaultImplementers: readStringArray(source.default_implementers, defaults.defaultImplementers),
    defaultReviewers: readStringArray(source.default_reviewers, defaults.defaultReviewers),
    maxObjectiveChars: readAtLeastOneInteger(source.max_objective_chars, defaults.maxObjectiveChars),
  };
}

export type GoalCycleErrorCode = "not_found" | "invalid" | "closed" | "gate_failed" | "restricted" | "paused";

export class GoalCycleError extends Error {
  readonly code: GoalCycleErrorCode;

  constructor(code: GoalCycleErrorCode, message: string) {
    super(message);
    this.name = "GoalCycleError";
    this.code = code;
  }
}
