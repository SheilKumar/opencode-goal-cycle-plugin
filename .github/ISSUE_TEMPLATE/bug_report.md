---
name: Bug report
about: Something in opencode-goal-cycle-plugin behaves incorrectly
title: "[Bug]: "
labels: ["bug"]
---

## What happened, and what did you expect?

<!-- Describe the actual behavior and the behavior you expected. -->

## How to reproduce

<!-- Commands, plugin options, goal objective, and any relevant log output. -->

```sh
# Example: /goal-cycle ... command or opencode.jsonc plugin entry
```

## Environment

- opencode-goal-cycle-plugin version:
- OpenCode version (`opencode --version`):
- Node.js version (`node --version`):
- OS:
- Plugin options used in `opencode.json(c)`:

## Relevant logs or state

<!-- Redact secrets, API keys, and tokens before pasting. If possible include the
output of `get_goal_cycle` / `/goal-cycle status` for the affected session. -->

## Affected area

- [ ] Server plugin (commands, tools, agents, events, auto-continuation)
- [ ] Exit gate / stuck-loop guardrail / budgets
- [ ] RPC contract (`goal-cycle` methods or `updated` event)
- [ ] TUI plugin (sidebar block, command palette)
- [ ] Release tooling / CI
- [ ] Other / unsure

> For security issues, use the private reporting process in `SECURITY.md` instead of filing a public issue.
