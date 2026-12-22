/**
 * @fileoverview `git_stash` tool definition — push, pop, apply, drop, or clear
 * stash entries with flat multi-mode validation, recovery pinning for dropped
 * stashes and at-risk paths, and structured conflict handling.
 * @module mcp-server/tools/definitions/git-stash
 */

import { nextToolSuggestionsSchema, tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { stashOperation } from '@/services/git/operations/local-write/stash-operation.js';
import { resolveRepository } from '@/services/git/working-directory.js';
import { renderNextToolSuggestions } from '../format/next-tool-suggestions.js';
import { renderRecoveryCaptures } from '../format/recovery-captures.js';
import {
  renderConflicts,
  renderStashEntry,
  renderStatusCounts,
} from '../format/repository-state.js';
import { renderListSection } from '../format/sections.js';
import {
  ResolvedRepoEnrichmentSchema,
  resolvedRepoEnrichmentTrailer,
  safeNoticeEnrichmentTrailer,
} from '../schemas/enrichment.js';
import {
  optionalNonBlank,
  safePathSchema,
  safePositionalString,
  safeTextSchema,
} from '../schemas/input-schemas.js';
import {
  ConflictEntrySchema,
  RecoveryEntrySchema,
  StatusCountsSchema,
} from '../schemas/output-schemas.js';

const StashSummarySchema = z
  .object({
    selector: z.string().describe('Stash selector (for example `stash@{0}`) or commit hash.'),
    hash: z.string().describe('Full commit SHA of the stash entry.'),
    message: z.string().describe('Description recorded for the stash entry.'),
  })
  .describe('Stash entry created or applied.');

const DroppedStashSchema = z
  .object({
    selector: z.string().describe('Selector of the dropped stash entry.'),
    hash: z.string().describe('Full commit SHA pinned for recovery.'),
  })
  .describe('Dropped stash entry (pinned under recovery).');

export const gitStashTool = tool('git_stash', {
  title: 'Git Stash',
  description:
    'Save, apply, pop, drop, or clear git stash entries. Use `git_list_refs { kind: "stashes" }` to list stashes. Dropped stashes (from `drop`, `clear`, or clean `pop`) and at-risk untracked/ignored paths are pinned under recovery before mutating; conflicts on `pop`/`apply` are returned structurally with the stash entry kept.',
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
      .enum(['push', 'pop', 'apply', 'drop', 'clear'])
      .describe(
        'Stash action: `push` (optional: `message`, `includeUntracked`, `keepIndex`, `paths`), `pop` or `apply` (optional: `stash`, `restoreIndex`), `drop` (optional: `stash`), `clear` (no mode-specific fields).',
      ),
    message: optionalNonBlank(safeTextSchema.max(1000)).describe(
      'Optional description for `mode: "push"`.',
    ),
    includeUntracked: z
      .boolean()
      .optional()
      .describe('For `mode: "push"`, include untracked files (`--include-untracked`).'),
    keepIndex: z
      .boolean()
      .optional()
      .describe('For `mode: "push"`, leave staged changes in the index (`--keep-index`).'),
    paths: z
      .array(safePathSchema.describe('Repository-relative file path or pathspec to stash.'))
      .min(1)
      .optional()
      .describe('For `mode: "push"`, limit stashing to these repository-relative pathspecs.'),
    stash: optionalNonBlank(safePositionalString).describe(
      'For `pop`, `apply`, or `drop`: stash selector (default `stash@{0}`; bare integer `n` normalizes to `stash@{n}`; `apply` also accepts the hash of a `stash` or `files` recovery capture).',
    ),
    restoreIndex: z
      .boolean()
      .optional()
      .describe('For `pop` or `apply`, also restore staged index state (`--index`).'),
  }),
  output: z.object({
    mode: z.enum(['push', 'pop', 'apply', 'drop', 'clear']).describe('Stash mode executed.'),
    stash: StashSummarySchema.optional().describe(
      'Stash entry created by `push` or applied by `pop`/`apply`.',
    ),
    dropped: z
      .array(DroppedStashSchema)
      .optional()
      .describe('Stash entries removed by `drop`, `clear`, or clean `pop`.'),
    recovery: z
      .array(RecoveryEntrySchema)
      .optional()
      .describe('Pinned recovery captures for dropped stash commits or at-risk files.'),
    conflicts: z
      .array(ConflictEntrySchema)
      .optional()
      .describe('Conflicted files when `pop` or `apply` encountered merge conflicts.'),
    nextToolSuggestions: nextToolSuggestionsSchema.describe(
      'Pre-filled follow-up calls when `pop` or `apply` produced conflicts (empty otherwise).',
    ),
    status: StatusCountsSchema.describe('Post-operation working-tree status counts.'),
  }),
  enrichment: {
    resolvedRepo: ResolvedRepoEnrichmentSchema.optional(),
    notice: z
      .string()
      .optional()
      .describe('Operational notice (for example stash kept on conflict).'),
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
      when: 'The repository is bare, so it has no working tree for stash operations.',
      recovery:
        "Add a linked worktree with git_worktree { mode: 'add' } and pass its path, or pass path naming a non-bare clone.",
      thrownBy: 'service',
    },
    {
      reason: 'outside_repository',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A paths entry resolves outside the repository.',
      recovery:
        'Pass paths relative to the repository root that stay inside it, or set path to the repository holding those files.',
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
      when: 'push, pop, or apply would delete or overwrite files in a nested repository (data.paths), which a recovery capture cannot hold.',
      recovery:
        'Move the nested repositories in data.paths outside this working tree, or delete them if they are not needed, then retry.',
      thrownBy: 'service',
    },
    {
      reason: 'capture_failed',
      code: JsonRpcErrorCode.InternalError,
      when: 'Capturing stash commits or at-risk paths failed before mutating.',
      recovery:
        "Nothing was changed. Check free disk space and write access to the repository's git directory, then retry.",
      thrownBy: 'service',
    },
    {
      reason: 'invalid_combination',
      code: JsonRpcErrorCode.ValidationError,
      when: 'One or more supplied fields do not apply to the selected stash mode.',
      recovery: 'Remove the fields in data.fields because they do not apply to this mode.',
      thrownBy: 'service',
    },
    {
      reason: 'no_local_changes',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Mode push was called with nothing to stash.',
      recovery: 'Nothing to stash; check working-tree state with git_status.',
      thrownBy: 'service',
    },
    {
      reason: 'no_commits',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Mode push was called on a branch with no commits yet; a stash records changes against a HEAD commit.',
      recovery:
        "Make a first commit with git_commit (filesToStage limits it to chosen files), then call git_stash { mode: 'push' } again.",
      thrownBy: 'service',
    },
    {
      reason: 'pathspec_no_match',
      code: JsonRpcErrorCode.NotFound,
      when: 'Mode push was given paths that match no tracked file.',
      recovery:
        'Check the paths against git_status; pass includeUntracked: true to stash untracked files.',
      thrownBy: 'service',
    },
    {
      reason: 'stash_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The requested stash entry does not exist, or the hash passed to apply is not a stash-shaped commit.',
      recovery: "List available stash entries with git_list_refs { kind: 'stashes' }.",
      thrownBy: 'service',
    },
    {
      reason: 'local_changes_conflict',
      code: JsonRpcErrorCode.Conflict,
      when: 'Applying or popping the stash would overwrite uncommitted local changes.',
      recovery: 'Commit or stash the current local changes first, then apply the stash again.',
      thrownBy: 'service',
    },
  ],
  async handler(input, ctx) {
    const repo = await resolveRepository(ctx, input.path);
    ctx.enrich({ resolvedRepo: { root: repo.root, source: repo.source } });

    const { conflictNotice, ...result } = await stashOperation(
      repo,
      {
        mode: input.mode,
        ...(input.path !== undefined ? { path: input.path } : {}),
        ...(input.message !== undefined ? { message: input.message } : {}),
        ...(input.includeUntracked !== undefined
          ? { includeUntracked: input.includeUntracked }
          : {}),
        ...(input.keepIndex !== undefined ? { keepIndex: input.keepIndex } : {}),
        ...(input.paths !== undefined ? { paths: input.paths } : {}),
        ...(input.stash !== undefined ? { stash: input.stash } : {}),
        ...(input.restoreIndex !== undefined ? { restoreIndex: input.restoreIndex } : {}),
      },
      ctx,
    );

    if (conflictNotice !== undefined) {
      ctx.enrich({ notice: conflictNotice });
    }

    return result;
  },
  format(result) {
    const lines: string[] = [`Stash (${result.mode})`, renderStatusCounts(result.status)];

    if (result.stash !== undefined) {
      lines.push(`**Entry:** ${renderStashEntry(result.stash)}`);
    }

    lines.push(
      ...renderListSection(
        'Dropped',
        (result.dropped ?? []).map((item) => `- ${renderStashEntry(item)}`),
      ),
      ...renderConflicts(result.conflicts),
      ...renderRecoveryCaptures(result.recovery),
      ...renderNextToolSuggestions(result.nextToolSuggestions),
    );

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
