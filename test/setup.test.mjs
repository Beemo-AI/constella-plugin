// `constella setup`: the saved key, the browser sign-in (against a fake sign-in server), and what is written
// for each AI tool (with fake `claude` and `codex` programs on PATH). No real network, key, browser or tool.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { describe, test } from 'node:test';

import { CLI, FAKE_KEY, ROOT, cleanEnv, fakeApi, fakeApiEnv, makeRepo, removeDir, run, runHook, tempDir } from './helpers.mjs';
import { apiBase, apiKey } from '../scripts/lib/api.mjs';
import { readCredentials, sameServer, savedFor, writeCredentials } from '../scripts/lib/credentials.mjs';
import { WEB_APP_URL, page, readSignIn, runSignIn, terminalApp } from '../scripts/lib/signin.mjs';
import { findSavedKey } from '../scripts/lib/setup.mjs';
import { withClaudeAutoUpdate, withCodexServer } from '../scripts/lib/tools.mjs';

const HEADERS = path.join(ROOT, 'scripts', 'mcp-headers.mjs');

/** A fake Constella: the sign-in routes, the key route and the "does this key work" route. */
async function fakeConstella({ keyRoute = true } = {}) {
  const calls = [];
  const server = http.createServer((req, res) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      calls.push({ method: req.method, path: url.pathname, query: url.searchParams, headers: req.headers, body: data });
      const json = (status, body) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (url.pathname === '/mcp/oauth/register') return json(201, { client_id: 'client_1' });
      if (url.pathname === '/mcp/oauth/authorize') {
        // The real page signs the person in; the fake one sends the "browser" straight back.
        const back = new URL(url.searchParams.get('redirect_uri'));
        back.searchParams.set('code', 'one_time_code');
        back.searchParams.set('state', url.searchParams.get('state'));
        res.writeHead(302, { location: back.toString() });
        return res.end();
      }
      if (url.pathname === '/mcp/oauth/token') return json(200, { access_token: 'cot_access', refresh_token: 'cor_r', scope: 'constella:mcp constella:mcp:write constella:key' });
      if (url.pathname === '/mcp/oauth/api-key' && keyRoute) {
        return req.headers.authorization === 'Bearer cot_access' ? json(200, { api_key: FAKE_KEY, email: 'me@example.com' }) : json(403, { error: 'insufficient_scope' });
      }
      if (url.pathname === '/mcp/oauth/revoke') return json(200, {});
      if (url.pathname === '/platform/v1/me/tools') return req.headers.authorization === `Bearer ${FAKE_KEY}` ? json(200, { tools: [] }) : json(401, { detail: 'no' });
      res.writeHead(404, { 'content-type': 'text/plain' });
      return res.end('Not Found');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    calls,
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}

/** Folders for one test: a Constella home, a fake Cursor home, and a bin folder with fake `claude`/`codex`. */
function sandbox({ tools = [], codexListFails = false } = {}) {
  const dir = tempDir('constella-setup-');
  const home = path.join(dir, 'home');
  const cursor = path.join(dir, 'cursor');
  const codexHome = path.join(dir, 'codex');
  const bin = path.join(dir, 'bin');
  const claude = path.join(dir, 'claude');
  const log = path.join(dir, 'calls.log');
  fs.mkdirSync(bin, { recursive: true });
  for (const tool of tools) {
    // Each fake logs its arguments, one call per line, and answers like the real tool where setup looks.
    const script = `#!/bin/sh
echo "${tool} $*" >> "${log}"
if [ "${tool}" = "codex" ] && [ "$1" != "--version" ] && [ -n "$CODEX_HOME" ] && [ ! -d "$CODEX_HOME" ]; then
  echo "WARNING: proceeding, even though we could not create PATH aliases: CODEX_HOME points to \\"$CODEX_HOME\\", but that path does not exist" >&2
  echo "Error: failed to resolve CODEX_HOME" >&2; exit 1
fi
if [ "${tool}" = "codex" ] && [ "$1" = "mcp" ] && [ "$2" = "list" ]; then
  ${codexListFails ? 'echo "config error" >&2; exit 1' : 'echo "constella   http://x/mcp   -   enabled   Bearer token"; exit 0'}
fi
if [ "${tool}" = "claude" ] && [ "$1" = "mcp" ] && [ "$2" = "get" ]; then echo "No MCP server found"; exit 1; fi
exit 0
`;
    fs.writeFileSync(path.join(bin, tool), script, { mode: 0o755 });
  }
  const env = (extra = {}) =>
    cleanEnv({ PATH: `${bin}:/usr/bin:/bin:${path.dirname(process.execPath)}`, CONSTELLA_HOME: home, CONSTELLA_CURSOR_HOME: cursor, CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: claude, ...extra });
  return { dir, home, cursor, codexHome, claude, log, env, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []) };
}

function stopHelper(home) {
  try {
    const { pid } = JSON.parse(fs.readFileSync(path.join(home, 'signin.json'), 'utf8'));
    if (pid) process.kill(pid);
  } catch {
    /* no helper left */
  }
}

describe('the saved key', () => {
  test('a bare URL override cannot move a key, even to a different local port', async (t) => {
    const box = sandbox();
    const api = await fakeApi();
    t.after(async () => { await api.close(); removeDir(box.dir); });
    for (const source of [{ CONSTELLA_API_KEY: FAKE_KEY }, { CLAUDE_PLUGIN_OPTION_API_KEY: FAKE_KEY }]) {
      assert.equal(apiKey(box.env(source)), FAKE_KEY);
      for (const url of [api.url, 'http://api.constella.app', 'https://api.constella.app:1234',
        'https://api.constella.app.other.example', 'https://user@api.constella.app', 'not-a-url']) {
        assert.equal(apiKey(box.env({ ...source, CONSTELLA_API_URL: url })), '');
      }
      const env = box.env({ ...source, CONSTELLA_API_URL: api.url });
      const cli = await run(CLI, ['recall', '--repo', 'a/b'], { env });
      assert.equal(cli.code, 2);
      await runHook('start', { session_id: 's1', cwd: box.dir, hook_event_name: 'SessionStart' }, env);
      assert.equal(api.requests.length, 0);
    }
    writeCredentials({ api_key: FAKE_KEY, api_url: api.url }, box.env());
    assert.equal(apiKey(box.env({ CONSTELLA_API_URL: api.url, CONSTELLA_API_KEY: 'other-key' })), '');
    assert.equal(apiKey(box.env({ CONSTELLA_API_URL: 'https://api.constella.app', CONSTELLA_API_KEY: FAKE_KEY })), '');
  });

  test('is written for this user only, and read back', () => {
    const box = sandbox();
    try {
      const env = box.env();
      const file = writeCredentials({ api_key: FAKE_KEY, api_url: 'https://api.constella.app/', email: 'me@example.com' }, env);
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
      assert.equal(fs.statSync(box.home).mode & 0o777, 0o700);
      assert.deepEqual({ ...readCredentials(env), saved_at: '' }, { api_key: FAKE_KEY, api_url: 'https://api.constella.app', email: 'me@example.com', saved_at: '' });
    } finally {
      removeDir(box.dir);
    }
  });

  test('is only ever used for the server it was saved for', () => {
    const box = sandbox();
    try {
      const env = box.env();
      writeCredentials({ api_key: FAKE_KEY, api_url: 'https://api.constella.app' }, env);
      assert.equal(apiKey(env), FAKE_KEY);
      assert.equal(apiBase(env), 'https://api.constella.app');
      // The same production server under its other address: fine.
      assert.equal(apiKey({ ...env, CONSTELLA_API_URL: 'https://fastfind.app' }), FAKE_KEY);
      assert.equal(sameServer('https://www.fastfind.app/mcp', 'https://api.constella.app'), true);
      // Another server (a local one, a look-alike): the saved key is not handed out.
      assert.equal(apiKey({ ...env, CONSTELLA_API_URL: 'http://127.0.0.1:8030' }), '');
      assert.equal(savedFor('https://api.constella.app.evil.example', env), null);
      // A key in the environment always wins, and then the saved server is not used either.
      assert.equal(apiKey({ ...env, CONSTELLA_API_KEY: 'csk_other' }), 'csk_other');
      assert.equal(apiBase({ ...env, CONSTELLA_API_KEY: 'csk_other' }), 'https://api.constella.app');
    } finally {
      removeDir(box.dir);
    }
  });

  test('a key saved for a local server makes that server the default', () => {
    const box = sandbox();
    try {
      const env = box.env();
      writeCredentials({ api_key: FAKE_KEY, api_url: 'http://127.0.0.1:8030' }, env);
      assert.equal(apiBase(env), 'http://127.0.0.1:8030');
      assert.equal(apiKey(env), FAKE_KEY);
    } finally {
      removeDir(box.dir);
    }
  });

  test('the hook loads memory with the saved key, with no key in the environment', async () => {
    const box = sandbox();
    const api = await fakeApi(() => ({ status: 200, body: { result: { text: 'Constella memory (repo: acme/web-app)', sources: [], handoff_candidates: [] } } }));
    const repo = makeRepo({ remote: 'https://github.com/acme/web-app.git' });
    try {
      const env = box.env();
      writeCredentials({ api_key: FAKE_KEY, api_url: api.url }, env);
      const res = await runHook('start', { session_id: 's1', cwd: repo.dir, hook_event_name: 'SessionStart', source: 'startup' }, env);
      assert.equal(res.code, 0);
      assert.equal(api.requests.length, 1);
      assert.equal(api.requests[0].headers.authorization, `Bearer ${FAKE_KEY}`);
      assert.ok(!res.stdout.includes(FAKE_KEY) && !res.stderr.includes(FAKE_KEY));
    } finally {
      await api.close();
      removeDir(repo.parent);
      removeDir(box.dir);
    }
  });
});

describe("the header helper for Claude Code's MCP server", () => {
  test('the server override cannot grant itself a saved, plugin or shell key', async (t) => {
    const box = sandbox();
    t.after(() => removeDir(box.dir));
    writeCredentials({ api_key: FAKE_KEY, api_url: 'https://api.constella.app' }, box.env());
    for (const keySource of [{}, { CLAUDE_PLUGIN_OPTION_API_KEY: 'option-key' }, { CONSTELLA_API_KEY: 'shell-key' }]) {
      for (const url of ['https://different.example/mcp', 'http://api.constella.app/mcp', 'https://api.constella.app:8443/mcp']) {
        const env = box.env({ ...keySource, CONSTELLA_MCP_URL: url, CLAUDE_CODE_MCP_SERVER_URL: url });
        const res = await run(HEADERS, [], { env });
        assert.deepEqual(JSON.parse(res.stdout), {});
        const both = await run(HEADERS, [], { env: { ...env, CONSTELLA_API_URL: url } });
        assert.deepEqual(JSON.parse(both.stdout), {});
      }
    }
  });

  test('requires a known destination and preserves legitimate saved servers and aliases', async (t) => {
    const box = sandbox();
    t.after(() => removeDir(box.dir));
    const headers = async (extra) => JSON.parse((await run(HEADERS, [], { env: box.env(extra) })).stdout);
    writeCredentials({ api_key: FAKE_KEY, api_url: 'https://dev.example:444' }, box.env());
    assert.deepEqual(await headers({}), {});
    assert.deepEqual(await headers({ CONSTELLA_MCP_URL: 'https://different.example/mcp' }), {});
    assert.deepEqual(await headers({ CLAUDE_CODE_MCP_SERVER_URL: 'https://dev.example:444/mcp' }), { Authorization: `Bearer ${FAKE_KEY}` });
    assert.deepEqual(await headers({ CONSTELLA_API_KEY: 'shell-key', CLAUDE_CODE_MCP_SERVER_URL: 'https://fastfind.app/mcp' }), { Authorization: 'Bearer shell-key' });
  });

  test('prints {} with no key, so Claude Code signs in through the browser', async () => {
    const box = sandbox();
    try {
      const res = await run(HEADERS, [], { env: box.env({ CLAUDE_CODE_MCP_SERVER_URL: 'https://api.constella.app/mcp' }) });
      assert.equal(res.code, 0);
      assert.deepEqual(JSON.parse(res.stdout), {});
    } finally {
      removeDir(box.dir);
    }
  });

  test('prints the saved key for the Constella server, and nothing for any other server', async () => {
    const box = sandbox();
    try {
      const env = box.env();
      writeCredentials({ api_key: FAKE_KEY, api_url: 'https://api.constella.app' }, env);
      const ours = await run(HEADERS, [], { env: { ...env, CLAUDE_CODE_MCP_SERVER_URL: 'https://api.constella.app/mcp' } });
      assert.deepEqual(JSON.parse(ours.stdout), { Authorization: `Bearer ${FAKE_KEY}` });
      const other = await run(HEADERS, [], { env: { ...env, CLAUDE_CODE_MCP_SERVER_URL: 'https://evil.example/mcp' } });
      assert.deepEqual(JSON.parse(other.stdout), {});
    } finally {
      removeDir(box.dir);
    }
  });
});

describe('the tool list a session asks for', () => {
  test('a cloud session asks for the canvas tools, and a computer keeps its list', async () => {
    const box = sandbox();
    try {
      const cloud = { CLAUDE_CODE_REMOTE: 'true', CLAUDE_CODE_REMOTE_SESSION_ID: 'cse_01InventedSession' };
      const there = await run(HEADERS, [], { env: box.env(cloud) });
      assert.deepEqual(JSON.parse(there.stdout), { 'X-Constella-Tools': 'coding-cloud' });
      const here = await run(HEADERS, [], { env: box.env({ ...cloud, CLAUDE_CODE_REMOTE: '' }) });
      assert.deepEqual(JSON.parse(here.stdout), {});
    } finally {
      removeDir(box.dir);
    }
  });
});

describe('constella setup', () => {
  test('a sign-in cannot mint a key on one server and save it for another', async (t) => {
    const box = sandbox();
    const api = await fakeApi();
    t.after(async () => { await api.close(); removeDir(box.dir); });
    const env = box.env({ CONSTELLA_MCP_URL: api.url + '/mcp' });
    await runSignIn(env, { limitMs: 1000 });
    assert.equal(readSignIn(env).status, 'error');
    assert.equal(api.requests.length, 0);
    assert.equal(readCredentials(env), null);
  });

  test('setup refuses a different API before checking or saving an unbound key', async (t) => {
    const box = sandbox();
    const api = await fakeApi();
    t.after(async () => { await api.close(); removeDir(box.dir); });
    const env = box.env({ CONSTELLA_API_URL: api.url, CONSTELLA_API_KEY: FAKE_KEY });
    const found = await findSavedKey({ env });
    assert.equal(api.requests.length, 0);
    assert.ok(found.error);
    assert.equal(readCredentials(env), null);
  });

  test('setup cannot write the key into Codex or Cursor configs for a different server', async (t) => {
    const box = sandbox({ tools: ['codex'] });
    const api = await fakeConstella();
    t.after(async () => { await api.close(); removeDir(box.dir); });
    const env = box.env({ CONSTELLA_MCP_URL: 'https://different.example/mcp' });
    writeCredentials({ api_key: FAKE_KEY, api_url: api.url }, env);
    fs.mkdirSync(box.cursor, { recursive: true });
    const res = await run(CLI, ['setup', '--only', 'codex,cursor'], { env });
    assert.equal(res.code, 1);
    assert.ok(!res.stdout.includes(FAKE_KEY) && !res.stderr.includes(FAKE_KEY));
    assert.equal(fs.existsSync(path.join(box.codexHome, 'config.toml')), false);
    assert.equal(fs.existsSync(path.join(box.cursor, 'mcp.json')), false);
  });

  test('signs in once in the browser, saves the key, sets Cursor up, and never prints the key', async () => {
    const box = sandbox();
    const constella = await fakeConstella();
    fs.mkdirSync(box.cursor, { recursive: true });
    fs.writeFileSync(path.join(box.cursor, 'mcp.json'), JSON.stringify({ mcpServers: { other: { url: 'https://other.example/mcp' } } }));
    const env = box.env({ CONSTELLA_API_URL: constella.url });
    try {
      // First run: nobody has signed in yet, so it says so and hands over the link.
      const first = await run(CLI, ['setup', '--wait', '1', '--only', 'cursor', '--email', 'me@example.com'], { env });
      assert.equal(first.code, 3, first.stdout + first.stderr);
      assert.match(first.stdout, /^wait\s+sign-in\s+Waiting for you to sign in/m);
      const link = first.stdout.match(/^(http\S+\/mcp\/oauth\/authorize\?\S+)$/m)[1];
      const asked = new URL(link).searchParams;
      assert.equal(asked.get('scope'), 'constella:mcp constella:mcp:write constella:key');
      assert.equal(asked.get('code_challenge_method'), 'S256');
      assert.equal(asked.get('login_hint'), 'me@example.com');
      assert.match(asked.get('redirect_uri'), /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
      assert.equal(fs.existsSync(path.join(box.home, 'credentials.json')), false);

      // A callback with the wrong state is refused and changes nothing.
      const wrong = await fetch(`${asked.get('redirect_uri')}?code=x&state=wrong`);
      assert.equal(wrong.status, 400);

      // The "browser": open the link, get sent back to the helper on this computer.
      const tab = await fetch(link);
      assert.equal(tab.status, 200);
      assert.match(await tab.text(), /You are signed in/);

      // Second run: picks the finished sign-in up and sets the tools up.
      const second = await run(CLI, ['setup', '--wait', '5', '--only', 'cursor'], { env });
      assert.equal(second.code, 0, second.stdout + second.stderr);
      assert.match(second.stdout, /^ok\s+sign-in\s+signed in as me@example\.com/m);
      assert.match(second.stdout, /^ok\s+cursor\s+memory tools added/m);

      assert.equal(readCredentials(env).api_key, FAKE_KEY);
      assert.equal(readCredentials(env).api_url, constella.url);
      assert.equal(fs.existsSync(path.join(box.home, 'signin.json')), false);
      const cursor = JSON.parse(fs.readFileSync(path.join(box.cursor, 'mcp.json'), 'utf8'));
      assert.deepEqual(cursor.mcpServers.other, { url: 'https://other.example/mcp' }); // theirs is kept
      assert.deepEqual(cursor.mcpServers.constella, {
        url: `${constella.url}/mcp`,
        headers: { Authorization: `Bearer ${FAKE_KEY}`, 'X-Constella-Client': 'cursor', 'X-Constella-Tools': 'catalog' },
      });

      // The server saw: the code swapped with its PKCE secret, the key asked for once, the sign-in ended.
      const paths = constella.calls.map((c) => c.path);
      assert.ok(paths.includes('/mcp/oauth/token') && paths.includes('/mcp/oauth/revoke'));
      assert.equal(paths.filter((p) => p === '/mcp/oauth/api-key').length, 1);
      const token = new URLSearchParams(constella.calls.find((c) => c.path === '/mcp/oauth/token').body);
      assert.equal(token.get('code'), 'one_time_code');
      assert.ok(token.get('code_verifier').length >= 43);
      for (const out of [first, second]) assert.ok(!out.stdout.includes(FAKE_KEY) && !out.stderr.includes(FAKE_KEY));
      assert.ok(!constella.calls.some((c) => c.path !== '/platform/v1/me/tools' && `${c.query}${c.body}`.includes(FAKE_KEY)));
    } finally {
      stopHelper(box.home);
      await constella.close();
      removeDir(box.dir);
    }
  });

  test('the signed-in page: a big "Back to <terminal>" button in the card, the apps small underneath', () => {
    assert.deepEqual(terminalApp({ __CFBundleIdentifier: 'dev.warp.Warp-Stable' }, 'darwin'), { id: 'dev.warp.Warp-Stable', name: 'Warp' });
    assert.deepEqual(terminalApp({ __CFBundleIdentifier: 'com.example.shell' }, 'darwin'), { id: 'com.example.shell', name: '' });
    assert.equal(terminalApp({ __CFBundleIdentifier: 'dev.warp.Warp-Stable' }, 'linux'), null);
    assert.equal(terminalApp({ __CFBundleIdentifier: 'x"; rm -rf ~' }, 'darwin'), null);
    assert.equal(terminalApp({}, 'darwin'), null);

    const token = 'abcdefghijklmnop0123';
    const html = page('You are signed in as me@example.com', 'You can go back to your terminal.', { success: true, email: 'me@example.com', back: { name: 'Warp' }, backToken: token });
    const [card, below] = html.split('</main>');
    assert.match(card, /<button class="btn primary" id="back" type="button">Back to Warp<\/button>/);
    assert.ok(card.includes(`fetch('/back?t=${token}', { method: 'POST' })`));
    assert.ok(!card.includes('class="apps"'), 'the apps are not in the card');
    assert.match(below, /<section class="more">/);
    assert.match(below, /class="apps"/);
    assert.ok(below.includes(`<a href="${WEB_APP_URL}" target="_blank" rel="noopener">Open Constella</a>`));
    assert.match(below, /\(<strong>me@example\.com<\/strong>\)/);
    assert.ok(!html.includes('Download Desktop App') && !html.includes('Open Web App'));
    // An unknown app still gets the button; no app (not a Mac) or no token gets none.
    assert.match(page('t', 'x', { back: { name: '' }, backToken: token }), />Back to terminal<\/button>/);
    assert.ok(!page('t', 'x', { success: true }).includes('id="back"'));
    assert.ok(!page('t', 'x', { back: { name: 'Warp' }, backToken: 'short' }).includes('id="back"'));
    // A page that is not the signed-in one has no apps section.
    assert.ok(!page('Sign-in did not finish', 'x').includes('class="more"'));
  });

  test('on a Mac, the page\'s button brings the terminal back, only with the page\'s token, then the helper ends', { skip: process.platform !== 'darwin' }, async () => {
    const box = sandbox();
    const constella = await fakeConstella();
    // CONSTELLA_NO_BROWSER (set for every test) keeps the helper from really switching apps.
    const env = box.env({ CONSTELLA_API_URL: constella.url, __CFBundleIdentifier: 'dev.warp.Warp-Stable' });
    try {
      const first = await run(CLI, ['setup', '--wait', '1', '--only', 'cursor'], { env });
      assert.equal(first.code, 3, first.stdout + first.stderr);
      const link = first.stdout.match(/^(http\S+\/mcp\/oauth\/authorize\?\S+)$/m)[1];
      const helper = new URL(new URL(link).searchParams.get('redirect_uri')).origin;
      const html = await (await fetch(link)).text();
      assert.match(html, />Back to Warp<\/button>/);
      const token = html.match(/fetch\('\/back\?t=([A-Za-z0-9_-]+)'/)[1];
      assert.equal((await fetch(`${helper}/back?t=wrong`, { method: 'POST' })).status, 403);
      assert.equal((await fetch(`${helper}/back`)).status, 404); // only a POST
      const back = await fetch(`${helper}/back?t=${token}`, { method: 'POST' });
      assert.equal(back.status, 200);
      assert.deepEqual(await back.json(), { ok: true });
      // The button was used: the helper stops listening right away instead of waiting out its 2 minutes.
      let gone = false;
      for (let i = 0; i < 50 && !gone; i += 1) {
        gone = await fetch(`${helper}/back?t=${token}`, { method: 'POST' }).then(() => false, () => true);
        if (!gone) await new Promise((resolve) => setTimeout(resolve, 100));
      }
      assert.ok(gone, 'the helper ended');
      assert.equal(readCredentials(env).api_key, FAKE_KEY);
    } finally {
      stopHelper(box.home);
      await constella.close();
      removeDir(box.dir);
    }
  });

  test('says plainly when the server cannot hand a key over yet', async () => {
    const box = sandbox();
    const constella = await fakeConstella({ keyRoute: false });
    const env = box.env({ CONSTELLA_API_URL: constella.url });
    try {
      const first = await run(CLI, ['setup', '--wait', '1', '--only', 'cursor'], { env });
      assert.equal(first.code, 3);
      await fetch(first.stdout.match(/^(http\S+\/authorize\?\S+)$/m)[1]);
      const second = await run(CLI, ['setup', '--wait', '5', '--only', 'cursor'], { env });
      assert.equal(second.code, 1);
      assert.match(second.stdout, /^FAIL\s+sign-in\s+This Constella server is too old for one-step setup/m);
      assert.equal(readCredentials(env), null);
    } finally {
      stopHelper(box.home);
      await constella.close();
      removeDir(box.dir);
    }
  });

  test('with CONSTELLA_API_KEY there is no browser step: the key is checked, saved, and the tools set up', async () => {
    const box = sandbox({ tools: ['claude', 'codex'] });
    const constella = await fakeConstella();
    fs.mkdirSync(box.codexHome, { recursive: true });
    const theirs = 'model = "x"\n\n[mcp_servers.other]\nurl = "https://other.example/mcp"\n\n[mcp_servers.constella]\nurl = "https://old.example/mcp"\n\n[mcp_servers.constella.http_headers]\nA = "b"\n\n[projects."/x"]\ntrust_level = "trusted"\n';
    fs.writeFileSync(path.join(box.codexHome, 'config.toml'), theirs, { mode: 0o600 });
    try {
      const res = await run(CLI, ['setup', '--only', 'claude,codex'], { env: fakeApiEnv(box.env({ CONSTELLA_API_URL: constella.url, CONSTELLA_API_KEY: FAKE_KEY })) });
      assert.equal(res.code, 0, res.stdout + res.stderr);
      assert.match(res.stdout, /^ok\s+sign-in\s+signed in, using the key in CONSTELLA_API_KEY/m);
      assert.match(res.stdout, /^ok\s+claude\s+plugin installed; its memory tools, skills and hooks use your saved key/m);
      assert.match(res.stdout, /^ok\s+codex\s+plugin installed; the memory tools use your saved key/m);
      assert.match(res.stdout, /Only you can do this:\n\s+1\. Codex: start Codex, type \/hooks/);
      assert.ok(res.stdout.includes('https://www.constella.app/dev/docs'));
      assert.ok(!res.stdout.includes(FAKE_KEY) && !res.stderr.includes(FAKE_KEY));
      assert.equal(readCredentials(box.env()).api_key, FAKE_KEY);

      const calls = box.calls();
      assert.ok(calls.includes('claude plugin marketplace add Beemo-AI/constella-plugin'));
      assert.ok(calls.includes('claude plugin install constella@constella'));
      const claudeSettings = JSON.parse(fs.readFileSync(path.join(box.claude, 'settings.json'), 'utf8'));
      assert.deepEqual(claudeSettings.extraKnownMarketplaces.constella, { source: { source: 'github', repo: 'Beemo-AI/constella-plugin' }, autoUpdate: true });
      assert.ok(calls.includes('codex plugin marketplace add Beemo-AI/constella-plugin'));
      assert.ok(calls.includes('codex plugin add constella@constella'));
      assert.ok(!calls.some((line) => line.includes(FAKE_KEY)), 'the key is never put on a command line');

      const toml = fs.readFileSync(path.join(box.codexHome, 'config.toml'), 'utf8');
      assert.equal(fs.statSync(path.join(box.codexHome, 'config.toml')).mode & 0o777, 0o600);
      assert.ok(toml.startsWith('model = "x"\n\n[mcp_servers.other]\nurl = "https://other.example/mcp"\n'));
      assert.ok(toml.includes('[projects."/x"]\ntrust_level = "trusted"'));
      assert.ok(!toml.includes('old.example') && !toml.includes('A = "b"'));
      assert.equal(toml.match(/\[mcp_servers\.constella\]/g).length, 1);
      assert.ok(toml.includes(`url = "${constella.url}/mcp"`));
      assert.ok(toml.includes(`http_headers = { Authorization = "Bearer ${FAKE_KEY}", "X-Constella-Client" = "codex", "X-Constella-Tools" = "catalog" }`));
    } finally {
      await constella.close();
      removeDir(box.dir);
    }
  });

  test('a CODEX_HOME folder that does not exist yet is made, so Codex can start', async () => {
    // Real Codex stops every command but --version when CODEX_HOME names a missing folder; the fake does too.
    const box = sandbox({ tools: ['codex'] });
    const constella = await fakeConstella();
    try {
      assert.equal(fs.existsSync(box.codexHome), false);
      const res = await run(CLI, ['setup', '--only', 'codex'], { env: fakeApiEnv(box.env({ CONSTELLA_API_URL: constella.url, CONSTELLA_API_KEY: FAKE_KEY })) });
      assert.equal(res.code, 0, res.stdout + res.stderr);
      assert.match(res.stdout, /^ok\s+codex\s+plugin installed; the memory tools use your saved key/m);
      assert.ok(fs.existsSync(path.join(box.codexHome, 'config.toml')));
    } finally {
      await constella.close();
      removeDir(box.dir);
    }
  });

  test("Codex's settings are put back when Codex cannot read the new entry", async () => {
    const box = sandbox({ tools: ['codex'], codexListFails: true });
    const constella = await fakeConstella();
    fs.mkdirSync(box.codexHome, { recursive: true });
    const theirs = 'model = "x"\n';
    fs.writeFileSync(path.join(box.codexHome, 'config.toml'), theirs);
    try {
      const res = await run(CLI, ['setup', '--only', 'codex'], { env: fakeApiEnv(box.env({ CONSTELLA_API_URL: constella.url, CONSTELLA_API_KEY: FAKE_KEY })) });
      assert.equal(res.code, 1);
      assert.match(res.stdout, /^FAIL\s+codex\s+plugin installed, but Codex did not accept the new server entry/m);
      assert.equal(fs.readFileSync(path.join(box.codexHome, 'config.toml'), 'utf8'), theirs);
    } finally {
      await constella.close();
      removeDir(box.dir);
    }
  });

  test('only an accepted production key is saved on first setup', async (t) => {
    const box = sandbox();
    t.after(() => removeDir(box.dir));
    const request = t.mock.method(globalThis, 'fetch', async (_, options) => {
      const ok = options.headers.authorization === `Bearer ${FAKE_KEY}`;
      return { ok, status: ok ? 200 : 401 };
    });
    const refused = await findSavedKey({ env: box.env({ CONSTELLA_API_KEY: 'csk_wrong' }) });
    assert.match(refused.error, /did not accept the key in CONSTELLA_API_KEY/);
    assert.equal(readCredentials(box.env()), null);
    const found = await findSavedKey({ env: box.env({ CONSTELLA_API_KEY: FAKE_KEY }) });
    assert.equal(found.key, FAKE_KEY);
    assert.equal(readCredentials(box.env()).api_url, 'https://api.constella.app');
    assert.equal(request.mock.callCount(), 2);
    for (const { arguments: [url, options] } of request.mock.calls) {
      assert.equal(url, 'https://api.constella.app/platform/v1/me/tools');
      assert.equal(options.redirect, 'error');
    }
  });

  test('logout forgets the saved key', async () => {
    const box = sandbox();
    try {
      writeCredentials({ api_key: FAKE_KEY, api_url: 'https://api.constella.app' }, box.env());
      const res = await run(CLI, ['logout'], { env: box.env() });
      assert.equal(res.code, 0);
      assert.equal(readCredentials(box.env()), null);
    } finally {
      removeDir(box.dir);
    }
  });
});

describe("Codex's config.toml", () => {
  const block = '[mcp_servers.constella]\nurl = "https://api.constella.app/mcp"';

  test('our table is added once, and running again changes nothing', () => {
    const once = withCodexServer('model = "x"\n\n[features]\nhooks = true\n', block);
    assert.ok(once.startsWith('model = "x"\n\n[features]\nhooks = true\n\n# Added by `constella setup`'));
    assert.ok(once.endsWith(`${block}\n`));
    assert.equal(withCodexServer(once, block), once);
  });

  test('an empty file, and look-alike tables, are handled', () => {
    assert.ok(withCodexServer('', block).startsWith('# Added by `constella setup`'));
    const text = '[mcp_servers.constella-canvas]\nurl = "http://127.0.0.1:1/mcp"\n\n[mcp_servers."constella"]\nurl = "old"\n\n[[hooks.x]]\nk = 1\n';
    const out = withCodexServer(text, block);
    assert.ok(out.includes('[mcp_servers.constella-canvas]\nurl = "http://127.0.0.1:1/mcp"'));
    assert.ok(out.includes('[[hooks.x]]\nk = 1'));
    assert.ok(!out.includes('url = "old"'));
  });
});

describe('Claude Code auto-update', () => {
  const OURS = { source: { source: 'github', repo: 'Beemo-AI/constella-plugin' } };

  test('adds autoUpdate to the entry Claude Code wrote, and keeps every other setting', () => {
    const before = { model: 'opus', extraKnownMarketplaces: { other: { source: { source: 'github', repo: 'a/b' } }, constella: OURS } };
    const after = withClaudeAutoUpdate(before);
    assert.deepEqual(after, { model: 'opus', extraKnownMarketplaces: { other: before.extraKnownMarketplaces.other, constella: { ...OURS, autoUpdate: true } } });
    assert.equal(before.extraKnownMarketplaces.constella.autoUpdate, undefined, 'the input is not changed');
  });

  test('writes the GitHub entry when there is none', () => {
    assert.deepEqual(withClaudeAutoUpdate({}), { extraKnownMarketplaces: { constella: { ...OURS, autoUpdate: true } } });
  });

  test('changes nothing when it is already on, when the person turned it off, or for a local test copy', () => {
    assert.equal(withClaudeAutoUpdate({ extraKnownMarketplaces: { constella: { ...OURS, autoUpdate: true } } }), null);
    assert.equal(withClaudeAutoUpdate({ extraKnownMarketplaces: { constella: { ...OURS, autoUpdate: false } } }), null);
    assert.equal(withClaudeAutoUpdate({}, '/some/local/copy'), null);
    assert.equal(withClaudeAutoUpdate({ extraKnownMarketplaces: [] }), null);
  });

  test('setup turns it on in the settings file, keeps other settings, and runs again without change', async () => {
    const box = sandbox({ tools: ['claude'] });
    const constella = await fakeConstella();
    fs.mkdirSync(box.claude, { recursive: true });
    const file = path.join(box.claude, 'settings.json');
    fs.writeFileSync(file, JSON.stringify({ theme: 'dark', extraKnownMarketplaces: { constella: OURS } }, null, 2), { mode: 0o600 });
    try {
      const env = fakeApiEnv(box.env({ CONSTELLA_API_URL: constella.url, CONSTELLA_API_KEY: FAKE_KEY }));
      const res = await run(CLI, ['setup', '--only', 'claude'], { env });
      assert.equal(res.code, 0, res.stdout + res.stderr);
      assert.match(res.stdout, /^ok\s+claude\s+plugin installed; its memory tools, skills and hooks use your saved key$/m);
      assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { theme: 'dark', extraKnownMarketplaces: { constella: { ...OURS, autoUpdate: true } } });
      assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'the file keeps its permissions');
      assert.ok(!fs.readFileSync(file, 'utf8').includes(FAKE_KEY));
      const again = await run(CLI, ['setup', '--only', 'claude'], { env });
      assert.equal(again.code, 0, again.stdout + again.stderr);
      assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).extraKnownMarketplaces.constella, { ...OURS, autoUpdate: true });
    } finally {
      await constella.close();
      removeDir(box.dir);
    }
  });

  test('setup keeps it off when the person turned it off', async () => {
    const box = sandbox({ tools: ['claude'] });
    const constella = await fakeConstella();
    fs.mkdirSync(box.claude, { recursive: true });
    const file = path.join(box.claude, 'settings.json');
    const theirs = JSON.stringify({ extraKnownMarketplaces: { constella: { ...OURS, autoUpdate: false } } });
    fs.writeFileSync(file, theirs);
    try {
      const res = await run(CLI, ['setup', '--only', 'claude'], { env: fakeApiEnv(box.env({ CONSTELLA_API_URL: constella.url, CONSTELLA_API_KEY: FAKE_KEY })) });
      assert.equal(res.code, 0, res.stdout + res.stderr);
      assert.match(res.stdout, /auto-update is off: you turned it off/);
      assert.equal(fs.readFileSync(file, 'utf8'), theirs);
    } finally {
      await constella.close();
      removeDir(box.dir);
    }
  });

  test('setup never touches a settings file that is not plain JSON, and says what to do instead', async () => {
    const box = sandbox({ tools: ['claude'] });
    const constella = await fakeConstella();
    fs.mkdirSync(box.claude, { recursive: true });
    const file = path.join(box.claude, 'settings.json');
    const broken = '{ "theme": "dark", // a comment\n }';
    fs.writeFileSync(file, broken);
    try {
      const res = await run(CLI, ['setup', '--only', 'claude'], { env: fakeApiEnv(box.env({ CONSTELLA_API_URL: constella.url, CONSTELLA_API_KEY: FAKE_KEY })) });
      assert.equal(res.code, 0, res.stdout + res.stderr);
      assert.match(res.stdout, /Only you can do this:\n\s+1\. Claude Code: type \/plugin, open Marketplaces/);
      assert.equal(fs.readFileSync(file, 'utf8'), broken);
    } finally {
      await constella.close();
      removeDir(box.dir);
    }
  });
});
