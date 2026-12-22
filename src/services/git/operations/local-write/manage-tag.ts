/**
 * @fileoverview `manageTag` backing `git_tag`: creates or deletes tags with
 * signing policy, signing fallback, signature read-back, and recovery pins on
 * any tag it overwrites or deletes.
 * @module services/git/operations/local-write/manage-tag
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { conflict } from '@cyanheads/mcp-ts-core/errors';
import {
  classifyGitStderr,
  type GitRunner,
  getGitRunner,
  withRepoWriteLock,
} from '../../git-runner.js';
import { captureRef } from '../../recovery.js';
import {
  checkTagNeedsMessageForSigning,
  isSigningFailure,
  readTagSigned,
  runWithSigningFallback,
  signingFailedError,
} from '../../signing.js';
import type { GitRunResult, RecoveryEntry, ResolvedRepo } from '../../types.js';
import { normalizeCommitMessage, withPrivateTempMessageFile } from '../commit-message.js';
import { failedHookOf, hookRejectedError } from '../hook-failure.js';
import { assertMultiModeFields } from '../multi-mode-fields.js';
import { requireRefSha, resolveRefSha } from '../ref-resolution.js';

export type TagMode = 'create' | 'delete';

export interface ManageTagInput {
  force?: boolean;
  message?: string;
  mode: TagMode;
  name: string;
  path?: string;
  target?: string;
}

export interface ManageTagResult {
  mode: TagMode;
  previousTarget?: string;
  recovery?: RecoveryEntry[];
  signingWarning?: string;
  tag: {
    annotated: boolean;
    name: string;
    signed: boolean;
    target: string;
  };
}

/** Reads back whether `refs/tags/<name>` is an annotated tag object and whether it is signed. */
async function readTagShape(
  root: string,
  name: string,
  runner: GitRunner,
  ctx: Context,
): Promise<{ annotated: boolean; signed: boolean }> {
  const ref = `refs/tags/${name}`;
  const [typeRes, signed] = await Promise.all([
    runner.exec(['cat-file', '-t', '--end-of-options', ref], { cwd: root }, ctx),
    readTagSigned(root, ref, runner, ctx),
  ]);
  return { annotated: typeRes.stdout.trim() === 'tag', signed };
}

/** Throws `hook_rejected`, saying where the tag points now, when a hook refused the tag's update. */
async function assertTagNotRefused(
  root: string,
  res: GitRunResult,
  name: string,
  ctx: Context,
): Promise<void> {
  const failedHook = failedHookOf(res);
  if (failedHook === undefined) return;
  const sha = await resolveRefSha(root, `refs/tags/${name}`, ctx);
  throw hookRejectedError(res, failedHook, {
    command: 'tag',
    state: sha === null ? `Tag "${name}" does not exist.` : `Tag "${name}" is at ${sha}.`,
    hint: 'Fix what data.hookOutput reports, then call git_tag again with the same input.',
  });
}

/** Creates or deletes tags with signing policy, fallback, signature read-back, and recovery pins (`git_tag`). */
export async function manageTag(
  repo: ResolvedRepo,
  input: ManageTagInput,
  ctx: Context,
): Promise<ManageTagResult> {
  const rawRecord = input as unknown as Record<string, unknown>;
  switch (input.mode) {
    case 'create':
      assertMultiModeFields(
        'create',
        rawRecord,
        [],
        ['path', 'mode', 'name', 'target', 'message', 'force'],
      );
      break;
    case 'delete':
      assertMultiModeFields('delete', rawRecord, [], ['path', 'mode', 'name']);
      break;
  }

  const runner = getGitRunner();

  return await withRepoWriteLock(repo.root, async () => {
    if (input.mode === 'delete') {
      const existingTagSha = await requireRefSha(
        repo.root,
        `refs/tags/${input.name}`,
        ctx,
        `Tag "${input.name}" was not found.`,
        { reason: 'tag_not_found', tag: input.name },
      );

      const shape = await readTagShape(repo.root, input.name, runner, ctx);

      const pin = await captureRef({
        root: repo.root,
        tool: 'git_tag',
        kind: 'tag',
        hash: existingTagSha,
        runner,
        ctx,
      });

      const res = await runner.exec(
        ['tag', '-d', '--end-of-options', input.name],
        { cwd: repo.root, isWrite: true, blockingHooks: ['reference-transaction'] },
        ctx,
      );
      await assertTagNotRefused(repo.root, res, input.name, ctx);

      return {
        mode: 'delete',
        tag: { name: input.name, target: existingTagSha, ...shape },
        previousTarget: existingTagSha,
        recovery: [pin],
      };
    }

    // mode === 'create'
    const force = input.force ?? false;
    const targetRef = input.target ?? 'HEAD';

    const existingTagSha = await resolveRefSha(repo.root, `refs/tags/${input.name}`, ctx);
    if (existingTagSha !== null && !force) {
      throw conflict(`Tag "${input.name}" already exists.`, {
        reason: 'tag_exists',
        tag: input.name,
      });
    }

    const resolvedTarget = await requireRefSha(
      repo.root,
      `${targetRef}^{}`,
      ctx,
      `Tag target "${targetRef}" could not be resolved.`,
      { reason: 'ref_not_found', ref: targetRef },
    );

    let previousTarget: string | undefined;
    let recovery: RecoveryEntry[] | undefined;
    if (existingTagSha !== null && force) {
      const pin = await captureRef({
        root: repo.root,
        tool: 'git_tag',
        kind: 'tag',
        hash: existingTagSha,
        runner,
        ctx,
      });
      previousTarget = existingTagSha;
      recovery = [pin];
    }

    const willSignByConfig = await checkTagNeedsMessageForSigning(repo.root, runner, ctx);
    const normalizedMessage =
      input.message !== undefined ? normalizeCommitMessage(input.message) : undefined;

    const executeTag = (msgFilePath?: string) =>
      runWithSigningFallback({
        kind: 'tag',
        phase: 'start',
        ctx,
        run: async (signingFlags) => {
          const isExplicitNoSign = signingFlags.includes('--no-sign');
          const isSigningAttempt =
            !isExplicitNoSign && (signingFlags.includes('-s') || willSignByConfig);

          const args: string[] = ['tag'];
          if (force) args.push('-f');

          if (msgFilePath !== undefined) {
            /**
             * `-F` alone makes an annotated tag. An explicit `-a` would override
             * `tag.forceSignAnnotated`, which in turn overrides `--no-sign`, so
             * `-a` rides only with `--no-sign` to keep that tag unsigned.
             */
            if (isExplicitNoSign) {
              args.push('-a');
            }
            // git's default cleanup for a tag drops lines that start with the comment character.
            args.push(...signingFlags, '--cleanup=whitespace', '-F', msgFilePath);
          } else if (isSigningAttempt) {
            args.push(...signingFlags, '--cleanup=whitespace', `--message=${input.name}`);
          } else {
            args.push(...signingFlags);
          }

          args.push('--end-of-options', input.name, targetRef);

          const res = await runner.exec(
            args,
            {
              cwd: repo.root,
              isWrite: true,
              allowNonZeroExit: [1, 128],
              blockingHooks: ['reference-transaction'],
            },
            ctx,
          );
          await assertTagNotRefused(repo.root, res, input.name, ctx);
          if (res.exitCode !== 0) {
            if (isSigningFailure(res)) throw signingFailedError('tag', res.stderr);
            throw classifyGitStderr(res.stderr, {
              command: 'tag',
              exitCode: res.exitCode,
              refExists: { reason: 'tag_exists', tag: input.name },
            });
          }
          return res;
        },
      });

    const { signingWarning } =
      normalizedMessage !== undefined
        ? await withPrivateTempMessageFile(normalizedMessage, (filePath) => executeTag(filePath))
        : await executeTag();

    const shape = await readTagShape(repo.root, input.name, runner, ctx);

    return {
      mode: 'create',
      // The new tag peels to the target resolved above.
      tag: { name: input.name, target: resolvedTarget, ...shape },
      ...(signingWarning !== undefined ? { signingWarning } : {}),
      ...(previousTarget !== undefined ? { previousTarget } : {}),
      ...(recovery !== undefined ? { recovery } : {}),
    };
  });
}
