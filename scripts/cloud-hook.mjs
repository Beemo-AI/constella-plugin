#!/usr/bin/env node
// The hook of a Claude Code session in the cloud. It keeps each finished part of the conversation on the session's
// machine and starts the program that sends it (cloud-send.mjs). It does nothing at all anywhere else: not on a
// person's own computer, not outside a git repo, not inside a helper agent, and not for Codex.
//   SessionStart       tell Constella the session is there
//   UserPromptSubmit   keep the message
//   PostToolBatch      keep the steps (sent at most once a minute)
//   Stop, StopFailure, Interrupt   keep the reply and how the turn ended
//   PreToolUse on Constella's canvas_enter, canvas_create and canvas_add: add the session's id, so the canvas
//                      shows this session and not a nameless card
// It prints nothing but that id, blocks nothing, and always exits 0. A turn's end waits at most END_WAIT_MS for the
// send, because the machine can be put to sleep right after it.

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { linesFrom, safeKey } from './lib/cloud-lines.mjs';
import { keepLines, outboxDir, readAnswer, readSession, trimOldest, updateSession } from './lib/cloud-outbox.mjs';
import { cloudSessionId } from './lib/cloud-session.mjs';
import { debugLog } from './lib/debug.mjs';
import { detectHost, readStdinJson } from './lib/input.mjs';
import { detectRepo } from './lib/repo.mjs';

process.emitWarning = () => {};

const END_WAIT_MS = 900;
const STEPS_EVERY_MS = 60_000;
const SENDER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cloud-send.mjs');
const ENDS = new Set(['Stop', 'StopFailure', 'Interrupt']);

/** Start the sender in the background, or wait for it for up to `waitMs`. */
function send(dir, sessionId, env, waitMs = 0) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SENDER, dir, sessionId], {
      detached: true,
      stdio: 'ignore',
      // A cloud session reaches the network through a proxy, which Node uses only when told to.
      env: { ...env, NODE_USE_ENV_PROXY: '1' },
    });
    child.on('error', resolve);
    child.unref();
    if (!waitMs) return resolve();
    const timer = setTimeout(resolve, waitMs);
    child.on('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/** The canvas call with this session's id in it. */
function withSessionId(input, sessionId) {
  if (input.agent_id || !input.tool_input || typeof input.tool_input !== 'object') return '';
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { ...input.tool_input, session_id: sessionId } },
  });
}

/** Handle one event. Returns what to print. */
async function main(env) {
  const sessionId = cloudSessionId(env);
  if (!sessionId) return '';
  const input = await readStdinJson(2000);
  const event = String(input.hook_event_name || '');
  if (input.agent_id || detectHost(process.argv.slice(2), env, input) !== 'claude-code') return '';
  if (event === 'PreToolUse') return withSessionId(input, sessionId);

  const dir = outboxDir(env, sessionId);
  let session = readSession(dir);
  if (readAnswer(dir).state === 'removed') return '';
  const place = await detectRepo(input.cwd || process.cwd(), 700);
  if (!session.run) {
    if (!place.top) return '';
    const fromTheStart = event === 'SessionStart' ? input.source === 'startup' : event === 'UserPromptSubmit';
    session = updateSession(dir, {
      run: randomUUID(),
      // This machine first saw the session after it began: what came before can't be sent.
      late: !fromTheStart,
    });
  }
  const about = {
    ...(place.top ? { repo: place.repo, branch: place.branch } : {}),
    ...(typeof input.session_title === 'string' && input.session_title.trim() ? { title: input.session_title.trim().slice(0, 1000) } : {}),
  };

  const starts = event === 'UserPromptSubmit';
  const turn = input.prompt_id ? safeKey(input.prompt_id) : starts ? randomUUID() : session.turn;
  const kept = turn ? keepLines(dir, linesFrom(event, input, turn), session.run) : 0;
  const dropped = kept ? trimOldest(dir) : 0;

  const now = Date.now();
  const stepsOnly = event === 'PostToolBatch';
  const due = !stepsOnly || now - (session.sentAt || 0) >= STEPS_EVERY_MS;
  updateSession(dir, { ...about, ...(turn ? { turn } : {}), ...(dropped ? { late: true } : {}), ...(due ? { sentAt: now } : {}) });
  if (due) await send(dir, sessionId, env, ENDS.has(event) ? END_WAIT_MS : 0);
  debugLog(env, { mode: 'cloud', event, kept, dropped });
  return '';
}

const leave = (text = '') => {
  if (!text) process.exit(0);
  process.stdout.write(text, () => process.exit(0));
};
// Never hold Claude up: whatever happens, leave in time.
setTimeout(() => leave(), 4000).unref();
process.on('uncaughtException', () => leave());
process.on('unhandledRejection', () => leave());
main(process.env).then(leave, () => leave());
