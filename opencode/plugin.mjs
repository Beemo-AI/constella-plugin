// Constella Memory plugin for OpenCode v2 (`@opencode/plugin`).
//
// Design:
// - Session start (`ctx.session.hook("context")`): loads the handoff, the rules and every other memory
//   that applies, in full, ONCE per session via `memory_recall(mode="start")`. Works both in git
//   repos and in non-code workspaces (recruiting, ops, support) with zero repo required. The start
//   block is cached verbatim across turns to preserve provider prompt caching.
// - Mid-session recall:
//     * `hybrid` (default): static start block + explicit `constella_recall` / `constella_fetch` tools.
//     * `tools`: tools + short reminder only (no automatic session-start call).
//     * `every_turn`: static start block + automatic per-turn search on the latest user message.
// - Explicit saving: `constella_save` stamps `agent`, `session_id`, and code or non-code `places`.
//   Defaults to private (`scope="me"`); shared workspace saves require explicit `scope="workspace"`.
// - Transcript ingest: `uploadMode="end"` (default) uploads the full scrubbed transcript ONCE at
//   session end into the member's PRIVATE box (`/platform/v1/users/{uid}/ingest`). Opt into
//   `uploadMode="incremental"` for multi-hour sessions (`chunk_seq: 1, 2, ...` on `session.idle`).
//   Pass `beforeUpload(payload)` to run a custom PII/secret scrubber before anything leaves OpenCode.

import { implicitRepo } from './relevance.mjs';
import { conflictCall, conflictHints, conflictRepos, toolFeedback } from './feedback.mjs';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createClient, resolveConfig } from './client.mjs';
import { formatFallbackBlock, formatStartBlock, formatTurnRecallBlock } from './format.mjs';
import { TranscriptManager, latestUserPrompt } from './transcript.mjs';

export const PLUGIN_ID = 'constella-memory';

// The most the server gives a person at session start. With no `limit`, a person gets only 20, but a user of an
// outside app (`userId`) gets everything that applies.
const PERSON_START_LIMIT = 100;

const TEAM_ID_RE = /^(?:team:)?([A-Za-z0-9._-]{2,80})$/;
const TOKENISH_RE = /\b(?:csk|cot|cps|cak_live|cak)_[A-Za-z0-9_-]+|Bearer\s+\S+/g;

function normalizeTeamBox(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  const match = raw.match(TEAM_ID_RE);
  return match ? `team:${match[1]}` : '';
}

function normalizeRepoSlug(raw) {
  const value = String(raw || '').trim();
  if (!value) return '';
  // Full URL / SSH / host-prefixed remote (e.g. github.com/acme/web) -> strip host.
  if (value.includes('://') || value.includes('@') || /^[^/:]+\.[^/:]+[:/]/.test(value)) {
    return normalizeGitRemote(value);
  }
  return value.replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '').toLowerCase();
}

/**
 * Self-contained `<repoTop>/.constella.json` reader (kept local inside `opencode/` so the copied
 * `~/.constella/opencode-plugin/` directory has zero parent-directory imports).
 */
function readRepoConfig(repoTop) {
  if (!repoTop || typeof repoTop !== 'string') return null;
  const file = path.join(repoTop, '.constella.json');
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const team = normalizeTeamBox(raw.team);
    if (!team) return null;
    const repo = typeof raw.repo === 'string' ? normalizeRepoSlug(raw.repo) : '';
    let saveTo = team;
    if (typeof raw.save_to === 'string' && raw.save_to.trim()) {
      const cleaned = raw.save_to.trim().toLowerCase();
      if (cleaned === 'me' || cleaned === 'personal') saveTo = 'me';
      else {
        const box = normalizeTeamBox(raw.save_to);
        if (box) saveTo = box;
      }
    }
    const teamName = typeof raw.team_name === 'string' ? raw.team_name.trim().slice(0, 80) : '';
    return { team, repo, saveTo, teamName, file };
  } catch {
    return null;
  }
}

/** Optional scrubbed debug log when CONSTELLA_DEBUG=1 (mirrors scripts/lib/debug.mjs). */
function opencodeDebugLog(env, fields) {
  if (!['1', 'true', 'yes', 'on'].includes(String(env?.CONSTELLA_DEBUG || '').toLowerCase())) return;
  try {
    const dir = env.CONSTELLA_HOME || env.CONSTELLA_CONFIG_DIR || path.join(os.homedir(), '.constella');
    fs.mkdirSync(dir, { recursive: true });
    const line = JSON.stringify({ at: new Date().toISOString(), host: 'opencode', ...fields }).replace(TOKENISH_RE, '[key]');
    fs.appendFileSync(path.join(dir, 'opencode-debug.log'), `${line}\n`);
  } catch {
    // Debug logging must never break OpenCode sessions.
  }
}

/** Detect `owner/repo` ONLY when `cwd` is genuinely inside a git repository (returns '' outside git). */
export function detectGitRepo(cwd) {
  if (!cwd) return '';
  try {
    const inside = execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 800,
    }).trim();
    if (inside !== 'true') return '';
  } catch {
    return '';
  }

  try {
    const remote = execFileSync('git', ['remote', 'get-url', 'origin'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 800,
    }).trim();
    const cleaned = normalizeGitRemote(remote);
    if (cleaned) return cleaned;
  } catch {
    // No origin remote: use top-level git directory basename.
  }

  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 800,
    }).trim();
    const base = top.split(/[\\/]/).filter(Boolean).pop() || '';
    return base.toLowerCase();
  } catch {
    return '';
  }
}

/** Strip credentials/protocol from a git remote URL into `owner/repo`. */
export function normalizeGitRemote(raw) {
  const value = String(raw || '').trim();
  if (!value) return '';
  // Local origins can contain private absolute paths. Never send them as repo names.
  if (/^(?:file:|[./~]|[a-z]:[\\/]|\\)/i.test(value)) return '';
  let body = value
    .replace(/^[a-z][a-z0-9+.-]*:\/\/[^@/]*@/i, '')
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
    .replace(/^[^@\s]+@/, '');
  body = body.replace(/^[^/:]+(?::\d+)?[:/]/, '');
  body = body.replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '');
  return body.toLowerCase();
}

/** Resolve git top-level directory for `cwd`, or '' outside git. */
function detectGitTop(cwd) {
  if (!cwd) return '';
  try {
    return execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 800,
    }).trim();
  } catch {
    return '';
  }
}

/** Resolve the `to` box for `memory_add` from a user-friendly `scope` argument. */
export function resolveSaveTarget(scope, config) {
  const s = String(scope || 'me').trim().toLowerCase();
  if (!s || s === 'me' || s === 'personal') return 'me';
  if (s === 'workspace' || s === 'team') {
    if (config.workspaceId) return config.workspaceId.startsWith('team:') ? config.workspaceId : `team:${config.workspaceId}`;
    return 'team';
  }
  if (s.startsWith('team:')) return s;
  return `team:${s}`;
}

/** Resolve the `scope` parameter for `memory_recall`. */
export function resolveRecallScope(scope, config) {
  const s = String(scope || '').trim().toLowerCase();
  if (!s) {
    if (config.defaultRecallScope) return config.defaultRecallScope;
    return config.workspaceId ? 'all' : 'me';
  }
  if (s === 'all' || s === 'me' || s === 'personal') return s === 'personal' ? 'me' : s;
  if (s.startsWith('me+')) return s;
  if (s === 'workspace' || s === 'team') {
    if (config.workspaceId) return config.workspaceId.startsWith('team:') ? config.workspaceId : `team:${config.workspaceId}`;
    return 'team';
  }
  if (s.startsWith('team:')) return s;
  return `team:${s}`;
}

/** Push a text block onto OpenCode v2's `event.system` array cleanly. */
function pushSystemText(event, text) {
  if (!event || !text) return;
  if (!Array.isArray(event.system)) {
    event.system = [];
  }
  if (event.system.length > 0 && typeof event.system[0] === 'string') {
    event.system.push(text);
  } else {
    event.system.push({ type: 'text', text });
  }
}

/** Shared placeholder session IDs that must NEVER become a session handoff identity. */
const INVALID_SESSION_IDS = new Set([
  'default',
  'unknown',
  'none',
  'null',
  'undefined',
  'global',
  'shared',
  'session',
]);

function isReliableSessionId(value) {
  if (typeof value !== 'string') return false;
  const clean = value.trim();
  if (!clean || clean.length > 160) return false;
  return !INVALID_SESSION_IDS.has(clean.toLowerCase());
}

function opencodeHandoffId(agentName, sessionId, reliable) {
  const slug = String(agentName || 'opencode')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || 'opencode';
  if (reliable && isReliableSessionId(sessionId)) {
    const digest = createHash('sha256')
      .update(`handoff\n${slug}\n${sessionId.trim()}`)
      .digest('hex')
      .slice(0, 24);
    return `handoff:${slug}:${digest}`;
  }
  return `handoff:${slug}:task_${randomBytes(12).toString('hex')}`;
}

/** Extract a non-placeholder sessionId from an OpenCode v2 hook or event payload, isolating subagents/forks. */
function sessionIdFrom(obj, instanceFallback) {
  const raw =
    obj?.sessionId ??
    obj?.sessionID ??
    obj?.session_id ??
    obj?.session?.id ??
    obj?.properties?.sessionID ??
    obj?.properties?.sessionId ??
    obj?.properties?.info?.id ??
    '';
  const cleaned = String(raw || '').trim();
  const subRaw = String(
    obj?.subagentId ??
    obj?.subagent_id ??
    obj?.agentId ??
    obj?.agent_id ??
    obj?.forkId ??
    obj?.fork_id ??
    '',
  ).trim();
  const reliable = isReliableSessionId(cleaned);
  if (!reliable) {
    return { sid: instanceFallback, reliable: false };
  }
  if (isReliableSessionId(subRaw)) {
    return { sid: `${cleaned}::sub:${subRaw}`.slice(0, 160), reliable: true };
  }
  if (obj?.is_sidechain || obj?.isSidechain) {
    return { sid: `${cleaned}::sidechain:${instanceFallback}`.slice(0, 160), reliable: true };
  }
  return { sid: cleaned, reliable: true };
}

/**
 * Core OpenCode v2 `setup(ctx)` implementation.
 * Can be used directly via `createConstellaPlugin(options)` or through `opencode/index.mjs`.
 */
export async function setupConstellaPlugin(ctx, overrideOptions = {}) {
  const mergedOptions = {
    ...(ctx && typeof ctx.options === 'object' ? ctx.options : {}),
    ...(overrideOptions && typeof overrideOptions === 'object' ? overrideOptions : {}),
  };
  // Keep a factory's credentials separate from project settings, even if one
  // uses an alias such as api_url. A partial override cannot inherit its other half.
  const authFields = ['token', 'sessionToken', 'apiKey', 'apiUrl', 'api_url'];
  if (authFields.some((field) => overrideOptions?.[field] !== undefined)) {
    for (const field of authFields) mergedOptions[field] = overrideOptions[field];
  }
  const config = resolveConfig(mergedOptions, mergedOptions.env || process.env);
  const client = createClient(config);
  const transcripts = new TranscriptManager(client, config);

  const cwd = mergedOptions.directory || ctx?.location?.directory || ctx?.directory || '';
  const gitTop = detectGitTop(cwd);
  const repoConfig = !config.workspaceId && gitTop ? readRepoConfig(gitTop) : null;
  const effectiveWorkspace = config.workspaceId || (repoConfig ? repoConfig.team : '');
  const effectiveConfig = {
    ...config,
    workspaceId: effectiveWorkspace,
    defaultRecallScope: config.workspaceId ? 'all' : (repoConfig ? `me+${repoConfig.team}` : 'me'),
  };
  let teamDenied = false;
  const detectedRepo = mergedOptions.repo !== undefined
    ? String(mergedOptions.repo || '').trim()
    : ((repoConfig && repoConfig.repo) || detectGitRepo(cwd));

  function activeRecallScope() {
    if (teamDenied) return 'me';
    return effectiveConfig.defaultRecallScope;
  }

  function activeConfig() {
    if (!teamDenied) return effectiveConfig;
    return { ...config, workspaceId: '', defaultRecallScope: 'me' };
  }

  /** @type {Map<string, { text: string, shownIds: Set<string>, lastPrompt: string, pendingNotes: string[], seenFolders: Set<string>, handoffId: string }>} */
  const sessionState = new Map();
  // Unique per-instance opaque session handle so missing or `"default"` session IDs never collide across sessions.
  const instanceSessionHandle = `oc_${randomBytes(12).toString('hex')}`;

  function resolveSid(obj) {
    return sessionIdFrom(obj, instanceSessionHandle);
  }

  function getSession(sessionId, reliable = true) {
    const sid = String(sessionId || instanceSessionHandle).trim() || instanceSessionHandle;
    let st = sessionState.get(sid);
    if (!st) {
      st = {
        text: '',
        shownIds: new Set(),
        lastPrompt: '',
        pendingNotes: [],
        seenFolders: new Set(),
        handoffId: opencodeHandoffId(config.agent || 'opencode', sid, reliable),
      };
      sessionState.set(sid, st);
    }
    return st;
  }

  function activeConflictScope() {
    const team = normalizeTeamBox(activeConfig().workspaceId);
    return team ? `me+${team}` : 'me';
  }

  function memoryOutput(result, args, st, write = false) {
    const agentHint = toolFeedback(result, {
      args, write, seen: st.shownIds, prefix: 'constella', activeScope: activeConflictScope(),
    });
    return { content: JSON.stringify({ ok: true, ...result, ...(agentHint ? { agent_hint: agentHint } : {}) }, null, 2) };
  }

  // Keep transient conflicts out of the static prompt, which is replayed on every turn.
  function queueConflicts(st, result, args) {
    if (!Array.isArray(result?.sources)) return;
    const hints = conflictHints(result.sources, {
      prefix: 'constella', repos: conflictRepos(args), allowedScope: activeConflictScope(), seen: st.shownIds,
    });
    for (const { key, text } of hints) {
      st.shownIds.add(key);
      st.pendingNotes.push(text);
    }
  }

  async function callStartRecall(args, timeoutMs) {
    let res = await client.callTool('memory_recall', args, { timeoutMs });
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
      res = await client.callTool('memory_recall', legacyArgs, { timeoutMs });
    }
    return res;
  }

  async function ensureStartBlock(sessionId, reliable = true) {
    const st = getSession(sessionId, reliable);
    if (st.text) return st;

    if (config.recallMode === 'tools' || !config.token) {
      st.text = formatFallbackBlock({ workspaceId: activeConfig().workspaceId });
      return st;
    }

    const recallArgs = {
      mode: 'start',
      scope: activeRecallScope(),
      ...(config.userId ? {} : { limit: PERSON_START_LIMIT }),
      session_id: sessionId,
    };
    Object.assign(recallArgs, implicitRepo(detectedRepo));
    if (config.defaultPlaces.length) {
      recallArgs.places = config.defaultPlaces;
    }

    const startT0 = Date.now();
    let res = await callStartRecall(recallArgs, config.startTimeoutMs);
    if (!res.ok && !config.workspaceId && repoConfig && res.status === 403 && res.code === 'not_a_team_member') {
      teamDenied = true;
      opencodeDebugLog(mergedOptions.env || process.env, {
        mode: 'start',
        outcome: 'team_denied_fallback',
        status: res.status,
        code: res.code,
        repo: detectedRepo,
        team: repoConfig.team,
        ms: Date.now() - startT0,
      });
      res = await callStartRecall({ ...recallArgs, scope: 'me' }, config.startTimeoutMs);
    }
    if (!res.ok || !res.result || typeof res.result !== 'object') {
      opencodeDebugLog(mergedOptions.env || process.env, {
        mode: 'start',
        outcome: 'fallback',
        status: res.status,
        code: res.code,
        repo: detectedRepo,
        scope: activeRecallScope(),
        ms: Date.now() - startT0,
      });
      st.text = formatFallbackBlock({ workspaceId: activeConfig().workspaceId });
      return st;
    }

    const formatted = formatStartBlock(res.result, {
      workspaceId: activeConfig().workspaceId,
      repo: detectedRepo,
      recallMode: config.recallMode,
    });
    st.text = formatted.text;
    st.shownIds = formatted.shownIds;
    queueConflicts(st, res.result, recallArgs);
    opencodeDebugLog(mergedOptions.env || process.env, {
      mode: 'start',
      outcome: 'ok',
      status: res.status,
      items: Array.isArray(res.result.sources) ? res.result.sources.length : 0,
      chars: st.text.length,
      repo: detectedRepo,
      scope: activeRecallScope(),
      ms: Date.now() - startT0,
    });
    return st;
  }

  // -------------------------------------------------------------------------
  // 1. Register Constella memory tools via OpenCode v2 `ctx.tool.transform`
  // -------------------------------------------------------------------------
  if (ctx?.tool && typeof ctx.tool.transform === 'function') {
    await ctx.tool.transform((tools) => {
      tools.add({
        name: 'constella_recall',
        description:
          'Search Constella memory across personal and authorized workspace boxes (decisions, rules, preferences, lessons, people, clients, roles, handoffs).',
        input: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'What to search for.' },
            context_repos: { type: 'array', items: {type: 'string'}, description: 'Actual task repositories, including remote projects. Pass [] to clear inferred context. Re-run when the task changes.' },
            repo: { type: 'string', description: 'Only when the user wants to restrict results to one repository. The detected repo already guides ranking.' },
            scope: {
              type: 'string',
              enum: ['all', 'me', 'workspace'],
              description: 'Where to search: "all" (default: personal + workspaces), "me" (personal only), or "workspace" (shared team box).',
            },
            places: {
              type: 'array',
              description: 'Optional code places ({repo, path, function_name}) or non-code places ({kind, key} e.g. role, client, task, topic).',
              items: { type: 'object' },
            },
            kinds: {
              type: 'array',
              description: 'Optional filter by memory kind (rule, decision, preference, lesson, fact, handoff).',
              items: { type: 'string' },
            },
            limit: { type: 'integer', minimum: 1, maximum: 20, description: 'Max memories to return (default 8).' },
          },
          required: ['query'],
          additionalProperties: false,
        },
        async execute(input, toolCtx) {
          const args = {
            query: String(input?.query || '').trim(),
            scope: resolveRecallScope(input?.scope || '', activeConfig()),
          };
          const requestedRepo = String(input?.repo || '').trim();
          if (requestedRepo) args.repo = requestedRepo;
          else if (Array.isArray(input?.context_repos)) {
            if (input.context_repos.length) args.context_repos = input.context_repos;
          } else if (!Array.isArray(input?.places) || !input.places.some(p => p?.repo)) {
            Object.assign(args, implicitRepo(detectedRepo));
          }
          if (Array.isArray(input?.places) && input.places.length) args.places = input.places;
          else if (!requestedRepo && !Array.isArray(input?.context_repos) && config.defaultPlaces.length) args.places = config.defaultPlaces;
          if (Array.isArray(input?.kinds) && input.kinds.length) args.kinds = input.kinds;
          if (Number.isInteger(input?.limit)) args.limit = input.limit;

          const res = await client.callTool('memory_recall', args);
          if (!res.ok) {
            return {
              content: JSON.stringify({
                ok: false,
                error: res.message || res.code || res.error || `HTTP ${res.status}`,
              }),
            };
          }
          const { sid, reliable } = resolveSid(toolCtx);
          const st = getSession(sid, reliable);
          for (const src of res.result?.sources || []) {
            if (src && src.id) st.shownIds.add(String(src.id));
          }
          return memoryOutput(res.result, args, st);
        },
      });

      tools.add({
        name: 'constella_fetch',
        description: 'Fetch the full text of a specific Constella memory or note by id (from a recall index or search hit).',
        input: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'The memory or note id returned by constella_recall.' },
          },
          required: ['id'],
          additionalProperties: false,
        },
        async execute(input, toolCtx) {
          const res = await client.callTool('notes_read', { id: String(input?.id || '').trim() });
          if (!res.ok) {
            return {
              content: JSON.stringify({
                ok: false,
                error: res.message || res.code || res.error || `HTTP ${res.status}`,
              }),
            };
          }
          const { sid, reliable } = resolveSid(toolCtx);
          return memoryOutput(res.result, {}, getSession(sid, reliable));
        },
      });

      tools.add({
        name: 'constella_read',
        description:
          'Open a full structured Memory entry case file by entry_id, OR open a user-selected personal handoff candidate from Recent Personal Handoffs by its id/ref as read-only background.',
        input: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Entry UUID or user-selected personal handoff ref/id.' },
            scope: {
              type: 'string',
              enum: ['all', 'me', 'workspace'],
              description: 'Optional box to check ("all" default, "me" for personal only, or "workspace").',
            },
          },
          required: ['id'],
          additionalProperties: false,
        },
        async execute(input, toolCtx) {
          const args = { entry_id: String(input?.id || '').trim() };
          if (input?.scope) args.scope = resolveRecallScope(input.scope, activeConfig());
          const res = await client.callTool('memory_read', args);
          if (!res.ok) {
            return {
              content: JSON.stringify({
                ok: false,
                error: res.message || res.code || res.error || `HTTP ${res.status}`,
              }),
            };
          }
          const { sid, reliable } = resolveSid(toolCtx);
          return memoryOutput(res.result, args, getSession(sid, reliable));
        },
      });

      tools.add({
        name: 'constella_save',
        description:
          'Save a durable memory (rule, decision, preference, lesson, fact, or handoff). Defaults to private ("me"); pass scope="workspace" ONLY for knowledge meant to be shared with the whole workspace.',
        input: {
          type: 'object',
          properties: {
            text: { type: 'string', description: 'The clear, self-contained memory to save.' },
            subject: { type: 'string', description: 'The ONE thing this memory is about, by its own name with zero qualifiers: "Osprey", never "Osprey Payments".' },
            title: { type: 'string', description: 'Short descriptive title.' },
            kind: {
              type: 'string',
              enum: ['rule', 'decision', 'preference', 'lesson', 'fact', 'handoff'],
              description: 'Memory kind (default: fact).',
            },
            scope: {
              type: 'string',
              enum: ['me', 'workspace'],
              description: '"me" (private, default) or "workspace" (shared with the active workspace).',
            },
            places: {
              type: 'array',
              description: 'Pass [] for a global preference true everywhere. For code, pass one object per applicable repo ({repo, path, function_name} with path/function_name paired with repo). For non-code, pass {kind, key} (role, client, task, topic). Never assign a repo or file from cwd, open tab, or recent edit alone.',
              items: { type: 'object' },
            },
            tags: { type: 'array', items: { type: 'string' } },
            id: { type: 'string', description: 'Optional stable memory id for idempotent updates.' },
            replaces: { type: 'string', description: 'Optional id of an older memory this supersedes.' },
            both_hold: { type: 'string', description: 'Optional id of a related memory that remains true alongside this one.' },
          },
          required: ['text'],
          additionalProperties: false,
        },
        async execute(input, toolCtx) {
          const { sid, reliable } = resolveSid(toolCtx);
          const st = getSession(sid, reliable);
          const kind = input?.kind ? String(input.kind).trim().toLowerCase() : '';
          const args = {
            text: String(input?.text || '').trim(),
            to: resolveSaveTarget(input?.scope || 'me', activeConfig()),
            agent: config.agent,
            ...(reliable ? { session_id: sid } : {}),
          };
          if (typeof input?.subject === 'string' && input.subject.trim()) args.subject = input.subject.trim();
          if (input?.title) args.title = String(input.title);
          if (kind) args.kind = kind;
          if (Array.isArray(input?.tags) && input.tags.length) args.tags = input.tags;
          if (input?.id) {
            args.id = String(input.id);
          } else if (kind === 'handoff') {
            args.id = st.handoffId;
          }
          if (input?.replaces) args.replaces = String(input.replaces);
          if (input?.both_hold) args.both_hold = String(input.both_hold);

          if (Array.isArray(input?.places)) {
            args.places = input.places;
          } else if (config.defaultPlaces.length) {
            args.places = config.defaultPlaces;
          }

          const res = await client.callTool('memory_add', args);
          if (!res.ok) {
            return {
              content: JSON.stringify({
                ok: false,
                error: res.message || res.code || res.error || `HTTP ${res.status}`,
              }),
            };
          }
          return memoryOutput(res.result, args, st, true);
        },
      });

      for (const command of ['conflicts', 'resolve']) {
        const resolve = command === 'resolve';
        tools.add({
          name: `constella_${command}`,
          description: resolve
            ? 'Resolve a Constella conflict only after the user picks a side. Use the exact scope, id and choice token from constella_conflicts. If stale, show the new options and ask again.'
            : 'Check both sides of one open conflict by id. Omit the id only when explicitly asked to list conflicts. Show the two options in plain words and ask which to keep.',
          input: {
            type: 'object',
            properties: {
              scope: { type: 'string', description: 'The exact conflict_scope, me or team:<id>. Never infer from the save target.' },
              conflict_id: { type: 'string', description: 'The dispute_id or conflict_id on the open conflict.' },
              ...(resolve ? {
                resolution: { type: 'string', enum: ['keep_held', 'adopt_competing'] },
                choice_token: { type: 'string' },
                confirm: { type: 'boolean', description: 'True only when the user has clearly picked the displayed option.' },
              } : {}),
            },
            required: resolve ? ['scope', 'conflict_id', 'resolution', 'choice_token', 'confirm'] : ['scope'],
            additionalProperties: false,
          },
          async execute(input) {
            const call = conflictCall(command, input);
            const error = (message) => ({ content: JSON.stringify({ ok: false, error: message }) });
            if (call.error) return error(call.error);
            if (call.args.scope !== 'me' && call.args.scope !== normalizeTeamBox(activeConfig().workspaceId)) {
              return error('This conflict is outside the active workspace.');
            }
            const res = await client.callTool(call.name, call.args, { approved: call.approved });
            if (!res.ok) return error(res.message || res.code || res.error || `HTTP ${res.status}`);
            return { content: JSON.stringify(res.result) };
          },
        });
      }

      tools.add({
        name: 'constella_forget',
        description:
          'Remove a personal Constella memory ("me") or retire a workspace memory ("workspace") by id. Use when the user asks to forget or remove a saved memory.',
        input: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'The memory id to remove (from constella_recall or session start).' },
            scope: {
              type: 'string',
              enum: ['me', 'workspace'],
              description: '"me" (personal, default) or "workspace" (retire from the active workspace).',
            },
            because: { type: 'string', description: 'Optional reason when retiring a workspace memory.' },
          },
          required: ['id'],
          additionalProperties: false,
        },
        async execute(input) {
          const args = {
            id: String(input?.id || '').trim(),
            to: resolveSaveTarget(input?.scope || 'me', activeConfig()),
          };
          if (input?.because) args.because = String(input.because);

          const res = await client.callTool('memory_forget', args);
          if (!res.ok) {
            return {
              content: JSON.stringify({
                ok: false,
                error: res.message || res.code || res.error || `HTTP ${res.status}`,
              }),
            };
          }
          return { content: JSON.stringify({ ok: true, ...res.result }, null, 2) };
        },
      });

      tools.add({
        name: 'constella_upload_session',
        description:
          'Scrub and upload the current session transcript into the member\'s PRIVATE Constella box for Brain memory extraction. Raw transcripts are never shared to the workspace.',
        input: {
          type: 'object',
          properties: {
            title: { type: 'string', description: 'Optional title for the session transcript.' },
            sync: { type: 'boolean', description: 'Wait for Brain extraction counts before returning (default false).' },
            places: {
              type: 'array',
              description: 'Optional non-code or code places to tag extracted cards with.',
              items: { type: 'object' },
            },
          },
          additionalProperties: false,
        },
        async execute(input, toolCtx) {
          const { sid } = resolveSid(toolCtx);
          const res = await transcripts.flush(sid, {
            mode: 'full',
            sync: Boolean(input?.sync),
            force: true,
            title: input?.title,
            places: input?.places,
          });
          if (!res.ok) {
            return {
              content: JSON.stringify({
                ok: false,
                error: res.message || res.code || res.error || `HTTP ${res.status}`,
              }),
            };
          }
          if (res.skipped) {
            return { content: JSON.stringify({ ok: true, skipped: true, reason: res.reason }) };
          }
          return { content: JSON.stringify({ ok: true, ...res.result }, null, 2) };
        },
      });
    });
  }

  // -------------------------------------------------------------------------
  // 2. Context hook: static session-start injection + optional per-turn recall
  // -------------------------------------------------------------------------
  if (ctx?.session && typeof ctx.session.hook === 'function') {
    await ctx.session.hook('context', async (event) => {
      const { sid, reliable } = resolveSid(event);
      if (Array.isArray(event?.messages)) {
        transcripts.recordSnapshot(sid, event.messages);
      }

      // Always push the cached, byte-identical session-start block (prompt-cache friendly).
      const st = await ensureStartBlock(sid, reliable);
      pushSystemText(event, st.text);

      // Optional forced per-turn semantic recall when `recallMode === "every_turn"`.
      if (config.recallMode === 'every_turn' && config.token && Array.isArray(event?.messages)) {
        const prompt = latestUserPrompt(event.messages);
        if (prompt && prompt !== st.lastPrompt && prompt.length >= 6) {
          st.lastPrompt = prompt;
          const args = {
            query: prompt.slice(0, 600),
            scope: activeRecallScope(),
            limit: 5,
          };
          Object.assign(args, implicitRepo(detectedRepo));
          if (config.defaultPlaces.length) args.places = config.defaultPlaces;

          const res = await client.callTool('memory_recall', args, { timeoutMs: config.startTimeoutMs });
          if (res.ok && res.result) {
            queueConflicts(st, res.result, args);
            const turnBlock = formatTurnRecallBlock(res.result, {
              skipIds: st.shownIds,
              label: 'Memories relevant to this turn',
            });
            if (turnBlock.text) {
              for (const id of turnBlock.addedIds) st.shownIds.add(id);
              pushSystemText(event, turnBlock.text);
            }
          }
        }
      }
      // File recalls and conflict notices appear once, after the cached prefix.
      for (const note of st.pendingNotes.splice(0)) pushSystemText(event, note);
    });
  }

  // -------------------------------------------------------------------------
  // 3. Optional file-edit recall hook (coding repos only, non-blocking)
  // -------------------------------------------------------------------------
  if (config.fileRecall && detectedRepo && config.token && ctx?.tool && typeof ctx.tool.hook === 'function') {
    await ctx.tool.hook('execute.before', async (event) => {
      const toolName = String(event?.tool || '').toLowerCase();
      if (!['edit', 'write', 'patch', 'apply_patch', 'multiedit'].includes(toolName)) return;
      const rawPath = String(event?.args?.filePath || event?.args?.path || event?.args?.file_path || '').trim();
      if (!rawPath) return;

      // A file outside this checkout must not inherit its repo or team. The explicit
      // recall tool can target another project once the agent knows its scope.
      const root = gitTop || cwd;
      if (!root && path.isAbsolute(rawPath)) return;
      const relative = root ? path.relative(root, path.resolve(cwd, rawPath)) : path.normalize(rawPath);
      if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return;
      const file = relative.split(path.sep).join('/');
      if (file === '.git' || file.startsWith('.git/')) return;
      const { sid, reliable } = resolveSid(event);
      const st = getSession(sid, reliable);
      const folder = file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '.';
      if (st.seenFolders.has(folder)) return;
      st.seenFolders.add(folder);

      const args = { mode: 'start', repo: detectedRepo, files: [file], scope: activeRecallScope(), limit: 5, session_id: sid };
      const res = await callStartRecall(args, 1500);
      if (res.ok && res.result) {
        queueConflicts(st, res.result, args);
        const block = formatTurnRecallBlock(res.result, {
          skipIds: st.shownIds,
          label: `Memories for ${folder}`,
        });
        if (block.text) {
          for (const id of block.addedIds) st.shownIds.add(id);
          st.pendingNotes.push(block.text);
        }
      }
    });
  }

  // -------------------------------------------------------------------------
  // 4. Event subscription: session-end full upload OR incremental on idle
  // -------------------------------------------------------------------------
  const controller = new AbortController();
  if (ctx?.signal && typeof ctx.signal.addEventListener === 'function') {
    ctx.signal.addEventListener('abort', () => controller.abort(), { once: true });
  }

  async function handleEvent(event) {
    const type = String(event?.type || '').trim();
    if (!type) return;
    const { sid } = resolveSid(event);

    // If the event itself carries messages (or a single message), buffer them.
    if (Array.isArray(event?.messages)) {
      transcripts.recordSnapshot(sid, event.messages);
    } else if (Array.isArray(event?.properties?.messages)) {
      transcripts.recordSnapshot(sid, event.properties.messages);
    } else if (event?.message || event?.properties?.message) {
      transcripts.appendMessages(sid, [event.message || event.properties.message]);
    }

    if (type === 'session.idle') {
      if (config.uploadMode === 'incremental' && config.userId && config.token) {
        await transcripts.flush(sid, { mode: 'incremental' });
      }
      return;
    }

    if (type === 'session.deleted' || type === 'session.closed' || type === 'session.ended') {
      if (config.userId && config.token) {
        if (config.uploadMode === 'end') {
          await transcripts.flush(sid, { mode: 'full' });
        } else if (config.uploadMode === 'incremental') {
          await transcripts.flush(sid, { mode: 'incremental', force: true });
        }
      }
      sessionState.delete(sid);
      transcripts.drop(sid);
    }
  }

  let eventLoopPromise = null;
  if (ctx?.event && typeof ctx.event.subscribe === 'function') {
    const stream = ctx.event.subscribe({ signal: controller.signal });
    eventLoopPromise = (async () => {
      try {
        for await (const event of stream) {
          if (controller.signal.aborted) break;
          await handleEvent(event);
        }
      } catch {
        // Subscription aborted or ended during OpenCode shutdown; fail silently.
      }
    })();
  }

  return {
    config,
    client,
    transcripts,
    handleEvent,
    async dispose() {
      controller.abort();
      if (eventLoopPromise) {
        await eventLoopPromise.catch(() => {});
      }
    },
  };
}

/**
 * Factory returning an OpenCode v2 plugin definition (`{ id, setup }`).
 * Wrap with `Plugin.define(createConstellaPlugin({ ... }))` in custom `.opencode/plugins/*.ts` files.
 */
export function createConstellaPlugin(options = {}) {
  return {
    id: PLUGIN_ID,
    async setup(ctx) {
      return setupConstellaPlugin(ctx, options);
    },
  };
}
