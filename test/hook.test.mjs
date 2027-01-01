// The hook run end to end as a child process, the way Claude Code and Codex run it,
// against a fake Constella API on 127.0.0.1.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import {
  FAKE_KEY,
  ROOT,
  fakeApiEnv,
  contextOf,
  deadUrl,
  fakeApi,
  makeRepo,
  recallAnswer,
  removeDir,
  runHook,
  tempDir,
} from './helpers.mjs';

const cleanup = [];
after(() => cleanup.forEach(removeDir));

let repo;
before(() => {
  repo = makeRepo({ remote: 'git@github.com:Acme/Widget.git', branch: 'feat/login' });
  cleanup.push(repo.parent);
  fs.mkdirSync(path.join(repo.dir, 'src', 'api'), { recursive: true });
  fs.mkdirSync(path.join(repo.dir, 'src', 'ui'), { recursive: true });
});

let sessionCounter = 0;
/** A Claude Code shaped input for an event. */
function ccInput(event, extra = {}) {
  sessionCounter += 1;
  return {
    session_id: `sess-${process.pid}-${sessionCounter}`,
    transcript_path: '/Users/me/.claude/projects/x/sess.jsonl',
    cwd: repo.dir,
    hook_event_name: event,
    permission_mode: 'default',
    ...extra,
  };
}

/** Environment for one run: a fresh data folder, the fake API, and the key unless `key: null`. */
function envFor(api, { key = FAKE_KEY, data, debug = false, extra = {} } = {}) {
  const dataDir = data || tempDir('constella-data-');
  if (!data) cleanup.push(dataDir);
  return fakeApiEnv({
    CONSTELLA_HOME: dataDir,
    CONSTELLA_API_URL: api,
    CLAUDE_PLUGIN_OPTION_API_KEY: key || undefined,
    CLAUDE_PLUGIN_DATA: dataDir,
    CLAUDE_PLUGIN_ROOT: '/fake/plugin/root',
    CLAUDE_PROJECT_DIR: repo.dir,
    CONSTELLA_DEBUG: debug ? '1' : undefined,
    ...extra,
  });
}

const NOW = Date.now();
const SOURCES = [
  { id: 'h1', tier: 'handoff', title: 'handoff', text: 'Goal: login\nDone: form\nNext: tests\nOpen questions: none\nBranch and key files: feat/login', saved_by: 'codex', updated_at_ms: NOW - 3600e3 },
  { id: 'r1', tier: 'rule', title: 'Migrations only', text: 'Table changes go through Alembic.', updated_at_ms: NOW - 7200e3 },
  { id: 'f1', tier: 'file', title: 'API errors', text: 'Errors under src/api return {detail}.', updated_at_ms: NOW - 60e3 },
  { id: 'n1', tier: 'repo', title: 'pnpm', text: 'We use pnpm for workspaces.', updated_at_ms: NOW - 86400e3 },
];

function assertQuiet(res) {
  assert.equal(res.code, 0, `exit code ${res.code}, stderr: ${res.stderr}`);
  assert.equal(res.stderr, '', 'nothing on stderr');
}

test('a later file hook can report a new conflict once without repeating the recalled text', async () => {
  const api = await fakeApi(req => recallAnswer([{
    id: 'm1', tier: 'file', scope_kind: 'personal', text: 'Use pnpm.',
    ...(req.body.arguments.files ? { open_disputes: [{dispute_id: 'd1', status: 'open'}] } : {}),
  }]));
  try {
    const start = ccInput('SessionStart');
    const env = envFor(api.url);
    const first = await runHook('start', start, env);
    assert.match(contextOf(first.stdout), /Use pnpm/);
    const edit = folder => runHook('file', {
      ...start, hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: path.join(repo.dir, 'src', folder, 'a.ts') },
    }, env);
    const report = contextOf((await edit('api')).stdout);
    assert.match(report, /Found conflict .*memory_conflicts\(scope="me", conflict_id="d1"\)/);
    assert.doesNotMatch(report, /Use pnpm/);
    assert.equal((await edit('ui')).stdout, '');
    assert.ok(api.requests.every(req => req.url.endsWith('memory_recall')));
  } finally {
    await api.close();
  }
});

test('a rule can gain a conflict after startup, even on the first edit in another repo', async () => {
  const other = makeRepo({ remote: 'https://github.com/acme/other.git', name: 'other' });
  cleanup.push(other.parent);
  const api = await fakeApi(req => recallAnswer([{
    id: 'rule', tier: 'rule', scope_kind: 'personal', text: 'Use pnpm.',
    ...(req.body.arguments.files ? { open_disputes: [{ dispute_id: 'd1', status: 'open' }] } : {}),
  }]));
  try {
    for (const dir of [repo.dir, other.dir]) {
      const start = ccInput('SessionStart');
      const env = envFor(api.url);
      assert.match(contextOf((await runHook('start', start, env)).stdout), /Use pnpm/);
      const result = await runHook('file', {
        ...start, hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: path.join(dir, 'x.ts') },
      }, env);
      const report = contextOf(result.stdout);
      assert.match(report, /memory_conflicts\(scope="me", conflict_id="d1"\)/);
      assert.doesNotMatch(report, /Use pnpm|Nothing saved/);
    }
  } finally {
    await api.close();
  }
});

test('Claude and Codex post-save hooks handle MCP replies without exposing memory text or asking on queued or close-only results', async () => {
  const api = await fakeApi();
  try {
    const env = envFor(api.url);
    const saved = { scope: 'me', status: 'saved', commit_status: 'applied', open_disputes: [{dispute_id: 'd2', status: 'open', reason: 'private reason'}] };
    const hook = async (tool_response, extra = {}) => {
      const result = await runHook('postsave', ccInput('PostToolUse', {
        tool_name: 'mcp__plugin_constella_constella__memory_add', tool_input: { to: 'me', text: 'private text' }, tool_response, ...extra,
      }), env);
      assertQuiet(result);
      if (result.stdout) assert.equal(JSON.parse(result.stdout).hookSpecificOutput.hookEventName, 'PostToolUse');
      return contextOf(result.stdout);
    };
    const claude = await hook([{ type: 'text', text: JSON.stringify(saved) }]);
    const codex = await hook({ result: { structuredContent: saved } }, { turn_id: 't', tool_name: 'mcp__constella__memory_add' });
    assert.equal(claude, codex);
    assert.equal(await hook({ structuredContent: { result: saved }, isError: false }), claude);
    assert.match(claude, /Saved decision to Constella/);
    assert.match(claude, /memory_conflicts\(scope="me", conflict_id="d2"\)/);
    assert.doesNotMatch(claude, /private reason|private text/);
    assert.match(await hook({ id: 'legacy', updated: false, app: 'codex' }), /Saved decision to Constella/);
    const pending = await hook({ ...saved, status: 'to_confirm', commit_status: 'pending' });
    assert.match(pending, /Found conflict/);
    assert.doesNotMatch(pending, /Saved /);
    for (const empty of [
      { id: 'x' }, { id: 'x', close: [{ id: 'd1' }] }, { id: 'x', status: 'to_confirm' }, { id: 'x', commit_status: 'queued' },
      { ...saved, scope: 'team:other' }, { isError: true, structuredContent: saved }, { text: JSON.stringify(saved) },
    ]) assert.equal(await hook(empty), '');
    assert.equal(api.requests.length, 0);
  } finally {
    await api.close();
  }
});

test('both hook manifests route direct MCP reads to a one-time scoped conflict check', async () => {
  for (const manifest of ['hooks/hooks.json', 'codex/hooks.json']) {
    const { hooks } = JSON.parse(fs.readFileSync(path.join(ROOT, manifest), 'utf8'));
    for (const [tool, mode] of [['memory_read', 'postread'], ['memory_recall', 'postread'], ['notes_read', 'postread'], ['memory_add', 'postsave']]) {
      const hook = hooks.PostToolUse.find(h => new RegExp(h.matcher).test('mcp__plugin_constella_constella__' + tool));
      assert.ok(hook.hooks[0].command.includes('constella-hook.mjs" ' + mode));
    }
  }
  const env = envFor(await deadUrl());
  const item = { scopeKind: 'team', conflict_scope: 'team:lab', openDisputes: [{ disputeId: 'd3', status: 'open' }] };
  const read = ccInput('PostToolUse', { tool_name: 'mcp__constella__memory_read', tool_input: { scope: 'team:lab' }, tool_response: { result: item } });
  const first = await runHook('postread', read, env);
  assert.match(contextOf(first.stdout), /memory_conflicts\(scope="team:lab", conflict_id="d3"\)/);
  assert.equal((await runHook('postread', read, env)).stdout, '');
  const note = { ...read, session_id: read.session_id + '-note', tool_name: 'mcp__constella__notes_read', tool_response: { metadata: item } };
  assert.match(contextOf((await runHook('postread', note, env)).stdout), /Found conflict/);
});

describe('start (SessionStart)', () => {
  test('renders handoff, rules, file and repo items in order, under 3,500 characters', async () => {
    const api = await fakeApi(() => recallAnswer(SOURCES));
    try {
      const res = await runHook('start', ccInput('SessionStart', { source: 'startup' }), envFor(api.url));
      assertQuiet(res);
      const out = JSON.parse(res.stdout);
      assert.equal(out.hookSpecificOutput.hookEventName, 'SessionStart');
      const text = out.hookSpecificOutput.additionalContext;
      assert.ok(text.startsWith('Constella memory (repo: acme/widget, branch: feat/login)'));
      const order = ['Last handoff (codex', 'Rules:', '[r1]', 'Decisions and notes', '[f1]', '[n1]', 'How to use:'];
      const positions = order.map((s) => text.indexOf(s));
      assert.ok(positions.every((p) => p >= 0), `all parts present: ${positions}`);
      assert.deepEqual([...positions].sort((a, b) => a - b), positions, 'in order');
      assert.ok(text.length <= 3500);
      assert.match(text, /id="handoff:claude-code:[0-9a-f]{24}"/, 'the per-session handoff id');
      assert.ok(!text.includes('Context was just compacted'));

      assert.equal(api.requests.length, 1);
      const req = api.requests[0];
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/platform/v1/me/tools/memory_recall');
      assert.equal(req.headers.authorization, `Bearer ${FAKE_KEY}`);
      assert.equal(req.headers['x-constella-client'], 'claude-code');
      assert.equal(req.headers['content-type'], 'application/json');
      assert.equal(req.body.arguments.mode, 'start');
      assert.deepEqual(req.body.arguments.context_repos, ['acme/widget']);
      assert.equal(req.body.arguments.limit, 50);
      assert.equal(req.body.arguments.scope, 'me');
      assert.match(req.body.arguments.session_id, /^sess-/);
    } finally {
      await api.close();
    }
  });

  test('no key: prints the fallback, makes no request', async () => {
    const api = await fakeApi(() => recallAnswer(SOURCES));
    try {
      const res = await runHook('start', ccInput('SessionStart', { source: 'startup' }), envFor(api.url, { key: null }));
      assertQuiet(res);
      const text = contextOf(res.stdout);
      assert.ok(text.includes('Constella memory is connected for this repo (repo: acme/widget, branch: feat/login)'));
      assert.ok(text.includes('memory_recall(repo="acme/widget", files=['));
      assert.match(text, /id="handoff:claude-code:[0-9a-f]{24}"/);
      assert.ok(text.includes('https://www.constella.app/dev/docs'));
      assert.equal(text.split('\n').length, 4);
      assert.equal(api.requests.length, 0);
    } finally {
      await api.close();
    }
  });

  test('CONSTELLA_API_KEY works when the plugin option is not set', async () => {
    const api = await fakeApi(() => recallAnswer(SOURCES));
    try {
      const env = envFor(api.url, { key: null, extra: { CONSTELLA_API_KEY: 'csk_env_key_42' } });
      const res = await runHook('start', ccInput('SessionStart', { source: 'startup' }), env);
      assertQuiet(res);
      assert.equal(api.requests[0].headers.authorization, 'Bearer csk_env_key_42');
    } finally {
      await api.close();
    }
  });

  for (const [name, answer] of [
    ['a 500 answer', { status: 500, body: { detail: { code: 'boom', message: 'x' } } }],
    ['a 401 answer', { status: 401, body: { detail: { code: 'bad_key', message: 'no' } } }],
    ['bad JSON', { status: 200, raw: '{not json' }],
    ['JSON with no sources', { status: 200, body: { result: { nothing: true } } }],
    ['a JSON array', { status: 200, raw: '[1,2]' }],
  ]) {
    test(`${name}: prints the fallback, exit 0, nothing on stderr`, async () => {
      const api = await fakeApi(() => answer);
      try {
        const res = await runHook('start', ccInput('SessionStart', { source: 'startup' }), envFor(api.url));
        assertQuiet(res);
        assert.ok(contextOf(res.stdout).startsWith('Constella memory is connected for this repo'));
      } finally {
        await api.close();
      }
    });
  }

  test('server down: prints the fallback', async () => {
    const res = await runHook('start', ccInput('SessionStart', { source: 'startup' }), envFor(await deadUrl()));
    assertQuiet(res);
    assert.ok(contextOf(res.stdout).startsWith('Constella memory is connected for this repo'));
  });

  test('slow server: gives up inside the 3 s budget and prints the fallback', async () => {
    const api = await fakeApi(() => ({ ...recallAnswer(SOURCES), delayMs: 6000 }));
    try {
      const res = await runHook('start', ccInput('SessionStart', { source: 'startup' }), envFor(api.url));
      assertQuiet(res);
      assert.ok(res.ms < 3600, `took ${res.ms} ms`);
      assert.ok(contextOf(res.stdout).startsWith('Constella memory is connected for this repo'));
    } finally {
      await api.close();
    }
  });

  test('source "compact" adds the save-a-handoff line (with data and in the fallback)', async () => {
    const api = await fakeApi(() => recallAnswer(SOURCES));
    try {
      const withData = await runHook('start', ccInput('SessionStart', { source: 'compact' }), envFor(api.url));
      assertQuiet(withData);
      assert.ok(contextOf(withData.stdout).includes('Context was just compacted. If a handoff for this session is not saved yet, save one now'));
      assert.match(contextOf(withData.stdout), /id="handoff:claude-code:[0-9a-f]{24}"/);
      const noKey = await runHook('start', ccInput('SessionStart', { source: 'compact' }), envFor(api.url, { key: null }));
      assert.ok(contextOf(noKey.stdout).includes('Context was just compacted.'));
    } finally {
      await api.close();
    }
  });

  test('outside git: no made-up repo name, a mode="start" recall, still exits 0', async () => {
    const loose = path.join(tempDir(), 'Scratch-Folder');
    cleanup.push(path.dirname(loose));
    fs.mkdirSync(loose);
    const home = tempDir('constella-home-');
    cleanup.push(home);
    const api = await fakeApi(() => recallAnswer([]));
    try {
      const startEvt = { ...ccInput('SessionStart', { source: 'startup' }), cwd: loose };
      const res = await runHook('start', startEvt, envFor(api.url, { extra: { CONSTELLA_HOME: home } }));
      assertQuiet(res);
      assert.deepEqual(api.requests[0].body.arguments, { mode: 'start', limit: 50, scope: 'me', session_id: startEvt.session_id });
      const text = contextOf(res.stdout);
      assert.ok(text.startsWith('Constella memory (no git repo here: Scratch-Folder)'));
      assert.ok(!text.includes('scratch-folder'));
      assert.ok(text.includes('No repos seen on this machine yet.'));
    } finally {
      await api.close();
    }
  });

  test('empty or broken stdin still exits 0 with the fallback', async () => {
    const api = await fakeApi(() => recallAnswer([]));
    try {
      const { run, HOOK } = await import('./helpers.mjs');
      const res = await run(HOOK, ['start'], { input: 'not json at all', env: envFor(api.url, { key: null }), cwd: repo.dir });
      assertQuiet(res);
      assert.ok(contextOf(res.stdout).startsWith('Constella memory is connected'));
    } finally {
      await api.close();
    }
  });
});

describe('file (PreToolUse)', () => {
  const fileSources = [
    { id: 'f1', tier: 'file', title: 'API errors', text: 'Errors under src/api return {detail}.' },
    { id: 'f2', tier: 'file', title: 'Auth', text: 'Tokens refresh in src/api/auth.ts only.' },
    { id: 'r9', tier: 'rule', title: 'Not a file item', text: 'Should not show.' },
    { id: 'n9', tier: 'repo', title: 'Repo item', text: 'Should not show either.' },
  ];

  test('asks once per folder per session and prints only unseen file items', async () => {
    // The session started in this repo (an empty start), so edits here only bring file-pinned items.
    const api = await fakeApi((req) => (req.body.arguments.files ? recallAnswer(fileSources) : recallAnswer([])));
    const data = tempDir('constella-data-');
    cleanup.push(data);
    try {
      const env = envFor(api.url, { data });
      const base = ccInput('PreToolUse');
      await runHook('start', { ...base, hook_event_name: 'SessionStart', source: 'startup' }, env);
      api.requests.length = 0;
      const edit = (file) => ({ ...base, tool_name: 'Edit', tool_input: { file_path: path.join(repo.dir, file), old_string: 'a', new_string: 'b' }, tool_use_id: 't' });

      const first = await runHook('file', edit('src/api/users.ts'), env);
      assertQuiet(first);
      const out = JSON.parse(first.stdout);
      assert.deepEqual(Object.keys(out), ['hookSpecificOutput']);
      assert.deepEqual(Object.keys(out.hookSpecificOutput).sort(), ['additionalContext', 'hookEventName']);
      assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse');
      const text = out.hookSpecificOutput.additionalContext;
      assert.ok(text.includes('[f1]') && text.includes('[f2]'));
      assert.ok(!text.includes('[r9]') && !text.includes('[n9]'));
      assert.ok(text.length <= 1500);
      assert.equal(api.requests.length, 1);
      assert.deepEqual(api.requests[0].body, {
        arguments: { mode: 'start', repo: 'acme/widget', files: ['src/api/users.ts'], limit: 6, scope: 'me', session_id: base.session_id },
      });

      const sameFolder = await runHook('file', edit('src/api/other.ts'), env);
      assertQuiet(sameFolder);
      assert.equal(sameFolder.stdout, '');
      assert.equal(api.requests.length, 1, 'no second call for the same folder');

      const otherFolder = await runHook('file', edit('src/ui/button.tsx'), env);
      assertQuiet(otherFolder);
      assert.equal(api.requests.length, 2, 'a new folder is asked');
      assert.equal(otherFolder.stdout, '', 'f1 and f2 were already shown, so nothing new');
    } finally {
      await api.close();
    }
  });

  test('items shown at session start are not repeated before an edit', async () => {
    const api = await fakeApi((req) => (req.body.arguments.files ? recallAnswer([{ id: 'f1', tier: 'file', text: 'seen' }, { id: 'f3', tier: 'file', text: 'new one' }]) : recallAnswer(SOURCES)));
    const data = tempDir('constella-data-');
    cleanup.push(data);
    try {
      const env = envFor(api.url, { data });
      const session = ccInput('SessionStart', { source: 'startup' });
      await runHook('start', session, env);
      const res = await runHook('file', { ...session, hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: path.join(repo.dir, 'src/api/x.ts'), content: '' } }, env);
      assertQuiet(res);
      const text = contextOf(res.stdout);
      assert.ok(text.includes('[f3]'));
      assert.ok(!text.includes('[f1]'));
    } finally {
      await api.close();
    }
  });

  test('a file outside the repo: nothing, no request', async () => {
    const api = await fakeApi(() => recallAnswer(fileSources));
    try {
      const res = await runHook('file', { ...ccInput('PreToolUse'), tool_name: 'Write', tool_input: { file_path: '/tmp/elsewhere/notes.md', content: '' } }, envFor(api.url));
      assertQuiet(res);
      assert.equal(res.stdout, '');
      assert.equal(api.requests.length, 0);
    } finally {
      await api.close();
    }
  });

  test('no key: nothing, no request', async () => {
    const api = await fakeApi(() => recallAnswer(fileSources));
    try {
      const res = await runHook('file', { ...ccInput('PreToolUse'), tool_name: 'Edit', tool_input: { file_path: path.join(repo.dir, 'src/a.ts') } }, envFor(api.url, { key: null }));
      assertQuiet(res);
      assert.equal(res.stdout, '');
      assert.equal(api.requests.length, 0);
    } finally {
      await api.close();
    }
  });

  test('server error, down or slow: nothing, exit 0, inside the 1.5 s budget', async () => {
    const slow = await fakeApi(() => ({ ...recallAnswer(fileSources), delayMs: 5000 }));
    const broken = await fakeApi(() => ({ status: 503, raw: 'oops' }));
    try {
      for (const url of [slow.url, broken.url, await deadUrl()]) {
        const res = await runHook('file', { ...ccInput('PreToolUse'), tool_name: 'Edit', tool_input: { file_path: path.join(repo.dir, 'src/a.ts') } }, envFor(url));
        assertQuiet(res);
        assert.equal(res.stdout, '');
        assert.ok(res.ms < 2100, `took ${res.ms} ms`);
      }
    } finally {
      await slow.close();
      await broken.close();
    }
  });

  test('never prints a permission decision', async () => {
    const api = await fakeApi(() => recallAnswer(fileSources));
    try {
      const res = await runHook('file', { ...ccInput('PreToolUse'), tool_name: 'Edit', tool_input: { file_path: path.join(repo.dir, 'src/b.ts') } }, envFor(api.url));
      assert.ok(!/permissionDecision|"decision"|"continue"/.test(res.stdout));
    } finally {
      await api.close();
    }
  });
});

describe('compact (PreCompact)', () => {
  test('Claude Code: plain text instructions for the summary', async () => {
    const res = await runHook('compact', ccInput('PreCompact', { trigger: 'auto' }), envFor(await deadUrl()));
    assertQuiet(res);
    assert.ok(res.stdout.includes('keep: the decisions made and why, what is done, what is next, the open questions'));
    assert.throws(() => JSON.parse(res.stdout));
  });
});

describe('the key never leaks', () => {
  test('not in stdout, stderr or the debug log, even with CONSTELLA_DEBUG=1 and errors', async () => {
    const api = await fakeApi((req) => (req.body.arguments.files ? { status: 500, raw: `echo ${FAKE_KEY}` } : recallAnswer(SOURCES)));
    const data = tempDir('constella-data-');
    cleanup.push(data);
    try {
      const env = envFor(api.url, { data, debug: true });
      const session = ccInput('SessionStart', { source: 'startup' });
      const outputs = [];
      outputs.push(await runHook('start', session, env));
      outputs.push(await runHook('file', { ...session, hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: path.join(repo.dir, 'src/a.ts') } }, env));
      outputs.push(await runHook('compact', { ...session, hook_event_name: 'PreCompact' }, env));
      outputs.push(await runHook('start', session, { ...env, CONSTELLA_API_URL: await deadUrl() }));
      for (const res of outputs) {
        assertQuiet(res);
        assert.ok(!res.stdout.includes(FAKE_KEY));
        assert.ok(!res.stdout.includes('SECRET'));
      }
      const log = fs.readFileSync(path.join(data, 'debug.log'), 'utf8');
      assert.ok(log.split('\n').filter(Boolean).length >= 4, 'debug lines were written');
      assert.ok(!log.includes(FAKE_KEY));
      assert.ok(!log.includes('SECRET'));
      for (const name of fs.readdirSync(path.join(data, 'sessions'))) {
        assert.ok(!fs.readFileSync(path.join(data, 'sessions', name), 'utf8').includes(FAKE_KEY));
      }
    } finally {
      await api.close();
    }
  });

  test('no debug log unless CONSTELLA_DEBUG=1', async () => {
    const data = tempDir('constella-data-');
    cleanup.push(data);
    await runHook('start', ccInput('SessionStart', { source: 'startup' }), envFor(await deadUrl(), { data }));
    assert.equal(fs.existsSync(path.join(data, 'debug.log')), false);
  });
});

describe('Phase 6 session lifecycle (/clear, compact, --resume, subagents, placeholders)', () => {
  const extractId = (text) => (text.match(/id="(handoff:[^"]+)"/) || [])[1] || '';

  test('parallel sessions get distinct handoff IDs, compaction & --resume keep theirs, /clear & subagents isolate', async () => {
    const api = await fakeApi(() => ({
      status: 200,
      body: {
        result: {
          sources: [{ id: 'r1', tier: 'rule', text: 'Run tests.' }],
          handoff_candidates: [{ id: 'prev-1', ref: 'prev-1', title: 'Prior Codex work', repos: ['acme/widget'], tool: 'codex', updated_at_ms: NOW - 1000 }],
        },
      },
    }));
    const data = tempDir('constella-lifecycle-');
    cleanup.push(data);
    try {
      const env = envFor(api.url, { data });
      const s1 = ccInput('SessionStart', { source: 'startup' });
      const s2 = ccInput('SessionStart', { source: 'startup' });

      const r1 = await runHook('start', s1, env);
      const r2 = await runHook('start', s2, env);
      const id1 = extractId(contextOf(r1.stdout));
      const id2 = extractId(contextOf(r2.stdout));
      assert.match(id1, /^handoff:claude-code:[0-9a-f]{24}$/);
      assert.match(id2, /^handoff:claude-code:[0-9a-f]{24}$/);
      assert.notEqual(id1, id2, 'two parallel sessions on the same branch get distinct handoff IDs');
      assert.ok(contextOf(r1.stdout).includes('Prior Codex work'), 'explicit candidate list surfaced');
      assert.ok(contextOf(r1.stdout).includes('memory_read(entry_id="<ref>")'), 'candidate block names memory_read');

      // Compaction and --resume keep the exact same session handoff ID.
      const rCompact = await runHook('start', { ...s1, source: 'compact' }, env);
      assert.equal(extractId(contextOf(rCompact.stdout)), id1);
      const rResume = await runHook('start', { ...s1, source: 'resume' }, env);
      assert.equal(extractId(contextOf(rResume.stdout)), id1);

      // /clear mints a fresh session handoff ID so pre-clear progress is never overwritten.
      const rClear = await runHook('start', { ...s1, source: 'clear' }, env);
      const idClear = extractId(contextOf(rClear.stdout));
      assert.notEqual(idClear, id1);
      assert.notEqual(api.requests.at(-1).body.arguments.session_id, s1.session_id);

      // Subagent / fork sharing parent session_id gets its own isolated handoff ID.
      const rSub = await runHook('start', { ...s2, subagent_id: 'worker-7' }, env);
      const idSub = extractId(contextOf(rSub.stdout));
      assert.notEqual(idSub, id2);
      assert.ok(api.requests.at(-1).body.arguments.session_id.includes('::sub:worker-7'));

      // Placeholder session_id ("default") is never sent as "default" and never collides across calls.
      const rDef1 = await runHook('start', { ...s2, session_id: 'default' }, env);
      const rDef2 = await runHook('start', { ...s2, session_id: 'default' }, env);
      assert.notEqual(extractId(contextOf(rDef1.stdout)), extractId(contextOf(rDef2.stdout)));
      assert.notEqual(api.requests.at(-1).body.arguments.session_id, 'default');
    } finally {
      await api.close();
    }
  });

  test('P1-4 & P2: old-server session_id retry, no-session file dedupe, subagent place guard, and handoff save guard', async () => {
    // 1. Pre-Phase-6 server returns empty sources without `handoff_candidates` when session_id is sent.
    const legacyApi = await fakeApi((req) => {
      if (req.body.arguments.session_id) {
        return { status: 200, body: { result: { sources: [] } } };
      }
      return { status: 200, body: { result: { sources: [{ id: 'r-old', tier: 'rule', text: 'Rule from pre-Phase-6 server.' }] } } };
    });
    const phase6EmptyApi = await fakeApi(() => ({
      status: 200,
      body: { result: { sources: [], handoff_candidates: [] } },
    }));
    const data = tempDir('constella-p6-fixes-');
    const outsideDir = tempDir('constella-outside-');
    cleanup.push(data, outsideDir);
    try {
      const legacyEnv = envFor(legacyApi.url, { data });
      const startOut = await runHook('start', ccInput('SessionStart', { source: 'startup' }), legacyEnv);
      assert.ok(contextOf(startOut.stdout).includes('Rule from pre-Phase-6 server.'));
      assert.equal(legacyApi.requests.length, 2, 'retries once without session_id against old server');
      assert.equal('session_id' in legacyApi.requests[1].body.arguments, false);

      // Phase 6 server with empty memories + empty `handoff_candidates: []` does NOT waste a retry!
      const p6Env = envFor(phase6EmptyApi.url, { data });
      await runHook('start', ccInput('SessionStart', { source: 'startup' }), p6Env);
      assert.equal(phase6EmptyApi.requests.length, 1, 'no extra retry against Phase 6 server');

      // 2. With no session_id, four edits in one folder trigger ONE recall, not four.
      const beforeReqs = phase6EmptyApi.requests.length;
      for (const fname of ['src/a.js', 'src/b.js', 'src/c.js', 'src/d.js']) {
        await runHook(
          'file',
          { hook_event_name: 'PreToolUse', cwd: repo.dir, tool_name: 'Edit', tool_input: { file_path: path.join(repo.dir, fname) } },
          p6Env,
        );
      }
      assert.equal(phase6EmptyApi.requests.length - beforeReqs, 1, '4 edits in same folder with no session_id trigger 1 recall');

      // 3. Subagent saving outside a repo is still asked where the memory applies when its session loaded a repo.
      const subStart = ccInput('SessionStart', { source: 'startup', subagent_id: 'sub-9' });
      await runHook('start', subStart, p6Env);
      const subSave = await runHook(
        'save',
        {
          hook_event_name: 'PreToolUse',
          session_id: subStart.session_id,
          subagent_id: 'sub-9',
          cwd: outsideDir,
          tool_name: 'mcp__constella__memory_add',
          tool_input: { text: 'Always check migrations.', kind: 'rule' },
        },
        p6Env,
      );
      const subDecision = JSON.parse(subSave.stdout);
      assert.equal(subDecision.hookSpecificOutput.permissionDecision, 'deny');
      assert.match(subDecision.hookSpecificOutput.permissionDecisionReason, /does not say where it applies/);

      // 4. Handoff save guard denies placeholder session_id, legacy branch ID, and cross-session replaces.
      for (const badInput of [
        { kind: 'handoff', text: 'x', session_id: 'default', places: [{ repo: 'acme/widget' }] },
        { kind: 'handoff', text: 'x', id: 'handoff:acme-widget@main', places: [{ repo: 'acme/widget' }] },
        { kind: 'handoff', text: 'x', replaces: 'other-session-ho', places: [{ repo: 'acme/widget' }] },
      ]) {
        const res = await runHook(
          'save',
          {
            hook_event_name: 'PreToolUse',
            session_id: subStart.session_id,
            cwd: repo.dir,
            tool_name: 'mcp__constella__memory_add',
            tool_input: badInput,
          },
          p6Env,
        );
        const parsed = JSON.parse(res.stdout);
        assert.equal(parsed.hookSpecificOutput.permissionDecision, 'deny');
      }
    } finally {
      await legacyApi.close();
      await phase6EmptyApi.close();
    }
  });
});
