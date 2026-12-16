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
const COMMAND = /^(?:[/$](?:constella[:/])?generate-memory|\[\$(?:constella[:/])?generate-memory\]\([^\n]*\/generate-memory\/SKILL\.md\))(?:\s+--repo\s+[\w./-]+)*$/i;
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

/** Codex emits both API items and display events. Use only display messages to avoid duplicates. */
function visibleTurn(row, agent) {
  if (agent === 'codex') {
    const msg = row.payload;
    if (row.type !== 'event_msg' || typeof msg?.message !== 'string') return null;
    if (msg.type === 'user_message') return { role: 'user', text: msg.message };
    if (msg.type === 'agent_message') return { role: 'assistant', text: msg.message };
    return null;
  }
  if (row.isSidechain || row.isMeta || row.isCompactSummary || row.toolUseResult) return null;
  if (!['user', 'assistant'].includes(row.type) || row.message?.role !== row.type) return null;
  const parts = row.message.content;
  const text = Array.isArray(parts) ? parts.filter(p => p?.type === 'text' && typeof p.text === 'string').map(p => p.text).join('\n') : parts;
  return typeof text === 'string' ? { role: row.type, text } : null;
}

/** Require an explicit standalone command in the current user turn, never an agent's suggestion. */
function invocation(text) {
  return COMMAND.test(text.trim().replace(/^# My request:\s*\n/i, '')) || /^<command-(?:name|message)>\s*\/?(?:constella:)?generate-memory\s*<\/command-(?:name|message)>/.test(text.trim());
}

/** Parse only the snapshot prefix, withholding the command and any work that follows it. */
async function readSnapshot({ file, id, agent }, env) {
  const input = fs.createReadStream(file, { flags: fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) });
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  const turns = [];
  let end = -1, chars = 0, verified = false;
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      const row = JSON.parse(line);
      if (agent === 'codex' && row.type === 'session_meta') {
        if (row.payload?.id !== id) return fail(unavailable);
        verified = true;
      }
      const turn = visibleTurn(row, agent);
      if (!turn || !turn.text.trim()) continue;
      if (agent === 'claude-code') verified = row.sessionId === id;
      if (!verified) return fail(unavailable);
      if (turn.role === 'user' && invocation(turn.text)) {
        end = turns.length;
        continue;
      }
      if (turn.role === 'user' && /^(?:# AGENTS\.md instructions for |<(?:command-|local-command-|system-reminder|task-notification|environment_context|permissions |user_instructions|skill>|ide_))/.test(turn.text.trim())) continue;
      if (turn.role === 'user') end = -1;
      const text = turn.text.trim();
      chars += text.length;
      if (turns.length >= 2000 || chars > 500000) return fail('Snapshot too large. Save a shorter handoff instead.');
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
