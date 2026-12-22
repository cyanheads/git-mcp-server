/**
 * @fileoverview `blameFile` backing `git_blame`: line attribution via
 * `git blame --porcelain` with line-range validation against a pre-counted
 * line total at the target revision.
 * @module services/git/operations/read/blame-file
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import type { Context } from '@cyanheads/mcp-ts-core';
import { notFound, validationError } from '@cyanheads/mcp-ts-core/errors';
import { getServerConfig } from '@/config/server-config.js';
import { getGitRunner } from '../../git-runner.js';
import { parseBlamePorcelain } from '../../parsers/blame.js';
import { assertWorkingTree } from '../../repository-layout.js';
import type { BlameResult, ResolvedRepo } from '../../types.js';
import { assertRepoFilePathsInsideBaseDir } from '../../working-directory.js';
import { requireRefSha } from '../ref-resolution.js';

/** Counts logical lines in a text file (empty file → 0). */
function countLines(content: string): number {
  if (content.length === 0) return 0;
  let newlines = 0;
  for (let i = 0; i < content.length; i += 1) {
    if (content.charCodeAt(i) === 0x0a) newlines += 1;
  }
  return content.endsWith('\n') ? newlines : newlines + 1;
}

/** Options for `blameFile`. */
export interface BlameFileOptions {
  endLine?: number;
  filePath: string;
  ignoreWhitespace?: boolean;
  limit?: number;
  revision?: string;
  startLine?: number;
}

/** Result of `blameFile`, including truncation metadata. */
export interface BlameFileResult {
  blame: BlameResult;
  lineCount: number;
  /** Set when `limit` cut the window short of `requestedEnd`, the last line the call asked for. */
  truncation?: { cap: number; requestedEnd: number };
}

/**
 * Attributes lines of a file to commits using `git blame --porcelain`. A
 * `startLine`/`endLine` pair returns the whole range; with either end missing,
 * at most `limit` lines are returned from `startLine` (or line 1). `endLine`
 * clamps to the last line. Pre-counts lines at the target revision so
 * `line_range_invalid` always reports `data.lineCount`. Never combines
 * `--end-of-options` and `--` on `git blame`.
 */
export async function blameFile(
  repo: ResolvedRepo,
  options: BlameFileOptions,
  ctx: Context,
): Promise<BlameFileResult> {
  const runner = getGitRunner();
  const { filePath, startLine, endLine, revision } = options;
  const ignoreWhitespace = options.ignoreWhitespace ?? false;
  const limit = options.limit ?? 500;

  await assertRepoFilePathsInsideBaseDir(repo.root, [filePath], ctx);

  let fileContent: string;
  if (revision !== undefined) {
    await requireRefSha(repo.root, revision, ctx, `Reference "${revision}" not found.`, {
      reason: 'ref_not_found',
      ref: revision,
    });

    // `cat-file blob` also fails on a directory or submodule path, which git blame rejects.
    const catRes = await runner.exec(
      ['cat-file', 'blob', '--end-of-options', `${revision}:${filePath}`],
      { cwd: repo.root, allowNonZeroExit: [128] },
      ctx,
    );
    if (catRes.exitCode !== 0) {
      throw notFound(`File "${filePath}" is not tracked at revision "${revision}".`, {
        reason: 'file_not_found',
        filePath,
        revision,
      });
    }
    fileContent = catRes.stdout;
  } else {
    assertWorkingTree(repo, 'Blame without a revision');
    const lsRes = await runner.exec(
      ['ls-files', '--error-unmatch', '--', filePath],
      { cwd: repo.root, allowNonZeroExit: [1] },
      ctx,
    );
    if (lsRes.exitCode !== 0) {
      throw notFound(`File "${filePath}" is not tracked in this repository.`, {
        reason: 'file_not_found',
        filePath,
      });
    }

    const fullPath = path.resolve(repo.root, filePath);
    let stat: Awaited<ReturnType<typeof fs.stat>>;
    try {
      stat = await fs.stat(fullPath);
    } catch (error) {
      throw notFound(
        `File "${filePath}" is not present in the working tree.`,
        { reason: 'file_not_found', filePath },
        { cause: error },
      );
    }

    const maxBufferBytes = getServerConfig().maxBufferSizeBytes;
    if (stat.size > maxBufferBytes) {
      throw validationError(
        `File "${filePath}" (${stat.size} bytes) exceeds the ${maxBufferBytes}-byte output buffer limit, so it cannot be blamed at any line range.`,
        {
          reason: 'output_limit_exceeded',
          filePath,
          sizeBytes: stat.size,
          maxBufferBytes,
        },
      );
    }

    try {
      fileContent = await fs.readFile(fullPath, 'utf8');
    } catch (error) {
      throw notFound(
        `File "${filePath}" is not present in the working tree.`,
        { reason: 'file_not_found', filePath },
        { cause: error },
      );
    }
  }

  const lineCount = countLines(fileContent);

  if (lineCount === 0) {
    if (startLine !== undefined || endLine !== undefined) {
      throw validationError(`Line range is invalid: "${filePath}" has 0 lines.`, {
        reason: 'line_range_invalid',
        lineCount: 0,
        recovery: {
          hint: 'The file has 0 lines; omit startLine and endLine or inspect an earlier revision.',
        },
      });
    }
    return {
      blame: { commits: [], lines: [], range: { start: 0, end: 0 } },
      lineCount: 0,
    };
  }

  if (startLine !== undefined && endLine !== undefined && startLine > endLine) {
    throw validationError(
      `Invalid line range: startLine (${startLine}) exceeds endLine (${endLine}).`,
      {
        reason: 'line_range_invalid',
        lineCount,
        recovery: {
          hint: `Use a range within the file's ${lineCount} lines where startLine <= endLine.`,
        },
      },
    );
  }

  const effectiveStart = startLine ?? 1;
  if (effectiveStart > lineCount) {
    throw validationError(
      `Requested startLine (${effectiveStart}) is past the end of "${filePath}" (${lineCount} lines).`,
      {
        reason: 'line_range_invalid',
        lineCount,
        recovery: {
          hint: `Use a range within the file's ${lineCount} lines.`,
        },
      },
    );
  }

  const requestedEnd = Math.min(endLine ?? lineCount, lineCount);
  // Only an explicit pair names a finite range the caller chose; anything else is held to limit.
  const effectiveEnd =
    startLine !== undefined && endLine !== undefined
      ? requestedEnd
      : Math.min(requestedEnd, effectiveStart + limit - 1);
  const truncated = effectiveEnd < requestedEnd;

  // NEVER combine `--end-of-options` and `--` on `git blame`: git stops parsing `--`
  // after `--end-of-options`. Schema leading-dash rejection guards `revision`.
  const args: string[] = ['blame', '--porcelain', '-L', `${effectiveStart},${effectiveEnd}`];
  if (ignoreWhitespace) args.push('-w');
  if (revision !== undefined) args.push(revision);
  args.push('--', filePath);

  const res = await runner.exec(args, { cwd: repo.root }, ctx);
  const blame = parseBlamePorcelain(res.stdout);

  return {
    blame,
    lineCount,
    ...(truncated ? { truncation: { cap: limit, requestedEnd } } : {}),
  };
}
