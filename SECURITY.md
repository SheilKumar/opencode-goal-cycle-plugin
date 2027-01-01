# Security Policy

## Reporting a vulnerability

Please report vulnerabilities privately through [GitHub's security advisories][advisories],
not in a public issue. If that page is unavailable for this repository, contact a repository
maintainer directly on GitHub instead of opening a public issue.

Please include the affected component (server plugin, TUI plugin, RPC contract, or release
tooling), steps to reproduce, and any relevant version or commit SHA. You should receive an initial
response within a week. Once a fix is released, the advisory will be published with credit to you
unless you ask otherwise.

## Scope

Security issues of particular interest include:

- Plugin option or tool-input handling that lets a model or user bypass the exit gate, the
  stuck-loop guardrail, the Plan-mode restriction, or configured budgets.
- Storage keys, session instruction entries, or RPC payloads that leak one session's goal state,
  objectives, implementer session IDs, or completion evidence into another session.
- Unintended widening of subagent permissions in the registered `implementer` or `reviewer` agents,
  or overwriting of user-defined agents.
- RPC handlers or event payloads that accept or emit malformed state, or fail open when validation
  fails.
- Release tooling or workflows that could publish unreviewed code, leak npm/GitHub credentials, or
  bypass review on protected branches.

## Supported versions

Before 1.0, only the latest tagged release receives security fixes.

[advisories]: https://github.com/SheilKumar/opencode-goal-cycle-plugin/security/advisories/new
