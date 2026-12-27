// The guided `constella setup` (the screens a person sees at a keyboard) and `constella import`, drawn into a
// fake terminal against a fake Constella. Also plain mode's new tip lines and its `--file` twin.
// No real network, key, browser or AI tool.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

import { CLI, FAKE_KEY, fakeApiEnv, makeRepo, removeDir, run, tempDir } from './helpers.mjs';
import { KEYS, fakeServer, fakeTerminal, job, sandbox } from './screen.mjs';
import { COMMAND, VERSION } from '../scripts/lib/api.mjs';
import { readCredentials, writeCredentials } from '../scripts/lib/credentials.mjs';
import { checkFile, checkFiles, describeOutcome, importFile, kindsText, placeOf, plainImportLines, splitFilePaths, suggestFile } from '../scripts/lib/import.mjs';
import { canGuide, firstTip, nodePathNote, runImport, runSetup } from '../scripts/lib/setup.mjs';
import { banner, bar, paint, stepLine, stripAnsi, tipsBox, width } from '../scripts/lib/tui.mjs';

const TITLES = ['Table changes are Alembic migrations, never startup code', 'A product never imports another product', 'Deploy from the Mac script, not the Actions button', 'Four', 'Five'];
const DONE = job({
  status: 'done',
  step: 'done',
  parts_read: 2,
  complete: true,
  library_status: 'indexed',
  counts: { found: 12, saved: 12, new: 12, updated: 0, kept: 0, removed: 0, skipped: 0 },
  kinds: { rule: 7, decision: 4, lesson: 1, fact: 0 },
  titles: TITLES,
});
const QUEUED = () => ({ status: 202, body: { job_id: 'job_1', status: 'queued', file_name: 'CLAUDE.md', parts_total: 2 } });

/** One guided run: a sandbox, a repo with a CLAUDE.md, a saved key, a fake terminal. */
async function stage({ server = {}, tools = ['claude', 'codex'], cursor = true, signedIn = true, flags = {}, columns = 100, file = '# Rules\n- one\n- two\n', inRepo = true } = {}) {
  const api = await fakeServer(server);
  const box = sandbox({ tools, cursor });
  const repo = inRepo ? makeRepo({ remote: 'git@github.com:acme/api.git', name: 'api' }) : { dir: tempDir(), parent: '' };
  if (file) fs.writeFileSync(path.join(repo.dir, 'CLAUDE.md'), file);
  const env = box.env({ CONSTELLA_API_URL: api.url });
  if (signedIn) writeCredentials({ api_key: FAKE_KEY, api_url: api.url, email: 'mia@example.com' }, env);
  const term = fakeTerminal({ columns });
  const done = runSetup({ env, flags, cliPath: CLI, input: term.input, output: term.output, cwd: repo.dir });
  const close = async () => {
    try {
      const { pid } = JSON.parse(fs.readFileSync(path.join(box.home, 'signin.json'), 'utf8'));
      if (pid) process.kill(pid);
    } catch {
      /* no sign-in helper left */
    }
    await api.close();
    removeDir(box.dir);
    removeDir(repo.parent || repo.dir);
  };
  return { api, box, repo, env, term, done, close };
}

/** The screen from the line that has `from` to the end, with the "in 1.2s" time made steady. */
function tail(screen, from) {
  const lines = screen.split('\n');
  const at = lines.findIndex((line) => line.includes(from));
  return lines.slice(at).join('\n').replace(/ in \d+\.\ds$/m, ' in 0.0s');
}

describe('the pieces the screens are made of', () => {
  test('the banner is the big name at 80 columns and one line under that; no color codes with colors off', () => {
    const big = banner({ columns: 80, version: '0.3.0' });
    assert.equal(big.length, 9);
    assert.ok(big.every((line) => width(line) <= 80));
    assert.match(big[7], /^ {3}✦───·───✦ {3}One memory for all your coding agents\. +v0\.3\.0$/);
    assert.deepEqual(banner({ columns: 79, version: '0.3.0' }), ['', '✦ Constella  One memory for all your coding agents.  v0.3.0', '']);
    assert.ok(!big.join('').includes('\u001b'));
    const colored = banner({ columns: 80, version: '0.3.0', c: paint(true) });
    assert.ok(colored.join('').includes('\u001b['));
    assert.deepEqual(colored.map(stripAnsi), big);
  });

  test('the progress bar, a step line and the tips box', () => {
    assert.equal(bar(1, 2), '▓▓▓▓▓░░░░░');
    assert.equal(bar(24, 84), '▓▓▓░░░░░░░');
    assert.equal(bar(0, 0), '░░░░░░░░░░');
    assert.equal(stepLine({ state: 'spin', frame: 1, text: 'Reading it' }), '│  ◐ Reading it');
    assert.equal(stepLine({ state: 'done', text: 'Read it' }), '│  ◆ Read it');
    const box = tipsBox('Tips for getting started', [['Ask:', '"What was I working on last?"'], 'Say "remember this" when you decide something new.'], { columns: 60 });
    assert.deepEqual(box, [
      '╭ Tips for getting started ────────────────────────────────╮',
      '│ 1. Ask:                                                  │',
      '│    "What was I working on last?"                         │',
      '│ 2. Say "remember this" when you decide something new.    │',
      '╰──────────────────────────────────────────────────────────╯',
    ]);
    // A narrow window: every line still fits.
    assert.ok(tipsBox('Tips', ['Before you stop, say "save a handoff". Your next tool picks up where you left off.'], { columns: 40 }).every((line) => width(line) <= 40));
  });

  test('guided mode needs a keyboard, a screen and Node 20.12; CI and --plain turn it off', () => {
    const tty = { isTTY: true };
    assert.equal(canGuide({ env: {}, flags: {}, input: tty, output: tty }), true);
    assert.equal(canGuide({ env: {}, flags: {}, input: {}, output: tty }), false);
    assert.equal(canGuide({ env: {}, flags: {}, input: tty, output: {} }), false);
    assert.equal(canGuide({ env: { CI: '1' }, flags: {}, input: tty, output: tty }), false);
    assert.equal(canGuide({ env: { TERM: 'dumb' }, flags: {}, input: tty, output: tty }), false);
    assert.equal(canGuide({ env: {}, flags: { plain: true }, input: tty, output: tty }), false);
  });

  test('tip 1 changes with what happened, and never asks about a "memory block"', () => {
    assert.deepEqual(firstTip({ imported: { topic: 'Deploy from the Mac script.', repo: 'acme/api' } }), ['Open your agent in acme/api and ask:', '"What did we decide about: Deploy from the Mac script?"']);
    assert.deepEqual(firstTip({ imported: { topic: 'Deploy', repo: '' } }), ['Open your agent and ask:', '"What did we decide about: Deploy?"']);
    assert.deepEqual(firstTip({ existing: true, picked: ['claude'] }), ['Open your agent and ask:', '"What was I working on last?"']);
    assert.match(firstTip({ picked: ['claude', 'codex'] })[0], /^In Claude Code, inside a repo, run \/constella:init\./);
    assert.deepEqual(firstTip({ picked: ['codex'] }), ['Bring in a file later:', `${COMMAND} import <file>`]);
    for (const tip of [firstTip({}), firstTip({ existing: true }), firstTip({ picked: ['claude'] })]) assert.ok(!/memory block/i.test(tip.join(' ')));
  });

  test('the node note: only when node comes from a folder a Dock app may not look in', () => {
    const dir = tempDir();
    try {
      fs.writeFileSync(path.join(dir, 'node'), '#!/bin/sh\n', { mode: 0o755 });
      assert.match(nodePathNote({ PATH: `${dir}:/usr/bin` }), /^from .*; apps opened from (the Dock|a desktop menu) may not find it$/);
      assert.equal(nodePathNote({ PATH: '/no/such/folder' }), '');
    } finally {
      removeDir(dir);
    }
  });
});

describe('picking and checking the file', () => {
  test('offers CLAUDE.md, then AGENTS.md, then a decisions file under docs/', () => {
    const dir = tempDir();
    try {
      assert.equal(suggestFile(dir), '');
      fs.mkdirSync(path.join(dir, 'docs'));
      fs.writeFileSync(path.join(dir, 'docs', 'notes.md'), 'x');
      assert.equal(suggestFile(dir), '');
      fs.writeFileSync(path.join(dir, 'docs', 'Decisions-2026.md'), 'x');
      assert.equal(suggestFile(dir), './docs/Decisions-2026.md');
      fs.writeFileSync(path.join(dir, 'AGENTS.md'), 'x');
      assert.equal(suggestFile(dir), './AGENTS.md');
      fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'x');
      assert.equal(suggestFile(dir), './CLAUDE.md');
      // From a sub-folder of the repo, the file at the top is offered by its full path.
      assert.equal(suggestFile(path.join(dir, 'docs'), dir), path.join(dir, 'CLAUDE.md'));
    } finally {
      removeDir(dir);
    }
  });

  test('refuses secrets, folders, other kinds of file, empty and too-big files; nothing is sent', () => {
    const dir = tempDir();
    try {
      const write = (name, text) => fs.writeFileSync(path.join(dir, name), text);
      write('.env', 'KEY=1');
      write('prod.env', 'KEY=1');
      write('server.pem', 'x');
      write('credentials.json', '{}');
      write('notes.md', '# Notes\nWe deploy on Fridays.\n');
      write('key.md', 'here\n-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n');
      write('photo.png', 'x');
      write('empty.txt', '  \n');
      write('big.txt', 'a'.repeat(5 * 1024 * 1024 + 1));
      for (const name of ['.env', 'prod.env', 'server.pem', 'credentials.json']) assert.match(checkFile(name, dir).error, /looks like it holds secrets/);
      assert.match(checkFile('key.md', dir).error, /has a private key in it/);
      assert.match(checkFile('photo.png', dir).error, /Use a \.md, \.mdx or \.txt file/);
      assert.match(checkFile('empty.txt', dir).error, /is empty/);
      assert.match(checkFile('big.txt', dir).error, /over 5 MB/);
      assert.match(checkFile('.', dir).error, /is a folder/);
      assert.match(checkFile('nope.md', dir).error, /^No file at /);
      assert.match(checkFile('', dir).error, /Type the path/);
      const ok = checkFile('./notes.md', dir);
      assert.deepEqual({ ok: ok.ok, name: ok.name, lines: ok.lines, file: ok.file }, { ok: true, name: 'notes.md', lines: 2, file: path.join(dir, 'notes.md') });
      assert.equal(checkFile('~/notes.md', '/', { HOME: dir }).ok, true);
    } finally {
      removeDir(dir);
    }
  });

  test('checkFiles handles comma-separated paths, deduplicates, and refuses if any file is a secret', () => {
    const dir = tempDir();
    try {
      fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '# Rules\n- one\n');
      fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# Agents\n- two\n');
      fs.writeFileSync(path.join(dir, '.env'), 'SECRET=1\n');
      assert.deepEqual(splitFilePaths('./CLAUDE.md, ./AGENTS.md, '), ['./CLAUDE.md', './AGENTS.md']);
      assert.deepEqual(splitFilePaths('"a,b.md", c.txt'), ['"a,b.md"', 'c.txt']);
      const both = checkFiles('./CLAUDE.md, ./AGENTS.md, ./CLAUDE.md', dir);
      assert.equal(both.ok, true);
      assert.deepEqual(both.files.map((f) => f.name), ['CLAUDE.md', 'AGENTS.md']);
      const bad = checkFiles('./CLAUDE.md, .env', dir);
      assert.equal(bad.ok, false);
      assert.match(bad.error, /looks like it holds secrets/);
      assert.equal(checkFiles(' , ', dir).ok, false);
    } finally {
      removeDir(dir);
    }
  });

  test('a file in a repo is placed by repo and path; outside a repo by its full path', async () => {
    const repo = makeRepo({ remote: 'git@github.com:Acme/API.git', name: 'api' });
    const loose = tempDir();
    try {
      fs.mkdirSync(path.join(repo.dir, 'docs'));
      fs.writeFileSync(path.join(repo.dir, 'docs', 'decisions.md'), 'x');
      assert.deepEqual(await placeOf(path.join(repo.dir, 'docs', 'decisions.md')), { repo: 'acme/api', path: 'docs/decisions.md' });
      fs.writeFileSync(path.join(loose, 'notes.md'), 'x');
      assert.deepEqual(await placeOf(path.join(loose, 'notes.md')), { repo: null, path: path.join(loose, 'notes.md') });
    } finally {
      removeDir(repo.parent);
      removeDir(loose);
    }
  });
});

describe('the words for each import outcome', () => {
  const lines = (over) => describeOutcome({ state: 'done', job: { ...DONE, ...over } }, 'CLAUDE.md').lines;

  test('a first import', () => {
    assert.deepEqual(lines({}), ['Created 12 memories from 1 file', '7 rules · 4 decisions · 1 lesson, pinned to acme/api']);
    assert.equal(kindsText({ rule: 1, decision: 0, lesson: 2, fact: 1 }), '1 rule · 2 lessons · 1 fact');
  });

  test('a file outside a git repo says where its memories apply', () => {
    assert.deepEqual(lines({ pinned_to: null }), [
      'Created 12 memories from 1 file',
      '7 rules · 4 decisions · 1 lesson, not in a git repo, so these apply everywhere',
      'Rules load in every session. Decisions come back when your agent asks about them.',
    ]);
  });

  test('nothing worth keeping: no "Created 0" line', () => {
    const facts = describeOutcome({ state: 'done', job: { ...DONE, counts: { ...DONE.counts, found: 0, saved: 0, new: 0 }, kinds: {}, titles: [] } }, 'README.md');
    assert.deepEqual(facts.lines, ['README.md is in your Library. Nothing in it to save as memories.']);
    assert.equal(facts.memoryRow, 'README.md is in your Library (no rules found)');
    assert.ok(!facts.lines.join(' ').includes('Created 0'));
  });

  test('a changed file, one an agent changed, the daily limit, a full memory, a failed Library copy', () => {
    assert.deepEqual(lines({ counts: { found: 12, saved: 12, new: 2, updated: 10, kept: 0, removed: 1, skipped: 0 } }).slice(2), ['+ 2 new · 1 removed (no longer in the file)']);
    assert.deepEqual(lines({ counts: { found: 12, saved: 11, new: 0, updated: 11, kept: 1, removed: 0, skipped: 0 } }).slice(2), ['1 kept as your agent changed it']);
    assert.equal(lines({ stopped: 'daily_cap', complete: false, parts_read: 60, parts_total: 84 }).at(-1), 'Read 60 of 84 parts today (daily reading limit). Run it again tomorrow for the rest.');
    const full = lines({ stopped: 'memory_full', upgrade_url: 'https://the.constella.app/upgrade', counts: { found: 12, saved: 7, new: 7, updated: 0, kept: 0, removed: 0, skipped: 0 }, kinds: { rule: 7 } });
    assert.equal(full.at(-1), 'Saved 7 of 12. Your memory is full: https://the.constella.app/upgrade');
    assert.equal(lines({ library_status: 'failed' }).at(-1), 'The Library copy failed. Your memories are saved. Run the same command again to retry it.');
    assert.equal(lines({ library_status: 'indexing' }).at(-1), 'Sent to your Library — it shows up in a minute.');
  });

  test('up to date, and a refusal, as plain lines', () => {
    assert.deepEqual(plainImportLines({ state: 'up_to_date', data: { memories: 12, library_status: 'indexed' } }, 'CLAUDE.md'), ['ok    import   Already up to date — 12 memories from CLAUDE.md']);
    assert.deepEqual(plainImportLines({ state: 'refused', message: 'Your last copy is still being saved. Try again in a minute.' }, 'CLAUDE.md'), [
      'FAIL  import   Your last copy is still being saved. Try again in a minute.',
    ]);
  });
});

describe('sending a file and following its job', () => {
  const checked = { name: 'CLAUDE.md', text: '# Rules\n', lines: 1, file: '/x/CLAUDE.md' };
  const place = { repo: 'acme/api', path: 'CLAUDE.md' };

  test('sends name, text, repo and path, then asks until the job is done', async () => {
    const api = await fakeServer({ importer: QUEUED, jobs: [job(), job({ parts_read: 1 }), DONE] });
    try {
      const seen = [];
      const out = await importFile({ base: api.url, key: FAKE_KEY, checked, place, everyMs: 10, onProgress: (j) => seen.push(j.parts_read) });
      assert.equal(out.state, 'done');
      assert.deepEqual(seen, [0, 1, 2]);
      const post = api.calls.find((c) => c.method === 'POST');
      assert.deepEqual(post.body, { file_name: 'CLAUDE.md', text: '# Rules\n', repo: 'acme/api', path: 'CLAUDE.md' });
      assert.equal(api.calls.filter((c) => c.path === '/platform/v1/me/import/job_1').length, 3);
    } finally {
      await api.close();
    }
  });

  test('"already running" follows that job; "up to date" needs no job; a refusal is plain words', async () => {
    const running = await fakeServer({ importer: () => ({ status: 409, body: { detail: { code: 'already_running', message: 'running', job_id: 'job_1' } } }), jobs: [DONE] });
    const same = await fakeServer({ importer: () => ({ status: 200, body: { status: 'up_to_date', file_name: 'CLAUDE.md', memories: 12, library_status: 'indexed' } }) });
    const busy = await fakeServer({ importer: () => ({ status: 409, body: { detail: { code: 'still_saving', message: 'Your last copy is still being saved. Try again in a minute.' } } }) });
    const limit = await fakeServer({ importer: () => ({ status: 429, body: { detail: { code: 'daily_limit' } } }) });
    const old = await fakeServer({});
    try {
      assert.equal((await importFile({ base: running.url, key: FAKE_KEY, checked, place, everyMs: 10 })).state, 'done');
      assert.deepEqual(await importFile({ base: same.url, key: FAKE_KEY, checked, place }), { state: 'up_to_date', data: { status: 'up_to_date', file_name: 'CLAUDE.md', memories: 12, library_status: 'indexed' } });
      assert.deepEqual(await importFile({ base: busy.url, key: FAKE_KEY, checked, place }), { state: 'refused', code: 'still_saving', message: 'Your last copy is still being saved. Try again in a minute.' });
      assert.match((await importFile({ base: limit.url, key: FAKE_KEY, checked, place })).message, /5 files today/);
      assert.match((await importFile({ base: old.url, key: FAKE_KEY, checked, place })).message, /cannot read files yet/);
    } finally {
      await Promise.all([running.close(), same.close(), busy.close(), limit.close(), old.close()]);
    }
  });

  test('a failed job says why; a job that stops moving is given up on', async () => {
    const failed = await fakeServer({ importer: QUEUED, jobs: [job({ status: 'failed', error: 'The read stopped. Try again.' })] });
    const stuck = await fakeServer({ importer: QUEUED, jobs: [job({ parts_read: 1 })] });
    try {
      assert.deepEqual((await importFile({ base: failed.url, key: FAKE_KEY, checked, place, everyMs: 10 })).message, 'The read stopped. Try again.');
      const gaveUp = await importFile({ base: stuck.url, key: FAKE_KEY, checked, place, everyMs: 20, quietMs: 200 });
      assert.equal(gaveUp.state, 'failed');
      assert.match(gaveUp.message, /No progress for a minute/);
      assert.ok(stuck.calls.filter((c) => c.method === 'GET').length > 3); // it kept asking while it waited
    } finally {
      await Promise.all([failed.close(), stuck.close()]);
    }
  });
});

describe('guided setup, screen by screen', () => {
  test('the whole flow: agents, signed in, connecting, the file, the read, ready + tips', async () => {
    const s = await stage({ server: { importer: QUEUED, jobs: [job(), job({ parts_read: 1, library_status: 'indexed' }), DONE] } });
    try {
      // Screens 1 and 2.
      const two = await s.term.waitFor('Enter: confirm');
      assert.ok(two.includes(`One memory for all your coding agents.                 v${VERSION}`));
      assert.equal(
        tail(two, 'Setup memory for'),
        [
          '◆  Setup memory for your coding agents',
          '│  ▸ ◼ Claude Code (found)',
          '│    ◼ Codex (found)',
          '│    ◼ Cursor (found)',
          '│    ◻ OpenCode  (not found on this computer)',
          '│  ↑/↓ to navigate • Space: select • Enter: confirm',
          '└',
        ].join('\n'),
      );
      s.term.press(KEYS.enter);

      // Screens 3, 4 and 5b.
      const five = await s.term.waitFor('Start with existing');
      assert.equal(
        tail(five, 'Signed in as'),
        [
          '◇  Signed in as mia@example.com',
          'Connecting your agents  ▓▓▓▓▓▓▓▓▓▓ 3/3',
          '  1. ✓ Claude Code   plugin installed · updates itself',
          '  2. ✓ Codex         plugin installed · one step left for you (below)',
          '  3. ✓ Cursor        memory tools added',
          '│',
          '◆  Start with existing',
          '│  ○ Load files (.md, .mdx, .txt)',
          '│  ● Skip (recommended)',
          '│  ↑/↓ to navigate • Enter: confirm',
          '└',
        ].join('\n'),
      );
      // Skip is pre-selected as recommended; Up selects Load files.
      s.term.press(KEYS.up);
      s.term.press(KEYS.enter);
      const file = await s.term.waitFor('./CLAUDE.md');
      assert.equal(
        tail(file, 'Which files?'),
        [
          '◆  Which files? (separate with commas)',
          '│  Files go to your Constella Library, then are read into memories your',
          '│  coding agents can recall.',
          '│  Enter: confirm • Esc: go back',
          '│  ./CLAUDE.md█',
          '└',
        ].join('\n'),
      );
      s.term.press(KEYS.enter);

      // Screens 6 and 7.
      assert.equal(await s.done, 0);
      assert.equal(
        tail(s.term.screen(), 'Reading CLAUDE.md'),
        [
          '┌  Reading CLAUDE.md',
          '│',
          '│  ◆ Saved to your Library — 412 lines',
          '│  ◆ Read it — 2 of 2 parts',
          '│  ◆ Saved what it found — 12 of 12',
          '│',
          '◆  Created 12 memories from 1 file',
          '│    7 rules · 4 decisions · 1 lesson, pinned to acme/api',
          '│    · Table changes are Alembic migrations, never startup code',
          '│    · A product never imports another product',
          '│    · Deploy from the Mac script, not the Actions button',
          '│    + 9 more',
          '│',
          '●  1 file, 12 memories in 0.0s',
          '└  Done',
          '',
          '┌  Constella is ready',
          '│',
          '◆  Signed in     mia@example.com',
          '◆  Agents        Claude Code · Codex · Cursor',
          '◆  Memory        12 memories from CLAUDE.md',
          '└',
          '',
          '╭ Tips ────────────────────────────────────────────────────────────╮',
          '│ 1. Say "remember this" to log something new, or "forget this" to │',
          '│    remove.                                                       │',
          '│ 2. /memory to view saved memories                                │',
          '│ 3. Configure memory for other apps? Go to the.constella.app      │',
          '╰──────────────────────────────────────────────────────────────────╯',
          ' ※ Only you can do this: Codex: start Codex, type /hooks, and trust the Constella hooks. In the Codex app: Settings > Hooks. Until then memory does not load by itself.',
        ].join('\n'),
      );
      // What was sent: the file, pinned to the whole repo. The key never reached the screen.
      assert.deepEqual(s.api.calls.find((c) => c.method === 'POST' && c.path === '/platform/v1/me/import' && c.body.text).body, { file_name: 'CLAUDE.md', text: '# Rules\n- one\n- two\n', repo: 'acme/api', path: 'CLAUDE.md' });
      assert.ok(!s.term.raw().includes(FAKE_KEY));
      assert.ok(!/memory block|your memory is empty/i.test(s.term.screen()));
      assert.ok(s.box.calls().includes('claude plugin install constella@constella'));
    } finally {
      await s.close();
    }
  });

  test('the read counts up while it runs', async () => {
    // The job stays on "1 of 2 parts" until the test has seen it.
    const answers = [job({ parts_read: 1, library_status: 'indexed' })];
    const s = await stage({ server: { importer: QUEUED, jobs: answers }, flags: { only: 'cursor', file: './CLAUDE.md' } });
    try {
      const running = await s.term.waitFor('1 of 2 parts');
      assert.match(running, /^│ {2}◆ Saved to your Library — 412 lines$/m);
      assert.match(running, /^│ {2}[◒◐◓◑] Reading it ▓▓▓▓▓░░░░░ 1 of 2 parts$/m);
      answers.push(job({ parts_read: 2, step: 'saving', library_status: 'indexed', counts: { found: 12, saved: 7, new: 7, updated: 0, kept: 0, removed: 0, skipped: 0 } }));
      assert.match(await s.term.waitFor('Saving 7 of 12'), /^│ {2}[◒◐◓◑] Saving 7 of 12$/m);
      answers.push(DONE);
      assert.equal(await s.done, 0);
    } finally {
      await s.close();
    }
  });

  test('--only skips the agents question; --file skips the file question; --join adds a Team line', async () => {
    const s = await stage({ server: { importer: QUEUED, jobs: [DONE] }, flags: { only: 'cursor', file: './CLAUDE.md', join: 'inv_abc' } });
    try {
      assert.equal(await s.done, 0);
      const screen = s.term.screen();
      assert.ok(!screen.includes('Setup memory for'));
      assert.ok(!screen.includes('Which files?') && !screen.includes('Start with existing'));
      assert.match(screen, /^Connecting your agents {2}▓▓▓▓▓▓▓▓▓▓ 2\/2$/m);
      assert.match(screen, /^ {2}1\. ✓ Cursor {3}memory tools added$/m);
      assert.match(screen, /^ {2}2\. ✓ Team {5}joined Acme$/m);
      assert.match(screen, /^◆ {2}Agents {8}Cursor$/m);
      assert.match(screen, /^◆ {2}Team {10}Acme$/m);
      assert.deepEqual(s.box.calls(), []); // claude and codex were never run
      assert.deepEqual(s.api.calls.find((c) => c.path === '/platform/v1/me/teams/invites/accept').body, { invite: 'inv_abc' });
    } finally {
      await s.close();
    }
  });

  test('no agent found: all four unticked, Enter only signs in, the key is kept', async () => {
    const s = await stage({ tools: [], cursor: false, server: {} });
    try {
      const two = await s.term.waitFor('Enter: confirm');
      assert.match(two, /None found on this computer\. Pick the ones you'll use, or press Enter to only sign in\./);
      assert.equal((two.match(/◻/g) || []).length, 4);
      s.term.press(KEYS.enter);
      assert.equal(await s.done, 0);
      const screen = s.term.screen();
      assert.match(screen, /^◇ {2}Signed in as mia@example\.com$/m);
      assert.ok(!screen.includes('Connecting your agents'));
      assert.match(screen, /^◆ {2}Agents {8}none yet/m);
      assert.equal(readCredentials(s.env).api_key, FAKE_KEY);
    } finally {
      await s.close();
    }
  });

  test('an agent can be unticked with Space', async () => {
    const s = await stage({ server: {} });
    try {
      await s.term.waitFor('Enter: confirm');
      s.term.press(KEYS.space); // the cursor starts on Claude Code
      await s.term.waitFor('▸ ◻ Claude Code (found)');
      s.term.press(KEYS.enter);
      assert.equal(await s.done, 0);
      assert.match(s.term.screen(), /^◆ {2}Agents {8}Codex · Cursor$/m);
      assert.ok(!s.box.calls().some((line) => line.startsWith('claude plugin')));
    } finally {
      await s.close();
    }
  });

  test('arrow keys move the active-row triangle and toggling keeps (found) intact', async () => {
    const s = await stage({ server: {} });
    try {
      await s.term.waitFor('Enter: confirm');
      // Deselect Claude Code (cursor 0), then move down to Codex (cursor 1):
      // the pointer moves to Codex and "(found)" stays on the deselected Claude Code row.
      s.term.press(KEYS.space);
      await s.term.waitFor('│  ▸ ◻ Claude Code (found)');
      s.term.press(KEYS.down);
      const onCodex = await s.term.waitFor('│  ▸ ◼ Codex (found)');
      assert.equal(
        tail(onCodex, 'Setup memory for'),
        [
          '◆  Setup memory for your coding agents',
          '│    ◻ Claude Code (found)',
          '│  ▸ ◼ Codex (found)',
          '│    ◼ Cursor (found)',
          '│    ◻ OpenCode  (not found on this computer)',
          '│  ↑/↓ to navigate • Space: select • Enter: confirm',
          '└',
        ].join('\n'),
      );
      // Deselect Codex too, move down to Cursor: both deselected rows keep "(found)".
      s.term.press(KEYS.space);
      await s.term.waitFor('│  ▸ ◻ Codex (found)');
      s.term.press(KEYS.down);
      const onCursor = await s.term.waitFor('│  ▸ ◼ Cursor (found)');
      assert.ok(onCursor.includes('│    ◻ Claude Code (found)'));
      assert.ok(onCursor.includes('│    ◻ Codex (found)'));
      // Move back up to Claude Code and re-select: "(found)" stays and checkbox flips back to ◼.
      s.term.press(KEYS.up);
      await s.term.waitFor('│  ▸ ◻ Codex (found)');
      s.term.press(KEYS.up);
      await s.term.waitFor('│  ▸ ◻ Claude Code (found)');
      s.term.press(KEYS.space);
      const reselected = await s.term.waitFor('│  ▸ ◼ Claude Code (found)');
      assert.ok(reselected.includes('│    ◻ Codex (found)'));
      assert.ok(reselected.includes('│    ◼ Cursor (found)'));
      // Pressing "a" toggles all selected/deselected; "(found)" never disappears on any detected agent.
      s.term.press('a'); // selects all 4
      await s.term.waitFor('│    ◼ OpenCode  (not found on this computer)');
      s.term.press('a'); // deselects all 4
      const noneSelected = await s.term.waitFor('│  ▸ ◻ Claude Code (found)');
      assert.ok(noneSelected.includes('│    ◻ Codex (found)'));
      assert.ok(noneSelected.includes('│    ◻ Cursor (found)'));
      assert.ok(noneSelected.includes('│    ◻ OpenCode  (not found on this computer)'));
      // Re-select Claude Code and Cursor so we also check the collapsed summary line.
      s.term.press(KEYS.space);
      await s.term.waitFor('│  ▸ ◼ Claude Code (found)');
      s.term.press(KEYS.down);
      await s.term.waitFor('│  ▸ ◻ Codex (found)');
      s.term.press(KEYS.down);
      await s.term.waitFor('│  ▸ ◻ Cursor (found)');
      s.term.press(KEYS.space);
      await s.term.waitFor('│  ▸ ◼ Cursor (found)');
      s.term.press(KEYS.enter);
      assert.equal(await s.done, 0);
      const finalScreen = s.term.screen();
      // Collapsed Screen 2 does not repeat the selected agents between the diamonds.
      assert.ok(!finalScreen.includes('Claude Code, Cursor'));
      assert.match(finalScreen, /^◇ {2}Setup memory for your coding agents\n│\n◇ {2}Signed in as mia@example\.com$/m);
      assert.match(finalScreen, /^◆ {2}Agents {8}Claude Code · Cursor$/m);
    } finally {
      await s.close();
    }
  });

  test('select agents under NO_COLOR still shows the triangle indicator with zero color codes', async () => {
    const api = await fakeServer({});
    const box = sandbox({ tools: ['claude'], cursor: true });
    const term = fakeTerminal();
    try {
      const env = box.env({ CONSTELLA_API_URL: api.url, NO_COLOR: '1' });
      writeCredentials({ api_key: FAKE_KEY, api_url: api.url, email: 'mia@example.com' }, env);
      const done = runSetup({ env, flags: {}, cliPath: CLI, input: term.input, output: term.output, cwd: box.dir });
      const two = await term.waitFor('Enter: confirm');
      assert.ok(two.includes('│  ▸ ◼ Claude Code (found)'));
      assert.ok(two.includes('│    ◼ Cursor (found)'));
      term.press(KEYS.down);
      const moved = await term.waitFor('│  ▸ ◻ Codex  (not found on this computer)');
      assert.ok(moved.includes('│    ◼ Claude Code (found)'));
      term.press(KEYS.enter);
      assert.equal(await done, 0);
      assert.ok(!/\u001b\[(3\d|9\d|38;5;\d+|2|1)m/.test(term.raw()));
    } finally {
      await api.close();
      removeDir(box.dir);
    }
  });

  test('Esc on select agents stops cleanly with exit 1', async () => {
    const s = await stage({ server: {} });
    try {
      await s.term.waitFor('Enter: confirm');
      s.term.press(KEYS.esc);
      assert.equal(await s.done, 1);
      assert.ok(s.term.screen().includes('Stopped. Nothing was changed.'));
      assert.ok(s.box.calls().every((line) => line.endsWith(' --version')));
    } finally {
      await s.close();
    }
  });

  test('memory already there: says so, asks "Load existing files too?" (No by default)', async () => {
    const sources = [
      { id: 'h1', tier: 'handoff', text: 'Goal: ship', saved_by: 'Codex', updated_at_ms: Date.now() - 2 * 3600 * 1000 },
      { id: 'd1', tier: 'repo', title: 'Table changes are Alembic migrations' },
    ];
    const s = await stage({ server: { sources, importer: QUEUED, jobs: [DONE] }, flags: { only: 'cursor' } });
    try {
      const five = await s.term.waitFor('Load existing files too?');
      assert.equal(tail(five, 'Your memory is already here').split('\n').slice(0, 3).join('\n'), ['◇  Your memory is already here', '│  Last handoff 2 h ago, from Codex', '│  Table changes are Alembic migrations'].join('\n'));
      s.term.press(KEYS.enter); // No
      assert.equal(await s.done, 0);
      const screen = s.term.screen();
      assert.match(screen, /^◆ {2}Memory {8}already here$/m);
      assert.match(screen, /\/memory to view saved memories/);
      assert.equal(s.api.calls.filter((c) => c.path === '/platform/v1/me/import' && c.body && c.body.text).length, 0);
      const recall = s.api.calls.find((c) => c.path === '/platform/v1/me/tools/memory_recall');
      assert.deepEqual(recall.body, { arguments: { mode: 'start', limit: 10, repo: 'acme/api' } });
      assert.deepEqual(s.api.calls.find((c) => c.path === '/platform/v1/me/tools/notes_recent').body, { arguments: { limit: 1 } });
    } finally {
      await s.close();
    }
  });

  test('Library notes but no coding memories: one line, then "Start with existing"; Enter picks Skip (recommended)', async () => {
    const s = await stage({ server: { notes: [{ id: 'n1', title: 'A note' }], importer: QUEUED, jobs: [DONE] }, flags: { only: 'cursor' } });
    try {
      const five = await s.term.waitFor('Start with existing');
      assert.match(five, /^◇ {2}Your Constella Library is connected\. No coding decisions saved yet\.$/m);
      s.term.press(KEYS.enter); // Skip (recommended) is default
      assert.equal(await s.done, 0);
      const screen = s.term.screen();
      assert.match(screen, /╭ Tips ─+╮/);
      assert.match(screen, /Configure memory for other apps\? Go to the\.constella\.app/);
      assert.ok(!screen.includes('Reading CLAUDE.md'));
      assert.ok(!/◆ {2}Memory/.test(screen));
    } finally {
      await s.close();
    }
  });

  test('Esc on "Start with existing" skips cleanly and shows Tips', async () => {
    const s = await stage({ tools: ['claude'], cursor: false, server: { importer: QUEUED, jobs: [DONE] } });
    try {
      await s.term.waitFor('Enter: confirm');
      s.term.press(KEYS.enter);
      await s.term.waitFor('Start with existing');
      s.term.press(KEYS.esc); // Esc on the question skips
      assert.equal(await s.done, 0);
      assert.match(s.term.screen(), /1\. Say "remember this" to log something new, or "forget this"/);
      assert.match(s.term.screen(), /2\. \/memory to view saved memories/);
    } finally {
      await s.close();
    }
  });

  test('an older server with no import route: the file question is never asked', async () => {
    const s = await stage({ server: {}, flags: { only: 'cursor' } });
    try {
      assert.equal(await s.done, 0);
      const screen = s.term.screen();
      assert.ok(!screen.includes('Start with existing') && !screen.includes('Which files?'));
      assert.ok(screen.includes('Constella is ready'));
    } finally {
      await s.close();
    }
  });

  test('the file box says what is wrong with a file, and Esc goes back to the question', async () => {
    const s = await stage({ server: { importer: QUEUED, jobs: [DONE] }, flags: { only: 'cursor' } });
    try {
      fs.writeFileSync(path.join(s.repo.dir, '.env'), 'KEY=1');
      await s.term.waitFor('Start with existing');
      s.term.press(KEYS.up);
      s.term.press(KEYS.enter);
      await s.term.waitFor('./CLAUDE.md█');
      s.term.press(`${KEYS.ctrlU}.env`);
      await s.term.waitFor('.env█');
      s.term.press(KEYS.enter);
      await s.term.waitFor('.env looks like it holds secrets, so it is not sent.');
      assert.equal(s.api.calls.filter((c) => c.path === '/platform/v1/me/import' && c.body && c.body.text).length, 0);
      s.term.press(KEYS.esc);
      await s.term.waitFor(/◆ {2}Start with existing[\s\S]*Enter: confirm\n└$/);
      s.term.press(KEYS.enter); // Skip (recommended)
      assert.equal(await s.done, 0);
    } finally {
      await s.close();
    }
  });

  test('multiple comma-separated files in "Which files?" imports each file and summarizes the total', async () => {
    const s = await stage({ server: { importer: QUEUED, jobs: [DONE] }, flags: { only: 'cursor' } });
    try {
      fs.writeFileSync(path.join(s.repo.dir, 'AGENTS.md'), '# Agents\n- keep tests green\n');
      await s.term.waitFor('Start with existing');
      s.term.press(KEYS.up);
      s.term.press(KEYS.enter);
      await s.term.waitFor('./CLAUDE.md█');
      s.term.press(', ./AGENTS.md');
      await s.term.waitFor('./CLAUDE.md, ./AGENTS.md█');
      s.term.press(KEYS.enter);
      assert.equal(await s.done, 0);
      const screen = s.term.screen();
      assert.ok(screen.includes('┌  Reading CLAUDE.md'));
      assert.ok(screen.includes('┌  Reading AGENTS.md'));
      assert.match(screen, /^◆ {2}Memory {8}24 memories from 2 files$/m);
      const posts = s.api.calls.filter((c) => c.method === 'POST' && c.path === '/platform/v1/me/import' && c.body && c.body.text);
      assert.deepEqual(posts.map((p) => p.body.file_name), ['CLAUDE.md', 'AGENTS.md']);
    } finally {
      await s.close();
    }
  });

  test('a file with nothing to keep: its own lines, no "Created 0"', async () => {
    const empty = job({ ...DONE, file_name: 'CLAUDE.md', counts: { found: 0, saved: 0, new: 0, updated: 0, kept: 0, removed: 0, skipped: 0 }, kinds: { rule: 0, decision: 0, lesson: 0, fact: 0 }, titles: [] });
    const s = await stage({ server: { importer: QUEUED, jobs: [empty] }, flags: { only: 'cursor', file: 'CLAUDE.md' } });
    try {
      assert.equal(await s.done, 0);
      const screen = s.term.screen();
      assert.match(screen, /^│ {2}◆ Read it — no rules or decisions found$/m);
      assert.match(screen, /^◇ {2}CLAUDE\.md is in your Library\. Nothing in it to save as memories\.$/m);
      assert.match(screen, /^◆ {2}Memory {8}CLAUDE\.md is in your Library \(no rules found\)$/m);
      assert.ok(!screen.includes('Created 0') && !screen.includes('Saved what it found'));
      assert.match(screen, /╭ Tips ─+╮/);
    } finally {
      await s.close();
    }
  });

  test('the same file again: "Already up to date", no read', async () => {
    const s = await stage({ server: { importer: () => ({ status: 200, body: { status: 'up_to_date', file_name: 'CLAUDE.md', memories: 12, library_status: 'indexed' } }) }, flags: { only: 'cursor', file: 'CLAUDE.md' } });
    try {
      assert.equal(await s.done, 0);
      const screen = s.term.screen();
      assert.match(screen, /^│ {2}◆ Already up to date — 12 memories from CLAUDE\.md$/m);
      assert.match(screen, /^◆ {2}Memory {8}12 memories from CLAUDE\.md$/m);
      assert.equal(s.api.calls.filter((c) => c.method === 'GET' && c.path.startsWith('/platform/v1/me/import/')).length, 0);
    } finally {
      await s.close();
    }
  });

  test('a big file cut by the daily limit, a full memory, and a failed Library copy each get their line', async () => {
    const cut = job({ ...DONE, complete: false, stopped: 'daily_cap', parts_read: 60, parts_total: 84 });
    const full = job({ ...DONE, stopped: 'memory_full', upgrade_url: 'https://the.constella.app/upgrade', library_status: 'failed', counts: { found: 12, saved: 7, new: 7, updated: 0, kept: 0, removed: 0, skipped: 0 }, kinds: { rule: 7, decision: 0, lesson: 0, fact: 0 } });
    const a = await stage({ server: { importer: QUEUED, jobs: [cut] }, flags: { only: 'cursor', file: 'CLAUDE.md' } });
    const b = await stage({ server: { importer: QUEUED, jobs: [full] }, flags: { only: 'cursor', file: 'CLAUDE.md' } });
    try {
      assert.equal(await a.done, 0);
      assert.match(a.term.screen(), /^│ {2}▲ Read it — 60 of 84 parts$/m);
      assert.match(a.term.screen(), /Read 60 of 84 parts today \(daily reading limit\)\. Run it again tomorrow for the rest\./);
      assert.equal(await b.done, 0);
      const screen = b.term.screen();
      assert.match(screen, /^│ {2}▲ The Library copy failed\. Run the same command again to retry it\.$/m);
      assert.match(screen, /^│ {2}▲ Saved what it found — 7 of 12$/m);
      assert.match(screen, /Saved 7 of 12\. Your memory is full: https:\/\/the\.constella\.app\/upgrade/);
    } finally {
      await a.close();
      await b.close();
    }
  });

  test('a refused import: plain words, the rest of setup still finishes, exit 1', async () => {
    const s = await stage({ server: { importer: (body) => (body.text ? { status: 429, body: { detail: { code: 'reading_limit', message: "You reached today's reading limit. Try again tomorrow." } } } : { status: 422, body: {} }) }, flags: { only: 'cursor', file: 'CLAUDE.md' } });
    try {
      assert.equal(await s.done, 1);
      const screen = s.term.screen();
      assert.match(screen, /^■ {2}You reached today's reading limit\. Try again tomorrow\.$/m);
      // The rest finishes, and the last screen says what failed (setup exits 1, so it must not say only "ready").
      assert.match(screen, /^┌ {2}Almost ready: 1 step failed$/m);
      assert.match(screen, /^◆ {2}Agents {8}Cursor$/m);
      assert.match(screen, /^▲ {2}Failed {8}Files: not all were read \(see above\)$/m);
    } finally {
      await s.close();
    }
  });

  test('a narrow window gets the one-line name and a tips box that fits', async () => {
    const s = await stage({ server: {}, flags: { only: 'cursor' }, columns: 60 });
    try {
      assert.equal(await s.done, 0);
      const screen = s.term.screen();
      assert.ok(screen.includes('✦ Constella  One memory for all your coding agents.'));
      assert.ok(!screen.includes('██'));
      const boxLines = screen.split('\n').filter((line) => /^[╭│╰]/.test(line) && /[╮│╯]$/.test(line));
      assert.ok(boxLines.length > 4 && boxLines.every((line) => line.length <= 60));
    } finally {
      await s.close();
    }
  });

  test('a step that failed is named on the last screen too, and setup exits 1', async () => {
    const api = await fakeServer({});
    const box = sandbox({ tools: ['codex'], cursor: true });
    const term = fakeTerminal();
    try {
      // CODEX_HOME under a file: no folder can be made there, so the fake Codex fails like the real one.
      const blocker = path.join(box.dir, 'a-file');
      fs.writeFileSync(blocker, '');
      const env = box.env({ CONSTELLA_API_URL: api.url, CODEX_HOME: path.join(blocker, 'codex') });
      writeCredentials({ api_key: FAKE_KEY, api_url: api.url, email: 'mia@example.com' }, env);
      assert.equal(await runSetup({ env, flags: { only: 'codex,cursor' }, cliPath: CLI, input: term.input, output: term.output, cwd: box.dir }), 1);
      const screen = term.screen();
      assert.ok(!screen.includes('Constella is ready'));
      assert.match(screen, /^┌ {2}Almost ready: 1 step failed$/m);
      assert.match(screen, /^◆ {2}Agents {8}Cursor$/m);
      assert.match(screen, /^▲ {2}Failed {8}Codex: could not add the plugin marketplace/m);
      assert.match(screen, /^└ {2}Fix it, then run setup again\. It is safe to run again\.$/m);
    } finally {
      await api.close();
      removeDir(box.dir);
    }
  });

  test('NO_COLOR: the same screens with no color codes from us', async () => {
    const api = await fakeServer({});
    const box = sandbox({ cursor: true });
    const term = fakeTerminal();
    try {
      const env = box.env({ CONSTELLA_API_URL: api.url, NO_COLOR: '1' });
      writeCredentials({ api_key: FAKE_KEY, api_url: api.url, email: 'mia@example.com' }, env);
      assert.equal(await runSetup({ env, flags: { only: 'cursor' }, cliPath: CLI, input: term.input, output: term.output, cwd: box.dir }), 0);
      assert.ok(!/\u001b\[(3\d|9\d|38;5;\d+|2|1)m/.test(term.raw()));
      assert.ok(term.screen().includes('Constella is ready'));
    } finally {
      await api.close();
      removeDir(box.dir);
    }
  });
});

describe('guided sign-in (screen 3)', () => {
  test('prompts "Press Enter to log in in browser", then opens the browser in the same step and goes on once signed in', async () => {
    const s = await stage({ server: {}, signedIn: false, flags: { only: 'cursor' } });
    try {
      const prompted = await s.term.waitFor('Press Enter to log in in browser');
      assert.equal(
        tail(prompted, 'Sign in to Constella'),
        ['◆  Sign in to Constella in browser', '│  Press Enter to log in in browser', '└'].join('\n'),
      );
      assert.equal(fs.existsSync(path.join(s.box.home, 'signin.json')), false);

      s.term.press(KEYS.enter);
      const waiting = await s.term.waitFor('or open this link:');
      // Replaced in place inside the same step (only one Sign in diamond, no prompt line left behind).
      assert.equal((waiting.match(/Sign in to Constella in browser/g) || []).length, 1);
      assert.ok(!waiting.includes('Press Enter to log in in browser'));
      assert.match(waiting, /^◆ {2}Sign in to Constella in browser$/m);
      assert.match(waiting, /^│ {2}[◒◐◓◑] Waiting for you in the browser\.\.\. {2}\(up to 10 minutes\)$/m);
      const link = JSON.parse(fs.readFileSync(path.join(s.box.home, 'signin.json'), 'utf8')).url;
      assert.ok(s.term.raw().includes(link));
      const tab = await fetch(link); // the "browser"
      const html = await tab.text();
      assert.match(html, /<h1>You are signed in as mia@example\.com<\/h1>\s*<p>You can go back to your terminal\.<\/p>/);
      assert.equal(await s.done, 0);
      const screen = s.term.screen();
      assert.match(screen, /^◇ {2}Signed in as mia@example\.com$/m);
      assert.match(screen, /^◆ {2}Signed in {5}mia@example\.com$/m);
      assert.equal(readCredentials(s.env).api_key, FAKE_KEY);
      assert.ok(!s.term.raw().includes(FAKE_KEY));
    } finally {
      await s.close();
    }
  });

  test('after selecting agents, omits the selected-agents line and Esc on sign-in prompt cancels cleanly', async () => {
    const s = await stage({ server: {}, signedIn: false });
    try {
      await s.term.waitFor('Enter: confirm');
      s.term.press(KEYS.enter);
      const prompted = await s.term.waitFor('Press Enter to log in in browser');
      assert.equal(
        tail(prompted, 'Setup memory for'),
        [
          '◇  Setup memory for your coding agents',
          '│',
          '◆  Sign in to Constella in browser',
          '│  Press Enter to log in in browser',
          '└',
        ].join('\n'),
      );
      assert.ok(!prompted.includes('Claude Code, Codex, Cursor'));
      s.term.press(KEYS.esc);
      assert.equal(await s.done, 1);
      assert.ok(s.term.screen().includes('Stopped. Nothing was changed.'));
      assert.equal(fs.existsSync(path.join(s.box.home, 'signin.json')), false);
    } finally {
      await s.close();
    }
  });

  test('--no-open shows the link without opening a browser; --wait caps the wait and exits 3', async () => {
    const s = await stage({ server: {}, signedIn: false, flags: { only: 'cursor', 'no-open': true, wait: '1' } });
    try {
      const waiting = await s.term.waitFor('Open this link:');
      assert.match(waiting, /^◆ {2}Sign in to Constella in browser$/m);
      assert.ok(!waiting.includes('Press Enter to log in in browser'));
      assert.match(waiting, /\(up to 1 minute\)/);
      assert.equal(await s.done, 3);
      assert.match(s.term.screen(), /^▲ {2}Still waiting for you\. Sign in, press Allow, then run the same command again\.$/m);
      assert.ok(!s.term.screen().includes('Constella is ready'));
    } finally {
      await s.close();
    }
  });

  test('CONSTELLA_API_KEY: one line, no browser', async () => {
    const api = await fakeServer({});
    const box = sandbox({ cursor: true });
    const term = fakeTerminal();
    try {
      const env = fakeApiEnv(box.env({ CONSTELLA_API_URL: api.url, CONSTELLA_API_KEY: FAKE_KEY }));
      assert.equal(await runSetup({ env, flags: { only: 'cursor' }, cliPath: CLI, input: term.input, output: term.output, cwd: box.dir }), 0);
      assert.match(term.screen(), /^◇ {2}Signed in$/m);
      assert.ok(!term.screen().includes('browser'));
      assert.equal(fs.existsSync(path.join(box.home, 'signin.json')), false);
    } finally {
      await api.close();
      removeDir(box.dir);
    }
  });
});

describe('plain mode (AI agents, CI, --plain, no keyboard)', () => {
  /** Run the real CLI as a child process: it has no keyboard, so it is always plain. */
  async function plain(args, { server = {}, tools = [], cursor = true, signedIn = true, cwd, extraEnv = {} } = {}) {
    const api = await fakeServer(server);
    const box = sandbox({ tools, cursor });
    const env = box.env({ CONSTELLA_API_URL: api.url, PATH: `${path.join(box.dir, 'bin')}:/usr/bin:/bin:${path.dirname(process.execPath)}`, ...extraEnv });
    if (signedIn) writeCredentials({ api_key: FAKE_KEY, api_url: api.url, email: 'mia@example.com' }, env);
    try {
      return { ...(await run(CLI, args, { env, cwd: cwd || box.dir })), api, box };
    } finally {
      await api.close();
      removeDir(box.dir);
    }
  }

  test('keeps its status lines and exit code; the tip no longer asks about a "memory block"', async () => {
    const res = await plain(['setup', '--only', 'cursor']);
    assert.equal(res.code, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /^ok {4}sign-in {2}signed in as mia@example\.com, using the key saved on this computer$/m);
    assert.match(res.stdout, /^ok {4}cursor {3}memory tools added to /m);
    assert.ok(res.stdout.includes(`Then start a new session in each tool. Bring in a file later:\n  ${COMMAND} import <file>`));
    assert.ok(!/memory block/i.test(res.stdout));
    assert.ok(!res.stdout.includes('\u001b') && !res.stdout.includes('◆'));
    assert.ok(!res.stdout.includes(FAKE_KEY));
  });

  test('with memory already there the tip asks about the last work; with Claude Code and none, /constella:init', async () => {
    const there = await plain(['setup', '--only', 'cursor'], { server: { sources: [{ id: 'd1', tier: 'repo', title: 'x' }] } });
    assert.ok(there.stdout.includes('Then start a new session in each tool. Open your agent and ask:\n  "What was I working on last?"'));
    const fresh = await plain(['setup', '--only', 'claude'], { tools: ['claude'] });
    assert.equal(fresh.code, 0, fresh.stdout);
    assert.match(fresh.stdout, /Then start a new session in each tool\. In Claude Code, inside a repo, run \/constella:init\./);
  });

  test('--plain is accepted, and bare `constella` with no keyboard prints the usage and exits 2', async () => {
    const forced = await plain(['setup', '--plain', '--only', 'cursor']);
    assert.equal(forced.code, 0);
    assert.match(forced.stdout, /^ok {4}cursor/m);
    const bare = await plain([]);
    assert.equal(bare.code, 2);
    assert.match(bare.stdout, /^Constella memory from the command line\./);
    assert.match(bare.stdout, /constella import {2}<file>/);
  });

  test('setup --file brings the file in and tip 1 asks about it', async () => {
    const repo = makeRepo({ remote: 'git@github.com:acme/api.git', name: 'api' });
    try {
      fs.writeFileSync(path.join(repo.dir, 'CLAUDE.md'), '# Rules\n- one\n');
      const res = await plain(['setup', '--only', 'cursor', '--file', 'CLAUDE.md'], { server: { importer: QUEUED, jobs: [DONE] }, cwd: repo.dir });
      assert.equal(res.code, 0, res.stdout + res.stderr);
      assert.match(res.stdout, /^ok {4}import {3}Created 12 memories from 1 file\n {15}7 rules · 4 decisions · 1 lesson, pinned to acme\/api$/m);
      assert.ok(res.stdout.includes('Open your agent in acme/api and ask:\n  "What did we decide about: Table changes are Alembic migrations, never startup code?"'));
    } finally {
      removeDir(repo.parent);
    }
  });

  test('constella import <file>: plain lines; exit 1 for a refused file; exit 2 with no key or no file', async () => {
    const repo = makeRepo({ remote: 'git@github.com:acme/api.git', name: 'api' });
    try {
      fs.writeFileSync(path.join(repo.dir, 'CLAUDE.md'), '# Rules\n- one\n');
      fs.writeFileSync(path.join(repo.dir, '.env'), 'KEY=1');
      const ok = await plain(['import', 'CLAUDE.md'], { server: { importer: QUEUED, jobs: [DONE] }, cwd: repo.dir });
      assert.equal(ok.code, 0, ok.stdout + ok.stderr);
      assert.match(ok.stdout, /^ok {4}import {3}Created 12 memories from 1 file$/m);
      fs.writeFileSync(path.join(repo.dir, 'AGENTS.md'), '# Agents\n- two\n');
      const multi = await plain(['import', 'CLAUDE.md', 'AGENTS.md'], { server: { importer: QUEUED, jobs: [DONE] }, cwd: repo.dir });
      assert.equal(multi.code, 0, multi.stdout + multi.stderr);
      assert.equal(multi.api.calls.filter((c) => c.method === 'POST' && c.path === '/platform/v1/me/import' && c.body && c.body.text).length, 2);
      const secret = await plain(['import', '.env'], { server: { importer: QUEUED, jobs: [DONE] }, cwd: repo.dir });
      assert.equal(secret.code, 1);
      assert.match(secret.stdout, /^FAIL {2}import {3}\.env looks like it holds secrets, so it is not sent\./m);
      assert.equal(secret.api.calls.filter((c) => c.body && c.body.text).length, 0);
      const old = await plain(['import', 'CLAUDE.md'], { cwd: repo.dir });
      assert.equal(old.code, 1);
      assert.match(old.stdout, /This Constella server cannot read files yet\./);
      assert.equal((await plain(['import', 'CLAUDE.md'], { signedIn: false, cwd: repo.dir })).code, 2);
      assert.equal((await plain(['import'], { cwd: repo.dir })).code, 2);
    } finally {
      removeDir(repo.parent);
    }
  });

  test('doctor: the node line says when node comes from a folder a Dock app may not look in (still 4 lines)', async () => {
    const dir = tempDir();
    const api = await fakeServer({});
    try {
      fs.symlinkSync(process.execPath, path.join(dir, 'node'));
      const env = fakeApiEnv({ CONSTELLA_HOME: dir, PATH: `${dir}:/usr/bin:/bin`, CONSTELLA_API_URL: api.url, CONSTELLA_API_KEY: FAKE_KEY });
      const res = await run(CLI, ['doctor', '--repo', 'acme/api'], { env, cwd: dir });
      const lines = res.stdout.trim().split('\n');
      assert.equal(lines.length, 4);
      assert.match(lines[0], /^ok {4}node {2}v\d+\.\d+\.\d+ \(from .*; apps opened from (the Dock|a desktop menu) may not find it\)$/);
    } finally {
      await api.close();
      removeDir(dir);
    }
  });
});

describe('constella import at a keyboard', () => {
  test('says where the file goes, then shows the read', async () => {
    const api = await fakeServer({ importer: QUEUED, jobs: [DONE] });
    const box = sandbox();
    const term = fakeTerminal();
    try {
      fs.writeFileSync(path.join(box.dir, 'notes.md'), '# Notes\n');
      const env = box.env({ CONSTELLA_API_URL: api.url });
      writeCredentials({ api_key: FAKE_KEY, api_url: api.url }, env);
      assert.equal(await runImport({ env, file: 'notes.md', input: term.input, output: term.output, cwd: box.dir }), 0);
      const screen = term.screen();
      assert.match(screen, /^notes\.md goes to your Constella Library, then it is read into memories\.$/m);
      assert.match(screen, /^◆ {2}Created 12 memories from 1 file$/m);
      assert.match(screen, /^└ {2}Done$/m);
    } finally {
      await api.close();
      removeDir(box.dir);
    }
  });
});
