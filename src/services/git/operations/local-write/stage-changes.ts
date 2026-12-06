/**
 * @fileoverview `stageChanges` backing `git_add`: stages files by pathspec or
 * applies a unified diff patch to the index, under the repository write lock.
 * @module services/git/operations/local-write/stage-changes
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { conflict, validationError } from '@cyanheads/mcp-ts-core/errors';
import { getGitRunner, redactCredentials, withRepoWriteLock } from '../../git-runner.js';
import { assertWorkingTree } from '../../repository-layout.js';
import type { ResolvedRepo, StatusEntry } from '../../types.js';
import { assertRepoFilePathsInsideBaseDir } from '../../working-directory.js';
import { getRepositoryStatus } from '../repository-status.js';

export interface StageChangesInput {
  force?: boolean;
  patch?: string;
  paths?: string[];
  trackedOnly?: boolean;
}

export interface StageChangesResult {
  staged: StatusEntry[];
  unstagedRemaining: number;
  untrackedRemaining: number;
}

/** Stages files by pathspec or unified diff patch (`git_add`). */
export async function stageChanges(
  repo: ResolvedRepo,
  input: StageChangesInput,
  ctx: Context,
): Promise<StageChangesResult> {
  const hasPaths = input.paths !== undefined && input.paths.length > 0;
  const hasPatch = input.patch !== undefined;

  if (hasPaths === hasPatch) {
    throw validationError('Pass either paths or patch, not both and not neither.', {
      reason: 'paths_or_patch_required',
    });
  }
  assertWorkingTree(repo, 'Staging');

  const runner = getGitRunner();

  return await withRepoWriteLock(repo.root, async () => {
    if (hasPaths && input.paths) {
      await assertRepoFilePathsInsideBaseDir(repo.root, input.paths, ctx);
      const args: string[] = ['add'];
      if (input.trackedOnly) args.push('-u');
      if (input.force) args.push('-f');
      // NEVER pass `--end-of-options` before `--` on `git add`.
      args.push('--', ...input.paths);
      await runner.exec(args, { cwd: repo.root, isWrite: true }, ctx);
    } else if (input.patch !== undefined) {
      const checkRes = await runner.exec(
        ['apply', '--cached', '--check'],
        { cwd: repo.root, isWrite: true, stdin: input.patch, allowNonZeroExit: [1, 128] },
        ctx,
      );
      if (checkRes.exitCode !== 0) {
        const stderr = redactCredentials(checkRes.stderr.trim());
        throw conflict(`Patch does not apply cleanly to the index: ${stderr}`, {
          reason: 'patch_does_not_apply',
          stderr,
        });
      }
      await runner.exec(
        ['apply', '--cached'],
        { cwd: repo.root, isWrite: true, stdin: input.patch },
        ctx,
      );
    }

    const status = await getRepositoryStatus(repo, ctx);
    return {
      staged: status.staged,
      unstagedRemaining: status.unstaged.length,
      untrackedRemaining: status.untracked.length,
    };
  });
}
