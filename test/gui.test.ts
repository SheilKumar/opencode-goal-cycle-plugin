import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import {
  DIALOG_DETAIL_MAX_CHARS,
  buildGoalDetailView,
  buildPromptStatusView,
  buildSidebarView,
  formatElapsed,
  formatModelsLine,
  goalStatusBadge,
  truncateLine,
} from "../src/view.ts";
import type { GoalCycleState, GoalCycleStatus } from "../src/types.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SESSION = "ses_gui_goal";
const sharedRequire = createRequire(path.join(ROOT, "gui/init.js"));

interface GuiNode {
  kind: string;
  props: Record<string, any>;
  children: GuiNode[];
}

function makeUi() {
  const node = (kind: string) => (props: Record<string, any>, children: GuiNode[] = []) => ({ kind, props, children });
  return {
    col: node("col"),
    row: node("row"),
    text: (text: string, props: Record<string, any> = {}, extra: Record<string, any> = {}) => ({
      kind: "text",
      props: { ...props, ...extra, text },
      children: [],
    }),
    button: (props: Record<string, any>) => ({ kind: "button", props, children: [] }),
    spacer: () => ({ kind: "spacer", props: {}, children: [] }),
  };
}

function flatten(node: GuiNode | null | undefined, out: GuiNode[] = []): GuiNode[] {
  if (!node) return out;
  out.push(node);
  for (const child of node.children ?? []) flatten(child, out);
  return out;
}

function baseGoal(overrides: Record<string, unknown> = {}) {
  return {
    id: "goal-gui-1",
    sessionID: SESSION,
    objective: "Ship the feature",
    status: "active",
    phase: "implementing",
    cycle: 2,
    cycles: [
      {
        cycle: 2,
        summary: "Fixed review findings",
        checksPassed: true,
        verificationSummary: "npm test passed",
        materialIssues: 0,
        blockers: [],
        timestamp: 20_000,
      },
    ],
    models: { implementers: ["anthropic/claude-sonnet-5-5"], reviewers: ["openai/gpt-6"], skipReview: false },
    plan: {
      approved: true,
      approvedAt: 11_000,
      criteria: ["tests pass"],
      verificationCommands: ["npm test"],
      summary: "Plan summary",
    },
    autoTurns: 3,
    maxAutoTurns: 25,
    activeSince: Date.now() - 80_000,
    closedAt: null,
    stopReason: null,
    blocker: null,
    completionEvidence: null,
    ...overrides,
  };
}

function loadGui() {
  const calls: Array<{ method: string; input: any; options?: any }> = [];
  const toasts: Array<{ title: string; message?: string }> = [];
  const pending: Array<Promise<unknown>> = [];
  let currentGoal: Record<string, unknown> | null = baseGoal();
  let pill: any = null;
  let eventHandler: ((event: any) => void) | null = null;
  let routedListener: ((session: any) => void) | null = null;
  let eventPrefix = "";
  let version = 0;
  const routedSession = { id: SESSION, directory: "/work" };

  const ui = makeUi();
  const plugin = { defineWindow: (fn: unknown) => ({ window: fn }) };
  const task = {
    spawn: (value: Promise<unknown> | (() => Promise<unknown>)) => {
      const promise = typeof value === "function" ? Promise.resolve().then(value) : Promise.resolve(value);
      pending.push(promise);
      return promise;
    },
  };
  const module = { exports: {} as any };
  const source = readFileSync(path.join(ROOT, "gui/init.js"), "utf8");
  const execute = new Function("require", "module", "exports", "task", `${source}\nreturn module.exports;`);
  const exported = execute(
    (name: string) => {
      if (name === "@opencode/plugin") return plugin;
      if (name === "@opencode/ui") return ui;
      // Desktop GUI plugins are evaluated as a standalone script; enforce that
      // init.js has no relative/local module requires.
      throw new Error(`unexpected require: ${name}`);
    },
    module,
    module.exports,
    task,
  );

  const services: Record<string, any> = {
    Sessions: {
      RoutedChanged: {
        Connect: (fn: (session: any) => void) => {
          routedListener = fn;
        },
      },
      Routed: () => routedSession,
      Get: (id: string) => (id === SESSION ? routedSession : null),
    },
    Server: {
      Connected: { Connect: () => undefined },
      OnEvent: (prefix: string) => {
        eventPrefix = prefix;
        return { Connect: (fn: (event: any) => void) => (eventHandler = fn) };
      },
      RpcAsync: async (rpcId: string, method: string, input: any, options?: any) => {
        calls.push({ method, input, options });
        assert.equal(rpcId, "goal-cycle");
        if (method === "get") return { ok: true, json: { output: { goal: currentGoal } } };
        if (method === "pause") {
          currentGoal = currentGoal ? { ...currentGoal, status: "paused", stopReason: "user_paused" } : null;
          return { ok: true, json: { output: { goal: currentGoal } } };
        }
        if (method === "resume") {
          currentGoal = currentGoal ? { ...currentGoal, status: "active", stopReason: null } : null;
          return { ok: true, json: { output: { goal: currentGoal } } };
        }
        if (method === "clear") {
          currentGoal = null;
          return { ok: true, json: { output: { cleared: true } } };
        }
        throw new Error(`unexpected method: ${method}`);
      },
    },
    Toast: {
      Error: (title: string, message?: string) => {
        toasts.push({ title, message });
      },
    },
  };

  const context = {
    GetService: (name: string) => services[name],
    CreateSignal: () => ({
      Fire: () => {
        version += 1;
      },
      Version: () => version,
      Connect: () => () => undefined,
    }),
    Disposing: { Connect: () => undefined },
    AddComposerPill: (spec: any) => {
      pill = spec;
      return {};
    },
  };

  exported.window(context);

  async function flush() {
    let rounds = 0;
    while (pending.length > 0 && rounds < 20) {
      const batch = pending.splice(0);
      await Promise.all(batch);
      await new Promise((resolve) => setImmediate(resolve));
      rounds += 1;
    }
  }

  function renderMenu() {
    const view = {
      Memo: (_key: string, _version: string, render: () => GuiNode) => render(),
      Handler: (fn: unknown) => fn,
    };
    return pill.renderMenu(view, { sessionId: SESSION, directory: "/work" }) as GuiNode;
  }

  return {
    get pill() {
      return pill;
    },
    get calls() {
      return calls;
    },
    get toasts() {
      return toasts;
    },
    get eventPrefix() {
      return eventPrefix;
    },
    get eventHandler() {
      return eventHandler;
    },
    get routedListener() {
      return routedListener;
    },
    setGoal(goal: Record<string, unknown> | null) {
      currentGoal = goal;
    },
    flush,
    renderMenu,
  };
}

describe("Desktop GUI plugin", () => {
  it("ships a valid GUI manifest and package wiring", () => {
    const manifest = readFileSync(path.join(ROOT, "gui/plugin.toml"), "utf8");
    assert.match(manifest, /^id = "goal-cycle"$/m);
    assert.match(manifest, /^contract = "1\.\d+"$/m);
    const source = readFileSync(path.join(ROOT, "gui/init.js"), "utf8");
    assert.doesNotMatch(
      source,
      /^(?!\s*\/\/).*require\(["']\.\//m,
      "gui/init.js must be standalone (no relative requires)",
    );
    assert.match(manifest, /capabilities = \["server-rpc"\]/);
    assert.match(readFileSync(path.join(ROOT, "gui/init.js"), "utf8"), /AddComposerPill/);

    const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));
    assert.match(
      manifest,
      new RegExp(`^version = "${pkg.version.replace(/\./g, "\\.")}"$`, "m"),
      "gui/plugin.toml version must match package.json version",
    );
    assert.equal(pkg.exports["./gui-experimental"], "./gui/plugin.toml");
    assert.equal(pkg.files.includes("gui"), true);
  });

  it("registers a composer pill, loads the routed session goal, and shows status + progress", async () => {
    const gui = loadGui();
    assert.ok(gui.pill);
    assert.equal(gui.pill.id, "goal-cycle");
    assert.equal(gui.eventPrefix, "rpc.goal-cycle.updated");

    await gui.flush();
    assert.equal(gui.calls[0]?.method, "get");
    assert.equal(gui.calls[0]?.input.sessionID, SESSION);
    assert.equal(gui.calls[0]?.options?.directory, "/work");

    const view = gui.pill.show({ sessionId: SESSION, directory: "/work" });
    assert.deepEqual(view, {
      label: "Goal · implementing · cycle 2",
      icon: "outline-steer",
      tone: "accent",
      title: "Ship the feature",
    });
  });

  it("renders detail rows and runs pause, resume, and clear from the popover", async () => {
    const gui = loadGui();
    await gui.flush();

    let nodes = flatten(gui.renderMenu());
    const texts = nodes.filter((node) => node.kind === "text").map((node) => node.props.text as string);
    assert.ok(texts.some((text) => text === "Ship the feature"));
    assert.ok(texts.some((text) => text.startsWith("ACTIVE · implementing · cycle 2 ·")));
    assert.ok(texts.some((text) => text.includes("Models: Impl: anthropic/claude-sonnet-5-5 · Rev: openai/gpt-6")));
    assert.ok(texts.some((text) => text.startsWith("Plan: approved · 1 acceptance criteria")));
    assert.ok(texts.some((text) => text.includes("Latest cycle (#2): checks passed · review clean · Fixed review findings")));

    let pauseButton = nodes.find((node) => node.kind === "button" && node.props.text === "Pause");
    assert.ok(pauseButton, "expected a Pause button");
    pauseButton.props.onPress();
    await gui.flush();
    assert.equal(gui.calls.some((call) => call.method === "pause"), true);
    let view = gui.pill.show({ sessionId: SESSION, directory: "/work" });
    assert.deepEqual(view, {
      label: "Goal paused · implementing · cycle 2",
      icon: "circle-exclamation",
      tone: "warning",
      title: "Ship the feature",
    });

    nodes = flatten(gui.renderMenu());
    const resumeButton = nodes.find((node) => node.kind === "button" && node.props.text === "Resume");
    assert.ok(resumeButton, "expected a Resume button");
    resumeButton.props.onPress();
    await gui.flush();
    assert.equal(gui.calls.some((call) => call.method === "resume"), true);
    view = gui.pill.show({ sessionId: SESSION, directory: "/work" });
    assert.equal(view?.label, "Goal · implementing · cycle 2");

    nodes = flatten(gui.renderMenu());
    const clearButton = nodes.find((node) => node.kind === "button" && node.props.text === "Clear");
    assert.ok(clearButton, "expected a Clear button");
    clearButton.props.onPress();
    await gui.flush();
    assert.equal(gui.calls.some((call) => call.method === "clear"), true);
    assert.equal(gui.pill.show({ sessionId: SESSION, directory: "/work" }), null);
    assert.equal(gui.toasts.length, 0);
  });

  it("reacts to rpc.goal-cycle.updated events and shows terminal states", async () => {
    const gui = loadGui();
    await gui.flush();
    assert.ok(gui.eventHandler);

    gui.eventHandler({ data: { sessionID: SESSION, goal: baseGoal({ status: "complete", phase: "complete" }) } });
    let view = gui.pill.show({ sessionId: SESSION, directory: "/work" });
    assert.deepEqual(view, {
      label: "Goal met",
      icon: "circle-check",
      tone: "success",
      title: "Ship the feature",
    });

    gui.eventHandler({
      data: { data: { sessionID: SESSION, goal: baseGoal({ status: "unmet", phase: "unmet", blocker: "Missing access" }) } },
    });
    view = gui.pill.show({ sessionId: SESSION, directory: "/work" });
    assert.equal(view?.label, "Goal unmet");
    assert.equal(view?.tone, "danger");

    gui.eventHandler({ data: { sessionID: SESSION, goal: null } });
    assert.equal(gui.pill.show({ sessionId: SESSION, directory: "/work" }), null);
  });

  it("treats interrupted cancellation as closed based on status despite a retained phase", async () => {
    const gui = loadGui();
    await gui.flush();
    assert.ok(gui.eventHandler);

    gui.eventHandler({
      data: {
        sessionID: SESSION,
        goal: baseGoal({
          status: "cancelled",
          phase: "implementing",
          stopReason: "interrupted",
          closedAt: Date.now(),
        }),
      },
    });

    const view = gui.pill.show({ sessionId: SESSION, directory: "/work" });
    assert.deepEqual(view, {
      label: "Goal cancelled",
      icon: "stop",
      tone: "warning",
      title: "Ship the feature",
    });

    const nodes = flatten(gui.renderMenu());
    const texts = nodes.filter((node) => node.kind === "text").map((node) => node.props.text as string);
    const statusLine = texts.find((text) => text.startsWith("CANCELLED · "));
    assert.ok(statusLine, "expected a CANCELLED status line");
    assert.match(statusLine, /^CANCELLED · cycle 2 · /);
    assert.equal(statusLine.includes("implementing"), false);
    assert.ok(texts.some((text) => text === "Stop reason: interrupted"));
    assert.ok(
      nodes.some((node) => node.kind === "button" && node.props.text === "Resume"),
      "expected Resume for interrupted cancellation",
    );
  });

  it("omits phase progress for closed statuses and keeps it for open statuses", async () => {
    const gui = loadGui();
    await gui.flush();
    assert.ok(gui.eventHandler);

    const cases: Array<{ status: string; phase: string; label: string; badge: string; extra?: Record<string, unknown> }> = [
      { status: "complete", phase: "complete", label: "Goal met", badge: "COMPLETE" },
      { status: "unmet", phase: "unmet", label: "Goal unmet", badge: "UNMET", extra: { blocker: "Missing access" } },
      { status: "cancelled", phase: "cancelled", label: "Goal cancelled", badge: "CANCELLED", extra: { stopReason: "user_stopped" } },
    ];

    for (const entry of cases) {
      gui.eventHandler({
        data: {
          sessionID: SESSION,
          goal: baseGoal({ status: entry.status, phase: entry.phase, ...entry.extra }),
        },
      });
      const view = gui.pill.show({ sessionId: SESSION, directory: "/work" });
      assert.equal(view?.label, entry.label);
      const nodes = flatten(gui.renderMenu());
      const texts = nodes.filter((node) => node.kind === "text").map((node) => node.props.text as string);
      const statusLine = texts.find((text) => text.startsWith(`${entry.badge} · `));
      assert.ok(statusLine, `expected status line for ${entry.status}`);
      assert.match(statusLine, new RegExp(`^${entry.badge} · cycle 2 · `));
      assert.equal(statusLine.includes(entry.phase), false);

      const buttonTexts = nodes.filter((node) => node.kind === "button").map((node) => node.props.text as string);
      assert.equal(buttonTexts.includes("Resume"), false, `expected no Resume button for ${entry.status}`);
      assert.equal(buttonTexts.includes("Pause"), false, `expected no Pause button for ${entry.status}`);
      assert.ok(
        buttonTexts.includes(entry.status === "complete" ? "Dismiss" : "Clear"),
        `expected ${entry.status === "complete" ? "Dismiss" : "Clear"} button for ${entry.status}`,
      );
    }

    gui.eventHandler({
      data: {
        sessionID: SESSION,
        goal: baseGoal({ status: "complete", phase: "implementing" }),
      },
    });
    const closedWithRetainedPhase = flatten(gui.renderMenu())
      .filter((node) => node.kind === "text")
      .map((node) => node.props.text as string)
      .find((text) => text.startsWith("COMPLETE · "));
    assert.ok(closedWithRetainedPhase);
    assert.match(closedWithRetainedPhase, /^COMPLETE · cycle 2 · /);
    assert.equal(closedWithRetainedPhase.includes("implementing"), false);

    gui.eventHandler({
      data: {
        sessionID: SESSION,
        goal: baseGoal({ status: "cancelled", phase: "implementing", stopReason: "user_stopped" }),
      },
    });
    const terminalCancelledNodes = flatten(gui.renderMenu());
    const terminalCancelledButtons = terminalCancelledNodes
      .filter((node) => node.kind === "button")
      .map((node) => node.props.text as string);
    assert.equal(terminalCancelledButtons.includes("Resume"), false);
    assert.equal(terminalCancelledButtons.includes("Pause"), false);
    assert.equal(terminalCancelledButtons.includes("Clear"), true);

    for (const status of ["active", "paused", "budgetLimited", "usageLimited"]) {
      gui.eventHandler({
        data: {
          sessionID: SESSION,
          goal: baseGoal({ status, phase: "implementing", stopReason: status === "active" ? null : "limit_reached" }),
        },
      });
      const view = gui.pill.show({ sessionId: SESSION, directory: "/work" });
      assert.ok(view?.label.includes("implementing · cycle 2"), `expected phase progress for ${status}`);
      const texts = flatten(gui.renderMenu())
        .filter((node) => node.kind === "text")
        .map((node) => node.props.text as string);
      const statusLine = texts.find((text) => text.includes(" · implementing · cycle 2 · "));
      assert.ok(statusLine, `expected status line with phase for ${status}`);
    }
  });
});

interface SharedFormattingModule {
  DIALOG_DETAIL_MAX_CHARS: number;
  isClosedStatus(status: GoalCycleStatus): boolean;
  formatElapsed(ms: number): string;
  truncateLine(text: string, max: number): string;
  goalStatusBadge(status: GoalCycleStatus): string;
  formatProgress(status: GoalCycleStatus, phase: string, cycle: number): string;
  formatModelsLine(goal: GoalCycleState): string;
  formatPlanLine(goal: GoalCycleState): string;
  formatLatestCycleLine(goal: GoalCycleState, maxChars: number): string;
}

const sharedFormatting = sharedRequire("./shared.cjs") as SharedFormattingModule;

const PARITY_NOW = 1_700_000_000_000;

function parityGoal(
  status: GoalCycleStatus,
  phase: GoalCycleState["phase"],
  overrides: Partial<GoalCycleState> = {},
): GoalCycleState {
  const closed = status === "complete" || status === "unmet" || status === "cancelled";
  return {
    id: "goal-parity-1",
    sessionID: SESSION,
    objective: "Ship the shared formatting module",
    status,
    phase,
    models: {
      implementers: ["anthropic/claude-sonnet-5-5"],
      reviewers: ["openai/gpt-6"],
      skipReview: false,
    },
    plan: {
      approved: true,
      approvedAt: PARITY_NOW - 200_000,
      criteria: ["tests pass", "GUI and TUI agree"],
      verificationCommands: ["npm test", "npm run typecheck"],
      summary: "Shared helper plan",
    },
    implementerSessions: {},
    cycle: 2,
    cycles: [
      {
        cycle: 2,
        summary: "Fixed review findings",
        checksPassed: true,
        verificationSummary: "npm test passed",
        materialIssues: 0,
        blockers: [],
        timestamp: PARITY_NOW - 30_000,
      },
    ],
    autoTurns: 3,
    maxAutoTurns: 25,
    maxCycles: null,
    maxDurationSeconds: null,
    noProgressTurns: 0,
    maxNoProgressTurns: 2,
    continuationFailures: 0,
    maxPromptFailures: 3,
    stopReason: null,
    completionEvidence: status === "complete" ? "All verification passed" : null,
    blocker: status === "unmet" ? "Missing access" : null,
    stuckDetected: false,
    createdAt: PARITY_NOW - 300_000,
    updatedAt: PARITY_NOW - 10_000,
    closedAt: closed ? PARITY_NOW - 10_000 : null,
    activeSince: PARITY_NOW - 80_000,
    lastContinuationAt: null,
    lastStatus: null,
    history: [],
    ...overrides,
  };
}

describe("Desktop GUI / TUI shared formatting parity", () => {
  it("shared helpers match TUI view helpers on pure formatting branches", () => {
    assert.equal(DIALOG_DETAIL_MAX_CHARS, sharedFormatting.DIALOG_DETAIL_MAX_CHARS);
    assert.equal(formatElapsed(65_000), sharedFormatting.formatElapsed(65_000));
    assert.equal(truncateLine("  a   b  ", 10), sharedFormatting.truncateLine("  a   b  ", 10));
    assert.equal(truncateLine("abcdefghijklmnopqrstuvwxyz", 10), sharedFormatting.truncateLine("abcdefghijklmnopqrstuvwxyz", 10));

    for (const status of [
      "active",
      "paused",
      "budgetLimited",
      "usageLimited",
      "complete",
      "unmet",
      "cancelled",
    ] as const) {
      assert.equal(goalStatusBadge(status), sharedFormatting.goalStatusBadge(status));
      assert.equal(
        sharedFormatting.isClosedStatus(status),
        status === "complete" || status === "unmet" || status === "cancelled",
      );
    }

    const goal = parityGoal("active", "implementing");
    assert.equal(formatModelsLine(goal), sharedFormatting.formatModelsLine(goal));

    const withSkippedReview = parityGoal("active", "implementing", {
      models: { implementers: [], reviewers: ["openai/gpt-6"], skipReview: true },
      plan: { approved: false, approvedAt: null, criteria: [], verificationCommands: [], summary: null },
      cycles: [],
    });
    assert.equal(formatModelsLine(withSkippedReview), sharedFormatting.formatModelsLine(withSkippedReview));
    assert.equal(formatModelsLine(withSkippedReview), "Impl: (unset) · Rev: skipped");
    const detail = buildGoalDetailView(withSkippedReview, PARITY_NOW);
    assert.ok(detail.lines.includes("Models: Impl: (unset) · Rev: skipped"));
    assert.ok(detail.lines.includes(sharedFormatting.formatPlanLine(withSkippedReview)));
    assert.ok(detail.lines.includes("Plan: not drafted yet"));
    assert.ok(detail.lines.includes(sharedFormatting.formatLatestCycleLine(withSkippedReview, DIALOG_DETAIL_MAX_CHARS)));
    assert.ok(detail.lines.includes("Latest cycle: none recorded yet"));

    const draft = parityGoal("active", "planning", {
      plan: {
        approved: false,
        approvedAt: null,
        criteria: ["tests pass"],
        verificationCommands: ["npm test"],
        summary: null,
      },
    });
    assert.match(sharedFormatting.formatPlanLine(draft), /^Plan: draft awaiting approval · 1 acceptance criteria · 1 verification command\(s\)$/);

    for (const summary of ["", "   ", "\n\t"]) {
      const emptySummary = parityGoal("active", "implementing", {
        cycles: [
          {
            ...parityGoal("active", "implementing").cycles[0]!,
            summary,
          },
        ],
      });
      const expected = "Latest cycle (#2): checks passed · review clean";
      assert.equal(
        sharedFormatting.formatLatestCycleLine(emptySummary, DIALOG_DETAIL_MAX_CHARS),
        expected,
        `empty/whitespace summary: ${JSON.stringify(summary)}`,
      );
      assert.ok(
        buildGoalDetailView(emptySummary, PARITY_NOW).lines.includes(expected),
        `TUI detail should omit empty summary for ${JSON.stringify(summary)}`,
      );
    }
  });

  it("truncates long summary, blocker, and evidence identically in GUI and TUI", async () => {
    const longSummary = `Summary ${"detail ".repeat(60)}`;
    const longBlocker = `Blocker ${"blocked ".repeat(60)}`;
    const longEvidence = `Evidence ${"green ".repeat(60)}`;
    const longCycles = [
      {
        ...parityGoal("active", "implementing").cycles[0]!,
        summary: longSummary,
      },
    ];
    const goals = [
      parityGoal("active", "implementing", { cycles: longCycles }),
      parityGoal("unmet", "unmet", { blocker: longBlocker, cycles: longCycles }),
      parityGoal("complete", "complete", { completionEvidence: longEvidence, cycles: longCycles }),
    ];

    const originalNow = Date.now;
    Date.now = () => PARITY_NOW;
    try {
      for (const goal of goals) {
        const expectedLatest = sharedFormatting.formatLatestCycleLine(goal, DIALOG_DETAIL_MAX_CHARS);
        assert.equal(expectedLatest.length <= sharedFormatting.DIALOG_DETAIL_MAX_CHARS, true);
        assert.equal(expectedLatest.endsWith("…"), true);

        const tuiDetail = buildGoalDetailView(goal, PARITY_NOW);
        assert.ok(tuiDetail.lines.includes(expectedLatest));

        let expectedTruncatedAction: string | null = null;
        if (goal.status === "unmet" && goal.blocker) {
          expectedTruncatedAction = sharedFormatting.truncateLine(`Blocker: ${goal.blocker}`, DIALOG_DETAIL_MAX_CHARS);
        } else if (goal.status === "complete" && goal.completionEvidence) {
          expectedTruncatedAction = sharedFormatting.truncateLine(`Evidence: ${goal.completionEvidence}`, DIALOG_DETAIL_MAX_CHARS);
        }
        if (expectedTruncatedAction) {
          assert.equal(expectedTruncatedAction.length <= DIALOG_DETAIL_MAX_CHARS, true);
          assert.equal(expectedTruncatedAction.endsWith("…"), true);
          assert.ok(tuiDetail.lines.includes(expectedTruncatedAction));
        }

        const gui = loadGui();
        await gui.flush();
        assert.ok(gui.eventHandler);
        gui.eventHandler({ data: { sessionID: SESSION, goal } });
        const guiTexts = flatten(gui.renderMenu())
          .filter((node) => node.kind === "text")
          .map((node) => node.props.text as string);
        assert.ok(guiTexts.includes(expectedLatest), `${goal.status}: GUI latest cycle truncation`);
        if (expectedTruncatedAction) {
          assert.ok(guiTexts.includes(expectedTruncatedAction), `${goal.status}: GUI action truncation`);
        }
      }
    } finally {
      Date.now = originalNow;
    }
  });

  it("GUI rendered output and TUI view models agree with shared helpers for every representative status", async () => {
    const cases: Array<{
      name: string;
      goal: GoalCycleState;
      closed: boolean;
      hasPhaseProgress: boolean;
    }> = [
      {
        name: "open",
        goal: parityGoal("active", "implementing"),
        closed: false,
        hasPhaseProgress: true,
      },
      {
        name: "paused",
        goal: parityGoal("paused", "implementing", { stopReason: "user_paused" }),
        closed: false,
        hasPhaseProgress: true,
      },
      {
        name: "budgetLimited",
        goal: parityGoal("budgetLimited", "implementing", { stopReason: "budget" }),
        closed: false,
        hasPhaseProgress: true,
      },
      {
        name: "usageLimited",
        goal: parityGoal("usageLimited", "implementing", { stopReason: "usage_limit" }),
        closed: false,
        hasPhaseProgress: true,
      },
      {
        name: "complete",
        goal: parityGoal("complete", "complete"),
        closed: true,
        hasPhaseProgress: false,
      },
      {
        name: "unmet",
        goal: parityGoal("unmet", "unmet"),
        closed: true,
        hasPhaseProgress: false,
      },
      {
        name: "interrupted-cancelled",
        goal: parityGoal("cancelled", "implementing", { stopReason: "interrupted" }),
        closed: true,
        hasPhaseProgress: false,
      },
    ];

    const originalNow = Date.now;
    Date.now = () => PARITY_NOW;
    try {
      for (const entry of cases) {
        const { goal } = entry;
        const badge = sharedFormatting.goalStatusBadge(goal.status);
        const progress = sharedFormatting.formatProgress(goal.status, goal.phase, goal.cycle);
        const elapsed = sharedFormatting.formatElapsed(Math.max(0, (goal.closedAt ?? PARITY_NOW) - goal.activeSince));
        const modelsLine = sharedFormatting.formatModelsLine(goal);
        const planLine = sharedFormatting.formatPlanLine(goal);
        const latestCycleLine = sharedFormatting.formatLatestCycleLine(goal, DIALOG_DETAIL_MAX_CHARS);

        assert.equal(sharedFormatting.isClosedStatus(goal.status), entry.closed, entry.name);
        if (entry.closed) {
          assert.equal(progress, `cycle ${goal.cycle}`, entry.name);
          assert.equal(progress.includes(goal.phase.replace(/_/g, " ")), false, entry.name);
        } else {
          assert.equal(progress, `${goal.phase.replace(/_/g, " ")} · cycle ${goal.cycle}`, entry.name);
        }

        const canResume =
          goal.status === "paused" ||
          goal.status === "budgetLimited" ||
          goal.status === "usageLimited" ||
          (goal.status === "cancelled" && goal.stopReason === "interrupted");

        const gui = loadGui();
        await gui.flush();
        assert.ok(gui.eventHandler, entry.name);
        gui.eventHandler({ data: { sessionID: SESSION, goal } });

        const guiNodes = flatten(gui.renderMenu());
        const guiTexts = guiNodes.filter((node) => node.kind === "text").map((node) => node.props.text as string);
        const guiButtonTexts = guiNodes
          .filter((node) => node.kind === "button")
          .map((node) => node.props.text as string);
        assert.ok(guiTexts.includes(goal.objective), `${entry.name}: objective`);
        assert.ok(
          guiTexts.includes(`${badge} · ${progress} · ${elapsed}`),
          `${entry.name}: GUI status line should match shared badge/progress/elapsed`,
        );
        assert.ok(
          guiTexts.includes(`Models: ${modelsLine}`),
          `${entry.name}: GUI models line should match shared helper`,
        );
        assert.ok(guiTexts.includes(planLine), `${entry.name}: GUI plan line should match shared helper`);
        assert.ok(guiTexts.includes(latestCycleLine), `${entry.name}: GUI latest cycle line should match shared helper`);
        assert.ok(
          guiTexts.some((text) => text.includes(`Elapsed ${elapsed}`)),
          `${entry.name}: GUI cycle elapsed should match shared helper`,
        );
        assert.equal(guiButtonTexts.includes("Resume"), canResume, `${entry.name}: GUI Resume button`);

        const promptView = buildPromptStatusView(goal, PARITY_NOW);
        assert.ok(promptView, `${entry.name}: prompt view`);
        assert.equal(promptView.progress, `${progress} · ${elapsed}`, `${entry.name}: TUI prompt progress`);
        assert.equal(promptView.text, `◎ ${promptView.label} · ${progress} · ${elapsed}`, `${entry.name}: TUI prompt text`);

        const sidebarView = buildSidebarView(goal, PARITY_NOW);
        assert.ok(sidebarView, `${entry.name}: sidebar view`);
        assert.equal(sidebarView.badge, badge, `${entry.name}: TUI sidebar badge`);
        assert.equal(sidebarView.header, `Goal Cycle · ${badge}`, `${entry.name}: TUI sidebar header`);
        assert.equal(sidebarView.modelsLine, modelsLine, `${entry.name}: TUI sidebar models line`);
        const expectedSidebarPhase = entry.closed
          ? `cycle ${goal.cycle}`
          : goal.status === "paused"
            ? "paused"
            : goal.phase.replace(/_/g, " ");
        const turns = goal.autoTurns > 0 ? ` · ${goal.autoTurns} auto-turn${goal.autoTurns === 1 ? "" : "s"}` : "";
        const expectedSidebarProgress = entry.closed
          ? `Cycle ${goal.cycle}`
          : `${expectedSidebarPhase} · Cycle ${goal.cycle}`;
        assert.equal(sidebarView.phase, expectedSidebarPhase, `${entry.name}: TUI sidebar phase`);
        assert.equal(
          sidebarView.summaryLine,
          `${expectedSidebarProgress}${turns} · ${elapsed}`,
          `${entry.name}: TUI sidebar summaryLine`,
        );
        if (entry.closed) {
          assert.equal(
            sidebarView.summaryLine.includes(goal.phase.replace(/_/g, " ")),
            false,
            `${entry.name}: TUI sidebar must not show retained phase`,
          );
        }

        const detailView = buildGoalDetailView(goal, PARITY_NOW);
        assert.ok(detailView.lines.includes(`Models: ${modelsLine}`), `${entry.name}: TUI detail models line`);
        assert.ok(detailView.lines.includes(planLine), `${entry.name}: TUI detail plan line`);
        assert.ok(detailView.lines.includes(latestCycleLine), `${entry.name}: TUI detail latest cycle line`);
        assert.ok(
          detailView.lines.some((line) => line.includes(`Elapsed ${elapsed}`)),
          `${entry.name}: TUI detail elapsed`,
        );
        assert.equal(detailView.header, `Goal Cycle · ${badge}`, `${entry.name}: TUI detail header`);
        assert.equal(detailView.canResume, canResume, `${entry.name}: TUI detail canResume`);
      }
    } finally {
      Date.now = originalNow;
    }
  });
});
