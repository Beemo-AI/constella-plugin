import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import defaultExport, {
  PLUGIN_ID,
  createConstellaPlugin,
  resolveConfig,
  formatStartBlock,
  formatTurnRecallBlock,
  TranscriptManager,
} from '../opencode/index.mjs';
import { START_CAP } from '../opencode/format.mjs';
import { parseJsonc, setUpOpenCode, withOpenCodePlugin } from '../scripts/lib/tools.mjs';
import { writeCredentials } from '../scripts/lib/credentials.mjs';

/** Start a local HTTP server that records requests and delegates responses to `handler`. */
async function startMockServer(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        body = raw;
      }
      const entry = {
        method: req.method,
        url: req.url,
        headers: req.headers,
        body,
      };
      requests.push(entry);
      const reply = handler(entry);
      res.statusCode = reply.status ?? 200;
      res.setHeader('content-type', 'application/json');
      res.end(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body ?? {}));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** Build a realistic mock OpenCode v2 `ctx` supporting tools, context hook, tool.hook, and event stream. */
function makeMockV2Context(options = {}) {
  const registeredTools = new Map();
  const sessionHooks = new Map();
  const toolHooks = new Map();
  const eventQueue = [];
  let waitResolve = null;
  let streamClosed = false;

  const ctx = {
    options,
    location: { directory: options.directory || '' },
    tool: {
      async transform(fn) {
        fn({
          add(spec) {
            registeredTools.set(spec.name, spec);
          },
        });
      },
      async hook(name, fn) {
        toolHooks.set(name, fn);
      },
    },
    session: {
      async hook(name, fn) {
        sessionHooks.set(name, fn);
      },
    },
    event: {
      subscribe({ signal }) {
        if (signal) {
          signal.addEventListener('abort', () => {
            streamClosed = true;
            if (waitResolve) {
              const r = waitResolve;
              waitResolve = null;
              r();
            }
          });
        }
        return {
          async *[Symbol.asyncIterator]() {
            while (!streamClosed || eventQueue.length > 0) {
              if (eventQueue.length > 0) {
                yield eventQueue.shift();
                continue;
              }
              if (streamClosed) break;
              await new Promise((resolve) => {
                waitResolve = resolve;
              });
            }
          },
        };
      },
    },
  };

  return {
    ctx,
    tools: registeredTools,
    sessionHooks,
    toolHooks,
    pushEvent(evt) {
      eventQueue.push(evt);
      if (waitResolve) {
        const r = waitResolve;
        waitResolve = null;
        r();
      }
    },
    closeEvents() {
      streamClosed = true;
      if (waitResolve) {
        const r = waitResolve;
        waitResolve = null;
        r();
      }
    },
  };
}

test('OpenCode v2 default export exposes id and setup', () => {
  assert.equal(defaultExport.id, PLUGIN_ID);
  assert.equal(typeof defaultExport.setup, 'function');
});

test('no-repo session start loads once, stays byte-identical across turns (prompt cache), and supports non-code places', async () => {
  const srv = await startMockServer((req) => {
    if (req.url === '/platform/v1/users/user_alice/tools/memory_recall') {
      return {
        body: {
          result: {
            sources: [
              {
                id: 'ho-acme',
                tier: 'handoff',
                kind: 'handoff',
                scope: 'me',
                title: 'Acme Handoff',
                text: 'Goal: finalize shortlist. Next: send panel invites.',
                actor: { person: 'user_alice', agent: 'opencode' },
              },
              {
                id: 'rule-1',
                tier: 'rule',
                kind: 'rule',
                scope: 'Recruiting',
                title: 'UI Architecture Exercise',
                text: 'Always run the 45-min UI architecture exercise.',
              },
              {
                id: 'idx-1',
                tier: 'index',
                kind: 'fact',
                title: 'Comp Band Q4',
                text: 'Senior Frontend band is 180k-210k.',
              },
            ],
          },
        },
      };
    }
    return { status: 404, body: { detail: { code: 'not_found', message: 'unexpected' } } };
  });

  try {
    const { ctx, tools, sessionHooks } = makeMockV2Context({
      apiUrl: srv.baseUrl,
      token: 'cps_secret_alice_token',
      userId: 'user_alice',
      workspaceId: 'ws_recruiting',
      repo: '', // explicitly non-code session
      places: [{ kind: 'role', key: 'senior-frontend' }],
      recallMode: 'hybrid',
      uploadMode: 'end',
    });

    const plugin = createConstellaPlugin();
    const handle = await plugin.setup(ctx);

    // All v2 tools registered
    assert.deepEqual(
      [...tools.keys()].sort(),
      ['constella_conflicts', 'constella_fetch', 'constella_forget', 'constella_read', 'constella_recall', 'constella_resolve', 'constella_save', 'constella_upload_session']
    );

    const contextHook = sessionHooks.get('context');
    assert.equal(typeof contextHook, 'function');

    // Turn 1
    const turn1 = {
      sessionId: 'oc_sess_1',
      system: [],
      messages: [{ role: 'user', content: 'Let us review Acme candidates.' }],
    };
    await contextHook(turn1);

    // Turn 2
    const turn2 = {
      sessionId: 'oc_sess_1',
      system: [],
      messages: [
        { role: 'user', content: 'Let us review Acme candidates.' },
        { role: 'assistant', content: 'Sure, checking shortlist.' },
        { role: 'user', content: 'What is our UI exercise rule?' },
      ],
    };
    await contextHook(turn2);

    // Session start recall was called ONLY ONCE (prompt-cache safe & low latency).
    assert.equal(srv.requests.length, 1);
    const req = srv.requests[0];
    assert.equal(req.headers.authorization, 'Bearer cps_secret_alice_token');
    assert.equal(req.headers['x-constella-client'], 'opencode');
    // No `limit`: only then does the server bring an app's user everything that applies.
    assert.deepEqual(req.body.arguments, {
      mode: 'start',
      scope: 'all',
      session_id: 'oc_sess_1',
      places: [{ kind: 'role', key: 'senior-frontend' }],
    });
    assert.equal('repo' in req.body.arguments, false);

    // Exact same static system block injected on Turn 1 and Turn 2.
    assert.equal(turn1.system.length, 1);
    assert.equal(turn2.system.length, 1);
    assert.equal(turn1.system[0].text, turn2.system[0].text);
    assert.match(turn1.system[0].text, /## Last Handoff/);
    assert.match(turn1.system[0].text, /UI Architecture Exercise/);
    assert.match(turn1.system[0].text, /Comp Band Q4/);
    assert.match(turn1.system[0].text, /\[id:idx-1\]/);
    assert.match(turn1.system[0].text, /https:\/\/www\.constella\.app\/dev\/docs/);
    assert.match(turn1.system[0].text, /remember.*forget.*update.*not implementation-related/i);
    assert.doesNotMatch(turn1.system[0].text, /cps_secret_alice_token/);

    await handle.dispose();
  } finally {
    await srv.close();
  }
});

test('a conflict appears once, fetches only its choices and requires a clear pick in the right workspace', async () => {
  const scope = 'team:acme';
  const conflict_id = 'd1';
  const choice_token = 'version-1';
  const open = { conflict_id, status: 'open', held: [{id: 'a', text: 'pnpm'}], competing: [{id: 'b', text: 'npm'}], choice_token, can_resolve: true };
  const srv = await startMockServer(req => {
    if (req.url.endsWith('/tools/memory_recall')) {
      return { body: { result: { sources: [
        { id: 'a', scope_kind: 'team', conflict_scope: scope, open_disputes: [{ dispute_id: conflict_id, status: 'open' }] },
        { id: 'b', scope_kind: 'team', conflict_scope: 'team:elsewhere', open_disputes: [{ dispute_id: 'other-id', status: 'open' }] },
      ] } } };
    }
    if (req.url.endsWith('/tools/memory_conflicts')) return { body: { result: { scope, conflicts: [open] } } };
    if (req.body.arguments.choice_token === 'old') return { status: 409, body: { detail: { code: 'stale_choice' } } };
    return { body: { result: { scope, conflict_id, status: 'resolved', resolution: 'adopt_competing' } } };
  });
  const { ctx, sessionHooks, tools } = makeMockV2Context({ apiUrl: srv.baseUrl, token: 'cps_fake', userId: 'alice', workspaceId: 'acme', repo: 'acme/site' });
  const handle = await createConstellaPlugin().setup(ctx);
  try {
    const first = { sessionId: 'one', system: [] };
    const next = { sessionId: 'one', system: [] };
    await sessionHooks.get('context')(first);
    await sessionHooks.get('context')(next);
    assert.equal(first.system[0].text, next.system[0].text);
    assert.match(first.system[1].text, /constella_conflicts\(scope="team:acme", conflict_id="d1"\)/);
    assert.doesNotMatch(JSON.stringify(first), /other-id/);
    assert.equal(next.system.length, 1);
    assert.equal(srv.requests.length, 1, 'automatic recall never lists conflicts');
    const read = await tools.get('constella_conflicts').execute({ scope, conflict_id });
    assert.deepEqual(JSON.parse(read.content).conflicts, [open]);
    assert.deepEqual(srv.requests[1].body, { arguments: { scope, conflict_id } });
    const resolve = async args => JSON.parse((await tools.get('constella_resolve').execute(args)).content);
    const pick = { scope, conflict_id, resolution: 'adopt_competing', choice_token };
    assert.equal((await resolve(pick)).ok, false);
    assert.equal((await resolve({ ...pick, scope: 'team:elsewhere', confirm: true })).ok, false);
    assert.equal(srv.requests.length, 2);
    assert.equal((await resolve({ ...pick, choice_token: 'old', confirm: true })).error, 'stale_choice');
    assert.equal(srv.requests.length, 3, 'a stale choice is not retried');
    assert.equal((await resolve({ ...pick, confirm: true })).status, 'resolved');
    assert.equal(srv.requests[3].url, '/platform/v1/users/alice/tools/memory_resolve');
    assert.deepEqual(srv.requests[3].body, { arguments: pick, approved: true });
  } finally {
    await handle.dispose();
    await srv.close();
  }
});

test('OpenCode outside Git only asks about conflicts in configured code places', async () => {
  const places = [{ repo: 'acme/site' }];
  const srv = await startMockServer(() => ({ body: { result: {
    sources: ['acme/site', 'acme/other'].map((repo, i) => ({
      id: 'item' + i, scope_kind: 'personal', places: [{ repo }], text: 'Example.',
      open_disputes: [{ dispute_id: 'choice' + i, status: 'open' }],
    })),
  } } }));
  const { ctx, sessionHooks } = makeMockV2Context({ apiUrl: srv.baseUrl, token: 'cps_fake', userId: 'alice', repo: '', places });
  const handle = await createConstellaPlugin().setup(ctx);
  try {
    const start = { sessionId: 'one', system: [] };
    await sessionHooks.get('context')(start);
    assert.deepEqual(srv.requests[0].body.arguments.places, places);
    const hints = start.system.slice(1).map(part => part.text).join('\n');
    assert.match(hints, /constella_conflicts\(scope="me", conflict_id="choice0"\)/);
    assert.doesNotMatch(hints, /choice1/);
  } finally {
    await handle.dispose();
    await srv.close();
  }
});

test('OpenCode read and save replies distinguish a confirmed write from an open conflict', async () => {
  const item = { scopeKind: 'personal', conflict_scope: 'me', openDisputes: [{ disputeId: 'same', status: 'open' }] };
  const srv = await startMockServer(req => {
    const result = req.url.endsWith('/memory_read') ? item
      : req.body.arguments.text === 'queued' ? { ...item, status: 'to_confirm', commit_status: 'pending' }
      : { scope: 'me', status: 'saved', commit_status: 'already_applied' };
    return { body: { result } };
  });
  const { ctx, tools } = makeMockV2Context({ apiUrl: srv.baseUrl, token: 'cps_fake', userId: 'alice', repo: '' });
  const handle = await createConstellaPlugin().setup(ctx);
  try {
    const run = async (tool, args) => JSON.parse((await tools.get(tool).execute(args, {sessionId: 'one'})).content);
    const pending = await run('constella_save', { text: 'queued' });
    assert.match(pending.agent_hint, /constella_conflicts\(scope="me", conflict_id="same"\)/);
    assert.doesNotMatch(pending.agent_hint, /Saved /);
    assert.equal((await run('constella_read', { id: 'entry' })).agent_hint, undefined);
    assert.match((await run('constella_save', { text: 'done' })).agent_hint, /Saved decision to Constella/);
    assert.equal(srv.requests.length, 3);
  } finally {
    await handle.dispose();
    await srv.close();
  }
});

test('tools: constella_recall, constella_fetch, and constella_save route workspace scope, actor provenance, and places', async () => {
  const srv = await startMockServer((req) => {
    if (req.url.endsWith('/tools/memory_recall')) {
      return { body: { result: { sources: [{ id: 'm-1', title: 'Panel rubric', text: '3 rounds' }] } } };
    }
    if (req.url.endsWith('/tools/notes_read')) {
      return { body: { result: { id: 'm-1', title: 'Panel rubric', content: 'Full 3-round rubric text' } } };
    }
    if (req.url.endsWith('/tools/memory_add')) {
      return { body: { result: { id: 'rule-rubric', ref: 'pt-1', updated: false } } };
    }
    if (req.url.endsWith('/tools/memory_forget')) {
      return { body: { result: { id: 'rule-rubric', forgotten: true, retired: true } } };
    }
    return { status: 404, body: {} };
  });

  try {
    const { ctx, tools } = makeMockV2Context({
      apiUrl: srv.baseUrl,
      token: 'cps_alice',
      userId: 'user_alice',
      workspaceId: 'ws_recruiting',
      repo: '',
    });

    const handle = await createConstellaPlugin().setup(ctx);

    const rRecall = await tools.get('constella_recall').execute(
      { query: 'panel rubric', scope: 'workspace', places: [{ kind: 'role', key: 'senior-frontend' }] },
      { sessionId: 'oc_sess_2' }
    );
    assert.equal(JSON.parse(rRecall.content).ok, true);
    assert.equal(srv.requests[0].body.arguments.scope, 'team:ws_recruiting');

    const rFetch = await tools.get('constella_fetch').execute({ id: 'm-1' }, { sessionId: 'oc_sess_2' });
    assert.equal(JSON.parse(rFetch.content).content, 'Full 3-round rubric text');

    const rSave = await tools.get('constella_save').execute(
      {
        text: 'Always require a live portfolio review.',
        title: 'Portfolio Required',
        kind: 'rule',
        scope: 'workspace',
        places: [{ kind: 'role', key: 'senior-frontend' }],
      },
      { sessionId: 'oc_sess_2' }
    );
    assert.equal(JSON.parse(rSave.content).ok, true);
    const saveArgs = srv.requests[2].body.arguments;
    assert.equal(saveArgs.to, 'team:ws_recruiting');
    assert.equal(saveArgs.agent, 'opencode');
    assert.equal(saveArgs.session_id, 'oc_sess_2');
    assert.deepEqual(saveArgs.places, [{ kind: 'role', key: 'senior-frontend' }]);

    const rForget = await tools.get('constella_forget').execute(
      { id: 'rule-rubric', scope: 'workspace', because: 'replaced by new rubric' },
      { sessionId: 'oc_sess_2' }
    );
    assert.equal(JSON.parse(rForget.content).ok, true);
    const forgetArgs = srv.requests[3].body.arguments;
    assert.deepEqual(forgetArgs, { id: 'rule-rubric', to: 'team:ws_recruiting', because: 'replaced by new rubric' });

    await handle.dispose();
  } finally {
    await srv.close();
  }
});

test('uploadMode="end" (default) ignores session.idle and uploads full scrubbed transcript ONCE on session.deleted', async () => {
  const srv = await startMockServer((req) => {
    if (req.url.startsWith('/platform/v1/users/user_alice/ingest')) {
      return { status: 202, body: { job_id: 'ing_1', status: 'queued', box: 'me' } };
    }
    return { body: { result: { sources: [] } } };
  });

  try {
    const scrubbedCalls = [];
    const { ctx, sessionHooks } = makeMockV2Context({
      apiUrl: srv.baseUrl,
      token: 'cps_alice',
      userId: 'user_alice',
      workspaceId: 'ws_recruiting',
      repo: '',
      recallMode: 'tools',
      uploadMode: 'end',
      beforeUpload: async (payload) => {
        scrubbedCalls.push(payload);
        return {
          ...payload,
          messages: payload.messages.map((m) => ({
            ...m,
            content: m.content.replace(/SECRET-123/g, '[REDACTED]'),
          })),
        };
      },
    });

    const handle = await createConstellaPlugin().setup(ctx);
    const contextHook = sessionHooks.get('context');

    await contextHook({
      sessionId: 'oc_sess_end',
      system: [],
      messages: [
        { role: 'user', content: 'Candidate token SECRET-123 passed screen.' },
        { role: 'assistant', content: 'Logged screen pass.' },
      ],
    });

    // `session.idle` must NOT upload when `uploadMode === "end"`.
    await handle.handleEvent({ type: 'session.idle', sessionId: 'oc_sess_end' });
    assert.equal(srv.requests.length, 0);

    // `session.deleted` uploads the FULL scrubbed transcript ONCE with NO `chunk_seq`.
    await handle.handleEvent({ type: 'session.deleted', sessionId: 'oc_sess_end' });
    assert.equal(scrubbedCalls.length, 1);
    assert.equal(srv.requests.length, 1);
    const ing = srv.requests[0];
    assert.equal(ing.url, '/platform/v1/users/user_alice/ingest?sync=false');
    assert.equal(ing.body.session_id, 'oc_sess_end');
    assert.equal('chunk_seq' in ing.body, false);
    assert.equal(ing.body.agent, 'opencode');
    assert.equal(ing.body.messages.length, 2);
    assert.equal(ing.body.messages[0].content, 'Candidate token [REDACTED] passed screen.');

    await handle.dispose();
  } finally {
    await srv.close();
  }
});

test('uploadMode="incremental" sends ONLY new turns with monotonically increasing chunk_seq on session.idle', async () => {
  const srv = await startMockServer((req) => {
    if (req.url.startsWith('/platform/v1/users/user_alice/ingest')) {
      return { status: 202, body: { job_id: 'ing_inc', status: 'queued', box: 'me' } };
    }
    return { body: { result: { sources: [] } } };
  });

  try {
    const { ctx, sessionHooks } = makeMockV2Context({
      apiUrl: srv.baseUrl,
      token: 'cps_alice',
      userId: 'user_alice',
      repo: '',
      recallMode: 'tools',
      uploadMode: 'incremental',
      minIncrementalMessages: 2,
    });

    const handle = await createConstellaPlugin().setup(ctx);
    const contextHook = sessionHooks.get('context');

    const msgs = [
      { role: 'user', content: 'Turn 1 question' },
      { role: 'assistant', content: 'Turn 1 answer' },
    ];
    await contextHook({ sessionId: 'oc_inc', system: [], messages: msgs });
    await handle.handleEvent({ type: 'session.idle', sessionId: 'oc_inc' });

    // Second idle with NO new messages -> must NOT re-send!
    await handle.handleEvent({ type: 'session.idle', sessionId: 'oc_inc' });

    // Add 2 more turns -> sends ONLY turns 3-4 as chunk_seq=2!
    const msgs2 = [
      ...msgs,
      { role: 'user', content: 'Turn 2 question' },
      { role: 'assistant', content: 'Turn 2 answer' },
    ];
    await contextHook({ sessionId: 'oc_inc', system: [], messages: msgs2 });
    await handle.handleEvent({ type: 'session.idle', sessionId: 'oc_inc' });

    assert.equal(srv.requests.length, 2);
    assert.equal(srv.requests[0].body.chunk_seq, 1);
    assert.deepEqual(
      srv.requests[0].body.messages.map((m) => m.content),
      ['Turn 1 question', 'Turn 1 answer']
    );
    assert.equal(srv.requests[1].body.chunk_seq, 2);
    assert.deepEqual(
      srv.requests[1].body.messages.map((m) => m.content),
      ['Turn 2 question', 'Turn 2 answer']
    );

    await handle.dispose();
  } finally {
    await srv.close();
  }
});

test('recallMode="every_turn" appends compact turn recall and skips IDs already shown at start', async () => {
  const srv = await startMockServer((req) => {
    if (req.body?.arguments?.mode === 'start') {
      return {
        body: {
          result: {
            sources: [{ id: 'rule-1', tier: 'rule', kind: 'rule', title: 'Rule 1', text: 'Always do X.' }],
          },
        },
      };
    }
    return {
      body: {
        result: {
          sources: [
            { id: 'rule-1', kind: 'rule', title: 'Rule 1', text: 'Duplicate of start' },
            { id: 'fact-2', kind: 'fact', title: 'Acme Budget', text: 'Acme budget is 200k.' },
          ],
        },
      },
    };
  });

  try {
    const { ctx, sessionHooks } = makeMockV2Context({
      apiUrl: srv.baseUrl,
      token: 'cps_alice',
      userId: 'user_alice',
      repo: '',
      recallMode: 'every_turn',
    });

    const handle = await createConstellaPlugin().setup(ctx);
    const contextHook = sessionHooks.get('context');

    const evt = {
      sessionId: 'oc_turn',
      system: [],
      messages: [{ role: 'user', content: 'What is Acme budget?' }],
    };
    await contextHook(evt);

    assert.equal(srv.requests.length, 2);
    assert.equal(evt.system.length, 2);
    assert.match(evt.system[0].text, /<constella-memory>/);
    assert.match(evt.system[1].text, /<constella-turn-recall>/);
    assert.match(evt.system[1].text, /Acme budget is 200k/);
    assert.doesNotMatch(evt.system[1].text, /Duplicate of start/);

    await handle.dispose();
  } finally {
    await srv.close();
  }
});

test('beforeUpload returning null skips upload cleanly; server 500 fails open without leaking token', async () => {
  const srv = await startMockServer(() => ({
    status: 500,
    body: { detail: { code: 'boom', message: 'server error' } },
  }));

  try {
    const { ctx, sessionHooks, tools } = makeMockV2Context({
      apiUrl: srv.baseUrl,
      token: 'cps_never_leak_me',
      userId: 'user_alice',
      repo: '',
      recallMode: 'hybrid',
      uploadMode: 'end',
      beforeUpload: async () => null,
    });

    const handle = await createConstellaPlugin().setup(ctx);
    const contextHook = sessionHooks.get('context');

    // Context hook falls back gracefully on 500 and never leaks the token.
    const evt = {
      sessionId: 'oc_err',
      system: [],
      messages: [{ role: 'user', content: 'Sensitive medical info' }],
    };
    await contextHook(evt);
    assert.equal(evt.system.length, 1);
    assert.match(evt.system[0].text, /Constella memory tools are available/);
    assert.doesNotMatch(evt.system[0].text, /cps_never_leak_me/);

    // Explicit upload tool respects `beforeUpload() => null` and makes NO ingest request.
    const beforeCount = srv.requests.length;
    const up = await tools.get('constella_upload_session').execute({}, { sessionId: 'oc_err' });
    const parsed = JSON.parse(up.content);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.skipped, true);
    assert.equal(parsed.reason, 'skipped_by_scrubber');
    assert.equal(srv.requests.length, beforeCount);

    await handle.dispose();
  } finally {
    await srv.close();
  }
});

test('resolveConfig falls back to env vars', () => {
  const cfg = resolveConfig({}, {
    CONSTELLA_SESSION_TOKEN: 'cps_env',
    CONSTELLA_USER_ID: 'u_env',
    CONSTELLA_WORKSPACE_ID: 'ws_env',
    CONSTELLA_RECALL_MODE: 'every_turn',
    CONSTELLA_UPLOAD_MODE: 'incremental',
    CONSTELLA_DEFAULT_PLACES: '[{"kind":"client","key":"acme"}]',
  });
  assert.equal(cfg.token, 'cps_env');
  assert.equal(cfg.userId, 'u_env');
  assert.equal(cfg.workspaceId, 'ws_env');
  assert.equal(cfg.recallMode, 'every_turn');
  assert.equal(cfg.uploadMode, 'incremental');
  assert.deepEqual(cfg.defaultPlaces, [{ kind: 'client', key: 'acme' }]);

  assert.equal(typeof TranscriptManager, 'function');
});

test("a person's own account asks for the most the server gives a person", async () => {
  const srv = await startMockServer(() => ({ body: { result: { sources: [], handoff_candidates: [] } } }));
  try {
    const { ctx, sessionHooks } = makeMockV2Context({ apiUrl: srv.baseUrl, token: 'csk_me', repo: '' });
    const handle = await createConstellaPlugin().setup(ctx);
    await sessionHooks.get('context')({ sessionId: 'oc_me', system: [], messages: [] });
    assert.equal(srv.requests[0].url, '/platform/v1/me/tools/memory_recall');
    // Without a `limit` the server gives a person only 20.
    assert.deepEqual(srv.requests[0].body.arguments, { mode: 'start', scope: 'me', limit: 100, session_id: 'oc_me' });
    await handle.dispose();
  } finally {
    await srv.close();
  }
});

test('session start shows every memory in full: all 500, a long rule, and the whole handoff', () => {
  const handoff = `Goal: fill the role\n${'Done: one more call. '.repeat(200)}\nNext: send the offer`;
  const rule = `${'Ask about shifts first. '.repeat(100)}Never on Sundays`;
  const habits = Array.from({ length: 500 }, (_, i) => ({
    id: `m-${i}`, tier: 'index', kind: 'preference', title: '', text: `Habit ${i}: ${'x'.repeat(250)} end of ${i}`,
  }));
  const { text, shownIds } = formatStartBlock({
    sources: [
      { id: 'ho', tier: 'handoff', kind: 'handoff', text: handoff },
      { id: 'r', tier: 'rule', kind: 'rule', title: 'Shifts', text: rule },
      ...habits,
    ],
  });
  assert.match(text, /Next: send the offer/);
  assert.match(text, /Never on Sundays/);
  for (const h of habits) assert.ok(text.includes(h.text), `${h.id} is not in full`);
  assert.equal(shownIds.size, 502);
  assert.doesNotMatch(text, /omitted/);
});

test('a memory the server shortened ends in "…", so the agent knows there is more to fetch', () => {
  // The server sends at most 4,000 characters of one memory, and says so with `truncated`.
  const { text } = formatStartBlock({
    sources: [
      { id: 'ho', tier: 'handoff', kind: 'handoff', text: 'Goal: fill the role\nDone: one more', truncated: true },
      { id: 'r', tier: 'rule', kind: 'rule', text: 'Ask about shifts', truncated: true },
      { id: 'whole', tier: 'index', kind: 'preference', text: 'Short calls.', truncated: false },
    ],
  });
  assert.match(text, /^Done: one more\u2026$/m);
  assert.match(text, /Ask about shifts\u2026 \[id:r\]/);
  assert.match(text, /Short calls\. \[id:whole\]/);
  assert.match(text, /`constella_fetch` with an item `id` to read the rest of a memory that ends in "\u2026"/);
});

test('past the safety stop, very long memories shrink and none of the short ones behind them go missing', () => {
  const size = (value) => Buffer.byteLength(value, 'utf8');
  for (const letter of ['x', '\u8ad6']) {
    const documents = Array.from({ length: 6 }, (_, i) => ({ id: `doc-${i}`, tier: 'index', kind: 'fact', text: letter.repeat(50000) }));
    const habits = Array.from({ length: 300 }, (_, i) => ({ id: `m-${i}`, tier: 'index', kind: 'preference', text: `Habit number ${i}.` }));
    const { text, shownIds } = formatStartBlock({ sources: [...documents, ...habits] });
    // In bytes: a Japanese text has about four times the tokens of an English one of the same length.
    assert.ok(size(text) <= START_CAP, `${size(text)} bytes`);
    assert.ok(text.includes(letter.repeat(50000)), 'the first one still fits in full');
    assert.match(text, new RegExp(`${letter}\u2026 \\[id:doc-5\\]`));
    for (const h of habits) assert.ok(text.includes(h.text), `${h.id} went missing`);
    assert.equal(shownIds.size, 306);
    assert.doesNotMatch(text, /omitted/);
  }
});

test('session start says so when there are more memories than it shows', () => {
  const one = { id: 'm', kind: 'fact', text: 'Acme pays 32 an hour.' };
  assert.doesNotMatch(formatStartBlock({ sources: [one] }).text, /omitted/);
  assert.match(formatStartBlock({ sources: [one], more: true }).text, /\(More memories omitted; call constella_recall to search\.\)/);

  const tooMany = Array.from({ length: 1000 }, (_, i) => ({ id: `m-${i}`, kind: 'fact', text: `${i} ${'x'.repeat(400)}` }));
  const count = (result) => Number(formatStartBlock(result).text.match(/\((\d+)\+? more memories omitted; call constella_recall/)[1]);
  assert.equal(count({ sources: tooMany }), 1000 - formatStartBlock({ sources: tooMany }).shownIds.size);
  assert.match(formatStartBlock({ sources: tooMany, more: true }).text, /\(\d+\+ more memories omitted;/);
});

test('the recall on every turn keeps its small size', () => {
  const sources = Array.from({ length: 10 }, (_, i) => ({ id: `m-${i}`, kind: 'fact', text: `${i} ${'x'.repeat(500)}` }));
  const { text } = formatTurnRecallBlock({ sources });
  assert.ok(text.length <= 1200);
  assert.match(text, /x\u2026 \[id:m-0\]/);
});

test('OpenCode cannot redirect a personal or session key by changing the API URL', () => {
  const apiUrl = 'https://different.example';
  for (const key of ['CONSTELLA_API_KEY', 'CONSTELLA_SESSION_TOKEN', 'CONSTELLA_TOKEN']) {
    assert.equal(resolveConfig({ apiUrl }, { [key]: 'test-key' }).token, '');
    assert.equal(resolveConfig({ apiUrl, token: 'test-key' }, { [key]: 'test-key' }).token, '');
    assert.equal(resolveConfig({}, { [key]: 'test-key', CONSTELLA_API_URL: apiUrl }).token, '');
  }
  assert.equal(resolveConfig({ token: 'test-key' }, { CONSTELLA_API_URL: apiUrl }).token, '');
  assert.equal(resolveConfig({ apiUrl: 'https://fastfind.app' }, { CONSTELLA_API_KEY: 'test-key' }).token, 'test-key');
});

test('OpenCode does not combine a factory token with a project server or vice versa', async () => {
  const server = { apiUrl: 'https://different.example' };
  const token = { token: 'test-key' };
  for (const [options, project] of [[token, server], [server, token]]) {
    const handle = await createConstellaPlugin(options).setup({ options: { ...project, env: {} } });
    assert.ok(!handle.config.token || handle.config.apiUrl !== server.apiUrl);
    await handle.dispose();
  }
});

test('resolveConfig reads ~/.constella/credentials.json in personal mode only and respects same-server guard', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'constella-oc-cred-'));
  try {
    const env = { CONSTELLA_HOME: dir };
    writeCredentials({ api_key: 'csk_saved_personal_key', api_url: 'https://api.constella.app' }, env);

    // Personal mode (no userId, no env token) -> uses saved personal key + api_url.
    const cfg = resolveConfig({}, env);
    assert.equal(cfg.token, 'csk_saved_personal_key');
    assert.equal(cfg.apiUrl, 'https://api.constella.app');

    // Different server -> saved key is NEVER handed out.
    const otherSrv = resolveConfig({ apiUrl: 'http://127.0.0.1:9999' }, env);
    assert.equal(otherSrv.token, '');
    assert.equal(resolveConfig({ apiUrl: 'https://different.example', token: cfg.token }, env).token, '');

    // Platform mode (`userId` set) -> never sends personal `csk_` key to `/users/{uid}`.
    const plat = resolveConfig({ userId: 'user_alice' }, env);
    assert.equal(plat.token, '');
    assert.equal(resolveConfig({ userId: 'user_alice', token: cfg.token }, env).token, '');
    assert.equal(resolveConfig({ userId: 'user_alice' }, { ...env, CONSTELLA_API_KEY: cfg.token }).token, '');
    assert.equal(resolveConfig({ userId: 'user_alice', token: 'cps_workspace' }, env).token, 'cps_workspace');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('parseJsonc, withOpenCodePlugin, and setUpOpenCode install plugin cleanly without writing secrets', async () => {
  const parsed = parseJsonc(`{
    // comment with url https://example.com
    "$schema": "https://opencode.ai/config.json",
    /* block comment */
    "plugins": ["other-plugin",],
  }`);
  assert.equal(parsed.$schema, 'https://opencode.ai/config.json');
  assert.deepEqual(parsed.plugins, ['other-plugin']);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'constella-oc-setup-'));
  try {
    const constellaHome = path.join(dir, 'constella');
    const opencodeHome = path.join(dir, 'opencode');
    fs.mkdirSync(opencodeHome, { recursive: true });
    fs.writeFileSync(
      path.join(opencodeHome, 'opencode.jsonc'),
      `{\n  // keep my existing plugin\n  "plugins": ["opencode-wakatime"]\n}\n`
    );

    const env = { CONSTELLA_HOME: constellaHome, CONSTELLA_OPENCODE_HOME: opencodeHome, PATH: '/usr/bin:/bin' };
    const r1 = await setUpOpenCode({ env });
    assert.equal(r1.state, 'ok');

    // Plugin files copied into stable ~/.constella/opencode-plugin folder, and self-contained (importable outside repo).
    const installedDir = path.join(constellaHome, 'opencode-plugin');
    assert.equal(fs.existsSync(path.join(installedDir, 'index.mjs')), true);
    assert.equal(fs.existsSync(path.join(installedDir, 'client.mjs')), true);
    assert.equal(fs.existsSync(path.join(installedDir, 'feedback.mjs')), true);
    const { pathToFileURL } = await import('node:url');
    const loaded = await import(pathToFileURL(path.join(installedDir, 'index.mjs')).href);
    assert.equal(loaded.default.id, 'constella-memory');
    assert.equal(typeof loaded.default.setup, 'function');

    // Config preserves existing plugin, uses OpenCode v2 `{ package: "file://...", options }` schema, and writes ZERO keys.
    const cfg1 = JSON.parse(fs.readFileSync(path.join(opencodeHome, 'opencode.jsonc'), 'utf8'));
    assert.equal(cfg1.plugins.length, 2);
    assert.equal(cfg1.plugins[0], 'opencode-wakatime');
    assert.equal(cfg1.plugins[1].package, pathToFileURL(installedDir).href);
    assert.equal('id' in cfg1.plugins[1], false);
    assert.equal('source' in cfg1.plugins[1], false);
    assert.equal('token' in (cfg1.plugins[1].options || {}), false);

    // Running setup a second time is idempotent (still 2 plugins, preserves custom user options).
    cfg1.plugins[1].options.recallMode = 'every_turn';
    fs.writeFileSync(path.join(opencodeHome, 'opencode.jsonc'), JSON.stringify(cfg1, null, 2));
    const r2 = await setUpOpenCode({ env });
    assert.equal(r2.state, 'ok');
    const cfg2 = JSON.parse(fs.readFileSync(path.join(opencodeHome, 'opencode.jsonc'), 'utf8'));
    assert.equal(cfg2.plugins.length, 2);
    assert.equal(cfg2.plugins[1].package, pathToFileURL(installedDir).href);
    assert.equal(cfg2.plugins[1].options.recallMode, 'every_turn');

    // Migrating legacy `{ id: 'constella-memory', source: '...' }` entries preserves options and upgrades schema.
    const migrated = withOpenCodePlugin(
      { plugins: ['foo', { id: 'constella-memory', source: '/old/path', options: { recallMode: 'tools' } }] },
      installedDir,
    );
    assert.equal(migrated.plugins.length, 2);
    assert.equal(migrated.plugins[1].package, pathToFileURL(installedDir).href);
    assert.equal(migrated.plugins[1].options.recallMode, 'tools');
    assert.equal('source' in migrated.plugins[1], false);

    // Helper check
    const dedup = withOpenCodePlugin({ plugins: ['constella-memory', 'foo'] }, '/tmp/p');
    assert.equal(dedup.plugins.length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('OpenCode treats detected repositories as hints and permits a different explicit task target', async () => {
  const srv = await startMockServer(() => ({body:{result:{sources:[], handoff_candidates:[]}}}));
  try {
    const {ctx,tools,sessionHooks,toolHooks} = makeMockV2Context({apiUrl:srv.baseUrl,token:'cps_alice',userId:'alice',repo:'acme/site',directory:'/my/site',places:[{repo:'acme/site'}]});
    const plugin = await createConstellaPlugin().setup(ctx);
    await sessionHooks.get('context')({sessionId:'s',system:[],messages:[]});
    const lookup = tools.get('constella_recall');
    await lookup.execute({query:'login', context_repos:['other/api','other/mobile']}, {sessionId:'s'});
    await lookup.execute({query:'login', repo:'other/cloud'}, {sessionId:'s'});
    const [start, contextual, strict] = srv.requests.map(r=>r.body.arguments);
    assert.deepEqual(start.context_repos, ['acme/site']);
    assert.equal(start.repo, undefined);
    assert.deepEqual(contextual.context_repos, ['other/api','other/mobile']);
    assert.equal(contextual.repo, undefined);
    assert.equal(strict.repo, 'other/cloud');
    assert.equal(strict.context_repos, undefined);
    assert.equal(contextual.places, undefined);
    assert.equal(strict.places, undefined);
    const edit = toolHooks.get('execute.before');
    await edit({sessionId:'s',tool:'edit',args:{filePath:'/other/cloud/private.ts'}});
    await edit({sessionId:'s',tool:'edit',args:{filePath:'../other/private.ts'}});
    await edit({sessionId:'s',tool:'edit',args:{filePath:'/my/site/.git/config'}});
    await edit({sessionId:'s',tool:'edit',args:{filePath:'/my/site/src/login.ts'}});
    assert.equal(srv.requests.length, 4);
    assert.deepEqual(srv.requests.at(-1).body.arguments.files, ['src/login.ts']);
    await tools.get('constella_save').execute({text:'General preference',places:[]}, {sessionId:'s'});
    assert.deepEqual(srv.requests.at(-1).body.arguments.places, []);
    await plugin.dispose();
  } finally { await srv.close(); }
});

test('OpenCode constella_save forwards optional subject, preserves places:[], and never injects detectedRepo from cwd when places is omitted', async () => {
  const srv = await startMockServer(() => ({ body: { result: { id: 'm-1', updated: false } } }));
  try {
    const { ctx, tools } = makeMockV2Context({
      apiUrl: srv.baseUrl,
      token: 'cps_alice',
      userId: 'alice',
      repo: 'acme/site',
      directory: '/my/site',
      recallMode: 'tools',
    });
    const plugin = await createConstellaPlugin().setup(ctx);
    const save = tools.get('constella_save');
    assert.ok('subject' in save.input.properties);

    // 1. Omitted places inside a git repo must NOT auto-inject [{ repo: 'acme/site' }] from working directory.
    await save.execute({ text: 'Always write concise PR summaries.', subject: 'PR style' }, { sessionId: 's1' });
    const omittedArgs = srv.requests.at(-1).body.arguments;
    assert.equal(omittedArgs.subject, 'PR style');
    assert.equal('places' in omittedArgs, false);

    // 2. Explicit global preference places: [] is preserved verbatim.
    await save.execute({ text: 'Prefer dark mode.', subject: 'Editor preferences', places: [] }, { sessionId: 's1' });
    const globalArgs = srv.requests.at(-1).body.arguments;
    assert.equal(globalArgs.subject, 'Editor preferences');
    assert.deepEqual(globalArgs.places, []);

    // 3. Canonical code place with repo, path, and function_name + cross-repo separate place objects pass through intact.
    const places = [
      { repo: 'acme/backend', path: 'core/new_brain/commit.py', function_name: 'commit_proposal' },
      { repo: 'acme/web', path: 'src/api/memory.ts' },
    ];
    await save.execute(
      { text: 'Keep payload schema aligned across backend and web.', subject: 'Memory sync contract', kind: 'decision', places },
      { sessionId: 's1' },
    );
    const codeArgs = srv.requests.at(-1).body.arguments;
    assert.equal(codeArgs.subject, 'Memory sync contract');
    assert.deepEqual(codeArgs.places, places);

    await plugin.dispose();
  } finally {
    await srv.close();
  }
});

test('Phase 6 OpenCode: never sends "default" session_id, renders handoff_candidates without auto-loading, and isolates subagents', async () => {
  const srv = await startMockServer((req) => {
    if (req.url.endsWith('/tools/memory_recall')) {
      return {
        body: {
          result: {
            sources: [
              // Ordinary kind='handoff' without tier='handoff' MUST NOT auto-render as ## Last Handoff!
              { id: 'ordinary-ho', kind: 'handoff', title: 'Other session handoff', text: 'Should not auto-load as Last Handoff.' },
              { id: 'rule-1', tier: 'rule', kind: 'rule', title: 'Rule', text: 'Keep tests deterministic.' },
            ],
            handoff_candidates: [
              { id: 'cand-1', ref: 'cand-1', title: 'Previous Claude Code task', repos: ['acme/site'], tool: 'claudecode', updated_at: '2026-07-01T10:00:00Z' },
            ],
          },
        },
      };
    }
    return { body: { result: { id: 'ho-ok', updated: false } } };
  });

  try {
    const { ctx, tools, sessionHooks } = makeMockV2Context({
      apiUrl: srv.baseUrl,
      token: 'cps_alice',
      userId: 'user_alice',
      repo: 'acme/site',
      recallMode: 'hybrid',
    });
    const plugin = await createConstellaPlugin().setup(ctx);
    const contextHook = sessionHooks.get('context');
    const save = tools.get('constella_save');

    // Missing or "default" sessionId never sends "default" to the server.
    const evt = { sessionId: 'default', system: [], messages: [] };
    await contextHook(evt);
    const recallArgs = srv.requests[0].body.arguments;
    assert.notEqual(recallArgs.session_id, 'default');
    assert.match(recallArgs.session_id, /^oc_[0-9a-f]{24}$/);

    // Ordinary kind='handoff' does NOT render as ## Last Handoff; handoff_candidates renders as explicit pick list!
    const rendered = evt.system[0].text;
    assert.doesNotMatch(rendered, /## Last Handoff/);
    assert.match(rendered, /## Recent Personal Handoffs \(not auto-loaded.*constella_read/);
    assert.match(rendered, /Previous Claude Code task/);

    // `constella_read` opens a user-selected personal handoff candidate via MCP `memory_read`.
    const readTool = tools.get('constella_read');
    assert.ok(readTool, 'constella_read tool is registered');
    await readTool.execute({ id: 'cand-1', scope: 'me' });
    const readReq = srv.requests.at(-1);
    assert.ok(readReq.url.endsWith('/tools/memory_read'));
    assert.deepEqual(readReq.body.arguments, { entry_id: 'cand-1', scope: 'me' });

    // Saving a handoff with sessionId="default" never sends session_id="default" and mints an opaque task handle.
    await save.execute({ text: 'Task progress.', kind: 'handoff', places: [{ repo: 'acme/site' }] }, { sessionId: 'default' });
    const defSave = srv.requests.at(-1).body.arguments;
    assert.equal('session_id' in defSave, false);
    assert.match(defSave.id, /^handoff:opencode:task_[0-9a-f]{24}$/);

    // Real session + subagent produce distinct deterministic per-session handoff IDs.
    await save.execute({ text: 'Parent progress.', kind: 'handoff', places: [{ repo: 'acme/site' }] }, { sessionId: 'oc_real_1' });
    const parentSave = srv.requests.at(-1).body.arguments;
    await save.execute({ text: 'Subagent progress.', kind: 'handoff', places: [{ repo: 'acme/site' }] }, { sessionId: 'oc_real_1', subagentId: 'sub_9' });
    const subSave = srv.requests.at(-1).body.arguments;
    assert.match(parentSave.id, /^handoff:opencode:[0-9a-f]{24}$/);
    assert.match(subSave.id, /^handoff:opencode:[0-9a-f]{24}$/);
    assert.notEqual(parentSave.id, subSave.id);
    assert.equal(parentSave.session_id, 'oc_real_1');
    assert.equal(subSave.session_id, 'oc_real_1::sub:sub_9');

    await plugin.dispose();
  } finally {
    await srv.close();
  }
});

test('Phase 6 OpenCode P1-4: retries mode="start" once without session_id against pre-Phase-6 servers', async () => {
  const srv = await startMockServer((req) => {
    if (req.url.endsWith('/tools/memory_recall')) {
      if (req.body?.arguments?.session_id) {
        return { body: { result: { sources: [] } } };
      }
      return {
        body: {
          result: {
            sources: [{ id: 'r-legacy', tier: 'rule', kind: 'rule', title: 'Old Server Rule', text: 'Always check types.' }],
          },
        },
      };
    }
    return { body: { result: {} } };
  });

  try {
    const { ctx, sessionHooks } = makeMockV2Context({
      apiUrl: srv.baseUrl,
      token: 'cps_alice',
      userId: 'user_alice',
      repo: 'acme/site',
      recallMode: 'hybrid',
    });
    const plugin = await createConstellaPlugin().setup(ctx);
    const contextHook = sessionHooks.get('context');
    const evt = { sessionId: 'oc_s1', system: [], messages: [] };
    await contextHook(evt);
    assert.equal(srv.requests.length, 2);
    assert.equal('session_id' in srv.requests[1].body.arguments, false);
    assert.match(evt.system[0].text, /Always check types\./);
    await plugin.dispose();
  } finally {
    await srv.close();
  }
});
