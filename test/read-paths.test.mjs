// Offline checks for the read-path suite (test/read-paths.mjs): run it against a fake Memory API that behaves,
// then against fakes with the two bugs it was written for, and check it catches each one on the right path only.

import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import { FAKE_KEY, ROOT, cleanEnv, fakeApi, run } from './helpers.mjs';
import { memoryFake } from './memory-fake.mjs';
import { READ_PATHS, failuresFor, itemsOf, judge, report, runSuite, trialPlan } from './read-paths.mjs';
import path from 'node:path';

const LIVE = path.join(ROOT, 'test', 'read-paths.live.mjs');

const servers = [];
after(() => Promise.all(servers.map((s) => s.close())));

async function suiteAgainst(bugs, opts = {}) {
  const fake = memoryFake(bugs);
  const server = await fakeApi(fake.reply);
  servers.push(server);
  const result = await runSuite({ base: server.url, key: FAKE_KEY, trials: 2, waitMs: 200, pollMs: 20, ...opts });
  return { result, fake, server };
}

describe('read-path suite against a Memory API that behaves', () => {
  test('every path passes, B is visible first, and cleanup leaves nothing behind', async () => {
    const { result, fake } = await suiteAgainst({}, { appKey: true });
    for (const p of READ_PATHS) assert.deepEqual(failuresFor(result, p), [], p);
    assert.ok(result.trials.every((t) => t.bVisible && !t.writeError));
    assert.ok(result.trials.every((t) => t.cleanup.length === 2 && t.cleanup.every((c) => c.ok)));
    for (const store of fake.stores.values()) assert.deepEqual(store, []);
  });

  test('with an app key, each trial runs as a fresh user', async () => {
    const { server } = await suiteAgainst({}, { appKey: true });
    const users = new Set(server.requests.map((r) => r.url.match(/^\/platform\/v1\/users\/([^/]+)/)?.[1]));
    assert.equal(users.size, 2);
    assert.ok(![...users].includes(undefined));
  });

  test('with a personal key, it stays under /me with a made-up repo per trial', async () => {
    const { result, server } = await suiteAgainst({});
    assert.ok(server.requests.every((r) => r.url.startsWith('/platform/v1/me/')));
    assert.equal(new Set(result.trials.map((t) => t.tag)).size, 2);
    for (const p of READ_PATHS) assert.deepEqual(failuresFor(result, p), [], p);
  });

  test('the key goes only in the Authorization header and never into the report', async () => {
    const { result, server } = await suiteAgainst({});
    assert.ok(server.requests.every((r) => r.headers.authorization === `Bearer ${FAKE_KEY}`));
    assert.ok(!report(result).includes(FAKE_KEY));
    assert.ok(!JSON.stringify(result).includes(FAKE_KEY));
  });
});

describe('read-path suite catches the bugs it was written for', () => {
  test('a replaced decision leaking on recall with repo + files + query fails that path only', async () => {
    const { result } = await suiteAgainst({ leakOnFilesQuery: true });
    for (const p of READ_PATHS) {
      const failed = failuresFor(result, p);
      if (p === 'recall: repo+files+query') {
        assert.equal(failed.length, 2);
        assert.match(failed[0], /A \(the replaced decision\) came back as its own item \(rank 2, status "superseded", tier "search"\)/);
      } else {
        assert.deepEqual(failed, [], p);
      }
    }
  });

  test('the list route dropping kind fails list and list ?kind=decision, while recall still passes', async () => {
    const { result } = await suiteAgainst({ listKindNull: true });
    assert.match(failuresFor(result, 'list')[0], /B's kind is null, expected "decision"/);
    assert.match(failuresFor(result, 'list ?kind=decision')[0], /B \(the current decision\) is missing/);
    for (const p of READ_PATHS.filter((x) => !x.startsWith('list'))) assert.deepEqual(failuresFor(result, p), [], p);
  });

  test('a write that fails is reported once, and no path is counted for that trial', async () => {
    const server = await fakeApi(() => ({ status: 500, body: {} }));
    servers.push(server);
    const result = await runSuite({ base: server.url, key: FAKE_KEY, trials: 1, waitMs: 50, pollMs: 10 });
    assert.match(result.trials[0].writeError, /saving A answered HTTP 500/);
    assert.deepEqual(result.trials[0].paths, []);
    assert.match(report(result), /saving A answered HTTP 500/);
  });
});

describe('judge and itemsOf', () => {
  const plan = trialPlan('x');
  test('A nested in B\'s replaces history does not count as A coming back', () => {
    const body = { result: { sources: [{ text: plan.textB, kind: 'decision', replaces: [{ text: plan.textA, history: true }] }] } };
    assert.equal(judge('recall: repo+files', { status: 200, body }, plan).ok, true);
  });
  test('an error answer fails the path with its status', () => {
    const r = judge('search', { status: 422, body: {} }, plan);
    assert.equal(r.ok, false);
    assert.deepEqual(r.problems, ['HTTP 422']);
  });
  test('items are found under sources, items, results and hits', () => {
    for (const k of ['sources', 'items', 'results', 'hits']) assert.equal(itemsOf({ [k]: [1] }).length, 1);
    assert.equal(itemsOf({ result: { sources: [1, 2] } }).length, 2);
    assert.deepEqual(itemsOf(null), []);
  });
});

test('the live file skips cleanly when no key is set', async () => {
  const r = await run(LIVE, [], { env: cleanEnv() });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /# SKIP set CONSTELLA_APP_KEY or CONSTELLA_API_KEY/);
});
