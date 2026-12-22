/**
 * @fileoverview `git_reflog` tool — reads the local reflog recovery ledger for
 * HEAD or another local ref with offset-cursor pagination and a config-aware
 * read-only description variant.
 * @module mcp-server/tools/definitions/git-reflog
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { isReadOnlyMode } from '@/config/server-config.js';
import { reflogEntries } from '@/services/git/operations/read/reflog-entries.js';
import { resolveRepository } from '@/services/git/working-directory.js';
import { inlineSafe, safeCodeSpan } from '../format/markdown-safety.js';
import { cappedIntSchema, clampInputs, MAX_PAGE_SIZE } from '../schemas/capped-inputs.js';
import {
  ResolvedRepoEnrichmentSchema,
  resolvedRepoEnrichmentTrailer,
  safeNoticeEnrichmentTrailer,
} from '../schemas/enrichment.js';
import { optionalNonBlank, safePathSchema, safeRefSchema } from '../schemas/input-schemas.js';

const ReflogEntrySchema = z
  .object({
    selector: z.string().describe('Reflog selector such as HEAD@{0} or main@{3}.'),
    hash: z.string().describe('Full commit SHA at that reflog entry.'),
    shortHash: z.string().describe('Abbreviated commit SHA.'),
    action: z
      .string()
      .describe('Reflog action category (for example commit, checkout, reset, rebase).'),
    message: z.string().describe('Reflog detail message.'),
    date: z.string().describe('ISO 8601 timestamp for the reflog entry.'),
  })
  .describe('Single reflog history entry.');

/** Builds the `git_reflog` tool definition with read-only-aware description and recovery hints. */
export function createGitReflogTool(readOnly = isReadOnlyMode()) {
  const description = readOnly
    ? 'Inspect where a local ref (HEAD by default) has pointed over time to find commit SHAs from before a reset, rebase, or branch move. Supports cursor pagination.'
    : 'Inspect where a local ref (HEAD by default) has pointed over time — the recovery ledger. Find the commit SHA a branch pointed to before a reset or rebase, then recover it with git_reset or git_branch { mode: "create", startPoint }. Supports cursor pagination.';

  const notARepoRecovery = readOnly
    ? 'Call git_set_working_dir with an existing repository.'
    : 'Call git_init to create a repository there, or git_set_working_dir with an existing repository.';

  return tool('git_reflog', {
    title: 'Git Reflog',
    description,
    annotations: {
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    auth: ['tool:git:read'],
    input: z.object({
      path: optionalNonBlank(safePathSchema).describe(
        'Repository path (absolute, or relative to the session repository).',
      ),
      ref: optionalNonBlank(safeRefSchema).describe(
        'Local ref whose reflog to inspect (for example HEAD or main). Defaults to HEAD.',
      ),
      limit: cappedIntSchema(1, MAX_PAGE_SIZE)
        .default(25)
        .describe(`Maximum entries per page (1–${MAX_PAGE_SIZE}).`),
      cursor: optionalNonBlank(z.string().trim().min(1).max(512)).describe(
        'Opaque pagination cursor from a previous nextCursor response.',
      ),
    }),
    output: z.object({
      entries: z
        .array(ReflogEntrySchema)
        .describe('Reflog entries in reverse chronological order.'),
      nextCursor: z
        .string()
        .optional()
        .describe('Opaque cursor to fetch the next page when more entries remain.'),
    }),
    enrichment: {
      resolvedRepo: ResolvedRepoEnrichmentSchema.optional(),
      notice: z
        .string()
        .optional()
        .describe(
          'Empty-reflog or end-of-pagination diagnostic notice, and a limit reduced to its maximum.',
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
        when: 'The resolved repository path does not exist.',
        recovery:
          'Check the directory exists, then call git_set_working_dir with its absolute path.',
        thrownBy: 'service',
      },
      {
        reason: 'not_a_repository',
        code: JsonRpcErrorCode.NotFound,
        when: 'The path exists but is not inside a git repository.',
        recovery: notARepoRecovery,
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
        reason: 'ref_not_found',
        code: JsonRpcErrorCode.NotFound,
        when: 'The requested ref does not exist or has no reflog.',
        recovery: 'Check the name with git_list_refs; reflogs exist only for local refs.',
        thrownBy: 'service',
      },
      {
        reason: 'invalid_cursor',
        code: JsonRpcErrorCode.ValidationError,
        when: 'The pagination cursor failed to decode.',
        recovery: 'Call git_reflog again without cursor to restart from the first page.',
        thrownBy: 'service',
      },
      {
        reason: 'output_limit_exceeded',
        code: JsonRpcErrorCode.ValidationError,
        when: 'git reflog output exceeded the server output buffer limit.',
        recovery: 'Retry git_reflog with a smaller limit and paginate with cursor.',
        thrownBy: 'service',
      },
    ],

    async handler(input, ctx) {
      const repo = await resolveRepository(ctx, input.path);
      ctx.enrich({ resolvedRepo: { root: repo.root, source: repo.source } });

      const { values, joinNotice } = clampInputs(ctx, 'git_reflog', input, {
        limit: MAX_PAGE_SIZE,
      });
      const res = await reflogEntries(
        repo,
        {
          ...(input.ref !== undefined ? { ref: input.ref } : {}),
          limit: values.limit,
          ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
        },
        ctx,
      );

      const notice = joinNotice(
        res.notice,
        res.nextCursor !== undefined ? 'continue with nextCursor' : undefined,
      );
      if (notice !== undefined) {
        ctx.enrich.notice(notice);
      }

      return {
        entries: res.entries,
        ...(res.nextCursor !== undefined ? { nextCursor: res.nextCursor } : {}),
      };
    },

    format(result) {
      const lines: string[] = [];

      if (result.entries.length === 0) {
        lines.push('No reflog entries returned.');
      }

      for (const e of result.entries) {
        const msgPart = e.message.length > 0 ? `: ${inlineSafe(e.message)}` : '';
        lines.push(
          `- ${safeCodeSpan(e.selector)} ${safeCodeSpan(e.shortHash)} (${safeCodeSpan(e.hash)}) ${safeCodeSpan(e.action)}${msgPart} (${inlineSafe(e.date)})`,
        );
      }

      if (result.nextCursor !== undefined) {
        lines.push('');
        lines.push(`**Next cursor:** ${safeCodeSpan(result.nextCursor)}`);
      }

      return [{ type: 'text', text: lines.join('\n') }];
    },
  });
}

export const gitReflogTool = createGitReflogTool();
