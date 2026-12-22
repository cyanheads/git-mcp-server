/**
 * @fileoverview `git_status` tool — working-tree status, upstream divergence,
 * stash count, active sequencer operation detection, and conflict suggestions.
 * @module mcp-server/tools/definitions/git-status
 */

import { nextToolSuggestionsSchema, tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { getServerConfig, isReadOnlyMode } from '@/config/server-config.js';
import { buildSequencerSuggestions } from '@/services/git/operations/next-tool-suggestions.js';
import { getRepositoryStatus } from '@/services/git/operations/repository-status.js';
import { resolveRepository } from '@/services/git/working-directory.js';
import { renderChangeEntry } from '../format/diff-file-stats.js';
import { safeCodeSpan } from '../format/markdown-safety.js';
import { renderNextToolSuggestions } from '../format/next-tool-suggestions.js';
import {
  renderBranchHead,
  renderConflicts,
  renderInProgressOperation,
  renderTracking,
} from '../format/repository-state.js';
import { renderListSection, spaced } from '../format/sections.js';
import {
  ResolvedRepoEnrichmentSchema,
  resolvedRepoEnrichmentTrailer,
  safeNoticeEnrichmentTrailer,
} from '../schemas/enrichment.js';
import { optionalNonBlank, safePathSchema } from '../schemas/input-schemas.js';
import { ConflictEntrySchema, InProgressOperationSchema } from '../schemas/output-schemas.js';

const FileChangeEnum = z
  .enum(['added', 'modified', 'deleted', 'renamed', 'copied', 'type-changed'])
  .describe('Normalized change kind.');

const StagedEntrySchema = z
  .object({
    path: z.string().describe('Repository-relative path of the staged file.'),
    change: FileChangeEnum,
    from: z.string().optional().describe('Original path when renamed or copied.'),
  })
  .describe('Single staged change entry.');

const UnstagedEntrySchema = z
  .object({
    path: z.string().describe('Repository-relative path of the modified file.'),
    change: FileChangeEnum,
  })
  .describe('Single unstaged change entry.');

const NOT_A_REPO_RECOVERY = isReadOnlyMode()
  ? 'Call git_set_working_dir with an existing repository.'
  : 'Call git_init to create a repository there, or git_set_working_dir with an existing repository.';

export const gitStatusTool = tool('git_status', {
  title: 'Git Status',
  description:
    'Inspect working-tree status, branch and upstream divergence, stash count, conflicted files, and any merge, rebase, cherry-pick, or revert currently in progress. Read-only and lock-free; never refreshes the index or contends for repository locks.',
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  auth: ['tool:git:read'],
  input: z.object({
    path: optionalNonBlank(safePathSchema).describe(
      'Repository path (absolute, or relative to the session repository). Omit to use the session repository, client roots, or launch directory.',
    ),
    includeUntracked: z
      .boolean()
      .default(true)
      .describe('When false, omits untracked files from output and from the isClean calculation.'),
  }),
  output: z.object({
    branch: z.string().nullable().describe('Current branch name, or null when detached.'),
    head: z.string().nullable().describe('Current HEAD commit SHA, or null in an unborn repo.'),
    upstream: z.string().optional().describe('Upstream tracking branch, if configured.'),
    ahead: z.number().int().min(0).optional().describe('Commits ahead of upstream.'),
    behind: z.number().int().min(0).optional().describe('Commits behind upstream.'),
    upstreamGone: z
      .boolean()
      .optional()
      .describe('True when the configured upstream branch no longer exists on the remote.'),
    isClean: z
      .boolean()
      .describe(
        'True when staged, unstaged, conflicts, and (when includeUntracked is true) untracked are all empty.',
      ),
    staged: z.array(StagedEntrySchema).describe('Staged index changes ready for commit.'),
    unstaged: z.array(UnstagedEntrySchema).describe('Unstaged modifications to tracked files.'),
    untracked: z
      .array(z.string().describe('Repository-relative untracked file path.'))
      .describe('Untracked files in the working tree (empty when includeUntracked is false).'),
    conflicts: z
      .array(ConflictEntrySchema)
      .describe('Unmerged conflicted paths requiring resolution.'),
    stashCount: z.number().int().min(0).describe('Total entries in refs/stash.'),
    operation: InProgressOperationSchema.optional().describe(
      'Active merge, rebase, cherry-pick, or revert operation, if any.',
    ),
    nextToolSuggestions: nextToolSuggestionsSchema,
  }),
  enrichment: {
    resolvedRepo: ResolvedRepoEnrichmentSchema.optional(),
    notice: z
      .string()
      .optional()
      .describe(
        'Contextual status note: directories git could not read, and in-progress operation notes in read-only mode.',
      ),
  },
  enrichmentTrailer: {
    resolvedRepo: resolvedRepoEnrichmentTrailer,
    notice: safeNoticeEnrichmentTrailer,
  },
  errors: [
    {
      reason: 'no_working_directory',
      code: JsonRpcErrorCode.ValidationError,
      when: 'No path, session repository, client root, or launch repository resolved.',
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
      when: 'The resolved path does not exist.',
      recovery: 'Check the directory exists, then call git_set_working_dir with its absolute path.',
      thrownBy: 'service',
    },
    {
      reason: 'not_a_repository',
      code: JsonRpcErrorCode.NotFound,
      when: 'The path exists but is not inside a git repository.',
      recovery: NOT_A_REPO_RECOVERY,
      thrownBy: 'service',
    },
    {
      reason: 'outside_base_dir',
      code: JsonRpcErrorCode.Forbidden,
      when: 'The resolved real path lies outside GIT_BASE_DIR.',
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
      reason: 'output_limit_exceeded',
      code: JsonRpcErrorCode.ValidationError,
      when: 'git status output exceeded the server output buffer limit.',
      recovery:
        'Retry git_status with includeUntracked: false to exclude large untracked trees, or inspect subdirectories with git_diff.',
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    const repo = await resolveRepository(ctx, input.path);
    ctx.enrich({ resolvedRepo: { root: repo.root, source: repo.source } });

    const { unreadNotice, ...status } = await getRepositoryStatus(repo, ctx, {
      includeUntracked: input.includeUntracked,
    });

    const { operation, conflicts } = status;
    const notices = unreadNotice === undefined ? [] : [unreadNotice];
    // Read-only mode registers no continue/abort tools to suggest, so it reports the operation in a notice instead.
    const readOnly = getServerConfig().readOnly;
    if (operation !== undefined && readOnly) {
      const stepInfo =
        operation.step !== undefined && operation.total !== undefined
          ? ` (step ${operation.step} of ${operation.total})`
          : '';
      const conflictNote =
        conflicts.length > 0 ? ` with ${conflicts.length} conflicted file(s)` : '';
      notices.push(
        `A ${operation.kind} is currently in progress${stepInfo}${conflictNote}. Write operations are disabled in read-only mode.`,
      );
    }
    if (notices.length > 0) ctx.enrich.notice(notices.join(' '));
    const nextToolSuggestions =
      operation !== undefined && !readOnly
        ? buildSequencerSuggestions(operation.kind, conflicts, input.path)
        : [];

    ctx.log.info('Repository status collected', {
      branch: status.branch,
      isClean: status.isClean,
      staged: status.staged.length,
      unstaged: status.unstaged.length,
      untracked: status.untracked.length,
      conflicts: conflicts.length,
      operation: operation?.kind,
    });

    return {
      ...status,
      unstaged: status.unstaged.map((u) => ({ path: u.path, change: u.change })),
      nextToolSuggestions,
    };
  },

  format(result) {
    const lines: string[] = [renderBranchHead(result), ...renderTracking(result)];

    lines.push(`**Clean:** ${result.isClean} | **Stashes:** ${result.stashCount}`);

    if (result.operation !== undefined) {
      lines.push(renderInProgressOperation(result.operation));
    }

    lines.push(
      ...spaced(renderConflicts(result.conflicts)),
      ...spaced(renderListSection('Staged', result.staged.map(renderChangeEntry))),
      ...spaced(renderListSection('Unstaged', result.unstaged.map(renderChangeEntry))),
      ...spaced(
        renderListSection(
          'Untracked',
          result.untracked.map((f) => `- ${safeCodeSpan(f)}`),
        ),
      ),
      ...spaced(renderNextToolSuggestions(result.nextToolSuggestions)),
    );

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
