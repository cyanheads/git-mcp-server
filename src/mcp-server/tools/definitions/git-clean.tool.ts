/**
 * @fileoverview `git_clean` tool definition — preview or permanently delete
 * untracked files and directories. Defaults to safe `preview: true`; removal
 * (`preview: false`) is irreversible and gated behind confirmation (`confirmed`
 * argument or MCP elicitation under `GIT_ELICIT_CONFIRMATION=true`).
 * @module mcp-server/tools/definitions/git-clean
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { isElicitConfirmationMode } from '@/config/server-config.js';
import { cleanRepository } from '@/services/git/operations/local-write/clean-repository.js';
import { resolveRepository } from '@/services/git/working-directory.js';
import { safeCodeSpan } from '../format/markdown-safety.js';
import { renderListSection } from '../format/sections.js';
import {
  ResolvedRepoEnrichmentSchema,
  resolvedRepoEnrichmentTrailer,
} from '../schemas/enrichment.js';
import { optionalNonBlank, safePathSchema } from '../schemas/input-schemas.js';

const gitCleanBaseFields = {
  path: optionalNonBlank(safePathSchema).describe(
    'Repository path (absolute, or relative to the active session repository). Omit to use the active repository.',
  ),
  preview: z
    .boolean()
    .default(true)
    .describe(
      'When true (default), list what would be deleted without removing anything; set false to permanently delete.',
    ),
  directories: z.boolean().default(false).describe('Also include untracked directories (`-d`).'),
  ignored: z
    .boolean()
    .default(false)
    .describe('Also include ignored files such as build artifacts or local `.env` files (`-x`).'),
  paths: z
    .array(safePathSchema.describe('Repository-relative file path or pathspec to clean.'))
    .min(1)
    .optional()
    .describe('Optional repository-relative pathspecs to scope the clean operation.'),
};

const gitCleanInputSchema = isElicitConfirmationMode()
  ? z.object(gitCleanBaseFields)
  : z.object({
      ...gitCleanBaseFields,
      confirmed: z
        .boolean()
        .default(false)
        .describe(
          'Must be true when `preview` is false to confirm permanent deletion of untracked files.',
        ),
    });

export const gitCleanTool = tool('git_clean', {
  title: 'Git Clean',
  description:
    'Preview (`preview: true`, default) or permanently remove (`preview: false`) untracked files and directories from the working tree. Removed files are NOT recoverable by git or server recovery refs; always preview before confirming deletion.',
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: false,
  },
  auth: ['tool:git:write'],
  input: gitCleanInputSchema,
  output: z.object({
    preview: z
      .boolean()
      .describe(
        'True when this call was a dry-run preview; false when files were permanently deleted.',
      ),
    files: z
      .array(z.string().describe('Repository-relative file path.'))
      .describe('Untracked files that would be removed (preview) or were permanently removed.'),
    directories: z
      .array(z.string().describe('Repository-relative directory path.'))
      .describe(
        'Untracked directories that would be removed (preview) or were permanently removed.',
      ),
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
      when: 'A resolved repository or file path lies outside GIT_BASE_DIR.',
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
      when: 'The repository is bare, so it has no working tree to clean.',
      recovery:
        "Add a linked worktree with git_worktree { mode: 'add' } and pass its path, or pass path naming a non-bare clone.",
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
      reason: 'repository_locked',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Another git process held the repository lock across retries.',
      retryable: true,
      recovery:
        'Another git process is using this repository; retry shortly. If none is running and the lock is old, a crashed process left data.lockFile behind and a person must delete it.',
      thrownBy: 'service',
    },
    {
      reason: 'confirmation_required',
      code: JsonRpcErrorCode.ValidationError,
      when: 'preview is false without confirmed: true in argument-confirmation mode.',
      recovery:
        'Review git_clean { preview: true }, then call again with preview: false and confirmed: true.',
      thrownBy: 'service',
    },
    {
      reason: 'confirmation_declined',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The user declined or cancelled the interactive confirmation prompt.',
      recovery:
        'The user declined; leave the files or remove them with a narrower paths list after asking again.',
      thrownBy: 'service',
    },
    {
      reason: 'output_limit_exceeded',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The list of untracked files exceeded the server output buffer limit; nothing was removed.',
      recovery: 'Narrow the clean with paths, or leave ignored false, and preview again.',
      thrownBy: 'service',
    },
  ],
  async handler(input, ctx) {
    const repo = await resolveRepository(ctx, input.path);
    ctx.enrich({ resolvedRepo: { root: repo.root, source: repo.source } });
    const confirmed =
      'confirmed' in input && typeof input.confirmed === 'boolean' ? input.confirmed : undefined;

    return cleanRepository(
      repo,
      {
        preview: input.preview,
        directories: input.directories,
        ignored: input.ignored,
        ...(input.paths !== undefined ? { paths: input.paths } : {}),
        ...(confirmed !== undefined ? { confirmed } : {}),
      },
      ctx,
    );
  },
  format(result) {
    const action = result.preview ? 'Would remove' : 'Removed';
    const lines: string[] = [
      `Clean (preview: ${result.preview}): ${action} ${result.files.length} file(s), ${result.directories.length} directory(ies)`,
      ...renderListSection(
        'Files',
        result.files.map((file) => `- ${safeCodeSpan(file)}`),
      ),
      ...renderListSection(
        'Directories',
        result.directories.map((dir) => `- ${safeCodeSpan(dir)}`),
      ),
    ];
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
