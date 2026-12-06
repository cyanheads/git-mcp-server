/**
 * @fileoverview Filesystem existence check shared by sequencer detection
 * (git-dir marker paths), `git_init` (reinit detection), and `git_worktree`
 * (destination and removal checks).
 * @module services/git/path-exists
 */

import fs from 'node:fs/promises';

/** Returns true if a filesystem path currently exists (following symlinks). */
export async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.stat(targetPath);
    return true;
  } catch {
    return false;
  }
}
