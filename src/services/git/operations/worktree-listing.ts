/**
 * @fileoverview Worktree listing shared by `git_list_refs` (`kind:
 * 'worktrees'`) and `git_worktree`: version-gated `git worktree list
 * --porcelain [-z]` parsed into `WorktreeRef` records.
 * @module services/git/operations/worktree-listing
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { getGitRunner } from '../git-runner.js';
import { parseWorktreeListPorcelain } from '../parsers/refs.js';
import type { WorktreeRef } from '../types.js';

/**
 * Lists all worktrees of the repository, using NUL-delimited porcelain on
 * git >= 2.36 and newline-delimited porcelain on older git.
 */
export async function listWorktrees(root: string, ctx: Context): Promise<WorktreeRef[]> {
  const runner = getGitRunner();
  const nullSep = runner.getVersion().hasWorktreeNullSep;
  const args = nullSep
    ? ['worktree', 'list', '--porcelain', '-z']
    : ['worktree', 'list', '--porcelain'];
  const res = await runner.exec(args, { cwd: root }, ctx);
  return parseWorktreeListPorcelain(res.stdout, root, nullSep);
}
