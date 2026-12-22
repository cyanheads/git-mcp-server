/**
 * @fileoverview `restorePaths` backing `git_restore`: restores staged index
 * entries and/or working-tree files, capturing at-risk working-tree state
 * before overwriting it. A `post-checkout` hook that fails after the restore is
 * reported in a notice.
 * @module services/git/operations/local-write/restore-paths
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { getGitRunner, withRepoWriteLock } from '../../git-runner.js';
import { captureWorkingTreeAndPaths } from '../../recovery.js';
import { assertWorkingTree } from '../../repository-layout.js';
import type { RecoveryEntry, ResolvedRepo } from '../../types.js';
import { assertRepoFilePathsInsideBaseDir } from '../../working-directory.js';
import { failedHookOf, hookFailedAfterNotice, hookRejectedError } from '../hook-failure.js';
import { listDiffPaths } from '../path-listing.js';
import { getHeadSha, requireRefSha } from '../ref-resolution.js';
import { getRepositoryStatus, type StatusCounts, toStatusCounts } from '../repository-status.js';

export type RestoreTarget = 'staged' | 'worktree' | 'both';

export interface RestorePathsInput {
  paths: string[];
  source?: string;
  target?: RestoreTarget;
}

export interface RestorePathsResult {
  recovery?: RecoveryEntry[];
  restored: string[];
  status: StatusCounts;
  target: RestoreTarget;
}

/**
 * Resolves the restore source to the SHA of the object it names, refusing one
 * that holds no tree to restore from. The tree check runs on the resolved SHA
 * because `^{tree}` appended to a `rev:directory` source reads as part of the path.
 */
async function resolveSource(root: string, source: string, ctx: Context): Promise<string> {
  const data = { reason: 'ref_not_found', ref: source };
  const sha = await requireRefSha(
    root,
    source,
    ctx,
    `Restore source "${source}" could not be resolved.`,
    data,
  );
  await requireRefSha(
    root,
    `${sha}^{tree}`,
    ctx,
    `Restore source "${source}" names a file, not a commit or tree to restore from.`,
    data,
  );
  return sha;
}

/** Restores staged index entries and/or working-tree files (`git_restore`). */
export async function restorePaths(
  repo: ResolvedRepo,
  input: RestorePathsInput,
  ctx: Context,
): Promise<RestorePathsResult> {
  const target: RestoreTarget = input.target ?? 'staged';
  assertWorkingTree(repo, 'Restoring');
  const runner = getGitRunner();

  return await withRepoWriteLock(repo.root, async () => {
    await assertRepoFilePathsInsideBaseDir(repo.root, input.paths, ctx);

    const [headSha, statusBefore, sourceSha] = await Promise.all([
      getHeadSha(repo.root, ctx),
      getRepositoryStatus(repo, ctx),
      input.source !== undefined ? resolveSource(repo.root, input.source, ctx) : undefined,
    ]);

    /** Lists the paths whose index or working-tree entry differs from what the restore writes there. */
    const listUnrestored = async (): Promise<string[]> => {
      const comparisons = [
        ...(target !== 'worktree' ? [{ cached: true }] : []),
        ...(target !== 'staged' ? [{ cached: false }] : []),
      ].map((side) =>
        listDiffPaths(repo.root, { ...side, treeish: sourceSha, paths: input.paths }, runner, ctx),
      );
      return [...new Set((await Promise.all(comparisons)).flat())].sort();
    };
    const restored = await listUnrestored();

    let recovery: RecoveryEntry[] | undefined;
    if (target !== 'staged') {
      // Without a source, `both` restores from HEAD and `worktree` from the index.
      const incomingTree = sourceSha ?? (target === 'both' ? headSha : null);
      const cap = await captureWorkingTreeAndPaths({
        root: repo.root,
        gitDir: repo.gitDir,
        tool: 'git_restore',
        mode: target,
        includeTracked:
          statusBefore.unstaged.length > 0 ||
          statusBefore.conflicts.length > 0 ||
          (target === 'both' && statusBefore.staged.length > 0),
        incomingPaths: restored,
        ...(incomingTree !== null ? { incomingTrees: [incomingTree] } : {}),
        runner,
        ctx,
      });
      if (cap !== null) {
        recovery = [cap];
      }
    }

    if (headSha === null && target !== 'worktree' && sourceSha === undefined) {
      /**
       * `restore --staged` needs a HEAD. Against an empty HEAD, `staged` removes
       * the paths from the index and `both` deletes them from the working tree
       * too, as `restore --staged --worktree` does to a path HEAD lacks. `-f`
       * goes ahead for content edited since it was staged, as `restore` does.
       */
      await runner.exec(
        ['rm', ...(target === 'staged' ? ['--cached'] : []), '-r', '-f', '--', ...input.paths],
        { cwd: repo.root, isWrite: true },
        ctx,
      );
    } else {
      const args: string[] = ['restore'];
      if (target !== 'worktree') args.push('--staged');
      if (target !== 'staged') args.push('--worktree');
      if (sourceSha !== undefined) args.push(`--source=${sourceSha}`);
      // NEVER pass `--end-of-options` before `--` on `git restore`.
      args.push('--', ...input.paths);
      const res = await runner.exec(
        args,
        { cwd: repo.root, isWrite: true, blockingHooks: ['post-checkout'] },
        ctx,
      );

      // git runs post-checkout after restoring, and its exit code replaces or joins git's own.
      const failedHook = failedHookOf(res);
      if (failedHook !== undefined) {
        const unrestored = await listUnrestored();
        if (unrestored.length > 0) {
          throw hookRejectedError(res, failedHook, {
            captures: recovery,
            command: 'restore',
            data: { paths: unrestored },
            state: `${unrestored.length} of the requested paths ${unrestored.length === 1 ? 'does' : 'do'} not match the restore source afterwards: ${unrestored.map((p) => `"${p}"`).join(', ')}.`,
            hint: 'Fix what data.hookOutput reports, then call git_restore again with the paths in data.paths.',
          });
        }
        ctx.enrich.notice(hookFailedAfterNotice('The restore', res, failedHook));
      }
    }

    const statusAfter = await getRepositoryStatus(repo, ctx);
    return {
      restored,
      target,
      ...(recovery !== undefined ? { recovery } : {}),
      status: toStatusCounts(statusAfter),
    };
  });
}
