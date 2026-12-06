/**
 * @fileoverview Lists the commits in a `fromRef..toRef` range, used to count
 * commits replayed by `git_rebase` and created by `git_cherry_pick` /
 * `git_revert`, and to read back signatures on commits `git_pull` replays.
 * @module services/git/operations/commit-range
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import type { GitRunner } from '../git-runner.js';

/**
 * Lists commit SHAs in chronological order for `fromRef..toRef`. Returns `[]`
 * when the range is empty or `rev-list` fails, so a post-operation readback
 * never fails an operation that already succeeded.
 */
export async function listCommitsBetween(
  root: string,
  fromRef: string,
  toRef: string,
  runner: GitRunner,
  ctx: Context,
): Promise<string[]> {
  const res = await runner.exec(
    ['rev-list', '--reverse', '--end-of-options', `${fromRef}..${toRef}`],
    { cwd: root, allowNonZeroExit: [1, 128] },
    ctx,
  );
  if (res.exitCode !== 0 || res.stdout.trim().length === 0) {
    return [];
  }
  return res.stdout
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}
