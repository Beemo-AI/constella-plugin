# STLLA-1642 — Review open conflicts in coding agents

- [x] Ask which option to keep when a relevant conflict is still open.
- [x] Require a clear choice and a current token in the CLI and OpenCode.
- [x] Check scope and confirmation using local fixtures.

## Review

All 312 plugin tests passed. The hook reported new conflicts on a previously shown rule in the same repo and another repo, and OpenCode matched the configured code places outside Git. Both choices, pending saves, scope checks and confirmation were covered without touching a live account.

# STLLA-1642 — Short notices for memories used or saved

- [x] Show a short line when the agent uses a memory.
- [x] Confirm a save only after a successful result.
- [x] Check the instructions, Claude Code and Codex hooks and OpenCode against local fixtures.

## Review

The plugin suite passed locally. No release or live account change.
