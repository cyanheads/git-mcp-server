/**
 * @fileoverview `git_restore` tool definition — unstage index entries or
 * restore working-tree files from the index or a commit, capturing discarded
 * working-tree changes and at-risk untracked/ignored files first.
 * @module mcp-server/tools/definitions/git-restore
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { restorePaths } from '@/services/git/operations/local-write-ops.js';
import { resolveRepository } from '@/services/git/working-directory.js';
import {
  inlineSafe,
  optionalNonBlank,
  RecoveryEntrySchema,
  ResolvedRepoEnrichmentSchema,
  resolvedRepoEnrichmentTrailer,
  StatusCountsSchema,
  safeCodeSpan,
  safePathSchema,
  safeRefSchema,
} from '../schemas/common.js';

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
      reason: 'repository_locked',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Another git process held the repository lock across retries.',
      retryable: true,
      recovery:
        'Another git process is using this repository; retry shortly or inspect the reported lock file.',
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
      when: 'The source ref did not resolve.',
      recovery: 'Check the reference name with git_log or git_list_refs and retry.',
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
    const { status } = result;
    const lines: string[] = [
      `Restored (${result.target}): ${result.restored.length} path(s)`,
      `Status: branch=${status.branch !== null ? inlineSafe(status.branch) : 'detached'}, isClean=${String(status.isClean)}, staged=${status.stagedCount}, unstaged=${status.unstagedCount}, untracked=${status.untrackedCount}`,
    ];
    for (const filePath of result.restored) {
      lines.push(`- ${inlineSafe(filePath)}`);
    }
    if (result.recovery !== undefined && result.recovery.length > 0) {
      lines.push('Recovery captures:');
      for (const entry of result.recovery) {
        const pathsPart =
          entry.paths !== undefined && entry.paths.length > 0
            ? ` paths=[${entry.paths.map((p) => inlineSafe(p)).join(', ')}]`
            : '';
        lines.push(
          `- [${entry.kind}] ${safeCodeSpan(entry.ref)} -> ${safeCodeSpan(entry.hash)}${pathsPart}`,
        );
      }
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
