/**
 * OpenCode V2 TUI plugin: sidebar goal-cycle status block plus command palette
 * entries (status, pause, resume, history, clear) backed by the `goal-cycle`
 * RPC. Rendered with the OpenTUI Solid primitives so it needs no JSX build.
 */
import { TextAttributes } from "@opentui/core";
import { Plugin } from "@opencode/plugin/tui";
import { createElement, insert, setProp } from "@opentui/solid";
import { createEffect, createSignal } from "solid-js";

import { GoalCycleRpc, type GoalCycleRpcClient, type GoalCycleUpdatedEventData } from "./rpc.ts";
import { isResumableGoal } from "./state.ts";
import type { GoalCycleArchiveEntry, GoalCycleState } from "./types.ts";
import {
  buildGoalDetailView,
  buildPromptStatusView,
  buildSidebarView,
  formatGoalCycleHistory,
  formatGoalCycleStatus,
  type GoalStatusColor,
  type PromptStatusViewModel,
  type SidebarViewModel,
} from "./view.ts";

export type TuiContext = Plugin.Context;

export interface TuiGoalSnapshot {
  goal: GoalCycleState | null;
  archived: GoalCycleArchiveEntry[];
  loaded: boolean;
  error: string | null;
}

const EMPTY_SNAPSHOT: TuiGoalSnapshot = Object.freeze({
  goal: null,
  archived: [],
  loaded: false,
  error: null,
});

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sameStatus(before: GoalCycleState | null, after: GoalCycleState | null): boolean {
  if (!before || !after) return before === after;
  return before.status === after.status && before.stopReason === after.stopReason;
}

/**
 * Framework-agnostic RPC state sync for the TUI. Keeps one snapshot per session
 * updated from `updated` events and explicit RPC calls, and notifies listeners
 * so Solid signals can re-render.
 */
export class GoalCycleTuiController {
  private readonly rpc: GoalCycleRpcClient;
  private readonly snapshots = new Map<string, TuiGoalSnapshot>();
  private readonly listeners = new Set<() => void>();
  private readonly pending = new Map<string, Promise<void>>();
  private readonly requested = new Set<string>();
  private unsubscribe: (() => void) | null = null;

  constructor(rpc: GoalCycleRpcClient) {
    this.rpc = rpc;
  }

  /** Subscribe to server `updated` events for live sidebar sync. */
  subscribe(): void {
    if (this.unsubscribe) return;
    this.unsubscribe = this.rpc.events.on("updated", (event) => {
      this.applyUpdated(event?.data);
    });
  }

  dispose(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.listeners.clear();
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  snapshot(sessionID: string): TuiGoalSnapshot {
    return this.snapshots.get(sessionID) ?? EMPTY_SNAPSHOT;
  }

  sessions(): string[] {
    return [...this.snapshots.keys()];
  }

  /** Apply an RPC `updated` event payload. */
  applyUpdated(data: GoalCycleUpdatedEventData | undefined): void {
    if (!data || typeof data.sessionID !== "string" || !data.sessionID) return;
    this.patch(data.sessionID, { goal: data.goal ?? null, loaded: true, error: null });
  }

  /** Fetch initial state once per session (safe to call from every re-render). */
  ensure(sessionID: string): Promise<void> {
    if (this.requested.has(sessionID)) {
      return this.pending.get(sessionID) ?? Promise.resolve();
    }
    this.requested.add(sessionID);
    return this.refresh(sessionID);
  }

  async refresh(sessionID: string): Promise<void> {
    const existing = this.pending.get(sessionID);
    if (existing) return existing;
    let task!: Promise<void>;
    // Defer the RPC call to a microtask so `pending` is installed before it can throw synchronously.
    task = Promise.resolve().then(async () => {
      try {
        const result = await this.rpc.get({ sessionID });
        this.requested.add(sessionID);
        this.patch(sessionID, { goal: result?.goal ?? null, loaded: true, error: null });
      } catch (error) {
        // Clear the attempted marker and pending entry before notifying listeners, so a
        // re-entrant ensure() from onChange starts a fresh request instead of using a stale one.
        this.requested.delete(sessionID);
        if (this.pending.get(sessionID) === task) this.pending.delete(sessionID);
        this.patch(sessionID, { loaded: true, error: errorText(error) });
      } finally {
        if (this.pending.get(sessionID) === task) this.pending.delete(sessionID);
      }
    });
    this.pending.set(sessionID, task);
    return task;
  }

  async loadHistory(sessionID: string): Promise<TuiGoalSnapshot> {
    try {
      const result = await this.rpc.history({ sessionID });
      this.patch(sessionID, {
        goal: result?.current ?? null,
        archived: result?.archived ?? [],
        loaded: true,
        error: null,
      });
    } catch (error) {
      this.patch(sessionID, { error: errorText(error) });
    }
    return this.snapshot(sessionID);
  }

  async pause(sessionID: string, reason = "user_paused"): Promise<{ goal: GoalCycleState | null; changed: boolean }> {
    const before = this.snapshot(sessionID).goal;
    try {
      const result = await this.rpc.pause({ sessionID, reason });
      const goal = result?.goal ?? null;
      this.patch(sessionID, { goal, loaded: true, error: null });
      return { goal, changed: !sameStatus(before, goal) };
    } catch (error) {
      this.patch(sessionID, { error: errorText(error) });
      return { goal: before, changed: false };
    }
  }

  async resume(sessionID: string): Promise<{ goal: GoalCycleState | null; error?: string }> {
    try {
      const result = await this.rpc.resume({ sessionID });
      const goal = result?.goal ?? null;
      const error = result?.error;
      this.patch(sessionID, { goal, loaded: true, error: error ?? null });
      return error ? { goal, error } : { goal };
    } catch (error) {
      const message = errorText(error);
      this.patch(sessionID, { error: message });
      return { goal: this.snapshot(sessionID).goal, error: message };
    }
  }

  async stop(sessionID: string, reason = "user_stopped"): Promise<{ goal: GoalCycleState | null; changed: boolean }> {
    const before = this.snapshot(sessionID).goal;
    try {
      const result = await this.rpc.stop({ sessionID, reason });
      const goal = result?.goal ?? null;
      this.patch(sessionID, { goal, loaded: true, error: null });
      return { goal, changed: !sameStatus(before, goal) };
    } catch (error) {
      this.patch(sessionID, { error: errorText(error) });
      return { goal: before, changed: false };
    }
  }

  async clear(sessionID: string): Promise<boolean> {
    try {
      const result = await this.rpc.clear({ sessionID });
      const cleared = Boolean(result?.cleared);
      this.patch(sessionID, { goal: null, loaded: true, error: null });
      return cleared;
    } catch (error) {
      this.patch(sessionID, { error: errorText(error) });
      return false;
    }
  }

  private patch(sessionID: string, update: Partial<TuiGoalSnapshot>): void {
    const previous = this.snapshots.get(sessionID) ?? EMPTY_SNAPSHOT;
    this.snapshots.set(sessionID, { ...previous, ...update });
    for (const listener of [...this.listeners]) listener();
  }
}

// ---------------------------------------------------------------------------
// Theme helpers
// ---------------------------------------------------------------------------

interface ThemeTextColors {
  base?: unknown;
  muted?: unknown;
  faint?: unknown;
  feedback?: Record<string, { base?: unknown; muted?: unknown } | undefined>;
}

function themeText(context: TuiContext): ThemeTextColors {
  const theme = context.theme as unknown as { text?: ThemeTextColors } | undefined;
  return theme?.text ?? {};
}

function statusColor(context: TuiContext, color: GoalStatusColor): unknown {
  const text = themeText(context);
  const feedback = text.feedback ?? {};
  switch (color) {
    case "active":
      return text.base;
    case "paused":
    case "limited":
      return feedback.warning?.base ?? text.base;
    case "complete":
      return feedback.success?.base ?? text.base;
    case "unmet":
      return feedback.error?.base ?? text.base;
    case "cancelled":
      return feedback.error?.muted ?? text.muted;
  }
}

function applyForeground(node: unknown, color: unknown): void {
  if (color !== undefined && color !== null) {
    setProp(node as never, "fg", color);
  }
}

function promptStatusColor(context: TuiContext, color: GoalStatusColor, hovered: boolean): unknown {
  const text = themeText(context);
  if (hovered) return text.base;
  const feedback = text.feedback ?? {};
  switch (color) {
    case "active":
      return text.muted ?? text.base;
    case "paused":
    case "limited":
      return feedback.warning?.base ?? text.base;
    case "complete":
      return feedback.success?.base ?? text.base;
    case "unmet":
      return feedback.error?.base ?? text.base;
    case "cancelled":
      return feedback.error?.muted ?? text.muted;
  }
}

// ---------------------------------------------------------------------------
// Sidebar rendering (OpenTUI Solid primitives, no JSX)
// ---------------------------------------------------------------------------

export interface SidebarBindings {
  version: () => number;
  now: () => number;
  /** Called with the active sessionID whenever the slot's reactive session changes. */
  onSession?: (sessionID: string) => void;
}

/** Reactive session -> goal accessor: ensures controller state when the session changes. */
function createSessionGoalAccessor(
  controller: GoalCycleTuiController,
  bindings: SidebarBindings,
  getSessionID: () => string,
): () => { sessionID: string; goal: GoalCycleState | null } {
  let lastSessionID: string | undefined;
  return () => {
    const sessionID = getSessionID();
    bindings.version();
    if (sessionID !== lastSessionID) {
      lastSessionID = sessionID;
      if (sessionID) {
        bindings.onSession?.(sessionID);
        void controller.ensure(sessionID);
      }
    }
    return { sessionID, goal: sessionID ? controller.snapshot(sessionID).goal : null };
  };
}

/**
 * Reactive sidebar model: reads the session from a reactive accessor, ensures
 * controller state for it, and builds the sidebar view. Exported so session
 * reactivity can be exercised with Solid signals without an OpenTUI renderer.
 */
export function createSidebarModel(
  controller: GoalCycleTuiController,
  bindings: SidebarBindings,
  getSessionID: () => string,
): () => SidebarViewModel | null {
  const accessor = createSessionGoalAccessor(controller, bindings, getSessionID);
  return () => {
    const { goal } = accessor();
    return buildSidebarView(goal, bindings.now());
  };
}

/** Reactive prompt-footer status pill model, following the session returned by `getSessionID`. */
export function createPromptStatusModel(
  controller: GoalCycleTuiController,
  bindings: SidebarBindings,
  getSessionID: () => string,
): () => PromptStatusViewModel | null {
  const accessor = createSessionGoalAccessor(controller, bindings, getSessionID);
  return () => {
    const { goal } = accessor();
    return buildPromptStatusView(goal, bindings.now());
  };
}

/** Build the reactive sidebar slot content for the session returned by `getSessionID`. */
export function renderSidebar(
  context: TuiContext,
  controller: GoalCycleTuiController,
  bindings: SidebarBindings,
  getSessionID: () => string,
): unknown {
  const box = createElement("box");
  setProp(box, "flexDirection", "column");
  setProp(box, "paddingLeft", 1);
  setProp(box, "paddingRight", 1);
  setProp(box, "marginTop", 1);

  const header = createElement("text");
  setProp(header, "content", "");
  setProp(header, "attributes", TextAttributes.BOLD);
  const summary = createElement("text");
  setProp(summary, "content", "");
  const models = createElement("text");
  setProp(models, "content", "");
  const detail = createElement("text");
  setProp(detail, "content", "");
  const detail2 = createElement("text");
  setProp(detail2, "content", "");
  setProp(detail2, "visible", false);

  insert(box, header);
  insert(box, summary);
  insert(box, models);
  insert(box, detail);
  insert(box, detail2);

  const model = createSidebarModel(controller, bindings, getSessionID);

  createEffect(() => {
    const view = model();
    setProp(box, "visible", view !== null);
    if (!view) {
      setProp(header, "content", "");
      setProp(summary, "content", "");
      setProp(models, "content", "");
      setProp(detail, "content", "");
      setProp(detail2, "content", "");
      setProp(detail2, "visible", false);
      return;
    }
    setProp(header, "content", view.header);
    applyForeground(header, statusColor(context, view.color));
    setProp(summary, "content", view.summaryLine);
    applyForeground(summary, themeText(context).base);
    setProp(models, "content", view.modelsLine);
    applyForeground(models, themeText(context).muted);
    setProp(detail, "content", view.detailLine);
    applyForeground(detail, themeText(context).muted);
    setProp(detail2, "content", view.detailLine2 ?? "");
    applyForeground(detail2, themeText(context).faint);
    setProp(detail2, "visible", view.detailLine2 !== null);
  });

  return box;
}

// ---------------------------------------------------------------------------
// Prompt-footer status pill + detail dialog
// ---------------------------------------------------------------------------

/** Build the reactive prompt-footer status pill content for the session returned by `getSessionID`. */
export function renderPromptStatus(
  context: TuiContext,
  controller: GoalCycleTuiController,
  bindings: SidebarBindings,
  getSessionID: () => string,
): unknown {
  const [hovered, setHovered] = createSignal(false);
  const box = createElement("box");
  setProp(box, "flexShrink", 0);
  setProp(box, "visible", false);
  setProp(box, "onMouseOver", () => setHovered(true));
  setProp(box, "onMouseOut", () => setHovered(false));
  const text = createElement("text");
  setProp(text, "content", "");
  setProp(text, "wrapMode", "none");
  insert(box, text);

  const model = createPromptStatusModel(controller, bindings, getSessionID);
  setProp(box, "onMouseUp", () => {
    const sessionID = getSessionID();
    if (!sessionID) return;
    openGoalDialog(context, controller, bindings, sessionID);
  });

  createEffect(() => {
    const view = model();
    const isHovered = hovered();
    setProp(box, "visible", view !== null);
    if (!view) {
      setProp(text, "content", "");
      return;
    }
    setProp(text, "content", view.text);
    applyForeground(text, promptStatusColor(context, view.color, isHovered));
  });

  return box;
}

/** Open the goal-cycle detail dialog with pause/resume/clear controls. */
export function openGoalDialog(
  context: TuiContext,
  controller: GoalCycleTuiController,
  bindings: SidebarBindings,
  sessionID: string,
): void {
  const goal = controller.snapshot(sessionID).goal;
  if (!goal) {
    context.ui.toast.show({
      title: "Goal Cycle",
      message: "No goal cycle is set. Start one with /goal-cycle <objective>.",
      variant: "info",
      sessionID,
    });
    return;
  }
  context.ui.dialog.show(() => renderGoalDialog(context, controller, bindings, sessionID) as never);
  const dialog = context.ui.dialog as unknown as { set?: (options: { size?: string; centered?: boolean }) => void };
  dialog.set?.({ size: "medium", centered: true });
}

type GoalDialogAction = "pause" | "resume" | "clear";

/** Build the detail dialog: objective, status/progress lines, and clickable/keyboard actions. */
export function renderGoalDialog(
  context: TuiContext,
  controller: GoalCycleTuiController,
  bindings: SidebarBindings,
  sessionID: string,
): unknown {
  const root = createElement("box");
  setProp(root, "flexDirection", "column");
  setProp(root, "gap", 1);

  const title = createElement("text");
  setProp(title, "content", "");
  setProp(title, "attributes", TextAttributes.BOLD);
  const objective = createElement("text");
  setProp(objective, "content", "");
  const status = createElement("text");
  setProp(status, "content", "");
  setProp(status, "attributes", TextAttributes.BOLD);
  insert(root, title);
  insert(root, objective);
  insert(root, status);

  const detailNodes: unknown[] = [];
  for (let index = 0; index < 7; index += 1) {
    const node = createElement("text");
    setProp(node, "content", "");
    setProp(node, "visible", false);
    insert(root, node);
    detailNodes.push(node);
  }

  const actionRow = createElement("box");
  setProp(actionRow, "flexDirection", "row");
  setProp(actionRow, "gap", 2);
  setProp(actionRow, "marginTop", 1);
  insert(root, actionRow);

  async function runAction(action: GoalDialogAction): Promise<void> {
    if (action === "pause") {
      const result = await controller.pause(sessionID);
      if (!result.goal) {
        context.ui.toast.show({
          title: "Goal Cycle",
          message: "No goal cycle to pause.",
          variant: "info",
          sessionID,
        });
        return;
      }
      context.ui.toast.show({
        title: "Goal Cycle",
        message: result.changed
          ? `Paused (${result.goal.stopReason ?? "user_paused"}).`
          : `Already ${result.goal.status}.`,
        variant: result.changed ? "success" : "info",
        sessionID,
      });
      return;
    }
    if (action === "resume") {
      const result = await controller.resume(sessionID);
      if (result.error) {
        context.ui.toast.show({ title: "Goal Cycle", message: result.error, variant: "error", sessionID });
        return;
      }
      if (!result.goal) {
        context.ui.toast.show({
          title: "Goal Cycle",
          message: "No goal cycle to resume.",
          variant: "info",
          sessionID,
        });
        return;
      }
      context.ui.toast.show({
        title: "Goal Cycle",
        message: `Resumed (phase: ${result.goal.phase}).`,
        variant: "success",
        sessionID,
      });
      return;
    }
    const cleared = await controller.clear(sessionID);
    context.ui.dialog.clear();
    context.ui.toast.show({
      title: "Goal Cycle",
      message: cleared ? "Goal cycle archived and cleared." : "No goal cycle to clear.",
      variant: cleared ? "success" : "info",
      sessionID,
    });
  }

  function addAction(label: string, action: GoalDialogAction): { box: unknown; text: unknown } {
    const box = createElement("box");
    setProp(box, "visible", false);
    setProp(box, "onMouseUp", () => {
      void runAction(action);
    });
    const text = createElement("text");
    setProp(text, "content", label);
    insert(box, text);
    insert(actionRow, box);
    return { box, text };
  }

  const pauseAction = addAction("[p] Pause", "pause");
  const resumeAction = addAction("[r] Resume", "resume");
  const clearAction = addAction("[x] Clear", "clear");
  const closeHint = createElement("text");
  setProp(closeHint, "content", "[esc] Close");
  insert(actionRow, closeHint);

  const goalState = () => controller.snapshot(sessionID).goal;

  context.keymap.layer(() => ({
    mode: "modal",
    priority: 20,
    commands: [
      {
        bind: "p",
        title: "Pause goal cycle",
        group: "Goal Cycle",
        enabled: () => goalState()?.status === "active",
        run: () => {
          void runAction("pause");
        },
      },
      {
        bind: "r",
        title: "Resume goal cycle",
        group: "Goal Cycle",
        enabled: () => {
          const goal = goalState();
          return goal !== null && goal.status !== "active" && isResumableGoal(goal);
        },
        run: () => {
          void runAction("resume");
        },
      },
      {
        bind: "x",
        title: "Clear goal cycle",
        group: "Goal Cycle",
        enabled: () => goalState() !== null,
        run: () => {
          void runAction("clear");
        },
      },
    ],
  }));

  createEffect(() => {
    bindings.version();
    const goal = goalState();
    const view = goal ? buildGoalDetailView(goal, bindings.now()) : null;
    if (!view) {
      setProp(title, "content", "");
      setProp(objective, "content", "");
      setProp(status, "content", "");
      for (const node of detailNodes) {
        setProp(node as never, "content", "");
        setProp(node as never, "visible", false);
      }
      setProp(pauseAction.box as never, "visible", false);
      setProp(resumeAction.box as never, "visible", false);
      setProp(clearAction.box as never, "visible", false);
      return;
    }
    setProp(title, "content", view.header);
    applyForeground(title, statusColor(context, view.color));
    setProp(objective, "content", view.objective);
    applyForeground(objective, themeText(context).base);
    setProp(status, "content", view.statusLine);
    applyForeground(status, statusColor(context, view.color));
    detailNodes.forEach((node, index) => {
      const line = view.lines[index] ?? "";
      setProp(node as never, "content", line);
      setProp(node as never, "visible", index < view.lines.length);
      applyForeground(node, themeText(context).muted);
    });
    setProp(pauseAction.box as never, "visible", view.canPause);
    setProp(resumeAction.box as never, "visible", view.canResume);
    setProp(clearAction.box as never, "visible", view.canClear);
    applyForeground(pauseAction.text, themeText(context).base);
    applyForeground(resumeAction.text, themeText(context).base);
    applyForeground(clearAction.text, themeText(context).base);
    applyForeground(closeHint, themeText(context).muted);
  });

  return root;
}

// ---------------------------------------------------------------------------
// Plugin setup
// ---------------------------------------------------------------------------

/**
 * Resolve the session that palette commands act on. The UI router is the
 * source of truth for the visible view: a `session` route wins over tabs and
 * any previously rendered sidebar session, and the `home` route explicitly
 * means "no session". Tabs and the last rendered sidebar session are only
 * fallbacks when the router is unavailable or on another route type.
 */
export function resolveCurrentSessionID(context: TuiContext, lastSessionID: string | undefined): string | undefined {
  try {
    const router = context.ui.router as unknown as
      | { current?: () => { type: string; sessionID?: string } | undefined }
      | undefined;
    const route = router?.current?.();
    if (route) {
      if (route.type === "session" && typeof route.sessionID === "string") return route.sessionID;
      if (route.type === "home") return undefined;
    }
  } catch {
    // Router unavailable on older hosts; fall through to tabs / last rendered sidebar session.
  }
  try {
    if (context.ui.tabs.enabled()) {
      const active = context.ui.tabs.list().find((tab) => tab.active);
      if (active) return active.sessionID;
    }
  } catch {
    // The tabs API may be unavailable on older hosts; fall back to the last rendered sidebar session.
  }
  return lastSessionID;
}

export function setup(context: TuiContext): () => void {
  const rpc = context.client.rpc(GoalCycleRpc) as unknown as GoalCycleRpcClient;
  const controller = new GoalCycleTuiController(rpc);
  controller.subscribe();

  const [version, setVersion] = createSignal(0);
  const [now, setNow] = createSignal(Date.now());
  const offChange = controller.onChange(() => {
    setVersion((value) => value + 1);
  });
  const ticker = setInterval(() => {
    setNow(Date.now());
  }, 1000);
  // Only drives elapsed-time repaints; never keep a host process alive just for this ticker.
  if (typeof ticker === "object" && ticker !== null && "unref" in ticker) {
    (ticker as { unref: () => void }).unref();
  }

  let lastSessionID: string | undefined;
  const bindings: SidebarBindings = {
    version,
    now,
    onSession: (sessionID) => {
      lastSessionID = sessionID;
    },
  };

  function currentSessionID(): string | undefined {
    return resolveCurrentSessionID(context, lastSessionID);
  }

  function requireSessionID(): string | undefined {
    const sessionID = currentSessionID();
    if (!sessionID) {
      context.ui.toast.show({
        title: "Goal Cycle",
        message: "Open a session before using goal-cycle commands.",
        variant: "info",
      });
      return undefined;
    }
    return sessionID;
  }

  async function showStatus(): Promise<void> {
    const sessionID = requireSessionID();
    if (!sessionID) return;
    await controller.refresh(sessionID);
    const snapshot = controller.snapshot(sessionID);
    if (snapshot.error && !snapshot.goal) {
      await context.ui.dialog.alert({
        title: "Goal Cycle Status",
        message: `Could not load goal cycle status: ${snapshot.error}`,
      });
      return;
    }
    await context.ui.dialog.alert({
      title: "Goal Cycle Status",
      message: formatGoalCycleStatus(snapshot.goal, Date.now()),
    });
  }

  async function pauseGoal(): Promise<void> {
    const sessionID = requireSessionID();
    if (!sessionID) return;
    const result = await controller.pause(sessionID);
    if (!result.goal) {
      context.ui.toast.show({
        title: "Goal Cycle",
        message: "No goal cycle to pause.",
        variant: "info",
        sessionID,
      });
      return;
    }
    context.ui.toast.show({
      title: "Goal Cycle",
      message: result.changed
        ? `Paused (${result.goal.stopReason ?? "user_paused"}).`
        : `Already ${result.goal.status}.`,
      variant: result.changed ? "success" : "info",
      sessionID,
    });
  }

  async function resumeGoal(): Promise<void> {
    const sessionID = requireSessionID();
    if (!sessionID) return;
    const result = await controller.resume(sessionID);
    if (result.error) {
      context.ui.toast.show({
        title: "Goal Cycle",
        message: result.error,
        variant: "error",
        sessionID,
      });
      return;
    }
    if (!result.goal) {
      context.ui.toast.show({
        title: "Goal Cycle",
        message: "No goal cycle to resume.",
        variant: "info",
        sessionID,
      });
      return;
    }
    context.ui.toast.show({
      title: "Goal Cycle",
      message: `Resumed (phase: ${result.goal.phase}).`,
      variant: "success",
      sessionID,
    });
  }

  async function showHistory(): Promise<void> {
    const sessionID = requireSessionID();
    if (!sessionID) return;
    const snapshot = await controller.loadHistory(sessionID);
    if (snapshot.error && !snapshot.goal && snapshot.archived.length === 0) {
      await context.ui.dialog.alert({
        title: "Goal Cycle History",
        message: `Could not load goal cycle history: ${snapshot.error}`,
      });
      return;
    }
    await context.ui.dialog.alert({
      title: "Goal Cycle History",
      message: formatGoalCycleHistory(snapshot.goal, snapshot.archived, Date.now()),
    });
  }

  async function clearGoal(): Promise<void> {
    const sessionID = requireSessionID();
    if (!sessionID) return;
    const confirmed = await context.ui.dialog.confirm({
      title: "Clear goal cycle?",
      message: "Archive and clear the active goal cycle for this session?",
      label: { confirm: "Clear", cancel: "Cancel" },
    });
    if (!confirmed) return;
    const cleared = await controller.clear(sessionID);
    context.ui.toast.show({
      title: "Goal Cycle",
      message: cleared ? "Goal cycle archived and cleared." : "No goal cycle to clear.",
      variant: cleared ? "success" : "info",
      sessionID,
    });
  }

  const disposeSlots: Array<() => void> = [
    context.ui.slot({
      append: "sidebar.content",
      render: (input) => {
        // `input.sessionID` is a reactive prop: pass an accessor so the sidebar follows session switches.
        return renderSidebar(context, controller, bindings, () => input.sessionID) as never;
      },
    }),
    context.ui.slot({
      append: "prompt.footer.status",
      render: (input) => {
        // Same reactive session binding as the sidebar, rendered as the compact pill under the prompt.
        return renderPromptStatus(context, controller, bindings, () => input.sessionID ?? "") as never;
      },
    }),
  ];

  context.keymap.layer(() => ({
    mode: "global",
    priority: 10,
    commands: [
      {
        id: "goal-cycle.status",
        title: "Goal Cycle: Status",
        description: "Show the active goal cycle status",
        group: "Goal Cycle",
        palette: true,
        run: () => showStatus(),
      },
      {
        id: "goal-cycle.pause",
        title: "Goal Cycle: Pause",
        description: "Pause the active goal cycle",
        group: "Goal Cycle",
        palette: true,
        run: () => pauseGoal(),
      },
      {
        id: "goal-cycle.resume",
        title: "Goal Cycle: Resume",
        description: "Resume a paused or interrupted goal cycle",
        group: "Goal Cycle",
        palette: true,
        run: () => resumeGoal(),
      },
      {
        id: "goal-cycle.history",
        title: "Goal Cycle: History",
        description: "Show current and archived goal cycles",
        group: "Goal Cycle",
        palette: true,
        run: () => showHistory(),
      },
      {
        id: "goal-cycle.clear",
        title: "Goal Cycle: Clear",
        description: "Archive and clear the active goal cycle",
        group: "Goal Cycle",
        palette: true,
        run: () => clearGoal(),
      },
    ],
  }));

  return () => {
    clearInterval(ticker);
    offChange();
    controller.dispose();
    for (const disposeSlot of disposeSlots) disposeSlot();
  };
}

export const goalCycleTuiPlugin = Plugin.define({
  id: "goal-cycle.tui",
  setup,
});

export default goalCycleTuiPlugin;
