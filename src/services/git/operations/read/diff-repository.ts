/**
 * @fileoverview `diffRepository` backing `git_diff`: diffing across the
 * comparison matrix with generated lock-file exclusion, file-boundary byte
 * budgeting, and untracked-file support via `git diff --no-index`.
 * @module services/git/operations/read/diff-repository
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import type { Context } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError, validationError } from '@cyanheads/mcp-ts-core/errors';
import { classifyGitStderr, getGitRunner } from '../../git-runner.js';
import {
  isGeneratedLockFile,
  type NumstatEntry,
  parseNumstatZ,
  splitAndBudgetPatch,
} from '../../parsers/diff.js';
import { assertWorkingTree } from '../../repository-layout.js';
import type { DiffFileStat, DiffResult, ResolvedRepo } from '../../types.js';
import { assertRepoFilePathsInsideBaseDir } from '../../working-directory.js';
import { readDiffFileStats } from '../diff-file-stats.js';
import { requireRefSha, resolveRefSha } from '../ref-resolution.js';
import { getRepositoryStatus } from '../repository-status.js';

/** Options for `diffRepository`. */
export interface DiffRepositoryOptions {
  base?: string;
  contextLines?: number;
  detail?: 'files' | 'patch';
  excludeGenerated?: boolean;
  head?: string;
  ignoreWhitespace?: boolean;
  includeUntracked?: boolean;
  maxBytes?: number;
  mergeBase?: boolean;
  paths?: readonly string[];
  staged?: boolean;
}

/** Result of `diffRepository`, including enrichment metadata. */
export interface DiffRepositoryResult {
  comparison: string;
  diff: DiffResult;
  /** Zero-result guidance, or the untracked file cap when it applied. */
  notice?: string;
  /** `maxBytes`, present (with `truncatedShown`) only when it dropped a file's hunks. */
  truncatedCap?: number;
  /** Patch bytes returned when `maxBytes` dropped a file's hunks. */
  truncatedShown?: number;
}

/**
 * The empty side of a `--no-index` diff. git reads this literal name as "no
 * file" on every platform, where `os.devNull` is `\\.\nul` on Windows, a path
 * git cannot open and reports as an empty diff.
 */
const NULL_DEVICE = '/dev/null';

/** git's line naming the object it needed to be a commit. */
const NON_COMMIT_OBJECT = /^error: object ([0-9a-f]+) is a (blob|tree), not a commit$/m;

const MAX_UNTRACKED_DIFF_FILES = 200;
/** Untracked files whose `--numstat` line counts are read in parallel. */
const UNTRACKED_NUMSTAT_CHUNK = 4;

/** Builds the `no_merge_base` refusal for a `mergeBase` side that names a blob or tree. */
function mergeBaseNeedsCommits(
  [, sha, type]: RegExpExecArray,
  refs: { base: string; head?: string },
  cause?: McpError,
): McpError {
  return validationError(
    `No merge base exists between "${refs.base}" and ${refs.head !== undefined ? `"${refs.head}"` : 'HEAD'}: object ${sha} is a ${type}, not a commit.`,
    {
      reason: 'no_merge_base',
      ...refs,
      recovery: {
        hint: 'Pass a commit, branch, or tag as base and head, or set mergeBase: false to compare two trees, a tree and a commit, or two files directly.',
      },
    },
    { cause },
  );
}

/**
 * Computes repository differences across the 5-row comparison matrix, applies
 * generated lock-file exclusion and file-boundary `maxBytes` budgeting, and
 * optionally includes untracked files via `git diff --no-index` (never `add -N`).
 */
export async function diffRepository(
  repo: ResolvedRepo,
  options: DiffRepositoryOptions,
  ctx: Context,
): Promise<DiffRepositoryResult> {
  const runner = getGitRunner();
  const base = options.base;
  const head = options.head;
  const staged = options.staged ?? false;
  const mergeBase = options.mergeBase ?? false;
  const includeUntracked = options.includeUntracked ?? false;
  const ignoreWhitespace = options.ignoreWhitespace ?? false;
  const contextLines = options.contextLines ?? 3;
  const detail = options.detail ?? 'patch';
  const excludeGenerated = options.excludeGenerated ?? true;
  const maxBytes = options.maxBytes ?? 100_000;
  const paths = options.paths;

  if ((head !== undefined || mergeBase) && base === undefined) {
    throw validationError('Parameters head and mergeBase require base to be provided.', {
      reason: 'head_requires_base',
    });
  }
  // Every comparison but base..head reads the working tree or the index.
  if (head === undefined) assertWorkingTree(repo, 'A working-tree or index diff');

  if (paths && paths.length > 0) {
    await assertRepoFilePathsInsideBaseDir(repo.root, paths, ctx);
  }

  const sides = new Map<string, string>();
  for (const ref of [base, head]) {
    if (ref === undefined) continue;
    const data = { reason: 'ref_not_found', ref };
    sides.set(ref, await requireRefSha(repo.root, ref, ctx, `Reference "${ref}" not found.`, data));
  }

  // Build comparison args and human-readable comparison label.
  const comparisonFlags: string[] = [];
  const refArgs: string[] = [];
  let comparison: string;
  let isWorkingTreeComparison = false;

  if (base !== undefined && head !== undefined) {
    if (mergeBase) {
      refArgs.push('--end-of-options', `${base}...${head}`);
      comparison = `${base}...${head}`;
    } else {
      refArgs.push('--end-of-options', base, head);
      comparison = `${base}..${head}`;
    }
  } else if (base !== undefined) {
    let targetRef = base;
    let targetLabel = base;
    if (mergeBase) {
      const mbRes = await runner.exec(
        ['merge-base', '--end-of-options', base, 'HEAD'],
        { cwd: repo.root, allowNonZeroExit: [1, 128] },
        ctx,
      );
      if (mbRes.exitCode !== 0) {
        const nonCommit = NON_COMMIT_OBJECT.exec(mbRes.stderr);
        if (nonCommit !== null) throw mergeBaseNeedsCommits(nonCommit, { base });
        const mbLower = mbRes.stderr.toLowerCase();
        if (mbRes.exitCode === 1) {
          throw validationError(
            `No merge base exists between "${base}" and HEAD (unrelated histories).`,
            { reason: 'no_merge_base', base },
          );
        }
        if (
          mbLower.includes('not a valid object name') ||
          mbLower.includes('not a valid commit') ||
          mbLower.includes('no merge base')
        ) {
          const detailMsg = mbLower.includes('head') ? ' (HEAD has no commits yet)' : '';
          throw validationError(`No merge base exists between "${base}" and HEAD${detailMsg}.`, {
            reason: 'no_merge_base',
            base,
          });
        }
        throw classifyGitStderr(mbRes.stderr, { command: 'merge-base', exitCode: mbRes.exitCode });
      }
      targetRef = mbRes.stdout.trim();
      targetLabel = `merge-base(${base}, HEAD)`;
    }
    if (staged) {
      comparisonFlags.push('--staged');
      refArgs.push('--end-of-options', targetRef);
      comparison = `index vs ${targetLabel}`;
    } else {
      refArgs.push('--end-of-options', targetRef);
      comparison = `working tree vs ${targetLabel}`;
      isWorkingTreeComparison = true;
    }
  } else if (staged) {
    comparisonFlags.push('--staged');
    comparison = 'index vs HEAD';
  } else {
    comparison = 'working tree vs index';
    isWorkingTreeComparison = true;
  }

  const sharedFlags: string[] = [...comparisonFlags, ...(ignoreWhitespace ? ['-w'] : [])];
  const pathArgs: string[] = paths && paths.length > 0 ? ['--', ...paths] : [];

  // Run the per-file stats reads and (when requested) the patch in parallel.
  let stats: Awaited<ReturnType<typeof readDiffFileStats>>;
  let patchRes: Awaited<ReturnType<typeof runner.exec>> | undefined;
  try {
    [stats, patchRes] = await Promise.all([
      readDiffFileStats(
        repo.root,
        { kind: 'diff', args: [...sharedFlags, ...refArgs, ...pathArgs] },
        ctx,
        { excludeGenerated },
      ),
      detail === 'patch'
        ? runner.exec(
            ['diff', ...sharedFlags, '-M', `-U${contextLines}`, ...refArgs, ...pathArgs],
            { cwd: repo.root },
            ctx,
          )
        : Promise.resolve(undefined),
    ]);
  } catch (error) {
    if (base === undefined || !(error instanceof McpError)) throw error;
    const stderr = typeof error.data?.stderr === 'string' ? error.data.stderr : '';
    if (head !== undefined && mergeBase) {
      const nonCommit = NON_COMMIT_OBJECT.exec(stderr);
      if (nonCommit !== null) throw mergeBaseNeedsCommits(nonCommit, { base, head }, error);
      if (stderr.toLowerCase().includes('no merge base')) {
        throw validationError(
          `No merge base exists between "${base}" and "${head}" (unrelated histories).`,
          { reason: 'no_merge_base', base, head },
          { cause: error },
        );
      }
    } else if (error.code === JsonRpcErrorCode.InternalError) {
      // git answers a file it cannot compare with its usage text, which names neither side.
      for (const [ref, sha] of sides) {
        if ((await resolveRefSha(repo.root, `${sha}^{blob}`, ctx)) === null) continue;
        throw validationError(
          `git cannot compare ${comparison}: "${ref}" names a file, which it compares only with another file or with the one working-tree file that paths names.`,
          { reason: 'incomparable_refs', ref },
          { cause: error },
        );
      }
    }
    throw error;
  }

  const { files } = stats;
  let totalInsertions = stats.totals.insertions;
  const truncatedFiles: string[] = [];
  let patch = '';
  // True once maxBytes drops a file's hunks; the untracked file cap is reported separately.
  let patchCut = false;

  if (detail === 'patch') {
    const budgeted = splitAndBudgetPatch(patchRes?.stdout ?? '', { excludeGenerated, maxBytes });
    patch = budgeted.patch;
    if (budgeted.truncatedFiles.length > 0) {
      patchCut = true;
      truncatedFiles.push(...budgeted.truncatedFiles);
      const truncatedSet = new Set(budgeted.truncatedFiles);
      for (const file of files) {
        if (truncatedSet.has(file.path)) file.truncated = true;
      }
    }
  }
  let usedBytes = Buffer.byteLength(patch, 'utf8');

  // Untracked files (working-tree comparisons only, never mutating the index).
  let untrackedProcessed = 0;
  let untrackedOverCap = 0;
  if (includeUntracked && isWorkingTreeComparison) {
    const lsRes = await runner.exec(
      ['ls-files', '-o', '--exclude-standard', '-z', ...pathArgs],
      { cwd: repo.root },
      ctx,
    );
    const untrackedPaths = lsRes.stdout.split('\0').filter((entry) => entry.length > 0);
    await assertRepoFilePathsInsideBaseDir(repo.root, untrackedPaths, ctx);

    const readNumstat = async (relPath: string): Promise<NumstatEntry | undefined> => {
      const res = await runner.exec(
        ['diff', '--no-index', '--numstat', '-z', '--', NULL_DEVICE, relPath],
        { cwd: repo.root, allowNonZeroExit: [1] },
        ctx,
      );
      // An empty file prints no numstat line.
      return parseNumstatZ(res.stdout)[0];
    };
    let chunkNumstats: (NumstatEntry | undefined)[] = [];

    for (const [index, relPath] of untrackedPaths.entries()) {
      const excluded = excludeGenerated && isGeneratedLockFile(relPath);
      const overFileCap = untrackedProcessed >= MAX_UNTRACKED_DIFF_FILES;

      // Past the file cap or an exhausted byte budget, list the file without spawning git.
      if (overFileCap || (detail === 'patch' && usedBytes >= maxBytes)) {
        files.push({
          path: relPath,
          change: 'added',
          insertions: 0,
          deletions: 0,
          binary: false,
          ...(excluded ? { excluded: true } : { truncated: true }),
        });
        if (!excluded) {
          truncatedFiles.push(relPath);
          if (overFileCap) untrackedOverCap += 1;
          else patchCut = true;
        }
        continue;
      }

      untrackedProcessed += 1;
      /**
       * The files diffed here are always a prefix of the list (the cap and an
       * exhausted budget skip every file after them), so each chunk's first
       * file reads the whole chunk's line counts in parallel. A chunk the
       * budget cuts short leaves its remaining reads unused.
       */
      if (index % UNTRACKED_NUMSTAT_CHUNK === 0) {
        chunkNumstats = await Promise.all(
          untrackedPaths
            .slice(index, Math.min(index + UNTRACKED_NUMSTAT_CHUNK, MAX_UNTRACKED_DIFF_FILES))
            .map(readNumstat),
        );
      }
      const numstat = chunkNumstats[index % UNTRACKED_NUMSTAT_CHUNK];
      const insertions = numstat?.insertions ?? 0;
      totalInsertions += insertions;

      const fileEntry: DiffFileStat = {
        path: relPath,
        change: 'added',
        insertions,
        deletions: 0,
        binary: numstat?.binary ?? false,
        ...(excluded ? { excluded: true } : {}),
      };
      files.push(fileEntry);
      if (detail !== 'patch' || excluded) continue;

      /**
       * Skip the spawn when the file alone overruns the budget. lstat, not stat:
       * `diff --no-index` shows a symlink's target path, not the file it points to.
       */
      const { size } = await fs.lstat(path.resolve(repo.root, relPath));
      const filePatch =
        usedBytes + size > maxBytes
          ? undefined
          : (
              await runner.exec(
                ['diff', '--no-index', `-U${contextLines}`, '--', NULL_DEVICE, relPath],
                { cwd: repo.root, allowNonZeroExit: [1] },
                ctx,
              )
            ).stdout;
      const filePatchBytes = filePatch === undefined ? 0 : Buffer.byteLength(filePatch, 'utf8');
      if (filePatch !== undefined && usedBytes + filePatchBytes <= maxBytes) {
        patch += filePatch;
        usedBytes += filePatchBytes;
      } else {
        fileEntry.truncated = true;
        truncatedFiles.push(relPath);
        patchCut = true;
        usedBytes = maxBytes;
      }
    }
  }

  let notice: string | undefined;
  if (untrackedOverCap > 0) {
    notice = `Diffed the first ${MAX_UNTRACKED_DIFF_FILES} untracked files; truncatedFiles lists the remaining ${untrackedOverCap} without line counts or hunks. Call git_diff with paths to diff them.`;
  } else if (files.length === 0) {
    const fragments: string[] = [];
    if (base !== undefined && head !== undefined) {
      fragments.push(`No differences between ${base} and ${head}.`);
    } else if (isWorkingTreeComparison) {
      const status = await getRepositoryStatus(repo, ctx, { includeUntracked: true });
      if (base === undefined && status.staged.length > 0) {
        fragments.push('Changes are staged — call git_diff with staged: true.');
      }
      if (!includeUntracked && status.untracked.length > 0) {
        fragments.push('Untracked files are not shown — set includeUntracked: true.');
      }
    }
    if (fragments.length === 0) {
      fragments.push(`No differences in ${comparison}.`);
    }
    notice = fragments.join(' ');
  }

  const diff: DiffResult = {
    files,
    ...(detail === 'patch' ? { patch } : {}),
    totals: {
      files: files.length,
      insertions: totalInsertions,
      deletions: stats.totals.deletions,
    },
    ...(truncatedFiles.length > 0 ? { truncatedFiles } : {}),
  };

  return {
    comparison,
    diff,
    ...(notice !== undefined ? { notice } : {}),
    ...(patchCut
      ? { truncatedShown: Buffer.byteLength(patch, 'utf8'), truncatedCap: maxBytes }
      : {}),
  };
}
