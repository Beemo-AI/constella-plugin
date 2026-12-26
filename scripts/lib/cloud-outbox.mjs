// The lines of a cloud session that Constella has not confirmed yet, kept on the session's own machine:
//   <data folder>/cloud/<session id>/
//     session.json      what this machine is called (`run`), the turn, repo and branch; written by the hook
//     answer.json       what the server last said about the session; written by the sender
//     lines/*.json      one file for each line, named by its time; deleted once the server says it is saved
//     turns/<turn>      the keys of a turn, one on each line, to number and count them
//     lock              held by the one program that sends (cloud-send.mjs)
// A file for each line, because two hooks can run at the same moment. The folder is for this user only.

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { dataDir } from './state.mjs';

export const MAX_KEPT_BYTES = 200 * 1024 * 1024;
export const MAX_KEPT_LINES = 5000;

/** The session's folder. */
export function outboxDir(env, sessionId) {
  return path.join(dataDir(env), 'cloud', sessionId);
}

function writeWhole(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function readObject(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

/** What the hook noted about the session; `{}` before its first event. */
export function readSession(dir) {
  return readObject(path.join(dir, 'session.json'));
}

/** What the server last said: `state` is connected, synced, removed or off. `late` is set when a line was given up. */
export function readAnswer(dir) {
  return readObject(path.join(dir, 'answer.json'));
}

/** Change some fields of the server's answer. */
export function updateAnswer(dir, fields) {
  writeWhole(path.join(dir, 'answer.json'), JSON.stringify({ ...readAnswer(dir), ...fields }));
}

/** Change some fields of the session. */
export function updateSession(dir, fields) {
  const next = { ...readSession(dir), ...fields };
  writeWhole(path.join(dir, 'session.json'), JSON.stringify(next));
  return next;
}

/** The files of the lines that still wait, oldest first. */
export function waitingFiles(dir) {
  try {
    return fs.readdirSync(path.join(dir, 'lines')).filter((name) => name.endsWith('.json')).sort()
      .map((name) => path.join(dir, 'lines', name));
  } catch {
    return [];
  }
}

function turnFile(dir, turn) {
  return path.join(dir, 'turns', turn.replace(/[^A-Za-z0-9._-]/g, '_'));
}

function turnKeys(dir, turn) {
  try {
    return fs.readFileSync(turnFile(dir, turn), 'utf8').split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Keep these lines until they are saved. A turn can end twice (a hook made Claude go on), so a second reply gets
 * a key of its own, and an end is kept once. Returns how many were kept.
 */
export function keepLines(dir, lines, run) {
  let kept = 0;
  lines.forEach((line) => {
    const known = turnKeys(dir, line.turn);
    let { key } = line;
    if (known.includes(key)) {
      if (line.kind !== 'reply' && line.kind !== 'user') return;
      let again = 2;
      while (known.includes(`${line.key}:${again}`)) again += 1;
      key = `${line.key}:${again}`;
    }
    const at = Date.now();
    // Microseconds of the machine's own clock: it settles two lines of one millisecond.
    const n = Number(process.hrtime.bigint() / 1000n);
    const counted = line.kind === 'end' ? { lines: known.filter((one) => !one.endsWith(':end')).length } : {};
    const name = `${String(at).padStart(15, '0')}-${String(n).padStart(17, '0')}-${kept}.json`;
    writeWhole(path.join(dir, 'lines', name), JSON.stringify({ ...line, ...counted, key, at, n, run }));
    fs.mkdirSync(path.join(dir, 'turns'), { recursive: true, mode: 0o700 });
    fs.appendFileSync(turnFile(dir, line.turn), `${key}\n`, { mode: 0o600 });
    kept += 1;
  });
  return kept;
}

/** Drop the oldest lines when a session that is only connected has kept too much. Returns how many went. */
export function trimOldest(dir, { maxBytes = MAX_KEPT_BYTES, maxLines = MAX_KEPT_LINES } = {}) {
  const sizes = waitingFiles(dir).map((file) => {
    try {
      return [file, fs.statSync(file).size];
    } catch {
      return [file, 0];
    }
  });
  let bytes = sizes.reduce((sum, [, size]) => sum + size, 0);
  let count = sizes.length;
  let dropped = 0;
  for (const [file, size] of sizes) {
    if (bytes <= maxBytes && count <= maxLines) break;
    forget(file);
    bytes -= size;
    count -= 1;
    dropped += 1;
  }
  return dropped;
}

const LOCK_AGE_MS = 5 * 60 * 1000;

/** Be the only sender. False when another one is at work; a lock left by a program that died is taken over. */
export function takeLock(dir) {
  const file = path.join(dir, 'lock');
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.writeFileSync(file, String(process.pid), { flag: 'wx', mode: 0o600 });
      return true;
    } catch {
      if (!isLeft(file)) return false;
      forget(file);
    }
  }
  return false;
}

function isLeft(file) {
  try {
    if (Date.now() - fs.statSync(file).mtimeMs > LOCK_AGE_MS) return true;
    process.kill(Number(fs.readFileSync(file, 'utf8')) || -1, 0);
    return false;
  } catch (error) {
    return error?.code === 'ESRCH';
  }
}

/** Say that the sender holding the lock is still at work. */
export function keepLock(dir) {
  const now = new Date();
  try {
    fs.utimesSync(path.join(dir, 'lock'), now, now);
  } catch {
    /* the folder is gone */
  }
}

/** Let the next sender in. */
export function releaseLock(dir) {
  forget(path.join(dir, 'lock'));
}

/** Delete one file, such as a line that is saved. */
export function forget(file) {
  try {
    fs.unlinkSync(file);
  } catch {
    /* already gone */
  }
}

/** Delete every line that waits. */
export function forgetAll(dir) {
  waitingFiles(dir).forEach(forget);
}
