// Small files the hook keeps on this machine, in the plugin's data folder:
//   sessions/<session_id>.json   folders already asked about (and a hash of each save sent back for its place),
//                                memory ids already shown, and repos already loaded (their handoff and rules
//                                are in the AI's context), per session
//   debug.log                    only when CONSTELLA_DEBUG=1 (see debug.mjs)
// Nothing here ever holds the key, a file's contents or the session transcript.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

/**
 * The plugin's data folder: CLAUDE_PLUGIN_DATA (Claude Code; Codex sets it too), else PLUGIN_DATA (Codex),
 * else <os temp>/constella-agent-plugin.
 */
export function dataDir(env = process.env) {
  return env.CLAUDE_PLUGIN_DATA || env.PLUGIN_DATA || path.join(os.tmpdir(), 'constella-agent-plugin');
}

/** Persistent per-user Constella state folder (survives reboots; respects plugin/config dir overrides in tests). */
export function persistentDir(env = process.env) {
  return env.CLAUDE_PLUGIN_DATA || env.PLUGIN_DATA || env.CONSTELLA_CONFIG_DIR || path.join(os.homedir(), '.constella');
}

/**
 * Shared per-user Constella folder visible to BOTH hooks (where CLAUDE_PLUGIN_DATA is set) and shell CLI
 * commands like `constella team join` (where it is not). Matches `homeDir` in credentials.mjs.
 */
export function sharedStateDir(env = process.env) {
  return env.CONSTELLA_HOME || env.CONSTELLA_CONFIG_DIR || path.join(os.homedir(), '.constella');
}

function readJsonFile(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

function writeJsonFile(file, data) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, file);
    return true;
  } catch {
    return false;
  }
}

/** True when this machine has already shown the first-time initialization notice for `repo`. */
export function isRepoSeen(env, repo) {
  const key = String(repo || '').trim().toLowerCase();
  if (!key) return true;
  const map = readJsonFile(path.join(persistentDir(env), 'seen-repos.json'));
  return Boolean(map[key]);
}

/** Record that `repo` has been initialized on this machine so the notice is not repeated. */
export function markRepoSeen(env, repo, now = Date.now()) {
  const key = String(repo || '').trim().toLowerCase();
  if (!key) return false;
  const file = path.join(persistentDir(env), 'seen-repos.json');
  const map = readJsonFile(file);
  map[key] = now;
  const entries = Object.entries(map).sort((a, b) => Number(b[1] || 0) - Number(a[1] || 0)).slice(0, 500);
  return writeJsonFile(file, Object.fromEntries(entries));
}

/** True when `teamBox` recently returned 403 `not_a_team_member` (cached for 1 hour so outsiders pay 1 call). */
export function isTeamAccessDenied(env, teamBox, now = Date.now()) {
  const key = String(teamBox || '').trim().toLowerCase();
  if (!key) return false;
  const map = readJsonFile(path.join(sharedStateDir(env), 'team-access-denied.json'));
  const until = Number(map[key] || 0);
  return Number.isFinite(until) && until > now;
}

/** Remember that this account is not a member of `teamBox` until `now + ttlMs` (default 1 hour). */
export function rememberTeamAccessDenied(env, teamBox, now = Date.now(), ttlMs = HOUR_MS) {
  const key = String(teamBox || '').trim().toLowerCase();
  if (!key) return false;
  const file = path.join(sharedStateDir(env), 'team-access-denied.json');
  const map = readJsonFile(file);
  map[key] = now + ttlMs;
  // Prune expired entries while writing.
  const live = Object.entries(map).filter(([, exp]) => Number(exp) > now).slice(-200);
  return writeJsonFile(file, Object.fromEntries(live));
}

function clearTeamDeniedFile(file, key) {
  if (!key) {
    try {
      fs.unlinkSync(file);
    } catch {
      /* ignore */
    }
    return true;
  }
  const map = readJsonFile(file);
  if (!(key in map)) return true;
  delete map[key];
  return writeJsonFile(file, map);
}

/** Clear cached denial for `teamBox` (called when the user joins or lists active teams). */
export function clearTeamAccessDenied(env, teamBox = '') {
  const key = String(teamBox || '').trim().toLowerCase();
  const sharedFile = path.join(sharedStateDir(env), 'team-access-denied.json');
  const ok = clearTeamDeniedFile(sharedFile, key);
  // Also clear any legacy copy previously written inside CLAUDE_PLUGIN_DATA / PLUGIN_DATA.
  const legacyFile = path.join(persistentDir(env), 'team-access-denied.json');
  if (legacyFile !== sharedFile) clearTeamDeniedFile(legacyFile, key);
  return ok;
}

function safeId(sessionId) {
  const clean = String(sessionId || '').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 128);
  return clean && clean !== '.' && clean !== '..' ? clean : 'unknown';
}

/**
 * Load one session's state. Returns { file, asked: Set<"repo|folder">, shown: Set<id>, loaded: Set<repo>, edited: Set<"repo|rel"> };
 * empty sets when new or unreadable. `edited` is strictly an advisory record of verified repo-relative edits in this session.
 */
export function loadState(env, sessionId) {
  const file = path.join(dataDir(env), 'sessions', `${safeId(sessionId)}.json`);
  const state = { file, asked: new Set(), shown: new Set(), loaded: new Set(), edited: new Set() };
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(raw.asked)) raw.asked.forEach((f) => typeof f === 'string' && state.asked.add(f));
    if (Array.isArray(raw.shown)) raw.shown.forEach((id) => typeof id === 'string' && state.shown.add(id));
    if (Array.isArray(raw.loaded)) raw.loaded.forEach((r) => typeof r === 'string' && state.loaded.add(r));
    if (Array.isArray(raw.edited)) raw.edited.forEach((e) => typeof e === 'string' && state.edited.add(e));
  } catch {
    /* new session or unreadable file: start empty */
  }
  return state;
}

/** Save a session's state (write to a temp file, then rename, so a half-written file is never read). Never throws. */
export function saveState(state) {
  try {
    fs.mkdirSync(path.dirname(state.file), { recursive: true });
    const tmp = `${state.file}.${process.pid}.tmp`;
    const body = {
      asked: [...state.asked].slice(-500),
      shown: [...state.shown].slice(-1000),
      loaded: [...(state.loaded || [])].slice(-50),
      edited: [...(state.edited || [])].slice(-100),
      saved_at: Date.now(),
    };
    fs.writeFileSync(tmp, JSON.stringify(body));
    fs.renameSync(tmp, state.file);
    return true;
  } catch {
    return false;
  }
}

/** Delete session files older than a week, so the folder does not grow forever. Never throws. */
export function pruneSessions(env, now = Date.now(), maxAgeMs = WEEK_MS) {
  try {
    const dir = path.join(dataDir(env), 'sessions');
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name);
      try {
        if (now - fs.statSync(file).mtimeMs > maxAgeMs) fs.unlinkSync(file);
      } catch {
        /* skip this one */
      }
    }
  } catch {
    /* no folder yet */
  }
}
