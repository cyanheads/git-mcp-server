/**
 * @fileoverview `switchBranch` backing `git_switch`: switches branches or
 * detaches HEAD without force, capturing untracked or ignored files the switch
 * would overwrite.
 * @module services/git/operations/local-write/switch-branch
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { conflict, notFound, validationError } from '@cyanheads/mcp-ts-core/errors';
import {
  classifyGitStderr,
  getGitRunner,
  redactCredentials,
  withRepoWriteLock,
} from '../../git-runner.js';
import { captureWorkingTreeAndPaths } from '../../recovery.js';
import { assertWorkingTree } from '../../repository-layout.js';
import type { RecoveryEntry, RepoSnapshot, ResolvedRepo } from '../../types.js';
import { listDiffPaths, listTreePaths } from '../path-listing.js';
import { requireRefSha, resolveRefSha } from '../ref-resolution.js';
import { getRecentCommits } from '../repo-snapshot.js';
import { getRepositoryStatus } from '../repository-status.js';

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
    if (create) {
      if (input.startPoint !== undefined) {
        targetCommitSha = await requireRefSha(
          repo.root,
          `${input.startPoint}^{commit}`,
          ctx,
          `Start point "${input.startPoint}" does not resolve to a commit.`,
          { reason: 'ref_not_found', ref: input.startPoint },
        );
      }
    } else if (detach) {
      targetCommitSha = await requireRefSha(
        repo.root,
        `${input.target}^{commit}`,
        ctx,
        `Detach target "${input.target}" does not resolve to a commit.`,
        { reason: 'ref_not_found', ref: input.target },
      );
    } else {
      targetCommitSha =
        (await resolveRefSha(repo.root, `refs/heads/${input.target}^{commit}`, ctx)) ??
        (await resolveRefSha(repo.root, `${input.target}^{commit}`, ctx));
      if (targetCommitSha === null) {
        const remoteGuess = await runner.exec(
          ['for-each-ref', '--format=%(objectname)', `refs/remotes/*/${input.target}`],
          { cwd: repo.root, allowNonZeroExit: [1, 128] },
          ctx,
        );
        const firstLine = remoteGuess.stdout.trim().split(/\r?\n/)[0]?.trim();
        if (firstLine) targetCommitSha = firstLine;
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
      { cwd: repo.root, isWrite: true, allowNonZeroExit: [1, 128] },
      ctx,
    );

    if (res.exitCode !== 0) {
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
