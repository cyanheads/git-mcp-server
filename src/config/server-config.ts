/**
 * @fileoverview Server-specific configuration parsed from environment variables
 * via `@cyanheads/mcp-ts-core/config`'s `parseEnvConfig`. Handles `GIT_BASE_DIR`
 * and `GIT_BASE_DIR_FROM_ROOTS` normalization, author/committer alias
 * precedence, startup wrap-up instruction file loading, protected-branch glob
 * matching, and lightweight import-time feature flags for read-only,
 * elicitation, and limit-clamping modes.
 * @module config/server-config
 */

import fs from 'node:fs';
import path from 'node:path';
import { z } from '@cyanheads/mcp-ts-core';
import { parseEnvConfig } from '@cyanheads/mcp-ts-core/config';
import { configurationError } from '@cyanheads/mcp-ts-core/errors';

const DEFAULT_PROTECTED_BRANCHES = 'main,master,production,prod,develop,dev';
const DEFAULT_MAX_COMMAND_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_BUFFER_SIZE_MB = 10;

/** Launch working directory captured once at process startup. */
const LAUNCH_CWD = process.cwd();

/** Raw environment schema mapped 1:1 to environment variable names. */
const RawServerConfigSchema = z.object({
  baseDir: z.string().optional(),
  baseDirFromRoots: z.stringbool().default(false),
  signCommits: z.stringbool().optional(),
  authorName: z.string().optional(),
  authorEmail: z.string().optional(),
  committerName: z.string().optional(),
  committerEmail: z.string().optional(),
  usernameAlias: z.string().optional(),
  userAlias: z.string().optional(),
  emailAlias: z.string().optional(),
  userEmailAlias: z.string().optional(),
  wrapupInstructionsPath: z.string().optional(),
  maxCommandTimeoutMs: z.coerce.number().int().min(1000).default(DEFAULT_MAX_COMMAND_TIMEOUT_MS),
  maxBufferSizeMb: z.coerce.number().int().min(1).max(256).default(DEFAULT_MAX_BUFFER_SIZE_MB),
  readOnly: z.stringbool().default(false),
  protectedBranches: z.string().default(DEFAULT_PROTECTED_BRANCHES),
  elicitConfirmation: z.stringbool().default(false),
  clampLimits: z.stringbool().default(true),
});

const RAW_ENV_MAP = {
  baseDir: 'GIT_BASE_DIR',
  baseDirFromRoots: 'GIT_BASE_DIR_FROM_ROOTS',
  signCommits: 'GIT_SIGN_COMMITS',
  authorName: 'GIT_AUTHOR_NAME',
  authorEmail: 'GIT_AUTHOR_EMAIL',
  committerName: 'GIT_COMMITTER_NAME',
  committerEmail: 'GIT_COMMITTER_EMAIL',
  usernameAlias: 'GIT_USERNAME',
  userAlias: 'GIT_USER',
  emailAlias: 'GIT_EMAIL',
  userEmailAlias: 'GIT_USER_EMAIL',
  wrapupInstructionsPath: 'GIT_WRAPUP_INSTRUCTIONS_PATH',
  maxCommandTimeoutMs: 'GIT_MAX_COMMAND_TIMEOUT_MS',
  maxBufferSizeMb: 'GIT_MAX_BUFFER_SIZE_MB',
  readOnly: 'GIT_READ_ONLY',
  protectedBranches: 'GIT_PROTECTED_BRANCHES',
  elicitConfirmation: 'GIT_ELICIT_CONFIRMATION',
  clampLimits: 'GIT_CLAMP_LIMITS',
} satisfies Record<keyof z.infer<typeof RawServerConfigSchema>, string>;

const ReadOnlyFlagSchema = RawServerConfigSchema.pick({ readOnly: true });
const ElicitConfirmationFlagSchema = RawServerConfigSchema.pick({ elicitConfirmation: true });
const ClampLimitsFlagSchema = RawServerConfigSchema.pick({ clampLimits: true });

/**
 * Where `GIT_BASE_DIR` containment comes from: one real path fixed at startup,
 * or, with `GIT_BASE_DIR_FROM_ROOTS`, a relative path that each request
 * resolves against its client's MCP roots.
 */
export type BaseDirConfig =
  { kind: 'fixed'; path: string } | { kind: 'client-roots'; relativePath: string };

/** Resolved, validated server configuration for `git-mcp-server`. */
export interface ServerConfig {
  authorEmail?: string;
  authorName?: string;
  baseDir?: BaseDirConfig;
  clampLimits: boolean;
  committerEmail?: string;
  committerName?: string;
  elicitConfirmation: boolean;
  maxBufferSizeBytes: number;
  maxBufferSizeMb: number;
  maxCommandTimeoutMs: number;
  protectedBranches: readonly string[];
  readOnly: boolean;
  signCommits?: boolean;
  wrapupInstructionsContent?: string;
  wrapupInstructionsPath?: string;
}

let cachedConfig: ServerConfig | undefined;

/**
 * Returns the process working directory captured when this module loaded.
 * Used as the stable base for relative `GIT_BASE_DIR` values and stdio
 * launch-directory repository resolution.
 */
export function getLaunchCwd(): string {
  return LAUNCH_CWD;
}

/**
 * Resolves a filesystem path synchronously by following symlinks on the target
 * itself or, if it does not exist yet, on its nearest existing ancestor.
 */
function resolveRealPathSync(targetPath: string): string {
  const absolute = path.resolve(LAUNCH_CWD, targetPath);
  const trailingSegments: string[] = [];
  let current = absolute;

  while (true) {
    try {
      const real = fs.realpathSync(current);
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
 * Builds the containment config from `GIT_BASE_DIR` and `GIT_BASE_DIR_FROM_ROOTS`.
 *
 * @throws {McpError} `ConfigurationError` when the option is on and `GIT_BASE_DIR`
 * is unset or not relative: no client root could take part in resolving it.
 */
function resolveBaseDirConfig(
  baseDir: string | undefined,
  fromRoots: boolean,
): BaseDirConfig | undefined {
  if (!fromRoots) {
    return baseDir === undefined
      ? undefined
      : { kind: 'fixed', path: resolveRealPathSync(baseDir) };
  }
  // `C:repos` is not absolute on Windows, but its drive overrides the root it would resolve against.
  if (baseDir === undefined || path.parse(baseDir).root !== '') {
    throw configurationError(
      'GIT_BASE_DIR_FROM_ROOTS resolves GIT_BASE_DIR against the client\'s MCP roots, so GIT_BASE_DIR must be a relative path such as ".".',
      { variable: 'GIT_BASE_DIR_FROM_ROOTS', ...(baseDir !== undefined ? { baseDir } : {}) },
    );
  }
  return { kind: 'client-roots', relativePath: baseDir };
}

/**
 * Parses and caches the server configuration. Reads `GIT_WRAPUP_INSTRUCTIONS_PATH`
 * synchronously when configured, failing fast with `ConfigurationError` if the
 * file cannot be read.
 *
 * @throws {McpError} `ConfigurationError` on invalid env vars, `GIT_BASE_DIR_FROM_ROOTS`
 * without a relative `GIT_BASE_DIR`, or an unreadable wrap-up file.
 */
export function initServerConfig(env?: Record<string, string | undefined>): ServerConfig {
  const raw = parseEnvConfig(RawServerConfigSchema, RAW_ENV_MAP, env);

  const authorName = raw.authorName ?? raw.usernameAlias ?? raw.userAlias;
  const authorEmail = raw.authorEmail ?? raw.emailAlias ?? raw.userEmailAlias;
  const committerName = raw.committerName ?? raw.usernameAlias ?? raw.userAlias;
  const committerEmail = raw.committerEmail ?? raw.emailAlias ?? raw.userEmailAlias;

  const baseDir = resolveBaseDirConfig(raw.baseDir, raw.baseDirFromRoots);

  let wrapupInstructionsPath: string | undefined;
  let wrapupInstructionsContent: string | undefined;
  if (raw.wrapupInstructionsPath !== undefined) {
    wrapupInstructionsPath = path.resolve(LAUNCH_CWD, raw.wrapupInstructionsPath);
    try {
      wrapupInstructionsContent = fs.readFileSync(wrapupInstructionsPath, 'utf8');
    } catch (error) {
      throw configurationError(
        `Cannot read GIT_WRAPUP_INSTRUCTIONS_PATH at "${wrapupInstructionsPath}".`,
        {
          variable: 'GIT_WRAPUP_INSTRUCTIONS_PATH',
          path: wrapupInstructionsPath,
        },
        { cause: error },
      );
    }
  }

  const protectedBranches = raw.protectedBranches
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  const resolved: ServerConfig = {
    ...(authorEmail !== undefined ? { authorEmail } : {}),
    ...(authorName !== undefined ? { authorName } : {}),
    ...(baseDir !== undefined ? { baseDir } : {}),
    clampLimits: raw.clampLimits,
    ...(committerEmail !== undefined ? { committerEmail } : {}),
    ...(committerName !== undefined ? { committerName } : {}),
    elicitConfirmation: raw.elicitConfirmation,
    maxBufferSizeBytes: raw.maxBufferSizeMb * 1024 * 1024,
    maxBufferSizeMb: raw.maxBufferSizeMb,
    maxCommandTimeoutMs: raw.maxCommandTimeoutMs,
    protectedBranches,
    readOnly: raw.readOnly,
    ...(raw.signCommits !== undefined ? { signCommits: raw.signCommits } : {}),
    ...(wrapupInstructionsContent !== undefined ? { wrapupInstructionsContent } : {}),
    ...(wrapupInstructionsPath !== undefined ? { wrapupInstructionsPath } : {}),
  };

  cachedConfig = resolved;
  return resolved;
}

/**
 * Returns the cached server configuration, initializing lazily from `process.env`
 * on first access if `initServerConfig()` has not been called yet.
 */
export function getServerConfig(): ServerConfig {
  cachedConfig ??= initServerConfig();
  return cachedConfig;
}

/** Clears the cached server configuration. Intended for test isolation. */
export function resetServerConfig(): void {
  cachedConfig = undefined;
}

/**
 * Lightweight import-time reader for `GIT_READ_ONLY` using `parseEnvConfig`
 * (which loads `./.env` once per process on Node and Bun alike).
 */
export function isReadOnlyMode(env?: Record<string, string | undefined>): boolean {
  if (env === undefined && cachedConfig !== undefined) {
    return cachedConfig.readOnly;
  }
  return parseEnvConfig(ReadOnlyFlagSchema, { readOnly: RAW_ENV_MAP.readOnly }, env).readOnly;
}

/**
 * Lightweight import-time reader for `GIT_ELICIT_CONFIRMATION` using `parseEnvConfig`
 * (which loads `./.env` once per process on Node and Bun alike).
 */
export function isElicitConfirmationMode(env?: Record<string, string | undefined>): boolean {
  if (env === undefined && cachedConfig !== undefined) {
    return cachedConfig.elicitConfirmation;
  }
  return parseEnvConfig(
    ElicitConfirmationFlagSchema,
    { elicitConfirmation: RAW_ENV_MAP.elicitConfirmation },
    env,
  ).elicitConfirmation;
}

/**
 * Lightweight import-time reader for `GIT_CLAMP_LIMITS` using `parseEnvConfig`
 * (which loads `./.env` once per process on Node and Bun alike).
 */
export function isClampLimitsMode(env?: Record<string, string | undefined>): boolean {
  if (env === undefined && cachedConfig !== undefined) {
    return cachedConfig.clampLimits;
  }
  return parseEnvConfig(ClampLimitsFlagSchema, { clampLimits: RAW_ENV_MAP.clampLimits }, env)
    .clampLimits;
}

/**
 * Safe linear-time glob matcher supporting `*` (any non-`/` characters),
 * `**` (any characters including `/`), and `?` (single non-`/` character).
 * Uses dynamic programming over `(patternIndex, valueIndex)` to guarantee
 * `O(P * N)` worst-case time with zero regex backtracking / ReDoS risk.
 */
export function matchGlobPattern(pattern: string, value: string): boolean {
  // Collapse consecutive `*` runs of length >= 2 into a single `**` token.
  const tokens: string[] = [];
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === '*') {
      let stars = 0;
      while (i < pattern.length && pattern[i] === '*') {
        stars += 1;
        i += 1;
      }
      tokens.push(stars >= 2 ? '**' : '*');
    } else if (ch !== undefined) {
      tokens.push(ch);
      i += 1;
    }
  }

  const m = tokens.length;
  const n = value.length;
  let prev = new Uint8Array(n + 1);
  let curr = new Uint8Array(n + 1);
  prev[0] = 1;

  for (let ti = 1; ti <= m; ti += 1) {
    const token = tokens[ti - 1];
    curr.fill(0);

    if (token === '**') {
      let seenTrue = false;
      for (let vi = 0; vi <= n; vi += 1) {
        if (prev[vi] === 1) seenTrue = true;
        if (seenTrue) curr[vi] = 1;
      }
    } else if (token === '*') {
      let matchedInSegment = prev[0] === 1;
      curr[0] = matchedInSegment ? 1 : 0;
      for (let vi = 1; vi <= n; vi += 1) {
        if (value[vi - 1] === '/') {
          matchedInSegment = prev[vi] === 1;
        } else if (prev[vi] === 1) {
          matchedInSegment = true;
        }
        if (matchedInSegment) curr[vi] = 1;
      }
    } else if (token === '?') {
      for (let vi = 1; vi <= n; vi += 1) {
        if (prev[vi - 1] === 1 && value[vi - 1] !== '/') {
          curr[vi] = 1;
        }
      }
    } else {
      for (let vi = 1; vi <= n; vi += 1) {
        if (prev[vi - 1] === 1 && value[vi - 1] === token) {
          curr[vi] = 1;
        }
      }
    }

    const swap = prev;
    prev = curr;
    curr = swap;
  }

  return prev[n] === 1;
}

/**
 * Folds a branch name the way a case-insensitive filesystem compares the file a
 * loose ref is stored in. Uppercase first: `toLowerCase()` alone keeps U+017F,
 * the long s APFS treats as `s`.
 */
function foldBranchName(name: string): string {
  return name.normalize('NFC').toUpperCase().toLowerCase();
}

/**
 * Checks whether a short branch name matches any configured protected-branch
 * glob pattern (`GIT_PROTECTED_BRANCHES`). Strips a leading `refs/heads/`
 * prefix if present so callers passing either form match consistently.
 */
export function matchesProtectedBranch(
  branchName: string,
  patterns: readonly string[] = getServerConfig().protectedBranches,
): boolean {
  const shortName = branchName.toLowerCase().startsWith('refs/heads/')
    ? branchName.slice('refs/heads/'.length)
    : branchName;
  if (shortName.length === 0) return false;
  const foldedName = foldBranchName(shortName);
  return patterns.some((pattern) => matchGlobPattern(foldBranchName(pattern), foldedName));
}
