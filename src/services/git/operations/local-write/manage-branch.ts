/**
 * @fileoverview `manageBranch` backing `git_branch`: creates, deletes, or
 * renames local branches, pinning any tip it overwrites or deletes.
 * @module services/git/operations/local-write/manage-branch
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { conflict, type McpError, notFound } from '@cyanheads/mcp-ts-core/errors';
import {
  classifyGitStderr,
  getGitRunner,
  redactCredentials,
  withRepoWriteLock,
} from '../../git-runner.js';
import { captureRef } from '../../recovery.js';
import type { GitRunResult, RecoveryEntry, ResolvedRepo } from '../../types.js';
import { assertMultiModeFields } from '../multi-mode-fields.js';
import { readCurrentBranch, requireRefSha, resolveRefSha } from '../ref-resolution.js';

export type BranchMode = 'create' | 'delete' | 'rename';

export interface ManageBranchInput {
  force?: boolean;
  mode: BranchMode;
  name?: string;
  newName?: string;
  path?: string;
  startPoint?: string;
}

export interface ManageBranchResult {
  branch: { head: string; name: string };
  mode: BranchMode;
  previousHead?: string;
  recovery?: RecoveryEntry[];
  renamedFrom?: string;
}

/**
 * Maps a failed `git branch` to its declared reason, falling back to
 * `classifyGitStderr`. `branch` is the name the failure concerns: the created
 * or deleted branch, or the new name of a rename.
 */
function branchFailure(res: GitRunResult, branch: string): McpError {
  const stderr = redactCredentials(res.stderr.trim());
  const lower = stderr.toLowerCase();
  if (lower.includes('not fully merged')) {
    return conflict(`Branch "${branch}" is not fully merged: ${stderr}`, {
      reason: 'branch_not_merged',
      branch,
      stderr,
    });
  }
  // git refuses both to delete and to force-overwrite a checked-out branch.
  if (
    lower.includes('checked out at') ||
    lower.includes('used by worktree') ||
    lower.includes('cannot force update')
  ) {
    return conflict(`Branch "${branch}" is checked out: ${stderr}`, {
      reason: 'branch_checked_out',
      branch,
      stderr,
    });
  }
  return classifyGitStderr(res.stderr, {
    command: 'branch',
    exitCode: res.exitCode,
    refExists: { reason: 'branch_exists', branch },
  });
}

/** Creates, deletes, or renames local branches with pre-overwrite/delete recovery pins (`git_branch`). */
export async function manageBranch(
  repo: ResolvedRepo,
  input: ManageBranchInput,
  ctx: Context,
): Promise<ManageBranchResult> {
  const rawRecord = input as unknown as Record<string, unknown>;
  switch (input.mode) {
    case 'create':
      assertMultiModeFields(
        'create',
        rawRecord,
        ['name'],
        ['path', 'mode', 'name', 'startPoint', 'force'],
      );
      break;
    case 'delete':
      assertMultiModeFields('delete', rawRecord, ['name'], ['path', 'mode', 'name', 'force']);
      break;
    case 'rename':
      assertMultiModeFields(
        'rename',
        rawRecord,
        ['newName'],
        ['path', 'mode', 'name', 'newName', 'force'],
      );
      break;
  }

  const force = input.force ?? false;
  const runner = getGitRunner();

  return await withRepoWriteLock(repo.root, async () => {
    if (input.mode === 'create') {
      const name = input.name ?? '';
      const existingSha = await resolveRefSha(repo.root, `refs/heads/${name}`, ctx);
      if (existingSha !== null && !force) {
        throw conflict(`Branch "${name}" already exists.`, {
          reason: 'branch_exists',
          branch: name,
        });
      }

      const startPoint = input.startPoint ?? 'HEAD';
      const head = await requireRefSha(
        repo.root,
        `${startPoint}^{commit}`,
        ctx,
        input.startPoint !== undefined
          ? `Start point "${input.startPoint}" was not found.`
          : 'HEAD has no commit yet; pass startPoint naming an existing commit.',
        { reason: 'branch_not_found', ref: startPoint },
      );

      let recovery: RecoveryEntry[] | undefined;
      let previousHead: string | undefined;
      if (existingSha !== null && force) {
        const pin = await captureRef({
          root: repo.root,
          tool: 'git_branch',
          kind: 'tip',
          hash: existingSha,
          runner,
          ctx,
        });
        recovery = [pin];
        previousHead = existingSha;
      }

      const args: string[] = ['branch'];
      if (force) args.push('--force');
      args.push('--end-of-options', name);
      if (input.startPoint !== undefined) args.push(input.startPoint);

      const res = await runner.exec(
        args,
        { cwd: repo.root, isWrite: true, allowNonZeroExit: [1, 128] },
        ctx,
      );
      if (res.exitCode !== 0) throw branchFailure(res, name);

      return {
        mode: 'create',
        branch: { name, head },
        ...(previousHead !== undefined ? { previousHead } : {}),
        ...(recovery !== undefined ? { recovery } : {}),
      };
    }

    if (input.mode === 'delete') {
      const name = input.name ?? '';
      const existingSha = await requireRefSha(
        repo.root,
        `refs/heads/${name}`,
        ctx,
        `Branch "${name}" was not found.`,
        { reason: 'branch_not_found', branch: name },
      );

      if ((await readCurrentBranch(repo.root, ctx)) === name) {
        throw conflict(`Cannot delete branch "${name}" because it is currently checked out.`, {
          reason: 'branch_checked_out',
          branch: name,
        });
      }

      const pin = await captureRef({
        root: repo.root,
        tool: 'git_branch',
        kind: 'tip',
        hash: existingSha,
        runner,
        ctx,
      });

      const res = await runner.exec(
        ['branch', force ? '-D' : '-d', '--end-of-options', name],
        { cwd: repo.root, isWrite: true, allowNonZeroExit: [1, 128] },
        ctx,
      );
      if (res.exitCode !== 0) throw branchFailure(res, name);

      return {
        mode: 'delete',
        branch: { name, head: existingSha },
        previousHead: existingSha,
        recovery: [pin],
      };
    }

    // mode === 'rename'
    const newName = input.newName ?? '';
    let sourceName = input.name;
    if (sourceName === undefined) {
      const current = await readCurrentBranch(repo.root, ctx);
      if (current === null) {
        throw notFound('Cannot rename current branch because HEAD is detached.', {
          reason: 'branch_not_found',
        });
      }
      sourceName = current;
    }

    const sourceSha = await requireRefSha(
      repo.root,
      `refs/heads/${sourceName}`,
      ctx,
      `Branch "${sourceName}" was not found.`,
      { reason: 'branch_not_found', branch: sourceName },
    );

    let previousHead: string | undefined;
    let recovery: RecoveryEntry[] | undefined;

    if (newName !== sourceName) {
      const targetExistingSha = await resolveRefSha(repo.root, `refs/heads/${newName}`, ctx);
      if (targetExistingSha !== null) {
        if (!force) {
          throw conflict(`Branch "${newName}" already exists.`, {
            reason: 'branch_exists',
            branch: newName,
          });
        }
        const pin = await captureRef({
          root: repo.root,
          tool: 'git_branch',
          kind: 'tip',
          hash: targetExistingSha,
          runner,
          ctx,
        });
        previousHead = targetExistingSha;
        recovery = [pin];
      }
    }

    const res = await runner.exec(
      ['branch', force ? '-M' : '-m', '--end-of-options', sourceName, newName],
      { cwd: repo.root, isWrite: true, allowNonZeroExit: [1, 128] },
      ctx,
    );
    if (res.exitCode !== 0) throw branchFailure(res, newName);

    return {
      mode: 'rename',
      branch: { name: newName, head: sourceSha },
      renamedFrom: sourceName,
      ...(previousHead !== undefined ? { previousHead } : {}),
      ...(recovery !== undefined ? { recovery } : {}),
    };
  });
}
