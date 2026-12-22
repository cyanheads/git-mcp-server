/**
 * @fileoverview Centralized commit and tag signing orchestration for
 * `git-mcp-server`: flag selection per `GIT_SIGN_COMMITS`, GPG/SSH failure
 * detection, abort-and-retry unsigned fallback on `start`, and signature
 * read-back directly from git objects.
 * @module services/git/signing
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { configurationError, McpError } from '@cyanheads/mcp-ts-core/errors';
import { getServerConfig } from '@/config/server-config.js';
import { type GitRunner, redactCredentials } from './git-runner.js';
import type { GitRunResult } from './types.js';

/** Signing behavior selected from `GIT_SIGN_COMMITS`. */
type SigningMode = 'config' | 'force-with-fallback' | 'disabled';

/** Flag set for a commit-creating or tag-creating git command. */
interface ResolvedSigningFlags {
  flags: readonly string[];
  mode: SigningMode;
  unsignedFlags: readonly string[];
}

/** Commits read back per `git show` invocation, keeping argv well under Windows' limit. */
const SIGNATURE_READBACK_CHUNK_SIZE = 100;

/**
 * Splits `git show --format=raw` output into commit records. Message lines are
 * indented, so `commit <hash>` at column 0 only ever starts a record.
 */
const RAW_COMMIT_RECORD_RE = /^commit [0-9a-f]+$/m;

/** A `gpgsig` or `gpgsig-sha256` header line; signature continuation lines start with a space. */
const SIGNATURE_HEADER_RE = /^gpgsig(?:-sha256)? /m;

/**
 * Selects signing flags according to `GIT_SIGN_COMMITS`:
 * - unset: pass no flags — git config (`commit.gpgSign`, `tag.gpgSign`,
 *   `tag.forceSignAnnotated`) decides
 * - `true`: force signing (`--gpg-sign` / `-s`) with unsigned fallback on failure
 * - `false`: disable signing (`--no-gpg-sign` / `--no-sign`)
 */
function resolveSigningMode(kind: 'commit' | 'tag'): ResolvedSigningFlags {
  const signCommits = getServerConfig().signCommits;
  const unsignedFlags = kind === 'commit' ? (['--no-gpg-sign'] as const) : (['--no-sign'] as const);

  if (signCommits === true) {
    return {
      mode: 'force-with-fallback',
      flags: kind === 'commit' ? (['--gpg-sign'] as const) : (['-s'] as const),
      unsignedFlags,
    };
  }

  if (signCommits === false) {
    return {
      mode: 'disabled',
      flags: unsignedFlags,
      unsignedFlags,
    };
  }

  return {
    mode: 'config',
    flags: [],
    unsignedFlags,
  };
}

/**
 * Detects GPG or SSH signing failure signatures in `LC_ALL=C` git stderr.
 */
export function isSigningFailureStderr(stderr: string): boolean {
  const lower = stderr.toLowerCase();

  if (
    lower.includes('gpg failed to sign') ||
    lower.includes('failed to sign the data') ||
    lower.includes('no secret key') ||
    lower.includes('secret key not available') ||
    lower.includes('signing failed') ||
    lower.includes("couldn't load public key") ||
    lower.includes('sign_and_send_pubkey') ||
    lower.includes('gpg.ssh.defaultkeycommand') ||
    lower.includes('error: failed to sign') ||
    // git adds this line to whatever the signing program printed.
    lower.includes('unable to sign the tag')
  ) {
    return true;
  }

  if (
    lower.includes('failed to write commit object') &&
    (lower.includes('gpg') ||
      lower.includes('ssh') ||
      lower.includes('sign') ||
      lower.includes('pinentry') ||
      lower.includes('passphrase') ||
      lower.includes('load key'))
  ) {
    return true;
  }

  return false;
}

/** Whether a failed step failed to sign. One a hook failed did not, whatever the hook printed. */
export function isSigningFailure(res: GitRunResult): boolean {
  return res.exitCode !== 0 && res.hookTrace === undefined && isSigningFailureStderr(res.stderr);
}

/**
 * Builds the `signing_failed` error a commit- or tag-creating step throws from
 * inside a `runWithSigningFallback` `run` callback, which recognizes it by
 * reason and either retries unsigned or throws its own `signing_failed`.
 * `command` names the failing invocation (`merge`, `rebase --continue`).
 */
export function signingFailedError(command: string, rawStderr: string): McpError {
  const stderr = redactCredentials(rawStderr.trim());
  return configurationError(`git ${command} failed to sign: ${stderr}`, {
    reason: 'signing_failed',
    stderr,
  });
}

/** Checks whether an error thrown during a git operation is a signing failure. */
function isSigningError(error: unknown): { matched: boolean; stderr: string } {
  if (error instanceof McpError) {
    // Its message carries the hook's output, which can print a signing error of its own.
    if (error.data?.reason === 'hook_rejected') return { matched: false, stderr: '' };
    const stderr = typeof error.data?.stderr === 'string' ? error.data.stderr : error.message;
    if (error.data?.reason === 'signing_failed' || isSigningFailureStderr(stderr)) {
      return { matched: true, stderr };
    }
  }
  if (error instanceof Error && isSigningFailureStderr(error.message)) {
    return { matched: true, stderr: error.message };
  }
  return { matched: false, stderr: '' };
}

/**
 * Reads back whether a commit object actually carries a `gpgsig` or
 * `gpgsig-sha256` signature header.
 */
export function readCommitSigned(
  repoRoot: string,
  sha: string,
  runner: GitRunner,
  ctx?: Context,
): Promise<boolean> {
  return readCommitsAllSigned(repoRoot, [sha], runner, ctx);
}

/**
 * Returns true only when every commit in `shas` carries a signature header
 * (false for an empty list). Reads the raw commit headers with one
 * `git show -s --format=raw` per 100 commits.
 */
export async function readCommitsAllSigned(
  repoRoot: string,
  shas: readonly string[],
  runner: GitRunner,
  ctx?: Context,
): Promise<boolean> {
  if (shas.length === 0) return false;
  for (let i = 0; i < shas.length; i += SIGNATURE_READBACK_CHUNK_SIZE) {
    const result = await runner.exec(
      [
        'show',
        '-s',
        '--format=raw',
        '--color=never',
        '--end-of-options',
        ...shas.slice(i, i + SIGNATURE_READBACK_CHUNK_SIZE),
      ],
      { cwd: repoRoot, isWrite: false },
      ctx,
    );
    const records = result.stdout.split(RAW_COMMIT_RECORD_RE).slice(1);
    const allSigned = records.every((record) => {
      // Commit headers precede the first blank line.
      const blankIdx = record.indexOf('\n\n');
      return SIGNATURE_HEADER_RE.test(blankIdx === -1 ? record : record.slice(0, blankIdx));
    });
    if (records.length === 0 || !allSigned) return false;
  }
  return true;
}

/**
 * Reads back whether a tag object carries a cryptographic signature block
 * (`git cat-file -t <tag>` + `git cat-file tag <tag>`). Lightweight tags always
 * return `false`.
 */
export async function readTagSigned(
  repoRoot: string,
  tagName: string,
  runner: GitRunner,
  ctx?: Context,
): Promise<boolean> {
  const typeRes = await runner.exec(
    ['cat-file', '-t', '--end-of-options', tagName],
    { cwd: repoRoot, isWrite: false },
    ctx,
  );
  if (typeRes.stdout.trim() !== 'tag') {
    return false;
  }

  const tagRes = await runner.exec(
    ['cat-file', 'tag', '--end-of-options', tagName],
    { cwd: repoRoot, isWrite: false },
    ctx,
  );
  return (
    tagRes.stdout.includes('-----BEGIN PGP SIGNATURE-----') ||
    tagRes.stdout.includes('-----BEGIN SSH SIGNATURE-----') ||
    tagRes.stdout.includes('-----BEGIN SIGNED MESSAGE-----')
  );
}

/**
 * Returns true when creating a tag will sign it (`GIT_SIGN_COMMITS=true`, or
 * unset with `git config --type=bool tag.gpgSign` enabled), meaning git needs
 * an explicit `--message` because signed tags must be annotated.
 */
export async function checkTagNeedsMessageForSigning(
  repoRoot: string,
  runner: GitRunner,
  ctx?: Context,
): Promise<boolean> {
  const signCommits = getServerConfig().signCommits;
  if (signCommits === true) return true;
  if (signCommits === false) return false;

  const res = await runner.exec(
    ['config', '--type=bool', '--get', 'tag.gpgSign'],
    { cwd: repoRoot, isWrite: false, allowNonZeroExit: [1] },
    ctx,
  );
  return res.exitCode === 0 && res.stdout.trim().toLowerCase() === 'true';
}

/** Options for `runWithSigningFallback`. */
export interface SigningFallbackOptions<T> {
  abortPartial?: () => Promise<void>;
  /** Allow the `GIT_SIGN_COMMITS=true` unsigned retry on `continue` (a plain `git commit`, not a sequencer step). */
  allowContinueUnsignedRetry?: boolean;
  ctx?: Context;
  kind: 'commit' | 'tag';
  phase: 'start' | 'continue';
  run: (signingFlags: readonly string[]) => Promise<T>;
}

/** Result returned by `runWithSigningFallback`. */
export interface SigningFallbackResult<T> {
  result: T;
  signingWarning?: string;
}

/**
 * Runs a commit- or tag-creating operation with the configured signing policy:
 * - On `phase: 'start'`: on signing failure, aborts partial state via
 *   `abortPartial` (if provided). When `GIT_SIGN_COMMITS=true`, retries
 *   unsigned and returns `signingWarning`; otherwise throws `signing_failed`.
 * - On `phase: 'continue'`: never aborts conflict resolutions; throws
 *   `signing_failed` directly unless `GIT_SIGN_COMMITS=true` retries on a
 *   non-sequencer commit (e.g., `git_merge` continue calling `git commit`).
 */
export async function runWithSigningFallback<T>(
  options: SigningFallbackOptions<T>,
): Promise<SigningFallbackResult<T>> {
  const { mode, flags, unsignedFlags } = resolveSigningMode(options.kind);

  try {
    const result = await options.run(flags);
    return { result };
  } catch (error) {
    const check = isSigningError(error);
    if (!check.matched) {
      throw error;
    }

    const isStart = options.phase === 'start';
    // Only `start` may abort: a `continue` would throw away conflict resolutions.
    if (isStart) {
      await options.abortPartial?.();
    }

    if (mode === 'force-with-fallback' && (isStart || options.allowContinueUnsignedRetry)) {
      options.ctx?.log.warning('Signing failed; retrying unsigned because GIT_SIGN_COMMITS=true', {
        kind: options.kind,
        phase: options.phase,
      });
      const result = await options.run(unsignedFlags);
      return {
        result,
        signingWarning:
          'Signing failed; completed unsigned because GIT_SIGN_COMMITS=true allows unsigned fallback.',
      };
    }

    const sanitizedStderr = redactCredentials(check.stderr);
    throw configurationError(
      isStart
        ? `Signing failed: ${sanitizedStderr}`
        : `Signing failed while continuing operation; conflict resolutions were left intact: ${sanitizedStderr}`,
      { reason: 'signing_failed', stderr: sanitizedStderr },
      { cause: error },
    );
  }
}
