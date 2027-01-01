/**
 * Typed RPC contract between the goal-cycle server plugin (implementation),
 * the TUI plugin (sidebar + palette commands), and any other client.
 *
 * Uses plain JSON Schema payloads so the contract has zero extra runtime
 * dependencies. The server registers the handlers with `ctx.rpc.register`;
 * clients call `client.rpc(GoalCycleRpc)`.
 */
import { Rpc } from "@opencode/plugin/rpc";
import { GOAL_CYCLE_PHASES, GOAL_CYCLE_STATUSES, type GoalCycleState, type GoalCycleArchiveEntry } from "./types.ts";

type JsonSchema = Record<string, unknown>;

const nullable = (schema: JsonSchema): JsonSchema => ({ anyOf: [schema, { type: "null" }] });

const cycleRecordSchema: JsonSchema = {
  type: "object",
  properties: {
    cycle: { type: "integer" },
    summary: { type: "string" },
    checksPassed: { type: "boolean" },
    verificationSummary: nullable({ type: "string" }),
    materialIssues: { type: "integer" },
    blockers: { type: "array", items: { type: "string" } },
    timestamp: { type: "integer" },
  },
  required: ["cycle", "summary", "checksPassed", "verificationSummary", "materialIssues", "blockers", "timestamp"],
  additionalProperties: false,
};

const planSchema: JsonSchema = {
  type: "object",
  properties: {
    approved: { type: "boolean" },
    approvedAt: nullable({ type: "integer" }),
    criteria: { type: "array", items: { type: "string" } },
    verificationCommands: { type: "array", items: { type: "string" } },
    summary: nullable({ type: "string" }),
  },
  required: ["approved", "approvedAt", "criteria", "verificationCommands", "summary"],
  additionalProperties: false,
};

const modelsSchema: JsonSchema = {
  type: "object",
  properties: {
    implementers: { type: "array", items: { type: "string" } },
    reviewers: { type: "array", items: { type: "string" } },
    skipReview: { type: "boolean" },
  },
  required: ["implementers", "reviewers", "skipReview"],
  additionalProperties: false,
};

const historyEventSchema: JsonSchema = {
  type: "object",
  properties: {
    type: { type: "string" },
    detail: { type: "string" },
    timestamp: { type: "integer" },
  },
  required: ["type", "detail", "timestamp"],
  additionalProperties: false,
};

export const goalCycleStateSchema: JsonSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    sessionID: { type: "string" },
    objective: { type: "string" },
    status: { type: "string", enum: [...GOAL_CYCLE_STATUSES] },
    phase: { type: "string", enum: [...GOAL_CYCLE_PHASES] },
    models: modelsSchema,
    plan: planSchema,
    implementerSessions: { type: "object", additionalProperties: { type: "string" } },
    cycle: { type: "integer" },
    cycles: { type: "array", items: cycleRecordSchema },
    autoTurns: { type: "integer" },
    maxAutoTurns: nullable({ type: "integer" }),
    maxCycles: nullable({ type: "integer" }),
    maxDurationSeconds: nullable({ type: "number" }),
    noProgressTurns: { type: "integer" },
    maxNoProgressTurns: { type: "integer" },
    continuationFailures: { type: "integer" },
    maxPromptFailures: { type: "integer" },
    stopReason: nullable({ type: "string" }),
    completionEvidence: nullable({ type: "string" }),
    blocker: nullable({ type: "string" }),
    stuckDetected: { type: "boolean" },
    createdAt: { type: "integer" },
    updatedAt: { type: "integer" },
    closedAt: nullable({ type: "integer" }),
    activeSince: { type: "integer" },
    lastContinuationAt: nullable({ type: "integer" }),
    lastStatus: nullable({ type: "string", enum: [...GOAL_CYCLE_STATUSES] }),
    history: { type: "array", items: historyEventSchema },
  },
  required: [
    "id",
    "sessionID",
    "objective",
    "status",
    "phase",
    "models",
    "plan",
    "implementerSessions",
    "cycle",
    "cycles",
    "autoTurns",
    "maxAutoTurns",
    "maxCycles",
    "maxDurationSeconds",
    "noProgressTurns",
    "maxNoProgressTurns",
    "continuationFailures",
    "maxPromptFailures",
    "stopReason",
    "completionEvidence",
    "blocker",
    "stuckDetected",
    "createdAt",
    "updatedAt",
    "closedAt",
    "activeSince",
    "lastContinuationAt",
    "lastStatus",
    "history",
  ],
  additionalProperties: false,
};

const archiveEntrySchema: JsonSchema = {
  type: "object",
  properties: {
    goal: goalCycleStateSchema,
    archivedAt: { type: "integer" },
    reason: { type: "string" },
  },
  required: ["goal", "archivedAt", "reason"],
  additionalProperties: false,
};

const sessionIDProperty: JsonSchema = {
  type: "object",
  properties: { sessionID: { type: "string" } },
  required: ["sessionID"],
  additionalProperties: false,
};

const sessionIDAndReasonProperty: JsonSchema = {
  type: "object",
  properties: { sessionID: { type: "string" }, reason: { type: "string" } },
  required: ["sessionID"],
  additionalProperties: false,
};

const goalOnlyOutput: JsonSchema = {
  type: "object",
  properties: { goal: nullable(goalCycleStateSchema) },
  required: ["goal"],
  additionalProperties: false,
};

export const GoalCycleRpc = Rpc.define({
  id: "goal-cycle",
  methods: {
    get: { input: sessionIDProperty, output: goalOnlyOutput },
    history: {
      input: sessionIDProperty,
      output: {
        type: "object",
        properties: {
          current: nullable(goalCycleStateSchema),
          archived: { type: "array", items: archiveEntrySchema },
        },
        required: ["current", "archived"],
        additionalProperties: false,
      },
    },
    pause: { input: sessionIDAndReasonProperty, output: goalOnlyOutput },
    resume: {
      input: sessionIDProperty,
      output: {
        type: "object",
        properties: {
          goal: nullable(goalCycleStateSchema),
          error: { type: "string" },
        },
        required: ["goal"],
        additionalProperties: false,
      },
    },
    stop: { input: sessionIDAndReasonProperty, output: goalOnlyOutput },
    clear: {
      input: sessionIDProperty,
      output: {
        type: "object",
        properties: { cleared: { type: "boolean" } },
        required: ["cleared"],
        additionalProperties: false,
      },
    },
  },
  events: {
    updated: {
      schema: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          goal: nullable(goalCycleStateSchema),
        },
        required: ["sessionID", "goal"],
        additionalProperties: false,
      },
    },
  },
});

// ---------------------------------------------------------------------------
// Client-facing TypeScript shapes (the JSON Schema contract is `unknown` at the
// type level, so participants cast through these interfaces).
// ---------------------------------------------------------------------------

export interface GoalCycleGetInput {
  sessionID: string;
}

export interface GoalCyclePauseInput {
  sessionID: string;
  reason?: string;
}

export interface GoalCycleGetOutput {
  goal: GoalCycleState | null;
}

export interface GoalCycleHistoryOutput {
  current: GoalCycleState | null;
  archived: GoalCycleArchiveEntry[];
}

export interface GoalCycleResumeOutput {
  goal: GoalCycleState | null;
  error?: string;
}

export interface GoalCycleClearOutput {
  cleared: boolean;
}

export interface GoalCycleUpdatedEventData {
  sessionID: string;
  goal: GoalCycleState | null;
}

export interface GoalCycleRpcEvent<T> {
  type: string;
  data: T;
}

export interface GoalCycleRpcClient {
  get(input: GoalCycleGetInput): Promise<GoalCycleGetOutput>;
  history(input: GoalCycleGetInput): Promise<GoalCycleHistoryOutput>;
  pause(input: GoalCyclePauseInput): Promise<GoalCycleGetOutput>;
  resume(input: GoalCycleGetInput): Promise<GoalCycleResumeOutput>;
  stop(input: GoalCyclePauseInput): Promise<GoalCycleGetOutput>;
  clear(input: GoalCycleGetInput): Promise<GoalCycleClearOutput>;
  events: {
    on(
      name: "updated",
      handler: (event: GoalCycleRpcEvent<GoalCycleUpdatedEventData>) => Promise<void> | void,
      options?: { signal?: AbortSignal },
    ): () => void;
    subscribe(name: "updated", options?: { signal?: AbortSignal }): AsyncIterable<GoalCycleRpcEvent<GoalCycleUpdatedEventData>>;
  };
}
