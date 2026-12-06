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

/** Signing behavior selected from `GIT_SIGN_COMMITS`. */
export type SigningMode = 'config' | 'force-with-fallback' | 'disabled';

/** Flag set for a commit-creating or tag-creating git command. */
export interface ResolvedSigningFlags {
  flags: readonly string[];
  mode: SigningMode;
  unsignedFlags: readonly string[];
}

/**
 * Selects signing flags according to `GIT_SIGN_COMMITS`:
 * - unset: pass no flags — git config (`commit.gpgSign`, `tag.gpgSign`) decides
 * - `true`: force signing (`--gpg-sign` / `-s`) with unsigned fallback on failure
 * - `false`: disable signing (`--no-gpg-sign` / `--no-sign`)
 */
export function resolveSigningMode(kind: 'commit' | 'tag'): ResolvedSigningFlags {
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
    lower.includes('error: failed to sign')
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

/** Checks whether an error thrown during a git operation is a signing failure. */
function isSigningError(error: unknown): { matched: boolean; stderr: string } {
  if (error instanceof McpError) {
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
 * `gpgsig-sha256` signature header (`git cat-file commit <sha>`).
 */
export async function readCommitSigned(
  repoRoot: string,
  sha: string,
  runner: GitRunner,
  ctx?: Context,
): Promise<boolean> {
  const result = await runner.exec(
    ['cat-file', 'commit', '--end-of-options', sha],
    { cwd: repoRoot, isWrite: false },
    ctx,
  );

  // Commit headers precede the first blank line.
  const blankIdx = result.stdout.indexOf('\n\n');
  const headerBlock = blankIdx === -1 ? result.stdout : result.stdout.slice(0, blankIdx);
  return /^(?:gpgsig|gpgsig-sha256)\s/m.test(headerBlock);
}

/**
 * Returns true only when every commit in `shas` is signed (returns false for an
 * empty list).
 */
export async function readCommitsAllSigned(
  repoRoot: string,
  shas: readonly string[],
  runner: GitRunner,
  ctx?: Context,
): Promise<boolean> {
  if (shas.length === 0) return false;
  const checks = await Promise.all(shas.map((sha) => readCommitSigned(repoRoot, sha, runner, ctx)));
  return checks.every(Boolean);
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
  options: SigningFallbackOptions<T> & { allowContinueUnsignedRetry?: boolean },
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

    const sanitizedStderr = redactCredentials(check.stderr);

    if (options.phase === 'continue') {
      if (options.allowContinueUnsignedRetry && mode === 'force-with-fallback') {
        options.ctx?.log.warning(
          'Signing failed on continue; retrying unsigned because GIT_SIGN_COMMITS=true',
          { kind: options.kind },
        );
        const result = await options.run(unsignedFlags);
        return {
          result,
          signingWarning:
            'Signing failed; completed unsigned because GIT_SIGN_COMMITS=true allows unsigned fallback.',
        };
      }

      throw configurationError(
        `Signing failed while continuing operation; conflict resolutions were left intact: ${sanitizedStderr}`,
        { reason: 'signing_failed', stderr: sanitizedStderr },
        { cause: error },
      );
    }

    // phase === 'start': clean up any partial sequencer state first.
    if (options.abortPartial) {
      await options.abortPartial();
    }

    if (mode === 'force-with-fallback') {
      options.ctx?.log.warning('Signing failed; retrying unsigned because GIT_SIGN_COMMITS=true', {
        kind: options.kind,
      });
      const result = await options.run(unsignedFlags);
      return {
        result,
        signingWarning:
          'Signing failed; completed unsigned because GIT_SIGN_COMMITS=true allows unsigned fallback.',
      };
    }

    throw configurationError(
      `Signing failed: ${sanitizedStderr}`,
      { reason: 'signing_failed', stderr: sanitizedStderr },
      { cause: error },
    );
  }
}
