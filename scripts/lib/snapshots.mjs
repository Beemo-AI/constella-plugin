// Manual personal snapshots only. Nothing here runs at startup, on edit, or on exit.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { parseArgs } from 'node:util';
import { apiBase, apiKey, callMe, DEFAULT_API } from './api.mjs';
import { sameServer } from './credentials.mjs';
import { scrub } from './debug.mjs';
import { editedFilesFromToolCall } from './input.mjs';
import {
  filesByRepo,
  isSensitiveRelPath,
  isValidRepoSlug,
  normalizeRepo,
  normalizeSafeRelPath,
  normalizeTeamBox,
  readRepoConfig,
} from './repo.mjs';

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const COMMAND = /^(?:[/$](?:constella[:/])?generate-memory|\[\$(?:constella[:/])?generate-memory\]\([^()\r\n]*\/generate-memory\/SKILL\.md\))(?:\s+--repo\s+[\w./-]+)*$/i;
const CLAUDE_COMMAND = /^(?:<command-(name|message)>\s*\/?(?:constella:)?generate-memory\s*<\/command-\1>\s*){1,2}(?:<command-args>\s*(?:--repo\s+[\w./-]+\s*)*<\/command-args>)?$/;
const SECRET = /-----BEGIN (?:[\w ]+ )?PRIVATE KEY-----|\b(?:cps_|sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)[\w-]{8,}|(?:password|token|api[_-]?key|secret)["']?\s*[:=]\s*["']?[^\s"']{4,}/i;
const MAX_TURN_PATHS = 50;
const MAX_TOTAL_PATH_CHARS = 50000;
const MAX_RAW_EDITS_PER_EVENT = 200;
const unavailable = 'No verified current session transcript. Run generate-memory from the open Codex or Claude Code session.';
const fail = error => ({ ok: false, error });

/** Accept only regular transcripts in the host's session store. No caller-provided file path. */
function sessionFile(env) {
  const codex = Boolean(env.CODEX_THREAD_ID);
  const id = codex ? env.CODEX_THREAD_ID : env.CLAUDE_SESSION_ID;
  if (!UUID.test(id || '')) return null;
  const home = codex ? env.CODEX_HOME || path.join(os.homedir(), '.codex')
    : env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  const base = path.join(fs.realpathSync(home), codex ? 'sessions' : 'projects');
  if (fs.realpathSync(base) !== base) return null;

  // Resolve by exact UUID, never by newest file or cwd. Don't follow aliases to another session.
  const matches = [];
  function visit(dir, depth) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory() && depth > 0 && (!codex || /^\d{2,4}$/.test(entry.name))) {
        visit(path.join(dir, entry.name), depth - 1);
      } else if (depth === 0 && entry.isFile() && (codex
        ? entry.name.startsWith('rollout-') && entry.name.endsWith('-' + id + '.jsonl')
        : entry.name === id + '.jsonl')) {
        matches.push(path.join(dir, entry.name));
      }
    }
  }
  visit(base, codex ? 3 : 1);
  if (matches.length !== 1 || fs.realpathSync(matches[0]) !== matches[0]) return null;
  return { file: matches[0], id, agent: codex ? 'codex' : 'claude-code' };
}

/** Only display events carry conversation text. Never reconstruct a command from raw API items. */
function codexTurn(msg) {
  if (msg.type === 'user_message' || msg.type === 'agent_message') {
    if (typeof msg.message !== 'string') throw new Error(unavailable);
    return { mode: 'legacy', role: msg.type === 'user_message' ? 'user' : 'assistant', text: msg.message,
      attachments: msg.images?.length || msg.local_images?.length };
  }
  const starting = msg.type === 'item_started';
  if (!starting && msg.type !== 'item_completed') return null;
  const item = msg.item;
  if (typeof item?.type !== 'string') throw new Error(unavailable);
  const user = item.type === 'UserMessage';
  if (!user && (starting || item.type !== 'AgentMessage')) return null;
  if (typeof item.id !== 'string' || !item.id.trim()) throw new Error(unavailable);
  if (user && msg.turn_id !== undefined && (typeof msg.turn_id !== 'string' || !msg.turn_id.trim())) throw new Error(unavailable);
  const turn = { mode: 'paginated', itemId: item.id, turnId: msg.turn_id, role: user ? 'user' : 'assistant' };
  // Some starts carry only identity. A supplied payload must agree with the completion.
  if (starting && item.content === undefined) return turn;
  if (!Array.isArray(item.content)) throw new Error(unavailable);
  const parts = [];
  for (const part of item.content) {
    if (part?.type === (user ? 'text' : 'Text') && typeof part.text === 'string') parts.push(part.text);
    // Filtering an unknown user part could turn a mixed request into a standalone command.
    else if (user) throw new Error(unavailable);
  }
  return { ...turn, text: parts.join('\n') };
}

/** Compare the payload a snapshot would send, independently of the host's representation. */
function sameTurn(a, b) {
  return a.role === b.role && a.text === b.text && Boolean(a.attachments) === Boolean(b.attachments);
}

/** Extract edited file paths strictly from Codex edit tool-call INPUT / completed FileChange records (never tool outputs or commands). */
function codexEditPaths(row, id) {
  const p = row?.payload;
  if (!p || typeof p !== 'object') return [];
  if (p.thread_id !== undefined && p.thread_id !== id) throw new Error(unavailable);
  const addPath = (out, raw) => {
    if (typeof raw === 'string' && raw.trim() && !out.includes(raw.trim()) && out.length < MAX_RAW_EDITS_PER_EVENT) {
      out.push(raw.trim());
    }
  };
  if (row.type === 'response_item') {
    if (p.type === 'function_call' && p.name === 'apply_patch') {
      let args = p.arguments;
      if (typeof args === 'string') {
        try {
          args = JSON.parse(args);
        } catch {
          args = args.includes('*** Begin Patch') ? { patch: args } : null;
        }
      }
      return editedFilesFromToolCall('apply_patch', args, { max: MAX_RAW_EDITS_PER_EVENT });
    }
    if (p.type === 'custom_tool_call' && p.name === 'apply_patch') {
      const inp = typeof p.input === 'string' ? { patch: p.input } : p.input;
      return editedFilesFromToolCall('apply_patch', inp, { max: MAX_RAW_EDITS_PER_EVENT });
    }
    return [];
  }
  if (row.type === 'event_msg') {
    if (p.type === 'patch_apply_begin' && p.changes && typeof p.changes === 'object' && !Array.isArray(p.changes)) {
      const out = [];
      for (const [k, v] of Object.entries(p.changes)) {
        addPath(out, k);
        if (v && typeof v === 'object') addPath(out, v.move_path);
      }
      return out;
    }
    if (p.type === 'item_completed' && p.item?.type === 'FileChange') {
      // Only completed FileChange items represent applied edits (skip declined/failed).
      if (p.item.status !== undefined && p.item.status !== 'completed') return [];
      const changes = p.item.changes;
      const out = [];
      if (Array.isArray(changes)) {
        for (const c of changes) {
          if (c && typeof c === 'object') {
            addPath(out, c.path);
            addPath(out, c.move_path);
          }
        }
      } else if (changes && typeof changes === 'object') {
        // Real Codex 0.179+ FileChange events store `changes` as a map keyed by absolute file path.
        for (const [k, v] of Object.entries(changes)) {
          addPath(out, k);
          if (v && typeof v === 'object') addPath(out, v.move_path);
        }
      }
      return out;
    }
  }
  return [];
}

/** Verify the session before yielding text. Conflicting display records invalidate the entire snapshot. */
async function* visibleTurns(lines, agent, id) {
  const seen = new Map();
  let mode, previous, startedUser, lastUserId;
  let sessionCwd = '';
  for await (const line of lines) {
    if (!line.trim()) continue;
    const row = JSON.parse(line);
    if (agent === 'claude-code') {
      const turn = claudeTurn(row);
      if (!turn) continue;
      if (row.sessionId !== id) throw new Error(unavailable);
      yield turn;
      continue;
    }
    if (row.type === 'session_meta') {
      const { history_mode = 'legacy' } = row.payload;
      if (row.payload.id !== id || !['legacy', 'paginated'].includes(history_mode) ||
          (mode && mode !== history_mode)) throw new Error(unavailable);
      mode = history_mode;
      if (typeof row.payload.cwd === 'string' && path.isAbsolute(row.payload.cwd)) sessionCwd = row.payload.cwd;
      continue;
    }
    if (row.type === 'turn_context') {
      if (typeof row.payload?.cwd === 'string' && path.isAbsolute(row.payload.cwd)) sessionCwd = row.payload.cwd;
      continue;
    }
    if (row.type === 'response_item') {
      if (!mode) continue;
      const edits = codexEditPaths(row, id);
      if (edits.length) yield { role: 'assistant', text: '', edits: edits.map((p) => ({ path: p, toolUseId: '' })), cwd: sessionCwd, editsOnly: true };
      continue;
    }
    if (row.type !== 'event_msg') continue;
    const msg = row.payload;
    if (typeof msg?.type !== 'string' || (msg.thread_id !== undefined && msg.thread_id !== id)) throw new Error(unavailable);
    const eventEdits = codexEditPaths(row, id);
    if (eventEdits.length) {
      if (!mode) throw new Error(unavailable);
      yield { role: 'assistant', text: '', edits: eventEdits.map((p) => ({ path: p, toolUseId: '' })), cwd: sessionCwd, editsOnly: true };
      continue;
    }
    const turn = codexTurn(msg);
    if (!turn) continue;
    if (!mode) throw new Error(unavailable);
    if (msg.type === 'item_started') {
      if (startedUser || seen.has(turn.itemId)) throw new Error(unavailable);
      startedUser = turn;
      continue;
    }
    if (turn.role === 'user' && !turn.text.trim()) throw new Error(unavailable);
    if (startedUser && turn.role === 'user') {
      // The only other user record allowed before completion is its adjacent legacy mirror.
      if (turn.mode === 'legacy') {
        if (startedUser.mirror || (msg.turn_id !== undefined && msg.turn_id !== startedUser.turnId)) throw new Error(unavailable);
        startedUser.mirror = turn;
      } else {
        const { itemId, turnId, text, mirror } = startedUser;
        if (itemId !== turn.itemId || turnId !== turn.turnId ||
            (text !== undefined && !sameTurn(startedUser, turn)) ||
            (mirror && (mirror !== previous || !sameTurn(mirror, turn)))) throw new Error(unavailable);
        startedUser = undefined;
      }
    }
    if (turn.itemId) {
      // Never replay a command after an intervening objection. Distinct IDs may repeat text.
      const prior = seen.get(turn.itemId);
      if (prior) {
        if (!sameTurn(prior, turn) || prior.turnId !== turn.turnId ||
            (turn.role === 'user' && turn.itemId !== lastUserId)) throw new Error(unavailable);
        continue;
      }
      seen.set(turn.itemId, turn);
    }
    // Only an adjacent exact mirror can safely be omitted from the other representation.
    const mirror = previous && previous.mode !== turn.mode && sameTurn(previous, turn);
    if (!mirror && previous && previous.mode !== mode) throw new Error(unavailable);
    // A new legacy user action also supersedes the last completed item's identity.
    if (turn.role === 'user') lastUserId = mirror ? turn.itemId ?? previous.itemId : turn.itemId;
    previous = mirror ? null : turn;
    if (turn.mode === mode) yield turn;
  }
  if (startedUser || (previous && previous.mode !== mode)) throw new Error(unavailable);
}

/** Claude includes tool results and private context in user-shaped records. */
function claudeTurn(row) {
  if (row.isSidechain || row.isMeta || row.isCompactSummary || row.toolUseResult) return null;
  if (row.type === 'user' && row.message?.role !== 'user') throw new Error(unavailable);
  if (!['user', 'assistant'].includes(row.type) || row.message?.role !== row.type) return null;
  const parts = row.message.content;
  if (row.type === 'user' && Array.isArray(parts) && parts.length && parts.every(p => p?.type === 'tool_result')) {
    const rejectedToolUseIds = parts
      .filter((p) => p?.is_error && typeof p.tool_use_id === 'string' && p.tool_use_id.trim())
      .map((p) => p.tool_use_id.trim());
    return rejectedToolUseIds.length ? { role: 'system', text: '', rejectedToolUseIds, rejectedOnly: true } : null;
  }
  if (row.type === 'user' && Array.isArray(parts) && parts.length && parts.every(p => p?.type === 'image')) {
    return { role: 'user', text: '', attachments: true };
  }
  const edits = [];
  if (row.type === 'assistant' && Array.isArray(parts)) {
    for (const part of parts) {
      if (part?.type === 'tool_use' && typeof part.name === 'string' && part.input && typeof part.input === 'object') {
        const toolUseId = typeof part.id === 'string' ? part.id.trim() : '';
        for (const p of editedFilesFromToolCall(part.name, part.input, { max: MAX_RAW_EDITS_PER_EVENT })) {
          edits.push({ path: p, toolUseId });
        }
      }
    }
  }
  const cwd = typeof row.cwd === 'string' && path.isAbsolute(row.cwd) ? row.cwd : '';
  const text = Array.isArray(parts) ? parts.filter(p => p?.type === 'text' && typeof p.text === 'string').map(p => p.text).join('\n') : parts;
  if (row.type === 'user' && (typeof text !== 'string' || !text.trim())) throw new Error(unavailable);
  const attachments = Array.isArray(parts) && parts.some(p => p?.type !== 'text' || typeof p.text !== 'string');
  if (row.type === 'assistant' && edits.length && (typeof text !== 'string' || !text.trim())) {
    return { role: 'assistant', text: '', attachments, edits, cwd, editsOnly: true };
  }
  return typeof text === 'string' ? { role: row.type, text, attachments, ...(edits.length ? { edits, cwd } : {}) } : null;
}

/**
 * Resolve verified edited repo-relative paths per turn for the authorized prefix.
 * Attaches per-turn locations only when `--repo` was confirmed (`allowedRepos.length > 0`) and paths
 * resolve cleanly inside one confirmed git repo. Drops rejected edits, outside paths, traversal,
 * `.git/`, credentials, multi-repo ambiguous turns, and guesses. Caps at 50 paths/turn and 50,000 total chars.
 */
async function resolveTurnLocations(prefix, allowedRepos, env, rejectedToolUseIds = new Set()) {
  if (!allowedRepos.length) {
    return prefix.map((turn) => ({ role: turn.role, text: turn.text }));
  }
  const out = [];
  let totalPathChars = 0;
  for (const turn of prefix) {
    const baseTurn = { role: turn.role, text: turn.text };
    if (!turn.editBatches || !turn.editBatches.length) {
      out.push(baseTurn);
      continue;
    }
    const byCwd = new Map();
    for (const batch of turn.editBatches) {
      const key = typeof batch.cwd === 'string' ? batch.cwd : '';
      if (!byCwd.has(key)) byCwd.set(key, []);
      const bucket = byCwd.get(key);
      for (const item of batch.items || []) {
        if (!item || (item.toolUseId && rejectedToolUseIds.has(item.toolUseId))) continue;
        const rawPath = typeof item.path === 'string' ? item.path.trim() : '';
        if (rawPath && !bucket.includes(rawPath) && bucket.length < MAX_RAW_EDITS_PER_EVENT) {
          bucket.push(rawPath);
        }
      }
    }
    const allVerifiedRepos = new Set();
    const repoPaths = new Map();
    for (const [batchCwd, rawPaths] of byCwd.entries()) {
      if (!rawPaths.length) continue;
      const groups = await filesByRepo(rawPaths, batchCwd, { limit: MAX_RAW_EDITS_PER_EVENT });
      for (const group of groups) {
        const repoConfig = readRepoConfig(group.top);
        const repo = (repoConfig && repoConfig.repo) || group.detected;
        allVerifiedRepos.add(repo || group.top);
        if (!isValidRepoSlug(repo)) continue;
        if (!allowedRepos.includes(repo)) continue;
        for (const rel of group.rels) {
          const safe = normalizeSafeRelPath(rel);
          if (!safe || isSensitiveRelPath(safe)) continue;
          if (SECRET.test(safe) || scrub(safe, env) !== safe) continue;
          if (!repoPaths.has(repo)) repoPaths.set(repo, []);
          const list = repoPaths.get(repo);
          if (!list.includes(safe)) list.push(safe);
        }
      }
    }
    if (allVerifiedRepos.size !== 1 || repoPaths.size !== 1) {
      out.push(baseTurn);
      continue;
    }
    const [[soleRepo, candidates]] = repoPaths.entries();
    const kept = [];
    for (const p of candidates) {
      if (kept.length >= MAX_TURN_PATHS) break;
      if (totalPathChars + p.length > MAX_TOTAL_PATH_CHARS) break;
      kept.push(p);
      totalPathChars += p.length;
    }
    out.push(kept.length ? { ...baseTurn, repo: soleRepo, paths: kept } : baseTurn);
  }
  return out;
}

/** Require an explicit standalone command in the current user turn, never an agent's suggestion. */
function invocation(text, agent) {
  return COMMAND.test(text.trim().replace(/^# My request:\s*\n/i, '')) ||
    (agent === 'claude-code' && CLAUDE_COMMAND.test(text.trim()));
}

/** Parse only the snapshot prefix, withholding the command and any work that follows it. */
async function readSnapshot({ file, id, agent }, env, allowedRepos = []) {
  const input = fs.createReadStream(file, { flags: fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) });
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  const turns = [];
  const rejectedToolUseIds = new Set();
  const oversized = 'Snapshot too large. Save a shorter handoff instead.';
  let end = -1, chars = 0, tooLarge = false;
  let pendingEdits = [];
  let exchangeStart = 0;
  try {
    for await (const turn of visibleTurns(lines, agent, id)) {
      if (turn.rejectedOnly) {
        for (const tid of turn.rejectedToolUseIds || []) rejectedToolUseIds.add(tid);
        continue;
      }
      if (turn.editsOnly) {
        if (!tooLarge && Array.isArray(turn.edits) && turn.edits.length) {
          const batch = { items: turn.edits, cwd: turn.cwd || '' };
          const lastIdx = turns.length - 1;
          // Prefer the preceding assistant text in this exchange (Claude writes text -> tool_use -> next text);
          // buffer for the next assistant text only when no assistant text has appeared yet in this exchange.
          if (lastIdx >= exchangeStart && turns[lastIdx]?.role === 'assistant') {
            turns[lastIdx].editBatches.push(batch);
          } else {
            pendingEdits.push(batch);
          }
        }
        continue;
      }
      const text = turn.text.trim();
      if (turn.role === 'user') {
        if (!turn.attachments && invocation(text, agent)) {
          if (tooLarge) return fail(oversized);
          pendingEdits = [];
          end = turns.length;
          exchangeStart = turns.length;
          continue;
        }
        pendingEdits = [];
        // Host wrappers and image-only messages also supersede prior consent.
        end = -1;
        exchangeStart = turns.length;
        if (/^(?:# AGENTS\.md instructions for |<(?:command-|local-command-|system-reminder|task-notification|environment_context|permissions |user_instructions|skill>|ide_))/.test(text)) continue;
      }
      if (!text || tooLarge) continue;
      // Keep checking for objections even if work after the command exceeds the limits.
      chars += text.length;
      if (turns.length >= 2000 || chars > 500000) {
        if (end < 0) return fail(oversized);
        tooLarge = true;
        continue;
      }
      const entry = { role: turn.role, text, editBatches: [] };
      if (turn.role === 'assistant') {
        if (pendingEdits.length) {
          entry.editBatches.push(...pendingEdits);
          pendingEdits = [];
        }
        if (Array.isArray(turn.edits) && turn.edits.length) {
          entry.editBatches.push({ items: turn.edits, cwd: turn.cwd || '' });
        }
      } else {
        exchangeStart = turns.length + 1;
      }
      turns.push(entry);
    }
  } finally {
    lines.close();
    input.destroy();
  }
  if (end < 0) return fail('Run /generate-memory as a standalone user command in the current session.');
  const prefix = turns.slice(0, end);
  if (!prefix.some(t => t.role === 'user')) return fail('No earlier conversation found.');
  if (prefix.some(t => SECRET.test(t.text) || scrub(t.text, env) !== t.text)) {
    return fail('Possible credentials in this conversation. Nothing uploaded. Save a sanitized handoff instead.');
  }
  const enriched = await resolveTurnLocations(prefix, allowedRepos, env, rejectedToolUseIds);
  return { ok: true, turns: enriched };
}

/** Keep transcript content, server error bodies, local paths and credentials out of CLI output. */
export async function runSnapshot(command, argv, env = process.env) {
  const create = command === 'generate-memory';
  let args;
  try {
    args = parseArgs({ args: argv, options: create
      ? { repo: { type: 'string', multiple: true } }
      : { id: { type: 'string' }, team: { type: 'string' }, revoke: { type: 'boolean' } }
    }).values;
  } catch {
    return fail('Invalid arguments. Use generate-memory [--repo owner/name] or share-memory --id EPISODE --team TEAM [--revoke].');
  }
  const key = apiKey(env), base = apiBase(env);
  if (!key.startsWith('csk_')) return fail('Use a personal Constella key. Run constella setup first.');
  const url = new URL(base);
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/' ||
      !(url.protocol === 'https:' && sameServer(base, DEFAULT_API) ||
        url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) {
    return fail('Unsupported personal snapshot server.');
  }

  let endpoint = '/coding-snapshots', body;
  if (create) {
    const repos = [...new Set((args.repo || []).map(normalizeRepo))];
    if (repos.some(name => !/^[\w-][\w.-]*(?:\/[\w-][\w.-]*)+$/.test(name))) return fail('Use a verified owner/name for each --repo.');
    try {
      const session = sessionFile(env);
      if (!session) return fail(unavailable);
      const snapshot = await readSnapshot(session, env, repos);
      if (!snapshot.ok) return snapshot;
      body = { session_id: session.id, agent: session.agent, turns: snapshot.turns, places: repos.map(repo => ({ repo })), completeness: 'full' };
    } catch {
      return fail(unavailable);
    }
  } else {
    const team = normalizeTeamBox(args.team);
    if (!UUID.test(args.id || '') || !team) return fail('Specify the episode UUID and team ID explicitly.');
    endpoint += '/' + args.id + (args.revoke ? '/revoke' : '/share');
    body = { team_id: team.slice(5) };
  }
  const res = await callMe({ base, key, method: 'POST', path: endpoint, body, client: body.agent, redirect: 'error', timeoutMs: 30000 });
  if (!res.ok) return { ...fail('Snapshot request failed.'), status: res.status };
  const data = res.data;
  if (!UUID.test(data?.episode_id || '')) return fail('Unverified snapshot response.');
  if (create) {
    if (data.scope !== 'me' || !Number.isInteger(data.turn_count)) return fail('Unverified personal snapshot.');
    return { ok: true, episode_id: data.episode_id, status: data.status, turn_count: data.turn_count, scope: 'me' };
  }
  const status = args.revoke ? 'revoked' : 'shared';
  if (data.status !== status || data.episode_id !== args.id || normalizeTeamBox(data.team_id) !== normalizeTeamBox(args.team)) {
    return fail('Unverified sharing result.');
  }
  return { ok: true, status, episode_id: args.id, team_id: body.team_id };
}
