/**
 * @fileoverview Remote-target containment for `git_fetch`, `git_pull`, and
 * `git_push`: a target must be a configured remote (git would also accept a
 * raw URL or path there), and every raw (unredacted) URL configured on it, and
 * every `url.<base>.insteadOf` rewrite of one, must lie inside `GIT_BASE_DIR`
 * and name no embedded repository, so no remote reaches a repository outside
 * it or one whose config and hooks a clone delivered.
 * @module services/git/operations/remote/remote-url-containment
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { notFound } from '@cyanheads/mcp-ts-core/errors';
import { assertLocalUrlInsideBaseDir, assertLocalUrlNotEmbedded } from '../../working-directory.js';
import type { RemoteConfig } from '../remote-config.js';

/**
 * Asserts that every name in `remoteNames` is a configured remote
 * (`remote_not_found`) and that every `remote.<name>.url` and
 * `remote.<name>.pushurl` value of those remotes, multi-valued entries
 * included, both as written and as each matching `url.<base>.insteadOf` /
 * `pushInsteadOf` rewrites it, lies inside `GIT_BASE_DIR` when it is set
 * (`outside_base_dir`) and names no embedded repository
 * (`embedded_repository`).
 */
export async function assertRemotesContained(
  root: string,
  remoteConfig: RemoteConfig,
  remoteNames: readonly string[],
  ctx: Context,
): Promise<void> {
  for (const name of remoteNames) {
    if (!remoteConfig.remotes.some((r) => r.name === name)) {
      throw notFound(`Remote "${name}" is not configured in this repository.`, {
        reason: 'remote_not_found',
        remote: name,
      });
    }
  }

  const targets = new Set(remoteNames);
  const urls: string[] = [];
  const rewrites: Array<{ base: string; prefix: string }> = [];
  // Entries are `<section>.<subsection>.<variable>\n<value>`; git lowercases the variable, never the subsection.
  for (const entry of remoteConfig.raw.split('\0')) {
    const nlIdx = entry.indexOf('\n');
    if (nlIdx === -1) continue;
    const key = entry.slice(0, nlIdx);
    const value = entry.slice(nlIdx + 1);
    const lastDot = key.lastIndexOf('.');
    const variable = key.slice(lastDot + 1);
    if (key.startsWith('remote.')) {
      if (
        value.length > 0 &&
        (variable === 'url' || variable === 'pushurl') &&
        targets.has(key.slice('remote.'.length, lastDot))
      ) {
        urls.push(value);
      }
    } else if (
      key.startsWith('url.') &&
      (variable === 'insteadof' || variable === 'pushinsteadof')
    ) {
      // An empty prefix is kept: git matches it against every URL.
      rewrites.push({ base: key.slice('url.'.length, lastDot), prefix: value });
    }
  }

  for (const url of urls) {
    // git applies only the longest matching prefix; checking every match covers it.
    const effectiveUrls = [
      url,
      ...rewrites
        .filter(({ prefix }) => url.startsWith(prefix))
        .map(({ base, prefix }) => `${base}${url.slice(prefix.length)}`),
    ];
    for (const effectiveUrl of effectiveUrls) {
      await assertLocalUrlInsideBaseDir(effectiveUrl, ctx, root);
      await assertLocalUrlNotEmbedded(effectiveUrl, root);
    }
  }
}
