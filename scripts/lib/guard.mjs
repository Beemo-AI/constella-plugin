// The save guard: a check run right before the AI saves a memory (PreToolUse on Constella's memory_add).
// It stops one mistake: a TEAM save pinned to a repo that, on this machine, is personal (no
// `.constella.json`) or linked to a different team. Teammates would read what the person kept private.
// The box of each repo is read fresh from its own `.constella.json` (see repos.mjs), never guessed.
// It also holds the question for a save that does not say where it applies (`places` left out). Such a memory is
// stored as true everywhere, so one repo's rule would show up in every other project. The AI is asked, once per
// memory. The repo is never filled in for it: the folder a session sits in does not prove what a memory is about.
// It allows everything it cannot judge: personal saves, saves with no repo, repos this machine has never
// seen, and team names it cannot map. It never calls the network.

import { normalizeRepo, normalizeTeamBox } from './repo.mjs';
import { loadRepos, repoTeams } from './repos.mjs';
import { INVALID_SESSION_IDS } from './state.mjs';

const PERSONAL = new Set(['', 'me', 'personal']);
const BARE_TEAM_ID = /^([0-9a-f]{32}|t_[a-z0-9_-]+)$/i;
const LEGACY_BRANCH_HANDOFF_ID = /^handoff:[^:]+@[^:]+$/i;

/** The exact team box named by `to` ("team:<id>" or a bare team id), or '' for "team", a team name, or anything else. */
function exactBox(to) {
  const value = String(to || '').trim();
  if (value.toLowerCase().startsWith('team:') || BARE_TEAM_ID.test(value)) return normalizeTeamBox(value).toLowerCase();
  return '';
}

/**
 * Judge one memory_add call. `args` is the tool input ({ to, places, ... }); `cli` is how to run the CLI here.
 * Returns { deny: false } or { deny: true, repo, reason } where `reason` is told to the AI.
 */
export function checkSave(env, args, { cli = 'constella' } = {}) {
  const input = args && typeof args === 'object' ? args : {};
  const to = String(input.to ?? '').trim();
  if (PERSONAL.has(to.toLowerCase())) return { deny: false };
  const places = Array.isArray(input.places) ? input.places : [];
  const repos = [...new Set(places.map((p) => (p && typeof p === 'object' ? normalizeRepo(p.repo) : '')).filter(Boolean))];
  if (!repos.length) return { deny: false };
  const wanted = exactBox(to);
  const data = loadRepos(env);
  for (const repo of repos) {
    const { known, teams } = repoTeams(env, repo, data);
    if (!known) continue;
    const linked = new Set([...teams].map((t) => t.toLowerCase()));
    if (!linked.size) {
      return {
        deny: true,
        repo,
        reason:
          `Not saved: on this machine "${repo}" is a personal repo (it has no .constella.json), so memories pinned to it stay in to="me" and never go to a team box. ` +
          `Save it again with to="me". Only if the user clearly wants this repo's memory shared with the team: ask them first, then link the repo ` +
          `(${cli} team link --team <team id>, run in that repo; it writes .constella.json) and save again. Do not drop places= to get around this.`,
      };
    }
    if (wanted && !linked.has(wanted)) {
      const other = [...teams].join(', ');
      return {
        deny: true,
        repo,
        reason:
          `Not saved: on this machine "${repo}" is linked to ${other} (its .constella.json), not ${to}. ` +
          `Memories pinned to it go to that repo's own box: save again with to="${[...teams][0]}", or ask the user which team should get it. Do not drop places= to get around this.`,
      };
    }
  }
  return { deny: false };
}

/**
 * Guard per-session personal handoff writes on `memory_add(kind="handoff")`:
 * - Reject placeholder session IDs (`"default"`, `"unknown"`, etc.) that would collide across sessions.
 * - Redirect legacy shared branch IDs (`handoff:<repo>@<branch>`) to this session's opaque handoff ID.
 * - Prevent passing `replaces` against another session's handoff (prior handoffs are read-only background).
 */
export function checkHandoffSave(args, identity = null) {
  const input = args && typeof args === 'object' ? args : {};
  if (String(input.kind ?? '').trim().toLowerCase() !== 'handoff') return { deny: false };

  const rawSid = typeof input.session_id === 'string' ? input.session_id.trim() : '';
  const targetId = identity && identity.handoffId ? identity.handoffId : '';
  const targetSid = identity && identity.sessionId ? identity.sessionId : '';
  if (rawSid && INVALID_SESSION_IDS.has(rawSid.toLowerCase())) {
    const hint = targetId
      ? ` Use id="${targetId}"${targetSid ? ` and session_id="${targetSid}"` : ''}.`
      : ' Omit session_id when your host has none and reuse the returned memory_id on updates.';
    return {
      deny: true,
      repo: '',
      reason: `Not saved: "${rawSid}" is a shared placeholder and must never be used as a handoff session_id.${hint}`,
    };
  }

  const rawId = typeof input.id === 'string' ? input.id.trim() : '';
  if (rawId && LEGACY_BRANCH_HANDOFF_ID.test(rawId) && targetId) {
    return {
      deny: true,
      repo: '',
      reason:
        `Not saved: "${rawId}" is a legacy branch-shared handoff id that overwrites parallel sessions on the same branch. ` +
        `Save this session's handoff with id="${targetId}"${targetSid ? ` and session_id="${targetSid}"` : ''} instead.`,
    };
  }

  const replaces = typeof input.replaces === 'string' ? input.replaces.trim() : '';
  if (replaces && targetId && replaces !== targetId) {
    return {
      deny: true,
      repo: '',
      reason:
        `Not saved: do not pass replaces="${replaces}" on a handoff — treat a prior session's handoff as read-only background ` +
        `and save a distinct handoff for this session with id="${targetId}"${targetSid ? ` and session_id="${targetSid}"` : ''}.`,
    };
  }

  return { deny: false };
}

/** True when a NEW memory leaves `places` out. `places: []` is an answer ("true everywhere"), and so is any place. */
export function needsPlace(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args.places)) return false;
  // The server keeps the old memory's places for these two, so there is nothing to ask.
  return !args.replaces && !args.same_as;
}

/** The question sent back to the AI. `repos`: the repos this session is in or has worked in, the current one first. */
export function placeQuestion(repos) {
  const [here, ...others] = repos;
  const also = others.length ? ` This session also worked in ${others.slice(0, 5).join(', ')}: give one place object per repo it applies to.` : '';
  return (
    'Not saved yet: this memory does not say where it applies, and a memory without that counts as true in every project. Save it again with subject= (the ONE thing it is about, by its own name) and places= set. ' +
    `Only true in one repo: places=[{"repo": "${here}"}], adding "path" (paired with "repo") and optional "function_name" only when the memory specifically applies to that folder, file, or function.${also} ` +
    'True everywhere, such as a global personal preference: places=[]. ' +
    'About something that is not a repo: name it, such as places=[{"kind": "client", "key": "<name>"}]. ' +
    'Go by what the memory says, not by the folder this session is in, the current tab, or a recent edit alone. If you cannot tell, ask the user.'
  );
}
