// OpenCode Desktop GUI part for the goal-cycle plugin: a composer pill above the
// session input (like the built-in /goal indicator) with live status/progress and
// a popover containing details plus Pause, Resume and Clear controls.
//
// The Desktop GUI loader evaluates this file as a standalone script and does not
// resolve relative `require("./...")` modules, so the pure formatting helpers
// below mirror `gui/shared.cjs` (which is consumed by the server/TUI modules).
// The GUI/TUI parity tests enforce that the duplicated implementations stay in sync.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const STATUSES = ["active", "paused", "budgetLimited", "usageLimited", "complete", "unmet", "cancelled"];

const BODY = Object.freeze({ size: 13, lineHeight: 20, tracking: -0.04, color: "text-chrome", dir: "auto", wrap: true });
const DETAIL = Object.freeze({ size: 12, lineHeight: 18, color: "text-weak", wrap: true });
const STATUS = Object.freeze({ size: 12, lineHeight: 18, weight: "semibold", tracking: 0.05 });
const INSET = 12;

function stringList(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((item) => typeof item === "string");
}

function parseGoal(value) {
  if (!value || typeof value !== "object") return null;
  const status = value.status;
  if (!STATUSES.includes(status)) return null;
  const models = value.models && typeof value.models === "object" ? value.models : {};
  const plan = value.plan && typeof value.plan === "object" ? value.plan : {};
  const cycles = Array.isArray(value.cycles) ? value.cycles.filter((item) => item && typeof item === "object") : [];
  const cycle = typeof value.cycle === "number" && Number.isFinite(value.cycle) ? value.cycle : 0;
  return {
    id: typeof value.id === "string" ? value.id : "",
    sessionID: typeof value.sessionID === "string" ? value.sessionID : "",
    objective: typeof value.objective === "string" ? value.objective : "",
    status,
    phase: typeof value.phase === "string" ? value.phase : "",
    cycle,
    cycles,
    models: {
      implementers: stringList(models.implementers),
      reviewers: stringList(models.reviewers),
      skipReview: models.skipReview === true,
    },
    plan: {
      approved: plan.approved === true,
      criteria: stringList(plan.criteria),
      verificationCommands: stringList(plan.verificationCommands),
      summary: typeof plan.summary === "string" ? plan.summary : null,
    },
    autoTurns: typeof value.autoTurns === "number" && Number.isFinite(value.autoTurns) ? value.autoTurns : 0,
    maxAutoTurns: typeof value.maxAutoTurns === "number" && Number.isFinite(value.maxAutoTurns) ? value.maxAutoTurns : null,
    activeSince: typeof value.activeSince === "number" && Number.isFinite(value.activeSince) ? value.activeSince : Date.now(),
    closedAt: typeof value.closedAt === "number" && Number.isFinite(value.closedAt) ? value.closedAt : null,
    stopReason: typeof value.stopReason === "string" ? value.stopReason : null,
    blocker: typeof value.blocker === "string" ? value.blocker : null,
    completionEvidence: typeof value.completionEvidence === "string" ? value.completionEvidence : null,
  };
}

function elapsedMs(goal) {
  return Math.max(0, (goal.closedAt !== null ? goal.closedAt : Date.now()) - goal.activeSince);
}

const DIALOG_DETAIL_MAX_CHARS = 160;

function isClosedStatus(status) {
  return status === "complete" || status === "unmet" || status === "cancelled";
}

function formatElapsed(ms) {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const seconds = totalSeconds % 60;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const minutes = totalMinutes % 60;
  const hours = Math.floor(totalMinutes / 60);
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, "0")}m`;
  if (totalMinutes > 0) return `${totalMinutes}m ${String(seconds).padStart(2, "0")}s`;
  return `${seconds}s`;
}

function truncateLine(text, max) {
  const normalized = String(text ?? "").replace(/\s+/g, " ").trim();
  if (normalized.length <= max) return normalized;
  return `${normalized.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

function goalStatusBadge(status) {
  switch (status) {
    case "budgetLimited":
      return "BUDGET LIMITED";
    case "usageLimited":
      return "USAGE LIMITED";
    default:
      return String(status).toUpperCase();
  }
}

function formatProgress(status, phase, cycle) {
  if (isClosedStatus(status)) return `cycle ${cycle}`;
  return `${String(phase ?? "").replace(/_/g, " ")} · cycle ${cycle}`;
}

function formatModelsLine(goal) {
  const models = goal.models;
  const implementers = models.implementers.length > 0 ? models.implementers.join(", ") : "(unset)";
  const reviewers = models.skipReview
    ? "skipped"
    : models.reviewers.length > 0
      ? models.reviewers.join(", ")
      : "(unset)";
  return `Impl: ${implementers} · Rev: ${reviewers}`;
}

function formatPlanLine(goal) {
  const plan = goal.plan;
  const counts = `${plan.criteria.length} acceptance criteria · ${plan.verificationCommands.length} verification command(s)`;
  if (plan.approved) return `Plan: approved · ${counts}`;
  if (plan.criteria.length > 0) return `Plan: draft awaiting approval · ${counts}`;
  return "Plan: not drafted yet";
}

function formatLatestCycleLine(goal, maxChars) {
  const latest = goal.cycles.length > 0 ? goal.cycles[goal.cycles.length - 1] : null;
  if (!latest) return "Latest cycle: none recorded yet";
  const checks = latest.checksPassed ? "checks passed" : "checks failed";
  const issues = latest.materialIssues === 0 ? "review clean" : `${latest.materialIssues} material issue(s)`;
  const base = `Latest cycle (#${latest.cycle}): ${checks} · ${issues}`;
  const summary = String(latest.summary ?? "").trim();
  return truncateLine(summary ? `${base} · ${summary}` : base, maxChars);
}

function promptLabel(status) {
  switch (status) {
    case "paused":
      return "Goal paused";
    case "budgetLimited":
    case "usageLimited":
      return "Goal limited";
    case "complete":
      return "Goal met";
    case "unmet":
      return "Goal unmet";
    case "cancelled":
      return "Goal cancelled";
    default:
      return "Goal";
  }
}

function pillView(goal) {
  if (!goal) return null;
  const progress = formatProgress(goal.status, goal.phase, goal.cycle);
  const base = promptLabel(goal.status);
  const status = goal.status;
  if (status === "complete") {
    return { label: base, icon: "circle-check", tone: "success", title: goal.objective || base };
  }
  if (status === "unmet") {
    return { label: base, icon: "circle-exclamation", tone: "danger", title: goal.objective || base };
  }
  if (status === "cancelled") {
    return { label: base, icon: "stop", tone: "warning", title: goal.objective || base };
  }
  if (status === "paused" || status === "budgetLimited" || status === "usageLimited") {
    return { label: `${base} · ${progress}`, icon: "circle-exclamation", tone: "warning", title: goal.objective || base };
  }
  return { label: `${base} · ${progress}`, icon: "outline-steer", tone: "accent", title: goal.objective || base };
}

function detailLines(goal) {
  const maxTurns = goal.maxAutoTurns === null ? "unlimited" : String(goal.maxAutoTurns);
  const maxDetail = DIALOG_DETAIL_MAX_CHARS;
  const lines = [];
  lines.push(
    `Cycle ${goal.cycle} · Auto-turns ${goal.autoTurns}/${maxTurns} · Elapsed ${formatElapsed(elapsedMs(goal))}`,
  );
  lines.push(`Models: ${formatModelsLine(goal)}`);
  lines.push(formatPlanLine(goal));
  lines.push(formatLatestCycleLine(goal, maxDetail));
  if (goal.status === "paused" || goal.status === "budgetLimited" || goal.status === "usageLimited" || goal.status === "cancelled") {
    lines.push(`Stop reason: ${goal.stopReason || goal.status}`);
  }
  if (goal.status === "unmet" && goal.blocker) {
    lines.push(truncateLine(`Blocker: ${goal.blocker}`, maxDetail));
  }
  if (goal.status === "complete" && goal.completionEvidence) {
    lines.push(truncateLine(`Evidence: ${goal.completionEvidence}`, maxDetail));
  }
  return lines;
}

function statusText(goal) {
  const label = goalStatusBadge(goal.status);
  const progress = formatProgress(goal.status, goal.phase, goal.cycle);
  return `${label} · ${progress} · ${formatElapsed(elapsedMs(goal))}`;
}

function statusColor(goal) {
  if (goal.status === "complete") return "status-success";
  if (goal.status === "unmet") return "status-danger";
  if (goal.status === "paused" || goal.status === "budgetLimited" || goal.status === "usageLimited" || goal.status === "cancelled") {
    return "status-warning";
  }
  return "text-interactive";
}

function isResumable(goal) {
  if (goal.status === "active") return false;
  if (isClosedStatus(goal.status)) {
    return goal.status === "cancelled" && goal.stopReason === "interrupted";
  }
  return true;
}

function extractRpcValue(res) {
  if (!res || !res.ok) return undefined;
  const json = res.json;
  if (!json || typeof json !== "object") return undefined;
  if (Object.prototype.hasOwnProperty.call(json, "output")) return json.output;
  if (json.data && typeof json.data === "object" && Object.prototype.hasOwnProperty.call(json.data, "output")) {
    return json.data.output;
  }
  return json;
}

function eventPayload(event) {
  const payload = event && event.data;
  if (!payload || typeof payload !== "object") return null;
  if (typeof payload.sessionID === "string") return payload;
  if (payload.data && typeof payload.data === "object" && typeof payload.data.sessionID === "string") return payload.data;
  return null;
}

function pluginSetup(ctx) {
  const Sessions = ctx.GetService("Sessions");
  const Server = ctx.GetService("Server");
  const Toast = ctx.GetService("Toast");
  const changed = ctx.CreateSignal();

  /** @type {Record<string, any>} */
  const goals = {};
  /** @type {Record<string, string>} */
  const directories = {};
  /** @type {Record<string, boolean>} */
  const busy = {};
  /** @type {Record<string, boolean>} */
  const loading = {};
  let disposed = false;
  let routed = null;

  function directoryFor(sessionId, fallback) {
    if (fallback) {
      directories[sessionId] = fallback;
      return fallback;
    }
    if (directories[sessionId]) return directories[sessionId];
    const session = Sessions.Get ? Sessions.Get(sessionId) : null;
    if (session && session.directory) {
      directories[sessionId] = session.directory;
      return session.directory;
    }
    return undefined;
  }

  function load(sessionId, directory) {
    if (!sessionId || loading[sessionId]) return;
    loading[sessionId] = true;
    task.spawn(async () => {
      let result;
      try {
        result = await Server.RpcAsync("goal-cycle", "get", { sessionID: sessionId }, { directory });
      } catch (error) {
        result = { ok: false, error: String(error) };
      }
      delete loading[sessionId];
      if (disposed) return;
      const value = extractRpcValue(result);
      if (value && typeof value === "object" && Object.prototype.hasOwnProperty.call(value, "goal")) {
        const parsed = value.goal === null ? null : parseGoal(value.goal);
        if (value.goal !== null && parsed === null) return;
        goals[sessionId] = parsed;
        changed.Fire();
      }
    });
  }

  async function run(sessionId, directory, action) {
    if (!sessionId || busy[sessionId]) return;
    busy[sessionId] = true;
    changed.Fire();
    const dir = directoryFor(sessionId, directory);
    try {
      let result;
      if (action === "clear") {
        result = await Server.RpcAsync("goal-cycle", "clear", { sessionID: sessionId }, { directory: dir });
      } else if (action === "resume") {
        result = await Server.RpcAsync("goal-cycle", "resume", { sessionID: sessionId }, { directory: dir });
      } else {
        result = await Server.RpcAsync("goal-cycle", "pause", { sessionID: sessionId, reason: "user_paused" }, { directory: dir });
      }
      const value = extractRpcValue(result);
      if (!result || !result.ok) {
        Toast.Error("Goal Cycle", (result && (result.error || result.text)) || "Request failed");
      } else if (action === "clear") {
        goals[sessionId] = null;
      } else if (value && typeof value === "object") {
        if (typeof value.error === "string" && value.error) {
          Toast.Error("Goal Cycle", value.error);
        } else if (Object.prototype.hasOwnProperty.call(value, "goal")) {
          goals[sessionId] = value.goal === null ? null : parseGoal(value.goal);
        }
      }
    } catch (error) {
      Toast.Error("Goal Cycle", String(error));
    } finally {
      delete busy[sessionId];
      if (!disposed) {
        changed.Fire();
        load(sessionId, dir);
      }
    }
  }

  function attach(session) {
    routed = session && session.id ? session : null;
    if (routed) {
      const dir = routed.directory || undefined;
      if (dir) directories[routed.id] = dir;
      if (!Object.prototype.hasOwnProperty.call(goals, routed.id)) {
        load(routed.id, dir);
      }
    }
  }

  Sessions.RoutedChanged.Connect((session) => attach(session));
  attach(Sessions.Routed());

  if (Server.Connected && typeof Server.Connected.Connect === "function") {
    Server.Connected.Connect((up) => {
      if (!up) return;
      const session = Sessions.Routed();
      if (session && session.id) {
        delete goals[session.id];
        load(session.id, session.directory || directories[session.id]);
      }
    });
  }

  const offEvents = Server.OnEvent("rpc.goal-cycle.updated");
  if (offEvents && typeof offEvents.Connect === "function") {
    offEvents.Connect((event) => {
      const data = eventPayload(event);
      if (!data) return;
      if (data.goal === null || data.goal === undefined) {
        goals[data.sessionID] = null;
        changed.Fire();
        return;
      }
      const parsed = parseGoal(data.goal);
      if (parsed) {
        goals[data.sessionID] = parsed;
        changed.Fire();
      }
    });
  }

  ctx.Disposing.Connect(() => {
    disposed = true;
  });

  ctx.AddComposerPill({
    id: "goal-cycle",
    order: 0,
    show(props) {
      const goal = goals[props.sessionId];
      if (!goal) return null;
      return pillView(goal);
    },
    renderMenu(view, props) {
      const sid = props.sessionId;
      return view.Memo(`goal-cycle-menu-${sid}`, `${changed.Version()}:${sid}`, () => {
        const goal = goals[sid];
        if (!goal) return null;
        const disabled = busy[sid] === true;
        const actions = [ui.spacer()];
        if (goal.status === "active") {
          actions.push(
            ui.button({
              key: "goal-cycle-pause",
              text: "Pause",
              icon: "stop",
              variant: "ghost",
              size: "small",
              disabled,
              onPress: view.Handler(() => run(sid, props.directory, "pause")),
            }),
          );
        } else if (isResumable(goal)) {
          actions.push(
            ui.button({
              key: "goal-cycle-resume",
              text: "Resume",
              icon: "refresh",
              variant: "ghost",
              size: "small",
              disabled,
              onPress: view.Handler(() => run(sid, props.directory, "resume")),
            }),
          );
        }
        actions.push(
          ui.button({
            key: "goal-cycle-clear",
            text: goal.status === "complete" ? "Dismiss" : "Clear",
            icon: "outline-trash",
            variant: goal.status === "complete" ? "ghost" : "danger",
            size: "small",
            disabled,
            onPress: view.Handler(() => run(sid, props.directory, "clear")),
          }),
        );

        const lines = detailLines(goal);
        const detail = [];
        for (let i = 0; i < lines.length; i += 1) {
          detail.push(ui.text(lines[i], DETAIL, { key: `goal-cycle-detail-${i}`, selectable: true }));
        }

        return ui.col({ key: "goal-cycle-panel", w: "full", gap: 8, pt: 4, px: INSET - 4, pb: 8 }, [
          ui.col({ key: "goal-cycle-summary", w: "full", gap: 4 }, [
            ui.col(
              {
                key: "goal-cycle-objective",
                w: "full",
                maxH: 160,
                scrollY: true,
                role: "region",
                focusable: true,
                label: goal.objective,
              },
              [ui.text(goal.objective, BODY, { selectable: true })],
            ),
            ui.text(statusText(goal), STATUS, { key: "goal-cycle-status", color: statusColor(goal) }),
            ui.col({ key: "goal-cycle-details", w: "full", gap: 2 }, detail),
          ]),
          ui.row({ key: "goal-cycle-actions", w: "full", gap: 8, wrap: true, pt: 4 }, actions),
        ]);
      });
    },
  });
}

module.exports = plugin.defineWindow(pluginSetup);
