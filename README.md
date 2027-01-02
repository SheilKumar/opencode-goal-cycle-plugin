# opencode-goal-cycle-plugin

A standalone [OpenCode V2](https://opencode.ai/docs/build/plugins) plugin that runs a goal-driven
coding loop: plan with the current session model, then cycle `implementer` and `reviewer` subagents
(`implement → verify → review → fix`) until the goal is demonstrably accomplished or a guardrail
pauses the loop for a user decision.

It ports the `/goal-cycle` workflow into durable plugin state with:

- **Durable per-session goal state** stored in `ctx.storage` under `session/<sessionID>/goal`, plus
  an archive of prior goal cycles (newest 25) under `session/<sessionID>/archive`.
- **Structured coordinator tools** so the model records model selection, plan approval, every
  cycle, and completion through the plugin instead of free-form text.
- **An enforced exit gate** on `complete_goal_cycle` (`status: "complete"`): approved plan, at
  least one recorded cycle, latest checks passing, zero unresolved material review issues (unless
  review was explicitly skipped), and non-empty evidence. Every unmet condition is reported.
- **Stuck-loop guardrail**: two consecutive cycles with the same normalized blocker (or the same
  failing verification summary / unreduced material-issue count) pause the goal with
  `stopReason: "stuck_loop"` so the coordinator asks the user how to proceed.
- **Budgets and auto-continuation**: when the coordinator session is about to go idle the plugin
  schedules a delayed continuation (as a hidden synthetic message, not a queued user prompt) until
  the goal completes, pauses, or hits `max_auto_turns`, `max_duration_seconds`, `max_cycles`,
  `max_prompt_failures`, or the no-progress guard. Continuation waits for any running subagent (or
  other session-owned background work) to finish first, so nothing is queued behind an active
  implementer/reviewer.
- **Compaction-proof session instructions**: a compact state block is kept in sync via
  `ctx.session.instructions.entry` (key `goal-cycle`) while a goal is active, paused, or limited,
  and removed once the goal is closed or cleared.
- **Plan-mode protection**: restricted agents (`plan` by default) cannot start, resume, approve a
  plan, or enter implementation phases (`implementing`/`verifying`/`reviewing`), and goal cycles
  are not auto-continued from them, unless `allow_goal_execution_from_plan` is enabled.
- **Typed RPC contract** (`goal-cycle`) and a **TUI plugin** with a compact prompt-footer status
  pill (click for a detail dialog with pause/resume/clear), a live sidebar status block, and
  command palette entries.
- **Official OpenCode Mobile Goal UI compatibility** (enabled by default): the server plugin
  registers the `opencode.goal` RPC (`get` + `rpc.opencode.goal.changed`) and overrides `/goal`
  for `pause`/`resume`/`clear`, so the native Goal pill/panel in the anomalyco iOS and Android
  apps works with goal-cycle state without any phone update.

## Install and configure

```sh
npm install opencode-goal-cycle-plugin
```

Register the plugin in `opencode.json(c)` with the default options:

```jsonc
{
  "plugins": ["opencode-goal-cycle-plugin"]
}
```

To configure options, pass a single object entry for the package:

```jsonc
{
  "plugins": [
    {
      "package": "opencode-goal-cycle-plugin",
      "options": {
        "max_auto_turns": 25
      }
    }
  ]
}
```

The package exports five entrypoints: `.` / `./server` (server plugin), `./tui` (TUI plugin),
`./gui-experimental` (OpenCode Desktop GUI plugin), and `./rpc` (the RPC contract for other plugins
and clients).

### Peer dependencies

The TUI part renders with `@opentui/core`, `@opentui/solid`, and `solid-js`. They are optional peer
dependencies: a server-only install still works, and OpenCode provides them at runtime inside the
TUI.

## Usage

### Commands

| Command | Behavior |
| --- | --- |
| `/goal-cycle` | Show the current goal-cycle status. |
| `/goal-cycle <objective> [flags]` | Start a new goal cycle and send the coordinator workflow prompt. Rejected while an open goal exists (use `replace`, `edit`, or `clear`). |
| `/goal-cycle edit <objective> [flags]` | Update the objective/models and reset plan approval when the objective changes (phase returns to `planning`). |
| `/goal-cycle replace <objective> [flags]` | Archive/cancel the current goal and start a new one. |
| `/goal-cycle models [flags]` | Update the implementer/reviewer model selection without changing the objective or approved plan. |
| `/goal-cycle plan` | Show the persisted draft or approved plan (summary, acceptance criteria, verification commands). |
| `/goal-cycle history` | Show the current goal and archived goal cycles (newest first). Cleared open goals are archived as closed (`cancelled` / `phase: "cancelled"`, `stopReason: "cleared"`, `closedAt` set, with a `cleared` history event); already-closed goals keep their final status, phase, stop reason, `closedAt`, and history. |
| `/goal-cycle pause` | Pause the goal immediately (`stopReason: "user_paused"`). |
| `/goal-cycle resume` | Resume a paused, interrupted, or limited goal and send a continuation prompt. Refuses goals closed as `complete`, `unmet`, or stopped. |
| `/goal-cycle stop` / `cancel` | Cancel the goal terminally (`status: "cancelled"`). |
| `/goal-cycle clear` / `off` / `reset` / `none` | Close any open goal as `cancelled` with `stopReason: "cleared"` (already-closed goals keep their final status), archive it, clear active state, and remove the session instruction entry. |
| `/goal-cycle help` | Show the command reference. |
| `/goal` (mobile compatibility override) | Overrides the built-in `/goal` command when `mobile_goal_compat` and `register_command` are enabled: `pause`, `resume`, and `clear` act directly on goal-cycle state without sending a model prompt; any other text starts a goal cycle like `/goal-cycle <objective>`. If `command_name` is `goal`, the main goal-cycle command takes precedence. |

The first word of the argument text selects a subcommand. To start a goal whose first word is a
subcommand name (for example `resume the migration`), use `/goal-cycle replace resume the migration`.

Start, `edit`, and `replace` accept model-selection flags so you can choose models directly instead of
answering the coordinator's model question:

```sh
/goal-cycle Ship the feature --implementer anthropic/claude-sonnet-5-5 --reviewer openai/gpt-6
/goal-cycle Ship the feature --implementer a --implementer b --reviewer c   # multiple per role
/goal-cycle Ship the feature --skip-review                                 # no reviewer
/goal-cycle models --implementer impl-a --reviewer rev-b                   # change models later
```

When the selected models fill both roles (implementer plus reviewer or `--skip-review`), the goal
starts directly in phase `planning` and the coordinator skips model selection. Missing roles are
still collected through the `question` tool. Model flags may be repeated; quoted values and
`--flag=value` syntax are supported.

`skipReview` (or `--skip-review`) can only be enabled before any implementation cycle is recorded:
once `cycle >= 1`, enabling it is rejected so unresolved review findings cannot be bypassed after
the fact. Disabling `skipReview` is always allowed.

### Official OpenCode Mobile (Goal UI compatibility)

The native Goal UI in the official OpenCode Mobile apps (anomalyco iOS/Android) speaks server RPC
id `opencode.goal`: it reads method `get` and listens for `rpc.opencode.goal.changed`, and its
Pause/Resume/Clear buttons send the `/goal` command with text `pause`, `resume`, or `clear`.

No phone update is needed: the plugin runs on the server, and when `mobile_goal_compat` is enabled
(default) and an external server plugin registration wins the host's RPC/command registry, the
plugin registers the `opencode.goal` RPC and event bridge plus a `/goal` command override. The
mobile app simply connects to that server.

State mapping (the RPC `get` returns the mapped state directly, or `null`; events carry
`{ sessionID, goal }` with the same mapped state or `null`):

| goal-cycle state | mobile `Goal.State.status` | mobile `reason` |
| --- | --- | --- |
| `active` | `active` | `Phase: <phase>` or `Phase: <phase> · Cycle N` (when `cycle > 0`) |
| `paused` | `paused` | `Paused (<stopReason>)` (or `Paused`) |
| `budgetLimited` | `paused` | `Budget limited (<stopReason>)` |
| `usageLimited` | `paused` | `Usage limited (<stopReason>)` |
| `cancelled` with `stopReason: "interrupted"` | `paused` | `Interrupted (can be resumed)` |
| `complete` | `complete` | completion evidence (truncated to 240 chars) or `Cycle N` |
| `unmet` | `paused` | `Unmet: <blocker>` so the mobile UI does not claim the goal was reached |
| other `cancelled` (terminal) | `null` (no goal) | — |

Other `Goal.State` fields map as: `id` = goal id, `objective` = goal objective, `rounds` =
`autoTurns` (continuations in the current active stretch, matching upstream's continuation count),
`maxRounds` = `max_auto_turns` (`0` when unlimited), `boot` = `"goal-cycle"`, `stalls` =
`noProgressTurns` when positive, and `updatedAt` = goal `updatedAt`. The plugin emits the compat
`changed` event (best-effort; event failures never break state transitions) on every state change,
including `goal: null` on clear and session delete.

The `/goal` override (registered when both `mobile_goal_compat` and `register_command` are true):

- `/goal pause` pauses an `active` goal (`reason: "user_paused"`), or fails with
  `No active goal to pause.`
- `/goal resume` resumes a paused/limited/interrupted goal (enforcing the restricted-agent rule,
  and scheduling continuation when the plan is approved in an implementation phase), or fails with
  `No paused goal to resume.`
- `/goal clear` clears any current goal, or fails with `No goal is set.`
- `/goal` with empty text fails with the current status and
  `Usage: /goal <objective> | pause | resume | clear`.
- `/goal <objective>` starts a goal cycle through the normal start flow (same as
  `/goal-cycle <objective>`).
- Pause/resume/clear never send a model prompt, and invalid states reject the command so the mobile
  app shows the failure. `/goal-cycle` remains the canonical, full-featured command.

Set `"mobile_goal_compat": false` to disable both the `opencode.goal` RPC/event bridge and the
`/goal` override (`register_command: false` also skips `/goal` while keeping the RPC/event bridge).
If you rely exclusively on goal-cycle and want to avoid the built-in goal plugin's own `/goal`
handler and RPC registration entirely, disable it in `plugins` config:

```jsonc
{
  "plugins": ["opencode-goal-cycle-plugin", "-opencode.goal"]
}
```

### Workflow stages

1. **Select models** — if not supplied with flags/defaults; stored on the goal.
2. **Plan (read-only, hard gate)** — the coordinator inspects the repo, presents a plan, saves it
   with `draft_goal_cycle_plan`, and waits in phase `awaiting_approval`. Users can request edits;
   the coordinator revises and calls `draft_goal_cycle_plan` again. Implementation cannot start
   until the user explicitly approves and the coordinator calls `approve_goal_cycle_plan`. Moving a
   goal from an implementation phase (`implementing`/`verifying`/`reviewing`) back to a pre-approval
   phase (`selecting_models`/`planning`/`awaiting_approval`) clears plan approval while retaining the
   draft plan (`criteria`, `verificationCommands`, `summary`), so re-entering implementation requires
   `approve_goal_cycle_plan` again.
3. **Implement → verify → review → fix cycles** — the coordinator runs the implementer subagents
   with the selected implementer model(s), verifies integrated checks, runs fresh reviewer
   subagents with the selected reviewer model(s) unless review is skipped, reconciles findings,
   and records each cycle with `record_goal_cycle`. Cycles repeat until the exit gate passes; once
   the recorded state already meets the exit gate, the coordinator closes the goal instead of
   starting another cycle.
4. **Close** — `complete_goal_cycle` with evidence (`status: "complete"`) or a blocker
   (`status: "unmet"`).

### Tools

| Tool | Purpose |
| --- | --- |
| `get_goal_cycle` | Read the full goal state (status, phase, cycle, plan, models, implementer sessions, latest cycle). |
| `get_goal_cycle_history` | Read the current goal and archived goal cycles. |
| `set_goal_cycle` | Create or update the goal: objective, implementer/reviewer models, `skipReview`, workflow phase. Changing the objective resets plan approval. Moving the phase from an implementation phase back to a pre-approval phase clears plan approval while retaining draft `criteria`, `verificationCommands`, and `summary`, so re-entering implementation requires `approve_goal_cycle_plan` again. Selecting complete model roles while in `selecting_models` advances to `planning`. Restricted agents (`plan`) cannot create a goal or set implementation phases unless `allow_goal_execution_from_plan` is true. |
| `draft_goal_cycle_plan` | Save or update the draft plan (`criteria`, `verificationCommands`, `summary`) and move to `awaiting_approval` without approving. Omitted fields keep their previous draft values. |
| `approve_goal_cycle_plan` | Record the user-approved plan (`criteria`, `verificationCommands`, `summary`) and move to phase `implementing`. Call only after explicit user approval. Refused from restricted agents (`plan`) unless `allow_goal_execution_from_plan` is true. |
| `record_goal_cycle` | Record one cycle: `summary`, `checksPassed`, `verificationSummary`, `materialIssues`, `blockers`, `implementerSessions`, optional `cycle`. Triggers the stuck-loop pause when applicable. |
| `update_goal_cycle_status` | `action: "pause"` (default reason `awaiting_user`), `action: "resume"`, and/or a `phase` update. Phase updates from an implementation phase back to a pre-approval phase clear plan approval while retaining the draft plan. Resuming and phase updates to `implementing`/`verifying`/`reviewing` from a restricted agent (`plan`) are refused unless `allow_goal_execution_from_plan` is true; pause and pre-approval phase changes remain allowed. The complete action+phase combination is validated before any state change, timer cancellation, or `updated` event, so invalid combinations (for example resume + `implementing` without an approved plan) are rejected atomically. |
| `complete_goal_cycle` | Close the goal: `status: "complete"` with `evidence` (exit gate enforced) or `status: "unmet"` with a `blocker`. |
| `stop_goal_cycle` | Cancel the goal terminally. |
| `clear_goal_cycle` | Archive and clear the active goal. Open goals are closed as `cancelled` (`stopReason: "cleared"`, `closedAt` and a `cleared` history event recorded) before archiving; already-closed goals are archived with their final status unchanged. |

### Agents

On startup the plugin registers two subagents if they are not already defined (existing definitions
are never overwritten):

- `implementer` — `mode: "subagent"`, description "Scoped code implementation and focused tests",
  denies the `subagent` permission.
- `reviewer` — `mode: "subagent"`, description "Independent read-only code review", denies `edit`,
  `shell`, and `subagent`.

### Exit gate

`complete_goal_cycle` with `status: "complete"` requires all of the following:

1. The plan was approved with `approve_goal_cycle_plan`.
2. At least one cycle has been recorded (`cycle >= 1`).
3. The latest recorded cycle has `checksPassed === true`.
4. Either `skipReview` is true or the latest cycle has `materialIssues === 0`. `skipReview` can
   only be enabled before any cycle is recorded, so it cannot be flipped on to bypass unresolved
   review findings after the fact.
5. A non-empty `evidence` string is provided.

If any condition fails, the tool rejects with a numbered list of every unmet condition. `status:
"unmet"` requires a non-empty `blocker`.

Moving a goal from an implementation phase back to a pre-approval phase clears plan approval while
keeping the draft plan fields, so the exit gate stays closed until `approve_goal_cycle_plan` is
called again.

### Stuck-loop guardrail

When `record_goal_cycle` records a cycle whose issue persists from the previous cycle without
meaningful reduction:

- the same normalized blocker set (case/punctuation-insensitive) with a non-decreasing
  `materialIssues` count, or
- the same normalized `verificationSummary` on two failed check cycles, or
- an unreduced non-zero `materialIssues` count on two passing check cycles,

the goal is marked `stuckDetected: true`, paused with `stopReason: "stuck_loop"`, and the tool
response tells the coordinator to ask the user how to proceed.

### Lifecycle, budgets, and auto-continuation

- `experimental.idle` session hook → when the goal is `active`, `auto_continue` is enabled, the
  plan is approved, the phase is `implementing`, `verifying`, or `reviewing`, the session is not
  in a restricted agent, and the session owns no still-running subagent/image/video/codemode work,
  the plugin schedules a continuation after `min_continue_interval_seconds`. The continuation is
  delivered with `ctx.session.synthetic` (hidden from the timeline, never a queued user prompt).
  If a subagent is still running, the hook returns and runs again when that work finishes.
- When the exit gate is already met (approved plan, recorded cycle, latest checks passing, and zero
  unresolved material review issues unless review was skipped), the continuation prompt instructs
  `complete_goal_cycle` with `status: "complete"` and concrete `evidence` (verification results,
  review outcome, acceptance-criteria coverage) instead of prompting another implement/verify/review
  cycle. If the latest cycle still lists open `blockers`, the prompt instead defers completion:
  resolve and re-verify the blockers before completing, or close as `unmet` with a `blocker` if the
  goal genuinely cannot be met.
- Before scheduling it accounts for progress: a finished turn with no goal change since the last
  continuation increments `noProgressTurns`; reaching `max_no_progress_turns` pauses with
  `stopReason: "no_progress"` and a wrap-up message.
- Reaching `max_auto_turns`, `max_duration_seconds` (measured from the last resume), or
  `max_cycles` without a passing exit gate sets `status: "budgetLimited"` with a wrap-up prompt.
- `session.execution.failed` with a usage/rate-limit error (HTTP 429 or a matching message) sets
  `status: "usageLimited"` and stops auto-continuation.
- `session.execution.interrupted` with reason `user` cancels the goal with
  `stopReason: "interrupted"` while keeping its phase; `/goal-cycle resume` reopens it. `shutdown`
  and `inactivity` pause the goal; `superseded` leaves it active.
- `session.retry.scheduled` and `session.execution.started` cancel pending continuation timers.
- `session.deleted` clears timers and all storage keys for the session.
- Per-session goal/archive mutations (tools, commands, RPC, events, idle/continuation) are
  serialized by a keyed async lock around each load-modify-save and its `updated` publish, so
  concurrent writers within one server plugin instance cannot lose updates. Read-only snapshots
  (RPC `get`/`history`, `/goal-cycle` `status`/`plan`/`history` commands, and
  `get_goal_cycle`/`get_goal_cycle_history` tools) are taken under the same per-session lock, so
  they observe a consistent before-or-after goal/archive state and never a torn intermediate pair.
  The lock releases on errors, does not block other sessions, and is never held across external
  `ctx.session.prompt`/`synthetic` sends. Event handlers are dispatched concurrently across
  sessions while preserving per-session event order, and idle/continuation handlers re-check
  busy/retry state under the lock before mutating.

### Concurrency scope

The per-session keyed async lock is in-memory and serializes goal/archive read-modify-write
mutations, their `updated` publish, and read-only snapshots within a single server plugin instance
(process). It does not
coordinate separate lock instances or separate server processes: `ctx.storage` (`StorageDomain`)
provides only `get`, `set`, `remove`, and `scan` — no conditional write, compare-and-swap, or
transaction primitive — so there is no safe way for the plugin to coordinate multiple server
processes sharing the same storage. The plugin deliberately does not add a storage-based
pseudo-lock. Multi-process or shared-storage writers therefore remain last-writer-wins and
unsupported; run a single server process per storage scope, or ensure only one process writes a
session's keys.

## TUI

The TUI plugin (`./tui`):

- Appends a compact **prompt-footer status pill** to `prompt.footer.status` while a session has an
  active, paused, limited, or recently closed goal (closed goals stay visible for 5 minutes),
  modelled after the built-in `/goal` indicator: `◎ goal · implementing · cycle 2 · 1m 20s` (with
  `goal paused`, `goal limited`, `goal met`, `goal unmet`, or `goal cancelled` labels and status
  colors). Clicking it opens a detail dialog showing the objective, status/phase, cycle/auto-turn
  budget, elapsed time, models, plan summary, latest cycle, and stop reason/blocker/evidence.
- The detail dialog supports **Pause** (`p`), **Resume** (`r`), and **Clear** (`x`) with matching
  clickable actions, plus `Esc` to close.
- Appends the more detailed **Goal Cycle** block to `sidebar.content` with the status badge, phase,
  cycle counter, auto-turns, live elapsed time, selected models, and the latest cycle summary / stop
  reason / objective. Closed goals show closed progress (`cycle N`) without a retained phase,
  matching the prompt-footer pill and the Desktop GUI.
- Adds command palette entries: **Goal Cycle: Status**, **Goal Cycle: Pause**, **Goal Cycle: Resume**,
  **Goal Cycle: History**, **Goal Cycle: Clear**.
- Loads each session's state lazily, deduplicating concurrent loads and reusing a successful initial
  load; a transient RPC failure is not cached, so a subsequent `ensure`/`refresh` (for example
  switching back to the session or opening **Goal Cycle: Status**) retries and recovers.

## Desktop GUI

The Desktop GUI plugin (`./gui-experimental`, `gui/plugin.toml` + `gui/init.js`) adds a composer
pill above the session input, modelled after the built-in `/goal` pill:

- Active goal: `Goal · implementing · cycle 2` with accent tone.
- Other states: `Goal paused`, `Goal limited`, `Goal met`, `Goal unmet`, or `Goal cancelled` with
  matching warning/success/danger tones. Closed state is determined from the goal status
  (`complete`, `unmet`, `cancelled`), so an interrupted cancellation retains its stop reason but
  shows closed progress (`cycle N` without a phase), matching the TUI.
- Clicking the pill opens a popover with the objective, status/elapsed time, cycle and auto-turn
  progress, selected implementer/reviewer models, plan state, latest cycle, and stop reason /
  blocker / evidence, plus **Pause**, **Resume**, and **Clear**/**Dismiss** actions.
- It calls the `goal-cycle` RPC (`get`, `pause`, `resume`, `clear`) and listens to the
  `rpc.goal-cycle.updated` event, and declares only the `server-rpc` capability.
- The Desktop GUI loader evaluates `gui/init.js` as a standalone script without local relative
  module resolution, so `gui/init.js` embeds the pure formatting helpers; the GUI/TUI parity tests
  keep those helpers in sync with `gui/shared.cjs` (used by the server/TUI modules).

OpenCode Desktop asks for plugin approval the first time a GUI plugin (or a changed version) is
loaded. The pill appears automatically on the next load after enabling the plugin.

## RPC

`opencode-goal-cycle-plugin/rpc` exports `GoalCycleRpc`, an `Rpc.define` contract with JSON Schema
payloads (no extra runtime dependencies), `id: "goal-cycle"`:

| Method | Input | Output |
| --- | --- | --- |
| `get` | `{ sessionID }` | `{ goal: GoalCycleState \| null }` |
| `history` | `{ sessionID }` | `{ current: GoalCycleState \| null, archived: GoalCycleArchiveEntry[] }` |
| `pause` | `{ sessionID, reason? }` | `{ goal: GoalCycleState \| null }` |
| `resume` | `{ sessionID }` | `{ goal: GoalCycleState \| null, error?: string }` |
| `stop` | `{ sessionID, reason? }` | `{ goal: GoalCycleState \| null }` |
| `clear` | `{ sessionID }` | `{ cleared: boolean }` |

Event: `updated` with `{ sessionID, goal }`, emitted on every state change (and with `goal: null`
when cleared or deleted).

When `mobile_goal_compat` is enabled (default), the server also registers the compatibility
contract `opencode.goal`: method `get` (`{ sessionID }` -> mapped `Goal.State | null`) and event
`changed` (`{ sessionID, goal }`) for the official OpenCode Mobile Goal UI. See
[Official OpenCode Mobile (Goal UI compatibility)](#official-opencode-mobile-goal-ui-compatibility).

## Options

All options are read from `ctx.options`:

| Option | Default | Description |
| --- | --- | --- |
| `auto_continue` | `true` | Schedule continuation prompts after finished coordinator turns. |
| `max_auto_turns` | `25` | Maximum automatic continuation prompts per active stretch (`null` for unlimited). |
| `max_cycles` | `null` | Optional cycle cap; no fixed cap by default. |
| `min_continue_interval_seconds` | `3` | Delay before a scheduled continuation prompt is sent. |
| `max_duration_seconds` | `null` | Optional wall-clock budget measured from the last resume (`null` for unlimited). |
| `max_no_progress_turns` | `2` | Consecutive continuation turns without goal changes before pausing (`no_progress`). |
| `max_prompt_failures` | `3` | Failed continuation prompt deliveries before pausing (`continuation_failed`). |
| `restricted_agents` | `["plan"]` | Agents that may not start, resume, approve a plan, enter implementation phases, or auto-continue goals. |
| `allow_goal_execution_from_plan` | `false` | Allow goal execution from restricted agents. |
| `register_command` | `true` | Register the `/goal-cycle` slash command (and the `/goal` mobile compatibility override when `mobile_goal_compat` is enabled). |
| `command_name` | `"goal-cycle"` | Name of the main slash command. |
| `mobile_goal_compat` | `true` | Register the `opencode.goal` RPC/event bridge for the official mobile Goal UI and override `/goal` (the `/goal` override also requires `register_command`). |
| `default_implementers` | `[]` | Default implementer models for new goals. |
| `default_reviewers` | `[]` | Default reviewer models for new goals. |
| `max_objective_chars` | `100000` | Maximum objective length. |

## Development

Requires Node.js >= 22.13.0 and npm. `bun` is not required.

```sh
npm ci
npm run typecheck
npm run build
npm test
npm pack --dry-run
python3 -m py_compile .github/scripts/release.py
```

- `src/types.ts` — domain types, options parsing, `GoalCycleError`.
- `src/state.ts` — pure, storage-injectable state machine (lifecycle, exit gate, stuck-loop
  detection, budgets, archiving, continuation evaluation).
- `src/prompts.ts` — coordinator workflow prompt, session instruction block, continuation and
  wrap-up prompts.
- `src/view.ts` — prompt-footer pill, detail-dialog, and sidebar view models plus status/history
  report formatting; consumes the shared pure formatting helpers in `gui/shared.cjs`.
- `src/rpc.ts` — `GoalCycleRpc` JSON Schema contract and client types.
- `src/mobile-goal.ts` — official mobile Goal UI compatibility: `opencode.goal` RPC contract,
  pure `Goal.State` mapping, `/goal` prompt parsing, and usage text.
- `src/lock.ts` — dependency-free keyed async lock that serializes per-session mutations.
- `src/validate.ts` — tool input coercion helpers.
- `src/server.ts` — server plugin: agents, commands, tools, RPC handlers, event loop, timers.
- `src/tui.ts` — TUI plugin: RPC state controller, prompt-footer pill, detail dialog, sidebar slot,
  command palette entries.
- `gui/plugin.toml`, `gui/init.js` — OpenCode Desktop GUI plugin: composer pill and detail
  popover backed by the `goal-cycle` RPC.
- `gui/shared.cjs` — dependency-free pure formatting helpers shared by the state machine
  (`src/state.ts`) and the TUI/shared view layer (`src/view.ts`): elapsed time, truncation,
  closed-status detection, status badge/progress, dialog detail length, and models/plan/latest-cycle
  lines. `gui/init.js` embeds the same pure helpers because the Desktop GUI loader evaluates it as
  a standalone script; parity tests keep the two copies in sync.

`npm test` runs the TypeScript tests directly with Node's native type stripping and
`node:test`. See [CONTRIBUTING.md](CONTRIBUTING.md) for branch, commit, and release conventions.

## License

[MIT](LICENSE)
