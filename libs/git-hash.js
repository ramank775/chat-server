const fs = require('fs');
const path = require('path');

/**
 * The commit checked out in `root`, read from .git itself: the image has the
 * folder but not the git command.
 * @param {string} root
 * @returns {string | null} null = not a git checkout
 */
function gitHash(root) {
  const read = (...file) => fs.readFileSync(path.join(...file), 'utf8').trim();
  try {
    let dir = path.join(root, '.git');
    let refs = dir;
    if (fs.statSync(dir).isFile()) {
      // a worktree: a file that names its folder, with the branches in the main one
      dir = path.resolve(root, read(dir).replace('gitdir: ', ''));
      refs = path.resolve(dir, read(dir, 'commondir'));
    }
    const head = read(dir, 'HEAD');
    if (!head.startsWith('ref: ')) return head;
    const branch = head.slice('ref: '.length);
    if (fs.existsSync(path.join(refs, branch))) return read(refs, branch);
    return read(refs, 'packed-refs').split('\n').find((line) => line.endsWith(` ${branch}`)).split(' ')[0];
  } catch (_) {
    return null;
  }
}

module.exports = { gitHash, GIT_HASH: gitHash(path.join(__dirname, '..')) };
