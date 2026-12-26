// A Claude Code session in the cloud: what its hooks keep and send, and that nothing is sent from anywhere else.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import { FAKE_KEY, ROOT, cleanEnv, deadUrl, fakeApi, fakeApiEnv, makeRepo, removeDir, run, tempDir } from './helpers.mjs';
import { linesFrom } from '../scripts/lib/cloud-lines.mjs';
import { keepLines, outboxDir, readAnswer, trimOldest, updateSession, waitingFiles } from '../scripts/lib/cloud-outbox.mjs';
import { runSender } from '../scripts/lib/cloud-sender.mjs';
import { cloudSessionId } from '../scripts/lib/cloud-session.mjs';
import { blankSecrets, blankSecretsIn } from '../scripts/lib/secrets.mjs';
import { resolveSessionIdentity } from '../scripts/lib/state.mjs';

const HOOK = path.join(ROOT, 'scripts', 'cloud-hook.mjs');
const ID = 'session_01AbCdEfGh23';
const LINES = `/platform/v1/me/claude-sessions/${ID}/lines`;
const REPORT = `/platform/v1/me/claude-sessions/${ID}`;

let repo;
let data;
let api;
let state;
let refuse;

/** The server's side: refuses lines unless synced, and saves each key once. */
function server() {
  const saved = new Map();
  return {
    saved,
    reply: ({ url, body }) => {
      if (url === REPORT) return { body: { state } };
      const bad = refuse?.(body);
      if (bad) return bad;
      if (state !== 'synced') {
        return { status: 409, body: { detail: { code: state === 'connected' ? 'not_synced' : state, message: '' } } };
      }
      body.lines.forEach((line) => saved.has(line.key) || saved.set(line.key, line));
      return { body: { state, saved: body.lines.map((line) => line.key), waiting: [] } };
    },
  };
}

let store;
const cloud = (over = {}) =>
  fakeApiEnv({
    CONSTELLA_HOME: path.join(data, 'home'),
    CLAUDE_CODE_REMOTE: 'true',
    CLAUDE_CODE_REMOTE_SESSION_ID: 'cse_01AbCdEfGh23',
    CLAUDE_PLUGIN_DATA: data,
    CONSTELLA_API_URL: api.url,
    CONSTELLA_API_KEY: FAKE_KEY,
    ...over,
  });
const event = (hook_event_name, over = {}) => ({ session_id: 'local-1', cwd: repo.dir, hook_event_name, prompt_id: 'p1', ...over });
const hook = (input, env = cloud()) => run(HOOK, [], { input, env, cwd: repo.dir });
const dir = () => outboxDir(cleanEnv({ CLAUDE_PLUGIN_DATA: data }), ID);
const kept = () => waitingFiles(dir()).map((file) => JSON.parse(fs.readFileSync(file, 'utf8')));
const flush = () => runSender({ env: cloud(), dir: dir(), sessionId: ID, retryMs: [] });
const lineCalls = () => api.requests.filter((request) => request.url === LINES);

/** One turn as Claude Code reports it: a message, two steps in one batch, and the reply. */
async function playTurn(turn = 'p1') {
  await hook(event('UserPromptSubmit', { prompt: 'Fix the door', prompt_id: turn }));
  await hook(event('PostToolBatch', {
    prompt_id: turn,
    tool_calls: [
      { tool_name: 'Bash', tool_use_id: `${turn}-a`, tool_input: { command: 'npm test' }, tool_response: 'Exit code 1\nno door' },
      { tool_name: 'Read', tool_use_id: `${turn}-b`, tool_input: { file_path: 'door.ts' }, tool_response: [{ type: 'text', text: 'door' }] },
    ],
  }));
  return hook(event('Stop', { prompt_id: turn, last_assistant_message: 'The door is fixed.' }));
}

beforeEach(async () => {
  repo = makeRepo({ remote: 'https://github.com/acme/widget.git' });
  data = tempDir();
  state = 'connected';
  refuse = null;
  store = server();
  api = await fakeApi((request) => store.reply(request));
});
afterEach(async () => {
  await api.close();
  removeDir(repo.parent);
  removeDir(data);
});

describe('where the conversation may be collected', () => {
  const nowhere = [
    ['a session on the Mac', {}, { CLAUDE_CODE_REMOTE: undefined, CLAUDE_CODE_REMOTE_SESSION_ID: undefined }],
    ['the start of a cloud session from the Mac', {}, { CLAUDE_CODE_REMOTE: '', CLAUDE_CODE_REMOTE_SESSION_ID: undefined, CLAUDE_CODE_ENTRYPOINT: 'cli' }],
    ['a cloud session without an id', {}, { CLAUDE_CODE_REMOTE_SESSION_ID: '' }],
    ['a helper agent', { agent_id: 'agent-1' }, {}],
    ['Codex', { turn_id: 't1' }, {}],
  ];
  nowhere.forEach(([name, input, env]) =>
    test(`${name} keeps nothing and sends nothing`, async () => {
      state = 'synced';
      for (const [one, more] of [['SessionStart', { source: 'startup' }], ['UserPromptSubmit', { prompt: 'Hello' }], ['Stop', { last_assistant_message: 'Hi' }]]) {
        const result = await hook(event(one, { ...more, ...input }), cloud(env));
        assert.deepEqual([result.code, result.stdout, result.stderr], [0, '', '']);
      }
      assert.equal(api.requests.length, 0);
      assert.equal(fs.existsSync(path.join(data, 'cloud')), false);
    }));

  test('a session outside a git repo keeps nothing and sends nothing', async () => {
    const plain = tempDir();
    await hook({ ...event('UserPromptSubmit', { prompt: 'Hello' }), cwd: plain });
    assert.equal(api.requests.length, 0);
    assert.equal(fs.existsSync(path.join(data, 'cloud')), false);
    removeDir(plain);
  });

  test('both spellings of the id name one session', () => {
    assert.equal(cloudSessionId(cloud()), ID);
    assert.equal(cloudSessionId(cloud({ CLAUDE_CODE_REMOTE_SESSION_ID: ID })), ID);
    assert.equal(cloudSessionId(cloud({ CLAUDE_CODE_REMOTE_SESSION_ID: '../../etc' })), '');
  });

  test('a handoff goes by the same id as the conversation', () => {
    const input = { session_id: 'local-1' };
    assert.equal(resolveSessionIdentity({ env: cloud(), input, host: 'claude-code' }).sessionId, ID);
    assert.equal(resolveSessionIdentity({ env: cloud({ CLAUDE_CODE_REMOTE: '' }), input, host: 'claude-code' }).sessionId, 'local-1');
  });
});

describe('a connected session', () => {
  test('says that it is there, and sends no words of the conversation', async () => {
    await hook(event('SessionStart', { source: 'startup', session_title: 'Fix doors' }));
    await playTurn();
    await flush();
    assert.equal(lineCalls().length, 0);
    assert.deepEqual(api.requests.at(-1).body, { title: 'Fix doors', repo: 'acme/widget', branch: 'main' });
    assert.doesNotMatch(JSON.stringify(api.requests.map(({ body }) => body)), /door is fixed|npm test|Fix the door/);
    assert.equal(kept().length, 5);
  });

  test('sends its earlier turns once after Sync, in order and whole', async () => {
    await hook(event('SessionStart', { source: 'startup' }));
    await playTurn('p1');
    await flush();
    state = 'synced';
    await playTurn('p2');
    await flush();
    const lines = [...store.saved.values()];
    assert.deepEqual(lines.map(({ key, kind }) => [key, kind]), ['p1', 'p2'].flatMap((turn) => [
      [turn, 'user'], [`${turn}-a`, 'step'], [`${turn}-b`, 'step'], [`${turn}:reply`, 'reply'], [`${turn}:end`, 'end'],
    ]));
    assert.deepEqual(lines.filter(({ kind }) => kind === 'end').map(({ ended, lines: count }) => [ended, count]), [['done', 4], ['done', 4]]);
    assert.deepEqual([lines[1].is_error, lines[2].is_error, lines[2].output], [true, false, 'door']);
    assert.ok(lines.every((line, i) => i === 0 || line.at > lines[i - 1].at || (line.at === lines[i - 1].at && line.n > lines[i - 1].n)));
    assert.equal(new Set(lines.map(({ run: machine }) => machine)).size, 1);
    assert.ok(lineCalls().every(({ body }) => body.late_start === false));
    assert.equal(kept().length, 0);
    await flush();
    assert.equal([...store.saved.values()].length, 10);
  });

  test('says that the copy starts late when the machine did not see the start', async () => {
    state = 'synced';
    await hook(event('SessionStart', { source: 'resume' }));
    await playTurn();
    await flush();
    assert.equal(lineCalls()[0].body.late_start, true);
  });

  test('drops the oldest lines when it has kept too much', () => {
    const lines = ['a', 'b', 'c'].map((key) => ({ key, kind: 'step', turn: 't' }));
    keepLines(dir(), lines, 'run');
    assert.equal(trimOldest(dir(), { maxLines: 2 }), 1);
    assert.deepEqual(kept().map(({ key }) => key), ['b', 'c']);
  });
});

describe('when sending goes wrong', () => {
  test('a server that is down never holds Claude up', async () => {
    const down = await deadUrl();
    const first = await hook(event('UserPromptSubmit', { prompt: 'Hello' }), cloud({ CONSTELLA_API_URL: down }));
    assert.ok(first.ms < 2000, `took ${first.ms} ms`);
    assert.deepEqual([first.code, first.stdout], [0, '']);
    assert.equal(kept().length, 1);
  });

  const unanswered = [
    ['is down', async () => ({ CONSTELLA_API_URL: await deadUrl() }), 'again'],
    ['refuses the sign-in', async () => { store.reply = () => ({ status: 401, body: {} }); return {}; }, 'done'],
  ];
  unanswered.forEach(([name, env, outcome]) =>
    test(`a turn waits while the server ${name}, and is sent later`, async () => {
      state = 'synced';
      const works = store.reply;
      updateSession(dir(), { run: 'r' });
      keepLines(dir(), [{ key: 'u', kind: 'user', turn: 'u', text: 'One' }], 'r');
      assert.equal(await runSender({ env: cloud(await env()), dir: dir(), sessionId: ID, retryMs: [1] }), outcome);
      assert.equal(kept().length, 1);
      store.reply = works;
      await flush();
      assert.deepEqual([...store.saved.keys()], ['u']);
      assert.equal(kept().length, 0);
    }));

  // Claude's proxy adds the person's key after the request has left the session, so the plugin never has one.
  test('without a key it sends no sign-in of its own, and only to Constella', async (t) => {
    updateSession(dir(), { run: 'r' });
    keepLines(dir(), [{ key: 'u', kind: 'user', turn: 'u', text: 'One' }], 'r');
    const sent = [];
    t.mock.method(globalThis, 'fetch', async (url, { headers, body }) => {
      sent.push({ url: String(url), signIn: Object.keys(headers).filter((name) => name.toLowerCase() === 'authorization') });
      const lines = JSON.parse(body).lines || [];
      return new Response(JSON.stringify({ state: 'synced', saved: lines.map((line) => line.key), waiting: [] }));
    });
    const env = cloud({ CONSTELLA_API_KEY: undefined, CONSTELLA_API_URL: 'https://elsewhere.example' });
    assert.equal(await runSender({ env, dir: dir(), sessionId: ID, retryMs: [] }), 'done');
    assert.deepEqual(sent, [REPORT, LINES].map((route) => ({ url: `https://api.constella.app${route}`, signIn: [] })));
    assert.equal(kept().length, 0);
  });

  test('a slow server costs a turn about a second at most', async () => {
    state = 'synced';
    refuse = () => ({ delayMs: 5000, status: 503, body: {} });
    await hook(event('UserPromptSubmit', { prompt: 'Hello' }));
    const end = await hook(event('Stop', { last_assistant_message: 'Hi' }));
    assert.ok(end.ms < 2000, `took ${end.ms} ms`);
    assert.equal(kept().length, 3);
  });

  test('a line the server refuses is made smaller or given up, and the others are saved', async () => {
    state = 'synced';
    updateSession(dir(), { run: 'r' });
    keepLines(dir(), [
      { key: 'u', kind: 'user', turn: 'u', text: 'Look', images: [{ id: 'x', file_type: 'image/png', data_base64: 'AA==' }] },
      { key: 's', kind: 'step', turn: 'u', tool_name: 'Bash', input: 'BIG', output: 'BIG' },
      { key: 'bad', kind: 'reply', turn: 'u', text: 'never' },
      { key: 'u:end', kind: 'end', turn: 'u', ended: 'done' },
    ], 'r');
    refuse = ({ lines }) =>
      (lines.some((line) => line.images || line.output === 'BIG' || line.key === 'bad') ? { status: 422, body: { detail: [] } } : null);
    await flush();
    assert.deepEqual([...store.saved.keys()], ['u', 's', 'u:end']);
    assert.match(store.saved.get('s').output, /too large/);
    assert.equal(kept().length, 0);
    assert.equal(readAnswer(dir()).late, true);
  });

  for (const gone of ['removed', 'off']) {
    test(`a session that is ${gone} leaves nothing behind`, async () => {
      await playTurn();
      state = gone;
      await flush();
      assert.equal(lineCalls().length, 0);
      assert.equal(kept().length, 0);
    });
  }

  test('two senders at once send each line once', async () => {
    state = 'synced';
    updateSession(dir(), { run: 'r' });
    keepLines(dir(), [{ key: 'u', kind: 'user', turn: 'u', text: 'One' }], 'r');
    await Promise.all([flush(), flush()]);
    assert.equal(lineCalls().length, 1);
  });
});

describe('what a line holds', () => {
  test('keys and passwords are blanked out before a line is written', async () => {
    await hook(event('UserPromptSubmit', { prompt: 'Use sk-abcdefgh12345678 and password: hunter2222' }));
    await hook(event('PostToolBatch', {
      tool_calls: [{ tool_name: 'Bash', tool_use_id: 'a', tool_input: { command: 'curl -H "Authorization: Bearer abcdefghijkl"', api_key: 'plainvalue' }, tool_response: 'postgres://me:letmein99@host/db' }],
    }));
    const written = waitingFiles(dir()).map((file) => fs.readFileSync(file, 'utf8')).join('\n');
    assert.doesNotMatch(written, /abcdefgh12345678|hunter2222|abcdefghijkl|plainvalue|letmein99/);
    assert.match(written, /Use \[hidden by Constella\]/);
  });

  test('blanking keeps the rest of the text', () => {
    assert.equal(blankSecrets('The token count is 12 and the door is red'), 'The token count is 12 and the door is red');
    assert.deepEqual(blankSecretsIn({ max_tokens: 100, files: ['a.ts'], token: 'abcd' }), { max_tokens: 100, files: ['a.ts'], token: '[hidden by Constella]' });
    assert.equal(blankSecrets('a\n-----BEGIN PRIVATE KEY-----\nMII\n-----END PRIVATE KEY-----\nb'), 'a\n[hidden by Constella]\nb');
  });

  test('a message carries its pictures, and one Claude Code wrote itself is not the person’s', () => {
    const file = path.join(data, 'door.png');
    fs.writeFileSync(file, 'picture');
    const [line] = linesFrom('UserPromptSubmit', { prompt: 'See this', attachments: [{ type: 'image', media_type: 'image/png', file_path: file }, { type: 'image', file_path: '/gone.png' }] }, 't');
    assert.deepEqual([line.images.length, line.images[0].name, line.sender], [1, 'door.png', 'user']);
    assert.equal(linesFrom('UserPromptSubmit', { prompt: '<task-notification>done</task-notification>' }, 't')[0].sender, 'agent');
  });

  test('a very long result is cut and says so', () => {
    const [step] = linesFrom('PostToolBatch', { tool_calls: [{ tool_name: 'Read', tool_use_id: 'a', tool_response: 'x '.repeat(80_000) }] }, 't');
    assert.ok(step.output.length < 101_000);
    assert.match(step.output, /cut by Constella: 60000 more characters/);
  });

  test('a stopped and a failed turn say how they ended', () => {
    assert.deepEqual(linesFrom('Interrupt', {}, 't').map(({ ended }) => ended), ['interrupted']);
    assert.deepEqual(linesFrom('StopFailure', { last_assistant_message: 'API Error' }, 't').map(({ kind, ended }) => [kind, ended]), [['reply', undefined], ['end', 'failed']]);
  });

  test('a turn that goes on after its end keeps both replies', () => {
    keepLines(dir(), linesFrom('Stop', { last_assistant_message: 'One' }, 't'), 'r');
    keepLines(dir(), linesFrom('Stop', { last_assistant_message: 'Two' }, 't'), 'r');
    assert.deepEqual(kept().map(({ key }) => key), ['t:reply', 't:end', 't:reply:2']);
  });
});

test('the canvas tools get the session’s id, from the main conversation in the cloud only', async () => {
  const call = event('PreToolUse', { tool_name: 'mcp__constella__canvas_enter', tool_input: { canvas_id: 'cv' } });
  const answer = JSON.parse((await hook(call)).stdout);
  assert.deepEqual(answer.hookSpecificOutput, { hookEventName: 'PreToolUse', updatedInput: { canvas_id: 'cv', session_id: ID } });
  assert.equal((await hook({ ...call, agent_id: 'a' })).stdout, '');
  assert.equal((await hook(call, cloud({ CLAUDE_CODE_REMOTE: '' }))).stdout, '');
});

test('the plugin registers the hook for every event it reads', () => {
  const { hooks } = JSON.parse(fs.readFileSync(path.join(ROOT, 'hooks', 'hooks.json'), 'utf8'));
  const events = Object.keys(hooks).filter((name) => JSON.stringify(hooks[name]).includes('cloud-hook.mjs'));
  assert.deepEqual(events.sort(), ['Interrupt', 'PostToolBatch', 'PreToolUse', 'SessionStart', 'Stop', 'StopFailure', 'UserPromptSubmit']);
});
