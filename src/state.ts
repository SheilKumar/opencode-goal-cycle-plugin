/**
 * Durable goal-cycle state machine.
 *
 * Every function here is pure with respect to the OpenCode runtime: persistence
 * goes through the injectable {@link StorageLike} interface, and time is passed
 * in explicitly, so the whole lifecycle is unit-testable without a live server.
 */
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import {
  DEFAULT_GOAL_CYCLE_OPTIONS,
  GOAL_CYCLE_PHASES,
  GOAL_CYCLE_STATUSES,
  GoalCycleError,
  type CycleRecord,
  type GoalCycleArchiveEntry,
  type GoalCycleModelSelection,
  type GoalCycleOptions,
  type GoalCyclePhase,
  type GoalCyclePlan,
  type GoalCycleState,
  type GoalCycleStatus,
} from "./types.ts";

interface SharedStatusHelpers {
  isClosedStatus(status: GoalCycleStatus): boolean;
}

function loadSharedStatusHelpers(): SharedStatusHelpers {
  const loaded = createRequire(import.meta.url)("../gui/shared.cjs") as Partial<SharedStatusHelpers>;
  if (typeof loaded.isClosedStatus !== "function") {
    throw new Error("gui/shared.cjs is missing required export isClosedStatus");
  }
  return { isClosedStatus: loaded.isClosedStatus };
}

const sharedStatus = loadSharedStatusHelpers();

export const MAX_HISTORY_EVENTS = 100;
export const MAX_ARCHIVE_ENTRIES = 25;
export const MAX_CYCLE_RECORDS = 200;
export const MAX_SUMMARY_CHARS = 2_000;
export const MAX_BLOCKER_CHARS = 2_000;

/** Minimal durable JSON storage surface, matching `ctx.storage` scoped to this plugin. */
export interface StorageLike {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  remove(key: string): Promise<void>;
}

export function goalStorageKey(sessionID: string): string {
  return `session/${sessionID}/goal`;
}

export function archiveStorageKey(sessionID: string): string {
  return `session/${sessionID}/archive`;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function isGoalCycleStatus(value: unknown): value is GoalCycleStatus {
  return typeof value === "string" && (GOAL_CYCLE_STATUSES as readonly string[]).includes(value);
}

function isGoalCyclePhase(value: unknown): value is GoalCyclePhase {
  return typeof value === "string" && (GOAL_CYCLE_PHASES as readonly string[]).includes(value);
}

export function isClosedStatus(status: GoalCycleStatus): boolean {
  return sharedStatus.isClosedStatus(status);
}

export function isTerminalPhase(phase: GoalCyclePhase): boolean {
  return phase === "complete" || phase === "unmet" || phase === "cancelled";
}

/** Phases before `approve_goal_cycle_plan` allows implementation; plan approval is invalid here. */
const PRE_APPROVAL_PHASES: readonly GoalCyclePhase[] = ["selecting_models", "planning", "awaiting_approval"];

/** Phases in which the plugin may automatically continue the coordinator loop. */
export function isContinuablePhase(phase: GoalCyclePhase): boolean {
  return phase === "implementing" || phase === "verifying" || phase === "reviewing";
}

/** Goal statuses/phases that must be represented in session instructions. */
export function shouldHaveInstructions(goal: GoalCycleState | null): goal is GoalCycleState {
  return goal !== null && !isClosedStatus(goal.status);
}

/** A goal is resumable unless it was closed, except user-interrupted cancellations. */
export function isResumableGoal(goal: GoalCycleState): boolean {
  if (!isClosedStatus(goal.status)) return true;
  return goal.status === "cancelled" && goal.stopReason === "interrupted";
}

export function elapsedMs(goal: GoalCycleState, now: number): number {
  return Math.max(0, (goal.closedAt ?? now) - goal.activeSince);
}

export function normalizeStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

export function normalizeBlocker(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function truncateText(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

export function validateObjective(raw: unknown, maxChars: number): string {
  if (typeof raw !== "string") {
    throw new GoalCycleError("invalid", "An objective string is required.");
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new GoalCycleError("invalid", "The goal objective must not be empty.");
  }
  if (trimmed.length > maxChars) {
    throw new GoalCycleError(
      "invalid",
      `The goal objective is ${trimmed.length} characters; the limit is ${maxChars} (option max_objective_chars).`,
    );
  }
  return trimmed;
}

// ---------------------------------------------------------------------------
// Construction, coercion, and persistence
// ---------------------------------------------------------------------------

export function freshPlan(): GoalCyclePlan {
  return { approved: false, approvedAt: null, criteria: [], verificationCommands: [], summary: null };
}

function emptyModels(options: GoalCycleOptions): GoalCycleModelSelection {
  return {
    implementers: [...options.defaultImplementers],
    reviewers: [...options.defaultReviewers],
    skipReview: false,
  };
}

function mergeModels(
  base: GoalCycleModelSelection,
  update: Partial<GoalCycleModelSelection> | null | undefined,
): GoalCycleModelSelection {
  if (!update) return { ...base, implementers: [...base.implementers], reviewers: [...base.reviewers] };
  return {
    implementers:
      update.implementers !== undefined ? normalizeStringList(update.implementers) : [...base.implementers],
    reviewers: update.reviewers !== undefined ? normalizeStringList(update.reviewers) : [...base.reviewers],
    skipReview: update.skipReview !== undefined ? Boolean(update.skipReview) : base.skipReview,
  };
}

export function applyOptionLimits(goal: GoalCycleState, options: GoalCycleOptions): void {
  goal.maxAutoTurns = options.maxAutoTurns;
  goal.maxCycles = options.maxCycles;
  goal.maxDurationSeconds = options.maxDurationSeconds;
  goal.maxNoProgressTurns = options.maxNoProgressTurns;
  goal.maxPromptFailures = options.maxPromptFailures;
}

function pushHistory(goal: GoalCycleState, type: string, detail: string, now: number): void {
  goal.history.push({ type, detail, timestamp: now });
  if (goal.history.length > MAX_HISTORY_EVENTS) {
    goal.history.splice(0, goal.history.length - MAX_HISTORY_EVENTS);
  }
}

export interface StatusTransition {
  stopReason: string | null;
  type: string;
  detail: string;
  now: number;
}

/** Apply a goal status change, keeping `lastStatus`, `closedAt`, `updatedAt`, and history in sync. */
export function transitionGoalStatus(goal: GoalCycleState, status: GoalCycleStatus, change: StatusTransition): void {
  const previous = goal.status;
  if (previous !== status) {
    goal.lastStatus = previous;
    goal.status = status;
  }
  goal.stopReason = change.stopReason;
  if (isClosedStatus(status)) {
    goal.closedAt = goal.closedAt ?? change.now;
  } else {
    goal.closedAt = null;
  }
  goal.updatedAt = change.now;
  pushHistory(goal, change.type, change.detail, change.now);
}

export interface CreateGoalCycleInput {
  sessionID: string;
  objective: string;
  models?: Partial<GoalCycleModelSelection> | null;
  phase?: GoalCyclePhase;
  options?: GoalCycleOptions;
  now?: number;
  id?: string;
}

const CREATION_PHASES: readonly GoalCyclePhase[] = ["selecting_models", "planning", "awaiting_approval"];

export function createGoalCycleState(input: CreateGoalCycleInput): GoalCycleState {
  const options = input.options ?? DEFAULT_GOAL_CYCLE_OPTIONS;
  const now = input.now ?? Date.now();
  const objective = validateObjective(input.objective, options.maxObjectiveChars);
  const models = mergeModels(emptyModels(options), input.models);
  const selectionComplete =
    models.implementers.length > 0 && (models.skipReview || models.reviewers.length > 0);
  const phase = input.phase ?? (selectionComplete ? "planning" : "selecting_models");
  if (!CREATION_PHASES.includes(phase)) {
    throw new GoalCycleError(
      "invalid",
      `A new goal cycle starts in selecting_models, planning, or awaiting_approval (got "${phase}"). ` +
        "Call approve_goal_cycle_plan before entering implementation phases.",
    );
  }
  const goal: GoalCycleState = {
    id: input.id ?? randomUUID(),
    sessionID: input.sessionID,
    objective,
    status: "active",
    phase,
    models,
    plan: freshPlan(),
    implementerSessions: {},
    cycle: 0,
    cycles: [],
    autoTurns: 0,
    maxAutoTurns: options.maxAutoTurns,
    maxCycles: options.maxCycles,
    maxDurationSeconds: options.maxDurationSeconds,
    noProgressTurns: 0,
    maxNoProgressTurns: options.maxNoProgressTurns,
    continuationFailures: 0,
    maxPromptFailures: options.maxPromptFailures,
    stopReason: null,
    completionEvidence: null,
    blocker: null,
    stuckDetected: false,
    createdAt: now,
    updatedAt: now,
    closedAt: null,
    activeSince: now,
    lastContinuationAt: null,
    lastStatus: null,
    history: [],
  };
  pushHistory(goal, "created", `Goal cycle created (phase ${phase})`, now);
  return goal;
}

/** Coerce persisted JSON back into a complete state object, tolerating older/partial records. */
export function coerceGoalState(raw: unknown): GoalCycleState | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.id !== "string" || !raw.id) return null;
  if (typeof raw.sessionID !== "string" || !raw.sessionID) return null;
  if (typeof raw.objective !== "string") return null;

  const now = 0;
  const status: GoalCycleStatus = isGoalCycleStatus(raw.status) ? raw.status : "paused";
  const phase: GoalCyclePhase = isGoalCyclePhase(raw.phase) ? raw.phase : "planning";
  const models = isRecord(raw.models) ? raw.models : {};
  const plan = isRecord(raw.plan) ? raw.plan : {};
  const cycles: CycleRecord[] = Array.isArray(raw.cycles)
    ? raw.cycles
        .filter(isRecord)
        .map((record) => ({
          cycle: typeof record.cycle === "number" ? record.cycle : 0,
          summary: typeof record.summary === "string" ? record.summary : "",
          checksPassed: record.checksPassed === true,
          verificationSummary: typeof record.verificationSummary === "string" ? record.verificationSummary : null,
          materialIssues: typeof record.materialIssues === "number" ? record.materialIssues : 0,
          blockers: normalizeStringList(record.blockers),
          timestamp: typeof record.timestamp === "number" ? record.timestamp : 0,
        }))
    : [];

  const implementerSessions: Record<string, string> = {};
  if (isRecord(raw.implementerSessions)) {
    for (const [key, value] of Object.entries(raw.implementerSessions)) {
      if (typeof value === "string" && value.trim()) implementerSessions[key] = value;
    }
  }

  const history = Array.isArray(raw.history)
    ? raw.history
        .filter(isRecord)
        .map((event) => ({
          type: typeof event.type === "string" ? event.type : "event",
          detail: typeof event.detail === "string" ? event.detail : "",
          timestamp: typeof event.timestamp === "number" ? event.timestamp : 0,
        }))
        .slice(-MAX_HISTORY_EVENTS)
    : [];

  const numberOr = (value: unknown, fallback: number): number =>
    typeof value === "number" && Number.isFinite(value) ? value : fallback;
  const nullableNumber = (value: unknown): number | null =>
    typeof value === "number" && Number.isFinite(value) ? value : null;
  const nullableString = (value: unknown): string | null => (typeof value === "string" ? value : null);

  const createdAt = numberOr(raw.createdAt, now);
  const updatedAt = numberOr(raw.updatedAt, createdAt);
  const staleApproval = plan.approved === true && PRE_APPROVAL_PHASES.includes(phase);
  if (staleApproval) {
    history.push({
      type: "plan_approval_reset",
      detail: `Cleared stale plan approval for pre-approval phase ${phase}; draft plan retained`,
      timestamp: updatedAt,
    });
    if (history.length > MAX_HISTORY_EVENTS) {
      history.splice(0, history.length - MAX_HISTORY_EVENTS);
    }
  }
  return {
    id: raw.id,
    sessionID: raw.sessionID,
    objective: raw.objective,
    status,
    phase,
    models: {
      implementers: normalizeStringList(models.implementers),
      reviewers: normalizeStringList(models.reviewers),
      skipReview: models.skipReview === true,
    },
    plan: {
      approved: plan.approved === true && !staleApproval,
      approvedAt: staleApproval ? null : nullableNumber(plan.approvedAt),
      criteria: normalizeStringList(plan.criteria),
      verificationCommands: normalizeStringList(plan.verificationCommands),
      summary: nullableString(plan.summary),
    },
    implementerSessions,
    cycle: numberOr(raw.cycle, cycles.length),
    cycles: cycles.slice(-MAX_CYCLE_RECORDS),
    autoTurns: numberOr(raw.autoTurns, 0),
    maxAutoTurns: nullableNumber(raw.maxAutoTurns),
    maxCycles: nullableNumber(raw.maxCycles),
    maxDurationSeconds: nullableNumber(raw.maxDurationSeconds),
    noProgressTurns: numberOr(raw.noProgressTurns, 0),
    maxNoProgressTurns: numberOr(raw.maxNoProgressTurns, DEFAULT_GOAL_CYCLE_OPTIONS.maxNoProgressTurns),
    continuationFailures: numberOr(raw.continuationFailures, 0),
    maxPromptFailures: numberOr(raw.maxPromptFailures, DEFAULT_GOAL_CYCLE_OPTIONS.maxPromptFailures),
    stopReason: nullableString(raw.stopReason),
    completionEvidence: nullableString(raw.completionEvidence),
    blocker: nullableString(raw.blocker),
    stuckDetected: raw.stuckDetected === true,
    createdAt,
    updatedAt,
    closedAt: nullableNumber(raw.closedAt),
    activeSince: numberOr(raw.activeSince, createdAt),
    lastContinuationAt: nullableNumber(raw.lastContinuationAt),
    lastStatus: isGoalCycleStatus(raw.lastStatus) ? raw.lastStatus : null,
    history,
  };
}

export async function loadGoal(storage: StorageLike, sessionID: string): Promise<GoalCycleState | null> {
  const raw = await storage.get(goalStorageKey(sessionID));
  const goal = coerceGoalState(raw);
  if (!goal || goal.sessionID !== sessionID) return null;
  return goal;
}

export async function saveGoal(storage: StorageLike, goal: GoalCycleState): Promise<void> {
  await storage.set(goalStorageKey(goal.sessionID), cloneJson(goal));
}

export async function loadArchive(storage: StorageLike, sessionID: string): Promise<GoalCycleArchiveEntry[]> {
  const raw = await storage.get(archiveStorageKey(sessionID));
  if (!Array.isArray(raw)) return [];
  const entries: GoalCycleArchiveEntry[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const goal = coerceGoalState(item.goal);
    if (!goal) continue;
    entries.push({
      goal,
      archivedAt: typeof item.archivedAt === "number" ? item.archivedAt : 0,
      reason: typeof item.reason === "string" ? item.reason : "archived",
    });
  }
  return entries.slice(0, MAX_ARCHIVE_ENTRIES);
}

export async function archiveGoal(
  storage: StorageLike,
  sessionID: string,
  goal: GoalCycleState,
  reason: string,
  now: number,
): Promise<GoalCycleArchiveEntry[]> {
  const archive = await loadArchive(storage, sessionID);
  const entry: GoalCycleArchiveEntry = { goal: cloneJson(goal), archivedAt: now, reason };
  const next = [entry, ...archive].slice(0, MAX_ARCHIVE_ENTRIES);
  await storage.set(archiveStorageKey(sessionID), cloneJson(next));
  return next;
}

export interface SessionStateSnapshot {
  current: GoalCycleState | null;
  archived: GoalCycleArchiveEntry[];
}

export async function loadSessionState(storage: StorageLike, sessionID: string): Promise<SessionStateSnapshot> {
  const [current, archived] = await Promise.all([loadGoal(storage, sessionID), loadArchive(storage, sessionID)]);
  return { current, archived };
}

/** Remove every stored key owned by this plugin for a session. */
export async function clearSessionStorage(storage: StorageLike, sessionID: string): Promise<void> {
  await storage.remove(goalStorageKey(sessionID));
  await storage.remove(archiveStorageKey(sessionID));
}

// ---------------------------------------------------------------------------
// Lifecycle mutations
// ---------------------------------------------------------------------------

export interface StartGoalCycleInput extends CreateGoalCycleInput {
  archiveReason?: string;
}

/**
 * Start a new goal cycle. Any existing goal for the session is cancelled (if
 * still open) and archived first so prior lifecycle records are preserved.
 */
export async function startGoalCycle(storage: StorageLike, input: StartGoalCycleInput): Promise<GoalCycleState> {
  const now = input.now ?? Date.now();
  const options = input.options ?? DEFAULT_GOAL_CYCLE_OPTIONS;
  const goal = createGoalCycleState({ ...input, options, now });
  const existing = await loadGoal(storage, input.sessionID);
  if (existing) {
    if (!isClosedStatus(existing.status)) {
      transitionGoalStatus(existing, "cancelled", {
        stopReason: "replaced",
        type: "replaced",
        detail: `Replaced by new goal ${goal.id}`,
        now,
      });
    }
    await archiveGoal(storage, input.sessionID, existing, input.archiveReason ?? "replaced", now);
  }
  await saveGoal(storage, goal);
  return goal;
}

export interface SetGoalCycleInput {
  sessionID: string;
  objective?: string;
  models?: Partial<GoalCycleModelSelection> | null;
  phase?: GoalCyclePhase;
  options?: GoalCycleOptions;
  now?: number;
}

const IMPLEMENTATION_PHASES: readonly GoalCyclePhase[] = ["implementing", "verifying", "reviewing"];

export async function setGoalCycle(storage: StorageLike, input: SetGoalCycleInput): Promise<GoalCycleState> {
  const now = input.now ?? Date.now();
  const options = input.options ?? DEFAULT_GOAL_CYCLE_OPTIONS;
  const goal = await loadGoal(storage, input.sessionID);

  if (!goal) {
    if (input.objective === undefined) {
      throw new GoalCycleError(
        "not_found",
        `No goal cycle exists for this session. Start one with /${options.commandName} <objective> or pass an objective.`,
      );
    }
    const created = createGoalCycleState({
      sessionID: input.sessionID,
      objective: input.objective,
      models: input.models,
      phase: input.phase,
      options,
      now,
    });
    await saveGoal(storage, created);
    return created;
  }

  if (isClosedStatus(goal.status)) {
    throw new GoalCycleError(
      "closed",
      `Goal cycle is already ${goal.status}; start a new goal with /${options.commandName} replace <objective> or clear it first.`,
    );
  }

  if (
    input.models &&
    !goal.models.skipReview &&
    input.models.skipReview !== undefined &&
    Boolean(input.models.skipReview) &&
    (goal.cycle > 0 || goal.cycles.length > 0)
  ) {
    throw new GoalCycleError(
      "invalid",
      "skipReview cannot be enabled after implementation cycles were recorded " +
        `(cycle ${Math.max(goal.cycle, goal.cycles.length)}). Complete this goal with review enabled, ` +
        "or start a new goal with skipReview set at creation.",
    );
  }

  const changes: string[] = [];
  let mutated = false;
  const limitsBefore = JSON.stringify([
    goal.maxAutoTurns,
    goal.maxCycles,
    goal.maxDurationSeconds,
    goal.maxNoProgressTurns,
    goal.maxPromptFailures,
  ]);

  if (input.objective !== undefined) {
    const objective = validateObjective(input.objective, options.maxObjectiveChars);
    if (objective !== goal.objective) {
      goal.objective = objective;
      goal.plan = freshPlan();
      goal.phase = "planning";
      changes.push("objective updated (plan approval reset)");
      mutated = true;
    }
  }

  if (input.models) {
    const models = mergeModels(goal.models, input.models);
    if (JSON.stringify(models) !== JSON.stringify(goal.models)) {
      goal.models = models;
      changes.push("models updated");
      mutated = true;
    }
  }

  if (input.phase !== undefined) {
    if (!isGoalCyclePhase(input.phase) || isTerminalPhase(input.phase)) {
      throw new GoalCycleError(
        "invalid",
        `Phase "${String(input.phase)}" cannot be set directly; use complete_goal_cycle or stop_goal_cycle to close the goal.`,
      );
    }
    if (IMPLEMENTATION_PHASES.includes(input.phase) && !goal.plan.approved) {
      throw new GoalCycleError(
        "invalid",
        `Cannot move to phase "${input.phase}" before the plan is approved. Call approve_goal_cycle_plan first.`,
      );
    }
    if (goal.phase !== input.phase) {
      const resetApproval =
        IMPLEMENTATION_PHASES.includes(goal.phase) &&
        PRE_APPROVAL_PHASES.includes(input.phase) &&
        goal.plan.approved;
      goal.phase = input.phase;
      changes.push(`phase set to ${input.phase}`);
      if (resetApproval) {
        goal.plan = { ...goal.plan, approved: false, approvedAt: null };
        changes.push("plan approval reset");
      }
      mutated = true;
    }
  }

  if (
    input.phase === undefined &&
    goal.phase === "selecting_models" &&
    goal.models.implementers.length > 0 &&
    (goal.models.skipReview || goal.models.reviewers.length > 0)
  ) {
    goal.phase = "planning";
    changes.push("phase set to planning once models were selected");
    mutated = true;
  }

  applyOptionLimits(goal, options);
  const limitsAfter = JSON.stringify([
    goal.maxAutoTurns,
    goal.maxCycles,
    goal.maxDurationSeconds,
    goal.maxNoProgressTurns,
    goal.maxPromptFailures,
  ]);

  if (mutated) {
    goal.noProgressTurns = 0;
    goal.updatedAt = now;
    pushHistory(goal, "updated", changes.join("; "), now);
  }

  if (mutated || limitsBefore !== limitsAfter) {
    await saveGoal(storage, goal);
  }
  return goal;
}

export interface SaveGoalPlanDraftInput {
  sessionID: string;
  criteria?: string[];
  verificationCommands?: string[];
  summary?: string | null;
  options?: GoalCycleOptions;
  now?: number;
}

/**
 * Save or update a draft plan (criteria, verification commands, summary) and
 * move the goal to `awaiting_approval` without approving it. The hard gate stays
 * closed until the user explicitly approves through `approveGoalPlan`.
 */
export async function saveGoalPlanDraft(storage: StorageLike, input: SaveGoalPlanDraftInput): Promise<GoalCycleState> {
  const now = input.now ?? Date.now();
  const options = input.options ?? DEFAULT_GOAL_CYCLE_OPTIONS;
  const goal = await loadGoal(storage, input.sessionID);
  if (!goal) {
    throw new GoalCycleError(
      "not_found",
      `No goal cycle exists for this session. Start one with /${options.commandName} <objective> first.`,
    );
  }
  if (isClosedStatus(goal.status)) {
    throw new GoalCycleError("closed", `Goal cycle is already ${goal.status}; its plan cannot be edited.`);
  }
  if (goal.status !== "active") {
    throw new GoalCycleError(
      "paused",
      `Goal cycle is ${goal.status}${goal.stopReason ? ` (${goal.stopReason})` : ""}; resume it before editing the plan.`,
    );
  }

  let criteria: string[];
  if (input.criteria === undefined) {
    criteria = [...goal.plan.criteria];
  } else {
    if (!Array.isArray(input.criteria)) {
      throw new GoalCycleError("invalid", "draft_goal_cycle_plan requires a criteria array of acceptance criteria.");
    }
    criteria = normalizeStringList(input.criteria);
  }
  if (criteria.length === 0) {
    throw new GoalCycleError(
      "invalid",
      "draft_goal_cycle_plan requires at least one concrete, testable acceptance criterion.",
    );
  }

  let verificationCommands: string[];
  if (input.verificationCommands === undefined) {
    verificationCommands = [...goal.plan.verificationCommands];
  } else {
    if (!Array.isArray(input.verificationCommands)) {
      throw new GoalCycleError("invalid", "verificationCommands must be an array of strings.");
    }
    verificationCommands = normalizeStringList(input.verificationCommands);
  }

  let summary: string | null = goal.plan.summary;
  if (input.summary !== undefined) {
    if (input.summary !== null && typeof input.summary !== "string") {
      throw new GoalCycleError("invalid", "Plan summary must be a string.");
    }
    const trimmed = (input.summary ?? "").trim();
    summary = trimmed ? truncateText(trimmed, 4_000) : null;
  }

  goal.plan = { approved: false, approvedAt: null, criteria, verificationCommands, summary };
  goal.phase = "awaiting_approval";
  goal.noProgressTurns = 0;
  goal.continuationFailures = 0;
  applyOptionLimits(goal, options);
  goal.updatedAt = now;
  pushHistory(
    goal,
    "plan_drafted",
    `Draft plan saved with ${criteria.length} acceptance criteria and ${verificationCommands.length} verification commands`,
    now,
  );
  await saveGoal(storage, goal);
  return goal;
}

export interface ApproveGoalPlanInput {
  sessionID: string;
  criteria: string[];
  verificationCommands?: string[];
  summary?: string | null;
  options?: GoalCycleOptions;
  now?: number;
}

export async function approveGoalPlan(storage: StorageLike, input: ApproveGoalPlanInput): Promise<GoalCycleState> {
  const now = input.now ?? Date.now();
  const options = input.options ?? DEFAULT_GOAL_CYCLE_OPTIONS;
  const goal = await loadGoal(storage, input.sessionID);
  if (!goal) {
    throw new GoalCycleError(
      "not_found",
      `No goal cycle exists for this session. Start one with /${options.commandName} <objective> first.`,
    );
  }
  if (isClosedStatus(goal.status)) {
    throw new GoalCycleError("closed", `Goal cycle is already ${goal.status} and cannot be approved.`);
  }
  if (goal.status !== "active") {
    throw new GoalCycleError(
      "paused",
      `Goal cycle is ${goal.status}${goal.stopReason ? ` (${goal.stopReason})` : ""}; resume it before approving the plan.`,
    );
  }

  if (!Array.isArray(input.criteria)) {
    throw new GoalCycleError("invalid", "approve_goal_cycle_plan requires a criteria array.");
  }
  const criteria = normalizeStringList(input.criteria);
  if (criteria.length === 0) {
    throw new GoalCycleError(
      "invalid",
      "approve_goal_cycle_plan requires at least one concrete, testable acceptance criterion.",
    );
  }
  const verificationCommands = normalizeStringList(input.verificationCommands ?? []);
  let summary: string | null = null;
  if (input.summary !== undefined && input.summary !== null) {
    if (typeof input.summary !== "string") {
      throw new GoalCycleError("invalid", "Plan summary must be a string.");
    }
    const trimmed = input.summary.trim();
    summary = trimmed ? truncateText(trimmed, 4_000) : null;
  }

  goal.plan = { approved: true, approvedAt: now, criteria, verificationCommands, summary };
  goal.phase = "implementing";
  goal.noProgressTurns = 0;
  goal.continuationFailures = 0;
  goal.stuckDetected = false;
  applyOptionLimits(goal, options);
  goal.updatedAt = now;
  pushHistory(
    goal,
    "plan_approved",
    `Approved plan with ${criteria.length} acceptance criteria and ${verificationCommands.length} verification commands`,
    now,
  );
  await saveGoal(storage, goal);
  return goal;
}

export interface RecordGoalCycleInput {
  sessionID: string;
  cycle?: number | null;
  summary: string;
  checksPassed: boolean;
  verificationSummary?: string | null;
  materialIssues?: number;
  blockers?: string[];
  implementerSessions?: Record<string, string> | Array<Record<string, unknown>>;
  options?: GoalCycleOptions;
  now?: number;
}

export interface RecordGoalCycleResult {
  goal: GoalCycleState;
  cycleRecord: CycleRecord;
  stuck: boolean;
  warnings: string[];
}

type CycleLike = Pick<CycleRecord, "blockers" | "checksPassed" | "materialIssues" | "verificationSummary">;

function normalizedBlockers(record: CycleLike): string[] {
  return [...new Set(record.blockers.map(normalizeBlocker).filter(Boolean))].sort();
}

function normalizedVerification(record: Pick<CycleRecord, "verificationSummary">): string {
  return normalizeBlocker(record.verificationSummary ?? "");
}

/** Stable fingerprint of the issue(s) a cycle reported, or null for a clean cycle. */
export function cycleFingerprint(record: CycleLike): string | null {
  const blockers = normalizedBlockers(record);
  if (blockers.length > 0) return `blockers:${blockers.join(" | ")}`;
  if (!record.checksPassed) return `checks:${normalizedVerification(record) || "failed"}`;
  if (record.materialIssues > 0) return `issues:${record.materialIssues}`;
  return null;
}

/**
 * Stuck-loop guardrail: the same normalized blocker (or the same failing
 * verification summary / unreduced material-issue count) persists across two
 * consecutive cycles without meaningful reduction.
 */
export function isStuckCycle(current: CycleLike, previous: CycleLike): boolean {
  const currentBlockers = normalizedBlockers(current);
  const previousBlockers = normalizedBlockers(previous);
  if (currentBlockers.length > 0 && previousBlockers.length > 0) {
    const sameBlockers =
      currentBlockers.length === previousBlockers.length &&
      currentBlockers.every((key, index) => key === previousBlockers[index]);
    if (!sameBlockers) return false;
    return current.materialIssues >= previous.materialIssues;
  }
  if (currentBlockers.length === 0 && previousBlockers.length === 0) {
    if (!current.checksPassed && !previous.checksPassed) {
      return normalizedVerification(current) === normalizedVerification(previous);
    }
    if (current.checksPassed && previous.checksPassed && current.materialIssues > 0 && previous.materialIssues > 0) {
      return current.materialIssues >= previous.materialIssues;
    }
  }
  return false;
}

/** True when every exit-gate condition except completion evidence holds. */
export function isExitGateMet(goal: GoalCycleState): boolean {
  if (!goal.plan.approved || goal.cycle < 1) return false;
  const latest = goal.cycles.at(-1);
  if (!latest || !latest.checksPassed) return false;
  if (!goal.models.skipReview && latest.materialIssues > 0) return false;
  return true;
}

/**
 * List every unmet exit-gate condition for `status: "complete"`. An empty list
 * means the goal may be completed.
 */
export function evaluateExitGate(goal: GoalCycleState, evidence: string | null | undefined): string[] {
  const issues: string[] = [];
  if (!goal.plan.approved) {
    issues.push("The plan has not been approved (wait for explicit user approval and call approve_goal_cycle_plan).");
  }
  if (goal.cycle < 1) {
    issues.push("No implementation cycle has been recorded (cycle must be >= 1; call record_goal_cycle).");
  }
  const latest = goal.cycles.at(-1);
  if (goal.cycle >= 1 && !latest) {
    issues.push("No cycle record exists; call record_goal_cycle for the latest implement → verify → review cycle.");
  }
  if (latest) {
    if (!latest.checksPassed) {
      issues.push(`Latest cycle (cycle ${latest.cycle}) verification checks did not pass (checksPassed=false).`);
    }
    if (!goal.models.skipReview && latest.materialIssues > 0) {
      issues.push(
        `Latest cycle (cycle ${latest.cycle}) has ${latest.materialIssues} unresolved material review issue(s); ` +
          "fix them and record a passing cycle before completing.",
      );
    }
  }
  if (typeof evidence !== "string" || !evidence.trim()) {
    issues.push(
      "Completion evidence is required: pass a non-empty evidence string covering verification results, review outcome, and acceptance-criteria coverage.",
    );
  }
  return issues;
}

export function formatExitGateFailure(issues: string[]): string {
  return [
    "Cannot complete goal cycle: the exit gate is not satisfied.",
    "Unmet gate conditions:",
    ...issues.map((issue, index) => `${index + 1}. ${issue}`),
    'Resolve every condition above, record the passing cycle with record_goal_cycle, and call complete_goal_cycle again. ' +
      'If the goal genuinely cannot be met, close it with complete_goal_cycle status "unmet" and a blocker.',
  ].join("\n");
}

function mergeImplementerSessions(
  existing: Record<string, string>,
  update: RecordGoalCycleInput["implementerSessions"],
): Record<string, string> {
  const merged: Record<string, string> = { ...existing };
  if (!update) return merged;
  if (Array.isArray(update)) {
    for (const [index, item] of update.entries()) {
      if (!isRecord(item)) continue;
      const sessionID = typeof item.sessionID === "string" ? item.sessionID.trim() : "";
      if (!sessionID) continue;
      const label =
        (typeof item.role === "string" && item.role.trim()) ||
        (typeof item.model === "string" && item.model.trim()) ||
        (typeof item.key === "string" && item.key.trim()) ||
        `implementer-${index + 1}`;
      merged[label] = sessionID;
    }
    return merged;
  }
  if (isRecord(update)) {
    for (const [key, value] of Object.entries(update)) {
      if (typeof value !== "string") continue;
      const label = key.trim();
      const sessionID = value.trim();
      if (!label || !sessionID) continue;
      merged[label] = sessionID;
    }
  }
  return merged;
}

export async function recordGoalCycle(storage: StorageLike, input: RecordGoalCycleInput): Promise<RecordGoalCycleResult> {
  const now = input.now ?? Date.now();
  const options = input.options ?? DEFAULT_GOAL_CYCLE_OPTIONS;
  const goal = await loadGoal(storage, input.sessionID);
  if (!goal) {
    throw new GoalCycleError(
      "not_found",
      `No goal cycle exists for this session. Start one with /${options.commandName} <objective> first.`,
    );
  }
  if (isClosedStatus(goal.status)) {
    throw new GoalCycleError("closed", `Goal cycle is already ${goal.status}; no further cycles can be recorded.`);
  }
  if (goal.status !== "active") {
    throw new GoalCycleError(
      "paused",
      `Goal cycle is ${goal.status}${goal.stopReason ? ` (${goal.stopReason})` : ""}; resume it before recording a cycle.`,
    );
  }
  if (!goal.plan.approved) {
    throw new GoalCycleError(
      "invalid",
      "Plan is not approved yet. Wait for explicit user approval and call approve_goal_cycle_plan before recording cycles.",
    );
  }

  if (typeof input.summary !== "string" || !input.summary.trim()) {
    throw new GoalCycleError("invalid", "record_goal_cycle requires a non-empty summary of what the cycle changed.");
  }
  const summary = truncateText(input.summary.trim(), MAX_SUMMARY_CHARS);
  if (typeof input.checksPassed !== "boolean") {
    throw new GoalCycleError("invalid", "record_goal_cycle requires checksPassed to be true or false.");
  }
  let verificationSummary: string | null = null;
  if (input.verificationSummary !== undefined && input.verificationSummary !== null) {
    if (typeof input.verificationSummary !== "string") {
      throw new GoalCycleError("invalid", "verificationSummary must be a string.");
    }
    const trimmed = input.verificationSummary.trim();
    verificationSummary = trimmed ? truncateText(trimmed, MAX_SUMMARY_CHARS) : null;
  }
  let materialIssues = 0;
  if (input.materialIssues !== undefined && input.materialIssues !== null) {
    if (typeof input.materialIssues !== "number" || !Number.isInteger(input.materialIssues) || input.materialIssues < 0) {
      throw new GoalCycleError("invalid", "materialIssues must be a non-negative integer.");
    }
    materialIssues = input.materialIssues;
  }
  let blockers: string[] = [];
  if (input.blockers !== undefined && input.blockers !== null) {
    if (!Array.isArray(input.blockers)) {
      throw new GoalCycleError("invalid", "blockers must be an array of strings.");
    }
    blockers = normalizeStringList(input.blockers).map((blocker) => truncateText(blocker, MAX_BLOCKER_CHARS));
  }

  let cycle: number;
  if (input.cycle !== undefined && input.cycle !== null) {
    if (typeof input.cycle !== "number" || !Number.isInteger(input.cycle) || input.cycle < 1) {
      throw new GoalCycleError("invalid", "cycle must be a positive integer.");
    }
    if (input.cycle < goal.cycle + 1) {
      throw new GoalCycleError(
        "invalid",
        `Cycle number must be at least ${goal.cycle + 1} (the current recorded cycle is ${goal.cycle}). ` +
          "Read get_goal_cycle to see the latest recorded cycle.",
      );
    }
    cycle = input.cycle;
  } else {
    cycle = goal.cycle + 1;
  }

  const previous = goal.cycles.at(-1) ?? null;
  const cycleRecord: CycleRecord = {
    cycle,
    summary,
    checksPassed: input.checksPassed,
    verificationSummary,
    materialIssues,
    blockers,
    timestamp: now,
  };
  const stuck = previous !== null && isStuckCycle(cycleRecord, previous);

  goal.cycles.push(cycleRecord);
  if (goal.cycles.length > MAX_CYCLE_RECORDS) {
    goal.cycles.splice(0, goal.cycles.length - MAX_CYCLE_RECORDS);
  }
  goal.cycle = Math.max(goal.cycle, cycle);
  goal.implementerSessions = mergeImplementerSessions(goal.implementerSessions, input.implementerSessions);
  applyOptionLimits(goal, options);
  goal.updatedAt = now;
  goal.noProgressTurns = 0;
  goal.continuationFailures = 0;
  pushHistory(
    goal,
    "cycle_recorded",
    `Cycle ${cycle}: checks ${checksPassedLabel(cycleRecord)}, ${materialIssues} material issue(s), ${blockers.length} blocker(s)`,
    now,
  );

  const warnings: string[] = [];
  if (stuck) {
    goal.stuckDetected = true;
    warnings.push(
      `Stuck loop detected: the same issue (${cycleFingerprint(cycleRecord) ?? "unknown"}) persisted across cycles ` +
        `${previous?.cycle ?? "?"} and ${cycle} without meaningful reduction. The goal was paused ` +
        '(stopReason "stuck_loop"). Ask the user how to proceed before resuming.',
    );
    transitionGoalStatus(goal, "paused", {
      stopReason: "stuck_loop",
      type: "stuck_detected",
      detail: `Stuck loop across cycles ${previous?.cycle ?? "?"} and ${cycle}: ${cycleFingerprint(cycleRecord) ?? "unknown"}`,
      now,
    });
  } else if (goal.maxCycles !== null && goal.cycle >= goal.maxCycles && !isExitGateMet(goal)) {
    warnings.push(
      `Cycle budget reached (${goal.cycle}/${goal.maxCycles} cycles) without meeting the exit gate. ` +
        'The goal is now budgetLimited (stopReason "max_cycles"); summarize progress and ask the user how to proceed.',
    );
    transitionGoalStatus(goal, "budgetLimited", {
      stopReason: "max_cycles",
      type: "budget_limited",
      detail: `Cycle budget reached (${goal.cycle}/${goal.maxCycles})`,
      now,
    });
  }

  await saveGoal(storage, goal);
  return { goal, cycleRecord, stuck, warnings };
}

function checksPassedLabel(record: CycleRecord): string {
  return record.checksPassed ? "passed" : "failed";
}

export interface CompleteGoalCycleInput {
  sessionID: string;
  status: "complete" | "unmet";
  evidence?: string | null;
  blocker?: string | null;
  options?: GoalCycleOptions;
  now?: number;
}

export async function completeGoalCycle(storage: StorageLike, input: CompleteGoalCycleInput): Promise<GoalCycleState> {
  const now = input.now ?? Date.now();
  const options = input.options ?? DEFAULT_GOAL_CYCLE_OPTIONS;
  if (input.status !== "complete" && input.status !== "unmet") {
    throw new GoalCycleError("invalid", 'complete_goal_cycle status must be "complete" or "unmet".');
  }
  const goal = await loadGoal(storage, input.sessionID);
  if (!goal) {
    throw new GoalCycleError("not_found", "No goal cycle exists for this session.");
  }
  if (isClosedStatus(goal.status)) {
    throw new GoalCycleError("closed", `Goal cycle is already ${goal.status}.`);
  }
  applyOptionLimits(goal, options);

  if (input.status === "complete") {
    const issues = evaluateExitGate(goal, input.evidence);
    if (issues.length > 0) {
      throw new GoalCycleError("gate_failed", formatExitGateFailure(issues));
    }
    const evidence = (input.evidence ?? "").trim();
    goal.phase = "complete";
    goal.completionEvidence = evidence;
    goal.blocker = null;
    goal.stuckDetected = false;
    transitionGoalStatus(goal, "complete", {
      stopReason: null,
      type: "completed",
      detail: `Goal completed with evidence: ${truncateText(evidence, 300)}`,
      now,
    });
    await saveGoal(storage, goal);
    return goal;
  }

  if (typeof input.blocker !== "string" || !input.blocker.trim()) {
    throw new GoalCycleError(
      "invalid",
      'complete_goal_cycle with status "unmet" requires a non-empty blocker describing what is blocking the goal.',
    );
  }
  const blocker = truncateText(input.blocker.trim(), MAX_BLOCKER_CHARS);
  goal.phase = "unmet";
  goal.blocker = blocker;
  goal.completionEvidence = null;
  goal.stuckDetected = false;
  transitionGoalStatus(goal, "unmet", {
    stopReason: "unmet",
    type: "unmet",
    detail: `Goal marked unmet: ${truncateText(blocker, 300)}`,
    now,
  });
  await saveGoal(storage, goal);
  return goal;
}

export interface GoalCycleMutationResult {
  goal: GoalCycleState | null;
  changed: boolean;
}

export interface PauseGoalCycleInput {
  sessionID: string;
  reason?: string | null;
  options?: GoalCycleOptions;
  now?: number;
}

export async function pauseGoalCycle(
  storage: StorageLike,
  input: PauseGoalCycleInput,
): Promise<GoalCycleMutationResult> {
  const now = input.now ?? Date.now();
  const options = input.options ?? DEFAULT_GOAL_CYCLE_OPTIONS;
  const goal = await loadGoal(storage, input.sessionID);
  if (!goal) return { goal: null, changed: false };
  if (isClosedStatus(goal.status)) return { goal, changed: false };
  const reason =
    typeof input.reason === "string" && input.reason.trim() ? truncateText(input.reason.trim(), 200) : "user_paused";
  applyOptionLimits(goal, options);
  if (goal.status === "paused" && goal.stopReason === reason) return { goal, changed: false };
  transitionGoalStatus(goal, "paused", {
    stopReason: reason,
    type: "paused",
    detail: `Paused (${reason})`,
    now,
  });
  await saveGoal(storage, goal);
  return { goal, changed: true };
}

export interface ResumeGoalCycleInput {
  sessionID: string;
  options?: GoalCycleOptions;
  now?: number;
}

export async function resumeGoalCycle(storage: StorageLike, input: ResumeGoalCycleInput): Promise<GoalCycleState> {
  const now = input.now ?? Date.now();
  const options = input.options ?? DEFAULT_GOAL_CYCLE_OPTIONS;
  const goal = await loadGoal(storage, input.sessionID);
  if (!goal) {
    throw new GoalCycleError("not_found", "No goal cycle exists for this session.");
  }
  if (goal.status === "active") {
    applyOptionLimits(goal, options);
    return goal;
  }
  if (!isResumableGoal(goal)) {
    throw new GoalCycleError(
      "closed",
      `Goal cycle is already ${goal.status}${goal.stopReason ? ` (${goal.stopReason})` : ""} and cannot be resumed. ` +
        `Start a new goal with /${options.commandName} <objective>.`,
    );
  }
  const previous = goal.status;
  applyOptionLimits(goal, options);
  goal.lastStatus = previous;
  goal.status = "active";
  goal.stopReason = null;
  goal.closedAt = null;
  goal.activeSince = now;
  goal.autoTurns = 0;
  goal.noProgressTurns = 0;
  goal.continuationFailures = 0;
  goal.stuckDetected = false;
  goal.lastContinuationAt = null;
  goal.updatedAt = now;
  if (isTerminalPhase(goal.phase)) {
    goal.phase = goal.plan.approved ? "implementing" : "planning";
  }
  pushHistory(goal, "resumed", `Resumed from ${previous}${previous === "cancelled" ? " (interrupted)" : ""}`, now);
  await saveGoal(storage, goal);
  return goal;
}

export interface StopGoalCycleInput {
  sessionID: string;
  reason?: string | null;
  options?: GoalCycleOptions;
  now?: number;
}

export async function stopGoalCycle(storage: StorageLike, input: StopGoalCycleInput): Promise<GoalCycleMutationResult> {
  const now = input.now ?? Date.now();
  const options = input.options ?? DEFAULT_GOAL_CYCLE_OPTIONS;
  const goal = await loadGoal(storage, input.sessionID);
  if (!goal) return { goal: null, changed: false };
  if (isClosedStatus(goal.status)) return { goal, changed: false };
  const reason =
    typeof input.reason === "string" && input.reason.trim() ? truncateText(input.reason.trim(), 200) : "user_stopped";
  applyOptionLimits(goal, options);
  // A user-interrupted goal stays reopenable via `/goal-cycle resume`, so keep its phase.
  if (reason !== "interrupted") goal.phase = "cancelled";
  transitionGoalStatus(goal, "cancelled", {
    stopReason: reason,
    type: reason === "interrupted" ? "interrupted" : "stopped",
    detail: reason === "interrupted" ? "Interrupted by the user" : `Stopped (${reason})`,
    now,
  });
  await saveGoal(storage, goal);
  return { goal, changed: true };
}

export interface ClearGoalCycleInput {
  sessionID: string;
  now?: number;
}

export interface ClearGoalCycleResult {
  cleared: boolean;
  archived: boolean;
}

export async function clearGoalCycle(storage: StorageLike, input: ClearGoalCycleInput): Promise<ClearGoalCycleResult> {
  const now = input.now ?? Date.now();
  const goal = await loadGoal(storage, input.sessionID);
  if (!goal) return { cleared: false, archived: false };
  // Archive open goals as closed so history never shows an active record for a cleared cycle.
  // Already-closed goals keep their final status, phase, stopReason, closedAt, and history.
  if (!isClosedStatus(goal.status)) {
    goal.phase = "cancelled";
    transitionGoalStatus(goal, "cancelled", {
      stopReason: "cleared",
      type: "cleared",
      detail: "Goal cycle cleared",
      now,
    });
  }
  await archiveGoal(storage, input.sessionID, goal, "cleared", now);
  await storage.remove(goalStorageKey(input.sessionID));
  return { cleared: true, archived: true };
}

// ---------------------------------------------------------------------------
// Auto-continuation helpers
// ---------------------------------------------------------------------------

/** Update `noProgressTurns` based on whether the goal changed since the last continuation. */
export function accountContinuationProgress(goal: GoalCycleState): void {
  if (goal.lastContinuationAt !== null && goal.updatedAt <= goal.lastContinuationAt) {
    goal.noProgressTurns += 1;
  } else {
    goal.noProgressTurns = 0;
  }
}

export function stampContinuationSent(goal: GoalCycleState, now: number): void {
  goal.autoTurns += 1;
  goal.lastContinuationAt = now;
  pushHistory(goal, "continuation", `Auto-turn ${goal.autoTurns}`, now);
}

export function restoreContinuationStamp(
  goal: GoalCycleState,
  stamp: { autoTurns: number; lastContinuationAt: number | null },
): void {
  goal.autoTurns = stamp.autoTurns;
  goal.lastContinuationAt = stamp.lastContinuationAt;
  if (goal.history.at(-1)?.type === "continuation") goal.history.pop();
}

export type ContinuationWrapUp = "budget" | "no_progress" | "continuation_failed";

export type ContinuationDecision =
  | { readonly action: "continue" }
  | { readonly action: "skip"; readonly reason: string }
  | {
      readonly action: "pause";
      readonly status: "paused" | "budgetLimited";
      readonly stopReason: string;
      readonly detail: string;
      readonly wrapUp: ContinuationWrapUp;
    };

/**
 * Decide what the event loop should do when the coordinator turn ends.
 * `goal.noProgressTurns` must already reflect the latest turn.
 */
export function evaluateAutoContinuation(
  goal: GoalCycleState,
  options: GoalCycleOptions,
  now: number,
): ContinuationDecision {
  if (!options.autoContinue) return { action: "skip", reason: "auto_continue_disabled" };
  if (goal.status !== "active") return { action: "skip", reason: `status_${goal.status}` };
  if (!goal.plan.approved) return { action: "skip", reason: "awaiting_approval" };
  if (!isContinuablePhase(goal.phase)) return { action: "skip", reason: "awaiting_user" };

  if (goal.maxAutoTurns !== null && goal.autoTurns >= goal.maxAutoTurns) {
    return {
      action: "pause",
      status: "budgetLimited",
      stopReason: "max_auto_turns",
      detail: `Auto-turn budget exhausted (${goal.autoTurns}/${goal.maxAutoTurns}).`,
      wrapUp: "budget",
    };
  }
  if (goal.maxDurationSeconds !== null && elapsedMs(goal, now) >= goal.maxDurationSeconds * 1000) {
    return {
      action: "pause",
      status: "budgetLimited",
      stopReason: "max_duration_seconds",
      detail: `Duration budget exhausted (${Math.round(elapsedMs(goal, now) / 1000)}s of ${goal.maxDurationSeconds}s).`,
      wrapUp: "budget",
    };
  }
  if (goal.maxCycles !== null && goal.cycle >= goal.maxCycles && !isExitGateMet(goal)) {
    return {
      action: "pause",
      status: "budgetLimited",
      stopReason: "max_cycles",
      detail: `Cycle budget reached (${goal.cycle}/${goal.maxCycles}).`,
      wrapUp: "budget",
    };
  }
  if (goal.continuationFailures >= goal.maxPromptFailures) {
    return {
      action: "pause",
      status: "paused",
      stopReason: "continuation_failed",
      detail: `Continuation prompt failed ${goal.continuationFailures} time(s).`,
      wrapUp: "continuation_failed",
    };
  }
  if (goal.noProgressTurns >= goal.maxNoProgressTurns) {
    return {
      action: "pause",
      status: "paused",
      stopReason: "no_progress",
      detail: `No goal progress across ${goal.noProgressTurns} consecutive continuation turn(s).`,
      wrapUp: "no_progress",
    };
  }
  return { action: "continue" };
}
