/**
 * @fileoverview `git_merge` domain operation: read-only preview via
 * `merge-tree --write-tree`, then start, continue, or abort. Conflicts are
 * returned as structured results with pre-filled `nextToolSuggestions`, never
 * thrown as errors.
 * @module services/git/operations/sequencer/merge-operation
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { configurationError, conflict, validationError } from '@cyanheads/mcp-ts-core/errors';
import { classifyGitStderr, getGitRunner, withRepoWriteLock } from '../../git-runner.js';
import { parseMergeTreeOutput } from '../../parsers/merge-tree.js';
import { detectInProgressOperation } from '../../parsers/status.js';
import { captureWorkingTreeAndPaths } from '../../recovery.js';
import { assertWorkingTree } from '../../repository-layout.js';
import {
  isSigningFailureStderr,
  readCommitSigned,
  runWithSigningFallback,
  signingFailedError,
} from '../../signing.js';
import type {
  ConflictKind,
  DiffFileStat,
  GitRunResult,
  RecoveryEntry,
  ResolvedRepo,
} from '../../types.js';
import {
  normalizeCommitMessage,
  readCleanupOverride,
  withPrivateTempMessageFile,
} from '../commit-message.js';
import { readDiffFileStats } from '../diff-file-stats.js';
import { failedHookOf, unnamedCommitHookError } from '../hook-failure.js';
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
import { commitFromMergeMessage } from './pending-commit.js';
import { mergeStoppedByHookError } from './stopped-by-hook.js';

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

/** Resolves the commit a merge of `ref` brings in, or throws `ref_not_found`. */
function requireMergeTarget(root: string, ref: string, ctx: Context): Promise<string> {
  return requireRefSha(
    root,
    `${ref}^{commit}`,
    ctx,
    `Merge target "${ref}" could not be resolved.`,
    {
      reason: 'ref_not_found',
      ref,
    },
  );
}

/**
 * Says a fast-forward left the caller's message unused, and how to record a
 * merge commit instead. The reset names `keep`: the default `mixed` would leave
 * the merged files behind as local changes that block the second merge. A branch
 * that had no commits has nothing to reset to or merge with.
 */
function describeUnusedMessage(hadCommits: boolean): string {
  const unused = 'Fast-forwarded, so no merge commit was created and message was not used.';
  return hadCommits
    ? `${unused} To record a merge commit, call git_reset { mode: "keep", target: previousHead }, then merge again with fastForward: "never".`
    : unused;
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
  /** Set when `message` was given and no merge commit holds it. */
  notice?: string;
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

  if (mode === 'start' && input.squash === true && input.fastForward === 'never') {
    throw validationError(
      'Cannot combine squash with fastForward: "never" (git merge --squash cannot be combined with --no-ff).',
      {
        reason: 'invalid_combination',
        fields: ['squash', 'fastForward'],
      },
    );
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
    const refSha = await requireMergeTarget(repo.root, ref, ctx);

    if (input.fastForward === 'only' && refSha !== previousHead) {
      const headIsAncestor = await runner.exec(
        ['merge-base', '--is-ancestor', '--end-of-options', 'HEAD', refSha],
        { cwd: repo.root, allowNonZeroExit: [1] },
        ctx,
      );
      if (headIsAncestor.exitCode !== 0) {
        const refIsAncestor = await runner.exec(
          ['merge-base', '--is-ancestor', '--end-of-options', refSha, 'HEAD'],
          { cwd: repo.root, allowNonZeroExit: [1] },
          ctx,
        );
        if (refIsAncestor.exitCode !== 0) {
          const mergeBase = await runner.exec(
            ['merge-base', '--end-of-options', 'HEAD', refSha],
            { cwd: repo.root, allowNonZeroExit: [1] },
            ctx,
          );
          if (mergeBase.exitCode !== 0) {
            throw validationError(
              `Cannot merge "${ref}" into HEAD because the two histories share no commit.`,
              { reason: 'unrelated_histories', ref },
            );
          }
          throw conflict(
            `Cannot fast-forward merge "${ref}" into HEAD because histories have diverged.`,
            { reason: 'not_fast_forward' },
          );
        }
      }
    }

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
      nextToolSuggestions:
        parsed.wouldConflict || repo.bare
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

  assertWorkingTree(repo, 'Merging');

  return await withRepoWriteLock(repo.root, async () => {
    const previousHead = (await getHeadSha(repo.root, ctx)) ?? '';

    /** Throws `hook_rejected` when a `reference-transaction` hook refused the merge's ref update. */
    const assertMergeNotStopped = async (
      res: GitRunResult,
      captures?: readonly RecoveryEntry[],
    ): Promise<void> => {
      const failedHook = failedHookOf(res);
      if (failedHook === undefined) return;
      throw mergeStoppedByHookError(
        { res, failedHook, after: await getRepositoryStatus(repo, ctx), captures, previousHead },
        'call git_merge again with the same input',
      );
    };

    if (mode === 'continue') {
      await requireOperationInProgress(repo.gitDir, 'merge', 'continue');
      await assertConflictsResolved(repo, 'merge', ctx);

      // `git merge --continue` accepts no signing flags and drops the message's comment lines, so run `git commit` directly.
      const { signingWarning } = await runWithSigningFallback({
        kind: 'commit',
        phase: 'continue',
        allowContinueUnsignedRetry: true,
        ctx,
        run: async (signingFlags) => {
          const res = await commitFromMergeMessage(
            repo,
            {
              flags: signingFlags,
              allowNonZeroExit: [1],
              blockingHooks: ['reference-transaction'],
            },
            runner,
            ctx,
          );
          await assertMergeNotStopped(res);
          if (res.exitCode !== 0) {
            /**
             * With MERGE_HEAD set, git commits even an unchanged tree, under
             * MERGE_MSG, so its only other exit 1 is a failed pre-commit or
             * commit-msg hook, which prints just its own output; a signing
             * failure exits 128. The merge stays in progress.
             */
            throw unnamedCommitHookError(res);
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
    const refSha = await requireMergeTarget(repo.root, ref, ctx);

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
      // The `ours` strategy keeps this branch's files as they are.
      incomingTrees: input.strategy === 'ours' && previousHead.length > 0 ? [] : [refSha],
      runner,
      ctx,
    });
    const recovery: RecoveryEntry[] | undefined = capture !== null ? [capture] : undefined;

    const fastForward = input.fastForward ?? 'allow';
    const squash = input.squash ?? false;
    const ffFlag =
      fastForward === 'only' ? '--ff-only' : fastForward === 'never' ? '--no-ff' : '--ff';
    const rawNormalizedMessage =
      input.message !== undefined ? normalizeCommitMessage(input.message) : undefined;
    const normalizedMessage =
      rawNormalizedMessage !== undefined && rawNormalizedMessage.trim().length > 0
        ? rawNormalizedMessage
        : undefined;

    // A caller's message is the whole message: no dropped lines, and no shortlog from `merge.log`.
    const callerMessage = squash ? undefined : normalizedMessage;
    const messageConfig: Record<string, string> =
      callerMessage !== undefined
        ? {
            'merge.log': 'false',
            ...(await readCleanupOverride(repo.root, ['strip'], runner, ctx)),
          }
        : {};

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
            {
              cwd: repo.root,
              isWrite: true,
              allowNonZeroExit: [1, 128],
              blockingHooks: ['reference-transaction'],
              configOverrides: messageConfig,
            },
            ctx,
          );
          await assertMergeNotStopped(res, recovery);

          // Exit 1 is a conflict or a hook, whatever the hook prints.
          if (res.exitCode === 128 && isSigningFailureStderr(res.stderr)) {
            throw signingFailedError('merge', res.stderr);
          }
          return res;
        },
      });

    const { result: mergeRes, signingWarning } =
      callerMessage !== undefined
        ? await withPrivateTempMessageFile(callerMessage, executeMerge)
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
            ? buildStandaloneConflictSuggestions(
                statusAfter.conflicts,
                input.path,
                normalizedMessage,
              )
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
      return {
        result: 'up-to-date',
        ...base,
        ...(normalizedMessage !== undefined
          ? { notice: 'Already up to date, so nothing was merged and message was not used.' }
          : {}),
        nextToolSuggestions: [],
      };
    }

    if (squash) {
      const files = await readMergedFiles(repo.root, ['--staged'], ctx);
      const pathArg = input.path !== undefined ? { path: input.path } : {};
      return {
        result: 'squashed',
        ...base,
        files,
        nextToolSuggestions:
          normalizedMessage !== undefined
            ? [
                {
                  toolName: 'git_commit',
                  reason: 'Commit the squashed changes with the requested message.',
                  args: { ...pathArg, message: normalizedMessage },
                },
              ]
            : [],
      };
    }

    // On an unborn branch there is no previous commit to diff against.
    const readFiles = () =>
      previousHead.length > 0
        ? readMergedFiles(repo.root, ['--end-of-options', previousHead, newHead], ctx)
        : Promise.resolve([]);

    if (newHead === refSha) {
      return {
        result: 'fast-forward',
        ...base,
        files: await readFiles(),
        ...(normalizedMessage !== undefined
          ? { notice: describeUnusedMessage(previousHead.length > 0) }
          : {}),
        nextToolSuggestions: [],
      };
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
