// The repo list (~/.constella/repos.json), "the box follows the repo", edits in another repo, and the save
// guard. Hooks run end to end as child processes against a fake Constella API on 127.0.0.1.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { checkSave, needsPlace, placeQuestion } from '../scripts/lib/guard.mjs';
import { editedFilesFromToolCall, pickMode } from '../scripts/lib/input.mjs';
import { filesByRepo, isSensitiveRelPath, isValidRepoSlug, normalizeSafeRelPath } from '../scripts/lib/repo.mjs';
import { loadState, saveState } from '../scripts/lib/state.mjs';
import {
  firstParagraph,
  folderBox,
  listRepos,
  loadRepos,
  originOf,
  readProfile,
  recordRepo,
  repoTeams,
  scanChildren,
} from '../scripts/lib/repos.mjs';
import { FAKE_KEY, cleanEnv, fakeApiEnv, contextOf, fakeApi, recallAnswer, removeDir, runHook, tempDir } from './helpers.mjs';

const cleanup = [];
after(() => cleanup.forEach(removeDir));

const TEAM_A = 'team:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const TEAM_B = 'team:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

/** A git repo at `parent/name` with one commit, `remote` as origin, and `.constella.json` when `team` is given. */
function gitRepo(parent, name, { remote, team, teamName, files = {} } = {}) {
  const dir = path.join(parent, name);
  fs.mkdirSync(dir, { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'ignore', env: cleanEnv() });
  git('init', '-q', '-b', 'main');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'init');
  if (remote) git('remote', 'add', 'origin', remote);
  if (team) fs.writeFileSync(path.join(dir, '.constella.json'), JSON.stringify({ team, ...(teamName ? { team_name: teamName } : {}) }));
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  }
  return dir;
}

/** A fresh CONSTELLA_HOME (where repos.json lives) and plugin data folder, plus the fake API and a key. */
function freshEnv(api = 'http://127.0.0.1:9', extra = {}) {
  const home = tempDir('constella-home-');
  const data = tempDir('constella-data-');
  cleanup.push(home, data);
  return fakeApiEnv({
    CONSTELLA_HOME: home,
    CLAUDE_PLUGIN_DATA: data,
    CLAUDE_PLUGIN_OPTION_API_KEY: FAKE_KEY,
    CONSTELLA_API_URL: api,
    ...extra,
  });
}

let sessionCounter = 0;
function session(cwd, event, extra = {}) {
  sessionCounter += 1;
  return { session_id: `repos-${process.pid}-${sessionCounter}`, cwd, hook_event_name: event, ...extra };
}

/** One folder of repos, the way a developer keeps them: a team backend, a team web app, an other-team repo, a personal one. */
function workspace() {
  const parent = tempDir('constella-ws-');
  cleanup.push(parent);
  const backend = gitRepo(parent, 'backend', {
    remote: 'git@github.com:Acme/Backend.git',
    team: TEAM_A,
    teamName: 'Acme',
    files: { 'pyproject.toml': '[project]\nname = "backend"\ndescription = "Acme API server."\ndependencies = ["fastapi"]\n', 'core/auth/x.py': '', 'products/billing/y.py': '' },
  });
  const web = gitRepo(parent, 'web', {
    remote: 'https://github.com/acme/web.git',
    team: TEAM_A,
    teamName: 'Acme',
    files: { 'package.json': JSON.stringify({ description: 'Acme web app.', dependencies: { react: '1' } }) },
  });
  const client = gitRepo(parent, 'client-site', { remote: 'git@github.com:client/site.git', team: TEAM_B, teamName: 'Client' });
  const personal = gitRepo(parent, 'my-site', {
    remote: 'git@github.com:me/my-site.git',
    files: { 'README.md': '# My site\n\n[![badge](x)](y)\n\nMy personal blog. Nothing to do with work.\n' },
  });
  fs.mkdirSync(path.join(parent, 'not-a-repo'));
  return { parent, backend, web, client, personal };
}

describe('repo profile and list (local only)', () => {
  test('firstParagraph skips headings, badges, lists and code', () => {
    const md = '# Title\n\n[![b](x)](y)\n<p>html</p>\n\n```sh\nnpm i\n```\n\n- a list\n\nThe real **first** line\ncontinues [here](http://x).\n\nNext para.';
    assert.equal(firstParagraph(md), 'The real first line continues here.');
  });

  test('readProfile: manifest description, stack, and parts one level into products/', () => {
    const ws = workspace();
    const p = readProfile(ws.backend);
    assert.equal(p.summary, 'Acme API server.');
    assert.deepEqual(p.stack, ['Python', 'FastAPI']);
    assert.ok(p.areas.includes('core/auth') && p.areas.includes('products/billing'), p.areas.join(','));
    assert.equal(readProfile(ws.personal).summary, 'My personal blog. Nothing to do with work.');
    assert.deepEqual(readProfile(ws.web).stack, ['JavaScript/TypeScript', 'React']);
  });

  test('recordRepo keeps the cached profile until the repo files change, and never stores a box', () => {
    const ws = workspace();
    const env = freshEnv();
    const first = recordRepo(env, { top: ws.backend, repo: 'acme/backend' });
    assert.equal(first.profile.summary, 'Acme API server.');
    // Tamper with the cache: an unchanged fingerprint means the profile is not read again.
    const file = path.join(env.CONSTELLA_HOME, 'repos.json');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    saved.repos['acme/backend'].profile.summary = 'cached';
    fs.writeFileSync(file, JSON.stringify(saved));
    assert.equal(recordRepo(env, { top: ws.backend, repo: 'acme/backend' }).profile.summary, 'cached');
    // A new top folder changes the fingerprint: read again.
    fs.mkdirSync(path.join(ws.backend, 'deploy'));
    assert.equal(recordRepo(env, { top: ws.backend, repo: 'acme/backend' }).profile.summary, 'Acme API server.');
    const raw = fs.readFileSync(file, 'utf8');
    assert.ok(!raw.includes('team:'), 'no box is ever stored in repos.json');
  });

  test('scanChildren finds the repos one level down and reads origin without running git', () => {
    const ws = workspace();
    const found = scanChildren(ws.parent).map((f) => f.repo).sort();
    assert.deepEqual(found, ['acme/backend', 'acme/web', 'client/site', 'me/my-site']);
    assert.equal(originOf(ws.web), 'https://github.com/acme/web.git');
    assert.deepEqual(scanChildren(path.join(ws.parent, 'not-a-repo')), []);
  });

  test('a worktree folder (.git is a file) still gives the origin', () => {
    const ws = workspace();
    const wt = path.join(ws.parent, 'backend-lane');
    execFileSync('git', ['-C', ws.backend, 'worktree', 'add', '-q', '--detach', wt], { stdio: 'ignore', env: cleanEnv() });
    assert.ok(fs.statSync(path.join(wt, '.git')).isFile());
    assert.equal(originOf(wt), 'git@github.com:Acme/Backend.git');
  });

  test('the box is read fresh: unlinking a repo makes it personal at once', () => {
    const ws = workspace();
    const env = freshEnv();
    assert.equal(folderBox(env, ws.web).team, TEAM_A);
    fs.unlinkSync(path.join(ws.web, '.constella.json'));
    const box = folderBox(env, ws.web);
    assert.equal(box.shared, false);
    assert.equal(box.recallScope, 'me');
  });

  test('a team this account was just refused by counts as no team', () => {
    const ws = workspace();
    const env = freshEnv();
    fs.writeFileSync(path.join(env.CONSTELLA_HOME, 'team-access-denied.json'), JSON.stringify({ [TEAM_B]: Date.now() + 3600e3 }));
    assert.equal(folderBox(env, ws.client).shared, false);
  });

  test('repoTeams: a repo with one linked folder and one unlinked clone is still that team', () => {
    const ws = workspace();
    const env = freshEnv();
    const clone = gitRepo(ws.parent, 'backend-clone', { remote: 'git@github.com:Acme/Backend.git' });
    recordRepo(env, { top: ws.backend, repo: 'acme/backend' });
    recordRepo(env, { top: clone, repo: 'acme/backend' });
    const { known, teams } = repoTeams(env, 'acme/backend');
    assert.equal(known, true);
    assert.deepEqual([...teams], [TEAM_A]);
    assert.deepEqual(repoTeams(env, 'nobody/never-seen'), { known: false, teams: new Set() });
  });

  test('listRepos drops folders that no longer exist', () => {
    const ws = workspace();
    const env = freshEnv();
    recordRepo(env, { top: ws.personal, repo: 'me/my-site' });
    fs.rmSync(ws.personal, { recursive: true, force: true });
    assert.deepEqual(listRepos(env), []);
  });
});

describe('save guard (memory_add)', () => {
  function guardEnv() {
    const ws = workspace();
    const env = freshEnv();
    for (const [top, repo] of [[ws.backend, 'acme/backend'], [ws.web, 'acme/web'], [ws.client, 'client/site'], [ws.personal, 'me/my-site']]) {
      recordRepo(env, { top, repo });
    }
    return { ws, env };
  }

  test('a team save pinned to a personal repo is refused', () => {
    const { env } = guardEnv();
    const v = checkSave(env, { to: TEAM_A, kind: 'decision', text: 'x', places: [{ repo: 'me/my-site', path: 'src/' }] });
    assert.equal(v.deny, true);
    assert.equal(v.repo, 'me/my-site');
    assert.match(v.reason, /personal repo/);
    assert.match(v.reason, /to="me"/);
    // A bare "team" (the default team) is refused just the same.
    assert.equal(checkSave(env, { to: 'team', places: [{ repo: 'me/my-site' }] }).deny, true);
  });

  test('a team save pinned to another team\'s repo is refused and names the right box', () => {
    const { env } = guardEnv();
    const v = checkSave(env, { to: TEAM_A, places: [{ repo: 'client/site' }] });
    assert.equal(v.deny, true);
    assert.ok(v.reason.includes(`to="${TEAM_B}"`), v.reason);
  });

  test('allowed: the repo\'s own team, the bare 32-hex id, personal saves, no repo, and repos never seen here', () => {
    const { env } = guardEnv();
    assert.equal(checkSave(env, { to: TEAM_A, places: [{ repo: 'acme/backend' }, { repo: 'acme/web', path: 'src/' }] }).deny, false);
    assert.equal(checkSave(env, { to: TEAM_A.slice(5), places: [{ repo: 'acme/backend' }] }).deny, false);
    assert.equal(checkSave(env, { to: 'me', places: [{ repo: 'acme/backend' }] }).deny, false);
    assert.equal(checkSave(env, { places: [{ repo: 'me/my-site' }] }).deny, false);
    assert.equal(checkSave(env, { to: TEAM_A }).deny, false);
    assert.equal(checkSave(env, { to: TEAM_A, places: [{ kind: 'role', key: 'cto' }] }).deny, false);
    assert.equal(checkSave(env, { to: TEAM_A, places: [{ repo: 'someone/elsewhere' }] }).deny, false);
    assert.equal(checkSave(env, null).deny, false);
  });

  test('the hook prints a deny decision for a refused save and nothing for an allowed one', async () => {
    const { ws, env } = guardEnv();
    const toolName = 'mcp__plugin_constella_constella__memory_add';
    assert.equal(pickMode([], { hook_event_name: 'PreToolUse', tool_name: toolName }), 'save');
    assert.equal(pickMode([], { hook_event_name: 'PreToolUse', tool_name: 'Edit' }), 'file');

    const bad = await runHook('save', session(ws.personal, 'PreToolUse', { tool_name: toolName, tool_input: { to: TEAM_A, text: 'x', places: [{ repo: 'me/my-site' }] } }), env);
    assert.equal(bad.code, 0);
    assert.equal(bad.stderr, '');
    const out = JSON.parse(bad.stdout).hookSpecificOutput;
    assert.equal(out.hookEventName, 'PreToolUse');
    assert.equal(out.permissionDecision, 'deny');
    assert.match(out.permissionDecisionReason, /team link/);

    const good = await runHook('save', session(ws.backend, 'PreToolUse', { tool_name: toolName, tool_input: { to: TEAM_A, text: 'x', places: [{ repo: 'acme/backend' }] } }), env);
    assert.equal(good.code, 0);
    assert.equal(good.stdout, '');
  });

  test('needsPlace: only a new memory with no `places` at all', () => {
    assert.equal(needsPlace({ text: 'x' }), true);
    assert.equal(needsPlace({ text: 'x', to: TEAM_A }), true);
    assert.equal(needsPlace({ text: 'x', places: null }), true);
    assert.equal(needsPlace({ text: 'x', places: 'acme/web' }), true);
    // `[]` is an answer: true everywhere. Any place is an answer too, repo or not.
    assert.equal(needsPlace({ text: 'x', places: [] }), false);
    assert.equal(needsPlace({ text: 'x', places: [{ repo: 'acme/web' }] }), false);
    assert.equal(needsPlace({ text: 'x', places: [{ kind: 'client', key: 'north' }] }), false);
    // The server keeps the old memory's places for these two.
    assert.equal(needsPlace({ text: 'x', replaces: 'old-id' }), false);
    assert.equal(needsPlace({ text: 'x', same_as: 'old-id' }), false);
    assert.equal(needsPlace(null), false);
  });

  test('placeQuestion: offers the repo, "everywhere" and a non-repo place, and picks none of them', () => {
    const one = placeQuestion(['acme/web']);
    assert.ok(one.includes('places=[{"repo": "acme/web"}]'), one);
    assert.ok(one.includes('places=[]'), one);
    assert.ok(one.includes('"kind": "client"'), one);
    assert.ok(one.includes('subject='), one);
    assert.ok(one.includes('"function_name"'), one);
    assert.match(one, /Go by what the memory says, not by the folder/);
    assert.match(one, /current tab, or a recent edit alone/);
    const many = placeQuestion(['acme/web', 'acme/backend', 'me/my-site']);
    assert.match(many, /acme\/backend, me\/my-site/);
  });

  test('shared repo path helpers normalize safely and never run hook side effects on import', async () => {
    const ws = workspace();
    assert.equal(isValidRepoSlug('acme/backend'), true);
    assert.equal(isValidRepoSlug('local-only'), false);
    assert.equal(normalizeSafeRelPath('./core/auth/x.py'), 'core/auth/x.py');
    assert.equal(normalizeSafeRelPath('core/auth/'), 'core/auth');
    for (const bad of ['/etc/passwd', '../escape.py', 'a/../b.py', '.git/config', '.GIT/config', 'sub/.git/config', 'C:\\secret.txt', 'https://example.com/a', '']) {
      assert.equal(normalizeSafeRelPath(bad), null, `expected null for ${bad}`);
    }
    for (const secret of [
      '.env', '.env.production', 'prod.env', '.envrc', '.git-credentials',
      'certs/server.pem', '.ssh/id_rsa', '.docker/config.json',
      'config/firebase-admin.json', 'keys/service_account.json', 'infra/terraform.tfvars',
    ]) {
      assert.equal(isSensitiveRelPath(secret), true, `expected sensitive for ${secret}`);
    }
    assert.equal(isSensitiveRelPath('.env.example'), false);
    assert.equal(isSensitiveRelPath('core/auth/x.py'), false);

    // Nested git repo inside outer repo gets its OWN repo slug, never credited to the enclosing repo.
    const nested = gitRepo(path.join(ws.backend, 'vendor'), 'private-lib', {
      remote: 'git@github.com:SecretCo/Private-Lib.git',
      files: { 'src/lib.py': '' },
    });
    // Active embedded worktree (.claude/worktrees/feat) normalizes to its own worktree root (core/commit.py).
    const wtDir = path.join(ws.backend, '.claude', 'worktrees', 'feat');
    fs.mkdirSync(path.dirname(wtDir), { recursive: true });
    execFileSync('git', ['-C', ws.backend, 'worktree', 'add', '-q', '--detach', wtDir], { stdio: 'ignore', env: cleanEnv() });
    fs.mkdirSync(path.join(wtDir, 'core'), { recursive: true });
    fs.writeFileSync(path.join(wtDir, 'core', 'commit.py'), '');

    // Relative paths without a verified cwd are dropped rather than guessed from process.cwd().
    assert.deepEqual(await filesByRepo(['core/auth/x.py'], ''), []);
    const grouped = await filesByRepo(
      [
        path.join(ws.backend, 'core/auth/x.py'),
        path.join(ws.backend, '.git/HEAD'),
        '/tmp/outside-any-repo.txt',
        path.join(nested, 'src/lib.py'),
        path.join(wtDir, 'core/commit.py'),
        path.join(ws.backend, '.claude/worktrees/deleted-wt/core/gone.py'),
        path.join(ws.web, 'package.json'),
      ],
      ws.backend,
    );
    assert.deepEqual(
      grouped.map((g) => ({ detected: g.detected, rels: g.rels })),
      [
        { detected: 'acme/backend', rels: ['core/auth/x.py'] },
        { detected: 'secretco/private-lib', rels: ['src/lib.py'] },
        { detected: 'acme/backend', rels: ['core/commit.py'] },
        { detected: 'acme/web', rels: ['package.json'] },
      ],
    );

    // editedFilesFromToolCall strictly reads edit tool inputs only.
    assert.deepEqual(editedFilesFromToolCall('Read', { file_path: '/a/b.py' }), []);
    assert.deepEqual(editedFilesFromToolCall('Edit', { file_path: '/a/b.py' }), ['/a/b.py']);
    assert.deepEqual(
      editedFilesFromToolCall('MultiEdit', { file_path: '/a/b.py', edits: [{ file_path: '/a/c.py' }] }),
      ['/a/b.py', '/a/c.py'],
    );
  });

  describe('a save that leaves `places` out', () => {
    const toolName = 'mcp__plugin_constella_constella__memory_add';
    const save = (input, env) => runHook('save', { hook_event_name: 'PreToolUse', tool_name: toolName, ...input }, env);
    const denied = (res) => {
      assert.equal(res.code, 0);
      assert.equal(res.stderr, '');
      if (!res.stdout) return '';
      const out = JSON.parse(res.stdout).hookSpecificOutput;
      assert.equal(out.hookEventName, 'PreToolUse');
      assert.equal(out.permissionDecision, 'deny');
      // It asks. It never edits the save itself.
      assert.equal('updatedInput' in out, false);
      return out.permissionDecisionReason;
    };

    test('in a repo it is sent back once with the question, without calling the network', async () => {
      const { ws } = guardEnv();
      const api = await fakeApi(() => recallAnswer([]));
      try {
        const env = freshEnv(api.url);
        const first = session(ws.backend, 'PreToolUse', { tool_input: { kind: 'rule', text: 'Run the migration before the deploy.' } });
        assert.match(denied(await save(first, env)), /places=\[\{"repo": "acme\/backend"\}\]/);
        // The same memory sent again unchanged goes through: a memory is never lost over a missing label.
        assert.equal(denied(await save(first, env)), '');
        // Another memory gets its own question.
        const second = { ...first, tool_input: { kind: 'rule', text: 'Never edit the generated client.' } };
        assert.notEqual(denied(await save(second, env)), '');
        assert.equal(api.requests.length, 0);
      } finally {
        await api.close();
      }
    });

    test('the answers it asks for are accepted', async () => {
      const { ws, env } = guardEnv();
      for (const places of [[{ repo: 'acme/backend', path: 'db/' }], [], [{ kind: 'client', key: 'north' }]]) {
        assert.equal(denied(await save(session(ws.backend, 'PreToolUse', { tool_input: { text: 'x', places } }), env)), '');
      }
      assert.equal(denied(await save(session(ws.backend, 'PreToolUse', { tool_input: { text: 'x', replaces: 'old' } }), env)), '');
    });

    test('outside a repo it is allowed, unless this session already worked in one', async () => {
      const { ws, env } = guardEnv();
      const outside = session(ws.parent, 'PreToolUse', { tool_input: { text: 'Prefer short replies.' } });
      assert.equal(denied(await save(outside, env)), '');
      const state = loadState(env, outside.session_id);
      state.loaded.add('acme/web');
      saveState(state);
      assert.match(denied(await save(outside, env)), /"acme\/web"/);
    });

    test('it names every repo this session worked in', async () => {
      const { ws, env } = guardEnv();
      const input = session(ws.backend, 'PreToolUse', { tool_input: { text: 'The API and the app share one login.' } });
      const state = loadState(env, input.session_id);
      state.loaded.add('acme/web');
      saveState(state);
      const reason = denied(await save(input, env));
      assert.ok(reason.includes('acme/backend') && reason.includes('acme/web'), reason);
    });

    test('when it cannot remember that it asked, it lets the save through', async () => {
      const { ws, env } = guardEnv();
      const file = path.join(tempDir('constella-file-'), 'not-a-folder');
      cleanup.push(path.dirname(file));
      fs.writeFileSync(file, '');
      assert.equal(denied(await save(session(ws.backend, 'PreToolUse', { tool_input: { text: 'x' } }), { ...env, CLAUDE_PLUGIN_DATA: file })), '');
    });

    test('the team check still answers first', async () => {
      const { ws, env } = guardEnv();
      const reason = denied(await save(session(ws.personal, 'PreToolUse', { tool_input: { to: TEAM_A, text: 'x', places: [{ repo: 'me/my-site' }] } }), env));
      assert.match(reason, /personal repo/);
    });
  });

  test('the Claude Code hook config sends Constella memory_add calls to the guard', () => {
    const hooks = JSON.parse(fs.readFileSync(new URL('../hooks/hooks.json', import.meta.url), 'utf8')).hooks.PreToolUse;
    const entry = hooks.find((h) => h.hooks.some((x) => x.command.endsWith(' save')));
    assert.ok(entry, 'a save hook exists');
    const re = new RegExp(`^(?:${entry.matcher})$`);
    for (const name of ['mcp__plugin_constella_constella__memory_add', 'mcp__constella__memory_add', 'mcp__claude_ai_Constella__memory_add', 'mcp__constella-canvas__memory_add']) {
      assert.ok(re.test(name), name);
    }
    assert.ok(!re.test('mcp__plugin_constella_constella__memory_recall'));
    assert.ok(!re.test('Edit'));
  });

  test('the by-hand Codex hooks send memory_add to the same guard', () => {
    const plugin = JSON.parse(fs.readFileSync(new URL('../hooks/hooks.json', import.meta.url), 'utf8')).hooks.PreToolUse;
    const byHand = JSON.parse(fs.readFileSync(new URL('../codex/hooks.json', import.meta.url), 'utf8')).hooks.PreToolUse;
    const wanted = plugin.find((h) => h.hooks.some((x) => x.command.endsWith(' save')));
    const entry = byHand.find((h) => h.hooks.some((x) => x.command.endsWith(' save --client codex')));
    assert.ok(entry, 'a save hook exists');
    assert.equal(entry.matcher, wanted.matcher);
  });
});

describe('session start with other repos', () => {
  test('outside git: lists the repos in this folder, each with its OWN load call and save target', async () => {
    const ws = workspace();
    const api = await fakeApi(() => recallAnswer([{ id: 'r1', tier: 'rule', text: 'Plain words in replies.' }]));
    try {
      const env = freshEnv(api.url);
      const startEvt = session(ws.parent, 'SessionStart', { source: 'startup' });
      const res = await runHook('start', startEvt, env);
      assert.equal(res.code, 0);
      assert.equal(res.stderr, '');
      assert.deepEqual(api.requests[0].body.arguments, { mode: 'start', limit: 50, scope: 'me', session_id: startEvt.session_id });
      const text = contextOf(res.stdout);
      assert.ok(text.startsWith(`Constella memory (no git repo here: ${path.basename(ws.parent)})`));
      assert.ok(text.includes('[r1]'));
      // Team repo: its own scope and save target.
      assert.ok(text.includes(`- acme/backend (team Acme; folder ${ws.backend}): Acme API server.`), text);
      assert.ok(text.includes(`load: memory_recall(context_repos=["acme/backend"], scope="me+${TEAM_A}", mode="start") · save: to="${TEAM_A}"`));
      // The other team's repo: its own box, not team A's.
      assert.ok(text.includes(`load: memory_recall(context_repos=["client/site"], scope="me+${TEAM_B}", mode="start") · save: to="${TEAM_B}"`));
      // Personal repo: no scope, saves to me.
      assert.ok(text.includes('load: memory_recall(context_repos=["me/my-site"], mode="start") · save: to="me"'));
      assert.ok(text.length <= 10000);
      // The scan was recorded for next time, without any box.
      assert.deepEqual(Object.keys(loadRepos(env).repos).sort(), ['acme/backend', 'acme/web', 'client/site', 'me/my-site']);
    } finally {
      await api.close();
    }
  });

  test('outside git with no key: the local repo list still shows', async () => {
    const ws = workspace();
    const env = freshEnv('http://127.0.0.1:9', { CLAUDE_PLUGIN_OPTION_API_KEY: undefined });
    delete env.CLAUDE_PLUGIN_OPTION_API_KEY;
    const res = await runHook('start', session(ws.parent, 'SessionStart', { source: 'startup' }), env);
    const text = contextOf(res.stdout);
    assert.ok(text.includes('were not loaded automatically'));
    assert.ok(text.includes('load: memory_recall(context_repos=["me/my-site"], mode="start") · save: to="me"'));
  });

  test('inside a team repo: only repos of the SAME team are listed', async () => {
    const ws = workspace();
    const api = await fakeApi(() => recallAnswer([]));
    try {
      const env = freshEnv(api.url);
      // This machine has seen all four.
      await runHook('start', session(ws.parent, 'SessionStart', { source: 'startup' }), env);
      const res = await runHook('start', session(ws.backend, 'SessionStart', { source: 'startup' }), env);
      const text = contextOf(res.stdout);
      assert.ok(text.includes('Other repos of this team on this machine'), text);
      assert.ok(text.includes('acme/web (team Acme'));
      assert.ok(!text.includes('client/site'), 'another team\'s repo never shows');
      assert.ok(!text.includes('me/my-site'), 'a personal repo never shows');
      assert.ok(!text.includes('acme/backend (team'), 'not itself');
    } finally {
      await api.close();
    }
  });

  test('inside a personal repo: no other repos at all', async () => {
    const ws = workspace();
    const api = await fakeApi(() => recallAnswer([]));
    try {
      const env = freshEnv(api.url);
      await runHook('start', session(ws.parent, 'SessionStart', { source: 'startup' }), env);
      const personalEvt = session(ws.personal, 'SessionStart', { source: 'startup' });
      const res = await runHook('start', personalEvt, env);
      const text = contextOf(res.stdout);
      assert.ok(text.startsWith('Constella memory (repo: me/my-site'));
      assert.ok(!text.includes('acme/'), 'no work repo names in a personal session');
      assert.ok(!text.includes('client/'));
      assert.ok(!text.includes('team:'));
      assert.deepEqual(api.requests.at(-1).body.arguments, { mode: 'start', context_repos: ['me/my-site'], limit: 50, scope: 'me', session_id: personalEvt.session_id });
    } finally {
      await api.close();
    }
  });

  test('an unlinked clone of a team repo says the team is linked in another folder, and stays personal', async () => {
    const ws = workspace();
    const clone = gitRepo(ws.parent, 'backend-clone', { remote: 'git@github.com:Acme/Backend.git' });
    const api = await fakeApi(() => recallAnswer([]));
    try {
      const env = freshEnv(api.url);
      await runHook('start', session(ws.backend, 'SessionStart', { source: 'startup' }), env);
      const cloneEvt = session(clone, 'SessionStart', { source: 'startup' });
      const res = await runHook('start', cloneEvt, env);
      const text = contextOf(res.stdout);
      assert.ok(text.includes(`acme/backend is linked to team Acme in another folder (${ws.backend})`), text);
      assert.deepEqual(api.requests.at(-1).body.arguments, { mode: 'start', context_repos: ['acme/backend'], limit: 50, scope: 'me', session_id: cloneEvt.session_id });
    } finally {
      await api.close();
    }
  });
});

describe('editing a file in another repo', () => {
  test('the first edit there brings that repo\'s rules with ITS box; later edits only file items', async () => {
    const ws = workspace();
    const api = await fakeApi((req) => {
      const a = req.body.arguments;
      if (a.repo === 'acme/backend' && a.limit === 25) {
        return recallAnswer([
          { id: 'rb', tier: 'rule', text: 'Backend: migrations only through Alembic.' },
          { id: 'hb', tier: 'handoff', text: 'Goal: billing. Next: tests.' },
          { id: 'fb', tier: 'file', text: 'core/auth tokens refresh in one place.' },
        ]);
      }
      if (a.repo === 'acme/backend') return recallAnswer([{ id: 'fb2', tier: 'file', text: 'products/billing uses Stripe.' }, { id: 'rb', tier: 'rule', text: 'again' }]);
      return recallAnswer([]);
    });
    try {
      const env = freshEnv(api.url);
      const start = session(ws.personal, 'SessionStart', { source: 'startup' });
      await runHook('start', start, env);
      const edit = (file) => ({ ...start, hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: file, old_string: 'a', new_string: 'b' } });

      // Same repo as the session: the usual file call.
      await runHook('file', edit(path.join(ws.personal, 'src', 'a.md')), env);
      assert.deepEqual(api.requests.at(-1).body.arguments, { mode: 'start', repo: 'me/my-site', files: ['src/a.md'], limit: 6, scope: 'me', session_id: start.session_id });

      // First edit in the team backend, from a session that started in a personal repo.
      const first = await runHook('file', edit(path.join(ws.backend, 'core', 'auth', 'x.py')), env);
      assert.equal(first.code, 0);
      assert.deepEqual(api.requests.at(-1).body.arguments, { mode: 'start', repo: 'acme/backend', files: ['core/auth/x.py'], limit: 25, scope: `me+${TEAM_A}`, session_id: start.session_id });
      const text = contextOf(first.stdout);
      assert.ok(text.startsWith('Constella memory for acme/backend (team Acme)'), text);
      assert.ok(text.includes(`Saves about acme/backend go to to="${TEAM_A}"`));
      assert.ok(text.includes('[rb]') && text.includes('id hb') && text.includes('[fb]'));
      assert.ok(text.length <= 3000);

      // Same folder again: no call. Another folder: file items only, and nothing shown twice.
      const calls = api.requests.length;
      await runHook('file', edit(path.join(ws.backend, 'core', 'auth', 'y.py')), env);
      assert.equal(api.requests.length, calls);
      const second = await runHook('file', edit(path.join(ws.backend, 'products', 'billing', 'y.py')), env);
      assert.deepEqual(api.requests.at(-1).body.arguments, { mode: 'start', repo: 'acme/backend', files: ['products/billing/y.py'], limit: 6, scope: `me+${TEAM_A}`, session_id: start.session_id });
      const text2 = contextOf(second.stdout);
      assert.ok(text2.includes('[fb2]') && !text2.includes('[rb]'));
      // File-edit recall remains strictly advisory; recent edits are never auto-attached to saves.
      const saveRes = await runHook(
        'save',
        { ...start, hook_event_name: 'PreToolUse', tool_name: 'mcp__plugin_constella_constella__memory_add', tool_input: { kind: 'rule', text: 'Always check billing webhooks.' } },
        env,
      );
      const saveOut = JSON.parse(saveRes.stdout).hookSpecificOutput;
      assert.equal(saveOut.permissionDecision, 'deny');
      assert.equal('updatedInput' in saveOut, false);
      assert.doesNotMatch(saveOut.permissionDecisionReason, /products\/billing\/y\.py/);
    } finally {
      await api.close();
    }
  });

  test('a session started outside git loads a repo on its first edit there', async () => {
    const ws = workspace();
    const api = await fakeApi(() => recallAnswer([{ id: 'rp', tier: 'rule', text: 'Personal site: no tracking scripts.' }]));
    try {
      const env = freshEnv(api.url);
      const start = session(ws.parent, 'SessionStart', { source: 'startup' });
      await runHook('start', start, env);
      const res = await runHook('file', { ...start, hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: path.join(ws.personal, 'new', 'page.md'), content: '' } }, env);
      assert.deepEqual(api.requests.at(-1).body.arguments, { mode: 'start', repo: 'me/my-site', files: ['new/page.md'], limit: 25, scope: 'me', session_id: start.session_id });
      const text = contextOf(res.stdout);
      assert.ok(text.includes('Constella memory for me/my-site (personal)'));
      assert.ok(text.includes('Saves about me/my-site go to to="me"'));
    } finally {
      await api.close();
    }
  });
});

describe('folder scan keeps the main folder first', () => {
  test('a second clone found by a scan never becomes the shown folder or the profile source', async () => {
    const { recordRepos } = await import('../scripts/lib/repos.mjs');
    const parent = tempDir('constella-ws-');
    cleanup.push(parent);
    const main = gitRepo(parent, 'mobile', { remote: 'git@github.com:acme/mobile.git', files: { 'CLAUDE.md': '# CLAUDE.md\n\nThis file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.\n\nFlutter app for Acme.\n' } });
    const lane = gitRepo(parent, 'mobile-fix', { remote: 'git@github.com:acme/mobile.git', files: { 'CLAUDE.md': 'Old notes about a simulator bug.\n' } });
    const env = freshEnv();
    recordRepos(env, scanChildren(parent));
    recordRepos(env, scanChildren(parent));
    const entry = loadRepos(env).repos['acme/mobile'];
    assert.deepEqual(entry.dirs, [main, lane]);
    assert.equal(entry.profile.summary, 'Flutter app for Acme.');
    // A real visit to the side folder does move it first.
    recordRepo(env, { top: lane, repo: 'acme/mobile' });
    assert.equal(loadRepos(env).repos['acme/mobile'].dirs[0], lane);
  });
});
