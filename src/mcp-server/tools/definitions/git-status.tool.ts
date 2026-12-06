/**
 * @fileoverview `git_status` tool — working-tree status, upstream divergence,
 * stash count, active sequencer operation detection, and conflict suggestions.
 * @module mcp-server/tools/definitions/git-status
 */

import { nextToolSuggestionsSchema, tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { getServerConfig, isReadOnlyMode } from '@/config/server-config.js';
import {
  buildSequencerSuggestions,
  getRepositoryStatus,
} from '@/services/git/operations/shared-ops.js';
import { resolveRepository } from '@/services/git/working-directory.js';
import {
  ConflictEntrySchema,
  InProgressOperationSchema,
  inlineSafe,
  optionalNonBlank,
  ResolvedRepoEnrichmentSchema,
  resolvedRepoEnrichmentTrailer,
  safeCodeSpan,
  safeNoticeEnrichmentTrailer,
  safePathSchema,
} from '../schemas/common.js';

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
      .describe('Contextual status note, including in-progress operation notes in read-only mode.'),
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

    const status = await getRepositoryStatus(repo, ctx, {
      includeUntracked: input.includeUntracked,
    });

    const readOnly = getServerConfig().readOnly;
    let nextToolSuggestions =
      status.operation !== undefined
        ? buildSequencerSuggestions(status.operation.kind, status.conflicts, input.path)
        : [];

    if (status.operation !== undefined && readOnly) {
      nextToolSuggestions = [];
      const stepInfo =
        status.operation.step !== undefined && status.operation.total !== undefined
          ? ` (step ${status.operation.step} of ${status.operation.total})`
          : '';
      const conflictNote =
        status.conflicts.length > 0 ? ` with ${status.conflicts.length} conflicted file(s)` : '';
      ctx.enrich.notice(
        `A ${status.operation.kind} is currently in progress${stepInfo}${conflictNote}. Write operations are disabled in read-only mode.`,
      );
    }

    ctx.log.info('Repository status collected', {
      branch: status.branch,
      isClean: status.isClean,
      staged: status.staged.length,
      unstaged: status.unstaged.length,
      untracked: status.untracked.length,
      conflicts: status.conflicts.length,
      operation: status.operation?.kind,
    });

    return {
      branch: status.branch,
      head: status.head,
      ...(status.upstream !== undefined ? { upstream: status.upstream } : {}),
      ...(status.ahead !== undefined ? { ahead: status.ahead } : {}),
      ...(status.behind !== undefined ? { behind: status.behind } : {}),
      ...(status.upstreamGone !== undefined ? { upstreamGone: status.upstreamGone } : {}),
      isClean: status.isClean,
      staged: status.staged,
      unstaged: status.unstaged.map((u) => ({ path: u.path, change: u.change })),
      untracked: status.untracked,
      conflicts: status.conflicts,
      stashCount: status.stashCount,
      ...(status.operation !== undefined ? { operation: status.operation } : {}),
      nextToolSuggestions,
    };
  },

  format(result) {
    const lines: string[] = [];
    const branchText = result.branch !== null ? inlineSafe(result.branch) : '(detached HEAD)';
    const headText = result.head !== null ? safeCodeSpan(result.head) : '`(unborn)`';
    lines.push(`**Branch:** ${branchText} | **HEAD:** ${headText}`);

    if (
      result.upstream !== undefined ||
      result.ahead !== undefined ||
      result.behind !== undefined ||
      result.upstreamGone !== undefined
    ) {
      const tracking: string[] = [];
      if (result.upstream !== undefined) tracking.push(`upstream ${safeCodeSpan(result.upstream)}`);
      if (result.ahead !== undefined) tracking.push(`ahead ${result.ahead}`);
      if (result.behind !== undefined) tracking.push(`behind ${result.behind}`);
      if (result.upstreamGone !== undefined) tracking.push(`upstreamGone: ${result.upstreamGone}`);
      lines.push(`**Tracking:** ${tracking.join(', ')}`);
    }

    lines.push(`**Clean:** ${result.isClean} | **Stashes:** ${result.stashCount}`);

    if (result.operation !== undefined) {
      const op = result.operation;
      const opParts = [`kind=${op.kind}`];
      if (op.step !== undefined) opParts.push(`step=${op.step}`);
      if (op.total !== undefined) opParts.push(`total=${op.total}`);
      if (op.onto !== undefined) opParts.push(`onto=${inlineSafe(op.onto)}`);
      lines.push(`**In-progress operation:** ${opParts.join(', ')}`);
    }

    if (result.conflicts.length > 0) {
      lines.push('');
      lines.push('### Conflicts');
      for (const c of result.conflicts) {
        lines.push(`- ${safeCodeSpan(c.path)} (${c.kind})`);
      }
    }

    if (result.staged.length > 0) {
      lines.push('');
      lines.push('### Staged');
      for (const s of result.staged) {
        const fromPart = s.from !== undefined ? ` (from ${safeCodeSpan(s.from)})` : '';
        lines.push(`- [${s.change}] ${safeCodeSpan(s.path)}${fromPart}`);
      }
    }

    if (result.unstaged.length > 0) {
      lines.push('');
      lines.push('### Unstaged');
      for (const u of result.unstaged) {
        lines.push(`- [${u.change}] ${safeCodeSpan(u.path)}`);
      }
    }

    if (result.untracked.length > 0) {
      lines.push('');
      lines.push('### Untracked');
      for (const f of result.untracked) {
        lines.push(`- ${safeCodeSpan(f)}`);
      }
    }

    if (result.nextToolSuggestions.length > 0) {
      lines.push('');
      lines.push('### Next tool suggestions');
      for (const s of result.nextToolSuggestions) {
        lines.push(
          `- ${safeCodeSpan(s.toolName)} ${safeCodeSpan(JSON.stringify(s.args))} — ${inlineSafe(s.reason)}`,
        );
      }
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
