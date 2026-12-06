/**
 * @fileoverview Shared git domain helpers consumed across read, write,
 * sequencer, and remote operations: status gathering, compact status counts,
 * orientation snapshots, sequencer conflict suggestions, ref resolution, and
 * flat multi-mode argument validation.
 * @module services/git/operations/shared-ops
 */

import type { Context, nextToolSuggestionSchema, z } from '@cyanheads/mcp-ts-core';
import { validationError } from '@cyanheads/mcp-ts-core/errors';
import { getServerConfig } from '@/config/server-config.js';
import { getGitRunner, redactCredentials } from '../git-runner.js';
import {
  buildLogFormat,
  detectInProgressOperation,
  parseLogOutput,
  parseRemotesConfigZ,
  parseStatusPorcelainV2,
  parseTagsForEachRef,
  TAG_FOR_EACH_REF_FORMAT,
} from '../parsers/index.js';
import type {
  ConflictEntry,
  GitStatusResult,
  InProgressOperationKind,
  RemoteRef,
  RepoSnapshot,
  ResolvedRepo,
} from '../types.js';

/** Canonical next-tool suggestion shape from `@cyanheads/mcp-ts-core`. */
export type NextToolSuggestion = z.infer<typeof nextToolSuggestionSchema>;

/** Single-quotes an arbitrary value for safe POSIX `/bin/sh` interpolation. */
export function posixShellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Compact working-tree counts embedded in mutation results. */
export interface StatusCounts {
  branch: string | null;
  isClean: boolean;
  stagedCount: number;
  unstagedCount: number;
  untrackedCount: number;
}

/** Converts a full `GitStatusResult` into compact post-operation status counts. */
export function toStatusCounts(status: GitStatusResult): StatusCounts {
  return {
    branch: status.branch,
    isClean: status.isClean,
    stagedCount: status.staged.length,
    unstagedCount: status.unstaged.length,
    untrackedCount: status.untracked.length,
  };
}

/**
 * Resolves a git ref to its full commit/object SHA, returning `null` when the
 * ref does not exist (such as `HEAD` in an unborn repository).
 */
export async function resolveRefSha(
  root: string,
  ref: string,
  ctx: Context,
): Promise<string | null> {
  const runner = getGitRunner();
  const res = await runner.exec(
    ['rev-parse', '--verify', '--end-of-options', ref],
    { cwd: root, allowNonZeroExit: [1, 128] },
    ctx,
  );
  if (res.exitCode !== 0) return null;
  const sha = res.stdout.trim();
  return sha.length > 0 ? sha : null;
}

/** Returns the current `HEAD` commit SHA, or `null` in an unborn repository. */
export function getHeadSha(root: string, ctx: Context): Promise<string | null> {
  return resolveRefSha(root, 'HEAD^{commit}', ctx);
}

/** Lists configured remotes via `git config -z --get-regexp '^remote\.'` with redacted URLs. */
export async function listConfiguredRemotes(root: string, ctx: Context): Promise<RemoteRef[]> {
  const runner = getGitRunner();
  const res = await runner.exec(
    ['config', '-z', '--get-regexp', '^remote\\.'],
    { cwd: root, allowNonZeroExit: [1] },
    ctx,
  );
  if (res.exitCode !== 0 || res.stdout.length === 0) {
    return [];
  }
  return parseRemotesConfigZ(res.stdout, redactCredentials);
}

/**
 * Fetches working-tree status, stash count, and active sequencer operation in
 * parallel. Bare repositories return branch/head metadata with empty tree lists.
 */
export async function getRepositoryStatus(
  repo: ResolvedRepo,
  ctx: Context,
  options: { includeUntracked?: boolean } = {},
): Promise<GitStatusResult> {
  const runner = getGitRunner();
  const includeUntracked = options.includeUntracked ?? true;

  if (repo.bare) {
    const [headSha, branchRes] = await Promise.all([
      getHeadSha(repo.root, ctx),
      runner.exec(
        ['symbolic-ref', '--short', 'HEAD'],
        { cwd: repo.root, allowNonZeroExit: [1, 128] },
        ctx,
      ),
    ]);
    const branch = branchRes.exitCode === 0 ? branchRes.stdout.trim() || null : null;
    return {
      branch,
      head: headSha,
      isClean: true,
      staged: [],
      unstaged: [],
      untracked: [],
      conflicts: [],
      stashCount: 0,
    };
  }

  const statusArgs = ['status', '--porcelain=v2', '--branch', '-z'];
  if (!includeUntracked) {
    statusArgs.push('--untracked-files=no');
  }

  const [statusRes, stashRes, operation] = await Promise.all([
    runner.exec(statusArgs, { cwd: repo.root }, ctx),
    runner.exec(
      ['rev-list', '--walk-reflogs', '--count', 'refs/stash'],
      { cwd: repo.root, allowNonZeroExit: [1, 128] },
      ctx,
    ),
    detectInProgressOperation(repo.gitDir),
  ]);

  const parsedStash =
    stashRes.exitCode === 0 ? Number.parseInt(stashRes.stdout.trim(), 10) : Number.NaN;
  const stashCount = Number.isFinite(parsedStash) && parsedStash >= 0 ? parsedStash : 0;

  return parseStatusPorcelainV2(statusRes.stdout, {
    includeUntracked,
    stashCount,
    ...(operation !== undefined ? { operation } : {}),
  });
}

/** Fetches up to `limit` recent commits for orientation snapshots. */
export async function getRecentCommits(
  root: string,
  limit: number,
  ctx: Context,
): Promise<RepoSnapshot['recentCommits']> {
  const runner = getGitRunner();
  const format = buildLogFormat();
  const res = await runner.exec(
    ['log', `--max-count=${limit}`, `--format=${format}`, 'HEAD'],
    { cwd: root, allowNonZeroExit: [128] },
    ctx,
  );
  if (res.exitCode !== 0 || res.stdout.length === 0) {
    return [];
  }
  const commits = parseLogOutput(res.stdout);
  return commits.map((c) => ({
    hash: c.hash,
    shortHash: c.shortHash,
    subject: c.subject,
    author: c.author.name,
    date: c.author.date,
  }));
}

/** Fetches up to `limit` newest tags by creator date for orientation snapshots. */
export async function getRecentTags(
  root: string,
  limit: number,
  ctx: Context,
): Promise<RepoSnapshot['recentTags']> {
  const runner = getGitRunner();
  const res = await runner.exec(
    [
      'for-each-ref',
      '--sort=-creatordate',
      `--count=${limit}`,
      `--format=${TAG_FOR_EACH_REF_FORMAT}`,
      'refs/tags',
    ],
    { cwd: root, allowNonZeroExit: [128] },
    ctx,
  );
  if (res.exitCode !== 0 || res.stdout.length === 0) {
    return [];
  }
  return parseTagsForEachRef(res.stdout).map((t) => ({
    name: t.name,
    ...(t.date !== undefined ? { date: t.date } : {}),
    ...(t.subject !== undefined ? { subject: t.subject } : {}),
  }));
}

/**
 * Gathers an orientation snapshot (`status`, recent commits, recent tags,
 * remotes) using `Promise.allSettled` so a partial failure records a warning
 * rather than failing the call.
 */
export async function gatherRepoSnapshot(
  repo: ResolvedRepo,
  ctx: Context,
  options: { commitLimit?: number; tagLimit?: number } = {},
): Promise<{ snapshot: RepoSnapshot; warnings: string[] }> {
  const commitLimit = options.commitLimit ?? 5;
  const tagLimit = options.tagLimit ?? 3;
  const warnings: string[] = [];

  const [statusSettled, commitsSettled, tagsSettled, remotesSettled] = await Promise.allSettled([
    getRepositoryStatus(repo, ctx),
    getRecentCommits(repo.root, commitLimit, ctx),
    getRecentTags(repo.root, tagLimit, ctx),
    listConfiguredRemotes(repo.root, ctx),
  ]);

  let status: GitStatusResult;
  if (statusSettled.status === 'fulfilled') {
    status = statusSettled.value;
  } else {
    warnings.push(
      `Status snapshot failed: ${redactCredentials(statusSettled.reason instanceof Error ? statusSettled.reason.message : String(statusSettled.reason))}`,
    );
    status = {
      branch: null,
      head: null,
      isClean: true,
      staged: [],
      unstaged: [],
      untracked: [],
      conflicts: [],
      stashCount: 0,
    };
  }

  let recentCommits: RepoSnapshot['recentCommits'] = [];
  if (commitsSettled.status === 'fulfilled') {
    recentCommits = commitsSettled.value;
  } else {
    warnings.push(
      `Recent commits snapshot failed: ${redactCredentials(commitsSettled.reason instanceof Error ? commitsSettled.reason.message : String(commitsSettled.reason))}`,
    );
  }

  let recentTags: RepoSnapshot['recentTags'] = [];
  if (tagsSettled.status === 'fulfilled') {
    recentTags = tagsSettled.value;
  } else {
    warnings.push(
      `Recent tags snapshot failed: ${redactCredentials(tagsSettled.reason instanceof Error ? tagsSettled.reason.message : String(tagsSettled.reason))}`,
    );
  }

  let remotes: RepoSnapshot['remotes'] = [];
  if (remotesSettled.status === 'fulfilled') {
    remotes = remotesSettled.value.map((r) => ({ name: r.name, fetchUrl: r.fetchUrl }));
  } else {
    warnings.push(
      `Remotes snapshot failed: ${redactCredentials(remotesSettled.reason instanceof Error ? remotesSettled.reason.message : String(remotesSettled.reason))}`,
    );
  }

  const snapshot: RepoSnapshot = {
    branch: status.branch,
    head: status.head,
    ...(status.upstream !== undefined ? { upstream: status.upstream } : {}),
    ...(status.ahead !== undefined ? { ahead: status.ahead } : {}),
    ...(status.behind !== undefined ? { behind: status.behind } : {}),
    isClean: status.isClean,
    stagedCount: status.staged.length,
    unstagedCount: status.unstaged.length,
    untrackedCount: status.untracked.length,
    conflictCount: status.conflicts.length,
    ...(status.operation !== undefined ? { operation: status.operation } : {}),
    recentCommits,
    recentTags,
    remotes,
  };

  return { snapshot, warnings };
}

/** Maps an active sequencer kind to its owning tool name. */
export function sequencerOwnerTool(kind: InProgressOperationKind): string {
  switch (kind) {
    case 'merge':
      return 'git_merge';
    case 'rebase':
      return 'git_rebase';
    case 'cherry-pick':
      return 'git_cherry_pick';
    case 'revert':
      return 'git_revert';
  }
}

/**
 * Builds pre-filled `nextToolSuggestions` for conflicts or an active sequencer
 * operation. Returns an empty array in `GIT_READ_ONLY` mode so no suggestion
 * ever names a disabled write tool.
 */
export function buildSequencerSuggestions(
  owner: InProgressOperationKind | 'stash',
  conflicts: readonly ConflictEntry[],
  repoPath?: string,
): NextToolSuggestion[] {
  if (getServerConfig().readOnly) {
    return [];
  }

  const pathArg = repoPath !== undefined ? { path: repoPath } : {};
  const conflictedPaths = conflicts.map((c) => c.path);
  const suggestions: NextToolSuggestion[] = [];

  if (conflictedPaths.length > 0) {
    suggestions.push({
      toolName: 'git_diff',
      reason: 'Inspect conflict markers in the conflicted files.',
      args: { ...pathArg, paths: conflictedPaths },
    });
    suggestions.push({
      toolName: 'git_add',
      reason: 'Stage the conflicted files once markers are resolved.',
      args: { ...pathArg, paths: conflictedPaths },
    });
  }

  if (owner === 'stash') {
    suggestions.push({
      toolName: 'git_reset',
      reason:
        'Back out the conflicted stash application (the stash entry remains kept in the stash list).',
      args: { ...pathArg, mode: 'merge' },
    });
    return suggestions;
  }

  const ownerTool = sequencerOwnerTool(owner);
  suggestions.push({
    toolName: ownerTool,
    reason: `Continue the in-progress ${owner} after staging conflict resolutions.`,
    args: { ...pathArg, mode: 'continue' },
  });
  suggestions.push({
    toolName: ownerTool,
    reason: `Abort the in-progress ${owner} and restore pre-operation state.`,
    args: { ...pathArg, mode: 'abort' },
  });

  return suggestions;
}

/**
 * Enforces flat multi-mode tool input rules: verifies every required field for
 * the selected `mode` / `kind` is present (`missing_field`) and no disallowed
 * field from another arm was supplied (`invalid_combination`).
 */
export function assertMultiModeFields(
  discriminatorValue: string,
  input: Record<string, unknown>,
  required: readonly string[],
  allowed: readonly string[],
): void {
  const allowedSet = new Set(allowed);

  for (const field of required) {
    const value = input[field];
    const isEmptyString = typeof value === 'string' && value.trim().length === 0;
    const isEmptyArray = Array.isArray(value) && value.length === 0;
    if (value === undefined || value === null || isEmptyString || isEmptyArray) {
      throw validationError(`Field "${field}" is required for mode "${discriminatorValue}".`, {
        reason: 'missing_field',
        field,
        mode: discriminatorValue,
      });
    }
  }

  const disallowed: string[] = [];
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue;
    if (!allowedSet.has(key)) {
      disallowed.push(key);
    }
  }

  if (disallowed.length > 0) {
    throw validationError(
      `Field(s) ${disallowed.join(', ')} do not apply to mode "${discriminatorValue}".`,
      {
        reason: 'invalid_combination',
        fields: disallowed,
        mode: discriminatorValue,
      },
    );
  }
}
