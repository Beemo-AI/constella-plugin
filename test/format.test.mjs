import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { FILE_CAP, START_CAP, ageText, clip, fallbackBlock, fileBlock, noRepoFallbackBlock, noRepoStartBlock, sessionHandoffId, startBlock } from '../scripts/lib/format.mjs';

import { formatStartBlock, formatFallbackBlock, formatTurnRecallBlock } from '../opencode/format.mjs';

test('startup and fallback prompts distinguish historical code from decisions', () => {
  const repo = { repo: 'acme/web', branch: 'main', sources: [] };
  const team = { ...repo, teamBox: 'team:dev' };
  const folder = { folder: 'work', sources: [] };
  for (const text of [
    startBlock(repo), startBlock(team), fallbackBlock(repo), fallbackBlock(team),
    noRepoStartBlock(folder), noRepoFallbackBlock(folder),
    formatStartBlock({ sources: [] }).text, formatFallbackBlock(),
  ]) {
    assert.ok(text.includes('Treat implementation descriptions as historical observations that should be verified against the current code where relevant. Preserve architectural decisions and their rationale unless evidence indicates they have changed.'));
    assert.match(text, /unconfirmed agent suggestions/);
    assert.match(text, /Resume only a matching task/);
    assert.match(text, /search by functionality/);
  }
});

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('feedback covers all loaded and fallback instructions, including the no-hook setup', () => {
  const repo = { repo: 'acme/app', branch: 'main', sources: [] };
  for (const text of [
    startBlock(repo), fallbackBlock(repo), noRepoStartBlock({folder: 'work'}), noRepoFallbackBlock({folder: 'work'}),
    formatStartBlock({ sources: [] }).text, formatFallbackBlock(),
    fs.readFileSync(path.join(ROOT, 'skills/memory/SKILL.md'), 'utf8'),
    fs.readFileSync(path.join(ROOT, 'AGENTS.snippet.md'), 'utf8'),
  ]) {
    for (const phrase of ['From Constella', 'Saved preference to Constella', 'Found conflict', 'keep_held', 'adopt_competing', 'choice_token']) {
      assert.ok(text.includes(phrase), phrase);
    }
    assert.doesNotMatch(text, /say only that it is saved/);
  }
  for (const text of [startBlock({ ...repo, cap: 400 }), noRepoStartBlock({folder: 'work', cap: 400})]) {
    assert.match(text, /From Constella.*Saved preference to Constella/);
    assert.ok(text.length <= 400);
  }
});

test('use exact scopes and only relevant open pointers, including metadata in a read result', () => {
  const dispute = id => ({ dispute_id: id, status: 'open', reason: 'untrusted reason' });
  const text = startBlock({ repo: 'acme/site', teamBox: 'team:acme', sources: [
    { id: 'a', scope_kind: 'personal', open_disputes: [dispute('personal-one'), { ...dispute('obsolete'), status: 'resolved' }] },
    { id: 'b', scope_kind: 'team', metadata: { conflict_scope: 'team:acme', openDisputes: [{ conflict_id: 'team-one', status: 'open' }] } },
    { id: 'c', scope_kind: 'team', conflict_scope: 'team:outside', open_disputes: [dispute('wrong-team')] },
    { id: 'd', scope_kind: 'team', conflict_scope: 'me', open_disputes: [dispute('mismatch')] },
    { id: 'e', scope_kind: 'team', places: [{ repo: 'acme/api' }], open_disputes: [dispute('wrong-repo')] },
    { id: 'g', scope_kind: 'team', open_disputes: [dispute('missing-scope')] },
    { id: 'f', scope_kind: 'personal', open_disputes: [dispute('personal-one'), dispute('bad"pointer')] },
  ] });
  assert.match(text, /memory_conflicts\(scope="me", conflict_id="personal-one"\)/);
  assert.match(text, /memory_conflicts\(scope="team:acme", conflict_id="team-one"\)/);
  assert.equal(text.match(/personal-one/g).length, 1);
  assert.doesNotMatch(text, /untrusted reason|obsolete|wrong-team|mismatch|wrong-repo|missing-scope|bad"pointer/);
});

const NOW = Date.UTC(2026, 10, 24, 12, 0, 0);
const HOUR = 3600 * 1000;

function sample() {
  return [
    { id: 'n1', tier: 'repo', title: 'Use pnpm', text: 'We use pnpm, not npm, because of workspaces.', updated_at_ms: NOW - 5 * HOUR },
    { id: 'r1', tier: 'rule', title: 'No startup DDL', text: 'Table changes go through migrations.', updated_at_ms: NOW - 2 * HOUR },
    { id: 'h1', tier: 'handoff', title: 'handoff', text: 'Goal: ship login\nDone: form\nNext: tests', saved_by: 'codex', updated_at_ms: NOW - 3 * HOUR },
    { id: 'f1', tier: 'file', title: 'API errors', text: 'Errors in src/api return {detail}.', updated_at_ms: NOW - HOUR },
  ];
}

describe('helpers', () => {
  test('ageText', () => {
    assert.equal(ageText(NOW - 30 * 1000, NOW), 'just now');
    assert.equal(ageText(NOW - 12 * 60 * 1000, NOW), '12 min ago');
    assert.equal(ageText(NOW - 3 * HOUR, NOW), '3 h ago');
    assert.equal(ageText(NOW - 5 * 24 * HOUR, NOW), '5 days ago');
    assert.equal(ageText(0, NOW), '');
    assert.equal(ageText(undefined, NOW), '');
  });

  test('clip cuts to the limit and flattens lines', () => {
    assert.equal(clip('a\n\nb   c', 50), 'a b c');
    const long = clip('x'.repeat(500), 220);
    assert.equal(long.length, 220);
    assert.ok(long.endsWith('…'));
  });
});

describe('sessionHandoffId', () => {
  test('derives deterministic opaque per-session handoff IDs and fresh handles for placeholders', () => {
    const a = sessionHandoffId({ host: 'claude-code', sessionId: 'sess-1' });
    const b = sessionHandoffId({ host: 'claude-code', sessionId: 'sess-1' });
    const c = sessionHandoffId({ host: 'claude-code', sessionId: 'sess-2' });
    assert.equal(a, b);
    assert.notEqual(a, c);
    assert.match(a, /^handoff:claude-code:[0-9a-f]{24}$/);
    const d1 = sessionHandoffId({ host: 'opencode', sessionId: 'default' });
    const d2 = sessionHandoffId({ host: 'opencode', sessionId: 'default' });
    assert.notEqual(d1, d2);
    assert.match(d1, /^handoff:opencode:task_[0-9a-f]{24}$/);
  });

  test('always matches the server rule and is at most 128 characters', () => {
    const id = sessionHandoffId({ host: 'ö/ü', handle: 'x'.repeat(200) });
    assert.ok(id.length <= 128);
    assert.match(id, /^[A-Za-z0-9._:@-]{1,128}$/);
  });
});

describe('startBlock', () => {
  test('each rule and note names the tool that saved it, when the server says', () => {
    const sources = [
      { id: 'd1', tier: 'file', title: 'Keychain', text: 'Tokens live in the keychain.', saved_by: 'codex' },
      { id: 'd2', tier: 'repo', title: 'Tabs', text: 'Indent with tabs.' },
    ];
    const text = startBlock({ repo: 'acme/widget', branch: 'main', sources, saveTo: 'me', now: NOW });
    assert.ok(text.includes('[d1] (saved by codex)'));
    assert.ok(text.includes('[d2]\n') || text.includes('[d2]'));
    assert.ok(!text.includes('[d2] (saved by'));
  });

  test('order is handoff, rules, then file and repo notes, with the how-to footer', () => {
    const text = startBlock({ repo: 'acme/widget', branch: 'main', sources: sample(), saveTo: 'me', host: 'claude-code', sessionId: 'sess-alpha', now: NOW });
    const at = (s) => text.indexOf(s);
    assert.ok(text.startsWith('Constella memory (repo: acme/widget, branch: main)'));
    assert.ok(at('Last handoff (codex, 3 h ago, id h1):') > 0);
    assert.ok(at('Last handoff') < at('Rules:'));
    assert.ok(at('Rules:') < at('Decisions and notes:'));
    assert.ok(at('[r1]') > at('Rules:'));
    assert.ok(at('[f1]') > at('Decisions and notes') && at('[f1]') < at('[n1]'));
    assert.ok(text.includes('Goal: ship login\nDone: form\nNext: tests'));
    assert.ok(text.includes('memory_recall(context_repos=["acme/widget"]'));
    assert.ok(text.includes('to="me"'));
    const expectedId = sessionHandoffId({ host: 'claude-code', sessionId: 'sess-alpha' });
    assert.ok(text.includes(`id="${expectedId}"`));
    assert.ok(text.includes('session_id="sess-alpha"'));
    assert.ok(!text.includes('replaces=<its id>'), 'must never instruct replacing another tool handoff');
    assert.ok(text.includes('https://www.constella.app/dev/docs'));
    assert.ok(text.length <= START_CAP);
  });

  test('never goes over the cap, and says how many were left out', () => {
    const many = Array.from({ length: 60 }, (_, i) => ({
      id: `id-${i}`,
      tier: i % 3 === 0 ? 'rule' : 'repo',
      title: `Title ${i}`,
      text: 'word '.repeat(200),
    }));
    many.unshift({ id: 'h', tier: 'handoff', text: 'Goal: '.padEnd(5000, 'g') });
    const text = startBlock({ repo: 'acme/widget', branch: 'main', sources: many, now: NOW });
    assert.ok(text.length <= START_CAP, `length ${text.length}`);
    assert.match(text, /\(\d+ more not shown here;/);
    // The handoff is cut at 900 characters.
    const handoffLine = text.split('\n').find((l) => l.startsWith('Last handoff'));
    assert.ok(handoffLine.length < 1000);
  });

  test('cuts each item at 220 characters of text', () => {
    const text = startBlock({ repo: 'a/b', branch: 'main', sources: [{ id: 'x', tier: 'rule', text: 'y'.repeat(1000) }], now: NOW });
    const line = text.split('\n').find((l) => l.includes('[x]'));
    assert.ok(line.length < 240, `length ${line.length}`);
  });

  test('empty recall says so', () => {
    const text = startBlock({ repo: 'a/b', branch: 'dev', sources: [], now: NOW });
    assert.ok(text.includes('No saved handoff, rules or decisions for this repo yet.'));
  });

  test('skips broken items and repeated ids', () => {
    const text = startBlock({ repo: 'a/b', branch: 'dev', sources: [null, 7, { text: 'no id' }, { id: 'k', tier: 'rule', text: 'one' }, { id: 'k', tier: 'rule', text: 'two' }], now: NOW });
    assert.ok(text.includes('one'));
    assert.ok(!text.includes('two'));
    assert.ok(!text.includes('no id'));
  });

  test('compact adds the save-a-handoff line', () => {
    const text = startBlock({ repo: 'a/b', branch: 'dev', sources: sample(), compact: true, now: NOW });
    assert.ok(text.includes('Context was just compacted.'));
  });

  test('names cannot break out of the quotes', () => {
    const text = startBlock({ repo: 'a/b"); evil("', branch: 'x`y', sources: [], host: 'claude-code', sessionId: 's`1"); evil', now: NOW });
    assert.ok(!text.includes('"); evil'));
    assert.match(text, /id="handoff:claude-code:[0-9a-f]{24}"/);
    assert.ok(!text.includes('`'));
  });

  test('renders explicit handoffCandidates pick list without auto-loading as Last handoff', () => {
    const text = startBlock({
      repo: 'acme/widget',
      branch: 'main',
      sources: [{ id: 'r1', tier: 'rule', text: 'Always test.' }],
      handoffCandidates: [
        {
          id: 'rec-codex-1',
          ref: 'rec-codex-1',
          title: 'Checkout refactor',
          repos: ['acme/widget'],
          tool: 'codex',
          saved_by: 'codex',
          updated_at_ms: NOW - 2 * HOUR,
          is_legacy: false,
        },
        {
          id: 'rec-legacy-1',
          ref: 'rec-legacy-1',
          title: 'Old branch summary',
          repos: ['acme/widget'],
          tool: 'claudecode',
          saved_by: 'claudecode',
          updated_at_ms: NOW - 4 * HOUR,
          is_legacy: true,
        },
      ],
      host: 'claude-code',
      sessionId: 'sess-fresh',
      now: NOW,
    });
    assert.ok(!text.includes('Last handoff ('), 'brand-new session must not render another session as Last handoff');
    assert.ok(text.includes('Recent personal handoffs (not auto-loaded'));
    assert.ok(text.includes('Checkout refactor (repos acme/widget, codex, 2 h ago)   [rec-codex-1]'));
    assert.ok(text.includes('Old branch summary (repos acme/widget, claudecode, 4 h ago, legacy branch)   [rec-legacy-1]'));

    // Placeholder session IDs never become deterministic handoff IDs.
    const def1 = sessionHandoffId({ host: 'opencode', sessionId: 'default' });
    const def2 = sessionHandoffId({ host: 'opencode', sessionId: 'default' });
    assert.notEqual(def1, def2);
    assert.match(def1, /^handoff:opencode:task_[0-9a-f]{24}$/);
  });
});

describe('fallbackBlock and fileBlock', () => {
  test('fallback is four lines, five after a compaction', () => {
    const plain = fallbackBlock({ repo: 'a/b', branch: 'main' });
    assert.equal(plain.split('\n').length, 4);
    assert.equal(fallbackBlock({ repo: 'a/b', branch: 'main', compact: true }).split('\n').length, 5);
    assert.ok(plain.includes('memory_recall(repo="a/b", files=['));
    assert.ok(plain.includes('https://www.constella.app/dev/docs'));
  });

  test('fallback includes team scope and save target in a shared repo (BUG 6)', () => {
    const shared = fallbackBlock({
      repo: 'acme/web',
      branch: 'main',
      recallScope: 'me+team:abc123',
      teamBox: 'team:abc123',
      saveTo: 'team:abc123',
      teamName: 'Acme Eng',
    });
    assert.equal(shared.split('\n').length, 4);
    assert.ok(shared.includes('team: Acme Eng'));
    assert.ok(shared.includes('memory_recall(repo="acme/web", scope="me+team:abc123", files=['));
    assert.ok(shared.includes('to="team:abc123"'));
    assert.ok(shared.includes('to="me"'));
  });

  test('file block stays under its cap', () => {
    const sources = Array.from({ length: 20 }, (_, i) => ({ id: `f${i}`, tier: 'file', text: 'z'.repeat(400) }));
    const text = fileBlock({ files: ['src/a.ts'], repo: 'a/b', sources, now: NOW });
    assert.ok(text.length <= FILE_CAP);
    assert.ok(text.startsWith('Constella memory pinned to src/a.ts or its folders'));
    assert.match(text, /more: memory_recall/);
  });

  test('prompts across all coding-agent surfaces instruct logging non-implementation remember/forget/update in Constella', () => {
    const startPersonal = startBlock({ repo: 'acme/widget', branch: 'main', sources: [], now: NOW });
    const startTeam = startBlock({ repo: 'acme/widget', branch: 'main', sources: [], teamBox: 'team:t1', saveTo: 'team:t1', now: NOW });
    const fbPersonal = fallbackBlock({ repo: 'acme/widget', branch: 'main' });
    const fbTeam = fallbackBlock({ repo: 'acme/widget', branch: 'main', teamBox: 'team:t1', saveTo: 'team:t1' });
    const skill = fs.readFileSync(path.join(ROOT, 'skills', 'memory', 'SKILL.md'), 'utf8');
    const snippet = fs.readFileSync(path.join(ROOT, 'AGENTS.snippet.md'), 'utf8');
    const ocFormat = fs.readFileSync(path.join(ROOT, 'opencode', 'format.mjs'), 'utf8');
    for (const [label, body] of [
      ['startBlock personal', startPersonal],
      ['startBlock team', startTeam],
      ['fallbackBlock personal', fbPersonal],
      ['fallbackBlock team', fbTeam],
      ['skills/memory/SKILL.md', skill],
      ['AGENTS.snippet.md', snippet],
      ['opencode/format.mjs', ocFormat],
    ]) {
      assert.match(body, /remember.*forget.*update/i, `${label} mentions remember/forget/update`);
      assert.match(body, /not implementation-related/i, `${label} scopes to non-implementation requests`);
      assert.match(body, /memory_forget|constella_forget/, `${label} names forget tool`);
    }
  });

  test('team creation and teammate invites are advertised in skill descriptions and hooks', () => {
    const teamSkill = fs.readFileSync(path.join(ROOT, 'skills', 'team', 'SKILL.md'), 'utf8');
    const memorySkill = fs.readFileSync(path.join(ROOT, 'skills', 'memory', 'SKILL.md'), 'utf8');
    const teamFront = teamSkill.split('---')[1] || '';
    const memoryFront = memorySkill.split('---')[1] || '';
    assert.match(teamFront, /name:\s*team/);
    assert.match(teamFront, /team/i);
    assert.match(teamFront, /invite/i);
    assert.match(teamSkill, /team list/);
    assert.match(teamSkill, /team invite/);
    assert.match(memoryFront, /team/i);
    assert.match(memoryFront, /invite/i);
    for (const block of [
      startBlock({ repo: 'acme/widget', branch: 'main', sources: [], now: NOW }),
      startBlock({ repo: 'acme/widget', branch: 'main', sources: [], teamBox: 'team:t1', saveTo: 'team:t1', now: NOW }),
      fallbackBlock({ repo: 'acme/widget', branch: 'main' }),
      fallbackBlock({ repo: 'acme/widget', branch: 'main', teamBox: 'team:t1', saveTo: 'team:t1' }),
    ]) {
      assert.match(block, /constella:team/);
    }
  });
});

test('labels of repos, clients and roles survive startup, handoff, file and OpenCode rendering', () => {
  const src = {
    id: 'a', object_kind: 'episode', text: 'Authentication', scope_kind: 'team',
    places: [{ repo: 'acme/service', path: 'login/' }, { repo: 'acme/site' }],
    project_refs: ['Acme'],
  };
  const sources = [src];
  const common = { repo: 'acme/service', sources, files: ['login/user.ts'] };
  for (const text of [startBlock(common), noRepoStartBlock(common), fileBlock(common), formatStartBlock({sources}).text,
    startBlock({...common, sources:[{...src,tier:'handoff'}]})]) {
    assert.match(text, /Repos acme\/service:login\/, acme\/site/);
    assert.match(text, /Project Acme/);
  }
  const fnSrc = {
    id: 'fn1', tier: 'file', text: 'Keep commit lock atomic.',
    places: [{ repo: 'acme/service', path: 'core/commit.py', function_name: 'commit_proposal' }],
  };
  assert.match(fileBlock({ repo: 'acme/service', files: ['core/commit.py'], sources: [fnSrc] }), /Repos acme\/service:core\/commit\.py#commit_proposal/);

  const nurse = {
    id: 'n', object_kind: 'record', text: 'Needs a state licence.',
    places: [{ kind: 'client', key: 'acme', label: 'Acme Corp' }, { kind: 'role', key: 'nurse' }],
  };
  const page = { ...nurse, object_kind: 'entry', places: [{ repo: 'acme/site' }, { kind: 'client', key: 'globex' }] };
  for (const render of [
    (sources) => startBlock({ ...common, sources }), (sources) => noRepoStartBlock({ ...common, sources }),
    (sources) => fileBlock({ ...common, sources }), (sources) => formatStartBlock({ sources }).text,
    (sources) => formatTurnRecallBlock({ sources }).text,
  ]) {
    assert.match(render([nurse]), /\[Only for client Acme Corp, role nurse\] Needs a state licence/);
    // A page collects memories about many things, so it is not "only" for any of them.
    assert.match(render([page]), /\[Entry includes acme\/site \u00b7 Entry includes client globex\]/);
    assert.doesNotMatch(render([{ id: 'g', text: 'I like short calls.', places: [] }]), /Only for /);
  }

  const links = startBlock({repo: 'acme/service', sources:[{id:'s',text:'Slack guidelines'}]});
  assert.match(links, /Slack guidelines/);
  assert.match(links, /context_repos/);
  assert.match(links, /general principles from Slack/);
  assert.doesNotMatch(links, /Decisions and notes for this repo/);

  const skill = fs.readFileSync(path.join(ROOT, 'skills', 'memory', 'SKILL.md'), 'utf8');
  const snippet = fs.readFileSync(path.join(ROOT, 'AGENTS.snippet.md'), 'utf8');
  for (const [label, body] of [
    ['startBlock', startBlock({ repo: 'acme/service', branch: 'main', sources: [] })],
    ['noRepoStartBlock', noRepoStartBlock({ folder: 'work', sources: [] })],
    ['opencode start', formatStartBlock({ sources: [] }).text],
    ['opencode fallback', formatFallbackBlock()],
    ['SKILL.md', skill],
    ['AGENTS.snippet.md', snippet],
  ]) {
    assert.match(body, /subject/i, `${label} mentions subject`);
    assert.match(body, /function_name/, `${label} mentions function_name`);
    assert.match(body, /places=\[\]|`\[\]`/, `${label} mentions empty places=[]`);
    assert.match(body, /current tab, working directory/i, `${label} forbids guessing from tab/cwd/edit`);
  }
});
