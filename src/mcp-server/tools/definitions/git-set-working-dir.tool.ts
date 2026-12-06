/**
 * @fileoverview `git_set_working_dir` tool — sets or clears the session
 * repository root and returns a best-effort orientation snapshot.
 * @module mcp-server/tools/definitions/git-set-working-dir
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { isReadOnlyMode } from '@/config/server-config.js';
import { gatherRepoSnapshot } from '@/services/git/operations/shared-ops.js';
import {
  hasSessionStorage,
  resolveRepository,
  setSessionWorkingDir,
} from '@/services/git/working-directory.js';
import {
  InProgressOperationSchema,
  inlineSafe,
  ResolvedRepoEnrichmentSchema,
  resolvedRepoEnrichmentTrailer,
  safeCodeSpan,
  safeNoticeEnrichmentTrailer,
  safePathSchema,
} from '../schemas/common.js';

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
    branch: z.string().nullable().describe('Current branch name, or null when detached.'),
    head: z.string().nullable().describe('Current HEAD commit SHA, or null in an unborn repo.'),
    upstream: z.string().optional().describe('Configured upstream tracking branch, if any.'),
    ahead: z.number().int().min(0).optional().describe('Commits ahead of upstream.'),
    behind: z.number().int().min(0).optional().describe('Commits behind upstream.'),
    isClean: z.boolean().describe('True when no staged, unstaged, conflicted, or untracked files.'),
    stagedCount: z.number().int().min(0).describe('Number of staged entries.'),
    unstagedCount: z.number().int().min(0).describe('Number of unstaged tracked changes.'),
    untrackedCount: z.number().int().min(0).describe('Number of untracked files.'),
    conflictCount: z.number().int().min(0).describe('Number of unmerged conflicted paths.'),
    operation: InProgressOperationSchema.optional().describe(
      'Active merge, rebase, cherry-pick, or revert in progress, if any.',
    ),
    recentCommits: z
      .array(SnapshotCommitSchema)
      .describe('Up to 5 most recent commits showing the project commit style.'),
    recentTags: z.array(SnapshotTagSchema).describe('Up to 3 most recent tags by creator date.'),
    remotes: z.array(SnapshotRemoteSchema).describe('Configured remotes with redacted URLs.'),
  })
  .describe('Orientation snapshot of the newly selected repository.');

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
      .describe('Partial snapshot warnings when one or more orientation sub-queries failed.'),
  },
  enrichmentTrailer: {
    resolvedRepo: resolvedRepoEnrichmentTrailer,
    notice: safeNoticeEnrichmentTrailer,
    snapshotWarnings: {
      render(warnings) {
        if (!warnings || warnings.length === 0) return '';
        return warnings.map((w) => `Snapshot warning: ${inlineSafe(w)}`).join('\n');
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
      reason: 'output_limit_exceeded',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Git snapshot output exceeded the server output buffer limit.',
      recovery: 'Inspect the repository with narrower git_status and git_log calls instead.',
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
      const branchLabel = s.branch !== null ? inlineSafe(s.branch) : '(detached HEAD)';
      const headLabel = s.head !== null ? safeCodeSpan(s.head) : '`(unborn)`';
      lines.push('');
      lines.push(`**Branch:** ${branchLabel} | **HEAD:** ${headLabel}`);

      if (s.upstream !== undefined || s.ahead !== undefined || s.behind !== undefined) {
        const parts: string[] = [];
        if (s.upstream !== undefined) parts.push(`upstream ${safeCodeSpan(s.upstream)}`);
        if (s.ahead !== undefined) parts.push(`ahead ${s.ahead}`);
        if (s.behind !== undefined) parts.push(`behind ${s.behind}`);
        lines.push(`**Tracking:** ${parts.join(', ')}`);
      }

      lines.push(
        `**Clean:** ${s.isClean} | **Staged:** ${s.stagedCount} | **Unstaged:** ${s.unstagedCount} | **Untracked:** ${s.untrackedCount} | **Conflicts:** ${s.conflictCount}`,
      );

      if (s.operation !== undefined) {
        const opParts = [`kind=${s.operation.kind}`];
        if (s.operation.step !== undefined) opParts.push(`step=${s.operation.step}`);
        if (s.operation.total !== undefined) opParts.push(`total=${s.operation.total}`);
        if (s.operation.onto !== undefined) opParts.push(`onto=${inlineSafe(s.operation.onto)}`);
        lines.push(`**In-progress operation:** ${opParts.join(', ')}`);
      }

      if (s.recentCommits.length > 0) {
        lines.push('');
        lines.push('### Recent commits');
        for (const c of s.recentCommits) {
          lines.push(
            `- ${safeCodeSpan(c.shortHash)} (${safeCodeSpan(c.hash)}) ${inlineSafe(c.subject)} — ${inlineSafe(c.author)} (${inlineSafe(c.date)})`,
          );
        }
      }

      if (s.recentTags.length > 0) {
        lines.push('');
        lines.push('### Recent tags');
        for (const t of s.recentTags) {
          const extras: string[] = [];
          if (t.date !== undefined) extras.push(inlineSafe(t.date));
          if (t.subject !== undefined) extras.push(inlineSafe(t.subject));
          lines.push(
            `- ${safeCodeSpan(t.name)}${extras.length > 0 ? ` — ${extras.join(' — ')}` : ''}`,
          );
        }
      }

      if (s.remotes.length > 0) {
        lines.push('');
        lines.push('### Remotes');
        for (const r of s.remotes) {
          lines.push(`- **${inlineSafe(r.name)}:** ${safeCodeSpan(r.fetchUrl)}`);
        }
      }
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
