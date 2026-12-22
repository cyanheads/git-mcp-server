/**
 * @fileoverview Per-file diff statistics from paired `--numstat -z` and
 * `--name-status -z` reads merged into `DiffFileStat` records, for a single
 * commit (`git show`) or any `git diff` comparison. Backs `git_diff`,
 * `git_show`, `git_commit`, and `git_merge`.
 * @module services/git/operations/diff-file-stats
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { getGitRunner } from '../git-runner.js';
import {
  mergeDiffStats,
  parseNameStatusZ,
  parseNumstatZ,
  stripLeadingNewlines,
} from '../parsers/diff.js';
import type { DiffFileStat, DiffTotals } from '../types.js';
import { describeUnreadDirectories } from './unread-directories.js';

/** What a per-file diff-stats read compares. */
export type DiffStatsComparison =
  /** One commit against its parent(s), read with `git show --format=`. */
  | { kind: 'commit'; ref: string }
  /**
   * A `git diff` comparison. `args` follow the stat flags: comparison flags
   * (`--staged`, `-w`), then `--end-of-options` revisions and a `--` pathspec.
   */
  | { kind: 'diff'; args: readonly string[] };

/** Options for `readDiffFileStats`. */
export interface ReadDiffFileStatsOptions {
  /**
   * Return no files instead of throwing when either read exits non-zero. Set by
   * post-mutation readbacks so a stats failure never fails an operation that
   * already succeeded.
   */
  emptyOnFailure?: boolean;
  /** Mark generated lock files `excluded: true`. */
  excludeGenerated?: boolean;
}

/**
 * Reads per-file insertions, deletions, change kind, and rename sources for a
 * comparison, running the `--numstat` and `--name-status` reads in parallel.
 * The runner adds the diff safety flags to both. `unreadNotice` names the
 * directories git could not read, whose changes the files may leave out.
 */
export async function readDiffFileStats(
  root: string,
  comparison: DiffStatsComparison,
  ctx: Context,
  options: ReadDiffFileStatsOptions = {},
): Promise<{ files: DiffFileStat[]; totals: DiffTotals; unreadNotice?: string }> {
  const runner = getGitRunner();
  const statArgs = (statFlag: '--numstat' | '--name-status'): string[] => {
    switch (comparison.kind) {
      // A merge or stash is read against its first parent; without `-m` git prints nothing for it.
      case 'commit':
        return [
          'show',
          statFlag,
          '-z',
          '-M',
          '-m',
          '--first-parent',
          '--format=',
          '--end-of-options',
          comparison.ref,
        ];
      case 'diff':
        return ['diff', statFlag, '-z', '-M', ...comparison.args];
    }
  };
  const runOptions = {
    cwd: root,
    ...(options.emptyOnFailure ? { allowNonZeroExit: [1, 128] } : {}),
  };

  const [numstatRes, nameStatusRes] = await Promise.all([
    runner.exec(statArgs('--numstat'), runOptions, ctx),
    runner.exec(statArgs('--name-status'), runOptions, ctx),
  ]);

  // Only `git show --format=` output starts with blank lines; `git diff` stat output never does.
  const numstat =
    numstatRes.exitCode === 0 ? parseNumstatZ(stripLeadingNewlines(numstatRes.stdout)) : [];
  const nameStatus =
    nameStatusRes.exitCode === 0
      ? parseNameStatusZ(stripLeadingNewlines(nameStatusRes.stdout))
      : [];
  const unreadNotice = await describeUnreadDirectories(root, numstatRes.stderr);
  return {
    ...mergeDiffStats(numstat, nameStatus, { excludeGenerated: options.excludeGenerated ?? false }),
    ...(unreadNotice !== undefined ? { unreadNotice } : {}),
  };
}
