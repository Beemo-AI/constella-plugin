# Constella coding agent memory feedback

- [x] Trace session, file, and save hooks plus installed skills and OpenCode.
- [x] Give a short line for memories actually used and for confirmed saves.
- [x] Surface a returned open conflict in its own scope and ask which option to keep.
- [x] Add explicit conflict lookup and confirmed resolution to the CLI and OpenCode.
- [x] Verify prompts, scope and approval against local fixtures and run the plugin suite.

## Review

All 310 plugin tests passed using local fixtures. The package dry run found all 18 required files. Claude Code and Codex hooks each handled 50 long records under the 10,000 character limit with one notice for the repeated conflict. Both choices, pending saves, read scope, stale tokens and explicit approval were tested. No live calls or release.
