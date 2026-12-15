/**
 * @fileoverview `resetRepository` backing `git_reset`: resets HEAD, index,
 * and/or working tree, capturing at-risk working-tree state and pinning
 * commits the reset would orphan.
 * @module services/git/operations/local-write/reset-repository
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { getGitRunner, withRepoWriteLock } from '../../git-runner.js';
import { captureRef, captureWorkingTreeAndPaths } from '../../recovery.js';
import { assertWorkingTree } from '../../repository-layout.js';
import type { RecoveryEntry, ResolvedRepo } from '../../types.js';
import { listDiffPaths, listTreePaths } from '../path-listing.js';
import { getHeadSha, requireRefSha } from '../ref-resolution.js';
import { getRepositoryStatus } from '../repository-status.js';
import { diffStatusChangedPaths } from './status-changes.js';

export type ResetMode = 'soft' | 'mixed' | 'hard' | 'merge' | 'keep';

export interface ResetRepositoryInput {
  mode?: ResetMode;
  target?: string;
}

export interface ResetRepositoryResult {
  commitsLeft?: number;
  filesAffected: string[];
  head: string;
  mode: ResetMode;
  previousHead: string;
  recovery?: RecoveryEntry[];
}

/** Resets HEAD, index, and/or working tree with pre-operation recovery capture (`git_reset`). */
export async function resetRepository(
  repo: ResolvedRepo,
  input: ResetRepositoryInput,
  ctx: Context,
): Promise<ResetRepositoryResult> {
  const mode: ResetMode = input.mode ?? 'mixed';
  const target = input.target ?? 'HEAD';
  // Soft reset moves HEAD only and works cleanly on a bare repository.
  if (mode !== 'soft') assertWorkingTree(repo, `A ${mode} reset`);
  const runner = getGitRunner();

  return await withRepoWriteLock(repo.root, async () => {
    const [previousHead, statusBefore] = await Promise.all([
      getHeadSha(repo.root, ctx),
      getRepositoryStatus(repo, ctx),
    ]);

    // Resetting an unborn branch to its own HEAD has no target commit to resolve.
    const targetSha =
      previousHead === null && target === 'HEAD'
        ? null
        : await requireRefSha(
            repo.root,
            `${target}^{commit}`,
            ctx,
            `Reset target "${target}" could not be resolved.`,
            { reason: 'ref_not_found', ref: target },
          );

    const writesWorktree = mode === 'hard' || mode === 'merge' || mode === 'keep';
    const movesHead = previousHead !== null && targetSha !== null && previousHead !== targetSha;

    const [diffPaths, incomingPaths, commitsLeft] = await Promise.all([
      targetSha === null || previousHead === targetSha
        ? []
        : previousHead === null
          ? listTreePaths(repo.root, targetSha, runner, ctx)
          : listDiffPaths(repo.root, { from: previousHead, to: targetSha }, runner, ctx),
      /**
       * Every path whose index entry differs from the target, so an untracked
       * or ignored file the reset writes over is captured — including one at a
       * path the index only records as deleted, which HEAD and the target share.
       */
      writesWorktree && targetSha !== null
        ? listDiffPaths(repo.root, { cached: true, treeish: targetSha }, runner, ctx)
        : [],
      // Commits reachable from the old HEAD but not the target; nonzero only when the old tip leaves the branch.
      movesHead
        ? runner
            .exec(
              ['rev-list', '--count', '--end-of-options', `${targetSha}..${previousHead}`],
              { cwd: repo.root },
              ctx,
            )
            .then((res) => Number.parseInt(res.stdout, 10))
        : 0,
    ]);

    const recovery: RecoveryEntry[] = [];

    if (writesWorktree) {
      const cap = await captureWorkingTreeAndPaths({
        root: repo.root,
        gitDir: repo.gitDir,
        tool: 'git_reset',
        mode,
        // `keep` refuses rather than discard local changes, so only overwritten untracked files are at risk.
        includeTracked:
          mode !== 'keep' &&
          (statusBefore.staged.length > 0 ||
            statusBefore.unstaged.length > 0 ||
            statusBefore.conflicts.length > 0),
        incomingPaths,
        runner,
        ctx,
      });
      if (cap !== null) {
        recovery.push(cap);
      }
    }

    if (previousHead !== null && commitsLeft > 0) {
      recovery.push(
        await captureRef({
          root: repo.root,
          tool: 'git_reset',
          kind: 'tip',
          hash: previousHead,
          runner,
          ctx,
        }),
      );
    }

    const args: string[] = ['reset', `--${mode}`];
    if (targetSha !== null) {
      args.push('--end-of-options', targetSha);
    }
    await runner.exec(args, { cwd: repo.root, isWrite: true }, ctx);

    const [headAfter, statusAfter] = await Promise.all([
      getHeadSha(repo.root, ctx),
      getRepositoryStatus(repo, ctx),
    ]);

    const statusChanged = diffStatusChangedPaths(statusBefore, statusAfter);
    const filesAffected = [...new Set([...diffPaths, ...statusChanged])].sort();

    return {
      mode,
      previousHead: previousHead ?? '',
      head: headAfter ?? '',
      filesAffected,
      ...(recovery.length > 0 ? { recovery } : {}),
      ...(commitsLeft > 0 ? { commitsLeft } : {}),
    };
  });
}
