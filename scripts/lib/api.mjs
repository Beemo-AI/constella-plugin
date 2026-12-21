// A tiny client for Constella's tool routes over HTTPS (no npm packages, Node 18+ fetch).
//   POST {base}/platform/v1/me/tools/{name}   body {"arguments": {...}}   ->   {"result": ...}
// Errors come back as {"detail": {"code", "message"}}. Auth is `Authorization: Bearer <key>`;
// `X-Constella-Client` names the AI tool, so the server files its saves under that tool.

import fs from 'node:fs';

import { savedFor } from './credentials.mjs';

/** The plugin's version: the one in package.json (the only place it is written). '0.0.0' when unreadable. */
function readVersion() {
  try {
    const version = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
    return typeof version === 'string' && version ? version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export const VERSION = readVersion();
export const DEFAULT_API = 'https://api.constella.app';
// How a person runs this CLI: the npm package `constella`. `@latest`, because npx keeps using a copy it already
// has unless told to look for a newer one.
export const COMMAND = 'npx -y constella@latest';

/** CONSTELLA_API_URL with no trailing slash, or '' when the person did not set one. */
function wantedBase(env) {
  return String(env.CONSTELLA_API_URL || '').trim().replace(/\/+$/, '');
}

/**
 * The person's Constella key: the plugin option `api_key` (Claude Code exports it as
 * CLAUDE_PLUGIN_OPTION_API_KEY), else CONSTELLA_API_KEY, else the key `constella setup` saved on this
 * machine (only when it was saved for the server we are about to call). '' when there is none.
 */
export function apiKey(env = process.env) {
  const fromEnv = String(env.CLAUDE_PLUGIN_OPTION_API_KEY || env.CONSTELLA_API_KEY || '').trim();
  if (fromEnv) return fromEnv;
  const saved = savedFor(wantedBase(env), env);
  return saved ? saved.api_key : '';
}

/**
 * The API base URL with no trailing slash: CONSTELLA_API_URL, else the server the saved key belongs to (when
 * the saved key is the one in use), else https://api.constella.app.
 */
export function apiBase(env = process.env) {
  const wanted = wantedBase(env);
  if (wanted) return wanted;
  if (!String(env.CLAUDE_PLUGIN_OPTION_API_KEY || env.CONSTELLA_API_KEY || '').trim()) {
    const saved = savedFor('', env);
    if (saved) return saved.api_url;
  }
  return DEFAULT_API;
}

/** Where saves go ("me" today; a team box when configured): plugin option `save_to`, else CONSTELLA_SAVE_TO, else "me". */
export function saveTo(env = process.env) {
  return String(env.CLAUDE_PLUGIN_OPTION_SAVE_TO || env.CONSTELLA_SAVE_TO || 'me').trim() || 'me';
}

/**
 * Resolve effective repo name, recall scope, and default save target from env overrides + `.constella.json`.
 * Priority: explicit env `save_to` (`team:...`) > `.constella.json` (unless `deniedTeam`) > personal default (`me`).
 * Personal repos NEVER read or write a team box (`recallScope: "me"`, `saveTo: "me"`).
 */
export function resolveRepoScope({ env = process.env, repoConfig = null, detectedRepo = '', deniedTeam = false } = {}) {
  const repo = (repoConfig && repoConfig.repo) || detectedRepo || '';
  const envSave = String(env.CLAUDE_PLUGIN_OPTION_SAVE_TO || env.CONSTELLA_SAVE_TO || '').trim();
  if (envSave && envSave.toLowerCase() !== 'me' && envSave.toLowerCase() !== 'personal' && !deniedTeam) {
    const team = envSave.startsWith('team:') ? envSave : `team:${envSave}`;
    return { repo, team, recallScope: `me+${team}`, saveTo: team, shared: true };
  }
  if (repoConfig && repoConfig.team && !deniedTeam) {
    const team = repoConfig.team;
    return {
      repo,
      team,
      recallScope: `me+${team}`,
      saveTo: repoConfig.saveTo || team,
      shared: true,
    };
  }
  return { repo, team: '', recallScope: 'me', saveTo: 'me', shared: false };
}

/** A safe X-Constella-Client value: lowercase letters, digits and dashes, at most 40 characters. */
export function clientName(value, fallback = 'agents') {
  const clean = String(value || '').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 40);
  return clean || fallback;
}

/**
 * Call one Constella tool. Never throws.
 * Inputs: base URL, key, client name, tool name, its arguments, and a time limit in ms.
 * Returns { ok, status, result, code, message, error }:
 *   ok      true only for a 2xx answer with a JSON object body
 *   result  the tool's result (body.result) when ok
 *   code / message  the server's error detail, when it sent one
 *   error   'timeout', 'bad_json' or a network error message
 * The key is only ever placed in the Authorization header; it is never part of the return value.
 */
export async function callTool({ base, key, client, name, args, timeoutMs = 10000 }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, Math.floor(timeoutMs)));
  try {
    const response = await fetch(`${base}/platform/v1/me/tools/${encodeURIComponent(name)}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${key}`,
        'content-type': 'application/json',
        accept: 'application/json',
        'x-constella-client': clientName(client),
        'user-agent': `constella-agent-plugin/${VERSION}`,
      },
      body: JSON.stringify({ arguments: args || {} }),
      signal: controller.signal,
    });
    const text = await response.text();
    let body;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      return { ok: false, status: response.status, error: 'bad_json' };
    }
    const isObject = body !== null && typeof body === 'object' && !Array.isArray(body);
    if (response.ok && isObject) return { ok: true, status: response.status, result: body.result };
    const detail = isObject && body.detail && typeof body.detail === 'object' ? body.detail : {};
    return {
      ok: false,
      status: response.status,
      code: typeof detail.code === 'string' ? detail.code : undefined,
      message: typeof detail.message === 'string' ? detail.message : undefined,
      error: response.ok ? 'bad_json' : undefined,
    };
  } catch (err) {
    const timedOut = controller.signal.aborted || (err && err.name === 'AbortError');
    return { ok: false, status: 0, error: timedOut ? 'timeout' : String((err && err.message) || err) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Call one of the person's own routes (`/platform/v1/me<path>`). Never throws.
 * Returns { ok, status, data, code, message, detail, error }.
 */
export async function callMe({ base, key, client = 'agents', method = 'GET', path = '', body = null, redirect = 'follow', timeoutMs = 15000 }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, Math.floor(timeoutMs)));
  try {
    const suffix = path ? (path.startsWith('/') ? path : `/${path}`) : '';
    const headers = {
      authorization: `Bearer ${key}`,
      accept: 'application/json',
      'x-constella-client': clientName(client),
      'user-agent': `constella-agent-plugin/${VERSION}`,
    };
    const init = { method, headers, redirect, signal: controller.signal };
    if (body !== null && method !== 'GET') {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const response = await fetch(`${base}/platform/v1/me${suffix}`, init);
    const text = await response.text();
    let parsed;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      return { ok: false, status: response.status, error: 'bad_json' };
    }
    const isObject = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);
    if (response.ok && isObject) return { ok: true, status: response.status, data: parsed };
    const detail = isObject && parsed.detail && typeof parsed.detail === 'object' && !Array.isArray(parsed.detail) ? parsed.detail : {};
    return {
      ok: false,
      status: response.status,
      code: typeof detail.code === 'string' ? detail.code : undefined,
      message: typeof detail.message === 'string' ? detail.message : (typeof parsed?.detail === 'string' ? parsed.detail : undefined),
      detail: Object.keys(detail).length ? detail : undefined,
      error: response.ok ? 'bad_json' : undefined,
    };
  } catch (err) {
    const timedOut = controller.signal.aborted || (err && err.name === 'AbortError');
    return { ok: false, status: 0, error: timedOut ? 'timeout' : String((err && err.message) || err) };
  } finally {
    clearTimeout(timer);
  }
}

/** Call one Constella self-service team route (`/platform/v1/me/teams...`). Never throws. Same answer as `callMe`. */
export function callMeTeams({ path = '', ...rest }) {
  const suffix = path ? (path.startsWith('/') ? path : `/${path}`) : '';
  return callMe({ ...rest, path: `/teams${suffix}` });
}

/** Call one Superagent metadata-only Code Map route (`/platform/v1/me/code-map...`). Never throws. */
export function callCodeMap({ path = '', client = 'superagent', ...rest }) {
  const suffix = path ? (path.startsWith('/') ? path : `/${path}`) : '';
  return callMe({ ...rest, client, path: `/code-map${suffix}` });
}
