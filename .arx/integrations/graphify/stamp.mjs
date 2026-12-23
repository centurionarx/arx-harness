/**
 * Graphify stamp of a pull request: a hash of the code files it changes.
 *
 * The refresh entry prints the stamp of the commit it analyzed, the author pastes it into the pull request body, and
 * `.github/issue-management/policy.mjs` computes it again from the files GitHub reports. Code pushed after the last
 * refresh changes the hash; a merge of master that leaves the pull request's own files alone does not.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

/** Languages of this repository's symbols. JSON stays out: a version bump rewrites every package manifest. */
const CODE = /\.(?:[cm]?[jt]sx?|py|sh|ps1|sql|c|cpp)$/;

/**
 * Hash changed code files.
 * @param {[path: string, blob: string | null][]} files Changed paths with their Git blob ids; null marks a deleted file.
 * @returns {string | null} The stamp, or null when no code file changed.
 */
export function stamp(files) {
  const code = files.filter(([path]) => CODE.test(path)).map(([path, blob]) => `${path} ${blob ?? 'deleted'}`);
  return code.length > 0 ? createHash('sha256').update(code.sort().join('\n')).digest('hex').slice(0, 16) : null;
}

/**
 * Stamp a pull request from GitHub's list of its files.
 * @param {{filename: string, status: string, sha: string, previous_filename?: string}[]} files Every entry of the REST `pulls/N/files` response.
 * @returns {string | null} The stamp, or null when no code file changed.
 */
export function pullRequestStamp(files) {
  return stamp(files.flatMap(({ filename, status, sha, previous_filename: previous }) => [
    [filename, status === 'removed' ? null : sha],
    ...(status === 'renamed' ? [[previous, null]] : []),
  ]));
}

/**
 * Stamp the branch checked out in `root` against its merge base with `origin/master`.
 * @param {string} root Repository root.
 * @returns {string | null} The stamp, or null when no code file changed. Throws when code is uncommitted or Git cannot compare the branch.
 */
export function branchStamp(root) {
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (result.error || result.status !== 0) throw new Error(`git ${args[0]} failed: ${result.error?.message ?? (result.stderr.trim() || 'the branch shares no history with origin/master in this clone; fetch more history')}`);
    return result.stdout;
  };
  const uncommitted = git('status', '--porcelain', '-z', '--no-renames', '--untracked-files=all')
    .split('\0').map(entry => entry.slice(3)).find(path => CODE.test(path));
  if (uncommitted) throw new Error(`uncommitted code: ${uncommitted}; commit and refresh again`);
  const base = git('merge-base', 'origin/master', 'HEAD').trim();
  // Each entry is ":<modes> <old blob> <new blob> <status>" NUL "<path>" NUL.
  const raw = git('diff', '--raw', '-z', '--no-renames', '--no-abbrev', base, 'HEAD').split('\0');
  const files = [];
  for (let index = 0; index + 1 < raw.length; index += 2) {
    const [, , , blob, status] = raw[index].split(' ');
    files.push([raw[index + 1], status === 'D' ? null : blob]);
  }
  return stamp(files);
}
