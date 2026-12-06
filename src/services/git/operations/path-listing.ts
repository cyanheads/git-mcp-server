/**
 * @fileoverview Repository path listing helpers shared by the local-write,
 * sequencer, and remote operations to find the paths an operation will touch
 * before recovery capture: paths that differ between two commits or between
 * the index or working tree and a tree-ish, and every path in a tree-ish.
 * @module services/git/operations/path-listing
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import type { GitRunner } from '../git-runner.js';
import { parseNameStatusZ } from '../parsers/diff.js';

/**
 * Lists repository-relative paths that differ between two sides: two commits or
 * trees (`from`, `to`), or the index (`cached: true`) or working tree against
 * `treeish` — by default `HEAD` for the index and the index for the working
 * tree — limited to `paths` when given. Reads `--name-status` so both sides of
 * a detected rename are listed: an operation applying the diff in either
 * direction writes one side and removes the other, and `--name-only` keeps only
 * the destination. Throws the classified git error when a side fails to
 * resolve, so a recovery capture never mistakes a failed probe for an empty
 * change set.
 */
export async function listDiffPaths(
  root: string,
  sides:
    | { from: string; to: string }
    | { cached: boolean; paths?: readonly string[]; treeish?: string | undefined },
  runner: GitRunner,
  ctx: Context,
): Promise<string[]> {
  const args = ['diff', '--name-status', '-z'];
  if ('from' in sides) {
    args.push('--end-of-options', sides.from, sides.to);
  } else {
    if (sides.cached) args.push('--cached');
    if (sides.treeish !== undefined) args.push('--end-of-options', sides.treeish);
    if (sides.paths !== undefined) args.push('--', ...sides.paths);
  }
  const res = await runner.exec(args, { cwd: root }, ctx);
  return parseNameStatusZ(res.stdout).flatMap((entry) =>
    entry.from !== undefined ? [entry.from, entry.path] : [entry.path],
  );
}

/**
 * Lists all repository-relative file paths present in a tree-ish. Throws the
 * classified git error when it fails to resolve.
 */
export async function listTreePaths(
  root: string,
  treeRef: string,
  runner: GitRunner,
  ctx: Context,
): Promise<string[]> {
  const res = await runner.exec(
    ['ls-tree', '-r', '-z', '--full-tree', '--end-of-options', treeRef],
    { cwd: root },
    ctx,
  );
  const paths: string[] = [];
  for (const token of res.stdout.split('\0')) {
    if (token.length === 0) continue;
    const tabIdx = token.indexOf('\t');
    if (tabIdx !== -1) {
      const filePath = token.slice(tabIdx + 1);
      if (filePath.length > 0) paths.push(filePath);
    }
  }
  return paths;
}
