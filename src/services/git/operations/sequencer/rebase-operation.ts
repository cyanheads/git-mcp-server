/**
 * @fileoverview `git_rebase` domain operation: start (standard, autosquash, or
 * a declarative interactive `plan` run through `GIT_SEQUENCE_EDITOR`),
 * continue, skip, or abort. Conflicts are returned as
 * structured results with pre-filled `nextToolSuggestions`, never thrown as
 * errors.
 * @module services/git/operations/sequencer/rebase-operation
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { conflict, validationError } from '@cyanheads/mcp-ts-core/errors';
import {
  classifyGitStderr,
  type GitRunner,
  getGitRunner,
  withRepoWriteLock,
} from '../../git-runner.js';
import { detectInProgressOperation, readGitDirMarker } from '../../parsers/status.js';
import { captureRef, captureWorkingTreeAndPaths } from '../../recovery.js';
import { assertWorkingTree } from '../../repository-layout.js';
import {
  isSigningFailure,
  readCommitsAllSigned,
  runWithSigningFallback,
  signingFailedError,
} from '../../signing.js';
import type {
  ConflictEntry,
  GitRunResult,
  GitStatusResult,
  RecoveryEntry,
  ResolvedRepo,
} from '../../types.js';
import { listCommitsBetween } from '../commit-range.js';
import { failedHookOf } from '../hook-failure.js';
import { assertMultiModeFields } from '../multi-mode-fields.js';
import { buildSequencerSuggestions, type NextToolSuggestion } from '../next-tool-suggestions.js';
import { listDiffPaths, listRebasedCommits } from '../path-listing.js';
import { getHeadSha, requireRefSha, resolveRefSha } from '../ref-resolution.js';
import { getRepositoryStatus } from '../repository-status.js';
import {
  abortOperationInProgress,
  assertConflictsResolved,
  assertNoOperationInProgress,
  buildEmptyStopSuggestions,
  captureBeforeDiscard,
  isEmptyReplayOutput,
  requireOperationInProgress,
} from './operation-state.js';
import {
  commitStoppedPick,
  isStoppedPickCommitted,
  readPendingRebaseEncoding,
} from './pending-commit.js';
import {
  cleanupRebaseTempDir,
  dropStoppedCommitAmend,
  materializeRebasePlan,
  type RebasePlanAction,
  readPlanCleanup,
  readRemainingPicksCleanup,
  requeueStoppedAmend,
} from './rebase-plan.js';
import { type HookStop, REBASE_HOOKS, rebaseStoppedByHookError } from './stopped-by-hook.js';

export type RebaseMode = 'start' | 'continue' | 'skip' | 'abort';

export interface RebasePlanEntry {
  action: RebasePlanAction;
  commit: string;
  message?: string;
}

export interface RebaseOperationInput {
  autosquash?: boolean;
  mode?: RebaseMode;
  onto?: string;
  path?: string;
  plan?: RebasePlanEntry[];
  rebaseMerges?: boolean;
  upstream?: string;
}

export interface RebaseOperationResult {
  conflicts?: ConflictEntry[];
  head: string;
  nextToolSuggestions: NextToolSuggestion[];
  previousHead: string;
  recovery?: RecoveryEntry[];
  result: 'rebased' | 'up-to-date' | 'conflicts' | 'empty' | 'continued' | 'skipped' | 'aborted';
  rewritten: number;
  signed?: boolean;
  signingWarning?: string;
  step?: { current: number; total: number };
}

type RebaseStop = Pick<
  RebaseOperationResult,
  'conflicts' | 'nextToolSuggestions' | 'result' | 'step'
>;

/**
 * Reports a rebase that stopped mid-way: on conflicts, or (interactive
 * rebases only) on a replayed commit that became empty. Returns `undefined`
 * when the rebase is no longer in progress or stopped for another reason.
 */
function describeStop(
  status: GitStatusResult,
  res: GitRunResult,
  repoPath: string | undefined,
): RebaseStop | undefined {
  const op = status.operation;
  if (op?.kind !== 'rebase') return undefined;
  const step =
    op.step !== undefined && op.total !== undefined
      ? { step: { current: op.step, total: op.total } }
      : {};
  if (status.conflicts.length > 0) {
    return {
      result: 'conflicts',
      ...step,
      conflicts: status.conflicts,
      nextToolSuggestions: buildSequencerSuggestions('rebase', status.conflicts, repoPath),
    };
  }
  if (res.exitCode !== 0 && isEmptyReplayOutput(res.stdout, res.stderr)) {
    return {
      result: 'empty',
      ...step,
      nextToolSuggestions: buildEmptyStopSuggestions('git_rebase', 'rebase', repoPath),
    };
  }
  return undefined;
}

/**
 * Settles the git step that ran a rebase. Returns the stop on conflicts or an
 * empty commit, and `undefined` once the rebase finished. Throws
 * `hook_rejected` when a hook stopped it, and git's classified error for any
 * other failure. The plan's temporary directory stays while the rebase is in
 * progress, for the `exec` lines it has left.
 */
async function settleRebaseStep(
  repo: ResolvedRepo,
  step: Omit<HookStop, 'failedHook'>,
  startAgain: string,
  repoPath: string | undefined,
): Promise<RebaseStop | undefined> {
  const { res, after } = step;
  const failedHook = failedHookOf(res);
  if (failedHook !== undefined && after.conflicts.length === 0) {
    if (after.operation?.kind !== 'rebase') await cleanupRebaseTempDir(repo.gitDir);
    throw await rebaseStoppedByHookError(repo, { ...step, failedHook }, startAgain);
  }

  const stop = describeStop(after, res, repoPath);
  if (stop !== undefined) return stop;

  if (res.exitCode !== 0) {
    if (after.operation?.kind !== 'rebase') await cleanupRebaseTempDir(repo.gitDir);
    // A start or continue that cannot sign has thrown already; a skip gets here.
    if (isSigningFailure(res)) throw signingFailedError('rebase', res.stderr);
    throw classifyGitStderr(res.stderr || res.stdout, {
      command: 'rebase',
      exitCode: res.exitCode,
    });
  }

  await cleanupRebaseTempDir(repo.gitDir);
  return undefined;
}

/** Counts the commits a rebase put on `base`, and says whether every one of them is signed. */
async function readReplayed(
  root: string,
  base: string | undefined,
  head: string,
  runner: GitRunner,
  ctx: Context,
): Promise<{ rewritten: number; signed?: boolean }> {
  const replayed =
    base !== undefined && head.length > 0
      ? await listCommitsBetween(root, base, head, runner, ctx)
      : [];
  if (replayed.length === 0) return { rewritten: 0 };
  return {
    rewritten: replayed.length,
    signed: await readCommitsAllSigned(root, replayed, runner, ctx),
  };
}

/** Performs rebase start (standard, autosquash, or declarative plan), continue, skip, or abort (`git_rebase`). */
export async function rebaseOperation(
  repo: ResolvedRepo,
  input: RebaseOperationInput,
  ctx: Context,
): Promise<RebaseOperationResult> {
  const mode: RebaseMode = input.mode ?? 'start';
  const rawRecord = input as unknown as Record<string, unknown>;

  if (mode === 'start') {
    assertMultiModeFields(
      'start',
      rawRecord,
      ['upstream'],
      ['path', 'mode', 'upstream', 'onto', 'plan', 'autosquash', 'rebaseMerges'],
    );
  } else {
    assertMultiModeFields(mode, rawRecord, [], ['path', 'mode']);
  }

  assertWorkingTree(repo, 'Rebasing');

  const runner = getGitRunner();

  return await withRepoWriteLock(repo.root, async () => {
    const previousHead = (await getHeadSha(repo.root, ctx)) ?? '';

    if (mode === 'abort') {
      // `git rebase --abort` resets to the pre-rebase tip.
      const origHead =
        (await readGitDirMarker(repo.gitDir, 'rebase-merge/orig-head')) ??
        (await readGitDirMarker(repo.gitDir, 'rebase-apply/orig-head'));
      const aborted = await abortOperationInProgress(
        repo,
        { kind: 'rebase', tool: 'git_rebase', previousHead, incomingHead: origHead },
        runner,
        ctx,
      );
      await cleanupRebaseTempDir(repo.gitDir);
      return { result: 'aborted', previousHead, rewritten: 0, ...aborted, nextToolSuggestions: [] };
    }

    if (mode === 'continue' || mode === 'skip') {
      const opBefore = await requireOperationInProgress(repo.gitDir, 'rebase', mode);
      let recovery: RecoveryEntry[] | undefined;
      let hasStagedPick = false;
      if (mode === 'continue') {
        const { staged, unstaged } = await assertConflictsResolved(repo, 'rebase', ctx);
        // git refuses to continue over unstaged changes, so nothing is committed ahead of that.
        hasStagedPick = staged.length > 0 && unstaged.length === 0;
        // With nothing to commit, `--continue` drops the stopped commit as `--skip` does, unless an interrupted continue committed it.
        if (
          staged.length === 0 &&
          unstaged.length === 0 &&
          !(await isStoppedPickCommitted(repo, ctx))
        ) {
          await dropStoppedCommitAmend(repo.gitDir);
        }
      } else {
        // `--skip` resets the stopped commit away, conflict resolutions included.
        recovery = await captureBeforeDiscard(
          repo,
          { mode: 'skip', tool: 'git_rebase', previousHead, incomingHead: null },
          runner,
          ctx,
        );
        await dropStoppedCommitAmend(repo.gitDir);
      }
      await requeueStoppedAmend(repo, runner, ctx);

      const runStep = async (): Promise<GitRunResult> => {
        const committed = hasStagedPick
          ? await commitStoppedPick(repo, previousHead, runner, ctx)
          : undefined;
        if (committed !== undefined && committed.exitCode !== 0) return committed;
        const [cleanup, encoding] = await Promise.all([
          readRemainingPicksCleanup(repo, hasStagedPick && committed === undefined, runner, ctx),
          readPendingRebaseEncoding(repo, runner, ctx),
        ]);
        return await runner.exec(
          ['rebase', mode === 'continue' ? '--continue' : '--skip'],
          {
            cwd: repo.root,
            isWrite: true,
            allowNonZeroExit: [1, 128],
            blockingHooks: REBASE_HOOKS,
            configOverrides: { ...cleanup, ...encoding },
          },
          ctx,
        );
      };

      const stepRes =
        mode === 'continue'
          ? (
              await runWithSigningFallback({
                kind: 'commit',
                phase: 'continue',
                ctx,
                run: async () => {
                  const res = await runStep();
                  if (isSigningFailure(res)) {
                    throw signingFailedError('rebase --continue', res.stderr);
                  }
                  return res;
                },
              })
            ).result
          : await runStep();

      const statusAfter = await getRepositoryStatus(repo, ctx);
      const newHead = statusAfter.head ?? '';
      const recoveryField = recovery !== undefined ? { recovery } : {};
      const stop = await settleRebaseStep(
        repo,
        { res: stepRes, after: statusAfter, captures: recovery, previousHead },
        'start the rebase again with git_rebase',
        input.path,
      );
      if (stop !== undefined) {
        return { ...stop, head: newHead, previousHead, rewritten: 0, ...recoveryField };
      }

      return {
        result: mode === 'continue' ? 'continued' : 'skipped',
        head: newHead,
        previousHead,
        ...(await readReplayed(repo.root, opBefore.onto, newHead, runner, ctx)),
        ...recoveryField,
        nextToolSuggestions: [],
      };
    }

    // mode === 'start'
    await assertNoOperationInProgress(repo.gitDir, 'rebase');

    // The schema guarantees a non-empty plan and turns a blank message into undefined.
    const planProblems: string[] = [];
    if (input.plan !== undefined) {
      if (input.autosquash) {
        planProblems.push('plan cannot be combined with autosquash.');
      }
      if (input.rebaseMerges) {
        planProblems.push('plan cannot be combined with rebaseMerges.');
      }
      const firstKept = input.plan.find((e) => e.action !== 'drop');
      if (firstKept?.action === 'squash' || firstKept?.action === 'fixup') {
        planProblems.push('The first plan entry that is not a drop cannot be squash or fixup.');
      }
      for (const [i, entry] of input.plan.entries()) {
        if (entry.action === 'reword' && entry.message === undefined) {
          planProblems.push(
            `Plan entry ${i} (${entry.commit}): reword requires a non-empty message.`,
          );
        }
        if (entry.message !== undefined && entry.action !== 'reword' && entry.action !== 'squash') {
          planProblems.push(
            `Plan entry ${i} (${entry.commit}): message is only allowed for reword or squash.`,
          );
        }
      }
    }

    if (planProblems.length > 0) {
      throw validationError(`Invalid rebase plan: ${planProblems.join(' ')}`, {
        reason: 'invalid_plan',
        problems: planProblems,
      });
    }

    // Ahead of the clean-tree and ref checks: their recoveries can't help a branch with no commits.
    if (previousHead.length === 0) {
      throw validationError('Cannot rebase a branch with no commits yet.', {
        reason: 'no_commits',
      });
    }

    const statusBefore = await assertConflictsResolved(repo, 'rebase', ctx, 'start');
    if (statusBefore.staged.length > 0 || statusBefore.unstaged.length > 0) {
      throw conflict(
        'Working tree or index has uncommitted changes; commit or stash them before rebasing.',
        {
          reason: 'local_changes_conflict',
        },
      );
    }

    const upstream = input.upstream ?? '';
    const upstreamSha = await requireRefSha(
      repo.root,
      `${upstream}^{commit}`,
      ctx,
      `Upstream ref "${upstream}" could not be resolved.`,
      { reason: 'ref_not_found', ref: upstream },
    );

    const ontoSha =
      input.onto !== undefined
        ? await requireRefSha(
            repo.root,
            `${input.onto}^{commit}`,
            ctx,
            `Onto ref "${input.onto}" could not be resolved.`,
            { reason: 'ref_not_found', ref: input.onto },
          )
        : undefined;

    let resolvedPlan:
      | Array<{ action: RebasePlanAction; message?: string; sha: string }>
      | undefined;
    if (input.plan !== undefined) {
      const expectedRes = await runner.exec(
        [
          'rev-list',
          '--reverse',
          '--topo-order',
          '--no-merges',
          '--cherry-pick',
          '--right-only',
          '--end-of-options',
          `${upstreamSha}...${previousHead}`,
        ],
        { cwd: repo.root },
        ctx,
      );
      const expected = expectedRes.stdout
        .trim()
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      const expectedSet = new Set(expected);

      const seenInPlan = new Set<string>();
      const duplicateProblems: string[] = [];
      const unknown: string[] = [];
      resolvedPlan = [];

      for (const entry of input.plan) {
        const sha = await resolveRefSha(repo.root, `${entry.commit}^{commit}`, ctx);
        if (sha === null) {
          unknown.push(entry.commit);
          continue;
        }
        if (seenInPlan.has(sha)) {
          duplicateProblems.push(`Commit ${sha} appears more than once in plan.`);
        }
        seenInPlan.add(sha);
        if (!expectedSet.has(sha)) {
          unknown.push(sha);
        }
        resolvedPlan.push({
          action: entry.action,
          sha,
          ...(entry.message !== undefined ? { message: entry.message } : {}),
        });
      }

      if (duplicateProblems.length > 0) {
        throw validationError(`Invalid rebase plan: ${duplicateProblems.join(' ')}`, {
          reason: 'invalid_plan',
          problems: duplicateProblems,
        });
      }

      const missing = expected.filter((sha) => !seenInPlan.has(sha));
      if (missing.length > 0 || unknown.length > 0) {
        throw validationError('Rebase plan commits do not match the expected replay set.', {
          reason: 'plan_mismatch',
          expected,
          missing,
          unknown,
        });
      }
    }

    // Capture at-risk untracked/ignored paths, which refuses a nested repository, before pinning the old tip.
    const targetBaseSha = ontoSha ?? upstreamSha;
    const [basePaths, rebased] = await Promise.all([
      listDiffPaths(repo.root, { from: previousHead, to: targetBaseSha }, runner, ctx),
      listRebasedCommits(repo.root, { base: upstreamSha, tip: previousHead }, runner, ctx),
    ]);
    const filesCapture = await captureWorkingTreeAndPaths({
      root: repo.root,
      gitDir: repo.gitDir,
      tool: 'git_rebase',
      mode: 'start',
      includeTracked: false,
      incomingPaths: [...basePaths, ...rebased.paths],
      incomingTrees: [targetBaseSha, ...rebased.commits],
      runner,
      ctx,
    });
    const tipCapture = await captureRef({
      root: repo.root,
      tool: 'git_rebase',
      kind: 'tip',
      hash: previousHead,
      runner,
      ctx,
    });
    const recovery: RecoveryEntry[] =
      filesCapture !== null ? [tipCapture, filesCapture] : [tipCapture];

    const abortPartialRebase = async (): Promise<void> => {
      const partialOp = await detectInProgressOperation(repo.gitDir);
      if (partialOp?.kind === 'rebase') {
        await runner.exec(
          ['rebase', '--abort'],
          { cwd: repo.root, isWrite: true, allowNonZeroExit: [1, 128] },
          ctx,
        );
      }
      await cleanupRebaseTempDir(repo.gitDir);
    };

    // An autosquash can open the editor on git's `squash` template, which only its own cleanup removes.
    const configOverrides = input.autosquash
      ? {}
      : await readPlanCleanup(
          repo.root,
          resolvedPlan?.some((entry) => entry.action === 'squash') ?? false,
          runner,
          ctx,
        );

    let rebaseRes: GitRunResult;
    let signingWarning: string | undefined;
    let statusAfter: GitStatusResult;
    try {
      const outcome = await runWithSigningFallback({
        kind: 'commit',
        phase: 'start',
        abortPartial: abortPartialRebase,
        ctx,
        run: async (signingFlags) => {
          const args: string[] = ['rebase'];
          let extraEnv: Record<string, string | undefined> | undefined;

          if (resolvedPlan !== undefined) {
            const { editorCommand, todoPath } = await materializeRebasePlan(
              repo,
              resolvedPlan,
              signingFlags,
              runner,
              ctx,
            );
            args.push('-i');
            extraEnv = {
              GIT_SEQUENCE_EDITOR: editorCommand,
              GIT_MCP_TODO_SRC: todoPath,
              GIT_EDITOR: 'true',
            };
          } else if (input.autosquash) {
            args.push('-i', '--autosquash');
            extraEnv = {
              GIT_SEQUENCE_EDITOR: 'true',
              GIT_EDITOR: 'true',
            };
          }

          if (input.rebaseMerges) args.push('--rebase-merges');
          if (input.onto !== undefined) args.push('--onto', input.onto);
          args.push(...signingFlags);
          args.push('--end-of-options', upstream);

          const res = await runner.exec(
            args,
            {
              cwd: repo.root,
              isWrite: true,
              allowNonZeroExit: [1, 128],
              blockingHooks: REBASE_HOOKS,
              configOverrides,
              ...(extraEnv !== undefined ? { env: extraEnv } : {}),
            },
            ctx,
          );

          if (isSigningFailure(res)) {
            throw signingFailedError('rebase', res.stderr);
          }

          return res;
        },
      });

      rebaseRes = outcome.result;
      signingWarning = outcome.signingWarning;
      statusAfter = await getRepositoryStatus(repo, ctx);
    } catch (err) {
      await cleanupRebaseTempDir(repo.gitDir);
      throw err;
    }

    const newHead = statusAfter.head ?? '';
    const stop = await settleRebaseStep(
      repo,
      { res: rebaseRes, after: statusAfter, captures: recovery, previousHead },
      'call git_rebase again with the same input',
      input.path,
    );
    if (stop !== undefined) {
      return { ...stop, head: newHead, previousHead, rewritten: 0, recovery };
    }

    const combinedLower = `${rebaseRes.stdout}\n${rebaseRes.stderr}`.toLowerCase();
    if (newHead === previousHead && combinedLower.includes('is up to date')) {
      return {
        result: 'up-to-date',
        head: newHead,
        previousHead,
        rewritten: 0,
        recovery,
        nextToolSuggestions: [],
      };
    }

    return {
      result: 'rebased',
      head: newHead,
      previousHead,
      ...(await readReplayed(repo.root, targetBaseSha, newHead, runner, ctx)),
      ...(signingWarning !== undefined ? { signingWarning } : {}),
      recovery,
      nextToolSuggestions: [],
    };
  });
}
