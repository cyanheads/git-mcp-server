/**
 * @fileoverview `git_commit` tool definition — create a commit from staged
 * changes (optionally staging paths first), supporting amend, fixup/squash,
 * author override, signing fallback, and recovery pinning on amend.
 * @module mcp-server/tools/definitions/git-commit
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { commitChanges } from '@/services/git/operations/local-write/commit-changes.js';
import { resolveRepository } from '@/services/git/working-directory.js';
import { renderCommitIdentityLines, renderSigningLines } from '../format/commits.js';
import { renderFileStatList } from '../format/diff-file-stats.js';
import { inlineSafe, safeCodeSpan } from '../format/markdown-safety.js';
import { renderRecoveryCaptures } from '../format/recovery-captures.js';
import { renderStatusCounts } from '../format/repository-state.js';
import {
  ResolvedRepoEnrichmentSchema,
  resolvedRepoEnrichmentTrailer,
  safeNoticeEnrichmentTrailer,
} from '../schemas/enrichment.js';
import {
  optionalNonBlank,
  safePathSchema,
  safeRefSchema,
  safeTextSchema,
} from '../schemas/input-schemas.js';
import {
  CommitSummarySchema,
  DiffFileStatSchema,
  RecoveryEntrySchema,
  StatusCountsSchema,
} from '../schemas/output-schemas.js';

export const gitCommitTool = tool('git_commit', {
  title: 'Git Commit',
  description:
    'Record a commit from the staged index, optionally staging `filesToStage` first in the same call. Supports `amend` (pinning the replaced commit for recovery), `fixup` or `squash` targeting an earlier commit, custom `author`, `signoff`, `noVerify`, and configured commit signing with signature read-back.',
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: false,
  },
  auth: ['tool:git:write'],
  input: z.object({
    path: optionalNonBlank(safePathSchema).describe(
      'Repository path (absolute, or relative to the active session repository). Omit to use the active repository.',
    ),
    message: optionalNonBlank(safeTextSchema.max(10_000)).describe(
      'Commit message (up to 10,000 characters). Required unless `fixup` or `amend` is set; escaped `\\n`/`\\t` sequences normalize when no real newline is present.',
    ),
    filesToStage: z
      .array(safePathSchema.describe('Repository-relative file path or pathspec to stage.'))
      .min(1)
      .optional()
      .describe('Optional repository-relative pathspecs to stage before committing.'),
    amend: z
      .boolean()
      .default(false)
      .describe(
        'Amend the current HEAD commit (keeps the previous message when `message` is omitted). Exclusive with `fixup` and `squash`.',
      ),
    allowEmpty: z
      .boolean()
      .default(false)
      .describe('Allow recording a commit with the same tree as its parent.'),
    fixup: optionalNonBlank(safeRefSchema).describe(
      'Target commit ref for `git commit --fixup=<ref>` (autosquash fixup commit; `message`, when given, becomes the body). Exclusive with `amend` and `squash`.',
    ),
    squash: optionalNonBlank(safeRefSchema).describe(
      'Target commit ref for `git commit --squash=<ref>` (`message` becomes the body). Exclusive with `amend` and `fixup`.',
    ),
    author: z
      .object({
        name: safeTextSchema.trim().min(1).describe('Commit author full name.'),
        email: z.email().describe('Commit author email address.'),
      })
      .optional()
      .describe('Override the commit author name and email for this commit.'),
    signoff: z
      .boolean()
      .default(false)
      .describe('Append a `Signed-off-by` trailer to the commit message.'),
    noVerify: z
      .boolean()
      .default(false)
      .describe('Bypass `pre-commit` and `commit-msg` git hooks (`--no-verify`).'),
  }),
  output: z.object({
    commit: CommitSummarySchema.describe('Metadata of the newly created commit.'),
    files: z
      .array(DiffFileStatSchema)
      .describe('Per-file change statistics included in the commit.'),
    signed: z
      .boolean()
      .describe('True when a cryptographic signature header was read back from the commit object.'),
    signingWarning: z
      .string()
      .optional()
      .describe(
        'Warning emitted when commit signing failed and the server fell back to an unsigned commit.',
      ),
    status: StatusCountsSchema.describe('Post-commit working-tree status counts.'),
    amended: z
      .object({
        before: z.string().describe('Full commit SHA of HEAD prior to amending.'),
      })
      .optional()
      .describe('Present when `amend: true` replaced the prior HEAD commit.'),
    recovery: z
      .array(RecoveryEntrySchema)
      .optional()
      .describe('Pinned recovery references created before amending HEAD.'),
  }),
  enrichment: {
    resolvedRepo: ResolvedRepoEnrichmentSchema.optional(),
    notice: z.string().optional().describe('Operational notice, such as amending a pushed commit.'),
  },
  enrichmentTrailer: {
    resolvedRepo: resolvedRepoEnrichmentTrailer,
    notice: safeNoticeEnrichmentTrailer,
  },
  errors: [
    {
      reason: 'no_working_directory',
      code: JsonRpcErrorCode.ValidationError,
      when: 'No repository path could be resolved from argument, session, client roots, or launch directory.',
      recovery:
        "Pass an absolute path, or call git_set_working_dir with the repository's absolute path first.",
      thrownBy: 'service',
    },
    {
      reason: 'ambiguous_working_directory',
      code: JsonRpcErrorCode.ValidationError,
      when: 'More than one client root is a git repository.',
      recovery:
        'Pass path naming one of the repositories in data.roots, or call git_set_working_dir with it.',
      thrownBy: 'service',
    },
    {
      reason: 'path_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The resolved directory does not exist.',
      recovery: 'Check the directory exists, then call git_set_working_dir with its absolute path.',
      thrownBy: 'service',
    },
    {
      reason: 'not_a_repository',
      code: JsonRpcErrorCode.NotFound,
      when: 'The resolved directory is not inside a git repository.',
      recovery:
        'Call git_init to create a repository there, or git_set_working_dir with an existing repository.',
      thrownBy: 'service',
    },
    {
      reason: 'outside_base_dir',
      code: JsonRpcErrorCode.Forbidden,
      when: 'A resolved repository or file path lies outside GIT_BASE_DIR.',
      recovery:
        'Use a path inside GIT_BASE_DIR (data.baseDir); call git_set_working_dir with a repository under it.',
      thrownBy: 'service',
    },
    {
      reason: 'embedded_repository',
      code: JsonRpcErrorCode.Forbidden,
      when: 'The path resolves to a bare repository or git directory inside the working tree of another repository, whose config could name programs for git to run.',
      recovery:
        'Use the containing repository in data.containingRepository instead, or move the embedded repository outside every working tree.',
      thrownBy: 'service',
    },
    {
      reason: 'bare_repository',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The repository is bare, so it has no working tree or index to commit from.',
      recovery:
        "Add a linked worktree with git_worktree { mode: 'add' } and pass its path, or pass path naming a non-bare clone.",
      thrownBy: 'service',
    },
    {
      reason: 'repository_locked',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Another git process held the repository lock across retries.',
      retryable: true,
      recovery:
        'Another git process is using this repository; retry shortly. If none is running and the lock is old, a crashed process left data.lockFile behind and a person must delete it.',
      thrownBy: 'service',
    },
    {
      reason: 'capture_failed',
      code: JsonRpcErrorCode.InternalError,
      when: 'Pinning the pre-amend HEAD commit failed before committing.',
      recovery:
        "Nothing was changed. Check free disk space and write access to the repository's git directory, then retry.",
      thrownBy: 'service',
    },
    {
      reason: 'nothing_to_commit',
      code: JsonRpcErrorCode.ValidationError,
      when: 'No staged changes exist and allowEmpty is false, or amend was set in a repository with no commits.',
      recovery:
        'Stage changes with git_add or pass filesToStage; in a repository with no commits, commit without amend.',
      thrownBy: 'service',
    },
    {
      reason: 'message_required',
      code: JsonRpcErrorCode.ValidationError,
      when: 'No commit message was provided without fixup or amend, or the message was empty after git cleanup.',
      recovery: 'Pass a message with text in it; only fixup and amend commits may omit message.',
      thrownBy: 'service',
    },
    {
      reason: 'fixup_conflict',
      code: JsonRpcErrorCode.ValidationError,
      when: 'More than one of fixup, squash, and amend was supplied.',
      recovery: 'Use only one of fixup, squash, or amend per git_commit call.',
      thrownBy: 'service',
    },
    {
      reason: 'ref_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The fixup or squash target ref did not resolve.',
      recovery: 'Find a valid target commit SHA with git_log and retry.',
      thrownBy: 'service',
    },
    {
      reason: 'hook_rejected',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A pre-commit, prepare-commit-msg, or commit-msg hook exited non-zero, or a reference-transaction hook refused to move the branch (its output is in data.hookOutput).',
      recovery:
        'Fix what the hook reports and retry, or pass noVerify: true to skip the pre-commit and commit-msg hooks.',
      thrownBy: 'service',
    },
    {
      reason: 'unresolved_conflicts',
      code: JsonRpcErrorCode.Conflict,
      when: 'The index still has conflicted files from a merge, cherry-pick, revert, rebase, or stash.',
      recovery:
        'List the conflicted files with git_status, resolve them and mark them resolved with git_add, then commit again.',
      thrownBy: 'service',
    },
    {
      reason: 'operation_in_progress',
      code: JsonRpcErrorCode.Conflict,
      when: 'amend was set in the middle of a merge or cherry-pick (the operation is in data.operation).',
      recovery:
        "Commit without amend to conclude the merge or cherry-pick, or abort it with git_merge or git_cherry_pick { mode: 'abort' }.",
      thrownBy: 'service',
    },
    {
      reason: 'signing_failed',
      code: JsonRpcErrorCode.ConfigurationError,
      when: 'Git config required commit signing and signing failed.',
      recovery:
        'Fix the signing setup available to the server process (user.signingKey, gpg/ssh agent), set GIT_SIGN_COMMITS=true to fall back to unsigned, or GIT_SIGN_COMMITS=false to disable signing.',
      thrownBy: 'service',
    },
    {
      reason: 'outside_repository',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A filesToStage entry resolves outside the repository.',
      recovery:
        'Pass filesToStage entries relative to the repository root that stay inside it, or set path to the repository holding those files.',
      thrownBy: 'service',
    },
    {
      reason: 'pathspec_no_match',
      code: JsonRpcErrorCode.NotFound,
      when: 'A filesToStage entry matched no files.',
      recovery: 'Check the file paths with git_status and retry.',
      thrownBy: 'service',
    },
    {
      reason: 'output_limit_exceeded',
      code: JsonRpcErrorCode.ValidationError,
      when: "Reading the new commit's file list or the post-commit status exceeded the server output buffer limit; the commit was already created.",
      recovery:
        'The commit was created; confirm it with git_log { limit: 1 } instead of committing again.',
      thrownBy: 'service',
    },
  ],
  async handler(input, ctx) {
    const repo = await resolveRepository(ctx, input.path);
    ctx.enrich({ resolvedRepo: { root: repo.root, source: repo.source } });

    const { amendedUpstreamNotice, ...result } = await commitChanges(
      repo,
      {
        ...(input.message !== undefined ? { message: input.message } : {}),
        ...(input.filesToStage !== undefined ? { filesToStage: input.filesToStage } : {}),
        amend: input.amend,
        allowEmpty: input.allowEmpty,
        ...(input.fixup !== undefined ? { fixup: input.fixup } : {}),
        ...(input.squash !== undefined ? { squash: input.squash } : {}),
        ...(input.author !== undefined ? { author: input.author } : {}),
        signoff: input.signoff,
        noVerify: input.noVerify,
      },
      ctx,
    );

    if (amendedUpstreamNotice !== undefined) {
      ctx.enrich({ notice: amendedUpstreamNotice });
    }

    return result;
  },
  format(result) {
    const { commit, status } = result;
    const lines: string[] = [
      `Committed ${safeCodeSpan(commit.shortHash)}: ${inlineSafe(commit.subject)}`,
      ...renderCommitIdentityLines(commit),
      ...renderSigningLines(result),
    ];

    if (result.amended !== undefined) {
      lines.push(`**Amended previous HEAD:** ${safeCodeSpan(result.amended.before)}`);
    }

    lines.push(
      renderStatusCounts(status),
      ...renderFileStatList(result.files),
      ...renderRecoveryCaptures(result.recovery),
    );

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
