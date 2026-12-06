/**
 * @fileoverview Repository layout read from the filesystem before git runs:
 * whether a directory is a git directory, which git directory git's discovery
 * would open implicitly (as a bare repository) from a directory, whether a git
 * directory sits inside another repository's working tree (an embedded
 * repository), and the working-tree requirement a bare repository fails.
 *
 * A clone cannot deliver a `.git` path component, but it can deliver a bare
 * repository's files (`HEAD`, `config`, `objects/`, `refs/`) under any other
 * name. git opening such a directory applies its `config`, which can name
 * programs to run (`core.fsmonitor`, `gpg.program`, hooks, textconv drivers),
 * so an embedded repository is never opened.
 * @module services/git/repository-layout
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { validationError } from '@cyanheads/mcp-ts-core/errors';
import type { ResolvedRepo } from './types.js';

/** Bytes of `HEAD` git reads to validate it (`validate_headref()`). */
const HEAD_READ_BYTES = 256;

/** Bytes of a `commondir` file read: past any `PATH_MAX`. */
const COMMONDIR_READ_BYTES = 64 * 1024;

/** A `ref:` pointing under `refs/`, or an object name (git parses the leading hex digits). */
const VALID_HEAD_RE = /^(?:ref:\s*refs\/|[0-9a-fA-F]{40})/;

async function isDirectory(dirPath: string): Promise<boolean> {
  return (await fs.stat(dirPath).catch(() => null))?.isDirectory() ?? false;
}

/** Reads the first `maxBytes` of a file, or null when it does not open. */
export async function readPrefix(filePath: string, maxBytes: number): Promise<string | null> {
  const handle = await fs.open(filePath, 'r').catch(() => null);
  if (handle === null) return null;
  try {
    const buffer = Buffer.alloc(maxBytes);
    const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    await handle.close();
  }
}

/**
 * True when git's `is_git_directory()` accepts `dir`: a `HEAD` that is a
 * symlink into `refs/`, a `ref: refs/…` file, or an object name, plus
 * `objects/` and `refs/` in `dir` or in the directory its `commondir` file
 * names (a linked worktree's git directory).
 */
export async function isGitDirectory(dir: string): Promise<boolean> {
  const headPath = path.join(dir, 'HEAD');
  const head = await fs.lstat(headPath).catch(() => null);
  if (head === null) return false;
  if (head.isSymbolicLink()) {
    const target = await fs.readlink(headPath).catch(() => '');
    if (!target.startsWith('refs/')) return false;
  } else if (
    !head.isFile() ||
    !VALID_HEAD_RE.test((await readPrefix(headPath, HEAD_READ_BYTES)) ?? '')
  ) {
    return false;
  }

  const commondir = await readPrefix(path.join(dir, 'commondir'), COMMONDIR_READ_BYTES);
  const commonPath = commondir?.replace(/[\r\n]+$/, '');
  const common = commonPath ? path.resolve(dir, commonPath) : dir;
  const [objects, refs] = await Promise.all([
    isDirectory(path.join(common, 'objects')),
    isDirectory(path.join(common, 'refs')),
  ]);
  return objects && refs;
}

/**
 * What a `.git` entry in `dir` means to git's discovery: a file (a gitfile, or
 * an invalid one git stops on), a git directory, or nothing that ends the walk.
 */
async function dotGitEntry(dir: string): Promise<'gitfile' | 'gitdir' | null> {
  const dotGit = path.join(dir, '.git');
  const stat = await fs.stat(dotGit).catch(() => null);
  if (stat === null) return null;
  if (stat.isFile()) return 'gitfile';
  return stat.isDirectory() && (await isGitDirectory(dotGit)) ? 'gitdir' : null;
}

/** True when `candidate` equals `dir` or lies inside it. */
function isInside(candidate: string, dir: string): boolean {
  const relative = path.relative(dir, candidate);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * The git directory git's discovery opens implicitly, as a bare repository,
 * walking up from `startDir`: the first directory that is itself a git
 * directory, before any `.git` entry ends the walk. Null when a `.git` entry
 * comes first (an ordinary working tree) or nothing is found.
 */
export async function findImplicitGitDir(startDir: string): Promise<string | null> {
  for (let dir = path.resolve(startDir); ; ) {
    if ((await dotGitEntry(dir)) !== null) return null;
    if (await isGitDirectory(dir)) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * The root of the repository whose working tree holds `gitDir`, or null when
 * `gitDir` is standalone or part of a repository's own `.git` directory
 * (a linked worktree's or submodule's git directory). `gitDir` must be a real
 * path, so its ancestors are the directories that hold it on disk.
 */
export async function findContainingRepository(gitDir: string): Promise<string | null> {
  for (let dir = path.dirname(gitDir); ; ) {
    const entry = await dotGitEntry(dir);
    if (entry === 'gitfile') return dir;
    if (entry === 'gitdir') return isInside(gitDir, path.join(dir, '.git')) ? null : dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * True when `dir` is itself a git directory that sits in no other repository's
 * working tree: a standalone bare repository, or a repository's own `.git`.
 * git runs there only when told so explicitly, since `safe.bareRepository=explicit`
 * refuses implicit discovery.
 */
export async function isStandaloneGitDirectory(dir: string): Promise<boolean> {
  // `HEAD` first: a working-tree root has none, so the common case costs one lstat.
  if (!(await isGitDirectory(dir)) || (await dotGitEntry(dir)) !== null) return false;
  return (await findContainingRepository(await fs.realpath(dir))) === null;
}

/**
 * Asserts that `repo` has a working tree before `action` (a sentence subject,
 * such as "Staging") reads or writes one.
 *
 * @throws {McpError} `ValidationError` (`reason: 'bare_repository'`) for a bare repository.
 */
export function assertWorkingTree(repo: ResolvedRepo, action: string): void {
  if (!repo.bare) return;
  throw validationError(
    `${action} needs a working tree, but "${repo.root}" is a bare repository, which has none.`,
    { reason: 'bare_repository', root: repo.root },
  );
}
