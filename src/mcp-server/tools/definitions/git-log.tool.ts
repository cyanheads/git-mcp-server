/**
 * @fileoverview `git_log` tool — commit history with revision ranges, path
 * filtering, rename tracking, author/grep/pickaxe search, signature
 * verification, and cursor pagination pinned to the commits the first page resolved.
 * @module mcp-server/tools/definitions/git-log
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { isReadOnlyMode } from '@/config/server-config.js';
import { logRepository } from '@/services/git/operations/read/log-repository.js';
import { resolveRepository } from '@/services/git/working-directory.js';
import { renderCommitIdentityLines, renderRefsSuffix, renderSignature } from '../format/commits.js';
import { renderFileStatList } from '../format/diff-file-stats.js';
import {
  blockquoteLines,
  fenceCodeBlock,
  inlineSafe,
  safeCodeSpan,
} from '../format/markdown-safety.js';
import { cappedIntSchema, clampInputs, MAX_PAGE_SIZE } from '../schemas/capped-inputs.js';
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
  CommitPersonSchema,
  DiffFileStatSchema,
  SignatureSchema,
} from '../schemas/output-schemas.js';

const LogCommitOutputSchema = z
  .object({
    hash: z.string().describe('Full commit SHA.'),
    shortHash: z.string().describe('Abbreviated commit SHA.'),
    subject: z.string().describe('First line of the commit message.'),
    body: z.string().optional().describe('Remaining commit message body lines, if any.'),
    author: CommitPersonSchema.describe('Commit author identity and ISO 8601 timestamp.'),
    committer: CommitPersonSchema.optional().describe(
      'Committer identity and ISO 8601 timestamp when different from author.',
    ),
    parents: z.array(z.string().describe('Parent commit SHA.')).describe('Parent commit SHAs.'),
    refs: z
      .array(z.string().describe('Decorated branch or tag ref name.'))
      .optional()
      .describe('Ref decorations pointing at this commit.'),
    stat: z
      .array(DiffFileStatSchema)
      .optional()
      .describe('Per-file line counts and change kinds when detail is "stat".'),
    patch: z.string().optional().describe('Unified commit diff when detail is "patch".'),
    signature: SignatureSchema.optional().describe(
      'Cryptographic signature verification result when verifySignatures is true.',
    ),
  })
  .describe('Single commit entry.');

const AppliedFiltersEnrichmentSchema = z
  .object({
    revision: z
      .string()
      .describe('Revision or range queried (pinned commit SHA or SHA range on cursor pages).'),
    detail: z.enum(['summary', 'stat', 'patch']).describe('Detail level applied.'),
    limit: z.number().int().min(1).describe('Page size applied.'),
    paths: z
      .array(z.string().describe('Pathspec filter entry.'))
      .optional()
      .describe('Pathspec filters applied.'),
    follow: z.boolean().optional().describe('True when rename tracking (--follow) was enabled.'),
    author: z.string().optional().describe('Author pattern applied.'),
    grep: z.string().optional().describe('Message regex applied.'),
    pickaxe: z.string().optional().describe('Pickaxe search string or regex applied.'),
    pickaxeRegex: z.boolean().optional().describe('True when pickaxe used regex mode (-G).'),
    ignoreCase: z
      .boolean()
      .optional()
      .describe('True when author, grep, and pickaxe ignored ASCII letter case.'),
    since: z.string().optional().describe('Lower date bound applied.'),
    sinceResolved: z
      .string()
      .optional()
      .describe('Lower date bound as resolved by git (ISO 8601 UTC).'),
    until: z.string().optional().describe('Upper date bound applied.'),
    untilResolved: z
      .string()
      .optional()
      .describe('Upper date bound as resolved by git (ISO 8601 UTC).'),
    noMerges: z.boolean().optional().describe('True when merge commits were excluded.'),
    firstParent: z.boolean().optional().describe('True when following first parents only.'),
    verifySignatures: z.boolean().optional().describe('True when signature verification ran.'),
  })
  .describe('Effective filters applied to the git_log query.');

const NOT_A_REPO_RECOVERY = isReadOnlyMode()
  ? 'Call git_set_working_dir with an existing repository.'
  : 'Call git_init to create a repository there, or git_set_working_dir with an existing repository.';

export const gitLogTool = tool('git_log', {
  title: 'Git Log',
  description:
    'Inspect commit history with revision ranges, path and rename filtering, author/message/pickaxe search, date bounds, optional file stats or patches, optional signature verification, and cursor pagination that holds still while branches move. Output size is governed by limit and detail.',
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
    revision: optionalNonBlank(safeRefSchema).describe(
      'Starting ref or revision range (for example HEAD, main..HEAD, v1.0.0...v2.0.0). Defaults to HEAD.',
    ),
    paths: z
      .array(safePathSchema.describe('Repository-relative file path or pathspec.'))
      .optional()
      .describe('Only include commits touching these pathspecs.'),
    follow: z
      .boolean()
      .default(false)
      .describe(
        'Track history across file renames (--follow). Requires exactly one entry in paths.',
      ),
    author: optionalNonBlank(safeTextSchema.trim().min(1)).describe(
      'Filter commits whose author name or email matches this substring or extended regular expression. Case-sensitive unless ignoreCase is true.',
    ),
    grep: optionalNonBlank(safeTextSchema.trim().min(1)).describe(
      'Filter commits whose message matches this extended regular expression. Case-sensitive unless ignoreCase is true.',
    ),
    pickaxe: optionalNonBlank(safeTextSchema.min(1)).describe(
      'Find commits that add or remove occurrences of this string (-S), or regex when pickaxeRegex is true (-G). Case-sensitive unless ignoreCase is true.',
    ),
    pickaxeRegex: z
      .boolean()
      .default(false)
      .describe('Treat pickaxe as a regular expression matched against diff lines (-G).'),
    ignoreCase: z
      .boolean()
      .default(false)
      .describe(
        'Match author, grep, and pickaxe in either letter case (--regexp-ignore-case). Folds ASCII letters only: "café" does not match "CAFÉ". Does not affect revision or paths.',
      ),
    since: optionalNonBlank(safeTextSchema.trim().min(1)).describe(
      'Include commits more recent than this date (ISO 8601 recommended).',
    ),
    until: optionalNonBlank(safeTextSchema.trim().min(1)).describe(
      'Include commits older than this date (ISO 8601 recommended).',
    ),
    noMerges: z.boolean().default(false).describe('Exclude merge commits (--no-merges).'),
    firstParent: z
      .boolean()
      .default(false)
      .describe('Follow only the first parent commit upon seeing a merge commit.'),
    detail: z
      .enum(['summary', 'stat', 'patch'])
      .default('summary')
      .describe(
        'Commit detail level: "summary" (metadata only), "stat" (per-file line counts and change kinds), or "patch" (full diffs). A merge commit carries no stat or patch unless firstParent is true (git 2.31+); git_show reads any merge against its first parent.',
      ),
    verifySignatures: z
      .boolean()
      .default(false)
      .describe('Verify GPG/SSH signatures on each commit (slower).'),
    limit: cappedIntSchema(1, MAX_PAGE_SIZE)
      .default(20)
      .describe(`Maximum commits per page (1–${MAX_PAGE_SIZE}).`),
    cursor: optionalNonBlank(z.string().trim().min(1).max(512)).describe(
      'Opaque pagination cursor from a previous nextCursor response. It pins the commits the first page resolved (both ends of a range), so later pages hold still while branches move. It holds no filters: pass the same ones again.',
    ),
  }),
  output: z.object({
    commits: z
      .array(LogCommitOutputSchema)
      .describe('Matching commits in reverse chronological order.'),
    nextCursor: z
      .string()
      .optional()
      .describe('Opaque cursor to fetch the next page when more commits remain.'),
  }),
  enrichment: {
    resolvedRepo: ResolvedRepoEnrichmentSchema.optional(),
    appliedFilters: AppliedFiltersEnrichmentSchema.optional(),
    notice: z
      .string()
      .optional()
      .describe(
        'Zero-result, end-of-pagination, or empty-repository diagnostic notice, and a limit reduced to its maximum.',
      ),
  },
  enrichmentTrailer: {
    resolvedRepo: resolvedRepoEnrichmentTrailer,
    notice: safeNoticeEnrichmentTrailer,
    appliedFilters: {
      render(filters: z.infer<typeof AppliedFiltersEnrichmentSchema>) {
        const parts = [
          `revision: ${safeCodeSpan(filters.revision)}`,
          `detail: ${filters.detail}`,
          `limit: ${filters.limit}`,
        ];
        if (filters.paths) {
          parts.push(`paths: ${filters.paths.map((p) => safeCodeSpan(p)).join(', ')}`);
        }
        if (filters.follow) parts.push('follow: true');
        if (filters.author) parts.push(`author: ${safeCodeSpan(filters.author)}`);
        if (filters.grep) parts.push(`grep: ${safeCodeSpan(filters.grep)}`);
        if (filters.pickaxe) {
          const mode = filters.pickaxeRegex ? ' (regex)' : '';
          parts.push(`pickaxe: ${safeCodeSpan(filters.pickaxe)}${mode}`);
        }
        if (filters.ignoreCase) parts.push('ignoreCase: true');
        if (filters.since) {
          const resolved = filters.sinceResolved
            ? ` (resolved: ${safeCodeSpan(filters.sinceResolved)})`
            : '';
          parts.push(`since: ${safeCodeSpan(filters.since)}${resolved}`);
        }
        if (filters.until) {
          const resolved = filters.untilResolved
            ? ` (resolved: ${safeCodeSpan(filters.untilResolved)})`
            : '';
          parts.push(`until: ${safeCodeSpan(filters.until)}${resolved}`);
        }
        if (filters.noMerges) parts.push('noMerges: true');
        if (filters.firstParent) parts.push('firstParent: true');
        if (filters.verifySignatures) parts.push('verifySignatures: true');
        return `**Applied filters:** ${parts.join(', ')}`;
      },
    },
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
      when: 'The resolved repository or a pathspec resolves outside GIT_BASE_DIR.',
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
      when: 'revision does not resolve to a valid ref or range.',
      recovery: 'Check the name with git_list_refs, or use HEAD.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_pattern',
      code: JsonRpcErrorCode.ValidationError,
      when: 'author, grep, or pickaxe with pickaxeRegex is not a valid POSIX extended regular expression.',
      recovery:
        'Fix the regular expression the error message quotes (backslash-escape metacharacters to match them literally), or set pickaxeRegex: false to search pickaxe as plain text.',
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
      reason: 'follow_requires_single_path',
      code: JsonRpcErrorCode.ValidationError,
      when: 'follow was true with zero or more than one path in paths.',
      recovery: 'Pass exactly one entry in paths when follow is true.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_cursor',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The pagination cursor failed to decode, or a commit it pins no longer exists.',
      recovery: 'Call git_log again without cursor to restart from the first page.',
      thrownBy: 'service',
    },
    {
      reason: 'output_limit_exceeded',
      code: JsonRpcErrorCode.ValidationError,
      when: 'git log output exceeded the server output buffer limit.',
      recovery:
        'Reduce limit, switch detail to "summary" or "stat", or narrow history with paths or a revision range.',
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    const repo = await resolveRepository(ctx, input.path);
    ctx.enrich({ resolvedRepo: { root: repo.root, source: repo.source } });

    const { values, joinNotice } = clampInputs(ctx, 'git_log', input, { limit: MAX_PAGE_SIZE });
    const res = await logRepository(
      repo,
      {
        ...(input.revision !== undefined ? { revision: input.revision } : {}),
        ...(input.paths !== undefined ? { paths: input.paths } : {}),
        follow: input.follow,
        ...(input.author !== undefined ? { author: input.author } : {}),
        ...(input.grep !== undefined ? { grep: input.grep } : {}),
        ...(input.pickaxe !== undefined ? { pickaxe: input.pickaxe } : {}),
        pickaxeRegex: input.pickaxeRegex,
        ignoreCase: input.ignoreCase,
        ...(input.since !== undefined ? { since: input.since } : {}),
        ...(input.until !== undefined ? { until: input.until } : {}),
        noMerges: input.noMerges,
        firstParent: input.firstParent,
        detail: input.detail,
        verifySignatures: input.verifySignatures,
        limit: values.limit,
        ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
      },
      ctx,
    );

    ctx.enrich({ appliedFilters: res.appliedFilters });
    const notice = joinNotice(
      res.notice,
      res.nextCursor !== undefined ? 'continue with nextCursor' : undefined,
    );
    if (notice !== undefined) {
      ctx.enrich.notice(notice);
    }

    return {
      commits: res.commits,
      ...(res.nextCursor !== undefined ? { nextCursor: res.nextCursor } : {}),
    };
  },

  format(result) {
    const lines: string[] = [];

    if (result.commits.length === 0) {
      lines.push('No commits returned.');
    }

    for (const c of result.commits) {
      lines.push(
        `### ${safeCodeSpan(c.shortHash)} ${inlineSafe(c.subject)}${renderRefsSuffix(c.refs)}`,
      );
      lines.push(...renderCommitIdentityLines(c));
      if (c.signature !== undefined) {
        lines.push(renderSignature(c.signature));
      }
      if (c.body !== undefined) {
        lines.push('');
        lines.push(blockquoteLines(c.body));
      }
      lines.push(...renderFileStatList(c.stat));
      if (c.patch !== undefined && c.patch.length > 0) {
        lines.push('');
        lines.push(fenceCodeBlock(c.patch, 'diff'));
      }
      lines.push('');
    }

    if (result.nextCursor !== undefined) {
      lines.push(`**Next cursor:** ${safeCodeSpan(result.nextCursor)}`);
    }

    return [{ type: 'text', text: lines.join('\n').trimEnd() }];
  },
});
