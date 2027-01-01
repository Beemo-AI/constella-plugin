// The tiny CLI, run as a child process against the fake API.

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { CLI, FAKE_KEY, fakeApiEnv, fakeApi, makeRepo, removeDir, run } from './helpers.mjs';

const cleanup = [];
after(() => cleanup.forEach(removeDir));

let repo;
before(() => {
  repo = makeRepo({ remote: 'git@github.com:Acme/Widget.git', branch: 'feat/login' });
  cleanup.push(repo.parent);
});

function cli(api, args, { key = FAKE_KEY, cwd } = {}) {
  return run(CLI, args, { env: fakeApiEnv({ CONSTELLA_HOME: key ? repo.parent : undefined, CONSTELLA_API_URL: api.url || api, CONSTELLA_API_KEY: key || undefined }), cwd: cwd || repo.dir });
}

describe('constella CLI', () => {
  let api;
  before(async () => {
    api = await fakeApi((req) => ({
      status: 200,
      body: {
        result: req.url.endsWith('memory_add')
          ? { id: 'm1', app: 'agents', updated: false }
          : req.url.endsWith('memory_forget')
            ? { id: 'm1', forgotten: true }
            : { sources: [] },
      },
    }));
  });
  after(() => api.close());

  test('recall: repo from git, files split, default client "agents"', async () => {
    const res = await cli(api, ['recall', '--query', 'login flow', '--files', 'src/a.ts, src/b.ts']);
    assert.equal(res.code, 0, res.stdout);
    assert.deepEqual(JSON.parse(res.stdout), { sources: [] });
    const req = api.requests.at(-1);
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/platform/v1/me/tools/memory_recall');
    assert.equal(req.headers.authorization, `Bearer ${FAKE_KEY}`);
    assert.equal(req.headers['x-constella-client'], 'agents');
    assert.deepEqual(req.body, { arguments: { repo: 'acme/widget', query: 'login flow', files: ['src/a.ts', 'src/b.ts'] } });
  });

  test('recall: explicit task repositories override local checkout and preserve general matches', async () => {
    const result = await cli(api, ['recall', '--context-repos', 'Other/API,other/site', '--query', 'login']);
    assert.equal(result.code, 0, result.stdout);
    assert.deepEqual(api.requests.at(-1).body.arguments, { context_repos: ['other/api', 'other/site'], scope: 'me', query: 'login' });
    const bad = await cli(api, ['recall', '--context-repos', 'other/api', '--repo', 'other/site']);
    assert.equal(bad.code, 2);
  });

  test('recall: a book is loaded by its name alone, whatever the repo', async () => {
    await cli(api, ['recall', '--book', ' Security review ']);
    assert.deepEqual(api.requests.at(-1).body.arguments, { book: 'Security review' });
    await cli(api, ['recall', '--book', 'Security review', '--query', 'logs']);
    assert.deepEqual(api.requests.at(-1).body.arguments, { book: 'Security review', query: 'logs' });
    assert.equal((await cli(api, ['recall', '--book', ' '])).code, 2);
  });

  test('recall: --repo is normalized, --client is sent', async () => {
    await cli(api, ['recall', '--repo', 'https://github.com/Other/Thing.git', '--client', 'my-ci']);
    const req = api.requests.at(-1);
    assert.equal(req.headers['x-constella-client'], 'my-ci');
    assert.deepEqual(req.body.arguments, { repo: 'other/thing', mode: 'start' });
  });

  test('add: kind, id, place with path, replaces, to', async () => {
    const res = await cli(api, ['add', '--text', 'We use pnpm.', '--kind', 'decision', '--id', 'pkg-manager', '--path', 'package.json', '--replaces', 'old-1', '--to', 'me']);
    assert.equal(res.code, 0, res.stdout);
    assert.deepEqual(JSON.parse(res.stdout), { id: 'm1', app: 'agents', updated: false });
    const req = api.requests.at(-1);
    assert.equal(req.url, '/platform/v1/me/tools/memory_add');
    assert.deepEqual(req.body, {
      arguments: { text: 'We use pnpm.', to: 'me', kind: 'decision', id: 'pkg-manager', places: [{ repo: 'acme/widget', path: 'package.json' }], replaces: 'old-1' },
    });
  });

  test('add outside git with no --repo: no places', async () => {
    const { tempDir } = await import('./helpers.mjs');
    const loose = tempDir();
    cleanup.push(loose);
    await cli(api, ['add', '--text', 'A fact.'], { cwd: loose });
    assert.deepEqual(api.requests.at(-1).body.arguments, { text: 'A fact.', to: 'me' });
  });

  test('forget: sends memory_forget with id, to and optional because', async () => {
    const res = await cli(api, ['forget', '--id', 'old-rule', '--to', 'team:t1', '--because', 'changed']);
    assert.equal(res.code, 0, res.stdout);
    assert.deepEqual(JSON.parse(res.stdout), { id: 'm1', forgotten: true });
    const req = api.requests.at(-1);
    assert.equal(req.url, '/platform/v1/me/tools/memory_forget');
    assert.deepEqual(req.body, { arguments: { id: 'old-rule', to: 'team:t1', because: 'changed' } });
    assert.equal((await cli(api, ['forget'])).code, 2);
  });

  test('conflict scope and current token are explicit, approval is outside arguments', async () => {
    const target = ['--scope', 'me', '--conflict-id', 'd1'];
    const pick = ['resolve', ...target, '--resolution', 'keep_held', '--choice-token', 'current'];
    const before = api.requests.length;
    for (const args of [
      ['conflicts'], ['conflicts', '--scope', 'me+team:acme'], ['conflicts', '--scope', 'all'],
      ['resolve', ...target, '--resolution', 'keep_held', '--confirm'],
      pick, [...pick, '--confirm=false'], [...pick, '--resolution', 'guess', '--confirm'],
    ]) assert.equal((await cli(api, args)).code, 2);
    assert.equal(api.requests.length, before);
    assert.equal((await cli(api, ['conflicts', ...target])).code, 0);
    assert.equal(api.requests.at(-1).url, '/platform/v1/me/tools/memory_conflicts');
    assert.deepEqual(api.requests.at(-1).body, { arguments: { scope: 'me', conflict_id: 'd1' } });
    assert.equal((await cli(api, [...pick, '--confirm'])).code, 0);
    assert.equal(api.requests.at(-1).url, '/platform/v1/me/tools/memory_resolve');
    assert.deepEqual(api.requests.at(-1).body, {
      arguments: { scope: 'me', conflict_id: 'd1', resolution: 'keep_held', choice_token: 'current' }, approved: true,
    });
  });

  test('handoff: fills kind, opaque per-session/task id (never branch fallback), and place from git', async () => {
    const res1 = await cli(api, ['handoff', '--text', 'Goal: a\nDone: b\nNext: c\nOpen questions: d\nBranch and key files: e']);
    assert.equal(res1.code, 0, res1.stdout);
    const args1 = api.requests.at(-1).body.arguments;
    assert.equal(args1.kind, 'handoff');
    assert.equal(args1.to, 'me');
    assert.deepEqual(args1.places, [{ repo: 'acme/widget' }]);
    assert.match(args1.id, /^handoff:agents:task_[0-9a-f]{24}$/);
    assert.equal('session_id' in args1, false);

    // Without --session-id, two invocations mint distinct task handles (never colliding on branch!).
    const res2 = await cli(api, ['handoff', '--text', 'Goal: second task']);
    assert.equal(res2.code, 0, res2.stdout);
    assert.notEqual(api.requests.at(-1).body.arguments.id, args1.id);

    // With --session-id, deterministic per-session ID + session_id sent cleanly.
    const res3 = await cli(api, ['handoff', '--session-id', 'ci-job-42', '--text', 'Goal: third']);
    const res4 = await cli(api, ['handoff', '--session-id', 'ci-job-42', '--text', 'Goal: third refresh']);
    assert.equal(res3.code, 0, res3.stdout);
    assert.equal(res4.code, 0, res4.stdout);
    const args3 = api.requests.at(-2).body.arguments;
    const args4 = api.requests.at(-1).body.arguments;
    assert.match(args3.id, /^handoff:agents:[0-9a-f]{24}$/);
    assert.equal(args3.id, args4.id);
    assert.equal(args3.session_id, 'ci-job-42');

    // Placeholder "default" is rejected and never becomes a shared deterministic session id.
    await cli(api, ['handoff', '--session-id', 'default', '--text', 'Goal: placeholder']);
    const argsDef = api.requests.at(-1).body.arguments;
    assert.match(argsDef.id, /^handoff:agents:task_[0-9a-f]{24}$/);
    assert.equal('session_id' in argsDef, false);
  });

  test('where: prints repo, branch and an opaque handoff id (never branch fallback), needs no key', async () => {
    const res = await cli(api, ['where'], { key: null });
    assert.equal(res.code, 0, res.stdout);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.repo, 'acme/widget');
    assert.equal(parsed.branch, 'feat/login');
    assert.match(parsed.handoff_id, /^handoff:agents:task_[0-9a-f]{24}$/);

    const withSid = await cli(api, ['where', '--session-id', 'cli-sess-9'], { key: null });
    const parsedSid = JSON.parse(withSid.stdout);
    assert.equal(parsedSid.session_id, 'cli-sess-9');
    assert.match(parsedSid.handoff_id, /^handoff:agents:[0-9a-f]{24}$/);
  });

  test('handoff with --repo, --session-id, and explicit --id preserves explicit id and places', async () => {
    await cli(api, ['handoff', '--text', 'Goal: x', '--repo', 'Acme/Web-App', '--branch', 'feat/login', '--session-id', 'sess-x', '--id', 'handoff:custom-1', '--replaces', 'old-ref']);
    const args = api.requests.at(-1).body.arguments;
    assert.equal(args.id, 'handoff:custom-1');
    assert.equal(args.session_id, 'sess-x');
    assert.deepEqual(args.places, [{ repo: 'acme/web-app' }]);
    assert.equal(args.replaces, 'old-ref');
  });

  test('no key: exit 2, says where to get one, makes no request', async () => {
    const before = api.requests.length;
    const res = await cli(api, ['recall'], { key: null });
    assert.equal(res.code, 2);
    assert.match(JSON.parse(res.stdout).error, /Settings > Developer/);
    assert.equal(api.requests.length, before);
  });

  test('doctor: every check passes, one line each, the key is never shown', async () => {
    const res = await cli(api, ['doctor', '--client', 'codex']);
    assert.equal(res.code, 0, res.stdout);
    const lines = res.stdout.trim().split('\n');
    assert.equal(lines.length, 4);
    assert.match(lines[0], /^ok\s+node\s+v\d+/);
    assert.match(lines[1], /^ok\s+repo\s+acme\/widget \(branch feat\/login\)$/);
    assert.match(lines[2], /^ok\s+key\s+a key was found \(not shown\)$/);
    assert.match(lines[3], /^ok\s+api\s+http:\/\/127\.0\.0\.1:\d+ answered/);
    assert.ok(!res.stdout.includes(FAKE_KEY) && !res.stderr.includes(FAKE_KEY));
    const req = api.requests.at(-1);
    assert.equal(req.url, '/platform/v1/me/tools/memory_recall');
    assert.equal(req.headers['x-constella-client'], 'codex');
    assert.deepEqual(req.body, { arguments: { limit: 1, repo: 'acme/widget' } });
  });

  test('doctor with no key: key fails, api is skipped, no request, exit 1', async () => {
    const before = api.requests.length;
    const res = await cli(api, ['doctor'], { key: null });
    assert.equal(res.code, 1);
    assert.match(res.stdout, /^FAIL\s+key\s+no key found here; run \"constella setup\"/m);
    assert.match(res.stdout, /^skip\s+api\s/m);
    assert.match(res.stdout, /^ok\s+repo\s/m);
    assert.equal(api.requests.length, before);
  });

  test('doctor outside git: repo fails, the key is still checked', async () => {
    const { tempDir } = await import('./helpers.mjs');
    const loose = tempDir();
    cleanup.push(loose);
    const res = await cli(api, ['doctor'], { cwd: loose });
    assert.equal(res.code, 1);
    assert.match(res.stdout, /^FAIL\s+repo\s+this folder is not inside a git repo/m);
    assert.match(res.stdout, /^ok\s+api\s/m);
    assert.deepEqual(api.requests.at(-1).body, { arguments: { limit: 1 } });
  });

  test('doctor with a bad key or a dead server: api fails, exit 1, never the key', async () => {
    const { deadUrl } = await import('./helpers.mjs');
    const bad = await fakeApi(() => ({ status: 401, body: { detail: { code: 'bad_key', message: 'That key is not valid.' } } }));
    try {
      const refused = await cli(bad, ['doctor']);
      assert.equal(refused.code, 1);
      assert.match(refused.stdout, /^FAIL\s+api\s.*did not accept the key \(401\)/m);
      assert.ok(!refused.stdout.includes(FAKE_KEY));
    } finally {
      await bad.close();
    }
    const down = await cli(await deadUrl(), ['doctor']);
    assert.equal(down.code, 1);
    assert.match(down.stdout, /^FAIL\s+api\s.*could not be reached/m);
    assert.ok(!down.stdout.includes(FAKE_KEY));
  });

  test('bad usage: exit 2', async () => {
    assert.equal((await cli(api, ['add'])).code, 2);
    assert.equal((await cli(api, ['nope'])).code, 2);
    assert.equal((await cli(api, ['recall', '--bogus', 'x'])).code, 2);
    const help = await cli(api, ['--help']);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /constella recall/);
  });

  test('a server error: exit 1, shows the server message, never the key', async () => {
    const bad = await fakeApi(() => ({ status: 401, body: { detail: { code: 'bad_key', message: 'That key is not valid.' } } }));
    try {
      const res = await cli(bad, ['recall']);
      assert.equal(res.code, 1);
      const out = JSON.parse(res.stdout);
      assert.equal(out.code, 'bad_key');
      assert.equal(out.status, 401);
      assert.ok(!res.stdout.includes(FAKE_KEY) && !res.stderr.includes(FAKE_KEY));
    } finally {
      await bad.close();
    }
  });

  test('P1-1 & P1-3: constella read calls memory_read and constella recall --query omits session_id', async () => {
    const readRes = await cli(api, ['read', '--id', 'ho-ref-42', '--scope', 'me']);
    assert.equal(readRes.code, 0);
    const readReq = api.requests.at(-1);
    assert.equal(readReq.url, '/platform/v1/me/tools/memory_read');
    assert.deepEqual(readReq.body, { arguments: { entry_id: 'ho-ref-42', scope: 'me' } });

    const startRes = await cli(api, ['recall', '--session-id', 'cli-sess-1']);
    assert.equal(startRes.code, 0);
    assert.equal(api.requests.at(-1).body.arguments.mode, 'start');
    assert.equal(api.requests.at(-1).body.arguments.session_id, 'cli-sess-1');

    const queryRes = await cli(api, ['recall', '--query', 'auth rules', '--session-id', 'cli-sess-1']);
    assert.equal(queryRes.code, 0);
    assert.equal(api.requests.at(-1).body.arguments.query, 'auth rules');
    assert.equal('session_id' in api.requests.at(-1).body.arguments, false);
  });
});
