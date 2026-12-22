/**
 * @fileoverview Detection of nested repositories an operation is about to
 * delete or overwrite files in. A recovery capture records a nested repository as a
 * commit pointer at most, never its history or uncommitted files, so the
 * operation is refused with `nested_repository` before anything changes.
 * @module services/git/nested-repositories
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import type { Context } from '@cyanheads/mcp-ts-core';
import { conflict, type McpError } from '@cyanheads/mcp-ts-core/errors';
import { type GitRunner, LITERAL_PATHSPECS } from './git-runner.js';

const LSTAT_CONCURRENCY = 64;
const PATHS_PER_CALL = 50;

const SUBMODULE_MODE = '160000';

/** Returns every directory above `filePath`, outermost first. */
function ancestorsOf(filePath: string): string[] {
  const segments = filePath.split('/');
  return segments.slice(1).map((_, i) => segments.slice(0, i + 1).join('/'));
}

/** `lstat` that answers `undefined` when nothing exists at the path. */
async function lstatIfPresent(target: string) {
  try {
    return await fs.lstat(target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return;
    throw error;
  }
}

/**
 * True when `dir` holds a `.git` that makes it a repository: a file pointing
 * at one, or a directory with a `HEAD`. Git reads through a stray `.git`
 * directory without one, so its neighbors are ordinary files.
 */
async function isRepositoryRoot(dir: string): Promise<boolean> {
  const dotGit = await lstatIfPresent(path.join(dir, '.git'));
  if (dotGit === undefined) return false;
  return !dotGit.isDirectory() || (await lstatIfPresent(path.join(dir, '.git/HEAD'))) !== undefined;
}

/** Directories on the way to a set of paths, as they stand on disk. */
export interface PathDirectories {
  /** Standing as a file or symlink where a directory is needed; git replaces it. */
  blocked: string[];
  /** Holding a repository of their own, registered submodules included. */
  repositories: string[];
}

/** Inspects every directory that `filePaths` (relative to `root`) pass through. */
export async function inspectPathDirectories(
  root: string,
  filePaths: readonly string[],
): Promise<PathDirectories> {
  const directories = [...new Set(filePaths.flatMap(ancestorsOf))];
  const found: PathDirectories = { blocked: [], repositories: [] };
  for (let i = 0; i < directories.length; i += LSTAT_CONCURRENCY) {
    await Promise.all(
      directories.slice(i, i + LSTAT_CONCURRENCY).map(async (dir) => {
        const stats = await lstatIfPresent(path.join(root, dir));
        if (stats === undefined) return;
        if (!stats.isDirectory()) found.blocked.push(dir);
        else if (await isRepositoryRoot(path.join(root, dir))) found.repositories.push(dir);
      }),
    );
  }
  return found;
}

/** Runs a `-z` listing over `paths` whose records are `<mode> …\t<path>` and maps each listed path to its mode. */
async function readModes(
  root: string,
  listing: readonly string[],
  paths: readonly string[],
  runner: GitRunner,
  ctx?: Context,
): Promise<Map<string, string>> {
  const modes = new Map<string, string>();
  for (let i = 0; i < paths.length; i += PATHS_PER_CALL) {
    const res = await runner.exec(
      [...listing, ...paths.slice(i, i + PATHS_PER_CALL)],
      { cwd: root, env: LITERAL_PATHSPECS },
      ctx,
    );
    for (const record of res.stdout.split('\0')) {
      if (record.length === 0) continue;
      modes.set(record.slice(record.indexOf('\t') + 1), record.slice(0, record.indexOf(' ')));
    }
  }
  return modes;
}

/** What an operation writes, and the nested repositories found near it. */
export interface NestedRepositoryProbe {
  /** Files standing where an incoming path needs a directory (`PathDirectories.blocked`). */
  blocked: readonly string[];
  ctx?: Context;
  incomingPaths: readonly string[];
  /** See `CaptureFilesOptions.incomingTrees`. */
  incomingTrees: readonly string[] | undefined;
  /** Repositories on the way to an incoming path (`PathDirectories.repositories`). */
  onIncomingPaths: readonly string[];
  root: string;
  runner: GitRunner;
  /** Repositories git lists as untracked at or under an incoming path. */
  untracked: readonly string[];
}

/**
 * Returns the nested repositories the operation deletes (an incoming file
 * replaces the repository or a directory holding it) or overwrites something
 * in. Passing are registered submodules, a path the incoming trees record as a
 * submodule or only delete (git keeps the directory for both), a file added
 * where nothing stands, and a repository created over files this one tracks,
 * whose contents a capture does hold.
 */
export async function findEndangeredRepositories(probe: NestedRepositoryProbe): Promise<string[]> {
  const { ctx, incomingTrees, onIncomingPaths, root, runner } = probe;
  const candidates = [...new Set([...onIncomingPaths, ...probe.untracked])];
  if (candidates.length === 0) return [];

  const incoming = new Set(probe.incomingPaths);
  const indexed = await readModes(
    root,
    ['ls-files', '--stage', '-z', '--'],
    onIncomingPaths,
    runner,
    ctx,
  );
  const replaceable = (repository: string) =>
    [...ancestorsOf(repository), repository].filter((p) => incoming.has(p));

  /** Files the incoming trees hold at or around the candidates; `undefined` counts every incoming path. */
  let incomingFiles: Set<string> | undefined;
  if (incomingTrees !== undefined) {
    incomingFiles = new Set();
    const lookups = [...new Set(candidates.flatMap((repo) => [...replaceable(repo), repo]))];
    for (const tree of new Set(incomingTrees)) {
      const listing = ['ls-tree', '-r', '-z', '--full-tree', '--end-of-options', tree];
      for (const [filePath, mode] of await readModes(root, listing, lookups, runner, ctx)) {
        if (mode !== SUBMODULE_MODE) incomingFiles.add(filePath);
      }
    }
  }
  const isWrittenAsFile = (filePath: string) => incomingFiles?.has(filePath) ?? true;

  /** Whether git replaces something on disk to write `filePath`. */
  const replacesSomething = async (filePath: string) =>
    probe.blocked.some((file) => filePath.startsWith(`${file}/`)) ||
    (await lstatIfPresent(path.join(root, filePath))) !== undefined;

  const submodules = onIncomingPaths.filter((dir) => indexed.get(dir) === SUBMODULE_MODE);
  const isEndangered = async (repository: string) => {
    if (submodules.some((sm) => repository === sm || repository.startsWith(`${sm}/`))) return false;
    if (replaceable(repository).some(isWrittenAsFile)) return true;
    const inside = `${repository}/`;
    if ([...indexed.keys()].some((tracked) => tracked.startsWith(inside))) return false;
    for (const filePath of probe.incomingPaths) {
      if (!filePath.startsWith(inside) || !isWrittenAsFile(filePath)) continue;
      if (await replacesSomething(filePath)) return true;
    }
    return false;
  };

  const endangered: string[] = [];
  for (const repository of candidates) {
    if (await isEndangered(repository)) endangered.push(repository);
  }
  return endangered.sort();
}

/**
 * Lists the directories under `root` that hold both a repository of their own
 * and files `root` tracks. Git counts such a worktree clean and deletes the
 * repository with it. Finds none in a worktree git cannot read, which git
 * refuses to remove itself.
 */
export async function findRepositoriesOverTrackedFiles(
  root: string,
  runner: GitRunner,
  ctx: Context,
): Promise<string[]> {
  const res = await runner.exec(
    ['ls-files', '--cached', '-z'],
    { cwd: root, allowNonZeroExit: [128] },
    ctx,
  );
  const tracked = [...new Set(res.stdout.split('\0').filter((p) => p.length > 0))];
  return (await inspectPathDirectories(root, tracked)).repositories;
}

/** The `nested_repository` refusal `tool` throws, naming `repositories` in `data.paths`. */
export function nestedRepositoryError(tool: string, repositories: readonly string[]): McpError {
  const one = repositories.length === 1;
  return conflict(
    `${tool} would delete or overwrite files in the nested ${one ? 'repository' : 'repositories'} ${repositories.map((p) => `"${p}"`).join(', ')}, and a recovery capture cannot hold ${one ? 'it' : 'them'}. The working tree was not changed.`,
    { reason: 'nested_repository', paths: repositories },
  );
}
