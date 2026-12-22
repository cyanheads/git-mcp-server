/**
 * @fileoverview Next-step guidance for the files `maxBytes` left out of a
 * `git_diff` or `git_show` patch. Sorts them by what can still return them (the
 * same diff narrowed or given a larger budget, the file's own text, or nothing)
 * and names only calls that do.
 * @module services/git/operations/read/omitted-patches
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import type { Context } from '@cyanheads/mcp-ts-core';
import { getGitRunner } from '../../git-runner.js';
import { isGeneratedLockFile } from '../../parsers/diff.js';
import type { DiffFileStat, ResolvedRepo } from '../../types.js';
import { assertRepoFilePathsInsideBaseDir } from '../../working-directory.js';
import { resolveRefSha } from '../ref-resolution.js';
import { readFilePatch } from './untracked-files-diff.js';

/** Largest `maxBytes` that `git_diff` and `git_show` accept. */
export const MAX_BYTES_CEILING = 1_048_576;
/** `git_diff`'s `maxBytes` when the caller sets none. */
export const DEFAULT_DIFF_MAX_BYTES = 100_000;
/** Untracked files whose patch is generated to learn its size, one git process each, in parallel. */
const MAX_MEASURED_UNTRACKED = 4;
/** Paths named in one sentence before the rest are counted. */
const MAX_NAMED_PATHS = 3;

/** An omitted file and the `maxBytes` its own patch needs, at most. */
interface OmittedFile {
  bytes: number;
  file: DiffFileStat;
  untracked: boolean;
}

/** Where the text of a file whose patch is too large can be read. */
type TextSource =
  { kind: 'direct' } | { kind: 'show'; ref: string; filePath?: string } | { kind: 'none' };

/** Whether the omitted text is on the old side: a deletion, or a large file replaced by a link. */
function isOnOldSide(file: DiffFileStat): boolean {
  return (
    file.change === 'deleted' ||
    (file.change === 'type-changed' && file.deletions > file.insertions)
  );
}

/** The two sides `git_diff` compared, as its caller named them. */
export interface DiffSides {
  base?: string;
  head?: string;
  mergeBase: boolean;
  staged: boolean;
}

/** `git_show` inputs naming `filePath` at `ref`, or `none` for a name its schema refuses. */
function showSource(ref: string, filePath: string): TextSource {
  if (/\p{Cc}/u.test(filePath)) return { kind: 'none' };
  // A leading dash is refused in filePath, and a leading colon can read as pathspec magic.
  return /^[-:]/.test(filePath)
    ? { kind: 'show', ref: `${ref}:${filePath}` }
    : { kind: 'show', ref, filePath };
}

async function isBlob(repo: ResolvedRepo, spec: string, ctx: Context): Promise<boolean> {
  const res = await getGitRunner().exec(
    ['cat-file', '-t', '--end-of-options', spec],
    { cwd: repo.root, allowNonZeroExit: [128] },
    ctx,
  );
  return res.exitCode === 0 && res.stdout.trim() === 'blob';
}

/** Finds `filePath` at a comparison side, which can be a commit, a (sub)tree, or the file's own blob. */
async function findAtRef(
  repo: ResolvedRepo,
  ref: string,
  filePath: string,
  ctx: Context,
): Promise<TextSource> {
  if (await isBlob(repo, `${ref}:${filePath}`, ctx)) return showSource(ref, filePath);
  if (await isBlob(repo, ref, ctx)) return { kind: 'show', ref };
  // `HEAD:dir` takes no further `:path`; its tree's ID does.
  const sha = await resolveRefSha(repo.root, ref, ctx);
  return sha !== null && (await isBlob(repo, `${sha}:${filePath}`, ctx))
    ? showSource(sha, filePath)
    : { kind: 'none' };
}

async function findInIndex(
  repo: ResolvedRepo,
  filePath: string,
  ctx: Context,
): Promise<TextSource> {
  const spec = `:0:${filePath}`;
  return !/\p{Cc}/u.test(filePath) && (await isBlob(repo, spec, ctx))
    ? { kind: 'show', ref: spec }
    : { kind: 'none' };
}

async function lstatOrUndefined(repo: ResolvedRepo, relPath: string) {
  try {
    return await fs.lstat(path.join(repo.root, relPath));
  } catch {
    // Gone or unreachable since the diff ran: the file's state is unknown, so nothing is claimed about it.
    return;
  }
}

/** Finds the side of a `git_diff` comparison that holds an oversized file's text. */
async function findDiffText(
  repo: ResolvedRepo,
  file: DiffFileStat,
  { base, head, mergeBase, staged }: DiffSides,
  ctx: Context,
): Promise<TextSource> {
  if (!isOnOldSide(file)) {
    if (head !== undefined) return findAtRef(repo, head, file.path, ctx);
    if ((await lstatOrUndefined(repo, file.path)) !== undefined) return { kind: 'direct' };
    return staged ? findInIndex(repo, file.path, ctx) : { kind: 'none' };
  }
  if (base === undefined) {
    return staged ? findAtRef(repo, 'HEAD', file.path, ctx) : findInIndex(repo, file.path, ctx);
  }
  if (!mergeBase) return findAtRef(repo, base, file.path, ctx);
  const res = await getGitRunner().exec(
    ['merge-base', '--end-of-options', base, head ?? 'HEAD'],
    { cwd: repo.root },
    ctx,
  );
  return findAtRef(repo, res.stdout.trim(), file.path, ctx);
}

/** Joins up to `MAX_NAMED_PATHS` quoted paths, counting the rest. */
function nameFiles(paths: readonly string[]): string {
  const names = paths.slice(0, MAX_NAMED_PATHS).map((name) => JSON.stringify(name));
  const more = paths.length - names.length;
  if (more > 0) names.push(`${more} more file${more === 1 ? '' : 's'}`);
  if (names.length < 3) return names.join(' and ');
  return `${names.slice(0, -1).join(', ')}, and ${names.at(-1)}`;
}

/** Says that `paths` are over the maximum, and the one way to read their text. */
function describeOversizedGroup(paths: readonly string[], source: TextSource): string {
  const one = paths.length === 1;
  const subject = nameFiles(paths);
  const fact = one
    ? `${subject} has a patch over the ${MAX_BYTES_CEILING}-byte maximum, so it cannot be returned as a patch`
    : `${subject} each have a patch over the ${MAX_BYTES_CEILING}-byte maximum, so they cannot be returned as patches`;
  switch (source.kind) {
    case 'none':
      return `${fact}.`;
    case 'direct':
      return `${fact}; read the ${one ? 'file' : 'files'} directly, or use detail: "files" for ${one ? 'its' : 'their'} line counts.`;
    case 'show': {
      const call = `call git_show with ref: ${JSON.stringify(source.ref)}`;
      const range = 'and a startLine/endLine range to read the file';
      if (source.filePath === undefined) return `${fact}; ${call} ${range}.`;
      const filePath = one ? `filePath: ${JSON.stringify(source.filePath)}` : 'filePath naming one';
      return `${fact}; ${call}, ${filePath}, ${range}.`;
    }
  }
}

/** One sentence per place the oversized files' text can be read. */
function describeOversized(oversized: readonly { path: string; source: TextSource }[]): string[] {
  const groups = new Map<string, { paths: string[]; source: TextSource }>();
  for (const entry of oversized) {
    // Files sharing a ref differ only in filePath; without one, the ref itself names the file.
    const { filePath, ...place } =
      entry.source.kind === 'show' ? entry.source : { ...entry.source, filePath: undefined };
    const key = JSON.stringify([place, filePath !== undefined]);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, { paths: [entry.path], source: entry.source });
    else group.paths.push(entry.path);
  }
  return Array.from(groups.values(), ({ paths, source }) => describeOversizedGroup(paths, source));
}

const RENAME_STEP = 'A renamed file needs both its from and its path in paths.';

/**
 * Guidance for a commit patch `git_show` cut at `maxBytes`. `patchBytes` holds
 * each file's own patch size; the omitted files are those marked `truncated`.
 */
export function describeOmittedCommitPatches(commit: {
  files: readonly DiffFileStat[];
  hash: string;
  parents: readonly string[];
  patchBytes: ReadonlyMap<string, number>;
}): string {
  const omitted = commit.files.filter((file) => file.truncated);
  const [parent] = commit.parents;
  // A root commit, or the oldest commit of a shallow clone.
  if (parent === undefined) {
    return omitted.some((file) => !file.binary && file.insertions > 0)
      ? `Commit patch exceeded maxBytes, and this commit has no parent in this repository to compare with; call git_show with ref: "${commit.hash}", filePath naming an omitted text file, and a startLine/endLine range to read it.`
      : 'Commit patch exceeded maxBytes; the omitted files are binary or empty, so they have no text to read.';
  }

  const bytesOf = (file: DiffFileStat) => commit.patchBytes.get(file.path) ?? 0;
  const fits = omitted.filter((file) => bytesOf(file) <= MAX_BYTES_CEILING);
  const oversized = omitted.filter((file) => bytesOf(file) > MAX_BYTES_CEILING);
  const sentences: string[] = [];
  if (fits.length === 0) {
    sentences.push('Commit patch exceeded maxBytes.');
  } else {
    sentences.push(
      'Commit patch exceeded maxBytes; call git_diff with paths on the commit parent range to read omitted files.',
    );
    if (fits.some((file) => bytesOf(file) > DEFAULT_DIFF_MAX_BYTES)) {
      sentences.push(
        `A patch over ${DEFAULT_DIFF_MAX_BYTES} bytes also needs a larger maxBytes there (up to ${MAX_BYTES_CEILING}).`,
      );
    }
    if (fits.some((file) => isGeneratedLockFile(file.path))) {
      sentences.push('A generated lock file also needs excludeGenerated: false.');
    }
    if (fits.some((file) => file.from !== undefined)) sentences.push(RENAME_STEP);
  }
  sentences.push(
    ...describeOversized(
      oversized.map((file) => ({
        path: file.path,
        source: showSource(isOnOldSide(file) ? parent : commit.hash, file.path),
      })),
    ),
  );
  return sentences.join(' ');
}

/** An untracked file's patch size, generated by git, or `undefined` when git cannot read it. */
async function measureUntrackedPatch(
  repo: ResolvedRepo,
  relPath: string,
  size: number,
  ctx: Context,
): Promise<number | undefined> {
  await assertRepoFilePathsInsideBaseDir(repo.root, [`./${relPath}`], ctx);
  const section = await readFilePatch(
    repo,
    relPath,
    { contextLines: 0, remainingBytes: MAX_BYTES_CEILING },
    ctx,
  );
  if (section.kind === 'unreadable') return;
  if (section.kind === 'over-budget') return MAX_BYTES_CEILING + 1;
  // git_diff holds an untracked file to its size on disk as well, which a binary's patch is far below.
  return Math.max(size, Buffer.byteLength(section.text, 'utf8'));
}

/**
 * Sizes omitted untracked files, keyed by file. A new file's patch holds its
 * text plus one byte per line and a header, so it runs from the file's size to
 * about twice that; git generates it only when `maxBytes` or the maximum falls
 * inside that range, for up to `MAX_MEASURED_UNTRACKED` files. Otherwise the
 * upper bound stands in. A file gone, unreadable, or past that count is absent.
 */
async function sizeUntrackedFiles(
  repo: ResolvedRepo,
  files: readonly DiffFileStat[],
  maxBytes: number,
  ctx: Context,
): Promise<Map<DiffFileStat, number>> {
  const sized = new Map<DiffFileStat, number>();
  const straddling: { file: DiffFileStat; size: number }[] = [];
  const stats = await Promise.all(files.map((file) => lstatOrUndefined(repo, file.path)));
  for (const [index, file] of files.entries()) {
    const stat = stats[index];
    if (stat === undefined) continue;
    const { size } = stat;
    // The header names the path four times, each byte escaped to at most four characters.
    const upperBound = 2 * size + 16 * Buffer.byteLength(file.path, 'utf8') + 256;
    if (size > MAX_BYTES_CEILING || file.binary) sized.set(file, size);
    else if (
      upperBound <= maxBytes ||
      (size > maxBytes && upperBound <= MAX_BYTES_CEILING) ||
      // `diff --no-index` follows a link, and one to a named pipe never returns.
      stat.isSymbolicLink()
    ) {
      sized.set(file, upperBound);
    } else if (stat.isFile()) straddling.push({ file, size });
  }

  // The first decides whether a larger budget helps; the smallest are likeliest to fit.
  const [first, ...rest] = straddling;
  if (first === undefined) return sized;
  rest.sort((a, b) => a.size - b.size);
  await Promise.all(
    [first, ...rest].slice(0, MAX_MEASURED_UNTRACKED).map(async ({ file, size }) => {
      const bytes = await measureUntrackedPatch(repo, file.path, size, ctx);
      if (bytes !== undefined) sized.set(file, bytes);
    }),
  );
  return sized;
}

/**
 * Guidance for a `git_diff` patch cut at `maxBytes`. `patchBytes` holds each
 * tracked file's own patch size, and `shown` the patch bytes returned; the
 * omitted files are those marked `truncated`.
 */
export async function describeOmittedDiffPatches(
  repo: ResolvedRepo,
  sides: DiffSides,
  result: {
    files: readonly DiffFileStat[];
    maxBytes: number;
    patchBytes: ReadonlyMap<string, number>;
    shown: number;
  },
  ctx: Context,
): Promise<string> {
  const { maxBytes, patchBytes, shown } = result;
  const truncated = result.files.filter((file) => file.truncated);
  const untrackedBytes = await sizeUntrackedFiles(
    repo,
    truncated.filter((file) => !patchBytes.has(file.path)),
    maxBytes,
    ctx,
  );
  const omitted: OmittedFile[] = truncated.flatMap((file) => {
    const bytes = patchBytes.get(file.path) ?? untrackedBytes.get(file);
    return bytes === undefined ? [] : [{ file, bytes, untracked: untrackedBytes.has(file) }];
  });
  const canRaise = maxBytes < MAX_BYTES_CEILING;
  const fits = omitted.filter((entry) => entry.bytes <= MAX_BYTES_CEILING);

  const isolateHelps = fits.some((entry) => entry.bytes <= maxBytes);
  // Untracked files stop at the first that overflows, so a larger budget helps them only from there.
  const firstUntracked = omitted.find((entry) => entry.untracked);
  const raiseHelps =
    canRaise &&
    fits.some(
      (entry) =>
        (!entry.untracked || entry === firstUntracked) && entry.bytes + shown <= MAX_BYTES_CEILING,
    );

  const lead = `Patch reached ${canRaise ? 'maxBytes' : 'the maximum maxBytes limit'} and omitted whole files listed in truncatedFiles`;
  const isolate = 'call git_diff with paths to isolate one file';
  const raise = `raise maxBytes (up to ${MAX_BYTES_CEILING})`;
  let step: string;
  if (isolateHelps) step = `; ${isolate}, or ${raiseHelps ? raise : 'use detail: "files"'}.`;
  else if (raiseHelps) step = `; ${raise}.`;
  else if (canRaise && fits.length > 0) step = `; ${isolate} and ${raise}.`;
  else step = '.';

  const sentences = [`${lead}${step}`];
  if (step.includes(isolate) && fits.some((entry) => entry.file.from !== undefined)) {
    sentences.push(RENAME_STEP);
  }
  const oversized: { path: string; source: TextSource }[] = [];
  for (const { bytes, file, untracked } of omitted) {
    if (bytes <= MAX_BYTES_CEILING) continue;
    const source: TextSource = untracked
      ? { kind: 'direct' }
      : await findDiffText(repo, file, sides, ctx);
    oversized.push({ path: file.path, source });
  }
  sentences.push(...describeOversized(oversized));
  return sentences.join(' ');
}
