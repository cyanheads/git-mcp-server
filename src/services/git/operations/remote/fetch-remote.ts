/**
 * @fileoverview `git_fetch` domain operation: fetches one configured remote or
 * all remotes after configured-remote and `GIT_BASE_DIR` checks, and reports
 * per-ref changes by diffing `refs/remotes` and `refs/tags` snapshots.
 * @module services/git/operations/remote/fetch-remote
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { type McpError, validationError } from '@cyanheads/mcp-ts-core/errors';
import { classifyGitStderr, getGitRunner, withRepoWriteLock } from '../../git-runner.js';
import type { FailedHook, GitRunResult } from '../../types.js';
import { resolveRepository } from '../../working-directory.js';
import { failedHookOf, hookRejectedError } from '../hook-failure.js';
import { readCurrentBranch } from '../ref-resolution.js';
import { readRemoteConfig } from '../remote-config.js';
import { getRepositoryStatus } from '../repository-status.js';
import { readBranchUpstreamConfig } from './branch-upstream-config.js';
import { assertRemotesContained } from './remote-url-containment.js';

/** Snapshots `refs/remotes` and `refs/tags` into a `ref -> sha` map. */
async function snapshotFetchRefs(root: string, ctx: Context): Promise<Map<string, string>> {
  const runner = getGitRunner();
  const res = await runner.exec(
    ['for-each-ref', '--format=%(refname)%00%(objectname)%00%00', 'refs/remotes', 'refs/tags'],
    { cwd: root, isWrite: false },
    ctx,
  );
  const map = new Map<string, string>();

  for (const rawRecord of res.stdout.split('\0\0')) {
    const trimmed = rawRecord.startsWith('\n')
      ? rawRecord.slice(1)
      : rawRecord.startsWith('\r\n')
        ? rawRecord.slice(2)
        : rawRecord;
    if (trimmed.length === 0) continue;
    const [refName, sha] = trimmed.split('\0');
    if (!refName || !sha) continue;
    // Skip symbolic remote HEAD pointers (e.g., refs/remotes/origin/HEAD).
    if (refName.startsWith('refs/remotes/') && refName.endsWith('/HEAD')) continue;
    map.set(refName, sha);
  }

  return map;
}

/** Change classification for a single fetched ref. */
export type FetchRefChange = 'new' | 'updated' | 'forced' | 'deleted';

/** Per-ref update produced by comparing `for-each-ref` snapshots before and after fetch. */
export interface FetchUpdatedRef {
  change: FetchRefChange;
  from?: string;
  ref: string;
  to?: string;
}

/** Input parameters for `fetchRemote`. */
export interface FetchRemoteInput {
  all?: boolean | undefined;
  branch?: string | undefined;
  depth?: number | undefined;
  path?: string | undefined;
  prune?: boolean | undefined;
  remote?: string | undefined;
  tags?: boolean | undefined;
  unshallow?: boolean | undefined;
}

/** Output payload for `fetchRemote`. */
export interface FetchRemoteResult {
  branch?: {
    ahead: number;
    behind: number;
    upstream: string;
    upstreamGone?: boolean;
  };
  remotes: string[];
  updated: FetchUpdatedRef[];
}

/** Reads the configured upstream remote of the checked-out branch, if any. */
async function readCurrentUpstreamRemote(root: string, ctx: Context): Promise<string | undefined> {
  const branch = await readCurrentBranch(root, ctx);
  return branch === null ? undefined : (await readBranchUpstreamConfig(root, branch, ctx)).remote;
}

/** `hook_rejected` for a fetch whose ref updates a hook refused, naming the remotes and any ref that did move. */
async function refusedFetchError(
  root: string,
  input: FetchRemoteInput,
  fetched: {
    failedHook: FailedHook;
    res: GitRunResult;
    targetRemotes: readonly string[];
    updated: FetchUpdatedRef[];
  },
  ctx: Context,
): Promise<McpError> {
  const { failedHook, res, targetRemotes, updated } = fetched;
  // `git fetch --all` runs one `git fetch … <remote>` per remote.
  const refused = (res.hookTrace?.failed ?? []).map((hook) =>
    hook.nested ? (hook.command.at(-1) ?? '') : (targetRemotes[0] ?? ''),
  );
  const moved =
    updated.length > 0
      ? `Updated before or beside that: ${updated.map(({ ref }) => ref).join(', ')}.`
      : 'No ref was updated.';
  // Fetching the history can finish before the refs are refused, and git then refuses --unshallow.
  const isShallow = input.unshallow
    ? (await getGitRunner().exec(['rev-parse', '--is-shallow-repository'], { cwd: root }, ctx))
        .stdout
    : 'true';
  return hookRejectedError(res, failedHook, {
    command: 'fetch',
    data: { remotes: refused, ...(updated.length > 0 ? { updated } : {}) },
    state: `The hook refused ref updates from ${refused.map((name) => `"${name}"`).join(', ')}. ${moved}`,
    hint: `Fix what data.hookOutput reports, then call git_fetch again with the same input${isShallow.trim() === 'true' ? '' : ' but without unshallow, since the full history is here now'}.`,
  });
}

/**
 * Fetches objects and refs from one configured remote or all remotes,
 * computing ref deltas by diffing `for-each-ref refs/remotes refs/tags`
 * before and after the fetch.
 */
export async function fetchRemote(
  input: FetchRemoteInput,
  ctx: Context,
): Promise<FetchRemoteResult> {
  if (input.all && input.branch !== undefined) {
    throw validationError(
      'Cannot combine all: true with branch; specify a single remote or omit all when fetching one branch.',
      { reason: 'invalid_combination', fields: ['all', 'branch'] },
    );
  }
  if (input.all && input.remote !== undefined) {
    throw validationError(
      'Cannot combine all: true with remote; omit remote to fetch all remotes or set all: false.',
      { reason: 'invalid_combination', fields: ['all', 'remote'] },
    );
  }

  const repo = await resolveRepository(ctx, input.path);
  ctx.enrich({ resolvedRepo: { root: repo.root, source: repo.source } });

  return withRepoWriteLock(repo.root, async () => {
    const runner = getGitRunner();
    const [remoteConfig, upstreamRemote] = await Promise.all([
      readRemoteConfig(repo.root, ctx),
      input.all || input.remote !== undefined
        ? undefined
        : readCurrentUpstreamRemote(repo.root, ctx),
    ]);

    // With no upstream, git reads from the only remote whatever its name, and from origin among several.
    const [onlyRemote, ...otherRemotes] = remoteConfig.remotes;
    const defaultRemote =
      onlyRemote !== undefined && otherRemotes.length === 0 ? onlyRemote.name : 'origin';
    const singleRemote = input.all ? undefined : (input.remote ?? upstreamRemote ?? defaultRemote);
    const targetRemotes =
      singleRemote === undefined ? remoteConfig.remotes.map((r) => r.name) : [singleRemote];
    await assertRemotesContained(repo.root, remoteConfig, targetRemotes, ctx);

    const beforeRefs = await snapshotFetchRefs(repo.root, ctx);

    const fetchArgs: string[] = ['fetch'];
    if (input.all) fetchArgs.push('--all');
    // Always explicit: `remote.<name>.prune` and `.pruneTags` outrank the runner's `fetch.*` pins.
    fetchArgs.push(input.prune ? '--prune' : '--no-prune', '--no-prune-tags');
    if (input.tags) fetchArgs.push('--tags');
    if (input.depth !== undefined) fetchArgs.push(`--depth=${input.depth}`);
    if (input.unshallow) fetchArgs.push('--unshallow');

    if (singleRemote !== undefined) {
      fetchArgs.push('--end-of-options', singleRemote);
      if (input.branch !== undefined) {
        // `+` force-updates the tracking ref like git's default refspec, so a force-pushed branch fetches.
        fetchArgs.push(`+refs/heads/${input.branch}:refs/remotes/${singleRemote}/${input.branch}`);
      }
    }

    ctx.log.info('Fetching from remote(s)', {
      root: repo.root,
      remotes: targetRemotes,
      branch: input.branch,
      prune: Boolean(input.prune),
    });

    const res =
      targetRemotes.length > 0
        ? await runner.exec(
            fetchArgs,
            { cwd: repo.root, isWrite: true, blockingHooks: ['reference-transaction'] },
            ctx,
          )
        : undefined;
    // Another remote failed for its own reason: that error stands, and stderr has both.
    if (res?.hookTrace?.otherFailures) {
      throw classifyGitStderr(res.stderr, { command: 'fetch', exitCode: res.exitCode });
    }

    const [afterRefs, postStatus] = await Promise.all([
      snapshotFetchRefs(repo.root, ctx),
      getRepositoryStatus(repo, ctx, { includeUntracked: false }),
    ]);

    const updated: FetchUpdatedRef[] = [];

    for (const [ref, afterSha] of afterRefs.entries()) {
      const beforeSha = beforeRefs.get(ref);
      if (beforeSha === undefined) {
        updated.push({ ref, change: 'new', to: afterSha });
      } else if (beforeSha !== afterSha) {
        const anc = await runner.exec(
          ['merge-base', '--is-ancestor', '--end-of-options', beforeSha, afterSha],
          { cwd: repo.root, isWrite: false, allowNonZeroExit: [1, 128] },
          ctx,
        );
        updated.push({
          ref,
          change: anc.exitCode === 0 ? 'updated' : 'forced',
          from: beforeSha,
          to: afterSha,
        });
      }
    }

    for (const [ref, beforeSha] of beforeRefs.entries()) {
      if (!afterRefs.has(ref)) {
        updated.push({ ref, change: 'deleted', from: beforeSha });
      }
    }

    updated.sort((a, b) => a.ref.localeCompare(b.ref));

    const failedHook = res !== undefined ? failedHookOf(res) : undefined;
    if (res !== undefined && failedHook !== undefined) {
      const fetched = { failedHook, res, targetRemotes, updated };
      throw await refusedFetchError(repo.root, input, fetched, ctx);
    }

    if (updated.length === 0) {
      ctx.enrich.notice('Already up to date.');
    }

    // git reports no ahead/behind once the upstream ref is gone, hence the zeros beside upstreamGone.
    const branchDivergence =
      postStatus.upstream !== undefined
        ? {
            upstream: postStatus.upstream,
            ahead: postStatus.ahead ?? 0,
            behind: postStatus.behind ?? 0,
            ...(postStatus.upstreamGone ? { upstreamGone: true } : {}),
          }
        : undefined;

    return {
      remotes: targetRemotes,
      updated,
      ...(branchDivergence !== undefined ? { branch: branchDivergence } : {}),
    };
  });
}
