// The guided `constella setup`: seven small screens for a person at a keyboard.
//
//   1. the name            2. which agents           3. sign in or make an account
//   4. connecting          5. what is already there, then "bring in a file?"
//   6. reading the file    7. ready + tips
//
// It does the same work as plain mode (setup.mjs) with the same steps; only the look differs. Questions are
// drawn by the bundled @clack/prompts kit (vendor/clack.mjs, loaded only here), the moving parts by tui.mjs.
// Exit codes are the same: 0 done, 1 something failed, 3 still waiting for the sign-in. The key is never shown.

import path from 'node:path';

import { VERSION } from './api.mjs';
import { hasSuperagent } from './code-map.mjs';
import { ageText } from './format.mjs';
import { checkFiles, describeOutcome, importAvailable, importFile, placeOf, suggestFile } from './import.mjs';
import { detectRepo } from './repo.mjs';
import { TOOLS, findSavedKey, joinTeam, nodePathNote, onlyFrom, startSignIn, toolSteps, waitForSignIn, waitMsFrom, whatIsThere } from './setup.mjs';
import { openBrowser } from './signin.mjs';
import { detectTools, setUpCodeMapMcp } from './tools.mjs';
import { SPIN_FRAMES, banner, bar, colorOn, count, fit, liveBlock, paint, pressEnter, stepLine, tipsBox, wrap } from './tui.mjs';
import * as clack from '../vendor/clack.mjs';

const WEB_APP = 'the.constella.app';

/** Everything a screen needs to draw: where to write, the colors, and small line helpers. */
function screen({ env, input, output }) {
  const c = paint(colorOn(env));
  const write = (lines) => output.write(`${[].concat(lines).join('\n')}\n`);
  const columns = () => output.columns || 80;
  return {
    c,
    input,
    output,
    write,
    columns,
    io: { input, output },
    /** A finished line: "◇  text". */
    done: (text) => write(`${c.green('◇')}  ${text}`),
    /** A line under the tree guide: "│  text". */
    under: (text) => write(`${c.gray('│')}  ${text}`),
    gap: () => write(c.gray('│')),
    fail: (text) => write(`${c.red('■')}  ${text}`),
  };
}

/** Who saved a recalled item (or handoff candidate), in a few words ('' when unknown). */
function savedBy(src) {
  for (const value of [src.saved_by, src.tool, src.created_by, src.source && src.source.app]) {
    if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 40);
    if (value && typeof value === 'object' && typeof value.name === 'string') return value.name.trim().slice(0, 40);
  }
  return '';
}

function whenOf(src) {
  for (const value of [src.updated_at_ms, src.source_created_at_ms]) {
    const n = Number(value);
    if (Number.isFinite(n) && n > 0) return n;
  }
  const parsed = Date.parse(src.updated_at || (src.source && src.source.at) || '');
  return Number.isFinite(parsed) ? parsed : 0;
}

// ---------------------------------------------------------------------------------------------- screen 2

/** Ask which agents to connect. Returns a list of tool names (may be empty), or null when cancelled. */
async function pickAgents(ui, detected) {
  const { c } = ui;
  const anyFound = TOOLS.some(([name]) => detected[name]);
  const titleLines = anyFound
    ? ['Setup memory for your coding agents']
    : [
        'Setup memory for your coding agents',
        "None found on this computer. Pick the ones you'll use, or press Enter to only sign in.",
      ];
  const options = TOOLS.map(([value, label]) => ({ value, label, found: Boolean(detected[value]) }));
  const pointer = clack.unicodeOr('▸', '>');
  const boxOn = clack.S_CHECKBOX_SELECTED;
  const boxActive = clack.S_CHECKBOX_ACTIVE;
  const boxOff = clack.S_CHECKBOX_INACTIVE;

  const picked = await new clack.MultiSelectPrompt({
    ...ui.io,
    options,
    initialValues: TOOLS.filter(([name]) => detected[name]).map(([name]) => name),
    required: false,
    render() {
      const state = this.state;
      const mark =
        state === 'submit' ? c.green(clack.S_STEP_SUBMIT)
        : state === 'cancel' ? c.red(clack.S_STEP_CANCEL)
        : state === 'error' ? c.yellow(clack.S_STEP_ERROR)
        : c.cyan(clack.S_STEP_ACTIVE);
      const headerBarColor =
        state === 'submit' ? c.green
        : state === 'cancel' ? c.red
        : state === 'error' ? c.yellow
        : c.cyan;
      const bodyBarColor = state === 'error' ? c.yellow : c.cyan;
      const headerBar = `${headerBarColor(clack.S_BAR)}  `;
      const bodyBar = `${bodyBarColor(clack.S_BAR)}  `;
      const maxText = Math.max(20, ui.columns() - 3);
      const [first, ...rest] = titleLines;
      const [firstHead, ...firstMore] = wrap(first, maxText);
      const header = [
        c.gray(clack.S_BAR),
        `${mark}  ${firstHead}`,
        ...firstMore.map((part) => `${headerBar}${part}`),
        ...rest.flatMap((line) => wrap(line, maxText).map((part) => `${headerBar}${part}`)),
      ];
      const chosen = this.value ?? [];

      if (state === 'submit' || state === 'cancel') {
        return [...header, c.gray(clack.S_BAR)].join('\n');
      }

      // Show a pointer on the focused row and always keep "(found)" / "(not found on this computer)" visible
      // regardless of whether an agent is checked, unchecked, focused, or unfocused.
      const rows = options.map((opt, idx) => {
        const active = idx === this.cursor;
        const selected = chosen.includes(opt.value);
        const lead = active ? `${c.cyan(pointer)} ` : '  ';
        const box = selected ? c.green(boxOn) : active ? c.cyan(boxActive) : c.dim(boxOff);
        const name = active ? c.bold(opt.label) : c.dim(opt.label);
        const tag = opt.found ? ` ${c.dim('(found)')}` : `  ${c.dim('(not found on this computer)')}`;
        return `${bodyBar}${lead}${box} ${name}${tag}`;
      });
      const footer = `${bodyBar}${c.dim('↑/↓')} to navigate • ${c.dim('Space:')} select • ${c.dim('Enter:')} confirm`;
      return [...header, ...rows, footer, bodyBarColor(clack.S_BAR_END), ''].join('\n');
    },
  }).prompt();
  if (clack.isCancel(picked)) return null;
  return picked;
}

// ---------------------------------------------------------------------------------------------- screen 3

/** Sign the person in. Returns { key, base, email, how }, or { code } with the exit code to stop with. */
async function signIn(ui, { env, flags, cliPath }) {
  const { c } = ui;
  const here = await findSavedKey({ env });
  if (here && here.error) {
    ui.fail(here.error);
    return { code: 1 };
  }
  if (here) {
    ui.done(here.email ? `Signed in as ${here.email}` : 'Signed in');
    return here;
  }

  const waitMs = waitMsFrom(flags, 600);
  const minutes = Math.max(1, Math.round(waitMs / 60000));
  let phase = flags['no-open'] ? 'opening' : 'prompt';
  let url = '';

  const live = liveBlock(ui.output, (frame) => {
    if (phase === 'prompt') {
      return [
        `${c.cyan('◆')}  Sign in to Constella in browser`,
        `${c.cyan('│')}  Press Enter to log in in browser`,
        c.cyan('└'),
      ];
    }
    if (phase === 'opening') {
      return [
        `${c.cyan('◆')}  Sign in to Constella in browser`,
        stepLine({ state: 'spin', frame, c, text: flags['no-open'] ? 'Starting sign-in...' : 'Opening browser...' }),
      ];
    }
    const linkLine = url ? `${c.gray('│')}  ${c.dim(flags['no-open'] ? 'Open this link:' : 'or open this link:')} ${url}` : '';
    return [
      `${c.cyan('◆')}  Sign in to Constella in browser`,
      stepLine({ state: 'spin', frame, c, text: `Waiting for you in the browser...  ${c.dim(`(up to ${count(minutes, 'minute')})`)}` }),
      linkLine,
    ].filter(Boolean);
  });

  if (phase === 'prompt') {
    const go = await pressEnter(ui.input);
    if (!go) {
      live.stop({ clear: true });
      ui.write([`${c.red('■')}  Sign in to Constella in browser`, c.gray('│')]);
      clack.cancel('Stopped. Nothing was changed.', { output: ui.output });
      return { code: 1 };
    }
    phase = 'opening';
    live.update();
  }

  const started = await startSignIn({ env, cliPath, flags });
  if (started.error) {
    live.stop({ clear: true });
    ui.fail(started.error);
    return { code: 1 };
  }
  url = started.url || '';
  if (url && !flags['no-open']) openBrowser(url, env);
  phase = 'waiting';
  live.update();

  const found = await waitForSignIn({ env, waitMs, url });
  live.stop({ clear: !found.waiting }); // the long link goes away once it is no longer needed
  if (found.waiting) {
    ui.write(`${c.yellow('▲')}  Still waiting for you. Sign in, press Allow, then run the same command again.`);
    return { code: 3 };
  }
  if (found.error) {
    ui.fail(found.error);
    return { code: 1 };
  }
  ui.done(found.email ? `Signed in as ${found.email}` : 'Signed in');
  return found;
}

// ---------------------------------------------------------------------------------------------- screen 4

/** Status symbol for Screen 4 (no diamonds, so it stays distinct from interactive prompt steps). */
function connectMark(state, frame, c) {
  if (state === 'spin') return c.cyan(SPIN_FRAMES[frame % SPIN_FRAMES.length]);
  if (state === 'done') return c.green('✓');
  if (state === 'fail') return c.red('×');
  return c.dim('–');
}

/**
 * Connect the picked agents (and join the team, with --join). Each line spins until its step is done.
 * Returns { picked: names that were set up, todos, failed }.
 */
async function connect(ui, { env, flags, found, chosen }) {
  const { c } = ui;
  const names = new Map(TOOLS);
  const rows = [];
  const jobs = [];
  for (const [name, step] of toolSteps({ env, found })) {
    if (!chosen.includes(name)) continue;
    const row = { label: names.get(name), state: 'spin', text: '', name };
    rows.push(row);
    jobs.push(
      step().then((result) => {
        row.result = result;
        row.state = result.state === 'ok' ? 'done' : result.state === 'skip' ? 'wait' : 'fail';
        row.text = result.state === 'ok' ? result.short || 'connected' : result.text;
      }),
    );
  }
  if (typeof flags.join === 'string' && flags.join.trim()) {
    const row = { label: 'Team', state: 'spin', text: '', name: 'team' };
    rows.push(row);
    jobs.push(
      joinTeam({ env, found, flags }).then((joined) => {
        row.team = joined;
        row.state = joined.ok ? 'done' : 'fail';
        row.text = joined.ok ? `joined ${joined.label}` : joined.text;
      }),
    );
  }
  if (!rows.length) return { picked: [], todos: [], failed: false, problems: [], team: '' };

  const pad = Math.max(...rows.map((r) => r.label.length)) + 3;
  const room = () => Math.max(20, ui.columns() - pad - 10);
  const live = liveBlock(ui.output, (frame) => {
    const doneCount = rows.filter((r) => r.state !== 'spin').length;
    const barColor = doneCount === rows.length ? c.green : c.cyan;
    return [
      `Connecting your agents  ${barColor(bar(doneCount, rows.length))} ${c.dim(`${doneCount}/${rows.length}`)}`,
      ...rows.map((row, i) => `  ${c.dim(`${i + 1}.`)} ${connectMark(row.state, frame, c)} ${row.label.padEnd(pad)}${c.dim(fit(row.text, room()))}`),
    ];
  });
  await Promise.all(jobs);
  live.stop();

  const toolRows = rows.filter((r) => r.name !== 'team');
  const teamRow = rows.find((r) => r.name === 'team');
  const picked = toolRows.filter((r) => r.result.state === 'ok').map((r) => r.name);
  if (hasSuperagent(env) && picked.length) {
    await setUpCodeMapMcp({ env, only: new Set(picked) });
  }
  return {
    picked,
    todos: toolRows.map((r) => r.result.todo).filter(Boolean),
    failed: rows.some((r) => r.state === 'fail'),
    problems: rows.filter((r) => r.state === 'fail').map((r) => ({ label: r.label, text: r.text })),
    team: teamRow && teamRow.team.ok ? teamRow.team.label : '',
  };
}

// ---------------------------------------------------------------------------------------------- screen 5

/** Screen 5a: say what is already in this person's Constella. Returns { existing, wantsFile }. */
async function alreadyThere(ui, { found, flags, cwd }) {
  const { c } = ui;
  const repo = await detectRepo(cwd, 2000).then((r) => (r.top ? r.repo : ''), () => '');
  const there = await whatIsThere({ found, repo, client: flags.client || 'agents' });
  if (there.memories > 0) {
    ui.done('Your memory is already here');
    if (there.handoff) {
      const about = [ageText(whenOf(there.handoff)), savedBy(there.handoff) ? `from ${savedBy(there.handoff)}` : ''].filter(Boolean).join(', ');
      ui.under(c.dim(`Last handoff${about ? ` ${about}` : ''}`));
    }
    if (there.newest && (there.newest.title || there.newest.text)) ui.under(c.dim(fit(String(there.newest.title || there.newest.text).replace(/\s+/g, ' '), ui.columns() - 6)));
    return { existing: true, ask: 'confirm' };
  }
  if (there.library) ui.done('Your Constella Library is connected. No coding decisions saved yet.');
  return { existing: false, ask: 'choose' };
}

/**
 * Screen 5b: ask for one or more files. Returns a list of checked files ([{ file, name, text, lines }, ...])
 * or null for "skip". Esc in the file box goes back to the question; Esc or Ctrl-C in the question skips.
 */
async function askForFiles(ui, { ask, cwd, env }) {
  const { c } = ui;
  const top = await detectRepo(cwd, 2000).then((r) => r.top || '', () => '');
  for (;;) {
    if (ask === 'confirm') {
      const yes = await clack.confirm({ ...ui.io, message: 'Load existing files too?', initialValue: false });
      if (clack.isCancel(yes) || !yes) return null;
    } else {
      const choice = await clack.select({
        ...ui.io,
        message: 'Start with existing',
        options: [
          { value: 'file', label: `Load files ${c.dim('(.md, .mdx, .txt)')}` },
          { value: 'skip', label: `Skip ${c.dim('(recommended)')}` },
        ],
        initialValue: 'skip',
      });
      if (clack.isCancel(choice) || choice !== 'file') return null;
    }
    let checked = null;
    const answer = await clack.text({
      ...ui.io,
      message: [
        'Which files? (separate with commas)',
        `${c.gray('│')}  ${c.dim('Files go to your Constella Library, then are read into memories your')}`,
        `${c.gray('│')}  ${c.dim('coding agents can recall.')}`,
        `${c.gray('│')}  ${c.dim('Enter: confirm • Esc: go back')}`,
      ].join('\n'),
      initialValue: suggestFile(cwd, top),
      placeholder: './CLAUDE.md, ./AGENTS.md',
      validate: (value) => {
        checked = checkFiles(value, cwd, env);
        return checked.ok ? undefined : checked.error;
      },
    });
    if (clack.isCancel(answer)) {
      if (ask === 'confirm') return null;
      continue; // back to the question
    }
    if (checked && checked.ok) return checked.files;
  }
}

// ---------------------------------------------------------------------------------------------- screen 6

/**
 * Screen 6: send the file and show the read as a tree of steps. Returns
 * { ok, facts, job, name } where facts = describeOutcome(...).
 */
export async function readFileScreen(ui, { found, flags, checked }) {
  const { c } = ui;
  const started = Date.now();
  const place = await placeOf(checked.file);
  let job = null;
  let outcome = null;

  const lines = (frame) => {
    const out = [`${c.gray('┌')}  Reading ${checked.name}`, c.gray('│')];
    const step = job ? job.step : 'library';
    const ended = Boolean(outcome);
    const upToDate = ended && outcome.state === 'up_to_date';
    const bad = ended && (outcome.state === 'refused' || outcome.state === 'failed');
    if (upToDate) {
      out.push(stepLine({ state: 'done', c, text: describeOutcome(outcome, checked.name).lines[0] }));
      return out;
    }
    // 1. the Library copy
    const lib = job ? job.library_status : 'indexing';
    const lineCount = count(Number(job && job.lines) || checked.lines, 'line');
    if (lib === 'indexed') out.push(stepLine({ state: 'done', c, text: `Saved to your Library — ${lineCount}` }));
    else if (lib === 'failed') out.push(stepLine({ state: 'warn', c, text: 'The Library copy failed. Run the same command again to retry it.' }));
    else if (ended && !bad) out.push(stepLine({ state: 'done', c, text: 'Sent to your Library — it shows up in a minute' }));
    else out.push(stepLine({ state: bad ? 'fail' : 'spin', frame, c, text: `Saving to your Library — ${lineCount}` }));
    // 2. the read
    const read = Number(job && job.parts_read) || 0;
    const total = Number(job && job.parts_total) || 0;
    const foundCount = Number(job && job.counts && job.counts.found) || 0;
    const reading = !job || step === 'library' || step === 'reading';
    if (reading && !ended) {
      out.push(stepLine({ state: 'spin', frame, c, text: total ? `Reading it ${c.cyan(bar(read, total))} ${read} of ${count(total, 'part')}` : 'Reading it' }));
    } else if (bad && reading) {
      out.push(stepLine({ state: 'fail', c, text: total ? `Read ${read} of ${count(total, 'part')}` : 'Could not read it' }));
    } else if (!foundCount) {
      out.push(stepLine({ state: 'done', c, text: 'Read it — no rules or decisions found' }));
    } else {
      out.push(stepLine({ state: job.stopped === 'daily_cap' ? 'warn' : 'done', c, text: `Read it — ${read} of ${count(total, 'part')}` }));
    }
    // 3. the saves
    if (!reading && foundCount) {
      const saved = Number(job.counts.saved) || 0;
      const handled = saved + (Number(job.counts.kept) || 0) + (Number(job.counts.skipped) || 0);
      if (!ended && step === 'saving') out.push(stepLine({ state: 'spin', frame, c, text: `Saving ${handled} of ${foundCount}` }));
      else out.push(stepLine({ state: bad || job.stopped === 'memory_full' ? 'warn' : 'done', c, text: `Saved what it found — ${saved} of ${foundCount}` }));
    }
    return out;
  };

  const live = liveBlock(ui.output, lines);
  outcome = await importFile({
    base: found.base,
    key: found.key,
    client: flags.client || 'agents',
    checked,
    place,
    onProgress: (next) => {
      job = next;
      live.update();
    },
  });
  if (outcome.job) job = outcome.job;
  live.stop();

  const facts = describeOutcome(outcome, checked.name);
  if (!facts.ok) {
    ui.gap();
    ui.write(`${c.red('■')}  ${facts.lines[0]}`);
    ui.write(c.gray('└'));
    return { ok: false, facts, job, name: checked.name };
  }
  if (outcome.state === 'up_to_date') {
    for (const line of facts.lines.slice(1)) ui.under(c.dim(line));
    ui.write(c.gray('└'));
    return { ok: true, facts, job: null, name: checked.name };
  }
  ui.gap();
  const [headline, ...rest] = facts.lines;
  ui.write(`${facts.saved > 0 ? c.green('◆') : c.green('◇')}  ${headline}`);
  for (const line of rest) ui.write(`${c.gray('│')}    ${c.dim(line)}`);
  const titles = Array.isArray(job.titles) ? job.titles.filter((t) => typeof t === 'string' && t.trim()).slice(0, 3) : [];
  for (const title of titles) ui.write(`${c.gray('│')}    ${c.dim('·')} ${fit(title.replace(/\s+/g, ' ').trim(), ui.columns() - 10)}`);
  if (facts.saved > titles.length && titles.length) ui.write(`${c.gray('│')}    ${c.dim(`+ ${facts.saved - titles.length} more`)}`);
  ui.gap();
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  ui.write(`${c.blue('●')}  1 file, ${count(facts.saved, 'memory', 'memories')} in ${seconds}s`);
  ui.write(`${c.gray('└')}  Done`);
  return { ok: true, facts, job, name: checked.name };
}

// ---------------------------------------------------------------------------------------------- screen 7

/** Screen 7: what is set up, then the tips box, then the steps only the person can do. */
function ready(ui, { found, picked, team, memoryRow, todos, nodeNote = '', problems = [], importFailed = false }) {
  const { c } = ui;
  const names = new Map(TOOLS);
  const row = (label, text) => `${c.green('◆')}  ${label.padEnd(13)} ${text}`;
  // A step that failed is said here too, not only on its own screen: setup then exits 1, and a terminal that
  // colors a failed command (Warp) must not sit under a screen that only says "ready".
  const failed = problems.map((p) => [p.label, p.text]);
  if (importFailed) failed.push(['Files', 'not all were read (see above)']);
  const rows = [row('Signed in', found.email || 'yes')];
  rows.push(row('Agents', picked.length ? picked.map((n) => names.get(n)).join(' · ') : c.dim('none yet — your key is saved; install one and run setup again')));
  if (team) rows.push(row('Team', team));
  if (memoryRow) rows.push(row('Memory', memoryRow));
  for (const [label, text] of failed) {
    rows.push(`${c.red('▲')}  ${'Failed'.padEnd(13)} ${label}: ${c.dim(fit(text, Math.max(20, ui.columns() - 32 - label.length)))}`);
  }
  const title = failed.length ? `Almost ready: ${count(failed.length, 'step')} failed` : 'Constella is ready';
  const end = failed.length ? `${c.gray('└')}  Fix it, then run setup again. It is safe to run again.` : c.gray('└');
  ui.write(['', `${c.gray('┌')}  ${title}`, c.gray('│'), ...rows, end, '']);
  ui.write(
    tipsBox(
      'Tips',
      [
        'Say "remember this" to log something new, or "forget this" to remove.',
        '/memory to view saved memories',
        `Configure memory for other apps? Go to ${WEB_APP}`,
      ],
      { columns: ui.columns(), c },
    ),
  );
  for (const todo of todos) ui.write(` ${c.yellow('※')} Only you can do this: ${todo}`);
  if (nodeNote) ui.write(` ${c.yellow('※')} Your \`node\` is ${nodeNote}. If memory does not load in an app, start that app from your terminal.`);
  ui.write('');
}

// ------------------------------------------------------------------------------------------------- flows

/** The whole guided setup. Returns the exit code. */
export async function runGuidedSetup({ env = process.env, flags = {}, cliPath, input = process.stdin, output = process.stdout, cwd = process.cwd() } = {}) {
  const ui = screen({ env, input, output });
  ui.write(banner({ columns: ui.columns(), version: VERSION, c: ui.c }));

  // Screen 2: which agents (skipped with --only).
  const only = onlyFrom(flags);
  let chosen;
  if (only) {
    chosen = TOOLS.map(([name]) => name).filter((name) => only.has(name));
  } else {
    const detected = await detectTools(env);
    chosen = await pickAgents(ui, detected);
    if (chosen === null) {
      clack.cancel('Stopped. Nothing was changed.', { output });
      return 1;
    }
  }

  // Screen 3: sign in.
  const found = await signIn(ui, { env, flags, cliPath });
  if (found.code !== undefined) return found.code;

  // Screen 4: connect.
  const linked = await connect(ui, { env, flags, found, chosen });

  // Screens 5 and 6: what is there, and optional files to start from.
  let memoryRow = '';
  let importFailed = false;
  let checkedFiles = [];
  const canImport = (await importAvailable({ base: found.base, key: found.key, client: flags.client || 'agents' })) === true;
  if (typeof flags.file === 'string' && flags.file.trim()) {
    const checked = checkFiles(flags.file, cwd, env);
    if (!checked.ok) {
      ui.fail(checked.error);
      importFailed = true;
    } else if (!canImport) {
      ui.fail('This Constella server cannot read files yet.');
      importFailed = true;
    } else {
      checkedFiles = checked.files;
    }
  } else {
    const there = await alreadyThere(ui, { found, flags, cwd });
    if (there.existing) memoryRow = 'already here';
    if (canImport) checkedFiles = (await askForFiles(ui, { ask: there.ask, cwd, env })) || [];
  }
  if (checkedFiles.length) {
    const reads = [];
    for (const checked of checkedFiles) {
      const read = await readFileScreen(ui, { found, flags, checked });
      if (!read.ok) importFailed = true;
      else reads.push(read);
    }
    if (reads.length === 1) {
      memoryRow = reads[0].facts.memoryRow;
    } else if (reads.length > 1) {
      const totalSaved = reads.reduce((n, r) => n + (Number(r.facts.saved) || 0), 0);
      memoryRow =
        totalSaved > 0
          ? `${count(totalSaved, 'memory', 'memories')} from ${count(reads.length, 'file')}`
          : `${count(reads.length, 'file')} in your Library (no rules found)`;
    }
  }

  // Screen 7: ready + tips.
  ready(ui, { found, picked: linked.picked, team: linked.team, memoryRow, todos: linked.todos, nodeNote: nodePathNote(env), problems: linked.problems, importFailed });
  return linked.failed || importFailed ? 1 : 0;
}

/** `constella import <file> [file...]` with a screen: screen 6 alone. Returns the exit code. */
export async function runGuidedImport({ env = process.env, flags = {}, found, file, input = process.stdin, output = process.stdout, cwd = process.cwd() } = {}) {
  const ui = screen({ env, input, output });
  const checked = checkFiles(file, cwd, env);
  if (!checked.ok) {
    ui.fail(checked.error);
    return 1;
  }
  const available = await importAvailable({ base: found.base, key: found.key, client: flags.client || 'agents' });
  if (available === false) {
    ui.fail('This Constella server cannot read files yet.');
    return 1;
  }
  const names = checked.files.map((f) => path.basename(f.file));
  const notice =
    names.length === 1
      ? `${names[0]} goes to your Constella Library, then it is read into memories.`
      : `${names.join(', ')} go to your Constella Library, then are read into memories.`;
  ui.write(`${ui.c.dim(notice)}`);
  let failed = false;
  for (const one of checked.files) {
    const read = await readFileScreen(ui, { found, flags, checked: one });
    if (!read.ok) failed = true;
  }
  return failed ? 1 : 0;
}
