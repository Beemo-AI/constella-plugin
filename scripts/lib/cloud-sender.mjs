// Sends what a cloud session kept, oldest first, until the server has it all or says that it may not be sent.
// The server decides: `connected` means that nothing of the conversation may leave, and the lines stay here for
// when the person presses "Sync to Library". Nothing here ever reads a transcript or changes the session.

import fs from 'node:fs';

import { apiCredentials, callMe, DEFAULT_API } from './api.mjs';
import { debugLog } from './debug.mjs';
import {
  forget, forgetAll, keepLock, readAnswer, readSession, releaseLock, takeLock, updateAnswer, waitingFiles,
} from './cloud-outbox.mjs';

const MAX_BATCH_LINES = 200;
const MAX_BATCH_BYTES = 4 * 1024 * 1024;
export const RETRY_MS = [2000, 5000, 15000, 30000, 60000, 60000];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * How the plugin signs in from the cloud. The person's key is a network secret of their cloud environment: Claude's
 * proxy adds it to a request after the request has left the session, so this program never sees one. A request
 * without a key goes to Constella's own address only: no setting can point the conversation anywhere else.
 */
function cloudCredentials(env) {
  const known = apiCredentials(env);
  return known.key ? known : { base: DEFAULT_API, key: '' };
}

/** One request about the session. */
function ask({ env, sessionId, suffix = '', body }) {
  return callMe({
    ...cloudCredentials(env),
    client: 'claude-code',
    method: 'POST',
    path: `/claude-sessions/${sessionId}${suffix}`,
    body,
    timeoutMs: 30000,
  });
}

/** The next lines that fit in one request, as [file, line] pairs. A file that can't be read is dropped. */
function nextBatch(files) {
  const batch = [];
  let bytes = 0;
  for (const file of files) {
    let text;
    let line;
    try {
      text = fs.readFileSync(file, 'utf8');
      line = JSON.parse(text);
    } catch {
      forget(file);
      continue;
    }
    if (batch.length && (bytes + text.length > MAX_BATCH_BYTES || batch.length >= MAX_BATCH_LINES)) break;
    batch.push([file, line]);
    bytes += text.length;
  }
  return batch;
}

/** The line without what a server could refuse: first its pictures, then its long parts. Null when nothing is left. */
export function smaller(line) {
  if (line.images?.length) return { ...line, images: undefined };
  if (line.input || line.output) return { ...line, input: null, output: '[left out by Constella: too large to send]' };
  return null;
}

/**
 * Send one batch. A batch the server refuses as it stands is halved until the line at fault is alone; that line is
 * then sent smaller, or given up, so one bad line never holds up the rest. Returns { saved, waiting, stop }.
 */
async function sendBatch(ctx, batch) {
  const { dir, late } = ctx;
  const res = await ask({ ...ctx, suffix: '/lines', body: { lines: batch.map(([, line]) => line), late_start: late } });
  if (res.ok) {
    const saved = new Set(res.data.saved || []);
    batch.forEach(([file, line]) => saved.has(line.key) && forget(file));
    return { saved: saved.size, stop: null };
  }
  if (res.status === 409 || (res.status !== 422 && res.status !== 413)) return { saved: 0, stop: res };
  if (batch.length > 1) {
    const middle = Math.ceil(batch.length / 2);
    const first = await sendBatch(ctx, batch.slice(0, middle));
    if (first.stop) return first;
    const second = await sendBatch(ctx, batch.slice(middle));
    return { saved: first.saved + second.saved, stop: second.stop };
  }
  const [[file, line]] = batch;
  const less = smaller(line);
  if (less) return sendBatch(ctx, [[file, less]]);
  forget(file);
  updateAnswer(dir, { late: true });
  debugLog(ctx.env, { mode: 'cloud-send', outcome: 'gave_up_line', status: res.status, code: res.code });
  return { saved: 1, stop: null };
}

/** Say that the session is there, then send what may be sent. Returns 'done', or 'again' when it is worth a retry. */
async function sendOnce({ env, dir, sessionId }) {
  const session = readSession(dir);
  const about = Object.fromEntries(['title', 'repo', 'branch'].filter((key) => session[key]).map((key) => [key, session[key]]));
  const report = await ask({ env, sessionId, body: about });
  if (!report.ok) return isTemporary(report) ? 'again' : 'done';
  const settle = (state) => {
    const off = state === 'removed' || state === 'off';
    updateAnswer(dir, { state, ...(off ? { late: true } : {}) });
    // Turned off or removed: what the person said doesn't stay behind either.
    if (off) forgetAll(dir);
  };
  settle(report.data.state);
  if (report.data.state !== 'synced') return 'done';

  let passes = 0;
  for (let files = waitingFiles(dir); files.length; files = waitingFiles(dir)) {
    keepLock(dir);
    const batch = nextBatch(files);
    if (!batch.length) continue;
    const { saved, stop } = await sendBatch({ env, dir, sessionId, late: Boolean(session.late || readAnswer(dir).late) }, batch);
    if (stop) {
      if (stop.status !== 409) return isTemporary(stop) ? 'again' : 'done';
      settle({ not_synced: 'connected', removed: 'removed', off: 'off' }[stop.code] || 'connected');
      return 'done';
    }
    if (!saved) {
      // The end of a turn the server has no line of says nothing. Anything else is kept for the next try.
      const ends = batch.filter(([, line]) => line.kind === 'end');
      if (!ends.length) return 'again';
      ends.forEach(([file]) => forget(file));
    }
    passes += 1;
    if (passes > 1000) return 'done';
  }
  return 'done';
}

/** No answer, too many requests or a server error: the same request can work in a moment. */
function isTemporary(res) {
  return res.status === 0 || res.status === 408 || res.status === 429 || res.status >= 500;
}

/** Send until there is nothing left to try. One sender at a time; a line kept while it stops is looked for again. */
export async function runSender({ env, dir, sessionId, retryMs = RETRY_MS }) {
  for (let turn = 0; turn < 3; turn += 1) {
    if (!takeLock(dir)) {
      await sleep(1000);
      continue;
    }
    let outcome;
    try {
      for (let attempt = 0; ; attempt += 1) {
        outcome = await sendOnce({ env, dir, sessionId });
        if (outcome === 'done' || attempt >= retryMs.length) break;
        keepLock(dir);
        await sleep(retryMs[attempt]);
      }
    } finally {
      releaseLock(dir);
    }
    debugLog(env, { mode: 'cloud-send', outcome, left: waitingFiles(dir).length });
    return outcome;
  }
  return 'busy';
}
