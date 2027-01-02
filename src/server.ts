/**
 * OpenCode V2 server plugin: goal-driven implement → verify → review → fix
 * cycles with durable state, an enforced exit gate, budgets, a stuck-loop
 * guardrail, auto-continuation prompts, commands, tools, and a typed RPC.
 */
import { Plugin } from "@opencode/plugin";
import type { CommandInvocation } from "@opencode/plugin/promise/command";
import type { RpcRegistration } from "@opencode/plugin/promise/rpc";
import type { ToolContext } from "@opencode/plugin/promise/tool";

import { KeyedLock } from "./lock.ts";
import { MOBILE_GOAL_USAGE, MobileGoalRpc, parseMobileGoalPrompt, toMobileGoal } from "./mobile-goal.ts";
import {
  formatContinuationPrompt,
  formatCoordinatorInstructions,
  formatInstructions,
  formatWrapUpPrompt,
  INSTRUCTIONS_KEY,
} from "./prompts.ts";
import { GoalCycleRpc } from "./rpc.ts";
import {
  accountContinuationProgress,
  applyOptionLimits,
  approveGoalPlan,
  clearGoalCycle,
  clearSessionStorage,
  completeGoalCycle,
  evaluateAutoContinuation,
  isClosedStatus,
  isContinuablePhase,
  isExitGateMet,
  isResumableGoal,
  isTerminalPhase,
  loadGoal,
  loadSessionState,
  pauseGoalCycle,
  recordGoalCycle,
  restoreContinuationStamp,
  resumeGoalCycle,
  saveGoal,
  saveGoalPlanDraft,
  setGoalCycle,
  shouldHaveInstructions,
  stampContinuationSent,
  startGoalCycle,
  stopGoalCycle,
  transitionGoalStatus,
  validateObjective,
  type ClearGoalCycleResult,
  type ContinuationDecision,
  type StorageLike,
} from "./state.ts";
import {
  GoalCycleError,
  parseGoalCycleOptions,
  type GoalCycleModelSelection,
  type GoalCycleOptions,
  type GoalCyclePhase,
  type GoalCycleState,
} from "./types.ts";
import {
  optionalBoolean,
  optionalEnum,
  optionalInteger,
  optionalSessionMap,
  optionalString,
  optionalStringArray,
  requireBoolean,
  requireRecord,
  requireString,
} from "./validate.ts";
import { formatGoalCycleHistory, formatGoalCyclePlan, formatGoalCycleStatus, formatModelsLine, truncateLine } from "./view.ts";

export type ServerContext = Plugin.Context;

export const PLUGIN_ID = "goal-cycle";
export const IMPLEMENTER_AGENT_ID = "implementer";
export const REVIEWER_AGENT_ID = "reviewer";

/**
 * Same system prompt as the V1 `implementer` subagent definition, so behavior
 * is unchanged when the plugin registers the agent itself.
 */
export const IMPLEMENTER_SYSTEM_PROMPT =
  "Implement the assigned change within your file ownership. Respect project instructions, existing work, and " +
  "concurrent writers. Request coordination for edits outside scope. Add or update relevant tests within scope and " +
  "run focused checks. Do not commit, push, deploy, or discard changes. Report files changed, behavior, checks, and " +
  "remaining risks.";

/**
 * Same system prompt as the V1 `reviewer` subagent definition.
 */
export const REVIEWER_SYSTEM_PROMPT =
  "Review independently using only supplied evidence and local read, glob, and grep. Never modify anything. Check the " +
  "complete change against requirements, including logic, integration, edge cases, regressions, error handling, and " +
  "test coverage. Report material issues by severity with file and line, concrete failure scenario, and proposed " +
  "correction. Distinguish missing evidence from defects. State whether you found any blockers and what you could not " +
  "verify.";

export const EVENT_TYPES = [
  "session.agent.selected",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.retry.scheduled",
  "session.deleted",
] as const;

const NO_ARGS_SCHEMA = { type: "object", properties: {}, additionalProperties: false } as const;

const SETTABLE_PHASES: readonly GoalCyclePhase[] = [
  "selecting_models",
  "planning",
  "awaiting_approval",
  "implementing",
  "verifying",
  "reviewing",
];

const IMPLEMENTATION_PHASES: readonly GoalCyclePhase[] = ["implementing", "verifying", "reviewing"];

function isImplementationPhase(phase: GoalCyclePhase | undefined): boolean {
  return phase !== undefined && IMPLEMENTATION_PHASES.includes(phase);
}

// ---------------------------------------------------------------------------
// Command parsing
// ---------------------------------------------------------------------------

/** Model selection supplied through `/goal-cycle ... --implementer` / `--reviewer` flags. */
export type ParsedModelSelection = Partial<GoalCycleModelSelection>;

export type ParsedGoalCycleCommand =
  | { kind: "status" }
  | { kind: "history" }
  | { kind: "plan" }
  | { kind: "pause" }
  | { kind: "resume" }
  | { kind: "stop" }
  | { kind: "clear" }
  | { kind: "models"; models: ParsedModelSelection }
  | { kind: "edit"; objective: string; models?: ParsedModelSelection }
  | { kind: "replace"; objective: string; models?: ParsedModelSelection }
  | { kind: "start"; objective: string; models?: ParsedModelSelection }
  | { kind: "help" }
  | { kind: "invalid"; message: string };

interface ExtractedModelFlags {
  text: string;
  models?: ParsedModelSelection;
  error?: string;
}

/** Strip `--implementer <model>`, `--reviewer <model>`, and `--skip-review` flags from command text. */
function extractModelFlags(raw: string): ExtractedModelFlags {
  let text = raw ?? "";
  const implementers: string[] = [];
  const reviewers: string[] = [];
  let skipReview = false;
  let sawFlag = false;
  let sawReviewer = false;

  const flagPattern =
    /(?:^|\s)--(implementers?|reviewers?)(?:=|\s+)(?:"([^"]*)"|'([^']*)'|((?!--)\S+))/g;
  text = text.replace(
    flagPattern,
    (_match: string, kind: string, doubleQuoted?: string, singleQuoted?: string, bare?: string) => {
      const value = (doubleQuoted ?? singleQuoted ?? bare ?? "").trim();
      if (!value) return _match;
      sawFlag = true;
      if (kind.startsWith("implementer")) {
        implementers.push(value);
      } else {
        reviewers.push(value);
        sawReviewer = true;
      }
      return "";
    },
  );
  const skipPattern = /(?:^|\s)--(skip-review|no-review)(?=\s|$)/g;
  text = text.replace(skipPattern, () => {
    sawFlag = true;
    skipReview = true;
    return "";
  });
  text = text.replace(/[ \t]+/g, " ").trim();
  if (/(^|\s)--(implementers?|reviewers?|skip-review|no-review)(?=\s|=|$)/.test(text)) {
    return { text, error: "Missing value for --implementer/--reviewer model flag." };
  }
  if (skipReview && sawReviewer) {
    return { text, error: "Cannot combine --skip-review with --reviewer." };
  }
  if (!sawFlag) return { text };
  const models: ParsedModelSelection = {};
  if (implementers.length > 0) models.implementers = [...new Set(implementers)];
  if (skipReview) {
    models.skipReview = true;
  } else if (reviewers.length > 0) {
    models.reviewers = [...new Set(reviewers)];
  }
  return { text, models };
}

/** Parse the argument text of the goal-cycle command into a subcommand or a new objective. */
export function parseGoalCycleCommand(raw: string, commandName = "goal-cycle"): ParsedGoalCycleCommand {
  const extracted = extractModelFlags(raw ?? "");
  if (extracted.error) return { kind: "invalid", message: extracted.error };
  const text = extracted.text;
  const models = extracted.models;
  const rejectModels = (): ParsedGoalCycleCommand => ({
    kind: "invalid",
    message: `Model flags are only valid with a new/edit/replace objective or /${commandName} models.`,
  });
  if (!text) {
    if (models) {
      return {
        kind: "invalid",
        message: `Usage: /${commandName} <objective> --implementer <model> --reviewer <model>`,
      };
    }
    return { kind: "status" };
  }
  const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(text);
  const head = (match?.[1] ?? "").toLowerCase();
  const rest = (match?.[2] ?? "").trim();
  switch (head) {
    case "status":
      return models ? rejectModels() : { kind: "status" };
    case "history":
      return models ? rejectModels() : { kind: "history" };
    case "plan":
      return models ? rejectModels() : { kind: "plan" };
    case "pause":
      return models ? rejectModels() : { kind: "pause" };
    case "resume":
    case "continue":
      return models ? rejectModels() : { kind: "resume" };
    case "stop":
    case "cancel":
      return models ? rejectModels() : { kind: "stop" };
    case "clear":
    case "off":
    case "reset":
    case "none":
      return models ? rejectModels() : { kind: "clear" };
    case "models":
      if (!models) {
        return {
          kind: "invalid",
          message: `Usage: /${commandName} models --implementer <model> --reviewer <model> [--skip-review]`,
        };
      }
      return { kind: "models", models };
    case "help":
    case "--help":
    case "-h":
      return models ? rejectModels() : { kind: "help" };
    case "edit":
      if (!rest) {
        return {
          kind: "invalid",
          message: `Usage: /${commandName} edit <objective> [--implementer <model>] [--reviewer <model>]`,
        };
      }
      return { kind: "edit", objective: rest, ...(models ? { models } : {}) };
    case "replace":
      if (!rest) {
        return {
          kind: "invalid",
          message: `Usage: /${commandName} replace <objective> [--implementer <model>] [--reviewer <model>]`,
        };
      }
      return { kind: "replace", objective: rest, ...(models ? { models } : {}) };
    default:
      return { kind: "start", objective: text, ...(models ? { models } : {}) };
  }
}

// ---------------------------------------------------------------------------
// Event shapes (structural subset of the OpenCode session events we consume)
// ---------------------------------------------------------------------------

export type GoalCycleEvent =
  | { type: "session.agent.selected"; data: { sessionID: string; agent: string; previous?: string } }
  | { type: "session.execution.started"; data: { sessionID: string } }
  | { type: "session.execution.succeeded"; data: { sessionID: string } }
  | {
      type: "session.execution.failed";
      data: { sessionID: string; error: { type?: string; message?: string; status?: number } };
    }
  | { type: "session.execution.interrupted"; data: { sessionID: string; reason: string } }
  | { type: "session.retry.scheduled"; data: { sessionID: string; attempt?: number; at?: number } }
  | { type: "session.deleted"; data: { sessionID: string } };

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface TrackedSession {
  agent?: string;
  busy: boolean;
  retryPending: boolean;
  lastRetryAt?: number;
}

interface Disposable {
  dispose: () => Promise<void>;
}

interface InstructionsEntryApi {
  put?: (input: { sessionID: string; key: string; value: unknown }) => Promise<void>;
  remove?: (input: { sessionID: string; key: string }) => Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function isUsageLimitError(error: unknown): boolean {
  if (!isRecord(error)) return false;
  if (error.status === 429) return true;
  const text = `${typeof error.type === "string" ? error.type : ""} ${
    typeof error.message === "string" ? error.message : ""
  }`;
  return /usage[\s_-]?limit|rate[\s_-]?limit|quota|too many requests|insufficient_quota|billing/i.test(text);
}

function describePhaseGuidance(goal: GoalCycleState): string {
  switch (goal.phase) {
    case "selecting_models":
      return (
        'Next: ask the user to select implementer and reviewer models in a single question tool call, then call ' +
        'set_goal_cycle with models and phase "planning".'
      );
    case "planning":
      return (
        "Next: inspect the code read-only, present a concise plan with acceptance criteria and verification commands, " +
        "call draft_goal_cycle_plan to save the draft and move to awaiting_approval, and wait for explicit user approval."
      );
    case "awaiting_approval":
      return (
        "Waiting for explicit user approval. If the user requests edits, revise the plan and call draft_goal_cycle_plan " +
        "again. Do not implement or spawn implementers until the user approves; then call approve_goal_cycle_plan."
      );
    case "implementing":
    case "verifying":
    case "reviewing":
      return (
        "The plan is approved. Continue the implement → verify → review → fix cycle and call record_goal_cycle with " +
        "the cycle results."
      );
    default:
      return "Continue the goal cycle from this state.";
  }
}

// ---------------------------------------------------------------------------
// Plugin setup
// ---------------------------------------------------------------------------

export async function setup(ctx: ServerContext): Promise<() => Promise<void>> {
  const options: GoalCycleOptions = parseGoalCycleOptions(ctx.options);
  const storage: StorageLike = {
    get: (key) => ctx.storage.get(key),
    set: async (key, value) => {
      await ctx.storage.set(key, value as Parameters<typeof ctx.storage.set>[1]);
    },
    remove: (key) => ctx.storage.remove(key),
  };
  const clock = (): number => Date.now();

  const tracked = new Map<string, TrackedSession>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Sessions with a continuation currently in flight (guards against duplicate continuations). */
  const continuing = new Set<string>();
  /**
   * Serializes per-session goal/archive read-modify-write mutations and their `publish` within
   * this server plugin instance. Multi-process/shared-storage coordination is unsupported because
   * `ctx.storage` has no conditional write or transaction primitive, so separate processes do not
   * coordinate and remain last-writer-wins (see README, "Concurrency scope").
   */
  const sessionLock = new KeyedLock();
  const registrations: Disposable[] = [];
  let rpcRegistration: RpcRegistration<typeof GoalCycleRpc> | null = null;
  let mobileRpcRegistration: RpcRegistration<typeof MobileGoalRpc> | null = null;

  function withSessionLock<T>(sessionID: string, fn: () => Promise<T>): Promise<T> {
    return sessionLock.run(sessionID, fn);
  }

  function track<T extends Disposable>(registration: T): T {
    registrations.push(registration);
    return registration;
  }

  function ensureTracked(sessionID: string): TrackedSession {
    let entry = tracked.get(sessionID);
    if (!entry) {
      entry = { busy: false, retryPending: false };
      tracked.set(sessionID, entry);
    }
    return entry;
  }

  function cancelTimer(sessionID: string): void {
    const timer = timers.get(sessionID);
    if (timer !== undefined) {
      clearTimeout(timer);
      timers.delete(sessionID);
    }
  }

  async function emitUpdated(sessionID: string, goal: GoalCycleState | null): Promise<void> {
    if (!rpcRegistration) return;
    try {
      await rpcRegistration.events.emit("updated", { sessionID, goal });
    } catch {
      // The RPC event bus is best effort; state is already persisted.
    }
  }

  async function emitMobileChanged(sessionID: string, goal: GoalCycleState | null): Promise<void> {
    if (!mobileRpcRegistration) return;
    try {
      await mobileRpcRegistration.events.emit("changed", { sessionID, goal: toMobileGoal(goal) });
    } catch {
      // The mobile compatibility event bus is best effort; state is already persisted.
    }
  }

  function instructionsEntry(): InstructionsEntryApi | undefined {
    const session = ctx.session as unknown as { instructions?: { entry?: InstructionsEntryApi } };
    return session.instructions?.entry;
  }

  async function syncInstructions(sessionID: string, goal: GoalCycleState | null): Promise<void> {
    const entry = instructionsEntry();
    if (!entry) return;
    try {
      if (shouldHaveInstructions(goal)) {
        if (entry.put) {
          await entry.put({ sessionID, key: INSTRUCTIONS_KEY, value: formatInstructions(goal) });
        }
      } else if (entry.remove) {
        await entry.remove({ sessionID, key: INSTRUCTIONS_KEY });
      }
    } catch {
      // Instruction sync must never break a goal state transition.
    }
  }

  /**
   * Sync session instructions and publish both the goal-cycle `updated` event
   * and (when enabled) the mobile compatibility `changed` event after every state change.
   */
  async function publish(sessionID: string, goal: GoalCycleState | null): Promise<void> {
    await syncInstructions(sessionID, goal);
    await emitUpdated(sessionID, goal);
    await emitMobileChanged(sessionID, goal);
  }

  function normalizeAgent(agent: unknown): string | undefined {
    if (typeof agent !== "string") return undefined;
    const trimmed = agent.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }

  async function resolveAgent(sessionID: string): Promise<string | undefined> {
    const cached = normalizeAgent(tracked.get(sessionID)?.agent);
    if (cached) return cached;
    try {
      const info = (await ctx.session.get({ sessionID })) as unknown;
      const agent = normalizeAgent(isRecord(info) ? info.agent : undefined);
      if (agent) {
        ensureTracked(sessionID).agent = agent;
        return agent;
      }
    } catch {
      // Session lookup is best effort; an unknown agent is treated as unrestricted.
    }
    return undefined;
  }

  function isRestrictedAgent(agent: string | undefined): boolean {
    const normalized = normalizeAgent(agent);
    if (!normalized) return false;
    if (options.allowGoalExecutionFromPlan) return false;
    return options.restrictedAgents.some((restricted) => restricted.trim() === normalized);
  }

  function restrictedAgentMessage(agent: string): string {
    return (
      `Goal cycles cannot run from the restricted "${agent}" agent while allow_goal_execution_from_plan is false. ` +
      'Switch to an execution agent (for example "build") before starting, resuming, or continuing a goal cycle.'
    );
  }

  function continuationDelayMs(): number {
    return Math.max(0, Math.round(options.minContinueIntervalSeconds * 1000));
  }

  async function sendSyntheticBestEffort(sessionID: string, text: string, description?: string): Promise<boolean> {
    try {
      await ctx.session.synthetic({ sessionID, text, ...(description ? { description } : {}) });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * True while work owned by this session that will wake it on completion is still
   * running. The runner calls the idle hook again after that work finishes, so the
   * continuation must wait instead of queueing prompts behind a running subagent.
   */
  function hasBlockingBackground(
    sessionID: string,
    background: ReadonlyArray<{ readonly kind: string; readonly sessionID: string }>,
  ): boolean {
    return background.some(
      (work) =>
        (work.kind === "subagent" || work.kind === "image" || work.kind === "video" || work.kind === "codemode") &&
        work.sessionID === sessionID,
    );
  }

  // -- auto-continuation -----------------------------------------------------

  function scheduleContinuation(sessionID: string, delayMs: number): void {
    cancelTimer(sessionID);
    const timer = setTimeout(() => {
      timers.delete(sessionID);
      void runContinuation(sessionID).catch(() => undefined);
    }, Math.max(0, delayMs));
    timers.set(sessionID, timer);
  }

  /** True while the session is executing or waiting on a scheduled retry; continuation must wait. */
  function isSessionBusyForContinuation(sessionID: string): boolean {
    const entry = tracked.get(sessionID);
    return Boolean(entry?.busy || entry?.retryPending);
  }

  /**
   * Apply a pause decision. The caller must already hold the session lock; the
   * returned wrap-up prompt is sent best-effort after the lock is released.
   */
  async function pauseForDecision(
    goal: GoalCycleState,
    decision: Extract<ContinuationDecision, { action: "pause" }>,
    now: number,
  ): Promise<{ text: string; description: string }> {
    transitionGoalStatus(goal, decision.status, {
      stopReason: decision.stopReason,
      type: decision.status === "budgetLimited" ? "budget_limited" : "paused",
      detail: decision.detail,
      now,
    });
    cancelTimer(goal.sessionID);
    await saveGoal(storage, goal);
    await publish(goal.sessionID, goal);
    return {
      text: formatWrapUpPrompt(goal, decision.wrapUp, options.commandName),
      description: `Goal cycle paused: ${goal.stopReason ?? decision.stopReason}`,
    };
  }

  function handleExecutionSucceeded(sessionID: string): void {
    const entry = ensureTracked(sessionID);
    entry.busy = false;
    entry.retryPending = false;
  }

  /**
   * Runs when the session is about to go idle with no pending input. This is the
   * only place auto-continuation is scheduled, so it never races a running
   * subagent or queues a continuation into an active turn.
   */
  async function handleSessionIdle(
    sessionID: string,
    background: ReadonlyArray<{ readonly kind: string; readonly sessionID: string }>,
  ): Promise<void> {
    if (!options.autoContinue) return;
    if (continuing.has(sessionID)) return;
    if (hasBlockingBackground(sessionID, background)) return;
    // The idle hook runs just before the execution settles, so `session.execution.succeeded`
    // (which clears this flag) has not been published yet. The session is idle by definition here.
    ensureTracked(sessionID).busy = false;
    const initial = await loadGoal(storage, sessionID);
    if (!initial || initial.status !== "active") return;
    if (!initial.plan.approved || !isContinuablePhase(initial.phase)) return;
    applyOptionLimits(initial, options);
    const agent = await resolveAgent(sessionID);
    if (isRestrictedAgent(agent)) return;

    const wrapUp = await withSessionLock(sessionID, async () => {
      if (continuing.has(sessionID) || isSessionBusyForContinuation(sessionID)) return null;
      // Reload after the async lookups: the goal may have been paused, stopped, cleared, or replaced meanwhile.
      const current = await loadGoal(storage, sessionID);
      if (!current || current.status !== "active") return null;
      if (!current.plan.approved || !isContinuablePhase(current.phase)) return null;
      if (continuing.has(sessionID) || isSessionBusyForContinuation(sessionID)) return null;
      applyOptionLimits(current, options);

      const now = clock();
      accountContinuationProgress(current);
      const decision = evaluateAutoContinuation(current, options, now);
      if (decision.action === "skip") return null;
      if (decision.action === "pause") {
        return pauseForDecision(current, decision, now);
      }
      // Persist the no-progress accounting without touching `updatedAt` (which tracks goal progress).
      await saveGoal(storage, current);
      scheduleContinuation(sessionID, continuationDelayMs());
      return null;
    });
    if (wrapUp) {
      await sendSyntheticBestEffort(sessionID, wrapUp.text, wrapUp.description);
    }
  }

  async function runContinuation(sessionID: string): Promise<void> {
    if (!options.autoContinue) return;
    if (continuing.has(sessionID)) return;
    if (isSessionBusyForContinuation(sessionID)) return;
    continuing.add(sessionID);
    try {
      const initial = await loadGoal(storage, sessionID);
      if (!initial || initial.status !== "active") return;
      // Re-check after the async load: an execution may have started or scheduled a retry meanwhile.
      if (isSessionBusyForContinuation(sessionID)) return;
      applyOptionLimits(initial, options);
      const agent = await resolveAgent(sessionID);
      if (isRestrictedAgent(agent)) return;
      // Re-check again after the async agent lookup before stamping or sending anything.
      if (isSessionBusyForContinuation(sessionID)) return;
      if (!initial.plan.approved || !isContinuablePhase(initial.phase)) return;

      type ContinuationStart =
        | { readonly kind: "none" }
        | { readonly kind: "pause"; readonly wrapUp: { readonly text: string; readonly description: string } }
        | {
            readonly kind: "continue";
            readonly goal: GoalCycleState;
            readonly stamp: { readonly autoTurns: number; readonly lastContinuationAt: number | null };
            readonly text: string;
            readonly now: number;
          };

      const start = await withSessionLock(sessionID, async (): Promise<ContinuationStart> => {
        // Reload under the lock: state may have changed during the async agent lookup.
        const goal = await loadGoal(storage, sessionID);
        if (!goal || goal.status !== "active") return { kind: "none" };
        if (isSessionBusyForContinuation(sessionID)) return { kind: "none" };
        if (!goal.plan.approved || !isContinuablePhase(goal.phase)) return { kind: "none" };
        applyOptionLimits(goal, options);

        const now = clock();
        const decision = evaluateAutoContinuation(goal, options, now);
        if (decision.action === "skip") return { kind: "none" };
        if (decision.action === "pause") {
          const wrapUp = await pauseForDecision(goal, decision, now);
          return { kind: "pause", wrapUp };
        }

        const text = formatContinuationPrompt(goal);
        const stamp = { autoTurns: goal.autoTurns, lastContinuationAt: goal.lastContinuationAt };
        stampContinuationSent(goal, now);
        await saveGoal(storage, goal);
        await publish(sessionID, goal);
        return { kind: "continue", goal, stamp, text, now };
      });
      if (start.kind === "none") return;
      if (start.kind === "pause") {
        await sendSyntheticBestEffort(sessionID, start.wrapUp.text, start.wrapUp.description);
        return;
      }

      const { goal, stamp, text, now } = start;
      try {
        await ctx.session.synthetic({ sessionID, text, metadata: { source: "goal-cycle", goalID: goal.id } });
        // The goal may have been paused, stopped, cleared, or replaced while the prompt was in flight:
        // reload under the lock and never write the in-memory `goal` back over newer state.
        await withSessionLock(sessionID, async () => {
          const current = await loadGoal(storage, sessionID);
          if (!current || current.id !== goal.id || current.status !== "active") return;
          if (current.continuationFailures !== 0) {
            current.continuationFailures = 0;
            await saveGoal(storage, current);
          }
        });
      } catch {
        await withSessionLock(sessionID, async () => {
          const current = await loadGoal(storage, sessionID);
          if (!current || current.id !== goal.id || current.status !== "active") return;
          restoreContinuationStamp(current, stamp);
          current.continuationFailures += 1;
          if (current.continuationFailures >= current.maxPromptFailures) {
            transitionGoalStatus(current, "paused", {
              stopReason: "continuation_failed",
              type: "paused",
              detail: `Continuation prompt failed ${current.continuationFailures} time(s)`,
              now,
            });
            await saveGoal(storage, current);
            await publish(sessionID, current);
          } else {
            await saveGoal(storage, current);
            await publish(sessionID, current);
            scheduleContinuation(sessionID, continuationDelayMs());
          }
        });
      }
    } finally {
      continuing.delete(sessionID);
    }
  }

  async function handleExecutionFailed(sessionID: string, error: unknown): Promise<void> {
    if (!isUsageLimitError(error)) return;
    await withSessionLock(sessionID, async () => {
      const goal = await loadGoal(storage, sessionID);
      if (!goal || goal.status !== "active") return;
      cancelTimer(sessionID);
      const now = clock();
      const message = isRecord(error) && typeof error.message === "string" ? error.message : "usage or rate limit reached";
      transitionGoalStatus(goal, "usageLimited", {
        stopReason: "usage_limit",
        type: "usage_limited",
        detail: `Usage or rate limit reached: ${truncateLine(message, 200)}`,
        now,
      });
      await saveGoal(storage, goal);
      await publish(sessionID, goal);
    });
  }

  async function handleExecutionInterrupted(sessionID: string, reason: string): Promise<void> {
    await withSessionLock(sessionID, async () => {
      cancelTimer(sessionID);
      if (reason === "superseded") return; // The user sent a new message; keep the goal active.
      const goal = await loadGoal(storage, sessionID);
      if (!goal || goal.status !== "active") return;
      const now = clock();
      if (reason === "user") {
        // Reopenable cancellation: keep the phase so `/goal-cycle resume` continues where the user stopped.
        transitionGoalStatus(goal, "cancelled", {
          stopReason: "interrupted",
          type: "interrupted",
          detail: "Interrupted by the user",
          now,
        });
        await saveGoal(storage, goal);
        await publish(sessionID, goal);
        return;
      }
      if (reason === "shutdown" || reason === "inactivity") {
        transitionGoalStatus(goal, "paused", {
          stopReason: reason,
          type: "paused",
          detail: `Session interrupted (${reason})`,
          now,
        });
        await saveGoal(storage, goal);
        await publish(sessionID, goal);
      }
    });
  }

  async function handleSessionDeleted(sessionID: string): Promise<void> {
    await withSessionLock(sessionID, async () => {
      cancelTimer(sessionID);
      tracked.delete(sessionID);
      await clearSessionStorage(storage, sessionID);
      await emitUpdated(sessionID, null);
      await emitMobileChanged(sessionID, null);
    });
  }

  async function handleEvent(event: GoalCycleEvent): Promise<void> {
    switch (event.type) {
      case "session.agent.selected": {
        const entry = ensureTracked(event.data.sessionID);
        entry.agent = event.data.agent;
        return;
      }
      case "session.execution.started": {
        const sessionID = event.data.sessionID;
        const entry = ensureTracked(sessionID);
        entry.busy = true;
        entry.retryPending = false;
        await withSessionLock(sessionID, async () => {
          cancelTimer(sessionID);
        });
        return;
      }
      case "session.execution.succeeded": {
        handleExecutionSucceeded(event.data.sessionID);
        return;
      }
      case "session.execution.failed": {
        const entry = ensureTracked(event.data.sessionID);
        entry.busy = false;
        await handleExecutionFailed(event.data.sessionID, event.data.error);
        return;
      }
      case "session.execution.interrupted": {
        const entry = ensureTracked(event.data.sessionID);
        entry.busy = false;
        entry.retryPending = false;
        await handleExecutionInterrupted(event.data.sessionID, event.data.reason);
        return;
      }
      case "session.retry.scheduled": {
        // A retry is pending for this execution: remember it and never race it with a continuation timer.
        const sessionID = event.data.sessionID;
        const entry = ensureTracked(sessionID);
        entry.retryPending = true;
        entry.lastRetryAt = typeof event.data.at === "number" ? event.data.at : clock();
        await withSessionLock(sessionID, async () => {
          cancelTimer(sessionID);
        });
        return;
      }
      case "session.deleted": {
        await handleSessionDeleted(event.data.sessionID);
        return;
      }
    }
  }

  // -- commands --------------------------------------------------------------

  async function reply(invocation: CommandInvocation, text: string): Promise<void> {
    await ctx.session.prompt({
      ...invocation.prompt,
      sessionID: invocation.sessionID,
      text,
      delivery: invocation.delivery,
    });
  }

  function helpText(): string {
    const name = options.commandName;
    return [
      `Goal cycle commands (/${name}):`,
      `- /${name} — show the current goal cycle status`,
      `- /${name} <objective> [--implementer <model>]... [--reviewer <model>]... [--skip-review] — start a new goal cycle`,
      `- /${name} edit <objective> [model flags] — update the objective/models and reset plan approval`,
      `- /${name} replace <objective> [model flags] — archive/cancel the current goal and start a new one`,
      `- /${name} models [model flags] — update the implementer/reviewer models without changing the objective`,
      `- /${name} plan — show the current draft/approved plan`,
      `- /${name} history — show the current and archived goal cycles`,
      `- /${name} pause | resume | stop | clear`,
    ].join("\n");
  }

  async function pauseFromCommand(invocation: CommandInvocation, reason: string): Promise<void> {
    const sessionID = invocation.sessionID;
    const outcome = await withSessionLock(sessionID, async () => {
      const result = await pauseGoalCycle(storage, { sessionID, reason, options, now: clock() });
      cancelTimer(sessionID);
      if (!result.goal) return { kind: "missing" as const };
      if (!result.changed) return { kind: "unchanged" as const, goal: result.goal };
      await publish(sessionID, result.goal);
      return { kind: "changed" as const, goal: result.goal };
    });
    if (outcome.kind === "missing") {
      await reply(invocation, "There is no goal cycle to pause for this session.");
      return;
    }
    if (outcome.kind === "unchanged") {
      await reply(
        invocation,
        `The goal cycle is already ${outcome.goal.status}${
          outcome.goal.stopReason ? ` (reason: ${outcome.goal.stopReason})` : ""
        }. Acknowledge this in one line; do not start new work on the goal.`,
      );
      return;
    }
    await reply(
      invocation,
      `The goal cycle was paused (reason: ${outcome.goal.stopReason}). Acknowledge this to the user in one line and wait ` +
        "for them; do not start new work on the goal.",
    );
  }

  async function resumeFromCommand(invocation: CommandInvocation): Promise<void> {
    const sessionID = invocation.sessionID;
    const agent = await resolveAgent(sessionID);
    const outcome = await withSessionLock(sessionID, async () => {
      cancelTimer(sessionID);
      if (isRestrictedAgent(agent)) {
        return { kind: "restricted" as const, agent: agent ?? "plan" };
      }
      const existing = await loadGoal(storage, sessionID);
      if (!existing) return { kind: "missing" as const };
      if (existing.status === "active") {
        await publish(sessionID, existing);
        return { kind: "active" as const, goal: existing };
      }
      try {
        const goal = await resumeGoalCycle(storage, { sessionID, options, now: clock() });
        await publish(sessionID, goal);
        return { kind: "resumed" as const, goal };
      } catch (error) {
        if (error instanceof GoalCycleError) {
          return { kind: "error" as const, message: error.message };
        }
        throw error;
      }
    });
    if (outcome.kind === "restricted") {
      await reply(invocation, restrictedAgentMessage(outcome.agent));
      return;
    }
    if (outcome.kind === "missing") {
      await reply(
        invocation,
        `There is no goal cycle to resume for this session. Start one with \`/${options.commandName} <objective>\`.`,
      );
      return;
    }
    if (outcome.kind === "error") {
      await reply(invocation, outcome.message);
      return;
    }
    if (outcome.kind === "active") {
      const text =
        outcome.goal.plan.approved && isContinuablePhase(outcome.goal.phase)
          ? `The goal cycle is already active.\n\n${formatContinuationPrompt(outcome.goal)}`
          : `The goal cycle is already active (phase ${outcome.goal.phase}). Read the goal state with get_goal_cycle and continue the workflow from there.`;
      await reply(invocation, text);
      return;
    }
    const goal = outcome.goal;
    if (goal.plan.approved && isContinuablePhase(goal.phase)) {
      await reply(invocation, `The goal cycle was resumed.\n\n${formatContinuationPrompt(goal)}`);
    } else {
      await reply(
        invocation,
        `The goal cycle was resumed (phase ${goal.phase}). Read get_goal_cycle; if the phase is planning or ` +
          "awaiting_approval, present the plan and wait for explicit user approval before calling approve_goal_cycle_plan.",
      );
    }
  }

  async function stopFromCommand(invocation: CommandInvocation): Promise<void> {
    const sessionID = invocation.sessionID;
    const result = await withSessionLock(sessionID, async () => {
      const stopped = await stopGoalCycle(storage, { sessionID, reason: "user_stopped", options, now: clock() });
      cancelTimer(sessionID);
      if (stopped.changed && stopped.goal) await publish(sessionID, stopped.goal);
      return stopped;
    });
    if (!result.goal) {
      await reply(invocation, "There is no goal cycle to stop for this session.");
      return;
    }
    if (!result.changed) {
      await reply(invocation, `The goal cycle is already ${result.goal.status}. Acknowledge this in one line.`);
      return;
    }
    await reply(
      invocation,
      "The goal cycle was stopped (cancelled) and recorded. Acknowledge this to the user in one line and do not " +
        "continue work on the goal unless the user starts a new one.",
    );
  }

  async function clearFromCommand(invocation: CommandInvocation): Promise<void> {
    const sessionID = invocation.sessionID;
    const result: ClearGoalCycleResult = await withSessionLock(sessionID, async () => {
      const cleared = await clearGoalCycle(storage, { sessionID, now: clock() });
      cancelTimer(sessionID);
      await publish(sessionID, null);
      return cleared;
    });
    await reply(
      invocation,
      result.cleared
        ? "The active goal cycle was archived and cleared. Acknowledge this to the user in one line."
        : "There is no active goal cycle to clear for this session.",
    );
  }

  async function editFromCommand(
    invocation: CommandInvocation,
    rawObjective: string,
    models?: ParsedModelSelection,
  ): Promise<void> {
    const sessionID = invocation.sessionID;
    let outcome;
    try {
      outcome = await withSessionLock(sessionID, async () => {
        cancelTimer(sessionID);
        const existing = await loadGoal(storage, sessionID);
        if (!existing) return { kind: "missing" as const };
        const goal = await setGoalCycle(storage, {
          sessionID,
          objective: rawObjective,
          models,
          options,
          now: clock(),
        });
        const objectiveChanged = goal.objective !== existing.objective;
        const modelsChanged = JSON.stringify(goal.models) !== JSON.stringify(existing.models);
        const phaseChanged = goal.phase !== existing.phase;
        if (!objectiveChanged) {
          if (modelsChanged || phaseChanged) {
            await publish(sessionID, goal);
            return { kind: "modelsUpdated" as const, goal };
          }
          return { kind: "unchanged" as const, goal };
        }
        await publish(sessionID, goal);
        return { kind: "objectiveUpdated" as const, goal };
      });
    } catch (error) {
      if (error instanceof GoalCycleError) {
        await reply(invocation, error.message);
        return;
      }
      throw error;
    }
    if (outcome.kind === "missing") {
      await reply(
        invocation,
        `There is no goal cycle to edit for this session. Start one with \`/${options.commandName} <objective>\`.`,
      );
      return;
    }
    const goal = outcome.goal;
    if (outcome.kind === "modelsUpdated") {
      await reply(
        invocation,
        `The goal models were updated (${formatModelsLine(goal)}). The objective is unchanged, so plan approval ` +
          `was not reset (approved: ${goal.plan.approved ? "yes" : "no"}, phase: ${goal.phase}, cycle: ${goal.cycle}).\n\n` +
          `Objective: ${goal.objective}`,
      );
      return;
    }
    if (outcome.kind === "unchanged") {
      await reply(
        invocation,
        "The goal objective is unchanged, so plan approval was not reset " +
          `(approved: ${goal.plan.approved ? "yes" : "no"}, phase: ${goal.phase}, cycle: ${goal.cycle}). ` +
          "Continue from the current state, or pass a different objective to reset the plan.\n\n" +
          `Objective: ${goal.objective}`,
      );
      return;
    }
    await reply(
      invocation,
      "The goal objective was updated and plan approval was reset. Re-inspect the code (read-only), present an " +
        "updated plan for explicit approval, save it with draft_goal_cycle_plan, then call " +
        "approve_goal_cycle_plan once the user approves.\n\n" +
        `New objective: ${goal.objective}`,
    );
  }

  async function modelsFromCommand(invocation: CommandInvocation, models: ParsedModelSelection): Promise<void> {
    const sessionID = invocation.sessionID;
    let outcome;
    try {
      outcome = await withSessionLock(sessionID, async () => {
        cancelTimer(sessionID);
        const existing = await loadGoal(storage, sessionID);
        if (!existing) return { kind: "missing" as const };
        const goal = await setGoalCycle(storage, { sessionID, models, options, now: clock() });
        await publish(sessionID, goal);
        return { kind: "updated" as const, goal };
      });
    } catch (error) {
      if (error instanceof GoalCycleError) {
        await reply(invocation, error.message);
        return;
      }
      throw error;
    }
    if (outcome.kind === "missing") {
      await reply(
        invocation,
        `There is no goal cycle to update models for this session. Start one with \`/${options.commandName} <objective>\`.`,
      );
      return;
    }
    const goal = outcome.goal;
    await reply(
      invocation,
      `Goal cycle models updated (${formatModelsLine(goal)}). Phase: ${goal.phase}. ${describePhaseGuidance(goal)}`,
    );
  }

  async function planFromCommand(invocation: CommandInvocation): Promise<void> {
    const goal = await withSessionLock(invocation.sessionID, () => loadGoal(storage, invocation.sessionID));
    if (!goal) {
      await reply(
        invocation,
        `No goal cycle is recorded for this session. Use \`/${options.commandName} <objective>\` to start one.`,
      );
      return;
    }
    await reply(
      invocation,
      `${formatGoalCyclePlan(goal)}\n\nReport this goal-cycle plan to the user concisely. Do not start implementation unless the user explicitly approves.`,
    );
  }

  async function startFromCommand(
    invocation: CommandInvocation,
    rawObjective: string,
    replace: boolean,
    models?: ParsedModelSelection,
  ): Promise<void> {
    const sessionID = invocation.sessionID;
    const agent = await resolveAgent(sessionID);
    if (isRestrictedAgent(agent)) {
      await reply(invocation, restrictedAgentMessage(agent ?? "plan"));
      return;
    }
    let outcome;
    try {
      outcome = await withSessionLock(sessionID, async () => {
        const existing = await loadGoal(storage, sessionID);
        if (!replace && existing && !isClosedStatus(existing.status)) {
          return { kind: "exists" as const, existing };
        }
        const objective = validateObjective(rawObjective, options.maxObjectiveChars);
        const goal = await startGoalCycle(storage, {
          sessionID,
          objective,
          models,
          options,
          now: clock(),
          archiveReason: existing && !isClosedStatus(existing.status) ? "replaced" : "new_goal",
        });
        cancelTimer(sessionID);
        await publish(sessionID, goal);
        return { kind: "started" as const, goal };
      });
    } catch (error) {
      if (error instanceof GoalCycleError) {
        await reply(invocation, error.message);
        return;
      }
      throw error;
    }
    if (outcome.kind === "exists") {
      const name = options.commandName;
      const existing = outcome.existing;
      await reply(
        invocation,
        `An active goal cycle already exists for this session (status: ${existing.status}, phase: ${existing.phase}): ` +
          `"${truncateLine(existing.objective, 200)}". Use \`/${name} replace <objective>\` to replace it, ` +
          `\`/${name} edit <objective>\` to update it, or \`/${name} clear\` to archive and clear it.`,
      );
      return;
    }
    await reply(
      invocation,
      formatCoordinatorInstructions(outcome.goal.objective, { commandName: options.commandName, goal: outcome.goal }),
    );
  }

  // -- mobile Goal UI compatibility command (`/goal`) -----------------------

  async function mobileGoalUsageError(sessionID: string): Promise<Error> {
    const goal = await withSessionLock(sessionID, () => loadGoal(storage, sessionID));
    const lines: string[] = [];
    if (goal) {
      lines.push(`Goal ${goal.status}: ${truncateLine(goal.objective, 200)}`);
      const mapped = toMobileGoal(goal);
      if (mapped?.reason) lines.push(mapped.reason);
    }
    lines.push(MOBILE_GOAL_USAGE);
    return new Error(lines.join("\n"));
  }

  async function mobilePause(sessionID: string): Promise<void> {
    await withSessionLock(sessionID, async () => {
      const existing = await loadGoal(storage, sessionID);
      if (!existing || existing.status !== "active") {
        throw new Error("No active goal to pause.");
      }
      const result = await pauseGoalCycle(storage, {
        sessionID,
        reason: "user_paused",
        options,
        now: clock(),
      });
      cancelTimer(sessionID);
      if (!result.goal) throw new Error("No active goal to pause.");
      await publish(sessionID, result.goal);
    });
  }

  async function mobileResume(sessionID: string): Promise<void> {
    const agent = await resolveAgent(sessionID);
    await withSessionLock(sessionID, async () => {
      if (isRestrictedAgent(agent)) {
        throw new Error(restrictedAgentMessage(agent ?? "plan"));
      }
      const existing = await loadGoal(storage, sessionID);
      if (!existing || existing.status === "active" || !isResumableGoal(existing)) {
        throw new Error("No paused goal to resume.");
      }
      const goal = await resumeGoalCycle(storage, { sessionID, options, now: clock() });
      cancelTimer(sessionID);
      await publish(sessionID, goal);
      if (goal.plan.approved && isContinuablePhase(goal.phase)) {
        scheduleContinuation(sessionID, 0);
      }
    });
  }

  async function mobileClear(sessionID: string): Promise<void> {
    await withSessionLock(sessionID, async () => {
      const existing = await loadGoal(storage, sessionID);
      if (!existing) throw new Error("No goal is set.");
      await clearGoalCycle(storage, { sessionID, now: clock() });
      cancelTimer(sessionID);
      await publish(sessionID, null);
    });
  }

  async function handleMobileGoalCommand(invocation: CommandInvocation): Promise<void> {
    const sessionID = invocation.sessionID;
    const text = parseMobileGoalPrompt(invocation.prompt?.text);
    const subcommand = text.toLowerCase();
    if (!text) throw await mobileGoalUsageError(sessionID);
    if (subcommand === "pause") {
      await mobilePause(sessionID);
      return;
    }
    if (subcommand === "resume") {
      await mobileResume(sessionID);
      return;
    }
    if (subcommand === "clear") {
      await mobileClear(sessionID);
      return;
    }
    await startFromCommand(invocation, text, false);
  }

  async function handleGoalCycleCommand(invocation: CommandInvocation): Promise<void> {
    const parsed = parseGoalCycleCommand(invocation.prompt?.text ?? "", options.commandName);
    const sessionID = invocation.sessionID;
    switch (parsed.kind) {
      case "status": {
        const goal = await withSessionLock(sessionID, () => loadGoal(storage, sessionID));
        if (!goal) {
          await reply(
            invocation,
            `No goal cycle is recorded for this session. Use \`/${options.commandName} <objective>\` to start one.`,
          );
          return;
        }
        await reply(
          invocation,
          `${formatGoalCycleStatus(goal, clock())}\n\nReport this goal-cycle status to the user concisely. Do not start new work unless the user asks.`,
        );
        return;
      }
      case "history": {
        const { current, archived } = await withSessionLock(sessionID, () => loadSessionState(storage, sessionID));
        await reply(
          invocation,
          `${formatGoalCycleHistory(current, archived, clock())}\n\nSummarize this goal-cycle history for the user concisely.`,
        );
        return;
      }
      case "plan":
        await planFromCommand(invocation);
        return;
      case "models":
        await modelsFromCommand(invocation, parsed.models);
        return;
      case "pause":
        await pauseFromCommand(invocation, "user_paused");
        return;
      case "resume":
        await resumeFromCommand(invocation);
        return;
      case "stop":
        await stopFromCommand(invocation);
        return;
      case "clear":
        await clearFromCommand(invocation);
        return;
      case "edit":
        await editFromCommand(invocation, parsed.objective, parsed.models);
        return;
      case "replace":
        await startFromCommand(invocation, parsed.objective, true, parsed.models);
        return;
      case "start":
        await startFromCommand(invocation, parsed.objective, false, parsed.models);
        return;
      case "help":
        await reply(invocation, `Show this goal-cycle command reference to the user:\n\n${helpText()}`);
        return;
      case "invalid":
        await reply(invocation, `${parsed.message}\n\n${helpText()}`);
        return;
    }
  }

  // -- tools -----------------------------------------------------------------

  function toolSession(context: ToolContext): string {
    return String(context.sessionID);
  }

  /** Only a non-empty trimmed string agent identity counts; missing/undefined/empty stays unknown (unrestricted). */
  function toolAgent(context: ToolContext): string | undefined {
    return normalizeAgent((context as { agent?: unknown }).agent);
  }

  function assertToolAgentMayExecute(context: ToolContext): void {
    const agent = toolAgent(context);
    if (agent !== undefined && isRestrictedAgent(agent)) {
      throw new GoalCycleError("restricted", restrictedAgentMessage(agent));
    }
  }

  const toolRegistration = await ctx.tool.transform((editor) => {
    editor.add({
      name: "get_goal_cycle",
      description:
        "Read the current goal-cycle state for this session: objective, status, phase, cycle number, approved plan " +
        "criteria, verification commands, selected models, implementer session IDs, and the latest cycle record. " +
        "Use it after compaction or before resuming work.",
      input: NO_ARGS_SCHEMA,
      execute: async (_input, context) => {
        const sessionID = toolSession(context);
        const goal = await withSessionLock(sessionID, () => loadGoal(storage, sessionID));
        return {
          content: formatGoalCycleStatus(goal, clock()),
          metadata: {
            sessionID,
            hasGoal: goal !== null,
            status: goal?.status ?? null,
            phase: goal?.phase ?? null,
            cycle: goal?.cycle ?? 0,
          },
        };
      },
    });

    editor.add({
      name: "get_goal_cycle_history",
      description:
        "Read the goal-cycle history for this session: the current goal and all archived goal cycles (replaced, " +
        "cleared, or superseded), newest first.",
      input: NO_ARGS_SCHEMA,
      execute: async (_input, context) => {
        const sessionID = toolSession(context);
        const { current, archived } = await withSessionLock(sessionID, () => loadSessionState(storage, sessionID));
        return {
          content: formatGoalCycleHistory(current, archived, clock()),
          metadata: { sessionID, hasCurrent: current !== null, archivedCount: archived.length },
        };
      },
    });

    editor.add({
      name: "set_goal_cycle",
      description:
        "Create or update the goal cycle for this session: set/update the objective, record the selected implementer " +
        "and reviewer models (or skipReview), and advance the workflow phase (selecting_models → planning → " +
        "awaiting_approval). Changing the objective resets plan approval. Moving from implementing/verifying/reviewing " +
        "back to selecting_models/planning/awaiting_approval clears plan approval while retaining the draft plan " +
        "(criteria, verificationCommands, summary), so re-entering implementation requires approve_goal_cycle_plan " +
        "again. Phases implementing/verifying/reviewing require an approved plan (use approve_goal_cycle_plan).",
      input: {
        type: "object",
        properties: {
          objective: {
            type: "string",
            description:
              "Goal objective. Required when starting a goal from this tool; changing it resets plan approval and returns the phase to planning.",
          },
          implementers: {
            type: "array",
            items: { type: "string" },
            description: "Implementer model names chosen by the user.",
          },
          reviewers: {
            type: "array",
            items: { type: "string" },
            description: "Reviewer model names chosen by the user.",
          },
          skipReview: {
            type: "boolean",
            description: "True only when the user explicitly asked to run without independent reviewers.",
          },
          phase: {
            type: "string",
            enum: [...SETTABLE_PHASES],
            description:
              "Workflow phase to record. Moving from implementing/verifying/reviewing back to " +
              "selecting_models/planning/awaiting_approval clears plan approval while retaining the draft plan " +
              "(criteria, verificationCommands, summary) and requires approve_goal_cycle_plan again.",
          },
        },
        additionalProperties: false,
      },
      execute: async (input, context) => {
        const sessionID = toolSession(context);
        const args = requireRecord(input, "set_goal_cycle");
        const objective = optionalString(args, "objective", "set_goal_cycle");
        const implementers = optionalStringArray(args, "implementers", "set_goal_cycle");
        const reviewers = optionalStringArray(args, "reviewers", "set_goal_cycle");
        const skipReview = optionalBoolean(args, "skipReview", "set_goal_cycle");
        const phase = optionalEnum(args, "phase", SETTABLE_PHASES, "set_goal_cycle");
        const agent = toolAgent(context);
        return withSessionLock(sessionID, async () => {
          if (agent !== undefined && isRestrictedAgent(agent)) {
            const existing = await loadGoal(storage, sessionID);
            const startingGoal = existing === null && objective !== undefined;
            const enteringImplementation = existing !== null && isImplementationPhase(phase);
            if (startingGoal || enteringImplementation) {
              throw new GoalCycleError("restricted", restrictedAgentMessage(agent));
            }
          }
          const goal = await setGoalCycle(storage, {
            sessionID,
            objective,
            models: { implementers, reviewers, skipReview },
            phase,
            options,
            now: clock(),
          });
          await publish(sessionID, goal);
          return {
            content: `Goal cycle state updated (status: ${goal.status}, phase: ${goal.phase}, cycle: ${goal.cycle}). ${describePhaseGuidance(goal)}`,
            metadata: { sessionID, status: goal.status, phase: goal.phase, cycle: goal.cycle },
          };
        });
      },
    });

    editor.add({
      name: "draft_goal_cycle_plan",
      description:
        "Save or update the draft plan before implementation (summary, observable acceptance criteria, exact " +
        "verification commands) and move the goal to phase awaiting_approval. This does NOT approve the plan. " +
        "Present the plan to the user; call this tool again after requested edits; call approve_goal_cycle_plan only " +
        "after explicit user approval.",
      input: {
        type: "object",
        properties: {
          summary: { type: "string", description: "Short summary of the proposed plan." },
          criteria: {
            type: "array",
            items: { type: "string" },
            description:
              "Observable, testable acceptance criteria that define done (resend the full list when editing; omit to keep the previous criteria).",
          },
          verificationCommands: {
            type: "array",
            items: { type: "string" },
            description:
              "Exact commands to run after each implementation or fix pass (resend the full list when editing; omit to keep the previous commands).",
          },
        },
        additionalProperties: false,
      },
      execute: async (input, context) => {
        const sessionID = toolSession(context);
        const args = requireRecord(input, "draft_goal_cycle_plan");
        const criteria = optionalStringArray(args, "criteria", "draft_goal_cycle_plan");
        const verificationCommands = optionalStringArray(args, "verificationCommands", "draft_goal_cycle_plan");
        const summary = optionalString(args, "summary", "draft_goal_cycle_plan");
        return withSessionLock(sessionID, async () => {
          const goal = await saveGoalPlanDraft(storage, {
            sessionID,
            criteria,
            verificationCommands,
            summary,
            options,
            now: clock(),
          });
          await publish(sessionID, goal);
          return {
            content:
              `Draft plan saved (${goal.plan.criteria.length} acceptance criteria, ` +
              `${goal.plan.verificationCommands.length} verification commands); phase is awaiting_approval. ` +
              "The plan is NOT approved yet. Present the plan to the user for editing/approval; if they request edits, " +
              "call draft_goal_cycle_plan again with the revised plan; call approve_goal_cycle_plan only after explicit " +
              "user approval.",
            metadata: {
              sessionID,
              status: goal.status,
              phase: goal.phase,
              criteria: goal.plan.criteria.length,
              approved: false,
            },
          };
        });
      },
    });

    editor.add({
      name: "approve_goal_cycle_plan",
      description:
        "Record the user-approved plan and move the goal to phase implementing. Call only after the user explicitly " +
        "approves the presented plan. Provide the observable acceptance criteria (the exit gate), the exact " +
        "verification commands, and a short plan summary.",
      input: {
        type: "object",
        properties: {
          criteria: {
            type: "array",
            items: { type: "string" },
            description: "Observable, testable acceptance criteria that define done (the exit gate).",
          },
          verificationCommands: {
            type: "array",
            items: { type: "string" },
            description: "Exact commands to run after each implementation or fix pass.",
          },
          summary: { type: "string", description: "Short summary of the approved plan." },
        },
        required: ["criteria"],
        additionalProperties: false,
      },
      execute: async (input, context) => {
        const sessionID = toolSession(context);
        assertToolAgentMayExecute(context);
        const args = requireRecord(input, "approve_goal_cycle_plan");
        const criteria = optionalStringArray(args, "criteria", "approve_goal_cycle_plan");
        if (criteria === undefined) {
          throw new GoalCycleError(
            "invalid",
            "approve_goal_cycle_plan requires a criteria array of acceptance criteria.",
          );
        }
        const verificationCommands = optionalStringArray(args, "verificationCommands", "approve_goal_cycle_plan");
        const summary = optionalString(args, "summary", "approve_goal_cycle_plan");
        return withSessionLock(sessionID, async () => {
          const goal = await approveGoalPlan(storage, {
            sessionID,
            criteria,
            verificationCommands,
            summary,
            options,
            now: clock(),
          });
          await publish(sessionID, goal);
          return {
            content:
              `Plan approved and recorded (${goal.plan.criteria.length} acceptance criteria, ` +
              `${goal.plan.verificationCommands.length} verification commands). Phase is now "implementing" at cycle ` +
              `${goal.cycle}. Start Cycle 1: spawn the implementer subagent(s) for the approved plan, run the integrated ` +
              "verification commands yourself, launch fresh reviewer subagent(s) unless skipReview is true, reconcile " +
              "the findings, then call record_goal_cycle.",
            metadata: { sessionID, phase: goal.phase, criteria: goal.plan.criteria.length },
          };
        });
      },
    });

    editor.add({
      name: "record_goal_cycle",
      description:
        "Record one implement → verify → review cycle: summary, whether integrated verification passed, " +
        "verification results, the number of confirmed unresolved material review issues, any persistent blockers, " +
        "and implementer subagent session IDs. Cycle numbers increment automatically. Two consecutive cycles with " +
        "the same blocker/check failure without meaningful reduction pause the goal as a stuck loop.",
      input: {
        type: "object",
        properties: {
          summary: { type: "string", description: "What changed in this cycle." },
          checksPassed: {
            type: "boolean",
            description: "True only when every integrated verification command passed.",
          },
          verificationSummary: {
            type: "string",
            description: "Concise verification results: commands run and their outcomes.",
          },
          materialIssues: {
            type: "integer",
            minimum: 0,
            description: "Count of confirmed, unresolved material review findings after reconciling reviewers.",
          },
          blockers: {
            type: "array",
            items: { type: "string" },
            description: "Persistent blockers or failing checks that remain.",
          },
          implementerSessions: {
            type: "object",
            additionalProperties: { type: "string" },
            description: "Map of role or model to the implementer subagent sessionID used in this cycle.",
          },
          cycle: {
            type: "integer",
            minimum: 1,
            description: "Optional explicit cycle number; defaults to the next cycle.",
          },
        },
        required: ["summary", "checksPassed"],
        additionalProperties: false,
      },
      execute: async (input, context) => {
        const sessionID = toolSession(context);
        const args = requireRecord(input, "record_goal_cycle");
        const cycle = optionalInteger(args, "cycle", "record_goal_cycle");
        const summary = requireString(args, "summary", "record_goal_cycle");
        const checksPassed = requireBoolean(args, "checksPassed", "record_goal_cycle");
        const verificationSummary = optionalString(args, "verificationSummary", "record_goal_cycle");
        const materialIssues = optionalInteger(args, "materialIssues", "record_goal_cycle");
        const blockers = optionalStringArray(args, "blockers", "record_goal_cycle");
        const implementerSessions = optionalSessionMap(args, "implementerSessions", "record_goal_cycle");
        const result = await withSessionLock(sessionID, async () => {
          const recorded = await recordGoalCycle(storage, {
            sessionID,
            cycle,
            summary,
            checksPassed,
            verificationSummary,
            materialIssues,
            blockers,
            implementerSessions,
            options,
            now: clock(),
          });
          await publish(sessionID, recorded.goal);
          return recorded;
        });
        const record = result.cycleRecord;
        let content =
          `Recorded cycle ${record.cycle}: checks ${record.checksPassed ? "passed" : "failed"}, ` +
          `${record.materialIssues} material issue(s), ${record.blockers.length} blocker(s).`;
        if (result.warnings.length > 0) content += `\n\n${result.warnings.join("\n")}`;
        if (!result.stuck && result.goal.status === "active" && isExitGateMet(result.goal)) {
          content +=
            '\n\nAll exit-gate conditions look satisfied. Call complete_goal_cycle with status "complete" and concrete ' +
            "evidence (or keep cycling if any acceptance criterion is still unproven).";
        }
        return {
          content,
          metadata: {
            sessionID,
            status: result.goal.status,
            phase: result.goal.phase,
            cycle: result.goal.cycle,
            stuck: result.stuck,
            checksPassed: record.checksPassed,
          },
        };
      },
    });

    editor.add({
      name: "update_goal_cycle_status",
      description:
        "Pause the goal cycle while waiting on the user or blocked (action pause, default reason awaiting_user), " +
        "resume a paused/interrupted/limited goal (action resume), and/or update the workflow phase. Moving from " +
        "implementing/verifying/reviewing back to selecting_models/planning/awaiting_approval clears plan approval " +
        "while retaining the draft plan (criteria, verificationCommands, summary) and requires " +
        "approve_goal_cycle_plan again. Resuming and phase updates to implementing/verifying/reviewing are refused " +
        "from restricted agents such as plan.",
      input: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["pause", "resume"],
            description: "pause the goal, or resume a paused/interrupted/limited goal.",
          },
          reason: {
            type: "string",
            description: 'Reason recorded with pause (default "awaiting_user").',
          },
          phase: {
            type: "string",
            enum: [...SETTABLE_PHASES],
            description:
              "Optional workflow phase update. Moving from implementing/verifying/reviewing back to " +
              "selecting_models/planning/awaiting_approval clears plan approval while retaining the draft plan " +
              "(criteria, verificationCommands, summary) and requires approve_goal_cycle_plan again.",
          },
        },
        additionalProperties: false,
      },
      execute: async (input, context) => {
        const sessionID = toolSession(context);
        const args = requireRecord(input, "update_goal_cycle_status");
        const action = optionalEnum(args, "action", ["pause", "resume"] as const, "update_goal_cycle_status");
        const reason = optionalString(args, "reason", "update_goal_cycle_status");
        const phase = optionalEnum(args, "phase", SETTABLE_PHASES, "update_goal_cycle_status");
        if (!action && !phase) {
          throw new GoalCycleError(
            "invalid",
            'update_goal_cycle_status requires an "action" ("pause" or "resume") and/or a "phase".',
          );
        }
        const agent = toolAgent(context);
        if (
          agent !== undefined &&
          isRestrictedAgent(agent) &&
          (action === "resume" || isImplementationPhase(phase))
        ) {
          throw new GoalCycleError("restricted", restrictedAgentMessage(agent));
        }
        // Validate the complete action+phase request against persisted state under the session
        // lock before any mutation, timer cancellation, or RPC event so a rejected combination
        // is atomic and concurrent writers cannot interleave.
        return withSessionLock(sessionID, async () => {
          const existing = await loadGoal(storage, sessionID);
          if (!existing) {
            throw new GoalCycleError(
              "not_found",
              action === undefined
                ? `No goal cycle exists for this session. Start one with /${options.commandName} <objective> or pass an objective.`
                : "No goal cycle exists for this session.",
            );
          }
          let effectiveStatus = existing.status;
          if (action === "resume") {
            if (existing.status !== "active") {
              if (!isResumableGoal(existing)) {
                throw new GoalCycleError(
                  "closed",
                  `Goal cycle is already ${existing.status}${existing.stopReason ? ` (${existing.stopReason})` : ""} ` +
                    `and cannot be resumed. Start a new goal with /${options.commandName} <objective>.`,
                );
              }
              effectiveStatus = "active";
            }
          } else if (action === "pause" && !isClosedStatus(existing.status)) {
            effectiveStatus = "paused";
          }
          if (phase !== undefined) {
            if (isClosedStatus(effectiveStatus)) {
              throw new GoalCycleError(
                "closed",
                `Goal cycle is already ${effectiveStatus}; start a new goal with /${options.commandName} replace <objective> or clear it first.`,
              );
            }
            if (isTerminalPhase(phase)) {
              throw new GoalCycleError(
                "invalid",
                `Phase "${String(phase)}" cannot be set directly; use complete_goal_cycle or stop_goal_cycle to close the goal.`,
              );
            }
            if (isImplementationPhase(phase) && !existing.plan.approved) {
              throw new GoalCycleError(
                "invalid",
                `Cannot move to phase "${phase}" before the plan is approved. Call approve_goal_cycle_plan first.`,
              );
            }
          }

          const messages: string[] = [];
          let goal: GoalCycleState | null = null;
          if (action === "pause") {
            const result = await pauseGoalCycle(storage, {
              sessionID,
              reason: reason ?? "awaiting_user",
              options,
              now: clock(),
            });
            goal = result.goal;
            if (!goal) {
              throw new GoalCycleError("not_found", "No goal cycle exists for this session.");
            }
            cancelTimer(sessionID);
            messages.push(
              result.changed
                ? `Goal paused (reason: ${goal.stopReason}). Wait for the user's direction before resuming.`
                : `Goal is already ${goal.status}${goal.stopReason ? ` (reason: ${goal.stopReason})` : ""}.`,
            );
          }
          if (action === "resume") {
            goal = await resumeGoalCycle(storage, { sessionID, options, now: clock() });
            cancelTimer(sessionID);
            messages.push(
              goal.plan.approved && isContinuablePhase(goal.phase)
                ? `Goal resumed (phase: ${goal.phase}, cycle: ${goal.cycle}). Continue the implement → verify → review → fix cycle now.`
                : `Goal resumed (phase: ${goal.phase}). Follow the workflow for this phase.`,
            );
          }
          if (phase !== undefined) {
            goal = await setGoalCycle(storage, { sessionID, phase, options, now: clock() });
            messages.push(`Phase set to ${goal.phase}. ${describePhaseGuidance(goal)}`);
          }
          if (goal) await publish(sessionID, goal);
          return {
            content: messages.join(" "),
            metadata: {
              sessionID,
              status: goal?.status ?? null,
              phase: goal?.phase ?? null,
              cycle: goal?.cycle ?? 0,
            },
          };
        });
      },
    });

    editor.add({
      name: "complete_goal_cycle",
      description:
        'Close the goal cycle. status "complete" requires an approved plan, at least one recorded cycle, a latest ' +
        "cycle whose verification checks passed, zero unresolved material review issues (unless review was explicitly " +
        'skipped), and non-empty evidence; every unmet condition is reported. status "unmet" requires a non-empty blocker.',
      input: {
        type: "object",
        properties: {
          status: {
            type: "string",
            enum: ["complete", "unmet"],
            description: '"complete" only when every exit-gate condition holds; "unmet" when a blocker prevents completion.',
          },
          evidence: {
            type: "string",
            description:
              'Concrete completion evidence for status "complete": verification results, review outcome, and acceptance-criteria coverage.',
          },
          blocker: {
            type: "string",
            description: 'What blocks the goal. Required for status "unmet".',
          },
        },
        required: ["status"],
        additionalProperties: false,
      },
      execute: async (input, context) => {
        const sessionID = toolSession(context);
        const args = requireRecord(input, "complete_goal_cycle");
        const status = optionalEnum(args, "status", ["complete", "unmet"] as const, "complete_goal_cycle");
        if (!status) {
          throw new GoalCycleError("invalid", 'complete_goal_cycle requires status "complete" or "unmet".');
        }
        const evidence = optionalString(args, "evidence", "complete_goal_cycle");
        const blocker = optionalString(args, "blocker", "complete_goal_cycle");
        const goal = await withSessionLock(sessionID, async () => {
          const completed = await completeGoalCycle(storage, {
            sessionID,
            status,
            evidence,
            blocker,
            options,
            now: clock(),
          });
          cancelTimer(sessionID);
          await publish(sessionID, completed);
          return completed;
        });
        const content =
          status === "complete"
            ? "Goal cycle completed and closed; completion evidence recorded. Deliver the final summary to the user: " +
              "outcome, total cycles completed, files changed, verification commands and results, key issues caught and " +
              "fixed by review, and residual risks or follow-ups."
            : `Goal cycle closed as unmet. Blocker recorded: ${goal.blocker}. Report the blocker and remaining work to the user.`;
        return {
          content,
          metadata: { sessionID, status: goal.status, phase: goal.phase, cycle: goal.cycle },
        };
      },
    });

    editor.add({
      name: "stop_goal_cycle",
      description:
        "Cancel the active goal cycle (terminal status cancelled). Use only when the user asks to stop the goal.",
      input: {
        type: "object",
        properties: {
          reason: { type: "string", description: 'Reason recorded with the cancellation (default "user_stopped").' },
        },
        additionalProperties: false,
      },
      execute: async (input, context) => {
        const sessionID = toolSession(context);
        const args = requireRecord(input, "stop_goal_cycle");
        const result = await withSessionLock(sessionID, async () => {
          const stopped = await stopGoalCycle(storage, {
            sessionID,
            reason: optionalString(args, "reason", "stop_goal_cycle") ?? "user_stopped",
            options,
            now: clock(),
          });
          cancelTimer(sessionID);
          if (stopped.changed && stopped.goal) await publish(sessionID, stopped.goal);
          return stopped;
        });
        if (!result.goal) {
          return { content: "No goal cycle exists for this session.", metadata: { sessionID, changed: false } };
        }
        return {
          content: result.changed
            ? `Goal cycle stopped (cancelled, reason: ${result.goal.stopReason}). Do not continue work on the goal unless the user starts a new one.`
            : `Goal cycle is already ${result.goal.status}; nothing to stop.`,
          metadata: { sessionID, status: result.goal.status, changed: result.changed },
        };
      },
    });

    editor.add({
      name: "clear_goal_cycle",
      description:
        "Archive and clear the active goal cycle for this session (history is kept). Use only when the user asks to clear or reset the goal.",
      input: NO_ARGS_SCHEMA,
      execute: async (_input, context) => {
        const sessionID = toolSession(context);
        const result = await withSessionLock(sessionID, async () => {
          const cleared = await clearGoalCycle(storage, { sessionID, now: clock() });
          cancelTimer(sessionID);
          await publish(sessionID, null);
          return cleared;
        });
        return {
          content: result.cleared
            ? "Goal cycle archived and cleared. There is no active goal cycle for this session now."
            : "No goal cycle exists for this session; nothing to clear.",
          metadata: { sessionID, cleared: result.cleared, archived: result.archived },
        };
      },
    });
  });

  // -- RPC -------------------------------------------------------------------

  rpcRegistration = await ctx.rpc.register(GoalCycleRpc, {
    get: async (input) => {
      const { sessionID } = input as { sessionID: string };
      const goal = await withSessionLock(sessionID, () => loadGoal(storage, sessionID));
      return { goal };
    },
    history: async (input) => {
      const { sessionID } = input as { sessionID: string };
      const { current, archived } = await withSessionLock(sessionID, () => loadSessionState(storage, sessionID));
      return { current, archived };
    },
    pause: async (input) => {
      const { sessionID, reason } = input as { sessionID: string; reason?: string };
      return withSessionLock(sessionID, async () => {
        const result = await pauseGoalCycle(storage, {
          sessionID,
          reason: reason ?? "user_paused",
          options,
          now: clock(),
        });
        cancelTimer(sessionID);
        if (result.changed) await publish(sessionID, result.goal);
        return { goal: result.goal };
      });
    },
    resume: async (input) => {
      const { sessionID } = input as { sessionID: string };
      // RPC callers do not carry an agent identity; enforce the same Plan-mode restriction as commands/tools.
      const agent = await resolveAgent(sessionID);
      if (isRestrictedAgent(agent)) {
        const goal = await withSessionLock(sessionID, () => loadGoal(storage, sessionID));
        return { goal, error: restrictedAgentMessage(agent ?? "plan") };
      }
      return withSessionLock(sessionID, async () => {
        try {
          const goal = await resumeGoalCycle(storage, { sessionID, options, now: clock() });
          cancelTimer(sessionID);
          await publish(sessionID, goal);
          if (goal.plan.approved && isContinuablePhase(goal.phase)) {
            scheduleContinuation(sessionID, 0);
          }
          return { goal };
        } catch (error) {
          if (error instanceof GoalCycleError) {
            return { goal: await loadGoal(storage, sessionID), error: error.message };
          }
          throw error;
        }
      });
    },
    stop: async (input) => {
      const { sessionID, reason } = input as { sessionID: string; reason?: string };
      return withSessionLock(sessionID, async () => {
        const result = await stopGoalCycle(storage, {
          sessionID,
          reason: reason ?? "user_stopped",
          options,
          now: clock(),
        });
        cancelTimer(sessionID);
        if (result.changed) await publish(sessionID, result.goal);
        return { goal: result.goal };
      });
    },
    clear: async (input) => {
      const { sessionID } = input as { sessionID: string };
      return withSessionLock(sessionID, async () => {
        const result = await clearGoalCycle(storage, { sessionID, now: clock() });
        cancelTimer(sessionID);
        await publish(sessionID, null);
        return { cleared: result.cleared };
      });
    },
  });
  track(rpcRegistration);

  if (options.mobileGoalCompat) {
    mobileRpcRegistration = await ctx.rpc.register(MobileGoalRpc, {
      get: async (input) => {
        const { sessionID } = input as { sessionID: string };
        return withSessionLock(sessionID, async () => toMobileGoal(await loadGoal(storage, sessionID)));
      },
    });
    track(mobileRpcRegistration);
  }

  // -- agents & commands -----------------------------------------------------

  const agentRegistration = await ctx.agent.transform((editor) => {
    if (!editor.get(IMPLEMENTER_AGENT_ID)) {
      editor.update(IMPLEMENTER_AGENT_ID, (agent) => {
        (agent as { name: string }).name = "Implementer";
        agent.description = "Scoped code implementation and focused tests";
        agent.mode = "subagent";
        agent.system = IMPLEMENTER_SYSTEM_PROMPT;
        agent.permissions.push({ action: "subagent", resource: "*", effect: "deny" });
      });
    }
    if (!editor.get(REVIEWER_AGENT_ID)) {
      editor.update(REVIEWER_AGENT_ID, (agent) => {
        (agent as { name: string }).name = "Reviewer";
        agent.description = "Independent read-only code review";
        agent.mode = "subagent";
        agent.system = REVIEWER_SYSTEM_PROMPT;
        agent.permissions.push(
          { action: "edit", resource: "*", effect: "deny" },
          { action: "shell", resource: "*", effect: "deny" },
          { action: "subagent", resource: "*", effect: "deny" },
        );
      });
    }
  });
  track(agentRegistration);

  if (options.registerCommand) {
    const commandRegistration = await ctx.command.transform((editor) => {
      // `/goal` compatibility override for the official mobile Goal UI. When the main command is
      // itself named `goal`, it already provides the richer goal-cycle command surface and wins.
      if (options.mobileGoalCompat && options.commandName !== "goal") {
        editor.add({
          name: "goal",
          description: "Follow a goal-cycle to completion [pause|resume|clear]",
          execute: (invocation) => handleMobileGoalCommand(invocation),
        });
      }
      editor.add({
        name: options.commandName,
        description:
          "Goal-driven implement/verify/review loop with a durable exit gate: status, history, pause, resume, stop, " +
          "clear, edit <objective>, replace <objective>, or <objective> to start a new goal cycle",
        execute: (invocation) => handleGoalCycleCommand(invocation),
      });
    });
    track(commandRegistration);
  }
  track(toolRegistration);

  // -- event loop ------------------------------------------------------------

  const controller = new AbortController();
  /** Per-session event handler tails: preserve per-session order without blocking other sessions. */
  const eventQueues = new Map<string, Promise<void>>();
  const enqueueEvent = (event: GoalCycleEvent): void => {
    const raw = (event as unknown as { data?: { sessionID?: unknown } }).data;
    const key = raw && typeof raw.sessionID === "string" ? raw.sessionID : "";
    const previous = eventQueues.get(key) ?? Promise.resolve();
    const next = previous.then(async () => {
      try {
        await handleEvent(event);
      } catch {
        // A failing handler must never terminate the event loop.
      }
    });
    eventQueues.set(key, next);
    void next.then(() => {
      if (eventQueues.get(key) === next) eventQueues.delete(key);
    });
  };
  const consumeEvents = async (): Promise<void> => {
    const stream = ctx.event.subscribe({ types: [...EVENT_TYPES], signal: controller.signal });
    try {
      for await (const event of stream) {
        // Do not block the reader on one session's handler/lock; each session's events stay ordered.
        try {
          enqueueEvent(event as unknown as GoalCycleEvent);
        } catch {
          // A failing handler must never terminate the event loop.
        }
      }
    } catch {
      // The stream was aborted (plugin unload) or closed by the host.
    }
  };
  void consumeEvents();

  const idleHook = await ctx.session.hook("experimental.idle", async (event) => {
    try {
      await handleSessionIdle(event.sessionID, event.background);
    } catch {
      // Auto-continuation must never crash the session's idle path.
    }
  });
  track(idleHook);

  return async () => {
    controller.abort();
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    const pending = registrations.splice(0, registrations.length);
    for (const registration of pending) {
      try {
        await registration.dispose();
      } catch {
        // The host may have already disposed the registration.
      }
    }
  };
}

export const goalCyclePlugin = Plugin.define({
  id: PLUGIN_ID,
  setup,
});

export default goalCyclePlugin;

export { errorMessage };
