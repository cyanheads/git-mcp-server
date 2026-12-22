/**
 * @fileoverview In-progress operation checks and abort shared by `git_merge`,
 * `git_rebase`, `git_cherry_pick`, and `git_revert`: refuse to start over an
 * active operation, require the operation a continue / skip / abort targets,
 * refuse to start or continue over unresolved conflicts, capture before an abort or
 * skip discards work, recognize and answer a replay that stopped empty, and
 * answer conflicts git records with no operation to continue.
 * @module services/git/operations/sequencer/operation-state
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { conflict, validationError } from '@cyanheads/mcp-ts-core/errors';
import type { GitRunner } from '../../git-runner.js';
import { detectInProgressOperation } from '../../parsers/status.js';
import { captureWorkingTreeAndPaths } from '../../recovery.js';
import type {
  ConflictEntry,
  GitStatusResult,
  InProgressOperation,
  InProgressOperationKind,
  RecoveryEntry,
  ResolvedRepo,
} from '../../types.js';
import { failedHookOf, hookRejectedError } from '../hook-failure.js';
import { type NextToolSuggestion, toSuggestedPath } from '../next-tool-suggestions.js';
import { listDiffPaths } from '../path-listing.js';
import { getHeadSha } from '../ref-resolution.js';
import { getRepositoryStatus } from '../repository-status.js';

/** Throws `operation_in_progress` when any sequencer operation is active. */
export async function assertNoOperationInProgress(
  gitDir: string,
  starting: InProgressOperationKind,
): Promise<void> {
  const active = await detectInProgressOperation(gitDir);
  if (active !== undefined) {
    throw conflict(`Cannot start a ${starting} while a ${active.kind} is already in progress.`, {
      reason: 'operation_in_progress',
      operation: active.kind,
    });
  }
}

/** Returns the active `kind` operation, or throws `no_operation_in_progress`. */
export async function requireOperationInProgress(
  gitDir: string,
  kind: InProgressOperationKind,
  action: 'continue' | 'skip' | 'abort',
): Promise<InProgressOperation> {
  const active = await detectInProgressOperation(gitDir);
  if (active?.kind !== kind) {
    throw validationError(`No ${kind} is currently in progress to ${action}.`, {
      reason: 'no_operation_in_progress',
    });
  }
  return active;
}

/**
 * Throws `unresolved_conflicts` (with `data.paths`) while conflicted files
 * remain; otherwise returns the status it read. On `start`, it refuses
 * conflicts an earlier operation left with nothing in progress (a conflicted
 * stash pop, squash merge, or single `noCommit` cherry-pick): git refuses to
 * start over them, and a multi-commit cherry-pick or revert leaves its
 * sequencer behind when it does.
 */
export async function assertConflictsResolved(
  repo: ResolvedRepo,
  kind: InProgressOperationKind,
  ctx: Context,
  action: 'start' | 'continue' = 'continue',
): Promise<GitStatusResult> {
  const status = await getRepositoryStatus(repo, ctx);
  if (status.conflicts.length > 0) {
    throw conflict(
      action === 'start'
        ? `Cannot start a ${kind} while the index has unresolved conflicts from an earlier operation; resolve and stage them first.`
        : `Resolve and stage all conflicted files before continuing the ${kind}.`,
      { reason: 'unresolved_conflicts', paths: status.conflicts.map((c) => c.path) },
    );
  }
  return status;
}

/**
 * Captures what an abort or skip discards before it runs: tracked working-tree
 * changes, conflict resolutions included, plus untracked and ignored files at
 * every path where the index differs from `previousHead` or from `incomingHead`
 * (another commit the discard resets to, such as the pre-rebase tip; `null`
 * adds none). Both sides of a rename are probed: a file recreated at a path
 * the index records as renamed away is untracked, and the reset writes over it
 * when it is ignored. A rebase discards with a hard reset, which also rewrites
 * tracked paths replaced on disk, so those are probed too; the other kinds
 * leave them alone. Throws `nested_repository` or `capture_failed`.
 */
export async function captureBeforeDiscard(
  repo: ResolvedRepo,
  discard: {
    incomingHead: string | null;
    mode: 'abort' | 'skip';
    previousHead: string;
    tool: string;
  },
  runner: GitRunner,
  ctx: Context,
): Promise<RecoveryEntry[]> {
  const resetTargets =
    discard.incomingHead !== null
      ? [discard.previousHead, discard.incomingHead]
      : [discard.previousHead];
  const incomingPaths = (
    await Promise.all([
      ...resetTargets.map((treeish) =>
        listDiffPaths(repo.root, { cached: true, treeish }, runner, ctx),
      ),
      ...(discard.tool === 'git_rebase'
        ? [listDiffPaths(repo.root, { cached: false }, runner, ctx)]
        : []),
    ])
  ).flat();
  const capture = await captureWorkingTreeAndPaths({
    root: repo.root,
    gitDir: repo.gitDir,
    tool: discard.tool,
    mode: discard.mode,
    includeTracked: true,
    incomingPaths,
    incomingTrees: resetTargets,
    runner,
    ctx,
  });
  return capture !== null ? [capture] : [];
}

/**
 * Aborts the active `kind` operation (`git <kind> --abort`) after
 * `captureBeforeDiscard`. Throws `no_operation_in_progress` when nothing is
 * active, and `nested_repository` or `capture_failed` with nothing aborted.
 */
export async function abortOperationInProgress(
  repo: ResolvedRepo,
  operation: {
    incomingHead: string | null;
    kind: InProgressOperationKind;
    previousHead: string;
    tool: string;
  },
  runner: GitRunner,
  ctx: Context,
): Promise<{ head: string; recovery: RecoveryEntry[] }> {
  await requireOperationInProgress(repo.gitDir, operation.kind, 'abort');
  const recovery = await captureBeforeDiscard(repo, { ...operation, mode: 'abort' }, runner, ctx);
  const res = await runner.exec(
    [operation.kind, '--abort'],
    { cwd: repo.root, isWrite: true, blockingHooks: ['reference-transaction'] },
    ctx,
  );
  const failedHook = failedHookOf(res);
  if (failedHook !== undefined) {
    const inProgress = (await detectInProgressOperation(repo.gitDir))?.kind === operation.kind;
    throw hookRejectedError(res, failedHook, {
      captures: recovery,
      command: `${operation.kind} --abort`,
      state: inProgress
        ? `The ${operation.kind} is still in progress, though its files may already be reset.`
        : `The ${operation.kind} is no longer in progress, but HEAD or its files may not be back where it started.`,
      hint: inProgress
        ? `Fix what data.hookOutput reports, then call ${operation.tool} { mode: 'abort' } again.`
        : "Fix what data.hookOutput reports, then check git_status and call git_reset { mode: 'merge' } if changes are left staged.",
    });
  }
  return { head: (await getHeadSha(repo.root, ctx)) ?? '', recovery };
}

/** Detects git's "now empty" stop: a replayed commit whose change is already present. */
export function isEmptyReplayOutput(stdout: string, stderr: string): boolean {
  const lower = `${stdout}\n${stderr}`.toLowerCase();
  return lower.includes('is now empty') || lower.includes('nothing to commit');
}

/** Suggests inspecting the conflicted files, then staging them once resolved. */
export function buildResolveSuggestions(
  conflicts: readonly ConflictEntry[],
  repoPath: string | undefined,
): NextToolSuggestion[] {
  const pathArg = repoPath !== undefined ? { path: repoPath } : {};
  const paths = conflicts.map((c) => toSuggestedPath(c.path));
  return [
    {
      toolName: 'git_diff',
      reason: 'Inspect conflict markers in the conflicted files.',
      args: { ...pathArg, paths },
    },
    {
      toolName: 'git_add',
      reason: 'Stage the conflicted files once markers are resolved.',
      args: { ...pathArg, paths },
    },
  ];
}

/**
 * Suggests the moves for conflicts git leaves with no operation to continue or
 * abort (a squash merge writes no `MERGE_HEAD`): inspect and stage the files,
 * commit the result, or back out with `git_reset`, which captures them first.
 */
export function buildStandaloneConflictSuggestions(
  conflicts: readonly ConflictEntry[],
  repoPath: string | undefined,
  message?: string,
): NextToolSuggestion[] {
  const pathArg = repoPath !== undefined ? { path: repoPath } : {};
  const commitArgs = message !== undefined ? { ...pathArg, message } : pathArg;
  return [
    ...buildResolveSuggestions(conflicts, repoPath),
    {
      toolName: 'git_commit',
      reason: 'Commit the result once every conflicted file is resolved and staged.',
      args: commitArgs,
    },
    {
      toolName: 'git_reset',
      reason: 'Back out the conflicted changes instead; git_reset captures them first.',
      args: { ...pathArg, mode: 'merge' },
    },
  ];
}

/** Suggests skipping the commit that stopped empty, or aborting the operation. */
export function buildEmptyStopSuggestions(
  tool: string,
  kind: InProgressOperationKind,
  repoPath: string | undefined,
): NextToolSuggestion[] {
  const pathArg = repoPath !== undefined ? { path: repoPath } : {};
  return [
    {
      toolName: tool,
      reason: `Skip the empty ${kind} commit and move on.`,
      args: { ...pathArg, mode: 'skip' },
    },
    {
      toolName: tool,
      reason: `Abort the in-progress ${kind} instead.`,
      args: { ...pathArg, mode: 'abort' },
    },
  ];
}
