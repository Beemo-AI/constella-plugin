// `constella setup`: one command that signs the person in once and sets Constella memory up in every AI
// tool on this computer (Claude Code, Codex, Cursor). Safe to run again: each step only repairs or updates.
//
//   1. Find a key: CONSTELLA_API_KEY (saved for later), else the key saved before, else sign in in the
//      browser (signin.mjs). The browser sign-in runs in a helper process, so when this command is cut short
//      (an AI tool's time limit) running it again picks the same sign-in up.
//   2. Check the key with the server.
//   3. Set each tool up (tools.mjs).
//   4. Print one line per step, then the steps only the person can do.
//
// Two looks, same work. With a keyboard and a screen (and Node 20.12+) it is the guided flow in guided.mjs:
// questions, spinners, a tips box. Everywhere else (an AI agent's shell, CI, --plain, an older Node) it is the
// plain lines below, which other programs read, so their words and exit codes stay as they are.
//
// Exit codes: 0 all done, 1 something failed, 3 still waiting for the person to sign in (run it again).
// The key is never printed.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { COMMAND, DEFAULT_API, VERSION, callMeTeams, callTool, wantedBase } from './api.mjs';
import { credentialsFor } from '../../opencode/servers.mjs';
import { hasSuperagent } from './code-map.mjs';
import { readCredentials, removeCredentials, sameServer, savedFor, writeCredentials } from './credentials.mjs';
import { checkFiles, importAvailable, importFile, firstTopic, placeOf, plainImportLines } from './import.mjs';
import { detectRepo, joinAcceptBody } from './repo.mjs';
import { DESKTOP_APP_URL, WEB_APP_URL, clearSignIn, liveSignIn, mcpUrl, openBrowser, readSignIn, startSignInHelper } from './signin.mjs';
import { clearTeamAccessDenied } from './state.mjs';
import { MARKETPLACE_SOURCE, setUpClaudeCode, setUpCodeMapMcp, setUpCodex, setUpCursor, setUpOpenCode } from './tools.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Ask the server whether a key works. Returns 'ok', 'refused' (401/403) or 'unreachable'. */
export async function checkKey(base, key) {
  try {
    const res = await fetch(`${base}/platform/v1/me/tools`, {
      headers: { authorization: `Bearer ${key}`, accept: 'application/json', 'user-agent': `constella-agent-plugin/${VERSION}` },
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
    if (res.ok) return 'ok';
    return res.status === 401 || res.status === 403 ? 'refused' : 'unreachable';
  } catch {
    return 'unreachable';
  }
}

/** The email this person uses for Claude Code, to fill the email box on the sign-in page. '' when unknown. */
export function claudeCodeEmail(env = process.env) {
  const candidates = [env.CLAUDE_CONFIG_DIR && path.join(env.CLAUDE_CONFIG_DIR, '.claude.json'), path.join(os.homedir(), '.claude.json')].filter(Boolean);
  for (const file of candidates) {
    try {
      const email = JSON.parse(fs.readFileSync(file, 'utf8'))?.oauthAccount?.emailAddress;
      if (typeof email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return email.trim();
    } catch {
      /* no such file, or not JSON */
    }
  }
  return '';
}

/**
 * A key that is already here: CONSTELLA_API_KEY (saved for later), else the key saved before. Returns
 *   { key, base, email, how }   a key the server accepts
 *   { error }                   a key is here but cannot be used; plain words say why
 *   null                        no key here: the person has to sign in
 */
export async function findSavedKey({ env = process.env } = {}) {
  const wanted = wantedBase(env);

  const fromEnv = String(env.CONSTELLA_API_KEY || '').trim();
  if (fromEnv) {
    const { base, key } = credentialsFor(wanted, fromEnv, readCredentials(env));
    if (!key) return { error: 'This server does not match CONSTELLA_API_KEY. Unset the key and sign in to the intended server.' };
    const state = await checkKey(base, fromEnv);
    if (state === 'refused') return { error: `${base} did not accept the key in CONSTELLA_API_KEY. Make a new one (Constella app: Settings > Developer), or unset it to sign in in the browser.` };
    if (state === 'unreachable') return { error: `${base} could not be reached. A sandbox with no network also causes this.` };
    writeCredentials({ api_key: fromEnv, api_url: base }, env);
    return { key: fromEnv, base, email: '', how: 'the key in CONSTELLA_API_KEY (now saved for your tools)' };
  }

  const saved = savedFor(wanted, env);
  if (saved) {
    const state = await checkKey(saved.api_url, saved.api_key);
    if (state === 'ok') {
      if (!liveSignIn(env)) clearSignIn(env); // a finished sign-in's note is no longer needed
      return { key: saved.api_key, base: saved.api_url, email: saved.email, how: 'the key saved on this computer' };
    }
    if (state === 'unreachable') return { error: `${saved.api_url} could not be reached. A sandbox with no network also causes this.` };
    removeCredentials(env); // the saved key no longer works: sign in again
  }
  return null;
}

/**
 * Start the browser sign-in, or pick up one that is already waiting. It does not open the browser.
 * Returns { url, reused } once the sign-in link is known ("reused" = picked up from an earlier run),
 * { done: true } when the helper already finished, or { error }.
 */
export async function startSignIn({ env = process.env, cliPath, flags = {} } = {}) {
  // A sign-in that just failed (the person did go through the browser): say why, once, before starting over.
  const last = readSignIn(env);
  if (last && last.status === 'error' && Date.now() - Number(last.started_at || 0) < 15 * 60 * 1000) {
    clearSignIn(env);
    return { error: last.message || 'The sign-in failed. Run setup again.' };
  }

  let waitingOn = liveSignIn(env);
  if (waitingOn) return { url: waitingOn.url, reused: true };
  const hint = flags.email !== undefined ? flags.email : claudeCodeEmail(env);
  startSignInHelper(cliPath, env, { emailHint: hint });
  for (let i = 0; i < 100 && !waitingOn; i += 1) {
    await sleep(150);
    const state = readSignIn(env);
    if (state && state.status === 'error') return { error: state.message || 'The sign-in could not start.' };
    if (state && state.status === 'done') return { done: true };
    waitingOn = liveSignIn(env);
  }
  if (!waitingOn) return { error: 'The sign-in could not start. Run setup again, or set CONSTELLA_API_KEY and run it.' };
  return { url: waitingOn.url, reused: false };
}

/**
 * Wait until the person has signed in, for at most `waitMs`. Returns
 *   { key, base, email, how }   signed in
 *   { waiting: true, url }      time is up and they have not finished (the helper keeps waiting)
 *   { error }
 */
export async function waitForSignIn({ env = process.env, waitMs = 100000, url = '' } = {}) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const state = readSignIn(env) || {};
    if (state.status === 'done') {
      clearSignIn(env);
      const now = readCredentials(env);
      if (!now) return { error: 'The sign-in finished but no key was saved. Run setup again.' };
      return { key: now.api_key, base: now.api_url, email: now.email, how: 'your browser sign-in' };
    }
    if (state.status === 'error') {
      clearSignIn(env);
      return { error: state.message || 'The sign-in failed. Run setup again.' };
    }
    if (Date.now() >= deadline) return { waiting: true, url: url || state.url || '' };
    await sleep(400);
  }
}

/** Plain mode's steps 1 and 2 in one go: a key that is here, else the browser sign-in (opened at once). */
async function findKey({ env, cliPath, flags, waitMs }) {
  const here = await findSavedKey({ env });
  if (here) return here;
  const started = await startSignIn({ env, cliPath, flags });
  if (started.error) return started;
  // Open the browser once, as soon as the sign-in link is known (never again for a sign-in picked up later).
  if (started.url && !started.reused && !flags['no-open']) openBrowser(started.url, env);
  return waitForSignIn({ env, waitMs, url: started.url || '' });
}

/** How long to wait for the sign-in, in ms: --wait <seconds> (0 to 600), else `fallbackSeconds`. */
export function waitMsFrom(flags, fallbackSeconds) {
  return Math.max(0, Math.min(600, Number(flags.wait === undefined ? fallbackSeconds : flags.wait) || 0)) * 1000;
}

export const TOOLS = [
  ['claude', 'Claude Code'],
  ['codex', 'Codex'],
  ['cursor', 'Cursor'],
  ['opencode', 'OpenCode'],
];

/** --only "claude,codex" as a Set of tool names, or null when the flag was not given. */
export function onlyFrom(flags) {
  if (!flags.only) return null;
  return new Set(String(flags.only).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
}

/**
 * The setup step of each tool, as [name, run] pairs in the fixed order. `run()` resolves to
 * { state, text, short?, todo? } and never rejects.
 */
export function toolSteps({ env, found }) {
  const mcp = mcpUrl(found.base, env);
  if (!mcp) {
    const refused = async () => ({ state: 'FAIL', text: 'CONSTELLA_MCP_URL must point to the server you signed in to.' });
    return TOOLS.map(([name]) => [name, refused]);
  }
  // The tools below run as their own programs: tell them which server, never the key.
  const toolEnv = { ...env };
  if (!sameServer(found.base, DEFAULT_API)) toolEnv.CONSTELLA_API_URL = found.base;
  const source = env.CONSTELLA_PLUGIN_SOURCE || MARKETPLACE_SOURCE;
  const safe = (step) => async () => {
    try {
      return await step();
    } catch (err) {
      return { state: 'FAIL', text: String((err && err.message) || err) };
    }
  };
  return [
    ['claude', safe(() => setUpClaudeCode({ env: toolEnv, mcp, source }))],
    ['codex', safe(() => setUpCodex({ env: toolEnv, mcp, key: found.key, source }))],
    ['cursor', safe(() => setUpCursor({ env: toolEnv, mcp, key: found.key }))],
    ['opencode', safe(() => setUpOpenCode({ env: toolEnv }))],
  ];
}

/** `setup --join <invite>`: accept a team invite. Returns { ok, text }. */
export async function joinTeam({ env, found, flags }) {
  const joined = await callMeTeams({
    base: found.base,
    key: found.key,
    client: flags.client || 'agents',
    method: 'POST',
    path: '/invites/accept',
    body: joinAcceptBody(String(flags.join).trim()),
  });
  if (joined.ok && joined.data) {
    clearTeamAccessDenied(env, joined.data.box_id || '');
    const label = joined.data.team_name || joined.data.team_id || 'team';
    return { ok: true, label, text: `joined ${label}${joined.data.box_id ? ` (${joined.data.box_id})` : ''}` };
  }
  return { ok: false, text: joined.message || joined.error || `could not accept invite (HTTP ${joined.status || 0})` };
}

/**
 * What is already in this person's Constella (screen 5a). Two small calls, both tools the server has:
 * the start-of-session recall (coding memories and the last handoff) and the newest Library note.
 * Returns { memories, handoff, newest, library } and never throws; a failed call counts as "nothing".
 */
export async function whatIsThere({ found, repo = '', client = 'agents' }) {
  const recallArgs = { mode: 'start', limit: 10 };
  if (repo) recallArgs.repo = repo;
  const [recall, notes] = await Promise.all([
    callTool({ base: found.base, key: found.key, client, name: 'memory_recall', args: recallArgs, timeoutMs: 8000 }),
    callTool({ base: found.base, key: found.key, client, name: 'notes_recent', args: { limit: 1 }, timeoutMs: 8000 }),
  ]);
  const sources = recall.ok && recall.result && Array.isArray(recall.result.sources) ? recall.result.sources.filter((s) => s && typeof s === 'object') : [];
  const handoffCandidates =
    recall.ok && recall.result && Array.isArray(recall.result.handoff_candidates)
      ? recall.result.handoff_candidates.filter((c) => c && typeof c === 'object')
      : [];
  const handoff = sources.find((s) => s.tier === 'handoff') || handoffCandidates[0] || null;
  const newest = sources.find((s) => s.tier !== 'handoff') || null;
  const list = notes.ok ? notes.result : null;
  const rows = Array.isArray(list) ? list : list && typeof list === 'object' ? list.notes || list.sources || list.results || list.items || [] : [];
  const totalMemories = sources.length + (sources.some((s) => s.tier === 'handoff') ? 0 : handoffCandidates.length);
  return { memories: totalMemories, handoff, newest, library: Array.isArray(rows) && rows.length > 0 };
}

/** A saved title made ready to sit inside a question: one line, no end mark, at most 70 characters. */
export function topicOf(title) {
  const t = String(title || '').replace(/\s+/g, ' ').trim().replace(/[.?!:;]+$/, '');
  return t.length > 70 ? `${t.slice(0, 69).trimEnd()}…` : t;
}

/**
 * Tip 1, by what happened: [first line, second line?].
 *   imported   a file was read and memories were saved (topic = its first title, repo = where it is pinned)
 *   existing   memory was already there
 *   else       nothing to ask about yet: point at the next step
 */
export function firstTip({ imported = null, existing = false, picked = [] } = {}) {
  if (imported && imported.topic) {
    return [imported.repo ? `Open your agent in ${imported.repo} and ask:` : 'Open your agent and ask:', `"What did we decide about: ${topicOf(imported.topic)}?"`];
  }
  if (existing) return ['Open your agent and ask:', '"What was I working on last?"'];
  if (picked.includes('claude')) return ['In Claude Code, inside a repo, run /constella:init. It reads the repo\'s docs and saves the decisions.'];
  return ['Bring in a file later:', `${COMMAND} import <file>`];
}

/**
 * `--file <path[,path...]>` in plain mode, and `constella import <file> [file...]` without a screen:
 * check, send, follow, and return { lines, ok, outcome, name }.
 */
export async function importPlain({ found, flags, file, cwd, env }) {
  const checked = checkFiles(file, cwd, env);
  if (!checked.ok) return { ok: false, lines: [`${'FAIL'.padEnd(5)} ${'import'.padEnd(8)} ${checked.error}`] };
  const lines = [];
  let ok = true;
  let lastOutcome = null;
  let lastName = '';
  for (const one of checked.files) {
    const place = await placeOf(one.file);
    const outcome = await importFile({ base: found.base, key: found.key, client: flags.client || 'agents', checked: one, place });
    const oneLines = plainImportLines(outcome, one.name);
    lines.push(...oneLines);
    if (oneLines[0].startsWith('FAIL')) ok = false;
    lastOutcome = outcome;
    lastName = one.name;
  }
  return { ok, lines, outcome: lastOutcome, name: lastName };
}

// Folders an app opened from the Dock (no shell) still looks in. Homebrew's are here because the apps add them.
const SYSTEM_BIN = new Set(['/usr/bin', '/bin', '/usr/sbin', '/sbin', '/usr/local/bin', '/opt/homebrew/bin']);

/**
 * A note for when `node` comes from a folder only a shell knows (nvm, Volta, ~/.hermes/node): an AI app opened
 * from the Dock may not find it, and then the hooks stay quiet. '' when node is in a usual place (or on Windows).
 */
export function nodePathNote(env = process.env) {
  if (process.platform === 'win32') return '';
  const dirs = String(env.PATH || '').split(path.delimiter).filter(Boolean);
  const dir = dirs.find((d) => {
    try {
      return fs.statSync(path.join(d, 'node')).isFile();
    } catch {
      return false;
    }
  });
  if (!dir || SYSTEM_BIN.has(dir.replace(/\/+$/, ''))) return '';
  const home = os.homedir();
  const shown = home && dir.startsWith(`${home}${path.sep}`) ? `~${dir.slice(home.length)}` : dir;
  return `from ${shown}; apps opened from ${process.platform === 'darwin' ? 'the Dock' : 'a desktop menu'} may not find it`;
}

/** True when the guided flow can run here: a keyboard and a screen, Node 20.12+, not CI, not --plain. */
export function canGuide({ env = process.env, flags = {}, input = process.stdin, output = process.stdout } = {}) {
  if (flags.plain || env.CI || env.TERM === 'dumb') return false;
  if (!input || !output || !input.isTTY || !output.isTTY) return false;
  const [major, minor] = process.versions.node.split('.').map(Number);
  return major > 20 || (major === 20 && minor >= 12);
}

/**
 * Run setup and print the report. Returns the exit code.
 * flags: --wait <seconds>, --no-open, --email <address>, --only claude,codex,cursor, --join <invite>,
 *        --file <path>, --plain
 */
export async function runSetup({ env = process.env, flags = {}, cliPath, out = (text) => process.stdout.write(text), input = process.stdin, output = process.stdout, cwd = process.cwd() } = {}) {
  const major = Number(process.versions.node.split('.')[0]);
  if (major < 18) {
    out(`FAIL  node     v${process.versions.node} is too old; Node 18 or newer is needed\n`);
    return 1;
  }
  if (canGuide({ env, flags, input, output })) {
    const { runGuidedSetup } = await import('./guided.mjs');
    return runGuidedSetup({ env, flags, cliPath, input, output, cwd });
  }

  const lines = [];
  const todos = [];
  const say = (state, name, text) => lines.push(`${state.padEnd(5)} ${name.padEnd(8)} ${text}`);
  const waitMs = waitMsFrom(flags, 100);

  const found = await findKey({ env, cliPath, flags, waitMs });
  if (found.waiting) {
    out(
      [
        'wait  sign-in  Waiting for you to sign in to Constella in your browser.',
        '',
        found.url ? `If no browser tab opened, open this link:\n${found.url}\n` : '',
        'Sign in, press Allow, then run this same command again. Nothing is set up yet.',
        '',
      ].join('\n'),
    );
    return 3;
  }
  if (found.error) {
    out(`FAIL  sign-in  ${found.error}\n`);
    return 1;
  }
  say('ok', 'sign-in', `${found.email ? `signed in as ${found.email}` : 'signed in'}, using ${found.how}`);

  // Optional 1-command team join: `constella setup --join <invite-token-or-url>`.
  if (typeof flags.join === 'string' && flags.join.trim()) {
    const joined = await joinTeam({ env, found, flags });
    say(joined.ok ? 'ok' : 'FAIL', 'team', joined.text);
  }

  const only = onlyFrom(flags);
  const picked = [];
  for (const [name, step] of toolSteps({ env, found })) {
    if (only && !only.has(name)) continue;
    const result = await step();
    say(result.state, name, result.text);
    if (result.state === 'ok') picked.push(name);
    if (result.todo) todos.push(result.todo);
  }
  const installed = picked.length;
  if (hasSuperagent(env) && installed) {
    const cm = await setUpCodeMapMcp({ env, only });
    if (cm.state !== 'skip') say(cm.state, 'code-map', cm.text);
  }
  if (!installed && !lines.some((l) => l.startsWith('FAIL'))) {
    say('FAIL', 'tools', 'no AI tool was found here (looked for Claude Code, Codex, Cursor and OpenCode). Your key is saved, so memory works once you install one and run this again.');
  }

  // `--file <path>`: bring one file in (the plain twin of the guided "Which file?" step).
  let imported = null;
  if (typeof flags.file === 'string' && flags.file.trim()) {
    const done = await importPlain({ found, flags, file: flags.file, cwd, env });
    lines.push(...done.lines);
    const job = done.outcome && done.outcome.state === 'done' ? done.outcome.job : null;
    if (job && firstTopic(job)) imported = { topic: firstTopic(job), repo: job.pinned_to || '' };
  }

  const report = [...lines, ''];
  if (todos.length) {
    report.push('Only you can do this:');
    todos.forEach((todo, i) => report.push(`  ${i + 1}. ${todo}`));
    report.push('');
  }
  if (installed) {
    let existing = false;
    if (!imported) {
      const repo = await detectRepo(cwd, 2000).then((r) => (r.top ? r.repo : ''), () => '');
      existing = (await whatIsThere({ found, repo, client: flags.client || 'agents' })).memories > 0;
    }
    const [first, second] = firstTip({ imported, existing, picked });
    report.push(`Then start a new session in each tool. ${first}`);
    if (second) report.push(`  ${second}`);
    report.push('');
    report.push('View memories & connect GitHub, Notion, Slack, Gmail, Drive or Calendar:');
    report.push(`  Desktop app: ${DESKTOP_APP_URL}`);
    report.push(`  Web app:     ${WEB_APP_URL}`);
    report.push(found.email ? `  Sign in with the same email (${found.email}).` : '  Sign in with the same email you used above.');
    report.push('');
    report.push('Integrating Constella into your own app, code, agents, or API (separate from coding-agent memory):');
    report.push('  Docs:        https://www.constella.app/dev/docs');
    report.push('');
  }
  out(report.join('\n'));
  return lines.some((l) => l.startsWith('FAIL')) ? 1 : 0;
}

/**
 * `constella import <file>`: bring one file in, outside setup. Needs a key already here.
 * Returns the exit code: 0 done, 1 it failed, 2 no key or no file given.
 */
export async function runImport({ env = process.env, flags = {}, file = '', out = (text) => process.stdout.write(text), input = process.stdin, output = process.stdout, cwd = process.cwd() } = {}) {
  const hasFile = Array.isArray(file) ? file.some((f) => String(f || '').trim()) : Boolean(String(file || '').trim());
  if (!hasFile) {
    out(`FAIL  import   give one or more files: ${COMMAND} import <file>\n`);
    return 2;
  }
  const found = await findSavedKey({ env });
  if (!found) {
    out(`FAIL  import   no key found here; run "${COMMAND} setup" first\n`);
    return 2;
  }
  if (found.error) {
    out(`FAIL  import   ${found.error}\n`);
    return 1;
  }
  if (canGuide({ env, flags, input, output })) {
    const { runGuidedImport } = await import('./guided.mjs');
    return runGuidedImport({ env, flags, found, file, input, output, cwd });
  }
  const available = await importAvailable({ base: found.base, key: found.key, client: flags.client || 'agents' });
  if (available === false) {
    out('FAIL  import   This Constella server cannot read files yet.\n');
    return 1;
  }
  const done = await importPlain({ found, flags, file, cwd, env });
  out(`${done.lines.join('\n')}\n`);
  return done.ok ? 0 : 1;
}

/** `constella logout`: forget the key saved on this computer. The tools' own settings are left as they are. */
export function runLogout({ env = process.env, out = (text) => process.stdout.write(text) } = {}) {
  clearSignIn(env);
  const removed = removeCredentials(env);
  out(removed ? 'The key saved on this computer was removed. Codex and Cursor keep their own copy in their settings until you run setup again or remove it there.\n' : 'No saved key was found.\n');
  return 0;
}
