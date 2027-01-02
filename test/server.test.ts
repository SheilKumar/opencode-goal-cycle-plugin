import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import {
  IMPLEMENTER_AGENT_ID,
  IMPLEMENTER_SYSTEM_PROMPT,
  parseGoalCycleCommand,
  REVIEWER_AGENT_ID,
  REVIEWER_SYSTEM_PROMPT,
  setup,
} from "../src/server.ts";
import { loadArchive, loadGoal, saveGoal } from "../src/state.ts";
import { GoalCycleError } from "../src/types.ts";
import { createMockServer, startServer, wait, type RunningServer } from "./mock-server.ts";

const SESSION = "ses_server";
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

function lastPrompt(server: RunningServer) {
  const prompt = server.mock.prompts.at(-1);
  assert.ok(prompt, "expected a prompt to have been sent");
  return prompt;
}

function lastSynthetic(server: RunningServer) {
  const synthetic = server.mock.synthetics.at(-1);
  assert.ok(synthetic, "expected a synthetic message to have been sent");
  return synthetic;
}

interface PromptGate {
  calls: Array<{ sessionID: string; text: string }>;
  pending: Array<{ resolve: () => void; reject: (error: Error) => void }>;
}

/** Replace the session synthetic-message API with manually settled promises so tests can act while a continuation is in flight. */
function gateSessionSynthetics(server: RunningServer): PromptGate {
  const gate: PromptGate = { calls: [], pending: [] };
  server.mock.mockSession.synthetic = (input) => {
    gate.calls.push({ sessionID: input.sessionID, text: input.text });
    return new Promise((resolve, reject) => {
      gate.pending.push({
        resolve: () => resolve({ id: "inbox-gated" }),
        reject: (error: Error) => reject(error),
      });
    });
  };
  return gate;
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

// ---------------------------------------------------------------------------
// Command parsing
// ---------------------------------------------------------------------------

describe("parseGoalCycleCommand", () => {
  it("maps bare and control subcommands", () => {
    assert.deepEqual(parseGoalCycleCommand(""), { kind: "status" });
    assert.deepEqual(parseGoalCycleCommand("   "), { kind: "status" });
    assert.deepEqual(parseGoalCycleCommand("status"), { kind: "status" });
    assert.deepEqual(parseGoalCycleCommand("HISTORY"), { kind: "history" });
    assert.deepEqual(parseGoalCycleCommand("pause"), { kind: "pause" });
    assert.deepEqual(parseGoalCycleCommand("resume"), { kind: "resume" });
    assert.deepEqual(parseGoalCycleCommand("continue"), { kind: "resume" });
    assert.deepEqual(parseGoalCycleCommand("stop"), { kind: "stop" });
    assert.deepEqual(parseGoalCycleCommand("cancel"), { kind: "stop" });
    for (const word of ["clear", "off", "reset", "none"]) {
      assert.deepEqual(parseGoalCycleCommand(word), { kind: "clear" });
    }
    assert.deepEqual(parseGoalCycleCommand("help"), { kind: "help" });
    assert.deepEqual(parseGoalCycleCommand("--help"), { kind: "help" });
  });

  it("parses edit/replace objectives and rejects missing ones", () => {
    assert.deepEqual(parseGoalCycleCommand("edit  make it faster "), { kind: "edit", objective: "make it faster" });
    assert.deepEqual(parseGoalCycleCommand("replace Ship v2"), { kind: "replace", objective: "Ship v2" });
    assert.equal(parseGoalCycleCommand("edit").kind, "invalid");
    assert.equal(parseGoalCycleCommand("replace   ").kind, "invalid");
  });

  it("treats everything else as a new objective (preserving original case)", () => {
    assert.deepEqual(parseGoalCycleCommand("Ship feature X"), { kind: "start", objective: "Ship feature X" });
    assert.deepEqual(parseGoalCycleCommand("  Fix the flaky test\nwith details  "), {
      kind: "start",
      objective: "Fix the flaky test\nwith details",
    });
    assert.deepEqual(parseGoalCycleCommand("fix resume handling in the parser"), {
      kind: "start",
      objective: "fix resume handling in the parser",
    });
  });

  it("extracts --implementer/--reviewer/--skip-review model flags", () => {
    assert.deepEqual(
      parseGoalCycleCommand(
        "Ship feature --implementer anthropic/claude-sonnet-5-5 --implementer=openai/gpt-6 --reviewer openai/o3",
      ),
      {
        kind: "start",
        objective: "Ship feature",
        models: {
          implementers: ["anthropic/claude-sonnet-5-5", "openai/gpt-6"],
          reviewers: ["openai/o3"],
        },
      },
    );
    assert.deepEqual(parseGoalCycleCommand("--skip-review Fix bug"), {
      kind: "start",
      objective: "Fix bug",
      models: { skipReview: true },
    });
    assert.deepEqual(parseGoalCycleCommand("replace New goal --reviewer 'openai/gpt 6'"), {
      kind: "replace",
      objective: "New goal",
      models: { reviewers: ["openai/gpt 6"] },
    });
    assert.deepEqual(parseGoalCycleCommand("edit New goal --skip-review"), {
      kind: "edit",
      objective: "New goal",
      models: { skipReview: true },
    });
    assert.deepEqual(parseGoalCycleCommand("models --implementer a --implementer b --reviewer r"), {
      kind: "models",
      models: { implementers: ["a", "b"], reviewers: ["r"] },
    });
    assert.deepEqual(parseGoalCycleCommand("plan"), { kind: "plan" });

    assert.equal(parseGoalCycleCommand("Ship --implementer").kind, "invalid");
    assert.equal(parseGoalCycleCommand("pause --implementer a").kind, "invalid");
    assert.equal(parseGoalCycleCommand("Ship --skip-review --reviewer a").kind, "invalid");
    assert.equal(parseGoalCycleCommand("models").kind, "invalid");
    assert.equal(parseGoalCycleCommand("--implementer a").kind, "invalid");
  });
});

// ---------------------------------------------------------------------------
// Registrations
// ---------------------------------------------------------------------------

describe("plugin registration", () => {
  it("registers implementer and reviewer subagents without overwriting existing agents", async () => {
    const mock = createMockServer();
    const existing = {
      id: "implementer",
      name: "custom-implementer",
      description: "User-defined implementer",
      mode: "all",
      hidden: false,
      permissions: [],
    };
    mock.agents.set("implementer", existing);
    const cleanup = await setup(mock.ctx);
    cleanups.push(cleanup);

    assert.equal(mock.agents.get("implementer"), existing);
    assert.equal(existing.description, "User-defined implementer");

    const reviewer = mock.agents.get(REVIEWER_AGENT_ID);
    assert.ok(reviewer);
    assert.equal(reviewer.description, "Independent read-only code review");
    assert.equal(reviewer.mode, "subagent");
    assert.equal(reviewer.system, REVIEWER_SYSTEM_PROMPT);
    assert.match(reviewer.system, /Never modify anything/);
    assert.deepEqual(
      reviewer.permissions.filter((rule: { effect: string }) => rule.effect === "deny"),
      [
        { action: "edit", resource: "*", effect: "deny" },
        { action: "shell", resource: "*", effect: "deny" },
        { action: "subagent", resource: "*", effect: "deny" },
      ],
    );

    // Fresh context: both agents are created.
    const second = createMockServer();
    const secondCleanup = await setup(second.ctx);
    cleanups.push(secondCleanup);
    const implementer = second.agents.get(IMPLEMENTER_AGENT_ID);
    assert.ok(implementer);
    assert.equal(implementer.description, "Scoped code implementation and focused tests");
    assert.equal(implementer.mode, "subagent");
    assert.equal(implementer.system, IMPLEMENTER_SYSTEM_PROMPT);
    assert.match(implementer.system, /within your file ownership/);
    assert.deepEqual(
      implementer.permissions.filter((rule: { effect: string }) => rule.effect === "deny"),
      [{ action: "subagent", resource: "*", effect: "deny" }],
    );
  });

  it("registers the goal-cycle command, tools, and RPC", async () => {
    const server = await boot();
    assert.deepEqual([...server.mock.commands.keys()].sort(), ["goal", "goal-cycle"]);
    assert.deepEqual(
      [...server.mock.tools.keys()].sort(),
      [
        "approve_goal_cycle_plan",
        "clear_goal_cycle",
        "complete_goal_cycle",
        "draft_goal_cycle_plan",
        "get_goal_cycle",
        "get_goal_cycle_history",
        "record_goal_cycle",
        "set_goal_cycle",
        "stop_goal_cycle",
        "update_goal_cycle_status",
      ],
    );
    assert.equal(server.mock.rpcDefinition.id, "goal-cycle");
    assert.deepEqual(Object.keys(server.mock.rpcHandlers ?? {}).sort(), [
      "clear",
      "get",
      "history",
      "pause",
      "resume",
      "stop",
    ]);
    assert.equal(server.mock.bus.subscriberCount, 1);
  });

  it("honors register_command=false and command_name", async () => {
    const disabled = await boot({ register_command: false });
    assert.equal(disabled.mock.commands.size, 0);

    const renamed = await boot({ command_name: "goal" });
    assert.ok(renamed.mock.commands.has("goal"));
    assert.equal(renamed.mock.commands.has("goal-cycle"), false);
  });

  it("disposes registrations, aborts the event stream, and clears timers on cleanup", async () => {
    const server = await boot({ min_continue_interval_seconds: 0.05 });
    await startAndApprove(server);
    await server.emitIdle(SESSION);
    await server.cleanup();
    cleanups.pop();
    assert.equal(server.mock.bus.closedCount, 1);
    assert.deepEqual(server.mock.disposed.sort(), ["agent", "command", "rpc", "rpc", "session.hook", "tool"]);
    await wait(80);
    assert.equal(server.mock.synthetics.length, 0);
  });
});

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

describe("/goal-cycle command", () => {
  it("starts a goal, persists state, syncs instructions, and sends the coordinator workflow", async () => {
    const server = await boot();
    await startGoal(server, "Ship feature X");

    const goal = await server.currentGoal(SESSION);
    assert.ok(goal);
    assert.equal(goal.objective, "Ship feature X");
    assert.equal(goal.status, "active");
    assert.equal(goal.phase, "selecting_models");

    const prompt = lastPrompt(server);
    assert.equal(prompt.sessionID, SESSION);
    assert.equal(prompt.delivery, "queue");
    assert.match(prompt.text, /Run a goal-driven coding loop for the goal below/);
    assert.match(prompt.text, /## 1\. Select models/);
    assert.match(prompt.text, /## 2\. Inspect and plan with the user \(read-only\)/);
    assert.match(prompt.text, /Wait for explicit user approval/);
    assert.match(prompt.text, /draft_goal_cycle_plan/);
    assert.match(prompt.text, /## 3\. Run implement → verify → review → fix cycles/);
    assert.match(prompt.text, /Stuck-loop guardrail/);
    assert.match(prompt.text, /## 4\. Final summary/);
    assert.match(prompt.text, /`set_goal_cycle`/);
    assert.match(prompt.text, /`approve_goal_cycle_plan`/);
    assert.match(prompt.text, /`record_goal_cycle`/);
    assert.match(prompt.text, /`complete_goal_cycle`/);
    assert.match(prompt.text, /Goal: Ship feature X/);

    const instructions = server.instructionsText(SESSION);
    assert.ok(instructions);
    assert.match(instructions, /Goal ID: /);
    assert.match(instructions, /Status: active \| Phase: selecting_models/);
    assert.match(instructions, /Objective: Ship feature X/);
    assert.match(instructions, /Plan approved: no/);

    const updated = server.mock.rpcEmits.filter((emit) => emit.name === "updated");
    assert.equal(updated.length, 1);
    assert.equal(updated[0]?.data.sessionID, SESSION);
    assert.equal(updated[0]?.data.goal.objective, "Ship feature X");
  });

  it("starts directly in planning when model flags select both implementer and reviewer", async () => {
    const server = await boot();
    await server.callCommand("goal-cycle", {
      sessionID: SESSION,
      text: "Ship feature --implementer anthropic/claude-sonnet-5-5 --reviewer openai/gpt-6",
    });
    const goal = await server.currentGoal(SESSION);
    assert.ok(goal);
    assert.equal(goal.objective, "Ship feature");
    assert.equal(goal.phase, "planning");
    assert.deepEqual(goal.models, {
      implementers: ["anthropic/claude-sonnet-5-5"],
      reviewers: ["openai/gpt-6"],
      skipReview: false,
    });
    const prompt = lastPrompt(server);
    assert.match(
      prompt.text,
      /Recorded model selection — Implementer\(s\): anthropic\/claude-sonnet-5-5; Reviewer\(s\): openai\/gpt-6\./,
    );
    assert.match(prompt.text, /skip section 1 and go directly to section 2/);
  });

  it("keeps model selection open when only one role or --skip-review is supplied", async () => {
    const server = await boot();
    await server.callCommand("goal-cycle", {
      sessionID: SESSION,
      text: "Ship feature --implementer anthropic/claude",
    });
    let goal = await server.currentGoal(SESSION);
    assert.equal(goal?.phase, "selecting_models");
    assert.deepEqual(goal?.models.implementers, ["anthropic/claude"]);
    assert.match(lastPrompt(server).text, /ask the user only for the missing role\(s\)/);

    const fresh = await boot();
    await fresh.callCommand("goal-cycle", { sessionID: SESSION, text: "Skip review --skip-review" });
    goal = await fresh.currentGoal(SESSION);
    assert.equal(goal?.phase, "selecting_models");
    assert.deepEqual(goal?.models, { implementers: [], reviewers: [], skipReview: true });
    assert.match(lastPrompt(fresh).text, /some roles are already configured/i);
  });

  it("models subcommand updates models without resetting the objective and advances to planning", async () => {
    const server = await boot();
    await startGoal(server, "Keep objective");
    server.mock.prompts.length = 0;
    await server.callCommand("goal-cycle", {
      sessionID: SESSION,
      text: "models --implementer impl-a --reviewer rev-b",
    });
    const goal = await server.currentGoal(SESSION);
    assert.equal(goal?.objective, "Keep objective");
    assert.equal(goal?.phase, "planning");
    assert.deepEqual(goal?.models, {
      implementers: ["impl-a"],
      reviewers: ["rev-b"],
      skipReview: false,
    });
    const reply = lastPrompt(server).text;
    assert.match(reply, /Goal cycle models updated \(Impl: impl-a · Rev: rev-b\)/);
    assert.match(reply, /inspect the code read-only/);
  });

  it("models --skip-review rejects after a cycle was recorded and leaves the goal unchanged", async () => {
    const server = await boot();
    await startAndApprove(server);
    await server.callTool(
      "record_goal_cycle",
      { summary: "Cycle one", checksPassed: true, materialIssues: 2 },
      { sessionID: SESSION },
    );
    const before = await server.currentGoal(SESSION);
    assert.ok(before);
    assert.equal(before.models.skipReview, false);
    server.mock.prompts.length = 0;

    await server.callCommand("goal-cycle", { sessionID: SESSION, text: "models --skip-review" });

    assert.match(lastPrompt(server).text, /skipReview cannot be enabled after implementation cycles were recorded/);
    const after = await server.currentGoal(SESSION);
    assert.deepEqual(after, before);
    assert.equal(after?.models.skipReview, false);
  });

  it("plan subcommand shows the draft/approved plan", async () => {
    const server = await boot();
    await startGoal(server, "Draft goal for plan command");
    await server.callCommand("goal-cycle", { sessionID: SESSION, text: "models --implementer a --reviewer b" });
    await server.callTool(
      "draft_goal_cycle_plan",
      { criteria: ["criterion one"], verificationCommands: ["npm test"], summary: "Draft summary" },
      { sessionID: SESSION },
    );
    server.mock.prompts.length = 0;
    await server.callCommand("goal-cycle", { sessionID: SESSION, text: "plan" });
    const reply = lastPrompt(server).text;
    assert.match(reply, /Goal cycle plan: Draft goal for plan command/);
    assert.match(reply, /Approved: no \(draft plan awaiting explicit approval or edits\)/);
    assert.match(reply, /Summary: Draft summary/);
    assert.match(reply, /1\. criterion one/);
    assert.match(reply, /- npm test/);
  });

  it("rejects a second goal while an open goal exists and points at replace/edit/clear", async () => {
    const server = await boot();
    await startGoal(server, "First goal");
    server.mock.prompts.length = 0;
    await startGoal(server, "Second goal");
    const prompt = lastPrompt(server);
    assert.match(prompt.text, /An active goal cycle already exists/);
    assert.match(prompt.text, /\/goal-cycle replace <objective>/);
    assert.match(prompt.text, /\/goal-cycle edit <objective>/);
    assert.match(prompt.text, /\/goal-cycle clear/);
    assert.equal((await server.currentGoal(SESSION))?.objective, "First goal");
  });

  it("replace archives/cancels the current goal and starts a new cycle", async () => {
    const server = await boot();
    await startGoal(server, "First goal");
    await approvePlan(server);
    server.mock.prompts.length = 0;

    await server.callCommand("goal-cycle", { sessionID: SESSION, text: "replace Second goal" });
    const goal = await server.currentGoal(SESSION);
    assert.equal(goal?.objective, "Second goal");
    assert.equal(goal?.status, "active");
    assert.equal(goal?.cycle, 0);
    const archive = await loadArchive(server.mock.storage, SESSION);
    assert.equal(archive.length, 1);
    assert.equal(archive[0]?.goal.objective, "First goal");
    assert.equal(archive[0]?.goal.status, "cancelled");
    assert.equal(archive[0]?.goal.stopReason, "replaced");
    assert.equal(archive[0]?.goal.plan.approved, true);
    assert.equal(archive[0]?.reason, "replaced");
    assert.match(lastPrompt(server).text, /Goal: Second goal/);
    assert.match(server.instructionsText(SESSION) ?? "", /Objective: Second goal/);
  });

  it("edit updates the objective and resets plan approval", async () => {
    const server = await boot();
    await startAndApprove(server);
    await server.callCommand("goal-cycle", { sessionID: SESSION, text: "edit Make it faster" });
    const goal = await server.currentGoal(SESSION);
    assert.equal(goal?.objective, "Make it faster");
    assert.equal(goal?.plan.approved, false);
    assert.deepEqual(goal?.plan.criteria, []);
    assert.equal(goal?.phase, "planning");
    assert.match(lastPrompt(server).text, /plan approval was reset/);
    assert.match(server.instructionsText(SESSION) ?? "", /Plan approved: no/);
    assert.match(server.instructionsText(SESSION) ?? "", /Objective: Make it faster/);
  });

  it("edit with an unchanged objective keeps plan approval and says so", async () => {
    const server = await boot();
    await startAndApprove(server);
    const before = await server.currentGoal(SESSION);
    const emitsBefore = server.mock.rpcEmits.length;
    server.mock.prompts.length = 0;

    await server.callCommand("goal-cycle", { sessionID: SESSION, text: "edit Ship feature X" });
    const reply = lastPrompt(server).text;
    assert.match(reply, /objective is unchanged/);
    assert.match(reply, /plan approval was not reset/);
    assert.doesNotMatch(reply, /plan approval was reset/);
    assert.doesNotMatch(reply, /was updated/);

    const after = await server.currentGoal(SESSION);
    assert.equal(after?.objective, "Ship feature X");
    assert.equal(after?.plan.approved, true);
    assert.deepEqual(after?.plan.criteria, before?.plan.criteria);
    assert.deepEqual(after?.plan.verificationCommands, before?.plan.verificationCommands);
    assert.equal(after?.phase, "implementing");
    assert.equal(after?.updatedAt, before?.updatedAt);
    assert.equal(server.mock.rpcEmits.length, emitsBefore, "no state change means no updated event");

    // When the goal is not approved yet, the unchanged reply reports that too.
    const fresh = await boot();
    await startGoal(fresh, "Plain goal");
    fresh.mock.prompts.length = 0;
    await fresh.callCommand("goal-cycle", { sessionID: SESSION, text: "edit Plain goal" });
    const freshReply = lastPrompt(fresh).text;
    assert.match(freshReply, /objective is unchanged/);
    assert.match(freshReply, /approved: no/);
    assert.equal((await fresh.currentGoal(SESSION))?.phase, "selecting_models");
  });

  it("edit with model flags updates models while keeping objective and plan approval", async () => {
    const server = await boot();
    await startAndApprove(server);
    server.mock.prompts.length = 0;
    await server.callCommand("goal-cycle", {
      sessionID: SESSION,
      text: "edit Ship feature X --implementer impl-x --reviewer rev-y",
    });
    const goal = await server.currentGoal(SESSION);
    assert.equal(goal?.objective, "Ship feature X");
    assert.equal(goal?.plan.approved, true);
    assert.equal(goal?.phase, "implementing");
    assert.deepEqual(goal?.models, {
      implementers: ["impl-x"],
      reviewers: ["rev-y"],
      skipReview: false,
    });
    assert.match(lastPrompt(server).text, /The goal models were updated \(Impl: impl-x · Rev: rev-y\)/);
  });

  it("pause persists immediately, removes nothing from instructions, and acknowledges", async () => {
    const server = await boot();
    await startGoal(server, "Goal");
    await approvePlan(server);
    server.mock.prompts.length = 0;

    await server.callCommand("goal-cycle", { sessionID: SESSION, text: "pause" });
    const goal = await server.currentGoal(SESSION);
    assert.equal(goal?.status, "paused");
    assert.equal(goal?.stopReason, "user_paused");
    assert.match(lastPrompt(server).text, /was paused \(reason: user_paused\)/);
    assert.match(server.instructionsText(SESSION) ?? "", /Status: paused/);

    server.mock.prompts.length = 0;
    await server.callCommand("goal-cycle", { sessionID: SESSION, text: "pause" });
    assert.match(lastPrompt(server).text, /already paused/);
  });

  it("resume reopens paused and user-interrupted goals and refuses closed ones", async () => {
    const server = await boot();
    await startAndApprove(server);

    // Paused -> resumed with continuation prompt.
    await server.callCommand("goal-cycle", { sessionID: SESSION, text: "pause" });
    server.mock.prompts.length = 0;
    await server.callCommand("goal-cycle", { sessionID: SESSION, text: "resume" });
    let goal = await server.currentGoal(SESSION);
    assert.equal(goal?.status, "active");
    assert.equal(goal?.phase, "implementing");
    assert.match(lastPrompt(server).text, /The goal cycle was resumed/);
    assert.match(lastPrompt(server).text, /Continue the active goal cycle/);

    // User-interrupted cancellation is reopenable and keeps the phase.
    await server.emitEvent({ type: "session.execution.interrupted", data: { sessionID: SESSION, reason: "user" } });
    goal = await server.currentGoal(SESSION);
    assert.equal(goal?.status, "cancelled");
    assert.equal(goal?.stopReason, "interrupted");
    assert.equal(goal?.phase, "implementing");
    assert.equal(server.instructionsText(SESSION), undefined);

    server.mock.prompts.length = 0;
    await server.callCommand("goal-cycle", { sessionID: SESSION, text: "resume" });
    goal = await server.currentGoal(SESSION);
    assert.equal(goal?.status, "active");
    assert.equal(goal?.phase, "implementing");
    assert.match(server.instructionsText(SESSION) ?? "", /Status: active \| Phase: implementing/);

    // Stopped goals are terminal.
    await server.callCommand("goal-cycle", { sessionID: SESSION, text: "stop" });
    server.mock.prompts.length = 0;
    await server.callCommand("goal-cycle", { sessionID: SESSION, text: "resume" });
    assert.match(lastPrompt(server).text, /cannot be resumed/);
    assert.equal((await server.currentGoal(SESSION))?.status, "cancelled");
  });

  it("stop cancels terminally and acknowledges", async () => {
    const server = await boot();
    await startGoal(server, "Goal");
    server.mock.prompts.length = 0;
    await server.callCommand("goal-cycle", { sessionID: SESSION, text: "cancel" });
    const goal = await server.currentGoal(SESSION);
    assert.equal(goal?.status, "cancelled");
    assert.equal(goal?.phase, "cancelled");
    assert.equal(goal?.stopReason, "user_stopped");
    assert.match(lastPrompt(server).text, /was stopped \(cancelled\)/);
    assert.equal(server.instructionsText(SESSION), undefined);
  });

  it("clear archives the active goal, removes instructions, and acknowledges", async () => {
    const server = await boot();
    await startGoal(server, "Goal");
    server.mock.prompts.length = 0;
    for (const word of ["clear", "off", "reset", "none"]) {
      const fresh = await boot();
      await startGoal(fresh, "Goal to clear");
      fresh.mock.prompts.length = 0;
      await fresh.callCommand("goal-cycle", { sessionID: SESSION, text: word });
      assert.equal(await fresh.currentGoal(SESSION), null);
      const archive = await loadArchive(fresh.mock.storage, SESSION);
      assert.equal(archive.length, 1);
      assert.equal(archive[0]?.reason, "cleared");
      assert.equal(archive[0]?.goal.status, "cancelled");
      assert.equal(archive[0]?.goal.phase, "cancelled");
      assert.equal(archive[0]?.goal.stopReason, "cleared");
      assert.equal(typeof archive[0]?.goal.closedAt, "number");
      assert.equal(archive[0]?.goal.history.at(-1)?.type, "cleared");
      assert.equal(fresh.instructionsText(SESSION), undefined);
      assert.match(lastPrompt(fresh).text, /archived and cleared/);
      const removes = fresh.mock.instructionCalls.filter((call) => call.op === "remove");
      assert.equal(removes.length, 1);
      assert.equal(removes[0]?.key, "goal-cycle");
    }
    await server.callCommand("goal-cycle", { sessionID: SESSION, text: "clear" });
    assert.match(lastPrompt(server).text, /archived and cleared/);
    const clearedArchive = await loadArchive(server.mock.storage, SESSION);
    assert.equal(clearedArchive.length, 1);
    assert.equal(clearedArchive[0]?.reason, "cleared");
    assert.equal(clearedArchive[0]?.goal.status, "cancelled");
    assert.equal(clearedArchive[0]?.goal.phase, "cancelled");
    assert.equal(clearedArchive[0]?.goal.stopReason, "cleared");
    assert.equal(typeof clearedArchive[0]?.goal.closedAt, "number");
  });

  it("bare status and history report the current and archived goals", async () => {
    const server = await boot();
    await startGoal(server, "First goal");
    await approvePlan(server);
    await server.callTool("record_goal_cycle", { summary: "Cycle one work", checksPassed: true, materialIssues: 0 }, { sessionID: SESSION });
    await server.callCommand("goal-cycle", { sessionID: SESSION, text: "replace Second goal" });
    server.mock.prompts.length = 0;

    await server.callCommand("goal-cycle", { sessionID: SESSION, text: "" });
    const status = lastPrompt(server).text;
    assert.match(status, /Goal cycle: Second goal/);
    assert.match(status, /Status: active \| Phase: selecting_models/);
    assert.match(status, /Report this goal-cycle status/);

    server.mock.prompts.length = 0;
    await server.callCommand("goal-cycle", { sessionID: SESSION, text: "history" });
    const history = lastPrompt(server).text;
    assert.match(history, /Goal cycle history/);
    assert.match(history, /Current: Second goal/);
    assert.match(history, /Archived \(1, newest first\)/);
    assert.match(history, /First goal/);
    assert.match(history, /Cycle one work/);
  });

  it("reports when there is no goal for status/pause/stop/edit/clear/resume/history", async () => {
    const server = await boot();
    for (const text of ["", "pause", "resume", "stop", "clear", "edit x"]) {
      server.mock.prompts.length = 0;
      await server.callCommand("goal-cycle", { sessionID: SESSION, text });
      assert.equal(server.mock.prompts.length, 1, `expected a reply for "${text}"`);
      assert.match(
        lastPrompt(server).text,
        /no goal cycle|No goal cycle|no active goal cycle|No active goal cycle/i,
        `reply for "${text}"`,
      );
    }
    server.mock.prompts.length = 0;
    await server.callCommand("goal-cycle", { sessionID: SESSION, text: "history" });
    assert.match(lastPrompt(server).text, /Goal cycle history/);
    assert.match(lastPrompt(server).text, /Current: \(none\)/);
    assert.match(lastPrompt(server).text, /Archived: \(none\)/);
  });

  it("rejects invalid edit/replace/help/oversized objectives with guidance", async () => {
    const server = await boot({ max_objective_chars: 20 });
    await server.callCommand("goal-cycle", { sessionID: SESSION, text: "edit" });
    assert.match(lastPrompt(server).text, /Usage: \/goal-cycle edit <objective>/);
    await server.callCommand("goal-cycle", { sessionID: SESSION, text: "replace" });
    assert.match(lastPrompt(server).text, /Usage: \/goal-cycle replace <objective>/);
    await server.callCommand("goal-cycle", { sessionID: SESSION, text: "help" });
    assert.match(lastPrompt(server).text, /Goal cycle commands/);
    await startGoal(server, "x".repeat(21));
    assert.match(lastPrompt(server).text, /the limit is 20/);
    assert.equal(await server.currentGoal(SESSION), null);
  });
});

// ---------------------------------------------------------------------------
// custom command_name
// ---------------------------------------------------------------------------

describe("custom command_name interpolation", () => {
  it("uses the configured command name in usage errors, missing-goal replies, and wrap-up prompts", async () => {
    const server = await boot({ command_name: "goal", max_auto_turns: 1 });

    await server.callCommand("goal", { sessionID: SESSION, text: "edit" });
    assert.match(lastPrompt(server).text, /Usage: \/goal edit <objective>/);
    assert.doesNotMatch(lastPrompt(server).text, /\/goal-cycle/);
    await server.callCommand("goal", { sessionID: SESSION, text: "replace" });
    assert.match(lastPrompt(server).text, /Usage: \/goal replace <objective>/);
    assert.doesNotMatch(lastPrompt(server).text, /\/goal-cycle/);

    server.mock.prompts.length = 0;
    await server.callCommand("goal", { sessionID: SESSION, text: "resume" });
    assert.match(lastPrompt(server).text, /`\/goal <objective>`/);
    assert.doesNotMatch(lastPrompt(server).text, /\/goal-cycle/);
    await server.callCommand("goal", { sessionID: SESSION, text: "edit something" });
    assert.match(lastPrompt(server).text, /`\/goal <objective>`/);
    assert.doesNotMatch(lastPrompt(server).text, /\/goal-cycle/);

    await server.callCommand("goal", { sessionID: SESSION, text: "Ship it" });
    const coordinator = lastPrompt(server).text;
    assert.match(coordinator, /\(Plugin command: \/goal /);
    assert.match(coordinator, /use \/goal status, pause, resume, stop, edit <objective>, replace <objective>, or clear/);
    assert.doesNotMatch(coordinator, /\/goal-cycle/);

    await server.callTool("approve_goal_cycle_plan", { criteria: ["done"] }, { sessionID: SESSION });
    server.mock.synthetics.length = 0;
    await server.emitIdle(SESSION);
    await wait(TICK); // first continuation (auto-turn 1 of 1)
    assert.equal(server.mock.synthetics.length, 1);
    assert.match(lastSynthetic(server).text, /Continue the active goal cycle/);
    server.mock.synthetics.length = 0;
    await server.emitIdle(SESSION);
    await wait(TICK); // budget-limited wrap-up
    const wrapUp = lastSynthetic(server).text;
    assert.match(wrapUp, /Reason: max_auto_turns/);
    assert.match(wrapUp, /`\/goal resume`/);
    assert.doesNotMatch(wrapUp, /\/goal-cycle/);
  });

  it("parseGoalCycleCommand accepts a custom command name for usage messages", () => {
    assert.deepEqual(parseGoalCycleCommand("edit", "goal"), {
      kind: "invalid",
      message: "Usage: /goal edit <objective> [--implementer <model>] [--reviewer <model>]",
    });
    assert.deepEqual(parseGoalCycleCommand("replace", "gc"), {
      kind: "invalid",
      message: "Usage: /gc replace <objective> [--implementer <model>] [--reviewer <model>]",
    });
    // Defaults remain unchanged for callers that do not pass a name.
    assert.deepEqual(parseGoalCycleCommand("edit"), {
      kind: "invalid",
      message: "Usage: /goal-cycle edit <objective> [--implementer <model>] [--reviewer <model>]",
    });
  });
});

// ---------------------------------------------------------------------------
// Plan-mode restriction
// ---------------------------------------------------------------------------

describe("Plan-mode restriction", () => {
  it("refuses to start or resume goal cycles from restricted agents", async () => {
    const server = await boot();
    server.mock.sessionAgents.set(SESSION, "plan");
    await startGoal(server, "Goal from plan");
    assert.match(lastPrompt(server).text, /restricted "plan" agent/);
    assert.equal(await server.currentGoal(SESSION), null);

    // Switch to build via an event and start; then pause and switch back to plan.
    await server.emitEvent({ type: "session.agent.selected", data: { sessionID: SESSION, agent: "build" } });
    await startAndApprove(server);
    await server.callCommand("goal-cycle", { sessionID: SESSION, text: "pause" });
    await server.emitEvent({ type: "session.agent.selected", data: { sessionID: SESSION, agent: "plan" } });

    server.mock.prompts.length = 0;
    await server.callCommand("goal-cycle", { sessionID: SESSION, text: "resume" });
    assert.match(lastPrompt(server).text, /restricted "plan" agent/);
    assert.equal((await server.currentGoal(SESSION))?.status, "paused");
  });

  it("allows plan-agent execution when allow_goal_execution_from_plan is true", async () => {
    const server = await boot({ allow_goal_execution_from_plan: true });
    server.mock.sessionAgents.set(SESSION, "plan");
    await startGoal(server, "Goal from plan");
    assert.ok(await server.currentGoal(SESSION));
  });

  it("GoalCycleRpc.resume refuses to resume from a restricted agent and leaves the goal paused", async () => {
    const server = await boot();
    await server.emitEvent({ type: "session.agent.selected", data: { sessionID: SESSION, agent: "build" } });
    await startAndApprove(server);
    const paused = await server.callRpc("pause", { sessionID: SESSION });
    assert.equal(paused.goal.status, "paused");
    assert.equal(paused.goal.stopReason, "user_paused");
    await server.emitEvent({ type: "session.agent.selected", data: { sessionID: SESSION, agent: "plan" } });

    server.mock.prompts.length = 0;
    const emitsBefore = server.mock.rpcEmits.length;
    const denied = await server.callRpc("resume", { sessionID: SESSION });
    assert.equal(denied.goal.status, "paused");
    assert.match(denied.error, /restricted "plan" agent/);

    const afterDenied = await server.currentGoal(SESSION);
    assert.equal(afterDenied?.status, "paused");
    assert.equal(afterDenied?.stopReason, "user_paused");
    assert.equal(afterDenied?.activeSince, paused.goal.activeSince, "denied resume must not mutate the goal");
    await wait(TICK);
    assert.equal(server.mock.prompts.length, 0, "denied resume must not schedule a continuation");
    assert.equal(server.mock.rpcEmits.length, emitsBefore, "denied resume must not emit an updated event");

    // Switching back to an execution agent allows the RPC resume again.
    await server.emitEvent({ type: "session.agent.selected", data: { sessionID: SESSION, agent: "build" } });
    const allowed = await server.callRpc("resume", { sessionID: SESSION });
    assert.equal(allowed.error, undefined);
    assert.equal(allowed.goal.status, "active");
  });

  it("GoalCycleRpc.resume allows plan agents when allow_goal_execution_from_plan is true", async () => {
    const server = await boot({ allow_goal_execution_from_plan: true });
    await startAndApprove(server);
    await server.callRpc("pause", { sessionID: SESSION });
    await server.emitEvent({ type: "session.agent.selected", data: { sessionID: SESSION, agent: "plan" } });
    const resumed = await server.callRpc("resume", { sessionID: SESSION });
    assert.equal(resumed.error, undefined);
    assert.equal(resumed.goal.status, "active");
  });

  it("update_goal_cycle_status refuses resume from the restricted agent but allows pause", async () => {
    const server = await boot();
    await startAndApprove(server);
    await server.callTool("update_goal_cycle_status", { action: "pause" }, { sessionID: SESSION, agent: "plan" });
    assert.equal((await server.currentGoal(SESSION))?.status, "paused");
    assert.equal((await server.currentGoal(SESSION))?.stopReason, "awaiting_user");

    await assert.rejects(
      server.callTool("update_goal_cycle_status", { action: "resume" }, { sessionID: SESSION, agent: "plan" }),
      (error: unknown) => error instanceof GoalCycleError && error.code === "restricted",
    );
    assert.equal((await server.currentGoal(SESSION))?.status, "paused");

    const result = await server.callTool(
      "update_goal_cycle_status",
      { action: "resume" },
      { sessionID: SESSION, agent: "build" },
    );
    assert.match(String(result.content), /Goal resumed/);
    assert.equal((await server.currentGoal(SESSION))?.status, "active");
  });

  it("set_goal_cycle refuses restricted agents starting a goal and entering implementation phases", async () => {
    const server = await boot();
    await assert.rejects(
      server.callTool(
        "set_goal_cycle",
        { objective: "Goal from plan tool" },
        { sessionID: SESSION, agent: "plan" },
      ),
      (error: unknown) =>
        error instanceof GoalCycleError &&
        error.code === "restricted" &&
        /restricted "plan" agent/.test(error.message),
    );
    assert.equal(await server.currentGoal(SESSION), null);

    await assert.rejects(
      server.callTool(
        "set_goal_cycle",
        { objective: "Goal from padded plan tool", phase: "planning" },
        { sessionID: SESSION, agent: "  plan  " },
      ),
      (error: unknown) =>
        error instanceof GoalCycleError &&
        error.code === "restricted" &&
        /restricted "plan" agent/.test(error.message) &&
        !error.message.includes('"  plan  "'),
    );
    assert.equal(await server.currentGoal(SESSION), null);

    // Missing goal/objective still reports not_found rather than restricted.
    await assert.rejects(
      server.callTool("set_goal_cycle", {}, { sessionID: SESSION, agent: "plan" }),
      (error: unknown) => error instanceof GoalCycleError && error.code === "not_found",
    );

    // Planning-phase and model updates remain allowed for restricted agents.
    await server.callTool("set_goal_cycle", { objective: "Goal", phase: "planning" }, { sessionID: SESSION });
    await server.callTool(
      "set_goal_cycle",
      { implementers: ["anthropic/claude-sonnet-5-5"], phase: "awaiting_approval" },
      { sessionID: SESSION, agent: "plan" },
    );
    assert.equal((await server.currentGoal(SESSION))?.phase, "awaiting_approval");
    await server.callTool("approve_goal_cycle_plan", { criteria: ["done"] }, { sessionID: SESSION });

    for (const phase of ["implementing", "verifying", "reviewing"] as const) {
      await assert.rejects(
        server.callTool("set_goal_cycle", { phase }, { sessionID: SESSION, agent: "plan" }),
        (error: unknown) => error instanceof GoalCycleError && error.code === "restricted",
      );
      assert.equal((await server.currentGoal(SESSION))?.phase, "implementing");
    }
  });

  it("approve_goal_cycle_plan refuses restricted agents and leaves the plan unapproved", async () => {
    const server = await boot();
    await server.callTool("set_goal_cycle", { objective: "Goal", phase: "planning" }, { sessionID: SESSION });
    await server.callTool("set_goal_cycle", { phase: "awaiting_approval" }, { sessionID: SESSION });
    await assert.rejects(
      server.callTool(
        "approve_goal_cycle_plan",
        { criteria: ["done"], verificationCommands: ["npm test"] },
        { sessionID: SESSION, agent: "plan" },
      ),
      (error: unknown) =>
        error instanceof GoalCycleError &&
        error.code === "restricted" &&
        /restricted "plan" agent/.test(error.message),
    );
    const goal = await server.currentGoal(SESSION);
    assert.equal(goal?.plan.approved, false);
    assert.equal(goal?.phase, "awaiting_approval");
    assert.deepEqual(goal?.plan.criteria, []);
  });

  it("update_goal_cycle_status refuses restricted agents entering implementation phases", async () => {
    const server = await boot();
    await startAndApprove(server);
    for (const phase of ["implementing", "verifying", "reviewing"] as const) {
      await assert.rejects(
        server.callTool("update_goal_cycle_status", { phase }, { sessionID: SESSION, agent: "plan" }),
        (error: unknown) => error instanceof GoalCycleError && error.code === "restricted",
      );
      assert.equal((await server.currentGoal(SESSION))?.phase, "implementing");
    }

    // Pre-approval phase changes remain allowed for restricted agents.
    const fresh = await boot();
    await fresh.callTool("set_goal_cycle", { objective: "Goal", phase: "planning" }, { sessionID: SESSION });
    const updated = await fresh.callTool(
      "update_goal_cycle_status",
      { phase: "awaiting_approval" },
      { sessionID: SESSION, agent: "plan" },
    );
    assert.match(String(updated.content), /Phase set to awaiting_approval/);
    assert.equal((await fresh.currentGoal(SESSION))?.phase, "awaiting_approval");
  });

  it("treats missing tool agent context as unrestricted and never as the literal string undefined", async () => {
    const server = await boot({ restricted_agents: ["plan", "undefined"] });
    await startAndApprove(server);
    await server.callTool(
      "update_goal_cycle_status",
      { action: "pause" },
      { sessionID: SESSION, agent: undefined },
    );
    assert.equal((await server.currentGoal(SESSION))?.status, "paused");
    const resumed = await server.callTool(
      "update_goal_cycle_status",
      { action: "resume" },
      { sessionID: SESSION, agent: undefined },
    );
    assert.match(String(resumed.content), /Goal resumed/);
    assert.equal((await server.currentGoal(SESSION))?.status, "active");
    await server.callTool(
      "update_goal_cycle_status",
      { phase: "reviewing" },
      { sessionID: SESSION, agent: undefined },
    );
    assert.equal((await server.currentGoal(SESSION))?.phase, "reviewing");

    const fresh = await boot({ restricted_agents: ["plan", "undefined"] });
    const created = await fresh.callTool(
      "set_goal_cycle",
      { objective: "Goal without agent", phase: "planning" },
      { sessionID: SESSION, agent: undefined },
    );
    assert.match(String(created.content), /Goal cycle state updated/);
    assert.equal((await fresh.currentGoal(SESSION))?.phase, "planning");
  });

  it("treats empty and whitespace-only tool agent context as unrestricted", async () => {
    for (const agent of ["", "   "]) {
      const server = await boot({ restricted_agents: ["plan", "undefined"] });
      const created = await server.callTool(
        "set_goal_cycle",
        { objective: "Goal with blank agent", phase: "planning" },
        { sessionID: SESSION, agent },
      );
      assert.match(String(created.content), /Goal cycle state updated/);
      await server.callTool("approve_goal_cycle_plan", { criteria: ["done"] }, { sessionID: SESSION, agent });
      assert.equal((await server.currentGoal(SESSION))?.phase, "implementing");
      await server.callTool("update_goal_cycle_status", { phase: "reviewing" }, { sessionID: SESSION, agent });
      assert.equal((await server.currentGoal(SESSION))?.phase, "reviewing");
      await server.callTool("update_goal_cycle_status", { action: "pause" }, { sessionID: SESSION, agent });
      const resumed = await server.callTool(
        "update_goal_cycle_status",
        { action: "resume" },
        { sessionID: SESSION, agent },
      );
      assert.match(String(resumed.content), /Goal resumed/);
      assert.equal((await server.currentGoal(SESSION))?.status, "active");
    }
  });

  it("allows previously blocked restricted-agent tool paths when allow_goal_execution_from_plan is true", async () => {
    const server = await boot({ allow_goal_execution_from_plan: true });
    await server.callTool(
      "set_goal_cycle",
      { objective: "Goal from plan tool", phase: "planning" },
      { sessionID: SESSION, agent: "plan" },
    );
    await server.callTool(
      "approve_goal_cycle_plan",
      { criteria: ["done"] },
      { sessionID: SESSION, agent: "plan" },
    );
    assert.equal((await server.currentGoal(SESSION))?.phase, "implementing");
    assert.equal((await server.currentGoal(SESSION))?.plan.approved, true);

    await server.callTool(
      "update_goal_cycle_status",
      { phase: "verifying" },
      { sessionID: SESSION, agent: "plan" },
    );
    assert.equal((await server.currentGoal(SESSION))?.phase, "verifying");

    await server.callTool(
      "update_goal_cycle_status",
      { action: "pause" },
      { sessionID: SESSION, agent: "plan" },
    );
    const resumed = await server.callTool(
      "update_goal_cycle_status",
      { action: "resume" },
      { sessionID: SESSION, agent: "plan" },
    );
    assert.match(String(resumed.content), /Goal resumed/);
    assert.equal((await server.currentGoal(SESSION))?.status, "active");
  });
});

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

describe("goal-cycle tools", () => {
  it("get_goal_cycle and get_goal_cycle_history report empty state", async () => {
    const server = await boot();
    const get = await server.callTool("get_goal_cycle", {}, { sessionID: SESSION });
    assert.match(String(get.content), /No goal cycle is recorded/);
    const history = await server.callTool("get_goal_cycle_history", {}, { sessionID: SESSION });
    assert.match(String(history.content), /Current: \(none\)/);
    assert.match(String(history.content), /Archived: \(none\)/);
  });

  it("set_goal_cycle creates and updates a goal with model selection and phases", async () => {
    const server = await boot();
    const created = await server.callTool(
      "set_goal_cycle",
      {
        objective: "Add plugin tests",
        implementers: ["anthropic/claude-sonnet-5-5"],
        reviewers: ["openai/gpt-6"],
        skipReview: false,
        phase: "planning",
      },
      { sessionID: SESSION },
    );
    assert.match(String(created.content), /Goal cycle state updated/);
    assert.match(String(created.content), /inspect the code read-only/);
    const goal = await server.currentGoal(SESSION);
    assert.equal(goal?.objective, "Add plugin tests");
    assert.equal(goal?.phase, "planning");
    assert.deepEqual(goal?.models, {
      implementers: ["anthropic/claude-sonnet-5-5"],
      reviewers: ["openai/gpt-6"],
      skipReview: false,
    });
    assert.match(server.instructionsText(SESSION) ?? "", /implementers=anthropic\/claude-sonnet-5-5/);

    const awaiting = await server.callTool("set_goal_cycle", { phase: "awaiting_approval" }, { sessionID: SESSION });
    assert.match(String(awaiting.content), /Waiting for explicit user approval/);
    assert.equal((await server.currentGoal(SESSION))?.phase, "awaiting_approval");

    await assert.rejects(
      server.callTool("set_goal_cycle", { phase: "implementing" }, { sessionID: SESSION }),
      /before the plan is approved/,
    );
    await assert.rejects(
      server.callTool("set_goal_cycle", { phase: "complete" }, { sessionID: SESSION }),
      /"phase" must be one of selecting_models, planning, awaiting_approval, implementing, verifying, reviewing/,
    );
    assert.equal((await server.currentGoal(SESSION))?.phase, "awaiting_approval");
    await assert.rejects(server.callTool("set_goal_cycle", { phase: "nope" }, { sessionID: SESSION }), /must be one of/);
    await assert.rejects(server.callTool("set_goal_cycle", { objective: 42 }, { sessionID: SESSION }), /"objective" must be a string/);
    await assert.rejects(
      server.callTool("set_goal_cycle", { implementers: "not-an-array" }, { sessionID: SESSION }),
      /"implementers" must be an array of strings/,
    );
  });

  it("set_goal_cycle moving back to a pre-approval phase clears approval until re-approved", async () => {
    const server = await boot();
    await startAndApprove(server);
    const approved = await server.currentGoal(SESSION);
    assert.equal(approved?.phase, "implementing");
    assert.equal(approved?.plan.approved, true);
    assert.equal(approved?.plan.approvedAt !== null, true);

    const reset = await server.callTool("set_goal_cycle", { phase: "planning" }, { sessionID: SESSION });
    assert.match(String(reset.content), /Goal cycle state updated/);
    let goal = await server.currentGoal(SESSION);
    assert.equal(goal?.phase, "planning");
    assert.equal(goal?.plan.approved, false);
    assert.equal(goal?.plan.approvedAt, null);
    assert.deepEqual(goal?.plan.criteria, ["All tests pass", "Typecheck passes"]);
    assert.deepEqual(goal?.plan.verificationCommands, ["npm test"]);
    assert.equal(goal?.plan.summary, "Plan summary");
    assert.match(goal?.history.at(-1)?.detail ?? "", /phase set to planning/);
    assert.match(goal?.history.at(-1)?.detail ?? "", /plan approval reset/);
    assert.match(server.instructionsText(SESSION) ?? "", /Plan approved: no/);

    await assert.rejects(
      server.callTool("set_goal_cycle", { phase: "implementing" }, { sessionID: SESSION }),
      /Cannot move to phase "implementing" before the plan is approved/,
    );
    assert.equal((await server.currentGoal(SESSION))?.phase, "planning");

    await approvePlan(server);
    goal = await server.currentGoal(SESSION);
    assert.equal(goal?.phase, "implementing");
    assert.equal(goal?.plan.approved, true);

    const allowed = await server.callTool("set_goal_cycle", { phase: "implementing" }, { sessionID: SESSION });
    assert.match(String(allowed.content), /Goal cycle state updated/);
    assert.equal((await server.currentGoal(SESSION))?.phase, "implementing");
  });

  it("update_goal_cycle_status phase moves back to pre-approval clear plan approval", async () => {
    const server = await boot();
    await startAndApprove(server);
    await server.callTool("update_goal_cycle_status", { phase: "verifying" }, { sessionID: SESSION });
    let goal = await server.currentGoal(SESSION);
    assert.equal(goal?.phase, "verifying");
    assert.equal(goal?.plan.approved, true);

    const reset = await server.callTool(
      "update_goal_cycle_status",
      { phase: "awaiting_approval" },
      { sessionID: SESSION },
    );
    assert.match(String(reset.content), /Phase set to awaiting_approval/);
    goal = await server.currentGoal(SESSION);
    assert.equal(goal?.phase, "awaiting_approval");
    assert.equal(goal?.plan.approved, false);
    assert.equal(goal?.plan.approvedAt, null);
    assert.deepEqual(goal?.plan.criteria, ["All tests pass", "Typecheck passes"]);
    assert.deepEqual(goal?.plan.verificationCommands, ["npm test"]);
    assert.equal(goal?.plan.summary, "Plan summary");
    assert.match(server.instructionsText(SESSION) ?? "", /Plan approved: no/);

    await assert.rejects(
      server.callTool("update_goal_cycle_status", { phase: "reviewing" }, { sessionID: SESSION }),
      /Cannot move to phase "reviewing" before the plan is approved/,
    );
    assert.equal((await server.currentGoal(SESSION))?.phase, "awaiting_approval");

    // Combined pause + pre-approval phase from an approved implementation phase also resets approval.
    const combinedServer = await boot();
    await startAndApprove(combinedServer);
    const combined = await combinedServer.callTool(
      "update_goal_cycle_status",
      { action: "pause", phase: "planning" },
      { sessionID: SESSION },
    );
    assert.match(String(combined.content), /Goal paused/);
    assert.match(String(combined.content), /Phase set to planning/);
    const combinedGoal = await combinedServer.currentGoal(SESSION);
    assert.equal(combinedGoal?.status, "paused");
    assert.equal(combinedGoal?.phase, "planning");
    assert.equal(combinedGoal?.plan.approved, false);
    assert.equal(combinedGoal?.plan.approvedAt, null);
    assert.deepEqual(combinedGoal?.plan.criteria, ["All tests pass", "Typecheck passes"]);
    assert.equal(combinedGoal?.plan.summary, "Plan summary");

    // Resuming the paused goal keeps it in planning without approval.
    const resumed = await combinedServer.callTool(
      "update_goal_cycle_status",
      { action: "resume" },
      { sessionID: SESSION },
    );
    assert.match(String(resumed.content), /Goal resumed/);
    assert.equal((await combinedServer.currentGoal(SESSION))?.phase, "planning");
    assert.equal((await combinedServer.currentGoal(SESSION))?.plan.approved, false);
  });

  it("normalizes legacy pre-approval approval so status updates and completion reject atomically", async () => {
    const server = await boot();
    await startAndApprove(server);
    await server.callTool(
      "record_goal_cycle",
      { summary: "Done", checksPassed: true, materialIssues: 0 },
      { sessionID: SESSION },
    );
    const recorded = await server.currentGoal(SESSION);
    assert.ok(recorded);
    await saveGoal(server.mock.storage, {
      ...recorded,
      phase: "awaiting_approval",
      plan: { ...recorded.plan, approved: true, approvedAt: 2_000 },
    });

    const before = await server.currentGoal(SESSION);
    assert.ok(before);
    assert.equal(before.phase, "awaiting_approval");
    assert.equal(before.plan.approved, false);
    assert.equal(before.plan.approvedAt, null);
    assert.deepEqual(before.plan.criteria, ["All tests pass", "Typecheck passes"]);
    assert.deepEqual(before.plan.verificationCommands, ["npm test"]);
    assert.equal(before.plan.summary, "Plan summary");
    assert.equal(before.history.at(-1)?.type, "plan_approval_reset");

    const emitsBefore = server.mock.rpcEmits.length;
    const instructionsBefore = server.mock.instructionCalls.length;
    await assert.rejects(
      server.callTool("update_goal_cycle_status", { phase: "implementing" }, { sessionID: SESSION }),
      (error: unknown) =>
        error instanceof GoalCycleError &&
        error.code === "invalid" &&
        /Cannot move to phase "implementing" before the plan is approved/.test(error.message),
    );
    assert.deepEqual(await server.currentGoal(SESSION), before);
    assert.equal(server.mock.rpcEmits.length, emitsBefore);
    assert.equal(server.mock.instructionCalls.length, instructionsBefore);

    await assert.rejects(
      server.callTool("complete_goal_cycle", { status: "complete", evidence: "verified" }, { sessionID: SESSION }),
      (error: unknown) =>
        error instanceof GoalCycleError &&
        error.code === "gate_failed" &&
        /The plan has not been approved/.test(error.message),
    );
    assert.deepEqual(await server.currentGoal(SESSION), before);
  });

  it("set_goal_cycle rejects enabling skipReview after a recorded cycle", async () => {
    const server = await boot();
    await startGoal(server, "Ship feature X");
    await server.callTool("set_goal_cycle", { phase: "planning" }, { sessionID: SESSION });
    await server.callTool("set_goal_cycle", { phase: "awaiting_approval" }, { sessionID: SESSION });
    await approvePlan(server);
    await server.callTool(
      "record_goal_cycle",
      { summary: "Cycle one", checksPassed: true, materialIssues: 1 },
      { sessionID: SESSION },
    );
    const before = await server.currentGoal(SESSION);
    assert.ok(before);

    await assert.rejects(
      server.callTool("set_goal_cycle", { skipReview: true }, { sessionID: SESSION }),
      /skipReview cannot be enabled after implementation cycles were recorded/,
    );
    const after = await server.currentGoal(SESSION);
    assert.deepEqual(after, before);
    assert.equal(after?.models.skipReview, false);
  });

  it("draft_goal_cycle_plan saves/edits a draft without approving, and approve approves it", async () => {
    const server = await boot();
    await startGoal(server, "Draft plan goal");
    await server.callTool("set_goal_cycle", { phase: "planning" }, { sessionID: SESSION });

    const draft = await server.callTool(
      "draft_goal_cycle_plan",
      { criteria: ["tests pass"], verificationCommands: ["npm test"], summary: "Plan v1" },
      { sessionID: SESSION },
    );
    assert.match(String(draft.content), /Draft plan saved \(1 acceptance criteria, 1 verification commands\)/);
    assert.match(String(draft.content), /NOT approved yet/);
    let goal = await server.currentGoal(SESSION);
    assert.equal(goal?.phase, "awaiting_approval");
    assert.equal(goal?.plan.approved, false);
    assert.deepEqual(goal?.plan.criteria, ["tests pass"]);
    assert.deepEqual(goal?.plan.verificationCommands, ["npm test"]);
    assert.equal(goal?.plan.summary, "Plan v1");
    assert.equal(goal?.history.at(-1)?.type, "plan_drafted");

    // Edits can update criteria/summary while preserving omitted verification commands.
    const revised = await server.callTool(
      "draft_goal_cycle_plan",
      { criteria: ["tests pass", "typecheck passes"], summary: "Plan v2" },
      { sessionID: SESSION },
    );
    assert.match(String(revised.content), /2 acceptance criteria/);
    goal = await server.currentGoal(SESSION);
    assert.equal(goal?.phase, "awaiting_approval");
    assert.equal(goal?.plan.approved, false);
    assert.deepEqual(goal?.plan.criteria, ["tests pass", "typecheck passes"]);
    assert.deepEqual(goal?.plan.verificationCommands, ["npm test"]);
    assert.equal(goal?.plan.summary, "Plan v2");

    await assert.rejects(
      server.callTool("record_goal_cycle", { summary: "premature", checksPassed: true }, { sessionID: SESSION }),
      /Plan is not approved yet/,
    );
    const approved = await server.callTool(
      "approve_goal_cycle_plan",
      { criteria: ["tests pass", "typecheck passes"], verificationCommands: ["npm test"], summary: "Plan v3" },
      { sessionID: SESSION },
    );
    assert.match(String(approved.content), /Plan approved and recorded/);
    assert.equal((await server.currentGoal(SESSION))?.phase, "implementing");
    assert.equal((await server.currentGoal(SESSION))?.plan.approved, true);
  });

  it("approve_goal_cycle_plan records the plan and moves to implementing", async () => {
    const server = await boot();
    await server.callTool("set_goal_cycle", { objective: "Goal", phase: "planning" }, { sessionID: SESSION });
    await assert.rejects(
      server.callTool("approve_goal_cycle_plan", {}, { sessionID: SESSION }),
      /requires a criteria array/,
    );
    await assert.rejects(
      server.callTool("approve_goal_cycle_plan", { criteria: [] }, { sessionID: SESSION }),
      /at least one concrete, testable acceptance criterion/,
    );
    const result = await server.callTool(
      "approve_goal_cycle_plan",
      { criteria: ["tests pass"], verificationCommands: ["npm test"], summary: "Short plan" },
      { sessionID: SESSION },
    );
    assert.match(String(result.content), /Plan approved and recorded/);
    const goal = await server.currentGoal(SESSION);
    assert.equal(goal?.phase, "implementing");
    assert.equal(goal?.plan.approved, true);
    assert.deepEqual(goal?.plan.criteria, ["tests pass"]);
    const instructions = server.instructionsText(SESSION) ?? "";
    assert.match(instructions, /1\. tests pass/);
    assert.match(instructions, /- npm test/);
    assert.match(instructions, /Plan approved: yes/);
  });

  it("record_goal_cycle records cycles, implementer sessions, and enforces the stuck-loop pause", async () => {
    const server = await boot();
    await startAndApprove(server);
    const first = await server.callTool(
      "record_goal_cycle",
      {
        summary: "Implemented the feature and tests",
        checksPassed: true,
        verificationSummary: "npm test: 12 passed",
        materialIssues: 0,
        implementerSessions: { "claude-sonnet": "ses_impl_1" },
      },
      { sessionID: SESSION },
    );
    assert.match(String(first.content), /Recorded cycle 1: checks passed/);
    assert.match(String(first.content), /All exit-gate conditions look satisfied/);
    let goal = await server.currentGoal(SESSION);
    assert.equal(goal?.cycle, 1);
    assert.equal(goal?.implementerSessions["claude-sonnet"], "ses_impl_1");
    const instructions = server.instructionsText(SESSION) ?? "";
    assert.match(instructions, /Implementer sessions: claude-sonnet=ses_impl_1/);
    assert.match(instructions, /Latest cycle \(#1\): checksPassed=true, materialIssues=0/);
    assert.match(instructions, /Implemented the feature and tests/);

    // New goal without approval -> tool rejects.
    const fresh = await boot();
    await fresh.callTool("set_goal_cycle", { objective: "Fresh", phase: "planning" }, { sessionID: SESSION });
    await assert.rejects(
      fresh.callTool("record_goal_cycle", { summary: "x", checksPassed: true }, { sessionID: SESSION }),
      /Plan is not approved yet/,
    );
    await assert.rejects(
      fresh.callTool("record_goal_cycle", {}, { sessionID: SESSION }),
      /"summary" is required/,
    );
    await fresh.callTool("approve_goal_cycle_plan", { criteria: ["done"] }, { sessionID: SESSION });
    await assert.rejects(
      fresh.callTool("record_goal_cycle", { summary: "x", checksPassed: "yes" }, { sessionID: SESSION }),
      /"checksPassed" must be a boolean/,
    );
    await assert.rejects(
      fresh.callTool("record_goal_cycle", { summary: "x", checksPassed: true, materialIssues: -3 }, { sessionID: SESSION }),
      /materialIssues must be a non-negative integer/,
    );
    await assert.rejects(
      fresh.callTool("record_goal_cycle", { summary: "x", checksPassed: true, blockers: "nope" }, { sessionID: SESSION }),
      /"blockers" must be an array of strings/,
    );
    assert.equal((await fresh.currentGoal(SESSION))?.cycle, 0);
  });

  it("pauses on a stuck loop across two cycles with the same blocker", async () => {
    const server = await boot();
    await startAndApprove(server);
    const first = await server.callTool(
      "record_goal_cycle",
      { summary: "Attempt one", checksPassed: false, blockers: ["TypeError in parser"] },
      { sessionID: SESSION },
    );
    assert.doesNotMatch(String(first.content), /Stuck loop detected/);
    assert.equal((await server.currentGoal(SESSION))?.status, "active");

    const second = await server.callTool(
      "record_goal_cycle",
      { summary: "Attempt two", checksPassed: false, blockers: ["typeerror in PARSER!!"] },
      { sessionID: SESSION },
    );
    assert.match(String(second.content), /Stuck loop detected/);
    assert.match(String(second.content), /Ask the user how to proceed/);
    const goal = await server.currentGoal(SESSION);
    assert.equal(goal?.status, "paused");
    assert.equal(goal?.stopReason, "stuck_loop");
    assert.equal(goal?.stuckDetected, true);
    assert.match(server.instructionsText(SESSION) ?? "", /Status: paused \| Phase: implementing/);
    assert.match(server.instructionsText(SESSION) ?? "", /Stop reason: stuck_loop/);
    assert.equal(second.metadata?.stuck, true);
  });

  it("update_goal_cycle_status pauses with awaiting_user, updates phases, and validates input", async () => {
    const server = await boot();
    await startAndApprove(server);
    await assert.rejects(server.callTool("update_goal_cycle_status", {}, { sessionID: SESSION }), /requires an "action"/);
    await assert.rejects(
      server.callTool("update_goal_cycle_status", { action: "explode" }, { sessionID: SESSION }),
      /"action" must be one of pause, resume/,
    );

    const paused = await server.callTool(
      "update_goal_cycle_status",
      { action: "pause", reason: "blocked on API key" },
      { sessionID: SESSION, agent: "build" },
    );
    assert.match(String(paused.content), /Goal paused \(reason: blocked on API key\)/);
    assert.equal((await server.currentGoal(SESSION))?.stopReason, "blocked on API key");

    const resumed = await server.callTool(
      "update_goal_cycle_status",
      { action: "resume" },
      { sessionID: SESSION, agent: "build" },
    );
    assert.match(String(resumed.content), /Goal resumed/);
    assert.equal((await server.currentGoal(SESSION))?.status, "active");

    const phase = await server.callTool(
      "update_goal_cycle_status",
      { phase: "reviewing" },
      { sessionID: SESSION, agent: "build" },
    );
    assert.match(String(phase.content), /Phase set to reviewing/);
    assert.equal((await server.currentGoal(SESSION))?.phase, "reviewing");
  });

  it("update_goal_cycle_status rejects invalid combined action+phase atomically", async () => {
    // resume + implementation phase without an approved plan
    const server = await boot();
    await startGoal(server, "Atomic rejection goal");
    await server.callTool("set_goal_cycle", { phase: "awaiting_approval" }, { sessionID: SESSION });
    await server.callTool("update_goal_cycle_status", { action: "pause" }, { sessionID: SESSION });
    const paused = await server.currentGoal(SESSION);
    assert.ok(paused);
    assert.equal(paused.status, "paused");
    assert.equal(paused.plan.approved, false);
    const emitsBefore = server.mock.rpcEmits.length;
    const instructionsBefore = server.mock.instructionCalls.length;
    await assert.rejects(
      server.callTool(
        "update_goal_cycle_status",
        { action: "resume", phase: "implementing" },
        { sessionID: SESSION },
      ),
      (error: unknown) =>
        error instanceof GoalCycleError &&
        error.code === "invalid" &&
        /Cannot move to phase "implementing" before the plan is approved/.test(error.message),
    );
    assert.deepEqual(await server.currentGoal(SESSION), paused);
    assert.equal(server.mock.rpcEmits.length, emitsBefore);
    assert.equal(server.mock.instructionCalls.length, instructionsBefore);

    // pause + implementation phase on an active goal without an approved plan
    const activeServer = await boot();
    await startGoal(activeServer, "Active atomic rejection goal");
    await activeServer.callTool("set_goal_cycle", { phase: "planning" }, { sessionID: SESSION });
    const activeBefore = await activeServer.currentGoal(SESSION);
    const activeEmitsBefore = activeServer.mock.rpcEmits.length;
    await assert.rejects(
      activeServer.callTool(
        "update_goal_cycle_status",
        { action: "pause", phase: "implementing" },
        { sessionID: SESSION },
      ),
      (error: unknown) => error instanceof GoalCycleError && error.code === "invalid",
    );
    assert.deepEqual(await activeServer.currentGoal(SESSION), activeBefore);
    assert.equal(activeServer.mock.rpcEmits.length, activeEmitsBefore);
  });

  it("update_goal_cycle_status applies valid combined action+phase atomically with one RPC event", async () => {
    const server = await boot();
    await startAndApprove(server);
    await server.callTool("update_goal_cycle_status", { action: "pause" }, { sessionID: SESSION });
    const emitsBefore = server.mock.rpcEmits.length;
    const instructionsBefore = server.mock.instructionCalls.length;
    const resumed = await server.callTool(
      "update_goal_cycle_status",
      { action: "resume", phase: "reviewing" },
      { sessionID: SESSION },
    );
    assert.match(String(resumed.content), /Goal resumed/);
    assert.match(String(resumed.content), /Phase set to reviewing/);
    assert.equal(resumed.metadata?.status, "active");
    assert.equal(resumed.metadata?.phase, "reviewing");
    const goal = await server.currentGoal(SESSION);
    assert.equal(goal?.status, "active");
    assert.equal(goal?.phase, "reviewing");
    assert.equal(server.mock.rpcEmits.length, emitsBefore + 1);
    assert.equal(server.mock.rpcEmits.at(-1)?.name, "updated");
    assert.equal(server.mock.rpcEmits.at(-1)?.data.goal.status, "active");
    assert.equal(server.mock.rpcEmits.at(-1)?.data.goal.phase, "reviewing");
    assert.equal(server.mock.instructionCalls.length, instructionsBefore + 1);
    assert.match(server.instructionsText(SESSION) ?? "", /Status: active \| Phase: reviewing/);

    // Pause + pre-approval phase change is valid without an approved plan.
    const pre = await boot();
    await startGoal(pre, "Pre-approval combined goal");
    await pre.callTool("set_goal_cycle", { phase: "planning" }, { sessionID: SESSION });
    const preEmits = pre.mock.rpcEmits.length;
    const paused = await pre.callTool(
      "update_goal_cycle_status",
      { action: "pause", phase: "awaiting_approval" },
      { sessionID: SESSION },
    );
    assert.match(String(paused.content), /Goal paused/);
    assert.match(String(paused.content), /Phase set to awaiting_approval/);
    const preGoal = await pre.currentGoal(SESSION);
    assert.equal(preGoal?.status, "paused");
    assert.equal(preGoal?.phase, "awaiting_approval");
    assert.equal(pre.mock.rpcEmits.length, preEmits + 1);

    // Resuming a paused unapproved goal with a pre-approval phase update is also valid.
    const resumedPre = await pre.callTool(
      "update_goal_cycle_status",
      { action: "resume", phase: "planning" },
      { sessionID: SESSION },
    );
    assert.match(String(resumedPre.content), /Goal resumed/);
    const resumedPreGoal = await pre.currentGoal(SESSION);
    assert.equal(resumedPreGoal?.status, "active");
    assert.equal(resumedPreGoal?.phase, "planning");
  });

  it("update_goal_cycle_status rejects missing and closed goals without side effects", async () => {
    const noGoal = await boot();
    const emitsBefore = noGoal.mock.rpcEmits.length;
    const instructionsBefore = noGoal.mock.instructionCalls.length;
    await assert.rejects(
      noGoal.callTool("update_goal_cycle_status", { action: "resume" }, { sessionID: SESSION }),
      (error: unknown) =>
        error instanceof GoalCycleError &&
        error.code === "not_found" &&
        error.message === "No goal cycle exists for this session.",
    );
    await assert.rejects(
      noGoal.callTool("update_goal_cycle_status", { phase: "planning" }, { sessionID: SESSION }),
      (error: unknown) =>
        error instanceof GoalCycleError &&
        error.code === "not_found" &&
        /Start one with \/goal-cycle <objective>/.test(error.message),
    );
    assert.equal(await noGoal.currentGoal(SESSION), null);
    assert.equal(noGoal.mock.rpcEmits.length, emitsBefore);
    assert.equal(noGoal.mock.instructionCalls.length, instructionsBefore);

    const server = await boot();
    await startAndApprove(server);
    await server.callTool(
      "record_goal_cycle",
      { summary: "Done", checksPassed: true, materialIssues: 0 },
      { sessionID: SESSION },
    );
    await server.callTool("complete_goal_cycle", { status: "complete", evidence: "verified" }, { sessionID: SESSION });
    const closed = await server.currentGoal(SESSION);
    assert.equal(closed?.status, "complete");
    const closedEmits = server.mock.rpcEmits.length;
    const closedInstructions = server.mock.instructionCalls.length;
    await assert.rejects(
      server.callTool("update_goal_cycle_status", { action: "resume" }, { sessionID: SESSION }),
      (error: unknown) => error instanceof GoalCycleError && error.code === "closed",
    );
    await assert.rejects(
      server.callTool(
        "update_goal_cycle_status",
        { action: "resume", phase: "reviewing" },
        { sessionID: SESSION },
      ),
      (error: unknown) => error instanceof GoalCycleError && error.code === "closed",
    );
    await assert.rejects(
      server.callTool(
        "update_goal_cycle_status",
        { action: "pause", phase: "planning" },
        { sessionID: SESSION },
      ),
      (error: unknown) => error instanceof GoalCycleError && error.code === "closed",
    );
    assert.deepEqual(await server.currentGoal(SESSION), closed);
    assert.equal(server.mock.rpcEmits.length, closedEmits);
    assert.equal(server.mock.instructionCalls.length, closedInstructions);
  });

  it("rejected update_goal_cycle_status leaves a pending continuation timer intact", async () => {
    const server = await boot({ min_continue_interval_seconds: 0.3 });
    await startAndApprove(server);
    await server.emitIdle(SESSION);
    const goal = await server.currentGoal(SESSION);
    assert.ok(goal);
    assert.equal(server.mock.synthetics.length, 0);

    // Make the stored plan unapproved so resume+implementing is rejected.
    const unapproved = { ...goal, plan: { ...goal.plan, approved: false } };
    await saveGoal(server.mock.storage, unapproved);
    const emitsBefore = server.mock.rpcEmits.length;
    await assert.rejects(
      server.callTool(
        "update_goal_cycle_status",
        { action: "resume", phase: "implementing" },
        { sessionID: SESSION },
      ),
      (error: unknown) => error instanceof GoalCycleError && error.code === "invalid",
    );
    assert.deepEqual(await server.currentGoal(SESSION), unapproved);
    assert.equal(server.mock.rpcEmits.length, emitsBefore);

    // Restore the approved state before the timer fires; only an uncancelled timer delivers a continuation.
    await saveGoal(server.mock.storage, goal);
    await wait(420);
    assert.equal(server.mock.synthetics.length, 1);
  });

  it("complete_goal_cycle enforces every exit-gate condition and reports all failures", async () => {
    const server = await boot();
    await startGoal(server, "Goal");
    await assert.rejects(
      server.callTool("complete_goal_cycle", { status: "complete", evidence: "" }, { sessionID: SESSION }),
      (error: unknown) => {
        assert.ok(error instanceof GoalCycleError);
        assert.equal(error.code, "gate_failed");
        assert.match(error.message, /1\. The plan has not been approved/);
        assert.match(error.message, /2\. No implementation cycle has been recorded/);
        assert.match(error.message, /3\. Completion evidence is required/);
        return true;
      },
    );

    await approvePlan(server);
    await server.callTool(
      "record_goal_cycle",
      { summary: "Cycle with failing checks", checksPassed: false, verificationSummary: "npm test failed" },
      { sessionID: SESSION },
    );
    await assert.rejects(
      server.callTool("complete_goal_cycle", { status: "complete", evidence: "" }, { sessionID: SESSION }),
      (error: unknown) => {
        assert.ok(error instanceof GoalCycleError);
        assert.match(error.message, /verification checks did not pass/);
        assert.match(error.message, /Completion evidence is required/);
        return true;
      },
    );

    await server.callTool(
      "record_goal_cycle",
      { summary: "Cycle with review issues", checksPassed: true, materialIssues: 2 },
      { sessionID: SESSION },
    );
    await assert.rejects(
      server.callTool("complete_goal_cycle", { status: "complete", evidence: "done" }, { sessionID: SESSION }),
      /has 2 unresolved material review issue\(s\)/,
    );

    await server.callTool(
      "record_goal_cycle",
      { summary: "Clean cycle", checksPassed: true, materialIssues: 0 },
      { sessionID: SESSION },
    );
    const completed = await server.callTool(
      "complete_goal_cycle",
      { status: "complete", evidence: "All tests pass; reviewers clean; criteria verified." },
      { sessionID: SESSION },
    );
    assert.match(String(completed.content), /Goal cycle completed and closed/);
    const goal = await server.currentGoal(SESSION);
    assert.equal(goal?.status, "complete");
    assert.equal(goal?.phase, "complete");
    assert.equal(goal?.completionEvidence, "All tests pass; reviewers clean; criteria verified.");
    assert.equal(server.instructionsText(SESSION), undefined);
    assert.equal(server.mock.instructionCalls.at(-1)?.op, "remove");

    await assert.rejects(
      server.callTool("complete_goal_cycle", { status: "complete", evidence: "again" }, { sessionID: SESSION }),
      /already complete/,
    );
    await assert.rejects(
      server.callTool("complete_goal_cycle", { status: "unmet", blocker: " " }, { sessionID: SESSION }),
      /already complete/,
    );
    await assert.rejects(
      server.callTool("complete_goal_cycle", { status: "done" }, { sessionID: SESSION }),
      /"status" must be one of complete, unmet/,
    );
  });

  it("complete_goal_cycle with unmet requires a blocker and closes the goal", async () => {
    const server = await boot();
    await startAndApprove(server);
    await assert.rejects(
      server.callTool("complete_goal_cycle", { status: "unmet" }, { sessionID: SESSION }),
      /requires a non-empty blocker/,
    );
    const result = await server.callTool(
      "complete_goal_cycle",
      { status: "unmet", blocker: "Third-party API is down" },
      { sessionID: SESSION },
    );
    assert.match(String(result.content), /closed as unmet/);
    const goal = await server.currentGoal(SESSION);
    assert.equal(goal?.status, "unmet");
    assert.equal(goal?.phase, "unmet");
    assert.equal(goal?.blocker, "Third-party API is down");
    assert.equal(goal?.stopReason, "unmet");
    assert.equal(server.instructionsText(SESSION), undefined);
  });

  it("stop_goal_cycle and clear_goal_cycle close and archive the goal", async () => {
    const server = await boot();
    await startGoal(server, "Goal");
    const stopped = await server.callTool("stop_goal_cycle", { reason: "no longer needed" }, { sessionID: SESSION });
    assert.match(String(stopped.content), /Goal cycle stopped \(cancelled, reason: no longer needed\)/);
    assert.equal((await server.currentGoal(SESSION))?.status, "cancelled");
    const stoppedAgain = await server.callTool("stop_goal_cycle", {}, { sessionID: SESSION });
    assert.match(String(stoppedAgain.content), /already cancelled/);

    const cleared = await server.callTool("clear_goal_cycle", {}, { sessionID: SESSION });
    assert.match(String(cleared.content), /archived and cleared/);
    assert.equal(await server.currentGoal(SESSION), null);
    assert.equal((await loadArchive(server.mock.storage, SESSION)).length, 1);
    const clearedAgain = await server.callTool("clear_goal_cycle", {}, { sessionID: SESSION });
    assert.match(String(clearedAgain.content), /nothing to clear/);

    // Clearing an active (open) goal archives it as cancelled/closed with a cleared event.
    await startGoal(server, "Active goal to clear");
    const clearedActive = await server.callTool("clear_goal_cycle", {}, { sessionID: SESSION });
    assert.match(String(clearedActive.content), /archived and cleared/);
    assert.equal(await server.currentGoal(SESSION), null);
    const archive = await loadArchive(server.mock.storage, SESSION);
    assert.equal(archive.length, 2);
    assert.equal(archive[0]?.reason, "cleared");
    assert.equal(archive[0]?.goal.objective, "Active goal to clear");
    assert.equal(archive[0]?.goal.status, "cancelled");
    assert.equal(archive[0]?.goal.phase, "cancelled");
    assert.equal(archive[0]?.goal.stopReason, "cleared");
    assert.equal(typeof archive[0]?.goal.closedAt, "number");
    assert.equal(archive[0]?.goal.history.at(-1)?.type, "cleared");
  });

  it("get_goal_cycle reflects recorded cycles and plan criteria", async () => {
    const server = await boot();
    await startAndApprove(server);
    await server.callTool(
      "record_goal_cycle",
      { summary: "Implemented X", checksPassed: true, verificationSummary: "npm test passed", materialIssues: 0 },
      { sessionID: SESSION },
    );
    const result = await server.callTool("get_goal_cycle", {}, { sessionID: SESSION });
    const content = String(result.content);
    assert.match(content, /Status: active \| Phase: implementing/);
    assert.match(content, /Cycle: 1 \(max unlimited\)/);
    assert.match(content, /1\. All tests pass/);
    assert.match(content, /- npm test/);
    assert.match(content, /#1 .* checks=passed, review=clean/);
  });
});

// ---------------------------------------------------------------------------
// RPC handlers
// ---------------------------------------------------------------------------

describe("RPC handlers", () => {
  it("serves get/history/pause/resume/stop/clear and emits updated events", async () => {
    const server = await boot();
    const empty = await server.callRpc("get", { sessionID: SESSION });
    assert.deepEqual(empty, { goal: null });

    await startGoal(server, "RPC goal");
    const got = await server.callRpc("get", { sessionID: SESSION });
    assert.equal(got.goal.objective, "RPC goal");

    const history = await server.callRpc("history", { sessionID: SESSION });
    assert.equal(history.current.objective, "RPC goal");
    assert.deepEqual(history.archived, []);

    const paused = await server.callRpc("pause", { sessionID: SESSION });
    assert.equal(paused.goal.status, "paused");
    assert.equal(paused.goal.stopReason, "user_paused");
    assert.equal(server.mock.rpcEmits.at(-1)?.name, "updated");
    assert.equal(server.mock.rpcEmits.at(-1)?.data.goal.status, "paused");

    const pausedMissing = await server.callRpc("pause", { sessionID: "ses_other" });
    assert.deepEqual(pausedMissing, { goal: null });

    server.mock.prompts.length = 0;
    server.mock.synthetics.length = 0;
    const resumed = await server.callRpc("resume", { sessionID: SESSION });
    assert.equal(resumed.goal.status, "active");
    assert.equal(resumed.error, undefined);
    await wait(TICK);
    assert.equal(server.mock.synthetics.length, 0, "no continuation before plan approval");

    await approvePlan(server);
    server.mock.prompts.length = 0;
    server.mock.synthetics.length = 0;
    const resumedApproved = await server.callRpc("resume", { sessionID: SESSION });
    assert.equal(resumedApproved.goal.status, "active");
    await wait(TICK);
    assert.equal(server.mock.synthetics.length, 1);
    assert.match(lastSynthetic(server).text, /Continue the active goal cycle/);

    const withReason = await server.callRpc("pause", { sessionID: SESSION, reason: "awaiting_user" });
    assert.equal(withReason.goal.stopReason, "awaiting_user");

    const stopped = await server.callRpc("stop", { sessionID: SESSION, reason: "user_stopped" });
    assert.equal(stopped.goal.status, "cancelled");
    const resumeClosed = await server.callRpc("resume", { sessionID: SESSION });
    assert.equal(resumeClosed.goal.status, "cancelled");
    assert.match(resumeClosed.error, /cannot be resumed/);

    const cleared = await server.callRpc("clear", { sessionID: SESSION });
    assert.deepEqual(cleared, { cleared: true });
    assert.equal(server.mock.rpcEmits.at(-1)?.data.goal, null);
    const clearedAgain = await server.callRpc("clear", { sessionID: SESSION });
    assert.deepEqual(clearedAgain, { cleared: false });

    const historyAfter = await server.callRpc("history", { sessionID: SESSION });
    assert.equal(historyAfter.current, null);
    assert.equal(historyAfter.archived.length, 1);
    assert.equal(historyAfter.archived[0].goal.objective, "RPC goal");
  });

  it("resume returns the current goal plus an error message when no goal exists", async () => {
    const server = await boot();
    const result = await server.callRpc("resume", { sessionID: "missing" });
    assert.deepEqual(result, { goal: null, error: "No goal cycle exists for this session." });
  });
});

// ---------------------------------------------------------------------------
// Events & auto-continuation
// ---------------------------------------------------------------------------

describe("event loop and auto-continuation", () => {
  it("does not auto-continue before plan approval or while awaiting approval", async () => {
    const server = await boot();
    await startGoal(server, "Goal");
    server.mock.prompts.length = 0;
    await server.emitIdle(SESSION);
    await wait(TICK);
    assert.equal(server.mock.synthetics.length, 0);

    await server.callTool("set_goal_cycle", { phase: "awaiting_approval" }, { sessionID: SESSION });
    await server.emitIdle(SESSION);
    await wait(TICK);
    assert.equal(server.mock.synthetics.length, 0);
    assert.equal((await server.currentGoal(SESSION))?.autoTurns, 0);
  });

  it("auto-continues as a hidden synthetic message after the session goes idle once the plan is approved", async () => {
    const server = await boot();
    await startAndApprove(server);
    // The real runner fires the idle hook before publishing execution.succeeded, while busy is still true.
    await server.emitEvent({ type: "session.execution.started", data: { sessionID: SESSION } });
    await server.emitIdle(SESSION);
    await server.emitEvent({ type: "session.execution.succeeded", data: { sessionID: SESSION } });
    await wait(TICK);

    assert.equal(server.mock.synthetics.length, 1);
    assert.equal(server.mock.prompts.length, 0, "continuations must not queue user prompts into the chat");
    const message = lastSynthetic(server);
    assert.equal(message.sessionID, SESSION);
    assert.equal(message.description, undefined, "continuations stay hidden from the timeline");
    assert.equal(message.metadata?.source, "goal-cycle");
    assert.match(message.text, /\[goal-cycle\] Continue the active goal cycle/);
    assert.match(message.text, /Phase: implementing \| Cycle 0 of unlimited \| Auto-turn 1 of 25/);
    assert.match(message.text, /Acceptance criteria:/);
    assert.match(message.text, /1\. All tests pass/);
    assert.match(message.text, /Verification commands:/);
    assert.match(message.text, /- npm test/);
    assert.match(message.text, /Next step: Implement or fix the confirmed issues/);
    assert.match(message.text, /Call `complete_goal_cycle`/);

    const goal = await server.currentGoal(SESSION);
    assert.equal(goal?.autoTurns, 1);
    assert.ok(goal?.lastContinuationAt);
    assert.match(server.instructionsText(SESSION) ?? "", /Auto-turns: 1\/25/);
    assert.equal(server.mock.rpcEmits.at(-1)?.data.goal.autoTurns, 1);
  });

  it("auto-continues with completion instructions after a clean passing cycle is recorded", async () => {
    const server = await boot();
    await startAndApprove(server);
    await server.callTool(
      "record_goal_cycle",
      {
        summary: "Implemented feature and addressed review",
        checksPassed: true,
        verificationSummary: "npm test and npm run typecheck passed",
        materialIssues: 0,
      },
      { sessionID: SESSION },
    );
    await server.emitIdle(SESSION);
    await wait(TICK);

    assert.equal(server.mock.synthetics.length, 1, "continuation is still sent to instruct completion");
    const message = lastSynthetic(server);
    assert.match(message.text, /The exit gate is met for goal/);
    assert.match(message.text, /Call `complete_goal_cycle` with `status: "complete"` and concrete `evidence`/);
    assert.match(message.text, /verification results, review outcome, and acceptance-criteria coverage/);
    assert.match(message.text, /Latest cycle \(#1\): checksPassed=true, materialIssues=0/);
    assert.doesNotMatch(message.text, /Implement or fix/i);
    assert.doesNotMatch(message.text, /start Cycle 1/i);
    assert.doesNotMatch(message.text, /Launch a fresh/i);
    assert.doesNotMatch(message.text, /keep cycling/i);
    assert.equal((await server.currentGoal(SESSION))?.autoTurns, 1);
  });

  it("keeps gate-unmet continuation guidance when checks fail or review issues remain", async () => {
    const server = await boot();
    await startAndApprove(server);
    await server.callTool(
      "record_goal_cycle",
      { summary: "Tests pass but review found a material issue", checksPassed: true, materialIssues: 1 },
      { sessionID: SESSION },
    );
    await server.emitIdle(SESSION);
    await wait(TICK);

    assert.equal(server.mock.synthetics.length, 1);
    const message = lastSynthetic(server);
    assert.match(message.text, /Continue the active goal cycle/);
    assert.match(message.text, /Next step: Implement or fix the confirmed issues/);
    assert.match(message.text, /keep cycling until the exit gate passes/);
    assert.doesNotMatch(message.text, /The exit gate is met/);
    assert.equal((await server.currentGoal(SESSION))?.autoTurns, 1);
  });

  it("defers completion guidance when checks pass but the latest cycle has open blockers", async () => {
    const server = await boot();
    await startAndApprove(server);
    await server.callTool(
      "record_goal_cycle",
      {
        summary: "Checks and review pass, waiting on credential",
        checksPassed: true,
        materialIssues: 0,
        blockers: ["awaiting external credential"],
      },
      { sessionID: SESSION },
    );
    await server.emitIdle(SESSION);
    await wait(TICK);

    assert.equal(server.mock.synthetics.length, 1);
    const message = lastSynthetic(server);
    assert.match(message.text, /open blockers remain for goal/);
    assert.match(message.text, /Open blockers: awaiting external credential/);
    assert.match(message.text, /Resolve every open blocker and re-verify before completing/);
    assert.match(message.text, /`complete_goal_cycle` with `status: "unmet"` and a `blocker`/);
    assert.doesNotMatch(message.text, /exit gate is already met/i);
    assert.doesNotMatch(message.text, /do not start another pass/i);
    assert.doesNotMatch(message.text, /Implement or fix/i);
    assert.equal((await server.currentGoal(SESSION))?.autoTurns, 1);
  });

  it("waits for a running subagent instead of queueing continuations into the main chat", async () => {
    const server = await boot({ min_continue_interval_seconds: 0 });
    await startAndApprove(server);
    await server.emitIdle(SESSION, [
      {
        kind: "subagent",
        sessionID: SESSION,
        childSessionID: "ses_implementer",
        agent: "implementer",
        description: "Implement the feature",
      },
    ]);
    await wait(TICK);
    assert.equal(server.mock.synthetics.length, 0, "no continuation while a subagent is still running");
    assert.equal((await server.currentGoal(SESSION))?.autoTurns, 0);

    // A descendant-owned shell is listed for information only and does not block this session's continuation.
    await server.emitIdle(SESSION, [
      { kind: "shell", sessionID: "ses_implementer", shellID: "shell_1", command: "npm test" },
    ]);
    await wait(TICK);
    assert.equal(server.mock.synthetics.length, 1, "continuation resumes once owned work is finished");
    assert.equal((await server.currentGoal(SESSION))?.autoTurns, 1);
  });

  it("respects auto_continue=false", async () => {
    const server = await boot({ auto_continue: false });
    await startAndApprove(server);
    await server.emitIdle(SESSION);
    await wait(TICK);
    assert.equal(server.mock.synthetics.length, 0);
    assert.equal((await server.currentGoal(SESSION))?.autoTurns, 0);
  });

  it("does not auto-continue from restricted agents until the session switches to an execution agent", async () => {
    const server = await boot();
    await startAndApprove(server);
    await server.emitEvent({ type: "session.agent.selected", data: { sessionID: SESSION, agent: "plan" } });
    await server.emitIdle(SESSION);
    await wait(TICK);
    assert.equal(server.mock.synthetics.length, 0);

    await server.emitEvent({ type: "session.agent.selected", data: { sessionID: SESSION, agent: "build" } });
    await server.emitIdle(SESSION);
    await wait(TICK);
    assert.equal(server.mock.synthetics.length, 1);
    assert.equal((await server.currentGoal(SESSION))?.autoTurns, 1);
  });

  it("budget-limits at max_auto_turns and sends a wrap-up prompt without looping", async () => {
    const server = await boot({ max_auto_turns: 1 });
    await startAndApprove(server);
    await server.emitIdle(SESSION);
    await wait(TICK);
    assert.equal(server.mock.synthetics.length, 1);
    assert.equal((await server.currentGoal(SESSION))?.autoTurns, 1);

    server.mock.synthetics.length = 0;
    await server.emitIdle(SESSION);
    await wait(TICK);
    const goal = await server.currentGoal(SESSION);
    assert.equal(goal?.status, "budgetLimited");
    assert.equal(goal?.stopReason, "max_auto_turns");
    assert.equal(goal?.closedAt, null);
    assert.equal(server.mock.synthetics.length, 1);
    assert.equal(lastSynthetic(server).description, "Goal cycle paused: max_auto_turns");
    assert.match(lastSynthetic(server).text, /paused automatically/);
    assert.match(lastSynthetic(server).text, /Reason: max_auto_turns/);
    assert.match(lastSynthetic(server).text, /budget is exhausted/);
    assert.match(server.instructionsText(SESSION) ?? "", /Status: budgetLimited/);
    assert.equal(server.mock.rpcEmits.at(-1)?.data.goal.status, "budgetLimited");

    // A subsequent idle turn must not continue or send another wrap-up.
    server.mock.synthetics.length = 0;
    await server.emitIdle(SESSION);
    await wait(TICK);
    assert.equal(server.mock.synthetics.length, 0);
  });

  it("budget-limits when max_duration_seconds elapsed", async () => {
    const server = await boot({ max_duration_seconds: 1, max_auto_turns: null });
    await startAndApprove(server);
    const goal = await server.currentGoal(SESSION);
    assert.equal(goal?.maxDurationSeconds, 1);
    // Rewind activeSince so the elapsed budget is already exceeded.
    const stored = JSON.parse(JSON.stringify(goal));
    stored.activeSince = Date.now() - 5_000;
    await server.mock.storage.set(`session/${SESSION}/goal`, stored);
    server.mock.synthetics.length = 0;
    await server.emitIdle(SESSION);
    await wait(TICK);
    const after = await server.currentGoal(SESSION);
    assert.equal(after?.status, "budgetLimited");
    assert.equal(after?.stopReason, "max_duration_seconds");
    assert.match(lastSynthetic(server).text, /Reason: max_duration_seconds/);
    assert.match(lastSynthetic(server).text, /budget is exhausted/);
  });

  it("pauses on no progress after max_no_progress_turns finished turns without goal changes", async () => {
    const server = await boot({ max_no_progress_turns: 2 });
    await startAndApprove(server);
    await server.emitIdle(SESSION);
    await wait(TICK);
    assert.equal((await server.currentGoal(SESSION))?.autoTurns, 1);
    assert.equal((await server.currentGoal(SESSION))?.noProgressTurns, 0);

    await server.emitIdle(SESSION);
    await wait(TICK);
    let goal = await server.currentGoal(SESSION);
    assert.equal(goal?.status, "active");
    assert.equal(goal?.noProgressTurns, 1);
    assert.equal(goal?.autoTurns, 2);

    server.mock.synthetics.length = 0;
    await server.emitIdle(SESSION);
    await wait(TICK);
    goal = await server.currentGoal(SESSION);
    assert.equal(goal?.status, "paused");
    assert.equal(goal?.stopReason, "no_progress");
    assert.equal(server.mock.synthetics.length, 1);
    assert.match(lastSynthetic(server).text, /Reason: no_progress/);
    assert.match(lastSynthetic(server).text, /not converging/);
  });

  it("resets no-progress accounting when a goal change happens between continuations", async () => {
    const server = await boot({ max_no_progress_turns: 1 });
    await startAndApprove(server);
    await server.emitIdle(SESSION);
    await wait(TICK);
    assert.equal((await server.currentGoal(SESSION))?.autoTurns, 1);

    // The coordinator recorded progress after the continuation was sent.
    await wait(2);
    await server.callTool(
      "record_goal_cycle",
      { summary: "made progress", checksPassed: false, verificationSummary: "2 failures left" },
      { sessionID: SESSION },
    );
    await server.emitIdle(SESSION);
    await wait(TICK);
    const goal = await server.currentGoal(SESSION);
    assert.equal(goal?.status, "active");
    assert.equal(goal?.noProgressTurns, 0);
    assert.equal(goal?.autoTurns, 2);
  });

  it("pauses after max_prompt_failures when continuation messages cannot be delivered", async () => {
    const server = await boot({ max_prompt_failures: 2 });
    await startAndApprove(server);
    server.mock.syntheticError = new Error("synthetic admission failed");

    await server.emitIdle(SESSION);
    await wait(60);
    const goal = await server.currentGoal(SESSION);
    assert.equal(goal?.status, "paused");
    assert.equal(goal?.stopReason, "continuation_failed");
    assert.equal(goal?.continuationFailures, 2);
    assert.equal(goal?.autoTurns, 0);
    assert.equal(server.mock.synthetics.length, 0);
    assert.match(server.instructionsText(SESSION) ?? "", /Status: paused/);

    // No further retries once paused.
    server.mock.syntheticError = null;
    await wait(TICK);
    assert.equal(server.mock.synthetics.length, 0);
  });

  it("pauses on shutdown interruption and keeps the goal active on supersede", async () => {
    const server = await boot();
    await startAndApprove(server);

    await server.emitEvent({ type: "session.execution.interrupted", data: { sessionID: SESSION, reason: "superseded" } });
    assert.equal((await server.currentGoal(SESSION))?.status, "active");

    await server.emitEvent({ type: "session.execution.interrupted", data: { sessionID: SESSION, reason: "shutdown" } });
    const goal = await server.currentGoal(SESSION);
    assert.equal(goal?.status, "paused");
    assert.equal(goal?.stopReason, "shutdown");
    assert.equal(goal?.phase, "implementing");

    // Paused goals can be resumed after the restart.
    server.mock.prompts.length = 0;
    await server.callCommand("goal-cycle", { sessionID: SESSION, text: "resume" });
    assert.equal((await server.currentGoal(SESSION))?.status, "active");
  });

  it("marks the goal usageLimited on rate/usage limit failures only", async () => {
    const server = await boot();
    await startAndApprove(server);
    await server.emitEvent({
      type: "session.execution.failed",
      data: { sessionID: SESSION, error: { type: "provider_error", message: "internal server error", status: 500 } },
    });
    assert.equal((await server.currentGoal(SESSION))?.status, "active");

    await server.emitEvent({
      type: "session.execution.failed",
      data: { sessionID: SESSION, error: { type: "rate_limit", message: "Rate limit exceeded", status: 429 } },
    });
    const goal = await server.currentGoal(SESSION);
    assert.equal(goal?.status, "usageLimited");
    assert.equal(goal?.stopReason, "usage_limit");
    assert.match(server.instructionsText(SESSION) ?? "", /Status: usageLimited/);
    assert.equal(server.mock.rpcEmits.at(-1)?.data.goal.status, "usageLimited");

    // No auto-continuation while usage limited.
    server.mock.synthetics.length = 0;
    await server.emitIdle(SESSION);
    await wait(TICK);
    assert.equal(server.mock.synthetics.length, 0);
  });

  it("cancels a pending continuation timer when execution starts or a retry is scheduled", async () => {
    const server = await boot({ min_continue_interval_seconds: 0.05 });
    await startAndApprove(server);
    await server.emitIdle(SESSION);
    await server.emitEvent({ type: "session.execution.started", data: { sessionID: SESSION } });
    await wait(90);
    assert.equal(server.mock.synthetics.length, 0);
    assert.equal((await server.currentGoal(SESSION))?.autoTurns, 0);

    await server.emitIdle(SESSION);
    await server.emitEvent({
      type: "session.retry.scheduled",
      data: { sessionID: SESSION, attempt: 1, at: Date.now() + 100 },
    });
    await wait(90);
    assert.equal(server.mock.synthetics.length, 0);
    assert.equal((await server.currentGoal(SESSION))?.autoTurns, 0);
  });

  it("cleans up timers, tracked state, and storage when a session is deleted", async () => {
    const server = await boot({ min_continue_interval_seconds: 0.05 });
    await startAndApprove(server);
    await server.emitIdle(SESSION);
    await server.emitEvent({ type: "session.deleted", data: { sessionID: SESSION } });
    await wait(90);
    assert.equal(server.mock.synthetics.length, 0);
    assert.equal(await loadGoal(server.mock.storage, SESSION), null);
    assert.equal(server.mock.storage.data.size, 0);
    assert.equal(server.mock.rpcEmits.at(-1)?.name, "updated");
    assert.equal(server.mock.rpcEmits.at(-1)?.data.goal, null);
  });

  it("ignores events for sessions without goals and unknown event types", async () => {
    const server = await boot();
    await server.emitEvent({ type: "session.execution.succeeded", data: { sessionID: "ses_unknown" } });
    await server.emitIdle("ses_unknown");
    await server.emitEvent({ type: "session.agent.selected", data: { sessionID: "ses_unknown", agent: "plan" } });
    await server.emitEvent({ type: "session.model.selected", data: { sessionID: "ses_unknown" } });
    await wait(TICK);
    assert.equal(server.mock.prompts.length, 0);
    assert.equal(server.mock.synthetics.length, 0);
    assert.equal(server.mock.rpcEmits.length, 0);
  });

  it("skips a scheduled continuation when the session is busy or a retry is pending", async () => {
    for (const variant of ["busy", "retryPending"] as const) {
      const server = await boot({ min_continue_interval_seconds: 0.05 });
      // Create the goal through tools so no agent is cached for the session yet; the idle hook's
      // resolveAgent() call then performs the session lookup we gate below.
      await server.callTool("set_goal_cycle", { objective: "Goal", phase: "planning" }, { sessionID: SESSION });
      await server.callTool("approve_goal_cycle_plan", { criteria: ["done"] }, { sessionID: SESSION });
      server.mock.synthetics.length = 0;

      // The session lookup emits an execution/retry event and resolves later, so handleSessionIdle re-checks its guard.
      let lookups = 0;
      server.mock.mockSession.get = (input) => {
        lookups += 1;
        server.mock.bus.emit(
          variant === "busy"
            ? { type: "session.execution.started", data: { sessionID: input.sessionID } }
            : {
                type: "session.retry.scheduled",
                data: { sessionID: input.sessionID, attempt: 1, at: Date.now() + 100 },
              },
        );
        return new Promise((resolve) => {
          setTimeout(() => resolve({ id: input.sessionID, agent: "build" }), 10);
        });
      };

      await server.emitIdle(SESSION);
      await wait(120);
      assert.equal(lookups, 1, `${variant}: idle handling should reach resolveAgent exactly once`);
      assert.equal(server.mock.synthetics.length, 0, `${variant}: no continuation may be sent`);
      const goal = await server.currentGoal(SESSION);
      assert.equal(goal?.autoTurns, 0, `${variant}: continuation must not be stamped`);
      assert.equal(goal?.lastContinuationAt, null, `${variant}: continuation must not be stamped`);
    }
  });

  it("re-checks busy state under the lock so idle does not mutate or schedule after an execution starts", async () => {
    const server = await boot({ min_continue_interval_seconds: 0 });
    // Create the goal through tools so no agent is cached and the idle hook performs a session lookup.
    await server.callTool("set_goal_cycle", { objective: "Goal", phase: "planning" }, { sessionID: SESSION });
    await server.callTool("approve_goal_cycle_plan", { criteria: ["done"] }, { sessionID: SESSION });
    server.mock.prompts.length = 0;
    server.mock.synthetics.length = 0;

    let goalWrites = 0;
    const originalSet = server.mock.storage.set.bind(server.mock.storage);
    server.mock.storage.set = async (key, value) => {
      if (key === `session/${SESSION}/goal`) goalWrites += 1;
      return originalSet(key, value);
    };

    // An execution starts while resolveAgent is in flight; idle must observe busy under its lock.
    server.mock.mockSession.get = (input) => {
      server.mock.bus.emit({ type: "session.execution.started", data: { sessionID: input.sessionID } });
      return new Promise((resolve) => {
        setTimeout(() => resolve({ id: input.sessionID, agent: "build" }), 10);
      });
    };

    await server.emitIdle(SESSION);
    await wait(60);
    assert.equal(goalWrites, 0, "idle must not persist progress after an execution starts");
    assert.equal(server.mock.synthetics.length, 0, "idle must not send a continuation into a busy session");
    const goal = await server.currentGoal(SESSION);
    assert.equal(goal?.autoTurns, 0);
    assert.equal(goal?.noProgressTurns, 0);
  });

  it("does not start a second continuation while one is already in flight", async () => {
    const server = await boot();
    await startAndApprove(server);
    const gate = gateSessionSynthetics(server);

    await server.emitIdle(SESSION);
    await wait(15);
    assert.equal(gate.calls.length, 1);
    assert.match(gate.calls[0]?.text ?? "", /Continue the active goal cycle/);
    assert.equal((await server.currentGoal(SESSION))?.autoTurns, 1);

    // A second idle while the first continuation is still in flight must not send another one.
    await server.emitIdle(SESSION);
    await wait(20);
    assert.equal(gate.calls.length, 1);
    assert.equal((await server.currentGoal(SESSION))?.autoTurns, 1);

    gate.pending[0]?.resolve();
    await wait(20);
    assert.equal(gate.calls.length, 1);
    assert.equal((await server.currentGoal(SESSION))?.autoTurns, 1);
  });

  it("pausing or clearing while a continuation is in flight never resurrects the old state (message resolves)", async () => {
    for (const mutation of ["pause", "clear"] as const) {
      const server = await boot();
      await startAndApprove(server);
      // Preset a failure count so the success path has a reset to persist (the path that used to overwrite).
      const stored = JSON.parse(JSON.stringify(await server.currentGoal(SESSION)));
      stored.continuationFailures = 1;
      await server.mock.storage.set(`session/${SESSION}/goal`, stored);

      const gate = gateSessionSynthetics(server);
      await server.emitIdle(SESSION);
      await wait(15);
      assert.equal(gate.calls.length, 1, mutation);
      assert.match(gate.calls[0]?.text ?? "", /Continue the active goal cycle/);

      if (mutation === "pause") {
        await server.callTool("update_goal_cycle_status", { action: "pause" }, { sessionID: SESSION, agent: "build" });
      } else {
        await server.callTool("clear_goal_cycle", {}, { sessionID: SESSION });
      }

      gate.pending[0]?.resolve();
      await wait(20);
      const goal = await server.currentGoal(SESSION);
      if (mutation === "pause") {
        assert.equal(goal?.status, "paused", "in-flight continuation resolution must not resurrect the goal");
        assert.equal(goal?.stopReason, "awaiting_user");
        assert.equal(goal?.continuationFailures, 1, "stale failure reset must not be written back");
        assert.equal(goal?.autoTurns, 1);
      } else {
        assert.equal(goal, null, "in-flight continuation resolution must not resurrect a cleared goal");
      }
    }
  });

  it("stopping or clearing while a continuation is in flight never resurrects the old state (message rejects)", async () => {
    for (const mutation of ["stop", "clear"] as const) {
      const server = await boot();
      await startAndApprove(server);
      const gate = gateSessionSynthetics(server);

      await server.emitIdle(SESSION);
      await wait(15);
      assert.equal(gate.calls.length, 1, mutation);

      if (mutation === "stop") {
        await server.callTool("stop_goal_cycle", {}, { sessionID: SESSION });
      } else {
        await server.callTool("clear_goal_cycle", {}, { sessionID: SESSION });
      }

      gate.pending[0]?.reject(new Error("synthetic admission failed"));
      await wait(30);
      const goal = await server.currentGoal(SESSION);
      if (mutation === "stop") {
        assert.equal(goal?.status, "cancelled", "message rejection must not resurrect the stopped goal");
        assert.equal(goal?.stopReason, "user_stopped");
        assert.equal(goal?.continuationFailures, 0, "stale failure accounting must not be written back");
      } else {
        assert.equal(goal, null, "message rejection must not resurrect a cleared goal");
      }
      assert.equal(gate.calls.length, 1, `${mutation}: rejection must not reschedule a retry`);
      assert.equal((await server.currentGoal(SESSION))?.status ?? null, mutation === "stop" ? "cancelled" : null);
    }
  });

  it("resume and edit commands cancel pending continuation timers", async () => {
    // resume: an immediate continuation reply replaces the pending timer instead of duplicating it.
    const resumed = await boot({ min_continue_interval_seconds: 0.05 });
    await startAndApprove(resumed);
    await resumed.emitIdle(SESSION);
    resumed.mock.prompts.length = 0;
    await resumed.callCommand("goal-cycle", { sessionID: SESSION, text: "resume" });
    await wait(90);
    assert.equal(resumed.mock.prompts.length, 1, "resume must cancel the pending continuation timer");
    assert.match(lastPrompt(resumed).text, /already active/);
    assert.equal(resumed.mock.synthetics.length, 0, "the cancelled timer must not send a continuation");
    assert.equal((await resumed.currentGoal(SESSION))?.autoTurns, 0);

    // edit (unchanged objective keeps the goal continuable, so only cancelTimer prevents a stale continuation).
    const edited = await boot({ min_continue_interval_seconds: 0.05 });
    await startAndApprove(edited);
    await edited.emitIdle(SESSION);
    edited.mock.prompts.length = 0;
    await edited.callCommand("goal-cycle", { sessionID: SESSION, text: "edit Ship feature X" });
    await wait(90);
    assert.equal(edited.mock.prompts.length, 1, "edit must cancel the pending continuation timer");
    assert.match(lastPrompt(edited).text, /objective is unchanged/);
    assert.equal(edited.mock.synthetics.length, 0, "the cancelled timer must not send a continuation");
    assert.equal((await edited.currentGoal(SESSION))?.autoTurns, 0);
  });
});

describe("concurrency serialization", () => {
  /** Block the first `session/<sessionID>/goal` storage write until the returned release is called. */
  function gateNextGoalSet(server: RunningServer, sessionID: string) {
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
      if (!gated && key === `session/${sessionID}/goal`) {
        gated = true;
        enteredResolve();
        await release;
      }
      return originalSet(key, value);
    };
    return {
      entered,
      release: () => releaseResolve(),
    };
  }

  /** Block the next `session/<sessionID>/goal` storage removal until the returned release is called. */
  function gateNextGoalRemove(server: RunningServer, sessionID: string) {
    const originalRemove = server.mock.storage.remove.bind(server.mock.storage);
    let enteredResolve!: () => void;
    let releaseResolve!: () => void;
    const entered = new Promise<void>((resolve) => {
      enteredResolve = resolve;
    });
    const release = new Promise<void>((resolve) => {
      releaseResolve = resolve;
    });
    let gated = false;
    server.mock.storage.remove = async (key) => {
      if (!gated && key === `session/${sessionID}/goal`) {
        gated = true;
        enteredResolve();
        await release;
      }
      return originalRemove(key);
    };
    return {
      entered,
      release: () => releaseResolve(),
    };
  }

  it("serializes concurrent mutations so no update is lost", async () => {
    const server = await boot();
    await startAndApprove(server);
    const barrier = gateNextGoalSet(server, SESSION);

    const recordPromise = server.callTool(
      "record_goal_cycle",
      { summary: "Cycle 1 implemented", checksPassed: true },
      { sessionID: SESSION },
    );
    await barrier.entered;
    const pausePromise = server.callTool(
      "update_goal_cycle_status",
      { action: "pause" },
      { sessionID: SESSION, agent: "build" },
    );
    // Without serialization the pause reads the pre-record state and writes it back while
    // record_goal_cycle's write is delayed, so the recorded cycle would be lost.
    await wait(20);
    barrier.release();
    await Promise.all([recordPromise, pausePromise]);

    const goal = await server.currentGoal(SESSION);
    assert.equal(goal?.cycle, 1, "recorded cycle must not be lost");
    assert.equal(goal?.cycles.length, 1);
    assert.equal(goal?.status, "paused", "concurrent pause must not be lost");
    assert.equal(goal?.stopReason, "awaiting_user");
  });

  it("does not block mutations on another session while one session is blocked", async () => {
    const server = await boot();
    const OTHER = "ses_other";
    await startAndApprove(server, SESSION);
    await startAndApprove(server, OTHER);
    const barrier = gateNextGoalSet(server, SESSION);

    const blocked = server.callTool(
      "record_goal_cycle",
      { summary: "Blocked session cycle", checksPassed: true },
      { sessionID: SESSION },
    );
    await barrier.entered;
    try {
      const other = await withTimeout(
        server.callRpc("pause", { sessionID: OTHER, reason: "other_paused" }),
        500,
        "a different session was blocked by the locked session",
      );
      assert.equal(other.goal?.status, "paused");
      const otherGoal = await server.currentGoal(OTHER);
      assert.equal(otherGoal?.status, "paused");
      assert.equal(otherGoal?.stopReason, "other_paused");
    } finally {
      barrier.release();
      await blocked;
    }
    assert.equal((await server.currentGoal(SESSION))?.cycle, 1);
  });

  it("releases the session lock after a rejected mutation", async () => {
    const server = await boot();
    await startAndApprove(server);
    await assert.rejects(
      server.callTool("complete_goal_cycle", { status: "complete", evidence: "premature" }, { sessionID: SESSION }),
      /exit gate/i,
    );
    const recorded = await withTimeout(
      server.callTool(
        "record_goal_cycle",
        { summary: "After rejected mutation", checksPassed: true },
        { sessionID: SESSION },
      ),
      500,
      "the session lock was not released after a rejected mutation",
    );
    assert.equal(recorded.metadata?.cycle, 1);
    assert.equal((await server.currentGoal(SESSION))?.cycle, 1);
  });

  it("serializes archive mutations with goal mutations (clear does not archive stale state)", async () => {
    const server = await boot();
    await startAndApprove(server);
    const barrier = gateNextGoalSet(server, SESSION);

    const recordPromise = server.callTool(
      "record_goal_cycle",
      { summary: "Archived cycle", checksPassed: true },
      { sessionID: SESSION },
    );
    await barrier.entered;
    const clearPromise = server.callTool("clear_goal_cycle", {}, { sessionID: SESSION });
    await wait(20);
    barrier.release();
    await Promise.all([recordPromise, clearPromise]);

    assert.equal(await server.currentGoal(SESSION), null, "clear must run after the recorded cycle");
    const archived = await loadArchive(server.mock.storage, SESSION);
    assert.equal(archived.length, 1);
    assert.equal(archived[0]?.reason, "cleared");
    assert.equal(archived[0]?.goal.cycle, 1, "archive must contain the recorded cycle, not stale state");
  });

  it("read-only snapshots wait for an in-progress clear and never observe a torn goal/archive pair", async () => {
    const server = await boot();
    await startAndApprove(server);
    const before = await server.currentGoal(SESSION);
    assert.ok(before);
    const beforeHistory = await server.callRpc("history", { sessionID: SESSION });
    assert.equal(beforeHistory.current?.id, before.id);
    assert.deepEqual(beforeHistory.archived, [], "pre-clear snapshot must contain only the current goal");
    const barrier = gateNextGoalRemove(server, SESSION);

    const clearPromise = server.callTool("clear_goal_cycle", {}, { sessionID: SESSION });
    await barrier.entered;

    // At this point clear has written the archive entry but has not removed the current goal yet.
    let historySettled = false;
    let getSettled = false;
    let toolHistorySettled = false;
    let toolGoalSettled = false;
    let commandHistorySettled = false;
    let commandStatusSettled = false;
    const historyPromise = server.callRpc("history", { sessionID: SESSION }).then((result) => {
      historySettled = true;
      return result;
    });
    const getPromise = server.callRpc("get", { sessionID: SESSION }).then((result) => {
      getSettled = true;
      return result;
    });
    const toolHistoryPromise = server
      .callTool("get_goal_cycle_history", {}, { sessionID: SESSION })
      .then((result) => {
        toolHistorySettled = true;
        return result;
      });
    const toolGoalPromise = server.callTool("get_goal_cycle", {}, { sessionID: SESSION }).then((result) => {
      toolGoalSettled = true;
      return result;
    });
    const commandHistoryPromise = server
      .callCommand("goal-cycle", { sessionID: SESSION, text: "history" })
      .then(() => {
        commandHistorySettled = true;
      });
    const commandStatusPromise = server
      .callCommand("goal-cycle", { sessionID: SESSION, text: "status" })
      .then(() => {
        commandStatusSettled = true;
      });

    try {
      await wait(30);
      assert.equal(historySettled, false, "RPC history must wait for the in-progress clear");
      assert.equal(getSettled, false, "RPC get must wait for the in-progress clear");
      assert.equal(toolHistorySettled, false, "get_goal_cycle_history must wait for the in-progress clear");
      assert.equal(toolGoalSettled, false, "get_goal_cycle must wait for the in-progress clear");
      assert.equal(commandHistorySettled, false, "/goal-cycle history must wait for the in-progress clear");
      assert.equal(commandStatusSettled, false, "/goal-cycle status must wait for the in-progress clear");
    } finally {
      barrier.release();
    }
    const [history, get, toolHistory, toolGoal] = await Promise.all([
      historyPromise,
      getPromise,
      toolHistoryPromise,
      toolGoalPromise,
      commandHistoryPromise,
      commandStatusPromise,
      clearPromise,
    ]);

    assert.equal(history.current, null);
    assert.equal(history.archived.length, 1);
    assert.equal(history.archived[0]?.goal.id, before.id);
    assert.ok(
      !(history.current && history.archived.some((entry: { goal: { id: string } }) => entry.goal.id === history.current.id)),
      "history must never contain the same goal as both current and archived",
    );
    assert.equal(get.goal, null);
    assert.equal(toolHistory.metadata?.hasCurrent, false);
    assert.equal(toolHistory.metadata?.archivedCount, 1);
    assert.match(String(toolHistory.content), /Current: \(none\)/);
    assert.match(String(toolHistory.content), /Archived \(1, newest first\)/);
    assert.equal(toolGoal.metadata?.hasGoal, false);
    const historyPrompt = server.mock.prompts.find((prompt) => /Goal cycle history/.test(prompt.text));
    assert.ok(historyPrompt, "expected a /goal-cycle history reply");
    assert.match(historyPrompt.text, /Current: \(none\)/);
    assert.match(historyPrompt.text, /Archived \(1, newest first\)/);
    const statusPrompt = server.mock.prompts.find((prompt) => /No goal cycle is recorded/.test(prompt.text));
    assert.ok(statusPrompt, "expected a /goal-cycle status reply observing the cleared state");
  });

  it("read-only snapshots wait for an in-progress replace and never observe a duplicate goal pair", async () => {
    const server = await boot();
    await startGoal(server, "First goal");
    const first = await server.currentGoal(SESSION);
    assert.ok(first);
    const beforeHistory = await server.callRpc("history", { sessionID: SESSION });
    assert.equal(beforeHistory.current?.id, first.id);
    assert.deepEqual(beforeHistory.archived, [], "pre-replace snapshot must contain only the current goal");
    const barrier = gateNextGoalSet(server, SESSION);

    // replace archives the existing goal first, then writes the new goal (blocked here).
    const replacePromise = server.callCommand("goal-cycle", { sessionID: SESSION, text: "replace Second goal" });
    await barrier.entered;

    let historySettled = false;
    let commandPlanSettled = false;
    const historyPromise = server.callRpc("history", { sessionID: SESSION }).then((result) => {
      historySettled = true;
      return result;
    });
    const commandPlanPromise = server
      .callCommand("goal-cycle", { sessionID: SESSION, text: "plan" })
      .then(() => {
        commandPlanSettled = true;
      });
    try {
      await wait(30);
      assert.equal(historySettled, false, "history must wait for the in-progress replace");
      assert.equal(commandPlanSettled, false, "/goal-cycle plan must wait for the in-progress replace");
    } finally {
      barrier.release();
    }
    const [history] = await Promise.all([historyPromise, commandPlanPromise, replacePromise]);

    assert.equal(history.current?.objective, "Second goal");
    assert.notEqual(history.current.id, first.id);
    assert.equal(history.archived.length, 1);
    assert.equal(history.archived[0]?.goal.id, first.id);
    assert.ok(
      !(history.current && history.archived.some((entry: { goal: { id: string } }) => entry.goal.id === history.current.id)),
      "history must never contain the same goal as both current and archived",
    );
    const planPrompt = server.mock.prompts.find((prompt) => /Goal cycle plan: Second goal/.test(prompt.text));
    assert.ok(planPrompt, "expected a /goal-cycle plan reply observing the replaced goal");
  });

  it("restricted-agent RPC resume waits for an in-progress clear and never returns the stale goal", async () => {
    const server = await boot();
    await server.emitEvent({ type: "session.agent.selected", data: { sessionID: SESSION, agent: "build" } });
    await startAndApprove(server);
    const before = await server.currentGoal(SESSION);
    assert.ok(before);
    const beforeHistory = await server.callRpc("history", { sessionID: SESSION });
    assert.equal(beforeHistory.current?.id, before.id);
    assert.deepEqual(beforeHistory.archived, []);
    await server.emitEvent({ type: "session.agent.selected", data: { sessionID: SESSION, agent: "plan" } });

    const barrier = gateNextGoalRemove(server, SESSION);
    const clearPromise = server.callTool("clear_goal_cycle", {}, { sessionID: SESSION });
    await barrier.entered;

    let resumeSettled = false;
    const resumePromise = server.callRpc("resume", { sessionID: SESSION }).then((result) => {
      resumeSettled = true;
      return result;
    });
    try {
      await wait(30);
      assert.equal(resumeSettled, false, "restricted-agent resume must wait for the in-progress clear");
    } finally {
      barrier.release();
    }
    const [denied] = await Promise.all([resumePromise, clearPromise]);

    assert.equal(denied.goal, null);
    assert.match(denied.error, /restricted "plan" agent/);
  });

  it("does not block read-only snapshots on another session while one session is locked", async () => {
    const server = await boot();
    const OTHER = "ses_other_read";
    await startAndApprove(server, SESSION);
    await startGoal(server, "Other session goal", OTHER);
    const barrier = gateNextGoalSet(server, SESSION);

    const blocked = server.callTool(
      "record_goal_cycle",
      { summary: "Holding session A lock for reads", checksPassed: true },
      { sessionID: SESSION },
    );
    await barrier.entered;
    try {
      const otherHistory = await withTimeout(
        server.callRpc("history", { sessionID: OTHER }),
        500,
        "a history read on another session was blocked by the locked session",
      );
      assert.equal(otherHistory.current?.objective, "Other session goal");
      assert.equal(otherHistory.current?.id.length > 0, true);
      assert.deepEqual(otherHistory.archived, []);

      const otherGet = await withTimeout(
        server.callRpc("get", { sessionID: OTHER }),
        500,
        "a get read on another session was blocked by the locked session",
      );
      assert.equal(otherGet.goal?.objective, "Other session goal");

      const otherToolHistory = await withTimeout(
        server.callTool("get_goal_cycle_history", {}, { sessionID: OTHER }),
        500,
        "a tool history read on another session was blocked by the locked session",
      );
      assert.equal(otherToolHistory.metadata?.hasCurrent, true);
    } finally {
      barrier.release();
      await blocked;
    }
    assert.equal((await server.currentGoal(SESSION))?.cycle, 1);
  });

  it("does not let a blocked event on one session delay events for another session", async () => {
    const server = await boot();
    const OTHER = "ses_other";
    await startAndApprove(server, SESSION);
    await startAndApprove(server, OTHER);
    const barrier = gateNextGoalSet(server, SESSION);

    const blockedMutation = server.callTool(
      "record_goal_cycle",
      { summary: "Holding session A lock", checksPassed: true },
      { sessionID: SESSION },
    );
    await barrier.entered;

    // This event needs session A's lock, which the blocked mutation holds.
    await server.emitEvent({
      type: "session.execution.failed",
      data: { sessionID: SESSION, error: { type: "rate_limit", message: "Rate limit", status: 429 } },
    });
    // Session B's event must still be consumed while session A stays blocked.
    await server.emitEvent({
      type: "session.execution.failed",
      data: { sessionID: OTHER, error: { type: "rate_limit", message: "Rate limit", status: 429 } },
    });

    try {
      const otherGoal = await withTimeout(
        (async () => {
          for (let i = 0; i < 50; i += 1) {
            const goal = await server.currentGoal(OTHER);
            if (goal?.status === "usageLimited") return goal;
            await wait(10);
          }
          return await server.currentGoal(OTHER);
        })(),
        500,
        "event for another session was blocked behind session A",
      );
      assert.equal(otherGoal?.status, "usageLimited");
      assert.equal((await server.currentGoal(SESSION))?.status, "active");
    } finally {
      barrier.release();
      await blockedMutation;
    }

    const sessionAGoal = await withTimeout(
      (async () => {
        for (let i = 0; i < 50; i += 1) {
          const goal = await server.currentGoal(SESSION);
          if (goal?.status === "usageLimited") return goal;
          await wait(10);
        }
        return await server.currentGoal(SESSION);
      })(),
      500,
      "queued session A event did not complete after releasing its lock",
    );
    assert.equal(sessionAGoal?.status, "usageLimited");
    assert.equal(sessionAGoal?.cycle, 1, "blocked mutation and later event must both apply");
  });

  it("preserves per-session event ordering", async () => {
    const server = await boot();
    await startAndApprove(server);

    // shutdown interruption pauses the goal; the later failure event must observe that paused
    // state and not overwrite it with usageLimited.
    await server.emitEvent({
      type: "session.execution.interrupted",
      data: { sessionID: SESSION, reason: "shutdown" },
    });
    await server.emitEvent({
      type: "session.execution.failed",
      data: { sessionID: SESSION, error: { type: "rate_limit", message: "Rate limit", status: 429 } },
    });
    await wait(30);

    const goal = await server.currentGoal(SESSION);
    assert.equal(goal?.status, "paused");
    assert.equal(goal?.stopReason, "shutdown");
  });
});

describe("instructions sync", () => {
  it("keeps ctx.session.instructions.entry in sync across the whole lifecycle", async () => {
    const server = await boot();
    await startGoal(server, "Instruction sync goal");
    assert.match(server.instructionsText(SESSION) ?? "", /Instruction sync goal/);

    await approvePlan(server);
    let text = server.instructionsText(SESSION) ?? "";
    assert.match(text, /Status: active \| Phase: implementing/);
    assert.match(text, /Plan approved: yes/);

    await server.callTool(
      "record_goal_cycle",
      {
        summary: "Implemented sync",
        checksPassed: true,
        verificationSummary: "all green",
        materialIssues: 0,
        implementerSessions: { "impl-a": "ses_a" },
      },
      { sessionID: SESSION },
    );
    text = server.instructionsText(SESSION) ?? "";
    assert.match(text, /Latest cycle \(#1\): checksPassed=true, materialIssues=0, blockers=0; Implemented sync/);
    assert.match(text, /Implementer sessions: impl-a=ses_a/);

    await server.callTool("update_goal_cycle_status", { action: "pause" }, { sessionID: SESSION });
    assert.match(server.instructionsText(SESSION) ?? "", /Status: paused \| Phase: implementing/);

    await server.callTool("update_goal_cycle_status", { action: "resume" }, { sessionID: SESSION });
    assert.match(server.instructionsText(SESSION) ?? "", /Status: active/);

    await server.callTool(
      "complete_goal_cycle",
      { status: "complete", evidence: "verified" },
      { sessionID: SESSION },
    );
    assert.equal(server.instructionsText(SESSION), undefined);
    const calls = server.mock.instructionCalls;
    assert.equal(calls.at(-1)?.op, "remove");
    assert.equal(calls.at(-1)?.key, "goal-cycle");
  });

  it("does not fail state changes when instruction entry APIs throw", async () => {
    const mock = createMockServer();
    const originalPut = mock.ctx.session.instructions.entry.put;
    mock.ctx.session.instructions.entry.put = async () => {
      throw new Error("instruction store unavailable");
    };
    void originalPut;
    const cleanup = await setup(mock.ctx);
    cleanups.push(cleanup);
    const server: RunningServer = {
      mock,
      cleanup,
      emitEvent: async () => undefined,
      emitIdle: async () => undefined,
      callCommand: async (name, input) => {
        const definition = mock.commands.get(name);
        await definition.execute({ sessionID: input.sessionID, prompt: { text: input.text }, delivery: "queue" });
      },
      callTool: async (name, input, callContext = {}) => {
        const tool = mock.tools.get(name);
        return tool.execute(input, {
          sessionID: callContext.sessionID ?? SESSION,
          agent: callContext.agent ?? "build",
          messageID: "m",
          id: "c",
          signal: new AbortController().signal,
          progress: async () => undefined,
          codemode: false,
          tool: { call: async () => ({}) },
        });
      },
      callRpc: async () => undefined,
      currentGoal: (sessionID) => loadGoal(mock.storage, sessionID),
      instructionsText: () => undefined,
    };
    await startGoal(server, "Resilient goal");
    assert.equal((await server.currentGoal(SESSION))?.objective, "Resilient goal");
  });
});
