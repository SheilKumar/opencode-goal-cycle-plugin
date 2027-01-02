import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import { JsonSchema, Schema, SchemaRepresentation } from "effect";

import {
  MOBILE_GOAL_BOOT,
  MOBILE_GOAL_REASON_MAX_CHARS,
  MOBILE_GOAL_RPC_ID,
  MOBILE_GOAL_USAGE,
  MobileGoalRpc,
  parseMobileGoalPrompt,
  toMobileGoal,
} from "../src/mobile-goal.ts";
import { setup } from "../src/server.ts";
import { createGoalCycleState, loadGoal } from "../src/state.ts";
import { parseGoalCycleOptions, type GoalCycleState } from "../src/types.ts";
import { createMockServer, startServer, wait, type RunningServer } from "./mock-server.ts";

const SESSION = "ses_mobile";
const TICK = 30;

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
});

async function boot(options: Record<string, unknown> = {}): Promise<RunningServer> {
  const server = await startServer({ min_continue_interval_seconds: 0, ...options });
  cleanups.push(server.cleanup);
  return server;
}

async function startGoal(server: RunningServer, objective = "Ship feature X", sessionID = SESSION): Promise<void> {
  await server.callCommand("goal-cycle", { sessionID, text: objective });
}

async function approvePlan(server: RunningServer, sessionID = SESSION): Promise<void> {
  await server.callTool(
    "approve_goal_cycle_plan",
    { criteria: ["All tests pass", "Typecheck passes"], verificationCommands: ["npm test"], summary: "Plan summary" },
    { sessionID },
  );
}

async function startAndApprove(server: RunningServer, sessionID = SESSION): Promise<void> {
  await startGoal(server, "Ship feature X", sessionID);
  await server.callTool("set_goal_cycle", { phase: "planning" }, { sessionID });
  await server.callTool("set_goal_cycle", { phase: "awaiting_approval" }, { sessionID });
  await approvePlan(server, sessionID);
  server.mock.prompts.length = 0;
  server.mock.synthetics.length = 0;
}

function mobileChanged(server: RunningServer) {
  return server.mock.rpcEvents.filter((event) => event.rpcID === MOBILE_GOAL_RPC_ID && event.name === "changed");
}

function baseGoal(overrides: Partial<GoalCycleState> = {}): GoalCycleState {
  const goal = createGoalCycleState({
    sessionID: SESSION,
    objective: "Ship it",
    id: "goal-1",
    options: parseGoalCycleOptions({}),
    now: 1_000,
  });
  Object.assign(goal, overrides);
  return goal;
}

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

// ---------------------------------------------------------------------------
// Pure mapping
// ---------------------------------------------------------------------------

describe("mobile goal mapping", () => {
  it("maps null and active goals with deterministic phase/cycle reasons", () => {
    assert.equal(toMobileGoal(null), null);
    assert.deepEqual(toMobileGoal(baseGoal()), {
      id: "goal-1",
      objective: "Ship it",
      status: "active",
      reason: "Phase: selecting_models",
      rounds: 0,
      maxRounds: 25,
      boot: MOBILE_GOAL_BOOT,
      updatedAt: 1_000,
    });
    assert.deepEqual(
      toMobileGoal(
        baseGoal({
          phase: "implementing",
          cycle: 2,
          autoTurns: 3,
          maxAutoTurns: null,
          noProgressTurns: 1,
          updatedAt: 5_000,
        }),
      ),
      {
        id: "goal-1",
        objective: "Ship it",
        status: "active",
        reason: "Phase: implementing · Cycle 2",
        rounds: 3,
        maxRounds: 0,
        stalls: 1,
        boot: MOBILE_GOAL_BOOT,
        updatedAt: 5_000,
      },
    );
  });

  it("maps paused and limited statuses to paused with stop-reason reasons", () => {
    assert.equal(toMobileGoal(baseGoal({ status: "paused", stopReason: "user_paused" }))?.status, "paused");
    assert.equal(
      toMobileGoal(baseGoal({ status: "paused", stopReason: "user_paused" }))?.reason,
      "Paused (user_paused)",
    );
    assert.equal(toMobileGoal(baseGoal({ status: "paused", stopReason: null }))?.reason, "Paused");

    const budget = toMobileGoal(baseGoal({ status: "budgetLimited", stopReason: "max_auto_turns" }));
    assert.equal(budget?.status, "paused");
    assert.equal(budget?.reason, "Budget limited (max_auto_turns)");
    assert.equal(
      toMobileGoal(baseGoal({ status: "budgetLimited", stopReason: null }))?.reason,
      "Budget limited (budget_limited)",
    );

    const usage = toMobileGoal(baseGoal({ status: "usageLimited", stopReason: "usage_limit" }));
    assert.equal(usage?.status, "paused");
    assert.equal(usage?.reason, "Usage limited (usage_limit)");
    assert.equal(
      toMobileGoal(baseGoal({ status: "usageLimited", stopReason: null }))?.reason,
      "Usage limited (usage_limit)",
    );
  });

  it("maps interrupted cancellations to resumable paused goals and other cancellations to null", () => {
    const interrupted = toMobileGoal(baseGoal({ status: "cancelled", stopReason: "interrupted" }));
    assert.equal(interrupted?.status, "paused");
    assert.match(interrupted?.reason ?? "", /Interrupted/);

    assert.equal(toMobileGoal(baseGoal({ status: "cancelled", stopReason: "user_stopped" })), null);
    assert.equal(toMobileGoal(baseGoal({ status: "cancelled", stopReason: "cleared" })), null);
    assert.equal(toMobileGoal(baseGoal({ status: "cancelled", stopReason: null })), null);
  });

  it("maps unmet goals to paused with the blocker so mobile does not claim success", () => {
    const unmet = toMobileGoal(baseGoal({ status: "unmet", blocker: "Missing credentials" }));
    assert.equal(unmet?.status, "paused");
    assert.equal(unmet?.reason, "Unmet: Missing credentials");
    assert.equal(toMobileGoal(baseGoal({ status: "unmet", blocker: null }))?.reason, "Unmet");
  });

  it("maps complete goals with truncated completion evidence or a cycle fallback", () => {
    const completed = toMobileGoal(
      baseGoal({ status: "complete", cycle: 3, completionEvidence: "All checks pass; review clean." }),
    );
    assert.equal(completed?.status, "complete");
    assert.equal(completed?.reason, "All checks pass; review clean.");

    const fallback = toMobileGoal(baseGoal({ status: "complete", cycle: 3, completionEvidence: null }));
    assert.equal(fallback?.reason, "Cycle 3");

    const longEvidence = `  ${"verified ".repeat(100)}  `;
    const truncated = toMobileGoal(baseGoal({ status: "complete", completionEvidence: longEvidence }));
    assert.ok((truncated?.reason ?? "").length <= MOBILE_GOAL_REASON_MAX_CHARS);
    assert.match(truncated?.reason ?? "", /…$/);
    assert.doesNotMatch(truncated?.reason ?? "", /\s{2,}/);
  });

  it("unquotes trimmed /goal prompt text", () => {
    assert.equal(parseMobileGoalPrompt(undefined), "");
    assert.equal(parseMobileGoalPrompt("   "), "");
    assert.equal(parseMobileGoalPrompt("  pause  "), "pause");
    assert.equal(parseMobileGoalPrompt('"resume"'), "resume");
    assert.equal(parseMobileGoalPrompt("'clear'"), "clear");
    assert.equal(parseMobileGoalPrompt('"Ship a feature"'), "Ship a feature");
    assert.equal(parseMobileGoalPrompt('"mismatched\''), '"mismatched\'');
  });
});

// ---------------------------------------------------------------------------
// RPC contract
// ---------------------------------------------------------------------------

describe("MobileGoalRpc definition", () => {
  it("declares the opencode.goal get method and changed event with upstream Goal.State fields", async () => {
    assert.equal(MobileGoalRpc.id, "opencode.goal");
    assert.deepEqual(Object.keys(MobileGoalRpc.methods), ["get"]);
    assert.deepEqual(Object.keys(MobileGoalRpc.events), ["changed"]);

    for (const schema of [
      MobileGoalRpc.methods.get.input,
      MobileGoalRpc.methods.get.output,
      MobileGoalRpc.events.changed.schema,
    ]) {
      assert.doesNotThrow(() => compileJsonSchema(schema as Record<string, unknown>));
    }

    const input = MobileGoalRpc.methods.get.input as Record<string, unknown>;
    const output = MobileGoalRpc.methods.get.output as Record<string, unknown>;
    const changed = MobileGoalRpc.events.changed.schema as Record<string, unknown>;
    const mapped = toMobileGoal(baseGoal({ phase: "implementing", cycle: 1 }));

    await decode(input, { sessionID: SESSION });
    await rejectsDecode(input, {});
    await rejectsDecode(input, { sessionID: 42 });

    await decode(output, null);
    await decode(output, mapped);
    await rejectsDecode(output, { goal: mapped });
    await rejectsDecode(output, { ...mapped, status: "cancelled" });
    await rejectsDecode(output, { ...mapped, reason: 7 });
    await rejectsDecode(output, {
      id: "missing-fields",
      objective: "x",
      status: "active",
      reason: "Phase: planning",
    });

    await decode(changed, { sessionID: SESSION, goal: mapped });
    await decode(changed, { sessionID: SESSION, goal: null });
    await rejectsDecode(changed, { sessionID: SESSION });
    await rejectsDecode(changed, { sessionID: SESSION, goal: { id: "incomplete" } });
  });
});

// ---------------------------------------------------------------------------
// Plugin integration
// ---------------------------------------------------------------------------

describe("mobile Goal UI compatibility integration", () => {
  it("registers opencode.goal, serves mapped state, and emits changed across the lifecycle", async () => {
    const server = await boot();
    assert.ok(server.mock.rpcRegistrations.has("goal-cycle"));
    const mobileRegistration = server.mock.rpcRegistrations.get(MOBILE_GOAL_RPC_ID);
    assert.ok(mobileRegistration);
    assert.equal(mobileRegistration.definition.id, "opencode.goal");
    assert.deepEqual(Object.keys(mobileRegistration.handlers ?? {}), ["get"]);

    assert.equal(await server.callRpc("opencode.goal", "get", { sessionID: SESSION }), null);
    assert.equal(mobileChanged(server).length, 0);

    await server.callCommand("goal-cycle", { sessionID: SESSION, text: "Ship mobile UI" });
    const started = await server.callRpc("opencode.goal", "get", { sessionID: SESSION });
    assert.equal(started.goal, undefined, "compat get returns the mapped goal directly");
    assert.equal(started.objective, "Ship mobile UI");
    assert.equal(started.status, "active");
    assert.equal(started.reason, "Phase: selecting_models");
    assert.equal(started.boot, "goal-cycle");
    assert.equal(started.rounds, 0);
    assert.equal(started.maxRounds, 25);
    assert.equal(typeof started.updatedAt, "number");
    assert.equal(mobileChanged(server).length, 1);
    assert.equal(mobileChanged(server)[0]?.data.sessionID, SESSION);
    assert.equal(mobileChanged(server)[0]?.data.goal.objective, "Ship mobile UI");
    assert.equal(server.mock.rpcEmits.filter((emit) => emit.name === "updated").length, 1);

    await server.callTool("set_goal_cycle", { phase: "planning" }, { sessionID: SESSION });
    await server.callTool("set_goal_cycle", { phase: "awaiting_approval" }, { sessionID: SESSION });
    await approvePlan(server);
    await server.callTool(
      "record_goal_cycle",
      { summary: "Implemented mobile bridge", checksPassed: true, materialIssues: 0 },
      { sessionID: SESSION },
    );
    const recorded = await server.callRpc("opencode.goal", "get", { sessionID: SESSION });
    assert.equal(recorded.status, "active");
    assert.equal(recorded.reason, "Phase: implementing · Cycle 1");

    const promptsBeforePause = server.mock.prompts.length;
    await server.callCommand("goal", { sessionID: SESSION, text: "pause" });
    assert.equal(server.mock.prompts.length, promptsBeforePause, "pause must not send a model prompt");
    assert.equal((await server.currentGoal(SESSION))?.stopReason, "user_paused");
    const paused = await server.callRpc("opencode.goal", "get", { sessionID: SESSION });
    assert.equal(paused.status, "paused");
    assert.equal(paused.reason, "Paused (user_paused)");
    assert.equal(mobileChanged(server).at(-1)?.data.goal.status, "paused");

    server.mock.synthetics.length = 0;
    const promptsBeforeResume = server.mock.prompts.length;
    await server.callCommand("goal", { sessionID: SESSION, text: "resume" });
    assert.equal(server.mock.prompts.length, promptsBeforeResume, "resume must not send a model prompt");
    await wait(TICK);
    assert.equal(server.mock.synthetics.length, 1, "approved implementing goal schedules a continuation");
    assert.match(server.mock.synthetics[0]?.text ?? "", /The exit gate is met for goal/);
    const resumed = await server.callRpc("opencode.goal", "get", { sessionID: SESSION });
    assert.equal(resumed.status, "active");
    assert.equal(resumed.reason, "Phase: implementing · Cycle 1");
    assert.equal(mobileChanged(server).at(-1)?.data.goal.status, "active");

    await server.callTool(
      "complete_goal_cycle",
      { status: "complete", evidence: "All tests pass; review clean." },
      { sessionID: SESSION },
    );
    const completed = await server.callRpc("opencode.goal", "get", { sessionID: SESSION });
    assert.equal(completed.status, "complete");
    assert.equal(completed.reason, "All tests pass; review clean.");
    assert.equal(mobileChanged(server).at(-1)?.data.goal.status, "complete");

    const promptsBeforeClear = server.mock.prompts.length;
    await server.callCommand("goal", { sessionID: SESSION, text: "clear" });
    assert.equal(server.mock.prompts.length, promptsBeforeClear, "clear must not send a model prompt");
    assert.equal(await server.currentGoal(SESSION), null);
    assert.equal(await server.callRpc("opencode.goal", "get", { sessionID: SESSION }), null);
    assert.equal(mobileChanged(server).at(-1)?.data.goal, null);
    assert.ok(
      server.mock.rpcEvents.some(
        (event) => event.rpcID === "goal-cycle" && event.name === "updated" && event.data.goal === null,
      ),
    );
  });

  it("overrides /goal, starts a goal from objective text, and keeps pause/resume/clear prompt-free", async () => {
    const server = await boot();
    const definition = server.mock.commands.get("goal");
    assert.ok(definition);
    assert.match(definition.description ?? "", /Follow a goal-cycle to completion \[pause\|resume\|clear\]/);
    assert.ok(server.mock.commands.has("goal-cycle"));

    await assert.rejects(server.callCommand("goal", { sessionID: SESSION, text: "pause" }), /No active goal to pause\./);
    await assert.rejects(server.callCommand("goal", { sessionID: SESSION, text: "resume" }), /No paused goal to resume\./);
    await assert.rejects(server.callCommand("goal", { sessionID: SESSION, text: "clear" }), /No goal is set\./);
    assert.equal(server.mock.prompts.length, 0);
    assert.equal(server.mock.rpcEvents.length, 0);

    await server.callCommand("goal", { sessionID: SESSION, text: "Ship from mobile" });
    let goal = await server.currentGoal(SESSION);
    assert.equal(goal?.objective, "Ship from mobile");
    assert.equal(goal?.status, "active");
    assert.equal(server.mock.prompts.length, 1);
    assert.match(server.mock.prompts[0]?.text ?? "", /Goal: Ship from mobile/);

    await server.callCommand("goal", { sessionID: SESSION, text: '"pause"' });
    goal = await server.currentGoal(SESSION);
    assert.equal(goal?.status, "paused");
    assert.equal(server.mock.prompts.length, 1, "quoted pause must not prompt");
    await assert.rejects(server.callCommand("goal", { sessionID: SESSION, text: "  PAUSE  " }), /No active goal to pause\./);
    assert.equal(server.mock.prompts.length, 1);

    await server.callCommand("goal", { sessionID: SESSION, text: "resume" });
    goal = await server.currentGoal(SESSION);
    assert.equal(goal?.status, "active");
    assert.equal(server.mock.prompts.length, 1, "resume must not prompt");
    await wait(TICK);
    assert.equal(server.mock.synthetics.length, 0, "unapproved goal does not schedule a continuation");
    await assert.rejects(server.callCommand("goal", { sessionID: SESSION, text: "resume" }), /No paused goal to resume\./);

    await server.callCommand("goal", { sessionID: SESSION, text: "clear" });
    assert.equal(await server.currentGoal(SESSION), null);
    assert.equal(server.mock.prompts.length, 1, "clear must not prompt");
    assert.equal(await server.callRpc("opencode.goal", "get", { sessionID: SESSION }), null);
    await assert.rejects(server.callCommand("goal", { sessionID: SESSION, text: "clear" }), /No goal is set\./);
  });

  it("rejects empty /goal with current status and the usage line", async () => {
    const server = await boot();
    await assert.rejects(
      server.callCommand("goal", { sessionID: SESSION, text: "" }),
      (error: unknown) => error instanceof Error && error.message === MOBILE_GOAL_USAGE,
    );
    await assert.rejects(
      server.callCommand("goal", { sessionID: SESSION, text: "   " }),
      (error: unknown) => error instanceof Error && error.message === MOBILE_GOAL_USAGE,
    );

    await startGoal(server, "Usage goal");
    const promptsBefore = server.mock.prompts.length;
    await assert.rejects(
      server.callCommand("goal", { sessionID: SESSION, text: "" }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /Goal active: Usage goal/);
        assert.match(error.message, /Phase: selecting_models/);
        assert.match(error.message, /Usage: \/goal <objective> \| pause \| resume \| clear/);
        return true;
      },
    );
    assert.equal(server.mock.prompts.length, promptsBefore, "empty /goal must not prompt");

    await server.callCommand("goal", { sessionID: SESSION, text: "pause" });
    await assert.rejects(
      server.callCommand("goal", { sessionID: SESSION, text: "" }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /Goal paused: Usage goal/);
        assert.match(error.message, /Paused \(user_paused\)/);
        assert.match(error.message, /Usage: \/goal <objective> \| pause \| resume \| clear/);
        return true;
      },
    );
  });

  it("maps unmet and terminal cancelled goals and rejects invalid state transitions", async () => {
    const unmetServer = await boot();
    await startGoal(unmetServer, "Unmet objective");
    await unmetServer.callTool(
      "complete_goal_cycle",
      { status: "unmet", blocker: "Third-party API is down" },
      { sessionID: SESSION },
    );
    const unmet = await unmetServer.callRpc("opencode.goal", "get", { sessionID: SESSION });
    assert.equal(unmet.status, "paused");
    assert.equal(unmet.reason, "Unmet: Third-party API is down");
    assert.equal(mobileChanged(unmetServer).at(-1)?.data.goal.reason, "Unmet: Third-party API is down");

    const cancelledServer = await boot();
    await startGoal(cancelledServer, "Terminal goal");
    await cancelledServer.callTool("stop_goal_cycle", { reason: "no longer needed" }, { sessionID: SESSION });
    assert.equal(await cancelledServer.callRpc("opencode.goal", "get", { sessionID: SESSION }), null);
    assert.equal(mobileChanged(cancelledServer).at(-1)?.data.goal, null);
    await assert.rejects(
      cancelledServer.callCommand("goal", { sessionID: SESSION, text: "resume" }),
      /No paused goal to resume\./,
    );
    await cancelledServer.callCommand("goal", { sessionID: SESSION, text: "clear" });
    assert.equal(await cancelledServer.currentGoal(SESSION), null);
    assert.equal(await cancelledServer.callRpc("opencode.goal", "get", { sessionID: SESSION }), null);
  });

  it("maps limited and interrupted goals as paused and lets /goal resume reopen them", async () => {
    const limited = await boot({ max_cycles: 1, auto_continue: false });
    await startAndApprove(limited);
    await limited.callTool(
      "record_goal_cycle",
      { summary: "Failing checks", checksPassed: false, materialIssues: 0 },
      { sessionID: SESSION },
    );
    assert.equal((await limited.currentGoal(SESSION))?.status, "budgetLimited");
    const mappedLimited = await limited.callRpc("opencode.goal", "get", { sessionID: SESSION });
    assert.equal(mappedLimited.status, "paused");
    assert.equal(mappedLimited.reason, "Budget limited (max_cycles)");
    assert.equal(mobileChanged(limited).at(-1)?.data.goal.status, "paused");
    await limited.callCommand("goal", { sessionID: SESSION, text: "resume" });
    assert.equal((await limited.currentGoal(SESSION))?.status, "active");

    const usage = await boot({ auto_continue: false });
    await startAndApprove(usage);
    await usage.emitEvent({
      type: "session.execution.failed",
      data: { sessionID: SESSION, error: { type: "rate_limit", message: "Rate limit exceeded", status: 429 } },
    });
    assert.equal((await usage.currentGoal(SESSION))?.status, "usageLimited");
    const mappedUsage = await usage.callRpc("opencode.goal", "get", { sessionID: SESSION });
    assert.equal(mappedUsage.status, "paused");
    assert.equal(mappedUsage.reason, "Usage limited (usage_limit)");
    await usage.callCommand("goal", { sessionID: SESSION, text: "resume" });
    assert.equal((await usage.currentGoal(SESSION))?.status, "active");

    const interrupted = await boot();
    await startAndApprove(interrupted);
    await interrupted.emitEvent({
      type: "session.execution.interrupted",
      data: { sessionID: SESSION, reason: "user" },
    });
    const interruptedGoal = await interrupted.currentGoal(SESSION);
    assert.equal(interruptedGoal?.status, "cancelled");
    assert.equal(interruptedGoal?.stopReason, "interrupted");
    const mappedInterrupted = await interrupted.callRpc("opencode.goal", "get", { sessionID: SESSION });
    assert.equal(mappedInterrupted.status, "paused");
    assert.equal(mappedInterrupted.reason, "Interrupted (can be resumed)");
    assert.equal(mobileChanged(interrupted).at(-1)?.data.goal.status, "paused");
    await interrupted.callCommand("goal", { sessionID: SESSION, text: "resume" });
    assert.equal((await interrupted.currentGoal(SESSION))?.status, "active");
    await wait(TICK);
    assert.equal(interrupted.mock.synthetics.length, 1);
  });

  it("rejects /goal resume from a restricted agent and schedules only after an allowed resume", async () => {
    const server = await boot();
    await server.emitEvent({ type: "session.agent.selected", data: { sessionID: SESSION, agent: "build" } });
    await startAndApprove(server);
    await server.callCommand("goal", { sessionID: SESSION, text: "pause" });
    await server.emitEvent({ type: "session.agent.selected", data: { sessionID: SESSION, agent: "plan" } });

    const emitsBefore = mobileChanged(server).length;
    server.mock.prompts.length = 0;
    server.mock.synthetics.length = 0;
    await assert.rejects(
      server.callCommand("goal", { sessionID: SESSION, text: "resume" }),
      /restricted "plan" agent/,
    );
    assert.equal((await server.currentGoal(SESSION))?.status, "paused");
    assert.equal(mobileChanged(server).length, emitsBefore, "denied resume must not emit a compat event");
    await wait(TICK);
    assert.equal(server.mock.synthetics.length, 0, "denied resume must not schedule a continuation");
    assert.equal(server.mock.prompts.length, 0);

    await server.emitEvent({ type: "session.agent.selected", data: { sessionID: SESSION, agent: "build" } });
    await server.callCommand("goal", { sessionID: SESSION, text: "resume" });
    assert.equal((await server.currentGoal(SESSION))?.status, "active");
    await wait(TICK);
    assert.equal(server.mock.synthetics.length, 1);
  });

  it("emits compat null on session delete", async () => {
    const server = await boot();
    await startGoal(server, "Delete me");
    await server.emitEvent({ type: "session.deleted", data: { sessionID: SESSION } });
    assert.equal(await loadGoal(server.mock.storage, SESSION), null);
    assert.equal(mobileChanged(server).at(-1)?.data.goal, null);
    assert.equal(await server.callRpc("opencode.goal", "get", { sessionID: SESSION }), null);
  });

  it("skips the compat RPC and /goal override when mobile_goal_compat=false", async () => {
    const server = await boot({ mobile_goal_compat: false });
    assert.equal(server.mock.rpcRegistrations.has("opencode.goal"), false);
    assert.deepEqual([...server.mock.rpcRegistrations.keys()], ["goal-cycle"]);
    assert.deepEqual([...server.mock.commands.keys()], ["goal-cycle"]);
    await assert.rejects(server.callRpc("opencode.goal", "get", { sessionID: SESSION }), /RPC method not registered/);
    await assert.rejects(server.callCommand("goal", { sessionID: SESSION, text: "pause" }), /Command not registered/);

    await startGoal(server, "Existing behavior");
    assert.equal(server.mock.rpcEmits.filter((emit) => emit.name === "updated").length, 1);
    assert.ok(server.mock.rpcEvents.every((event) => event.rpcID === "goal-cycle"));
    await server.callCommand("goal-cycle", { sessionID: SESSION, text: "pause" });
    assert.equal((await server.currentGoal(SESSION))?.status, "paused");
  });

  it("keeps the compat RPC/event bridge when register_command=false (but skips /goal)", async () => {
    const server = await boot({ register_command: false });
    assert.equal(server.mock.commands.size, 0);
    assert.ok(server.mock.rpcRegistrations.has("opencode.goal"));
    assert.equal(await server.callRpc("opencode.goal", "get", { sessionID: SESSION }), null);

    await server.callTool("set_goal_cycle", { objective: "Tools only", phase: "planning" }, { sessionID: SESSION });
    const goal = await server.callRpc("opencode.goal", "get", { sessionID: SESSION });
    assert.equal(goal.objective, "Tools only");
    assert.equal(goal.reason, "Phase: planning");
    assert.equal(mobileChanged(server).at(-1)?.data.goal.objective, "Tools only");
  });

  it("keeps state transitions working when RPC event emission throws", async () => {
    const mock = createMockServer();
    mock.rpcEmitError = new Error("event bus unavailable");
    const cleanup = await setup(mock.ctx);
    cleanups.push(cleanup);

    const goalCycle = mock.commands.get("goal-cycle");
    assert.ok(goalCycle);
    await goalCycle.execute({ sessionID: SESSION, prompt: { text: "Resilient mobile" }, delivery: "queue" });
    assert.equal((await loadGoal(mock.storage, SESSION))?.objective, "Resilient mobile");
    assert.equal(mock.prompts.length, 1);

    const mobile = mock.commands.get("goal");
    assert.ok(mobile);
    await mobile.execute({ sessionID: SESSION, prompt: { text: "pause" }, delivery: "queue" });
    assert.equal((await loadGoal(mock.storage, SESSION))?.status, "paused");
    await mobile.execute({ sessionID: SESSION, prompt: { text: "clear" }, delivery: "queue" });
    assert.equal(await loadGoal(mock.storage, SESSION), null);
  });

  it("serializes compat get and /goal mutations with goal mutations on the same session lock", async () => {
    const server = await boot();
    const originalSet = server.mock.storage.set.bind(server.mock.storage);
    let enteredResolve!: () => void;
    let releaseResolve!: () => void;
    const entered = new Promise<void>((resolve) => {
      enteredResolve = resolve;
    });
    const release = new Promise<void>((resolve) => {
      releaseResolve = resolve;
    });
    let gated = false;
    server.mock.storage.set = async (key, value) => {
      if (!gated && key === `session/${SESSION}/goal`) {
        gated = true;
        enteredResolve();
        await release;
      }
      return originalSet(key, value);
    };

    const startPromise = server.callTool(
      "set_goal_cycle",
      { objective: "Locked goal", phase: "planning" },
      { sessionID: SESSION },
    );
    await entered;

    let getSettled = false;
    const getPromise = server
      .callRpc("opencode.goal", "get", { sessionID: SESSION })
      .then((result) => {
        getSettled = true;
        return result;
      });
    let clearSettled = false;
    const clearPromise = server.callCommand("goal", { sessionID: SESSION, text: "clear" }).then(() => {
      clearSettled = true;
    });

    await wait(20);
    assert.equal(getSettled, false, "compat get must wait for the in-progress goal write");
    assert.equal(clearSettled, false, "/goal clear must wait for the in-progress goal write");
    releaseResolve();
    const [started, got] = await Promise.all([startPromise, getPromise, clearPromise]);
    assert.ok(started);
    assert.equal(got.objective, "Locked goal");
    assert.equal(got.status, "active");
    assert.equal(await server.currentGoal(SESSION), null);
  });
});
