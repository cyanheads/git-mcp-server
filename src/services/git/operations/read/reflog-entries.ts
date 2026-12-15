/**
 * @fileoverview `reflogEntries` backing `git_reflog`: reads reflog entries for
 * a local ref with offset-cursor pagination.
 * @module services/git/operations/read/reflog-entries
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { notFound } from '@cyanheads/mcp-ts-core/errors';
import { getGitRunner } from '../../git-runner.js';
import { decodeOffsetCursor, encodeOffsetCursor } from '../../parsers/log.js';
import { parseReflogOutput, REFLOG_FORMAT } from '../../parsers/refs.js';
import type { ReflogEntry, ResolvedRepo } from '../../types.js';

/** Options for `reflogEntries`. */
export interface ReflogEntriesOptions {
  cursor?: string;
  limit?: number;
  ref?: string;
}

/** Result of `reflogEntries`. */
export interface ReflogEntriesResult {
  entries: ReflogEntry[];
  nextCursor?: string;
  notice?: string;
}

/** Reads reflog entries for a local ref with offset-cursor pagination. */
export async function reflogEntries(
  repo: ResolvedRepo,
  options: ReflogEntriesOptions,
  ctx: Context,
): Promise<ReflogEntriesResult> {
  const runner = getGitRunner();
  const ref = options.ref ?? 'HEAD';
  const limit = options.limit ?? 25;
  const offset = options.cursor !== undefined ? decodeOffsetCursor(options.cursor) : 0;

  const args: string[] = [
    'reflog',
    '--date=iso-strict',
    `--format=${REFLOG_FORMAT}`,
    `--max-count=${limit + 1}`,
    ...(offset > 0 ? [`--skip=${offset}`] : []),
    '--end-of-options',
    ref,
  ];

  const res = await runner.exec(args, { cwd: repo.root, allowNonZeroExit: [128] }, ctx);
  if (res.exitCode !== 0) {
    throw notFound(`No reflog found for "${ref}".`, { reason: 'ref_not_found', ref });
  }

  const parsed = parseReflogOutput(res.stdout, offset);
  const hasMore = parsed.length > limit;
  const entries = hasMore ? parsed.slice(0, limit) : parsed;
  const nextCursor = hasMore ? encodeOffsetCursor(offset + limit) : undefined;

  const notice =
    entries.length === 0
      ? offset > 0
        ? `No more reflog entries for ${ref} after offset ${offset}.`
        : `No reflog entries recorded for ${ref}.`
      : undefined;

  return {
    entries,
    ...(nextCursor !== undefined ? { nextCursor } : {}),
    ...(notice !== undefined ? { notice } : {}),
  };
}
