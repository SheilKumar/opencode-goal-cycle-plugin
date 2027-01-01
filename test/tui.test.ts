import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { GoalCycleRpcClient, GoalCycleUpdatedEventData } from "../src/rpc.ts";
import { createGoalCycleState, recordGoalCycle, approveGoalPlan, startGoalCycle } from "../src/state.ts";
import {
  createSidebarModel,
  resolveCurrentSessionID,
  setup as setupTui,
  GoalCycleTuiController,
  type TuiContext,
} from "../src/tui.ts";
import { parseGoalCycleOptions, type GoalCycleArchiveEntry, type GoalCycleState } from "../src/types.ts";
import {
  buildGoalDetailView,
  buildPromptStatusView,
  buildSidebarView,
  formatElapsed,
  formatGoalCycleHistory,
  formatGoalCycleStatus,
  formatModelsLine,
  goalStatusBadge,
  isGoalVisibleInSidebar,
  promptStatusLabel,
  RECENT_CLOSED_WINDOW_MS,
  SIDEBAR_DETAIL_MAX_CHARS,
} from "../src/view.ts";
import { MemoryStorage } from "./helpers.ts";

const SESSION = "ses_tui";

function makeGoal(overrides: Partial<GoalCycleState> = {}): GoalCycleState {
  const base = createGoalCycleState({
    sessionID: SESSION,
    objective: "Ship the sidebar widget",
    id: "goal-tui-1",
    now: 10_000,
  });
  return { ...base, ...overrides };
}

function cycleRecord(overrides: Partial<GoalCycleState["cycles"][number]> = {}) {
  return {
    cycle: 1,
    summary: "Implemented widget",
    checksPassed: true,
    verificationSummary: "npm test passed",
    materialIssues: 0,
    blockers: [],
    timestamp: 20_000,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

describe("formatElapsed", () => {
  it("formats seconds, minutes, and hours", () => {
    assert.equal(formatElapsed(0), "0s");
    assert.equal(formatElapsed(-500), "0s");
    assert.equal(formatElapsed(999), "0s");
    assert.equal(formatElapsed(1_000), "1s");
    assert.equal(formatElapsed(59_999), "59s");
    assert.equal(formatElapsed(60_000), "1m 00s");
    assert.equal(formatElapsed(65_000), "1m 05s");
    assert.equal(formatElapsed(3_600_000), "1h 00m");
    assert.equal(formatElapsed(3_725_000), "1h 02m");
  });
});

describe("buildSidebarView", () => {
  const NOW = 100_000;

  it("returns null for no goal and hides goals closed long ago", () => {
    assert.equal(buildSidebarView(null, NOW), null);
    const old = makeGoal({ status: "complete", phase: "complete", closedAt: NOW - RECENT_CLOSED_WINDOW_MS - 1, activeSince: 0 });
    assert.equal(buildSidebarView(old, NOW), null);
    assert.equal(isGoalVisibleInSidebar(old, NOW), false);

    const recent = makeGoal({
      status: "complete",
      phase: "complete",
      closedAt: NOW - RECENT_CLOSED_WINDOW_MS + 1_000,
      activeSince: 0,
      completionEvidence: "All green",
    });
    const view = buildSidebarView(recent, NOW);
    assert.ok(view);
    assert.equal(view.status, "complete");
    assert.equal(view.color, "complete");
    assert.equal(view.badge, "COMPLETE");
    assert.equal(view.header, "Goal Cycle · COMPLETE");
    assert.equal(view.detailLine, "Complete: All green");
    assert.equal(view.detailLine2, null);
    assert.equal(isGoalVisibleInSidebar(recent, NOW), true);
  });

  it("renders an active planning goal with objective, models, and cycle counter", () => {
    const goal = makeGoal({
      phase: "awaiting_approval",
      models: { implementers: ["claude-sonnet", "gpt-6"], reviewers: ["deepseek-v4"], skipReview: false },
      activeSince: NOW - 15_000,
    });
    const view = buildSidebarView(goal, NOW);
    assert.ok(view);
    assert.equal(view.status, "active");
    assert.equal(view.color, "active");
    assert.equal(view.badge, "ACTIVE");
    assert.equal(view.phase, "awaiting approval");
    assert.equal(view.summaryLine, "awaiting approval · Cycle 0 · 15s");
    assert.equal(view.modelsLine, "Impl: claude-sonnet, gpt-6 · Rev: deepseek-v4");
    assert.equal(view.detailLine, "Objective: Ship the sidebar widget");
    assert.equal(view.detailLine2, null);
  });

  it("shows cycle count, auto-turns, elapsed time, and latest cycle summary while implementing", () => {
    const goal = makeGoal({
      phase: "implementing",
      cycle: 2,
      autoTurns: 3,
      activeSince: NOW - 80_000,
      models: { implementers: ["impl-a"], reviewers: [], skipReview: true },
      cycles: [cycleRecord(), cycleRecord({ cycle: 2, summary: "Fixed review findings" })],
    });
    const view = buildSidebarView(goal, NOW);
    assert.ok(view);
    assert.equal(view.phase, "implementing");
    assert.equal(view.summaryLine, "implementing · Cycle 2 · 3 auto-turns · 1m 20s");
    assert.equal(view.modelsLine, "Impl: impl-a · Rev: skipped");
    assert.equal(view.detailLine, "Cycle 2: Fixed review findings");
    assert.equal(view.detailLine2, null);
  });

  it("shows failing checks and open material issues as secondary detail", () => {
    const failing = makeGoal({
      phase: "verifying",
      cycle: 1,
      cycles: [cycleRecord({ checksPassed: false, blockers: ["auth test fails"] })],
    });
    const failingView = buildSidebarView(failing, NOW);
    assert.equal(failingView?.detailLine, "Cycle 1: Implemented widget");
    assert.equal(failingView?.detailLine2, "Checks failing · 1 blocker(s)");

    const issues = makeGoal({
      phase: "reviewing",
      cycle: 1,
      cycles: [cycleRecord({ materialIssues: 2 })],
    });
    assert.equal(buildSidebarView(issues, NOW)?.detailLine2, "2 material issue(s) open");
  });

  it("shows paused, budget/usage limited, unmet, and cancelled states with stop reasons", () => {
    const paused = makeGoal({
      status: "paused",
      stopReason: "stuck_loop",
      phase: "implementing",
      cycle: 2,
      cycles: [cycleRecord({ cycle: 2, summary: "Same failure again" })],
    });
    const pausedView = buildSidebarView(paused, NOW);
    assert.ok(pausedView);
    assert.equal(pausedView.badge, "PAUSED");
    assert.equal(pausedView.phase, "paused");
    assert.equal(pausedView.color, "paused");
    assert.equal(pausedView.summaryLine.startsWith("paused · Cycle 2"), true);
    assert.equal(pausedView.detailLine, "Paused: stuck_loop");
    assert.equal(pausedView.detailLine2, "Cycle 2: Same failure again");

    const limited = makeGoal({ status: "budgetLimited", stopReason: "max_auto_turns", phase: "implementing" });
    const limitedView = buildSidebarView(limited, NOW);
    assert.equal(limitedView?.badge, "BUDGET LIMITED");
    assert.equal(limitedView?.color, "limited");
    assert.equal(limitedView?.detailLine, "Limited: max_auto_turns");
    assert.equal(limitedView?.detailLine2, "Objective: Ship the sidebar widget");

    const usage = makeGoal({ status: "usageLimited", stopReason: "usage_limit" });
    assert.equal(buildSidebarView(usage, NOW)?.badge, "USAGE LIMITED");

    const unmet = makeGoal({ status: "unmet", phase: "unmet", blocker: "Missing API credentials" });
    const unmetView = buildSidebarView(unmet, NOW);
    assert.equal(unmetView?.badge, "UNMET");
    assert.equal(unmetView?.color, "unmet");
    assert.equal(unmetView?.detailLine, "Unmet: Missing API credentials");

    const cancelled = makeGoal({ status: "cancelled", phase: "cancelled", stopReason: "interrupted" });
    const cancelledView = buildSidebarView(cancelled, NOW);
    assert.equal(cancelledView?.badge, "CANCELLED");
    assert.equal(cancelledView?.detailLine, "Cancelled: interrupted");
    assert.equal(cancelledView?.detailLine2, "Objective: Ship the sidebar widget");
  });

  it("truncates long detail lines cleanly", () => {
    const goal = makeGoal({
      phase: "implementing",
      cycle: 1,
      cycles: [cycleRecord({ summary: "x".repeat(300) })],
    });
    const view = buildSidebarView(goal, NOW);
    assert.ok(view);
    assert.equal(view.detailLine.length, SIDEBAR_DETAIL_MAX_CHARS);
    assert.equal(view.detailLine.endsWith("…"), true);

    const longObjective = makeGoal({ objective: "Implement   a\nvery\tlong objective ".repeat(20) });
    const objectiveView = buildSidebarView(longObjective, NOW);
    assert.ok(objectiveView);
    assert.equal(objectiveView.detailLine.length <= SIDEBAR_DETAIL_MAX_CHARS, true);
    assert.equal(objectiveView.detailLine.includes("\n"), false);
    assert.equal(objectiveView.detailLine.endsWith("…"), true);
  });

  it("formats model and badge helpers", () => {
    assert.equal(goalStatusBadge("budgetLimited"), "BUDGET LIMITED");
    assert.equal(goalStatusBadge("usageLimited"), "USAGE LIMITED");
    assert.equal(goalStatusBadge("active"), "ACTIVE");
    const goal = makeGoal({ models: { implementers: [], reviewers: ["rev-a"], skipReview: false } });
    assert.equal(formatModelsLine(goal), "Impl: (unset) · Rev: rev-a");
  });
});

describe("prompt-footer status and detail dialog views", () => {
  const NOW = 100_000;

  it("builds the compact status + key progress pill", () => {
    assert.equal(promptStatusLabel("active"), "goal");
    assert.equal(promptStatusLabel("paused"), "goal paused");
    assert.equal(promptStatusLabel("budgetLimited"), "goal limited");
    assert.equal(promptStatusLabel("usageLimited"), "goal limited");
    assert.equal(promptStatusLabel("complete"), "goal met");
    assert.equal(promptStatusLabel("unmet"), "goal unmet");
    assert.equal(promptStatusLabel("cancelled"), "goal cancelled");

    assert.equal(buildPromptStatusView(null, NOW), null);

    const active = makeGoal({ phase: "implementing", cycle: 2, activeSince: NOW - 80_000 });
    const activeView = buildPromptStatusView(active, NOW);
    assert.ok(activeView);
    assert.equal(activeView.text, "◎ goal · implementing · cycle 2 · 1m 20s");
    assert.equal(activeView.color, "active");

    const paused = makeGoal({ status: "paused", phase: "verifying", cycle: 1, activeSince: NOW - 5_000 });
    assert.equal(buildPromptStatusView(paused, NOW)?.text, "◎ goal paused · verifying · cycle 1 · 5s");

    const complete = makeGoal({ status: "complete", phase: "complete", cycle: 3, activeSince: NOW - 65_000 });
    assert.equal(buildPromptStatusView(complete, NOW)?.text, "◎ goal met · cycle 3 · 1m 05s");
    assert.equal(buildPromptStatusView(complete, NOW)?.color, "complete");

    const old = makeGoal({
      status: "complete",
      phase: "complete",
      closedAt: NOW - RECENT_CLOSED_WINDOW_MS - 1,
      activeSince: 0,
    });
    assert.equal(buildPromptStatusView(old, NOW), null);
  });

  it("builds the detail dialog view with status, progress, models, latest cycle, and actions", () => {
    const goal = makeGoal({
      phase: "implementing",
      cycle: 2,
      autoTurns: 3,
      activeSince: NOW - 80_000,
      models: { implementers: ["impl-a"], reviewers: ["rev-b"], skipReview: false },
      plan: {
        approved: true,
        approvedAt: 11_000,
        criteria: ["tests pass", "typecheck passes"],
        verificationCommands: ["npm test"],
        summary: "Plan",
      },
      cycles: [
        cycleRecord({ cycle: 1 }),
        cycleRecord({ cycle: 2, summary: "Fixed review findings", materialIssues: 1, checksPassed: false }),
      ],
    });
    const view = buildGoalDetailView(goal, NOW);
    assert.equal(view.header, "Goal Cycle · ACTIVE");
    assert.equal(view.statusLine, "Status: active · Phase: implementing");
    assert.equal(view.objective, "Ship the sidebar widget");
    assert.equal(view.canPause, true);
    assert.equal(view.canResume, false);
    assert.equal(view.canClear, true);
    assert.match(view.lines[0] ?? "", /Cycle 2 \(max unlimited\) · Auto-turns 3\/25 · Elapsed 1m 20s/);
    assert.match(view.lines[1] ?? "", /Impl: impl-a · Rev: rev-b/);
    assert.match(view.lines[2] ?? "", /Plan: approved · 2 acceptance criteria · 1 verification command/);
    assert.match(view.lines[3] ?? "", /Latest cycle \(#2\): checks failed · 1 material issue\(s\) · Fixed review findings/);

    const paused = makeGoal({ status: "paused", stopReason: "stuck_loop", phase: "implementing" });
    const pausedView = buildGoalDetailView(paused, NOW);
    assert.equal(pausedView.canPause, false);
    assert.equal(pausedView.canResume, true);
    assert.match(pausedView.lines.at(-1) ?? "", /Stop reason: stuck_loop/);

    const complete = makeGoal({ status: "complete", phase: "complete", completionEvidence: "All green" });
    const completeView = buildGoalDetailView(complete, NOW);
    assert.equal(completeView.canResume, false);
    assert.match(completeView.lines.at(-1) ?? "", /Evidence: All green/);
  });
});

describe("full text reports", () => {
  it("formats status and history reports", () => {
    const goal = makeGoal({
      plan: { approved: true, approvedAt: 11_000, criteria: ["criterion"], verificationCommands: ["npm test"], summary: "Plan" },
      cycle: 1,
      cycles: [cycleRecord()],
    });
    const status = formatGoalCycleStatus(goal, 50_000);
    assert.match(status, /Goal cycle: Ship the sidebar widget/);
    assert.match(status, /Status: active \| Phase: selecting_models/);
    assert.match(status, /1\. criterion/);
    assert.match(status, /- npm test/);
    assert.match(status, /#1 .* checks=passed, review=clean/);

    assert.equal(formatGoalCycleStatus(null, 0), "No goal cycle is recorded for this session.");

    const archived: GoalCycleArchiveEntry[] = [{ goal: { ...goal, status: "cancelled", phase: "cancelled" }, archivedAt: 60_000, reason: "replaced" }];
    const history = formatGoalCycleHistory(goal, archived, 70_000);
    assert.match(history, /Current: Ship the sidebar widget/);
    assert.match(history, /Archived \(1, newest first\)/);
    assert.match(history, /archived as "replaced"/);
    assert.match(formatGoalCycleHistory(null, [], 0), /Current: \(none\)/);
  });
});

// ---------------------------------------------------------------------------
// RPC sync controller
// ---------------------------------------------------------------------------

interface FakeRpcState {
  goal: GoalCycleState | null;
  archived: GoalCycleArchiveEntry[];
  calls: Array<{ method: string; input: unknown }>;
  handlers: Array<(event: { type: string; data: GoalCycleUpdatedEventData }) => void>;
  unsubscribed: number;
  getCount: number;
  getError: Error | null;
  resumeResult: { goal: GoalCycleState | null; error?: string } | null;
  clearResult: { cleared: boolean };
}

function createFakeRpc() {
  const state: FakeRpcState = {
    goal: null,
    archived: [],
    calls: [],
    handlers: [],
    unsubscribed: 0,
    getCount: 0,
    getError: null,
    resumeResult: null,
    clearResult: { cleared: true },
  };
  const rpc: GoalCycleRpcClient = {
    get: async (input) => {
      state.calls.push({ method: "get", input });
      state.getCount += 1;
      if (state.getError) throw state.getError;
      return { goal: state.goal };
    },
    history: async (input) => {
      state.calls.push({ method: "history", input });
      if (state.getError) throw state.getError;
      return { current: state.goal, archived: state.archived };
    },
    pause: async (input) => {
      state.calls.push({ method: "pause", input });
      if (state.goal) {
        state.goal = { ...state.goal, status: "paused", stopReason: input.reason ?? "user_paused" };
      }
      return { goal: state.goal };
    },
    resume: async (input) => {
      state.calls.push({ method: "resume", input });
      if (state.resumeResult) return state.resumeResult;
      if (state.goal) state.goal = { ...state.goal, status: "active", stopReason: null, closedAt: null };
      return { goal: state.goal };
    },
    stop: async (input) => {
      state.calls.push({ method: "stop", input });
      if (state.goal) {
        state.goal = { ...state.goal, status: "cancelled", phase: "cancelled", stopReason: input.reason ?? "user_stopped" };
      }
      return { goal: state.goal };
    },
    clear: async (input) => {
      state.calls.push({ method: "clear", input });
      if (state.clearResult.cleared) state.goal = null;
      return state.clearResult;
    },
    events: {
      on: (_name, handler) => {
        state.handlers.push(handler as (event: { type: string; data: GoalCycleUpdatedEventData }) => void);
        return () => {
          state.unsubscribed += 1;
          state.handlers = state.handlers.filter((candidate) => candidate !== handler);
        };
      },
      subscribe: async function* () {
        // Not used by the controller; live updates arrive through `on`.
      },
    },
  };
  return { rpc, state };
}

describe("GoalCycleTuiController", () => {
  it("subscribes to updated events, syncs snapshots, and notifies listeners", () => {
    const { rpc, state } = createFakeRpc();
    const controller = new GoalCycleTuiController(rpc);
    let notifications = 0;
    const off = controller.onChange(() => {
      notifications += 1;
    });
    controller.subscribe();
    controller.subscribe(); // idempotent
    assert.equal(state.handlers.length, 1);

    const goal = makeGoal({ phase: "implementing" });
    state.handlers[0]?.({ type: "rpc.goal-cycle.updated", data: { sessionID: SESSION, goal } });
    assert.equal(controller.snapshot(SESSION).goal?.id, goal.id);
    assert.equal(controller.snapshot(SESSION).loaded, true);
    assert.equal(notifications, 1);
    assert.deepEqual(controller.sessions(), [SESSION]);

    state.handlers[0]?.({ type: "rpc.goal-cycle.updated", data: { sessionID: SESSION, goal: null } });
    assert.equal(controller.snapshot(SESSION).goal, null);
    assert.equal(notifications, 2);

    // Malformed events are ignored.
    controller.applyUpdated(undefined);
    assert.equal(notifications, 2);

    off();
    controller.dispose();
    assert.equal(state.unsubscribed, 1);
    controller.dispose();
    assert.equal(state.unsubscribed, 1);
  });

  it("fetches initial state once per session and stores errors", async () => {
    const { rpc, state } = createFakeRpc();
    const controller = new GoalCycleTuiController(rpc);
    const goal = makeGoal();
    state.goal = goal;

    await Promise.all([controller.ensure(SESSION), controller.ensure(SESSION)]);
    assert.equal(state.getCount, 1);
    assert.equal(controller.snapshot(SESSION).goal?.id, goal.id);
    assert.equal(controller.snapshot(SESSION).error, null);

    await controller.ensure(SESSION);
    assert.equal(state.getCount, 1);

    await controller.refresh(SESSION);
    assert.equal(state.getCount, 2);

    state.getError = new Error("rpc offline");
    await controller.refresh(SESSION);
    assert.equal(controller.snapshot(SESSION).error, "rpc offline");
    assert.equal(controller.snapshot("ses_never_loaded").goal, null);
    assert.equal(controller.snapshot("ses_never_loaded").loaded, false);
  });

  it("retries an initial ensure after a transient RPC failure", async () => {
    const { rpc, state } = createFakeRpc();
    const controller = new GoalCycleTuiController(rpc);
    const goal = makeGoal({ phase: "implementing" });
    state.getError = new Error("rpc offline");

    await controller.ensure(SESSION);
    assert.equal(state.getCount, 1);
    let snapshot = controller.snapshot(SESSION);
    assert.equal(snapshot.error, "rpc offline");
    assert.equal(snapshot.loaded, true);
    assert.equal(snapshot.goal, null);

    state.getError = null;
    state.goal = goal;
    await controller.ensure(SESSION);
    assert.equal(state.getCount, 2, "ensure retries after the failed initial load");
    snapshot = controller.snapshot(SESSION);
    assert.equal(snapshot.goal?.id, goal.id);
    assert.equal(snapshot.error, null);
    assert.equal(snapshot.loaded, true);

    await controller.ensure(SESSION);
    assert.equal(state.getCount, 2, "repeated ensure after success does not refetch");
  });

  it("deduplicates concurrent ensure calls and retries after a shared failure", async () => {
    const { rpc, state } = createFakeRpc();
    const controller = new GoalCycleTuiController(rpc);
    const goal = makeGoal();
    state.getError = new Error("rpc offline");

    await Promise.all([controller.ensure(SESSION), controller.ensure(SESSION)]);
    assert.equal(state.getCount, 1, "concurrent ensure shares one in-flight get");
    assert.equal(controller.snapshot(SESSION).error, "rpc offline");
    assert.equal(controller.snapshot(SESSION).loaded, true);

    state.getError = null;
    state.goal = goal;
    await controller.ensure(SESSION);
    assert.equal(state.getCount, 2);
    assert.equal(controller.snapshot(SESSION).goal?.id, goal.id);
    assert.equal(controller.snapshot(SESSION).error, null);
  });

  it("loads via refresh after a failed ensure and caches a successful refresh", async () => {
    const { rpc, state } = createFakeRpc();
    const controller = new GoalCycleTuiController(rpc);
    const goal = makeGoal();
    state.getError = new Error("rpc offline");

    await controller.ensure(SESSION);
    assert.equal(state.getCount, 1);
    assert.equal(controller.snapshot(SESSION).error, "rpc offline");

    state.getError = null;
    state.goal = goal;
    await controller.refresh(SESSION);
    assert.equal(state.getCount, 2);
    assert.equal(controller.snapshot(SESSION).goal?.id, goal.id);
    assert.equal(controller.snapshot(SESSION).error, null);

    await controller.ensure(SESSION);
    assert.equal(state.getCount, 2, "ensure reuses state loaded by refresh");
  });

  it("retries after a synchronous rpc.get throw without poisoning pending state", async () => {
    const { rpc, state } = createFakeRpc();
    const controller = new GoalCycleTuiController(rpc);
    const goal = makeGoal();
    const originalGet = rpc.get;
    rpc.get = ((input: { sessionID: string }) => {
      state.calls.push({ method: "get", input });
      state.getCount += 1;
      throw new Error("sync offline");
    }) as unknown as GoalCycleRpcClient["get"];

    await controller.ensure(SESSION);
    assert.equal(state.getCount, 1);
    assert.equal(controller.snapshot(SESSION).error, "sync offline");
    assert.equal(controller.snapshot(SESSION).loaded, true);

    rpc.get = originalGet;
    state.goal = goal;
    await controller.ensure(SESSION);
    assert.equal(state.getCount, 2);
    assert.equal(controller.snapshot(SESSION).goal?.id, goal.id);
    assert.equal(controller.snapshot(SESSION).error, null);

    await controller.ensure(SESSION);
    assert.equal(state.getCount, 2, "repeated ensure after recovery does not refetch");
  });

  it("lets a re-entrant ensure from an onChange listener retry after failure", async () => {
    const { rpc, state } = createFakeRpc();
    const controller = new GoalCycleTuiController(rpc);
    const goal = makeGoal();
    state.getError = new Error("rpc offline");

    let retried = false;
    let retryPromise: Promise<void> | undefined;
    controller.onChange(() => {
      if (retried || !controller.snapshot(SESSION).error) return;
      retried = true;
      state.getError = null;
      state.goal = goal;
      retryPromise = controller.ensure(SESSION);
    });

    await controller.ensure(SESSION);
    await retryPromise;
    assert.equal(retried, true);
    assert.equal(state.getCount, 2, "re-entrant ensure triggers a fresh fetch");
    assert.equal(controller.snapshot(SESSION).goal?.id, goal.id);
    assert.equal(controller.snapshot(SESSION).error, null);
  });

  it("allows ensure to retry after a refresh failure following a successful load", async () => {
    const { rpc, state } = createFakeRpc();
    const controller = new GoalCycleTuiController(rpc);
    const goal = makeGoal();
    state.goal = goal;

    await controller.ensure(SESSION);
    assert.equal(state.getCount, 1);
    assert.equal(controller.snapshot(SESSION).goal?.id, goal.id);

    state.getError = new Error("rpc offline");
    await controller.refresh(SESSION);
    assert.equal(state.getCount, 2);
    assert.equal(controller.snapshot(SESSION).error, "rpc offline");
    assert.equal(controller.snapshot(SESSION).goal?.id, goal.id);

    state.getError = null;
    const updated = makeGoal({ id: "goal-tui-2" });
    state.goal = updated;
    await controller.ensure(SESSION);
    assert.equal(state.getCount, 3);
    assert.equal(controller.snapshot(SESSION).goal?.id, "goal-tui-2");
    assert.equal(controller.snapshot(SESSION).error, null);
  });

  it("loads history, pauses, resumes, stops, and clears through the RPC", async () => {
    const { rpc, state } = createFakeRpc();
    const controller = new GoalCycleTuiController(rpc);
    const goal = makeGoal({ phase: "implementing", plan: { approved: true, approvedAt: 1, criteria: ["c"], verificationCommands: [], summary: null } });
    state.goal = goal;
    state.archived = [{ goal: makeGoal({ id: "old" }), archivedAt: 5, reason: "replaced" }];

    const history = await controller.loadHistory(SESSION);
    assert.equal(history.archived.length, 1);
    assert.equal(history.goal?.id, goal.id);

    const paused = await controller.pause(SESSION);
    assert.equal(paused.changed, true);
    assert.equal(paused.goal?.status, "paused");
    assert.equal(controller.snapshot(SESSION).goal?.status, "paused");
    const pausedAgain = await controller.pause(SESSION);
    assert.equal(pausedAgain.changed, false);

    const resumed = await controller.resume(SESSION);
    assert.equal(resumed.error, undefined);
    assert.equal(resumed.goal?.status, "active");

    state.resumeResult = { goal: state.goal, error: "Goal cycle is already complete." };
    const failed = await controller.resume(SESSION);
    assert.equal(failed.error, "Goal cycle is already complete.");
    assert.equal(controller.snapshot(SESSION).error, "Goal cycle is already complete.");
    state.resumeResult = null;

    const stopped = await controller.stop(SESSION, "user_stopped");
    assert.equal(stopped.changed, true);
    assert.equal(stopped.goal?.status, "cancelled");

    const cleared = await controller.clear(SESSION);
    assert.equal(cleared, true);
    assert.equal(controller.snapshot(SESSION).goal, null);

    state.clearResult = { cleared: false };
    assert.equal(await controller.clear(SESSION), false);

    // RPC failures fall back gracefully.
    state.getError = new Error("offline");
    await controller.loadHistory(SESSION);
    assert.equal(controller.snapshot(SESSION).error, "offline");
    assert.deepEqual(
      state.calls.map((call) => call.method),
      ["history", "pause", "pause", "resume", "resume", "stop", "clear", "clear", "history"],
    );
  });

  it("handles pause/stop/resume transport errors without throwing", async () => {
    const { rpc } = createFakeRpc();
    rpc.pause = async () => {
      throw new Error("pause failed");
    };
    rpc.stop = async () => {
      throw new Error("stop failed");
    };
    rpc.resume = async () => {
      throw new Error("resume failed");
    };
    rpc.clear = async () => {
      throw new Error("clear failed");
    };
    const controller = new GoalCycleTuiController(rpc);
    const paused = await controller.pause(SESSION);
    assert.equal(paused.changed, false);
    assert.equal(controller.snapshot(SESSION).error, "pause failed");
    const stopped = await controller.stop(SESSION);
    assert.equal(stopped.changed, false);
    const resumed = await controller.resume(SESSION);
    assert.equal(resumed.error, "resume failed");
    assert.equal(await controller.clear(SESSION), false);
  });
});

// ---------------------------------------------------------------------------
// TUI plugin setup (slot + command palette)
// ---------------------------------------------------------------------------

interface MockRoute {
  type: string;
  sessionID?: string;
}

interface MockTui {
  context: TuiContext;
  state: FakeRpcState;
  slotClaims: Array<Record<string, unknown>>;
  layer: { mode?: string; priority?: number; commands?: Array<Record<string, unknown>> } | null;
  alerts: Array<{ title: string; message: string }>;
  toasts: Array<{ title?: string; message: string; variant?: string; sessionID?: string }>;
  confirms: Array<{ title: string; message: string }>;
  confirmAnswer: boolean;
  slotDisposed: number;
  /** Route returned by `context.ui.router.current()`. `undefined` simulates a host without a route yet. */
  route: MockRoute | undefined;
  /** When false, `context.ui.router` is absent (older hosts). */
  routerAvailable: boolean;
}

function createMockTui(activeSessionID: string | null = SESSION): MockTui {
  const { rpc, state } = createFakeRpc();
  const mock: MockTui = {
    context: null as never,
    state,
    slotClaims: [],
    layer: null,
    alerts: [],
    toasts: [],
    confirms: [],
    confirmAnswer: true,
    slotDisposed: 0,
    route: undefined,
    routerAvailable: true,
  };
  const context = {
    options: {},
    app: { version: "2.7.0", channel: "test" },
    theme: {
      text: {
        base: "#ffffff",
        muted: "#999999",
        faint: "#666666",
        feedback: {
          success: { base: "#00ff00", muted: "#008800" },
          warning: { base: "#ffff00", muted: "#888800" },
          error: { base: "#ff0000", muted: "#880000" },
          info: { base: "#00ffff", muted: "#008888" },
        },
      },
    },
    client: {
      rpc: (definition: unknown) => {
        assert.equal((definition as { id?: string }).id, "goal-cycle");
        return rpc;
      },
    },
    ui: {
      router: {
        current: () => (mock.routerAvailable ? mock.route : undefined),
        register: () => () => undefined,
        navigate: () => undefined,
      },
      slot: (claim: Record<string, unknown>) => {
        mock.slotClaims.push(claim);
        return () => {
          mock.slotDisposed += 1;
        };
      },
      tabs: {
        enabled: () => activeSessionID !== null,
        list: () =>
          activeSessionID === null
            ? []
            : [{ sessionID: activeSessionID, title: "Test session", active: true, busy: false, attention: false }],
      },
      dialog: {
        alert: async (options: { title: string; message: string }) => {
          mock.alerts.push(options);
        },
        confirm: async (options: { title: string; message: string }) => {
          mock.confirms.push(options);
          return mock.confirmAnswer;
        },
      },
      toast: {
        show: (options: { title?: string; message: string; variant?: string; sessionID?: string }) => {
          mock.toasts.push(options);
        },
      },
    },
    keymap: {
      layer: (factory: () => Record<string, unknown>) => {
        mock.layer = factory();
      },
    },
  };
  mock.context = context as unknown as TuiContext;
  return mock;
}

function command(mock: MockTui, id: string): { id: string; title: string; run: () => Promise<void> | void } {
  const commands = (mock.layer?.commands ?? []) as Array<{ id: string; title: string; run: () => Promise<void> | void }>;
  const found = commands.find((entry) => entry.id === id);
  assert.ok(found, `command ${id} not registered`);
  return found;
}

describe("TUI plugin setup", () => {
  it("registers the sidebar slot, prompt-footer status slot, and command palette entries", () => {
    const mock = createMockTui();
    const cleanup = setupTui(mock.context);
    assert.equal(mock.slotClaims.length, 2);
    assert.equal(mock.slotClaims[0]?.append, "sidebar.content");
    assert.equal(typeof mock.slotClaims[0]?.render, "function");
    assert.equal(mock.slotClaims[1]?.append, "prompt.footer.status");
    assert.equal(typeof mock.slotClaims[1]?.render, "function");
    assert.equal(mock.state.handlers.length, 1, "subscribed to RPC updated events");

    assert.equal(mock.layer?.mode, "global");
    const ids = ((mock.layer?.commands ?? []) as Array<{ id: string; title: string; palette: boolean }>).map((c) => ({
      id: c.id,
      title: c.title,
      palette: c.palette,
    }));
    assert.deepEqual(ids, [
      { id: "goal-cycle.status", title: "Goal Cycle: Status", palette: true },
      { id: "goal-cycle.pause", title: "Goal Cycle: Pause", palette: true },
      { id: "goal-cycle.resume", title: "Goal Cycle: Resume", palette: true },
      { id: "goal-cycle.history", title: "Goal Cycle: History", palette: true },
      { id: "goal-cycle.clear", title: "Goal Cycle: Clear", palette: true },
    ]);

    cleanup();
    assert.equal(mock.slotDisposed, 2);
    assert.equal(mock.state.unsubscribed, 1);
  });

  it("runs the status, pause, resume, history, and clear commands", async () => {
    const mock = createMockTui();
    const cleanup = setupTui(mock.context);
    mock.state.goal = makeGoal({
      phase: "implementing",
      plan: { approved: true, approvedAt: 11_000, criteria: ["criterion"], verificationCommands: ["npm test"], summary: null },
      cycle: 1,
      cycles: [cycleRecord()],
    });

    await command(mock, "goal-cycle.status").run();
    assert.equal(mock.alerts.length, 1);
    assert.equal(mock.alerts[0]?.title, "Goal Cycle Status");
    assert.match(mock.alerts[0]?.message ?? "", /Goal cycle: Ship the sidebar widget/);
    assert.match(mock.alerts[0]?.message ?? "", /Status: active \| Phase: implementing/);

    await command(mock, "goal-cycle.pause").run();
    assert.equal(mock.state.goal?.status, "paused");
    assert.equal(mock.toasts.at(-1)?.variant, "success");
    assert.match(mock.toasts.at(-1)?.message ?? "", /Paused/);
    assert.equal(mock.toasts.at(-1)?.sessionID, SESSION);

    await command(mock, "goal-cycle.resume").run();
    assert.equal(mock.state.goal?.status, "active");
    assert.match(mock.toasts.at(-1)?.message ?? "", /Resumed \(phase: implementing\)/);

    mock.state.resumeResult = { goal: mock.state.goal, error: "Goal cycle is already complete." };
    await command(mock, "goal-cycle.resume").run();
    assert.equal(mock.toasts.at(-1)?.variant, "error");
    assert.equal(mock.toasts.at(-1)?.message, "Goal cycle is already complete.");
    mock.state.resumeResult = null;

    mock.state.archived = [{ goal: makeGoal({ id: "goal-old" }), archivedAt: 5_000, reason: "replaced" }];
    await command(mock, "goal-cycle.history").run();
    assert.equal(mock.alerts.length, 2);
    assert.equal(mock.alerts[1]?.title, "Goal Cycle History");
    assert.match(mock.alerts[1]?.message ?? "", /Archived \(1, newest first\)/);
    assert.match(mock.alerts[1]?.message ?? "", /archived as "replaced"/);

    mock.confirmAnswer = false;
    await command(mock, "goal-cycle.clear").run();
    assert.equal(mock.confirms.length, 1);
    assert.equal(mock.state.goal?.status, "active", "cancelled confirm must not clear");

    mock.confirmAnswer = true;
    await command(mock, "goal-cycle.clear").run();
    assert.equal(mock.confirms.length, 2);
    assert.equal(mock.state.goal, null);
    assert.equal(mock.toasts.at(-1)?.message, "Goal cycle archived and cleared.");

    await command(mock, "goal-cycle.pause").run();
    assert.equal(mock.toasts.at(-1)?.variant, "info");
    assert.equal(mock.toasts.at(-1)?.message, "No goal cycle to pause.");

    cleanup();
  });

  it("reports when no session is available or the status RPC fails", async () => {
    const noSession = createMockTui(null);
    const cleanup = setupTui(noSession.context);
    await command(noSession, "goal-cycle.status").run();
    assert.equal(noSession.toasts.at(-1)?.message, "Open a session before using goal-cycle commands.");
    assert.equal(noSession.state.getCount, 0);
    cleanup();

    const failing = createMockTui();
    const failingCleanup = setupTui(failing.context);
    failing.state.getError = new Error("server unreachable");
    await command(failing, "goal-cycle.status").run();
    assert.equal(failing.alerts.length, 1);
    assert.equal(failing.alerts[0]?.title, "Goal Cycle Status");
    assert.match(failing.alerts[0]?.message ?? "", /Could not load goal cycle status: server unreachable/);

    failing.state.getError = new Error("history offline");
    failing.state.goal = null;
    await command(failing, "goal-cycle.history").run();
    assert.match(failing.alerts.at(-1)?.message ?? "", /Could not load goal cycle history: history offline/);
    failingCleanup();
  });
});

// ---------------------------------------------------------------------------
// Session resolution (router-first)
// ---------------------------------------------------------------------------

const tick = (ms = 0): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("resolveCurrentSessionID", () => {
  const tabsWith = (sessionID: string | undefined) => ({
    enabled: () => sessionID !== undefined,
    list: () => (sessionID === undefined ? [] : [{ sessionID, active: true }]),
  });
  const ctxWith = (router: unknown, tabs: unknown = tabsWith(undefined)) =>
    ({ ui: { router, tabs } }) as unknown as TuiContext;

  it("prefers the router session route over tabs and a stale last sidebar session", () => {
    const ctx = ctxWith({ current: () => ({ type: "session", sessionID: "ses_router" }) }, tabsWith("ses_tab"));
    assert.equal(resolveCurrentSessionID(ctx, "ses_stale_sidebar"), "ses_router");
  });

  it("returns undefined on the router home route, ignoring tabs and a stale last sidebar session", () => {
    const ctx = ctxWith({ current: () => ({ type: "home" }) }, tabsWith("ses_tab"));
    assert.equal(resolveCurrentSessionID(ctx, "ses_stale_sidebar"), undefined);
  });

  it("falls back to tabs then the last sidebar session on other routes or without a router", () => {
    const pluginRoute = ctxWith({ current: () => ({ type: "plugin", id: "x", name: "X" }) }, tabsWith("ses_tab"));
    assert.equal(resolveCurrentSessionID(pluginRoute, "ses_stale_sidebar"), "ses_tab");

    const noActiveTab = ctxWith({ current: () => ({ type: "plugin", id: "x", name: "X" }) }, tabsWith(undefined));
    assert.equal(resolveCurrentSessionID(noActiveTab, "ses_last_sidebar"), "ses_last_sidebar");

    // Router unavailable on older hosts (no router object or a throwing current()).
    assert.equal(resolveCurrentSessionID(ctxWith(undefined, tabsWith("ses_tab")), "ses_stale"), "ses_tab");
    const throwingRouter = ctxWith(
      {
        current: () => {
          throw new Error("router not ready");
        },
      },
      tabsWith("ses_tab"),
    );
    assert.equal(resolveCurrentSessionID(throwingRouter, "ses_stale"), "ses_tab");

    // Tabs also unavailable: the last rendered sidebar session wins.
    const throwingTabs = {
      enabled: () => {
        throw new Error("no tabs");
      },
      list: () => [],
    };
    assert.equal(resolveCurrentSessionID(ctxWith(undefined, throwingTabs), "ses_last_sidebar"), "ses_last_sidebar");
    assert.equal(resolveCurrentSessionID(ctxWith(undefined, throwingTabs), undefined), undefined);
  });
});

describe("TUI palette commands follow the UI router", () => {
  it("uses the router's session route even when tabs point at another session", async () => {
    const mock = createMockTui("ses_tab_active");
    const cleanup = setupTui(mock.context);
    mock.route = { type: "session", sessionID: "ses_router_current" };
    mock.state.goal = makeGoal({ id: "goal-router" });
    await command(mock, "goal-cycle.status").run();
    const getCalls = mock.state.calls.filter((call) => call.method === "get");
    assert.deepEqual(
      getCalls.map((call) => (call.input as { sessionID: string }).sessionID),
      ["ses_router_current"],
    );
    assert.equal(mock.alerts.length, 1);
    assert.match(mock.alerts[0]?.message ?? "", /Goal cycle: Ship the sidebar widget/);
    cleanup();
  });

  it("treats the router's home route as no session instead of mutating a stale session", async () => {
    const mock = createMockTui("ses_tab_active");
    const cleanup = setupTui(mock.context);
    mock.route = { type: "home" };
    await command(mock, "goal-cycle.pause").run();
    assert.equal(mock.state.calls.length, 0, "commands must not touch any session while on the home route");
    assert.equal(mock.toasts.at(-1)?.message, "Open a session before using goal-cycle commands.");
    cleanup();
  });
});

// ---------------------------------------------------------------------------
// Reactive sidebar session binding
// ---------------------------------------------------------------------------

describe("createSidebarModel reactivity", () => {
  it("re-reads the sessionID accessor when it changes and ensures the new session", async () => {
    // Node resolves `solid-js` to its non-reactive server build; load the reactive runtime the TUI uses.
    const solid = (await import("solid-js/dist/solid.js" as string)) as typeof import("solid-js");
    const { rpc, state } = createFakeRpc();
    const controller = new GoalCycleTuiController(rpc);
    const [sessionID, setSessionID] = solid.createSignal("ses_first");
    const [version, setVersion] = solid.createSignal(0);
    controller.onChange(() => setVersion((value) => value + 1));

    const seen: string[] = [];
    const viewGoalIDs: Array<string | null> = [];
    state.goal = makeGoal({ id: "goal-first" });

    let dispose!: () => void;
    solid.createRoot((d) => {
      dispose = d;
      // Created once outside the effect, exactly like renderSidebar does; the effect invokes it reactively.
      const model = createSidebarModel(
        controller,
        { version, now: () => 50_000, onSession: (id) => seen.push(id) },
        sessionID,
      );
      solid.createEffect(() => {
        viewGoalIDs.push(model()?.goalID ?? null);
      });
    });
    await tick();

    const getSessionIDs = () =>
      state.calls
        .filter((call) => call.method === "get")
        .map((call) => (call.input as { sessionID: string }).sessionID);

    assert.deepEqual(seen, ["ses_first"]);
    assert.deepEqual(getSessionIDs(), ["ses_first"]);
    assert.equal(viewGoalIDs.at(-1), "goal-first");

    // Switch sessions reactively: the model must ensure the new session and render its goal.
    state.goal = makeGoal({ id: "goal-second" });
    setSessionID("ses_second");
    await tick();
    assert.deepEqual(seen, ["ses_first", "ses_second"]);
    assert.deepEqual(getSessionIDs(), ["ses_first", "ses_second"]);
    assert.equal(viewGoalIDs.at(-1), "goal-second");

    // Switching back reuses the cached snapshot without another fetch.
    state.goal = null;
    setSessionID("ses_first");
    await tick();
    assert.deepEqual(seen, ["ses_first", "ses_second", "ses_first"]);
    assert.deepEqual(getSessionIDs(), ["ses_first", "ses_second"]);
    assert.equal(viewGoalIDs.at(-1), "goal-first");

    // Ticker/version updates for the same session do not call onSession or ensure again.
    setVersion((value) => value + 1);
    await tick();
    assert.deepEqual(seen, ["ses_first", "ses_second", "ses_first"]);
    assert.deepEqual(getSessionIDs(), ["ses_first", "ses_second"]);

    dispose();
    setSessionID("ses_third");
    await tick();
    assert.deepEqual(seen, ["ses_first", "ses_second", "ses_first"], "disposed effect must stop tracking");
  });
});

// ---------------------------------------------------------------------------
// Cross-check: sidebar view reflects real state machine transitions
// ---------------------------------------------------------------------------

describe("sidebar reflects the real state machine", () => {
  it("shows cycle/auto-turn/turn labels as the goal progresses", async () => {
    const storage = new MemoryStorage();
    const options = parseGoalCycleOptions({});
    await startGoalCycle(storage, { sessionID: SESSION, objective: "Real goal", id: "g1", options, now: 1_000 });
    await approveGoalPlan(storage, { sessionID: SESSION, criteria: ["done"], options, now: 2_000 });
    const { goal } = await recordGoalCycle(storage, {
      sessionID: SESSION,
      summary: "Cycle one implemented",
      checksPassed: true,
      options,
      now: 3_000,
    });
    const withTurns: GoalCycleState = { ...goal, autoTurns: 2, activeSince: 1_000 };
    const view = buildSidebarView(withTurns, 4_000);
    assert.ok(view);
    assert.equal(view.summaryLine, "implementing · Cycle 1 · 2 auto-turns · 3s");
    assert.equal(view.detailLine, "Cycle 1: Cycle one implemented");
    assert.equal(view.header, "Goal Cycle · ACTIVE");
    assert.equal(goal.plan.approved, true);
  });
});
