/**
 * @fileoverview `git_clone` domain operation: clones into a missing or empty
 * destination with `GIT_BASE_DIR` containment on both the destination and
 * local source URLs and embedded-repository refusal on a local source and a
 * bare destination, reporting its submodules or checking them out on request,
 * and optionally activating the clone as the session working directory.
 * @module services/git/operations/remote/clone-repository
 */

import fs from 'node:fs/promises';
import type { Context } from '@cyanheads/mcp-ts-core';
import {
  conflict,
  JsonRpcErrorCode,
  McpError,
  notFound,
  timeout,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import { getServerConfig } from '@/config/server-config.js';
import {
  classifyGitStderr,
  getGitRunner,
  redactCredentials,
  withRepoWriteLock,
} from '../../git-runner.js';
import type { RepoSnapshot } from '../../types.js';
import {
  assertBareTargetOutsideWorkingTrees,
  assertCloneSourceAllowed,
  assertPathInsideBaseDir,
  hasSessionStorage,
  resolveNewRepositoryPath,
  setSessionWorkingDir,
} from '../../working-directory.js';
import { failedHookOf, hookFailedAfterNotice, hookRejectedError } from '../hook-failure.js';
import { getHeadSha, readCurrentBranch } from '../ref-resolution.js';
import { readCloneSource } from '../remote-config.js';
import { getRecentCommits } from '../repo-snapshot.js';
import {
  type CheckoutSubmodulesOptions,
  type ClonedSubmodule,
  checkoutSubmodules,
  isStoredLocalUrl,
  listRecordedSubmodules,
} from './clone-submodules.js';

/** Input parameters for `cloneRepository`. */
export interface CloneRepositoryInput {
  bare?: boolean | undefined;
  branch?: string | undefined;
  depth?: number | undefined;
  mirror?: boolean | undefined;
  path: string;
  recurseSubmodules?: boolean | undefined;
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
  /** Set when `recurseSubmodules` found any. */
  submodules?: ClonedSubmodule[];
  workingDirSet: boolean;
}

/**
 * Clones a repository from `url` into `path`, enforcing `GIT_BASE_DIR`
 * containment on both destination and local source URLs, refusing an embedded
 * repository as the source and a bare destination inside a working tree,
 * verifying the destination is missing or empty, and optionally activating it
 * as the session working directory. A clone whose tree records submodules says
 * so in a notice, or checks them out with `recurseSubmodules`; one that fails
 * is reported in `submodules` and the clone is kept.
 */
export async function cloneRepository(
  input: CloneRepositoryInput,
  ctx: Context,
): Promise<CloneRepositoryResult> {
  const isBare = Boolean(input.bare || input.mirror);
  if (input.recurseSubmodules && isBare) {
    const withoutWorkingTree = input.mirror ? 'mirror' : 'bare';
    throw validationError(
      `Cannot combine recurseSubmodules: true with ${withoutWorkingTree}: true; submodules are checked out into a working tree, and a ${withoutWorkingTree} clone has none.`,
      { reason: 'invalid_combination', fields: ['recurseSubmodules', withoutWorkingTree] },
    );
  }

  // Judged from the process's own directory, where the clone below runs.
  await assertCloneSourceAllowed(input.url, ctx);

  const destination = await resolveNewRepositoryPath(input.path, 'Clone destination', ctx);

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

  // One limit for the whole call: submodules get the time the clone leaves.
  const timeoutMs = getServerConfig().maxCommandTimeoutMs;
  const deadlineMs = Date.now() + timeoutMs;
  const res = await runner.exec(
    cloneArgs,
    {
      isWrite: true,
      allowNonZeroExit: [128],
      blockingHooks: ['post-checkout', 'reference-transaction'],
      timeoutMs,
    },
    ctx,
  );
  const failedHook = failedHookOf(res);
  // git runs post-checkout last, on a clone that is complete; any other stop removes what it wrote.
  if (failedHook !== undefined && failedHook.name !== 'post-checkout') {
    throw hookRejectedError(res, failedHook, {
      command: 'clone',
      state: `git removed the unfinished clone from "${destination}".`,
      hint: 'Fix what data.hookOutput reports, then call git_clone again with the same input.',
    });
  }
  if (res.exitCode !== 0 && failedHook === undefined) {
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

  const root = await assertPathInsideBaseDir(destination, ctx, { declaredRecovery: true });

  const [head, branch, source, recentCommits, recordedSubmodules] = await Promise.all([
    getHeadSha(root, ctx),
    readCurrentBranch(root, ctx),
    readCloneSource(root, ctx),
    getRecentCommits(root, 3, ctx),
    isBare || input.recurseSubmodules ? [] : listRecordedSubmodules(root, ctx),
  ]);

  // Run by hand, `git submodule update` refuses a local submodule unless protocol.file.allow is set.
  const canUpdateByHand = !isStoredLocalUrl(source.url);
  const notices: string[] = [];
  const hookNotices: string[] = [];
  if (failedHook !== undefined) {
    hookNotices.push(hookFailedAfterNotice('The clone', res, failedHook));
  }
  let submodules: ClonedSubmodule[] = [];
  if (input.recurseSubmodules) {
    submodules = await withRepoWriteLock(root, () =>
      checkoutSubmodulesOfClone(
        root,
        canUpdateByHand,
        {
          deadlineMs,
          depth: input.depth,
          onHookFailure: (submodulePath, updateRes, hook) => {
            hookNotices.push(
              hookFailedAfterNotice(
                `The checkout of submodule "${submodulePath}"`,
                updateRes,
                hook,
              ),
            );
          },
        },
        ctx,
      ),
    );
    const missing = submodules.filter((submodule) => submodule.error !== undefined);
    if (missing.length > 0) {
      notices.push(
        `${missing.length} of ${submodules.length} submodules could not be checked out: ${quotePaths(missing)}. The error of each entry in submodules says why; the clone itself is complete.`,
      );
    }
  } else if (recordedSubmodules.length > 0) {
    const several = recordedSubmodules.length > 1;
    notices.push(
      `${recordedSubmodules.length} ${several ? 'submodules were' : 'submodule was'} not checked out, so ${several ? 'their directories are' : 'its directory is'} empty: ${quotePaths(recordedSubmodules)}. For their files, clone into another empty directory with recurseSubmodules: true${canUpdateByHand ? ', or run git submodule update --init --recursive in this clone' : ''}.`,
    );
  }

  const wantSetWorkingDir = input.setWorkingDir ?? true;
  let workingDirSet = false;
  if (wantSetWorkingDir) {
    if (isBare) {
      notices.push(
        'Skipped setting the session working directory because the cloned repository is bare.',
      );
    } else if (!hasSessionStorage(ctx)) {
      notices.push(
        'Skipped setting the session working directory because this HTTP connection has no session; pass path on subsequent calls.',
      );
    } else {
      await setSessionWorkingDir(ctx, root);
      workingDirSet = true;
    }
  }
  // A hook's notice ends in the hook's output, so each one is its own paragraph.
  const paragraphs = [...(notices.length > 0 ? [notices.join(' ')] : []), ...hookNotices];
  if (paragraphs.length > 0) ctx.enrich.notice(paragraphs.join('\n\n'));

  ctx.enrich({ resolvedRepo: { root, source: 'argument' } });

  return {
    root,
    branch,
    head,
    remote: { name: source.name, fetchUrl: redactCredentials(source.url) },
    workingDirSet,
    recentCommits,
    ...(submodules.length > 0 ? { submodules } : {}),
  };
}

function quotePaths(submodules: ReadonlyArray<{ path: string }>): string {
  return submodules.map((submodule) => `"${submodule.path}"`).join(', ');
}

/** {@link checkoutSubmodules}, with a timeout that says the clone itself is in place. */
async function checkoutSubmodulesOfClone(
  root: string,
  canUpdateByHand: boolean,
  options: CheckoutSubmodulesOptions,
  ctx: Context,
): Promise<ClonedSubmodule[]> {
  try {
    return await checkoutSubmodules(root, options, ctx);
  } catch (error) {
    if (!(error instanceof McpError) || error.code !== JsonRpcErrorCode.Timeout) throw error;
    throw timeout(
      `The repository was cloned into "${root}", but the call ran out of time while checking out its submodules.`,
      {
        ...error.data,
        root,
        recovery: {
          hint: `Use the clone in data.root as it is, or ${canUpdateByHand ? 'run git submodule update --init --recursive there for the submodules still missing' : 'clone again into another empty directory'}.`,
        },
      },
      { cause: error },
    );
  }
}
