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

/** `git apply` exit code when it cannot read the patch; 1 means it read it and a hunk does not match. */
const APPLY_UNREADABLE_EXIT = 128;

/** Patch text and the `git apply` flags to read it with. */
interface PatchReading {
  flags: readonly string[];
  patch: string;
}

/**
 * Drops empty lines between file sections and hunks and at the end, and ends the text with
 * one newline. `--recount` counts lines instead of trusting the `@@` header, so it takes
 * such a separator for a blank context line the file does not have.
 */
function dropSeparatorLines(patch: string): string {
  const kept: string[] = [];
  for (const line of patch.split('\n').toReversed()) {
    const next = kept.at(-1);
    const separates = next === undefined || next.startsWith('diff ') || next.startsWith('@@ ');
    if (line === '' && separates) continue;
    kept.push(line);
  }
  return `${kept.toReversed().join('\n')}\n`;
}

/** Repairs to try, smallest first, on a patch git cannot read as sent. */
function repairedReadings(patch: string): PatchReading[] {
  return [
    ...(patch.endsWith('\n') ? [] : [{ flags: [], patch: `${patch}\n` }]),
    { flags: ['--recount'], patch: dropSeparatorLines(patch) },
  ];
}

/**
 * Applies a unified diff to the index as sent. Only when git cannot read it, retries with a
 * final newline, then with its hunk line counts recomputed. A patch git reads is never
 * altered: one whose hunks do not match fails as `patch_does_not_apply`.
 *
 * @throws {McpError} `patch_does_not_apply` or `patch_malformed`; the index is unchanged.
 */
async function applyPatchToIndex(root: string, patch: string, ctx: Context): Promise<void> {
  const runner = getGitRunner();
  const check = (reading: PatchReading) =>
    runner.exec(
      ['apply', '--cached', '--check', ...reading.flags],
      {
        cwd: root,
        isWrite: true,
        stdin: reading.patch,
        allowNonZeroExit: [1, APPLY_UNREADABLE_EXIT],
      },
      ctx,
    );

  /**
   * Exit 128 also covers a patch git read and then refused (a path outside the repository).
   * `--numstat` only parses, and reports the lines each file changes: none means git
   * dropped an unfinished header, not that it read the patch.
   */
  const readsAsSent = async (): Promise<boolean> => {
    const res = await runner.exec(
      ['apply', '--numstat'],
      { cwd: root, stdin: patch, allowNonZeroExit: [1, APPLY_UNREADABLE_EXIT] },
      ctx,
    );
    return res.exitCode === 0 && /^(?!0\t0\t)./m.test(res.stdout);
  };

  let reading: PatchReading = { flags: [], patch };
  let result = await check(reading);

  if (result.exitCode === APPLY_UNREADABLE_EXIT && !(await readsAsSent())) {
    // Its line numbers count the caller's own text.
    const stderr = redactCredentials(result.stderr.trim());
    for (reading of repairedReadings(patch)) {
      result = await check(reading);
      if (result.exitCode !== APPLY_UNREADABLE_EXIT) break;
    }
    if (result.exitCode === APPLY_UNREADABLE_EXIT) {
      throw validationError(`git cannot read the patch: ${stderr}`, {
        reason: 'patch_malformed',
        stderr,
      });
    }
  }

  if (result.exitCode !== 0) {
    const stderr = redactCredentials(result.stderr.trim());
    throw conflict(`Patch does not apply cleanly to the index: ${stderr}`, {
      reason: 'patch_does_not_apply',
      stderr,
    });
  }

  await runner.exec(
    ['apply', '--cached', ...reading.flags],
    { cwd: root, isWrite: true, stdin: reading.patch },
    ctx,
  );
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
      await applyPatchToIndex(repo.root, input.patch, ctx);
    }

    const status = await getRepositoryStatus(repo, ctx);
    return {
      staged: status.staged,
      unstagedRemaining: status.unstaged.length,
      untrackedRemaining: status.untracked.length,
    };
  });
}
