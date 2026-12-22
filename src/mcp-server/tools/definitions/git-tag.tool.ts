/**
 * @fileoverview `git_tag` tool definition — create lightweight, annotated, or
 * signed tags and delete tags, pinning replaced or deleted tag objects under
 * recovery and reading back actual signature status.
 * @module mcp-server/tools/definitions/git-tag
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { manageTag } from '@/services/git/operations/local-write/manage-tag.js';
import { resolveRepository } from '@/services/git/working-directory.js';
import { renderSigningLines } from '../format/commits.js';
import { safeCodeSpan } from '../format/markdown-safety.js';
import { renderRecoveryCaptures } from '../format/recovery-captures.js';
import {
  ResolvedRepoEnrichmentSchema,
  resolvedRepoEnrichmentTrailer,
} from '../schemas/enrichment.js';
import {
  optionalNonBlank,
  safeBranchOrTagNameSchema,
  safePathSchema,
  safeRefSchema,
} from '../schemas/input-schemas.js';
import { RecoveryEntrySchema } from '../schemas/output-schemas.js';

export const gitTagTool = tool('git_tag', {
  title: 'Git Tag',
  description:
    'Create or delete local git tags. Passing `message` creates an annotated tag; signing follows `GIT_SIGN_COMMITS` / git config and reads back actual signature status. Replaced or deleted tag objects are pinned under recovery before mutating. List tags with `git_list_refs { kind: "tags" }` and push tags with `git_push`.',
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: false,
  },
  auth: ['tool:git:write'],
  input: z.object({
    path: optionalNonBlank(safePathSchema).describe(
      'Repository path (absolute, or relative to the active session repository). Omit to use the active repository.',
    ),
    mode: z
      .enum(['create', 'delete'])
      .describe(
        'Tag operation: `create` (requires `name`; optional `target`, `message`, `force`), `delete` (requires `name`).',
      ),
    name: safeBranchOrTagNameSchema.describe('Tag name to create or delete.'),
    target: optionalNonBlank(safeRefSchema).describe(
      'For `mode: "create"`, commit or object ref to tag (defaults to `HEAD`).',
    ),
    message: optionalNonBlank(z.string().max(10_000)).describe(
      'For `mode: "create"`, annotation message (creates an annotated tag).',
    ),
    force: z
      .boolean()
      .optional()
      .describe('For `mode: "create"`, overwrite an existing tag with the same name.'),
  }),
  output: z.object({
    mode: z.enum(['create', 'delete']).describe('Tag mode executed.'),
    tag: z
      .object({
        name: z.string().describe('Tag name.'),
        target: z.string().describe('Target commit or object SHA.'),
        annotated: z.boolean().describe('True when the tag is an annotated tag object.'),
        signed: z
          .boolean()
          .describe('True when a cryptographic signature was read back from the tag object.'),
      })
      .describe('Metadata of the created or deleted tag.'),
    signingWarning: z
      .string()
      .optional()
      .describe(
        'Warning emitted when tag signing failed and the server fell back to an unsigned tag.',
      ),
    previousTarget: z
      .string()
      .optional()
      .describe('Previous tag object or target SHA replaced or deleted (pinned under recovery).'),
    recovery: z
      .array(RecoveryEntrySchema)
      .optional()
      .describe('Pinned recovery references for replaced or deleted tags.'),
  }),
  enrichment: {
    resolvedRepo: ResolvedRepoEnrichmentSchema.optional(),
  },
  enrichmentTrailer: {
    resolvedRepo: resolvedRepoEnrichmentTrailer,
  },
  errors: [
    {
      reason: 'no_working_directory',
      code: JsonRpcErrorCode.ValidationError,
      when: 'No repository path could be resolved from argument, session, client roots, or launch directory.',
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
      when: 'The resolved directory does not exist.',
      recovery: 'Check the directory exists, then call git_set_working_dir with its absolute path.',
      thrownBy: 'service',
    },
    {
      reason: 'not_a_repository',
      code: JsonRpcErrorCode.NotFound,
      when: 'The resolved directory is not inside a git repository.',
      recovery:
        'Call git_init to create a repository there, or git_set_working_dir with an existing repository.',
      thrownBy: 'service',
    },
    {
      reason: 'outside_base_dir',
      code: JsonRpcErrorCode.Forbidden,
      when: 'The resolved repository lies outside GIT_BASE_DIR.',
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
      reason: 'repository_locked',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Another git process held the repository lock across retries.',
      retryable: true,
      recovery:
        'Another git process is using this repository; retry shortly. If none is running and the lock is old, a crashed process left data.lockFile behind and a person must delete it.',
      thrownBy: 'service',
    },
    {
      reason: 'capture_failed',
      code: JsonRpcErrorCode.InternalError,
      when: 'Pinning the previous tag object failed before mutating.',
      recovery:
        "Nothing was changed. Check free disk space and write access to the repository's git directory, then retry.",
      thrownBy: 'service',
    },
    {
      reason: 'invalid_combination',
      code: JsonRpcErrorCode.ValidationError,
      when: 'One or more supplied fields do not apply to the selected tag mode.',
      recovery: 'Remove the fields in data.fields because they do not apply to this mode.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_ref_name',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The requested tag name violates git ref-format rules (for example "..", ".lock", "~", "^", or ":").',
      recovery:
        'Choose a valid git tag name without "..", whitespace, control characters, or trailing ".lock" and retry.',
      thrownBy: 'service',
    },
    {
      reason: 'tag_exists',
      code: JsonRpcErrorCode.Conflict,
      when: 'A tag with the same name already exists and force is false, or an existing tag blocks the name (`v1` blocks `v1/rc`).',
      recovery:
        'Pick another tag name, or pass force: true to overwrite a tag of exactly that name.',
      thrownBy: 'service',
    },
    {
      reason: 'tag_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The tag named for deletion does not exist.',
      recovery: "List available tags with git_list_refs { kind: 'tags' } and retry.",
      thrownBy: 'service',
    },
    {
      reason: 'ref_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The target ref for tag creation did not resolve.',
      recovery: 'Find a valid target commit SHA with git_log and retry.',
      thrownBy: 'service',
    },
    {
      reason: 'signing_failed',
      code: JsonRpcErrorCode.ConfigurationError,
      when: 'Git config required tag signing and signing failed.',
      recovery:
        'Fix the signing setup available to the server process (user.signingKey, gpg/ssh agent), set GIT_SIGN_COMMITS=true to fall back to unsigned, or GIT_SIGN_COMMITS=false to disable signing.',
      thrownBy: 'service',
    },
    {
      reason: 'hook_rejected',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A reference-transaction hook refused the tag update (its output is in data.hookOutput). The message says where the tag points now.',
      recovery: 'Fix what data.hookOutput reports, then call git_tag again with the same input.',
      thrownBy: 'service',
    },
  ],
  async handler(input, ctx) {
    const repo = await resolveRepository(ctx, input.path);
    ctx.enrich({ resolvedRepo: { root: repo.root, source: repo.source } });
    return manageTag(
      repo,
      {
        mode: input.mode,
        name: input.name,
        ...(input.path !== undefined ? { path: input.path } : {}),
        ...(input.target !== undefined ? { target: input.target } : {}),
        ...(input.message !== undefined ? { message: input.message } : {}),
        ...(input.force !== undefined ? { force: input.force } : {}),
      },
      ctx,
    );
  },
  format(result) {
    const lines: string[] = [
      `Tag (${result.mode}): ${safeCodeSpan(result.tag.name)} -> ${safeCodeSpan(result.tag.target)} (annotated: ${result.tag.annotated})`,
      ...renderSigningLines({ signed: result.tag.signed, signingWarning: result.signingWarning }),
    ];
    if (result.previousTarget !== undefined) {
      lines.push(`**Previous target:** ${safeCodeSpan(result.previousTarget)}`);
    }
    lines.push(...renderRecoveryCaptures(result.recovery));
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
