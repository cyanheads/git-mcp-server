/**
 * @fileoverview Configured-remote reads: one `git config -z --get-regexp
 * '^(remote|url)\.'` call yields both the credential-redacted remote listing
 * and the raw (unredacted) config, URL rewrites included, that `GIT_BASE_DIR`
 * containment checks need.
 * @module services/git/operations/remote-config
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { internalError } from '@cyanheads/mcp-ts-core/errors';
import { getGitRunner, redactCredentials } from '../git-runner.js';
import { parseRemotesConfigZ } from '../parsers/refs.js';
import type { RemoteRef } from '../types.js';

/** Configured remotes from a single remote-config read. */
export interface RemoteConfig {
  /**
   * Raw NUL-delimited `remote.*` and `url.*` (insteadOf rewrite) config entries
   * with unredacted URLs (`''` when none is configured). Input to containment
   * checks and refspec reads; never surface it.
   */
  raw: string;
  /** Configured remotes with credential-redacted URLs, safe to return. */
  remotes: RemoteRef[];
}

/** Reads every `remote.*` and `url.*` config entry once, returning the raw entries and the redacted listing. */
export async function readRemoteConfig(root: string, ctx: Context): Promise<RemoteConfig> {
  const runner = getGitRunner();
  const res = await runner.exec(
    ['config', '-z', '--get-regexp', '^(remote|url)\\.'],
    { cwd: root, allowNonZeroExit: [1] },
    ctx,
  );
  const raw = res.exitCode === 0 ? res.stdout : '';
  return { raw, remotes: parseRemotesConfigZ(raw, redactCredentials) };
}

/**
 * The remote a clone at `root` came from, as git recorded it: its name
 * (`clone.defaultRemoteName` can change it) and its raw URL, never to be
 * surfaced. git stores an absolute path when it cloned from the local
 * filesystem, and the URL as given otherwise. Only the repository's own config
 * counts, since the user's may define remotes too.
 *
 * @throws {McpError} `InternalError` when the repository records no remote.
 */
export async function readCloneSource(
  root: string,
  ctx: Context,
): Promise<{ name: string; url: string }> {
  const res = await getGitRunner().exec(
    ['config', '-z', '--local', '--get-regexp', '^remote\\..*\\.url$'],
    { cwd: root, allowNonZeroExit: [1] },
    ctx,
  );
  // Last, since clone adds its remote after any that a template's config brought in.
  const remote = parseRemotesConfigZ(res.stdout).at(-1);
  if (remote === undefined) {
    throw internalError(`The clone at "${root}" has no configured remote.`, { root });
  }
  return { name: remote.name, url: remote.fetchUrl };
}

/** Lists configured remotes with credential-redacted URLs. */
export async function listConfiguredRemotes(root: string, ctx: Context): Promise<RemoteRef[]> {
  return (await readRemoteConfig(root, ctx)).remotes;
}
