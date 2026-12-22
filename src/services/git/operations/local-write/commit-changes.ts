/**
 * @fileoverview `commitChanges` backing `git_commit`: creates a commit with
 * message normalization via a private `-F` temp file, signing fallback, amend
 * recovery capture, and signature read-back.
 * @module services/git/operations/local-write/commit-changes
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { conflict, internalError, McpError, validationError } from '@cyanheads/mcp-ts-core/errors';
import { getGitRunner, withRepoWriteLock } from '../../git-runner.js';
import { buildLogFormat, parseLogOutput } from '../../parsers/log.js';
import { captureRef } from '../../recovery.js';
import { assertWorkingTree } from '../../repository-layout.js';
import { readCommitSigned, runWithSigningFallback } from '../../signing.js';
import type {
  CommitPerson,
  DiffFileStat,
  GitRunResult,
  RecoveryEntry,
  ResolvedRepo,
} from '../../types.js';
import { assertRepoFilePathsInsideBaseDir } from '../../working-directory.js';
import {
  normalizeCommitMessage,
  readCleanupOverride,
  withPrivateTempMessageFile,
} from '../commit-message.js';
import { readDiffFileStats } from '../diff-file-stats.js';
import { failedHookOf, hookRejectedError, unnamedCommitHookError } from '../hook-failure.js';
import { getHeadSha, requireRefSha } from '../ref-resolution.js';
import { getRepositoryStatus, type StatusCounts, toStatusCounts } from '../repository-status.js';

export interface CommitChangesInput {
  allowEmpty?: boolean;
  amend?: boolean;
  author?: { email: string; name: string };
  filesToStage?: string[];
  fixup?: string;
  message?: string;
  noVerify?: boolean;
  signoff?: boolean;
  squash?: string;
}

export interface CommitChangesResult {
  amended?: { before: string };
  amendedUpstreamNotice?: string;
  commit: {
    author: CommitPerson;
    hash: string;
    parents: string[];
    shortHash: string;
    subject: string;
  };
  files: DiffFileStat[];
  recovery?: RecoveryEntry[];
  signed: boolean;
  signingWarning?: string;
  status: StatusCounts;
}

/** Creates a commit with message normalization, `-F` temp file, signing fallback, and amend capture (`git_commit`). */
export async function commitChanges(
  repo: ResolvedRepo,
  input: CommitChangesInput,
  ctx: Context,
): Promise<CommitChangesResult> {
  const modeCount =
    (input.amend ? 1 : 0) +
    (input.fixup !== undefined ? 1 : 0) +
    (input.squash !== undefined ? 1 : 0);

  if (modeCount > 1) {
    throw validationError('Use only one of fixup, squash, or amend per commit.', {
      reason: 'fixup_conflict',
    });
  }

  if (input.message === undefined && input.fixup === undefined && !input.amend) {
    throw validationError('A commit message is required unless fixup or amend is set.', {
      reason: 'message_required',
    });
  }
  assertWorkingTree(repo, 'Committing');

  const message = input.message !== undefined ? normalizeCommitMessage(input.message) : undefined;
  const runner = getGitRunner();

  return await withRepoWriteLock(repo.root, async () => {
    const target = input.fixup ?? input.squash;
    if (target !== undefined) {
      await requireRefSha(
        repo.root,
        `${target}^{commit}`,
        ctx,
        `${input.fixup !== undefined ? 'Fixup' : 'Squash'} target "${target}" could not be resolved.`,
        { reason: 'ref_not_found', ref: target },
      );
    }

    const previousHead = input.amend ? await getHeadSha(repo.root, ctx) : undefined;
    if (previousHead === null) {
      throw validationError(
        'Cannot amend because the repository has no commits yet; commit without amend.',
        { reason: 'nothing_to_commit' },
      );
    }

    if (input.filesToStage !== undefined) {
      await assertRepoFilePathsInsideBaseDir(repo.root, input.filesToStage, ctx);
      await runner.exec(
        ['add', '--', ...input.filesToStage],
        { cwd: repo.root, isWrite: true },
        ctx,
      );
    }

    let amendResult: Pick<CommitChangesResult, 'amended' | 'amendedUpstreamNotice' | 'recovery'> =
      {};
    if (previousHead !== undefined) {
      const [pushedUpstream, pin] = await Promise.all([
        readUpstreamContaining(repo.root, previousHead, ctx),
        captureRef({
          root: repo.root,
          tool: 'git_commit',
          kind: 'tip',
          hash: previousHead,
          runner,
          ctx,
        }),
      ]);
      amendResult = {
        amended: { before: previousHead },
        recovery: [pin],
        ...(pushedUpstream !== undefined
          ? {
              amendedUpstreamNotice: `HEAD was already pushed to ${pushedUpstream}; publishing this needs git_push with force: 'with-lease'.`,
            }
          : {}),
      };
    }

    const configOverrides = await readCleanupOverride(
      repo.root,
      ['strip', 'scissors'],
      runner,
      ctx,
    );
    const runCommit = (messageArgs: readonly string[]) =>
      runWithSigningFallback({
        kind: 'commit',
        phase: 'start',
        ctx,
        run: async (signingFlags) => {
          const args: string[] = ['commit', ...messageArgs];
          if (input.amend) args.push('--amend');
          if (input.allowEmpty) args.push('--allow-empty');
          if (input.fixup !== undefined) args.push(`--fixup=${input.fixup}`);
          if (input.squash !== undefined) args.push(`--squash=${input.squash}`);
          if (input.author !== undefined) {
            args.push(`--author=${input.author.name} <${input.author.email}>`);
          }
          if (input.signoff) args.push('--signoff');
          if (input.noVerify) args.push('--no-verify');
          args.push(...signingFlags);

          const res = await runner
            .exec(
              args,
              {
                cwd: repo.root,
                isWrite: true,
                allowNonZeroExit: [1],
                blockingHooks: ['reference-transaction'],
                configOverrides,
              },
              ctx,
            )
            .catch((error: unknown) => {
              throw classifyCommitRefusal(error);
            });
          const failedHook = failedHookOf(res);
          if (failedHook !== undefined) {
            throw hookRejectedError(res, failedHook, {
              command: 'commit',
              state: 'No commit was recorded, and whatever was staged still is.',
              hint: 'Fix what data.hookOutput reports, then call git_commit again with the same input.',
            });
          }
          if (res.exitCode !== 0) {
            throw classifyCommitExitOne(res);
          }
          return res;
        },
      });

    // git rejects `-F` together with `--fixup`, so a fixup's message travels as `--message`.
    const { signingWarning } =
      message === undefined
        ? await runCommit(input.amend ? ['--no-edit'] : [])
        : input.fixup !== undefined
          ? await runCommit([`--message=${message}`])
          : await withPrivateTempMessageFile(message, (filePath) => runCommit(['-F', filePath]));

    const [showRes, stats, signed, status] = await Promise.all([
      runner.exec(
        ['show', '-s', `--format=${buildLogFormat()}`, '--end-of-options', 'HEAD'],
        { cwd: repo.root },
        ctx,
      ),
      readDiffFileStats(repo.root, { kind: 'commit', ref: 'HEAD' }, ctx, { emptyOnFailure: true }),
      readCommitSigned(repo.root, 'HEAD', runner, ctx),
      getRepositoryStatus(repo, ctx),
    ]);

    const [created] = parseLogOutput(showRes.stdout);
    if (created === undefined) {
      throw internalError('git show printed no commit for HEAD after the commit was created.');
    }

    return {
      commit: {
        hash: created.hash,
        shortHash: created.shortHash,
        subject: created.subject,
        author: created.author,
        parents: created.parents,
      },
      files: stats.files,
      signed,
      ...(signingWarning !== undefined ? { signingWarning } : {}),
      status: toStatusCounts(status),
      ...amendResult,
    };
  });
}

/**
 * Maps a `git commit` exit 1 to its cause. git exits 1 when there is nothing to
 * commit, when the message is empty after cleanup, and when a pre-commit,
 * prepare-commit-msg, or commit-msg hook fails; a failed hook leaves only its
 * own output on stderr, so anything else exiting 1 is a hook. Signing failures
 * exit 128 and reach `runWithSigningFallback` as runner errors.
 */
function classifyCommitExitOne(res: GitRunResult): McpError {
  const output = `${res.stdout}\n${res.stderr}`;
  if (
    output.includes('nothing to commit') ||
    output.includes('nothing added to commit') ||
    output.includes('no changes added to commit')
  ) {
    return validationError('Nothing staged to commit.', { reason: 'nothing_to_commit' });
  }

  if (res.stderr.includes('Aborting commit due to empty commit message')) {
    return validationError('The commit message is empty after git cleanup.', {
      reason: 'message_required',
    });
  }

  return unnamedCommitHookError(res);
}

/**
 * Names the two in-progress states git refuses a commit over with exit 128,
 * which the runner reports as internal errors: unmerged entries, and `--amend`
 * in the middle of a merge or cherry-pick. Any other error passes through.
 */
function classifyCommitRefusal(error: unknown): unknown {
  const stderr =
    error instanceof McpError && typeof error.data?.stderr === 'string' ? error.data.stderr : '';
  if (stderr.includes('you have unmerged files')) {
    return conflict('Cannot commit while conflicted files remain unresolved.', {
      reason: 'unresolved_conflicts',
    });
  }
  const operation = /in the middle of an? ([a-z-]+) -- cannot amend/.exec(stderr)?.[1];
  if (operation !== undefined) {
    return conflict(`Cannot amend HEAD in the middle of a ${operation}.`, {
      reason: 'operation_in_progress',
      operation,
    });
  }
  return error;
}

/** Returns the current branch's upstream when it already contains `sha`, else `undefined`. */
async function readUpstreamContaining(
  root: string,
  sha: string,
  ctx: Context,
): Promise<string | undefined> {
  const runner = getGitRunner();
  const upstreamRes = await runner.exec(
    ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'],
    { cwd: root, allowNonZeroExit: [1, 128] },
    ctx,
  );
  if (upstreamRes.exitCode !== 0) return undefined;

  const upstream = upstreamRes.stdout.trim();
  const ancestorRes = await runner.exec(
    ['merge-base', '--is-ancestor', '--end-of-options', sha, upstream],
    { cwd: root, allowNonZeroExit: [1, 128] },
    ctx,
  );
  return ancestorRes.exitCode === 0 ? upstream : undefined;
}
