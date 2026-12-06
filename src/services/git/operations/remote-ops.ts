/**
 * @fileoverview Domain operations for remote, initialization, clone, and
 * linked worktree tools (`git_remote`, `git_fetch`, `git_pull`, `git_push`,
 * `git_clone`, `git_init`, `git_worktree`). Enforces `GIT_BASE_DIR`
 * containment, configured-remote verification, credential redaction,
 * per-root write locking, pre-mutation recovery captures, signing fallback,
 * and protected-branch destructive confirmations.
 * @module services/git/operations/remote-ops
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import type { Context } from '@cyanheads/mcp-ts-core';
import { conflict, notFound, validationError } from '@cyanheads/mcp-ts-core/errors';
import { getServerConfig, matchesProtectedBranch } from '@/config/server-config.js';
import { requireDestructiveConfirmation } from '../confirmation.js';
import {
  classifyGitStderr,
  getGitRunner,
  redactCredentials,
  withRepoWriteLock,
} from '../git-runner.js';
import {
  parsePushPorcelain,
  parseRemotesConfigZ,
  parseWorktreeListPorcelain,
} from '../parsers/index.js';
import { captureRef, captureWorkingTreeAndPaths } from '../recovery.js';
import {
  isSigningFailureStderr,
  readCommitSigned,
  readCommitsAllSigned,
  runWithSigningFallback,
} from '../signing.js';
import type {
  ConflictEntry,
  PushUpdate,
  RecoveryEntry,
  RemoteRef,
  RepoSnapshot,
  WorktreeRef,
} from '../types.js';
import {
  assertLocalUrlInsideBaseDir,
  assertPathInsideBaseDir,
  hasSessionStorage,
  resolveRealPathNearestAncestor,
  resolveRepository,
  setSessionWorkingDir,
} from '../working-directory.js';
import { listDiffPaths, listTreePaths } from './local-write-ops.js';
import {
  assertMultiModeFields,
  buildSequencerSuggestions,
  getHeadSha,
  getRecentCommits,
  getRepositoryStatus,
  listConfiguredRemotes,
  type NextToolSuggestion,
  posixShellQuote,
  resolveRefSha,
} from './shared-ops.js';

// --- Shared internal helpers ---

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
async function readBranchUpstreamConfig(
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

/** Snapshots `refs/remotes` and `refs/tags` into a `ref -> sha` map. */
async function snapshotFetchRefs(root: string, ctx: Context): Promise<Map<string, string>> {
  const runner = getGitRunner();
  const res = await runner.exec(
    ['for-each-ref', '--format=%(refname)%00%(objectname)%00%00', 'refs/remotes', 'refs/tags'],
    { cwd: root, isWrite: false, allowNonZeroExit: [128] },
    ctx,
  );
  const map = new Map<string, string>();
  if (res.exitCode !== 0 || res.stdout.length === 0) {
    return map;
  }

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

/** Collects repository-relative file paths changed between two commits or in a tree. */
function listIncomingPaths(
  root: string,
  fromSha: string | null,
  toSha: string,
  ctx: Context,
): Promise<string[]> {
  const runner = getGitRunner();
  return fromSha !== null
    ? listDiffPaths(root, fromSha, toSha, runner, ctx)
    : listTreePaths(root, toSha, runner, ctx);
}

/** Lists all worktrees of the repository using version-gated porcelain output. */
async function listWorktrees(root: string, ctx: Context): Promise<WorktreeRef[]> {
  const runner = getGitRunner();
  const nullSep = runner.getVersion().hasWorktreeNullSep;
  const args = nullSep
    ? ['worktree', 'list', '--porcelain', '-z']
    : ['worktree', 'list', '--porcelain'];
  const res = await runner.exec(args, { cwd: root, isWrite: false }, ctx);
  return parseWorktreeListPorcelain(res.stdout, root, nullSep);
}

/** Returns true if a filesystem path currently exists. */
async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.stat(targetPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Validates raw (unredacted) `fetchUrl` and `pushUrl` entries for every remote
 * named in `remoteNames` against `GIT_BASE_DIR` before `git fetch`/`pull`/`push`.
 */
async function assertConfiguredRemotesInsideBaseDir(
  root: string,
  remoteNames: readonly string[],
  ctx: Context,
): Promise<void> {
  if (getServerConfig().baseDir === undefined || remoteNames.length === 0) {
    return;
  }

  const runner = getGitRunner();
  const res = await runner.exec(
    ['config', '-z', '--get-regexp', '^remote\\.'],
    { cwd: root, isWrite: false, allowNonZeroExit: [1] },
    ctx,
  );
  if (res.exitCode !== 0 || res.stdout.length === 0) {
    return;
  }

  const targetSet = new Set(remoteNames);
  const rawRemotes = parseRemotesConfigZ(res.stdout);
  const urlsToCheck = new Set<string>();

  for (const remote of rawRemotes) {
    if (!targetSet.has(remote.name)) continue;
    if (remote.fetchUrl.length > 0) urlsToCheck.add(remote.fetchUrl);
    if (remote.pushUrl.length > 0) urlsToCheck.add(remote.pushUrl);
  }

  // Also capture multi-valued `remote.<name>.url` / `remote.<name>.pushurl` entries.
  for (const entry of res.stdout.split('\0')) {
    if (entry.length === 0) continue;
    const nlIdx = entry.indexOf('\n');
    if (nlIdx === -1) continue;
    const key = entry.slice(0, nlIdx);
    const value = entry.slice(nlIdx + 1);
    if (!key.startsWith('remote.') || value.length === 0) continue;
    const rest = key.slice('remote.'.length);
    const lastDot = rest.lastIndexOf('.');
    if (lastDot <= 0) continue;
    const remoteName = rest.slice(0, lastDot);
    const prop = rest.slice(lastDot + 1).toLowerCase();
    if (targetSet.has(remoteName) && (prop === 'url' || prop === 'pushurl')) {
      urlsToCheck.add(value);
    }
  }

  for (const rawUrl of urlsToCheck) {
    await assertLocalUrlInsideBaseDir(rawUrl, ctx, root);
  }
}

// --- 1. git_remote ---

/** Input parameters for `manageRemote`. */
export interface ManageRemoteInput {
  mode: 'add' | 'remove' | 'rename' | 'set-url';
  name: string;
  newName?: string | undefined;
  path?: string | undefined;
  push?: boolean | undefined;
  url?: string | undefined;
}

/** Output payload for `manageRemote`. */
export interface ManageRemoteResult {
  mode: 'add' | 'remove' | 'rename' | 'set-url';
  remote?: RemoteRef;
  removed?: {
    fetchUrl: string;
    name: string;
  };
}

/**
 * Adds, removes, renames, or updates URLs for configured git remotes.
 * Enforces flat multi-mode field rules, `GIT_BASE_DIR` containment on local
 * URLs, and credential redaction on returned URLs.
 */
export async function manageRemote(
  input: ManageRemoteInput,
  ctx: Context,
): Promise<ManageRemoteResult> {
  switch (input.mode) {
    case 'add':
      assertMultiModeFields(
        input.mode,
        input as unknown as Record<string, unknown>,
        ['name', 'url'],
        ['path', 'mode', 'name', 'url'],
      );
      break;
    case 'remove':
      assertMultiModeFields(
        input.mode,
        input as unknown as Record<string, unknown>,
        ['name'],
        ['path', 'mode', 'name'],
      );
      break;
    case 'rename':
      assertMultiModeFields(
        input.mode,
        input as unknown as Record<string, unknown>,
        ['name', 'newName'],
        ['path', 'mode', 'name', 'newName'],
      );
      break;
    case 'set-url':
      assertMultiModeFields(
        input.mode,
        input as unknown as Record<string, unknown>,
        ['name', 'url'],
        ['path', 'mode', 'name', 'url', 'push'],
      );
      break;
  }

  if ((input.mode === 'add' || input.mode === 'set-url') && input.url !== undefined) {
    await assertLocalUrlInsideBaseDir(input.url, ctx);
  }

  const repo = await resolveRepository(ctx, input.path);
  ctx.enrich({ resolvedRepo: { root: repo.root, source: repo.source } });

  return withRepoWriteLock(repo.root, async () => {
    const runner = getGitRunner();
    const remotes = await listConfiguredRemotes(repo.root, ctx);
    const existing = remotes.find((r) => r.name === input.name);

    if (input.mode === 'add') {
      const url = input.url ?? '';
      if (existing) {
        throw conflict(`Remote "${input.name}" already exists.`, {
          reason: 'remote_exists',
          name: input.name,
        });
      }

      ctx.log.info('Adding git remote', {
        root: repo.root,
        name: input.name,
        url: redactCredentials(url),
      });
      await runner.exec(
        ['remote', 'add', '--end-of-options', input.name, url],
        { cwd: repo.root, isWrite: true },
        ctx,
      );

      const updated = (await listConfiguredRemotes(repo.root, ctx)).find(
        (r) => r.name === input.name,
      );
      const redactedUrl = redactCredentials(url);
      return {
        mode: 'add',
        remote: updated ?? { name: input.name, fetchUrl: redactedUrl, pushUrl: redactedUrl },
      };
    }

    if (input.mode === 'remove') {
      if (!existing) {
        throw notFound(`Remote "${input.name}" was not found.`, {
          reason: 'remote_not_found',
          name: input.name,
        });
      }

      ctx.log.info('Removing git remote', { root: repo.root, name: input.name });
      await runner.exec(
        ['remote', 'remove', '--end-of-options', input.name],
        { cwd: repo.root, isWrite: true },
        ctx,
      );

      return {
        mode: 'remove',
        removed: {
          name: existing.name,
          fetchUrl: existing.fetchUrl,
        },
      };
    }

    if (input.mode === 'rename') {
      const newName = input.newName ?? '';
      if (!existing) {
        throw notFound(`Remote "${input.name}" was not found.`, {
          reason: 'remote_not_found',
          name: input.name,
        });
      }
      if (newName !== input.name && remotes.some((r) => r.name === newName)) {
        throw conflict(`Remote "${newName}" already exists.`, {
          reason: 'remote_exists',
          name: newName,
        });
      }

      ctx.log.info('Renaming git remote', { root: repo.root, name: input.name, newName });
      await runner.exec(
        ['remote', 'rename', '--end-of-options', input.name, newName],
        { cwd: repo.root, isWrite: true },
        ctx,
      );

      const updated = (await listConfiguredRemotes(repo.root, ctx)).find((r) => r.name === newName);
      return {
        mode: 'rename',
        remote: updated ?? {
          name: newName,
          fetchUrl: existing.fetchUrl,
          pushUrl: existing.pushUrl,
        },
      };
    }

    // mode === 'set-url'
    const url = input.url ?? '';
    if (!existing) {
      throw notFound(`Remote "${input.name}" was not found.`, {
        reason: 'remote_not_found',
        name: input.name,
      });
    }

    ctx.log.info('Updating git remote URL', {
      root: repo.root,
      name: input.name,
      push: Boolean(input.push),
      url: redactCredentials(url),
    });
    const setUrlArgs = ['remote', 'set-url'];
    if (input.push) setUrlArgs.push('--push');
    setUrlArgs.push('--end-of-options', input.name, url);

    await runner.exec(setUrlArgs, { cwd: repo.root, isWrite: true }, ctx);

    const updated = (await listConfiguredRemotes(repo.root, ctx)).find(
      (r) => r.name === input.name,
    );
    const redactedUrl = redactCredentials(url);
    return {
      mode: 'set-url',
      remote: updated ?? {
        name: input.name,
        fetchUrl: input.push ? existing.fetchUrl : redactedUrl,
        pushUrl: redactedUrl,
      },
    };
  });
}

// --- 2. git_fetch ---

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
  };
  remotes: string[];
  updated: FetchUpdatedRef[];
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
    );
  }
  if (input.all && input.remote !== undefined) {
    throw validationError(
      'Cannot combine all: true with remote; omit remote to fetch all remotes or set all: false.',
    );
  }

  const repo = await resolveRepository(ctx, input.path);
  ctx.enrich({ resolvedRepo: { root: repo.root, source: repo.source } });

  return withRepoWriteLock(repo.root, async () => {
    const runner = getGitRunner();
    const [configuredRemotes, initialStatus] = await Promise.all([
      listConfiguredRemotes(repo.root, ctx),
      getRepositoryStatus(repo, ctx, { includeUntracked: false }),
    ]);

    let targetRemotes: string[];
    let singleRemote: string | undefined;

    if (input.all) {
      targetRemotes = configuredRemotes.map((r) => r.name);
    } else {
      let resolvedRemote = input.remote;
      if (resolvedRemote === undefined && initialStatus.branch !== null) {
        const upstream = await readBranchUpstreamConfig(repo.root, initialStatus.branch, ctx);
        resolvedRemote = upstream.remote;
      }
      resolvedRemote ??= 'origin';

      // Enforce configured-remote check so raw URLs or paths never bypass GIT_BASE_DIR.
      if (!configuredRemotes.some((r) => r.name === resolvedRemote)) {
        throw notFound(`Remote "${resolvedRemote}" is not configured in this repository.`, {
          reason: 'remote_not_found',
          remote: resolvedRemote,
        });
      }

      singleRemote = resolvedRemote;
      targetRemotes = [resolvedRemote];
    }

    await assertConfiguredRemotesInsideBaseDir(repo.root, targetRemotes, ctx);

    const beforeRefs = await snapshotFetchRefs(repo.root, ctx);

    const fetchArgs: string[] = ['fetch'];
    if (input.all) fetchArgs.push('--all');
    if (input.prune) fetchArgs.push('--prune');
    if (input.tags) fetchArgs.push('--tags');
    if (input.depth !== undefined) fetchArgs.push(`--depth=${input.depth}`);
    if (input.unshallow) fetchArgs.push('--unshallow');

    if (singleRemote !== undefined) {
      fetchArgs.push('--end-of-options', singleRemote);
      if (input.branch !== undefined) {
        fetchArgs.push(`refs/heads/${input.branch}:refs/remotes/${singleRemote}/${input.branch}`);
      }
    }

    ctx.log.info('Fetching from remote(s)', {
      root: repo.root,
      remotes: targetRemotes,
      branch: input.branch,
      prune: Boolean(input.prune),
    });

    if (targetRemotes.length > 0) {
      await runner.exec(fetchArgs, { cwd: repo.root, isWrite: true }, ctx);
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

    if (updated.length === 0) {
      ctx.enrich.notice('Already up to date.');
    }

    const branchDivergence =
      postStatus.upstream !== undefined
        ? {
            upstream: postStatus.upstream,
            ahead: postStatus.ahead ?? 0,
            behind: postStatus.behind ?? 0,
          }
        : undefined;

    return {
      remotes: targetRemotes,
      updated,
      ...(branchDivergence !== undefined ? { branch: branchDivergence } : {}),
    };
  });
}

// --- 3. git_pull ---

/** Integration strategy for `git_pull`. */
export type PullStrategy = 'ff-only' | 'rebase' | 'merge';

/** Outcome kind for `git_pull`. */
export type PullOutcome = 'up-to-date' | 'fast-forward' | 'rebased' | 'merged' | 'conflicts';

/** Input parameters for `pullRemote`. */
export interface PullRemoteInput {
  branch?: string | undefined;
  path?: string | undefined;
  remote?: string | undefined;
  strategy?: PullStrategy | undefined;
}

/** Output payload for `pullRemote`. */
export interface PullRemoteResult {
  commits: number;
  conflicts?: ConflictEntry[];
  files?: string[];
  head: string | null;
  nextToolSuggestions: NextToolSuggestion[];
  previousHead: string | null;
  recovery?: RecoveryEntry[];
  result: PullOutcome;
  signed?: boolean;
  signingWarning?: string;
}

/**
 * Fetches from the configured upstream (or explicit `remote` / `branch`) and
 * integrates incoming commits using `ff-only`, `rebase`, or `merge`. Captures
 * at-risk untracked/ignored files (and old tip before rebase), applies the
 * server signing policy, and returns conflicts as structured data rather than
 * throwing.
 */
export async function pullRemote(input: PullRemoteInput, ctx: Context): Promise<PullRemoteResult> {
  const strategy: PullStrategy = input.strategy ?? 'ff-only';
  const repo = await resolveRepository(ctx, input.path);
  ctx.enrich({ resolvedRepo: { root: repo.root, source: repo.source } });

  return withRepoWriteLock(repo.root, async () => {
    const runner = getGitRunner();
    const [status, configuredRemotes] = await Promise.all([
      getRepositoryStatus(repo, ctx, { includeUntracked: false }),
      listConfiguredRemotes(repo.root, ctx),
    ]);

    if (status.conflicts.length > 0) {
      throw conflict(
        'Cannot pull while the repository has unresolved conflicts. Resolve or abort the current operation first.',
        {
          reason: 'unresolved_conflicts',
          conflicts: status.conflicts,
        },
      );
    }

    let upstreamRemote: string | undefined;
    let upstreamBranch: string | undefined;
    if (status.branch !== null) {
      const upstream = await readBranchUpstreamConfig(repo.root, status.branch, ctx);
      upstreamRemote = upstream.remote;
      upstreamBranch = upstream.branch;
    }

    const targetRemote = input.remote ?? upstreamRemote;
    const targetBranch = input.branch ?? upstreamBranch;

    if (!targetRemote || !targetBranch) {
      throw validationError(
        'No upstream branch is configured and remote/branch were not both specified.',
        { reason: 'no_upstream' },
      );
    }

    if (!configuredRemotes.some((r) => r.name === targetRemote)) {
      throw notFound(`Remote "${targetRemote}" is not configured in this repository.`, {
        reason: 'remote_not_found',
        remote: targetRemote,
      });
    }

    await assertConfiguredRemotesInsideBaseDir(repo.root, [targetRemote], ctx);

    const previousHead = await getHeadSha(repo.root, ctx);
    const trackingRef = `refs/remotes/${targetRemote}/${targetBranch}`;

    ctx.log.info('Fetching before pull integration', {
      root: repo.root,
      remote: targetRemote,
      branch: targetBranch,
      strategy,
    });

    await runner.exec(
      ['fetch', '--end-of-options', targetRemote, `refs/heads/${targetBranch}:${trackingRef}`],
      { cwd: repo.root, isWrite: true },
      ctx,
    );

    const remoteTipSha =
      (await resolveRefSha(repo.root, trackingRef, ctx)) ??
      (await resolveRefSha(repo.root, 'FETCH_HEAD', ctx));

    if (remoteTipSha === null) {
      throw notFound(
        `Could not resolve fetched branch "${targetRemote}/${targetBranch}" after fetch.`,
        { reason: 'ref_not_found', remote: targetRemote, branch: targetBranch },
      );
    }

    let ahead = 0;
    let behind = 0;

    if (previousHead !== null) {
      if (previousHead === remoteTipSha) {
        return {
          result: 'up-to-date',
          previousHead,
          head: previousHead,
          commits: 0,
          nextToolSuggestions: [],
        };
      }

      const countsRes = await runner.exec(
        [
          'rev-list',
          '--left-right',
          '--count',
          '--end-of-options',
          `${previousHead}...${remoteTipSha}`,
        ],
        { cwd: repo.root, isWrite: false },
        ctx,
      );
      const parts = countsRes.stdout.trim().split(/\s+/);
      ahead = Number.parseInt(parts[0] ?? '0', 10) || 0;
      behind = Number.parseInt(parts[1] ?? '0', 10) || 0;

      if (behind === 0) {
        return {
          result: 'up-to-date',
          previousHead,
          head: previousHead,
          commits: 0,
          nextToolSuggestions: [],
        };
      }

      if (strategy === 'ff-only' && ahead > 0) {
        throw conflict(
          `Local branch has diverged from ${targetRemote}/${targetBranch} (${ahead} ahead, ${behind} behind); fast-forward pull is not possible.`,
          {
            reason: 'diverged',
            ahead,
            behind,
            remote: targetRemote,
            branch: targetBranch,
          },
        );
      }
    } else {
      const countRes = await runner.exec(
        ['rev-list', '--count', '--end-of-options', remoteTipSha],
        { cwd: repo.root, isWrite: false },
        ctx,
      );
      behind = Number.parseInt(countRes.stdout.trim(), 10) || 0;
    }

    // Capture at-risk untracked/ignored paths (and old tip before rebase) before integrating.
    const recovery: RecoveryEntry[] = [];
    const incomingPaths = await listIncomingPaths(repo.root, previousHead, remoteTipSha, ctx);
    if (incomingPaths.length > 0) {
      const filesCapture = await captureWorkingTreeAndPaths({
        root: repo.root,
        gitDir: repo.gitDir,
        tool: 'git_pull',
        mode: strategy,
        includeTracked: false,
        incomingPaths,
        runner,
        ctx,
      });
      if (filesCapture) {
        recovery.push(filesCapture);
      }
    }

    if (strategy === 'rebase' && previousHead !== null && ahead > 0) {
      const tipCapture = await captureRef({
        root: repo.root,
        hash: previousHead,
        kind: 'tip',
        tool: 'git_pull',
        runner,
        ctx,
      });
      recovery.push(tipCapture);
    }

    // Fast-forward path (`ff-only`, unborn repo, or `ahead === 0` with no rewrite needed).
    if (strategy === 'ff-only' || previousHead === null || ahead === 0) {
      await runner.exec(
        ['merge', '--ff-only', '--end-of-options', trackingRef],
        { cwd: repo.root, isWrite: true },
        ctx,
      );

      const newHead = await getHeadSha(repo.root, ctx);
      const files =
        newHead !== null ? await listIncomingPaths(repo.root, previousHead, newHead, ctx) : [];

      return {
        result: 'fast-forward',
        previousHead,
        head: newHead,
        commits: behind,
        files,
        ...(recovery.length > 0 ? { recovery } : {}),
        nextToolSuggestions: [],
      };
    }

    if (strategy === 'merge') {
      const mergeOutcome = await runWithSigningFallback({
        kind: 'commit',
        phase: 'start',
        ctx,
        abortPartial: async () => {
          await runner.exec(
            ['merge', '--abort'],
            { cwd: repo.root, isWrite: true, allowNonZeroExit: [1, 128] },
            ctx,
          );
        },
        run: async (signingFlags) => {
          const res = await runner.exec(
            ['merge', '--no-edit', ...signingFlags, '--end-of-options', trackingRef],
            { cwd: repo.root, isWrite: true, allowNonZeroExit: [1] },
            ctx,
          );

          if (res.exitCode !== 0) {
            if (isSigningFailureStderr(res.stderr)) {
              throw classifyGitStderr(res.stderr, {
                command: 'merge',
                cwd: repo.root,
                exitCode: res.exitCode,
              });
            }

            const conflictStatus = await getRepositoryStatus(repo, ctx, {
              includeUntracked: false,
            });
            if (conflictStatus.conflicts.length > 0) {
              return { conflicted: true as const, conflicts: conflictStatus.conflicts };
            }

            throw classifyGitStderr(res.stderr, {
              command: 'merge',
              cwd: repo.root,
              exitCode: res.exitCode,
            });
          }

          return { conflicted: false as const };
        },
      });

      const newHead = await getHeadSha(repo.root, ctx);

      if (mergeOutcome.result.conflicted) {
        return {
          result: 'conflicts',
          previousHead,
          head: newHead,
          commits: 0,
          conflicts: mergeOutcome.result.conflicts,
          ...(recovery.length > 0 ? { recovery } : {}),
          nextToolSuggestions: buildSequencerSuggestions(
            'merge',
            mergeOutcome.result.conflicts,
            input.path,
          ),
        };
      }

      const [files, signed] = await Promise.all([
        newHead !== null ? listIncomingPaths(repo.root, previousHead, newHead, ctx) : [],
        newHead !== null ? readCommitSigned(repo.root, newHead, runner, ctx) : false,
      ]);

      return {
        result: 'merged',
        previousHead,
        head: newHead,
        commits: behind,
        files,
        signed,
        ...(mergeOutcome.signingWarning !== undefined
          ? { signingWarning: mergeOutcome.signingWarning }
          : {}),
        ...(recovery.length > 0 ? { recovery } : {}),
        nextToolSuggestions: [],
      };
    }

    // strategy === 'rebase' (ahead > 0, behind > 0)
    const rebaseOutcome = await runWithSigningFallback({
      kind: 'commit',
      phase: 'start',
      ctx,
      abortPartial: async () => {
        await runner.exec(
          ['rebase', '--abort'],
          { cwd: repo.root, isWrite: true, allowNonZeroExit: [1, 128] },
          ctx,
        );
      },
      run: async (signingFlags) => {
        const res = await runner.exec(
          ['rebase', ...signingFlags, '--end-of-options', trackingRef],
          { cwd: repo.root, isWrite: true, allowNonZeroExit: [1] },
          ctx,
        );

        if (res.exitCode !== 0) {
          if (isSigningFailureStderr(res.stderr)) {
            throw classifyGitStderr(res.stderr, {
              command: 'rebase',
              cwd: repo.root,
              exitCode: res.exitCode,
            });
          }

          const conflictStatus = await getRepositoryStatus(repo, ctx, {
            includeUntracked: false,
          });
          if (conflictStatus.conflicts.length > 0 || conflictStatus.operation?.kind === 'rebase') {
            return { conflicted: true as const, conflicts: conflictStatus.conflicts };
          }

          throw classifyGitStderr(res.stderr, {
            command: 'rebase',
            cwd: repo.root,
            exitCode: res.exitCode,
          });
        }

        return { conflicted: false as const };
      },
    });

    const newHead = await getHeadSha(repo.root, ctx);

    if (rebaseOutcome.result.conflicted) {
      return {
        result: 'conflicts',
        previousHead,
        head: newHead,
        commits: 0,
        conflicts: rebaseOutcome.result.conflicts,
        ...(recovery.length > 0 ? { recovery } : {}),
        nextToolSuggestions: buildSequencerSuggestions(
          'rebase',
          rebaseOutcome.result.conflicts,
          input.path,
        ),
      };
    }

    let signed: boolean | undefined;
    if (newHead !== null) {
      const replayedRes = await runner.exec(
        ['rev-list', '--end-of-options', `${remoteTipSha}..${newHead}`],
        { cwd: repo.root, isWrite: false },
        ctx,
      );
      const replayedShas = replayedRes.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      if (replayedShas.length > 0) {
        signed = await readCommitsAllSigned(repo.root, replayedShas, runner, ctx);
      }
    }

    const files =
      newHead !== null ? await listIncomingPaths(repo.root, previousHead, newHead, ctx) : [];

    return {
      result: 'rebased',
      previousHead,
      head: newHead,
      commits: behind,
      files,
      ...(signed !== undefined ? { signed } : {}),
      ...(rebaseOutcome.signingWarning !== undefined
        ? { signingWarning: rebaseOutcome.signingWarning }
        : {}),
      ...(recovery.length > 0 ? { recovery } : {}),
      nextToolSuggestions: [],
    };
  });
}

// --- 4. git_push ---

/** Force mode for `git_push`. */
export type PushForceMode = 'none' | 'with-lease' | 'always';

/** Tag pushing mode for `git_push`. */
export type PushTagsMode = 'none' | 'follow' | 'all';

/** Input parameters for `pushRemote`. */
export interface PushRemoteInput {
  branch?: string | undefined;
  confirmed?: boolean | undefined;
  delete?: boolean | undefined;
  dryRun?: boolean | undefined;
  force?: PushForceMode | undefined;
  path?: string | undefined;
  remote?: string | undefined;
  remoteBranch?: string | undefined;
  setUpstream?: boolean | undefined;
  tags?: PushTagsMode | undefined;
}

/** Output payload for `pushRemote`. */
export interface PushRemoteResult {
  dryRun: boolean;
  remote: string;
  remoteMessages?: string[];
  updates: PushUpdate[];
  upstreamSet: boolean;
}

/**
 * Publishes local refs, sets upstream tracking, pushes tags, or deletes a
 * remote branch. Verifies the target remote is configured, gates force-push
 * and delete against `GIT_PROTECTED_BRANCHES` via `requireDestructiveConfirmation`,
 * builds refspecs server-side, and classifies `git push --porcelain` rejections.
 */
export async function pushRemote(input: PushRemoteInput, ctx: Context): Promise<PushRemoteResult> {
  const repo = await resolveRepository(ctx, input.path);
  ctx.enrich({ resolvedRepo: { root: repo.root, source: repo.source } });

  return withRepoWriteLock(repo.root, async () => {
    const runner = getGitRunner();
    const [status, configuredRemotes] = await Promise.all([
      getRepositoryStatus(repo, ctx, { includeUntracked: false }),
      listConfiguredRemotes(repo.root, ctx),
    ]);

    const forceMode: PushForceMode = input.force ?? 'none';
    const tagsMode: PushTagsMode = input.tags ?? 'none';
    const isDelete = input.delete === true;
    const isDryRun = input.dryRun === true;
    const localBranch = input.branch ?? status.branch ?? undefined;

    const upstream =
      localBranch !== undefined ? await readBranchUpstreamConfig(repo.root, localBranch, ctx) : {};

    let targetRemote: string;
    if (input.remote !== undefined) {
      if (!configuredRemotes.some((r) => r.name === input.remote)) {
        throw notFound(`Remote "${input.remote}" is not configured in this repository.`, {
          reason: 'remote_not_found',
          remote: input.remote,
        });
      }
      targetRemote = input.remote;
    } else if (upstream.remote !== undefined) {
      if (!configuredRemotes.some((r) => r.name === upstream.remote)) {
        throw notFound(
          `Upstream remote "${upstream.remote}" is not configured in this repository.`,
          {
            reason: 'remote_not_found',
            remote: upstream.remote,
          },
        );
      }
      targetRemote = upstream.remote;
    } else if (configuredRemotes.some((r) => r.name === 'origin')) {
      targetRemote = 'origin';
    } else {
      throw validationError(
        'No upstream remote is configured and no remote was specified for push.',
        { reason: 'no_upstream' },
      );
    }

    await assertConfiguredRemotesInsideBaseDir(repo.root, [targetRemote], ctx);

    const targetRemoteBranch = input.remoteBranch ?? localBranch;

    if (isDelete && targetRemoteBranch === undefined) {
      throw validationError(
        'Specify remoteBranch or branch to delete on the remote (HEAD is detached).',
        { reason: 'no_upstream' },
      );
    }

    if (!isDelete && localBranch === undefined && tagsMode !== 'all') {
      throw validationError(
        'HEAD is detached and no branch was specified to push; pass branch or set tags to "all".',
        { reason: 'no_upstream' },
      );
    }

    // Confirmation gate for protected-branch force-push/delete or forced tag overwrites (skipped on dryRun).
    const isProtected =
      targetRemoteBranch !== undefined &&
      matchesProtectedBranch(targetRemoteBranch, getServerConfig().protectedBranches);
    const isForcedTagOverwrite = forceMode !== 'none' && tagsMode !== 'none';
    const requiresConfirmation =
      !isDryRun && (((forceMode !== 'none' || isDelete) && isProtected) || isForcedTagOverwrite);

    if (requiresConfirmation) {
      const localBranchSha =
        !isDelete && localBranch !== undefined
          ? ((await resolveRefSha(repo.root, `refs/heads/${localBranch}`, ctx)) ?? '(none)')
          : '(none)';
      const boundTarget = `${repo.root}:${targetRemote}/${targetRemoteBranch ?? '(tags)'}:force=${forceMode}:delete=${String(isDelete)}:tags=${tagsMode}:local=${localBranch ?? '(none)'}:${localBranchSha}`;

      const forceFlag = forceMode === 'with-lease' ? '--force-with-lease' : '--force';
      const tagsFlag =
        tagsMode === 'all' ? ' --tags' : tagsMode === 'follow' ? ' --follow-tags' : '';
      const manualArgs = isDelete
        ? `--delete --end-of-options ${posixShellQuote(targetRemote)} ${posixShellQuote(`refs/heads/${targetRemoteBranch ?? ''}`)}`
        : localBranch !== undefined && targetRemoteBranch !== undefined
          ? `${forceFlag}${tagsFlag} --end-of-options ${posixShellQuote(targetRemote)} ${posixShellQuote(`refs/heads/${localBranch}:refs/heads/${targetRemoteBranch}`)}`
          : `${forceFlag}${tagsFlag} --end-of-options ${posixShellQuote(targetRemote)}`;

      const targetDisplay =
        targetRemoteBranch !== undefined
          ? `${targetRemote}/${targetRemoteBranch}`
          : `${targetRemote} (tags)`;
      const actionLabel = isDelete
        ? 'Delete'
        : isForcedTagOverwrite && !isProtected
          ? `Force-push (${forceMode}, tags=${tagsMode}) to`
          : `Force-push (${forceMode}${tagsMode !== 'none' ? `, tags=${tagsMode}` : ''}) to`;
      const targetKind = isProtected ? 'protected remote branch' : 'remote target';
      const consequence = isProtected
        ? 'This rewrites or removes shared history.'
        : 'This can overwrite existing remote tags.';

      await requireDestructiveConfirmation(ctx, {
        operation: isDelete ? 'git_push:delete' : 'git_push',
        target: boundTarget,
        ...(input.confirmed !== undefined ? { confirmed: input.confirmed } : {}),
        message: `${actionLabel} ${targetKind} "${targetDisplay}" in ${repo.root}? ${consequence}`,
        notConfirmedMessage: `${actionLabel} ${targetKind} "${targetDisplay}" requires explicit confirmation.`,
        declinedMessage: `Confirmation declined; did not ${isDelete ? 'delete' : 'force-push'} ${targetKind} "${targetDisplay}".`,
        fallbackHint: `Run manually: git -C ${posixShellQuote(repo.root)} push ${manualArgs}`,
      });
    }

    const pushArgs: string[] = ['push', '--porcelain'];
    if (isDelete) {
      pushArgs.push('--delete');
    } else {
      if (forceMode === 'with-lease') pushArgs.push('--force-with-lease');
      else if (forceMode === 'always') pushArgs.push('--force');
      if (input.setUpstream) pushArgs.push('--set-upstream');
      if (tagsMode === 'follow') pushArgs.push('--follow-tags');
      else if (tagsMode === 'all') pushArgs.push('--tags');
    }
    if (isDryRun) pushArgs.push('--dry-run');

    pushArgs.push('--end-of-options', targetRemote);

    if (isDelete && targetRemoteBranch !== undefined) {
      pushArgs.push(`refs/heads/${targetRemoteBranch}`);
    } else if (localBranch !== undefined && targetRemoteBranch !== undefined) {
      pushArgs.push(`refs/heads/${localBranch}:refs/heads/${targetRemoteBranch}`);
    }

    ctx.log.info('Pushing refs to remote', {
      root: repo.root,
      remote: targetRemote,
      branch: localBranch,
      remoteBranch: targetRemoteBranch,
      force: forceMode,
      delete: isDelete,
      dryRun: isDryRun,
    });

    const res = await runner.exec(
      pushArgs,
      { cwd: repo.root, isWrite: true, allowNonZeroExit: [1] },
      ctx,
    );

    const parsed = parsePushPorcelain(res.stdout, res.stderr, redactCredentials);

    if (res.exitCode !== 0) {
      if (parsed.rejectionReason !== undefined) {
        const rejectedUpdate = parsed.updates.find((u) => u.result === 'rejected');
        const detail = rejectedUpdate?.reason ?? 'push rejected by remote';
        const errorData = {
          reason: parsed.rejectionReason,
          remote: targetRemote,
          updates: parsed.updates,
          ...(parsed.remoteMessages.length > 0 ? { remoteMessages: parsed.remoteMessages } : {}),
        };

        switch (parsed.rejectionReason) {
          case 'non_fast_forward':
            throw conflict(
              `Push to "${targetRemote}" was rejected (non-fast-forward): ${detail}`,
              errorData,
            );
          case 'lease_rejected':
            throw conflict(
              `Force-with-lease push to "${targetRemote}" was rejected because the remote ref moved: ${detail}`,
              errorData,
            );
          case 'remote_tag_exists':
            throw conflict(
              `Push to "${targetRemote}" was rejected because a pushed tag already exists at a different commit: ${detail}`,
              errorData,
            );
          case 'remote_rejected':
            throw validationError(
              `Push to "${targetRemote}" was rejected by the remote server: ${detail}`,
              errorData,
            );
        }
      }

      throw classifyGitStderr(res.stderr, {
        command: 'push',
        cwd: repo.root,
        exitCode: res.exitCode,
      });
    }

    return {
      remote: targetRemote,
      updates: parsed.updates,
      upstreamSet: Boolean(input.setUpstream && !isDelete && !isDryRun),
      dryRun: isDryRun,
      ...(parsed.remoteMessages.length > 0 ? { remoteMessages: parsed.remoteMessages } : {}),
    };
  });
}

// --- 5. git_clone ---

/** Input parameters for `cloneRepository`. */
export interface CloneRepositoryInput {
  bare?: boolean | undefined;
  branch?: string | undefined;
  depth?: number | undefined;
  mirror?: boolean | undefined;
  path: string;
  setWorkingDir?: boolean | undefined;
  singleBranch?: boolean | undefined;
  url: string;
}

/** Output payload for `cloneRepository`. */
export interface CloneRepositoryResult {
  branch: string | null;
  head: string | null;
  recentCommits: RepoSnapshot['recentCommits'];
  remote: {
    fetchUrl: string;
    name: string;
  };
  root: string;
  workingDirSet: boolean;
}

/**
 * Clones a repository from `url` into `path`, enforcing `GIT_BASE_DIR`
 * containment on both destination and local source URLs, verifying the
 * destination is missing or empty, and optionally activating it as the
 * session working directory.
 */
export async function cloneRepository(
  input: CloneRepositoryInput,
  ctx: Context,
): Promise<CloneRepositoryResult> {
  await assertLocalUrlInsideBaseDir(input.url, ctx);

  const baseDir = getServerConfig().baseDir;
  let targetPath: string;
  if (path.isAbsolute(input.path)) {
    targetPath = input.path;
  } else if (baseDir !== undefined) {
    targetPath = path.resolve(baseDir, input.path);
  } else {
    throw validationError(
      `Clone destination "${input.path}" must be an absolute path when GIT_BASE_DIR is not configured.`,
      { reason: 'path_not_absolute', path: input.path },
    );
  }

  const destination = await assertPathInsideBaseDir(targetPath, ctx);

  // Verify destination does not exist or is an empty directory.
  try {
    const stat = await fs.stat(destination);
    if (!stat.isDirectory()) {
      throw conflict(`Destination "${destination}" already exists and is not a directory.`, {
        reason: 'destination_exists',
        path: destination,
      });
    }
    const entries = await fs.readdir(destination);
    if (entries.length > 0) {
      throw conflict(`Destination directory "${destination}" already exists and is not empty.`, {
        reason: 'destination_exists',
        path: destination,
      });
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }

  const isBare = Boolean(input.bare || input.mirror);
  const cloneArgs: string[] = ['clone'];
  if (input.branch !== undefined) {
    cloneArgs.push('--branch', input.branch);
  }
  if (input.depth !== undefined) {
    cloneArgs.push(`--depth=${input.depth}`);
  }
  if (input.singleBranch) {
    cloneArgs.push('--single-branch');
  }
  if (input.mirror) {
    cloneArgs.push('--mirror');
  } else if (input.bare) {
    cloneArgs.push('--bare');
  }
  cloneArgs.push('--end-of-options', input.url, destination);

  const runner = getGitRunner();
  ctx.log.info('Cloning git repository', {
    url: redactCredentials(input.url),
    destination,
    bare: isBare,
    branch: input.branch,
    depth: input.depth,
  });

  await runner.exec(cloneArgs, { isWrite: true }, ctx);

  const root = await resolveRealPathNearestAncestor(destination);
  await assertPathInsideBaseDir(root, ctx);

  const [head, branchRes, remotes, recentCommits] = await Promise.all([
    getHeadSha(root, ctx),
    runner.exec(
      ['symbolic-ref', '--short', 'HEAD'],
      { cwd: root, isWrite: false, allowNonZeroExit: [1, 128] },
      ctx,
    ),
    listConfiguredRemotes(root, ctx),
    getRecentCommits(root, 3, ctx),
  ]);

  const branch = branchRes.exitCode === 0 ? branchRes.stdout.trim() || null : null;
  const originRemote = remotes.find((r) => r.name === 'origin');
  const fetchUrl = originRemote ? originRemote.fetchUrl : redactCredentials(input.url);

  const wantSetWorkingDir = input.setWorkingDir ?? true;
  let workingDirSet = false;
  if (wantSetWorkingDir) {
    if (isBare) {
      ctx.enrich.notice(
        'Skipped setting the session working directory because the cloned repository is bare.',
      );
    } else if (!hasSessionStorage(ctx)) {
      ctx.enrich.notice(
        'Skipped setting the session working directory because this HTTP connection has no session; pass path on subsequent calls.',
      );
    } else {
      await setSessionWorkingDir(ctx, root);
      workingDirSet = true;
    }
  }

  ctx.enrich({ resolvedRepo: { root, source: 'argument' } });

  return {
    root,
    branch,
    head,
    remote: { name: 'origin', fetchUrl },
    workingDirSet,
    recentCommits,
  };
}

// --- 6. git_init ---

/** Input parameters for `initRepository`. */
export interface InitRepositoryInput {
  bare?: boolean | undefined;
  initialBranch?: string | undefined;
  path: string;
  setWorkingDir?: boolean | undefined;
}

/** Output payload for `initRepository`. */
export interface InitRepositoryResult {
  bare: boolean;
  branch: string;
  reinitialized: boolean;
  root: string;
  workingDirSet: boolean;
}

/**
 * Initializes a new git repository (or safely re-initializes an existing one)
 * after verifying parent directory existence and `GIT_BASE_DIR` containment.
 */
export async function initRepository(
  input: InitRepositoryInput,
  ctx: Context,
): Promise<InitRepositoryResult> {
  const initialBranch = input.initialBranch ?? 'main';
  const isBare = input.bare === true;
  const baseDir = getServerConfig().baseDir;

  const rawTarget = path.isAbsolute(input.path)
    ? input.path
    : baseDir !== undefined
      ? path.resolve(baseDir, input.path)
      : path.resolve(input.path);

  const resolvedTarget = await assertPathInsideBaseDir(rawTarget, ctx);

  // Verify the directory exists, or that its parent directory exists.
  let targetExists = false;
  try {
    const stat = await fs.stat(resolvedTarget);
    if (!stat.isDirectory()) {
      throw validationError(
        `Target path "${resolvedTarget}" already exists and is not a directory.`,
        {
          path: resolvedTarget,
        },
      );
    }
    targetExists = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
    const parentDir = path.dirname(resolvedTarget);
    try {
      const parentStat = await fs.stat(parentDir);
      if (!parentStat.isDirectory()) {
        throw notFound(`Parent path "${parentDir}" is not a directory.`, {
          reason: 'path_not_found',
          path: parentDir,
        });
      }
    } catch (parentErr) {
      if ((parentErr as NodeJS.ErrnoException).code === 'ENOENT') {
        throw notFound(
          `Parent directory "${parentDir}" does not exist.`,
          { reason: 'path_not_found', path: parentDir },
          { cause: parentErr },
        );
      }
      throw parentErr;
    }
  }

  // Detect whether this path already contains a git repository before running `git init`.
  let reinitialized = false;
  if (targetExists) {
    if (isBare) {
      const [hasHead, hasObjects] = await Promise.all([
        pathExists(path.join(resolvedTarget, 'HEAD')),
        pathExists(path.join(resolvedTarget, 'objects')),
      ]);
      reinitialized = hasHead && hasObjects;
    } else {
      reinitialized = await pathExists(path.join(resolvedTarget, '.git'));
    }
  }

  const runner = getGitRunner();
  const version = runner.getVersion();
  const supportsInitialBranchFlag =
    version.major > 2 || (version.major === 2 && version.minor >= 28);

  const initArgs: string[] = ['init', '--quiet'];
  if (isBare) initArgs.push('--bare');
  if (supportsInitialBranchFlag) {
    initArgs.push(`--initial-branch=${initialBranch}`);
  }
  initArgs.push('--', resolvedTarget);

  ctx.log.info('Initializing git repository', {
    target: resolvedTarget,
    initialBranch,
    bare: isBare,
    reinitialized,
  });

  await runner.exec(initArgs, { isWrite: true }, ctx);

  const root = await resolveRealPathNearestAncestor(resolvedTarget);
  await assertPathInsideBaseDir(root, ctx);

  // Fallback for git 2.24–2.27 (before `--initial-branch` existed) on fresh repos.
  if (!supportsInitialBranchFlag && !reinitialized) {
    await runner.exec(
      ['symbolic-ref', 'HEAD', `refs/heads/${initialBranch}`],
      { cwd: root, isWrite: true },
      ctx,
    );
  }

  const branchRes = await runner.exec(
    ['symbolic-ref', '--short', 'HEAD'],
    { cwd: root, isWrite: false, allowNonZeroExit: [1, 128] },
    ctx,
  );
  const actualBranch =
    branchRes.exitCode === 0 ? branchRes.stdout.trim() || initialBranch : initialBranch;

  const wantSetWorkingDir = input.setWorkingDir ?? true;
  let workingDirSet = false;
  if (wantSetWorkingDir) {
    if (isBare) {
      ctx.enrich.notice(
        'Skipped setting the session working directory because the initialized repository is bare.',
      );
    } else if (!hasSessionStorage(ctx)) {
      ctx.enrich.notice(
        'Skipped setting the session working directory because this HTTP connection has no session; pass path on subsequent calls.',
      );
    } else {
      await setSessionWorkingDir(ctx, root);
      workingDirSet = true;
    }
  }

  ctx.enrich({ resolvedRepo: { root, source: 'argument' } });

  return {
    root,
    branch: actualBranch,
    bare: isBare,
    reinitialized,
    workingDirSet,
  };
}

// --- 7. git_worktree ---

/** Input parameters for `manageWorktree`. */
export interface ManageWorktreeInput {
  branch?: string | undefined;
  commitish?: string | undefined;
  detach?: boolean | undefined;
  dryRun?: boolean | undefined;
  force?: boolean | undefined;
  lock?: boolean | undefined;
  mode: 'add' | 'remove' | 'move' | 'prune';
  newPath?: string | undefined;
  path?: string | undefined;
  worktreePath?: string | undefined;
}

/** Output payload for `manageWorktree`. */
export interface ManageWorktreeResult {
  mode: 'add' | 'remove' | 'move' | 'prune';
  moved?: {
    from: string;
    to: string;
  };
  pruned?: string[];
  recovery?: RecoveryEntry[];
  removed?: string;
  worktree?: {
    branch?: string;
    head: string;
    path: string;
  };
}

/** Finds a worktree entry by matching its resolved real path. */
async function findWorktreeByPath(
  worktrees: readonly WorktreeRef[],
  targetRealPath: string,
): Promise<WorktreeRef | undefined> {
  const normalizedTarget = await resolveRealPathNearestAncestor(targetRealPath);
  for (const wt of worktrees) {
    const wtReal = await resolveRealPathNearestAncestor(wt.path);
    if (wtReal === normalizedTarget) {
      return wt;
    }
  }
  return undefined;
}

/**
 * Adds, removes, moves, or prunes linked git worktrees. Enforces flat
 * multi-mode rules, `GIT_BASE_DIR` containment on all worktree paths, and
 * pre-removal recovery capture of tracked + untracked files when `force: true`.
 */
export async function manageWorktree(
  input: ManageWorktreeInput,
  ctx: Context,
): Promise<ManageWorktreeResult> {
  switch (input.mode) {
    case 'add':
      assertMultiModeFields(
        input.mode,
        input as unknown as Record<string, unknown>,
        ['worktreePath'],
        ['path', 'mode', 'worktreePath', 'branch', 'commitish', 'detach', 'lock'],
      );
      if (input.branch !== undefined && input.detach) {
        throw validationError('Cannot combine branch with detach: true when adding a worktree.', {
          reason: 'invalid_combination',
          fields: ['branch', 'detach'],
          mode: 'add',
        });
      }
      break;
    case 'remove':
      assertMultiModeFields(
        input.mode,
        input as unknown as Record<string, unknown>,
        ['worktreePath'],
        ['path', 'mode', 'worktreePath', 'force'],
      );
      break;
    case 'move':
      assertMultiModeFields(
        input.mode,
        input as unknown as Record<string, unknown>,
        ['worktreePath', 'newPath'],
        ['path', 'mode', 'worktreePath', 'newPath'],
      );
      break;
    case 'prune':
      assertMultiModeFields(
        input.mode,
        input as unknown as Record<string, unknown>,
        [],
        ['path', 'mode', 'dryRun'],
      );
      break;
  }

  const repo = await resolveRepository(ctx, input.path);
  ctx.enrich({ resolvedRepo: { root: repo.root, source: repo.source } });

  return withRepoWriteLock(repo.root, async () => {
    const runner = getGitRunner();

    if (input.mode === 'add') {
      const rawWtPath = input.worktreePath ?? '';
      const resolvedWtPath = await assertPathInsideBaseDir(
        path.isAbsolute(rawWtPath) ? rawWtPath : path.resolve(repo.root, rawWtPath),
        ctx,
      );

      if (await pathExists(resolvedWtPath)) {
        throw conflict(`Worktree destination "${resolvedWtPath}" already exists.`, {
          reason: 'path_exists',
          path: resolvedWtPath,
        });
      }

      if (input.branch !== undefined) {
        const existingBranch = await resolveRefSha(repo.root, `refs/heads/${input.branch}`, ctx);
        if (existingBranch !== null) {
          throw conflict(`Branch "${input.branch}" already exists.`, {
            reason: 'branch_exists',
            branch: input.branch,
          });
        }
      }

      const addArgs: string[] = ['worktree', 'add'];
      if (input.detach) addArgs.push('--detach');
      if (input.lock) addArgs.push('--lock');
      if (input.branch !== undefined) addArgs.push('-b', input.branch);
      addArgs.push('--', resolvedWtPath);
      if (input.commitish !== undefined) addArgs.push(input.commitish);

      ctx.log.info('Adding linked git worktree', {
        root: repo.root,
        worktreePath: resolvedWtPath,
        branch: input.branch,
        commitish: input.commitish,
        detach: Boolean(input.detach),
      });

      const res = await runner.exec(
        addArgs,
        { cwd: repo.root, isWrite: true, allowNonZeroExit: [1, 128] },
        ctx,
      );

      if (res.exitCode !== 0) {
        const lower = res.stderr.toLowerCase();
        if (
          lower.includes('already used by worktree') ||
          lower.includes('already checked out at')
        ) {
          throw conflict(
            `Branch "${input.commitish ?? input.branch ?? ''}" is already checked out in another worktree: ${redactCredentials(res.stderr.trim())}`,
            {
              reason: 'branch_checked_out',
              ...(input.commitish !== undefined ? { branch: input.commitish } : {}),
            },
          );
        }
        if (lower.includes('a branch named') && lower.includes('already exists')) {
          throw conflict(`Branch "${input.branch ?? ''}" already exists.`, {
            reason: 'branch_exists',
            ...(input.branch !== undefined ? { branch: input.branch } : {}),
          });
        }
        if (lower.includes('already exists')) {
          throw conflict(`Worktree destination "${resolvedWtPath}" already exists.`, {
            reason: 'path_exists',
            path: resolvedWtPath,
          });
        }
        throw classifyGitStderr(res.stderr, {
          command: 'worktree',
          cwd: repo.root,
          exitCode: res.exitCode,
        });
      }

      const finalWtPath = await resolveRealPathNearestAncestor(resolvedWtPath);
      const worktrees = await listWorktrees(repo.root, ctx);
      const created = await findWorktreeByPath(worktrees, finalWtPath);

      const wtHead =
        created?.head && created.head.length > 0
          ? created.head
          : ((await getHeadSha(finalWtPath, ctx)) ?? '');
      const wtPath = created?.path ?? finalWtPath;
      const wtBranch = created?.branch;

      ctx.enrich.notice(
        `Pass path: "${wtPath}" on subsequent tool calls so this worktree stays isolated from the main working tree's index.`,
      );

      return {
        mode: 'add',
        worktree: {
          path: wtPath,
          head: wtHead,
          ...(wtBranch !== undefined ? { branch: wtBranch } : {}),
        },
      };
    }

    if (input.mode === 'remove') {
      const rawWtPath = input.worktreePath ?? '';
      const resolvedWtPath = await assertPathInsideBaseDir(
        path.isAbsolute(rawWtPath) ? rawWtPath : path.resolve(repo.root, rawWtPath),
        ctx,
      );

      const worktrees = await listWorktrees(repo.root, ctx);
      const targetWt = await findWorktreeByPath(worktrees, resolvedWtPath);
      if (!targetWt) {
        throw notFound(`Worktree "${resolvedWtPath}" was not found.`, {
          reason: 'worktree_not_found',
          path: resolvedWtPath,
        });
      }

      const recovery: RecoveryEntry[] = [];
      if (input.force && (await pathExists(targetWt.path))) {
        // Resolve the worktree's own gitDir (where its index lives) and capture
        // tracked changes + non-ignored untracked files into the shared object store.
        const gitDirRes = await runner.exec(
          ['rev-parse', '--git-dir'],
          { cwd: targetWt.path, isWrite: false },
          ctx,
        );
        const wtGitDir = await resolveRealPathNearestAncestor(
          path.resolve(targetWt.path, gitDirRes.stdout.trim() || '.git'),
        );
        await assertPathInsideBaseDir(wtGitDir, ctx);

        const [wtStatus, untrackedRes] = await Promise.all([
          getRepositoryStatus(
            { root: targetWt.path, gitDir: wtGitDir, bare: false, source: 'argument' },
            ctx,
            { includeUntracked: false },
          ),
          runner.exec(
            ['ls-files', '-o', '--exclude-standard', '-z'],
            { cwd: targetWt.path, isWrite: false },
            ctx,
          ),
        ]);

        const untrackedPaths = untrackedRes.stdout.split('\0').filter((p) => p.length > 0);
        const hasTrackedChanges =
          wtStatus.staged.length > 0 ||
          wtStatus.unstaged.length > 0 ||
          wtStatus.conflicts.length > 0;

        if (hasTrackedChanges || untrackedPaths.length > 0) {
          const capture = await captureWorkingTreeAndPaths({
            root: targetWt.path,
            gitDir: wtGitDir,
            tool: 'git_worktree',
            mode: 'remove',
            includeTracked: true,
            explicitUntrackedPaths: untrackedPaths,
            runner,
            ctx,
          });
          if (capture) {
            recovery.push(capture);
          }
        }
      }

      const removeArgs: string[] = ['worktree', 'remove'];
      if (input.force) removeArgs.push('--force');
      removeArgs.push('--', targetWt.path);

      ctx.log.info('Removing linked git worktree', {
        root: repo.root,
        worktreePath: targetWt.path,
        force: Boolean(input.force),
      });

      const res = await runner.exec(
        removeArgs,
        { cwd: repo.root, isWrite: true, allowNonZeroExit: [1, 128] },
        ctx,
      );

      if (res.exitCode !== 0) {
        const lower = res.stderr.toLowerCase();
        if (
          lower.includes('modified or untracked files') ||
          lower.includes('contains submodules')
        ) {
          throw conflict(
            `Worktree "${targetWt.path}" has uncommitted or untracked changes: ${redactCredentials(res.stderr.trim())}`,
            { reason: 'worktree_dirty', path: targetWt.path },
          );
        }
        if (lower.includes('is not a working tree')) {
          throw notFound(`Worktree "${targetWt.path}" was not found.`, {
            reason: 'worktree_not_found',
            path: targetWt.path,
          });
        }
        throw classifyGitStderr(res.stderr, {
          command: 'worktree',
          cwd: repo.root,
          exitCode: res.exitCode,
        });
      }

      return {
        mode: 'remove',
        removed: targetWt.path,
        ...(recovery.length > 0 ? { recovery } : {}),
      };
    }

    if (input.mode === 'move') {
      const rawWtPath = input.worktreePath ?? '';
      const rawNewPath = input.newPath ?? '';
      const [resolvedWtPath, resolvedNewPath] = await Promise.all([
        assertPathInsideBaseDir(
          path.isAbsolute(rawWtPath) ? rawWtPath : path.resolve(repo.root, rawWtPath),
          ctx,
        ),
        assertPathInsideBaseDir(
          path.isAbsolute(rawNewPath) ? rawNewPath : path.resolve(repo.root, rawNewPath),
          ctx,
        ),
      ]);

      const worktrees = await listWorktrees(repo.root, ctx);
      const targetWt = await findWorktreeByPath(worktrees, resolvedWtPath);
      if (!targetWt) {
        throw notFound(`Worktree "${resolvedWtPath}" was not found.`, {
          reason: 'worktree_not_found',
          path: resolvedWtPath,
        });
      }

      if (await pathExists(resolvedNewPath)) {
        throw conflict(`Destination path "${resolvedNewPath}" already exists.`, {
          reason: 'path_exists',
          path: resolvedNewPath,
        });
      }

      ctx.log.info('Moving linked git worktree', {
        root: repo.root,
        from: targetWt.path,
        to: resolvedNewPath,
      });

      const res = await runner.exec(
        ['worktree', 'move', '--', targetWt.path, resolvedNewPath],
        { cwd: repo.root, isWrite: true, allowNonZeroExit: [1, 128] },
        ctx,
      );

      if (res.exitCode !== 0) {
        const lower = res.stderr.toLowerCase();
        if (lower.includes('already exists')) {
          throw conflict(`Destination path "${resolvedNewPath}" already exists.`, {
            reason: 'path_exists',
            path: resolvedNewPath,
          });
        }
        if (lower.includes('is not a working tree')) {
          throw notFound(`Worktree "${targetWt.path}" was not found.`, {
            reason: 'worktree_not_found',
            path: targetWt.path,
          });
        }
        throw classifyGitStderr(res.stderr, {
          command: 'worktree',
          cwd: repo.root,
          exitCode: res.exitCode,
        });
      }

      const finalNewPath = await resolveRealPathNearestAncestor(resolvedNewPath);
      return {
        mode: 'move',
        moved: {
          from: targetWt.path,
          to: finalNewPath,
        },
      };
    }

    // mode === 'prune'
    const isDryRun = input.dryRun === true;
    const beforeWorktrees = await listWorktrees(repo.root, ctx);

    ctx.log.info('Pruning stale worktree entries', {
      root: repo.root,
      dryRun: isDryRun,
    });

    if (isDryRun) {
      await runner.exec(
        ['worktree', 'prune', '--dry-run'],
        { cwd: repo.root, isWrite: false },
        ctx,
      );
      const pruned = beforeWorktrees.filter((w) => w.prunable && !w.locked).map((w) => w.path);
      return {
        mode: 'prune',
        pruned,
      };
    }

    await runner.exec(['worktree', 'prune'], { cwd: repo.root, isWrite: true }, ctx);
    const afterWorktrees = await listWorktrees(repo.root, ctx);
    const remainingPaths = new Set(afterWorktrees.map((w) => path.resolve(w.path)));
    const pruned = beforeWorktrees
      .filter((w) => !remainingPaths.has(path.resolve(w.path)))
      .map((w) => w.path);

    return {
      mode: 'prune',
      pruned,
    };
  });
}
