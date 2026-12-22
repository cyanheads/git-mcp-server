/**
 * @fileoverview `git_worktree` domain operation: add, remove, move, or prune
 * linked worktrees with `GIT_BASE_DIR` containment on every worktree path and
 * a recovery capture of tracked and untracked files before a forced removal.
 * @module services/git/operations/remote/manage-worktree
 */

import path from 'node:path';
import type { Context } from '@cyanheads/mcp-ts-core';
import { conflict, type McpError, notFound, validationError } from '@cyanheads/mcp-ts-core/errors';
import {
  classifyGitStderr,
  getGitRunner,
  redactCredentials,
  withRepoWriteLock,
} from '../../git-runner.js';
import {
  findRepositoriesOverTrackedFiles,
  nestedRepositoryError,
} from '../../nested-repositories.js';
import { pathExists } from '../../path-exists.js';
import { captureWorkingTreeAndPaths } from '../../recovery.js';
import type { FailedHook, GitRunResult, RecoveryEntry, WorktreeRef } from '../../types.js';
import {
  assertPathInsideBaseDir,
  resolveRealPathNearestAncestor,
  resolveRepository,
} from '../../working-directory.js';
import { failedHookOf, hookFailedAfterNotice, hookRejectedError } from '../hook-failure.js';
import { assertMultiModeFields } from '../multi-mode-fields.js';
import { getHeadSha, readCurrentBranch, resolveRefSha } from '../ref-resolution.js';
import { getRepositoryStatus } from '../repository-status.js';
import {
  ambiguousBranchError,
  findTrackingBranches,
  quoteCandidates,
} from '../tracking-branches.js';
import { listWorktrees } from '../worktree-listing.js';

/** Input parameters for `manageWorktree`. */
export interface ManageWorktreeInput {
  branch?: string | undefined;
  commitish?: string | undefined;
  detach?: boolean | undefined;
  dryRun?: boolean | undefined;
  force?: boolean | undefined;
  lock?: boolean | undefined;
  mode: 'add' | 'remove' | 'move' | 'prune';
  newPath?: string | undefined;
  path?: string | undefined;
  worktreePath?: string | undefined;
}

/** Output payload for `manageWorktree`. */
export interface ManageWorktreeResult {
  mode: 'add' | 'remove' | 'move' | 'prune';
  moved?: {
    from: string;
    to: string;
  };
  pruned?: string[];
  recovery?: RecoveryEntry[];
  removed?: string;
  worktree?: {
    branch?: string;
    head: string | null;
    path: string;
  };
}

/**
 * Finds the linked worktree at `targetRealPath` for remove and move. Git lists
 * the main working tree first and refuses to remove or move it, so it never
 * matches. A locked worktree is refused here, before any capture runs: git
 * needs a double force to remove or move one, which this tool never passes.
 */
async function findLinkedWorktree(
  root: string,
  targetRealPath: string,
  ctx: Context,
): Promise<WorktreeRef> {
  const worktrees = await listWorktrees(root, ctx);
  const realPaths = await Promise.all(
    worktrees.map((wt) => resolveRealPathNearestAncestor(wt.path)),
  );
  const index = realPaths.indexOf(targetRealPath);
  if (index === 0) {
    throw notFound(
      `Worktree "${targetRealPath}" is the main working tree; only linked worktrees can be removed or moved.`,
      { reason: 'worktree_not_found', path: targetRealPath },
    );
  }
  const target = worktrees[index];
  if (target === undefined) {
    throw notFound(`Worktree "${targetRealPath}" was not found.`, {
      reason: 'worktree_not_found',
      path: targetRealPath,
    });
  }
  if (target.locked) {
    throw conflict(`Worktree "${target.path}" is locked and cannot be removed or moved.`, {
      reason: 'worktree_locked',
      path: target.path,
      ...(target.lockReason !== undefined ? { lockReason: target.lockReason } : {}),
    });
  }
  return target;
}

/**
 * Resolves a worktree path (relative to `from`) to its real path inside
 * `GIT_BASE_DIR`, leaving the hint to git_worktree's declared recovery.
 */
function assertWorktreePathContained(
  from: string,
  worktreePath: string | undefined,
  ctx: Context,
): Promise<string> {
  return assertPathInsideBaseDir(path.resolve(from, worktreePath ?? ''), ctx, {
    declaredRecovery: true,
  });
}

/**
 * `hook_rejected` for a worktree that is not there. git creates the branch
 * first and removes a worktree it could not finish, so the branch can stay.
 */
async function stoppedAddError(
  root: string,
  worktreePath: string,
  input: ManageWorktreeInput,
  res: GitRunResult,
  failedHook: FailedHook,
  ctx: Context,
): Promise<McpError> {
  const keptBranch =
    input.branch !== undefined &&
    (await resolveRefSha(root, `refs/heads/${input.branch}`, ctx)) !== null;
  return hookRejectedError(res, failedHook, {
    command: 'worktree add',
    state: `There is no worktree at "${worktreePath}"${keptBranch ? `, but branch "${input.branch}" was created` : ''}.`,
    hint: keptBranch
      ? `Fix what data.hookOutput reports, then call git_worktree again with commitish: ${JSON.stringify(input.branch)} and no branch, since the branch exists now.`
      : 'Fix what data.hookOutput reports, then call git_worktree again with the same input.',
  });
}

/** Adds a linked worktree, mapping git's refusals to typed errors. */
async function addWorktree(
  root: string,
  input: ManageWorktreeInput,
  ctx: Context,
): Promise<ManageWorktreeResult> {
  const worktreePath = await assertWorktreePathContained(root, input.worktreePath, ctx);
  if (await pathExists(worktreePath)) {
    throw conflict(`Worktree destination "${worktreePath}" already exists.`, {
      reason: 'path_exists',
      path: worktreePath,
    });
  }

  const addArgs: string[] = ['worktree', 'add'];
  if (input.detach) addArgs.push('--detach');
  if (input.lock) addArgs.push('--lock');
  if (input.branch !== undefined) addArgs.push('-b', input.branch);
  addArgs.push('--', worktreePath);
  if (input.commitish !== undefined) addArgs.push(input.commitish);

  ctx.log.info('Adding linked git worktree', {
    root,
    worktreePath,
    branch: input.branch,
    commitish: input.commitish,
    detach: Boolean(input.detach),
  });

  // git exits 255, not 128, when `-b` names a branch that already exists.
  const res = await getGitRunner().exec(
    addArgs,
    {
      cwd: root,
      isWrite: true,
      allowNonZeroExit: [1, 128, 255],
      blockingHooks: ['post-checkout', 'reference-transaction'],
    },
    ctx,
  );

  const failedHook = failedHookOf(res);
  // git runs post-checkout last, in a worktree that is complete.
  const isAdded = failedHook?.name === 'post-checkout' && (await pathExists(worktreePath));
  if (failedHook !== undefined && !isAdded) {
    throw await stoppedAddError(root, worktreePath, input, res, failedHook, ctx);
  }
  if (res.exitCode !== 0 && !isAdded) {
    const lower = res.stderr.toLowerCase();
    if (lower.includes('already used by worktree') || lower.includes('already checked out at')) {
      // With neither branch nor commitish, git checks out the branch named after the worktree directory.
      const branch = input.commitish ?? path.basename(worktreePath);
      throw conflict(
        `Branch "${branch}" is already checked out in another worktree: ${redactCredentials(res.stderr.trim())}`,
        { reason: 'branch_checked_out', branch },
      );
    }
    if (lower.includes('a branch named') && lower.includes('already exists')) {
      throw conflict(`Branch "${input.branch ?? ''}" already exists.`, {
        reason: 'branch_exists',
        ...(input.branch !== undefined ? { branch: input.branch } : {}),
      });
    }
    if (
      input.commitish !== undefined &&
      (await resolveRefSha(root, `${input.commitish}^{commit}`, ctx)) === null
    ) {
      const { candidates, guess } = await findTrackingBranches(root, input.commitish, ctx);
      // Git guesses a remote's branch only when the commitish also names the branch to create.
      const guesses = input.branch === undefined && !input.detach;
      if (guesses && guess === null && candidates.length > 1) {
        throw ambiguousBranchError(input.commitish, candidates);
      }
      if (!guesses || guess === null) {
        throw notFound(
          `Commit-ish "${input.commitish}" does not name a branch, tag, or commit in this repository${candidates.length > 0 ? `; matching remote-tracking branches: ${quoteCandidates(candidates)}` : ''}.`,
          {
            reason: 'ref_not_found',
            ref: input.commitish,
            ...(candidates.length > 0 ? { candidates } : {}),
          },
        );
      }
    }
    if (lower.includes('already exists')) {
      throw conflict(`Worktree destination "${worktreePath}" already exists.`, {
        reason: 'path_exists',
        path: worktreePath,
      });
    }
    throw classifyGitStderr(res.stderr, { command: 'worktree', exitCode: res.exitCode });
  }

  const [head, branch] = await Promise.all([
    getHeadSha(worktreePath, ctx),
    readCurrentBranch(worktreePath, ctx),
  ]);

  const guidance = `Pass path: "${worktreePath}" on subsequent tool calls so this worktree stays isolated from the main working tree's index.`;
  ctx.enrich.notice(
    failedHook !== undefined
      ? `${guidance}\n\n${hookFailedAfterNotice('The worktree', res, failedHook)}`
      : guidance,
  );

  return {
    mode: 'add',
    worktree: { path: worktreePath, head, ...(branch !== null ? { branch } : {}) },
  };
}

/**
 * Removes a linked worktree. With `force`, first captures its tracked changes
 * and non-ignored untracked files under a recovery ref.
 */
async function removeWorktree(
  root: string,
  input: ManageWorktreeInput,
  ctx: Context,
): Promise<ManageWorktreeResult> {
  const runner = getGitRunner();
  const target = await findLinkedWorktree(
    root,
    await assertWorktreePathContained(root, input.worktreePath, ctx),
    ctx,
  );

  let capture: RecoveryEntry | null = null;
  const targetExists = await pathExists(target.path);
  // Git deletes these with or without `force`: it sees only the tracked files around them.
  const nestedRepositories = targetExists
    ? await findRepositoriesOverTrackedFiles(target.path, runner, ctx)
    : [];
  if (nestedRepositories.length > 0 && !input.force) {
    throw nestedRepositoryError('git_worktree', nestedRepositories);
  }
  if (input.force && targetExists) {
    // The worktree's own git dir holds its index; the capture lands in the shared object store.
    const gitDirRes = await runner.exec(
      ['rev-parse', '--git-dir'],
      { cwd: target.path, isWrite: false },
      ctx,
    );
    const gitDir = await assertWorktreePathContained(
      target.path,
      gitDirRes.stdout.replace(/\r?\n$/, ''),
      ctx,
    );

    const [status, untrackedRes] = await Promise.all([
      getRepositoryStatus({ root: target.path, gitDir, bare: false, source: 'argument' }, ctx, {
        includeUntracked: false,
      }),
      runner.exec(
        ['ls-files', '-o', '--exclude-standard', '-z'],
        { cwd: target.path, isWrite: false },
        ctx,
      ),
    ]);

    const untrackedPaths = untrackedRes.stdout.split('\0').filter((p) => p.length > 0);
    // Git lists an untracked nested repository as one entry ending in a slash.
    for (const untracked of untrackedPaths) {
      if (untracked.endsWith('/')) nestedRepositories.push(untracked.slice(0, -1));
    }
    if (nestedRepositories.length > 0) {
      throw nestedRepositoryError('git_worktree', nestedRepositories.sort());
    }
    const hasTrackedChanges =
      status.staged.length > 0 || status.unstaged.length > 0 || status.conflicts.length > 0;

    if (hasTrackedChanges || untrackedPaths.length > 0) {
      capture = await captureWorkingTreeAndPaths({
        root: target.path,
        gitDir,
        tool: 'git_worktree',
        mode: 'remove',
        includeTracked: true,
        explicitUntrackedPaths: untrackedPaths,
        runner,
        ctx,
      });
    }
  }

  const removeArgs: string[] = ['worktree', 'remove'];
  if (input.force) removeArgs.push('--force');
  removeArgs.push('--', target.path);

  ctx.log.info('Removing linked git worktree', {
    root,
    worktreePath: target.path,
    force: Boolean(input.force),
  });

  const res = await runner.exec(
    removeArgs,
    {
      cwd: root,
      isWrite: true,
      allowNonZeroExit: [1, 128],
      // git runs `git status` here, and refuses a plain remove over the untracked files it lists.
      configOverrides: { 'status.showUntrackedFiles': 'normal' },
    },
    ctx,
  );

  if (res.exitCode !== 0) {
    const lower = res.stderr.toLowerCase();
    // git checks for checked-out submodules before cleanliness and skips both checks under --force.
    if (lower.includes('containing submodules')) {
      throw conflict(
        `Worktree "${target.path}" contains checked-out submodules; git removes it only with force.`,
        { reason: 'worktree_has_submodules', path: target.path },
      );
    }
    if (lower.includes('modified or untracked files')) {
      throw conflict(
        `Worktree "${target.path}" has uncommitted or untracked changes: ${redactCredentials(res.stderr.trim())}`,
        { reason: 'worktree_dirty', path: target.path },
      );
    }
    if (lower.includes('is not a working tree')) {
      throw notFound(`Worktree "${target.path}" was not found.`, {
        reason: 'worktree_not_found',
        path: target.path,
      });
    }
    throw classifyGitStderr(res.stderr, { command: 'worktree', exitCode: res.exitCode });
  }

  return { mode: 'remove', removed: target.path, ...(capture ? { recovery: [capture] } : {}) };
}

/** Moves a linked worktree to a new path that does not exist yet. */
async function moveWorktree(
  root: string,
  input: ManageWorktreeInput,
  ctx: Context,
): Promise<ManageWorktreeResult> {
  const [worktreePath, newPath] = await Promise.all([
    assertWorktreePathContained(root, input.worktreePath, ctx),
    assertWorktreePathContained(root, input.newPath, ctx),
  ]);
  const target = await findLinkedWorktree(root, worktreePath, ctx);

  if (await pathExists(newPath)) {
    throw conflict(`Destination path "${newPath}" already exists.`, {
      reason: 'path_exists',
      path: newPath,
    });
  }

  ctx.log.info('Moving linked git worktree', { root, from: target.path, to: newPath });

  const res = await getGitRunner().exec(
    ['worktree', 'move', '--', target.path, newPath],
    { cwd: root, isWrite: true, allowNonZeroExit: [1, 128] },
    ctx,
  );

  if (res.exitCode !== 0) {
    const lower = res.stderr.toLowerCase();
    // Unlike remove, no flag lets git move a worktree with checked-out submodules.
    if (lower.includes('containing submodules')) {
      throw conflict(
        `Worktree "${target.path}" contains checked-out submodules, and git never moves such a worktree.`,
        { reason: 'worktree_has_submodules', path: target.path },
      );
    }
    if (lower.includes('already exists')) {
      throw conflict(`Destination path "${newPath}" already exists.`, {
        reason: 'path_exists',
        path: newPath,
      });
    }
    if (lower.includes('is not a working tree')) {
      throw notFound(`Worktree "${target.path}" was not found.`, {
        reason: 'worktree_not_found',
        path: target.path,
      });
    }
    throw classifyGitStderr(res.stderr, { command: 'worktree', exitCode: res.exitCode });
  }

  return { mode: 'move', moved: { from: target.path, to: newPath } };
}

/**
 * Prunes stale worktree entries (or, with `dryRun`, lists the entries git
 * marks prunable) and reports their paths.
 */
async function pruneWorktrees(
  root: string,
  dryRun: boolean,
  ctx: Context,
): Promise<ManageWorktreeResult> {
  const before = await listWorktrees(root, ctx);
  ctx.log.info('Pruning stale worktree entries', { root, dryRun });

  if (dryRun) {
    return {
      mode: 'prune',
      pruned: before.filter((w) => w.prunable && !w.locked).map((w) => w.path),
    };
  }

  await getGitRunner().exec(['worktree', 'prune'], { cwd: root, isWrite: true }, ctx);
  const remaining = new Set((await listWorktrees(root, ctx)).map((w) => path.resolve(w.path)));
  return {
    mode: 'prune',
    pruned: before.filter((w) => !remaining.has(path.resolve(w.path))).map((w) => w.path),
  };
}

/**
 * Adds, removes, moves, or prunes linked git worktrees. Enforces flat
 * multi-mode rules, `GIT_BASE_DIR` containment on all worktree paths, and
 * pre-removal recovery capture of tracked + untracked files when `force: true`.
 */
export async function manageWorktree(
  input: ManageWorktreeInput,
  ctx: Context,
): Promise<ManageWorktreeResult> {
  const rawRecord = input as unknown as Record<string, unknown>;
  switch (input.mode) {
    case 'add':
      assertMultiModeFields(
        input.mode,
        rawRecord,
        ['worktreePath'],
        ['path', 'mode', 'worktreePath', 'branch', 'commitish', 'detach', 'lock'],
      );
      if (input.branch !== undefined && input.detach) {
        throw validationError('Cannot combine branch with detach: true when adding a worktree.', {
          reason: 'invalid_combination',
          fields: ['branch', 'detach'],
          mode: 'add',
        });
      }
      break;
    case 'remove':
      assertMultiModeFields(
        input.mode,
        rawRecord,
        ['worktreePath'],
        ['path', 'mode', 'worktreePath', 'force'],
      );
      break;
    case 'move':
      assertMultiModeFields(
        input.mode,
        rawRecord,
        ['worktreePath', 'newPath'],
        ['path', 'mode', 'worktreePath', 'newPath'],
      );
      break;
    case 'prune':
      assertMultiModeFields(input.mode, rawRecord, [], ['path', 'mode', 'dryRun']);
      break;
  }

  const repo = await resolveRepository(ctx, input.path);
  ctx.enrich({ resolvedRepo: { root: repo.root, source: repo.source } });

  return withRepoWriteLock(repo.root, () => {
    switch (input.mode) {
      case 'add':
        return addWorktree(repo.root, input, ctx);
      case 'remove':
        return removeWorktree(repo.root, input, ctx);
      case 'move':
        return moveWorktree(repo.root, input, ctx);
      case 'prune':
        return pruneWorktrees(repo.root, input.dryRun === true, ctx);
    }
  });
}
