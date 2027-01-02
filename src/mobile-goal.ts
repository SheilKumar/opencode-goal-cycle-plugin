/**
 * Official OpenCode Mobile (anomalyco iOS/Android) native Goal UI compatibility.
 *
 * The mobile apps read server RPC `opencode.goal` method `get` and listen for
 * `rpc.opencode.goal.changed`, and their Pause/Resume/Clear buttons send the
 * `/goal` command with text `pause`, `resume`, or `clear`. This module defines
 * the compatible RPC contract and the pure mapping from goal-cycle state to the
 * upstream `Goal.State` shape. The server plugin registers the RPC, emits the
 * `changed` event, and overrides `/goal` when `mobile_goal_compat` is enabled.
 */
import { Rpc } from "@opencode/plugin/rpc";
import type { GoalCycleState } from "./types.ts";

type JsonSchema = Record<string, unknown>;

const nullable = (schema: JsonSchema): JsonSchema => ({ anyOf: [schema, { type: "null" }] });

export const MOBILE_GOAL_RPC_ID = "opencode.goal";
export const MOBILE_GOAL_BOOT = "goal-cycle";
/** Maximum length of the reason text shown by native Goal UIs. */
export const MOBILE_GOAL_REASON_MAX_CHARS = 240;
export const MOBILE_GOAL_USAGE = "Usage: /goal <objective> | pause | resume | clear";

export type MobileGoalStatus = "active" | "paused" | "complete";

/**
 * Upstream `Goal.State` shape (see `@opencode/schema` `Goal.State`).
 *
 * Field choices for goal-cycle state:
 * - `rounds` is `goal.autoTurns`: upstream `rounds` counts continuations sent
 *   since the goal was set or last resumed, which matches `autoTurns` (both
 *   reset on resume) rather than the recorded implement/verify/review `cycle`.
 * - `maxRounds` is `goal.maxAutoTurns ?? 0` (0 means no fixed limit), matching
 *   the same continuation accounting and the plugin's `max_auto_turns` option.
 * - `boot` is the stable marker `"goal-cycle"` (upstream uses a per-process id;
 *   this plugin's state does not pause goals based on a boot change).
 * - `stalls` is `goal.noProgressTurns` only while positive.
 */
export interface MobileGoal {
  id: string;
  objective: string;
  status: MobileGoalStatus;
  reason?: string;
  rounds: number;
  maxRounds: number;
  stalls?: number;
  boot: string;
  updatedAt: number;
}

const mobileGoalSchema: JsonSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    objective: { type: "string" },
    status: { type: "string", enum: ["active", "paused", "complete"] },
    reason: { type: "string" },
    rounds: { type: "number" },
    maxRounds: { type: "number" },
    stalls: { type: "number" },
    boot: { type: "string" },
    updatedAt: { type: "number" },
  },
  required: ["id", "objective", "status", "rounds", "maxRounds", "boot", "updatedAt"],
  additionalProperties: false,
};

export const mobileGoalStateSchema: JsonSchema = mobileGoalSchema;

const sessionIDProperty: JsonSchema = {
  type: "object",
  properties: { sessionID: { type: "string" } },
  required: ["sessionID"],
  additionalProperties: false,
};

export const MobileGoalRpc = Rpc.define({
  id: MOBILE_GOAL_RPC_ID,
  methods: {
    get: {
      input: sessionIDProperty,
      output: nullable(mobileGoalSchema),
    },
  },
  events: {
    changed: {
      schema: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          goal: nullable(mobileGoalSchema),
        },
        required: ["sessionID", "goal"],
        additionalProperties: false,
      },
    },
  },
});

export interface MobileGoalGetInput {
  sessionID: string;
}

export interface MobileGoalChangedEventData {
  sessionID: string;
  goal: MobileGoal | null;
}

export interface MobileGoalRpcClient {
  get(input: MobileGoalGetInput): Promise<MobileGoal | null>;
  events: {
    on(
      name: "changed",
      handler: (event: { type: string; data: MobileGoalChangedEventData }) => Promise<void> | void,
      options?: { signal?: AbortSignal },
    ): () => void;
  };
}

function truncateReason(text: string, max = MOBILE_GOAL_REASON_MAX_CHARS): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= max) return normalized;
  return `${normalized.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

/** Map a goal-cycle status to the upstream Goal.State status, or null when the goal should not be shown. */
export function mobileGoalStatus(goal: GoalCycleState): MobileGoalStatus | null {
  switch (goal.status) {
    case "active":
      return "active";
    case "paused":
    case "budgetLimited":
    case "usageLimited":
    case "unmet":
      return "paused";
    case "complete":
      return "complete";
    case "cancelled":
      return goal.stopReason === "interrupted" ? "paused" : null;
  }
}

/** Deterministic human-readable reason for the native Goal UI. */
export function mobileGoalReason(goal: GoalCycleState): string | undefined {
  switch (goal.status) {
    case "active":
      return goal.cycle > 0 ? `Phase: ${goal.phase} · Cycle ${goal.cycle}` : `Phase: ${goal.phase}`;
    case "paused":
      return goal.stopReason ? `Paused (${goal.stopReason})` : "Paused";
    case "budgetLimited":
      return `Budget limited (${goal.stopReason ?? "budget_limited"})`;
    case "usageLimited":
      return `Usage limited (${goal.stopReason ?? "usage_limit"})`;
    case "complete": {
      const evidence = goal.completionEvidence ? truncateReason(goal.completionEvidence) : "";
      return evidence || `Cycle ${goal.cycle}`;
    }
    case "unmet": {
      const blocker = goal.blocker ? truncateReason(`Unmet: ${goal.blocker}`) : "Unmet";
      return blocker;
    }
    case "cancelled":
      return goal.stopReason === "interrupted" ? "Interrupted (can be resumed)" : undefined;
  }
}

/** Pure mapping from goal-cycle state to the upstream `Goal.State` contract. */
export function toMobileGoal(goal: GoalCycleState | null): MobileGoal | null {
  if (!goal) return null;
  const status = mobileGoalStatus(goal);
  if (status === null) return null;
  const reason = mobileGoalReason(goal);
  const mapped: MobileGoal = {
    id: goal.id,
    objective: goal.objective,
    status,
    rounds: goal.autoTurns,
    maxRounds: goal.maxAutoTurns ?? 0,
    boot: MOBILE_GOAL_BOOT,
    updatedAt: goal.updatedAt,
  };
  if (reason !== undefined && reason.length > 0) mapped.reason = reason;
  if (goal.noProgressTurns > 0) mapped.stalls = goal.noProgressTurns;
  return mapped;
}

/**
 * Trim and unquote the `/goal` argument text the same way the built-in goal
 * command does, so mobile clients that send quoted button text work.
 */
export function parseMobileGoalPrompt(raw: string | undefined | null): string {
  const trimmed = String(raw ?? "").trim();
  const match = /^(["'\u201C\u2018])([\s\S]*)(["'\u201D\u2019])$/.exec(trimmed);
  if (!match) return trimmed;
  const open = match[1] ?? "";
  const close = match[3] ?? "";
  const pairs: Record<string, string> = { '"': '"', "'": "'", "\u201C": "\u201D", "\u2018": "\u2019" };
  if (pairs[open] !== close) return trimmed;
  return (match[2] ?? "").trim();
}
