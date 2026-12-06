/**
 * @fileoverview `git_show` tool — inspects a single commit, annotated tag,
 * tree, blob, or file at a revision, with optional diff budgeting and
 * cryptographic signature verification.
 * @module mcp-server/tools/definitions/git-show
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { isReadOnlyMode } from '@/config/server-config.js';
import { showObject } from '@/services/git/operations/read-ops.js';
import { resolveRepository } from '@/services/git/working-directory.js';
import {
  blockquoteLines,
  CommitPersonSchema,
  DiffFileStatSchema,
  fenceCodeBlock,
  inlineSafe,
  optionalNonBlank,
  ResolvedRepoEnrichmentSchema,
  resolvedRepoEnrichmentTrailer,
  SignatureSchema,
  safeCodeSpan,
  safeNoticeEnrichmentTrailer,
  safePathSchema,
  safeRefSchema,
} from '../schemas/common.js';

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

export const gitShowTool = tool('git_show', {
  title: 'Git Show',
  description:
    'Inspect one git object — commit, annotated tag, tree, blob, or a specific file at a revision — with optional GPG/SSH signature verification and a byte budget for patches or file content. Works with stash selectors such as stash@{0}.',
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
    maxBytes: z
      .number()
      .int()
      .min(1024)
      .max(1_048_576)
      .default(100_000)
      .describe('Maximum UTF-8 byte budget for commit patches or blob content (1024–1048576).'),
  }),
  output: z.object({
    type: z.enum(['commit', 'tag', 'tree', 'blob']).describe('Resolved git object type.'),
    hash: z.string().describe('Full SHA of the resolved object.'),
    commit: ShowCommitSchema.optional().describe('Commit details when type is "commit".'),
    tag: ShowTagSchema.optional().describe('Annotated tag details when type is "tag".'),
    files: z
      .array(DiffFileStatSchema)
      .optional()
      .describe('Per-file diff statistics when type is "commit".'),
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
    notice: z.string().optional().describe('Truncation or binary-blob guidance notice.'),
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
      reason: 'ref_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'ref does not resolve to any object in the repository.',
      recovery: 'Check the name with git_list_refs or git_log.',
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
      reason: 'output_limit_exceeded',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Object or diff output exceeded the server output buffer limit.',
      recovery:
        'Pass detail: "stat" to inspect changed files without hunks, or pass a smaller maxBytes budget.',
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    const repo = await resolveRepository(ctx, input.path);
    ctx.enrich({ resolvedRepo: { root: repo.root, source: repo.source } });

    const res = await showObject(
      repo,
      {
        ...(input.ref !== undefined ? { ref: input.ref } : {}),
        ...(input.filePath !== undefined ? { filePath: input.filePath } : {}),
        detail: input.detail,
        verifySignature: input.verifySignature,
        maxBytes: input.maxBytes,
      },
      ctx,
    );

    if (res.truncatedShown !== undefined && res.truncatedCap !== undefined) {
      ctx.enrich.truncated({
        shown: res.truncatedShown,
        cap: res.truncatedCap,
        guidance:
          res.type === 'commit'
            ? 'Commit patch exceeded maxBytes; call git_diff with paths on the commit parent range to read omitted files.'
            : 'File content exceeded maxBytes and was truncated at a UTF-8 boundary; pass a larger maxBytes up to 1048576 to read more.',
      });
    } else if (res.binary) {
      ctx.enrich.notice(
        'Binary blob content is omitted from text output; size reports byte length.',
      );
    }

    const commit = res.commit
      ? {
          hash: res.commit.hash,
          shortHash: res.commit.shortHash,
          subject: res.commit.subject,
          ...(res.commit.body !== undefined ? { body: res.commit.body } : {}),
          author: res.commit.author,
          ...(res.commit.committer !== undefined ? { committer: res.commit.committer } : {}),
          parents: res.commit.parents,
          ...(res.commit.refs !== undefined ? { refs: res.commit.refs } : {}),
        }
      : undefined;

    return {
      type: res.type,
      hash: res.hash,
      ...(commit !== undefined ? { commit } : {}),
      ...(res.tag !== undefined ? { tag: res.tag } : {}),
      ...(res.files !== undefined ? { files: res.files } : {}),
      ...(res.patch !== undefined ? { patch: res.patch } : {}),
      ...(res.content !== undefined ? { content: res.content } : {}),
      ...(res.binary !== undefined ? { binary: res.binary } : {}),
      ...(res.size !== undefined ? { size: res.size } : {}),
      ...(res.entries !== undefined ? { entries: res.entries } : {}),
      ...(res.signature !== undefined ? { signature: res.signature } : {}),
    };
  },

  format(result) {
    const lines: string[] = [`**Object:** ${result.type} ${safeCodeSpan(result.hash)}`];

    if (result.commit !== undefined) {
      const c = result.commit;
      const refsPart =
        c.refs !== undefined && c.refs.length > 0
          ? ` (${c.refs.map((r) => inlineSafe(r)).join(', ')})`
          : '';
      lines.push('');
      lines.push(`### Commit ${safeCodeSpan(c.shortHash)} ${inlineSafe(c.subject)}${refsPart}`);
      lines.push(`**Hash:** ${safeCodeSpan(c.hash)}`);
      lines.push(
        `**Author:** ${inlineSafe(c.author.name)} <${inlineSafe(c.author.email)}> (${inlineSafe(c.author.date)})`,
      );
      if (c.committer !== undefined) {
        lines.push(
          `**Committer:** ${inlineSafe(c.committer.name)} <${inlineSafe(c.committer.email)}> (${inlineSafe(c.committer.date)})`,
        );
      }
      if (c.parents.length > 0) {
        lines.push(`**Parents:** ${c.parents.map((p) => safeCodeSpan(p)).join(', ')}`);
      }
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
      const sig = result.signature;
      const parts = [`status=${sig.status}`];
      if (sig.format !== undefined) parts.push(`format=${inlineSafe(sig.format)}`);
      if (sig.signer !== undefined) parts.push(`signer=${inlineSafe(sig.signer)}`);
      if (sig.key !== undefined) parts.push(`key=${inlineSafe(sig.key)}`);
      if (sig.detail !== undefined) parts.push(`detail=${inlineSafe(sig.detail)}`);
      lines.push('');
      lines.push(`**Signature:** ${parts.join(', ')}`);
    }

    if (result.files !== undefined && result.files.length > 0) {
      lines.push('');
      lines.push('### Files');
      for (const f of result.files) {
        const fromPart = f.from !== undefined ? ` (from ${safeCodeSpan(f.from)})` : '';
        const flags: string[] = [];
        if (f.excluded !== undefined) flags.push(`excluded: ${f.excluded}`);
        if (f.truncated !== undefined) flags.push(`truncated: ${f.truncated}`);
        const flagPart = flags.length > 0 ? ` [${flags.join(', ')}]` : '';
        lines.push(
          `- [${f.change}] ${safeCodeSpan(f.path)}${fromPart}: +${f.insertions}/-${f.deletions}, binary: ${f.binary}${flagPart}`,
        );
      }
    }

    if (result.patch !== undefined && result.patch.length > 0) {
      lines.push('');
      lines.push(fenceCodeBlock(result.patch, 'diff'));
    }

    if (result.entries !== undefined && result.entries.length > 0) {
      lines.push('');
      lines.push('### Tree entries');
      for (const e of result.entries) {
        lines.push(
          `- ${safeCodeSpan(e.mode)} ${inlineSafe(e.type)} ${safeCodeSpan(e.hash)} ${inlineSafe(e.name)}`,
        );
      }
    }

    if (result.size !== undefined || result.binary !== undefined) {
      const meta: string[] = [];
      if (result.size !== undefined) meta.push(`**Size:** ${result.size} bytes`);
      if (result.binary !== undefined) meta.push(`**Binary:** ${result.binary}`);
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
