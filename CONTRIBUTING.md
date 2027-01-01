# Contributing to opencode-goal-cycle-plugin

Thanks for helping improve the goal-cycle plugin. The project is a standalone TypeScript/ESM
OpenCode V2 plugin; please keep the state machine in `src/state.ts` pure and storage-injectable and
cover behavior changes with `node:test` tests.

## Development setup

Requires Node.js >= 22.13.0 and npm. `bun` is not required.

```sh
npm ci
npm run typecheck
npm run build
npm test
npm pack --dry-run
python3 -m py_compile .github/scripts/release.py
```

`npm test` runs `node --experimental-strip-types --test test/*.test.ts`. CI runs all of the
commands above.

## Making changes

- Keep the OpenCode plugin API aligned with the installed `@opencode/plugin` types. When bumping
  `@opencode/plugin`, read the updated `.d.ts` files in `node_modules/@opencode/plugin/` before
  changing event names, tool definitions, command definitions, RPC definitions, or TUI slot/keymap
  calls.
- Add or update tests for behavior changes, especially around exit-gate conditions, stuck-loop
  detection, budgets, auto-continuation, Plan-mode restrictions, instructions sync, and RPC
  schemas.
- Keep the RPC JSON Schemas in `src/rpc.ts` in sync with `GoalCycleState` in `src/types.ts`;
  `test/rpc.test.ts` compiles them the same way OpenCode does and decodes real payloads.
- Update `CHANGELOG.md` for user-visible changes.
- Do not commit secrets, credentials, or tokens.

## Branches and pull requests

`develop` is the default branch and where all work is staged. Create a short-lived branch from
`develop`, for example `feature/...`, `fix/...`, `chore/...`, `docs/...`, or `ci/...`, and open a
pull request into `develop`. Pull requests into `develop` are squash-merged. Keep pull requests
focused and explain what changed and how it was tested. Complete the pull request template checklist
before requesting review.

`main` is the protected release branch. Only release pull requests from `develop` are merged into
`main`, using a merge commit.

Commit subjects use conventional prefixes (`feat:`, `fix:`, `chore:`, `docs:`, `ci:`, `refactor:`,
`test:`) because release versions are derived from them. Mark breaking changes with `!:` or a
`BREAKING CHANGE:` footer.

## Releases

Releases are fully automated by the **Release** workflow on every push to `main` (and can also be
dispatched manually from `main`):

1. It computes the next SemVer version from commits since the last tag (`feat:` bumps minor,
   breaking changes bump major, everything else bumps patch). If `package.json` was already bumped
   manually to an untagged version, it releases that version instead.
2. When an automatic bump is needed, it updates `package.json`, `package-lock.json`,
   `gui/plugin.toml`, and `CHANGELOG.md`, commits the release metadata (`chore(release): vX.Y.Z`)
   to `main`, and verifies that commit (typecheck, build, test, pack).
3. It packs the npm tarball with a SHA256 checksum, creates the `vX.Y.Z` tag, and publishes a GitHub
   release with generated notes. Versions with a `0.` major are published as prereleases.
4. It publishes the package to npm using Trusted Publishing (OIDC) with provenance. If the npm
   Trusted Publisher is not configured yet, only this job fails; the GitHub release and back-merge
   are not blocked.
5. It merges `main` back into `develop` so the version bump and release history stay in sync.

## Security

Please follow [`SECURITY.md`](SECURITY.md) for vulnerability reports. Never open a public issue
containing exploit details or credentials.
