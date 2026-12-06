/**
 * @fileoverview Read-only git domain operations backing the ten read tools:
 * diffing with file-boundary budgeting and untracked support, paginated log
 * with tip-anchored cursors, multi-object `git show` with signature
 * verification, line-range-validated `git blame`, reflog listing, unified ref
 * listing across six kinds, and changelog analysis context gathering.
 * @module services/git/operations/read-ops
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Context } from '@cyanheads/mcp-ts-core';
import { notFound, validationError } from '@cyanheads/mcp-ts-core/errors';
import { getServerConfig, matchGlobPattern } from '@/config/server-config.js';
import { DIFF_SAFE_FLAGS, getGitRunner } from '../git-runner.js';
import {
  BRANCH_FOR_EACH_REF_FORMAT,
  buildLogFormat,
  decodeLogCursor,
  decodeOffsetCursor,
  encodeLogCursor,
  encodeOffsetCursor,
  formatUnixTimestampWithTz,
  isGeneratedLockFile,
  mergeDiffStats,
  parseBlamePorcelain,
  parseBranchesForEachRef,
  parseGitSignatureInfo,
  parseLogOutput,
  parseNameStatusZ,
  parseNumstatZ,
  parseRecoveryRefs,
  parseReflogOutput,
  parseStashList,
  parseTagsForEachRef,
  parseWorktreeListPorcelain,
  RECOVERY_FOR_EACH_REF_FORMAT,
  REFLOG_FORMAT,
  STASH_LIST_FORMAT,
  splitAndBudgetPatch,
  TAG_FOR_EACH_REF_FORMAT,
} from '../parsers/index.js';
import type {
  BlameResult,
  BranchRef,
  DiffFileStat,
  DiffResult,
  LogCommit,
  RecoveryRef,
  ReflogEntry,
  RemoteRef,
  ResolvedRepo,
  SignatureInfo,
  SignatureStatus,
  StashRef,
  TagRef,
  WorktreeRef,
} from '../types.js';
import { assertRepoFilePathsInsideBaseDir } from '../working-directory.js';
import {
  assertMultiModeFields,
  getRepositoryStatus,
  listConfiguredRemotes,
  type NextToolSuggestion,
  resolveRefSha,
} from './shared-ops.js';

// --- Shared helpers ---

/** Slices a UTF-8 string cleanly at `maxBytes` without splitting a multi-byte character. */
function truncateUtf8Bytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, 'utf8');
  if (buf.byteLength <= maxBytes) {
    return { text, truncated: false };
  }

  let end = maxBytes;
  // Walk back past UTF-8 continuation bytes (10xxxxxx) if we landed mid-codepoint.
  while (end > 0 && ((buf[end] ?? 0) & 0xc0) === 0x80) {
    end -= 1;
  }

  return {
    text: buf.subarray(0, end).toString('utf8'),
    truncated: true,
  };
}

/** Checks whether text content looks binary using git's NUL-byte heuristic on the first 8 KB. */
function looksBinary(text: string): boolean {
  return text.slice(0, 8000).includes('\0');
}

/** Checks whether `HEAD` is an unborn branch (exists as a symbolic ref, zero commits). */
async function isUnbornHead(root: string, ctx: Context): Promise<boolean> {
  const runner = getGitRunner();
  const [headCommit, symRef] = await Promise.all([
    resolveRefSha(root, 'HEAD^{commit}', ctx),
    runner.exec(
      ['symbolic-ref', '--quiet', 'HEAD'],
      { cwd: root, allowNonZeroExit: [1, 128] },
      ctx,
    ),
  ]);
  return headCommit === null && symRef.exitCode === 0;
}

/** Counts logical lines in a text file (empty file → 0). */
function countLines(content: string): number {
  if (content.length === 0) return 0;
  let newlines = 0;
  for (let i = 0; i < content.length; i += 1) {
    if (content.charCodeAt(i) === 0x0a) newlines += 1;
  }
  return content.endsWith('\n') ? newlines : newlines + 1;
}

// --- 1. diffRepository ---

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
  notice?: string;
  truncatedCap?: number;
  truncatedShown?: number;
}

const MAX_UNTRACKED_DIFF_FILES = 200;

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

  if (paths && paths.length > 0) {
    await assertRepoFilePathsInsideBaseDir(repo.root, paths, ctx);
  }

  if (base !== undefined) {
    const resolvedBase = await resolveRefSha(repo.root, base, ctx);
    if (resolvedBase === null) {
      throw notFound(`Reference "${base}" not found.`, { reason: 'ref_not_found', ref: base });
    }
  }

  if (head !== undefined) {
    const resolvedHead = await resolveRefSha(repo.root, head, ctx);
    if (resolvedHead === null) {
      throw notFound(`Reference "${head}" not found.`, { reason: 'ref_not_found', ref: head });
    }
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
    if (staged) {
      comparisonFlags.push('--staged');
      refArgs.push('--end-of-options', base);
      comparison = `index vs ${base}`;
    } else {
      refArgs.push('--end-of-options', base);
      comparison = `working tree vs ${base}`;
      isWorkingTreeComparison = true;
    }
  } else if (staged) {
    comparisonFlags.push('--staged');
    comparison = 'index vs HEAD';
  } else {
    comparison = 'working tree vs index';
    isWorkingTreeComparison = true;
  }

  const sharedFlags: string[] = [
    ...DIFF_SAFE_FLAGS,
    ...comparisonFlags,
    ...(ignoreWhitespace ? ['-w'] : []),
  ];
  const pathArgs: string[] = paths && paths.length > 0 ? ['--', ...paths] : [];

  // Run numstat, name-status, and (when requested) patch in parallel.
  const numstatPromise = runner.exec(
    ['diff', ...sharedFlags, '--numstat', '-z', '-M', ...refArgs, ...pathArgs],
    { cwd: repo.root },
    ctx,
  );
  const nameStatusPromise = runner.exec(
    ['diff', ...sharedFlags, '--name-status', '-z', '-M', ...refArgs, ...pathArgs],
    { cwd: repo.root },
    ctx,
  );
  const patchPromise =
    detail === 'patch'
      ? runner.exec(
          ['diff', ...sharedFlags, '-M', `-U${contextLines}`, ...refArgs, ...pathArgs],
          { cwd: repo.root },
          ctx,
        )
      : Promise.resolve(undefined);

  const [numstatRes, nameStatusRes, patchRes] = await Promise.all([
    numstatPromise,
    nameStatusPromise,
    patchPromise,
  ]);

  const merged = mergeDiffStats(
    parseNumstatZ(numstatRes.stdout),
    parseNameStatusZ(nameStatusRes.stdout),
    { excludeGenerated },
  );

  const files: DiffFileStat[] = [...merged.files];
  let totalInsertions = merged.totals.insertions;
  const totalDeletions = merged.totals.deletions;
  const rawPatch = patchRes?.stdout ?? '';

  let finalPatch: string | undefined;
  const truncatedFilesList: string[] = [];
  let usedBytes = 0;

  if (detail === 'patch') {
    const trackedBudgeted = splitAndBudgetPatch(rawPatch, { excludeGenerated, maxBytes });
    finalPatch = trackedBudgeted.patch;
    usedBytes = Buffer.byteLength(finalPatch, 'utf8');
    if (trackedBudgeted.truncatedFiles.length > 0) {
      truncatedFilesList.push(...trackedBudgeted.truncatedFiles);
      const truncatedSet = new Set(trackedBudgeted.truncatedFiles);
      for (const file of files) {
        if (truncatedSet.has(file.path)) {
          file.truncated = true;
        }
      }
    }
  }

  // Untracked files (working-tree comparisons only, never mutating the index).
  let untrackedProcessed = 0;
  if (includeUntracked && isWorkingTreeComparison && !repo.bare) {
    const lsArgs = ['ls-files', '-o', '--exclude-standard', '-z', ...pathArgs];
    const lsRes = await runner.exec(lsArgs, { cwd: repo.root }, ctx);
    const untrackedPaths = lsRes.stdout.split('\0').filter((entry) => entry.length > 0);

    if (untrackedPaths.length > 0) {
      await assertRepoFilePathsInsideBaseDir(repo.root, untrackedPaths, ctx);

      const untrackedPatchParts: string[] = [];
      for (const relPath of untrackedPaths) {
        const excluded = excludeGenerated && isGeneratedLockFile(relPath);
        const overFileCap = untrackedProcessed >= MAX_UNTRACKED_DIFF_FILES;
        const overByteBudget = detail === 'patch' && usedBytes >= maxBytes;

        if (overFileCap || overByteBudget) {
          files.push({
            path: relPath,
            change: 'added',
            insertions: 0,
            deletions: 0,
            binary: false,
            ...(excluded ? { excluded: true } : { truncated: true }),
          });
          if (!excluded) {
            truncatedFilesList.push(relPath);
          }
          continue;
        }

        untrackedProcessed += 1;
        const statRes = await runner.exec(
          ['diff', '--no-index', ...DIFF_SAFE_FLAGS, '--numstat', '-z', '--', os.devNull, relPath],
          { cwd: repo.root, allowNonZeroExit: [1] },
          ctx,
        );

        const parsedUntracked = parseNumstatZ(statRes.stdout)[0];
        const insertions = parsedUntracked?.insertions ?? 0;
        const binary = parsedUntracked?.binary ?? false;
        totalInsertions += insertions;

        const fileEntry: DiffFileStat = {
          path: relPath,
          change: 'added',
          insertions,
          deletions: 0,
          binary,
          ...(excluded ? { excluded: true } : {}),
        };
        files.push(fileEntry);

        if (detail === 'patch' && !excluded) {
          // Pre-check file size before spawning `git diff --no-index` for patch output.
          let knownTooBig = false;
          try {
            const st = await fs.stat(path.resolve(repo.root, relPath));
            if (usedBytes + st.size > maxBytes) {
              knownTooBig = true;
            }
          } catch {
            // Fall through to git diff --no-index if stat fails.
          }

          if (knownTooBig) {
            fileEntry.truncated = true;
            truncatedFilesList.push(relPath);
            usedBytes = maxBytes;
            continue;
          }

          const filePatchRes = await runner.exec(
            [
              'diff',
              '--no-index',
              ...DIFF_SAFE_FLAGS,
              `-U${contextLines}`,
              '--',
              os.devNull,
              relPath,
            ],
            { cwd: repo.root, allowNonZeroExit: [1] },
            ctx,
          );
          if (filePatchRes.stdout.length > 0) {
            const prevChunk =
              untrackedPatchParts.length > 0
                ? (untrackedPatchParts[untrackedPatchParts.length - 1] ?? '')
                : (finalPatch ?? '');
            const sep = prevChunk.length > 0 && !prevChunk.endsWith('\n') ? '\n' : '';
            const candidate = `${sep}${filePatchRes.stdout}`;
            const candidateBytes = Buffer.byteLength(candidate, 'utf8');
            if (usedBytes + candidateBytes <= maxBytes) {
              untrackedPatchParts.push(candidate);
              usedBytes += candidateBytes;
            } else {
              fileEntry.truncated = true;
              truncatedFilesList.push(relPath);
              usedBytes = maxBytes;
            }
          }
        }
      }

      if (detail === 'patch' && untrackedPatchParts.length > 0) {
        finalPatch = `${finalPatch ?? ''}${untrackedPatchParts.join('')}`;
      }
    }
  }

  const truncatedFiles = truncatedFilesList.length > 0 ? truncatedFilesList : undefined;

  // Zero-result diagnostic notice fragments.
  let notice: string | undefined;
  if (files.length === 0) {
    const fragments: string[] = [];
    if (base !== undefined && head !== undefined) {
      fragments.push(`No differences between ${base} and ${head}.`);
    } else if (!repo.bare) {
      const status = await getRepositoryStatus(repo, ctx, { includeUntracked: true });
      if (!base && !head && !staged && status.staged.length > 0) {
        fragments.push('Changes are staged — call git_diff with staged: true.');
      }
      if (isWorkingTreeComparison && !includeUntracked && status.untracked.length > 0) {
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
    ...(detail === 'patch' ? { patch: finalPatch ?? '' } : {}),
    totals: {
      files: files.length,
      insertions: totalInsertions,
      deletions: totalDeletions,
    },
    ...(truncatedFiles !== undefined ? { truncatedFiles } : {}),
  };

  const patchShownBytes =
    finalPatch !== undefined ? Buffer.byteLength(finalPatch, 'utf8') : undefined;

  return {
    comparison,
    diff,
    ...(notice !== undefined ? { notice } : {}),
    ...(truncatedFiles !== undefined
      ? detail === 'patch' && patchShownBytes !== undefined
        ? { truncatedShown: patchShownBytes, truncatedCap: maxBytes }
        : { truncatedShown: untrackedProcessed, truncatedCap: MAX_UNTRACKED_DIFF_FILES }
      : {}),
  };
}

// --- 2. logRepository ---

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

/** Splits a revision range (`A...B` or `A..B`) into left, operator, and right parts. */
function splitRevisionRange(revision: string): {
  left?: string;
  op?: '..' | '...';
  right: string;
} {
  const tripleIdx = revision.indexOf('...');
  if (tripleIdx !== -1) {
    return {
      left: revision.slice(0, tripleIdx) || 'HEAD',
      op: '...',
      right: revision.slice(tripleIdx + 3) || 'HEAD',
    };
  }
  const doubleIdx = revision.indexOf('..');
  if (doubleIdx !== -1) {
    return {
      left: revision.slice(0, doubleIdx) || 'HEAD',
      op: '..',
      right: revision.slice(doubleIdx + 2) || 'HEAD',
    };
  }
  return { right: revision };
}

/**
 * Queries commit history with filtering, optional stat/patch detail, signature
 * verification, and tip-anchored opaque cursor pagination. Never applies a
 * hidden byte budget against `nextCursor`.
 */
export async function logRepository(
  repo: ResolvedRepo,
  options: LogRepositoryOptions,
  ctx: Context,
): Promise<LogRepositoryResult> {
  const runner = getGitRunner();
  const rawRevision = options.revision ?? 'HEAD';
  const paths = options.paths;
  const follow = options.follow ?? false;
  const detail = options.detail ?? 'summary';
  const verifySignatures = options.verifySignatures ?? false;
  const limit = options.limit ?? 20;

  if (follow && paths?.length !== 1) {
    throw validationError('Parameter follow requires exactly one entry in paths.', {
      reason: 'follow_requires_single_path',
    });
  }

  if (paths && paths.length > 0) {
    await assertRepoFilePathsInsideBaseDir(repo.root, paths, ctx);
  }

  const appliedFilters: LogAppliedFilters = {
    revision: rawRevision,
    detail,
    limit,
    ...(paths && paths.length > 0 ? { paths: [...paths] } : {}),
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

  const rangeParts = splitRevisionRange(rawRevision);
  let tipSha: string;
  let offset = 0;
  let effectiveRevision: string;

  if (options.cursor !== undefined) {
    const decoded = decodeLogCursor(options.cursor);
    const verifiedTip = await resolveRefSha(repo.root, `${decoded.tip}^{commit}`, ctx);
    if (verifiedTip === null) {
      throw validationError('Pagination cursor tip no longer exists in this repository.', {
        reason: 'invalid_cursor',
      });
    }
    tipSha = verifiedTip;
    offset = decoded.offset;
    if (rangeParts.op && rangeParts.left) {
      const leftSha = await resolveRefSha(repo.root, `${rangeParts.left}^{commit}`, ctx);
      if (leftSha === null) {
        throw notFound(`Reference "${rangeParts.left}" not found.`, {
          reason: 'ref_not_found',
          ref: rangeParts.left,
        });
      }
      effectiveRevision = `${leftSha}${rangeParts.op}${tipSha}`;
    } else {
      effectiveRevision = tipSha;
    }
  } else {
    if (rangeParts.op && rangeParts.left) {
      const [leftSha, rightSha] = await Promise.all([
        resolveRefSha(repo.root, `${rangeParts.left}^{commit}`, ctx),
        resolveRefSha(repo.root, `${rangeParts.right}^{commit}`, ctx),
      ]);
      if (leftSha === null) {
        throw notFound(`Reference "${rangeParts.left}" not found.`, {
          reason: 'ref_not_found',
          ref: rangeParts.left,
        });
      }
      if (rightSha === null) {
        throw notFound(`Reference "${rangeParts.right}" not found.`, {
          reason: 'ref_not_found',
          ref: rangeParts.right,
        });
      }
      tipSha = rightSha;
      effectiveRevision = `${leftSha}${rangeParts.op}${rightSha}`;
    } else {
      const resolvedTip = await resolveRefSha(repo.root, `${rangeParts.right}^{commit}`, ctx);
      if (resolvedTip === null) {
        if (options.revision === undefined && (await isUnbornHead(repo.root, ctx))) {
          return {
            commits: [],
            appliedFilters,
            notice: 'Repository has no commits yet.',
          };
        }
        throw notFound(`Reference "${rawRevision}" not found.`, {
          reason: 'ref_not_found',
          ref: rawRevision,
        });
      }
      tipSha = resolvedTip;
      effectiveRevision = tipSha;
    }
  }

  const format = buildLogFormat({ includeSignature: verifySignatures });
  const args: string[] = [
    'log',
    ...DIFF_SAFE_FLAGS,
    '--decorate=short',
    `--format=${format}`,
    `--max-count=${limit + 1}`,
  ];

  if (offset > 0) args.push(`--skip=${offset}`);
  if (follow) args.push('--follow');
  if (options.author !== undefined) args.push(`--author=${options.author}`);
  if (options.grep !== undefined) {
    args.push('--extended-regexp', `--grep=${options.grep}`);
  }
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
  if (paths && paths.length > 0) {
    args.push('--', ...paths);
  }

  const res = await runner.exec(args, { cwd: repo.root }, ctx);
  const parsed = parseLogOutput(res.stdout, {
    detail,
    includeSignature: verifySignatures,
    nullTerminatedNumstat: detail === 'stat',
  });

  const hasMore = parsed.length > limit;
  const commits = hasMore ? parsed.slice(0, limit) : parsed;
  const nextCursor = hasMore ? encodeLogCursor(tipSha, offset + limit) : undefined;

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
      hints.push('pickaxe is case-sensitive; try pickaxeRegex with (?i)');
    }
    if (options.since !== undefined || options.until !== undefined) {
      activeLabels.push(
        [
          options.since !== undefined ? `since=${options.since}` : '',
          options.until !== undefined ? `until=${options.until}` : '',
        ]
          .filter(Boolean)
          .join(', '),
      );
      hints.push('widen the date range');
    }
    if (paths && paths.length > 0) {
      activeLabels.push(`paths=[${paths.join(', ')}]`);
      if (!follow) {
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

// --- 3. showObject ---

/** Annotated tag payload returned by `showObject`. */
export interface ShowTagObject {
  body?: string;
  date?: string;
  name: string;
  subject: string;
  tagger?: string;
  target: string;
  targetType: string;
}

/** Single entry of a git tree object returned by `showObject`. */
export interface ShowTreeEntry {
  hash: string;
  mode: string;
  name: string;
  type: string;
}

/** Result of `showObject`. */
export interface ShowObjectResult {
  binary?: boolean;
  commit?: LogCommit;
  content?: string;
  entries?: ShowTreeEntry[];
  files?: DiffFileStat[];
  hash: string;
  patch?: string;
  signature?: SignatureInfo;
  size?: number;
  tag?: ShowTagObject;
  truncatedCap?: number;
  truncatedShown?: number;
  type: 'commit' | 'tag' | 'tree' | 'blob';
}

/** Options for `showObject`. */
export interface ShowObjectOptions {
  detail?: 'stat' | 'patch';
  filePath?: string;
  maxBytes?: number;
  ref?: string;
  verifySignature?: boolean;
}

/** Strips an inline PGP/SSH/X.509 signature armor block from a raw annotated tag message. */
function stripTagSignatureBlock(message: string): { cleanMessage: string; hasSignature: boolean } {
  const sigMarkerRe = /^-----BEGIN (?:PGP|SSH|SIGNED|CMS|PKCS7)[^\n]*-----/m;
  const match = sigMarkerRe.exec(message);
  if (!match) {
    return { cleanMessage: message, hasSignature: false };
  }
  return {
    cleanMessage: message.slice(0, match.index),
    hasSignature: true,
  };
}

/** Parses `git cat-file -p <tag>` output into structured tag metadata. */
function parseRawTagObject(raw: string): { hasSignature: boolean; tag: ShowTagObject } {
  const sepIdx = raw.indexOf('\n\n');
  const headerBlock = sepIdx === -1 ? raw : raw.slice(0, sepIdx);
  const rawBody = sepIdx === -1 ? '' : raw.slice(sepIdx + 2);

  let target = '';
  let targetType = 'commit';
  let name = '';
  let tagger: string | undefined;
  let date: string | undefined;

  for (const line of headerBlock.split('\n')) {
    if (line.startsWith('object ')) {
      target = line.slice('object '.length).trim();
    } else if (line.startsWith('type ')) {
      targetType = line.slice('type '.length).trim();
    } else if (line.startsWith('tag ')) {
      name = line.slice('tag '.length).trim();
    } else if (line.startsWith('tagger ')) {
      const rest = line.slice('tagger '.length).trim();
      const taggerMatch = /^(.*)\s+(\d+)\s+([+-]\d{4})$/.exec(rest);
      if (taggerMatch?.[1] && taggerMatch[2] && taggerMatch[3]) {
        tagger = taggerMatch[1].trim();
        date = formatUnixTimestampWithTz(Number.parseInt(taggerMatch[2], 10), taggerMatch[3]);
      } else if (rest.length > 0) {
        tagger = rest;
      }
    }
  }

  const { cleanMessage, hasSignature } = stripTagSignatureBlock(rawBody);
  const normalizedMsg = cleanMessage.replaceAll('\r\n', '\n').trim();
  const firstNl = normalizedMsg.indexOf('\n');
  const subject = firstNl === -1 ? normalizedMsg : normalizedMsg.slice(0, firstNl).trim();
  const body = firstNl === -1 ? '' : normalizedMsg.slice(firstNl + 1).trim();

  return {
    hasSignature,
    tag: {
      name,
      target,
      targetType,
      ...(tagger !== undefined ? { tagger } : {}),
      ...(date !== undefined ? { date } : {}),
      subject,
      ...(body.length > 0 ? { body } : {}),
    },
  };
}

/** Parses `git verify-tag --raw` stderr into a normalized `SignatureInfo`. */
function parseVerifyTagOutput(
  exitCode: number,
  stderr: string,
  hasSignatureBlock: boolean,
): SignatureInfo {
  const detail = stderr.trim();
  const lower = detail.toLowerCase();

  if (lower.includes('allowedsignersfile') || lower.includes('gpg.ssh.allowedsignersfile')) {
    return {
      status: 'no-trust-config',
      format: 'ssh',
      detail:
        detail ||
        'SSH signature could not be verified because gpg.ssh.allowedSignersFile is not configured.',
    };
  }

  if (lower.includes('no signature found') || (!hasSignatureBlock && exitCode !== 0)) {
    return {
      status: 'unsigned',
      ...(detail.length > 0 ? { detail } : {}),
    };
  }

  let format: string | undefined;
  if (lower.includes('ssh') || lower.includes('openssh')) {
    format = 'ssh';
  } else if (lower.includes('[gnupg:]') || lower.includes('gpg') || lower.includes('pgp')) {
    format = 'openpgp';
  } else if (lower.includes('x509') || lower.includes('smime')) {
    format = 'x509';
  }

  let status: SignatureStatus = exitCode === 0 ? 'good' : 'unknown';
  let signer: string | undefined;
  let key: string | undefined;

  for (const line of detail.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith('[GNUPG:] ')) {
      const tokens = trimmed.slice('[GNUPG:] '.length).split(' ');
      const tag = tokens[0];
      if (tag === 'GOODSIG') {
        status = 'good';
        key = tokens[1];
        signer = tokens.slice(2).join(' ').trim() || undefined;
      } else if (tag === 'BADSIG') {
        status = 'bad';
        key = tokens[1];
        signer = tokens.slice(2).join(' ').trim() || undefined;
      } else if (tag === 'EXPSIG' || tag === 'EXPKEYSIG') {
        status = 'expired';
        key = tokens[1];
        signer = tokens.slice(2).join(' ').trim() || undefined;
      } else if (tag === 'REVKEYSIG') {
        status = 'revoked';
        key = tokens[1];
        signer = tokens.slice(2).join(' ').trim() || undefined;
      } else if (tag === 'TRUST_UNDEFINED' || tag === 'TRUST_NEVER') {
        if (status === 'good') status = 'untrusted';
      } else if (tag === 'VALIDSIG' && !key) {
        key = tokens[1];
      }
    } else if (trimmed.startsWith('Good "git" signature for ')) {
      status = 'good';
      format = 'ssh';
      const sshMatch = /^Good "git" signature for (.+?) with .* key (\S+)/.exec(trimmed);
      if (sshMatch?.[1]) signer = sshMatch[1];
      if (sshMatch?.[2]) key = sshMatch[2];
    } else if (trimmed.startsWith('Good "git" signature with ')) {
      status = 'untrusted';
      format = 'ssh';
    } else if (lower.includes('bad signature') || lower.includes('incorrect signature')) {
      status = 'bad';
    }
  }

  return {
    status,
    ...(format !== undefined ? { format } : {}),
    ...(signer !== undefined ? { signer } : {}),
    ...(key !== undefined ? { key } : {}),
    ...(detail.length > 0 ? { detail } : {}),
  };
}

/** Parses `git ls-tree -z` output into structured tree entries. */
function parseLsTreeZ(stdout: string): ShowTreeEntry[] {
  const entries: ShowTreeEntry[] = [];
  for (const record of stdout.split('\0')) {
    if (record.length === 0) continue;
    const tabIdx = record.indexOf('\t');
    if (tabIdx === -1) continue;
    const meta = record.slice(0, tabIdx).split(' ');
    const name = record.slice(tabIdx + 1);
    const mode = meta[0] ?? '';
    const type = meta[1] ?? '';
    const hash = meta[2] ?? '';
    if (hash.length === 0 || name.length === 0) continue;
    entries.push({ mode, type, hash, name });
  }
  return entries;
}

/**
 * Inspects a single git object (`commit`, `tag`, `tree`, or `blob`) or a file
 * at a given revision, with optional patch/content budgeting and signature
 * verification.
 */
export async function showObject(
  repo: ResolvedRepo,
  options: ShowObjectOptions,
  ctx: Context,
): Promise<ShowObjectResult> {
  const runner = getGitRunner();
  const ref = options.ref ?? 'HEAD';
  const detail = options.detail ?? 'patch';
  const verifySignature = options.verifySignature ?? false;
  const maxBytes = options.maxBytes ?? 100_000;

  if (options.filePath !== undefined) {
    await assertRepoFilePathsInsideBaseDir(repo.root, [options.filePath], ctx);

    const refSha = await resolveRefSha(repo.root, ref, ctx);
    if (refSha === null) {
      throw notFound(`Reference "${ref}" not found.`, { reason: 'ref_not_found', ref });
    }

    const spec = `${ref}:${options.filePath}`;
    const objectHash = await resolveRefSha(repo.root, spec, ctx);
    if (objectHash === null) {
      throw notFound(`File "${options.filePath}" not found at "${ref}".`, {
        reason: 'file_not_in_ref',
        ref,
        filePath: options.filePath,
      });
    }

    const typeRes = await runner.exec(
      ['cat-file', '-t', '--end-of-options', objectHash],
      { cwd: repo.root },
      ctx,
    );
    const objType = typeRes.stdout.trim();
    if (objType === 'tree') {
      const treeRes = await runner.exec(
        ['ls-tree', '-z', '--end-of-options', objectHash],
        { cwd: repo.root },
        ctx,
      );
      return {
        type: 'tree',
        hash: objectHash,
        entries: parseLsTreeZ(treeRes.stdout),
      };
    }

    const [sizeRes, contentRes] = await Promise.all([
      runner.exec(['cat-file', '-s', '--end-of-options', objectHash], { cwd: repo.root }, ctx),
      runner.exec(['cat-file', '-p', '--end-of-options', objectHash], { cwd: repo.root }, ctx),
    ]);
    const size = Number.parseInt(sizeRes.stdout.trim(), 10) || 0;
    const binary = looksBinary(contentRes.stdout);
    if (binary) {
      return {
        type: 'blob',
        hash: objectHash,
        binary: true,
        size,
      };
    }

    const budgeted = truncateUtf8Bytes(contentRes.stdout, maxBytes);
    return {
      type: 'blob',
      hash: objectHash,
      binary: false,
      size,
      content: budgeted.text,
      ...(budgeted.truncated
        ? {
            truncatedShown: Buffer.byteLength(budgeted.text, 'utf8'),
            truncatedCap: maxBytes,
          }
        : {}),
    };
  }

  const hash = await resolveRefSha(repo.root, ref, ctx);
  if (hash === null) {
    throw notFound(`Reference "${ref}" not found.`, { reason: 'ref_not_found', ref });
  }

  const typeRes = await runner.exec(
    ['cat-file', '-t', '--end-of-options', hash],
    { cwd: repo.root },
    ctx,
  );
  const rawType = typeRes.stdout.trim();

  if (rawType === 'commit') {
    const format = buildLogFormat({ includeSignature: verifySignature });
    const [metaRes, numstatRes, nameStatusRes, patchRes] = await Promise.all([
      runner.exec(
        ['show', ...DIFF_SAFE_FLAGS, '--no-patch', `--format=${format}`, '--end-of-options', hash],
        { cwd: repo.root },
        ctx,
      ),
      runner.exec(
        [
          'show',
          ...DIFF_SAFE_FLAGS,
          '--numstat',
          '-z',
          '-M',
          '--format=',
          '--end-of-options',
          hash,
        ],
        { cwd: repo.root },
        ctx,
      ),
      runner.exec(
        [
          'show',
          ...DIFF_SAFE_FLAGS,
          '--name-status',
          '-z',
          '-M',
          '--format=',
          '--end-of-options',
          hash,
        ],
        { cwd: repo.root },
        ctx,
      ),
      detail === 'patch'
        ? runner.exec(
            ['show', ...DIFF_SAFE_FLAGS, '-M', '-p', '--format=', '--end-of-options', hash],
            { cwd: repo.root },
            ctx,
          )
        : Promise.resolve(undefined),
    ]);

    const commit = parseLogOutput(metaRes.stdout, { includeSignature: verifySignature })[0];
    const cleanNumstat = numstatRes.stdout.replace(/^\r?\n+/, '');
    const cleanNameStatus = nameStatusRes.stdout.replace(/^\r?\n+/, '');
    const merged = mergeDiffStats(parseNumstatZ(cleanNumstat), parseNameStatusZ(cleanNameStatus), {
      excludeGenerated: false,
    });
    const files = merged.files;

    let patch: string | undefined;
    let truncatedShown: number | undefined;
    let truncatedCap: number | undefined;

    if (detail === 'patch') {
      const rawPatch = (patchRes?.stdout ?? '').replace(/^\r?\n+/, '');
      const budgeted = splitAndBudgetPatch(rawPatch, { excludeGenerated: false, maxBytes });
      patch = budgeted.patch;
      if (budgeted.truncatedFiles.length > 0) {
        const truncatedSet = new Set(budgeted.truncatedFiles);
        for (const f of files) {
          if (truncatedSet.has(f.path)) f.truncated = true;
        }
        truncatedShown = Buffer.byteLength(budgeted.patch, 'utf8');
        truncatedCap = maxBytes;
      }
    }

    const signature = verifySignature
      ? (commit?.signature ?? parseGitSignatureInfo('N'))
      : undefined;

    return {
      type: 'commit',
      hash,
      ...(commit !== undefined ? { commit } : {}),
      files,
      ...(detail === 'patch' ? { patch: patch ?? '' } : {}),
      ...(signature !== undefined ? { signature } : {}),
      ...(truncatedShown !== undefined && truncatedCap !== undefined
        ? { truncatedShown, truncatedCap }
        : {}),
    };
  }

  if (rawType === 'tag') {
    const rawTagRes = await runner.exec(
      ['cat-file', '-p', '--end-of-options', hash],
      { cwd: repo.root },
      ctx,
    );
    const { tag, hasSignature } = parseRawTagObject(rawTagRes.stdout);

    let signature: SignatureInfo | undefined;
    if (verifySignature) {
      const verifyRes = await runner.exec(
        ['verify-tag', '--raw', '--end-of-options', hash],
        { cwd: repo.root, allowNonZeroExit: [1] },
        ctx,
      );
      signature = parseVerifyTagOutput(verifyRes.exitCode, verifyRes.stderr, hasSignature);
    }

    return {
      type: 'tag',
      hash,
      tag,
      ...(signature !== undefined ? { signature } : {}),
    };
  }

  if (rawType === 'tree') {
    const treeRes = await runner.exec(
      ['ls-tree', '-z', '--end-of-options', hash],
      { cwd: repo.root },
      ctx,
    );
    return {
      type: 'tree',
      hash,
      entries: parseLsTreeZ(treeRes.stdout),
    };
  }

  // Default: blob
  const [sizeRes, contentRes] = await Promise.all([
    runner.exec(['cat-file', '-s', '--end-of-options', hash], { cwd: repo.root }, ctx),
    runner.exec(['cat-file', '-p', '--end-of-options', hash], { cwd: repo.root }, ctx),
  ]);
  const size = Number.parseInt(sizeRes.stdout.trim(), 10) || 0;
  const binary = looksBinary(contentRes.stdout);
  if (binary) {
    return {
      type: 'blob',
      hash,
      binary: true,
      size,
    };
  }

  const budgeted = truncateUtf8Bytes(contentRes.stdout, maxBytes);
  return {
    type: 'blob',
    hash,
    binary: false,
    size,
    content: budgeted.text,
    ...(budgeted.truncated
      ? {
          truncatedShown: Buffer.byteLength(budgeted.text, 'utf8'),
          truncatedCap: maxBytes,
        }
      : {}),
  };
}

// --- 4. blameFile ---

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
  cap?: number;
  lineCount: number;
  truncated: boolean;
}

/**
 * Attributes lines of a file to commits using `git blame --porcelain`.
 * Pre-counts lines at the target revision so `line_range_invalid` always
 * reports `data.lineCount`. Never combines `--end-of-options` and `--` on
 * `git blame`.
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
    const revSha = await resolveRefSha(repo.root, revision, ctx);
    if (revSha === null) {
      throw notFound(`Reference "${revision}" not found.`, {
        reason: 'ref_not_found',
        ref: revision,
      });
    }

    const catRes = await runner.exec(
      ['cat-file', '-p', '--end-of-options', `${revision}:${filePath}`],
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
        `File "${filePath}" (${stat.size} bytes) exceeds the ${maxBufferBytes}-byte buffer limit; narrow the inspection with startLine, endLine, or limit.`,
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
      truncated: false,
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

  let effectiveStart: number;
  let effectiveEnd: number;
  let truncated = false;

  if (startLine !== undefined || endLine !== undefined) {
    effectiveStart = startLine ?? 1;
    effectiveEnd = endLine ?? lineCount;
    if (effectiveStart > lineCount || effectiveEnd > lineCount) {
      throw validationError(
        `Requested line range ${effectiveStart}–${effectiveEnd} is outside "${filePath}" (${lineCount} lines).`,
        {
          reason: 'line_range_invalid',
          lineCount,
          recovery: {
            hint: `Use a range within the file's ${lineCount} lines.`,
          },
        },
      );
    }
  } else {
    effectiveStart = 1;
    effectiveEnd = Math.min(lineCount, limit);
    truncated = lineCount > limit;
  }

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
    truncated,
    ...(truncated ? { cap: limit } : {}),
  };
}

// --- 5. reflogEntries ---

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

  const parsed = parseReflogOutput(res.stdout);
  const hasMore = parsed.length > limit;
  const entries = hasMore ? parsed.slice(0, limit) : parsed;
  const nextCursor = hasMore ? encodeOffsetCursor(offset + limit) : undefined;

  return {
    entries,
    ...(nextCursor !== undefined ? { nextCursor } : {}),
    ...(entries.length === 0 ? { notice: `No reflog entries recorded for ${ref}.` } : {}),
  };
}

// --- 6. listRefs ---

/** Supported ref listing kinds for `git_list_refs`. */
export type RefKind = 'branches' | 'tags' | 'remotes' | 'stashes' | 'recovery' | 'worktrees';

/** Options for `listRefs`. */
export interface ListRefsOptions {
  contains?: string;
  cursor?: string;
  kind?: RefKind;
  limit?: number;
  merged?: string;
  notMerged?: string;
  pattern?: string;
  pointsAt?: string;
  scope?: 'local' | 'remote' | 'all';
  tool?: string;
}

/** Result of `listRefs`. */
export interface ListRefsResult {
  branches?: BranchRef[];
  cap: number;
  kind: RefKind;
  nextCursor?: string;
  notice?: string;
  recovery?: RecoveryRef[];
  remotes?: RemoteRef[];
  shown: number;
  stashes?: StashRef[];
  tags?: TagRef[];
  totalCount: number;
  truncated: boolean;
  worktrees?: WorktreeRef[];
}

const SHARED_LIST_REF_FIELDS = ['path', 'kind', 'limit', 'cursor'] as const;

const LIST_REFS_ALLOWED_FIELDS: Record<RefKind, readonly string[]> = {
  branches: [...SHARED_LIST_REF_FIELDS, 'scope', 'merged', 'notMerged', 'contains', 'pattern'],
  tags: [...SHARED_LIST_REF_FIELDS, 'pattern', 'contains', 'pointsAt'],
  remotes: [...SHARED_LIST_REF_FIELDS],
  stashes: [...SHARED_LIST_REF_FIELDS],
  recovery: [...SHARED_LIST_REF_FIELDS, 'tool'],
  worktrees: [...SHARED_LIST_REF_FIELDS],
};

/**
 * Lists branches, tags, remotes, stashes, recovery captures, or worktrees with
 * per-kind field validation, filtering, and offset-cursor pagination.
 */
export async function listRefs(
  repo: ResolvedRepo,
  options: ListRefsOptions,
  ctx: Context,
): Promise<ListRefsResult> {
  const runner = getGitRunner();
  const kind: RefKind = options.kind ?? 'branches';
  const limit = options.limit ?? 25;
  const offset = options.cursor !== undefined ? decodeOffsetCursor(options.cursor) : 0;

  assertMultiModeFields(
    kind,
    options as Record<string, unknown>,
    [],
    LIST_REFS_ALLOWED_FIELDS[kind],
  );

  if (kind === 'branches') {
    const scope = options.scope ?? 'local';
    for (const refFilter of [options.merged, options.notMerged, options.contains]) {
      if (refFilter !== undefined) {
        const resolved = await resolveRefSha(repo.root, refFilter, ctx);
        if (resolved === null) {
          throw notFound(`Filter reference "${refFilter}" not found.`, {
            reason: 'ref_not_found',
            ref: refFilter,
          });
        }
      }
    }

    const namespaces =
      scope === 'local'
        ? ['refs/heads']
        : scope === 'remote'
          ? ['refs/remotes']
          : ['refs/heads', 'refs/remotes'];

    const args: string[] = ['for-each-ref', `--format=${BRANCH_FOR_EACH_REF_FORMAT}`];
    if (options.merged !== undefined) args.push(`--merged=${options.merged}`);
    if (options.notMerged !== undefined) args.push(`--no-merged=${options.notMerged}`);
    if (options.contains !== undefined) args.push(`--contains=${options.contains}`);
    args.push('--end-of-options', ...namespaces);

    const res = await runner.exec(args, { cwd: repo.root }, ctx);
    let allBranches = parseBranchesForEachRef(res.stdout);
    if (options.pattern !== undefined) {
      const pattern = options.pattern;
      allBranches = allBranches.filter((b) => matchGlobPattern(pattern, b.name));
    }

    const totalCount = allBranches.length;
    const page = allBranches.slice(offset, offset + limit);
    const hasMore = offset + page.length < totalCount;
    const nextCursor = hasMore ? encodeOffsetCursor(offset + limit) : undefined;

    let notice: string | undefined;
    if (totalCount === 0) {
      const hasFilter =
        options.merged !== undefined ||
        options.notMerged !== undefined ||
        options.contains !== undefined ||
        options.pattern !== undefined;
      if (hasFilter) {
        notice = 'No branches matched the filter; drop it to list all.';
      } else if (scope === 'local') {
        notice = "Remote branches are listed with scope: 'remote' or 'all'.";
      }
    }

    return {
      kind,
      branches: page,
      ...(nextCursor !== undefined ? { nextCursor } : {}),
      totalCount,
      shown: page.length,
      cap: limit,
      truncated: hasMore,
      ...(notice !== undefined ? { notice } : {}),
    };
  }

  if (kind === 'tags') {
    for (const refFilter of [options.contains, options.pointsAt]) {
      if (refFilter !== undefined) {
        const resolved = await resolveRefSha(repo.root, refFilter, ctx);
        if (resolved === null) {
          throw notFound(`Filter reference "${refFilter}" not found.`, {
            reason: 'ref_not_found',
            ref: refFilter,
          });
        }
      }
    }

    const args: string[] = [
      'for-each-ref',
      '--sort=-creatordate',
      `--format=${TAG_FOR_EACH_REF_FORMAT}`,
    ];
    if (options.contains !== undefined) args.push(`--contains=${options.contains}`);
    if (options.pointsAt !== undefined) args.push(`--points-at=${options.pointsAt}`);
    args.push('--end-of-options', 'refs/tags');

    const res = await runner.exec(args, { cwd: repo.root }, ctx);
    let allTags = parseTagsForEachRef(res.stdout);
    if (options.pattern !== undefined) {
      const pattern = options.pattern;
      allTags = allTags.filter((t) => matchGlobPattern(pattern, t.name));
    }

    const totalCount = allTags.length;
    const page = allTags.slice(offset, offset + limit);
    const hasMore = offset + page.length < totalCount;
    const nextCursor = hasMore ? encodeOffsetCursor(offset + limit) : undefined;

    const hasFilter =
      options.contains !== undefined ||
      options.pointsAt !== undefined ||
      options.pattern !== undefined;
    const notice =
      totalCount === 0 && hasFilter
        ? 'No tags matched the filter; drop it to list all.'
        : undefined;

    return {
      kind,
      tags: page,
      ...(nextCursor !== undefined ? { nextCursor } : {}),
      totalCount,
      shown: page.length,
      cap: limit,
      truncated: hasMore,
      ...(notice !== undefined ? { notice } : {}),
    };
  }

  if (kind === 'remotes') {
    const allRemotes = await listConfiguredRemotes(repo.root, ctx);
    const totalCount = allRemotes.length;
    const page = allRemotes.slice(offset, offset + limit);
    const hasMore = offset + page.length < totalCount;
    const nextCursor = hasMore ? encodeOffsetCursor(offset + limit) : undefined;

    return {
      kind,
      remotes: page,
      ...(nextCursor !== undefined ? { nextCursor } : {}),
      totalCount,
      shown: page.length,
      cap: limit,
      truncated: hasMore,
      ...(totalCount === 0 ? { notice: 'No remotes are configured in this repository.' } : {}),
    };
  }

  if (kind === 'stashes') {
    const res = await runner.exec(
      ['stash', 'list', `--format=${STASH_LIST_FORMAT}`],
      { cwd: repo.root },
      ctx,
    );
    const allStashes = parseStashList(res.stdout);
    const totalCount = allStashes.length;
    const page = allStashes.slice(offset, offset + limit);
    const hasMore = offset + page.length < totalCount;
    const nextCursor = hasMore ? encodeOffsetCursor(offset + limit) : undefined;

    return {
      kind,
      stashes: page,
      ...(nextCursor !== undefined ? { nextCursor } : {}),
      totalCount,
      shown: page.length,
      cap: limit,
      truncated: hasMore,
      ...(totalCount === 0 ? { notice: 'No stash entries exist in this repository.' } : {}),
    };
  }

  if (kind === 'recovery') {
    const res = await runner.exec(
      [
        'for-each-ref',
        `--format=${RECOVERY_FOR_EACH_REF_FORMAT}`,
        '--end-of-options',
        'refs/git-mcp-server/recovery',
      ],
      { cwd: repo.root },
      ctx,
    );
    const allRecovery = parseRecoveryRefs(res.stdout, options.tool);
    const totalCount = allRecovery.length;
    const page = allRecovery.slice(offset, offset + limit);
    const hasMore = offset + page.length < totalCount;
    const nextCursor = hasMore ? encodeOffsetCursor(offset + limit) : undefined;

    const notice =
      totalCount === 0
        ? options.tool !== undefined
          ? `No recovery captures matched tool "${options.tool}"; drop the tool filter to list all.`
          : 'No server recovery captures exist in this repository.'
        : undefined;

    return {
      kind,
      recovery: page,
      ...(nextCursor !== undefined ? { nextCursor } : {}),
      totalCount,
      shown: page.length,
      cap: limit,
      truncated: hasMore,
      ...(notice !== undefined ? { notice } : {}),
    };
  }

  // kind === 'worktrees'
  const hasNullSep = runner.getVersion().hasWorktreeNullSep;
  const worktreeArgs = hasNullSep
    ? ['worktree', 'list', '--porcelain', '-z']
    : ['worktree', 'list', '--porcelain'];
  const res = await runner.exec(worktreeArgs, { cwd: repo.root }, ctx);
  const allWorktrees = parseWorktreeListPorcelain(res.stdout, repo.root, hasNullSep);
  const totalCount = allWorktrees.length;
  const page = allWorktrees.slice(offset, offset + limit);
  const hasMore = offset + page.length < totalCount;
  const nextCursor = hasMore ? encodeOffsetCursor(offset + limit) : undefined;

  return {
    kind,
    worktrees: page,
    ...(nextCursor !== undefined ? { nextCursor } : {}),
    totalCount,
    shown: page.length,
    cap: limit,
    truncated: hasMore,
  };
}

// --- 7. analyzeChangelog ---

/** Supported review frameworks for `git_changelog_analyze`. */
export type ChangelogReviewType =
  | 'security'
  | 'features'
  | 'storyline'
  | 'gaps'
  | 'breaking_changes'
  | 'quality';

const CHANGELOG_REVIEW_FRAMEWORKS: Record<ChangelogReviewType, string> = {
  security: `## Security Review
Examine the changelog entries and cross-reference with the provided git commits. Identify:
- Security-related commits (touching auth, crypto, input validation, dependency updates) that lack changelog documentation
- Changelog entries that understate the security implications of changes
- Patterns suggesting security debt (repeated quick-fixes to security-adjacent areas)
- Missing CVE references or security advisory links for dependency updates
- Changes to access control, session management, or data handling that should be called out explicitly`,

  features: `## Feature Trajectory Review
Analyze the progression of features documented in the changelog alongside recent commit activity to identify:
- Logical next features based on the development direction and momentum
- Features that appear partially implemented (started in one version, not completed in subsequent ones)
- Feature areas receiving heavy investment vs areas being neglected
- Opportunities for feature consolidation or decomposition
- Gaps between what commits show being built and what the changelog advertises`,

  storyline: `## Project Storyline Review
Narrate the project's evolution using the changelog as the primary source and tags as milestones:
- Describe the arc of the project from earliest to latest entry
- Identify major pivots, theme shifts, or focus changes between releases
- Highlight the most significant releases and what made them important
- Characterize the project's current phase (early development, rapid growth, stabilization, mature maintenance)
- Note the rhythm of releases — accelerating, steady, or slowing`,

  gaps: `## Gap Analysis
Cross-reference the changelog with the provided git commit history to find discrepancies:
- Commits that introduce meaningful changes but have no corresponding changelog entry
- Version bumps in tags that lack changelog documentation
- Categories of changes systematically under-documented (e.g., always documents features but never documents fixes or internal refactors)
- Time periods with high commit activity but sparse changelog updates
- Changelog entries that don't correspond to identifiable commits (phantom entries)`,

  breaking_changes: `## Breaking Changes Review
Analyze the changelog for breaking change documentation quality:
- Are breaking changes clearly marked and easy to find (dedicated section, visual callout)?
- Do major version bumps (in tags) correlate with documented breaking changes?
- Are migration paths or upgrade instructions provided for each breaking change?
- What is the frequency and pattern of breaking changes over time — increasing or stabilizing?
- Are breaking changes concentrated in certain areas of the project?
- Are deprecation notices given before removals?`,

  quality: `## Quality Trends Review
Examine commit history and changelog entries for code quality and process health indicators:
- Ratio of bug fixes to features over time — is the project stabilizing or accumulating debt?
- Commit message quality and consistency (conventional commits adherence, descriptive subjects)
- Frequency of "hotfix" or "emergency" patterns suggesting insufficient testing
- Documentation update frequency relative to code changes
- Release cadence regularity — predictable schedule or sporadic?
- Revert frequency and what it suggests about review/testing practices`,
};

/** Options for `analyzeChangelog`. */
export interface AnalyzeChangelogOptions {
  branch?: string;
  maxCommits?: number;
  maxTags?: number;
  pathArg?: string;
  reviewTypes: readonly ChangelogReviewType[];
  sinceTag?: string;
}

/** Compact commit summary returned by `analyzeChangelog`. */
export interface ChangelogCommitSummary {
  author: string;
  date: string;
  hash: string;
  refs?: string[];
  shortHash: string;
  subject: string;
}

/** Compact tag summary returned by `analyzeChangelog`. */
export interface ChangelogTagSummary {
  date?: string;
  name: string;
  subject?: string;
  target: string;
}

/** Result of `analyzeChangelog`. */
export interface AnalyzeChangelogResult {
  branch: string | null;
  commits: ChangelogCommitSummary[];
  commitsTruncated: boolean;
  guidance: string;
  maxCommits: number;
  maxTags: number;
  nextToolSuggestions: NextToolSuggestion[];
  tags: ChangelogTagSummary[];
  tagsTruncated: boolean;
}

/**
 * Gathers recent commit history, tags, current branch, and the requested
 * changelog review frameworks for LLM-driven changelog auditing.
 */
export async function analyzeChangelog(
  repo: ResolvedRepo,
  options: AnalyzeChangelogOptions,
  ctx: Context,
): Promise<AnalyzeChangelogResult> {
  const runner = getGitRunner();
  const maxCommits = options.maxCommits ?? 50;
  const maxTags = options.maxTags ?? 25;

  if (options.sinceTag !== undefined) {
    const resolved = await resolveRefSha(repo.root, options.sinceTag, ctx);
    if (resolved === null) {
      throw notFound(`Reference "${options.sinceTag}" not found.`, {
        reason: 'ref_not_found',
        ref: options.sinceTag,
      });
    }
  }

  if (options.branch !== undefined) {
    const resolved = await resolveRefSha(repo.root, options.branch, ctx);
    if (resolved === null) {
      throw notFound(`Branch or ref "${options.branch}" not found.`, {
        reason: 'ref_not_found',
        ref: options.branch,
      });
    }
  }

  const targetTip = options.branch ?? 'HEAD';
  const revRange = options.sinceTag !== undefined ? `${options.sinceTag}..${targetTip}` : targetTip;
  const allowUnborn = options.sinceTag === undefined && options.branch === undefined;

  const [logRes, tagRes, status] = await Promise.all([
    runner.exec(
      [
        'log',
        ...DIFF_SAFE_FLAGS,
        '--decorate=short',
        `--format=${buildLogFormat()}`,
        `--max-count=${maxCommits + 1}`,
        '--end-of-options',
        revRange,
      ],
      { cwd: repo.root, ...(allowUnborn ? { allowNonZeroExit: [128] } : {}) },
      ctx,
    ),
    runner.exec(
      [
        'for-each-ref',
        '--sort=-creatordate',
        `--count=${maxTags + 1}`,
        `--format=${TAG_FOR_EACH_REF_FORMAT}`,
        '--end-of-options',
        'refs/tags',
      ],
      { cwd: repo.root },
      ctx,
    ),
    getRepositoryStatus(repo, ctx, { includeUntracked: false }),
  ]);

  const parsedCommits = logRes.exitCode === 0 ? parseLogOutput(logRes.stdout) : [];
  const commitsTruncated = parsedCommits.length > maxCommits;
  const commits: ChangelogCommitSummary[] = (
    commitsTruncated ? parsedCommits.slice(0, maxCommits) : parsedCommits
  ).map((c) => ({
    hash: c.hash,
    shortHash: c.shortHash,
    subject: c.subject,
    author: c.author.name,
    date: c.author.date,
    ...(c.refs !== undefined && c.refs.length > 0 ? { refs: c.refs } : {}),
  }));

  const parsedTags = parseTagsForEachRef(tagRes.stdout);
  const tagsTruncated = parsedTags.length > maxTags;
  const tags: ChangelogTagSummary[] = (
    tagsTruncated ? parsedTags.slice(0, maxTags) : parsedTags
  ).map((t) => ({
    name: t.name,
    target: t.target,
    ...(t.date !== undefined ? { date: t.date } : {}),
    ...(t.subject !== undefined ? { subject: t.subject } : {}),
  }));

  const uniqueTypes = [...new Set(options.reviewTypes)];
  const preamble =
    'Read the project changelog file (for example `CHANGELOG.md` or `changelog/`) directly with your file tools, then cross-reference it against the git commits and tags provided below. For each review type, produce structured findings citing specific changelog entries and commit hashes.';
  const guidance = `${preamble}\n\n${uniqueTypes.map((t) => CHANGELOG_REVIEW_FRAMEWORKS[t]).join('\n\n')}`;

  const nextToolSuggestions: NextToolSuggestion[] = [];
  if (
    options.sinceTag !== undefined &&
    (uniqueTypes.includes('gaps') || uniqueTypes.includes('breaking_changes'))
  ) {
    nextToolSuggestions.push({
      toolName: 'git_log',
      reason: `Inspect per-file diff statistics for commits in ${options.sinceTag}..${targetTip} to catch undocumented changes or breaking API edits.`,
      args: {
        ...(options.pathArg !== undefined ? { path: options.pathArg } : {}),
        revision: `${options.sinceTag}..${targetTip}`,
        detail: 'stat',
      },
    });
  }

  return {
    guidance,
    commits,
    tags,
    branch: status.branch,
    nextToolSuggestions,
    commitsTruncated,
    tagsTruncated,
    maxCommits,
    maxTags,
  };
}
