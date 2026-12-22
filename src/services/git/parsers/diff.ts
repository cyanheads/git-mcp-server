/**
 * @fileoverview Pure parsers for `git diff --numstat -z -M`,
 * `git diff --name-status -z -M`, `git show --format=` separator stripping,
 * generated lock-file exclusion, and file-boundary-preserving patch budgeting
 * (unified and combined diffs).
 * @module services/git/parsers/diff
 */

import path from 'node:path';
import type { DiffFileStat, DiffTotals, FileChangeKind } from '../types.js';
import { unescapeGitCQuotedPath } from './clean.js';

/** Lock files excluded from unified patches by default (`excludeGenerated: true`). */
const GENERATED_LOCK_FILES: ReadonlySet<string> = new Set([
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
  return GENERATED_LOCK_FILES.has(path.posix.basename(filePath));
}

/**
 * Strips the leading blank line(s) that `git show --format=` emits before its
 * diff output (stat, name-status, or patch), so the diff parsers see the first
 * record at offset 0.
 */
export function stripLeadingNewlines(text: string): string {
  return text.replace(/^\r?\n+/, '');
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
  /** Set on a `U` row: the path has an unresolved conflict. */
  unmerged?: true;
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
        entries.push({ path: filePath, change, ...(status === 'U' ? { unmerged: true } : {}) });
      }
    }
  }

  return entries;
}

/**
 * git lists an unmerged path twice in a working-tree diff: a `U` row, then,
 * when the working tree differs from HEAD's side of the conflict (stage 2), a
 * row comparing the two. Keeps one entry per unmerged path, at its first row's
 * position, carrying its last row's change and line counts.
 */
function collapseUnmergedRows(
  rows: readonly DiffFileStat[],
  unmergedPaths: ReadonlySet<string>,
): DiffFileStat[] {
  const files: DiffFileStat[] = [];
  const indexByPath = new Map<string, number>();
  for (const row of rows) {
    if (!unmergedPaths.has(row.path)) {
      files.push(row);
      continue;
    }
    const entry = { ...row, unmerged: true };
    const index = indexByPath.get(row.path);
    if (index === undefined) {
      indexByPath.set(row.path, files.length);
      files.push(entry);
    } else {
      files[index] = entry;
    }
  }
  return files;
}

/**
 * Merges `--numstat` and `--name-status` arrays into canonical `DiffFileStat[]`
 * records and aggregate `DiffTotals`. Marks generated lock files with
 * `excluded: true` when `excludeGenerated` is enabled, and lists an unmerged
 * path once, with `unmerged: true`.
 */
export function mergeDiffStats(
  numstat: readonly NumstatEntry[],
  nameStatus: readonly NameStatusEntry[],
  options: { excludeGenerated?: boolean } = {},
): { files: DiffFileStat[]; totals: DiffTotals } {
  const excludeGenerated = options.excludeGenerated ?? false;
  const statusByPath = new Map<string, NameStatusEntry>();
  const unmergedPaths = new Set<string>();
  for (const entry of nameStatus) {
    statusByPath.set(entry.path, entry);
    if (entry.unmerged) unmergedPaths.add(entry.path);
  }

  const rows: DiffFileStat[] = [];

  if (numstat.length > 0) {
    for (const stat of numstat) {
      const statusEntry = statusByPath.get(stat.path);
      const from = stat.from ?? statusEntry?.from;
      const change = statusEntry?.change ?? (from !== undefined ? 'renamed' : 'modified');
      const excluded = excludeGenerated && isGeneratedLockFile(stat.path);

      rows.push({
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
      rows.push({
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

  const files = unmergedPaths.size > 0 ? collapseUnmergedRows(rows, unmergedPaths) : rows;
  let totalInsertions = 0;
  let totalDeletions = 0;
  for (const file of files) {
    totalInsertions += file.insertions;
    totalDeletions += file.deletions;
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
 * File-block header lines in a unified patch: `diff --git` for ordinary diffs,
 * and `diff --cc` / `diff --combined` for an unmerged path in a conflicted
 * working tree or a merge commit's combined diff.
 */
const DIFF_BLOCK_START_RE = /^diff --(?:git|cc|combined) /gm;
const COMBINED_DIFF_HEADER_RE = /^diff --(?:cc|combined) (.+)$/;
const RENAME_OR_COPY_TO_RE = /^(?:rename|copy) to (.+)$/;

/** Unquotes a git-quoted patch path and drops its `a/` or `b/` side prefix. */
function sidePath(quoted: string, prefix: 'a/' | 'b/'): string {
  const unquoted = unescapeGitCQuotedPath(quoted);
  return unquoted.startsWith(prefix) ? unquoted.slice(prefix.length) : unquoted;
}

/**
 * Reads the path from a `--- a/P` or `+++ b/P` line, or `undefined` for
 * `/dev/null`. git ends the line with a tab when P holds a space.
 */
function fileLinePath(line: string, prefix: 'a/' | 'b/'): string | undefined {
  const raw = line.slice(4).replace(/\t$/, '');
  return raw === '/dev/null' ? undefined : sidePath(raw, prefix);
}

/** Lines a patch shows for `text`: a last line without a newline counts as one. */
export function countPatchLines(text: string): number {
  if (text.length === 0) return 0;
  return text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
}

/**
 * Renders the section git prints for a newly added symbolic link, whose content
 * is its target text. `quotedPath` is the path as git quotes it (`ls-files`
 * without `-z`), and `blobId` the abbreviated ID of the target text.
 */
export function renderAddedSymlinkPatch(link: {
  blobId: string;
  quotedPath: string;
  target: string;
}): string {
  const { blobId, quotedPath, target } = link;
  // git quotes the side prefix together with the path: `"b/tab\there"`.
  const side = (prefix: 'a/' | 'b/') =>
    quotedPath.startsWith('"') ? `"${prefix}${quotedPath.slice(1)}` : `${prefix}${quotedPath}`;
  const newSide = side('b/');
  const lineCount = countPatchLines(target);
  const body = target.endsWith('\n') ? target.slice(0, -1) : target;
  return [
    `diff --git ${side('a/')} ${newSide}`,
    'new file mode 120000',
    `index ${'0'.repeat(blobId.length)}..${blobId}`,
    '--- /dev/null',
    `+++ ${newSide}${newSide.includes(' ') ? '\t' : ''}`,
    `@@ -0,0 +1${lineCount === 1 ? '' : `,${lineCount}`} @@`,
    ...body.split('\n').map((line) => `+${line}`),
    ...(target.endsWith('\n') ? [] : ['\\ No newline at end of file']),
    '',
  ].join('\n');
}

/**
 * Extracts the canonical repository-relative file path from a single file's
 * unified or combined diff block.
 */
function extractPathFromDiffBlock(block: string): string | undefined {
  const lines = block.split('\n');
  let minusPath: string | undefined;
  let plusPath: string | undefined;
  let destination: string | undefined;

  for (const line of lines) {
    // `@@` for a unified hunk, `@@@` (one more per parent) for a combined one.
    if (line.startsWith('@@')) break;
    const renamed = RENAME_OR_COPY_TO_RE.exec(line)?.[1];
    if (renamed !== undefined) {
      destination = unescapeGitCQuotedPath(renamed);
    } else if (line.startsWith('+++ ')) {
      plusPath = fileLinePath(line, 'b/');
    } else if (line.startsWith('--- ')) {
      minusPath = fileLinePath(line, 'a/');
    }
  }

  if (destination) return destination;
  if (plusPath) return plusPath;
  if (minusPath) return minusPath;

  // Binary and mode-only blocks carry no `---`/`+++` lines; read the header.
  const header = lines[0] ?? '';
  const combinedPath = COMBINED_DIFF_HEADER_RE.exec(header)?.[1];
  if (combinedPath !== undefined) return unescapeGitCQuotedPath(combinedPath);
  if (!header.startsWith('diff --git ')) return undefined;
  // With no rename or copy line both sides name one path, quoted alike:
  // `a/P b/P`, so the new side is the second half (P may itself hold " b/").
  const sides = header.slice('diff --git '.length);
  return sidePath(sides.slice((sides.length + 1) / 2), 'b/');
}

/** Splits a raw patch into its file blocks; empty when it has no file-block header. */
function splitFileBlocks(rawPatch: string): string[] {
  const starts = Array.from(rawPatch.matchAll(DIFF_BLOCK_START_RE), (match) => match.index);
  return starts.map((start, i) => rawPatch.slice(start, starts[i + 1]));
}

/**
 * Sizes each file's own patch in UTF-8 bytes, by path. A file with two blocks
 * (a change of type) counts both.
 */
export function measureFilePatches(rawPatch: string): Map<string, number> {
  const bytesByPath = new Map<string, number>();
  for (const block of splitFileBlocks(rawPatch)) {
    const filePath = extractPathFromDiffBlock(block);
    if (filePath === undefined) continue;
    bytesByPath.set(filePath, (bytesByPath.get(filePath) ?? 0) + Buffer.byteLength(block, 'utf8'));
  }
  return bytesByPath;
}

/**
 * Splits a raw patch on its file-block headers without cutting mid-hunk. Drops
 * generated lock files when `excludeGenerated` is true, then admits whole file
 * blocks up to `maxBytes` (UTF-8 bytes).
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

  const blocks = splitFileBlocks(rawPatch);

  if (blocks.length === 0) {
    const bytes = Buffer.byteLength(rawPatch, 'utf8');
    if (bytes <= options.maxBytes) {
      return { patch: rawPatch, excludedFiles: [], truncatedFiles: [] };
    }
    return { patch: '', excludedFiles: [], truncatedFiles: ['<patch>'] };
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
