/**
 * @fileoverview `git_blame` tool — line-level authorship for a tracked file or
 * line range with deduplicated commit metadata and pre-validated line bounds.
 * @module mcp-server/tools/definitions/git-blame
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { isReadOnlyMode } from '@/config/server-config.js';
import { blameFile } from '@/services/git/operations/read/blame-file.js';
import { resolveRepository } from '@/services/git/working-directory.js';
import { renderCommitLine } from '../format/commits.js';
import { fenceCodeBlock } from '../format/markdown-safety.js';
import { renderListSection, spaced } from '../format/sections.js';
import { cappedIntSchema, clampInputs } from '../schemas/capped-inputs.js';
import {
  ResolvedRepoEnrichmentSchema,
  resolvedRepoEnrichmentTrailer,
  safeNoticeEnrichmentTrailer,
} from '../schemas/enrichment.js';
import {
  optionalNonBlank,
  positiveIntSchema,
  safePathSchema,
  safeRefSchema,
} from '../schemas/input-schemas.js';

const BlameCommitSchema = z
  .object({
    hash: z.string().describe('Full commit SHA.'),
    shortHash: z.string().describe('Abbreviated commit SHA.'),
    author: z.string().describe('Author name.'),
    authorEmail: z.string().describe('Author email address.'),
    date: z.string().describe('ISO 8601 author timestamp.'),
    summary: z.string().describe('First line of the commit message.'),
  })
  .describe('Deduplicated commit metadata referenced by blame lines.');

const BlameLineSchema = z
  .object({
    line: z.number().int().min(1).describe('1-based line number in the file.'),
    hash: z.string().describe('Full commit SHA that last modified this line.'),
    content: z.string().describe('Text content of the line.'),
  })
  .describe('Single attributed source line.');

/** Largest `limit`, in lines. */
const MAX_LINES = 5000;

const NOT_A_REPO_RECOVERY = isReadOnlyMode()
  ? 'Call git_set_working_dir with an existing repository.'
  : 'Call git_init to create a repository there, or git_set_working_dir with an existing repository.';

export const gitBlameTool = tool('git_blame', {
  title: 'Git Blame',
  description:
    'Show line-by-line authorship for a tracked file or line range, returning commit metadata once per commit and honoring blame.ignoreRevsFile from git config. Passing both startLine and endLine returns that whole range; otherwise at most limit lines (500 by default) are returned and truncation is disclosed.',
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
    filePath: safePathSchema.describe('Repository-relative path of the file to blame.'),
    startLine: positiveIntSchema()
      .optional()
      .describe('1-based starting line number of the range to inspect.'),
    endLine: positiveIntSchema()
      .optional()
      .describe(
        '1-based inclusive ending line number of the range to inspect (clamped to the last line if past it).',
      ),
    revision: optionalNonBlank(safeRefSchema).describe(
      'Commit or ref to blame the file at. Omit to blame the working-tree version.',
    ),
    ignoreWhitespace: z.boolean().default(false).describe('Ignore whitespace changes (-w).'),
    limit: cappedIntSchema(1, MAX_LINES)
      .default(500)
      .describe(
        `Maximum lines returned, counted from startLine (or line 1), unless both startLine and endLine are passed (1–${MAX_LINES}).`,
      ),
  }),
  output: z.object({
    commits: z
      .array(BlameCommitSchema)
      .describe('Deduplicated commit metadata referenced by entries in lines.'),
    lines: z.array(BlameLineSchema).describe('Per-line commit attribution and content.'),
    range: z
      .object({
        start: z.number().int().min(0).describe('First line number included (0 if file is empty).'),
        end: z.number().int().min(0).describe('Last line number included (0 if file is empty).'),
      })
      .describe('Effective inclusive line range returned.'),
  }),
  enrichment: {
    resolvedRepo: ResolvedRepoEnrichmentSchema.optional(),
    truncated: z.boolean().optional().describe('True when limit cut the requested lines short.'),
    shown: z.number().optional().describe('Number of lines returned when truncated.'),
    cap: z.number().optional().describe('The limit applied when truncated.'),
    notice: z
      .string()
      .optional()
      .describe('Truncation or empty-file notice, and a limit reduced to its maximum.'),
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
      when: 'The resolved repository or filePath lies outside GIT_BASE_DIR.',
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
      when: 'The repository is bare and revision is omitted, so there is no working-tree file to blame.',
      recovery:
        'Pass revision (for example HEAD) to blame a committed version, or pass path naming a non-bare clone or linked worktree.',
      thrownBy: 'service',
    },
    {
      reason: 'outside_repository',
      code: JsonRpcErrorCode.ValidationError,
      when: 'filePath resolves outside the repository.',
      recovery:
        'Pass filePath relative to the repository root and inside it, or set path to the repository holding that file.',
      thrownBy: 'service',
    },
    {
      reason: 'ref_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'revision does not resolve to a valid commit or ref.',
      recovery: 'Check the revision name with git_list_refs or git_log.',
      thrownBy: 'service',
    },
    {
      reason: 'file_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'filePath is not a tracked file at the requested revision (a directory or submodule path included).',
      recovery:
        'Check the path with git_status, or find where it moved with git_log { paths, follow: true }.',
      thrownBy: 'service',
    },
    {
      reason: 'line_range_invalid',
      code: JsonRpcErrorCode.ValidationError,
      when: 'startLine is past the last line or exceeds endLine, or a range was passed for an empty file (data.lineCount).',
      recovery: "Use a range within the file's data.lineCount lines.",
      thrownBy: 'service',
    },
    {
      reason: 'output_limit_exceeded',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The file, or git blame output for the requested range, exceeded the server output buffer (data.maxBufferBytes).',
      recovery:
        'A file larger than data.maxBufferBytes (data.sizeBytes is set, or data.subcommand is "cat-file") cannot be blamed at any line range until the operator raises GIT_MAX_BUFFER_SIZE_MB. When data.subcommand is "blame", only the blame output overflowed: pass a narrower startLine/endLine pair, or a smaller limit when either is omitted.',
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    const repo = await resolveRepository(ctx, input.path);
    ctx.enrich({ resolvedRepo: { root: repo.root, source: repo.source } });

    const { values, joinNotice } = clampInputs(ctx, 'git_blame', input, { limit: MAX_LINES });
    const res = await blameFile(
      repo,
      {
        filePath: input.filePath,
        ...(input.startLine !== undefined ? { startLine: input.startLine } : {}),
        ...(input.endLine !== undefined ? { endLine: input.endLine } : {}),
        ...(input.revision !== undefined ? { revision: input.revision } : {}),
        ignoreWhitespace: input.ignoreWhitespace,
        limit: values.limit,
      },
      ctx,
    );

    if (res.truncation !== undefined) {
      const { cap, requestedEnd } = res.truncation;
      const { start, end } = res.blame.range;
      const nextLine = end + 1;
      const shownRange = `File has ${res.lineCount} lines; showing ${start}–${end}`;
      ctx.enrich.truncated({
        shown: res.blame.lines.length,
        cap,
        // A startLine/endLine pair ignores limit, so an endLine call continues with a pair no longer than limit.
        guidance: joinNotice(
          input.endLine === undefined
            ? `${shownRange}. Pass startLine: ${nextLine} to continue.`
            : `${shownRange} of the requested 1–${requestedEnd}. Pass startLine: ${nextLine} and endLine: ${Math.min(end + cap, requestedEnd)} to continue.`,
        ),
      });
    } else {
      const notice = joinNotice(
        res.lineCount === 0 ? 'File is empty (0 lines).' : undefined,
        input.startLine !== undefined && input.endLine !== undefined
          ? 'it does not apply when both startLine and endLine are passed'
          : undefined,
      );
      if (notice !== undefined) ctx.enrich.notice(notice);
    }

    return res.blame;
  },

  format(result) {
    const lines: string[] = [`**Range:** lines ${result.range.start}–${result.range.end}`];

    const commitLines = result.commits.map((c) => renderCommitLine({ ...c, subject: c.summary }));
    lines.push(...spaced(renderListSection('Commits', commitLines)));

    if (result.lines.length > 0) {
      lines.push('');
      lines.push('**Lines:**');
      const body = result.lines.map((l) => `${l.line} | ${l.hash} | ${l.content}`).join('\n');
      lines.push(fenceCodeBlock(body));
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
