/**
 * @fileoverview Pure parsers for `git diff --numstat -z -M`,
 * `git diff --name-status -z -M`, generated lock-file exclusion, and
 * file-boundary-preserving unified patch budgeting.
 * @module services/git/parsers/diff
 */

import path from 'node:path';
import type { DiffFileStat, DiffTotals, FileChangeKind } from '../types.js';
import { unescapeGitCQuotedPath } from './clean.js';

/** Lock files excluded from unified patches by default (`excludeGenerated: true`). */
export const GENERATED_LOCK_FILES: ReadonlySet<string> = new Set([
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lock',
  'bun.lockb',
  'poetry.lock',
  'Pipfile.lock',
  'uv.lock',
  'composer.lock',
  'Gemfile.lock',
  'go.sum',
  'Cargo.lock',
  'flake.lock',
  'pubspec.lock',
  'mix.lock',
  'Podfile.lock',
  'packages.lock.json',
]);

/** Returns true when the file's basename is in the generated lock-file set. */
export function isGeneratedLockFile(filePath: string): boolean {
  const normalized = filePath.replaceAll('\\', '/');
  return GENERATED_LOCK_FILES.has(path.posix.basename(normalized));
}

/** Parsed entry from `git diff --numstat -z`. */
export interface NumstatEntry {
  binary: boolean;
  deletions: number;
  from?: string;
  insertions: number;
  path: string;
}

/** Parsed entry from `git diff --name-status -z`. */
export interface NameStatusEntry {
  change: FileChangeKind;
  from?: string;
  path: string;
}

/**
 * Parses `git diff --numstat -z [-M]` output.
 * Normal entries are `<ins>\t<del>\t<path>\0`.
 * Renamed/copied entries are `<ins>\t<del>\t\0<origPath>\0<newPath>\0`.
 */
export function parseNumstatZ(stdout: string): NumstatEntry[] {
  const tokens = stdout.split('\0');
  const entries: NumstatEntry[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === undefined || token.length === 0) continue;

    const firstTab = token.indexOf('\t');
    if (firstTab === -1) continue;
    const secondTab = token.indexOf('\t', firstTab + 1);
    if (secondTab === -1) continue;

    const insRaw = token.slice(0, firstTab).trim();
    const delRaw = token.slice(firstTab + 1, secondTab).trim();
    const inlinePath = token.slice(secondTab + 1);

    const binary = insRaw === '-' || delRaw === '-';
    const insertions = binary ? 0 : Number.parseInt(insRaw, 10) || 0;
    const deletions = binary ? 0 : Number.parseInt(delRaw, 10) || 0;

    if (inlinePath.length === 0) {
      const fromPath = tokens[i + 1];
      const toPath = tokens[i + 2];
      i += 2;
      if (toPath !== undefined && toPath.length > 0) {
        entries.push({
          path: toPath,
          ...(fromPath !== undefined && fromPath.length > 0 ? { from: fromPath } : {}),
          insertions,
          deletions,
          binary,
        });
      }
    } else {
      entries.push({
        path: inlinePath,
        insertions,
        deletions,
        binary,
      });
    }
  }

  return entries;
}

function mapStatusCodeToChange(code: string): FileChangeKind {
  const lead = code[0] ?? 'M';
  switch (lead) {
    case 'A':
      return 'added';
    case 'D':
      return 'deleted';
    case 'R':
      return 'renamed';
    case 'C':
      return 'copied';
    case 'T':
      return 'type-changed';
    default:
      return 'modified';
  }
}

/**
 * Parses `git diff --name-status -z [-M]` output.
 * Normal entries are `<status>\0<path>\0`.
 * Renamed/copied entries (`R<score>` / `C<score>`) are `<status>\0<origPath>\0<newPath>\0`.
 */
export function parseNameStatusZ(stdout: string): NameStatusEntry[] {
  const tokens = stdout.split('\0');
  const entries: NameStatusEntry[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const status = tokens[i];
    if (status === undefined || status.length === 0) continue;

    const change = mapStatusCodeToChange(status);
    if (change === 'renamed' || change === 'copied') {
      const fromPath = tokens[i + 1];
      const toPath = tokens[i + 2];
      i += 2;
      if (toPath !== undefined && toPath.length > 0) {
        entries.push({
          path: toPath,
          change,
          ...(fromPath !== undefined && fromPath.length > 0 ? { from: fromPath } : {}),
        });
      }
    } else {
      const filePath = tokens[i + 1];
      i += 1;
      if (filePath !== undefined && filePath.length > 0) {
        entries.push({ path: filePath, change });
      }
    }
  }

  return entries;
}

/**
 * Merges `--numstat` and `--name-status` arrays into canonical `DiffFileStat[]`
 * records and aggregate `DiffTotals`. Marks generated lock files with
 * `excluded: true` when `excludeGenerated` is enabled.
 */
export function mergeDiffStats(
  numstat: readonly NumstatEntry[],
  nameStatus: readonly NameStatusEntry[],
  options: { excludeGenerated?: boolean } = {},
): { files: DiffFileStat[]; totals: DiffTotals } {
  const excludeGenerated = options.excludeGenerated ?? false;
  const statusByPath = new Map<string, NameStatusEntry>();
  for (const entry of nameStatus) {
    statusByPath.set(entry.path, entry);
  }

  const files: DiffFileStat[] = [];
  let totalInsertions = 0;
  let totalDeletions = 0;

  if (numstat.length > 0) {
    for (const stat of numstat) {
      const statusEntry = statusByPath.get(stat.path);
      const from = stat.from ?? statusEntry?.from;
      const change = statusEntry?.change ?? (from !== undefined ? 'renamed' : 'modified');
      const excluded = excludeGenerated && isGeneratedLockFile(stat.path);

      totalInsertions += stat.insertions;
      totalDeletions += stat.deletions;

      files.push({
        path: stat.path,
        ...(from !== undefined ? { from } : {}),
        change,
        insertions: stat.insertions,
        deletions: stat.deletions,
        binary: stat.binary,
        ...(excluded ? { excluded: true } : {}),
      });
    }
  } else {
    for (const statusEntry of nameStatus) {
      const excluded = excludeGenerated && isGeneratedLockFile(statusEntry.path);
      files.push({
        path: statusEntry.path,
        ...(statusEntry.from !== undefined ? { from: statusEntry.from } : {}),
        change: statusEntry.change,
        insertions: 0,
        deletions: 0,
        binary: false,
        ...(excluded ? { excluded: true } : {}),
      });
    }
  }

  return {
    files,
    totals: {
      files: files.length,
      insertions: totalInsertions,
      deletions: totalDeletions,
    },
  };
}

/**
 * Extracts the canonical repository-relative file path from a single file's
 * unified diff block starting with `diff --git `.
 */
function extractPathFromDiffBlock(block: string): string | undefined {
  const lines = block.split('\n');
  let minusPath: string | undefined;
  let plusPath: string | undefined;
  let renameTo: string | undefined;

  for (const line of lines) {
    if (line.startsWith('@@ ')) break;
    if (line.startsWith('rename to ')) {
      renameTo = unescapeGitCQuotedPath(line.slice('rename to '.length));
    } else if (line.startsWith('+++ ')) {
      const raw = line.slice(4);
      if (raw !== '/dev/null') {
        const unquoted = unescapeGitCQuotedPath(raw);
        plusPath = unquoted.startsWith('b/') ? unquoted.slice(2) : unquoted;
      }
    } else if (line.startsWith('--- ')) {
      const raw = line.slice(4);
      if (raw !== '/dev/null') {
        const unquoted = unescapeGitCQuotedPath(raw);
        minusPath = unquoted.startsWith('a/') ? unquoted.slice(2) : unquoted;
      }
    }
  }

  if (renameTo) return renameTo;
  if (plusPath) return plusPath;
  if (minusPath) return minusPath;

  // Fallback for binary or mode-only diffs without `---`/`+++` headers.
  const firstLine = lines[0] ?? '';
  if (!firstLine.startsWith('diff --git ')) return undefined;
  const headerRest = firstLine.slice('diff --git '.length);

  // Handle quoted `diff --git "a/..." "b/..."` headers.
  const quotedMatch = /^"([^"]+)"\s+"([^"]+)"$/.exec(headerRest);
  if (quotedMatch?.[2] !== undefined) {
    const unquoted = unescapeGitCQuotedPath(`"${quotedMatch[2]}"`);
    return unquoted.startsWith('b/') ? unquoted.slice(2) : unquoted;
  }

  const bMarker = headerRest.lastIndexOf(' b/');
  if (bMarker !== -1) {
    return headerRest.slice(bMarker + 3);
  }
  return undefined;
}

/**
 * Splits a raw unified diff on `diff --git ` file boundaries without cutting
 * mid-hunk. Drops generated lock files when `excludeGenerated` is true, then
 * admits whole file blocks up to `maxBytes` (UTF-8 bytes).
 */
export function splitAndBudgetPatch(
  rawPatch: string,
  options: { excludeGenerated: boolean; maxBytes: number },
): {
  excludedFiles: string[];
  patch: string;
  truncatedFiles: string[];
} {
  if (rawPatch.length === 0) {
    return { patch: '', excludedFiles: [], truncatedFiles: [] };
  }

  const blocks: string[] = [];
  const boundaryRe = /^diff --git /gm;
  const starts: number[] = [];

  for (let match = boundaryRe.exec(rawPatch); match !== null; match = boundaryRe.exec(rawPatch)) {
    starts.push(match.index);
  }

  if (starts.length === 0) {
    const bytes = Buffer.byteLength(rawPatch, 'utf8');
    if (bytes <= options.maxBytes) {
      return { patch: rawPatch, excludedFiles: [], truncatedFiles: [] };
    }
    return { patch: '', excludedFiles: [], truncatedFiles: ['<patch>'] };
  }

  for (let i = 0; i < starts.length; i += 1) {
    const start = starts[i] ?? 0;
    const end = starts[i + 1] ?? rawPatch.length;
    blocks.push(rawPatch.slice(start, end));
  }

  const keptBlocks: string[] = [];
  const excludedFiles: string[] = [];
  const truncatedFiles: string[] = [];
  let usedBytes = 0;

  for (const block of blocks) {
    const filePath = extractPathFromDiffBlock(block) ?? '<unknown>';
    if (options.excludeGenerated && isGeneratedLockFile(filePath)) {
      excludedFiles.push(filePath);
      continue;
    }

    const blockBytes = Buffer.byteLength(block, 'utf8');
    if (usedBytes + blockBytes <= options.maxBytes) {
      keptBlocks.push(block);
      usedBytes += blockBytes;
    } else {
      truncatedFiles.push(filePath);
    }
  }

  return {
    patch: keptBlocks.join(''),
    excludedFiles,
    truncatedFiles,
  };
}
