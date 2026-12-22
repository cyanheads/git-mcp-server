/**
 * @fileoverview `git_restore` tool definition — unstage index entries or
 * restore working-tree files from the index or a commit, capturing discarded
 * working-tree changes and at-risk untracked/ignored files first.
 * @module mcp-server/tools/definitions/git-restore
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { restorePaths } from '@/services/git/operations/local-write/restore-paths.js';
import { resolveRepository } from '@/services/git/working-directory.js';
import { safeCodeSpan } from '../format/markdown-safety.js';
import { renderRecoveryCaptures } from '../format/recovery-captures.js';
import { renderStatusCounts } from '../format/repository-state.js';
import { renderListSection } from '../format/sections.js';
import {
  ResolvedRepoEnrichmentSchema,
  resolvedRepoEnrichmentTrailer,
  safeNoticeEnrichmentTrailer,
} from '../schemas/enrichment.js';
import { optionalNonBlank, safePathSchema, safeRefSchema } from '../schemas/input-schemas.js';
import { RecoveryEntrySchema, StatusCountsSchema } from '../schemas/output-schemas.js';

export const gitRestoreTool = tool('git_restore', {
  title: 'Git Restore',
  description:
    'Unstage files from the index (`target: "staged"`, default) or restore working-tree files (`target: "worktree"` or `"both"`), optionally pulling file content from a `source` ref. Discarded working-tree changes and at-risk untracked/ignored paths are pinned under recovery before restoring.',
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
    paths: z
      .array(safePathSchema.describe('Repository-relative file path or pathspec to restore.'))
      .min(1)
      .describe('Repository-relative pathspecs to restore; pass `["."]` for everything.'),
    target: z
      .enum(['staged', 'worktree', 'both'])
      .default('staged')
      .describe(
        'Which area to restore: `staged` unstages only (safe default), `worktree` discards working-tree edits, `both` restores both.',
      ),
    source: optionalNonBlank(safeRefSchema).describe(
      'Optional commit or tree-ish to restore content from instead of the index or HEAD.',
    ),
  }),
  output: z.object({
    restored: z
      .array(z.string().describe('Repository-relative path affected by restore.'))
      .describe('Paths restored by the operation.'),
    target: z.enum(['staged', 'worktree', 'both']).describe('Target area that was restored.'),
    recovery: z
      .array(RecoveryEntrySchema)
      .optional()
      .describe('Pinned recovery captures created before discarding or overwriting files.'),
    status: StatusCountsSchema.describe('Post-restore working-tree status counts.'),
  }),
  enrichment: {
    resolvedRepo: ResolvedRepoEnrichmentSchema.optional(),
    notice: z
      .string()
      .optional()
      .describe('Says that the post-checkout hook failed after the restore, with its output.'),
  },
  enrichmentTrailer: {
    resolvedRepo: resolvedRepoEnrichmentTrailer,
    notice: safeNoticeEnrichmentTrailer,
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
      when: 'The repository is bare, so it has no working tree or index to restore.',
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
      reason: 'nested_repository',
      code: JsonRpcErrorCode.Conflict,
      when: 'Restoring the working tree would delete or overwrite files in a nested repository (data.paths), which a recovery capture cannot hold.',
      recovery:
        'Move the nested repositories in data.paths outside this working tree, or delete them if they are not needed, then retry.',
      thrownBy: 'service',
    },
    {
      reason: 'capture_failed',
      code: JsonRpcErrorCode.InternalError,
      when: 'Capturing working-tree changes failed before restoring files.',
      recovery:
        "Nothing was changed. Check free disk space and write access to the repository's git directory, then retry.",
      thrownBy: 'service',
    },
    {
      reason: 'pathspec_no_match',
      code: JsonRpcErrorCode.NotFound,
      when: 'A pathspec matched no tracked or staged files.',
      recovery: 'Check the file paths with git_status and retry.',
      thrownBy: 'service',
    },
    {
      reason: 'ref_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The source ref did not resolve, or names a file instead of a commit or tree.',
      recovery: 'Check the reference name with git_log or git_list_refs and retry.',
      thrownBy: 'service',
    },
    {
      reason: 'output_limit_exceeded',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Reading repository status exceeded the server output buffer limit, before or after restoring.',
      recovery:
        'Check whether the restore ran with git_status { includeUntracked: false } before restoring again.',
      thrownBy: 'service',
    },
    {
      reason: 'hook_rejected',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The post-checkout hook failed (its output is in data.hookOutput) and some requested paths (data.paths) do not match the restore source afterwards. data.captures lists what was captured first.',
      recovery:
        'Fix what data.hookOutput reports, then call git_restore again with the paths in data.paths.',
      thrownBy: 'service',
    },
  ],
  async handler(input, ctx) {
    const repo = await resolveRepository(ctx, input.path);
    ctx.enrich({ resolvedRepo: { root: repo.root, source: repo.source } });
    return restorePaths(
      repo,
      {
        paths: input.paths,
        target: input.target,
        ...(input.source !== undefined ? { source: input.source } : {}),
      },
      ctx,
    );
  },
  format(result) {
    const lines: string[] = [
      `Restored (${result.target})`,
      renderStatusCounts(result.status),
      ...renderListSection(
        'Paths',
        result.restored.map((filePath) => `- ${safeCodeSpan(filePath)}`),
        'none',
      ),
      ...renderRecoveryCaptures(result.recovery),
    ];
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
