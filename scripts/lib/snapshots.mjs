// Manual personal snapshots only. Nothing here runs at startup, on edit, or on exit.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { parseArgs } from 'node:util';
import { apiBase, apiKey, callMe, DEFAULT_API } from './api.mjs';
import { sameServer } from './credentials.mjs';
import { scrub } from './debug.mjs';
import { normalizeRepo, normalizeTeamBox } from './repo.mjs';

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const COMMAND = /^(?:[/$](?:constella[:/])?generate-memory|\[\$(?:constella[:/])?generate-memory\]\([^()\r\n]*\/generate-memory\/SKILL\.md\))(?:\s+--repo\s+[\w./-]+)*$/i;
const CLAUDE_COMMAND = /^(?:<command-(name|message)>\s*\/?(?:constella:)?generate-memory\s*<\/command-\1>\s*){1,2}(?:<command-args>\s*(?:--repo\s+[\w./-]+\s*)*<\/command-args>)?$/;
const SECRET = /-----BEGIN (?:[\w ]+ )?PRIVATE KEY-----|\b(?:cps_|sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)[\w-]{8,}|(?:password|token|api[_-]?key|secret)["']?\s*[:=]\s*["']?[^\s"']{4,}/i;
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

/** Verify the session before yielding text. Conflicting display records invalidate the entire snapshot. */
async function* visibleTurns(lines, agent, id) {
  const seen = new Map();
  let mode, previous, startedUser, lastUserId;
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
      continue;
    }
    if (row.type !== 'event_msg') continue;
    const msg = row.payload;
    if (typeof msg?.type !== 'string' || (msg.thread_id !== undefined && msg.thread_id !== id)) throw new Error(unavailable);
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
  if (row.type === 'user' && Array.isArray(parts) && parts.length && parts.every(p => p?.type === 'tool_result')) return null;
  if (row.type === 'user' && Array.isArray(parts) && parts.length && parts.every(p => p?.type === 'image')) {
    return { role: 'user', text: '', attachments: true };
  }
  const text = Array.isArray(parts) ? parts.filter(p => p?.type === 'text' && typeof p.text === 'string').map(p => p.text).join('\n') : parts;
  if (row.type === 'user' && (typeof text !== 'string' || !text.trim())) throw new Error(unavailable);
  const attachments = Array.isArray(parts) && parts.some(p => p?.type !== 'text' || typeof p.text !== 'string');
  return typeof text === 'string' ? { role: row.type, text, attachments } : null;
}

/** Require an explicit standalone command in the current user turn, never an agent's suggestion. */
function invocation(text, agent) {
  return COMMAND.test(text.trim().replace(/^# My request:\s*\n/i, '')) ||
    (agent === 'claude-code' && CLAUDE_COMMAND.test(text.trim()));
}

/** Parse only the snapshot prefix, withholding the command and any work that follows it. */
async function readSnapshot({ file, id, agent }, env) {
  const input = fs.createReadStream(file, { flags: fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) });
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  const turns = [];
  const oversized = 'Snapshot too large. Save a shorter handoff instead.';
  let end = -1, chars = 0, tooLarge = false;
  try {
    for await (const turn of visibleTurns(lines, agent, id)) {
      const text = turn.text.trim();
      if (turn.role === 'user') {
        if (!turn.attachments && invocation(text, agent)) {
          if (tooLarge) return fail(oversized);
          end = turns.length;
          continue;
        }
        // Host wrappers and image-only messages also supersede prior consent.
        end = -1;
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
      turns.push({ role: turn.role, text });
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
  return { ok: true, turns: prefix };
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
      const snapshot = await readSnapshot(session, env);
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
