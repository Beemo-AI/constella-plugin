// Live read-path consistency checks against a real Constella server. Not part of `npm test` (the file name
// does not match test/*.test.mjs), so that stays offline even with a key in the environment; and it skips
// cleanly when run with no key.
//
//   CONSTELLA_APP_KEY=...  npm run test:live     # a fresh user per trial (/platform/v1/users/<uid>), recommended
//   CONSTELLA_API_KEY=csk_... npm run test:live  # your own space (/platform/v1/me), a made-up repo per trial
//
// Optional: CONSTELLA_API_URL (default https://api.constella.app), CONSTELLA_READ_PATH_TRIALS (default 3).
// Everything a trial saves is forgotten at the end. The key is never printed.

import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';
import { READ_PATHS, failuresFor, report, runSuite } from './read-paths.mjs';

const appKey = String(process.env.CONSTELLA_APP_KEY || '').trim();
const key = appKey || String(process.env.CONSTELLA_API_KEY || '').trim();
const base = String(process.env.CONSTELLA_API_URL || 'https://api.constella.app').trim();
const trials = Math.max(1, Number.parseInt(process.env.CONSTELLA_READ_PATH_TRIALS || '3', 10) || 3);
const skip = key ? false : 'set CONSTELLA_APP_KEY or CONSTELLA_API_KEY to run the live read-path checks';

describe('every read path agrees after a replace (live)', { skip }, () => {
  let run;

  before(async () => {
    run = await runSuite({ base, key, appKey: Boolean(appKey), trials });
    process.stderr.write(`\n${report(run)}\n\n`);
  });

  test('both writes succeed in every trial', () => {
    assert.deepEqual(run.trials.filter((t) => t.writeError).map((t) => `trial ${t.tag}: ${t.writeError}`), []);
  });

  test('B is visible before the read paths are counted', () => {
    assert.deepEqual(run.trials.filter((t) => !t.writeError && !t.bVisible).map((t) => `trial ${t.tag}`), []);
  });

  for (const path of READ_PATHS) {
    test(`${path}: B comes back, A does not, kind is "decision"`, () => {
      assert.deepEqual(failuresFor(run, path), []);
    });
  }

  test('cleanup forgets everything the trials saved', () => {
    const left = run.trials.flatMap((t) => t.cleanup.filter((c) => !c.ok).map((c) => `${c.id} (HTTP ${c.status})`));
    assert.deepEqual(left, []);
  });
});
