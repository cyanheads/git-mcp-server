/**
 * @fileoverview `git_merge` domain operation: read-only preview via
 * `merge-tree --write-tree`, then start, continue, or abort. Conflicts are
 * returned as structured results with pre-filled `nextToolSuggestions`, never
 * thrown as errors.
 * @module services/git/operations/sequencer/merge-operation
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { configurationError, validationError } from '@cyanheads/mcp-ts-core/errors';
import {
  classifyGitStderr,
  getGitRunner,
  redactCredentials,
  withRepoWriteLock,
} from '../../git-runner.js';
import { parseMergeTreeOutput } from '../../parsers/merge-tree.js';
import { detectInProgressOperation } from '../../parsers/status.js';
import { captureWorkingTreeAndPaths } from '../../recovery.js';
import {
  isSigningFailureStderr,
  readCommitSigned,
  runWithSigningFallback,
  signingFailedError,
} from '../../signing.js';
import type { ConflictKind, DiffFileStat, RecoveryEntry, ResolvedRepo } from '../../types.js';
import { normalizeCommitMessage, withPrivateTempMessageFile } from '../commit-message.js';
import { readDiffFileStats } from '../diff-file-stats.js';
import { assertMultiModeFields } from '../multi-mode-fields.js';
import { buildSequencerSuggestions, type NextToolSuggestion } from '../next-tool-suggestions.js';
import { listDiffPaths, listTreePaths } from '../path-listing.js';
import { getHeadSha, requireRefSha } from '../ref-resolution.js';
import { getRepositoryStatus } from '../repository-status.js';
import {
  abortOperationInProgress,
  assertConflictsResolved,
  assertNoOperationInProgress,
  buildStandaloneConflictSuggestions,
  requireOperationInProgress,
} from './operation-state.js';

/**
 * Reads per-file stats for a `git diff` comparison (`diffArgs`). Empty when
 * the read fails, so a stats readback never fails a merge that already ran.
 */
async function readMergedFiles(
  root: string,
  diffArgs: readonly string[],
  ctx: Context,
): Promise<DiffFileStat[]> {
  const { files } = await readDiffFileStats(root, { kind: 'diff', args: diffArgs }, ctx, {
    emptyOnFailure: true,
  });
  return files;
}

export type MergeMode = 'start' | 'continue' | 'abort';
export type MergeFastForward = 'allow' | 'only' | 'never';
export type MergeStrategy = 'ort' | 'recursive' | 'octopus' | 'ours' | 'subtree';
export type MergeStrategyOption = 'ours' | 'theirs';

export interface MergeOperationInput {
  fastForward?: MergeFastForward;
  message?: string;
  mode?: MergeMode;
  path?: string;
  preview?: boolean;
  ref?: string;
  squash?: boolean;
  strategy?: MergeStrategy;
  strategyOption?: MergeStrategyOption;
}

export interface MergeConflictOutput {
  kind?: ConflictKind;
  path: string;
}

export interface MergeOperationResult {
  conflicts?: MergeConflictOutput[];
  files?: DiffFileStat[];
  head: string;
  mergeCommit?: string;
  nextToolSuggestions: NextToolSuggestion[];
  previousHead: string;
  recovery?: RecoveryEntry[];
  result:
    | 'preview'
    | 'up-to-date'
    | 'fast-forward'
    | 'merged'
    | 'squashed'
    | 'conflicts'
    | 'continued'
    | 'aborted';
  signed?: boolean;
  signingWarning?: string;
  wouldConflict?: boolean;
}

/** Performs merge preview, start, continue, or abort (`git_merge`). */
export async function mergeOperation(
  repo: ResolvedRepo,
  input: MergeOperationInput,
  ctx: Context,
): Promise<MergeOperationResult> {
  const mode: MergeMode = input.mode ?? 'start';
  const rawRecord = input as unknown as Record<string, unknown>;

  if (mode === 'start') {
    assertMultiModeFields(
      'start',
      rawRecord,
      ['ref'],
      [
        'path',
        'mode',
        'ref',
        'preview',
        'fastForward',
        'squash',
        'message',
        'strategy',
        'strategyOption',
      ],
    );
  } else {
    assertMultiModeFields(mode, rawRecord, [], ['path', 'mode']);
  }

  const runner = getGitRunner();

  // Read-only merge preview does not require the repository write lock.
  if (mode === 'start' && input.preview === true) {
    if (!runner.getVersion().hasMergeTreeWriteTree) {
      throw configurationError(
        'Merge preview requires git >= 2.38 (for git merge-tree --write-tree).',
        { reason: 'git_version_unsupported' },
      );
    }

    // A branch with no commits fails first, whether or not the target resolves.
    const previousHead = await getHeadSha(repo.root, ctx);
    if (previousHead === null) {
      throw validationError(
        'Cannot preview a merge on a branch with no commits yet; merge-tree needs a HEAD commit.',
        { reason: 'no_commits' },
      );
    }

    const ref = input.ref ?? '';
    const refSha = await requireRefSha(
      repo.root,
      `${ref}^{commit}`,
      ctx,
      `Merge target "${ref}" could not be resolved.`,
      { reason: 'ref_not_found', ref },
    );

    const res = await runner.exec(
      ['merge-tree', '--write-tree', '--name-only', '-z', '--end-of-options', 'HEAD', refSha],
      { cwd: repo.root, allowNonZeroExit: [1] },
      ctx,
    );

    const parsed = parseMergeTreeOutput(res.stdout, res.exitCode);
    // The suggested merge replays the caller's start fields, so it merges the way the preview was asked about.
    const { mode: _mode, preview: _preview, ...mergeArgs } = input;

    return {
      result: 'preview',
      head: previousHead,
      previousHead,
      wouldConflict: parsed.wouldConflict,
      ...(parsed.conflicts.length > 0
        ? { conflicts: parsed.conflicts.map((p) => ({ path: p })) }
        : {}),
      nextToolSuggestions: parsed.wouldConflict
        ? []
        : [
            {
              toolName: 'git_merge',
              reason: 'Run the merge now that preview showed no conflicts.',
              args: mergeArgs,
            },
          ],
    };
  }

  return await withRepoWriteLock(repo.root, async () => {
    const previousHead = (await getHeadSha(repo.root, ctx)) ?? '';

    if (mode === 'continue') {
      await requireOperationInProgress(repo.gitDir, 'merge', 'continue');
      await assertConflictsResolved(repo, 'merge', ctx);

      /**
       * `git merge --continue` accepts no signing flags, so run `git commit`
       * directly. It runs the runner's no-op `GIT_EDITOR` like `--continue`
       * does, so the edit-mode cleanup strips the commented `# Conflicts:` list
       * from `MERGE_MSG`; `--no-edit` would commit it verbatim.
       */
      const { signingWarning } = await runWithSigningFallback({
        kind: 'commit',
        phase: 'continue',
        allowContinueUnsignedRetry: true,
        ctx,
        run: async (signingFlags) => {
          const res = await runner.exec(
            ['commit', ...signingFlags],
            { cwd: repo.root, isWrite: true, allowNonZeroExit: [1] },
            ctx,
          );
          if (res.exitCode !== 0) {
            if (isSigningFailureStderr(res.stderr)) throw signingFailedError('commit', res.stderr);
            const stderr = redactCredentials(res.stderr.trim());
            /**
             * With MERGE_HEAD set, git commits even an unchanged tree, under
             * MERGE_MSG, so its only other exit 1 is a failed pre-commit or
             * commit-msg hook, which prints just its own output. The merge
             * stays in progress.
             */
            throw validationError(
              `git commit was rejected by a hook: ${stderr || '(the hook printed nothing)'}`,
              { reason: 'hook_rejected', hookOutput: stderr },
            );
          }
          return res;
        },
      });

      // A merge is never in progress on an unborn branch, so both heads exist here.
      const newHead = (await getHeadSha(repo.root, ctx)) ?? '';
      const [signed, files] = await Promise.all([
        readCommitSigned(repo.root, newHead, runner, ctx),
        readMergedFiles(repo.root, ['--end-of-options', previousHead, newHead], ctx),
      ]);

      return {
        result: 'continued',
        head: newHead,
        previousHead,
        mergeCommit: newHead,
        files,
        signed,
        ...(signingWarning !== undefined ? { signingWarning } : {}),
        nextToolSuggestions: [],
      };
    }

    if (mode === 'abort') {
      // `git merge --abort` resets the index to HEAD, so the paths it rewrites are the index's changes from HEAD.
      const aborted = await abortOperationInProgress(
        repo,
        { kind: 'merge', tool: 'git_merge', previousHead, incomingHead: null },
        runner,
        ctx,
      );
      return { result: 'aborted', previousHead, ...aborted, nextToolSuggestions: [] };
    }

    // mode === 'start' (mutating)
    await assertNoOperationInProgress(repo.gitDir, 'merge');
    await assertConflictsResolved(repo, 'merge', ctx, 'start');

    const ref = input.ref ?? '';
    const refSha = await requireRefSha(
      repo.root,
      `${ref}^{commit}`,
      ctx,
      `Merge target "${ref}" could not be resolved.`,
      { reason: 'ref_not_found', ref },
    );

    // On an unborn branch the merge writes the target's whole tree.
    const incomingPaths =
      previousHead.length > 0
        ? await listDiffPaths(repo.root, { from: previousHead, to: refSha }, runner, ctx)
        : await listTreePaths(repo.root, refSha, runner, ctx);
    const capture = await captureWorkingTreeAndPaths({
      root: repo.root,
      gitDir: repo.gitDir,
      tool: 'git_merge',
      mode: 'start',
      includeTracked: false,
      incomingPaths,
      runner,
      ctx,
    });
    const recovery: RecoveryEntry[] | undefined = capture !== null ? [capture] : undefined;

    const fastForward = input.fastForward ?? 'allow';
    const squash = input.squash ?? false;
    const ffFlag =
      fastForward === 'only' ? '--ff-only' : fastForward === 'never' ? '--no-ff' : '--ff';
    const normalizedMessage =
      input.message !== undefined ? normalizeCommitMessage(input.message) : undefined;

    const abortPartialMerge = async (): Promise<void> => {
      const partialOp = await detectInProgressOperation(repo.gitDir);
      if (partialOp?.kind === 'merge') {
        await runner.exec(
          ['merge', '--abort'],
          { cwd: repo.root, isWrite: true, allowNonZeroExit: [1, 128] },
          ctx,
        );
      }
    };

    const executeMerge = (msgFilePath?: string) =>
      runWithSigningFallback({
        kind: 'commit',
        phase: 'start',
        abortPartial: abortPartialMerge,
        ctx,
        run: async (signingFlags) => {
          const args: string[] = ['merge', ffFlag];
          if (squash) args.push('--squash');
          if (msgFilePath !== undefined) {
            args.push('-F', msgFilePath);
          } else {
            args.push('--no-edit');
          }
          if (input.strategy !== undefined) args.push(`--strategy=${input.strategy}`);
          if (input.strategyOption !== undefined) {
            args.push(`--strategy-option=${input.strategyOption}`);
          }
          if (!squash) {
            args.push(...signingFlags);
          }
          args.push('--end-of-options', ref);

          const res = await runner.exec(
            args,
            { cwd: repo.root, isWrite: true, allowNonZeroExit: [1, 128] },
            ctx,
          );

          if (res.exitCode !== 0 && isSigningFailureStderr(res.stderr)) {
            throw signingFailedError('merge', res.stderr);
          }
          return res;
        },
      });

    const { result: mergeRes, signingWarning } =
      normalizedMessage !== undefined
        ? await withPrivateTempMessageFile(normalizedMessage, executeMerge)
        : await executeMerge();

    const statusAfter = await getRepositoryStatus(repo, ctx);
    const newHead = statusAfter.head ?? '';
    const base = { head: newHead, previousHead, ...(recovery !== undefined ? { recovery } : {}) };

    if (mergeRes.exitCode !== 0) {
      if (statusAfter.conflicts.length > 0) {
        return {
          result: 'conflicts',
          ...base,
          conflicts: statusAfter.conflicts,
          // A squash writes no MERGE_HEAD, so there is no merge to continue or abort.
          nextToolSuggestions: squash
            ? buildStandaloneConflictSuggestions(statusAfter.conflicts, input.path)
            : buildSequencerSuggestions('merge', statusAfter.conflicts, input.path),
        };
      }

      throw classifyGitStderr(mergeRes.stderr || mergeRes.stdout, {
        command: 'merge',
        exitCode: mergeRes.exitCode,
      });
    }

    // A squash never moves HEAD; an already-merged target leaves nothing staged to commit.
    if (squash ? statusAfter.staged.length === 0 : newHead === previousHead) {
      return { result: 'up-to-date', ...base, nextToolSuggestions: [] };
    }

    if (squash) {
      const files = await readMergedFiles(repo.root, ['--staged'], ctx);
      return { result: 'squashed', ...base, files, nextToolSuggestions: [] };
    }

    // On an unborn branch there is no previous commit to diff against.
    const readFiles = () =>
      previousHead.length > 0
        ? readMergedFiles(repo.root, ['--end-of-options', previousHead, newHead], ctx)
        : Promise.resolve([]);

    if (newHead === refSha) {
      return { result: 'fast-forward', ...base, files: await readFiles(), nextToolSuggestions: [] };
    }

    const [signed, files] = await Promise.all([
      readCommitSigned(repo.root, newHead, runner, ctx),
      readFiles(),
    ]);
    return {
      result: 'merged',
      ...base,
      mergeCommit: newHead,
      files,
      signed,
      ...(signingWarning !== undefined ? { signingWarning } : {}),
      nextToolSuggestions: [],
    };
  });
}
