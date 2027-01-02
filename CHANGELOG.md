# Changelog

All notable changes to this project are documented in this file. The format is
based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this
project adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [1.1.0] - 2027-01-02

### Added
- Add official mobile Goal UI compatibility (#28)

### Added
- Official OpenCode Mobile (anomalyco iOS/Android) native Goal UI compatibility: register the
  `opencode.goal` RPC (`get`) and `rpc.opencode.goal.changed` event bridge mapping goal-cycle state
  to upstream `Goal.State`, override `/goal` for `pause`/`resume`/`clear` (and `/goal <objective>`
  to start a goal cycle), and add the `mobile_goal_compat` option (default `true`).

## [1.0.3] - 2027-01-01

### Fixed
- Stage plugin manifest in release version bump

### Fixed
- Stage `gui/plugin.toml` in the Release workflow's version-bump commit so the Desktop GUI manifest
  version stays in sync with `package.json`, and assert manifest/package version parity in the GUI
  tests.

## [1.0.2] - 2027-01-01

### Fixed
- Make Desktop GUI plugin self-contained

### Fixed
- Make the Desktop GUI plugin self-contained by embedding the pure formatting helpers in
  `gui/init.js` instead of requiring `./shared.cjs`; the Desktop GUI loader evaluates `init.js` as a
  standalone script and could not resolve the relative module (`module not found: "./shared.cjs"`).
  `gui/shared.cjs` remains the source used by `src/state.ts`/`src/view.ts`, and parity tests keep
  the embedded copies aligned.
- Keep `gui/plugin.toml`'s version in sync with package releases; `release.py prepare` now updates
  the manifest version alongside `package.json`, `package-lock.json`, and `CHANGELOG.md`.

## [1.0.1] - 2027-01-01

### Changed
- Share GUI and TUI formatting helpers
- Document single-instance concurrency scope of keyed lock

### Fixed
- Lock read-only goal snapshots under per-session lock

### Changed
- Consolidate duplicated pure formatting helpers (elapsed time, truncation, closed-status
  detection, status badge/progress, dialog detail length, and models/plan/latest-cycle lines)
  between the Desktop GUI (`gui/init.js`), the state machine (`src/state.ts`), and the TUI/shared
  view layer (`src/view.ts`) into a single dependency-free `gui/shared.cjs` module consumed by all
  three, preserving rendered output. The TUI sidebar now derives closed-status progress from the
  shared helper instead of showing a retained phase, and latest-cycle lines omit trailing summary
  separators when the summary is empty.
- Document that the per-session keyed lock is scoped to one server plugin instance; multi-process
  shared-storage writers remain last-writer-wins because `StorageDomain` has no conditional
  write/transaction primitive (no unsafe storage-based pseudo-lock is added).

### Fixed
- Take read-only goal/archive snapshots under the per-session keyed lock (RPC `get`/`history`,
  `/goal-cycle` `status`/`plan`/`history` commands, and `get_goal_cycle`/`get_goal_cycle_history`
  tools) so concurrent reads never observe intermediate clear/start archive pairs (such as a goal
  appearing as both current and archived, or a missing/torn pair).

## [1.0.0] - 2027-01-01

### Breaking changes
- prevent late skipReview from bypassing the exit gate

### Fixed
- Remove unreachable wrap-up prompt branches
- Retry TUI initial load after transient failure
- Determine Desktop GUI closed state from status
- Prompt completion when the exit gate is already met
- Reset plan approval when leaving implementation phases
- Archive cleared goals as closed
- Serialize per-session goal mutations with a keyed lock
- Make update_goal_cycle_status atomic
- Enforce restricted agents across goal-cycle tools
- Prevent late skipReview from bypassing the exit gate

### Changed
- Remove unreachable `usage_limit` and `stuck` branches from `formatWrapUpPrompt` and derive
  `WrapUpKind` from `ContinuationWrapUp`, so the wrap-up prompt kinds match every value passed at
  runtime (`budget`, `no_progress`, `continuation_failed`); usage-limit and stuck-loop state
  transitions are unchanged.

### Fixed
- Retry the TUI initial goal load on a subsequent `ensure`/`refresh` after a transient RPC failure
  instead of permanently caching the failure; concurrent loads still share one request and a
  successful load is not refetched.
- Determine Desktop GUI closed state from `goal.status` instead of `goal.phase`, so
  interrupted-cancelled goals (status `cancelled` with a retained phase such as `implementing`)
  show closed progress (`cycle N`, no phase) like the TUI while keeping the stop reason and
  Resume action.
- Stop auto-continuation prompts from nudging the coordinator into another implement/fix/review
  cycle when the exit gate is already met; the continuation prompt now instructs calling
  `complete_goal_cycle` with `status: "complete"` and concrete `evidence` (verification results,
  review outcome, acceptance-criteria coverage), while gate-unmet prompts keep the existing
  phase-specific next-step and "keep cycling" guidance. When checks pass but the latest cycle
  still lists open `blockers`, the continuation prompt defers completion and instructs resolving
  and re-verifying them or closing as `unmet` with a `blocker`.
- Reset plan approval when `set_goal_cycle` / `update_goal_cycle_status` moves a goal from an
  implementation phase (`implementing`/`verifying`/`reviewing`) back to a pre-approval phase
  (`selecting_models`/`planning`/`awaiting_approval`), retaining the draft `criteria`,
  `verificationCommands`, and `summary` so re-entering implementation requires
  `approve_goal_cycle_plan` again.
- Archive open goals cleared with `clear_goal_cycle` / `/goal-cycle clear` as closed `cancelled` goals
  (`closedAt` set, `stopReason: "cleared"`, `cleared` history event) instead of leaving an active
  record in goal-cycle history; already-closed goals keep their final status, phase, stop reason,
  `closedAt`, and history.
- Reject enabling `skipReview` after implementation cycles have been recorded so unresolved review
  findings cannot be bypassed at the exit gate.
- Enforce restricted-agent checks consistently across goal-cycle tools: `set_goal_cycle` cannot
  create goals or enter implementation phases, `approve_goal_cycle_plan` cannot approve, and
  `update_goal_cycle_status` rejects implementation phase updates and safely treats missing agent
  context as unrestricted instead of the literal string `"undefined"`.
- Make `update_goal_cycle_status` atomic for combined action+phase calls: the full combination is
  validated before mutating state, cancelling the continuation timer, or emitting the RPC `updated`
  event, so invalid calls (such as resume + `implementing` without an approved plan) have no effect.
- Serialize per-session goal/archive read-modify-write mutations and their RPC `updated` publishes
  with a keyed async lock so concurrent tool, command, RPC, event, and idle/continuation mutations
  cannot lose updates; the lock releases on errors, does not block other sessions, and is not held
  across external prompt/synthetic sends. Event handlers are dispatched concurrently across
  sessions without blocking the stream reader while preserving per-session order, and idle
  continuation re-checks busy/retry state under the lock before mutating or scheduling.

## [0.4.0] - 2027-01-01

### Added
- Add Desktop composer pill and detail popover

## [0.3.0] - 2027-01-01

### Added
- Add model flags, models and plan commands, and draft plan editing

## [0.2.0] - 2027-01-01

### Added
- Add prompt-footer goal status pill and fix continuation

## [0.1.3] - 2027-01-01

### Changed
- Remove standalone pause_goal_cycle and resume_goal_cycle commands

## [0.1.2] - 2027-01-01

### Fixed
- Prefix tarball path with ./ for npm publish

## [0.1.1] - 2027-01-01

### Changed
- Normalize repository.url in package.json

## [0.1.0] - 2027-01-01

### Added
- Add durable per-session goal-cycle state (`session/<sessionID>/goal`) with bounded lifecycle
  history and a 25-entry archive per session.
- Add structured coordinator tools: `get_goal_cycle`, `get_goal_cycle_history`, `set_goal_cycle`,
  `approve_goal_cycle_plan`, `record_goal_cycle`, `update_goal_cycle_status`,
  `complete_goal_cycle`, `stop_goal_cycle`, and `clear_goal_cycle`.
- Add enforced exit gate for `complete_goal_cycle` that reports every unmet condition.
- Add stuck-loop guardrail that pauses the goal when the same normalized blocker or failure
  persists across two consecutive cycles without meaningful reduction.
- Add auto-continuation prompts with budgets (`max_auto_turns`, `max_duration_seconds`,
  `max_cycles`), no-progress detection, and continuation failure handling.
- Add `/goal-cycle` command family (`status`, `history`, `pause`, `resume`, `stop`/`cancel`,
  `clear`/`off`/`reset`/`none`, `edit <objective>`, `replace <objective>`, `<objective>`) plus
  `/pause_goal_cycle` and `/resume_goal_cycle`.
- Add automatic `implementer` and `reviewer` subagent registration without overwriting existing
  agents.
- Add Plan-mode protection for starting, resuming, and auto-continuing goals.
- Add session instruction entry sync (`goal-cycle`) so state survives compaction.
- Add typed `goal-cycle` RPC contract (JSON Schema) with `get`, `history`, `pause`, `resume`,
  `stop`, `clear`, and an `updated` event.
- Add TUI plugin with a live `sidebar.content` goal status block and Goal Cycle command palette
  entries.
- Add release automation (`release.py`, CI, release workflow with GitHub release, npm Trusted
  Publishing, and develop back-merge).

[Unreleased]: https://github.com/SheilKumar/opencode-goal-cycle-plugin/compare/v1.1.0...main
[1.1.0]: https://github.com/SheilKumar/opencode-goal-cycle-plugin/releases/tag/v1.1.0
[1.0.3]: https://github.com/SheilKumar/opencode-goal-cycle-plugin/releases/tag/v1.0.3
[1.0.2]: https://github.com/SheilKumar/opencode-goal-cycle-plugin/releases/tag/v1.0.2
[1.0.1]: https://github.com/SheilKumar/opencode-goal-cycle-plugin/releases/tag/v1.0.1
[1.0.0]: https://github.com/SheilKumar/opencode-goal-cycle-plugin/releases/tag/v1.0.0
[0.4.0]: https://github.com/SheilKumar/opencode-goal-cycle-plugin/releases/tag/v0.4.0
[0.3.0]: https://github.com/SheilKumar/opencode-goal-cycle-plugin/releases/tag/v0.3.0
[0.2.0]: https://github.com/SheilKumar/opencode-goal-cycle-plugin/releases/tag/v0.2.0
[0.1.3]: https://github.com/SheilKumar/opencode-goal-cycle-plugin/releases/tag/v0.1.3
[0.1.2]: https://github.com/SheilKumar/opencode-goal-cycle-plugin/releases/tag/v0.1.2
[0.1.1]: https://github.com/SheilKumar/opencode-goal-cycle-plugin/releases/tag/v0.1.1
[0.1.0]: https://github.com/SheilKumar/opencode-goal-cycle-plugin/releases/tag/v0.1.0
