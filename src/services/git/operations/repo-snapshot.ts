/**
 * @fileoverview Orientation snapshot for `git_set_working_dir`,
 * `git_wrapup_instructions`, `git_clone`, and `git_switch`: status counts,
 * recent commits, recent tags, and configured remotes.
 * @module services/git/operations/repo-snapshot
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { getGitRunner, redactCredentials } from '../git-runner.js';
import { buildLogFormat, parseLogOutput } from '../parsers/log.js';
import { parseTagsForEachRef, TAG_FOR_EACH_REF_FORMAT } from '../parsers/refs.js';
import type { RepoSnapshot, ResolvedRepo } from '../types.js';
import { listConfiguredRemotes } from './remote-config.js';
import { getRepositoryStatus } from './repository-status.js';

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
async function getRecentTags(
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
    { cwd: root },
    ctx,
  );
  return parseTagsForEachRef(res.stdout).map((t) => ({
    name: t.name,
    ...(t.date !== undefined ? { date: t.date } : {}),
    ...(t.subject !== undefined ? { subject: t.subject } : {}),
  }));
}

/**
 * Gathers an orientation snapshot: working-tree status plus the 5 most recent
 * commits, the 3 newest tags, and configured remotes. A failed part becomes a
 * warning rather than failing the call; a failed status read omits every
 * status-derived field instead of reporting a clean tree.
 */
export async function gatherRepoSnapshot(
  repo: ResolvedRepo,
  ctx: Context,
): Promise<{ snapshot: RepoSnapshot; warnings: string[] }> {
  const [statusSettled, commitsSettled, tagsSettled, remotesSettled] = await Promise.allSettled([
    getRepositoryStatus(repo, ctx),
    getRecentCommits(repo.root, 5, ctx),
    getRecentTags(repo.root, 3, ctx),
    listConfiguredRemotes(repo.root, ctx),
  ]);

  const warnings: string[] = [];
  const valueOrWarn = <T>(settled: PromiseSettledResult<T>, part: string): T | undefined => {
    if (settled.status === 'fulfilled') return settled.value;
    const message =
      settled.reason instanceof Error ? settled.reason.message : String(settled.reason);
    warnings.push(`${part} snapshot failed: ${redactCredentials(message)}`);
    return undefined;
  };
  const status = valueOrWarn(statusSettled, 'Status');

  const snapshot: RepoSnapshot = {
    ...(status !== undefined
      ? {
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
        }
      : {}),
    recentCommits: valueOrWarn(commitsSettled, 'Recent commits') ?? [],
    recentTags: valueOrWarn(tagsSettled, 'Recent tags') ?? [],
    remotes: (valueOrWarn(remotesSettled, 'Remotes') ?? []).map((r) => ({
      name: r.name,
      fetchUrl: r.fetchUrl,
    })),
  };

  return { snapshot, warnings };
}
