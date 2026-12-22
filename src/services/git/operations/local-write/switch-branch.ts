/**
 * @fileoverview `switchBranch` backing `git_switch`: switches branches or
 * detaches HEAD without force, capturing untracked or ignored files the switch
 * would overwrite. A `post-checkout` hook that fails after the switch is
 * reported in a notice.
 * @module services/git/operations/local-write/switch-branch
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { conflict, type McpError, notFound, validationError } from '@cyanheads/mcp-ts-core/errors';
import {
  classifyGitStderr,
  getGitRunner,
  redactCredentials,
  withRepoWriteLock,
} from '../../git-runner.js';
import { captureWorkingTreeAndPaths } from '../../recovery.js';
import { assertWorkingTree } from '../../repository-layout.js';
import type {
  FailedHook,
  GitRunResult,
  GitStatusResult,
  RecoveryEntry,
  RepoSnapshot,
  ResolvedRepo,
} from '../../types.js';
import { failedHookOf, hookFailedAfterNotice, hookRejectedError } from '../hook-failure.js';
import { listDiffPaths, listTreePaths } from '../path-listing.js';
import { resolveRefSha } from '../ref-resolution.js';
import { getRecentCommits } from '../repo-snapshot.js';
import { getRepositoryStatus } from '../repository-status.js';
import {
  ambiguousBranchError,
  findTrackingBranches,
  quoteCandidates,
  type TrackingBranches,
} from '../tracking-branches.js';

export interface SwitchBranchInput {
  create?: boolean;
  detach?: boolean;
  startPoint?: string;
  target: string;
  track?: boolean;
}

export interface SwitchBranchResult {
  branch: string | null;
  created: boolean;
  head: string;
  previousBranch?: string;
  recovery?: RecoveryEntry[];
  snapshot: {
    isClean: boolean;
    recentCommits: RepoSnapshot['recentCommits'];
    stagedCount: number;
    unstagedCount: number;
  };
  upstream?: string;
}

/**
 * Resolves `ref` to a commit, or throws `ref_not_found` with `subject` naming
 * the input. Git guesses a remote only for a plain switch, so a bare name that
 * just remotes have is answered with their branches as `data.candidates`.
 */
async function requireCommitSha(
  root: string,
  ref: string,
  subject: string,
  ctx: Context,
): Promise<string> {
  const sha = await resolveRefSha(root, `${ref}^{commit}`, ctx);
  if (sha !== null) return sha;
  const { candidates } = await findTrackingBranches(root, ref, ctx);
  const problem = `${subject} "${ref}" does not resolve to a commit`;
  if (candidates.length === 0) {
    throw notFound(`${problem}.`, { reason: 'ref_not_found', ref });
  }
  throw notFound(
    `${problem}; remote-tracking ${candidates.length === 1 ? `branch ${quoteCandidates(candidates)} matches` : `branches ${quoteCandidates(candidates)} match`} it.`,
    { reason: 'ref_not_found', ref, candidates },
  );
}

/**
 * `hook_rejected` for a switch whose HEAD is not where it was asked to go. git
 * writes the target's files and creates the branch before it moves HEAD, so a
 * `reference-transaction` refusal can leave either one done.
 */
async function stoppedSwitchError(
  repo: ResolvedRepo,
  input: SwitchBranchInput,
  { before, after }: { after: GitStatusResult; before: GitStatusResult },
  res: GitRunResult,
  ctx: Context,
  { failedHook, recovery }: { failedHook: FailedHook; recovery: RecoveryEntry[] | undefined },
): Promise<McpError> {
  const created =
    input.create === true &&
    (await resolveRefSha(repo.root, `refs/heads/${input.target}`, ctx)) !== null;
  const stagedPaths = (status: GitStatusResult): string =>
    JSON.stringify(status.staged.map((entry) => entry.path));
  const filesSwitched = after.head === before.head && stagedPaths(after) !== stagedPaths(before);

  const again = created
    ? `call git_switch { target: ${JSON.stringify(input.target)} } without create, since the branch exists now`
    : 'call git_switch again with the same input';
  return hookRejectedError(res, failedHook, {
    captures: recovery,
    command: 'switch',
    state: [
      after.branch !== null
        ? `HEAD is on branch "${after.branch}".`
        : `HEAD is detached at ${after.head}.`,
      ...(created ? [`Branch "${input.target}" was created.`] : []),
      filesSwitched
        ? `The working tree and index already hold the files of "${input.target}", so they show as staged changes.`
        : 'No switched files were left behind.',
    ].join(' '),
    hint: `Fix what data.hookOutput reports, then ${again}.${filesSwitched ? " To put the files of HEAD back instead, call git_reset { mode: 'merge' }." : ''}`,
  });
}

/** Switches branches or detaches HEAD without force, capturing at-risk untracked/ignored files (`git_switch`). */
export async function switchBranch(
  repo: ResolvedRepo,
  input: SwitchBranchInput,
  ctx: Context,
): Promise<SwitchBranchResult> {
  const create = input.create ?? false;
  const detach = input.detach ?? false;

  if (create && detach) {
    throw validationError('Cannot combine create and detach in git_switch.', {
      reason: 'invalid_combination',
      fields: ['create', 'detach'],
    });
  }

  if (!create && (input.startPoint !== undefined || input.track !== undefined)) {
    const invalidFields = [
      ...(input.startPoint !== undefined ? ['startPoint'] : []),
      ...(input.track !== undefined ? ['track'] : []),
    ];
    throw validationError(`Field(s) ${invalidFields.join(', ')} only apply when create is true.`, {
      reason: 'invalid_combination',
      fields: invalidFields,
    });
  }
  assertWorkingTree(repo, 'Switching branches');

  const runner = getGitRunner();

  return await withRepoWriteLock(repo.root, async () => {
    const statusBefore = await getRepositoryStatus(repo, ctx);
    if (statusBefore.operation !== undefined) {
      throw conflict(
        `Cannot switch branches while a ${statusBefore.operation.kind} is in progress.`,
        {
          reason: 'operation_in_progress',
          operation: statusBefore.operation.kind,
        },
      );
    }

    if (create) {
      const existing = await resolveRefSha(repo.root, `refs/heads/${input.target}`, ctx);
      if (existing !== null) {
        throw conflict(`Branch "${input.target}" already exists.`, {
          reason: 'branch_exists',
          branch: input.target,
        });
      }
    }

    // Resolve target commit SHA to probe at-risk untracked/ignored files that switch would overwrite.
    let targetCommitSha: string | null = null;
    /** The branch HEAD ends up on, when the target names one (`@{-1}` does not). */
    let expectedBranch = create ? input.target : undefined;
    /** Set when no local ref has the target's name, so git guesses from the remotes. */
    let tracking: TrackingBranches | undefined;
    if (create) {
      if (input.startPoint !== undefined) {
        targetCommitSha = await requireCommitSha(repo.root, input.startPoint, 'Start point', ctx);
      }
    } else if (detach) {
      targetCommitSha = await requireCommitSha(repo.root, input.target, 'Detach target', ctx);
    } else {
      targetCommitSha = await resolveRefSha(repo.root, `refs/heads/${input.target}^{commit}`, ctx);
      if (targetCommitSha !== null) expectedBranch = input.target;
      targetCommitSha ??= await resolveRefSha(repo.root, `${input.target}^{commit}`, ctx);
      if (targetCommitSha === null) {
        tracking = await findTrackingBranches(repo.root, input.target, ctx);
        if (tracking.guess !== null) {
          expectedBranch = input.target;
          targetCommitSha = await resolveRefSha(repo.root, `${tracking.guess}^{commit}`, ctx);
        }
      }
    }

    let recovery: RecoveryEntry[] | undefined;
    if (targetCommitSha !== null && targetCommitSha !== statusBefore.head) {
      // From an unborn HEAD every path in the target tree is incoming.
      const incomingPaths =
        statusBefore.head === null
          ? await listTreePaths(repo.root, targetCommitSha, runner, ctx)
          : await listDiffPaths(
              repo.root,
              { from: statusBefore.head, to: targetCommitSha },
              runner,
              ctx,
            );
      if (incomingPaths.length > 0) {
        const cap = await captureWorkingTreeAndPaths({
          root: repo.root,
          gitDir: repo.gitDir,
          tool: 'git_switch',
          mode: create ? 'create' : detach ? 'detach' : 'switch',
          includeTracked: false,
          incomingPaths,
          incomingTrees: [targetCommitSha],
          runner,
          ctx,
        });
        if (cap !== null) {
          recovery = [cap];
        }
      }
    }

    const args: string[] = ['switch'];
    if (create) {
      args.push('--create', input.target);
      if (input.track === true) args.push('--track');
      if (input.track === false) args.push('--no-track');
      if (input.startPoint !== undefined) {
        args.push('--end-of-options', input.startPoint);
      }
    } else {
      if (detach) args.push('--detach');
      args.push('--end-of-options', input.target);
    }

    const res = await runner.exec(
      args,
      {
        cwd: repo.root,
        isWrite: true,
        allowNonZeroExit: [1, 128],
        blockingHooks: ['post-checkout', 'reference-transaction'],
      },
      ctx,
    );

    const failedHook = failedHookOf(res);
    if (failedHook !== undefined) {
      const after = await getRepositoryStatus(repo, ctx);
      const landed =
        expectedBranch !== undefined
          ? after.branch === expectedBranch
          : after.head === targetCommitSha && (after.branch === null) === detach;
      // git runs post-checkout last, with the files, the index, and HEAD switched.
      if (failedHook.name !== 'post-checkout' || !landed) {
        throw await stoppedSwitchError(repo, input, { before: statusBefore, after }, res, ctx, {
          failedHook,
          recovery,
        });
      }
      ctx.enrich.notice(hookFailedAfterNotice('The switch', res, failedHook));
    } else if (res.exitCode !== 0) {
      // Git had nothing to check out: no ref has the name, and it does not choose between remotes.
      if (tracking !== undefined && tracking.guess === null && tracking.candidates.length > 1) {
        throw ambiguousBranchError(input.target, tracking.candidates);
      }
      const stderr = redactCredentials(res.stderr.trim());
      const lower = stderr.toLowerCase();
      // `a branch is expected`: a tag, remote-tracking ref, or commit passed without detach.
      if (
        lower.includes('a branch is expected') ||
        lower.includes('invalid reference:') ||
        lower.includes('not a commit') ||
        lower.includes('not a valid object name') ||
        lower.includes('cannot guess') ||
        lower.includes('did not match any')
      ) {
        throw notFound(`Could not switch to "${input.target}": ${stderr}`, {
          reason: 'branch_not_found',
          target: input.target,
          stderr,
        });
      }
      if (lower.includes('already used by worktree') || lower.includes('already checked out at')) {
        throw conflict(
          `Branch "${input.target}" is already checked out in another worktree: ${stderr}`,
          { reason: 'branch_checked_out', branch: input.target },
        );
      }
      throw classifyGitStderr(res.stderr, {
        command: 'switch',
        exitCode: res.exitCode,
        refExists: { reason: 'branch_exists', branch: input.target },
      });
    }

    const [statusAfter, recentCommits] = await Promise.all([
      getRepositoryStatus(repo, ctx),
      getRecentCommits(repo.root, 3, ctx),
    ]);

    return {
      branch: statusAfter.branch,
      head: statusAfter.head ?? '',
      ...(statusBefore.branch !== null ? { previousBranch: statusBefore.branch } : {}),
      created: create,
      ...(statusAfter.upstream !== undefined ? { upstream: statusAfter.upstream } : {}),
      snapshot: {
        isClean: statusAfter.isClean,
        stagedCount: statusAfter.staged.length,
        unstagedCount: statusAfter.unstaged.length,
        recentCommits,
      },
      ...(recovery !== undefined ? { recovery } : {}),
    };
  });
}
