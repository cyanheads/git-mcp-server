/**
 * @fileoverview `git_switch` tool definition — switch branches, create and
 * switch to a new branch, or detach HEAD at a commit without discarding local
 * changes, capturing at-risk untracked/ignored files first.
 * @module mcp-server/tools/definitions/git-switch
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { switchBranch } from '@/services/git/operations/local-write/switch-branch.js';
import { resolveRepository } from '@/services/git/working-directory.js';
import { renderCommitLine } from '../format/commits.js';
import { safeCodeSpan } from '../format/markdown-safety.js';
import { renderRecoveryCaptures } from '../format/recovery-captures.js';
import {
  renderBranchName,
  renderHeadSha,
  renderTracking,
  renderWorkingTreeCounts,
} from '../format/repository-state.js';
import { renderListSection } from '../format/sections.js';
import {
  ResolvedRepoEnrichmentSchema,
  resolvedRepoEnrichmentTrailer,
  safeNoticeEnrichmentTrailer,
} from '../schemas/enrichment.js';
import {
  nonNegativeIntSchema,
  optionalNonBlank,
  safePathSchema,
  safeRefSchema,
} from '../schemas/input-schemas.js';
import { RecoveryEntrySchema } from '../schemas/output-schemas.js';

const SwitchCommitSchema = z
  .object({
    hash: z.string().describe('Full commit SHA.'),
    shortHash: z.string().describe('Abbreviated commit SHA.'),
    subject: z.string().describe('Commit subject line.'),
    author: z.string().describe('Author name.'),
    date: z.string().describe('ISO 8601 author timestamp.'),
  })
  .describe('Recent commit on the switched-to HEAD.');

export const gitSwitchTool = tool('git_switch', {
  title: 'Git Switch',
  description:
    'Switch to an existing local or remote-tracking branch, create and switch to a new branch (`create: true`), or detach HEAD (`detach: true`). Never uses force: conflicting local changes fail safely, and any untracked/ignored files that would be overwritten are pinned under recovery first.',
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  auth: ['tool:git:write'],
  input: z.object({
    path: optionalNonBlank(safePathSchema).describe(
      'Repository path (absolute, or relative to the active session repository). Omit to use the active repository.',
    ),
    target: safeRefSchema.describe(
      'Branch name to switch to, new branch name when `create` is true, or any commit-ish when `detach` is true.',
    ),
    create: z
      .boolean()
      .default(false)
      .describe(
        'Create a new branch named `target` and switch to it (`--create`). Exclusive with `detach`.',
      ),
    startPoint: optionalNonBlank(safeRefSchema).describe(
      'Optional starting commit or branch when `create` is true.',
    ),
    detach: z
      .boolean()
      .default(false)
      .describe('Detach HEAD at `target` (`--detach`). Exclusive with `create`.'),
    track: z
      .boolean()
      .optional()
      .describe(
        'When `create` is true from a remote-tracking branch, explicitly enable or disable upstream tracking.',
      ),
  }),
  output: z.object({
    branch: z
      .string()
      .nullable()
      .describe('Active branch name after switching, or null when detached.'),
    head: z
      .string()
      .describe(
        'Full commit SHA of HEAD after switching, or an empty string when the new branch has no commits yet.',
      ),
    previousBranch: z
      .string()
      .optional()
      .describe('Previous branch name before switching (omitted if previously detached).'),
    created: z.boolean().describe('True when a new branch was created.'),
    upstream: z.string().optional().describe('Configured upstream tracking branch, if any.'),
    snapshot: z
      .object({
        isClean: z.boolean().describe('True when the working tree has no pending changes.'),
        stagedCount: nonNegativeIntSchema().describe('Number of staged entries.'),
        unstagedCount: nonNegativeIntSchema().describe('Number of unstaged tracked modifications.'),
        recentCommits: z
          .array(SwitchCommitSchema)
          .describe('Up to 3 most recent commits reachable from the new HEAD.'),
      })
      .describe('Post-switch repository orientation snapshot.'),
    recovery: z
      .array(RecoveryEntrySchema)
      .optional()
      .describe(
        'Pinned recovery captures for at-risk untracked/ignored paths overwritten on switch.',
      ),
  }),
  enrichment: {
    resolvedRepo: ResolvedRepoEnrichmentSchema.optional(),
    notice: z
      .string()
      .optional()
      .describe('Says that the post-checkout hook failed after the switch, with its output.'),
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
      when: 'The resolved repository lies outside GIT_BASE_DIR.',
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
      when: 'The repository is bare, so it has no working tree to switch branches in.',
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
      reason: 'nested_repository',
      code: JsonRpcErrorCode.Conflict,
      when: 'Switching would delete or overwrite files in a nested repository (data.paths), which a recovery capture cannot hold.',
      recovery:
        'Move the nested repositories in data.paths outside this working tree, or delete them if they are not needed, then retry.',
      thrownBy: 'service',
    },
    {
      reason: 'capture_failed',
      code: JsonRpcErrorCode.InternalError,
      when: 'Capturing at-risk untracked or ignored files failed before switching.',
      recovery:
        "Nothing was changed. Check free disk space and write access to the repository's git directory, then retry.",
      thrownBy: 'service',
    },
    {
      reason: 'branch_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'No local or matching remote branch was found, or target names a remote-tracking branch, tag, or commit without create or detach.',
      recovery:
        "List branches with git_list_refs { kind: 'branches', scope: 'all' }. For a remote-tracking name such as origin/topic, call git_switch { target: 'topic', create: true, startPoint: 'origin/topic', track: true }; otherwise pass create: true for a new branch, or detach: true for a tag or commit.",
      thrownBy: 'service',
    },
    {
      reason: 'ambiguous_branch',
      code: JsonRpcErrorCode.Conflict,
      when: 'target is no local branch and matches a branch on several remotes (data.candidates), with no checkout.defaultRemote to choose one.',
      recovery:
        'Call git_switch again with the same target plus create: true, startPoint set to one of data.candidates, and track: true; that creates the local branch from the one you pick.',
      thrownBy: 'service',
    },
    {
      reason: 'ref_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'startPoint (with create) or target (with detach) does not resolve to a commit (data.ref).',
      recovery:
        "Pass one of data.candidates when present. Otherwise check the name in data.ref with git_list_refs { kind: 'branches', scope: 'all' } or git_log, then retry with a commit that exists.",
      thrownBy: 'service',
    },
    {
      reason: 'branch_exists',
      code: JsonRpcErrorCode.Conflict,
      when: 'create: true named an existing branch, or a name an existing branch blocks (`a` blocks `a/b`).',
      recovery: 'Switch to the existing branch without create: true, or pick another branch name.',
      thrownBy: 'service',
    },
    {
      reason: 'branch_checked_out',
      code: JsonRpcErrorCode.Conflict,
      when: 'target names a branch already checked out in another worktree (data.branch).',
      recovery:
        "Work in the worktree that has data.branch checked out (git_list_refs { kind: 'worktrees' } lists it), or here pass detach: true, or create: true with startPoint set to data.branch for a separate branch.",
      thrownBy: 'service',
    },
    {
      reason: 'local_changes_conflict',
      code: JsonRpcErrorCode.Conflict,
      when: 'Switching would overwrite uncommitted local changes.',
      recovery:
        "Stash them with git_stash { mode: 'push' } or discard them with git_restore { paths: data.paths, target: 'worktree' }, then switch again.",
      thrownBy: 'service',
    },
    {
      reason: 'operation_in_progress',
      code: JsonRpcErrorCode.Conflict,
      when: 'A merge, rebase, cherry-pick, or revert is currently in progress.',
      recovery:
        'Finish or abort the in-progress operation first; git_status shows which one is active.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_combination',
      code: JsonRpcErrorCode.ValidationError,
      when: 'create was combined with detach, or startPoint/track was passed without create.',
      recovery:
        'Use create for a new branch or detach for a commit, not both, and pass startPoint/track only with create.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_ref_name',
      code: JsonRpcErrorCode.ValidationError,
      when: 'create: true was given a target branch name that violates git ref-format rules (for example whitespace, "..", ".lock", "~", or "^").',
      recovery:
        'Choose a valid git branch name without "..", whitespace, control characters, or trailing ".lock" and retry.',
      thrownBy: 'service',
    },
    {
      reason: 'hook_rejected',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A git hook stopped the switch or moved HEAD away again (data.hook, with its output in data.hookOutput); the message says what the switch left behind.',
      recovery:
        'Fix what data.hookOutput reports, check git_status for files the switch already wrote, then switch again.',
      thrownBy: 'service',
    },
  ],
  async handler(input, ctx) {
    const repo = await resolveRepository(ctx, input.path);
    ctx.enrich({ resolvedRepo: { root: repo.root, source: repo.source } });
    return switchBranch(
      repo,
      {
        target: input.target,
        create: input.create,
        detach: input.detach,
        ...(input.startPoint !== undefined ? { startPoint: input.startPoint } : {}),
        ...(input.track !== undefined ? { track: input.track } : {}),
      },
      ctx,
    );
  },
  format(result) {
    const lines: string[] = [
      `Switched to ${renderBranchName(result.branch)} (${renderHeadSha(result.head)})`,
      `**Created:** ${result.created}`,
    ];
    if (result.previousBranch !== undefined) {
      lines.push(`**Previous branch:** ${safeCodeSpan(result.previousBranch)}`);
    }
    lines.push(
      ...renderTracking({ upstream: result.upstream }),
      renderWorkingTreeCounts(result.snapshot),
      ...renderListSection('Recent commits', result.snapshot.recentCommits.map(renderCommitLine)),
      ...renderRecoveryCaptures(result.recovery),
    );
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
