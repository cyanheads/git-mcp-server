/**
 * @fileoverview Remote-tracking branches a bare branch name matches, resolved
 * the way `git switch` and `git worktree add` guess one: through each remote's
 * fetch refspec, then `checkout.defaultRemote`.
 * @module services/git/operations/tracking-branches
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { conflict, type McpError } from '@cyanheads/mcp-ts-core/errors';
import { getGitRunner } from '../git-runner.js';

/** A branch name no repository is expected to configure, carrying the lookup's own upstream settings. */
const PROBE_BRANCH = 'git-mcp-server-upstream-probe';

/** Remote-tracking branches matching a name, each in git's shortest unambiguous form. */
export interface TrackingBranches {
  /** One per remote that has the branch, in `git remote` order. */
  candidates: string[];
  /** The candidate git checks out for the bare name, or `null` when it refuses to choose. */
  guess: string | null;
}

/**
 * Finds the remote-tracking branches git considers for `name`. Each remote is
 * asked for the upstream a branch merging `refs/heads/<name>` from it would
 * have, so git applies its own refspecs, custom and negative ones included.
 */
export async function findTrackingBranches(
  root: string,
  name: string,
  ctx: Context,
): Promise<TrackingBranches> {
  const runner = getGitRunner();
  const remotes = (await runner.exec(['remote'], { cwd: root }, ctx)).stdout
    .split('\n')
    .filter((remote) => remote.length > 0);
  const upstreams = await Promise.all(
    remotes.map(async (remote) => {
      const res = await runner.exec(
        ['rev-parse', '--verify', '--quiet', '--abbrev-ref=strict', `${PROBE_BRANCH}@{upstream}`],
        {
          cwd: root,
          allowNonZeroExit: [1, 128],
          configOverrides: {
            [`branch.${PROBE_BRANCH}.remote`]: remote,
            [`branch.${PROBE_BRANCH}.merge`]: `refs/heads/${name}`,
          },
        },
        ctx,
      );
      return res.exitCode === 0 ? res.stdout.trim() : '';
    }),
  );
  const candidates = upstreams.filter((upstream) => upstream.length > 0);
  if (candidates.length <= 1) return { candidates, guess: candidates[0] ?? null };

  const configured = await runner.exec(
    ['config', '--get', 'checkout.defaultRemote'],
    { cwd: root, allowNonZeroExit: [1] },
    ctx,
  );
  const preferred = upstreams[remotes.indexOf(configured.stdout.replace(/\r?\n$/, ''))];
  return { candidates, guess: preferred ? preferred : null };
}

/** Quotes candidates for an error message. */
export function quoteCandidates(candidates: readonly string[]): string {
  return candidates.map((candidate) => `"${candidate}"`).join(', ');
}

/** The `ambiguous_branch` error for a name git refused to guess, with `data.candidates`. */
export function ambiguousBranchError(name: string, candidates: readonly string[]): McpError {
  return conflict(
    `No local branch is named "${name}", and ${candidates.length} remote-tracking branches match it: ${quoteCandidates(candidates)}.`,
    { reason: 'ambiguous_branch', target: name, candidates },
  );
}
