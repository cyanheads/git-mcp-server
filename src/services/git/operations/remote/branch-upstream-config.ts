/**
 * @fileoverview Reads a local branch's configured upstream remote and branch
 * (`branch.<name>.remote` / `branch.<name>.merge`) for `git_fetch`,
 * `git_pull`, and `git_push` target resolution.
 * @module services/git/operations/remote/branch-upstream-config
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { getGitRunner } from '../../git-runner.js';

/** Reads a single git config key, returning `undefined` when unset. */
async function readGitConfigValue(
  root: string,
  key: string,
  ctx: Context,
): Promise<string | undefined> {
  const runner = getGitRunner();
  const res = await runner.exec(
    ['config', '--get', '--', key],
    { cwd: root, isWrite: false, allowNonZeroExit: [1] },
    ctx,
  );
  if (res.exitCode !== 0) return undefined;
  const trimmed = res.stdout.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Reads the configured upstream remote and short branch name for `localBranch`. */
export async function readBranchUpstreamConfig(
  root: string,
  localBranch: string,
  ctx: Context,
): Promise<{ branch?: string; remote?: string }> {
  const [remote, rawMerge] = await Promise.all([
    readGitConfigValue(root, `branch.${localBranch}.remote`, ctx),
    readGitConfigValue(root, `branch.${localBranch}.merge`, ctx),
  ]);

  let branch: string | undefined;
  if (rawMerge !== undefined) {
    branch = rawMerge.startsWith('refs/heads/') ? rawMerge.slice('refs/heads/'.length) : rawMerge;
  }

  return {
    ...(remote !== undefined ? { remote } : {}),
    ...(branch !== undefined && branch.length > 0 ? { branch } : {}),
  };
}
