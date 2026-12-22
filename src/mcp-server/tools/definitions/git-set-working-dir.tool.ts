/**
 * @fileoverview `git_set_working_dir` tool — sets or clears the session
 * repository root and returns a best-effort orientation snapshot.
 * @module mcp-server/tools/definitions/git-set-working-dir
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { isReadOnlyMode } from '@/config/server-config.js';
import { gatherRepoSnapshot } from '@/services/git/operations/repo-snapshot.js';
import {
  hasSessionStorage,
  resolveRepository,
  setSessionWorkingDir,
} from '@/services/git/working-directory.js';
import { renderCommitLine, renderTagLine } from '../format/commits.js';
import { inlineSafe, safeCodeSpan } from '../format/markdown-safety.js';
import {
  renderBranchHead,
  renderInProgressOperation,
  renderRemoteSummary,
  renderTracking,
  renderWorkingTreeCounts,
} from '../format/repository-state.js';
import { renderListSection, spaced } from '../format/sections.js';
import {
  ResolvedRepoEnrichmentSchema,
  resolvedRepoEnrichmentTrailer,
  safeNoticeEnrichmentTrailer,
} from '../schemas/enrichment.js';
import { safePathSchema } from '../schemas/input-schemas.js';
import { InProgressOperationSchema } from '../schemas/output-schemas.js';

const SnapshotCommitSchema = z
  .object({
    hash: z.string().describe('Full commit SHA.'),
    shortHash: z.string().describe('Abbreviated commit SHA.'),
    subject: z.string().describe('First line of the commit message.'),
    author: z.string().describe('Commit author name.'),
    date: z.string().describe('ISO 8601 author timestamp.'),
  })
  .describe('Recent commit entry in the orientation snapshot.');

const SnapshotTagSchema = z
  .object({
    name: z.string().describe('Tag name.'),
    date: z.string().optional().describe('ISO 8601 creator timestamp when available.'),
    subject: z.string().optional().describe('Tag annotation or target commit subject.'),
  })
  .describe('Recent tag entry in the orientation snapshot.');

const SnapshotRemoteSchema = z
  .object({
    name: z.string().describe('Remote name.'),
    fetchUrl: z.string().describe('Credential-redacted fetch URL.'),
  })
  .describe('Configured remote entry in the orientation snapshot.');

const RepoSnapshotSchema = z
  .object({
    branch: z
      .string()
      .nullable()
      .optional()
      .describe('Current branch name, or null when detached.'),
    head: z
      .string()
      .nullable()
      .optional()
      .describe('Current HEAD commit SHA, or null in an unborn repo.'),
    upstream: z.string().optional().describe('Configured upstream tracking branch, if any.'),
    ahead: z.number().int().min(0).optional().describe('Commits ahead of upstream.'),
    behind: z.number().int().min(0).optional().describe('Commits behind upstream.'),
    isClean: z
      .boolean()
      .optional()
      .describe('True when no staged, unstaged, conflicted, or untracked files.'),
    stagedCount: z.number().int().min(0).optional().describe('Number of staged entries.'),
    unstagedCount: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe('Number of unstaged tracked changes.'),
    untrackedCount: z.number().int().min(0).optional().describe('Number of untracked files.'),
    conflictCount: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe('Number of unmerged conflicted paths.'),
    operation: InProgressOperationSchema.optional().describe(
      'Active merge, rebase, cherry-pick, or revert in progress, if any.',
    ),
    recentCommits: z
      .array(SnapshotCommitSchema)
      .describe('Up to 5 most recent commits showing the project commit style.'),
    recentTags: z.array(SnapshotTagSchema).describe('Up to 3 most recent tags by creator date.'),
    remotes: z.array(SnapshotRemoteSchema).describe('Configured remotes with redacted URLs.'),
  })
  .describe(
    'Orientation snapshot of the newly selected repository. When the status read fails, branch, head, tracking, counts, and operation are omitted and snapshotWarnings names the failure.',
  );

const NOT_A_REPO_RECOVERY = isReadOnlyMode()
  ? 'Call git_set_working_dir with an existing repository.'
  : 'Call git_init to create a repository there, or git_set_working_dir with an existing repository.';

export const gitSetWorkingDirTool = tool('git_set_working_dir', {
  title: 'Git Set Working Directory',
  description:
    'Set or clear the session repository so subsequent calls can omit path, and return an orientation snapshot whose recent commits show the project message style. Pass an absolute path, a path relative to the current session repository, or null to clear. Changes only this session pointer and never mutates the repository.',
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  auth: ['tool:git:read'],
  input: z.object({
    path: safePathSchema
      .nullable()
      .describe(
        'Repository directory path (absolute, or relative to the current session repository), normalized to the repository root. Pass null to clear the session repository.',
      ),
  }),
  output: z.object({
    root: z
      .string()
      .nullable()
      .describe(
        'Normalized absolute repository root now active for this session, or null when cleared.',
      ),
    previousRoot: z
      .string()
      .optional()
      .describe('Previously active session repository root, if one was set.'),
    snapshot: RepoSnapshotSchema.optional().describe(
      'Orientation snapshot of the active repository; omitted when clearing the session repository.',
    ),
  }),
  enrichment: {
    resolvedRepo: ResolvedRepoEnrichmentSchema.optional(),
    notice: z.string().optional().describe('Session state notice.'),
    snapshotWarnings: z
      .array(z.string().describe('Non-fatal warning from a snapshot sub-query.'))
      .optional()
      .describe(
        'Partial snapshot warnings when an orientation sub-query failed or git could not read a directory.',
      ),
  },
  enrichmentTrailer: {
    resolvedRepo: resolvedRepoEnrichmentTrailer,
    notice: safeNoticeEnrichmentTrailer,
    snapshotWarnings: {
      render(warnings: string[]) {
        return warnings.map((w) => `**Snapshot warning:** ${inlineSafe(w)}`).join('\n');
      },
    },
  },
  errors: [
    {
      reason: 'session_unavailable',
      code: JsonRpcErrorCode.InvalidRequest,
      when: 'An HTTP call arrived without a session to hold a working directory.',
      recovery:
        'This connection has no session to hold a working directory; pass path on each call instead.',
    },
    {
      reason: 'no_working_directory',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A relative path was passed with no active session repository to resolve it against.',
      recovery:
        "Pass an absolute path, or call git_set_working_dir with the repository's absolute path first.",
      thrownBy: 'service',
    },
    {
      reason: 'path_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The resolved directory path does not exist on disk.',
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
  ],

  async handler(input, ctx) {
    if (!hasSessionStorage(ctx)) {
      throw ctx.fail(
        'session_unavailable',
        'Cannot set working directory: this connection has no session.',
      );
    }

    if (input.path === null) {
      const previousRoot = await setSessionWorkingDir(ctx, null);
      ctx.log.info('Session working directory cleared', { previousRoot });
      ctx.enrich.notice(
        previousRoot !== null
          ? `Cleared session working directory (was ${previousRoot}).`
          : 'Session working directory was already unset.',
      );
      return {
        root: null,
        ...(previousRoot !== null ? { previousRoot } : {}),
      };
    }

    const repo = await resolveRepository(ctx, input.path);
    ctx.enrich({ resolvedRepo: { root: repo.root, source: repo.source } });

    const previousRoot = await setSessionWorkingDir(ctx, repo.root);
    const { snapshot, warnings } = await gatherRepoSnapshot(repo, ctx);

    if (warnings.length > 0) {
      ctx.enrich({ snapshotWarnings: warnings });
    }

    ctx.log.info('Session working directory updated', {
      root: repo.root,
      previousRoot,
      warnings: warnings.length,
    });

    return {
      root: repo.root,
      ...(previousRoot !== null ? { previousRoot } : {}),
      snapshot,
    };
  },

  format(result) {
    const lines: string[] = [];

    if (result.root === null) {
      lines.push('**Working directory:** cleared (`null`)');
    } else {
      lines.push(`**Working directory:** ${safeCodeSpan(result.root)}`);
    }

    if (result.previousRoot !== undefined) {
      lines.push(`**Previous root:** ${safeCodeSpan(result.previousRoot)}`);
    }

    if (result.snapshot !== undefined) {
      const s = result.snapshot;
      const { branch, head, isClean } = s;
      if (branch !== undefined && head !== undefined && isClean !== undefined) {
        lines.push(
          '',
          renderBranchHead({ branch, head }),
          ...renderTracking(s),
          renderWorkingTreeCounts({ ...s, isClean }),
        );
      }

      if (s.operation !== undefined) {
        lines.push(renderInProgressOperation(s.operation));
      }

      lines.push(
        ...spaced(renderListSection('Recent commits', s.recentCommits.map(renderCommitLine))),
        ...spaced(renderListSection('Recent tags', s.recentTags.map(renderTagLine))),
        ...spaced(
          renderListSection(
            'Remotes',
            s.remotes.map((r) => `- ${renderRemoteSummary(r)}`),
          ),
        ),
      );
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
