/**
 * @fileoverview Stash listing shared by `git_list_refs` (`kind: 'stashes'`)
 * and `git_stash`: `git stash list` parsed into `StashRef` records.
 * @module services/git/operations/stash-listing
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { getGitRunner } from '../git-runner.js';
import { parseStashList, STASH_LIST_FORMAT } from '../parsers/refs.js';
import type { StashRef } from '../types.js';

/**
 * Lists all current stashes with full commit SHAs and messages, newest first.
 * A repository with no stash entries yields `[]`, including a bare repository,
 * where `git stash list` refuses to run because there is no work tree.
 */
export async function listStashes(root: string, ctx: Context): Promise<StashRef[]> {
  const runner = getGitRunner();
  const res = await runner.exec(
    ['stash', 'list', `--format=${STASH_LIST_FORMAT}`],
    { cwd: root, allowNonZeroExit: [1, 128] },
    ctx,
  );
  if (res.exitCode !== 0 || res.stdout.length === 0) {
    return [];
  }
  return parseStashList(res.stdout);
}
