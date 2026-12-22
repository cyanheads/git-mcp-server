/**
 * @fileoverview `git_changelog_analyze` tool — gathers recent commits, tags,
 * current branch, and structured review frameworks for LLM-driven changelog
 * auditing.
 * @module mcp-server/tools/definitions/git-changelog-analyze
 */

import { nextToolSuggestionsSchema, tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { isReadOnlyMode } from '@/config/server-config.js';
import { analyzeChangelog } from '@/services/git/operations/read/analyze-changelog.js';
import { resolveRepository } from '@/services/git/working-directory.js';
import { renderCommitLine, renderTagLine } from '../format/commits.js';
import { blockquoteLines } from '../format/markdown-safety.js';
import { renderNextToolSuggestions } from '../format/next-tool-suggestions.js';
import { renderBranchName } from '../format/repository-state.js';
import { renderListSection, spaced } from '../format/sections.js';
import { cappedIntSchema, clampInputs } from '../schemas/capped-inputs.js';
import {
  ResolvedRepoEnrichmentSchema,
  resolvedRepoEnrichmentTrailer,
  safeNoticeEnrichmentTrailer,
} from '../schemas/enrichment.js';
import { optionalNonBlank, safePathSchema, safeRefSchema } from '../schemas/input-schemas.js';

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
    breaking: z
      .boolean()
      .optional()
      .describe(
        'True when the commit declares a breaking change: "!" before the subject\'s colon, or a BREAKING CHANGE or BREAKING-CHANGE footer.',
      ),
    body: z.string().optional().describe('Remaining commit message body lines, if any.'),
  })
  .describe('Commit entry for changelog cross-referencing.');

/** Renders a commit as its summary line with its body quoted beneath, inside the same list item. */
function renderChangelogCommit(commit: z.infer<typeof ChangelogCommitSchema>): string {
  const summary = `${renderCommitLine(commit)}${commit.breaking === undefined ? '' : ` — **Breaking:** ${commit.breaking}`}`;
  if (commit.body === undefined) return summary;
  return [summary, ...blockquoteLines(commit.body).trimEnd().split('\n')].join('\n  ');
}

const ChangelogTagSchema = z
  .object({
    name: z.string().describe('Tag name.'),
    target: z.string().describe('Target commit or object SHA.'),
    date: z.string().optional().describe('ISO 8601 tag creator timestamp.'),
    subject: z.string().optional().describe('Tag annotation or target commit subject.'),
  })
  .describe('Tag entry providing release milestone context.');

/** Largest maxCommits and maxTags. */
const MAX_COUNT = 1000;

/** Says how to reach the commits `maxCommits` cut, without offering a value above the maximum. */
function describeCommitCap(maxCommits: number, hasSinceTag: boolean): string {
  if (maxCommits < MAX_COUNT) {
    return `Commits capped at maxCommits=${maxCommits}; ${hasSinceTag ? 'raise maxCommits, or pass a later tag or commit as sinceTag' : 'raise maxCommits or pass sinceTag to inspect more'}.`;
  }
  return `Commits capped at maxCommits=${maxCommits}, the maximum; ${hasSinceTag ? 'pass a later tag or commit as sinceTag' : 'pass an older tag or commit as branch to inspect earlier commits'}.`;
}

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
    maxCommits: cappedIntSchema(1, MAX_COUNT)
      .default(50)
      .describe(
        `Maximum recent commits to fetch for cross-referencing (1–${MAX_COUNT}, default 50).`,
      ),
    maxTags: cappedIntSchema(1, MAX_COUNT)
      .default(25)
      .describe(`Maximum recent tags to fetch for release context (1–${MAX_COUNT}, default 25).`),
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
    notice: z
      .string()
      .optional()
      .describe('Per-list truncation notice, and maxCommits or maxTags reduced to its maximum.'),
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
      when: 'sinceTag or branch does not resolve to a valid ref.',
      recovery:
        'Check the name with git_list_refs { kind: "tags" } for sinceTag or git_list_refs { kind: "branches" } for branch.',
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

    const {
      values: { maxCommits, maxTags },
      joinNotice,
    } = clampInputs(ctx, 'git_changelog_analyze', input, {
      maxCommits: MAX_COUNT,
      maxTags: MAX_COUNT,
    });
    const res = await analyzeChangelog(
      repo,
      {
        reviewTypes: input.reviewTypes,
        ...(input.sinceTag !== undefined ? { sinceTag: input.sinceTag } : {}),
        ...(input.branch !== undefined ? { branch: input.branch } : {}),
        maxCommits,
        maxTags,
        ...(input.path !== undefined ? { pathArg: input.path } : {}),
      },
      ctx,
    );

    if (res.commitsTruncated || res.tagsTruncated) {
      const notes: string[] = [];
      if (res.commitsTruncated) {
        notes.push(describeCommitCap(maxCommits, input.sinceTag !== undefined));
      }
      if (res.tagsTruncated) {
        notes.push(
          maxTags < MAX_COUNT
            ? `Tags capped at maxTags=${maxTags}; raise maxTags to inspect older tags.`
            : `Tags capped at maxTags=${maxTags}, the maximum; call git_list_refs with kind: "tags" to page through every tag.`,
        );
      }
      ctx.enrich({
        ...(res.commitsTruncated ? { commitsTruncated: true } : {}),
        ...(res.tagsTruncated ? { tagsTruncated: true } : {}),
      });
      ctx.enrich.truncated({
        shown: res.commitsTruncated ? res.commits.length : res.tags.length,
        cap: res.commitsTruncated ? maxCommits : maxTags,
        guidance: joinNotice(notes.join(' ')),
      });
    } else {
      const notice = joinNotice(undefined);
      if (notice !== undefined) ctx.enrich.notice(notice);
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
    const lines: string[] = [
      result.guidance,
      '',
      '---',
      `**Branch:** ${renderBranchName(result.branch)}`,
      ...spaced(renderListSection('Commits', result.commits.map(renderChangelogCommit), 'none')),
      ...spaced(renderListSection('Tags', result.tags.map(renderTagLine), 'none')),
      ...spaced(renderNextToolSuggestions(result.nextToolSuggestions)),
    ];

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
