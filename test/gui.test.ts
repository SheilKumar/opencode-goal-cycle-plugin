import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SESSION = "ses_gui_goal";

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
    assert.match(manifest, /capabilities = \["server-rpc"\]/);
    assert.match(readFileSync(path.join(ROOT, "gui/init.js"), "utf8"), /AddComposerPill/);

    const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));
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
