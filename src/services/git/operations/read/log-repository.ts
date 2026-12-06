/**
 * @fileoverview `logRepository` backing `git_log`: filtered commit history with
 * optional stat/patch detail, signature verification, and opaque cursor
 * pagination pinned to the commits the first page resolved.
 * @module services/git/operations/read/log-repository
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { notFound, validationError } from '@cyanheads/mcp-ts-core/errors';
import { getGitRunner } from '../../git-runner.js';
import { mergeDiffStats } from '../../parsers/diff.js';
import {
  applySshTrustConfigError,
  buildCommitHashFormat,
  buildLogFormat,
  decodeLogCursor,
  encodeLogCursor,
  type LogCursor,
  parseLogOutput,
  parseNameStatusByCommit,
  parseSshSignedCommits,
} from '../../parsers/log.js';
import type { LogCommit, ResolvedRepo } from '../../types.js';
import { assertRepoFilePathsInsideBaseDir } from '../../working-directory.js';
import { readCurrentBranch, requireRefSha, resolveRefSha } from '../ref-resolution.js';

/** Options for `logRepository`. */
export interface LogRepositoryOptions {
  author?: string;
  cursor?: string;
  detail?: 'summary' | 'stat' | 'patch';
  firstParent?: boolean;
  follow?: boolean;
  grep?: string;
  limit?: number;
  noMerges?: boolean;
  paths?: readonly string[];
  pickaxe?: string;
  pickaxeRegex?: boolean;
  revision?: string;
  since?: string;
  until?: string;
  verifySignatures?: boolean;
}

/** Applied filter echo for `git_log` enrichment. */
export interface LogAppliedFilters {
  author?: string;
  detail: 'summary' | 'stat' | 'patch';
  firstParent?: boolean;
  follow?: boolean;
  grep?: string;
  limit: number;
  noMerges?: boolean;
  paths?: string[];
  pickaxe?: string;
  pickaxeRegex?: boolean;
  revision: string;
  since?: string;
  until?: string;
  verifySignatures?: boolean;
}

/** Result of `logRepository`. */
export interface LogRepositoryResult {
  appliedFilters: LogAppliedFilters;
  commits: LogCommit[];
  nextCursor?: string;
  notice?: string;
}

/** A revision: one ref, or a two- or three-dot range split around its operator. */
type Revision =
  | { op?: undefined; right: string }
  | { left: string; op: '..' | '...'; right: string };

/** Splits `A...B` or `A..B` into its parts; an omitted side means `HEAD`, as in git. */
function splitRevisionRange(revision: string): Revision {
  for (const op of ['...', '..'] as const) {
    const idx = revision.indexOf(op);
    if (idx !== -1) {
      return {
        left: revision.slice(0, idx) || 'HEAD',
        op,
        right: revision.slice(idx + op.length) || 'HEAD',
      };
    }
  }
  return { right: revision };
}

/** A revision's resolved commits: its tip, and for a range its left side and operator. */
type RevisionEndpoints = Pick<LogCursor, 'tip' | 'base'>;

/**
 * Resolves `revision` to commit SHAs, or `null` for `HEAD` on a branch with no
 * commits yet (an empty history, not a missing ref).
 *
 * @throws {McpError} `NotFound` `ref_not_found` naming the missing side, the
 * left one when both are missing.
 */
async function resolveRevision(
  root: string,
  revision: string,
  ctx: Context,
): Promise<RevisionEndpoints | null> {
  const range = splitRevisionRange(revision);
  const { op } = range;
  // Only the left side throws, so it is the error reported when both sides are missing.
  const [base, tip] = await Promise.all([
    op === undefined
      ? undefined
      : requireRefSha(root, `${range.left}^{commit}`, ctx, `Reference "${range.left}" not found.`, {
          reason: 'ref_not_found',
          ref: range.left,
        }).then((sha) => ({ sha, op })),
    resolveRefSha(root, `${range.right}^{commit}`, ctx),
  ]);
  if (tip !== null) return { tip, ...(base !== undefined ? { base } : {}) };
  if (revision === 'HEAD' && (await readCurrentBranch(root, ctx)) !== null) return null;
  throw notFound(`Reference "${range.right}" not found.`, {
    reason: 'ref_not_found',
    ref: range.right,
  });
}

/**
 * Checks that the commits a cursor pinned still exist.
 *
 * @throws {McpError} `ValidationError` `invalid_cursor` when one is gone.
 */
async function assertCursorCommitsExist(
  root: string,
  cursor: LogCursor,
  ctx: Context,
): Promise<void> {
  const shas = cursor.base === undefined ? [cursor.tip] : [cursor.tip, cursor.base.sha];
  const resolved = await Promise.all(
    shas.map((sha) => resolveRefSha(root, `${sha}^{commit}`, ctx)),
  );
  if (resolved.includes(null)) {
    throw validationError(
      'Pagination cursor names a commit that no longer exists in this repository.',
      { reason: 'invalid_cursor' },
    );
  }
}

/**
 * Sets each stat entry's change kind. `git log --numstat` names none, and
 * `--name-status` replaces numstat in one call, so a single `git show` reads the
 * page's kinds. It reads each commit whole, without the log's pathspec, so a
 * file `--follow` tracked under an earlier name is still found.
 */
async function labelStatChanges(root: string, commits: LogCommit[], ctx: Context): Promise<void> {
  const hashes = commits.filter((c) => c.stat?.length).map((c) => c.hash);
  if (hashes.length === 0) return;
  const res = await getGitRunner().exec(
    [
      'show',
      '--name-status',
      '-z',
      // A merge listed under firstParent carries first-parent numstat.
      '-m',
      '--first-parent',
      `--format=${buildCommitHashFormat()}`,
      '--end-of-options',
      ...hashes,
    ],
    { cwd: root },
    ctx,
  );
  const kinds = parseNameStatusByCommit(res.stdout);
  for (const commit of commits) {
    const nameStatus = kinds.get(commit.hash);
    if (commit.stat && nameStatus) commit.stat = mergeDiffStats(commit.stat, nameStatus).files;
  }
}

/**
 * Marks commits whose SSH signature git could not check for want of
 * `gpg.ssh.allowedSignersFile`. git reports that only on stderr, once per
 * commit and without naming it, so the commits reading unsigned are checked for
 * an SSH signature header.
 */
async function markUncheckedSshSignatures(
  root: string,
  commits: LogCommit[],
  stderr: string,
  ctx: Context,
): Promise<void> {
  if (!stderr.toLowerCase().includes('allowedsignersfile')) return;
  const unsigned = commits.filter((c) => c.signature?.status === 'unsigned');
  if (unsigned.length === 0) return;
  const res = await getGitRunner().exec(
    ['show', '-s', '--format=raw', '--end-of-options', ...unsigned.map((c) => c.hash)],
    { cwd: root },
    ctx,
  );
  const sshSigned = parseSshSignedCommits(res.stdout);
  for (const commit of unsigned) {
    if (commit.signature && sshSigned.has(commit.hash)) {
      commit.signature = applySshTrustConfigError(commit.signature, stderr);
    }
  }
}

/**
 * Queries commit history with filtering, optional stat/patch detail, signature
 * verification, and pinned opaque cursor pagination. Never applies a
 * hidden byte budget against `nextCursor`.
 */
export async function logRepository(
  repo: ResolvedRepo,
  options: LogRepositoryOptions,
  ctx: Context,
): Promise<LogRepositoryResult> {
  const runner = getGitRunner();
  const rawRevision = options.revision ?? 'HEAD';
  const paths = options.paths?.length ? options.paths : undefined;
  const follow = options.follow ?? false;
  const detail = options.detail ?? 'summary';
  const verifySignatures = options.verifySignatures ?? false;
  const limit = options.limit ?? 20;

  if (follow && paths?.length !== 1) {
    throw validationError('Parameter follow requires exactly one entry in paths.', {
      reason: 'follow_requires_single_path',
    });
  }

  if (paths) {
    await assertRepoFilePathsInsideBaseDir(repo.root, paths, ctx);
  }

  const appliedFilters: LogAppliedFilters = {
    revision: rawRevision,
    detail,
    limit,
    ...(paths ? { paths: [...paths] } : {}),
    ...(follow ? { follow: true } : {}),
    ...(options.author !== undefined ? { author: options.author } : {}),
    ...(options.grep !== undefined ? { grep: options.grep } : {}),
    ...(options.pickaxe !== undefined ? { pickaxe: options.pickaxe } : {}),
    ...(options.pickaxeRegex ? { pickaxeRegex: true } : {}),
    ...(options.since !== undefined ? { since: options.since } : {}),
    ...(options.until !== undefined ? { until: options.until } : {}),
    ...(options.noMerges ? { noMerges: true } : {}),
    ...(options.firstParent ? { firstParent: true } : {}),
    ...(verifySignatures ? { verifySignatures: true } : {}),
  };

  const cursor = options.cursor !== undefined ? decodeLogCursor(options.cursor) : undefined;
  const offset = cursor?.offset ?? 0;

  // A cursor carries the SHAs its first page resolved, so later pages hold still while branches move.
  let endpoints: RevisionEndpoints;
  if (cursor !== undefined) {
    await assertCursorCommitsExist(repo.root, cursor, ctx);
    endpoints = cursor;
  } else {
    const resolved = await resolveRevision(repo.root, rawRevision, ctx);
    if (resolved === null) {
      return { commits: [], appliedFilters, notice: 'Repository has no commits yet.' };
    }
    endpoints = resolved;
  }
  const { tip, base } = endpoints;
  const effectiveRevision = base === undefined ? tip : `${base.sha}${base.op}${tip}`;

  const format = buildLogFormat({ includeSignature: verifySignatures });
  const args: string[] = [
    'log',
    '--decorate=short',
    `--format=${format}`,
    `--max-count=${limit + 1}`,
  ];

  if (offset > 0) args.push(`--skip=${offset}`);
  if (follow) args.push('--follow');
  // One flag sets the regex flavor for both, matching -G, which is always extended.
  if (options.author !== undefined || options.grep !== undefined) args.push('--extended-regexp');
  if (options.author !== undefined) args.push(`--author=${options.author}`);
  if (options.grep !== undefined) args.push(`--grep=${options.grep}`);
  if (options.pickaxe !== undefined) {
    args.push(options.pickaxeRegex ? `-G${options.pickaxe}` : `-S${options.pickaxe}`);
  }
  if (options.since !== undefined) args.push(`--since=${options.since}`);
  if (options.until !== undefined) args.push(`--until=${options.until}`);
  if (options.noMerges) args.push('--no-merges');
  if (options.firstParent) args.push('--first-parent');

  if (detail === 'stat') {
    args.push('--numstat', '-z');
  } else if (detail === 'patch') {
    args.push('-p');
  }

  args.push('--end-of-options', effectiveRevision);
  if (paths) {
    args.push('--', ...paths);
  }

  const res = await runner.exec(args, { cwd: repo.root }, ctx);
  const parsed = parseLogOutput(res.stdout, { detail, includeSignature: verifySignatures });

  const hasMore = parsed.length > limit;
  const commits = hasMore ? parsed.slice(0, limit) : parsed;
  const nextCursor = hasMore
    ? encodeLogCursor({ ...endpoints, offset: offset + limit })
    : undefined;
  await Promise.all([
    detail === 'stat' ? labelStatChanges(repo.root, commits, ctx) : undefined,
    verifySignatures ? markUncheckedSshSignatures(repo.root, commits, res.stderr, ctx) : undefined,
  ]);

  let notice: string | undefined;
  if (commits.length === 0) {
    const activeLabels: string[] = [];
    const hints: string[] = [];
    if (options.revision !== undefined) activeLabels.push(`revision=${options.revision}`);
    if (options.author !== undefined) {
      activeLabels.push(`author=${options.author}`);
      hints.push('author matches name or email substrings; check spelling');
    }
    if (options.grep !== undefined) activeLabels.push(`grep=${options.grep}`);
    if (options.pickaxe !== undefined) {
      activeLabels.push(`pickaxe=${options.pickaxe}`);
      // git's POSIX regex has no (?i), so either case takes a bracket class.
      hints.push(
        'pickaxe is case-sensitive; for either case set pickaxeRegex and use [Xx]-style classes',
      );
    }
    if (options.since !== undefined) activeLabels.push(`since=${options.since}`);
    if (options.until !== undefined) activeLabels.push(`until=${options.until}`);
    if (options.since !== undefined || options.until !== undefined) {
      hints.push('widen the date range');
    }
    if (paths) {
      activeLabels.push(`paths=[${paths.join(', ')}]`);
      // follow takes exactly one path, so the hint applies only to a single-path query.
      if (paths.length === 1 && !follow) {
        hints.push('if the file was renamed, set follow: true');
      }
    }
    if (options.noMerges) activeLabels.push('noMerges=true');
    if (options.firstParent) activeLabels.push('firstParent=true');

    const filterSummary = activeLabels.length > 0 ? activeLabels.join(', ') : rawRevision;
    notice =
      hints.length > 0
        ? `No commits matched ${filterSummary}. Hints: ${hints.join('; ')}.`
        : `No commits matched ${filterSummary}.`;
  }

  return {
    commits,
    ...(nextCursor !== undefined ? { nextCursor } : {}),
    appliedFilters,
    ...(notice !== undefined ? { notice } : {}),
  };
}
