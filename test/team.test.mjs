import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { setupConstellaPlugin } from '../opencode/plugin.mjs';
import { readRepoConfig, writeRepoConfig } from '../scripts/lib/repo.mjs';
import { isRepoSeen, isTeamAccessDenied } from '../scripts/lib/state.mjs';
import { CLI, FAKE_KEY, fakeApiEnv, contextOf, fakeApi, makeRepo, recallAnswer, removeDir, run, runHook, tempDir } from './helpers.mjs';

const cleanup = [];
after(() => cleanup.forEach(removeDir));

describe('team repo config (.constella.json) & hooks', () => {
  test('readRepoConfig and writeRepoConfig validate team, fork repo, and save_to', () => {
    const dir = tempDir('constella-cfg-');
    cleanup.push(dir);

    assert.equal(readRepoConfig(dir), null);
    const written = writeRepoConfig(dir, { team: 't_acme123', repo: 'https://github.com/Acme/Web.git' });
    assert.equal(written, path.join(dir, '.constella.json'));
    const cfg = readRepoConfig(dir);
    assert.equal(cfg.team, 'team:t_acme123');
    assert.equal(cfg.repo, 'acme/web');
    assert.equal(cfg.saveTo, 'team:t_acme123');

    // Invalid JSON or missing team returns null cleanly
    fs.writeFileSync(path.join(dir, '.constella.json'), '{"repo": "acme/web"}');
    assert.equal(readRepoConfig(dir), null);
    fs.writeFileSync(path.join(dir, '.constella.json'), 'not-json');
    assert.equal(readRepoConfig(dir), null);
  });

  test('shared repo + fork: hook recalls me+team:<id> with canonical repo, badges [team]/[personal], splits saves', async () => {
    const repo = makeRepo({ remote: 'git@github.com:bob/web.git', branch: 'feat/auth', name: 'web' });
    cleanup.push(repo.parent);
    writeRepoConfig(repo.dir, { team: 'team:t_acme', repo: 'acme/web' });

    const data = tempDir('constella-data-');
    cleanup.push(data);
    const api = await fakeApi(() =>
      recallAnswer([
        { id: 'r1', tier: 'rule', box: 'Acme Eng', text: 'Use Alembic migrations only.', saved_by: 'alice' },
        { id: 'p1', tier: 'repo', box: 'me', text: 'Prefer concise diffs.', saved_by: 'claude-code' },
      ]),
    );
    try {
      const env = fakeApiEnv({
        CONSTELLA_API_URL: api.url,
        CONSTELLA_API_KEY: FAKE_KEY,
        CLAUDE_PLUGIN_DATA: data,
        CONSTELLA_HOME: data,
      });
      const res = await runHook('start', { hook_event_name: 'SessionStart', session_id: 's1', cwd: repo.dir, source: 'startup' }, env);
      assert.equal(res.code, 0);
      assert.equal(res.stderr, '');
      assert.equal(api.requests.length, 1);
      assert.deepEqual(api.requests[0].body.arguments, {
        mode: 'start',
        context_repos: ['acme/web'],
        limit: 50,
        scope: 'me+team:t_acme',
        session_id: 's1',
      });
      const text = contextOf(res.stdout);
      assert.ok(text.includes('repo: acme/web'));
      assert.ok(text.includes('team: team:t_acme'));
      assert.ok(text.includes('[team] Use Alembic migrations only.'));
      assert.ok(text.includes('[personal] Prefer concise diffs.'));
      assert.ok(text.includes('scope="me+team:t_acme"'));
      assert.ok(text.includes('to="team:t_acme"'));
      assert.ok(text.includes('to="me"'));
    } finally {
      await api.close();
    }
  });

  test('personal repo (no .constella.json): recalls scope="me" only, emits 1-time init notice + Claude systemMessage', async () => {
    const repo = makeRepo({ remote: 'https://github.com/bob/side-project.git', branch: 'main', name: 'side-project' });
    cleanup.push(repo.parent);
    const data = tempDir('constella-data-');
    cleanup.push(data);

    const api = await fakeApi(() => recallAnswer([]));
    try {
      const env = fakeApiEnv({
        CONSTELLA_API_URL: api.url,
        CONSTELLA_API_KEY: FAKE_KEY,
        CLAUDE_PLUGIN_DATA: data,
        CONSTELLA_HOME: data,
      });
      const r1 = await runHook('start', { hook_event_name: 'SessionStart', session_id: 's1', cwd: repo.dir, source: 'startup' }, env);
      assert.equal(r1.code, 0);
      assert.deepEqual(api.requests[0].body.arguments, { mode: 'start', context_repos: ['bob/side-project'], limit: 50, scope: 'me', session_id: 's1' });
      const parsed1 = JSON.parse(r1.stdout);
      assert.ok(parsed1.systemMessage.includes('Constella memory initialized for bob/side-project (private)'));
      assert.ok(parsed1.hookSpecificOutput.additionalContext.includes('Constella memory initialized for bob/side-project (private)'));
      assert.equal(isRepoSeen(env, 'bob/side-project'), true);

      // Second session must NOT repeat the 1-time notice or systemMessage
      const r2 = await runHook('start', { hook_event_name: 'SessionStart', session_id: 's2', cwd: repo.dir, source: 'startup' }, env);
      const parsed2 = JSON.parse(r2.stdout);
      assert.equal(parsed2.systemMessage, undefined);
      assert.ok(!parsed2.hookSpecificOutput.additionalContext.includes('Constella memory initialized'));
    } finally {
      await api.close();
    }
  });

  test('outside contributor (403 not_a_team_member): falls back to scope="me", does NOT mark seen, caches denial for 1h', async () => {
    const repo = makeRepo({ remote: 'https://github.com/acme/web.git', branch: 'main', name: 'web' });
    cleanup.push(repo.parent);
    writeRepoConfig(repo.dir, { team: 'team:t_acme', repo: 'acme/web' });

    const data = tempDir('constella-data-');
    cleanup.push(data);

    const api = await fakeApi((req) => {
      if (req.body.arguments.scope === 'me+team:t_acme') {
        return { status: 403, body: { detail: { code: 'not_a_team_member', message: 'Not a member of team team:t_acme' } } };
      }
      return recallAnswer([]);
    });
    try {
      const env = fakeApiEnv({
        CONSTELLA_API_URL: api.url,
        CONSTELLA_API_KEY: FAKE_KEY,
        CLAUDE_PLUGIN_DATA: data,
        CONSTELLA_HOME: data,
      });
      const r1 = await runHook('start', { hook_event_name: 'SessionStart', session_id: 's1', cwd: repo.dir, source: 'startup' }, env);
      assert.equal(r1.code, 0);
      assert.equal(r1.stderr, '');
      assert.equal(api.requests.length, 2);
      assert.equal(api.requests[0].body.arguments.scope, 'me+team:t_acme');
      assert.equal(api.requests[1].body.arguments.scope, 'me');
      assert.equal(isRepoSeen(env, 'acme/web'), false, 'never mark repo seen on fallback');
      assert.equal(isTeamAccessDenied(env, 'team:t_acme'), true);
      assert.ok(!contextOf(r1.stdout).includes('to="team:t_acme"'));
      assert.ok(contextOf(r1.stdout).includes('team memory (team:t_acme) was skipped'));

      // Second session skips team call completely (1 HTTP request, straight to scope="me")
      const r2 = await runHook('start', { hook_event_name: 'SessionStart', session_id: 's2', cwd: repo.dir, source: 'startup' }, env);
      assert.equal(r2.code, 0);
      assert.equal(api.requests.length, 3);
      assert.equal(api.requests[2].body.arguments.scope, 'me');
      assert.ok(contextOf(r2.stdout).includes('team memory (team:t_acme) was skipped'));
    } finally {
      await api.close();
    }
  });

  test('BUG 4: hook in CLAUDE_PLUGIN_DATA caches denial in shared CONSTELLA_HOME so shell team join clears it immediately', async () => {
    const teamHex = 'f87f9b2174e349939b6782e556dad948';
    const boxId = `team:${teamHex}`;
    const repo = makeRepo({ remote: 'https://github.com/acme/web.git', branch: 'main', name: 'web' });
    cleanup.push(repo.parent);
    writeRepoConfig(repo.dir, { team: boxId, repo: 'acme/web' });

    const pluginData = tempDir('constella-plugin-data-');
    const sharedHome = tempDir('constella-shared-home-');
    cleanup.push(pluginData, sharedHome);

    let joined = false;
    const api = await fakeApi((req) => {
      if (req.method === 'POST' && req.url === '/platform/v1/me/teams/invites/accept') {
        joined = true;
        return { status: 200, body: { team_id: teamHex, box_id: boxId, team_name: 'Acme Eng', role: 'member', joined: true } };
      }
      if (req.body?.arguments?.scope === `me+${boxId}` && !joined) {
        return { status: 403, body: { detail: { code: 'not_a_team_member', message: `Not a member of team ${boxId}` } } };
      }
      return recallAnswer([{ id: 'r1', tier: 'rule', box: 'Acme Eng', text: 'Shared rule' }]);
    });

    try {
      // 1. Hook runs inside Claude Code (CLAUDE_PLUGIN_DATA set) before joining -> 403 caches denial in sharedHome.
      const hookEnv = fakeApiEnv({
        CONSTELLA_API_URL: api.url,
        CONSTELLA_API_KEY: FAKE_KEY,
        CLAUDE_PLUGIN_DATA: pluginData,
        CONSTELLA_HOME: sharedHome,
      });
      const r1 = await runHook('start', { hook_event_name: 'SessionStart', session_id: 's1', cwd: repo.dir, source: 'startup' }, hookEnv);
      assert.equal(r1.code, 0);
      assert.equal(isTeamAccessDenied(hookEnv, boxId), true);

      // 2. Teammate runs `constella team join <32-hex-id>` in a normal shell (NO CLAUDE_PLUGIN_DATA!).
      //    BUG 5: 32-hex UUID is sent as { team_id }, NOT { invite }.
      //    BUG 4: clears sharedHome denial cache so the very next hook session uses team memory immediately!
      const shellEnv = fakeApiEnv({
        CONSTELLA_API_URL: api.url,
        CONSTELLA_API_KEY: FAKE_KEY,
        CONSTELLA_HOME: sharedHome,
      });
      const joinRes = await run(CLI, ['team', 'join', teamHex], { env: shellEnv, cwd: repo.dir });
      assert.equal(joinRes.code, 0, joinRes.stdout + joinRes.stderr);
      const acceptReq = api.requests.find((r) => r.url === '/platform/v1/me/teams/invites/accept');
      assert.deepEqual(acceptReq.body, { team_id: teamHex });
      assert.equal(isTeamAccessDenied(hookEnv, boxId), false);

      // 3. Next hook session immediately queries team scope and loads team rules!
      const r2 = await runHook('start', { hook_event_name: 'SessionStart', session_id: 's2', cwd: repo.dir, source: 'startup' }, hookEnv);
      assert.equal(r2.code, 0);
      assert.equal(api.requests.at(-1).body.arguments.scope, `me+${boxId}`);
      assert.ok(contextOf(r2.stdout).includes('[team] Shared rule'));
    } finally {
      await api.close();
    }
  });

  test('BUG 6: 503 team_lookup_unavailable does not cache denial and fallback keeps team scope + to', async () => {
    const repo = makeRepo({ remote: 'https://github.com/acme/web.git', branch: 'main', name: 'web' });
    cleanup.push(repo.parent);
    writeRepoConfig(repo.dir, { team: 'team:f87f9b2174e349939b6782e556dad948', repo: 'acme/web' });

    const data = tempDir('constella-503-');
    cleanup.push(data);
    const api = await fakeApi(() => ({
      status: 503,
      body: { detail: { code: 'team_lookup_unavailable', message: 'Could not verify team membership right now' } },
    }));

    try {
      const env = fakeApiEnv({
        CONSTELLA_API_URL: api.url,
        CONSTELLA_API_KEY: FAKE_KEY,
        CLAUDE_PLUGIN_DATA: data,
        CONSTELLA_HOME: data,
      });
      const res = await runHook('start', { hook_event_name: 'SessionStart', session_id: 's1', cwd: repo.dir, source: 'startup' }, env);
      assert.equal(res.code, 0);
      assert.equal(isTeamAccessDenied(env, 'team:f87f9b2174e349939b6782e556dad948'), false);
      const text = contextOf(res.stdout);
      assert.ok(text.includes('scope="me+team:f87f9b2174e349939b6782e556dad948"'));
      assert.ok(text.includes('to="team:f87f9b2174e349939b6782e556dad948"'));
    } finally {
      await api.close();
    }
  });
});

describe('constella team CLI & setup --join', () => {
  test('team list, invite (--write-config), join (clears denial cache), and cancel', async () => {
    const repo = makeRepo({ remote: 'https://github.com/acme/web.git', branch: 'main', name: 'web' });
    cleanup.push(repo.parent);
    const data = tempDir('constella-data-');
    cleanup.push(data);

    const api = await fakeApi((req) => {
      if (req.method === 'GET' && req.url === '/platform/v1/me/teams') {
        return { status: 200, body: { teams: [{ team_id: 't_acme', box_id: 'team:t_acme', name: 'Acme Eng', role: 'admin' }], pending_invites: [] } };
      }
      if (req.method === 'POST' && req.url === '/platform/v1/me/teams/invites') {
        return {
          status: 201,
          body: {
            team_id: 't_acme',
            box_id: 'team:t_acme',
            team_name: req.body.team_name || 'Acme Eng',
            email: req.body.email,
            role: 'member',
            email_sent: true,
            invite_url: 'https://the.constella.app/teams/join?invite=tok_123',
            cli_command: 'npx -y github:Beemo-AI/constella-plugin setup --join tok_123',
          },
        };
      }
      if (req.method === 'POST' && req.url === '/platform/v1/me/teams/invites/accept') {
        return { status: 200, body: { team_id: 't_acme', box_id: 'team:t_acme', team_name: 'Acme Eng', role: 'member', joined: true } };
      }
      if (req.method === 'POST' && req.url === '/platform/v1/me/teams/t_acme/invites/cancel') {
        return { status: 200, body: { team_id: 't_acme', invited_email: req.body.email, cancelled: true } };
      }
      return { status: 404, body: { detail: { code: 'not_found', message: 'nope' } } };
    });

    try {
      const env = fakeApiEnv({
        CONSTELLA_API_URL: api.url,
        CONSTELLA_API_KEY: FAKE_KEY,
        CLAUDE_PLUGIN_DATA: data,
        CONSTELLA_HOME: data,
      });

      const listed = await run(CLI, ['team', 'list'], { env, cwd: repo.dir });
      assert.equal(listed.code, 0);
      assert.equal(JSON.parse(listed.stdout).teams[0].name, 'Acme Eng');

      const invited = await run(CLI, ['team', 'invite', 'bob@acme.dev', '--team-name', 'Acme Eng', '--write-config'], { env, cwd: repo.dir });
      assert.equal(invited.code, 0);
      const invJson = JSON.parse(invited.stdout);
      assert.equal(invJson.email, 'bob@acme.dev');
      assert.ok(fs.existsSync(path.join(repo.dir, '.constella.json')));
      assert.equal(readRepoConfig(repo.dir).team, 'team:t_acme');
      assert.equal(readRepoConfig(repo.dir).repo, 'acme/web');

      const joined = await run(CLI, ['team', 'join', 'https://the.constella.app/teams/join?invite=tok_123'], { env, cwd: repo.dir });
      assert.equal(joined.code, 0);
      assert.equal(JSON.parse(joined.stdout).joined, true);
      assert.deepEqual(api.requests.at(-1).body, { invite: 'https://the.constella.app/teams/join?invite=tok_123' });

      const joinedById = await run(CLI, ['team', 'join', 't_acme'], { env, cwd: repo.dir });
      assert.equal(joinedById.code, 0);
      assert.deepEqual(api.requests.at(-1).body, { team_id: 't_acme' });

      const cancelled = await run(CLI, ['team', 'cancel', 't_acme', 'bob@acme.dev'], { env, cwd: repo.dir });
      assert.equal(cancelled.code, 0);
      assert.equal(JSON.parse(cancelled.stdout).cancelled, true);
    } finally {
      await api.close();
    }
  });

  test('constella setup --join accepts invite right after checking key', async () => {
    const home = tempDir('constella-join-home-');
    cleanup.push(home);
    // Fake a cursor config dir so setup installs at least one tool cleanly
    fs.mkdirSync(path.join(home, '.cursor'), { recursive: true });

    const api = await fakeApi((req) => {
      if (req.method === 'GET' && req.url === '/platform/v1/me/tools') {
        return { status: 200, body: { tools: [] } };
      }
      if (req.method === 'POST' && req.url === '/platform/v1/me/teams/invites/accept') {
        return { status: 200, body: { team_id: 't_acme', box_id: 'team:t_acme', team_name: 'Acme Eng', role: 'member', joined: true } };
      }
      return { status: 404, body: {} };
    });

    try {
      const env = fakeApiEnv({
        HOME: home,
        CONSTELLA_HOME: path.join(home, '.constella'),
        CONSTELLA_API_URL: api.url,
        CONSTELLA_API_KEY: FAKE_KEY,
      });
      const res = await run(CLI, ['setup', '--only', 'cursor', '--join', 'tok_abc'], { env });
      assert.equal(res.code, 0, res.stdout + res.stderr);
      assert.match(res.stdout, /ok\s+team\s+joined Acme Eng \(team:t_acme\)/);
      assert.ok(api.requests.some((r) => r.url === '/platform/v1/me/teams/invites/accept' && r.body.invite === 'tok_abc'));
    } finally {
      await api.close();
    }
  });
});

describe('OpenCode personal mode .constella.json scoping', () => {
  test('uses me+team:<id> and fork repo with .constella.json, and falls back to me on 403 not_a_team_member', async () => {
    const repo = makeRepo({ remote: 'https://github.com/bob/web.git', branch: 'main', name: 'web' });
    cleanup.push(repo.parent);
    writeRepoConfig(repo.dir, { team: 'team:t_acme', repo: 'acme/web' });

    const api = await fakeApi((req) => {
      if (req.body.arguments.scope === 'me+team:t_acme') {
        return { status: 403, body: { detail: { code: 'not_a_team_member', message: 'not a member' } } };
      }
      return recallAnswer([{ id: 'p1', tier: 'repo', box: 'me', text: 'Personal note' }]);
    });

    try {
      let contextHandler = null;
      const plugin = await setupConstellaPlugin(
        {
          directory: repo.dir,
          session: { hook: (_name, fn) => { contextHandler = fn; } },
        },
        { apiUrl: api.url, token: FAKE_KEY },
      );
      const ev = { sessionId: 's1', system: [] };
      await contextHandler(ev);
      assert.equal(api.requests.length, 2);
      assert.deepEqual(api.requests[0].body.arguments.context_repos, ['acme/web']);
      assert.equal(api.requests[0].body.arguments.scope, 'me+team:t_acme');
      assert.equal(api.requests[1].body.arguments.scope, 'me');
      await plugin.dispose();
    } finally {
      await api.close();
    }
  });
});
