/**
 * @fileoverview Repository working-directory resolution (4-step chain:
 * `argument` → `session` → `client-root` → `launch-directory`), repository root
 * normalization, `GIT_BASE_DIR` realpath containment (one fixed directory, or
 * one per client root with `GIT_BASE_DIR_FROM_ROOTS`), embedded-repository
 * refusal for resolved repositories and local URLs, and transport-aware
 * session repository persistence.
 * @module services/git/working-directory
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Context, inputRequired } from '@cyanheads/mcp-ts-core';
import { type AppConfig, config as coreConfig } from '@cyanheads/mcp-ts-core/config';
import {
  configurationError,
  forbidden,
  invalidRequest,
  McpError,
  notFound,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import { getLaunchCwd, getServerConfig } from '@/config/server-config.js';
import { getGitRunner, redactCredentials } from './git-runner.js';
import {
  findContainingRepository,
  findImplicitGitDir,
  isGitDirectory,
  readPrefix,
} from './repository-layout.js';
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
 *
 * @throws {McpError} `ConfigurationError` when `GIT_BASE_DIR_FROM_ROOTS` is on
 * over HTTP, where a remote caller would choose the directories it is confined to.
 */
export function initWorkingDirectory(
  appConfig: Pick<AppConfig, 'mcpTransportType' | 'mcpStatefulSessionStaleTimeoutMs'>,
): void {
  if (appConfig.mcpTransportType === 'http' && getServerConfig().baseDir?.kind === 'client-roots') {
    throw configurationError(
      'GIT_BASE_DIR_FROM_ROOTS works over stdio only: over HTTP, a remote client would choose the directories it is confined to. Set an absolute GIT_BASE_DIR instead.',
      { variable: 'GIT_BASE_DIR_FROM_ROOTS' },
    );
  }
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

type WorkingDirErrorReason =
  | 'no_working_directory'
  | 'ambiguous_working_directory'
  | 'path_not_found'
  | 'not_a_repository'
  | 'outside_base_dir'
  | 'embedded_repository';

/** Repository location as normalized by git, before the resolution source is attached. */
type RepoLocation = Omit<ResolvedRepo, 'source'>;

/**
 * Real paths a request may touch; inside any one of them passes. `undefined`
 * when `GIT_BASE_DIR` is unset. An empty list means the client supplied no root
 * to resolve against, and refuses every path.
 */
type BaseDirs = readonly string[] | undefined;

/** How a containment refusal words its recovery. */
interface ContainmentOptions {
  /**
   * Leaves the hint to the calling tool's declared `outside_base_dir` recovery,
   * for an input that `git_set_working_dir` cannot fix (a destination, a URL).
   */
  declaredRecovery?: boolean;
}

const NO_CLIENT_ROOTS_PROBLEM =
  "GIT_BASE_DIR_FROM_ROOTS resolves GIT_BASE_DIR against the client's MCP roots, and this client sent no file:// root that names a folder";
const NO_CLIENT_ROOTS_HINT =
  'Open a local folder in the client so it sends that folder as an MCP root: a file:// URI that names a path, with any "?" or "#" in it written as %3F or %23. A client that supports no roots needs the server configured with an absolute GIT_BASE_DIR and GIT_BASE_DIR_FROM_ROOTS off.';

/**
 * Builds a request-aware recovery hint for working-directory errors, omitting
 * `git_set_working_dir` on sessionless HTTP connections and omitting `git_init`
 * in read-only mode.
 */
function dynamicWorkingDirRecovery(
  ctx: Context,
  reason: WorkingDirErrorReason,
  baseDirs: readonly string[] = [],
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
      const where =
        baseDirs.length === 1
          ? `GIT_BASE_DIR (${baseDirs[0]})`
          : 'one of the GIT_BASE_DIR directories in data.baseDir';
      return sessionAvailable
        ? `Use a path inside ${where}; call git_set_working_dir with a repository under it.`
        : `Pass path with an absolute path inside ${where}.`;
    }
    case 'embedded_repository':
      return sessionAvailable
        ? 'Call git_set_working_dir with the containing repository in data.containingRepository instead, or move the embedded repository outside every working tree.'
        : 'Pass path naming the containing repository in data.containingRepository instead, or move the embedded repository outside every working tree.';
  }
}

/** Error data carrying the request-aware recovery hint. */
function recoveryData(
  ctx: Context,
  reason: WorkingDirErrorReason,
  baseDirs?: readonly string[],
): { recovery: { hint: string } } {
  return { recovery: { hint: dynamicWorkingDirRecovery(ctx, reason, baseDirs) } };
}

/**
 * `Forbidden` (`reason: 'embedded_repository'`): `gitDir` sits inside the
 * working tree of `containingRepository`. Without `ctx`, the calling tool's
 * declared recovery (which names its own input) reaches the caller.
 */
function embeddedRepository(
  message: string,
  gitDir: string,
  containingRepository: string,
  ctx?: Context,
): McpError {
  return forbidden(message, {
    reason: 'embedded_repository',
    gitDir,
    containingRepository,
    ...(ctx !== undefined ? recoveryData(ctx, 'embedded_repository') : {}),
  });
}

/**
 * Resolves `targetPath` via `fs.realpath`, following symlinks and Windows
 * junctions. If the target does not exist yet (e.g., `git_clone`, `git_init`,
 * `git_worktree add`), resolves its nearest existing ancestor and appends the
 * remaining normalized segments.
 *
 * `..` collapses lexically first, as git normalizes a pathspec; callers hand
 * git the returned path, never the one they passed. A path git receives as
 * written goes through {@link resolvePhysicalPath} instead.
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

/**
 * Returns true if `candidateReal` is equal to or strictly inside `baseReal`.
 * Only a `..` path component escapes, so a child named `..cache` stays inside.
 */
function isPathInsideDir(candidateReal: string, baseReal: string): boolean {
  const compareCandidate =
    process.platform === 'win32' ? candidateReal.toLowerCase() : candidateReal;
  const compareBase = process.platform === 'win32' ? baseReal.toLowerCase() : baseReal;
  const relative = path.relative(compareBase, compareCandidate);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * The filesystem path of a `file://` client root, or undefined for a URI that
 * names no single local folder. `fileURLToPath` reads a missing path as `/` and
 * drops a raw `?` or `#` with everything after it, so `file://` would name the
 * whole filesystem and `file:///work/#app` the folder that holds `#app`.
 *
 * A client that prefixes `file://` to its Windows working directory sends
 * `file://C:\work\app`, whose only separators are backslashes; it names that folder.
 *
 * `windows` picks whose path rules apply; it defaults to the host's.
 */
export function clientRootPath(
  uri: string,
  windows: boolean = process.platform === 'win32',
): string | undefined {
  const prefix = 'file://';
  if (!uri.startsWith(prefix) || /[?#]/.test(uri)) return undefined;
  const rest = uri.slice(prefix.length);
  if (!rest.includes('/') && !/^[a-zA-Z]:\\/.test(rest)) return undefined;
  try {
    return fileURLToPath(uri, { windows });
  } catch {
    return undefined;
  }
}

/**
 * Resolves the directories `GIT_BASE_DIR` confines this request to. With
 * `GIT_BASE_DIR_FROM_ROOTS` that is one per usable `file://` root
 * ({@link clientRootPath}), read from this request's own answer and never
 * cached, and asked for when a client that declares roots has not sent them yet.
 *
 * Call it before any side effect: asking ends the current run of the handler,
 * which starts over once the client answers.
 */
async function resolveBaseDirs(ctx: Context): Promise<BaseDirs> {
  const { baseDir } = getServerConfig();
  if (baseDir === undefined) return undefined;
  if (baseDir.kind === 'fixed') return [baseDir.path];

  const rootsView = ctx.inputs.view('roots');
  if (rootsView.kind === 'missing' && ctx.clientCapabilities?.roots) {
    return ctx.requestInput(
      { inputRequests: { roots: inputRequired.listRoots() } },
      { fallbackHint: NO_CLIENT_ROOTS_HINT },
    );
  }
  if (rootsView.kind !== 'roots') return [];

  const rootPaths = rootsView.roots
    .map(({ uri }) => clientRootPath(uri))
    .filter((rootPath) => rootPath !== undefined);
  const resolved = await Promise.all(
    rootPaths.map(async (rootPath) =>
      resolveRealPathNearestAncestor(
        path.resolve(await resolveRealPathNearestAncestor(rootPath), baseDir.relativePath),
      ),
    ),
  );
  return [...new Set(resolved)];
}

/** True when `GIT_BASE_DIR` is unset or one of its directories contains `realPath`. */
function isInsideBaseDirs(realPath: string, baseDirs: BaseDirs): boolean {
  return baseDirs === undefined || baseDirs.some((baseDir) => isPathInsideDir(realPath, baseDir));
}

/** True when `GIT_BASE_DIR` is unset or contains both the repository root and its git dir. */
function isRepoInsideBaseDirs(repo: RepoLocation, baseDirs: BaseDirs): boolean {
  return isInsideBaseDirs(repo.root, baseDirs) && isInsideBaseDirs(repo.gitDir, baseDirs);
}

/** `data.baseDir`: the directory, every directory when there are several, or absent when there are none. */
function baseDirData(baseDirs: readonly string[]): { baseDir?: string | readonly string[] } {
  const [first, ...others] = baseDirs;
  if (first === undefined) return {};
  return { baseDir: others.length === 0 ? first : baseDirs };
}

/**
 * `Forbidden` (`reason: 'outside_base_dir'`) for `subject`, a quoted path or
 * URL. Without any base directory no path would pass, so the error names the
 * missing client roots, whichever recovery the caller chose.
 */
function outsideBaseDir(
  subject: string,
  baseDirs: readonly string[],
  recovery?: { hint: string },
): McpError {
  if (baseDirs.length === 0) {
    return forbidden(`${subject} cannot be allowed: ${NO_CLIENT_ROOTS_PROBLEM}.`, {
      reason: 'outside_base_dir',
      recovery: { hint: NO_CLIENT_ROOTS_HINT },
    });
  }
  return forbidden(`${subject} resolves outside GIT_BASE_DIR.`, {
    reason: 'outside_base_dir',
    ...baseDirData(baseDirs),
    ...(recovery !== undefined ? { recovery } : {}),
  });
}

/** Resolves `targetPath` to its real path and refuses one outside every base directory. */
async function assertInsideBaseDirs(
  targetPath: string,
  baseDirs: BaseDirs,
  ctx: Context,
  { declaredRecovery = false }: ContainmentOptions = {},
): Promise<string> {
  const resolved = await resolveRealPathNearestAncestor(targetPath);
  if (baseDirs !== undefined && !isInsideBaseDirs(resolved, baseDirs)) {
    throw outsideBaseDir(
      `Path "${targetPath}"`,
      baseDirs,
      declaredRecovery
        ? undefined
        : { hint: dynamicWorkingDirRecovery(ctx, 'outside_base_dir', baseDirs) },
    );
  }
  return resolved;
}

/**
 * Asserts that `targetPath` resolves inside `GIT_BASE_DIR` when configured.
 * Returns the resolved real path (or nearest-ancestor resolved path).
 *
 * @throws {McpError} `Forbidden` (`reason: 'outside_base_dir'`) on escape.
 */
export async function assertPathInsideBaseDir(
  targetPath: string,
  ctx: Context,
  options?: ContainmentOptions,
): Promise<string> {
  return assertInsideBaseDirs(targetPath, await resolveBaseDirs(ctx), ctx, options);
}

/**
 * Resolves the directory `git_clone` or `git_init` creates to its real path
 * inside `GIT_BASE_DIR`. A relative path needs exactly one base directory to
 * resolve against. `label` names the input in errors.
 *
 * @throws {McpError} `ValidationError` (`reason: 'path_not_absolute'`) for a
 * relative path with no base directory, or several; `Forbidden`
 * (`reason: 'outside_base_dir'`) on escape.
 */
export async function resolveNewRepositoryPath(
  inputPath: string,
  label: 'Clone destination' | 'Init path',
  ctx: Context,
): Promise<string> {
  const baseDirs = await resolveBaseDirs(ctx);
  let targetPath = inputPath;
  if (!path.isAbsolute(inputPath)) {
    if (baseDirs === undefined) {
      throw validationError(
        `${label} "${inputPath}" must be an absolute path when GIT_BASE_DIR is not configured.`,
        { reason: 'path_not_absolute', path: inputPath },
      );
    }
    const [onlyBaseDir, ...others] = baseDirs;
    if (others.length > 0) {
      throw validationError(
        `${label} "${inputPath}" must be an absolute path: GIT_BASE_DIR covers ${baseDirs.length} directories, one per client root.`,
        { reason: 'path_not_absolute', path: inputPath, ...baseDirData(baseDirs) },
      );
    }
    if (onlyBaseDir !== undefined) targetPath = path.resolve(onlyBaseDir, inputPath);
  }
  return assertInsideBaseDirs(targetPath, baseDirs, ctx, { declaredRecovery: true });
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
  ctx: Context,
): Promise<void> {
  const baseDirs = await resolveBaseDirs(ctx);
  if (baseDirs === undefined) return;
  for (const relPath of relPaths) {
    if (relPath === '.' || relPath.length === 0) continue;
    if (relPath.startsWith(':')) {
      throw forbidden(
        `Git pathspec magic "${relPath}" is not permitted when GIT_BASE_DIR is configured.`,
        {
          reason: 'outside_base_dir',
          ...baseDirData(baseDirs),
          ...recoveryData(ctx, 'outside_base_dir', baseDirs),
        },
      );
    }
    await assertInsideBaseDirs(path.resolve(repoRoot, relPath), baseDirs, ctx);
  }
}

/**
 * Resolves `absolutePath` the way the kernel does when git opens it as
 * written: each component is resolved through symlinks before a following `..`
 * applies, so `<symlink>/..` names the parent of the symlink's target.
 * `path.resolve` and WHATWG URL parsing collapse `..` as text first. At the
 * first component that does not resolve, the rest is appended and collapsed
 * as text; git cannot open the path through that component either.
 */
async function resolvePhysicalPath(absolutePath: string): Promise<string> {
  const { root } = path.parse(absolutePath);
  const separators = process.platform === 'win32' ? /[\\/]+/ : /\/+/;
  const segments = absolutePath
    .slice(root.length)
    .split(separators)
    .filter((segment) => segment !== '' && segment !== '.');

  let current = await fs.realpath(root);
  for (const [index, segment] of segments.entries()) {
    if (segment === '..') {
      current = path.dirname(current);
      continue;
    }
    const next = path.join(current, segment);
    try {
      current = await fs.realpath(next);
    } catch {
      return path.join(next, ...segments.slice(index + 1));
    }
  }
  return current;
}

const FILE_URL_RE = /^file:\/\//i;
const REMOTE_SCHEME_RE = /^(?:https?|ssh|git):\/\//i;
const SCP_STYLE_RE = /^(?:[^@\s/:]+@)?[a-zA-Z0-9._-]+:/;

/** True for a URL git reaches over the network: a remote scheme, or scp-style `host:path`. */
function isNetworkUrl(url: string): boolean {
  return (
    REMOTE_SCHEME_RE.test(url) ||
    // A Windows drive path (`C:\...`, `C:/...`) is local, not scp-style `host:path`.
    (!/^[a-zA-Z]:[\\/]/.test(url) && SCP_STYLE_RE.test(url))
  );
}

/**
 * Suffixes git appends, in order, when opening a local repository path:
 * `enter_repo()` (upload-pack and receive-pack, so fetch, pull, push, and
 * `file://` clones) and `get_repo_path()` (local-path clones, which also take
 * a bundle). Whichever candidate exists, and any gitfile one of them is, can
 * be what git opens, so every candidate is checked.
 */
const LOCAL_REPO_SUFFIXES = ['', '/.git', '.git/.git', '.git', '.bundle'] as const;

/** Bytes of a candidate gitfile read: past any `PATH_MAX`, so a longer `gitdir:` target cannot open. */
const GITFILE_READ_BYTES = 64 * 1024;

/** True when nothing, not even a dangling link, exists at `targetPath`. */
function isMissing(targetPath: string): Promise<boolean> {
  return fs.lstat(targetPath).then(
    () => false,
    (error: NodeJS.ErrnoException) => error.code === 'ENOENT',
  );
}

/** Every path git may open for the local repository path `absolutePath`, suffixes applied. */
function localRepoCandidates(absolutePath: string): Set<string> {
  // enter_repo() strips trailing slashes before appending a suffix; get_repo_path() does not.
  const stripped = absolutePath.replace(/[\\/]+$/, '') || absolutePath;
  return new Set(
    [stripped, absolutePath].flatMap((repoPath) =>
      LOCAL_REPO_SUFFIXES.map((suffix) => `${repoPath}${suffix}`),
    ),
  );
}

/** `ValidationError` (`invalid_url`): the local URL names no single path git would open as written. */
function invalidLocalUrl(url: string, problem: string, cause?: unknown): McpError {
  return validationError(
    `Local URL "${redactCredentials(url)}" ${problem}`,
    { reason: 'invalid_url' },
    cause === undefined ? undefined : { cause },
  );
}

/**
 * The path git opens for a `file://` URL: git percent-decodes the whole URL,
 * then takes everything from the first `/` after `file://` (connect.c
 * `parse_connect_url()`). `fileURLToPath` instead drops a `?` query and `#`
 * fragment and collapses `..`, naming a different directory than git opens.
 */
function fileUrlLocalPath(url: string): string {
  if (/[?#]/.test(url)) {
    throw invalidLocalUrl(
      url,
      'contains a raw "?" or "#", which git reads as part of the path but a URL reader does not; percent-encode it as %3F or %23, or pass an absolute path.',
    );
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(url.slice('file://'.length));
  } catch (error) {
    throw invalidLocalUrl(url, 'has malformed percent-encoding.', error);
  }
  // git leaves `%00` encoded, so a decoded NUL would name a path git never opens.
  if (decoded.includes('\0')) {
    throw invalidLocalUrl(url, 'percent-encodes a NUL byte.');
  }
  const slash = decoded.indexOf('/');
  const host = slash === -1 ? decoded : decoded.slice(0, slash);
  if (slash === -1 || (host !== '' && host.toLowerCase() !== 'localhost')) {
    throw invalidLocalUrl(
      url,
      'has no local path to check against GIT_BASE_DIR; a file:// URL may name no host but localhost.',
    );
  }
  const localPath = decoded.slice(slash);
  // `file:///C:/repo` names `C:/repo` on Windows.
  return process.platform === 'win32' && /^\/[a-zA-Z]:/.test(localPath)
    ? localPath.slice(1)
    : localPath;
}

/** The `gitdir:` target of a gitfile at `realPath`, or undefined when it is not one. */
async function readGitfileTarget(realPath: string): Promise<string | undefined> {
  const stat = await fs.stat(realPath).catch(() => null);
  if (!stat?.isFile()) return undefined;
  const content = await readPrefix(realPath, GITFILE_READ_BYTES);
  if (content === null || !content.startsWith('gitdir: ')) return undefined;
  // git strips trailing CR/LF, then reads a C string: it ends at a NUL; embedded newlines stay.
  const [target = ''] = content
    .slice(8)
    .replace(/[\r\n]+$/, '')
    .split('\0', 1);
  return target;
}

/**
 * Enforces `GIT_BASE_DIR` containment on local URLs (`file://...` or local
 * filesystem paths) passed to `git_clone`, `git_remote`, `git_fetch`,
 * `git_pull`, or `git_push`. Network URLs (`https://`, `http://`, `ssh://`,
 * `git://`, scp-style `user@host:path`) pass through unchanged.
 *
 * git receives the URL as written, so the check judges the path git opens:
 * parsed as git parses it, resolved as the kernel resolves it, and including
 * the suffixed repository paths and gitfile targets git tries. A URL git would
 * read differently than written is refused rather than rewritten.
 *
 * Attaches no recovery hint to an escape, so each tool's declared
 * `outside_base_dir` recovery (which names its URL input) reaches the caller.
 *
 * @throws {McpError} `Forbidden` (`reason: 'outside_base_dir'`) on escape;
 * `ValidationError` (`reason: 'invalid_url'`) for a URL with no single local
 * path to check: a `file://` URL naming a host other than localhost or
 * carrying a raw `?`/`#` or bad percent-encoding, or a path git reads as a
 * bracketed host or `~` home directory.
 */
export async function assertLocalUrlInsideBaseDir(
  url: string,
  ctx: Context,
  baseCwd: string = process.cwd(),
): Promise<void> {
  const isFileUrl = FILE_URL_RE.test(url);
  if (!isFileUrl && isNetworkUrl(url)) return;
  const baseDirs = await resolveBaseDirs(ctx);
  if (baseDirs === undefined) return;

  await assertRepoPathInsideBaseDirs(
    url,
    isFileUrl ? fileUrlLocalPath(url) : url,
    baseDirs,
    baseCwd,
  );
}

/**
 * The containment check behind {@link assertLocalUrlInsideBaseDir} and
 * {@link assertCloneSourceAllowed} for `localPath`, the path git reads out of
 * `url`; a relative one starts at `baseCwd`.
 */
async function assertRepoPathInsideBaseDirs(
  url: string,
  localPath: string,
  baseDirs: readonly string[],
  baseCwd: string,
): Promise<void> {
  // git reads a leading `[host]` or a `user@[host]` before the path (connect.c `host_end()`).
  if (localPath.startsWith('[') || localPath.includes('@[')) {
    throw invalidLocalUrl(
      url,
      'contains "[" where git reads a bracketed host, so git would not open the path as written.',
    );
  }
  // upload-pack and receive-pack expand a leading `~` to a home directory.
  if (localPath.startsWith('~')) {
    throw invalidLocalUrl(url, 'starts with "~", which git expands to a home directory.');
  }
  // U+FFFD stands in for bytes that were not UTF-8 (remote config is read as UTF-8), which git keeps.
  if (localPath.includes('\uFFFD')) {
    throw invalidLocalUrl(
      url,
      'is not valid UTF-8, so the path checked may not be the one git opens.',
    );
  }

  // Joined as text: path.resolve would collapse `..` before symlinks are followed.
  const absolutePath = path.isAbsolute(localPath) ? localPath : `${baseCwd}${path.sep}${localPath}`;

  const escapes = () => outsideBaseDir(`Local URL "${redactCredentials(url)}"`, baseDirs);
  if (!isInsideBaseDirs(await resolvePhysicalPath(absolutePath), baseDirs)) throw escapes();
  for (const candidate of localRepoCandidates(absolutePath)) {
    const resolved = await resolvePhysicalPath(candidate);
    if (!isInsideBaseDirs(resolved, baseDirs)) {
      // A URL naming a base directory itself has its `.git` and `.bundle` siblings outside it;
      // git can open one only if it exists. lstat, so a dangling link counts as existing.
      if (await isMissing(resolved)) continue;
      throw escapes();
    }

    const gitdir = await readGitfileTarget(resolved);
    if (gitdir === undefined) continue;
    if (gitdir.includes('\uFFFD')) {
      throw invalidLocalUrl(url, 'names a gitfile that is not valid UTF-8.');
    }
    // A relative target is relative to the gitfile's directory as git named it.
    const target = path.isAbsolute(gitdir)
      ? gitdir
      : `${path.dirname(candidate)}${path.sep}${gitdir}`;
    if (!isInsideBaseDirs(await resolvePhysicalPath(target), baseDirs)) throw escapes();
  }
}

/** git's `url_decode()`: each `%XX` except `%00` becomes its byte; anything else stays as written. */
function percentDecodeAsGit(text: string): string {
  const raw = Buffer.from(text, 'utf8');
  const bytes: number[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const hex = raw.subarray(i + 1, i + 3).toString('latin1');
    if (raw[i] === 0x25 && /^[0-9a-fA-F]{2}$/.test(hex) && hex !== '00') {
      bytes.push(Number.parseInt(hex, 16));
      i += 2;
    } else {
      bytes.push(raw[i] as number);
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

/**
 * Absolute repository paths git may open for a local URL, before suffixes:
 * the path as git reads it (a `file://` URL percent-decoded from the first `/`,
 * whatever host it names), plus the home directory upload-pack and
 * receive-pack substitute for a leading `~`. Undefined for a network URL.
 */
function localUrlRepoPaths(url: string, baseCwd: string): string[] | undefined {
  let localPath: string;
  if (FILE_URL_RE.test(url)) {
    const decoded = percentDecodeAsGit(url.slice('file://'.length));
    const slash = decoded.indexOf('/');
    if (slash === -1) return [];
    localPath = decoded.slice(slash);
    if (process.platform === 'win32' && /^\/[a-zA-Z]:/.test(localPath)) {
      localPath = localPath.slice(1);
    }
  } else if (isNetworkUrl(url)) {
    return undefined;
  } else {
    localPath = url;
  }
  const paths = /^~(?:$|[\\/])/.test(localPath)
    ? [localPath, `${os.homedir()}${localPath.slice(1)}`]
    : [localPath];
  // Joined as text: path.resolve would collapse `..` before symlinks are followed.
  return paths.map((p) => (path.isAbsolute(p) ? p : `${baseCwd}${path.sep}${p}`));
}

/**
 * Refuses a local clone source or remote URL that names an embedded
 * repository: a git directory inside another repository's working tree, such
 * as a bare layout a clone delivered as plain files. git would open it with its
 * own config and hooks, and an `objects/info/alternates` or `commondir` file
 * there can reach objects and refs elsewhere on disk. Applies with or without
 * `GIT_BASE_DIR`; network URLs pass. Every path git may open is checked: each
 * suffixed candidate, and the target of a gitfile among them.
 *
 * Attaches no recovery hint, so each tool's declared `embedded_repository`
 * recovery (which names its URL input) reaches the caller.
 *
 * @throws {McpError} `Forbidden` (`reason: 'embedded_repository'`).
 */
export async function assertLocalUrlNotEmbedded(url: string, baseCwd?: string): Promise<void> {
  const repoPaths = localUrlRepoPaths(url, baseCwd ?? process.cwd());
  if (repoPaths !== undefined) await assertRepoPathsNotEmbedded(url, repoPaths);
}

/** The refusal behind {@link assertLocalUrlNotEmbedded}, for the absolute paths git may open for `url`. */
async function assertRepoPathsNotEmbedded(
  url: string,
  repoPaths: readonly string[],
): Promise<void> {
  for (const candidate of new Set(repoPaths.flatMap((p) => [...localRepoCandidates(p)]))) {
    const resolved = await resolvePhysicalPath(candidate);
    let gitDir: string | undefined;
    if (await isGitDirectory(resolved)) {
      gitDir = resolved;
    } else {
      const target = await readGitfileTarget(resolved);
      if (target === undefined) continue;
      // A relative target is relative to the gitfile's directory as git named it.
      const targetPath = await resolvePhysicalPath(
        path.isAbsolute(target) ? target : `${path.dirname(candidate)}${path.sep}${target}`,
      );
      if (!(await isGitDirectory(targetPath))) continue;
      gitDir = targetPath;
    }

    const containingRepository = await findContainingRepository(gitDir);
    if (containingRepository !== null) {
      throw embeddedRepository(
        `Local URL "${redactCredentials(url)}" names "${gitDir}", a git directory inside the working tree of "${containingRepository}"; git would apply its config and hooks, so it is refused.`,
        gitDir,
        containingRepository,
      );
    }
  }
}

/** True when `lstat` finds an entry; a path it cannot walk is one git cannot open either. */
function isOnDisk(targetPath: string): Promise<boolean> {
  return fs.lstat(targetPath).then(
    () => true,
    () => false,
  );
}

/**
 * True when `git clone` run from `baseCwd` could open `url` on this machine
 * rather than over the network: a path, a `file://` URL, or text that also
 * names something on disk (clone.c `get_repo_path()`).
 */
export async function isLocalCloneSource(url: string, baseCwd: string): Promise<boolean> {
  return FILE_URL_RE.test(url) || !isNetworkUrl(url) || (await isCloneArgumentOnDisk(url, baseCwd));
}

/** True when any path clone may open for `url`, read as a path under `baseCwd`, exists. */
async function isCloneArgumentOnDisk(url: string, baseCwd: string): Promise<boolean> {
  for (const candidate of localRepoCandidates(`${baseCwd}${path.sep}${url}`)) {
    if (await isOnDisk(candidate)) return true;
  }
  return false;
}

/**
 * Asserts that a clone of `url` run from `baseCwd` opens no repository outside
 * `GIT_BASE_DIR` and no embedded one, whichever way git reads the text: as the
 * URL it looks like, and as a path ({@link isLocalCloneSource}). Fetch, pull,
 * and push read it only as a URL, so {@link assertLocalUrlInsideBaseDir} and
 * {@link assertLocalUrlNotEmbedded} are enough for them.
 *
 * @throws {McpError} As those two do.
 */
export async function assertCloneSourceAllowed(
  url: string,
  ctx: Context,
  baseCwd: string = process.cwd(),
): Promise<void> {
  await assertLocalUrlInsideBaseDir(url, ctx, baseCwd);
  await assertLocalUrlNotEmbedded(url, baseCwd);
  // Neither a URL nor scp-style: the checks above already read it as a path.
  if (!FILE_URL_RE.test(url) && !isNetworkUrl(url)) return;

  const asPath = `${baseCwd}${path.sep}${url}`;
  if (await isCloneArgumentOnDisk(url, baseCwd)) {
    const baseDirs = await resolveBaseDirs(ctx);
    if (baseDirs !== undefined) await assertRepoPathInsideBaseDirs(url, url, baseDirs, baseCwd);
    await assertRepoPathsNotEmbedded(url, [asPath]);
    return;
  }

  // Refused whether or not the target exists, so the answer never tells a caller what lies outside.
  const [leading = ''] = url.split('/', 1);
  if (!(await isOnDisk(`${baseCwd}${path.sep}${leading}`))) return;
  const baseDirs = await resolveBaseDirs(ctx);
  if (
    baseDirs !== undefined &&
    isInsideBaseDirs(await resolveRealPathNearestAncestor(baseCwd), baseDirs) &&
    !isInsideBaseDirs(await resolvePhysicalPath(asPath), baseDirs)
  ) {
    throw outsideBaseDir(`Local URL "${redactCredentials(url)}"`, baseDirs);
  }
}

/**
 * Asserts that a bare repository created at `target` (a real path, existing or
 * not) would sit in no other repository's working tree, where the server
 * would refuse to open it afterwards.
 *
 * @throws {McpError} `Forbidden` (`reason: 'embedded_repository'`).
 */
export async function assertBareTargetOutsideWorkingTrees(target: string): Promise<void> {
  const containingRepository = await findContainingRepository(target);
  if (containingRepository !== null) {
    throw embeddedRepository(
      `A bare repository at "${target}" would sit inside the working tree of "${containingRepository}", where the server never opens a repository.`,
      target,
      containingRepository,
    );
  }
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

  return (await ctx.state.get<string>(`${WORKING_DIR_STATE_PREFIX}${ctx.sessionId}`)) ?? null;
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

  return previous ?? null;
}

/**
 * Validates that `dirPath` exists on disk, lies within `GIT_BASE_DIR` (if set),
 * and resolves inside a git repository. Normalizes to `--show-toplevel` (or
 * `--git-dir` for bare repositories) and re-checks containment on the root.
 */
export async function normalizeRepositoryRoot(
  dirPath: string,
  ctx: Context,
): Promise<RepoLocation> {
  // Enforce GIT_BASE_DIR containment before touching the filesystem so callers
  // cannot probe existence (404 vs 403) outside GIT_BASE_DIR.
  const baseDirs = await resolveBaseDirs(ctx);
  const realDir = await assertInsideBaseDirs(dirPath, baseDirs, ctx);

  try {
    await fs.stat(realDir);
  } catch (error) {
    throw notFound(
      `Directory "${dirPath}" does not exist.`,
      { reason: 'path_not_found', path: dirPath, ...recoveryData(ctx, 'path_not_found') },
      { cause: error },
    );
  }

  const repo = await probeRepository(realDir, ctx);
  if (repo === null) {
    throw notFound(`"${realDir}" is not inside a git repository.`, {
      reason: 'not_a_repository',
      path: realDir,
      ...recoveryData(ctx, 'not_a_repository'),
    });
  }

  // The git dir can sit outside GIT_BASE_DIR (a `.git` gitfile pointing at an
  // outside repository), and so can the root (a subdirectory inside GIT_BASE_DIR
  // belonging to a parent repository outside it).
  await assertInsideBaseDirs(repo.gitDir, baseDirs, ctx);
  await assertInsideBaseDirs(repo.root, baseDirs, ctx);
  return repo;
}

/**
 * Asks git which repository contains `realDir`: the git dir as the root of a
 * bare repository, else `--show-toplevel` (the git dir itself when run inside
 * it). Returns null when `realDir` is not inside a repository.
 *
 * Before git runs, refuses a git directory that discovery would open as a bare
 * repository from inside another repository's working tree, since git would
 * apply its config. One outside every working tree is probed at its own root,
 * where the runner names it explicitly (`--bare`).
 *
 * @throws {McpError} `Forbidden` (`reason: 'embedded_repository'`).
 */
async function probeRepository(realDir: string, ctx: Context): Promise<RepoLocation | null> {
  const implicitGitDir = await findImplicitGitDir(realDir);
  if (implicitGitDir !== null) {
    const containingRepository = await findContainingRepository(implicitGitDir);
    if (containingRepository !== null) {
      throw embeddedRepository(
        `"${implicitGitDir}" is a git directory inside the working tree of "${containingRepository}"; its config could name programs for git to run, so it is not opened.`,
        implicitGitDir,
        containingRepository,
        ctx,
      );
    }
  }
  const probeDir = implicitGitDir ?? realDir;

  const runner = getGitRunner();
  const probe = await runner.exec(
    ['rev-parse', '--is-bare-repository', '--git-dir'],
    { cwd: probeDir, allowNonZeroExit: [128] },
    ctx,
  );
  if (probe.exitCode !== 0) return null;

  // Split on line terminators only: a path can begin or end with spaces.
  const [isBare, rawGitDir = '.git'] = probe.stdout.split(/\r?\n/).filter(Boolean);
  const gitDir = await resolveRealPathNearestAncestor(path.resolve(probeDir, rawGitDir));
  if (isBare === 'true') {
    return { root: gitDir, gitDir, bare: true };
  }

  const topLevel = await runner.exec(
    ['rev-parse', '--show-toplevel'],
    { cwd: probeDir, allowNonZeroExit: [128] },
    ctx,
  );
  const topLevelPath = topLevel.stdout.replace(/\r?\n$/, '');
  const root =
    topLevel.exitCode === 0 && topLevelPath.length > 0
      ? await resolveRealPathNearestAncestor(topLevelPath)
      : gitDir;
  return { root, gitDir, bare: false };
}

/** Probes a client root or the launch directory; null when it is missing or not in a repository. */
async function probeCandidateDirectory(
  dirPath: string,
  ctx: Context,
): Promise<RepoLocation | null> {
  try {
    await fs.stat(dirPath);
  } catch {
    return null;
  }
  return probeRepository(await resolveRealPathNearestAncestor(dirPath), ctx);
}

/**
 * Resolves the target git repository using the canonical 4-step chain:
 * 1. `pathArg` (`argument`) — absolute, or relative to the session repository
 * 2. Session repository (`session`)
 * 3. Client roots (`client-root`) via `ctx.inputs` / `ctx.requestInput(listRoots)`
 * 4. Launch directory (`launch-directory`, stdio only)
 */
export async function resolveRepository(ctx: Context, pathArg?: string): Promise<ResolvedRepo> {
  // Step 1: explicit `path` argument, used verbatim — whitespace is part of a
  // directory name, and the input schemas already map blank strings to undefined.
  if (pathArg !== undefined) {
    let targetPath = pathArg;
    if (!path.isAbsolute(pathArg)) {
      const sessionRoot = await getSessionWorkingDir(ctx);
      if (sessionRoot === null) {
        throw validationError(`Relative path "${pathArg}" requires an active session repository.`, {
          reason: 'no_working_directory',
          ...recoveryData(ctx, 'no_working_directory'),
        });
      }
      targetPath = path.resolve(sessionRoot, pathArg);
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
  if (rootsView.kind !== 'roots' && ctx.clientCapabilities?.roots) {
    return ctx.requestInput(
      { inputRequests: { roots: inputRequired.listRoots() } },
      { fallbackHint: "Pass path with the repository's absolute path." },
    );
  }

  const baseDirs = await resolveBaseDirs(ctx);
  if (rootsView.kind === 'roots') {
    const reposByRoot = new Map<string, RepoLocation>();
    for (const { uri } of rootsView.roots.slice(0, MAX_CLIENT_ROOTS)) {
      const fsPath = clientRootPath(uri);
      if (fsPath === undefined) continue;
      // Skip outside roots before probing so they are never echoed in data.roots.
      if (!isInsideBaseDirs(await resolveRealPathNearestAncestor(fsPath), baseDirs)) continue;
      const repo = await probeCandidateDirectory(fsPath, ctx);
      if (repo !== null && isRepoInsideBaseDirs(repo, baseDirs)) {
        reposByRoot.set(repo.root, repo);
      }
    }

    if (reposByRoot.size > 1) {
      const roots = [...reposByRoot.keys()];
      throw validationError(
        `Multiple client roots are git repositories (${roots.length} found); specify which one to use.`,
        {
          reason: 'ambiguous_working_directory',
          roots,
          ...recoveryData(ctx, 'ambiguous_working_directory'),
        },
      );
    }
    const [onlyRepo] = reposByRoot.values();
    if (onlyRepo !== undefined) {
      return { ...onlyRepo, source: 'client-root' };
    }
    // No client root resolved to a repository -> fall through to Step 4.
  }

  // Step 4: launch directory (stdio only)
  if (getRuntime().transportType === 'stdio') {
    const launchRepo = await probeCandidateDirectory(getLaunchCwd(), ctx);
    if (launchRepo !== null && isRepoInsideBaseDirs(launchRepo, baseDirs)) {
      return { ...launchRepo, source: 'launch-directory' };
    }
  }

  if (baseDirs?.length === 0) {
    throw validationError(
      `No git repository could be resolved for this call: ${NO_CLIENT_ROOTS_PROBLEM}.`,
      { reason: 'no_working_directory', recovery: { hint: NO_CLIENT_ROOTS_HINT } },
    );
  }
  throw validationError('No git repository could be resolved for this call.', {
    reason: 'no_working_directory',
    ...recoveryData(ctx, 'no_working_directory'),
  });
}

/** Resolution failures that mean no repository is there to use. */
const NO_REPOSITORY_REASONS: ReadonlySet<unknown> = new Set<WorkingDirErrorReason>([
  'no_working_directory',
  'path_not_found',
  'not_a_repository',
]);

/**
 * Attempts repository resolution, returning null when no repository resolves
 * (used by `git_wrapup_instructions` and `git://working-directory`). Every
 * other failure propagates: `outside_base_dir`, `ambiguous_working_directory`,
 * `InputRequiredSignal`, cancellation, and git or filesystem errors.
 */
export async function tryResolveRepository(
  ctx: Context,
  pathArg?: string,
): Promise<ResolvedRepo | null> {
  try {
    return await resolveRepository(ctx, pathArg);
  } catch (error) {
    if (error instanceof McpError && NO_REPOSITORY_REASONS.has(error.data?.reason)) {
      return null;
    }
    throw error;
  }
}
