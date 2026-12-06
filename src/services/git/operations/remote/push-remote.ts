/**
 * @fileoverview `git_push` domain operation: publishes refs, sets upstream,
 * pushes tags, or deletes a remote branch after configured-remote and
 * `GIT_BASE_DIR` checks, gating protected-branch force-push/delete and forced
 * tag overwrites on destructive confirmation, and classifying porcelain
 * rejections.
 * @module services/git/operations/remote/push-remote
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { conflict, validationError } from '@cyanheads/mcp-ts-core/errors';
import { getServerConfig, matchesProtectedBranch } from '@/config/server-config.js';
import { requireDestructiveConfirmation } from '../../confirmation.js';
import {
  classifyGitStderr,
  getGitRunner,
  redactCredentials,
  withRepoWriteLock,
} from '../../git-runner.js';
import { parsePushPorcelain } from '../../parsers/push.js';
import type { PushUpdate } from '../../types.js';
import { resolveRepository } from '../../working-directory.js';
import { posixShellQuote } from '../posix-shell-quote.js';
import { readCurrentBranch, resolveRefSha } from '../ref-resolution.js';
import { readRemoteConfig } from '../remote-config.js';
import { readBranchUpstreamConfig } from './branch-upstream-config.js';
import { assertRemotesContained } from './remote-url-containment.js';

/** Force mode for `git_push`. */
export type PushForceMode = 'none' | 'with-lease' | 'always';

/** Tag pushing mode for `git_push`. */
export type PushTagsMode = 'none' | 'follow' | 'all';

/** Input parameters for `pushRemote`. */
export interface PushRemoteInput {
  branch?: string | undefined;
  confirmed?: boolean | undefined;
  delete?: boolean | undefined;
  dryRun?: boolean | undefined;
  force?: PushForceMode | undefined;
  path?: string | undefined;
  remote?: string | undefined;
  remoteBranch?: string | undefined;
  setUpstream?: boolean | undefined;
  tags?: PushTagsMode | undefined;
}

/** Output payload for `pushRemote`. */
export interface PushRemoteResult {
  dryRun: boolean;
  remote: string;
  remoteMessages?: string[];
  updates: PushUpdate[];
  upstreamSet: boolean;
}

/**
 * Publishes local refs, sets upstream tracking, pushes tags, or deletes a
 * remote branch. Verifies the target remote is configured, gates force-push
 * and delete of a `GIT_PROTECTED_BRANCHES` branch, and any forced tag push, on
 * `requireDestructiveConfirmation`, builds refspecs server-side, and classifies
 * `git push --porcelain` rejections.
 */
export async function pushRemote(input: PushRemoteInput, ctx: Context): Promise<PushRemoteResult> {
  const repo = await resolveRepository(ctx, input.path);
  ctx.enrich({ resolvedRepo: { root: repo.root, source: repo.source } });

  return withRepoWriteLock(repo.root, async () => {
    const runner = getGitRunner();
    const [currentBranch, remoteConfig] = await Promise.all([
      readCurrentBranch(repo.root, ctx),
      readRemoteConfig(repo.root, ctx),
    ]);

    const forceMode: PushForceMode = input.force ?? 'none';
    const tagsMode: PushTagsMode = input.tags ?? 'none';
    const isDelete = input.delete === true;
    const isDryRun = input.dryRun === true;
    const localBranch = input.branch ?? currentBranch ?? undefined;

    const upstreamRemote =
      input.remote === undefined && localBranch !== undefined
        ? (await readBranchUpstreamConfig(repo.root, localBranch, ctx)).remote
        : undefined;
    const targetRemote =
      input.remote ??
      upstreamRemote ??
      (remoteConfig.remotes.some((r) => r.name === 'origin') ? 'origin' : undefined);
    if (targetRemote === undefined) {
      throw validationError(
        'No upstream remote is configured and no remote was specified for push.',
        { reason: 'no_upstream' },
      );
    }

    await assertRemotesContained(repo.root, remoteConfig, [targetRemote]);

    const targetRemoteBranch = input.remoteBranch ?? localBranch;

    if (isDelete && targetRemoteBranch === undefined) {
      throw validationError(
        'Specify remoteBranch or branch to delete on the remote (HEAD is detached).',
        { reason: 'no_upstream' },
      );
    }

    if (!isDelete && localBranch === undefined && tagsMode !== 'all') {
      throw validationError(
        'HEAD is detached and no branch was specified to push; pass branch or set tags to "all".',
        { reason: 'no_upstream' },
      );
    }

    // Confirmation gate for protected-branch force-push/delete or forced tag overwrites (skipped on dryRun).
    const isProtected =
      targetRemoteBranch !== undefined &&
      matchesProtectedBranch(targetRemoteBranch, getServerConfig().protectedBranches);
    const isForcedTagOverwrite = forceMode !== 'none' && tagsMode !== 'none';
    const requiresConfirmation =
      !isDryRun && (((forceMode !== 'none' || isDelete) && isProtected) || isForcedTagOverwrite);

    if (requiresConfirmation) {
      const localBranchSha =
        !isDelete && localBranch !== undefined
          ? ((await resolveRefSha(repo.root, `refs/heads/${localBranch}`, ctx)) ?? '(none)')
          : '(none)';
      // The push URL (redacted: the target is echoed in error data) keeps an approval from following a re-pointed remote.
      const pushUrl = remoteConfig.remotes.find((r) => r.name === targetRemote)?.pushUrl;
      const boundTarget = `${repo.root}:${targetRemote}/${targetRemoteBranch ?? '(tags)'}:url=${pushUrl}:force=${forceMode}:delete=${String(isDelete)}:tags=${tagsMode}:local=${localBranch ?? '(none)'}:${localBranchSha}`;

      const forceFlag = forceMode === 'with-lease' ? '--force-with-lease' : '--force';
      const tagsFlag =
        tagsMode === 'all' ? ' --tags' : tagsMode === 'follow' ? ' --follow-tags' : '';
      const manualArgs = isDelete
        ? `--delete --end-of-options ${posixShellQuote(targetRemote)} ${posixShellQuote(`refs/heads/${targetRemoteBranch ?? ''}`)}`
        : localBranch !== undefined && targetRemoteBranch !== undefined
          ? `${forceFlag}${tagsFlag} --end-of-options ${posixShellQuote(targetRemote)} ${posixShellQuote(`refs/heads/${localBranch}:refs/heads/${targetRemoteBranch}`)}`
          : `${forceFlag}${tagsFlag} --end-of-options ${posixShellQuote(targetRemote)}`;

      const targetDisplay =
        targetRemoteBranch !== undefined
          ? `${targetRemote}/${targetRemoteBranch}`
          : `${targetRemote} (tags)`;
      const actionLabel = isDelete
        ? 'Delete'
        : `Force-push (${forceMode}${tagsMode !== 'none' ? `, tags=${tagsMode}` : ''}) to`;
      const targetKind = isProtected ? 'protected remote branch' : 'remote target';
      const consequence = isProtected
        ? 'This rewrites or removes shared history.'
        : 'This can overwrite existing remote tags.';

      await requireDestructiveConfirmation(ctx, {
        operation: isDelete ? 'git_push:delete' : 'git_push',
        target: boundTarget,
        ...(input.confirmed !== undefined ? { confirmed: input.confirmed } : {}),
        message: `${actionLabel} ${targetKind} "${targetDisplay}" in ${repo.root}? ${consequence}`,
        notConfirmedMessage: `${actionLabel} ${targetKind} "${targetDisplay}" requires explicit confirmation.`,
        declinedMessage: `Confirmation declined; did not ${isDelete ? 'delete' : 'force-push'} ${targetKind} "${targetDisplay}".`,
        fallbackHint: `Run manually: git -C ${posixShellQuote(repo.root)} push ${manualArgs}`,
      });
    }

    const pushArgs: string[] = ['push', '--porcelain'];
    if (isDelete) {
      pushArgs.push('--delete');
    } else {
      if (forceMode === 'with-lease') pushArgs.push('--force-with-lease');
      else if (forceMode === 'always') pushArgs.push('--force');
      if (input.setUpstream) pushArgs.push('--set-upstream');
      if (tagsMode === 'follow') pushArgs.push('--follow-tags');
      else if (tagsMode === 'all') pushArgs.push('--tags');
    }
    if (isDryRun) pushArgs.push('--dry-run');

    pushArgs.push('--end-of-options', targetRemote);

    if (isDelete && targetRemoteBranch !== undefined) {
      pushArgs.push(`refs/heads/${targetRemoteBranch}`);
    } else if (localBranch !== undefined && targetRemoteBranch !== undefined) {
      pushArgs.push(`refs/heads/${localBranch}:refs/heads/${targetRemoteBranch}`);
    }

    ctx.log.info('Pushing refs to remote', {
      root: repo.root,
      remote: targetRemote,
      branch: localBranch,
      remoteBranch: targetRemoteBranch,
      force: forceMode,
      delete: isDelete,
      dryRun: isDryRun,
    });

    const res = await runner.exec(
      pushArgs,
      { cwd: repo.root, isWrite: true, allowNonZeroExit: [1] },
      ctx,
    );

    const parsed = parsePushPorcelain(res.stdout, res.stderr, redactCredentials);

    if (res.exitCode !== 0) {
      if (parsed.rejectionReason !== undefined) {
        const rejectedUpdate = parsed.updates.find((u) => u.result === 'rejected');
        const detail = rejectedUpdate?.reason ?? 'push rejected by remote';
        const errorData = {
          reason: parsed.rejectionReason,
          remote: targetRemote,
          updates: parsed.updates,
          ...(parsed.remoteMessages.length > 0 ? { remoteMessages: parsed.remoteMessages } : {}),
        };

        switch (parsed.rejectionReason) {
          case 'non_fast_forward':
            throw conflict(
              `Push to "${targetRemote}" was rejected (non-fast-forward): ${detail}`,
              errorData,
            );
          case 'lease_rejected':
            throw conflict(
              `Force-with-lease push to "${targetRemote}" was rejected because the remote ref moved: ${detail}`,
              errorData,
            );
          case 'remote_tag_exists':
            throw conflict(
              `Push to "${targetRemote}" was rejected because a pushed tag already exists at a different commit: ${detail}`,
              errorData,
            );
          case 'remote_rejected':
            throw validationError(
              `Push to "${targetRemote}" was rejected by the remote server: ${detail}`,
              errorData,
            );
        }
      }

      throw classifyGitStderr(res.stderr, { command: 'push', exitCode: res.exitCode });
    }

    return {
      remote: targetRemote,
      updates: parsed.updates,
      upstreamSet: Boolean(input.setUpstream && !isDelete && !isDryRun),
      dryRun: isDryRun,
      ...(parsed.remoteMessages.length > 0 ? { remoteMessages: parsed.remoteMessages } : {}),
    };
  });
}
