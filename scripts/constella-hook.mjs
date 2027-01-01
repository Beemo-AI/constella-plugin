#!/usr/bin/env node
// The one Constella hook, for Claude Code and Codex.
//   start    SessionStart: put the last handoff, the rules and the repo's notes in front of the AI
//   file     PreToolUse on file edits: show what is pinned to that file's folders, once per folder per session;
//            the first edit in a repo this session has not loaded yet also brings that repo's handoff and rules
//   save     PreToolUse on Constella's memory_add: refuse a team save pinned to a repo that is personal (or another
//            team's) on this machine, and send a save back once when it does not say where the memory applies
//            (see lib/guard.mjs). Reads local files only, never the network
//   compact  PreCompact: tell the summary what to keep (Claude Code only; Codex ignores PreCompact text)
// Each repo's memory box (personal or which team) is read fresh from its own .constella.json every time.
// The list of repos on this machine (~/.constella/repos.json, lib/repos.mjs) stays on this machine.
// It never breaks a session, and it blocks nothing except the saves the guard sends back. On any failure (no
// key, no git, no network, an error answer, bad JSON, too slow) `start` prints a short fallback and the others
// print nothing (the guard then allows the save). Exit code is always 0
// and nothing is written to stderr. The key is sent only in the Authorization header to the Constella API.
// What leaves the machine: the repo name and the repo-relative paths of files being edited. Never file
// contents, the branch, or the transcript. The branch is only used locally, inside the text shown to the AI.
// A cloud session's conversation has a hook of its own: cloud-hook.mjs.

import { createHash } from 'node:crypto';
import path from 'node:path';
import { implicitRepo } from '../opencode/relevance.mjs';
import { toolFeedback } from '../opencode/feedback.mjs';
import { fileURLToPath } from 'node:url';

import { apiCredentials, callCodeMap, callTool, resolveRepoScope } from './lib/api.mjs';
import {
  extractL1Metadata,
  hasSuperagent,
  isCodeMapActive,
  queryGraphNeighbors,
  queueDirtyFiles,
  queueMemoryChanged,
  syncMemoryOverlay,
} from './lib/code-map.mjs';
import { debugLog } from './lib/debug.mjs';
import {
  compactInstructions,
  crossRepoBlock,
  fallbackBlock,
  fileBlock,
  linkElsewhereNotice,
  noRepoFallbackBlock,
  noRepoStartBlock,
  siblingSection,
  startBlock,
} from './lib/format.mjs';
import { checkHandoffSave, checkSave, needsPlace, placeQuestion } from './lib/guard.mjs';
import { detectHost, editedFiles, memoryToolResult, pickMode, readStdinJson } from './lib/input.mjs';
import { detectRepo, filesByRepo, folderOf, readRepoConfig } from './lib/repo.mjs';
import { folderBox, foldersOf, listRepos, recordRepo, recordRepos, scanChildren, shortDir } from './lib/repos.mjs';
import {
  isRepoSeen,
  isTeamAccessDenied,
  loadState,
  markRepoSeen,
  pruneSessions,
  rememberTeamAccessDenied,
  resolveSessionIdentity,
  saveState,
} from './lib/state.mjs';

// Node 18 prints an "experimental fetch" warning to stderr; a hook must stay silent there.
process.emitWarning = () => {};

const BUDGET_MS = { start: 3000, file: 1500, postfile: 800, postsave: 800, postread: 800, stop: 1500, save: 800, compact: 500 };
const CLI_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'constella.mjs');
const SAFETY_MS = 80;

let finished = false;
let fallbackOutput = '';
let watchdog = null;

/** Print `text` (if any) and exit 0, exactly once. */
function finish(text) {
  if (finished) return;
  finished = true;
  if (watchdog) clearTimeout(watchdog);
  const exit = () => process.exit(0);
  setTimeout(exit, 300);
  if (!text) return exit();
  try {
    process.stdout.write(text, exit);
  } catch {
    exit();
  }
}

/** A hook answer that adds `text` to the AI's context (and optional `systemMessage` for the user's screen). */
function contextJson(event, text, { systemMessage = '' } = {}) {
  const payload = { hookSpecificOutput: { hookEventName: event, additionalContext: text } };
  if (systemMessage) payload.systemMessage = systemMessage;
  return JSON.stringify(payload);
}

/** True when the block shows this id: items end with "[id]", the handoff says "id <id>)". */
function wasShown(text, id) {
  return text.includes(`[${id}]`) || text.includes(`id ${id})`);
}

/** Milliseconds left in this run's budget, minus a small safety margin. */
function remaining(started, budget) {
  return Math.max(50, budget - (Date.now() - started) - SAFETY_MS);
}

/**
 * Call `memory_recall` for `mode="start"`, retrying once WITHOUT `session_id` if an older
 * pre-Phase-6 server treated `session_id` as a hard filter and returned empty `sources`
 * with no `handoff_candidates` array.
 */
async function callStartRecall({ base, key, client, args, timeoutMs }) {
  let res = await callTool({ base, key, client, name: 'memory_recall', args, timeoutMs });
  if (
    res.ok &&
    res.result &&
    Array.isArray(res.result.sources) &&
    res.result.sources.length === 0 &&
    !Array.isArray(res.result.handoff_candidates) &&
    args &&
    args.session_id
  ) {
    const { session_id: _dropped, ...legacyArgs } = args;
    res = await callTool({ base, key, client, name: 'memory_recall', args: legacyArgs, timeoutMs });
  }
  return res;
}

/** SessionStart: recall this session's handoff (or explicit candidates), rules and repo items as one compact block. */
async function runStart({ env, input, host, started, budget }) {
  const compact = input.source === 'compact';
  const cwd = input.cwd || process.cwd();
  const identity = resolveSessionIdentity({ env, input, host });
  fallbackOutput = contextJson(
    'SessionStart',
    fallbackBlock({ repo: '', branch: '', compact, host, sessionId: identity.sessionId, handoffId: identity.handoffId }),
  );
  const info = await detectRepo(cwd, 700);
  if (!info.top) return runStartNoRepo({ env, input, host, started, budget, cwd, compact, identity });
  const repoConfig = readRepoConfig(info.top);
  const deniedCached = Boolean(repoConfig && isTeamAccessDenied(env, repoConfig.team));
  let resolved = resolveRepoScope({ env, repoConfig, detectedRepo: info.repo, deniedTeam: deniedCached });
  const buildFallback = (scopeInfo) =>
    contextJson(
      'SessionStart',
      fallbackBlock({
        repo: scopeInfo.repo,
        branch: info.branch,
        compact,
        host,
        sessionId: identity.sessionId,
        handoffId: identity.handoffId,
        recallScope: scopeInfo.recallScope,
        teamBox: scopeInfo.team,
        saveTo: scopeInfo.saveTo,
        teamName: repoConfig && scopeInfo.shared ? repoConfig.teamName : '',
      }),
    );
  let fallback = buildFallback(resolved);
  fallbackOutput = fallback;
  pruneSessions(env);
  recordRepo(env, { top: info.top, repo: resolved.repo });
  saveState(identity.state);

  const { key, base } = apiCredentials(env);
  if (!key) {
    debugLog(env, { mode: 'start', host, outcome: 'no_key', repo: resolved.repo, ms: Date.now() - started });
    return finish(fallback);
  }
  let didFallback = deniedCached;
  const startArgs = {
    mode: 'start',
    ...implicitRepo(resolved.repo),
    limit: 50,
    scope: resolved.recallScope,
    ...(identity.sessionId ? { session_id: identity.sessionId } : {}),
  };
  let res = await callStartRecall({
    base,
    key,
    client: host,
    args: startArgs,
    timeoutMs: remaining(started, budget),
  });
  // Outside contributor cloned a team repo: fall back cleanly to personal memory and cache the denial for 1 hour.
  if (!res.ok && resolved.shared && res.status === 403 && res.code === 'not_a_team_member') {
    rememberTeamAccessDenied(env, resolved.team);
    didFallback = true;
    resolved = resolveRepoScope({ env, repoConfig, detectedRepo: info.repo, deniedTeam: true });
    fallback = buildFallback(resolved);
    fallbackOutput = fallback;
    res = await callStartRecall({
      base,
      key,
      client: host,
      args: { ...startArgs, scope: 'me' },
      timeoutMs: remaining(started, budget),
    });
  }
  const sources = res.ok && res.result && Array.isArray(res.result.sources) ? res.result.sources : null;
  if (!sources) {
    debugLog(env, { mode: 'start', host, outcome: 'fallback', status: res.status, code: res.code, error: res.error, repo: resolved.repo, ms: Date.now() - started });
    return finish(fallback);
  }
  const handoffCandidates = Array.isArray(res.result.handoff_candidates) ? res.result.handoff_candidates : [];

  // First-time repo initialization notice (never mark seen on a team-access fallback).
  let firstSeenNotice = '';
  if (!didFallback && resolved.repo && !isRepoSeen(env, resolved.repo)) {
    markRepoSeen(env, resolved.repo);
    if (sources.length === 0) {
      firstSeenNotice = resolved.shared
        ? `Constella memory active for ${resolved.repo} (shared team memory + private personal memory).`
        : `Constella memory initialized for ${resolved.repo} (private). Run /constella:init to seed from docs, or ask to invite a teammate to share this repo.`;
    }
  }

  const teamSkippedNotice =
    didFallback && repoConfig && repoConfig.team
      ? `Note: team memory (${repoConfig.team}) was skipped because your account is not a member yet — using personal memory only. If invited, run "constella team join ${repoConfig.team}" and start a new session.`
      : '';

  const text = startBlock({
    repo: resolved.repo,
    branch: info.branch,
    sources,
    seen: identity.state.shown,
    handoffCandidates,
    handoffId: identity.handoffId,
    host,
    sessionId: identity.sessionId,
    saveTo: resolved.saveTo,
    recallScope: resolved.recallScope,
    teamBox: resolved.team,
    teamName: repoConfig && resolved.shared ? repoConfig.teamName : '',
    firstSeenNotice,
    teamSkippedNotice,
    linkNotice: didFallback ? '' : linkedElsewhere(env, resolved, info.top),
    appendix: siblingSection(sameTeamRepos(env, resolved)),
    compact,
  });

  // Remember what this context now holds, so the file hook does not repeat it. A compaction or /clear
  // starts a fresh context (already cleared in resolveSessionIdentity).
  const state = identity.state;
  if (resolved.repo) state.loaded.add(resolved.repo);
  for (const src of sources) {
    if (src && src.id != null && wasShown(text, src.id)) state.shown.add(String(src.id));
  }
  saveState(state);
  // Superagent-gated: mirror recalled memories into local graph.db if Superagent + graph.db exist (<1ms no-op otherwise).
  // Fewer than the 50 asked for, and not the personal-only fallback: this is the whole list, so memories
  // that were forgotten or replaced (no longer returned) are taken off the map as well.
  if (isCodeMapActive(info.top, env) && sources.length) {
    await syncMemoryOverlay(info.top, sources, env, { complete: !didFallback && sources.length < 50 }).catch(() => {});
  }
  debugLog(env, { mode: 'start', host, outcome: 'ok', status: res.status, items: sources.length, chars: text.length, repo: resolved.repo, scope: resolved.recallScope, ms: Date.now() - started });
  const systemMessage = host === 'claude-code' && firstSeenNotice ? firstSeenNotice : '';
  return finish(contextJson('SessionStart', text, { systemMessage }));
}

/**
 * Inside a team repo: the other repos on this machine linked to the SAME team (box read fresh from each one's
 * .constella.json). Inside a personal repo: none at all, so a personal session never sees work repos.
 */
function sameTeamRepos(env, resolved) {
  if (!resolved.shared || !resolved.team) return [];
  const team = resolved.team.toLowerCase();
  return listRepos(env, {
    exclude: [resolved.repo],
    keep: (row) => row.box.shared && String(row.box.team).toLowerCase() === team,
    limit: 6,
  }).map((row) => ({ ...row, dir: shortDir(row.dir) }));
}

/** When this folder is personal but another folder of the same repo is linked to a team: the note saying so. */
function linkedElsewhere(env, resolved, top) {
  if (resolved.shared || !resolved.repo) return '';
  for (const dir of foldersOf(env, resolved.repo)) {
    if (dir === top) continue;
    const box = folderBox(env, dir, resolved.repo);
    if (box.shared) return linkElsewhereNotice(resolved.repo, box, shortDir(dir));
  }
  return '';
}

/**
 * SessionStart outside any git repo (a home folder, a folder of repos, a notes folder). It never invents a
 * repo name from the folder. It loads the handoff and rules with mode="start", lists the repos on this
 * machine (the git repos right inside this folder first), each with its own box, and records those repos.
 */
async function runStartNoRepo({ env, input, host, started, budget, cwd, compact, identity }) {
  const folder = path.basename(path.resolve(cwd)) || cwd;
  const config = readRepoConfig(cwd);
  const deniedCached = Boolean(config && isTeamAccessDenied(env, config.team));
  let resolved = resolveRepoScope({ env, repoConfig: config, detectedRepo: '', deniedTeam: deniedCached });
  const scanned = scanChildren(cwd);
  recordRepos(env, scanned);
  const rows = listRepos(env, { first: scanned, limit: 10 }).map((row) => ({ ...row, dir: shortDir(row.dir) }));
  const box = resolved.shared ? { ...resolved, teamName: config ? config.teamName : '' } : null;
  const fallback = contextJson('SessionStart', noRepoFallbackBlock({ folder, rows }));
  fallbackOutput = fallback;
  pruneSessions(env);
  saveState(identity.state);

  const { key, base } = apiCredentials(env);
  if (!key) {
    debugLog(env, { mode: 'start', host, outcome: 'no_key', repo: '', ms: Date.now() - started });
    return finish(fallback);
  }
  const args = {
    mode: 'start',
    limit: 50,
    scope: resolved.recallScope,
    ...(identity.sessionId ? { session_id: identity.sessionId } : {}),
  };
  Object.assign(args, implicitRepo(resolved.repo));
  let res = await callStartRecall({ base, key, client: host, args, timeoutMs: remaining(started, budget) });
  let current = box;
  if (!res.ok && resolved.shared && res.status === 403 && res.code === 'not_a_team_member') {
    rememberTeamAccessDenied(env, resolved.team);
    resolved = resolveRepoScope({ env, repoConfig: config, detectedRepo: '', deniedTeam: true });
    current = null;
    res = await callStartRecall({ base, key, client: host, args: { ...args, scope: 'me' }, timeoutMs: remaining(started, budget) });
  }
  const sources = res.ok && res.result && Array.isArray(res.result.sources) ? res.result.sources : null;
  if (!sources) {
    debugLog(env, { mode: 'start', host, outcome: 'fallback', status: res.status, code: res.code, error: res.error, repo: '', ms: Date.now() - started });
    return finish(fallback);
  }
  const handoffCandidates = Array.isArray(res.result.handoff_candidates) ? res.result.handoff_candidates : [];
  const text = noRepoStartBlock({
    folder,
    sources,
    seen: identity.state.shown,
    handoffCandidates,
    handoffId: identity.handoffId,
    host,
    sessionId: identity.sessionId,
    rows,
    box: current,
    compact,
  });
  const state = identity.state;
  if (resolved.repo) state.loaded.add(resolved.repo);
  for (const src of sources) {
    if (src && src.id != null && wasShown(text, src.id)) state.shown.add(String(src.id));
  }
  saveState(state);
  debugLog(env, { mode: 'start', host, outcome: 'ok_no_repo', status: res.status, items: sources.length, repos: rows.length, chars: text.length, ms: Date.now() - started });
  return finish(contextJson('SessionStart', text));
}

/** The key for "this folder of this repo was asked about": repo and folder, so src/ in two repos differ. Saves use "save". */
function askKey(repo, folder) {
  return `${repo}|${folder}`;
}

/**
 * PreToolUse on an edit. For a repo this session already loaded: once per folder, the `file`-tier items not
 * shown yet. For a repo it has not loaded (the first edit there): that repo's handoff, rules and pinned notes,
 * read with THAT repo's own box, and a line saying where its saves go.
 */
async function runFile({ env, input, host, started, budget }) {
  const { key, base } = apiCredentials(env);
  if (!key) return finish('');
  const files = editedFiles(input);
  if (!files.length) return finish('');
  const cwd = input.cwd || process.cwd();
  const groups = await filesByRepo(files, cwd);
  if (!groups.length) {
    debugLog(env, { mode: 'file', host, outcome: 'outside_repo', ms: Date.now() - started });
    return finish('');
  }

  const identity = resolveSessionIdentity({ env, input, host });
  const state = identity.state;
  const parts = [];
  for (const group of groups.slice(0, 2)) {
    const repoConfig = readRepoConfig(group.top);
    const deniedCached = Boolean(repoConfig && isTeamAccessDenied(env, repoConfig.team));
    let resolved = resolveRepoScope({ env, repoConfig, detectedRepo: group.detected, deniedTeam: deniedCached });
    const rels = [...new Set(group.rels)];
    const loaded = state.loaded.has(resolved.repo);
    const fresh = rels.filter((rel) => !state.asked.has(askKey(resolved.repo, folderOf(rel)))).slice(0, 5);
    if (loaded && !fresh.length) continue;
    // Mark before calling, so a slow or failing server costs at most one call per folder (and per repo).
    fresh.forEach((rel) => state.asked.add(askKey(resolved.repo, folderOf(rel))));
    if (!loaded) {
      state.loaded.add(resolved.repo);
      recordRepo(env, { top: group.top, repo: resolved.repo });
    }
    saveState(state);

    const asked = fresh.length ? fresh : rels.slice(0, 5);
    // Superagent-gated: if this repo has a local Mind Map graph.db, include 1-hop structural neighbors
    // so memory_recall also surfaces standing rules/decisions governing upstream callers & concepts.
    let graphNeighbors = null;
    if (isCodeMapActive(group.top, env)) {
      const gn = await queryGraphNeighbors(group.top, asked, env);
      if (gn.neighborFiles.length || gn.concepts.length) {
        graphNeighbors = { files: gn.neighborFiles, concepts: gn.concepts };
      }
    }
    const args = {
      mode: 'start',
      repo: resolved.repo,
      files: asked,
      limit: loaded ? 6 : 25,
      scope: resolved.recallScope,
      ...(identity.sessionId ? { session_id: identity.sessionId } : {}),
      ...(graphNeighbors ? { graph_neighbors: graphNeighbors } : {}),
    };
    let res = await callStartRecall({ base, key, client: host, args, timeoutMs: remaining(started, budget) });
    if (!res.ok && resolved.shared && res.status === 403 && res.code === 'not_a_team_member') {
      rememberTeamAccessDenied(env, resolved.team);
      resolved = resolveRepoScope({ env, repoConfig, detectedRepo: group.detected, deniedTeam: true });
      res = await callStartRecall({ base, key, client: host, args: { ...args, scope: 'me' }, timeoutMs: remaining(started, budget) });
    }
    const sources = res.ok && res.result && Array.isArray(res.result.sources) ? res.result.sources : null;
    if (!sources) {
      debugLog(env, { mode: 'file', host, outcome: 'nothing', status: res.status, code: res.code, error: res.error, files: asked, ms: Date.now() - started });
      continue;
    }
    // Even a previously shown rule can have gained a conflict. Limit the repeated text only.
    const unseen = sources.filter((s) => s && s.id != null && !state.shown.has(String(s.id)));
    let text = '';
    if (loaded) {
      const items = unseen.filter((s) => s.tier === 'file' || (!s.tier && s.object_kind));
      text = fileBlock({ files: asked, repo: resolved.repo, sources: items, conflictSources: sources, teamBox: resolved.team, seen: state.shown });
    } else {
      const box = { ...resolved, teamName: repoConfig && resolved.shared ? repoConfig.teamName : '' };
      text = crossRepoBlock({ repo: resolved.repo, box, files: asked, sources: unseen, conflictSources: sources, seen: state.shown });
    }
    if (!text) {
      debugLog(env, { mode: 'file', host, outcome: 'no_new_items', status: res.status, files: asked, ms: Date.now() - started });
      continue;
    }
    unseen.forEach((s) => wasShown(text, s.id) && state.shown.add(String(s.id)));
    parts.push(text);
    debugLog(env, { mode: 'file', host, outcome: loaded ? 'ok' : 'ok_other_repo', status: res.status, items: unseen.length, files: asked, repo: resolved.repo, ms: Date.now() - started });
  }
  saveState(state);
  if (!parts.length) return finish('');
  return finish(contextJson('PreToolUse', parts.join('\n\n')));
}

/**
 * A save made in a repo, or in a session that worked in one, that does not say where it applies: ask. Once per
 * memory and session, so the same save sent again goes through and nothing is lost over a missing label.
 */
async function askPlace(env, input, host) {
  const args = input.tool_input;
  if (!needsPlace(args)) return { deny: false };
  const identity = resolveSessionIdentity({ env, input, host });
  const state = identity.state;
  const info = await detectRepo(input.cwd || process.cwd(), 400);
  const here = info.top ? resolveRepoScope({ env, repoConfig: readRepoConfig(info.top), detectedRepo: info.repo }).repo : '';
  const loadedRepos = [...state.loaded];
  if (input && (input.subagent_id || input.agent_id || input.fork_id || input.is_sidechain) && input.session_id) {
    loadedRepos.push(...loadState(env, input.session_id).loaded);
  }
  const repos = [...new Set([here, ...loadedRepos].filter(Boolean))];
  const memory = createHash('sha256').update(JSON.stringify([args.id, args.title, args.text])).digest('hex').slice(0, 16);
  if (!repos.length || state.asked.has(askKey('save', memory))) return { deny: false };
  state.asked.add(askKey('save', memory));
  // If this cannot be remembered, the question would come back every time. Let the save through instead.
  if (!saveState(state)) return { deny: false };
  return { deny: true, repo: repos[0], reason: placeQuestion(repos) };
}

/**
 * PreToolUse on Constella's memory_add: refuse a team save pinned to a repo that is personal, or another
 * team's, on this machine, guard per-session handoff identity, and ask where a memory applies when the
 * save leaves that out. Prints nothing (allow) in every other case, including any error.
 */
async function runSave({ env, input, host, started }) {
  let verdict = { deny: false };
  try {
    verdict = checkSave(env, input && input.tool_input, { cli: `node "${CLI_PATH}"` });
    if (!verdict.deny) {
      const identity = resolveSessionIdentity({ env, input: input || {}, host });
      verdict = checkHandoffSave(input && input.tool_input, identity);
    }
    if (!verdict.deny) verdict = await askPlace(env, input || {}, host);
  } catch {
    verdict = { deny: false };
  }
  debugLog(env, { mode: 'save', host, outcome: verdict.deny ? 'denied' : 'allowed', repo: verdict.repo || '', ms: Date.now() - started });
  if (!verdict.deny) return finish('');
  return finish(
    JSON.stringify({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: verdict.reason },
    }),
  );
}

/**
 * PostToolUse on an edit: strictly Superagent-gated (<0.2ms no-op when Superagent is not installed).
 * Queues edited repo-relative paths into ~/.constella/graphs/<repo-hash>/dirty.jsonl for instant local re-index.
 */
async function runPostFile({ env, input, host, started }) {
  if (!hasSuperagent(env)) return finish('');
  const files = editedFiles(input);
  if (!files.length) return finish('');
  const cwd = input.cwd || process.cwd();
  const groups = await filesByRepo(files, cwd);
  let queued = 0;
  for (const group of groups.slice(0, 2)) {
    if (queueDirtyFiles(group.top, group.rels, env)) queued += group.rels.length;
  }
  debugLog(env, { mode: 'postfile', host, queued, ms: Date.now() - started });
  return finish('');
}

/** PostToolUse gives the agent private context. Only Superagent needs the map update. */
async function runPostMemory({ env, input, host, started }) {
  const write = /__memory_(add|forget)$/.test(input.tool_name);
  const result = memoryToolResult(input.tool_response ?? input.tool_result);
  let text = '';
  if (result && !/__memory_forget$/.test(input.tool_name)) {
    const { state } = resolveSessionIdentity({ env, input, host });
    const before = state.shown.size;
    text = toolFeedback(result, { args: input.tool_input || {}, write, seen: state.shown });
    if (state.shown.size > before) saveState(state);
  }
  fallbackOutput = text ? contextJson('PostToolUse', text) : '';
  if (!write || !hasSuperagent(env)) return finish(fallbackOutput);
  const info = await detectRepo(input.cwd || process.cwd(), 400);
  const queued = info.top ? queueMemoryChanged(info.top, env) : false;
  debugLog(env, { mode: 'postsave', host, queued, ms: Date.now() - started });
  return finish(fallbackOutput);
}

/**
 * Stop hook: strictly Superagent-gated (<0.2ms no-op when Superagent is not installed).
 * Best-effort metadata-only L1 concept sync to Constella Backend (never uploads source code).
 */
async function runStop({ env, input, host, started, budget }) {
  if (!hasSuperagent(env)) return finish('');
  const cwd = input.cwd || process.cwd();
  const info = await detectRepo(cwd, 400);
  if (!info.top || !isCodeMapActive(info.top, env)) return finish('');
  const { key, base } = apiCredentials(env);
  if (!key) return finish('');
  const meta = await extractL1Metadata(info.top, env);
  if (!meta) return finish('');
  const repoConfig = readRepoConfig(info.top);
  const resolved = resolveRepoScope({ env, repoConfig, detectedRepo: info.repo });
  await callCodeMap({
    base,
    key,
    client: 'superagent',
    method: 'POST',
    path: '/sync',
    body: {
      repo: resolved.repo || meta.repo_slug,
      to: resolved.saveTo,
      ...meta,
    },
    timeoutMs: remaining(started, budget),
  }).catch(() => {});
  debugLog(env, { mode: 'stop', host, repo: resolved.repo, concepts: meta.concepts.length, ms: Date.now() - started });
  return finish('');
}

/** PreCompact: Claude Code uses plain stdout as instructions for the summary. Codex ignores it, so print nothing. */
function runCompact({ env, host, started }) {
  debugLog(env, { mode: 'compact', host, ms: Date.now() - started });
  return finish(host === 'codex' ? '' : compactInstructions());
}

async function main() {
  const started = Date.now();
  const argv = process.argv.slice(2);
  const env = process.env;
  const early = pickMode(argv, null);
  const budget = BUDGET_MS[early] || 1500;
  watchdog = setTimeout(() => finish(fallbackOutput), budget);

  const input = await readStdinJson(Math.min(1000, budget / 2));
  const mode = early || pickMode([], input);
  const host = detectHost(argv, env, input);
  const ctx = { env, input, host, started, budget };
  if (mode === 'start') return runStart(ctx);
  if (mode === 'file') return runFile(ctx);
  if (mode === 'postfile') return runPostFile(ctx);
  if (mode === 'postsave' || mode === 'postread') return runPostMemory(ctx);
  if (mode === 'stop') return runStop(ctx);
  if (mode === 'save') return runSave(ctx);
  if (mode === 'compact') return runCompact(ctx);
  return finish('');
}

process.on('uncaughtException', () => finish(fallbackOutput));
process.on('unhandledRejection', () => finish(fallbackOutput));
main().catch(() => finish(fallbackOutput));
