// OpenCode must name a repo exactly as the hooks and the CLI do. Memory is filed under that name, so a
// different spelling splits one repo's memory in two, and a local remote must not send its full path.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import { detectGitRepo, normalizeGitRemote } from '../opencode/plugin.mjs';
import { detectRepo, normalizeRepo } from '../scripts/lib/repo.mjs';
import { makeRepo, removeDir } from './helpers.mjs';

test('a remote that is a local path gives only its folder name', () => {
  assert.equal(normalizeGitRemote('/home/alice/secret-client/proj.git'), 'proj');
  assert.equal(normalizeGitRemote('file:///home/alice/secret-client/proj'), 'proj');
  assert.equal(normalizeGitRemote('../sibling/repo.git'), 'repo');
  assert.equal(normalizeGitRemote('C:\\Users\\alice\\code\\proj'), 'proj');
});

test('hosted remotes keep owner/name', () => {
  assert.equal(normalizeGitRemote('https://github.com/Acme/Widget.git'), 'acme/widget');
  assert.equal(normalizeGitRemote('git@github.com:Acme/Widget.git'), 'acme/widget');
  assert.equal(normalizeGitRemote('ssh://git@github.com:22/Acme/Widget.git'), 'acme/widget');
  assert.equal(normalizeGitRemote('https://user:token@host.example/Acme/Widget.git'), 'acme/widget');
  assert.equal(normalizeGitRemote('https://gitlab.com/group/sub/proj.git'), 'group/sub/proj');
});

test('every form gets the name the hooks give it', () => {
  const remotes = [
    'https://github.com/Acme/Widget.git',
    'https://github.com/Acme/Widget.git/',
    'https://github.com/Acme/My%20Repo.git',
    'git@gitlab.com:group/sub/proj.git',
    'host.example:Acme/Widget.git',
    'https://dev.azure.com/org/project/_git/repo',
    '/srv/git/widget.git',
    'file:///srv/git/widget.git',
    'Acme/Widget',
    'widget',
    '',
  ];
  for (const remote of remotes) {
    assert.equal(normalizeGitRemote(remote), normalizeRepo(remote), remote);
  }
});

test('in a real repo OpenCode and the hook agree', async (t) => {
  const local = makeRepo({ remote: '/home/alice/secret-client/proj.git', name: 'checkout' });
  const hosted = makeRepo({ remote: 'https://github.com/Acme/Widget.git', name: 'checkout' });
  const bare = makeRepo({ name: 'No-Remote' });
  t.after(() => [local, hosted, bare].forEach((r) => removeDir(r.parent)));

  assert.equal(detectGitRepo(local.dir), 'proj');
  assert.equal(detectGitRepo(hosted.dir), 'acme/widget');
  assert.equal(detectGitRepo(bare.dir), 'no-remote');
  for (const repo of [local, hosted, bare]) {
    assert.equal(detectGitRepo(repo.dir), (await detectRepo(repo.dir, 2000)).repo);
  }
  assert.equal(detectGitRepo(path.dirname(local.parent)), ''); // not inside a git repo
});
