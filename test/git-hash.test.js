const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { gitHash, GIT_HASH } = require('../libs/git-hash');

test('the hash is what git says, however the commit is checked out', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'git-hash-'));
  t.after(() => fs.rmSync(root, { recursive: true }));
  const repo = path.join(root, 'repo');
  const tree = path.join(root, 'tree');
  const git = (dir, ...args) => execFileSync(
    'git',
    ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t.invalid', '-c', 'commit.gpgsign=false', ...args],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
  ).trim();
  const same = (dir, how) => {
    assert.match(gitHash(dir), /^[0-9a-f]{40}$/, how);
    assert.equal(gitHash(dir), git(dir, 'rev-parse', 'HEAD'), how);
  };
  assert.equal(gitHash(root), null, 'not a checkout');
  fs.mkdirSync(repo);
  git(repo, 'init', '-b', 'feature/one');
  git(repo, 'commit', '--allow-empty', '-m', 'one');
  same(repo, 'a branch');
  git(repo, 'pack-refs', '--all');
  same(repo, 'a packed branch');
  git(repo, 'worktree', 'add', '-b', 'two', tree);
  git(tree, 'commit', '--allow-empty', '-m', 'two');
  same(tree, 'a worktree');
  assert.notEqual(gitHash(tree), gitHash(repo));
  git(repo, 'checkout', '--detach');
  same(repo, 'a tag or commit, as CI has it');
});

test('this server knows its own', () => {
  assert.equal(GIT_HASH, execFileSync('git', ['rev-parse', 'HEAD'], { cwd: __dirname, encoding: 'utf8' }).trim());
});
