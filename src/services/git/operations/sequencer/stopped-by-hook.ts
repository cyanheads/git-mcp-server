/**
 * @fileoverview `hook_rejected` for a merge, rebase, cherry-pick, or revert a
 * hook stopped. The state git left decides what the caller can do next: git
 * can continue from some stops, and from others only a fresh start works.
 * @module services/git/operations/sequencer/stopped-by-hook
 */

import type { McpError } from '@cyanheads/mcp-ts-core/errors';
import { readGitDirMarker } from '../../parsers/status.js';
import type {
  FailedHook,
  GitHookName,
  GitRunResult,
  GitStatusResult,
  RecoveryEntry,
  ResolvedRepo,
} from '../../types.js';
import { hookRejectedError } from '../hook-failure.js';

/** A failed git step, the hook that failed it, and the status read afterwards. */
export interface HookStop {
  after: GitStatusResult;
  captures?: readonly RecoveryEntry[] | undefined;
  failedHook: FailedHook;
  previousHead: string | null;
  res: GitRunResult;
}

/** The hooks `git commit` stops on, plus the one that can refuse any ref update. */
export const COMMIT_HOOKS = [
  'pre-commit',
  'prepare-commit-msg',
  'commit-msg',
  'reference-transaction',
] as const satisfies readonly GitHookName[];

/** The hooks a rebase stops on; the applypatch pair runs with `rebase.backend=apply`. git ignores what the others return. */
export const REBASE_HOOKS = [
  ...COMMIT_HOOKS,
  'pre-rebase',
  'applypatch-msg',
  'pre-applypatch',
] as const satisfies readonly GitHookName[];

/** Hooks that fail with the step's changes staged and its message kept, ready to commit again. */
const MESSAGE_HOOKS: ReadonlySet<GitHookName> = new Set([
  'pre-commit',
  'prepare-commit-msg',
  'commit-msg',
]);

/** Todo commands whose failed commit `git rebase --continue` makes again from the index, and the commit they name. */
const RESUMABLE_COMMAND_RE = /^(?:pick|reword|edit|fixup|squash|[prefs]) (?:-[cC] )?([0-9a-f]+)/;

/** Builds the error for a rebase a hook stopped, started by `git_rebase` or `git_pull`. */
export async function rebaseStoppedByHookError(
  repo: ResolvedRepo,
  { after, captures, failedHook, previousHead, res }: HookStop,
  startAgain: string,
): Promise<McpError> {
  const common = { command: 'rebase', captures };
  if (after.operation?.kind !== 'rebase') {
    const untouched = after.head === previousHead && after.staged.length === 0;
    return hookRejectedError(res, failedHook, {
      ...common,
      captures: untouched ? undefined : captures,
      state: untouched
        ? 'The rebase did not start, and the branch and files are unchanged.'
        : `No rebase is in progress, and HEAD is at ${after.head}.`,
      hint: `Fix what data.hookOutput reports, then ${startAgain}.`,
    });
  }

  const { step, total } = after.operation;
  const [done, stoppedSha] = await Promise.all([
    readGitDirMarker(repo.gitDir, 'rebase-merge/done'),
    readGitDirMarker(repo.gitDir, 'rebase-merge/stopped-sha'),
  ]);
  const lastCommand = done?.split('\n').at(-1) ?? '';
  // git 2.54 gives up on a pick or fixup without recording it, and its `--continue` then refuses the staged changes.
  const resumable =
    MESSAGE_HOOKS.has(failedHook.name) &&
    stoppedSha !== null &&
    RESUMABLE_COMMAND_RE.exec(lastCommand)?.[1]?.startsWith(stoppedSha) === true;
  const at = step !== undefined && total !== undefined ? ` at step ${step} of ${total}` : '';
  return hookRejectedError(res, failedHook, {
    ...common,
    state: resumable
      ? `The rebase stopped${at} and is still in progress, with the changes of the stopped commit staged.`
      : `The rebase stopped${at} and is still in progress, and git cannot redo the step the hook stopped.`,
    hint: resumable
      ? "Fix what data.hookOutput reports, then call git_rebase { mode: 'continue' }, or back out with git_rebase { mode: 'abort' }."
      : `Fix what data.hookOutput reports, call git_rebase { mode: 'abort' }, then ${startAgain}.`,
  });
}

/** Builds the error for a cherry-pick or revert a hook stopped. */
export async function replayStoppedByHookError(
  repo: ResolvedRepo,
  kind: 'cherry-pick' | 'revert',
  { after, captures, failedHook, res }: HookStop,
  created: ReadonlyArray<{ hash: string; source: string }>,
): Promise<McpError> {
  const tool = kind === 'cherry-pick' ? 'git_cherry_pick' : 'git_revert';
  const markerFile = kind === 'cherry-pick' ? 'CHERRY_PICK_HEAD' : 'REVERT_HEAD';
  const inProgress = after.operation?.kind === kind;
  const canContinue = inProgress && (await readGitDirMarker(repo.gitDir, markerFile)) !== null;
  const isStaged = after.staged.length > 0;

  const applied =
    created.length > 0
      ? ` ${created.length} ${created.length === 1 ? 'commit was' : 'commits were'} created before it stopped (data.created).`
      : '';
  const state = inProgress
    ? `The ${kind} is still in progress${isStaged ? ', with the changes of the stopped commit staged' : ''}.`
    : `No ${kind} is in progress${isStaged ? ', but the changes of the stopped commit are staged' : ''}.`;
  const startAgain = `call ${tool} again with ${created.length > 0 ? 'the commits it did not get to' : 'the same input'}`;
  return hookRejectedError(res, failedHook, {
    command: kind,
    captures,
    ...(created.length > 0 ? { data: { created } } : {}),
    state: `${state}${applied}`,
    hint: canContinue
      ? `Fix what data.hookOutput reports, then call ${tool} { mode: '${isStaged ? 'continue' : 'skip'}' }, or back out with ${tool} { mode: 'abort' }.`
      : inProgress
        ? `Fix what data.hookOutput reports, call ${tool} { mode: 'abort' }, which also drops the commits it created, then call ${tool} again with the same input.`
        : isStaged
          ? `Fix what data.hookOutput reports, call git_reset { mode: 'merge' } to unstage the stopped commit's changes, then ${startAgain}.`
          : `Fix what data.hookOutput reports, then ${startAgain}.`,
  });
}

/** Builds the error for a merge whose ref update a `reference-transaction` hook refused. */
export function mergeStoppedByHookError(
  { after, captures, failedHook, res }: HookStop,
  startAgain: string,
): McpError {
  if (after.operation?.kind === 'merge') {
    return hookRejectedError(res, failedHook, {
      command: 'merge',
      captures,
      state: 'The merge is still in progress, with its result staged.',
      hint: "Fix what data.hookOutput reports, then call git_merge { mode: 'continue' }, or back out with git_merge { mode: 'abort' }.",
    });
  }
  const isStaged = after.staged.length > 0;
  return hookRejectedError(res, failedHook, {
    command: 'merge',
    captures,
    state: isStaged
      ? 'HEAD did not move, but the working tree and index already hold the merged files, so they show as staged changes.'
      : 'HEAD did not move, and no merged files were left behind.',
    hint: `Fix what data.hookOutput reports, then ${startAgain}.${isStaged ? " To put the files of HEAD back instead, call git_reset { mode: 'merge' }." : ''}`,
  });
}
