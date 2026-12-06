/**
 * @fileoverview Status-snapshot comparison for `resetRepository`: the paths
 * whose tracked status entries changed across a mutation.
 * @module services/git/operations/local-write/status-changes
 */

import type { GitStatusResult } from '../../types.js';

/** Builds a signature map of staged, unstaged, and conflicted paths for before/after comparison. */
function statusFingerprintMap(status: GitStatusResult): Map<string, string> {
  const map = new Map<string, string>();
  for (const entry of status.staged) {
    map.set(`S:${entry.path}`, `${entry.change}:${entry.from ?? ''}`);
  }
  for (const entry of status.unstaged) {
    map.set(`U:${entry.path}`, `${entry.change}:${entry.from ?? ''}`);
  }
  for (const entry of status.conflicts) {
    map.set(`C:${entry.path}`, entry.kind);
  }
  return map;
}

/** Computes sorted paths whose tracked status entries changed between two snapshots. */
export function diffStatusChangedPaths(before: GitStatusResult, after: GitStatusResult): string[] {
  const beforeMap = statusFingerprintMap(before);
  const afterMap = statusFingerprintMap(after);
  const changed = new Set<string>();

  for (const [key, val] of beforeMap.entries()) {
    if (afterMap.get(key) !== val) {
      changed.add(key.slice(2));
    }
  }
  for (const [key, val] of afterMap.entries()) {
    if (beforeMap.get(key) !== val) {
      changed.add(key.slice(2));
    }
  }

  return [...changed].sort();
}
