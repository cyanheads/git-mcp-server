/**
 * @fileoverview `git_diff` tool — compares working tree, index, or arbitrary
 * refs with per-file numstat/name-status, generated lock-file exclusion,
 * file-boundary `maxBytes` patch budgeting, and optional untracked file diffs.
 * @module mcp-server/tools/definitions/git-diff
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { isReadOnlyMode } from '@/config/server-config.js';
import { diffRepository } from '@/services/git/operations/read/diff-repository.js';
import {
  DEFAULT_DIFF_MAX_BYTES,
  describeOmittedDiffPatches,
  MAX_BYTES_CEILING,
} from '@/services/git/operations/read/omitted-patches.js';
import { resolveRepository } from '@/services/git/working-directory.js';
import { renderFileStatList } from '../format/diff-file-stats.js';
import { fenceCodeBlock, safeCodeSpan } from '../format/markdown-safety.js';
import { renderListSection, spaced } from '../format/sections.js';
import { cappedIntSchema, clampInputs } from '../schemas/capped-inputs.js';
import {
  ResolvedRepoEnrichmentSchema,
  resolvedRepoEnrichmentTrailer,
  safeNoticeEnrichmentTrailer,
} from '../schemas/enrichment.js';
import { optionalNonBlank, safePathSchema, safeRefSchema } from '../schemas/input-schemas.js';
import { DiffFileStatSchema } from '../schemas/output-schemas.js';

/** Largest `contextLines`. */
const MAX_CONTEXT_LINES = 100;

const NOT_A_REPO_RECOVERY = isReadOnlyMode()
  ? 'Call git_set_working_dir with an existing repository.'
  : 'Call git_init to create a repository there, or git_set_working_dir with an existing repository.';

const NO_MERGE_BASE_RECOVERY = isReadOnlyMode()
  ? 'In a shallow clone the shared commits may be missing: have the full history fetched outside this server, then call git_diff again. Otherwise set mergeBase: false to compare the two sides directly, which also shows what changed on base.'
  : 'In a shallow clone the shared commits may be missing: call git_fetch { unshallow: true }, then git_diff again. Otherwise set mergeBase: false to compare the two sides directly, which also shows what changed on base.';

export const gitDiffTool = tool('git_diff', {
  title: 'Git Diff',
  description:
    'Show differences between the working tree, staging index, or two refs, with per-file line statistics and a file-boundary patch byte budget. Excludes common generated lock files from the patch by default while still listing them in files. Supports PR-style merge-base diffs (base + mergeBase, with or without head) and read-only untracked file previews.',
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
    base: optionalNonBlank(safeRefSchema).describe(
      'Comparison base ref or commit. Omit to compare working tree vs index (or index vs HEAD when staged is true).',
    ),
    head: optionalNonBlank(safeRefSchema).describe(
      'Comparison head ref or commit. Requires base to also be provided.',
    ),
    staged: z
      .boolean()
      .default(false)
      .describe('Compare the staging index instead of the working tree when head is omitted.'),
    mergeBase: z
      .boolean()
      .default(false)
      .describe(
        'With base and head, diff from their merge base to head (base...head), matching pull-request diffs. With base and no head, diff the working tree (or staging index when staged is true) against merge-base(base, HEAD).',
      ),
    paths: z
      .array(safePathSchema.describe('Repository-relative file path or pathspec.'))
      .optional()
      .describe('Restrict the diff to these repository-relative pathspecs.'),
    includeUntracked: z
      .boolean()
      .default(false)
      .describe(
        'Include untracked files as additions on working-tree comparisons without modifying the index. A nested repository or an unreadable file is listed without its contents, and the notice says so.',
      ),
    ignoreWhitespace: z.boolean().default(false).describe('Ignore whitespace changes (-w).'),
    contextLines: cappedIntSchema(0, MAX_CONTEXT_LINES)
      .default(3)
      .describe(`Unified diff context lines around each hunk (0–${MAX_CONTEXT_LINES}).`),
    detail: z
      .enum(['files', 'patch'])
      .default('patch')
      .describe('Set to "files" for per-file statistics only, or "patch" for full unified hunks.'),
    excludeGenerated: z
      .boolean()
      .default(true)
      .describe(
        'Omit generated lock files from the patch body while still listing them in files with excluded: true.',
      ),
    maxBytes: cappedIntSchema(1024, MAX_BYTES_CEILING)
      .default(DEFAULT_DIFF_MAX_BYTES)
      .describe(
        `Maximum UTF-8 byte budget for the patch (1024–${MAX_BYTES_CEILING}). Cuts only at file boundaries.`,
      ),
  }),
  output: z.object({
    files: z.array(DiffFileStatSchema).describe('Per-file diff statistics and status metadata.'),
    patch: z
      .string()
      .optional()
      .describe('Unified diff patch text (omitted when detail is "files").'),
    totals: z
      .object({
        files: z.number().int().min(0).describe('Total changed files.'),
        insertions: z.number().int().min(0).describe('Total lines inserted.'),
        deletions: z.number().int().min(0).describe('Total lines deleted.'),
      })
      .describe('Aggregate diff totals across all listed files.'),
    truncatedFiles: z
      .array(
        z
          .string()
          .describe('Path whose patch hunks were omitted by maxBytes or the untracked file cap.'),
      )
      .optional()
      .describe(
        'Paths whose hunks did not fit within maxBytes, plus untracked files past the first 200 (listed without line counts); notice says how to read them.',
      ),
  }),
  enrichment: {
    resolvedRepo: ResolvedRepoEnrichmentSchema.optional(),
    comparison: z
      .string()
      .optional()
      .describe(
        'Effective comparison performed (for example "working tree vs index" or "main...feature").',
      ),
    notice: z
      .string()
      .optional()
      .describe(
        'Zero-result or truncation guidance, untracked entries listed without their contents, and maxBytes or contextLines reduced to its maximum.',
      ),
    truncated: z.boolean().optional().describe('True when patch output was cut by maxBytes.'),
    shown: z.number().optional().describe('Patch bytes included in the response.'),
    cap: z.number().optional().describe('The maxBytes patch budget applied.'),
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
      when: 'The resolved repository or a requested path resolves outside GIT_BASE_DIR.',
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
      when: 'The repository is bare, and the comparison reads the working tree or the index (no head).',
      recovery:
        'Pass both base and head to compare two commits, or pass path naming a non-bare clone or linked worktree of the repository.',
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
      reason: 'ref_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'base or head does not resolve to a git ref or object.',
      recovery: 'Check the name with git_list_refs (branches or tags) or git_log.',
      thrownBy: 'service',
    },
    {
      reason: 'head_requires_base',
      code: JsonRpcErrorCode.ValidationError,
      when: 'head or mergeBase was passed without base.',
      recovery: 'Pass base as well, or omit head to compare against the working tree.',
      thrownBy: 'service',
    },
    {
      reason: 'no_merge_base',
      code: JsonRpcErrorCode.ValidationError,
      when: 'mergeBase was true, but this repository holds no common ancestor of base and head (or HEAD when head is omitted), one of them names a blob or tree instead of a commit, or HEAD has no commits yet.',
      recovery: NO_MERGE_BASE_RECOVERY,
      thrownBy: 'service',
    },
    {
      reason: 'file_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'base names a file to compare with the working tree, and the only paths entry is not present there.',
      recovery:
        'Check the path with git_status, or find where it moved with git_log { paths, follow: true }.',
      thrownBy: 'service',
    },
    {
      reason: 'incomparable_refs',
      code: JsonRpcErrorCode.ValidationError,
      when: 'base or head names a file (a blob or rev:path), and the other side is not exactly one file.',
      recovery:
        'Pass a commit, branch, tag, or tree on both sides, or a file on both sides with no paths. To compare one file with the working tree, pass it as base, omit head and staged, and name that file as the only paths entry.',
      thrownBy: 'service',
    },
    {
      reason: 'output_limit_exceeded',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Raw git diff output exceeded the server output buffer (data.maxBufferBytes) before maxBytes could trim it.',
      recovery:
        'Narrow the diff with paths, or use detail: "files" to list changed files without hunks.',
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    const repo = await resolveRepository(ctx, input.path);
    ctx.enrich({ resolvedRepo: { root: repo.root, source: repo.source } });

    const { values, joinNotice } = clampInputs(ctx, 'git_diff', input, {
      maxBytes: MAX_BYTES_CEILING,
      contextLines: MAX_CONTEXT_LINES,
    });
    const res = await diffRepository(
      repo,
      {
        ...(input.base !== undefined ? { base: input.base } : {}),
        ...(input.head !== undefined ? { head: input.head } : {}),
        staged: input.staged,
        mergeBase: input.mergeBase,
        ...(input.paths !== undefined ? { paths: input.paths } : {}),
        includeUntracked: input.includeUntracked,
        ignoreWhitespace: input.ignoreWhitespace,
        contextLines: values.contextLines,
        detail: input.detail,
        excludeGenerated: input.excludeGenerated,
        maxBytes: values.maxBytes,
      },
      ctx,
    );

    ctx.enrich({ comparison: res.comparison });

    if (res.truncatedShown !== undefined && res.truncatedCap !== undefined) {
      const guidance = await describeOmittedDiffPatches(
        repo,
        {
          ...(input.base !== undefined ? { base: input.base } : {}),
          ...(input.head !== undefined ? { head: input.head } : {}),
          staged: input.staged,
          mergeBase: input.mergeBase,
        },
        {
          files: res.diff.files,
          maxBytes: res.truncatedCap,
          patchBytes: res.patchBytes ?? new Map(),
          shown: res.truncatedShown,
        },
        ctx,
      );
      ctx.enrich.truncated({
        shown: res.truncatedShown,
        cap: res.truncatedCap,
        guidance: joinNotice(res.notice === undefined ? guidance : `${guidance} ${res.notice}`),
      });
    } else {
      const notice = joinNotice(res.notice);
      if (notice !== undefined) ctx.enrich.notice(notice);
    }

    return res.diff;
  },

  format(result) {
    const lines: string[] = [
      `**Totals:** ${result.totals.files} file(s), +${result.totals.insertions} / -${result.totals.deletions}`,
    ];

    lines.push(
      ...spaced(renderFileStatList(result.files)),
      ...spaced(
        renderListSection(
          'Truncated files',
          (result.truncatedFiles ?? []).map((tf) => `- ${safeCodeSpan(tf)}`),
        ),
      ),
    );

    if (result.patch !== undefined && result.patch.length > 0) {
      lines.push('');
      lines.push(fenceCodeBlock(result.patch, 'diff'));
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
