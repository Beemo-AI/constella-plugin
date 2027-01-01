---
name: handoff
description: Save a Constella handoff now, so the next session or another AI tool can pick up this work. Use when the user pauses, stops, switches tool or machine, finishes a chunk of work, or after a context compaction.
---

# Save a handoff now

1. Verify the actual task repositories against their Git remotes or remote targets. The starting directory may be unrelated. For each affected repo (`owner/name`, lowercase), find the current branch (`git rev-parse --abbrev-ref HEAD`) to mention in the text.

2. Use this session's per-session handoff `id` and `session_id` printed in the session-start block (format `handoff:<tool>:<opaque-hash>`, or a fresh opaque task handle when the host has no reliable session ID). Never fall back to a shared branch name (`handoff:<repo>@<branch>`) or a shared placeholder such as `"default"` — parallel sessions on the same branch each keep their own handoff. If your host has no session ID, capture the `memory_id` / `id` returned by your first handoff save and pass it back on updates so you update one handoff instead of creating duplicates. Keep one summary per session even when your branch or affected repos change.

3. If the user asks to resume a prior handoff from another session or tool (from the user-selected personal handoff candidates), ask them to pick one, open it with `memory_read(entry_id="<ref>")` (or `constella read --id <ref>` in the CLI), and treat that prior handoff as read-only background only. Start a distinct handoff for this new session — NEVER alter, overwrite, or pass `replaces` against the prior session's or tool's handoff.

4. Call `memory_add` (see the `memory` skill for the tool's full name):

```
memory_add(
  kind="handoff",
  id="handoff:claude-code:<session-hash>",
  session_id="<this-session-id>",
  places=[{"repo": "acme/web-app"}],
  to="me",
  text="Goal: what we are trying to get done
Done: what is finished and works
Next: the very next steps, in order
Open questions: what is not decided yet, and who decides
Branch and key files: the branch, and the files that matter most"
)
```

   Use exactly those five parts, in that order. In Done, include the initial state, what changed and what you verified. Keep untested work explicit. When work spans repos, list one place object per affected repo and identify which changes belong to each while keeping one handoff for this session. Keep unconfirmed suggestions in Open questions, record confirmed decisions separately (never mark a handoff as a decision), and keep the handoff personal (`to="me"`) unless the user explicitly asks to share it.

5. After confirmation, say “Saved handoff to Constella.” For an explicit handoff request also show the five parts. If you used an earlier handoff, include a short “From Constella” line with its gist. Follow the memory skill for open conflicts. Report pending or failed saves plainly.

Never put secrets, keys or long code in a handoff.
