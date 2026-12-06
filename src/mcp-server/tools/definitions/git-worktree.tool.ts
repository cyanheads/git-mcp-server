/**
 * @fileoverview MCP tool definition for `git_worktree` — add, remove, move, or
 * prune linked git worktrees for isolated parallel work.
 * @module mcp-server/tools/definitions/git-worktree
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  inlineSafe,
  optionalNonBlank,
  RecoveryEntrySchema,
  ResolvedRepoEnrichmentSchema,
  resolvedRepoEnrichmentTrailer,
  safeBranchOrTagNameSchema,
  safeCodeSpan,
  safeNoticeEnrichmentTrailer,
  safePathSchema,
  safeRefSchema,
} from '@/mcp-server/tools/schemas/common.js';
import { manageWorktree } from '@/services/git/operations/remote-ops.js';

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
      'New branch name to create and check out in the added worktree (mode "add" only; cannot combine with detach).',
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
        head: z.string().describe('Full commit SHA checked out at HEAD in the worktree.'),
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
      .describe('Guidance emitted after adding a worktree to pass its path on later calls.'),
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
      reason: 'worktree_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'No linked worktree exists at the specified worktreePath.',
      recovery: 'List existing worktrees with git_list_refs { kind: "worktrees" } before retrying.',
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
      reason: 'path_exists',
      code: JsonRpcErrorCode.Conflict,
      when: 'The target worktreePath for add or newPath for move already exists on disk.',
      recovery: 'Choose a destination path that does not already exist on disk.',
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
      reason: 'output_limit_exceeded',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Git output exceeded the server output buffer limit.',
      recovery:
        'Inspect linked worktrees with git_list_refs { kind: "worktrees" } and a smaller limit before retrying.',
      thrownBy: 'service',
    },
    {
      reason: 'repository_locked',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Another git process held the repository lock through the retry window.',
      retryable: true,
      recovery:
        'Wait for the other git process to finish and retry, or have a person inspect data.lockFile.',
      thrownBy: 'service',
    },
  ],

  handler(input, ctx) {
    return manageWorktree(input, ctx);
  },

  format: (result) => {
    const lines: string[] = [`## Git Worktree (${inlineSafe(result.mode)})`];

    if (result.worktree !== undefined) {
      lines.push(`**Path:** ${safeCodeSpan(result.worktree.path)}`);
      lines.push(`**HEAD:** ${safeCodeSpan(result.worktree.head)}`);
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
      if (result.pruned.length === 0) {
        lines.push('**Pruned:** none');
      } else {
        lines.push(`**Pruned (${result.pruned.length}):**`);
        for (const p of result.pruned) {
          lines.push(`- ${safeCodeSpan(p)}`);
        }
      }
    }

    if (result.recovery !== undefined && result.recovery.length > 0) {
      lines.push('**Recovery Captures:**');
      for (const rec of result.recovery) {
        const pathNote =
          rec.paths !== undefined && rec.paths.length > 0
            ? ` — paths: ${rec.paths.map((p) => safeCodeSpan(p)).join(', ')}`
            : '';
        lines.push(
          `- ${safeCodeSpan(rec.ref)} (${inlineSafe(rec.kind)}, ${safeCodeSpan(rec.hash)})${pathNote}`,
        );
      }
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
