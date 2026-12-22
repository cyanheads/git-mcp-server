/**
 * @fileoverview Safe `git` child-process execution engine: startup version
 * probe (git >= 2.24), per-subcommand flag allow-list, credential redaction,
 * environment overlay and server-supplied `-c` config (git defaults the user's config
 * must not change, `safe.bareRepository=explicit` on every call, `--bare` for a
 * standalone bare root), stdout byte cap and
 * opt-in prefix reads, process-group SIGTERM/SIGKILL cancellation and timeout
 * handling, per-root in-process write serialization, cross-process lock
 * contention retry, and `LC_ALL=C` stderr classification.
 * @module services/git/git-runner
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import type { Context } from '@cyanheads/mcp-ts-core';
import {
  configurationError,
  conflict,
  internalError,
  type McpError,
  notFound,
  requestCancelled,
  serviceUnavailable,
  timeout,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import { spawn } from 'cross-spawn';
import { getServerConfig } from '@/config/server-config.js';
import { createHookTraceFile, parseHookTrace } from './hook-trace.js';
import { isStandaloneGitDirectory } from './repository-layout.js';
import type { GitHookName, GitRunOptions, GitRunResult, GitVersionInfo } from './types.js';

const MIN_GIT_MAJOR = 2;
const MIN_GIT_MINOR = 24;
const WORKTREE_NULL_SEP_MINOR = 36;
const MERGE_TREE_WRITE_TREE_MINOR = 38;

const READ_KILL_GRACE_MS = 2_000;
const WRITE_KILL_GRACE_MS = 10_000;
const LOCK_RETRY_DELAYS_MS = [200, 350, 450] as const;

/**
 * Flags always enforced on diff/patch commands: no external drivers, no ANSI escapes, and
 * the `a/` / `b/` header prefixes the patch parser reads, whatever `diff.noprefix` or
 * `diff.mnemonicPrefix` the user's git config sets.
 */
const DIFF_SAFE_FLAGS = [
  '--no-ext-diff',
  '--no-textconv',
  '--color=never',
  '--src-prefix=a/',
  '--dst-prefix=b/',
] as const;

const DIFF_SAFE_SUBCOMMANDS: ReadonlySet<string> = new Set(['diff', 'log', 'show']);

/**
 * git's own defaults, restated on every call so a result follows the tool's inputs
 * and not the user's config. Passed as `-c`, which the git processes a command starts
 * inherit, and so do its hooks: a pin that a command does not need for itself belongs
 * in `READ_CONFIG` or `COMMAND_CONFIG`, where no unrelated hook sees it. Each value
 * behaves as the unset key does, and an explicit flag still wins over it.
 */
const PINNED_CONFIG = {
  // `always` would put escape codes in the remote messages and git hints a result carries.
  'color.remote': 'false',
  'color.advice': 'false',
  // The runner decodes output as UTF-8 and passes messages in as UTF-8.
  'i18n.logOutputEncoding': 'utf-8',
  'i18n.commitEncoding': 'utf-8',
} as const;

/** Pins for what a read reports, on calls that write nothing and so run no hook. */
const READ_CONFIG = {
  'status.showUntrackedFiles': 'normal',
  'log.showRoot': 'true',
  'log.follow': 'false',
  'log.decorate': 'no',
  // What `-m` shows of a merge.
  'log.diffMerges': 'separate',
  'diff.submodule': 'short',
} as const;

/**
 * Pins for what one command changes. A `remote.<name>.prune` or `.pruneTags` outranks the
 * `fetch.*` keys, so the fetches also pass `--no-prune` and `--no-prune-tags`.
 */
const COMMAND_CONFIG: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  apply: { 'apply.whitespace': 'nowarn' },
  fetch: { 'fetch.prune': 'false', 'fetch.pruneTags': 'false' },
  push: { 'push.followTags': 'false' },
  // The apply backend and `stash apply --index` both run `git apply`.
  rebase: { 'rebase.updateRefs': 'false', 'apply.whitespace': 'nowarn' },
  stash: { 'apply.whitespace': 'nowarn' },
};

/**
 * Commands left out of the `submodule.recurse=false` pin, which keeps every other command
 * out of submodule working trees. To `git fetch` and `git push` the key also means their
 * own recursion setting: `false` would turn off git's default on-demand submodule fetch
 * and a user's `push.recurseSubmodules`. `git_push` passes `--recurse-submodules` itself,
 * after `git config` reads the user's own value of the key.
 */
const SUBMODULE_RECURSE_UNPINNED: ReadonlySet<string> = new Set(['config', 'fetch', 'push']);

/** `GitRunOptions.env` for a call whose paths are file names, never globs or pathspec magic. */
export const LITERAL_PATHSPECS = { GIT_LITERAL_PATHSPECS: '1' } as const;

/** Formats config entries as `-c key=value` arguments. */
function toConfigArgs(config: Readonly<Record<string, string>>): string[] {
  return Object.entries(config).flatMap(([key, value]) => ['-c', `${key}=${value}`]);
}

/** Flag rules allowed for a single git subcommand. */
interface SubcommandFlagPolicy {
  exact: ReadonlySet<string>;
  /**
   * Flags whose next argv token is a server-supplied value (a message, a temp-file
   * path, a mainline number) that is passed through without the flag check, since
   * a message may legitimately begin with `-`.
   */
  opaqueValueFlags?: ReadonlySet<string>;
  prefixes?: readonly string[];
}

function policy(
  exact: readonly string[],
  prefixes?: readonly string[],
  opaqueValueFlags?: readonly string[],
): SubcommandFlagPolicy {
  return {
    exact: new Set(exact),
    ...(prefixes !== undefined ? { prefixes } : {}),
    ...(opaqueValueFlags !== undefined ? { opaqueValueFlags: new Set(opaqueValueFlags) } : {}),
  };
}

/**
 * Per-subcommand flag allow-list. Every `-`-prefixed argv token before
 * `--end-of-options` or `--` must match its subcommand's policy.
 * Forbidden flags (`--upload-pack`, `--receive-pack`, `--exec`, `--config`,
 * `-c`, `--output`, `--server-option`, and `-u` on `clone`) are absent from all.
 */
export const SUBCOMMAND_ALLOWED_FLAGS: Readonly<Record<string, SubcommandFlagPolicy>> = {
  add: policy(['-u', '--update', '-f', '--force', '-A', '--all', '--']),
  apply: policy(['--cached', '--check', '--numstat', '--recount', '--unidiff-zero', '--']),
  blame: policy(['--porcelain', '-w', '-L', '--']),
  branch: policy(
    [
      '--force',
      '-f',
      '--delete',
      '-d',
      '-D',
      '--move',
      '-m',
      '-M',
      '--track',
      '--unset-upstream',
      '--show-current',
      '--end-of-options',
      '--',
    ],
    ['--set-upstream-to='],
  ),
  'cat-file': policy(['-t', '-p', '-s', '-e', '--end-of-options', '--']),
  'cherry-pick': policy(
    [
      '-m',
      '--mainline',
      '-n',
      '--no-commit',
      '-s',
      '-X',
      '--signoff',
      '--continue',
      '--abort',
      '--skip',
      '-S',
      '--gpg-sign',
      '--no-gpg-sign',
      '--end-of-options',
      '--',
    ],
    ['--strategy=', '--strategy-option='],
    ['-m'],
  ),
  clean: policy(['-n', '--dry-run', '-f', '--force', '-d', '-x', '-X', '--']),
  clone: policy(
    [
      '--branch',
      '-b',
      '--single-branch',
      '--no-single-branch',
      '--bare',
      '--mirror',
      '--end-of-options',
      '--',
    ],
    ['--depth='],
  ),
  commit: policy(
    [
      '-F',
      '--amend',
      '--no-edit',
      '--allow-empty',
      '--signoff',
      '-s',
      '--no-verify',
      '--cleanup=whitespace',
      '-S',
      '--gpg-sign',
      '--no-gpg-sign',
      '--only',
      '--',
    ],
    ['--file=', '--message=', '--fixup=', '--squash=', '--author=', '--gpg-sign='],
    ['-F'],
  ),
  'commit-tree': policy(['-p', '-m', '-F', '--'], undefined, ['-m', '-F']),
  config: policy([
    '-z',
    '--get-regexp',
    '--get',
    '--type=bool',
    '--bool',
    '--local',
    '--list',
    '--null',
    '--file=.gitmodules',
    '--',
  ]),
  diff: policy(
    [
      ...DIFF_SAFE_FLAGS,
      '--numstat',
      '--name-status',
      '--name-only',
      '-z',
      '-M',
      '--staged',
      '--cached',
      '--no-index',
      '-w',
      '--ignore-all-space',
      '--merge-base',
      '--end-of-options',
      '--',
    ],
    ['-U', '--unified='],
  ),
  fetch: policy(
    [
      '--all',
      '--prune',
      '--no-prune',
      '--no-prune-tags',
      '--tags',
      '--no-tags',
      '--unshallow',
      '--quiet',
      '--end-of-options',
      '--',
    ],
    ['--depth='],
  ),
  'for-each-ref': policy(
    ['--end-of-options', '--'],
    [
      '--format=',
      '--sort=',
      '--merged=',
      '--no-merged=',
      '--contains=',
      '--points-at=',
      '--count=',
    ],
  ),
  'hash-object': policy(['--stdin']),
  init: policy(['-b', '--bare', '--quiet', '--'], ['--initial-branch=']),
  log: policy(
    [
      ...DIFF_SAFE_FLAGS,
      '-z',
      '--numstat',
      '-p',
      '--patch',
      '-n',
      '--follow',
      '--extended-regexp',
      '-E',
      '--regexp-ignore-case',
      '--no-merges',
      '--first-parent',
      '--show-signature',
      '--decorate=short',
      '--end-of-options',
      '--',
    ],
    [
      '--format=',
      '--max-count=',
      '--skip=',
      '--author=',
      '--grep=',
      '-S',
      '-G',
      '--since=',
      '--until=',
    ],
  ),
  'ls-files': policy([
    '-o',
    '--others',
    '-k',
    '-z',
    '--ignored',
    '--exclude-standard',
    '--unmerged',
    '--stage',
    '--cached',
    '--error-unmatch',
    '--',
  ]),
  'ls-tree': policy(['-z', '-r', '--full-tree', '--end-of-options', '--']),
  merge: policy(
    [
      '--ff',
      '--ff-only',
      '--no-ff',
      '--squash',
      '-F',
      '-s',
      '-X',
      '--continue',
      '--abort',
      '--no-edit',
      '-S',
      '--gpg-sign',
      '--no-gpg-sign',
      '--end-of-options',
      '--',
    ],
    ['--file=', '--message=', '--strategy=', '--strategy-option='],
    ['-F'],
  ),
  'merge-base': policy(['--is-ancestor', '--end-of-options', '--']),
  'merge-tree': policy(['--write-tree', '--name-only', '-z', '--end-of-options', '--']),
  pull: policy([
    '--ff-only',
    '--rebase',
    '--no-rebase',
    '--no-ff',
    '--ff',
    '-S',
    '--gpg-sign',
    '--no-gpg-sign',
    '--no-edit',
    '--end-of-options',
    '--',
  ]),
  push: policy(
    [
      '--porcelain',
      '--force-with-lease',
      '--force',
      '--set-upstream',
      '-u',
      '--follow-tags',
      '--tags',
      '--dry-run',
      '--delete',
      '--end-of-options',
      '--',
    ],
    ['--recurse-submodules='],
  ),
  rebase: policy([
    '-i',
    '--interactive',
    '--onto',
    '--autosquash',
    '--no-autosquash',
    '--rebase-merges',
    '--continue',
    '--abort',
    '--skip',
    '-S',
    '--gpg-sign',
    '--no-gpg-sign',
    '--end-of-options',
    '--',
  ]),
  reflog: policy(
    ['-z', '-n', '--date=iso-strict', '--end-of-options', '--'],
    ['--format=', '--max-count=', '--skip='],
  ),
  remote: policy(['--push', '--end-of-options', '--']),
  reset: policy([
    '--soft',
    '--mixed',
    '--hard',
    '--merge',
    '--keep',
    '-q',
    '--quiet',
    '--end-of-options',
    '--',
  ]),
  restore: policy(['--staged', '--worktree', '--'], ['--source=']),
  'rev-list': policy(
    [
      '--walk-reflogs',
      '--count',
      '--reverse',
      '--topo-order',
      '--no-merges',
      '--cherry-pick',
      '--right-only',
      '--left-right',
      '--ancestry-path',
      '-n',
      '--end-of-options',
      '--',
    ],
    ['--max-count='],
  ),
  'rev-parse': policy(
    [
      '--show-toplevel',
      '--git-dir',
      '--git-common-dir',
      '--git-path',
      '--is-bare-repository',
      '--is-inside-work-tree',
      '--verify',
      '--quiet',
      '-q',
      '--abbrev-ref',
      '--abbrev-ref=strict',
      '--is-shallow-repository',
      '--symbolic-full-name',
      '--short',
      '--end-of-options',
      '--',
    ],
    ['--since=', '--until='],
  ),
  revert: policy(
    [
      '-m',
      '--mainline',
      '-n',
      '--no-commit',
      '-s',
      '-X',
      '--no-edit',
      '--continue',
      '--abort',
      '--skip',
      '-S',
      '--gpg-sign',
      '--no-gpg-sign',
      '--end-of-options',
      '--',
    ],
    ['--strategy=', '--strategy-option='],
    ['-m'],
  ),
  rm: policy(['--cached', '-r', '-f', '--force', '--quiet', '--']),
  show: policy(
    [
      ...DIFF_SAFE_FLAGS,
      '--numstat',
      '--name-status',
      '-z',
      '-M',
      // Together, a merge's or stash's diff against its first parent (git < 2.31 needs both).
      '-m',
      '--first-parent',
      '-p',
      '--patch',
      '--no-patch',
      '-s',
      '--date=raw',
      '--show-signature',
      '--end-of-options',
      '--',
    ],
    ['--format='],
  ),
  stash: policy(
    ['-m', '--include-untracked', '-u', '--keep-index', '--index', '-z', '--'],
    ['--message=', '--format='],
    ['-m'],
  ),
  status: policy([
    '--porcelain=v2',
    '--branch',
    '-z',
    '--untracked-files=no',
    '--untracked-files=normal',
    '--untracked-files=all',
    '-u',
    '-uno',
    '-unormal',
    '-uall',
    '--ignored',
  ]),
  // No `--recursive`, `--remote`, or `--init`: each level is checked before git fetches it.
  submodule: policy(['--quiet', '--checkout', '-f', '--'], ['--depth=']),
  switch: policy([
    '--create',
    '--detach',
    '--track',
    '--no-track',
    '--guess',
    '--no-guess',
    '--end-of-options',
    '--',
  ]),
  'symbolic-ref': policy(['--short', '--quiet', '-q', '--']),
  tag: policy(
    [
      '-a',
      '--annotate',
      '-s',
      '--sign',
      '--no-sign',
      '-f',
      '--force',
      '-d',
      '--delete',
      '-F',
      '-m',
      '--cleanup=whitespace',
      '-v',
      '--verify',
      '--end-of-options',
      '--',
    ],
    ['--file=', '--message='],
    ['-F', '-m'],
  ),
  'update-ref': policy(['--stdin', '-d', '--no-deref', '--']),
  'verify-commit': policy(['--raw', '--end-of-options', '--']),
  'verify-tag': policy(['--raw', '--end-of-options', '--']),
  worktree: policy([
    '--porcelain',
    '-z',
    '-b',
    '--detach',
    '--lock',
    '--force',
    '-f',
    '--dry-run',
    '-n',
    '--',
  ]),
  'write-tree': policy(['--missing-ok']),
};

/** Global flags allowed only in the very first argv slot (e.g., `git --version`). */
const ALLOWED_TOP_LEVEL_FLAGS: ReadonlySet<string> = new Set(['--version']);

/** Flags forbidden across every subcommand regardless of context. */
const FORBIDDEN_FLAG_PREFIXES = [
  '--upload-pack',
  '--receive-pack',
  '--exec',
  '--config',
  '--output',
  '--server-option',
  '--git-dir',
  '--work-tree',
  '--namespace',
] as const;

/**
 * Validates every `-`-prefixed argv token against the per-subcommand flag
 * allow-list. Stops inspecting once `--end-of-options` or `--` is reached.
 *
 * @throws {McpError} `ValidationError` (`reason: 'disallowed_git_flag'`) when rejected.
 */
export function validateGitArgs(args: readonly string[]): void {
  const first = args[0];
  if (!first) {
    throw validationError('Git invocation requires a subcommand.', {
      reason: 'disallowed_git_flag',
    });
  }

  if (first.startsWith('-')) {
    if (ALLOWED_TOP_LEVEL_FLAGS.has(first) && args.length === 1) {
      return;
    }
    throw validationError(`Disallowed top-level git flag "${first}".`, {
      reason: 'disallowed_git_flag',
      flag: first,
    });
  }

  const subcommand = first;
  const subPolicy = Object.hasOwn(SUBCOMMAND_ALLOWED_FLAGS, subcommand)
    ? SUBCOMMAND_ALLOWED_FLAGS[subcommand]
    : undefined;
  if (!subPolicy) {
    throw validationError(`Disallowed git subcommand "${subcommand}".`, {
      reason: 'disallowed_git_flag',
      subcommand,
    });
  }

  for (let i = 1; i < args.length; i += 1) {
    const token = args[i];
    if (token === undefined || !token.startsWith('-')) continue;

    if (token === '--end-of-options' || token === '--') {
      if (!subPolicy.exact.has(token)) {
        throw validationError(`Delimiter "${token}" is not permitted for "git ${subcommand}".`, {
          reason: 'disallowed_git_flag',
          subcommand,
          flag: token,
        });
      }
      // Everything after `--end-of-options` or `--` is positional data, not flags.
      return;
    }

    const isRevParseGitDirQuery = subcommand === 'rev-parse' && token === '--git-dir';
    if (
      !isRevParseGitDirQuery &&
      (token === '-c' ||
        FORBIDDEN_FLAG_PREFIXES.some((p) => token === p || token.startsWith(`${p}=`)))
    ) {
      throw validationError(`Forbidden git flag "${token}" on "git ${subcommand}".`, {
        reason: 'disallowed_git_flag',
        subcommand,
        flag: token,
      });
    }

    if (!subPolicy.exact.has(token) && !subPolicy.prefixes?.some((p) => token.startsWith(p))) {
      throw validationError(`Disallowed git flag "${token}" on "git ${subcommand}".`, {
        reason: 'disallowed_git_flag',
        subcommand,
        flag: token,
      });
    }

    if (subPolicy.opaqueValueFlags?.has(token)) i += 1;
  }
}

/**
 * Ensures diff/patch subcommands (`diff`, `log`, `show`) always include every
 * `DIFF_SAFE_FLAGS` entry before any delimiter.
 */
function ensureDiffSafetyFlags(args: readonly string[]): string[] {
  const subcommand = args[0];
  if (!subcommand || !DIFF_SAFE_SUBCOMMANDS.has(subcommand)) {
    return [...args];
  }

  const delimiterIdx = args.findIndex((a) => a === '--end-of-options' || a === '--');
  const flagSlice = delimiterIdx === -1 ? args.slice(1) : args.slice(1, delimiterIdx);
  const present = new Set(flagSlice);
  const missing = DIFF_SAFE_FLAGS.filter((flag) => !present.has(flag));

  if (missing.length === 0) {
    return [...args];
  }

  return [subcommand, ...missing, ...args.slice(1)];
}

/**
 * Redacts embedded credentials from URLs and scp-style remotes in any string
 * (outputs, logs, errors). Replaces `scheme://user:pass@host` (including
 * passwords containing `@`, `/`, `?`, or `#`) with `scheme://REDACTED@host`,
 * while leaving `@` in URL paths (such as `https://example.com/@scope/pkg`)
 * intact.
 */
export function redactCredentials(text: string): string {
  if (!text.includes('@')) {
    return text;
  }

  const urlRedacted = text.replace(
    /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^\s'"`<>]+)/g,
    (fullMatch, scheme: string, rest: string) => {
      if (!rest.includes('@')) return fullMatch;

      // Determine where the standard authority portion ends.
      let firstDelim = rest.length;
      for (const ch of ['/', '?', '#']) {
        const idx = rest.indexOf(ch);
        if (idx !== -1 && idx < firstDelim) {
          firstDelim = idx;
        }
      }

      const authorityPart = rest.slice(0, firstDelim);
      const authAtIdx = authorityPart.lastIndexOf('@');
      const hasColon = authorityPart.includes(':');
      const isPlainHostWithPort =
        /^[a-zA-Z0-9.-]+:\d+$/.test(authorityPart) ||
        /^\[[0-9a-fA-F:]+\](?::\d+)?$/.test(authorityPart);

      // When `user:pass` credentials are present and the password may itself contain
      // `@` plus unencoded `/`, `?`, or `#` (e.g., `alice:p@ss/w?o#rd@github.com/org/repo`),
      // check whether the post-`@` slice inside `authorityPart` is already a real host
      // (dotted domain, `localhost`, IPv6, or `host:port`, as in `alice:s@github.com/@scope`).
      // If not, scan from the rightmost `@` in `rest` for the real host boundary.
      if (authAtIdx !== -1) {
        const postAuthHost = authorityPart.slice(authAtIdx + 1);
        const looksLikeCompleteHost =
          postAuthHost.includes('.') ||
          postAuthHost === 'localhost' ||
          postAuthHost.includes(':') ||
          postAuthHost.startsWith('[');
        const remainderHasAt = rest.slice(firstDelim).includes('@');

        if (!hasColon || isPlainHostWithPort || looksLikeCompleteHost || !remainderHasAt) {
          return `${scheme}REDACTED@${rest.slice(authAtIdx + 1)}`;
        }
      }

      // Handle unencoded `/`, `?`, or `#` (with or without `@`) inside passwords.
      if (hasColon && !isPlainHostWithPort) {
        for (let pos = rest.lastIndexOf('@'); pos > 0; pos = rest.lastIndexOf('@', pos - 1)) {
          const afterAt = rest.slice(pos + 1);
          if (/^(?:[a-zA-Z0-9._-]+(?::\d+)?|\[[0-9a-fA-F:]+\](?::\d+)?)(?:[/?#]|$)/.test(afterAt)) {
            return `${scheme}REDACTED@${afterAt}`;
          }
        }
        if (authAtIdx !== -1) {
          return `${scheme}REDACTED@${rest.slice(authAtIdx + 1)}`;
        }
      }

      return fullMatch;
    },
  );

  // Also redact scp-style `user:pass@host:path` (leaving `git@host:path` untouched).
  return urlRedacted.replace(
    /(^|[\s'"`(<])([a-zA-Z0-9._-]+):([^@\s/:]+)@([a-zA-Z0-9.-]+:)/g,
    '$1REDACTED@$4',
  );
}

/** Parses `git --version` output and checks the git >= 2.24.0 floor. */
function parseGitVersion(raw: string): GitVersionInfo {
  const trimmed = raw.trim();
  const match = /git version\s+(\d+)\.(\d+)(?:\.(\d+))?/i.exec(trimmed);
  if (!match?.[1] || !match[2]) {
    throw configurationError(`Unable to parse git version from "${trimmed}".`, {
      raw: trimmed,
    });
  }

  const major = Number.parseInt(match[1], 10);
  const minor = Number.parseInt(match[2], 10);
  const patch = match[3] !== undefined ? Number.parseInt(match[3], 10) : 0;

  if (major < MIN_GIT_MAJOR || (major === MIN_GIT_MAJOR && minor < MIN_GIT_MINOR)) {
    throw configurationError(
      `git ${major}.${minor}.${patch} is unsupported; git >= ${MIN_GIT_MAJOR}.${MIN_GIT_MINOR}.0 is required (for --end-of-options argument safety). Upgrade git and restart the server.`,
      { raw: trimmed, major, minor, patch, minimum: `${MIN_GIT_MAJOR}.${MIN_GIT_MINOR}.0` },
    );
  }

  return {
    raw: trimmed,
    major,
    minor,
    patch,
    hasWorktreeNullSep:
      major > MIN_GIT_MAJOR || (major === MIN_GIT_MAJOR && minor >= WORKTREE_NULL_SEP_MINOR),
    hasMergeTreeWriteTree:
      major > MIN_GIT_MAJOR || (major === MIN_GIT_MAJOR && minor >= MERGE_TREE_WRITE_TREE_MINOR),
  };
}

/** Extracts indented file paths from git's local-changes-overwritten stderr block. */
function extractLocalConflictPaths(stderr: string): string[] {
  const paths: string[] = [];
  const lines = stderr.split(/\r?\n/);
  let capturing = false;

  for (const line of lines) {
    if (
      line.includes('would be overwritten by') ||
      line.includes('untracked working tree files would be overwritten')
    ) {
      capturing = true;
      continue;
    }
    if (!capturing) continue;
    if (line.startsWith('\t')) {
      const candidate = line.trim();
      if (candidate.length > 0) paths.push(candidate);
    } else if (
      line.startsWith('Please ') ||
      line.startsWith('Aborting') ||
      line.startsWith('error:')
    ) {
      capturing = false;
    }
  }

  return paths;
}

/**
 * Returns the held lock file when stderr reports cross-process lock contention.
 * git's lockfile API prints `Unable to create '<path>.lock': File exists.` for an
 * index, ref, or packed-refs lock another process holds, and a config write
 * (`git remote add`, `set-url`) prints `could not lock config file <path>: File
 * exists` with the path relative to the repository root. Other `cannot lock ref`
 * failures (a name blocked by an existing ref, a ref that moved) are not contention.
 */
function heldLockFile(stderr: string): string | undefined {
  const lockFile = /Unable to create '(.+\.lock)': File exists/i.exec(stderr)?.[1];
  if (lockFile !== undefined) return lockFile;
  const configFile = /could not lock config file (.+): File exists/i.exec(stderr)?.[1];
  return configFile !== undefined ? `${configFile}.lock` : undefined;
}

/** Context passed to `classifyGitStderr` for accurate domain error mapping. */
export interface ClassifyStderrContext {
  command?: string;
  exitCode?: number;
  /**
   * Reason and name a ref-creating command reports, as `data`, when its name is
   * taken (`already exists`) or blocked by an existing ref (`'refs/heads/a'
   * exists; cannot create 'refs/heads/a/b'`).
   */
  refExists?: { reason: 'branch_exists'; branch: string } | { reason: 'tag_exists'; tag: string };
}

/**
 * Classifies `LC_ALL=C` git stderr into a typed `McpError` carrying a stable
 * `data.reason`. Always redacts embedded credentials before constructing errors.
 */
export function classifyGitStderr(
  rawStderr: string,
  context: ClassifyStderrContext = {},
): McpError {
  const stderr = redactCredentials(rawStderr.trim());
  const lower = stderr.toLowerCase();
  const cmd = context.command ? `git ${context.command}` : 'git';

  const lockFile = heldLockFile(stderr);
  if (lockFile !== undefined) {
    return serviceUnavailable(
      `${cmd} failed because the repository lock is held by another git process.`,
      { reason: 'repository_locked', lockFile, retryable: true, stderr },
    );
  }

  if (
    context.refExists !== undefined &&
    (lower.includes('already exists') || lower.includes('exists; cannot create'))
  ) {
    return conflict(
      `${cmd} failed because the name already exists or an existing ref blocks it: ${stderr}`,
      { ...context.refExists, stderr },
    );
  }

  if (lower.includes('you have not concluded your')) {
    return conflict(`${cmd} cannot run while another operation is unfinished: ${stderr}`, {
      reason: 'operation_in_progress',
      stderr,
    });
  }

  // `reset --keep` and `stash push` both refuse on a branch with no commits yet.
  if (
    lower.includes('you do not have a valid head') ||
    lower.includes('you do not have the initial commit yet')
  ) {
    return validationError(
      `${cmd} needs a commit, and the current branch has none yet: ${stderr}`,
      {
        reason: 'no_commits',
        stderr,
      },
    );
  }

  /**
   * A failed hook prints only its own output; the one line git adds is this one,
   * when a pre-merge-commit or commit-msg hook stops `git merge` (merge state is
   * kept for a commit or abort). A remote hook's refusal arrives through
   * `push --porcelain`, not here. Ahead of the signing check, since the hook can
   * print a signing error of its own.
   */
  if (lower.includes('not committing merge')) {
    return validationError(`${cmd} rejected by hook: ${stderr}`, {
      reason: 'hook_rejected',
      hookOutput: stderr,
    });
  }

  // Signing failures
  if (
    lower.includes('gpg failed to sign') ||
    lower.includes('failed to sign the data') ||
    lower.includes('no secret key') ||
    lower.includes('secret key not available') ||
    lower.includes("couldn't load public key") ||
    (lower.includes('failed to write commit object') &&
      (lower.includes('gpg') ||
        lower.includes('ssh') ||
        lower.includes('sign') ||
        lower.includes('pinentry')))
  ) {
    return configurationError(`${cmd} failed to sign the object: ${stderr}`, {
      reason: 'signing_failed',
      stderr,
    });
  }

  // Remote authentication failures
  if (
    lower.includes('authentication failed') ||
    lower.includes('permission denied (publickey') ||
    lower.includes('could not read username') ||
    lower.includes('terminal prompts disabled') ||
    lower.includes('host key verification failed') ||
    lower.includes('invalid username or token') ||
    lower.includes('invalid username or password') ||
    lower.includes('returned error: 401') ||
    lower.includes('returned error: 403')
  ) {
    return configurationError(`${cmd} authentication failed: ${stderr}`, {
      reason: 'auth_failed',
      stderr,
    });
  }

  // Remote repository not found
  if (
    lower.includes('repository not found') ||
    lower.includes('does not appear to be a git repository') ||
    lower.includes('could not read from remote repository') ||
    lower.includes('returned error: 404')
  ) {
    return notFound(`${cmd} could not find the remote repository: ${stderr}`, {
      reason: 'repository_not_found',
      stderr,
    });
  }

  // Remote network / TLS unreachable
  if (
    lower.includes('could not resolve host') ||
    lower.includes('failed to connect') ||
    lower.includes('connection refused') ||
    lower.includes('connection timed out') ||
    lower.includes('network is unreachable') ||
    lower.includes('ssl certificate problem') ||
    lower.includes('unable to access')
  ) {
    return serviceUnavailable(`${cmd} could not reach the remote: ${stderr}`, {
      reason: 'remote_unreachable',
      retryable: true,
      stderr,
    });
  }

  // Local changes would be overwritten
  if (
    lower.includes('would be overwritten by') ||
    lower.includes('please commit your changes or stash them') ||
    lower.includes('you have unstaged changes') ||
    lower.includes('your index contains uncommitted changes') ||
    (lower.includes('entry ') && lower.includes('not uptodate'))
  ) {
    const paths = extractLocalConflictPaths(stderr);
    return conflict(`${cmd} blocked by local changes: ${stderr}`, {
      reason: 'local_changes_conflict',
      ...(paths.length > 0 ? { paths } : {}),
      stderr,
    });
  }

  // Push / fast-forward rejections
  if (lower.includes('stale info')) {
    return conflict(`${cmd} rejected because remote ref moved: ${stderr}`, {
      reason: 'lease_rejected',
      stderr,
    });
  }
  if (lower.includes('non-fast-forward') || lower.includes('fetch first')) {
    return conflict(`${cmd} rejected (non-fast-forward): ${stderr}`, {
      reason: 'non_fast_forward',
      stderr,
    });
  }
  // git dies on this line, so it is the last one; a path, pattern, or hook can echo the same words elsewhere.
  if (/(?:^|\n)fatal: refusing to merge unrelated histories$/.test(stderr)) {
    return validationError(`${cmd} found no commit the two histories share: ${stderr}`, {
      reason: 'unrelated_histories',
      stderr,
    });
  }
  if (lower.includes('not possible to fast-forward')) {
    return conflict(`${cmd} cannot fast-forward diverged histories: ${stderr}`, {
      reason: 'not_fast_forward',
      stderr,
    });
  }

  // Pathspec mismatch
  if (
    lower.includes('did not match any file(s) known to git') ||
    (lower.includes('pathspec') && lower.includes('did not match'))
  ) {
    return notFound(`${cmd} pathspec matched no files: ${stderr}`, {
      reason: 'pathspec_no_match',
      stderr,
    });
  }

  if (lower.includes('is outside repository')) {
    return validationError(`${cmd} was given a path outside the repository: ${stderr}`, {
      reason: 'outside_repository',
      stderr,
    });
  }

  // An uncompilable --grep (`command line, …`), --author (`header, …`), or -G regex.
  if (/^fatal: (?:command line|header), '/m.test(stderr) || lower.includes('invalid regex:')) {
    return validationError(`${cmd} was given an invalid regular expression: ${stderr}`, {
      reason: 'invalid_pattern',
      stderr,
    });
  }

  // Bare repository work-tree refusal (backstop for operations without assertWorkingTree)
  if (
    lower.includes('this operation must be run in a work tree') ||
    lower.includes('not allowed in a bare repository')
  ) {
    return validationError(
      `${cmd} requires a working tree and cannot run in a bare repository: ${stderr}`,
      {
        reason: 'bare_repository',
        stderr,
      },
    );
  }

  // Invalid branch, tag, remote, or refspec name (checked before ref_not_found)
  if (
    lower.includes('is not a valid branch name') ||
    lower.includes('is not a valid tag name') ||
    lower.includes('is not a valid remote name') ||
    lower.includes('invalid initial branch name') ||
    lower.includes('invalid refspec') ||
    lower.includes('--delete only accepts plain target ref names') ||
    lower.includes("refusing to set 'head' to invalid ref")
  ) {
    return validationError(`${cmd} received an invalid ref or remote name: ${stderr}`, {
      reason: 'invalid_ref_name',
      stderr,
    });
  }

  // A blob or tree where the command needs a commit: ref filters and `...` ranges, then cherry-pick and revert, then blame.
  if (
    /^error: object [0-9a-f]+ is a (?:blob|tree), not a commit$/m.test(stderr) ||
    /^error: .+: can't cherry-pick a (?:blob|tree)$/m.test(stderr) ||
    /^fatal: non commit /im.test(stderr)
  ) {
    return notFound(`${cmd} needs a commit, and the reference names a blob or tree: ${stderr}`, {
      reason: 'ref_not_found',
      stderr,
    });
  }

  // Unknown revision / ref not found
  if (
    lower.includes('unknown revision') ||
    lower.includes('not a valid object name') ||
    lower.includes('bad revision') ||
    lower.includes('ambiguous argument') ||
    lower.includes('not a valid ref') ||
    lower.includes("couldn't find remote ref") ||
    (lower.includes('src refspec') && lower.includes('does not match any'))
  ) {
    return notFound(`${cmd} reference not found: ${stderr}`, {
      reason: 'ref_not_found',
      stderr,
    });
  }

  // Remote missing
  if (lower.includes('no such remote')) {
    return notFound(`${cmd} remote not found: ${stderr}`, {
      reason: 'remote_not_found',
      stderr,
    });
  }

  return internalError(
    `${cmd} exited with code ${context.exitCode ?? 'unknown'}: ${stderr || 'no stderr output'}`,
    {
      ...(context.command !== undefined ? { command: context.command } : {}),
      ...(context.exitCode !== undefined ? { exitCode: context.exitCode } : {}),
      stderr,
    },
  );
}

/** Sleeps for `ms` milliseconds, aborting promptly when `signal` fires. */
function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(requestCancelled('Git operation cancelled by caller.'));
  }

  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(requestCancelled('Git operation cancelled by caller.'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Per-resolved-root write lock chains so writes to one working tree serialize in-process. */
const repoWriteLocks = new Map<string, Promise<void>>();

/**
 * Serializes concurrent in-process write operations targeting the same
 * repository working-tree root. Reads never acquire this lock.
 */
export async function withRepoWriteLock<T>(root: string, fn: () => Promise<T>): Promise<T> {
  const key = path.resolve(root);
  const previous = repoWriteLocks.get(key) ?? Promise.resolve();

  const { promise: currentDone, resolve: releaseCurrent } = Promise.withResolvers<void>();
  const tail = previous.then(() => currentDone);
  repoWriteLocks.set(key, tail);

  try {
    await previous;
    return await fn();
  } finally {
    releaseCurrent();
    if (repoWriteLocks.get(key) === tail) {
      repoWriteLocks.delete(key);
    }
  }
}

/**
 * Executes `git` subprocesses with strict flag validation, environment
 * hygiene, output buffering limits, cancellation/timeout process-group cleanup,
 * and cross-process lock contention retries.
 */
export class GitRunner {
  private versionInfo: GitVersionInfo | undefined;

  /** Returns the cached `GitVersionInfo` probed at startup. */
  getVersion(): GitVersionInfo {
    if (!this.versionInfo) {
      throw configurationError(
        'GitRunner version has not been probed yet; call initGitRunner() at startup.',
      );
    }
    return this.versionInfo;
  }

  /**
   * Probes `git --version`, enforces git >= 2.24.0, and caches feature flags.
   *
   * @throws {McpError} `ConfigurationError` if `git` is missing or below 2.24.0.
   */
  async probeGitVersion(): Promise<GitVersionInfo> {
    const result = await this.spawnOnce(['--version'], {
      isWrite: false,
      timeoutMs: 10_000,
    });
    const parsed = parseGitVersion(result.stdout);
    this.versionInfo = parsed;
    return parsed;
  }

  /**
   * Runs a validated `git` command. A write that meets a lock another git
   * process holds retries up to three times (~1s total), whatever
   * `allowNonZeroExit` permits, before throwing `repository_locked`.
   */
  async exec(
    args: readonly string[],
    options: GitRunOptions = {},
    ctx?: Context,
  ): Promise<GitRunResult> {
    const safeArgs = ensureDiffSafetyFlags(args);
    validateGitArgs(safeArgs);
    const subcommand = safeArgs[0] ?? 'git';
    /**
     * `safe.bareRepository=explicit` stops git discovering a bare repository on its
     * own, so a standalone bare root (or a repository's own `.git`) runs with
     * `--bare`, which names the working directory as the git directory explicitly.
     */
    const globalArgs =
      options.cwd !== undefined && (await isStandaloneGitDirectory(options.cwd)) ? ['--bare'] : [];

    for (let attempt = 0; ; attempt += 1) {
      const result =
        options.blockingHooks !== undefined
          ? await this.spawnTraced(safeArgs, options, options.blockingHooks, ctx, globalArgs)
          : await this.spawnOnce(safeArgs, options, ctx, globalArgs);
      if (result.exitCode === 0 || result.hookTrace !== undefined) return result;

      const heldLock = options.isWrite ? heldLockFile(result.stderr) : undefined;
      if (heldLock === undefined) {
        if (options.allowNonZeroExit?.includes(result.exitCode)) return result;
        throw classifyGitStderr(result.stderr, { command: subcommand, exitCode: result.exitCode });
      }

      const delayMs = LOCK_RETRY_DELAYS_MS[attempt];
      if (delayMs === undefined) {
        // A config lock is printed relative to the repository root git runs in.
        const lockFile = path.resolve(options.cwd ?? '.', heldLock);
        let lockAgeSeconds: number | undefined;
        try {
          const stat = await fs.stat(lockFile);
          lockAgeSeconds = Math.max(0, Math.round((Date.now() - stat.mtimeMs) / 1000));
        } catch {
          // Lock may have cleared between failure and stat.
        }
        throw serviceUnavailable(
          `git ${subcommand} could not acquire repository lock after ${attempt + 1} attempts.`,
          {
            reason: 'repository_locked',
            lockFile,
            ...(lockAgeSeconds !== undefined ? { lockAgeSeconds } : {}),
            retryable: true,
            stderr: redactCredentials(result.stderr.trim()),
          },
        );
      }

      ctx?.log.debug('Git lock contention detected; retrying', {
        subcommand,
        attempt: attempt + 1,
        delayMs,
      });
      await abortableSleep(delayMs, ctx?.signal);
    }
  }

  /** `spawnOnce` with git's trace on, adding `hookTrace` when one of `hooks` failed the command. */
  private async spawnTraced(
    args: readonly string[],
    options: GitRunOptions,
    hooks: readonly GitHookName[],
    ctx: Context | undefined,
    globalArgs: readonly string[],
  ): Promise<GitRunResult> {
    const traceFile = await createHookTraceFile();
    if (traceFile === undefined) return await this.spawnOnce(args, options, ctx, globalArgs);
    try {
      const env = { ...options.env, ...traceFile.env };
      const result = await this.spawnOnce(args, { ...options, env }, ctx, globalArgs);
      if (result.exitCode === 0) return result;
      const hookTrace = parseHookTrace(await traceFile.read(), hooks);
      return hookTrace.failed.length > 0 ? { ...result, hookTrace } : result;
    } finally {
      await traceFile.remove();
    }
  }

  /** Builds the sanitized environment overlay for a single git subprocess. */
  private buildEnv(options: GitRunOptions): NodeJS.ProcessEnv {
    const serverConfig = getServerConfig();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GCM_INTERACTIVE: 'never',
      GIT_PAGER: 'cat',
      PAGER: 'cat',
      GIT_EDITOR: 'true',
      GIT_ALLOW_PROTOCOL: 'https:http:ssh:git:file',
      LC_ALL: 'C',
    };

    if (!options.isWrite) {
      env.GIT_OPTIONAL_LOCKS = '0';
    }

    if (serverConfig.authorName !== undefined) env.GIT_AUTHOR_NAME = serverConfig.authorName;
    if (serverConfig.authorEmail !== undefined) env.GIT_AUTHOR_EMAIL = serverConfig.authorEmail;
    if (serverConfig.committerName !== undefined) {
      env.GIT_COMMITTER_NAME = serverConfig.committerName;
    }
    if (serverConfig.committerEmail !== undefined) {
      env.GIT_COMMITTER_EMAIL = serverConfig.committerEmail;
    }

    if (options.env) {
      for (const [key, value] of Object.entries(options.env)) {
        if (value === undefined) {
          delete env[key];
        } else {
          env[key] = value;
        }
      }
    }

    return env;
  }

  /**
   * Spawns a single `git` child process with timeout, abort, and buffer
   * enforcement. `globalArgs` go between the server's `-c` config and the
   * subcommand.
   */
  private spawnOnce(
    args: readonly string[],
    options: GitRunOptions,
    ctx?: Context,
    globalArgs: readonly string[] = [],
  ): Promise<GitRunResult> {
    const serverConfig = getServerConfig();
    const timeoutMs = options.timeoutMs ?? serverConfig.maxCommandTimeoutMs;
    const maxBufferBytes = serverConfig.maxBufferSizeBytes;
    const { stdoutLimitBytes } = options;
    const subcommand = args[0] ?? 'git';
    const isPosix = process.platform !== 'win32';
    // git keeps the last value of a key, so a call's own overrides follow the pins.
    const configArgs = toConfigArgs({
      ...PINNED_CONFIG,
      ...(options.isWrite ? {} : READ_CONFIG),
      ...COMMAND_CONFIG[subcommand],
      ...(SUBMODULE_RECURSE_UNPINNED.has(subcommand) ? {} : { 'submodule.recurse': 'false' }),
      ...options.configOverrides,
    });
    /**
     * `log.showSignature` writes verification text into stdout ahead of each record, which
     * the log, show, and reflog parsers would read as commit data. An explicit
     * `--show-signature` on the command line still overrides this.
     */
    if (subcommand === 'log' || subcommand === 'show' || subcommand === 'reflog') {
      configArgs.push('-c', 'log.showSignature=false');
    }
    /**
     * git never opens a bare repository it merely discovers: a bare layout committed
     * inside a working tree would otherwise apply its own config, which can name
     * programs to run. Last, so no override can relax it; git < 2.38 ignores it.
     */
    configArgs.push('-c', 'safe.bareRepository=explicit');

    if (ctx?.signal.aborted) {
      return Promise.reject(requestCancelled(`Git ${subcommand} cancelled before launch.`));
    }

    return new Promise<GitRunResult>((resolve, reject) => {
      const child = spawn('git', [...configArgs, ...globalArgs, ...args], {
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
        env: this.buildEnv(options),
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: isPosix,
      });

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let settled = false;
      let killEscalationTimer: NodeJS.Timeout | undefined;

      const signalProcessGroup = (sig: NodeJS.Signals): void => {
        const pid = child.pid;
        if (pid === undefined) return;
        try {
          if (isPosix) {
            process.kill(-pid, sig);
          } else {
            child.kill(sig);
          }
        } catch {
          // Process already exited.
        }
      };

      /** Marks the call settled and drops its timeout and abort listener; false if already settled. */
      const settle = (): boolean => {
        if (settled) return false;
        settled = true;
        clearTimeout(timeoutTimer);
        ctx?.signal.removeEventListener('abort', onAbort);
        return true;
      };

      /**
       * Settles the call through `finish` and stops the process group: SIGTERM
       * now, so git removes its lock files, then SIGKILL after the grace period
       * unless the child closes first (a hook or helper that ignores SIGTERM).
       */
      const stopWith = (finish: () => void): void => {
        if (!settle()) return;
        finish();
        signalProcessGroup('SIGTERM');
        killEscalationTimer = setTimeout(
          () => signalProcessGroup('SIGKILL'),
          options.isWrite ? WRITE_KILL_GRACE_MS : READ_KILL_GRACE_MS,
        );
        killEscalationTimer.unref();
      };
      const killWith = (err: Error): void => stopWith(() => reject(err));

      const timeoutTimer = setTimeout(() => {
        killWith(
          timeout(`git ${subcommand} timed out after ${timeoutMs}ms.`, { subcommand, timeoutMs }),
        );
      }, timeoutMs);
      timeoutTimer.unref();

      const onAbort = (): void => {
        killWith(requestCancelled(`Git ${subcommand} cancelled by caller.`));
      };
      ctx?.signal.addEventListener('abort', onAbort, { once: true });

      child.stdout?.on('data', (chunk: Buffer) => {
        if (settled) return;
        if (options.onStdoutChunk !== undefined) {
          try {
            if (options.onStdoutChunk(chunk) === true) {
              stopWith(() =>
                resolve({
                  exitCode: 0,
                  stdout: '',
                  stderr: Buffer.concat(stderrChunks).toString('utf8'),
                  stdoutTruncated: true,
                }),
              );
            }
          } catch (err) {
            killWith(err instanceof Error ? err : new Error(String(err)));
          }
          return;
        }
        stdoutBytes += chunk.byteLength;
        if (stdoutLimitBytes !== undefined && stdoutBytes > stdoutLimitBytes) {
          stdoutChunks.push(chunk);
          const prefix = Buffer.concat(stdoutChunks).subarray(0, stdoutLimitBytes);
          stopWith(() =>
            resolve({
              exitCode: 0,
              // Streaming decode holds back a multi-byte character the cut split.
              stdout: new TextDecoder('utf-8', { ignoreBOM: true }).decode(prefix, {
                stream: true,
              }),
              stderr: Buffer.concat(stderrChunks).toString('utf8'),
              stdoutTruncated: true,
            }),
          );
          return;
        }
        if (stdoutBytes > maxBufferBytes) {
          killWith(
            validationError(
              `git ${subcommand} output exceeded the ${serverConfig.maxBufferSizeMb} MB output buffer (${maxBufferBytes} bytes).`,
              {
                reason: 'output_limit_exceeded',
                subcommand,
                maxBufferBytes,
              },
            ),
          );
          return;
        }
        stdoutChunks.push(chunk);
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        if (settled) return;
        // Cap stderr capture at the same limit to protect memory on runaway hook output.
        if (stderrBytes < maxBufferBytes) {
          stderrBytes += chunk.byteLength;
          stderrChunks.push(chunk);
        }
      });

      child.on('error', (error: NodeJS.ErrnoException) => {
        if (!settle()) return;
        reject(
          error.code === 'ENOENT'
            ? configurationError(
                'git executable was not found in PATH. Install git >= 2.24.0 and ensure it is on PATH.',
                { executable: 'git' },
                { cause: error },
              )
            : internalError(`Failed to spawn git ${subcommand}: ${error.message}`, undefined, {
                cause: error,
              }),
        );
      });

      child.on('close', (code) => {
        clearTimeout(killEscalationTimer);
        if (!settle()) return;
        resolve({
          exitCode: code ?? 1,
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
        });
      });

      if (child.stdin) {
        child.stdin.on('error', () => {
          // Ignore EPIPE when git exits before consuming stdin.
        });
        if (options.stdin !== undefined) {
          child.stdin.end(options.stdin);
        } else {
          child.stdin.end();
        }
      }
    });
  }
}

// --- Init / accessor pattern ---

let runnerInstance: GitRunner | undefined;

/**
 * Initializes the singleton `GitRunner` and probes `git --version` (requiring
 * git >= 2.24.0). Call from `createApp({ setup })`.
 */
export async function initGitRunner(): Promise<GitRunner> {
  const runner = new GitRunner();
  await runner.probeGitVersion();
  runnerInstance = runner;
  return runner;
}

/**
 * Returns the initialized `GitRunner` singleton.
 *
 * @throws {McpError} `ConfigurationError` if `initGitRunner()` has not been called.
 */
export function getGitRunner(): GitRunner {
  if (!runnerInstance) {
    throw configurationError('GitRunner not initialized — call initGitRunner() in setup().');
  }
  return runnerInstance;
}

/** Clears the cached `GitRunner` singleton and lock map. Intended for tests. */
export function resetGitRunner(): void {
  runnerInstance = undefined;
  repoWriteLocks.clear();
}
