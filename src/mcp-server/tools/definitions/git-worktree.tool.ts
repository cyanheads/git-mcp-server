/**
 * @fileoverview MCP tool definition for `git_worktree` — add, remove, move, or
 * prune linked git worktrees for isolated parallel work.
 * @module mcp-server/tools/definitions/git-worktree
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { safeCodeSpan } from '@/mcp-server/tools/format/markdown-safety.js';
import { renderRecoveryCaptures } from '@/mcp-server/tools/format/recovery-captures.js';
import { renderHeadSha } from '@/mcp-server/tools/format/repository-state.js';
import { renderListSection } from '@/mcp-server/tools/format/sections.js';
import {
  ResolvedRepoEnrichmentSchema,
  resolvedRepoEnrichmentTrailer,
  safeNoticeEnrichmentTrailer,
} from '@/mcp-server/tools/schemas/enrichment.js';
import {
  optionalNonBlank,
  safeBranchOrTagNameSchema,
  safePathSchema,
  safeRefSchema,
} from '@/mcp-server/tools/schemas/input-schemas.js';
import { RecoveryEntrySchema } from '@/mcp-server/tools/schemas/output-schemas.js';
import { manageWorktree } from '@/services/git/operations/remote/manage-worktree.js';

export const gitWorktreeTool = tool('git_worktree', {
  title: 'Git Worktree',
  description:
    'Add, remove, move, or prune linked git worktrees. For concurrent branch work, create one worktree per session via mode "add" and pass that worktree path on subsequent calls to isolate index and HEAD. Use git_list_refs { kind: "worktrees" } to list existing worktrees. On mode "remove" with force true, tracked modifications and untracked files in that worktree are captured under recovery refs before deletion, while ignored files inside the removed worktree (such as build output, node_modules, or local .env files) are deleted uncaptured. All worktree paths obey GIT_BASE_DIR containment when configured.',
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: false,
  },
  auth: ['tool:git:write'],
  input: z.object({
    path: optionalNonBlank(safePathSchema).describe(
      'Repository path (absolute, or relative to the active session repository). Omit to use the active repository.',
    ),
    mode: z
      .enum(['add', 'remove', 'move', 'prune'])
      .describe(
        'Worktree operation mode: "add" requires worktreePath (optional branch, commitish, detach, lock); "remove" requires worktreePath (optional force); "move" requires worktreePath and newPath; "prune" accepts optional dryRun.',
      ),
    worktreePath: optionalNonBlank(safePathSchema).describe(
      'Target worktree path (absolute, or relative to the repository root). Required for "add", "remove", and "move".',
    ),
    branch: optionalNonBlank(safeBranchOrTagNameSchema).describe(
      'New branch name to create and check out in the added worktree (mode "add" only; cannot combine with detach). With neither branch nor commitish, git checks out a branch named after the worktree directory, creating it from HEAD when it does not exist.',
    ),
    commitish: optionalNonBlank(safeRefSchema).describe(
      'Existing branch, tag, or commit to check out or base the new branch on (mode "add" only).',
    ),
    detach: z
      .boolean()
      .optional()
      .describe('Check out commitish in detached HEAD state (mode "add" only).'),
    lock: z
      .boolean()
      .optional()
      .describe('Lock the newly added worktree immediately to prevent pruning (mode "add" only).'),
    force: z
      .boolean()
      .optional()
      .describe(
        'Force removal of a dirty worktree (mode "remove" only). Tracked and untracked changes are captured first; ignored files in that worktree are deleted uncaptured.',
      ),
    newPath: optionalNonBlank(safePathSchema).describe(
      'Destination path for the moved worktree (absolute, or relative to the repository root; required for mode "move").',
    ),
    dryRun: z
      .boolean()
      .optional()
      .describe(
        'Report prunable stale worktree entries without removing them (mode "prune" only).',
      ),
  }),
  output: z.object({
    mode: z
      .enum(['add', 'remove', 'move', 'prune'])
      .describe('Worktree operation mode that was executed.'),
    worktree: z
      .object({
        path: z.string().describe('Absolute path of the newly added worktree.'),
        head: z
          .string()
          .nullable()
          .describe(
            'Full commit SHA checked out at HEAD in the worktree, or null when its branch is unborn (the repository has no commits yet).',
          ),
        branch: z.string().optional().describe('Checked-out branch name, omitted when detached.'),
      })
      .optional()
      .describe('Created worktree metadata (present for mode "add").'),
    removed: z
      .string()
      .optional()
      .describe('Absolute path of the removed worktree (present for mode "remove").'),
    moved: z
      .object({
        from: z.string().describe('Previous absolute path of the worktree.'),
        to: z.string().describe('New absolute path of the worktree.'),
      })
      .optional()
      .describe('Previous and new worktree paths (present for mode "move").'),
    pruned: z
      .array(z.string().describe('Stale worktree path pruned or eligible for pruning.'))
      .optional()
      .describe('Worktree paths pruned (or matched in dryRun) for mode "prune".'),
    recovery: z
      .array(RecoveryEntrySchema)
      .optional()
      .describe(
        'Pinned recovery entries capturing tracked and untracked changes before forced worktree removal.',
      ),
  }),
  enrichment: {
    resolvedRepo: ResolvedRepoEnrichmentSchema.optional(),
    notice: z
      .string()
      .optional()
      .describe(
        'Guidance emitted after adding a worktree to pass its path on later calls, and a post-checkout hook that failed after the worktree was added, with its output.',
      ),
  },
  enrichmentTrailer: {
    resolvedRepo: resolvedRepoEnrichmentTrailer,
    notice: safeNoticeEnrichmentTrailer,
  },
  errors: [
    {
      reason: 'missing_field',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A field required by the chosen mode was not provided.',
      recovery:
        'Pass the required field reported in data.field for this mode, or choose another mode.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_combination',
      code: JsonRpcErrorCode.ValidationError,
      when: 'One or more fields do not apply to or conflict with the chosen mode.',
      recovery: 'Remove the conflicting fields listed in data.fields and retry the worktree call.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_ref_name',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Mode add received a branch name (or derived a branch name from the worktreePath basename) that violates git ref-format rules.',
      recovery:
        'Pass a valid git branch name without "..", whitespace, or trailing ".lock", or choose a worktreePath basename that is a valid branch name.',
      thrownBy: 'service',
    },
    {
      reason: 'worktree_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'No linked worktree exists at the specified worktreePath (the main working tree is never removed or moved).',
      recovery: 'List existing worktrees with git_list_refs { kind: "worktrees" } before retrying.',
      thrownBy: 'service',
    },
    {
      reason: 'worktree_locked',
      code: JsonRpcErrorCode.Conflict,
      when: 'Mode remove or move targeted a locked worktree (data.lockReason).',
      recovery:
        'A person must unlock the worktree with git worktree unlock before it can be removed or moved.',
      thrownBy: 'service',
    },
    {
      reason: 'ref_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'Mode add named a commitish that is not a branch, tag, or commit in the repository.',
      recovery:
        'Pass one of data.candidates as commitish when present. Otherwise check the name with git_list_refs { kind: "branches", scope: "all" } or { kind: "tags" }, or omit commitish to start from HEAD.',
      thrownBy: 'service',
    },
    {
      reason: 'ambiguous_branch',
      code: JsonRpcErrorCode.Conflict,
      when: 'Mode add named a commitish that is no local branch and matches a branch on several remotes (data.candidates), with no checkout.defaultRemote to choose one.',
      recovery:
        'Call git_worktree again with branch set to data.target and commitish set to one of data.candidates; that creates the local branch from the one you pick.',
      thrownBy: 'service',
    },
    {
      reason: 'branch_exists',
      code: JsonRpcErrorCode.Conflict,
      when: 'Mode add requested creating a branch name that already exists.',
      recovery: 'Pass that branch name as commitish to check it out, or pick a new branch name.',
      thrownBy: 'service',
    },
    {
      reason: 'branch_checked_out',
      code: JsonRpcErrorCode.Conflict,
      when: 'Mode add attempted to check out a branch already active in another worktree.',
      recovery: 'Pass detach true with that commitish, or create and check out a separate branch.',
      thrownBy: 'service',
    },
    {
      reason: 'worktree_dirty',
      code: JsonRpcErrorCode.Conflict,
      when: 'Mode remove targeted a worktree with uncommitted or untracked changes without force.',
      recovery:
        'Commit or stash changes inside that worktree, or pass force true (tracked and untracked changes are captured first; ignored files are deleted).',
      thrownBy: 'service',
    },
    {
      reason: 'worktree_has_submodules',
      code: JsonRpcErrorCode.Conflict,
      when: 'Mode remove without force, or mode move, targeted a worktree with checked-out submodules, which git refuses to remove or move.',
      recovery:
        'Pass force true to remove it (its submodule checkouts are deleted uncaptured); git never moves such a worktree, so remove it and add a new one at newPath instead.',
      thrownBy: 'service',
    },
    {
      reason: 'path_exists',
      code: JsonRpcErrorCode.Conflict,
      when: 'The target worktreePath for add or newPath for move already exists on disk.',
      recovery: 'Choose a destination path that does not already exist on disk.',
      thrownBy: 'service',
    },
    {
      reason: 'nested_repository',
      code: JsonRpcErrorCode.Conflict,
      when: 'The worktree to remove holds a nested repository that is not ignored (data.paths, relative to the worktree), which a recovery capture cannot hold; the worktree was not removed.',
      recovery:
        'Move the nested repositories in data.paths outside the worktree, or delete them if they are not needed, then retry.',
      thrownBy: 'service',
    },
    {
      reason: 'capture_failed',
      code: JsonRpcErrorCode.InternalError,
      when: 'Pre-removal recovery capture failed; the worktree was not removed.',
      recovery:
        'Nothing was changed. Check free disk space and write access to the repository git directory, then retry.',
      thrownBy: 'service',
    },
    {
      reason: 'no_working_directory',
      code: JsonRpcErrorCode.ValidationError,
      when: 'No repository path could be resolved from arguments, session, client roots, or launch directory.',
      recovery:
        'Pass an absolute path, or call git_set_working_dir with the repository path first.',
      thrownBy: 'service',
    },
    {
      reason: 'ambiguous_working_directory',
      code: JsonRpcErrorCode.ValidationError,
      when: 'More than one MCP client root resolves to a git repository.',
      recovery:
        'Pass path naming one of the repositories in data.roots, or call git_set_working_dir.',
      thrownBy: 'service',
    },
    {
      reason: 'path_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The resolved repository path does not exist on disk.',
      recovery:
        'Check that the directory exists, then call git_set_working_dir with its absolute path.',
      thrownBy: 'service',
    },
    {
      reason: 'not_a_repository',
      code: JsonRpcErrorCode.NotFound,
      when: 'The resolved path exists but is not inside a git repository.',
      recovery:
        'Call git_init to create a repository there, or git_set_working_dir with an existing one.',
      thrownBy: 'service',
    },
    {
      reason: 'outside_base_dir',
      code: JsonRpcErrorCode.Forbidden,
      when: 'The repository path or a worktree target path resolves outside GIT_BASE_DIR.',
      recovery: 'Use paths inside GIT_BASE_DIR shown in data.baseDir.',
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
      reason: 'output_limit_exceeded',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Git output exceeded the server output buffer limit.',
      recovery:
        'Remove or prune linked worktrees the repository no longer needs, then retry the call.',
      thrownBy: 'service',
    },
    {
      reason: 'repository_locked',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Another git process held the repository lock through the retry window.',
      retryable: true,
      recovery:
        'Another git process is using this repository; retry shortly. If none is running and the lock is old, a crashed process left data.lockFile behind and a person must delete it.',
      thrownBy: 'service',
    },
    {
      reason: 'hook_rejected',
      code: JsonRpcErrorCode.ValidationError,
      when: 'mode "add" was stopped by a git hook (data.hook, with its output in data.hookOutput). No worktree was added; the message says whether branch was created.',
      recovery:
        'Fix what data.hookOutput reports, then add the worktree again, passing a branch that was already created as commitish.',
      thrownBy: 'service',
    },
  ],

  handler(input, ctx) {
    return manageWorktree(input, ctx);
  },

  format: (result) => {
    const lines: string[] = [`Worktree (${result.mode})`];

    if (result.worktree !== undefined) {
      lines.push(`**Path:** ${safeCodeSpan(result.worktree.path)}`);
      lines.push(`**HEAD:** ${renderHeadSha(result.worktree.head)}`);
      if (result.worktree.branch !== undefined) {
        lines.push(`**Branch:** ${safeCodeSpan(result.worktree.branch)}`);
      }
    }

    if (result.removed !== undefined) {
      lines.push(`**Removed:** ${safeCodeSpan(result.removed)}`);
    }

    if (result.moved !== undefined) {
      lines.push(
        `**Moved:** ${safeCodeSpan(result.moved.from)} -> ${safeCodeSpan(result.moved.to)}`,
      );
    }

    if (result.pruned !== undefined) {
      lines.push(
        ...renderListSection(
          'Pruned',
          result.pruned.map((p) => `- ${safeCodeSpan(p)}`),
          'none',
        ),
      );
    }

    lines.push(...renderRecoveryCaptures(result.recovery));

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
