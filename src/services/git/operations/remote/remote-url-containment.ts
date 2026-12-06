/**
 * @fileoverview Remote-target containment for `git_fetch`, `git_pull`, and
 * `git_push`: a target must be a configured remote (git would also accept a
 * raw URL or path there), and every raw (unredacted) URL configured on it must
 * lie inside `GIT_BASE_DIR`, so no remote reaches a repository outside it.
 * @module services/git/operations/remote/remote-url-containment
 */

import { notFound } from '@cyanheads/mcp-ts-core/errors';
import { getServerConfig } from '@/config/server-config.js';
import { assertLocalUrlInsideBaseDir } from '../../working-directory.js';
import type { RemoteConfig } from '../remote-config.js';

/**
 * Asserts that every name in `remoteNames` is a configured remote
 * (`remote_not_found`) and, when `GIT_BASE_DIR` is set, that every
 * `remote.<name>.url` and `remote.<name>.pushurl` value of those remotes,
 * multi-valued entries included, lies inside it (`outside_base_dir`).
 */
export async function assertRemotesContained(
  root: string,
  remoteConfig: RemoteConfig,
  remoteNames: readonly string[],
): Promise<void> {
  for (const name of remoteNames) {
    if (!remoteConfig.remotes.some((r) => r.name === name)) {
      throw notFound(`Remote "${name}" is not configured in this repository.`, {
        reason: 'remote_not_found',
        remote: name,
      });
    }
  }

  if (getServerConfig().baseDir === undefined) return;

  const targets = new Set(remoteNames);
  // Entries are `remote.<name>.<variable>\n<value>`; git lowercases the variable, never the name.
  for (const entry of remoteConfig.raw.split('\0')) {
    const nlIdx = entry.indexOf('\n');
    if (nlIdx === -1) continue;
    const key = entry.slice(0, nlIdx);
    const value = entry.slice(nlIdx + 1);
    const lastDot = key.lastIndexOf('.');
    const variable = key.slice(lastDot + 1);
    if (
      value.length > 0 &&
      (variable === 'url' || variable === 'pushurl') &&
      targets.has(key.slice('remote.'.length, lastDot))
    ) {
      // No ctx: the repository-path recovery hint it attaches would misdirect a remote-URL failure.
      await assertLocalUrlInsideBaseDir(value, undefined, root);
    }
  }
}
