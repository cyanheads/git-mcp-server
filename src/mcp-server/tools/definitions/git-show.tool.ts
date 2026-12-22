/**
 * @fileoverview `git_show` tool — inspects a single commit, annotated tag,
 * tree, blob, or file at a revision, with optional diff budgeting and
 * cryptographic signature verification.
 * @module mcp-server/tools/definitions/git-show
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { isReadOnlyMode } from '@/config/server-config.js';
import { MAX_BYTES_CEILING } from '@/services/git/operations/read/omitted-patches.js';
import { showObject } from '@/services/git/operations/read/show-object.js';
import { resolveRepository } from '@/services/git/working-directory.js';
import { renderCommitIdentityLines, renderRefsSuffix, renderSignature } from '../format/commits.js';
import { renderFileStatList } from '../format/diff-file-stats.js';
import {
  blockquoteLines,
  fenceCodeBlock,
  inlineSafe,
  safeCodeSpan,
} from '../format/markdown-safety.js';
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
import {
  CommitPersonSchema,
  DiffFileStatSchema,
  SignatureSchema,
} from '../schemas/output-schemas.js';

const ShowCommitSchema = z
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
      .array(z.string().describe('Decorated branch or tag name.'))
      .optional()
      .describe('Ref decorations pointing at this commit.'),
  })
  .describe('Commit metadata when the inspected object is a commit.');

const ShowTagSchema = z
  .object({
    name: z.string().describe('Tag name.'),
    target: z.string().describe('Target object SHA the tag points to.'),
    targetType: z.string().describe('Target object type (typically "commit").'),
    tagger: z.string().optional().describe('Tagger identity.'),
    date: z.string().optional().describe('ISO 8601 tag creation timestamp.'),
    subject: z.string().describe('First line of the tag annotation message.'),
    body: z.string().optional().describe('Remaining tag annotation lines, if any.'),
  })
  .describe('Annotated tag metadata when the inspected object is a tag.');

const ShowTreeEntrySchema = z
  .object({
    mode: z.string().describe('Git file mode (for example "100644" or "040000").'),
    type: z.string().describe('Object type ("blob", "tree", or "commit").'),
    hash: z.string().describe('Entry object SHA.'),
    name: z.string().describe('Entry filename within the tree.'),
  })
  .describe('Single entry in a git tree object.');

const NOT_A_REPO_RECOVERY = isReadOnlyMode()
  ? 'Call git_set_working_dir with an existing repository.'
  : 'Call git_init to create a repository there, or git_set_working_dir with an existing repository.';

/**
 * Says where `maxBytes` cut a blob and how to read on: inside `cutLine`, or at
 * a line boundary. `nextStartLine` is absent when no requested line follows.
 */
function describeBlobCut(cut: {
  atCeiling: boolean;
  cutLine: number | undefined;
  nextStartLine: number | undefined;
}): string {
  const { atCeiling, cutLine, nextStartLine } = cut;
  const limit = atCeiling ? `the ${MAX_BYTES_CEILING}-byte maxBytes ceiling` : 'maxBytes';
  const next = `startLine: ${nextStartLine} (with optional endLine)`;
  if (cutLine === undefined) {
    return `File content exceeded ${limit} and was truncated at a line boundary; pass ${next} ${atCeiling ? 'to read the next slice' : `to continue, or a larger maxBytes up to ${MAX_BYTES_CEILING} to read more at once`}.`;
  }
  const fact = `Line ${cutLine} exceeded ${limit} and was truncated at a UTF-8 boundary`;
  if (atCeiling) {
    return nextStartLine === undefined
      ? `${fact}; git_show cannot return the rest of it.`
      : `${fact}; pass ${next} to read subsequent lines.`;
  }
  const readMore = `pass a larger maxBytes up to ${MAX_BYTES_CEILING} to read more of this line`;
  return nextStartLine === undefined
    ? `${fact}; ${readMore}.`
    : `${fact}; ${readMore}, or ${next} to continue at the next line.`;
}

export const gitShowTool = tool('git_show', {
  title: 'Git Show',
  description:
    'Inspect one git object — commit, annotated tag, tree, blob, or a specific file at a revision — with optional GPG/SSH signature verification, a byte budget for patches or file content, and optional 1-based startLine/endLine slicing for blobs (including files larger than maxBytes or GIT_MAX_BUFFER_SIZE_MB). Works with stash selectors such as stash@{0}.',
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
      'Commit, tag, tree, blob, or stash selector (for example HEAD, v1.0.0, stash@{0}). Defaults to HEAD.',
    ),
    filePath: optionalNonBlank(safePathSchema).describe(
      'Repository-relative file path to inspect as of ref.',
    ),
    startLine: positiveIntSchema()
      .optional()
      .describe(
        '1-based starting line number when inspecting a blob (defaults to 1 when endLine is set).',
      ),
    endLine: positiveIntSchema()
      .optional()
      .describe(
        '1-based inclusive ending line number when inspecting a blob (clamped to EOF if past the last line).',
      ),
    detail: z
      .enum(['stat', 'patch'])
      .default('patch')
      .describe(
        'For commits: "stat" returns per-file statistics only, "patch" also includes unified hunks.',
      ),
    verifySignature: z
      .boolean()
      .default(false)
      .describe('Verify the GPG/SSH signature of the commit or annotated tag.'),
    maxBytes: cappedIntSchema(1024, MAX_BYTES_CEILING)
      .default(100_000)
      .describe(
        `Maximum UTF-8 byte budget for commit patches or blob content (1024–${MAX_BYTES_CEILING}).`,
      ),
  }),
  output: z.object({
    type: z.enum(['commit', 'tag', 'tree', 'blob']).describe('Resolved git object type.'),
    hash: z.string().describe('Full SHA of the resolved object.'),
    commit: ShowCommitSchema.optional().describe('Commit details when type is "commit".'),
    tag: ShowTagSchema.optional().describe('Annotated tag details when type is "tag".'),
    files: z
      .array(DiffFileStatSchema)
      .optional()
      .describe(
        'Per-file diff statistics when type is "commit". A merge or stash, like its patch, is compared with its first parent.',
      ),
    patch: z
      .string()
      .optional()
      .describe('Budgeted unified diff patch when type is "commit" and detail is "patch".'),
    content: z
      .string()
      .optional()
      .describe('UTF-8 text content when type is "blob" and binary is false.'),
    binary: z.boolean().optional().describe('True when a blob contains binary data.'),
    size: z.number().int().min(0).optional().describe('Blob size in bytes when type is "blob".'),
    range: z
      .object({
        start: z.number().int().min(1).describe('1-based starting line number included.'),
        end: z.number().int().min(1).describe('1-based inclusive ending line number included.'),
      })
      .optional()
      .describe('Inclusive 1-based line range returned when startLine or endLine was supplied.'),
    entries: z
      .array(ShowTreeEntrySchema)
      .optional()
      .describe('Directory entries when type is "tree".'),
    signature: SignatureSchema.optional().describe(
      'Signature verification result when verifySignature is true on a commit or tag.',
    ),
  }),
  enrichment: {
    resolvedRepo: ResolvedRepoEnrichmentSchema.optional(),
    truncated: z
      .boolean()
      .optional()
      .describe('True when patch or blob content was cut by maxBytes.'),
    shown: z.number().optional().describe('Bytes included in the response when truncated.'),
    cap: z.number().optional().describe('The maxBytes budget applied when truncated.'),
    notice: z
      .string()
      .optional()
      .describe(
        'Truncation or binary-blob guidance notice, and a maxBytes reduced to its maximum.',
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
      reason: 'ref_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'ref does not resolve, or names an object this repository does not hold (a submodule commit or an unfetched commit).',
      recovery:
        'Check the name with git_list_refs or git_log; for a submodule commit, call git_show with path set to the submodule checkout.',
      thrownBy: 'service',
    },
    {
      reason: 'file_not_in_ref',
      code: JsonRpcErrorCode.NotFound,
      when: 'filePath does not exist at the specified ref.',
      recovery:
        'List the files changed at that ref with git_show { detail: "stat" }, or search history with git_log { paths }.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_combination',
      code: JsonRpcErrorCode.ValidationError,
      when: 'startLine or endLine was passed for a non-blob object (commit, tag, or tree, including a directory filePath).',
      recovery:
        'Remove startLine and endLine (data.fields) to inspect a commit, tag, or tree, or pass filePath naming a file blob.',
      thrownBy: 'service',
    },
    {
      reason: 'line_range_invalid',
      code: JsonRpcErrorCode.ValidationError,
      when: 'startLine exceeds endLine, or startLine is past the end of the blob (including empty blobs, with data.lineCount).',
      recovery:
        'Pass 1-based bounds with startLine <= endLine within the blob (check data.lineCount when present), or omit both to read from line 1.',
      thrownBy: 'service',
    },
    {
      reason: 'output_limit_exceeded',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A commit patch exceeded the server output buffer (data.maxBufferBytes) before maxBytes could trim it.',
      recovery: 'Pass detail: "stat" to list a commit\'s changed files without hunks.',
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    const repo = await resolveRepository(ctx, input.path);
    ctx.enrich({ resolvedRepo: { root: repo.root, source: repo.source } });

    const { values, joinNotice } = clampInputs(ctx, 'git_show', input, {
      maxBytes: MAX_BYTES_CEILING,
    });
    const {
      truncatedShown,
      truncatedCap,
      nextStartLine,
      omittedPatchGuidance,
      truncatedMidFirstLine,
      ...result
    } = await showObject(
      repo,
      {
        ...(input.ref !== undefined ? { ref: input.ref } : {}),
        ...(input.filePath !== undefined ? { filePath: input.filePath } : {}),
        ...(input.startLine !== undefined ? { startLine: input.startLine } : {}),
        ...(input.endLine !== undefined ? { endLine: input.endLine } : {}),
        detail: input.detail,
        verifySignature: input.verifySignature,
        maxBytes: values.maxBytes,
      },
      ctx,
    );

    if (truncatedShown !== undefined && truncatedCap !== undefined) {
      const guidance =
        omittedPatchGuidance ??
        describeBlobCut({
          atCeiling: truncatedCap >= MAX_BYTES_CEILING,
          cutLine: truncatedMidFirstLine ? (input.startLine ?? 1) : undefined,
          nextStartLine,
        });
      ctx.enrich.truncated({
        shown: truncatedShown,
        cap: truncatedCap,
        guidance: joinNotice(guidance),
      });
    } else {
      const notice = joinNotice(
        result.binary
          ? 'Binary blob content is omitted from text output; size reports byte length.'
          : undefined,
      );
      if (notice !== undefined) ctx.enrich.notice(notice);
    }

    return result;
  },

  format(result) {
    const lines: string[] = [`**Object:** ${result.type} ${safeCodeSpan(result.hash)}`];

    if (result.commit !== undefined) {
      const c = result.commit;
      lines.push('');
      lines.push(
        `### Commit ${safeCodeSpan(c.shortHash)} ${inlineSafe(c.subject)}${renderRefsSuffix(c.refs)}`,
      );
      lines.push(...renderCommitIdentityLines(c));
      if (c.body !== undefined) {
        lines.push('');
        lines.push(blockquoteLines(c.body));
      }
    }

    if (result.tag !== undefined) {
      const t = result.tag;
      lines.push('');
      lines.push(`### Tag ${safeCodeSpan(t.name)}`);
      lines.push(`**Target:** ${inlineSafe(t.targetType)} ${safeCodeSpan(t.target)}`);
      if (t.tagger !== undefined) lines.push(`**Tagger:** ${inlineSafe(t.tagger)}`);
      if (t.date !== undefined) lines.push(`**Date:** ${inlineSafe(t.date)}`);
      lines.push(`**Subject:** ${inlineSafe(t.subject)}`);
      if (t.body !== undefined) {
        lines.push('');
        lines.push(blockquoteLines(t.body));
      }
    }

    if (result.signature !== undefined) {
      lines.push('');
      lines.push(renderSignature(result.signature));
    }

    lines.push(...spaced(renderFileStatList(result.files)));

    if (result.patch !== undefined && result.patch.length > 0) {
      lines.push('');
      lines.push(fenceCodeBlock(result.patch, 'diff'));
    }

    const entryLines = (result.entries ?? []).map(
      (e) =>
        `- ${safeCodeSpan(e.mode)} ${inlineSafe(e.type)} ${safeCodeSpan(e.hash)} ${safeCodeSpan(e.name)}`,
    );
    lines.push(...spaced(renderListSection('Tree entries', entryLines)));

    if (result.size !== undefined || result.binary !== undefined) {
      const meta: string[] = [];
      if (result.size !== undefined) meta.push(`**Size:** ${result.size} bytes`);
      if (result.binary !== undefined) meta.push(`**Binary:** ${result.binary}`);
      if (result.range !== undefined) {
        meta.push(`**Range:** lines ${result.range.start}–${result.range.end}`);
      }
      lines.push('');
      lines.push(meta.join(' | '));
    }

    if (result.content !== undefined) {
      lines.push('');
      lines.push(fenceCodeBlock(result.content));
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
