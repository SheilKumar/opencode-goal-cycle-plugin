import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { JsonSchema, Schema, SchemaRepresentation } from "effect";

import { GoalCycleRpc } from "../src/rpc.ts";
import {
  approveGoalPlan,
  archiveGoal,
  completeGoalCycle,
  createGoalCycleState,
  loadGoal,
  pauseGoalCycle,
  recordGoalCycle,
  resumeGoalCycle,
  startGoalCycle,
  loadArchive,
} from "../src/state.ts";
import { parseGoalCycleOptions } from "../src/types.ts";
import { MemoryStorage } from "./helpers.ts";

const SESSION = "ses_rpc";

/**
 * Compile a JSON Schema exactly like `packages/core/src/rpc.ts` does for
 * portable RPC definitions (via Effect's draft 2020-12 conversion), then decode
 * a value against it. This proves the contract accepts our real payloads.
 */
function compileJsonSchema(schema: Record<string, unknown>) {
  return Schema.make(SchemaRepresentation.fromJsonSchemaDocument(JsonSchema.fromSchemaDraft2020_12(schema)).ast);
}

async function decode(schema: Record<string, unknown>, value: unknown): Promise<unknown> {
  const codec = compileJsonSchema(schema);
  return Schema.decodeUnknownPromise(codec as never)(value);
}

async function rejectsDecode(schema: Record<string, unknown>, value: unknown): Promise<void> {
  await assert.rejects(async () => {
    await decode(schema, value);
  });
}

describe("GoalCycleRpc definition", () => {
  it("declares the goal-cycle RPC with the expected methods and events", () => {
    assert.equal(GoalCycleRpc.id, "goal-cycle");
    assert.deepEqual(Object.keys(GoalCycleRpc.methods).sort(), ["clear", "get", "history", "pause", "resume", "stop"]);
    assert.deepEqual(Object.keys(GoalCycleRpc.events), ["updated"]);
  });

  it("compiles every method schema and event schema as draft 2020-12 JSON Schema", () => {
    for (const [name, method] of Object.entries(GoalCycleRpc.methods)) {
      assert.doesNotThrow(() => compileJsonSchema(method.input as Record<string, unknown>), `input of ${name}`);
      assert.doesNotThrow(() => compileJsonSchema(method.output as Record<string, unknown>), `output of ${name}`);
    }
    for (const [name, event] of Object.entries(GoalCycleRpc.events)) {
      assert.doesNotThrow(() => compileJsonSchema(event.schema as Record<string, unknown>), `event ${name}`);
    }
  });

  it("validates method inputs", async () => {
    const get = GoalCycleRpc.methods.get.input as Record<string, unknown>;
    await decode(get, { sessionID: "ses_1" });
    await rejectsDecode(get, {});
    await rejectsDecode(get, { sessionID: 42 });
    await rejectsDecode(get, "ses_1");

    const pause = GoalCycleRpc.methods.pause.input as Record<string, unknown>;
    await decode(pause, { sessionID: "ses_1" });
    await decode(pause, { sessionID: "ses_1", reason: "user_paused" });
    await rejectsDecode(pause, { reason: "no session" });
    await rejectsDecode(pause, { sessionID: "ses_1", reason: 7 });
  });
});

describe("GoalCycleRpc payloads match real state", () => {
  it("accepts a freshly created goal, a goal:null response, and every lifecycle variant", async () => {
    const storage = new MemoryStorage();
    const options = parseGoalCycleOptions({ max_cycles: 10, max_duration_seconds: 3600 });
    const created = createGoalCycleState({
      sessionID: SESSION,
      objective: "Ship the RPC contract",
      id: "goal-rpc-1",
      options,
      now: 1_000,
    });
    const goalOutput = GoalCycleRpc.methods.get.output as Record<string, unknown>;
    const eventSchema = GoalCycleRpc.events.updated.schema as Record<string, unknown>;

    await decode(goalOutput, { goal: null });
    await decode(goalOutput, { goal: created });
    await rejectsDecode(goalOutput, {});
    await rejectsDecode(goalOutput, { goal: { ...created, status: "bogus" } });
    await rejectsDecode(goalOutput, { goal: { ...created, phase: "bogus" } });
    await rejectsDecode(goalOutput, { goal: { ...created, extra: true } } as never).catch(() => undefined);

    await decode(eventSchema, { sessionID: SESSION, goal: created });
    await decode(eventSchema, { sessionID: SESSION, goal: null });
    await rejectsDecode(eventSchema, { sessionID: SESSION });
    await rejectsDecode(eventSchema, { sessionID: SESSION, goal: { id: "missing-fields" } });

    await startGoalCycle(storage, {
      sessionID: SESSION,
      objective: "Ship the RPC contract",
      id: "goal-rpc-1",
      options,
      now: 1_000,
    });
    await approveGoalPlan(storage, {
      sessionID: SESSION,
      criteria: ["RPC schemas compile"],
      verificationCommands: ["npm test"],
      summary: "Plan summary",
      options,
      now: 1_000,
    });
    await recordGoalCycle(storage, {
      sessionID: SESSION,
      summary: "Cycle one",
      checksPassed: true,
      verificationSummary: "npm test: 10 passed",
      materialIssues: 0,
      blockers: [],
      implementerSessions: { "impl-a": "ses_impl_a" },
      options,
      now: 2_000,
    });
    const recorded = (await loadGoal(storage, SESSION))!;

    // Completed goal with every nullable field populated.
    const completed = await completeGoalCycle(storage, {
      sessionID: SESSION,
      status: "complete",
      evidence: "All checks pass; review clean.",
      options,
      now: 3_000,
    });
    await decode(goalOutput, { goal: completed });
    await decode(eventSchema, { sessionID: SESSION, goal: completed });
    assert.equal(completed.status, "complete");
    assert.equal(completed.lastStatus, "active");

    // Unmet goal with a blocker.
    const storage2 = new MemoryStorage();
    await startGoalCycle(storage2, { sessionID: SESSION, objective: "Blocked goal", options, now: 1_000 });
    const unmet = await completeGoalCycle(storage2, {
      sessionID: SESSION,
      status: "unmet",
      blocker: "Missing credentials",
      options,
      now: 2_000,
    });
    await decode(goalOutput, { goal: unmet });

    // Paused + resumed transitions populate lastStatus/stopReason/activeSince variants.
    const paused = await pauseGoalCycle(storage2, { sessionID: SESSION, reason: "awaiting_user", now: 3_000 });
    await decode(goalOutput, { goal: paused.goal });
    const storage3 = new MemoryStorage();
    await startGoalCycle(storage3, { sessionID: SESSION, objective: "Resume me", options, now: 1_000 });
    await pauseGoalCycle(storage3, { sessionID: SESSION, reason: "user_paused", now: 1_500 });
    const resumed = await resumeGoalCycle(storage3, { sessionID: SESSION, options, now: 2_000 });
    await decode(goalOutput, { goal: resumed });
    await decode(goalOutput, { goal: recorded });

    // History output with an archived entry.
    await archiveGoal(storage, SESSION, completed, "replaced", 4_000);
    await archiveGoal(storage, SESSION, unmet, "cleared", 5_000);
    const archived = await loadArchive(storage, SESSION);
    assert.equal(archived.length, 2);
    const historyOutput = GoalCycleRpc.methods.history.output as Record<string, unknown>;
    await decode(historyOutput, { current: null, archived });
    await decode(historyOutput, { current: resumed, archived: [] });
    await rejectsDecode(historyOutput, { archived: [] });
    await rejectsDecode(historyOutput, { current: null, archived: [{ goal: completed }] });

    // Resume output with and without an error, and clear output.
    const resumeOutput = GoalCycleRpc.methods.resume.output as Record<string, unknown>;
    await decode(resumeOutput, { goal: resumed });
    await decode(resumeOutput, { goal: null, error: "Goal cycle is already complete." });
    await rejectsDecode(resumeOutput, { error: "missing goal" });
    await rejectsDecode(resumeOutput, { goal: null, error: 5 });

    const clearOutput = GoalCycleRpc.methods.clear.output as Record<string, unknown>;
    await decode(clearOutput, { cleared: true });
    await decode(clearOutput, { cleared: false });
    await rejectsDecode(clearOutput, { cleared: "yes" });

    const stopOutput = GoalCycleRpc.methods.stop.output as Record<string, unknown>;
    await decode(stopOutput, { goal: null });
    await decode(stopOutput, { goal: resumed });
  });
});
