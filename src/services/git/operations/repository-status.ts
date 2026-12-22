/**
 * @fileoverview Working-tree status gathering (`git status --porcelain=v2`,
 * stash count, active sequencer operation) and the compact status counts
 * embedded in mutation results.
 * @module services/git/operations/repository-status
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { getGitRunner } from '../git-runner.js';
import { detectInProgressOperation, parseStatusPorcelainV2 } from '../parsers/status.js';
import type { GitStatusResult, ResolvedRepo } from '../types.js';
import { getHeadSha, readCurrentBranch } from './ref-resolution.js';
import { describeUnreadDirectories } from './unread-directories.js';

/** Compact working-tree counts embedded in mutation results. */
export interface StatusCounts {
  branch: string | null;
  isClean: boolean;
  stagedCount: number;
  unstagedCount: number;
  untrackedCount: number;
}

/** Converts a full `GitStatusResult` into compact post-operation status counts. */
export function toStatusCounts(status: GitStatusResult): StatusCounts {
  return {
    branch: status.branch,
    isClean: status.isClean,
    stagedCount: status.staged.length,
    unstagedCount: status.unstaged.length,
    untrackedCount: status.untracked.length,
  };
}

/**
 * Fetches working-tree status, stash count, and active sequencer operation in
 * parallel. Bare repositories return branch/head metadata with empty tree lists.
 */
export async function getRepositoryStatus(
  repo: ResolvedRepo,
  ctx: Context,
  options: { includeUntracked?: boolean } = {},
): Promise<GitStatusResult> {
  const runner = getGitRunner();
  const includeUntracked = options.includeUntracked ?? true;

  if (repo.bare) {
    const [headSha, branch] = await Promise.all([
      getHeadSha(repo.root, ctx),
      readCurrentBranch(repo.root, ctx),
    ]);
    return {
      branch,
      head: headSha,
      isClean: true,
      staged: [],
      unstaged: [],
      untracked: [],
      conflicts: [],
      stashCount: 0,
    };
  }

  const statusArgs = ['status', '--porcelain=v2', '--branch', '-z'];
  if (!includeUntracked) {
    statusArgs.push('--untracked-files=no');
  }

  const [statusRes, stashRes, operation] = await Promise.all([
    runner.exec(statusArgs, { cwd: repo.root }, ctx),
    runner.exec(
      ['rev-list', '--walk-reflogs', '--count', 'refs/stash'],
      { cwd: repo.root, allowNonZeroExit: [1, 128] },
      ctx,
    ),
    detectInProgressOperation(repo.gitDir),
  ]);

  const parsedStash =
    stashRes.exitCode === 0 ? Number.parseInt(stashRes.stdout.trim(), 10) : Number.NaN;
  const stashCount = Number.isFinite(parsedStash) && parsedStash >= 0 ? parsedStash : 0;

  const unreadNotice = await describeUnreadDirectories(repo.root, statusRes.stderr);
  return {
    ...parseStatusPorcelainV2(statusRes.stdout, {
      includeUntracked,
      stashCount,
      ...(operation !== undefined ? { operation } : {}),
    }),
    ...(unreadNotice !== undefined ? { unreadNotice } : {}),
  };
}
