/**
 * @fileoverview `git_push` domain operation: publishes refs, sets upstream,
 * pushes tags (bulk or a single named tag), or deletes a remote branch or tag
 * after configured-remote and `GIT_BASE_DIR` checks, gating protected-branch
 * force-push/delete, forced tag overwrites, and remote tag deletion on
 * destructive confirmation, and classifying porcelain rejections.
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
import { failedHookOf, hookFailedAfterNotice, hookRejectedError } from '../hook-failure.js';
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
  tag?: string | undefined;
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

const CONFIG_FALSE_RE = /^(?:false|no|off|0+|)$/i;

/**
 * The `--recurse-submodules` value git's own config asks for: the later of
 * `push.recurseSubmodules` and `submodule.recurse`, or `no`. A true `submodule.recurse`
 * is passed over, since it would push repositories the call did not name.
 */
async function readSubmodulePushMode(root: string, ctx: Context): Promise<string> {
  const res = await getGitRunner().exec(
    ['config', '-z', '--get-regexp', '^(push\\.recursesubmodules|submodule\\.recurse)$'],
    { cwd: root, allowNonZeroExit: [1] },
    ctx,
  );
  let mode = 'no';
  for (const entry of res.stdout.split('\0').filter((record) => record.length > 0)) {
    // `<key>\n<value>`; a key written without `=` has no newline and reads as true.
    const [key, value = 'true'] = entry.split('\n', 2);
    if (key !== 'submodule.recurse') mode = value;
    else if (CONFIG_FALSE_RE.test(value)) mode = 'no';
  }
  return mode;
}

/**
 * Publishes local refs, sets upstream tracking, pushes tags (bulk or a single
 * named tag), or deletes a remote branch or tag. Rejects incompatible option
 * combinations and wildcard names up front, verifies the target remote is
 * configured, gates force-push and delete of a `GIT_PROTECTED_BRANCHES` branch,
 * forced tag pushes, and remote tag deletion on `requireDestructiveConfirmation`,
 * builds refspecs server-side, and classifies `git push --porcelain` rejections.
 */
export async function pushRemote(input: PushRemoteInput, ctx: Context): Promise<PushRemoteResult> {
  const forceMode: PushForceMode = input.force ?? 'none';
  const tagsMode: PushTagsMode = input.tags ?? 'none';
  const isDelete = input.delete === true;
  const isDryRun = input.dryRun === true;
  const targetTag = input.tag;

  if (isDelete && tagsMode !== 'none') {
    throw validationError(
      'Cannot combine delete: true with tags ("follow" or "all"); delete the remote ref with tags: "none" and push tags in a separate call.',
      { reason: 'invalid_combination', fields: ['delete', 'tags'] },
    );
  }

  if (targetTag !== undefined) {
    const conflictingFields: string[] = [];
    if (input.branch !== undefined) conflictingFields.push('branch');
    if (input.remoteBranch !== undefined) conflictingFields.push('remoteBranch');
    if (input.setUpstream === true) conflictingFields.push('setUpstream');
    if (tagsMode !== 'none') conflictingFields.push('tags');
    if (!isDelete && forceMode === 'with-lease') conflictingFields.push('force');

    if (conflictingFields.length > 0) {
      const detail =
        conflictingFields.length === 1 && conflictingFields[0] === 'force'
          ? 'Cannot combine tag with force: "with-lease" because git has no remote-tracking refs for tags; use force: "always" to overwrite a remote tag.'
          : `Cannot combine tag with ${conflictingFields.join(', ')}.`;
      throw validationError(detail, {
        reason: 'invalid_combination',
        fields: ['tag', ...conflictingFields],
      });
    }
  }

  // In a refspec `*` is a pattern: one push could move every branch or tag past the protected-branch check below.
  const wildcardFields = (['branch', 'remoteBranch', 'tag'] as const).filter((field) =>
    input[field]?.includes('*'),
  );
  if (wildcardFields.length > 0) {
    throw validationError(
      `git_push publishes one branch or tag per call, so ${wildcardFields.join(' and ')} cannot contain "*". Push each branch by name; tags: "all" publishes every local tag.`,
      { reason: 'invalid_ref_name', fields: wildcardFields },
    );
  }

  const repo = await resolveRepository(ctx, input.path);
  ctx.enrich({ resolvedRepo: { root: repo.root, source: repo.source } });

  return withRepoWriteLock(repo.root, async () => {
    const runner = getGitRunner();
    const [currentBranch, remoteConfig, recurseSubmodules] = await Promise.all([
      readCurrentBranch(repo.root, ctx),
      readRemoteConfig(repo.root, ctx),
      readSubmodulePushMode(repo.root, ctx),
    ]);

    const upstreamLookupBranch = input.branch ?? currentBranch ?? undefined;
    const upstreamRemote =
      input.remote === undefined && upstreamLookupBranch !== undefined
        ? (await readBranchUpstreamConfig(repo.root, upstreamLookupBranch, ctx)).remote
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

    await assertRemotesContained(repo.root, remoteConfig, [targetRemote], ctx);

    const localBranch = targetTag === undefined ? upstreamLookupBranch : undefined;
    const targetRemoteBranch =
      targetTag === undefined ? (input.remoteBranch ?? localBranch) : undefined;

    if (targetTag === undefined) {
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
    }

    const refspec =
      targetTag !== undefined
        ? isDelete
          ? `refs/tags/${targetTag}`
          : `refs/tags/${targetTag}:refs/tags/${targetTag}`
        : isDelete && targetRemoteBranch !== undefined
          ? `refs/heads/${targetRemoteBranch}`
          : localBranch !== undefined && targetRemoteBranch !== undefined
            ? `refs/heads/${localBranch}:refs/heads/${targetRemoteBranch}`
            : undefined;

    // Confirmation gate for protected-branch force-push/delete, forced tag overwrites, and remote tag deletion (skipped on dryRun).
    if (!isDryRun) {
      const isProtected =
        targetTag === undefined &&
        targetRemoteBranch !== undefined &&
        matchesProtectedBranch(targetRemoteBranch, getServerConfig().protectedBranches);
      const requiresConfirmation =
        targetTag !== undefined
          ? isDelete || forceMode === 'always'
          : ((forceMode !== 'none' || isDelete) && isProtected) ||
            (!isDelete && forceMode !== 'none' && tagsMode !== 'none');

      if (requiresConfirmation) {
        // The push URL (redacted: the target is echoed in error data) keeps an approval from following a re-pointed remote.
        const pushUrl = remoteConfig.remotes.find((r) => r.name === targetRemote)?.pushUrl;
        const localRefForBind =
          targetTag !== undefined
            ? `refs/tags/${targetTag}`
            : localBranch !== undefined
              ? `refs/heads/${localBranch}`
              : undefined;
        const localRefSha =
          !isDelete && localRefForBind !== undefined
            ? ((await resolveRefSha(repo.root, localRefForBind, ctx)) ?? '(none)')
            : '(none)';
        const manualFlags = isDelete
          ? '--delete'
          : `${forceMode === 'with-lease' ? '--force-with-lease' : '--force'}${tagsMode === 'all' ? ' --tags' : tagsMode === 'follow' ? ' --follow-tags' : ''}`;
        const manualArgs = `${manualFlags} --end-of-options ${posixShellQuote(targetRemote)}${refspec !== undefined ? ` ${posixShellQuote(refspec)}` : ''}`;

        let boundTarget: string;
        let message: string;
        let notConfirmedMessage: string;
        let declinedMessage: string;

        if (targetTag !== undefined) {
          boundTarget = `${repo.root}:${targetRemote}/refs/tags/${targetTag}:url=${pushUrl}:force=${forceMode}:delete=${String(isDelete)}:tag=${targetTag}:${localRefSha}`;
          message = isDelete
            ? `Delete remote tag "${targetTag}" on "${targetRemote}" in ${repo.root}? This removes a published tag from the remote.`
            : `Force-push (always) tag "${targetTag}" to "${targetRemote}" in ${repo.root}? This can overwrite an existing remote tag.`;
          notConfirmedMessage = isDelete
            ? `Deleting remote tag "${targetTag}" on "${targetRemote}" requires explicit confirmation.`
            : `Force-pushing tag "${targetTag}" to "${targetRemote}" requires explicit confirmation.`;
          declinedMessage = isDelete
            ? `Confirmation declined; did not delete remote tag "${targetTag}" on "${targetRemote}".`
            : `Confirmation declined; did not force-push tag "${targetTag}" to "${targetRemote}".`;
        } else {
          boundTarget = `${repo.root}:${targetRemote}/${targetRemoteBranch ?? '(tags)'}:url=${pushUrl}:force=${forceMode}:delete=${String(isDelete)}:tags=${tagsMode}:local=${localBranch ?? '(none)'}:${localRefSha}`;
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
          message = `${actionLabel} ${targetKind} "${targetDisplay}" in ${repo.root}? ${consequence}`;
          notConfirmedMessage = `${actionLabel} ${targetKind} "${targetDisplay}" requires explicit confirmation.`;
          declinedMessage = `Confirmation declined; did not ${isDelete ? 'delete' : 'force-push'} ${targetKind} "${targetDisplay}".`;
        }

        await requireDestructiveConfirmation(ctx, {
          operation: isDelete ? 'git_push:delete' : 'git_push',
          target: boundTarget,
          ...(input.confirmed !== undefined ? { confirmed: input.confirmed } : {}),
          message,
          notConfirmedMessage,
          declinedMessage,
          fallbackHint: `Run manually: git -C ${posixShellQuote(repo.root)} push ${manualArgs}`,
        });
      }
    }

    // A flag and not `-c`, which a submodule's own push would inherit over its config.
    const pushArgs: string[] = ['push', '--porcelain', `--recurse-submodules=${recurseSubmodules}`];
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
    if (refspec !== undefined) {
      pushArgs.push(refspec);
    }

    ctx.log.info('Pushing refs to remote', {
      root: repo.root,
      remote: targetRemote,
      ...(targetTag !== undefined
        ? { tag: targetTag }
        : { branch: localBranch, remoteBranch: targetRemoteBranch }),
      force: forceMode,
      delete: isDelete,
      dryRun: isDryRun,
    });

    const res = await runner.exec(
      pushArgs,
      {
        cwd: repo.root,
        isWrite: true,
        allowNonZeroExit: [1],
        blockingHooks: ['pre-push', 'reference-transaction'],
      },
      ctx,
    );

    const failedHook = failedHookOf(res);
    // Before the porcelain output is read: pre-push writes to the same stdout, and git adds no status line after it fails.
    if (failedHook !== undefined && (failedHook.name === 'pre-push' || failedHook.nested)) {
      throw hookRejectedError(res, failedHook, {
        command: 'push',
        state: failedHook.nested
          ? `The hook ran in the push of a submodule. Nothing from this repository was pushed to "${targetRemote}"; submodules pushed before that one stay pushed.`
          : `Nothing was pushed to "${targetRemote}".`,
        hint: 'Fix what data.hookOutput reports, then call git_push again with the same input.',
      });
    }

    const parsed = parsePushPorcelain(res.stdout, res.stderr, redactCredentials);
    // git updates the remote-tracking refs last, once the remote has accepted the push.
    const isPushed = failedHook !== undefined && parsed.updates.length > 0;
    if (isPushed && parsed.rejectionReason === undefined) {
      ctx.enrich.notice(
        `The remote-tracking branches of "${targetRemote}" were not updated; git_fetch updates them once the hook allows it. ${hookFailedAfterNotice('The push', res, failedHook)}`,
      );
    } else if (res.exitCode !== 0) {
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
      upstreamSet: Boolean(input.setUpstream && targetTag === undefined && !isDelete && !isDryRun),
      dryRun: isDryRun,
      ...(parsed.remoteMessages.length > 0 ? { remoteMessages: parsed.remoteMessages } : {}),
    };
  });
}
