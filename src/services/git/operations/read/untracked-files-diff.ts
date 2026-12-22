/**
 * @fileoverview Untracked files as additions for `git_diff { includeUntracked: true }`,
 * read without touching the index: regular files through `git diff --no-index`,
 * symbolic links from their own text, and every entry git cannot show (a nested
 * repository, an unreadable or vanished file, an unopenable directory) listed
 * with a notice instead of failing the call.
 * @module services/git/operations/read/untracked-files-diff
 */

import type { Stats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Context } from '@cyanheads/mcp-ts-core';
import { getGitRunner, redactCredentials } from '../../git-runner.js';
import { unescapeGitCQuotedPath } from '../../parsers/clean.js';
import {
  countPatchLines,
  isGeneratedLockFile,
  parseNumstatZ,
  renderAddedSymlinkPatch,
} from '../../parsers/diff.js';
import { listCauses, parseUnopenedDirectories } from '../../parsers/unread-directories.js';
import type { DiffFileStat, ResolvedRepo } from '../../types.js';
import { assertRepoFilePathsInsideBaseDir } from '../../working-directory.js';

/**
 * The empty side of a `--no-index` diff. git reads this literal name as "no
 * file" on every platform, where `os.devNull` is `\\.\nul` on Windows, a path
 * git cannot open and reports as an empty diff.
 */
const NULL_DEVICE = '/dev/null';

const MAX_UNTRACKED_DIFF_FILES = 200;
/** Untracked files read in parallel for their line counts. */
const READ_CHUNK = 4;

/** Options for `diffUntrackedFiles`. */
export interface DiffUntrackedFilesOptions {
  contextLines: number;
  detail: 'files' | 'patch';
  excludeGenerated: boolean;
  maxBytes: number;
  /** `--` and the caller's pathspecs, or empty. */
  pathArgs: readonly string[];
  /** Patch bytes the tracked files already used. */
  usedBytes: number;
}

/** Result of `diffUntrackedFiles`. */
export interface UntrackedFilesDiff {
  files: DiffFileStat[];
  insertions: number;
  /** What the listing leaves out and how to see it, one sentence group per cause. */
  notices: string[];
  patch: string;
  /** True once `maxBytes` drops a file's hunks; the file cap is reported in `notices`. */
  patchCut: boolean;
  truncatedFiles: string[];
}

/** A path `ls-files -o` printed: `quoted` as git quotes it in a patch header, `path` as named on disk. */
interface ListedPath {
  path: string;
  quoted: string;
}

/** What an untracked path turned out to be when read. */
type UntrackedEntry =
  | { kind: 'file'; binary: boolean; insertions: number; size: number }
  /** `section` is empty unless the read asked for the patch. */
  | { kind: 'symlink'; insertions: number; section: string }
  | { kind: 'unreadable'; cause: string };

/** An entry's patch section, or why there is none. */
type EntryPatch =
  | { kind: 'section'; text: string }
  | { kind: 'over-budget' }
  | { kind: 'unreadable'; cause: string };

/** The line of a failed git read that says why: its first error, else its first line. */
function gitFailureCause(stderr: string): string {
  const lines = redactCredentials(stderr)
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0);
  const line = lines.find((candidate) => /^(?:error|fatal): /.test(candidate)) ?? lines[0];
  return line?.replace(/^(?:error|fatal): /, '') ?? 'git gave no reason';
}

/** Names a failed `lstat` or `readlink`. */
function fsFailureCause(error: unknown): string {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' ? 'no such file' : (code ?? 'could not be read');
}

/**
 * Reads one untracked path's kind and line count, and a symbolic link's patch
 * section when `wantsPatch`. A link is never handed to git: `diff --no-index`
 * follows one that points to a directory or a named pipe, where the staged link
 * is its text alone.
 */
async function readEntry(
  repo: ResolvedRepo,
  { path: relPath, quoted }: ListedPath,
  wantsPatch: boolean,
  ctx: Context,
): Promise<UntrackedEntry> {
  const absPath = path.resolve(repo.root, relPath);
  let stat: Stats;
  let target: Buffer | undefined;
  try {
    stat = await fs.lstat(absPath);
    if (stat.isSymbolicLink()) target = await fs.readlink(absPath, { encoding: 'buffer' });
  } catch (error) {
    return { kind: 'unreadable', cause: fsFailureCause(error) };
  }
  if (target !== undefined) {
    return {
      kind: 'symlink',
      insertions: countPatchLines(target.toString('utf8')),
      section: wantsPatch ? await readSymlinkPatch(repo, quoted, target, ctx) : '',
    };
  }
  if (!stat.isFile()) {
    return { kind: 'unreadable', cause: 'not a regular file or symbolic link' };
  }
  // `./` keeps a name starting with `:` from reading as pathspec magic.
  await assertRepoFilePathsInsideBaseDir(repo.root, [`./${relPath}`], ctx);

  const res = await getGitRunner().exec(
    ['diff', '--no-index', '--numstat', '-z', '--', NULL_DEVICE, noIndexOperand(relPath)],
    { cwd: repo.root, allowNonZeroExit: [1, 128] },
    ctx,
  );
  // Exit 1 is both "the files differ" and "could not access"; only the first prints a record.
  const numstat = parseNumstatZ(res.stdout)[0];
  if (res.exitCode === 128 || (numstat === undefined && stat.size > 0)) {
    return { kind: 'unreadable', cause: gitFailureCause(res.stderr) };
  }
  return {
    kind: 'file',
    size: stat.size,
    insertions: numstat?.insertions ?? 0,
    binary: numstat?.binary ?? false,
  };
}

/** `diff --no-index` reads `-` as standard input, so a file with that name is passed as `./-`. */
function noIndexOperand(relPath: string): string {
  return relPath === '-' ? './-' : relPath;
}

/** Reads a regular file's patch section, stopping at `remainingBytes`. */
export async function readFilePatch(
  repo: ResolvedRepo,
  relPath: string,
  options: { contextLines: number; remainingBytes: number },
  ctx: Context,
): Promise<EntryPatch> {
  const res = await getGitRunner().exec(
    ['diff', '--no-index', `-U${options.contextLines}`, '--', NULL_DEVICE, noIndexOperand(relPath)],
    {
      cwd: repo.root,
      allowNonZeroExit: [1, 128],
      stdoutLimitBytes: options.remainingBytes,
    },
    ctx,
  );
  if (res.stdoutTruncated) return { kind: 'over-budget' };
  // Every readable file, an empty one included, prints at least its header.
  if (res.exitCode === 128 || res.stdout.length === 0) {
    return { kind: 'unreadable', cause: gitFailureCause(res.stderr) };
  }
  if (relPath !== '-') return { kind: 'section', text: res.stdout };
  const hunkStart = res.stdout.indexOf('\n@@ ');
  const header = hunkStart === -1 ? res.stdout : res.stdout.slice(0, hunkStart);
  return {
    kind: 'section',
    text: header.replaceAll('/./-', '/-') + res.stdout.slice(header.length),
  };
}

/** Builds a symbolic link's patch section, the one git prints once the link is staged. */
async function readSymlinkPatch(
  repo: ResolvedRepo,
  quotedPath: string,
  target: Buffer,
  ctx: Context,
): Promise<string> {
  const runner = getGitRunner();
  const cwd = repo.root;
  // Without `-w`, hash-object only computes the ID; nothing is written.
  const hashed = await runner.exec(['hash-object', '--stdin'], { cwd, stdin: target }, ctx);
  const short = await runner.exec(['rev-parse', '--short', hashed.stdout.trim()], { cwd }, ctx);
  return renderAddedSymlinkPatch({
    quotedPath,
    target: target.toString('utf8'),
    blobId: short.stdout.trim(),
  });
}

/** Says which listed paths are nested repositories, and the call that reads one. */
function nestedRepositoriesNotice(root: string, nested: readonly string[]): string | undefined {
  const [first] = nested;
  if (first === undefined) return;
  const example = JSON.stringify(path.resolve(root, first));
  return nested.length === 1
    ? `${JSON.stringify(first)} is a nested repository, listed without its contents. Call git_diff with path ${example} to see its changes.`
    : `The ${nested.length} paths ending in "/" are nested repositories, listed without their contents. Call git_diff with path set to one, such as ${example}, to see its changes.`;
}

/**
 * Lists the untracked files under `pathArgs` as additions and, for
 * `detail: 'patch'`, appends their sections up to `maxBytes`. The first
 * `MAX_UNTRACKED_DIFF_FILES` are read; the rest are listed as truncated.
 * Caller cancellation and timeouts throw; one entry's failed read does not.
 */
export async function diffUntrackedFiles(
  repo: ResolvedRepo,
  options: DiffUntrackedFilesOptions,
  ctx: Context,
): Promise<UntrackedFilesDiff> {
  const { contextLines, detail, excludeGenerated, maxBytes } = options;
  // Without `-z`, git quotes each path exactly as it does in a patch header.
  const listing = await getGitRunner().exec(
    ['ls-files', '-o', '--exclude-standard', ...options.pathArgs],
    { cwd: repo.root },
    ctx,
  );
  const listed: ListedPath[] = listing.stdout
    .split('\n')
    .filter((line) => line.length > 0)
    .map((quoted) => ({ quoted, path: unescapeGitCQuotedPath(quoted) }));
  // git lists a nested repository as one directory, and nothing else with a trailing slash.
  const isNested = (entry: ListedPath) => entry.path.endsWith('/');
  const isExcluded = (entry: ListedPath) => excludeGenerated && isGeneratedLockFile(entry.path);
  const readable = listed.filter((entry) => !isNested(entry));

  const files: DiffFileStat[] = [];
  const truncatedFiles: string[] = [];
  const nested: string[] = [];
  const unreadable: { cause: string; path: string }[] = [];
  let insertions = 0;
  let patch = '';
  let patchCut = false;
  let usedBytes = options.usedBytes;
  let processed = 0;
  let overCap = 0;
  let chunk: UntrackedEntry[] = [];

  for (const entry of listed) {
    const file: DiffFileStat = {
      path: entry.path,
      change: 'added',
      insertions: 0,
      deletions: 0,
      binary: false,
    };
    files.push(file);
    if (isNested(entry)) {
      nested.push(entry.path);
      continue;
    }
    const excluded = isExcluded(entry);
    if (excluded) file.excluded = true;

    // Past the file cap or an exhausted byte budget, list the file without reading it.
    const overFileCap = processed >= MAX_UNTRACKED_DIFF_FILES;
    if (overFileCap || (detail === 'patch' && usedBytes >= maxBytes)) {
      if (!excluded) {
        file.truncated = true;
        truncatedFiles.push(entry.path);
        if (overFileCap) overCap += 1;
        else patchCut = true;
      }
      continue;
    }

    /**
     * The files read here are always a prefix of `readable` (the cap and an
     * exhausted budget skip every file after them), so each chunk's first file
     * reads the whole chunk in parallel. A chunk the budget cuts short leaves
     * its remaining reads unused.
     */
    if (processed % READ_CHUNK === 0) {
      chunk = await Promise.all(
        readable
          .slice(processed, Math.min(processed + READ_CHUNK, MAX_UNTRACKED_DIFF_FILES))
          .map((candidate) =>
            readEntry(repo, candidate, detail === 'patch' && !isExcluded(candidate), ctx),
          ),
      );
    }
    const read = chunk[processed % READ_CHUNK] as UntrackedEntry;
    processed += 1;

    if (read.kind === 'unreadable') {
      unreadable.push({ path: entry.path, cause: read.cause });
      continue;
    }
    file.insertions = read.insertions;
    file.binary = read.kind === 'file' && read.binary;
    insertions += file.insertions;
    if (detail !== 'patch' || excluded) continue;

    const remainingBytes = maxBytes - usedBytes;
    let section: EntryPatch;
    if (read.kind === 'symlink') section = { kind: 'section', text: read.section };
    else if (read.size > remainingBytes) section = { kind: 'over-budget' };
    else section = await readFilePatch(repo, entry.path, { contextLines, remainingBytes }, ctx);

    if (section.kind === 'unreadable') {
      unreadable.push({ path: entry.path, cause: section.cause });
      continue;
    }
    const sectionBytes = section.kind === 'section' ? Buffer.byteLength(section.text, 'utf8') : 0;
    if (section.kind === 'section' && sectionBytes <= remainingBytes) {
      patch += section.text;
      usedBytes += sectionBytes;
    } else {
      file.truncated = true;
      truncatedFiles.push(entry.path);
      patchCut = true;
      usedBytes = maxBytes;
    }
  }

  const notices: string[] = [];
  if (overCap > 0) {
    notices.push(
      `Diffed the first ${MAX_UNTRACKED_DIFF_FILES} untracked files; truncatedFiles lists the remaining ${overCap} without line counts or hunks. Call git_diff with paths to diff them.`,
    );
  }
  const nestedNotice = nestedRepositoriesNotice(repo.root, nested);
  if (nestedNotice !== undefined) notices.push(nestedNotice);
  if (unreadable.length > 0) {
    const subject =
      unreadable.length === 1
        ? '1 untracked file could not be diffed, so its'
        : `${unreadable.length} untracked files could not be diffed, so their`;
    notices.push(`${subject} line counts or hunks are missing: ${listCauses(unreadable)}.`);
  }
  const unopened = parseUnopenedDirectories(listing.stderr);
  if (unopened.length > 0) {
    const directory = unopened.length === 1 ? 'the directory' : 'those directories';
    notices.push(
      `Untracked files under ${listCauses(unopened)} are not listed, because git could not open ${directory}.`,
    );
  }

  return { files, insertions, notices, patch, patchCut, truncatedFiles };
}
