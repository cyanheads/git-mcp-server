/**
 * @fileoverview `git_changelog_analyze` tool — gathers recent commits, tags,
 * current branch, and structured review frameworks for LLM-driven changelog
 * auditing.
 * @module mcp-server/tools/definitions/git-changelog-analyze
 */

import { nextToolSuggestionsSchema, tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { isReadOnlyMode } from '@/config/server-config.js';
import { analyzeChangelog } from '@/services/git/operations/read-ops.js';
import { resolveRepository } from '@/services/git/working-directory.js';
import {
  inlineSafe,
  optionalNonBlank,
  positiveIntSchema,
  ResolvedRepoEnrichmentSchema,
  resolvedRepoEnrichmentTrailer,
  safeCodeSpan,
  safeNoticeEnrichmentTrailer,
  safePathSchema,
  safeRefSchema,
} from '../schemas/common.js';

const ReviewTypeSchema = z
  .enum(['security', 'features', 'storyline', 'gaps', 'breaking_changes', 'quality'])
  .describe('Changelog review framework type.');

const ChangelogCommitSchema = z
  .object({
    hash: z.string().describe('Full commit SHA.'),
    shortHash: z.string().describe('Abbreviated commit SHA.'),
    subject: z.string().describe('Commit subject line.'),
    author: z.string().describe('Commit author name.'),
    date: z.string().describe('ISO 8601 commit author timestamp.'),
    refs: z
      .array(z.string().describe('Ref name decorating this commit.'))
      .optional()
      .describe('Tags or branches pointing at this commit.'),
  })
  .describe('Commit entry for changelog cross-referencing.');

const ChangelogTagSchema = z
  .object({
    name: z.string().describe('Tag name.'),
    target: z.string().describe('Target commit or object SHA.'),
    date: z.string().optional().describe('ISO 8601 tag creator timestamp.'),
    subject: z.string().optional().describe('Tag annotation or target commit subject.'),
  })
  .describe('Tag entry providing release milestone context.');

const NOT_A_REPO_RECOVERY = isReadOnlyMode()
  ? 'Call git_set_working_dir with an existing repository.'
  : 'Call git_init to create a repository there, or git_set_working_dir with an existing repository.';

export const gitChangelogAnalyzeTool = tool('git_changelog_analyze', {
  title: 'Git Changelog Analyze',
  description:
    'Gather git commit history, tags, current branch, and structured review frameworks (security, features, storyline, gaps, breaking_changes, quality) to audit a project changelog. Read the changelog file separately with file tools and cross-reference against the returned git context.',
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
    reviewTypes: z
      .array(ReviewTypeSchema)
      .min(1)
      .describe(
        'One or more changelog review types to include: security, features, storyline, gaps, breaking_changes, quality.',
      ),
    sinceTag: optionalNonBlank(safeRefSchema).describe(
      'Limit commit history to commits after this tag or ref (e.g. "v1.2.0").',
    ),
    branch: optionalNonBlank(safeRefSchema).describe(
      'Branch or ref to analyze; defaults to the current branch (HEAD).',
    ),
    maxCommits: positiveIntSchema(1000)
      .default(50)
      .describe('Maximum recent commits to fetch for cross-referencing (1–1000, default 50).'),
    maxTags: positiveIntSchema(1000)
      .default(25)
      .describe('Maximum recent tags to fetch for release context (1–1000, default 25).'),
  }),
  output: z.object({
    guidance: z
      .string()
      .describe('Requested changelog review frameworks and analysis instructions.'),
    commits: z.array(ChangelogCommitSchema).describe('Recent commits for cross-referencing.'),
    tags: z.array(ChangelogTagSchema).describe('Recent tags ordered newest first by creator date.'),
    branch: z.string().nullable().describe('Current branch name, or null when detached.'),
    nextToolSuggestions: nextToolSuggestionsSchema,
  }),
  enrichment: {
    resolvedRepo: ResolvedRepoEnrichmentSchema.optional(),
    truncated: z
      .boolean()
      .optional()
      .describe('True when commits or tags were capped by maxCommits or maxTags.'),
    shown: z.number().optional().describe('Count shown for the capped list.'),
    cap: z.number().optional().describe('Cap applied to the capped list.'),
    commitsTruncated: z
      .boolean()
      .optional()
      .describe('True when more commits existed beyond maxCommits.'),
    tagsTruncated: z.boolean().optional().describe('True when more tags existed beyond maxTags.'),
    notice: z.string().optional().describe('Per-list truncation notice.'),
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
      reason: 'ref_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'sinceTag or branch does not resolve to a valid ref.',
      recovery: 'List tags with git_list_refs { kind: "tags" }.',
      thrownBy: 'service',
    },
    {
      reason: 'output_limit_exceeded',
      code: JsonRpcErrorCode.ValidationError,
      when: 'git history output exceeded the server output buffer limit.',
      recovery: 'Reduce maxCommits or maxTags, or pass sinceTag to narrow the commit window.',
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    const repo = await resolveRepository(ctx, input.path);
    ctx.enrich({ resolvedRepo: { root: repo.root, source: repo.source } });

    const res = await analyzeChangelog(
      repo,
      {
        reviewTypes: input.reviewTypes,
        ...(input.sinceTag !== undefined ? { sinceTag: input.sinceTag } : {}),
        ...(input.branch !== undefined ? { branch: input.branch } : {}),
        maxCommits: input.maxCommits,
        maxTags: input.maxTags,
        ...(input.path !== undefined ? { pathArg: input.path } : {}),
      },
      ctx,
    );

    if (res.commitsTruncated || res.tagsTruncated) {
      const notes: string[] = [];
      if (res.commitsTruncated) {
        notes.push(
          `Commits capped at maxCommits=${res.maxCommits}; raise maxCommits or pass sinceTag to inspect more.`,
        );
      }
      if (res.tagsTruncated) {
        notes.push(`Tags capped at maxTags=${res.maxTags}; raise maxTags to inspect older tags.`);
      }
      ctx.enrich({
        ...(res.commitsTruncated ? { commitsTruncated: true } : {}),
        ...(res.tagsTruncated ? { tagsTruncated: true } : {}),
      });
      ctx.enrich.truncated({
        shown: res.commitsTruncated ? res.commits.length : res.tags.length,
        cap: res.commitsTruncated ? res.maxCommits : res.maxTags,
        guidance: notes.join(' '),
      });
    }

    return {
      guidance: res.guidance,
      commits: res.commits,
      tags: res.tags,
      branch: res.branch,
      nextToolSuggestions: res.nextToolSuggestions,
    };
  },

  format(result) {
    const branchLabel = result.branch !== null ? inlineSafe(result.branch) : '(detached HEAD)';
    const lines: string[] = [result.guidance, '', '---', `**Branch:** ${branchLabel}`];

    lines.push('');
    lines.push(`### Commits (${result.commits.length})`);
    if (result.commits.length === 0) {
      lines.push('No commits found in the selected range.');
    }
    for (const c of result.commits) {
      const refsPart =
        c.refs !== undefined && c.refs.length > 0
          ? ` (${c.refs.map((r) => inlineSafe(r)).join(', ')})`
          : '';
      lines.push(
        `- ${safeCodeSpan(c.shortHash)} (${safeCodeSpan(c.hash)}) ${inlineSafe(c.subject)}${refsPart} — ${inlineSafe(c.author)} (${inlineSafe(c.date)})`,
      );
    }

    lines.push('');
    lines.push(`### Tags (${result.tags.length})`);
    if (result.tags.length === 0) {
      lines.push('No tags found.');
    }
    for (const t of result.tags) {
      const meta: string[] = [`target ${safeCodeSpan(t.target)}`];
      if (t.date !== undefined) meta.push(inlineSafe(t.date));
      const subj = t.subject !== undefined ? ` — ${inlineSafe(t.subject)}` : '';
      lines.push(`- ${safeCodeSpan(t.name)} (${meta.join(', ')})${subj}`);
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
