/**
 * @fileoverview `git_clone` domain operation: clones into a missing or empty
 * destination with `GIT_BASE_DIR` containment on both the destination and
 * local source URLs and embedded-repository refusal on a local source and a
 * bare destination, optionally activating the clone as the session working
 * directory.
 * @module services/git/operations/remote/clone-repository
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import type { Context } from '@cyanheads/mcp-ts-core';
import { conflict, notFound, validationError } from '@cyanheads/mcp-ts-core/errors';
import { getServerConfig } from '@/config/server-config.js';
import { classifyGitStderr, getGitRunner, redactCredentials } from '../../git-runner.js';
import type { RepoSnapshot } from '../../types.js';
import {
  assertBareTargetOutsideWorkingTrees,
  assertLocalUrlInsideBaseDir,
  assertLocalUrlNotEmbedded,
  assertPathInsideBaseDir,
  hasSessionStorage,
  setSessionWorkingDir,
} from '../../working-directory.js';
import { getHeadSha, readCurrentBranch } from '../ref-resolution.js';
import { listConfiguredRemotes } from '../remote-config.js';
import { getRecentCommits } from '../repo-snapshot.js';

/** Input parameters for `cloneRepository`. */
export interface CloneRepositoryInput {
  bare?: boolean | undefined;
  branch?: string | undefined;
  depth?: number | undefined;
  mirror?: boolean | undefined;
  path: string;
  setWorkingDir?: boolean | undefined;
  singleBranch?: boolean | undefined;
  url: string;
}

/** Output payload for `cloneRepository`. */
export interface CloneRepositoryResult {
  branch: string | null;
  head: string | null;
  recentCommits: RepoSnapshot['recentCommits'];
  remote: {
    fetchUrl: string;
    name: string;
  };
  root: string;
  workingDirSet: boolean;
}

/**
 * Clones a repository from `url` into `path`, enforcing `GIT_BASE_DIR`
 * containment on both destination and local source URLs, refusing an embedded
 * repository as the source and a bare destination inside a working tree,
 * verifying the destination is missing or empty, and optionally activating it
 * as the session working directory.
 */
export async function cloneRepository(
  input: CloneRepositoryInput,
  ctx: Context,
): Promise<CloneRepositoryResult> {
  await assertLocalUrlInsideBaseDir(input.url);
  await assertLocalUrlNotEmbedded(input.url);

  const { baseDir } = getServerConfig();
  if (!path.isAbsolute(input.path) && baseDir === undefined) {
    throw validationError(
      `Clone destination "${input.path}" must be an absolute path when GIT_BASE_DIR is not configured.`,
      { reason: 'path_not_absolute', path: input.path },
    );
  }
  // No ctx: its hint (git_set_working_dir) cannot fix a destination, so git_clone's declared
  // outside_base_dir recovery reaches the caller instead.
  const destination = await assertPathInsideBaseDir(
    baseDir === undefined ? input.path : path.resolve(baseDir, input.path),
  );

  const existing = await fs.stat(destination).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (
    existing !== null &&
    (!existing.isDirectory() || (await fs.readdir(destination)).length > 0)
  ) {
    throw conflict(`Destination "${destination}" already exists and is not an empty directory.`, {
      reason: 'destination_exists',
      path: destination,
    });
  }

  const isBare = Boolean(input.bare || input.mirror);
  if (isBare) await assertBareTargetOutsideWorkingTrees(destination);
  const cloneArgs: string[] = ['clone'];
  if (input.branch !== undefined) {
    cloneArgs.push('--branch', input.branch);
  }
  if (input.depth !== undefined) {
    cloneArgs.push(`--depth=${input.depth}`);
  }
  if (input.singleBranch) {
    cloneArgs.push('--single-branch');
  }
  if (input.mirror) {
    cloneArgs.push('--mirror');
  } else if (input.bare) {
    cloneArgs.push('--bare');
  }
  cloneArgs.push('--end-of-options', input.url, destination);

  const runner = getGitRunner();
  ctx.log.info('Cloning git repository', {
    url: redactCredentials(input.url),
    destination,
    bare: isBare,
    branch: input.branch,
    depth: input.depth,
  });

  const res = await runner.exec(cloneArgs, { isWrite: true, allowNonZeroExit: [128] }, ctx);
  if (res.exitCode !== 0) {
    if (input.branch !== undefined && /remote branch .* not found in upstream/i.test(res.stderr)) {
      throw notFound(`Branch or tag "${input.branch}" was not found in the source repository.`, {
        reason: 'ref_not_found',
        ref: input.branch,
      });
    }
    // A local path source that is missing or not a repository: `repository '<path>' does not exist`.
    if (/repository '.*' does not exist/i.test(res.stderr)) {
      throw notFound(
        `Source repository "${redactCredentials(input.url)}" does not exist or is not a git repository.`,
        { reason: 'repository_not_found' },
      );
    }
    throw classifyGitStderr(res.stderr, { command: 'clone', exitCode: res.exitCode });
  }

  const root = await assertPathInsideBaseDir(destination);

  const [head, branch, remotes, recentCommits] = await Promise.all([
    getHeadSha(root, ctx),
    readCurrentBranch(root, ctx),
    listConfiguredRemotes(root, ctx),
    getRecentCommits(root, 3, ctx),
  ]);

  const fetchUrl =
    remotes.find((r) => r.name === 'origin')?.fetchUrl ?? redactCredentials(input.url);

  const wantSetWorkingDir = input.setWorkingDir ?? true;
  let workingDirSet = false;
  if (wantSetWorkingDir) {
    if (isBare) {
      ctx.enrich.notice(
        'Skipped setting the session working directory because the cloned repository is bare.',
      );
    } else if (!hasSessionStorage(ctx)) {
      ctx.enrich.notice(
        'Skipped setting the session working directory because this HTTP connection has no session; pass path on subsequent calls.',
      );
    } else {
      await setSessionWorkingDir(ctx, root);
      workingDirSet = true;
    }
  }

  ctx.enrich({ resolvedRepo: { root, source: 'argument' } });

  return {
    root,
    branch,
    head,
    remote: { name: 'origin', fetchUrl },
    workingDirSet,
    recentCommits,
  };
}
