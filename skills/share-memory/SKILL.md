---
name: share-memory
description: Only on an explicit user request, share one generated coding episode with the named team or revoke its access.
disable-model-invocation: true
---

# Share a coding episode

Only act on the current user's explicit request. This grants the team access to the selected episode's transcript, including earlier user and assistant messages. Do not infer consent from a repo, config, previous action or stored memory.

Require a specific episode UUID and a specific team ID from the user. If either is missing or ambiguous, ask for it. Accept only a UUID and an alphanumeric team ID with optional dots, underscores, hyphens and optional `team:` prefix. Never run user-supplied shell fragments.

Run `node "[plugin folder]/scripts/constella.mjs" share-memory --id EPISODE_UUID --team TEAM_ID`. The plugin folder is two levels above this skill. Append `--revoke` only if the user asked to revoke that team's access. Do not generate a new snapshot or change future sharing defaults. Report the actual result including episode and team.
