/**
 * @fileoverview `git_pull` domain operation: fetches the configured upstream
 * (or an explicit remote and branch) and integrates it with `ff-only`,
 * `rebase`, or `merge`, capturing at-risk state first, applying the signing
 * policy, and returning conflicts as structured data.
 * @module services/git/operations/remote/pull-remote
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { conflict, validationError } from '@cyanheads/mcp-ts-core/errors';
import { classifyGitStderr, getGitRunner, withRepoWriteLock } from '../../git-runner.js';
import { captureRef, captureWorkingTreeAndPaths } from '../../recovery.js';
import { assertWorkingTree } from '../../repository-layout.js';
import {
  isSigningFailure,
  readCommitSigned,
  readCommitsAllSigned,
  runWithSigningFallback,
  signingFailedError,
} from '../../signing.js';
import type { ConflictEntry, GitRunResult, RecoveryEntry } from '../../types.js';
import { resolveRepository } from '../../working-directory.js';
import { readCleanupOverride } from '../commit-message.js';
import { listCommitsBetween } from '../commit-range.js';
import { failedHookOf, hookRejectedError } from '../hook-failure.js';
import { buildSequencerSuggestions, type NextToolSuggestion } from '../next-tool-suggestions.js';
import { listDiffPaths, listRebasedCommits, listTreePaths } from '../path-listing.js';
import { getHeadSha, requireRefSha } from '../ref-resolution.js';
import { readRemoteConfig } from '../remote-config.js';
import { getRepositoryStatus } from '../repository-status.js';
import {
  mergeStoppedByHookError,
  REBASE_HOOKS,
  rebaseStoppedByHookError,
} from '../sequencer/stopped-by-hook.js';
import { readBranchUpstreamConfig } from './branch-upstream-config.js';
import { assertRemotesContained } from './remote-url-containment.js';

/** Collects repository-relative file paths changed between two commits or in a tree. */
function listIncomingPaths(
  root: string,
  fromSha: string | null,
  toSha: string,
  ctx: Context,
): Promise<string[]> {
  const runner = getGitRunner();
  return fromSha !== null
    ? listDiffPaths(root, { from: fromSha, to: toSha }, runner, ctx)
    : listTreePaths(root, toSha, runner, ctx);
}

/** Integration strategy for `git_pull`. */
export type PullStrategy = 'ff-only' | 'rebase' | 'merge';

/** Outcome kind for `git_pull`. */
export type PullOutcome = 'up-to-date' | 'fast-forward' | 'rebased' | 'merged' | 'conflicts';

/** Input parameters for `pullRemote`. */
export interface PullRemoteInput {
  branch?: string | undefined;
  path?: string | undefined;
  remote?: string | undefined;
  strategy?: PullStrategy | undefined;
}

/** Output payload for `pullRemote`. */
export interface PullRemoteResult {
  commits: number;
  conflicts?: ConflictEntry[];
  files?: string[];
  head: string | null;
  nextToolSuggestions: NextToolSuggestion[];
  previousHead: string | null;
  recovery?: RecoveryEntry[];
  result: PullOutcome;
  signed?: boolean;
  signingWarning?: string;
}

/**
 * Fetches from the configured upstream (or explicit `remote` / `branch`) and
 * integrates incoming commits using `ff-only`, `rebase`, or `merge`. Captures
 * at-risk untracked/ignored files (and old tip before rebase), applies the
 * server signing policy, and returns conflicts as structured data rather than
 * throwing.
 */
export async function pullRemote(input: PullRemoteInput, ctx: Context): Promise<PullRemoteResult> {
  const strategy: PullStrategy = input.strategy ?? 'ff-only';
  const repo = await resolveRepository(ctx, input.path);
  ctx.enrich({ resolvedRepo: { root: repo.root, source: repo.source } });
  assertWorkingTree(repo, 'Pulling');

  return withRepoWriteLock(repo.root, async () => {
    const runner = getGitRunner();
    const [status, remoteConfig] = await Promise.all([
      getRepositoryStatus(repo, ctx, { includeUntracked: false }),
      readRemoteConfig(repo.root, ctx),
    ]);

    if (status.conflicts.length > 0) {
      throw conflict(
        'Cannot pull while the repository has unresolved conflicts. Resolve or abort the current operation first.',
        {
          reason: 'unresolved_conflicts',
          conflicts: status.conflicts,
        },
      );
    }

    // Integrating over an active operation fails in git (or, for a fast-forward, moves HEAD under it).
    if (status.operation !== undefined) {
      throw conflict(
        `Cannot pull while a ${status.operation.kind} is in progress; continue or abort it first.`,
        { reason: 'operation_in_progress', operation: status.operation.kind },
      );
    }

    const upstream =
      status.branch !== null ? await readBranchUpstreamConfig(repo.root, status.branch, ctx) : {};
    const targetRemote = input.remote ?? upstream.remote;
    const targetBranch = input.branch ?? upstream.branch;

    if (targetRemote === undefined || targetBranch === undefined) {
      throw validationError(
        'No upstream branch is configured and remote/branch were not both specified.',
        { reason: 'no_upstream' },
      );
    }

    await assertRemotesContained(repo.root, remoteConfig, [targetRemote], ctx);

    const previousHead = await getHeadSha(repo.root, ctx);
    const trackingRef = `refs/remotes/${targetRemote}/${targetBranch}`;

    ctx.log.info('Fetching before pull integration', {
      root: repo.root,
      remote: targetRemote,
      branch: targetBranch,
      strategy,
    });

    /**
     * `+` force-updates the tracking ref like git's default refspec, so a force-pushed upstream
     * fetches. `--no-prune` because `remote.<name>.prune` outranks the runner's `fetch.prune` pin.
     */
    const fetchRes = await runner.exec(
      [
        'fetch',
        '--no-prune',
        '--no-prune-tags',
        '--end-of-options',
        targetRemote,
        `+refs/heads/${targetBranch}:${trackingRef}`,
      ],
      { cwd: repo.root, isWrite: true, blockingHooks: ['reference-transaction'] },
      ctx,
    );
    const fetchHook = failedHookOf(fetchRes);
    if (fetchHook !== undefined) {
      throw hookRejectedError(fetchRes, fetchHook, {
        command: 'fetch',
        state: `"${targetRemote}/${targetBranch}" was not updated, so nothing was pulled and the current branch is unchanged.`,
        hint: 'Fix what data.hookOutput reports, then call git_pull again with the same input.',
      });
    }

    const remoteTipSha = await requireRefSha(
      repo.root,
      trackingRef,
      ctx,
      `Could not resolve fetched branch "${targetRemote}/${targetBranch}" after fetch.`,
      { reason: 'ref_not_found', remote: targetRemote, branch: targetBranch },
    );

    let ahead = 0;
    let behind = 0;

    if (previousHead !== null) {
      if (previousHead === remoteTipSha) {
        return {
          result: 'up-to-date',
          previousHead,
          head: previousHead,
          commits: 0,
          nextToolSuggestions: [],
        };
      }

      const countsRes = await runner.exec(
        [
          'rev-list',
          '--left-right',
          '--count',
          '--end-of-options',
          `${previousHead}...${remoteTipSha}`,
        ],
        { cwd: repo.root, isWrite: false },
        ctx,
      );
      const parts = countsRes.stdout.trim().split(/\s+/);
      ahead = Number.parseInt(parts[0] ?? '0', 10) || 0;
      behind = Number.parseInt(parts[1] ?? '0', 10) || 0;

      if (behind === 0) {
        return {
          result: 'up-to-date',
          previousHead,
          head: previousHead,
          commits: 0,
          nextToolSuggestions: [],
        };
      }

      if (strategy === 'ff-only' && ahead > 0) {
        throw conflict(
          `Local branch has diverged from ${targetRemote}/${targetBranch} (${ahead} ahead, ${behind} behind); fast-forward pull is not possible.`,
          {
            reason: 'diverged',
            ahead,
            behind,
            remote: targetRemote,
            branch: targetBranch,
          },
        );
      }
    } else {
      const countRes = await runner.exec(
        ['rev-list', '--count', '--end-of-options', remoteTipSha],
        { cwd: repo.root, isWrite: false },
        ctx,
      );
      behind = Number.parseInt(countRes.stdout.trim(), 10) || 0;
    }

    // Capture at-risk untracked/ignored paths (and old tip before rebase) before integrating.
    const recovery: RecoveryEntry[] = [];
    const incomingPaths = await listIncomingPaths(repo.root, previousHead, remoteTipSha, ctx);
    const rebased =
      strategy === 'rebase' && previousHead !== null
        ? await listRebasedCommits(
            repo.root,
            { base: remoteTipSha, tip: previousHead },
            runner,
            ctx,
          )
        : { commits: [], paths: [] };
    const filesCapture = await captureWorkingTreeAndPaths({
      root: repo.root,
      gitDir: repo.gitDir,
      tool: 'git_pull',
      mode: strategy,
      includeTracked: false,
      incomingPaths: [...incomingPaths, ...rebased.paths],
      incomingTrees: [remoteTipSha, ...rebased.commits],
      runner,
      ctx,
    });
    if (filesCapture !== null) recovery.push(filesCapture);

    if (strategy === 'rebase' && previousHead !== null && ahead > 0) {
      const tipCapture = await captureRef({
        root: repo.root,
        hash: previousHead,
        kind: 'tip',
        tool: 'git_pull',
        runner,
        ctx,
      });
      recovery.push(tipCapture);
    }

    /** Throws `hook_rejected` when a hook refused the merge's ref update. */
    const assertMergeNotStopped = async (res: GitRunResult): Promise<void> => {
      const failedHook = failedHookOf(res);
      if (failedHook === undefined) return;
      const after = await getRepositoryStatus(repo, ctx, { includeUntracked: false });
      throw mergeStoppedByHookError(
        { res, failedHook, after, captures: recovery, previousHead },
        'call git_pull again with the same input',
      );
    };

    // Fast-forward path (`ff-only`, unborn repo, or `ahead === 0` with no rewrite needed).
    if (strategy === 'ff-only' || previousHead === null || ahead === 0) {
      const ffRes = await runner.exec(
        ['merge', '--ff-only', '--end-of-options', trackingRef],
        { cwd: repo.root, isWrite: true, blockingHooks: ['reference-transaction'] },
        ctx,
      );
      await assertMergeNotStopped(ffRes);

      return {
        result: 'fast-forward',
        previousHead,
        head: await getHeadSha(repo.root, ctx),
        commits: behind,
        // A fast-forward lands exactly the incoming tree, so its changed files are the incoming paths.
        files: incomingPaths,
        ...(recovery.length > 0 ? { recovery } : {}),
        nextToolSuggestions: [],
      };
    }

    if (strategy === 'merge') {
      const mergeOutcome = await runWithSigningFallback({
        kind: 'commit',
        phase: 'start',
        ctx,
        abortPartial: async () => {
          await runner.exec(
            ['merge', '--abort'],
            { cwd: repo.root, isWrite: true, allowNonZeroExit: [1, 128] },
            ctx,
          );
        },
        run: async (signingFlags) => {
          const res = await runner.exec(
            // `--ff` is git's default; stated because `merge.ff=only` would refuse diverged histories.
            ['merge', '--ff', '--no-edit', ...signingFlags, '--end-of-options', trackingRef],
            {
              cwd: repo.root,
              isWrite: true,
              allowNonZeroExit: [1],
              blockingHooks: ['reference-transaction'],
            },
            ctx,
          );
          await assertMergeNotStopped(res);

          if (res.exitCode !== 0) {
            const conflictStatus = await getRepositoryStatus(repo, ctx, {
              includeUntracked: false,
            });
            if (conflictStatus.conflicts.length > 0) {
              return { conflicted: true as const, conflicts: conflictStatus.conflicts };
            }

            throw classifyGitStderr(res.stderr, { command: 'merge', exitCode: res.exitCode });
          }

          return { conflicted: false as const };
        },
      });

      const newHead = await getHeadSha(repo.root, ctx);

      if (mergeOutcome.result.conflicted) {
        return {
          result: 'conflicts',
          previousHead,
          head: newHead,
          commits: 0,
          conflicts: mergeOutcome.result.conflicts,
          ...(recovery.length > 0 ? { recovery } : {}),
          nextToolSuggestions: buildSequencerSuggestions(
            'merge',
            mergeOutcome.result.conflicts,
            input.path,
          ),
        };
      }

      const [files, signed] = await Promise.all([
        newHead !== null ? listIncomingPaths(repo.root, previousHead, newHead, ctx) : [],
        newHead !== null ? readCommitSigned(repo.root, newHead, runner, ctx) : false,
      ]);

      return {
        result: 'merged',
        previousHead,
        head: newHead,
        commits: behind,
        files,
        signed,
        ...(mergeOutcome.signingWarning !== undefined
          ? { signingWarning: mergeOutcome.signingWarning }
          : {}),
        ...(recovery.length > 0 ? { recovery } : {}),
        nextToolSuggestions: [],
      };
    }

    // strategy === 'rebase' (ahead > 0, behind > 0)
    const configOverrides = await readCleanupOverride(repo.root, ['strip'], runner, ctx);
    const rebaseOutcome = await runWithSigningFallback({
      kind: 'commit',
      phase: 'start',
      ctx,
      abortPartial: async () => {
        await runner.exec(
          ['rebase', '--abort'],
          { cwd: repo.root, isWrite: true, allowNonZeroExit: [1, 128] },
          ctx,
        );
      },
      run: async (signingFlags) => {
        const res = await runner.exec(
          ['rebase', ...signingFlags, '--end-of-options', trackingRef],
          {
            cwd: repo.root,
            isWrite: true,
            allowNonZeroExit: [1],
            blockingHooks: REBASE_HOOKS,
            configOverrides,
          },
          ctx,
        );

        if (res.exitCode !== 0) {
          // Checked before the status probe: a signing failure leaves a rebase stopped without conflicts.
          if (isSigningFailure(res)) throw signingFailedError('rebase', res.stderr);

          const conflictStatus = await getRepositoryStatus(repo, ctx, {
            includeUntracked: false,
          });
          const failedHook = failedHookOf(res);
          if (failedHook !== undefined && conflictStatus.conflicts.length === 0) {
            throw await rebaseStoppedByHookError(
              repo,
              { res, failedHook, after: conflictStatus, captures: recovery, previousHead },
              'call git_pull again with the same input',
            );
          }
          if (conflictStatus.conflicts.length > 0 || conflictStatus.operation?.kind === 'rebase') {
            return { conflicted: true as const, conflicts: conflictStatus.conflicts };
          }

          throw classifyGitStderr(res.stderr, { command: 'rebase', exitCode: res.exitCode });
        }

        return { conflicted: false as const };
      },
    });

    const newHead = await getHeadSha(repo.root, ctx);

    if (rebaseOutcome.result.conflicted) {
      return {
        result: 'conflicts',
        previousHead,
        head: newHead,
        commits: 0,
        conflicts: rebaseOutcome.result.conflicts,
        ...(recovery.length > 0 ? { recovery } : {}),
        nextToolSuggestions: buildSequencerSuggestions(
          'rebase',
          rebaseOutcome.result.conflicts,
          input.path,
        ),
      };
    }

    let signed: boolean | undefined;
    if (newHead !== null) {
      const replayedShas = await listCommitsBetween(repo.root, remoteTipSha, newHead, runner, ctx);
      if (replayedShas.length > 0) {
        signed = await readCommitsAllSigned(repo.root, replayedShas, runner, ctx);
      }
    }

    const files =
      newHead !== null ? await listIncomingPaths(repo.root, previousHead, newHead, ctx) : [];

    return {
      result: 'rebased',
      previousHead,
      head: newHead,
      commits: behind,
      files,
      ...(signed !== undefined ? { signed } : {}),
      ...(rebaseOutcome.signingWarning !== undefined
        ? { signingWarning: rebaseOutcome.signingWarning }
        : {}),
      ...(recovery.length > 0 ? { recovery } : {}),
      nextToolSuggestions: [],
    };
  });
}
