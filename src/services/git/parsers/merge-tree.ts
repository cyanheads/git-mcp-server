/**
 * @fileoverview Pure parser for `git merge-tree --write-tree --name-only -z`
 * non-mutating merge conflict previews (git ≥ 2.38).
 * @module services/git/parsers/merge-tree
 */

import type { MergeTreePreview } from '../types.js';

/**
 * Parses `git merge-tree --write-tree --name-only -z HEAD <ref>` output.
 *
 * Output layout under `-z`:
 * - Exit 0 (clean): `<tree-oid>\0`
 * - Exit 1 (conflicts): `<tree-oid>\0<file1>\0<file2>\0\0<informational messages...>`
 */
export function parseMergeTreeOutput(stdout: string, exitCode: number): MergeTreePreview {
  if (stdout.length === 0) {
    return {
      wouldConflict: exitCode === 1,
      conflicts: [],
    };
  }

  const tokens = stdout.split('\0');
  const first = (tokens[0] ?? '').trim();
  const treeHash = /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(first) ? first : undefined;

  if (exitCode === 0) {
    return {
      wouldConflict: false,
      ...(treeHash !== undefined ? { treeHash } : {}),
      conflicts: [],
    };
  }

  const conflicts: string[] = [];
  const seen = new Set<string>();
  const startIdx = treeHash !== undefined ? 1 : 0;

  for (let i = startIdx; i < tokens.length; i += 1) {
    const token = tokens[i];
    // An empty token terminates the conflicted filename list before messages.
    if (token === undefined || token.length === 0) break;
    if (!seen.has(token)) {
      seen.add(token);
      conflicts.push(token);
    }
  }

  return {
    wouldConflict: exitCode === 1 || conflicts.length > 0,
    ...(treeHash !== undefined ? { treeHash } : {}),
    conflicts,
  };
}
