/**
 * @fileoverview `diffRepository` backing `git_diff`: diffing across the
 * comparison matrix with generated lock-file exclusion, file-boundary byte
 * budgeting, and untracked files as additions.
 * @module services/git/operations/read/diff-repository
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import type { Context } from '@cyanheads/mcp-ts-core';
import {
  JsonRpcErrorCode,
  McpError,
  notFound,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import { classifyGitStderr, getGitRunner } from '../../git-runner.js';
import { measureFilePatches, splitAndBudgetPatch } from '../../parsers/diff.js';
import { assertWorkingTree } from '../../repository-layout.js';
import type { DiffResult, ResolvedRepo } from '../../types.js';
import { assertRepoFilePathsInsideBaseDir } from '../../working-directory.js';
import { readDiffFileStats } from '../diff-file-stats.js';
import { requireRefSha, resolveRefSha } from '../ref-resolution.js';
import { getRepositoryStatus } from '../repository-status.js';
import { DEFAULT_DIFF_MAX_BYTES } from './omitted-patches.js';
import { diffUntrackedFiles } from './untracked-files-diff.js';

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
  /** Zero-result guidance, and what git could not read or the untracked listing leaves out. */
  notice?: string;
  /** Each tracked file's own patch size by path, present only when `maxBytes` dropped a file's hunks. */
  patchBytes?: ReadonlyMap<string, number>;
  /** `maxBytes`, present (with `truncatedShown`) only when it dropped a file's hunks. */
  truncatedCap?: number;
  /** Patch bytes returned when `maxBytes` dropped a file's hunks. */
  truncatedShown?: number;
}

/** git's line naming the object it needed to be a commit. */
const NON_COMMIT_OBJECT = /^error: object ([0-9a-f]+) is a (blob|tree), not a commit$/m;

/** git's line for a `base...head` range whose sides have no merge base. */
const NO_MERGE_BASE = /^fatal: .+: no merge base$/m;

/** Pathspec magic that only spells out a plain path from the repository root. */
const PLAIN_PATH_MAGIC = /^:(?:\/(?![/!^:])|\((?:top|literal)(?:,(?:top|literal))*\))/;

/**
 * Says whether the single `paths` entry of a blob comparison names something
 * git could compare the blob with: `missing` when nothing is there, `other` for
 * a directory, a special file, or a pathspec that is not one plain path, and
 * `file` for the rest, one whose directory cannot be searched included.
 */
async function classifyWorkingTreeSide(
  root: string,
  pathspec: string,
): Promise<'file' | 'missing' | 'other'> {
  const plainPath = pathspec.replace(PLAIN_PATH_MAGIC, '');
  if (plainPath.startsWith(':')) return 'other';
  try {
    // `join`, not `resolve`: a trailing slash still asks for a directory, as it does for git.
    const stat = await fs.lstat(path.join(root, plainPath));
    return stat.isFile() || stat.isSymbolicLink() ? 'file' : 'other';
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'file';
  }
}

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
 * optionally includes untracked files (`diffUntrackedFiles`).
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
  const maxBytes = options.maxBytes ?? DEFAULT_DIFF_MAX_BYTES;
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
          throw validationError(`No merge base was found between "${base}" and HEAD.`, {
            reason: 'no_merge_base',
            base,
          });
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
            recovery: {
              hint: 'Set mergeBase: false to compare directly without a merge base, or make an initial commit on HEAD first.',
            },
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
      if (NO_MERGE_BASE.test(stderr)) {
        throw validationError(
          `No merge base was found between "${base}" and "${head}".`,
          { reason: 'no_merge_base', base, head },
          { cause: error },
        );
      }
    } else if (error.code === JsonRpcErrorCode.InternalError) {
      // git answers a file it cannot compare with its usage text, which names neither side.
      for (const [ref, sha] of sides) {
        if ((await resolveRefSha(repo.root, `${sha}^{blob}`, ctx)) === null) continue;
        const [filePath] = paths ?? [];
        if (filePath !== undefined && paths?.length === 1 && isWorkingTreeComparison) {
          const side = await classifyWorkingTreeSide(repo.root, filePath);
          if (side === 'missing') {
            throw notFound(
              `File "${filePath}" is not present in the working tree, so "${ref}" has nothing to compare with.`,
              { reason: 'file_not_found', filePath },
              { cause: error },
            );
          }
          // One file against one file: git's own error says what stopped it.
          if (side === 'file') throw error;
        }
        throw validationError(
          `git cannot compare ${comparison}: "${ref}" names a file, which it compares only with another file or with the one working-tree file that paths names.`,
          { reason: 'incomparable_refs', ref },
          { cause: error },
        );
      }
    }
    throw error;
  }

  let { files } = stats;
  let totalInsertions = stats.totals.insertions;
  let truncatedFiles: string[] = [];
  let patch = '';
  // True once maxBytes drops a file's hunks; the untracked file cap is reported separately.
  let patchCut = false;

  if (detail === 'patch') {
    const budgeted = splitAndBudgetPatch(patchRes?.stdout ?? '', { excludeGenerated, maxBytes });
    patch = budgeted.patch;
    if (budgeted.truncatedFiles.length > 0) {
      patchCut = true;
      truncatedFiles = budgeted.truncatedFiles;
      const truncatedSet = new Set(budgeted.truncatedFiles);
      for (const file of files) {
        if (truncatedSet.has(file.path)) file.truncated = true;
      }
    }
  }

  // Untracked files (working-tree comparisons only, never mutating the index).
  const notices: string[] = stats.unreadNotice === undefined ? [] : [stats.unreadNotice];
  if (includeUntracked && isWorkingTreeComparison) {
    const usedBytes = Buffer.byteLength(patch, 'utf8');
    const untracked = await diffUntrackedFiles(
      repo,
      { contextLines, detail, excludeGenerated, maxBytes, pathArgs, usedBytes },
      ctx,
    );
    files = [...files, ...untracked.files];
    totalInsertions += untracked.insertions;
    patch += untracked.patch;
    patchCut ||= untracked.patchCut;
    truncatedFiles = [...truncatedFiles, ...untracked.truncatedFiles];
    notices.push(...untracked.notices);
  }

  if (files.length === 0) {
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
    notices.unshift(...fragments);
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
    ...(notices.length > 0 ? { notice: notices.join(' ') } : {}),
    ...(patchCut
      ? {
          truncatedShown: Buffer.byteLength(patch, 'utf8'),
          truncatedCap: maxBytes,
          patchBytes: measureFilePatches(patchRes?.stdout ?? ''),
        }
      : {}),
  };
}
