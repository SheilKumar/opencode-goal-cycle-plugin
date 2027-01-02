import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  accountContinuationProgress,
  approveGoalPlan,
  clearGoalCycle,
  clearSessionStorage,
  coerceGoalState,
  completeGoalCycle,
  createGoalCycleState,
  cycleFingerprint,
  evaluateAutoContinuation,
  evaluateExitGate,
  formatExitGateFailure,
  goalStorageKey,
  archiveStorageKey,
  isExitGateMet,
  isResumableGoal,
  isStuckCycle,
  loadArchive,
  loadGoal,
  loadSessionState,
  MAX_ARCHIVE_ENTRIES,
  MAX_HISTORY_EVENTS,
  pauseGoalCycle,
  recordGoalCycle,
  restoreContinuationStamp,
  resumeGoalCycle,
  saveGoal,
  setGoalCycle,
  stampContinuationSent,
  startGoalCycle,
  stopGoalCycle,
  normalizeBlocker,
  shouldHaveInstructions,
  transitionGoalStatus,
  validateObjective,
  type ContinuationWrapUp,
  type StorageLike,
} from "../src/state.ts";
import { formatContinuationPrompt, formatWrapUpPrompt, type WrapUpKind } from "../src/prompts.ts";
import {
  DEFAULT_GOAL_CYCLE_OPTIONS,
  GoalCycleError,
  parseGoalCycleOptions,
  type GoalCycleOptions,
  type GoalCycleState,
} from "../src/types.ts";
import { MemoryStorage } from "./helpers.ts";

const SESSION = "ses_state_test";

function legacyRawGoal(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "legacy-1",
    sessionID: SESSION,
    objective: "Legacy goal",
    status: "active",
    phase: "planning",
    models: { implementers: ["m1"], reviewers: ["r1"], skipReview: false },
    plan: {
      approved: true,
      approvedAt: 1_234,
      criteria: ["Legacy criterion"],
      verificationCommands: ["npm test"],
      summary: "Legacy plan",
    },
    createdAt: 100,
    updatedAt: 200,
    ...overrides,
  };
}

function options(overrides: Record<string, unknown> = {}): GoalCycleOptions {
  return parseGoalCycleOptions(overrides);
}

async function createApprovedGoal(
  storage: StorageLike,
  opts: Record<string, unknown> = {},
  now = 1_000,
): Promise<{ goal: GoalCycleState; options: GoalCycleOptions }> {
  const parsed = options(opts);
  await startGoalCycle(storage, {
    sessionID: SESSION,
    objective: "Ship feature X",
    id: "goal-1",
    options: parsed,
    now,
  });
  const goal = await approveGoalPlan(storage, {
    sessionID: SESSION,
    criteria: ["All tests pass", "Typecheck passes"],
    verificationCommands: ["npm test", "npm run typecheck"],
    summary: "Implement feature X in two files",
    options: parsed,
    now: now + 1_000,
  });
  return { goal, options: parsed };
}

describe("parseGoalCycleOptions", () => {
  it("applies the documented defaults", () => {
    assert.deepEqual(parseGoalCycleOptions(undefined), DEFAULT_GOAL_CYCLE_OPTIONS);
    assert.equal(DEFAULT_GOAL_CYCLE_OPTIONS.autoContinue, true);
    assert.equal(DEFAULT_GOAL_CYCLE_OPTIONS.maxAutoTurns, 25);
    assert.equal(DEFAULT_GOAL_CYCLE_OPTIONS.maxCycles, null);
    assert.equal(DEFAULT_GOAL_CYCLE_OPTIONS.minContinueIntervalSeconds, 3);
    assert.equal(DEFAULT_GOAL_CYCLE_OPTIONS.maxDurationSeconds, null);
    assert.equal(DEFAULT_GOAL_CYCLE_OPTIONS.maxNoProgressTurns, 2);
    assert.equal(DEFAULT_GOAL_CYCLE_OPTIONS.maxPromptFailures, 3);
    assert.deepEqual(DEFAULT_GOAL_CYCLE_OPTIONS.restrictedAgents, ["plan"]);
    assert.equal(DEFAULT_GOAL_CYCLE_OPTIONS.allowGoalExecutionFromPlan, false);
    assert.equal(DEFAULT_GOAL_CYCLE_OPTIONS.registerCommand, true);
    assert.equal(DEFAULT_GOAL_CYCLE_OPTIONS.commandName, "goal-cycle");
    assert.equal(DEFAULT_GOAL_CYCLE_OPTIONS.mobileGoalCompat, true);
    assert.deepEqual(DEFAULT_GOAL_CYCLE_OPTIONS.defaultImplementers, []);
    assert.deepEqual(DEFAULT_GOAL_CYCLE_OPTIONS.defaultReviewers, []);
    assert.equal(DEFAULT_GOAL_CYCLE_OPTIONS.maxObjectiveChars, 100_000);
  });

  it("parses snake_case ctx.options overrides", () => {
    const parsed = parseGoalCycleOptions({
      auto_continue: false,
      max_auto_turns: 5,
      max_cycles: 0,
      min_continue_interval_seconds: 1.5,
      max_duration_seconds: 600,
      max_no_progress_turns: 4,
      max_prompt_failures: 2,
      restricted_agents: ["plan", " ask ", ""],
      allow_goal_execution_from_plan: true,
      register_command: false,
      command_name: "goal",
      mobile_goal_compat: false,
      default_implementers: ["anthropic/claude-sonnet-5-5"],
      default_reviewers: ["openai/gpt-6"],
      max_objective_chars: 500,
    });
    assert.equal(parsed.autoContinue, false);
    assert.equal(parsed.maxAutoTurns, 5);
    assert.equal(parsed.maxCycles, 0);
    assert.equal(parsed.minContinueIntervalSeconds, 1.5);
    assert.equal(parsed.maxDurationSeconds, 600);
    assert.equal(parsed.maxNoProgressTurns, 4);
    assert.equal(parsed.maxPromptFailures, 2);
    assert.deepEqual(parsed.restrictedAgents, ["plan", "ask"]);
    assert.equal(parsed.allowGoalExecutionFromPlan, true);
    assert.equal(parsed.registerCommand, false);
    assert.equal(parsed.commandName, "goal");
    assert.equal(parsed.mobileGoalCompat, false);
    assert.deepEqual(parsed.defaultImplementers, ["anthropic/claude-sonnet-5-5"]);
    assert.deepEqual(parsed.defaultReviewers, ["openai/gpt-6"]);
    assert.equal(parsed.maxObjectiveChars, 500);
  });

  it("falls back to defaults for invalid values and allows null budgets", () => {
    const parsed = parseGoalCycleOptions({
      auto_continue: "yes",
      max_auto_turns: null,
      max_cycles: null,
      max_duration_seconds: null,
      min_continue_interval_seconds: -5,
      max_no_progress_turns: "many",
      command_name: "bad name!",
      max_objective_chars: 0,
      restricted_agents: "plan",
      mobile_goal_compat: "no",
    });
    assert.equal(parsed.autoContinue, true);
    assert.equal(parsed.maxAutoTurns, null);
    assert.equal(parsed.maxCycles, null);
    assert.equal(parsed.maxDurationSeconds, null);
    assert.equal(parsed.minContinueIntervalSeconds, 3);
    assert.equal(parsed.maxNoProgressTurns, 2);
    assert.equal(parsed.commandName, "goal-cycle");
    assert.equal(parsed.mobileGoalCompat, true);
    assert.equal(parsed.maxObjectiveChars, 100_000);
    assert.deepEqual(parsed.restrictedAgents, ["plan"]);
  });

  it("requires max_no_progress_turns and max_prompt_failures to be at least 1", () => {
    // 0 would disable the no-progress guard / fail on the first prompt error, so it falls back to defaults.
    const zero = parseGoalCycleOptions({ max_no_progress_turns: 0, max_prompt_failures: 0 });
    assert.equal(zero.maxNoProgressTurns, 2);
    assert.equal(zero.maxPromptFailures, 3);

    const negative = parseGoalCycleOptions({ max_no_progress_turns: -3, max_prompt_failures: -1 });
    assert.equal(negative.maxNoProgressTurns, 2);
    assert.equal(negative.maxPromptFailures, 3);

    const fractionalBelowOne = parseGoalCycleOptions({ max_no_progress_turns: 0.5, max_prompt_failures: 0.9 });
    assert.equal(fractionalBelowOne.maxNoProgressTurns, 2);
    assert.equal(fractionalBelowOne.maxPromptFailures, 3);

    const valid = parseGoalCycleOptions({ max_no_progress_turns: 1, max_prompt_failures: 1 });
    assert.equal(valid.maxNoProgressTurns, 1);
    assert.equal(valid.maxPromptFailures, 1);

    const fractional = parseGoalCycleOptions({ max_no_progress_turns: 4.9, max_prompt_failures: 2.2 });
    assert.equal(fractional.maxNoProgressTurns, 4);
    assert.equal(fractional.maxPromptFailures, 2);
  });
});

describe("goal creation", () => {
  it("creates an active goal in selecting_models with no preset cycle cap", () => {
    const goal = createGoalCycleState({
      sessionID: SESSION,
      objective: "  Ship feature X  ",
      id: "goal-1",
      now: 1_000,
    });
    assert.equal(goal.id, "goal-1");
    assert.equal(goal.sessionID, SESSION);
    assert.equal(goal.objective, "Ship feature X");
    assert.equal(goal.status, "active");
    assert.equal(goal.phase, "selecting_models");
    assert.deepEqual(goal.models, { implementers: [], reviewers: [], skipReview: false });
    assert.deepEqual(goal.plan, { approved: false, approvedAt: null, criteria: [], verificationCommands: [], summary: null });
    assert.equal(goal.cycle, 0);
    assert.deepEqual(goal.cycles, []);
    assert.equal(goal.autoTurns, 0);
    assert.equal(goal.maxAutoTurns, 25);
    assert.equal(goal.maxCycles, null);
    assert.equal(goal.maxDurationSeconds, null);
    assert.equal(goal.noProgressTurns, 0);
    assert.equal(goal.maxNoProgressTurns, 2);
    assert.equal(goal.continuationFailures, 0);
    assert.equal(goal.maxPromptFailures, 3);
    assert.equal(goal.stopReason, null);
    assert.equal(goal.completionEvidence, null);
    assert.equal(goal.blocker, null);
    assert.equal(goal.stuckDetected, false);
    assert.equal(goal.createdAt, 1_000);
    assert.equal(goal.updatedAt, 1_000);
    assert.equal(goal.closedAt, null);
    assert.equal(goal.activeSince, 1_000);
    assert.equal(goal.lastContinuationAt, null);
    assert.equal(goal.lastStatus, null);
    assert.equal(goal.history.length, 1);
    assert.equal(goal.history[0]?.type, "created");
  });

  it("uses default models from options and validates the objective", () => {
    const opts = options({ default_implementers: ["impl-a"], default_reviewers: ["rev-a"] });
    const goal = createGoalCycleState({ sessionID: SESSION, objective: "Goal", options: opts, now: 5 });
    assert.deepEqual(goal.models, { implementers: ["impl-a"], reviewers: ["rev-a"], skipReview: false });

    assert.throws(() => validateObjective("   ", 100), (error: unknown) => {
      assert.ok(error instanceof GoalCycleError);
      assert.equal(error.code, "invalid");
      return true;
    });
    assert.throws(() => validateObjective("x".repeat(101), 100), /101 characters; the limit is 100/);
  });

  it("refuses to create a goal directly in an implementation phase", () => {
    assert.throws(
      () => createGoalCycleState({ sessionID: SESSION, objective: "Goal", phase: "implementing", now: 1 }),
      /approve_goal_cycle_plan/,
    );
    const awaiting = createGoalCycleState({ sessionID: SESSION, objective: "Goal", phase: "awaiting_approval", now: 1 });
    assert.equal(awaiting.phase, "awaiting_approval");
  });
});

describe("persistence", () => {
  it("stores state under session/<sessionID>/goal and archive under session/<sessionID>/archive", async () => {
    const storage = new MemoryStorage();
    await startGoalCycle(storage, { sessionID: SESSION, objective: "Goal", id: "g1", now: 10 });
    assert.ok(storage.has(goalStorageKey(SESSION)));
    assert.equal(goalStorageKey(SESSION), `session/${SESSION}/goal`);
    assert.equal(archiveStorageKey(SESSION), `session/${SESSION}/archive`);
    const loaded = await loadGoal(storage, SESSION);
    assert.equal(loaded?.id, "g1");
    assert.equal(loaded?.objective, "Goal");
    assert.equal(await loadGoal(storage, "other"), null);
  });

  it("coerces partial records and rejects garbage", () => {
    assert.equal(coerceGoalState(null), null);
    assert.equal(coerceGoalState("nope"), null);
    assert.equal(coerceGoalState({ id: "x" }), null);
    const coerced = coerceGoalState({ id: "g1", sessionID: SESSION, objective: "Legacy goal", status: "weird" });
    assert.ok(coerced);
    assert.equal(coerced.status, "paused");
    assert.equal(coerced.phase, "planning");
    assert.deepEqual(coerced.cycles, []);
    assert.equal(coerced.maxNoProgressTurns, 2);
  });

  it("normalizes stale approval on legacy pre-approval records while retaining the draft plan", async () => {
    for (const phase of ["selecting_models", "planning", "awaiting_approval"] as const) {
      const storage = new MemoryStorage();
      await storage.set(goalStorageKey(SESSION), legacyRawGoal({ phase }));
      const goal = await loadGoal(storage, SESSION);
      assert.ok(goal, phase);
      assert.equal(goal.phase, phase);
      assert.equal(goal.plan.approved, false, phase);
      assert.equal(goal.plan.approvedAt, null, phase);
      assert.deepEqual(goal.plan.criteria, ["Legacy criterion"], phase);
      assert.deepEqual(goal.plan.verificationCommands, ["npm test"], phase);
      assert.equal(goal.plan.summary, "Legacy plan", phase);
      assert.equal(goal.history.at(-1)?.type, "plan_approval_reset", phase);
      assert.equal(goal.history.at(-1)?.timestamp, 200, phase);

      await assert.rejects(
        setGoalCycle(storage, { sessionID: SESSION, phase: "implementing", now: 500 }),
        (error: unknown) =>
          error instanceof GoalCycleError &&
          error.code === "invalid" &&
          /Cannot move to phase "implementing" before the plan is approved/.test(error.message),
        phase,
      );
    }
  });

  it("does not carry stale approval through selecting_models auto-advance to planning", async () => {
    const storage = new MemoryStorage();
    await storage.set(
      goalStorageKey(SESSION),
      legacyRawGoal({
        phase: "selecting_models",
        models: { implementers: [], reviewers: [], skipReview: false },
      }),
    );
    const loaded = await loadGoal(storage, SESSION);
    assert.equal(loaded?.plan.approved, false);
    assert.equal(loaded?.plan.approvedAt, null);

    const advanced = await setGoalCycle(storage, {
      sessionID: SESSION,
      models: { implementers: ["m1"], reviewers: ["r1"] },
      now: 500,
    });
    assert.equal(advanced.phase, "planning");
    assert.equal(advanced.plan.approved, false);
    assert.equal(advanced.plan.approvedAt, null);
    assert.deepEqual(advanced.plan.criteria, ["Legacy criterion"]);
    assert.deepEqual(advanced.plan.verificationCommands, ["npm test"]);
    assert.equal(advanced.plan.summary, "Legacy plan");
    assert.equal(advanced.plan.approved, false);

    await assert.rejects(
      setGoalCycle(storage, { sessionID: SESSION, phase: "implementing", now: 600 }),
      /Cannot move to phase "implementing" before the plan is approved/,
    );
  });

  it("preserves approved plans on implementation and closed terminal phases when coercing legacy records", () => {
    for (const phase of ["implementing", "verifying", "reviewing"] as const) {
      const goal = coerceGoalState(legacyRawGoal({ phase }));
      assert.ok(goal, phase);
      assert.equal(goal.plan.approved, true, phase);
      assert.equal(goal.plan.approvedAt, 1_234, phase);
      assert.equal(goal.history.some((event) => event.type === "plan_approval_reset"), false, phase);
    }
    for (const [phase, status] of [
      ["complete", "complete"],
      ["unmet", "unmet"],
      ["cancelled", "cancelled"],
    ] as const) {
      const goal = coerceGoalState(legacyRawGoal({ phase, status }));
      assert.ok(goal, phase);
      assert.equal(goal.plan.approved, true, phase);
      assert.equal(goal.plan.approvedAt, 1_234, phase);
      assert.equal(goal.history.some((event) => event.type === "plan_approval_reset"), false, phase);
    }
  });

  it("clearSessionStorage removes goal and archive", async () => {
    const storage = new MemoryStorage();
    await startGoalCycle(storage, { sessionID: SESSION, objective: "Goal", now: 1 });
    await clearGoalCycle(storage, { sessionID: SESSION, now: 2 });
    assert.equal(storage.has(goalStorageKey(SESSION)), false);
    await clearSessionStorage(storage, SESSION);
    assert.equal(storage.data.size, 0);
  });
});

describe("setGoalCycle / approveGoalPlan", () => {
  it("creates a goal from set_goal_cycle when an objective is provided", async () => {
    const storage = new MemoryStorage();
    const goal = await setGoalCycle(storage, {
      sessionID: SESSION,
      objective: "From tool",
      models: { implementers: ["m1", "m1", " "], reviewers: ["r1"], skipReview: false },
      phase: "planning",
      now: 100,
    });
    assert.equal(goal.objective, "From tool");
    assert.equal(goal.phase, "planning");
    assert.deepEqual(goal.models.implementers, ["m1"]);
    assert.equal((await loadGoal(storage, SESSION))?.id, goal.id);
  });

  it("throws not_found when updating without a goal or objective", async () => {
    const storage = new MemoryStorage();
    await assert.rejects(
      setGoalCycle(storage, { sessionID: SESSION, phase: "planning", now: 1 }),
      (error: unknown) => error instanceof GoalCycleError && error.code === "not_found",
    );
    // Error messages reference the configured command name.
    await assert.rejects(
      setGoalCycle(storage, { sessionID: SESSION, phase: "planning", options: options({ command_name: "goal" }), now: 1 }),
      /Start one with \/goal <objective>/,
    );
  });

  it("records models and phases but requires approval before implementation phases", async () => {
    const storage = new MemoryStorage();
    await setGoalCycle(storage, { sessionID: SESSION, objective: "Goal", models: { implementers: ["m1"] }, now: 1 });
    const planning = await setGoalCycle(storage, {
      sessionID: SESSION,
      models: { reviewers: ["r1"] },
      phase: "planning",
      now: 2,
    });
    assert.deepEqual(planning.models, { implementers: ["m1"], reviewers: ["r1"], skipReview: false });
    assert.equal(planning.phase, "planning");
    const awaiting = await setGoalCycle(storage, { sessionID: SESSION, phase: "awaiting_approval", now: 3 });
    assert.equal(awaiting.phase, "awaiting_approval");
    await assert.rejects(
      setGoalCycle(storage, { sessionID: SESSION, phase: "implementing", now: 4 }),
      /Cannot move to phase "implementing" before the plan is approved/,
    );
    await assert.rejects(
      setGoalCycle(storage, { sessionID: SESSION, phase: "complete", now: 4 }),
      /cannot be set directly/,
    );
  });

  it("approves the plan and moves to implementing without starting a cycle", async () => {
    const storage = new MemoryStorage();
    await setGoalCycle(storage, { sessionID: SESSION, objective: "Goal", phase: "planning", now: 1 });
    const goal = await approveGoalPlan(storage, {
      sessionID: SESSION,
      criteria: [" criterion one ", "criterion two", "criterion one"],
      verificationCommands: ["npm test"],
      summary: "The plan",
      now: 500,
    });
    assert.equal(goal.phase, "implementing");
    assert.equal(goal.cycle, 0);
    assert.equal(goal.plan.approved, true);
    assert.equal(goal.plan.approvedAt, 500);
    assert.deepEqual(goal.plan.criteria, ["criterion one", "criterion two"]);
    assert.deepEqual(goal.plan.verificationCommands, ["npm test"]);
    assert.equal(goal.plan.summary, "The plan");
    assert.equal(goal.updatedAt, 500);
    assert.equal(goal.history.at(-1)?.type, "plan_approved");
  });

  it("moving from an implementation phase back to a pre-approval phase clears approval but keeps the draft plan", async () => {
    const storage = new MemoryStorage();
    const { goal: approved } = await createApprovedGoal(storage);
    assert.equal(approved.phase, "implementing");
    assert.equal(approved.plan.approved, true);

    const reset = await setGoalCycle(storage, { sessionID: SESSION, phase: "planning", now: 5_000 });
    assert.equal(reset.phase, "planning");
    assert.equal(reset.status, "active");
    assert.equal(reset.plan.approved, false);
    assert.equal(reset.plan.approvedAt, null);
    assert.deepEqual(reset.plan.criteria, ["All tests pass", "Typecheck passes"]);
    assert.deepEqual(reset.plan.verificationCommands, ["npm test", "npm run typecheck"]);
    assert.equal(reset.plan.summary, "Implement feature X in two files");
    assert.equal(reset.updatedAt, 5_000);
    assert.equal(reset.noProgressTurns, 0);
    const event = reset.history.at(-1);
    assert.equal(event?.type, "updated");
    assert.match(event?.detail ?? "", /phase set to planning/);
    assert.match(event?.detail ?? "", /plan approval reset/);

    const persisted = await loadGoal(storage, SESSION);
    assert.equal(persisted?.plan.approved, false);
    assert.equal(persisted?.plan.approvedAt, null);
    assert.deepEqual(persisted?.plan.criteria, ["All tests pass", "Typecheck passes"]);

    // Re-entering implementation without re-approval is rejected and leaves the goal in planning.
    await assert.rejects(
      setGoalCycle(storage, { sessionID: SESSION, phase: "implementing", now: 5_100 }),
      (error: unknown) =>
        error instanceof GoalCycleError &&
        error.code === "invalid" &&
        /Cannot move to phase "implementing" before the plan is approved/.test(error.message),
    );
    assert.equal((await loadGoal(storage, SESSION))?.phase, "planning");

    // Approving again succeeds and allows implementation again.
    const reapproved = await approveGoalPlan(storage, {
      sessionID: SESSION,
      criteria: ["All tests pass", "Typecheck passes"],
      verificationCommands: ["npm test", "npm run typecheck"],
      summary: "Approved again",
      now: 6_000,
    });
    assert.equal(reapproved.phase, "implementing");
    assert.equal(reapproved.plan.approved, true);
    assert.equal(reapproved.plan.approvedAt, 6_000);

    const back = await setGoalCycle(storage, { sessionID: SESSION, phase: "implementing", now: 7_000 });
    assert.equal(back.phase, "implementing");
    assert.equal(back.plan.approved, true);
    assert.equal(back.plan.approvedAt, 6_000);
  });

  it("clears approval for every implementation-to-pre-approval phase transition", async () => {
    const sources = ["implementing", "verifying", "reviewing"] as const;
    const targets = ["selecting_models", "planning", "awaiting_approval"] as const;
    for (const source of sources) {
      for (const target of targets) {
        const storage = new MemoryStorage();
        await createApprovedGoal(storage);
        if (source !== "implementing") {
          await setGoalCycle(storage, { sessionID: SESSION, phase: source, now: 2_500 });
        }
        const updated = await setGoalCycle(storage, { sessionID: SESSION, phase: target, now: 3_000 });
        assert.equal(updated.phase, target, `${source} -> ${target}`);
        assert.equal(updated.plan.approved, false, `${source} -> ${target}`);
        assert.equal(updated.plan.approvedAt, null, `${source} -> ${target}`);
        assert.deepEqual(updated.plan.criteria, ["All tests pass", "Typecheck passes"], `${source} -> ${target}`);
        assert.deepEqual(
          updated.plan.verificationCommands,
          ["npm test", "npm run typecheck"],
          `${source} -> ${target}`,
        );
        assert.equal(updated.plan.summary, "Implement feature X in two files", `${source} -> ${target}`);
        assert.match(updated.history.at(-1)?.detail ?? "", /plan approval reset/, `${source} -> ${target}`);
      }
    }
  });

  it("keeps plan approval for implementation-to-implementation moves and no-op phase updates", async () => {
    const storage = new MemoryStorage();
    const { goal: approved } = await createApprovedGoal(storage);
    assert.equal(approved.plan.approvedAt, 2_000);

    const verifying = await setGoalCycle(storage, { sessionID: SESSION, phase: "verifying", now: 4_000 });
    assert.equal(verifying.phase, "verifying");
    assert.equal(verifying.plan.approved, true);
    assert.equal(verifying.plan.approvedAt, 2_000);

    const reviewing = await setGoalCycle(storage, { sessionID: SESSION, phase: "reviewing", now: 4_100 });
    assert.equal(reviewing.phase, "reviewing");
    assert.equal(reviewing.plan.approved, true);
    assert.equal(reviewing.plan.approvedAt, 2_000);

    const noop = await setGoalCycle(storage, { sessionID: SESSION, phase: "reviewing", now: 4_200 });
    assert.equal(noop.phase, "reviewing");
    assert.equal(noop.plan.approved, true);
    assert.equal(noop.plan.approvedAt, 2_000);
    assert.equal(noop.updatedAt, reviewing.updatedAt);
    assert.deepEqual(noop.history, reviewing.history);
  });

  it("rejects approval without criteria, without a goal, or while paused", async () => {
    const storage = new MemoryStorage();
    await assert.rejects(
      approveGoalPlan(storage, { sessionID: SESSION, criteria: ["x"], now: 1 }),
      (error: unknown) => error instanceof GoalCycleError && error.code === "not_found",
    );
    await setGoalCycle(storage, { sessionID: SESSION, objective: "Goal", now: 1 });
    await assert.rejects(
      approveGoalPlan(storage, { sessionID: SESSION, criteria: ["  ", ""], now: 2 }),
      /at least one concrete, testable acceptance criterion/,
    );
    await pauseGoalCycle(storage, { sessionID: SESSION, reason: "awaiting_user", now: 3 });
    await assert.rejects(
      approveGoalPlan(storage, { sessionID: SESSION, criteria: ["x"], now: 4 }),
      /resume it before approving the plan/,
    );
  });

  it("rejects enabling skipReview after a cycle was recorded and leaves state unchanged", async () => {
    const storage = new MemoryStorage();
    await createApprovedGoal(storage);
    await recordGoalCycle(storage, {
      sessionID: SESSION,
      summary: "Cycle one",
      checksPassed: true,
      materialIssues: 2,
      now: 3_000,
    });
    const before = await loadGoal(storage, SESSION);
    assert.ok(before);
    assert.equal(before.models.skipReview, false);

    await assert.rejects(
      setGoalCycle(storage, {
        sessionID: SESSION,
        objective: "Changed objective",
        models: { skipReview: true },
        phase: "awaiting_approval",
        now: 3_500,
      }),
      (error: unknown) =>
        error instanceof GoalCycleError &&
        error.code === "invalid" &&
        /skipReview cannot be enabled after implementation cycles were recorded/.test(error.message),
    );

    const after = await loadGoal(storage, SESSION);
    assert.deepEqual(after, before);
    assert.equal(after?.models.skipReview, false);
    assert.equal(after?.updatedAt, before.updatedAt);
    assert.deepEqual(after?.history, before.history);
  });

  it("allows enabling skipReview before any cycle is recorded", async () => {
    const storage = new MemoryStorage();
    await createApprovedGoal(storage);
    const updated = await setGoalCycle(storage, {
      sessionID: SESSION,
      models: { skipReview: true },
      now: 2_500,
    });
    assert.equal(updated.models.skipReview, true);
    assert.equal((await loadGoal(storage, SESSION))?.models.skipReview, true);
  });

  it("allows disabling skipReview after cycles are recorded", async () => {
    const storage = new MemoryStorage();
    await startGoalCycle(storage, {
      sessionID: SESSION,
      objective: "Goal with review skipped",
      models: { implementers: ["impl-a"], reviewers: ["rev-a"], skipReview: true },
      phase: "planning",
      now: 1_000,
    });
    await approveGoalPlan(storage, {
      sessionID: SESSION,
      criteria: ["All tests pass"],
      verificationCommands: ["npm test"],
      now: 2_000,
    });
    await recordGoalCycle(storage, {
      sessionID: SESSION,
      summary: "Cycle one",
      checksPassed: true,
      materialIssues: 1,
      now: 3_000,
    });
    const updated = await setGoalCycle(storage, {
      sessionID: SESSION,
      models: { skipReview: false },
      now: 3_500,
    });
    assert.equal(updated.models.skipReview, false);
    assert.equal((await loadGoal(storage, SESSION))?.models.skipReview, false);
  });

  it("allows creating a goal with skipReview enabled", async () => {
    const storage = new MemoryStorage();
    const created = await setGoalCycle(storage, {
      sessionID: SESSION,
      objective: "Skip review from creation",
      models: { implementers: ["impl-a"], reviewers: ["rev-a"], skipReview: true },
      now: 100,
    });
    assert.equal(created.models.skipReview, true);
    assert.equal(created.phase, "planning");
    assert.equal((await loadGoal(storage, SESSION))?.models.skipReview, true);
  });

  it("editing the objective resets plan approval and returns the phase to planning", async () => {
    const storage = new MemoryStorage();
    await createApprovedGoal(storage);
    const updated = await setGoalCycle(storage, { sessionID: SESSION, objective: "New objective", now: 3_000 });
    assert.equal(updated.objective, "New objective");
    assert.equal(updated.plan.approved, false);
    assert.deepEqual(updated.plan.criteria, []);
    assert.equal(updated.phase, "planning");
    assert.equal(updated.cycle, 0);
    assert.equal(updated.history.at(-1)?.type, "updated");
    assert.equal((updated.history.at(-1)?.detail.match(/plan approval reset/g) ?? []).length, 1);
  });

  it("does not duplicate plan approval reset when the objective changes and the phase moves to a pre-approval phase", async () => {
    const storage = new MemoryStorage();
    await createApprovedGoal(storage);
    const updated = await setGoalCycle(storage, {
      sessionID: SESSION,
      objective: "New objective",
      phase: "awaiting_approval",
      now: 3_000,
    });
    assert.equal(updated.objective, "New objective");
    assert.equal(updated.phase, "awaiting_approval");
    assert.equal(updated.plan.approved, false);
    assert.deepEqual(updated.plan.criteria, []);
    const detail = updated.history.at(-1)?.detail ?? "";
    assert.equal((detail.match(/plan approval reset/g) ?? []).length, 1);
    assert.match(detail, /objective updated \(plan approval reset\)/);
    assert.match(detail, /phase set to awaiting_approval/);
    assert.doesNotMatch(detail, /phase set to planning/);
  });
});

describe("recordGoalCycle", () => {
  it("requires an approved plan and an active goal", async () => {
    const storage = new MemoryStorage();
    await setGoalCycle(storage, { sessionID: SESSION, objective: "Goal", now: 1 });
    await assert.rejects(
      recordGoalCycle(storage, { sessionID: SESSION, summary: "did work", checksPassed: true, now: 2 }),
      /Plan is not approved yet/,
    );
    const { goal } = await createApprovedGoal(storage);
    assert.equal(goal.phase, "implementing");
    const recorded = await recordGoalCycle(storage, {
      sessionID: SESSION,
      summary: "Implemented feature X",
      checksPassed: true,
      verificationSummary: "npm test: 12 passed",
      materialIssues: 0,
      blockers: [],
      implementerSessions: { "claude-sonnet": "ses_impl_1" },
      now: 5_000,
    });
    assert.equal(recorded.stuck, false);
    assert.deepEqual(recorded.warnings, []);
    assert.equal(recorded.cycleRecord.cycle, 1);
    assert.equal(recorded.goal.cycle, 1);
    assert.equal(recorded.goal.implementerSessions["claude-sonnet"], "ses_impl_1");
    assert.equal(recorded.goal.updatedAt, 5_000);
    assert.equal(recorded.goal.cycles.length, 1);
    assert.equal(recorded.goal.history.at(-1)?.type, "cycle_recorded");
  });

  it("validates inputs and cycle numbering", async () => {
    const storage = new MemoryStorage();
    await createApprovedGoal(storage);
    await assert.rejects(
      recordGoalCycle(storage, { sessionID: SESSION, summary: " ", checksPassed: true, now: 1 }),
      /non-empty summary/,
    );
    await assert.rejects(
      recordGoalCycle(storage, {
        sessionID: SESSION,
        summary: "x",
        checksPassed: "yes" as unknown as boolean,
        now: 1,
      }),
      /checksPassed to be true or false/,
    );
    await assert.rejects(
      recordGoalCycle(storage, { sessionID: SESSION, summary: "x", checksPassed: true, materialIssues: -1, now: 1 }),
      /non-negative integer/,
    );
    await assert.rejects(
      recordGoalCycle(storage, { sessionID: SESSION, summary: "x", checksPassed: true, blockers: "nope" as never, now: 1 }),
      /array of strings/,
    );
    await assert.rejects(
      recordGoalCycle(storage, { sessionID: SESSION, summary: "x", checksPassed: true, cycle: 0, now: 1 }),
      /cycle must be a positive integer/,
    );
    await recordGoalCycle(storage, { sessionID: SESSION, summary: "cycle one", checksPassed: false, now: 2 });
    await assert.rejects(
      recordGoalCycle(storage, { sessionID: SESSION, summary: "again", checksPassed: true, cycle: 1, now: 3 }),
      /Cycle number must be at least 2/,
    );
    const second = await recordGoalCycle(storage, {
      sessionID: SESSION,
      summary: "cycle two",
      checksPassed: true,
      cycle: 2,
      implementerSessions: [{ role: "impl-a", sessionID: "ses_a" }, { sessionID: "ses_b" }],
      now: 4,
    });
    assert.equal(second.goal.cycle, 2);
    assert.equal(second.goal.implementerSessions["impl-a"], "ses_a");
    assert.equal(second.goal.implementerSessions["implementer-2"], "ses_b");
  });

  it("refuses to record while paused or closed", async () => {
    const storage = new MemoryStorage();
    await createApprovedGoal(storage);
    await pauseGoalCycle(storage, { sessionID: SESSION, reason: "awaiting_user", now: 2_000 });
    await assert.rejects(
      recordGoalCycle(storage, { sessionID: SESSION, summary: "x", checksPassed: true, now: 2_001 }),
      (error: unknown) => error instanceof GoalCycleError && error.code === "paused",
    );
  });
});

describe("stuck-loop guardrail", () => {
  it("normalizes blockers before comparing", () => {
    assert.equal(normalizeBlocker("  Tests FAIL in Auth-module!! "), "tests fail in auth module");
    assert.equal(
      cycleFingerprint({ blockers: ["A", "b"], checksPassed: false, materialIssues: 0, verificationSummary: null }),
      "blockers:a | b",
    );
    assert.equal(
      cycleFingerprint({ blockers: [], checksPassed: false, materialIssues: 0, verificationSummary: "npm test" }),
      "checks:npm test",
    );
    assert.equal(
      cycleFingerprint({ blockers: [], checksPassed: true, materialIssues: 3, verificationSummary: null }),
      "issues:3",
    );
    assert.equal(
      cycleFingerprint({ blockers: [], checksPassed: true, materialIssues: 0, verificationSummary: null }),
      null,
    );
  });

  it("pauses with stuck_loop when the same normalized blocker persists across two cycles", async () => {
    const storage = new MemoryStorage();
    const { options: opts } = await createApprovedGoal(storage);
    const first = await recordGoalCycle(storage, {
      sessionID: SESSION,
      summary: "Attempt one",
      checksPassed: false,
      blockers: ["Tests fail in auth module"],
      options: opts,
      now: 3_000,
    });
    assert.equal(first.stuck, false);
    assert.equal(first.goal.status, "active");

    const second = await recordGoalCycle(storage, {
      sessionID: SESSION,
      summary: "Attempt two",
      checksPassed: false,
      blockers: ["tests FAIL in AUTH module!!"],
      options: opts,
      now: 4_000,
    });
    assert.equal(second.stuck, true);
    assert.equal(second.goal.status, "paused");
    assert.equal(second.goal.stopReason, "stuck_loop");
    assert.equal(second.goal.stuckDetected, true);
    assert.equal(second.goal.lastStatus, "active");
    assert.equal(second.warnings.length, 1);
    assert.match(second.warnings[0] ?? "", /Stuck loop detected/);
    assert.equal(second.goal.history.at(-1)?.type, "stuck_detected");
  });

  it("does not flag progress: fewer blockers, fewer issues, or a different failing check", async () => {
    const storage = new MemoryStorage();
    const { options: opts } = await createApprovedGoal(storage);
    await recordGoalCycle(storage, {
      sessionID: SESSION,
      summary: "one",
      checksPassed: false,
      blockers: ["Build fails", "Lint fails"],
      options: opts,
      now: 3_000,
    });
    const reduced = await recordGoalCycle(storage, {
      sessionID: SESSION,
      summary: "two",
      checksPassed: false,
      blockers: ["Build fails"],
      options: opts,
      now: 4_000,
    });
    assert.equal(reduced.stuck, false);
    assert.equal(reduced.goal.status, "active");

    const storage2 = new MemoryStorage();
    await createApprovedGoal(storage2);
    await recordGoalCycle(storage2, {
      sessionID: SESSION,
      summary: "one",
      checksPassed: true,
      materialIssues: 3,
      options: opts,
      now: 3_000,
    });
    const fewerIssues = await recordGoalCycle(storage2, {
      sessionID: SESSION,
      summary: "two",
      checksPassed: true,
      materialIssues: 2,
      options: opts,
      now: 4_000,
    });
    assert.equal(fewerIssues.stuck, false);

    const storage3 = new MemoryStorage();
    await createApprovedGoal(storage3);
    await recordGoalCycle(storage3, {
      sessionID: SESSION,
      summary: "one",
      checksPassed: false,
      verificationSummary: "npm test: 2 failing in auth",
      options: opts,
      now: 3_000,
    });
    const differentFailure = await recordGoalCycle(storage3, {
      sessionID: SESSION,
      summary: "two",
      checksPassed: false,
      verificationSummary: "npm run typecheck: 1 error in api",
      options: opts,
      now: 4_000,
    });
    assert.equal(differentFailure.stuck, false);
  });

  it("flags two consecutive cycles with the same check failure or unreduced material issues", async () => {
    const storage = new MemoryStorage();
    const { options: opts } = await createApprovedGoal(storage);
    await recordGoalCycle(storage, {
      sessionID: SESSION,
      summary: "one",
      checksPassed: false,
      verificationSummary: "npm test: auth spec fails",
      options: opts,
      now: 3_000,
    });
    const stuckChecks = await recordGoalCycle(storage, {
      sessionID: SESSION,
      summary: "two",
      checksPassed: false,
      verificationSummary: "  NPM TEST:  auth spec   fails ",
      options: opts,
      now: 4_000,
    });
    assert.equal(stuckChecks.stuck, true);
    assert.equal(stuckChecks.goal.stopReason, "stuck_loop");

    const storage2 = new MemoryStorage();
    await createApprovedGoal(storage2);
    await recordGoalCycle(storage2, {
      sessionID: SESSION,
      summary: "one",
      checksPassed: true,
      materialIssues: 2,
      options: opts,
      now: 3_000,
    });
    const stuckIssues = await recordGoalCycle(storage2, {
      sessionID: SESSION,
      summary: "two",
      checksPassed: true,
      materialIssues: 2,
      options: opts,
      now: 4_000,
    });
    assert.equal(stuckIssues.stuck, true);
    assert.equal(stuckIssues.goal.status, "paused");
  });

  it("isStuckCycle stays false for a clean cycle or mixed failure classes", () => {
    const clean = { blockers: [], checksPassed: true, materialIssues: 0, verificationSummary: null };
    assert.equal(isStuckCycle(clean, clean), false);
    assert.equal(
      isStuckCycle(
        { blockers: ["x"], checksPassed: false, materialIssues: 0, verificationSummary: "y" },
        { blockers: [], checksPassed: false, materialIssues: 0, verificationSummary: "y" },
      ),
      false,
    );
  });

  it("budget-limits the goal when max_cycles is reached without meeting the gate", async () => {
    const storage = new MemoryStorage();
    const opts = options({ max_cycles: 2 });
    await startGoalCycle(storage, { sessionID: SESSION, objective: "Goal", options: opts, now: 1_000 });
    await approveGoalPlan(storage, { sessionID: SESSION, criteria: ["done"], options: opts, now: 1_100 });
    await recordGoalCycle(storage, { sessionID: SESSION, summary: "one", checksPassed: false, options: opts, now: 1_200 });
    const second = await recordGoalCycle(storage, {
      sessionID: SESSION,
      summary: "two",
      checksPassed: false,
      verificationSummary: "different failure",
      options: opts,
      now: 1_300,
    });
    assert.equal(second.stuck, false);
    assert.equal(second.goal.status, "budgetLimited");
    assert.equal(second.goal.stopReason, "max_cycles");
    assert.equal(second.warnings.length, 1);
  });
});

describe("exit gate (completeGoalCycle)", () => {
  const complete = (storage: StorageLike, evidence: string | null, now = 9_000) =>
    completeGoalCycle(storage, { sessionID: SESSION, status: "complete", evidence, now });

  it("reports every unmet condition when nothing is done", async () => {
    const storage = new MemoryStorage();
    await startGoalCycle(storage, { sessionID: SESSION, objective: "Goal", now: 1_000 });
    await assert.rejects(complete(storage, "  "), (error: unknown) => {
      assert.ok(error instanceof GoalCycleError);
      assert.equal(error.code, "gate_failed");
      const message = error.message;
      assert.match(message, /Cannot complete goal cycle: the exit gate is not satisfied/);
      assert.match(message, /1\. The plan has not been approved/);
      assert.match(message, /2\. No implementation cycle has been recorded/);
      assert.match(message, /3\. Completion evidence is required/);
      assert.equal((message.match(/^\d+\. /gm) ?? []).length, 3);
      return true;
    });
    assert.equal((await loadGoal(storage, SESSION))?.status, "active");
  });

  it("rejects failed checks and missing evidence", async () => {
    const storage = new MemoryStorage();
    await createApprovedGoal(storage);
    await recordGoalCycle(storage, {
      sessionID: SESSION,
      summary: "one",
      checksPassed: false,
      verificationSummary: "npm test failed",
      now: 3_000,
    });
    const issues = evaluateExitGate((await loadGoal(storage, SESSION))!, "");
    assert.equal(issues.length, 2);
    assert.match(issues[0] ?? "", /verification checks did not pass/);
    assert.match(issues[1] ?? "", /Completion evidence is required/);
    await assert.rejects(complete(storage, "all good"), /checksPassed=false/);
  });

  it("rejects unresolved material review issues unless review is skipped", async () => {
    const storage = new MemoryStorage();
    await createApprovedGoal(storage, { default_reviewers: ["rev-a"] });
    await recordGoalCycle(storage, {
      sessionID: SESSION,
      summary: "one",
      checksPassed: true,
      materialIssues: 2,
      now: 3_000,
    });
    await assert.rejects(complete(storage, "evidence"), /has 2 unresolved material review issue\(s\)/);

    const issues = evaluateExitGate((await loadGoal(storage, SESSION))!, "evidence");
    assert.equal(issues.length, 1);
    assert.match(issues[0] ?? "", /fix them and record a passing cycle before completing/);
    assert.equal(/skip review/i.test(issues[0] ?? ""), false);
    assert.equal(formatExitGateFailure(issues).includes("1. Latest cycle"), true);
  });

  it("completes with reviewers when checks pass and material issues are zero", async () => {
    const storage = new MemoryStorage();
    await createApprovedGoal(storage, { default_reviewers: ["rev-a"] });
    await recordGoalCycle(storage, {
      sessionID: SESSION,
      summary: "fixed everything",
      checksPassed: true,
      verificationSummary: "npm test: 20 passed",
      materialIssues: 0,
      now: 3_000,
    });
    const goal = await complete(storage, "npm test 20/20 passed; reviewer clean; all criteria verified", 4_000);
    assert.equal(goal.status, "complete");
    assert.equal(goal.phase, "complete");
    assert.equal(goal.stopReason, null);
    assert.equal(goal.completionEvidence, "npm test 20/20 passed; reviewer clean; all criteria verified");
    assert.equal(goal.closedAt, 4_000);
    assert.equal(goal.lastStatus, "active");
    assert.equal(goal.history.at(-1)?.type, "completed");
    await assert.rejects(complete(storage, "again", 5_000), /already complete/);
  });

  it("completes when the user explicitly skips review even with materialIssues > 0", async () => {
    const storage = new MemoryStorage();
    await createApprovedGoal(storage);
    await setGoalCycle(storage, { sessionID: SESSION, models: { skipReview: true, reviewers: [] }, now: 2_500 });
    await recordGoalCycle(storage, {
      sessionID: SESSION,
      summary: "self-reviewed",
      checksPassed: true,
      materialIssues: 3,
      now: 3_000,
    });
    const goal = await complete(storage, "tests pass; self-review done (review skipped at user request)", 4_000);
    assert.equal(goal.status, "complete");
    assert.equal(goal.completionEvidence?.includes("review skipped"), true);
  });

  it("closes as unmet only with a non-empty blocker", async () => {
    const storage = new MemoryStorage();
    await createApprovedGoal(storage);
    await assert.rejects(
      completeGoalCycle(storage, { sessionID: SESSION, status: "unmet", blocker: "  ", now: 5_000 }),
      /requires a non-empty blocker/,
    );
    const goal = await completeGoalCycle(storage, {
      sessionID: SESSION,
      status: "unmet",
      blocker: "Missing production credentials",
      now: 6_000,
    });
    assert.equal(goal.status, "unmet");
    assert.equal(goal.phase, "unmet");
    assert.equal(goal.blocker, "Missing production credentials");
    assert.equal(goal.stopReason, "unmet");
    assert.equal(goal.closedAt, 6_000);
    assert.equal(goal.lastStatus, "active");
  });

  it("isExitGateMet ignores evidence but checks plan, cycle, checks, and review", async () => {
    const storage = new MemoryStorage();
    const { goal } = await createApprovedGoal(storage);
    assert.equal(isExitGateMet(goal), false);
    const recorded = await recordGoalCycle(storage, {
      sessionID: SESSION,
      summary: "done",
      checksPassed: true,
      materialIssues: 0,
      now: 3_000,
    });
    assert.equal(isExitGateMet(recorded.goal), true);
  });
});

describe("pause / resume / stop", () => {
  it("pauses with default and custom reasons and resumes with reset budgets", async () => {
    const storage = new MemoryStorage();
    await createApprovedGoal(storage);
    await recordGoalCycle(storage, { sessionID: SESSION, summary: "one", checksPassed: true, now: 3_000 });

    const paused = await pauseGoalCycle(storage, { sessionID: SESSION, now: 4_000 });
    assert.equal(paused.changed, true);
    assert.equal(paused.goal?.status, "paused");
    assert.equal(paused.goal?.stopReason, "user_paused");
    assert.equal(paused.goal?.lastStatus, "active");
    assert.equal(paused.goal?.phase, "implementing");
    assert.equal(paused.goal?.closedAt, null);

    const again = await pauseGoalCycle(storage, { sessionID: SESSION, reason: "user_paused", now: 4_500 });
    assert.equal(again.changed, false);

    const custom = await pauseGoalCycle(storage, { sessionID: SESSION, reason: "awaiting_user", now: 4_600 });
    assert.equal(custom.changed, true);
    assert.equal(custom.goal?.stopReason, "awaiting_user");

    // Simulate spent budgets and stamps before resuming.
    const before = (await loadGoal(storage, SESSION))!;
    before.autoTurns = 7;
    before.noProgressTurns = 2;
    before.continuationFailures = 2;
    before.stuckDetected = true;
    before.lastContinuationAt = 4_000;
    await saveGoal(storage, before);

    const resumed = await resumeGoalCycle(storage, { sessionID: SESSION, now: 5_000 });
    assert.equal(resumed.status, "active");
    assert.equal(resumed.stopReason, null);
    assert.equal(resumed.closedAt, null);
    assert.equal(resumed.activeSince, 5_000);
    assert.equal(resumed.autoTurns, 0);
    assert.equal(resumed.noProgressTurns, 0);
    assert.equal(resumed.continuationFailures, 0);
    assert.equal(resumed.stuckDetected, false);
    assert.equal(resumed.lastContinuationAt, null);
    assert.equal(resumed.lastStatus, "paused");
    assert.equal(resumed.phase, "implementing");
    assert.equal(resumed.history.at(-1)?.type, "resumed");
  });

  it("resuming an active goal is idempotent and resuming a missing goal throws", async () => {
    const storage = new MemoryStorage();
    await createApprovedGoal(storage);
    const before = await loadGoal(storage, SESSION);
    const resumed = await resumeGoalCycle(storage, { sessionID: SESSION, now: 9_000 });
    assert.equal(resumed.status, "active");
    assert.equal(resumed.updatedAt, before?.updatedAt);
    await assert.rejects(
      resumeGoalCycle(storage, { sessionID: "missing", now: 1 }),
      (error: unknown) => error instanceof GoalCycleError && error.code === "not_found",
    );
  });

  it("stop cancels terminally; only user-interrupted cancellations are resumable", async () => {
    const storage = new MemoryStorage();
    await createApprovedGoal(storage);
    const stopped = await stopGoalCycle(storage, { sessionID: SESSION, now: 6_000 });
    assert.equal(stopped.changed, true);
    assert.equal(stopped.goal?.status, "cancelled");
    assert.equal(stopped.goal?.phase, "cancelled");
    assert.equal(stopped.goal?.stopReason, "user_stopped");
    assert.equal(stopped.goal?.closedAt, 6_000);
    assert.equal(isResumableGoal(stopped.goal!), false);
    await assert.rejects(
      resumeGoalCycle(storage, { sessionID: SESSION, now: 7_000 }),
      /cannot be resumed/,
    );
    const stopAgain = await stopGoalCycle(storage, { sessionID: SESSION, now: 7_500 });
    assert.equal(stopAgain.changed, false);

    // User interruption: cancelled but reopenable, phase preserved.
    const interrupted = (await loadGoal(storage, SESSION))!;
    interrupted.status = "active";
    interrupted.phase = "reviewing";
    interrupted.closedAt = null;
    interrupted.stopReason = null;
    await saveGoal(storage, interrupted);
    const cancelled = await stopGoalCycle(storage, { sessionID: SESSION, reason: "interrupted", now: 8_000 });
    assert.equal(cancelled.goal?.status, "cancelled");
    assert.equal(cancelled.goal?.phase, "reviewing");
    assert.equal(isResumableGoal(cancelled.goal!), true);
    const resumed = await resumeGoalCycle(storage, { sessionID: SESSION, now: 8_500 });
    assert.equal(resumed.status, "active");
    assert.equal(resumed.phase, "reviewing");
    assert.equal(resumed.closedAt, null);
  });

  it("closed goals cannot be paused again", async () => {
    const storage = new MemoryStorage();
    await createApprovedGoal(storage);
    await stopGoalCycle(storage, { sessionID: SESSION, now: 2_000 });
    const paused = await pauseGoalCycle(storage, { sessionID: SESSION, now: 3_000 });
    assert.equal(paused.changed, false);
    assert.equal(paused.goal?.status, "cancelled");
  });
});

describe("archive, replace, history bounds", () => {
  it("archives the previous goal when a new one starts and keeps newest first", async () => {
    const storage = new MemoryStorage();
    await createApprovedGoal(storage, {}, 1_000);
    await recordGoalCycle(storage, { sessionID: SESSION, summary: "old cycle", checksPassed: true, now: 3_000 });

    const replacement = await startGoalCycle(storage, {
      sessionID: SESSION,
      objective: "Second goal",
      id: "goal-2",
      now: 4_000,
    });
    assert.equal(replacement.id, "goal-2");
    const { current, archived } = await loadSessionState(storage, SESSION);
    assert.equal(current?.id, "goal-2");
    assert.equal(archived.length, 1);
    assert.equal(archived[0]?.reason, "replaced");
    assert.equal(archived[0]?.goal.id, "goal-1");
    assert.equal(archived[0]?.goal.status, "cancelled");
    assert.equal(archived[0]?.goal.stopReason, "replaced");
    assert.equal(archived[0]?.goal.cycles.length, 1);
    assert.equal(archived[0]?.archivedAt, 4_000);

    const third = await startGoalCycle(storage, { sessionID: SESSION, objective: "Third goal", id: "goal-3", now: 5_000 });
    assert.equal(third.id, "goal-3");
    const archive = await loadArchive(storage, SESSION);
    assert.deepEqual(
      archive.map((entry) => entry.goal.id),
      ["goal-2", "goal-1"],
    );
  });

  it("clear archives an open goal as cancelled/closed and removes the active state", async () => {
    const storage = new MemoryStorage();
    await createApprovedGoal(storage);
    const result = await clearGoalCycle(storage, { sessionID: SESSION, now: 9_000 });
    assert.deepEqual(result, { cleared: true, archived: true });
    assert.equal(await loadGoal(storage, SESSION), null);
    const archive = await loadArchive(storage, SESSION);
    assert.equal(archive.length, 1);
    assert.equal(archive[0]?.reason, "cleared");
    assert.equal(archive[0]?.archivedAt, 9_000);
    const archived = archive[0]!.goal;
    assert.equal(archived.id, "goal-1");
    assert.equal(archived.status, "cancelled");
    assert.equal(archived.phase, "cancelled");
    assert.equal(archived.stopReason, "cleared");
    assert.equal(archived.closedAt, 9_000);
    assert.equal(archived.updatedAt, 9_000);
    assert.equal(archived.lastStatus, "active");
    const clearedEvent = archived.history.at(-1);
    assert.equal(clearedEvent?.type, "cleared");
    assert.equal(clearedEvent?.detail, "Goal cycle cleared");
    assert.equal(clearedEvent?.timestamp, 9_000);
    const second = await clearGoalCycle(storage, { sessionID: SESSION, now: 9_500 });
    assert.deepEqual(second, { cleared: false, archived: false });
  });

  it("clear archives a paused open goal as cancelled/closed", async () => {
    const storage = new MemoryStorage();
    await createApprovedGoal(storage);
    await pauseGoalCycle(storage, { sessionID: SESSION, reason: "awaiting_user", now: 2_000 });
    const result = await clearGoalCycle(storage, { sessionID: SESSION, now: 9_000 });
    assert.deepEqual(result, { cleared: true, archived: true });
    const archived = (await loadArchive(storage, SESSION))[0]!.goal;
    assert.equal(archived.status, "cancelled");
    assert.equal(archived.phase, "cancelled");
    assert.equal(archived.stopReason, "cleared");
    assert.equal(archived.closedAt, 9_000);
    assert.equal(archived.lastStatus, "paused");
    assert.equal(archived.history.at(-1)?.type, "cleared");
  });

  it("clear preserves the final status and history of already-closed goals", async () => {
    // Completed goal.
    const completedStorage = new MemoryStorage();
    await createApprovedGoal(completedStorage);
    await recordGoalCycle(completedStorage, { sessionID: SESSION, summary: "done", checksPassed: true, now: 3_000 });
    await completeGoalCycle(completedStorage, {
      sessionID: SESSION,
      status: "complete",
      evidence: "all tests pass",
      now: 4_000,
    });
    const completedBefore = (await loadGoal(completedStorage, SESSION))!;
    await clearGoalCycle(completedStorage, { sessionID: SESSION, now: 9_000 });
    const completedArchive = await loadArchive(completedStorage, SESSION);
    assert.equal(completedArchive.length, 1);
    assert.equal(completedArchive[0]?.reason, "cleared");
    const completed = completedArchive[0]!.goal;
    assert.equal(completed.status, "complete");
    assert.equal(completed.phase, "complete");
    assert.equal(completed.stopReason, null);
    assert.equal(completed.closedAt, 4_000);
    assert.deepEqual(completed.history, completedBefore.history);
    assert.equal(completed.history.some((event) => event.type === "cleared"), false);

    // Unmet goal.
    const unmetStorage = new MemoryStorage();
    await createApprovedGoal(unmetStorage);
    await completeGoalCycle(unmetStorage, {
      sessionID: SESSION,
      status: "unmet",
      blocker: "Missing credentials",
      now: 5_000,
    });
    const unmetBefore = (await loadGoal(unmetStorage, SESSION))!;
    await clearGoalCycle(unmetStorage, { sessionID: SESSION, now: 9_000 });
    const unmet = (await loadArchive(unmetStorage, SESSION))[0]!.goal;
    assert.equal(unmet.status, "unmet");
    assert.equal(unmet.phase, "unmet");
    assert.equal(unmet.stopReason, "unmet");
    assert.equal(unmet.closedAt, 5_000);
    assert.deepEqual(unmet.history, unmetBefore.history);
    assert.equal(unmet.history.some((event) => event.type === "cleared"), false);

    // User-interrupted cancellation keeps its phase, stopReason, closedAt, and history.
    const interruptedStorage = new MemoryStorage();
    await createApprovedGoal(interruptedStorage);
    await stopGoalCycle(interruptedStorage, { sessionID: SESSION, reason: "interrupted", now: 6_000 });
    const interruptedBefore = (await loadGoal(interruptedStorage, SESSION))!;
    await clearGoalCycle(interruptedStorage, { sessionID: SESSION, now: 9_000 });
    const interrupted = (await loadArchive(interruptedStorage, SESSION))[0]!.goal;
    assert.equal(interrupted.status, "cancelled");
    assert.equal(interrupted.phase, "implementing");
    assert.equal(interrupted.stopReason, "interrupted");
    assert.equal(interrupted.closedAt, 6_000);
    assert.equal(isResumableGoal(interrupted), true);
    assert.deepEqual(interrupted.history, interruptedBefore.history);
    assert.equal(interrupted.history.some((event) => event.type === "cleared"), false);
  });

  it("bounds the archive to 25 entries and lifecycle history to 100 events", async () => {
    const storage = new MemoryStorage();
    for (let index = 0; index < MAX_ARCHIVE_ENTRIES + 5; index += 1) {
      await startGoalCycle(storage, {
        sessionID: SESSION,
        objective: `Goal ${index}`,
        id: `goal-${index}`,
        now: 1_000 + index,
      });
    }
    // Current goal is the last one; archive holds the previous 25 newest first.
    const archive = await loadArchive(storage, SESSION);
    assert.equal(archive.length, MAX_ARCHIVE_ENTRIES);
    assert.equal(archive[0]?.goal.id, `goal-${MAX_ARCHIVE_ENTRIES + 3}`);
    assert.equal(archive.at(-1)?.goal.id, "goal-4");

    const storage2 = new MemoryStorage();
    await createApprovedGoal(storage2, { max_cycles: null });
    for (let cycle = 1; cycle <= 120; cycle += 1) {
      await recordGoalCycle(storage2, {
        sessionID: SESSION,
        summary: `cycle ${cycle}`,
        checksPassed: true,
        materialIssues: 0,
        now: 10_000 + cycle,
      });
    }
    const goal = (await loadGoal(storage2, SESSION))!;
    assert.equal(goal.cycle, 120);
    assert.equal(goal.history.length, MAX_HISTORY_EVENTS);
    assert.equal(goal.history.at(-1)?.type, "cycle_recorded");
    assert.equal(goal.status, "active");
  });
});

describe("auto-continuation evaluation", () => {
  it("skips when auto_continue is off, the goal is not active, approval is pending, or the phase is not continuable", async () => {
    const storage = new MemoryStorage();
    const { goal, options: opts } = await createApprovedGoal(storage);
    assert.deepEqual(evaluateAutoContinuation(goal, options({ auto_continue: false }), 2_000), {
      action: "skip",
      reason: "auto_continue_disabled",
    });
    assert.deepEqual(evaluateAutoContinuation({ ...goal, status: "paused" }, opts, 2_000), {
      action: "skip",
      reason: "status_paused",
    });
    assert.deepEqual(evaluateAutoContinuation({ ...goal, plan: { ...goal.plan, approved: false } }, opts, 2_000), {
      action: "skip",
      reason: "awaiting_approval",
    });
    assert.deepEqual(evaluateAutoContinuation({ ...goal, phase: "awaiting_approval" }, opts, 2_000), {
      action: "skip",
      reason: "awaiting_user",
    });
    assert.deepEqual(evaluateAutoContinuation(goal, opts, 2_000), { action: "continue" });
  });

  it("budget-limits on max_auto_turns, max_duration_seconds, and max_cycles", async () => {
    const storage = new MemoryStorage();
    const { goal } = await createApprovedGoal(storage, { max_auto_turns: 2, max_duration_seconds: 60 }, 1_000);
    const opts2 = options({ max_auto_turns: 2, max_duration_seconds: 60 });

    const maxTurns = evaluateAutoContinuation({ ...goal, autoTurns: 2 }, opts2, 3_000);
    assert.equal(maxTurns.action, "pause");
    if (maxTurns.action === "pause") {
      assert.equal(maxTurns.status, "budgetLimited");
      assert.equal(maxTurns.stopReason, "max_auto_turns");
      assert.equal(maxTurns.wrapUp, "budget");
    }

    const tooLong = evaluateAutoContinuation(goal, opts2, 1_000 + 60_000);
    assert.equal(tooLong.action, "pause");
    if (tooLong.action === "pause") {
      assert.equal(tooLong.stopReason, "max_duration_seconds");
      assert.equal(tooLong.status, "budgetLimited");
    }

    const opts3 = options({ max_cycles: 2 });
    const maxCycles = evaluateAutoContinuation(
      {
        ...goal,
        maxCycles: 2,
        cycle: 2,
        cycles: [
          {
            cycle: 2,
            summary: "still failing",
            checksPassed: false,
            verificationSummary: null,
            materialIssues: 0,
            blockers: [],
            timestamp: 2_000,
          },
        ],
      },
      opts3,
      3_000,
    );
    assert.equal(maxCycles.action, "pause");
    if (maxCycles.action === "pause") assert.equal(maxCycles.stopReason, "max_cycles");

    // When the exit gate is already met at the cycle cap, the coordinator may still complete.
    const gateMet = evaluateAutoContinuation(
      {
        ...goal,
        maxCycles: 2,
        cycle: 2,
        cycles: [
          {
            cycle: 2,
            summary: "done",
            checksPassed: true,
            verificationSummary: "all green",
            materialIssues: 0,
            blockers: [],
            timestamp: 2_000,
          },
        ],
      },
      opts3,
      3_000,
    );
    assert.deepEqual(gateMet, { action: "continue" });
  });

  it("tracks no-progress turns and pauses when the limit is reached", async () => {
    const storage = new MemoryStorage();
    const { goal, options: opts } = await createApprovedGoal(storage);
    const tracked = { ...goal, lastContinuationAt: 5_000, updatedAt: 5_000, noProgressTurns: 0 };
    accountContinuationProgress(tracked);
    assert.equal(tracked.noProgressTurns, 1);
    accountContinuationProgress(tracked);
    assert.equal(tracked.noProgressTurns, 2);

    const decision = evaluateAutoContinuation(tracked, opts, 9_000);
    assert.equal(decision.action, "pause");
    if (decision.action === "pause") {
      assert.equal(decision.status, "paused");
      assert.equal(decision.stopReason, "no_progress");
      assert.equal(decision.wrapUp, "no_progress");
    }

    // Any goal change after the last continuation resets the counter.
    tracked.updatedAt = 6_000;
    accountContinuationProgress(tracked);
    assert.equal(tracked.noProgressTurns, 0);
    assert.deepEqual(evaluateAutoContinuation(tracked, opts, 9_000), { action: "continue" });
  });

  it("pauses after max_prompt_failures", async () => {
    const storage = new MemoryStorage();
    const { goal, options: opts } = await createApprovedGoal(storage);
    const decision = evaluateAutoContinuation({ ...goal, continuationFailures: 3 }, opts, 3_000);
    assert.equal(decision.action, "pause");
    if (decision.action === "pause") {
      assert.equal(decision.stopReason, "continuation_failed");
      assert.equal(decision.status, "paused");
    }
  });

  it("stamps and restores continuation metadata without touching updatedAt", async () => {
    const storage = new MemoryStorage();
    const { goal } = await createApprovedGoal(storage);
    const updatedAt = goal.updatedAt;
    const stamp = { autoTurns: goal.autoTurns, lastContinuationAt: goal.lastContinuationAt };
    stampContinuationSent(goal, 7_777);
    assert.equal(goal.autoTurns, 1);
    assert.equal(goal.lastContinuationAt, 7_777);
    assert.equal(goal.updatedAt, updatedAt);
    assert.equal(goal.history.at(-1)?.type, "continuation");
    restoreContinuationStamp(goal, stamp);
    assert.equal(goal.autoTurns, 0);
    assert.equal(goal.lastContinuationAt, null);
    assert.equal(goal.history.at(-1)?.type, "plan_approved");
  });
});

describe("formatContinuationPrompt", () => {
  it("instructs complete_goal_cycle with evidence when the exit gate is met", async () => {
    const storage = new MemoryStorage();
    await createApprovedGoal(storage);
    const { goal: gateMet } = await recordGoalCycle(storage, {
      sessionID: SESSION,
      summary: "Implemented feature X and fixed review findings",
      checksPassed: true,
      verificationSummary: "npm test and npm run typecheck passed",
      materialIssues: 0,
      now: 3_000,
    });
    assert.equal(isExitGateMet(gateMet), true);
    const prompt = formatContinuationPrompt(gateMet);
    assert.match(prompt, /The exit gate is met for goal goal-1/);
    assert.match(prompt, /Phase: implementing \| Cycle 1 of unlimited/);
    assert.match(prompt, /Objective: Ship feature X/);
    assert.match(prompt, /Acceptance criteria:/);
    assert.match(prompt, /All tests pass/);
    assert.match(prompt, /Verification commands:/);
    assert.match(prompt, /npm test/);
    assert.match(prompt, /Latest cycle \(#1\): checksPassed=true, materialIssues=0/);
    assert.match(prompt, /Implemented feature X and fixed review findings/);
    assert.match(prompt, /npm test and npm run typecheck passed/);
    assert.match(prompt, /Call `complete_goal_cycle` with `status: "complete"` and concrete `evidence`/);
    assert.match(prompt, /verification results, review outcome, and acceptance-criteria coverage/);
    assert.doesNotMatch(prompt, /Continue the active goal cycle/);
    assert.doesNotMatch(prompt, /Implement or fix/i);
    assert.doesNotMatch(prompt, /start Cycle 1/i);
    assert.doesNotMatch(prompt, /Launch a fresh/i);
    assert.doesNotMatch(prompt, /keep cycling/i);
    assert.doesNotMatch(prompt, /Next step: Implement/);
    assert.doesNotMatch(prompt, /record_goal_cycle/);
  });

  it("treats a clean passing cycle as gate-met when review is skipped", async () => {
    const storage = new MemoryStorage();
    await createApprovedGoal(storage);
    const { goal: recorded } = await recordGoalCycle(storage, {
      sessionID: SESSION,
      summary: "Done without reviewers",
      checksPassed: true,
      verificationSummary: "all checks passed",
      materialIssues: 2,
      now: 3_000,
    });
    const skipReviewGoal: GoalCycleState = {
      ...recorded,
      models: { ...recorded.models, skipReview: true },
    };
    assert.equal(isExitGateMet(skipReviewGoal), true);
    const prompt = formatContinuationPrompt(skipReviewGoal);
    assert.match(prompt, /The exit gate is met/);
    assert.match(prompt, /Call `complete_goal_cycle` with `status: "complete"`/);
    assert.doesNotMatch(prompt, /Implement or fix/i);
    assert.doesNotMatch(prompt, /keep cycling/i);
    assert.doesNotMatch(prompt, /open blockers remain/i);
  });

  it("defers completion when checks pass but the latest cycle has open blockers", async () => {
    const storage = new MemoryStorage();
    await createApprovedGoal(storage);
    const { goal: recorded } = await recordGoalCycle(storage, {
      sessionID: SESSION,
      summary: "Checks and review clean, waiting on production access",
      checksPassed: true,
      verificationSummary: "all checks passed",
      materialIssues: 0,
      blockers: ["awaiting external credential"],
      now: 3_000,
    });
    assert.equal(isExitGateMet(recorded), true);
    const prompt = formatContinuationPrompt(recorded);
    assert.match(prompt, /The exit gate checks passed, but open blockers remain for goal goal-1/);
    assert.match(prompt, /Latest cycle \(#1\): checksPassed=true, materialIssues=0/);
    assert.match(prompt, /Open blockers: awaiting external credential/);
    assert.match(prompt, /Resolve every open blocker and re-verify before completing/);
    assert.match(prompt, /Resolve each open blocker listed above and re-verify/);
    assert.match(prompt, /`complete_goal_cycle` with `status: "complete"` and concrete `evidence`/);
    assert.match(prompt, /`complete_goal_cycle` with `status: "unmet"` and a `blocker`/);
    assert.match(prompt, /Do not start another implement\/fix\/review cycle by default/);
    assert.doesNotMatch(prompt, /exit gate is already met/i);
    assert.doesNotMatch(prompt, /The exit gate is met/);
    assert.doesNotMatch(prompt, /do not start another pass/i);
    assert.doesNotMatch(prompt, /Next step: Implement/);
    assert.doesNotMatch(prompt, /start Cycle 1/i);
    assert.doesNotMatch(prompt, /Launch a fresh/i);
    assert.doesNotMatch(prompt, /keep cycling/i);
  });

  it("keeps gate-unmet next-step guidance when no cycle is recorded", async () => {
    const storage = new MemoryStorage();
    const { goal } = await createApprovedGoal(storage);
    assert.equal(isExitGateMet(goal), false);
    const prompt = formatContinuationPrompt(goal);
    assert.match(prompt, /\[goal-cycle\] Continue the active goal cycle/);
    assert.match(prompt, /Latest cycle: none recorded yet — start Cycle 1 \(implement → verify → review\)\./);
    assert.match(prompt, /Next step: Implement or fix the confirmed issues/);
    assert.match(prompt, /keep cycling until the exit gate passes/);
    assert.doesNotMatch(prompt, /The exit gate is met/);
    assert.doesNotMatch(prompt, /exit gate is already met/i);
  });

  it("keeps gate-unmet next-step guidance when checks fail or material issues remain", async () => {
    const storage = new MemoryStorage();
    await createApprovedGoal(storage);
    const { goal: failedChecks } = await recordGoalCycle(storage, {
      sessionID: SESSION,
      summary: "Tests still failing",
      checksPassed: false,
      verificationSummary: "1 failing test",
      now: 3_000,
    });
    assert.equal(isExitGateMet(failedChecks), false);
    const failedPrompt = formatContinuationPrompt(failedChecks);
    assert.match(failedPrompt, /Latest cycle \(#1\): checksPassed=false/);
    assert.match(failedPrompt, /Next step: Implement or fix the confirmed issues/);
    assert.match(failedPrompt, /keep cycling until the exit gate passes/);
    assert.match(failedPrompt, /Call `complete_goal_cycle` with `status: "complete"` and `evidence` only when the exit gate is met/);
    assert.doesNotMatch(failedPrompt, /The exit gate is met/);
    assert.doesNotMatch(failedPrompt, /exit gate is already met/i);

    const { goal: materialIssues } = await recordGoalCycle(storage, {
      sessionID: SESSION,
      summary: "Fixed tests but review found an issue",
      checksPassed: true,
      verificationSummary: "all checks pass",
      materialIssues: 1,
      now: 4_000,
    });
    assert.equal(isExitGateMet(materialIssues), false);
    const issuesPrompt = formatContinuationPrompt(materialIssues);
    assert.match(issuesPrompt, /Latest cycle \(#2\): checksPassed=true, materialIssues=1/);
    assert.match(issuesPrompt, /Next step: Implement or fix the confirmed issues/);
    assert.match(issuesPrompt, /keep cycling until the exit gate passes/);
    assert.doesNotMatch(issuesPrompt, /The exit gate is met/);
    assert.doesNotMatch(issuesPrompt, /exit gate is already met/i);
  });

  it("preserves phase-specific gate-unmet next steps for verifying and reviewing", async () => {
    const storage = new MemoryStorage();
    const { goal } = await createApprovedGoal(storage);
    const { goal: recorded } = await recordGoalCycle(storage, {
      sessionID: SESSION,
      summary: "Needs another pass",
      checksPassed: false,
      now: 3_000,
    });
    const verifyingPrompt = formatContinuationPrompt({ ...recorded, phase: "verifying" });
    assert.match(verifyingPrompt, /Next step: Run every verification command from the approved plan/);
    assert.match(verifyingPrompt, /keep cycling until the exit gate passes/);
    const reviewingPrompt = formatContinuationPrompt({ ...recorded, phase: "reviewing" });
    assert.match(reviewingPrompt, /Next step: Launch a fresh `reviewer` subagent session/);
    assert.match(reviewingPrompt, /keep cycling until the exit gate passes/);
    assert.equal(isExitGateMet({ ...goal, phase: "reviewing", cycle: 1, cycles: recorded.cycles }), false);
  });
});

describe("formatWrapUpPrompt", () => {
  type WrapUpKindMatchesRuntime =
    WrapUpKind extends ContinuationWrapUp
      ? ContinuationWrapUp extends WrapUpKind
        ? true
        : false
      : false;
  const wrapUpKindMatchesRuntime: WrapUpKindMatchesRuntime = true;

  it("keeps WrapUpKind aligned with every runtime ContinuationWrapUp value", () => {
    assert.equal(wrapUpKindMatchesRuntime, true);
  });

  it("formats the budget wrap-up guidance for budget-limited pauses", async () => {
    const storage = new MemoryStorage();
    const { goal } = await createApprovedGoal(storage);
    const prompt = formatWrapUpPrompt({ ...goal, status: "budgetLimited", stopReason: "max_auto_turns" }, "budget");
    assert.match(prompt, /\[goal-cycle\] The goal cycle for goal goal-1 was paused automatically/);
    assert.match(prompt, /Reason: max_auto_turns \(implementing, cycle 0\)\./);
    assert.match(prompt, /The goal-cycle budget is exhausted\. Do not start new cycles\./);
    assert.match(prompt, /completed cycles, files changed, verification status, and remaining work/);
    assert.match(prompt, /`\/goal-cycle resume` \(which resets the auto-turn and duration budgets\)/);
    assert.match(prompt, /Do not call `complete_goal_cycle` unless the exit gate is actually satisfied\./);
    assert.doesNotMatch(prompt, /Continuing automatically is not converging/);
    assert.doesNotMatch(prompt, /could not deliver automatic continuation prompts/);
  });

  it("formats the no_progress wrap-up guidance", async () => {
    const storage = new MemoryStorage();
    const { goal } = await createApprovedGoal(storage);
    const prompt = formatWrapUpPrompt({ ...goal, status: "paused", stopReason: "no_progress" }, "no_progress");
    assert.match(prompt, /Reason: no_progress \(implementing, cycle 0\)\./);
    assert.match(prompt, /Continuing automatically is not converging\. Do not start another cycle\./);
    assert.match(prompt, /Explain the repeating blocker or failure, what was tried/);
    assert.match(prompt, /`update_goal_cycle_status` \(action `resume`\) or `\/goal-cycle resume`/);
    assert.doesNotMatch(prompt, /budget is exhausted/);
    assert.doesNotMatch(prompt, /could not deliver automatic continuation prompts/);
  });

  it("formats the continuation_failed wrap-up guidance", async () => {
    const storage = new MemoryStorage();
    const { goal } = await createApprovedGoal(storage);
    const prompt = formatWrapUpPrompt(
      { ...goal, status: "paused", stopReason: "continuation_failed" },
      "continuation_failed",
    );
    assert.match(prompt, /Reason: continuation_failed \(implementing, cycle 0\)\./);
    assert.match(prompt, /The plugin could not deliver automatic continuation prompts, so it stopped retrying\./);
    assert.match(prompt, /Tell the user to continue manually with `\/goal-cycle resume`\./);
    assert.doesNotMatch(prompt, /budget is exhausted/);
    assert.doesNotMatch(prompt, /not converging/);
  });

  it("interpolates a custom command name and falls back to the kind when stopReason is unset", async () => {
    const storage = new MemoryStorage();
    const { goal } = await createApprovedGoal(storage);
    const prompt = formatWrapUpPrompt({ ...goal, stopReason: null }, "no_progress", "goal");
    assert.match(prompt, /Reason: no_progress/);
    assert.match(prompt, /`\/goal resume`/);
    assert.doesNotMatch(prompt, /\/goal-cycle/);
  });
});

describe("status transition helpers", () => {
  it("keeps lastStatus, closedAt, updatedAt, and history in sync", async () => {
    const storage = new MemoryStorage();
    const { goal } = await createApprovedGoal(storage);
    transitionGoalStatus(goal, "paused", { stopReason: "awaiting_user", type: "paused", detail: "waiting", now: 4_000 });
    assert.equal(goal.status, "paused");
    assert.equal(goal.lastStatus, "active");
    assert.equal(goal.closedAt, null);
    assert.equal(goal.updatedAt, 4_000);
    transitionGoalStatus(goal, "cancelled", { stopReason: "interrupted", type: "interrupted", detail: "user", now: 5_000 });
    assert.equal(goal.lastStatus, "paused");
    assert.equal(goal.closedAt, 5_000);
    transitionGoalStatus(goal, "active", { stopReason: null, type: "resumed", detail: "resume", now: 6_000 });
    assert.equal(goal.lastStatus, "cancelled");
    assert.equal(goal.closedAt, null);
    assert.equal(goal.stopReason, null);
  });

  it("shouldHaveInstructions is true only for non-closed goals", async () => {
    const storage = new MemoryStorage();
    const { goal } = await createApprovedGoal(storage);
    assert.equal(shouldHaveInstructions(goal), true);
    assert.equal(shouldHaveInstructions(null), false);
    assert.equal(shouldHaveInstructions({ ...goal, status: "paused" }), true);
    assert.equal(shouldHaveInstructions({ ...goal, status: "budgetLimited" }), true);
    assert.equal(shouldHaveInstructions({ ...goal, status: "complete" }), false);
    assert.equal(shouldHaveInstructions({ ...goal, status: "unmet" }), false);
    assert.equal(shouldHaveInstructions({ ...goal, status: "cancelled" }), false);
  });
});
