/**
 * @fileoverview Configured-remote reads: one `git config -z --get-regexp
 * '^remote\.'` call yields both the credential-redacted remote listing and the
 * raw (unredacted) config that `GIT_BASE_DIR` containment checks need.
 * @module services/git/operations/remote-config
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { getGitRunner, redactCredentials } from '../git-runner.js';
import { parseRemotesConfigZ } from '../parsers/refs.js';
import type { RemoteRef } from '../types.js';

/** Configured remotes from a single remote-config read. */
export interface RemoteConfig {
  /**
   * Raw NUL-delimited `remote.*` config entries with unredacted URLs (`''` when
   * no remote is configured). Input to containment checks only; never surface it.
   */
  raw: string;
  /** Configured remotes with credential-redacted URLs, safe to return. */
  remotes: RemoteRef[];
}

/** Reads every `remote.*` config entry once, returning the raw entries and the redacted listing. */
export async function readRemoteConfig(root: string, ctx: Context): Promise<RemoteConfig> {
  const runner = getGitRunner();
  const res = await runner.exec(
    ['config', '-z', '--get-regexp', '^remote\\.'],
    { cwd: root, allowNonZeroExit: [1] },
    ctx,
  );
  const raw = res.exitCode === 0 ? res.stdout : '';
  return { raw, remotes: parseRemotesConfigZ(raw, redactCredentials) };
}

/** Lists configured remotes with credential-redacted URLs. */
export async function listConfiguredRemotes(root: string, ctx: Context): Promise<RemoteRef[]> {
  return (await readRemoteConfig(root, ctx)).remotes;
}
