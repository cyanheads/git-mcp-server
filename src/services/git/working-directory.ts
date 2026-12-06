/**
 * @fileoverview Repository working-directory resolution (4-step chain:
 * `argument` → `session` → `client-root` → `launch-directory`), repository root
 * normalization, `GIT_BASE_DIR` realpath containment, and transport-aware
 * session repository persistence.
 * @module services/git/working-directory
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Context, inputRequired, isInputRequiredSignal } from '@cyanheads/mcp-ts-core';
import { type AppConfig, config as coreConfig } from '@cyanheads/mcp-ts-core/config';
import {
  forbidden,
  invalidRequest,
  McpError,
  notFound,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import { getLaunchCwd, getServerConfig } from '@/config/server-config.js';
import { getGitRunner, redactCredentials } from './git-runner.js';
import type { ResolvedRepo } from './types.js';

const WORKING_DIR_STATE_PREFIX = 'workingDir/';
const MAX_CLIENT_ROOTS = 50;

interface WorkingDirectoryRuntime {
  staleTimeoutMs: number;
  transportType: 'stdio' | 'http';
}

let runtimeOverride: WorkingDirectoryRuntime | undefined;
let stdioSessionRepo: string | null = null;

/**
 * Configures transport mode and HTTP session TTL from `CoreServices.config`
 * inside `createApp({ setup })`.
 */
export function initWorkingDirectory(
  appConfig: Pick<AppConfig, 'mcpTransportType' | 'mcpStatefulSessionStaleTimeoutMs'>,
): void {
  runtimeOverride = {
    transportType: appConfig.mcpTransportType,
    staleTimeoutMs: appConfig.mcpStatefulSessionStaleTimeoutMs,
  };
}

/** Resets process-local working directory state and runtime overrides. Intended for tests. */
export function resetWorkingDirectory(): void {
  stdioSessionRepo = null;
  runtimeOverride = undefined;
}

function getRuntime(): WorkingDirectoryRuntime {
  if (runtimeOverride) return runtimeOverride;
  return {
    transportType: coreConfig.mcpTransportType,
    staleTimeoutMs: coreConfig.mcpStatefulSessionStaleTimeoutMs,
  };
}

/** Returns true when this request can hold a session-scoped working directory. */
export function hasSessionStorage(ctx: Context): boolean {
  const { transportType } = getRuntime();
  if (transportType === 'stdio') return true;
  return typeof ctx.sessionId === 'string' && ctx.sessionId.length > 0;
}

/**
 * Builds a request-aware recovery hint for working-directory errors, omitting
 * `git_set_working_dir` on sessionless HTTP connections and omitting `git_init`
 * in read-only mode.
 */
export function dynamicWorkingDirRecovery(
  ctx: Context,
  reason:
    | 'no_working_directory'
    | 'ambiguous_working_directory'
    | 'path_not_found'
    | 'not_a_repository'
    | 'outside_base_dir',
  extra?: { baseDir?: string; roots?: readonly string[] },
): string {
  const sessionAvailable = hasSessionStorage(ctx);
  const readOnly = getServerConfig().readOnly;

  switch (reason) {
    case 'no_working_directory':
      return sessionAvailable
        ? "Pass an absolute path, or call git_set_working_dir with the repository's absolute path first."
        : "Pass path with the repository's absolute path.";
    case 'ambiguous_working_directory':
      return sessionAvailable
        ? 'Pass path naming one of the repositories in data.roots, or call git_set_working_dir with it.'
        : 'Pass path naming one of the repositories in data.roots.';
    case 'path_not_found':
      return sessionAvailable
        ? 'Check the directory exists, then call git_set_working_dir with its absolute path.'
        : "Check the directory exists, then pass path with the repository's absolute path.";
    case 'not_a_repository':
      if (!sessionAvailable) {
        return readOnly
          ? "Pass path with an existing repository's absolute path."
          : 'Call git_init to create a repository there, or pass path with an existing repository.';
      }
      return readOnly
        ? 'Call git_set_working_dir with an existing repository.'
        : 'Call git_init to create a repository there, or git_set_working_dir with an existing repository.';
    case 'outside_base_dir': {
      const baseNote = extra?.baseDir ? ` (${extra.baseDir})` : '';
      return sessionAvailable
        ? `Use a path inside GIT_BASE_DIR${baseNote}; call git_set_working_dir with a repository under it.`
        : `Pass path with an absolute path inside GIT_BASE_DIR${baseNote}.`;
    }
  }
}

/**
 * Resolves `targetPath` via `fs.realpath`, following symlinks and Windows
 * junctions. If the target does not exist yet (e.g., `git_clone`, `git_init`,
 * `git_worktree add`), resolves its nearest existing ancestor and appends the
 * remaining normalized segments.
 */
export async function resolveRealPathNearestAncestor(targetPath: string): Promise<string> {
  const absolute = path.resolve(targetPath);
  const trailingSegments: string[] = [];
  let current = absolute;

  while (true) {
    try {
      const real = await fs.realpath(current);
      return trailingSegments.length === 0 ? real : path.join(real, ...trailingSegments.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return absolute;
      }
      trailingSegments.push(path.basename(current));
      current = parent;
    }
  }
}

/** Returns true if `candidateReal` is equal to or strictly inside `baseReal`. */
export function isPathInsideDir(candidateReal: string, baseReal: string): boolean {
  const compareCandidate =
    process.platform === 'win32' ? candidateReal.toLowerCase() : candidateReal;
  const compareBase = process.platform === 'win32' ? baseReal.toLowerCase() : baseReal;
  const relative = path.relative(compareBase, compareCandidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/**
 * Asserts that `targetPath` resolves inside `GIT_BASE_DIR` when configured.
 * Returns the resolved real path (or nearest-ancestor resolved path).
 *
 * @throws {McpError} `Forbidden` (`reason: 'outside_base_dir'`) on escape.
 */
export async function assertPathInsideBaseDir(targetPath: string, ctx?: Context): Promise<string> {
  const resolved = await resolveRealPathNearestAncestor(targetPath);
  const baseDir = getServerConfig().baseDir;
  if (baseDir === undefined) {
    return resolved;
  }

  if (!isPathInsideDir(resolved, baseDir)) {
    throw forbidden(`Path "${targetPath}" resolves outside GIT_BASE_DIR.`, {
      reason: 'outside_base_dir',
      baseDir,
      ...(ctx !== undefined
        ? { recovery: { hint: dynamicWorkingDirRecovery(ctx, 'outside_base_dir', { baseDir }) } }
        : {}),
    });
  }

  return resolved;
}

/**
 * Validates that every repository-relative file path resolves inside
 * `GIT_BASE_DIR` (catching symlinks inside a repository that point outside
 * `GIT_BASE_DIR`).
 *
 * @throws {McpError} `Forbidden` (`reason: 'outside_base_dir'`) on escape.
 */
export async function assertRepoFilePathsInsideBaseDir(
  repoRoot: string,
  relPaths: readonly string[],
  ctx?: Context,
): Promise<void> {
  const baseDir = getServerConfig().baseDir;
  if (baseDir === undefined) return;
  for (const relPath of relPaths) {
    if (relPath === '.' || relPath.length === 0) continue;
    if (relPath.startsWith(':')) {
      throw forbidden(
        `Git pathspec magic "${relPath}" is not permitted when GIT_BASE_DIR is configured.`,
        {
          reason: 'outside_base_dir',
          baseDir,
          ...(ctx !== undefined
            ? {
                recovery: { hint: dynamicWorkingDirRecovery(ctx, 'outside_base_dir', { baseDir }) },
              }
            : {}),
        },
      );
    }
    const joined = path.resolve(repoRoot, relPath);
    await assertPathInsideBaseDir(joined, ctx);
  }
}

const REMOTE_SCHEME_RE = /^(?:https?|ssh|git):\/\//i;
const SCP_STYLE_RE = /^(?:[^@\s/:]+@)?[a-zA-Z0-9._-]+:/;

/**
 * Enforces `GIT_BASE_DIR` containment on local URLs (`file://...` or local
 * filesystem paths) passed to `git_clone`, `git_remote`, `git_fetch`,
 * `git_pull`, or `git_push`. Network URLs (`https://`, `http://`, `ssh://`,
 * `git://`, scp-style `user@host:path`) pass through unchanged.
 *
 * @throws {McpError} `Forbidden` (`reason: 'outside_base_dir'`) on escape.
 */
export async function assertLocalUrlInsideBaseDir(
  url: string,
  ctx?: Context,
  baseCwd?: string,
): Promise<void> {
  if (getServerConfig().baseDir === undefined) return;

  if (/^file:\/\//i.test(url)) {
    let localPath: string;
    try {
      localPath = fileURLToPath(url);
    } catch (error) {
      throw validationError(`Invalid file:// URL "${redactCredentials(url)}".`, undefined, {
        cause: error,
      });
    }
    await assertPathInsideBaseDir(localPath, ctx);
    return;
  }

  if (REMOTE_SCHEME_RE.test(url)) {
    return;
  }

  // Distinguish Windows drive letter paths (`C:\...`, `C:/...`) from scp-style `host:path`.
  const isWindowsDrive = /^[a-zA-Z]:[\\/]/.test(url);
  if (!isWindowsDrive && SCP_STYLE_RE.test(url)) {
    return;
  }

  const resolvedLocalPath =
    baseCwd !== undefined && !path.isAbsolute(url) ? path.resolve(baseCwd, url) : url;
  await assertPathInsideBaseDir(resolvedLocalPath, ctx);
}

/** Reads the session repository pointer for this connection, or `null` if unset. */
export async function getSessionWorkingDir(ctx: Context): Promise<string | null> {
  const { transportType } = getRuntime();
  if (transportType === 'stdio') {
    return stdioSessionRepo;
  }

  if (!ctx.sessionId) {
    return null;
  }

  const stored = await ctx.state.get<string>(`${WORKING_DIR_STATE_PREFIX}${ctx.sessionId}`);
  return typeof stored === 'string' && stored.length > 0 ? stored : null;
}

/**
 * Sets or clears (`null`) the session repository pointer and returns the
 * previous root (or `null`). Fails with `session_unavailable` on sessionless
 * HTTP connections.
 */
export async function setSessionWorkingDir(
  ctx: Context,
  root: string | null,
): Promise<string | null> {
  const { transportType, staleTimeoutMs } = getRuntime();

  if (transportType === 'stdio') {
    const previous = stdioSessionRepo;
    stdioSessionRepo = root;
    return previous;
  }

  if (!ctx.sessionId) {
    throw invalidRequest('Cannot set working directory: this HTTP connection has no session.', {
      reason: 'session_unavailable',
    });
  }

  const key = `${WORKING_DIR_STATE_PREFIX}${ctx.sessionId}`;
  const previous = await ctx.state.get<string>(key);
  if (root === null) {
    await ctx.state.delete(key);
  } else {
    const ttlSeconds = Math.max(1, Math.ceil(staleTimeoutMs / 1000));
    await ctx.state.set(key, root, { ttl: ttlSeconds });
  }

  return typeof previous === 'string' && previous.length > 0 ? previous : null;
}

/**
 * Validates that `dirPath` exists on disk, lies within `GIT_BASE_DIR` (if set),
 * and resolves inside a git repository. Normalizes to `--show-toplevel` (or
 * `--git-dir` for bare repositories) and re-checks containment on the root.
 */
export async function normalizeRepositoryRoot(
  dirPath: string,
  ctx?: Context,
): Promise<{ bare: boolean; gitDir: string; root: string }> {
  // Enforce GIT_BASE_DIR containment before touching the filesystem so callers
  // cannot probe existence (404 vs 403) outside GIT_BASE_DIR.
  const realDir = await assertPathInsideBaseDir(dirPath, ctx);

  try {
    await fs.stat(realDir);
  } catch (error) {
    throw notFound(
      `Directory "${dirPath}" does not exist.`,
      {
        reason: 'path_not_found',
        path: dirPath,
        ...(ctx !== undefined
          ? { recovery: { hint: dynamicWorkingDirRecovery(ctx, 'path_not_found') } }
          : {}),
      },
      { cause: error },
    );
  }

  const runner = getGitRunner();

  const bareProbe = await runner.exec(
    ['rev-parse', '--is-bare-repository', '--git-dir'],
    { cwd: realDir, allowNonZeroExit: [128] },
    ctx,
  );

  if (bareProbe.exitCode !== 0) {
    throw notFound(`"${realDir}" is not inside a git repository.`, {
      reason: 'not_a_repository',
      path: realDir,
      ...(ctx !== undefined
        ? { recovery: { hint: dynamicWorkingDirRecovery(ctx, 'not_a_repository') } }
        : {}),
    });
  }

  const lines = bareProbe.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const bare = lines[0] === 'true';
  const rawGitDir = lines[1] ?? '.git';
  const resolvedGitDir = await resolveRealPathNearestAncestor(path.resolve(realDir, rawGitDir));

  // Verify the resolved gitDir itself lies inside GIT_BASE_DIR (blocks `.git`
  // gitfiles inside GIT_BASE_DIR pointing to an outside repository's `.git`).
  await assertPathInsideBaseDir(resolvedGitDir, ctx);

  let root: string;
  if (bare) {
    root = resolvedGitDir;
  } else {
    const topLevel = await runner.exec(
      ['rev-parse', '--show-toplevel'],
      { cwd: realDir, allowNonZeroExit: [128] },
      ctx,
    );
    if (topLevel.exitCode !== 0 || topLevel.stdout.trim().length === 0) {
      root = resolvedGitDir;
    } else {
      root = await resolveRealPathNearestAncestor(topLevel.stdout.trim());
    }
  }

  // Re-verify containment on the normalized repository root (a subdirectory inside
  // GIT_BASE_DIR could belong to a parent repository outside GIT_BASE_DIR).
  await assertPathInsideBaseDir(root, ctx);

  return { root, gitDir: resolvedGitDir, bare };
}

/** Silently probes whether `dirPath` is a git repo without throwing. */
async function probeRepoSilently(
  dirPath: string,
  ctx: Context,
): Promise<{ bare: boolean; gitDir: string; root: string } | null> {
  try {
    await fs.stat(dirPath);
    const realDir = await resolveRealPathNearestAncestor(dirPath);
    const runner = getGitRunner();

    const probe = await runner.exec(
      ['rev-parse', '--is-bare-repository', '--git-dir'],
      { cwd: realDir, allowNonZeroExit: [128] },
      ctx,
    );
    if (probe.exitCode !== 0) return null;

    const lines = probe.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const bare = lines[0] === 'true';
    const rawGitDir = lines[1] ?? '.git';
    const gitDir = await resolveRealPathNearestAncestor(path.resolve(realDir, rawGitDir));

    if (bare) {
      return { root: gitDir, gitDir, bare: true };
    }

    const topLevel = await runner.exec(
      ['rev-parse', '--show-toplevel'],
      { cwd: realDir, allowNonZeroExit: [128] },
      ctx,
    );
    const root =
      topLevel.exitCode === 0 && topLevel.stdout.trim().length > 0
        ? await resolveRealPathNearestAncestor(topLevel.stdout.trim())
        : gitDir;
    return { root, gitDir, bare: false };
  } catch {
    return null;
  }
}

/**
 * Resolves the target git repository using the canonical 4-step chain:
 * 1. `pathArg` (`argument`) — absolute, or relative to the session repository
 * 2. Session repository (`session`)
 * 3. Client roots (`client-root`) via `ctx.inputs` / `ctx.requestInput(listRoots)`
 * 4. Launch directory (`launch-directory`, stdio only)
 */
export async function resolveRepository(ctx: Context, pathArg?: string): Promise<ResolvedRepo> {
  const trimmedPath = pathArg?.trim();

  // Step 1: explicit `path` argument
  if (trimmedPath !== undefined && trimmedPath.length > 0) {
    let targetPath: string;
    if (path.isAbsolute(trimmedPath)) {
      targetPath = trimmedPath;
    } else {
      const sessionRoot = await getSessionWorkingDir(ctx);
      if (sessionRoot === null) {
        throw validationError(
          `Relative path "${trimmedPath}" requires an active session repository.`,
          {
            reason: 'no_working_directory',
            recovery: { hint: dynamicWorkingDirRecovery(ctx, 'no_working_directory') },
          },
        );
      }
      targetPath = path.resolve(sessionRoot, trimmedPath);
    }

    const normalized = await normalizeRepositoryRoot(targetPath, ctx);
    return { ...normalized, source: 'argument' };
  }

  // Step 2: session repository
  const sessionRoot = await getSessionWorkingDir(ctx);
  if (sessionRoot !== null) {
    const normalized = await normalizeRepositoryRoot(sessionRoot, ctx);
    return { ...normalized, source: 'session' };
  }

  // Step 3: MCP client roots (only when the client declared the `roots` capability)
  const rootsView = ctx.inputs.view('roots');
  if (rootsView.kind === 'roots') {
    const baseDir = getServerConfig().baseDir;
    const uniqueByRoot = new Map<string, { bare: boolean; gitDir: string; root: string }>();
    for (const rootEntry of rootsView.roots.slice(0, MAX_CLIENT_ROOTS)) {
      if (!rootEntry.uri.startsWith('file://')) continue;
      let fsPath: string;
      try {
        fsPath = fileURLToPath(rootEntry.uri);
      } catch {
        continue;
      }
      if (baseDir !== undefined) {
        const realFsPath = await resolveRealPathNearestAncestor(fsPath);
        if (!isPathInsideDir(realFsPath, baseDir)) {
          continue;
        }
      }
      const probed = await probeRepoSilently(fsPath, ctx);
      if (probed) {
        if (
          baseDir !== undefined &&
          (!isPathInsideDir(probed.root, baseDir) || !isPathInsideDir(probed.gitDir, baseDir))
        ) {
          continue;
        }
        uniqueByRoot.set(probed.root, probed);
      }
    }

    if (uniqueByRoot.size === 1) {
      const onlyRepo = [...uniqueByRoot.values()][0];
      if (onlyRepo) {
        await assertPathInsideBaseDir(onlyRepo.root, ctx);
        await assertPathInsideBaseDir(onlyRepo.gitDir, ctx);
        return { ...onlyRepo, source: 'client-root' };
      }
    }

    if (uniqueByRoot.size > 1) {
      const roots = [...uniqueByRoot.keys()];
      throw validationError(
        `Multiple client roots are git repositories (${roots.length} found); specify which one to use.`,
        {
          reason: 'ambiguous_working_directory',
          roots,
          recovery: {
            hint: dynamicWorkingDirRecovery(ctx, 'ambiguous_working_directory', { roots }),
          },
        },
      );
    }
    // 0 client roots resolved to a repository -> fall through to Step 4.
  } else if (ctx.clientCapabilities?.roots) {
    return ctx.requestInput(
      { inputRequests: { roots: inputRequired.listRoots() } },
      { fallbackHint: "Pass path with the repository's absolute path." },
    );
  }

  // Step 4: launch directory (stdio only)
  if (getRuntime().transportType === 'stdio') {
    const launchRepo = await probeRepoSilently(getLaunchCwd(), ctx);
    if (launchRepo) {
      const baseDir = getServerConfig().baseDir;
      if (
        baseDir === undefined ||
        (isPathInsideDir(launchRepo.root, baseDir) && isPathInsideDir(launchRepo.gitDir, baseDir))
      ) {
        return { ...launchRepo, source: 'launch-directory' };
      }
    }
  }

  throw validationError('No git repository could be resolved for this call.', {
    reason: 'no_working_directory',
    recovery: { hint: dynamicWorkingDirRecovery(ctx, 'no_working_directory') },
  });
}

/**
 * Attempts repository resolution without failing when no repository is active
 * (used by `git_wrapup_instructions`). Lets `InputRequiredSignal` and
 * `outside_base_dir` propagate.
 */
export async function tryResolveRepository(
  ctx: Context,
  pathArg?: string,
): Promise<ResolvedRepo | null> {
  try {
    return await resolveRepository(ctx, pathArg);
  } catch (error) {
    if (isInputRequiredSignal(error)) {
      throw error;
    }
    if (error instanceof McpError && error.data?.reason === 'outside_base_dir') {
      throw error;
    }
    return null;
  }
}
