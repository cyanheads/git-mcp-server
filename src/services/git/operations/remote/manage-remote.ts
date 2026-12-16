/**
 * @fileoverview `git_remote` domain operation: add, remove, rename, or update
 * the URL of a configured remote, with `GIT_BASE_DIR` containment and
 * embedded-repository refusal on local URLs, and credential redaction on
 * returned URLs.
 * @module services/git/operations/remote/manage-remote
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { conflict, notFound } from '@cyanheads/mcp-ts-core/errors';
import { getGitRunner, redactCredentials, withRepoWriteLock } from '../../git-runner.js';
import type { RemoteRef } from '../../types.js';
import {
  assertLocalUrlInsideBaseDir,
  assertLocalUrlNotEmbedded,
  resolveRepository,
} from '../../working-directory.js';
import { assertMultiModeFields } from '../multi-mode-fields.js';
import { listConfiguredRemotes } from '../remote-config.js';

/** Input parameters for `manageRemote`. */
export interface ManageRemoteInput {
  mode: 'add' | 'remove' | 'rename' | 'set-url';
  name: string;
  newName?: string | undefined;
  path?: string | undefined;
  push?: boolean | undefined;
  url?: string | undefined;
}

/** Output payload for `manageRemote`. */
export interface ManageRemoteResult {
  mode: 'add' | 'remove' | 'rename' | 'set-url';
  remote?: RemoteRef;
  removed?: {
    fetchUrl: string;
    name: string;
  };
}

/**
 * Adds, removes, renames, or updates URLs for configured git remotes.
 * Enforces flat multi-mode field rules, `GIT_BASE_DIR` containment on local
 * URLs, and credential redaction on returned URLs.
 */
export async function manageRemote(
  input: ManageRemoteInput,
  ctx: Context,
): Promise<ManageRemoteResult> {
  const rawRecord = input as unknown as Record<string, unknown>;
  switch (input.mode) {
    case 'add':
      assertMultiModeFields(
        input.mode,
        rawRecord,
        ['name', 'url'],
        ['path', 'mode', 'name', 'url'],
      );
      break;
    case 'remove':
      assertMultiModeFields(input.mode, rawRecord, ['name'], ['path', 'mode', 'name']);
      break;
    case 'rename':
      assertMultiModeFields(
        input.mode,
        rawRecord,
        ['name', 'newName'],
        ['path', 'mode', 'name', 'newName'],
      );
      break;
    case 'set-url':
      assertMultiModeFields(
        input.mode,
        rawRecord,
        ['name', 'url'],
        ['path', 'mode', 'name', 'url', 'push'],
      );
      break;
  }

  if ((input.mode === 'add' || input.mode === 'set-url') && input.url !== undefined) {
    await assertLocalUrlInsideBaseDir(input.url, ctx);
    await assertLocalUrlNotEmbedded(input.url);
  }

  const repo = await resolveRepository(ctx, input.path);
  ctx.enrich({ resolvedRepo: { root: repo.root, source: repo.source } });

  return withRepoWriteLock(repo.root, async () => {
    const runner = getGitRunner();
    const remotes = await listConfiguredRemotes(repo.root, ctx);
    const existing = remotes.find((r) => r.name === input.name);

    if (input.mode === 'add') {
      const url = input.url ?? '';
      if (existing) {
        throw conflict(`Remote "${input.name}" already exists.`, {
          reason: 'remote_exists',
          name: input.name,
        });
      }

      const redactedUrl = redactCredentials(url);
      ctx.log.info('Adding git remote', { root: repo.root, name: input.name, url: redactedUrl });
      await runner.exec(
        ['remote', 'add', '--end-of-options', input.name, url],
        { cwd: repo.root, isWrite: true },
        ctx,
      );

      // git stores the URL verbatim and a new remote has no separate push URL.
      return {
        mode: 'add',
        remote: { name: input.name, fetchUrl: redactedUrl, pushUrl: redactedUrl },
      };
    }

    if (!existing) {
      throw notFound(`Remote "${input.name}" was not found.`, {
        reason: 'remote_not_found',
        name: input.name,
      });
    }

    if (input.mode === 'remove') {
      ctx.log.info('Removing git remote', { root: repo.root, name: input.name });
      await runner.exec(
        ['remote', 'remove', '--end-of-options', input.name],
        { cwd: repo.root, isWrite: true },
        ctx,
      );

      return {
        mode: 'remove',
        removed: {
          name: existing.name,
          fetchUrl: existing.fetchUrl,
        },
      };
    }

    if (input.mode === 'rename') {
      const newName = input.newName ?? '';
      // git also refuses a rename onto the remote's own name ("already exists").
      if (remotes.some((r) => r.name === newName)) {
        throw conflict(`Remote "${newName}" already exists.`, {
          reason: 'remote_exists',
          name: newName,
        });
      }

      ctx.log.info('Renaming git remote', { root: repo.root, name: input.name, newName });
      await runner.exec(
        ['remote', 'rename', '--end-of-options', input.name, newName],
        { cwd: repo.root, isWrite: true },
        ctx,
      );

      return { mode: 'rename', remote: { ...existing, name: newName } };
    }

    // mode === 'set-url'
    const url = input.url ?? '';
    ctx.log.info('Updating git remote URL', {
      root: repo.root,
      name: input.name,
      push: Boolean(input.push),
      url: redactCredentials(url),
    });
    const setUrlArgs = ['remote', 'set-url'];
    if (input.push) setUrlArgs.push('--push');
    setUrlArgs.push('--end-of-options', input.name, url);

    await runner.exec(setUrlArgs, { cwd: repo.root, isWrite: true }, ctx);

    const updated = (await listConfiguredRemotes(repo.root, ctx)).find(
      (r) => r.name === input.name,
    );
    const redactedUrl = redactCredentials(url);
    return {
      mode: 'set-url',
      remote: updated ?? {
        name: input.name,
        fetchUrl: input.push ? existing.fetchUrl : redactedUrl,
        pushUrl: redactedUrl,
      },
    };
  });
}
