/**
 * @fileoverview `git_add` tool definition — stage working-tree files by
 * pathspec or stage selected hunks from a unified diff patch.
 * @module mcp-server/tools/definitions/git-add
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { stageChanges } from '@/services/git/operations/local-write/stage-changes.js';
import { resolveRepository } from '@/services/git/working-directory.js';
import { renderChangeEntry } from '../format/diff-file-stats.js';
import { renderListSection } from '../format/sections.js';
import {
  ResolvedRepoEnrichmentSchema,
  resolvedRepoEnrichmentTrailer,
} from '../schemas/enrichment.js';
import {
  nonNegativeIntSchema,
  optionalNonBlank,
  safePathSchema,
} from '../schemas/input-schemas.js';

const StagedEntrySchema = z
  .object({
    path: z.string().describe('Repository-relative path of the staged file.'),
    from: z.string().optional().describe('Original path if the file was renamed or copied.'),
    change: z
      .enum(['added', 'modified', 'deleted', 'renamed', 'copied', 'type-changed'])
      .describe('Staged change type.'),
  })
  .describe('A single staged file entry in the index.');

export const gitAddTool = tool('git_add', {
  title: 'Git Add',
  description:
    'Stage changes into the git index by pathspec or by unified diff patch. Pass either `paths` (use `["."]` to stage everything) or `patch` (hunks from `git_diff`), never both; returns the resulting staged entries and remaining unstaged/untracked counts.',
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  auth: ['tool:git:write'],
  input: z.object({
    path: optionalNonBlank(safePathSchema).describe(
      'Repository path (absolute, or relative to the active session repository). Omit to use the active repository.',
    ),
    paths: z
      .array(safePathSchema.describe('Repository-relative file path or pathspec to stage.'))
      .min(1)
      .optional()
      .describe(
        'Repository-relative pathspecs to stage; pass `["."]` to stage all changes. Mutually exclusive with `patch`.',
      ),
    patch: optionalNonBlank(z.string().max(10_485_760)).describe(
      'Unified diff patch (as produced by `git_diff`) whose hunks will be staged into the index. To stage part of a file, keep its header lines and drop the other hunks; a missing final newline is added, and the `@@` line counts are recomputed when git cannot read the patch with the ones sent. Mutually exclusive with `paths`.',
    ),
    trackedOnly: z
      .boolean()
      .default(false)
      .describe('With `paths`, stage modifications and deletions of tracked files only (`-u`).'),
    force: z
      .boolean()
      .default(false)
      .describe('With `paths`, allow staging files matched by `.gitignore` (`-f`).'),
  }),
  output: z.object({
    staged: z
      .array(StagedEntrySchema)
      .describe('All entries currently staged in the index after the operation.'),
    unstagedRemaining: nonNegativeIntSchema().describe(
      'Number of tracked files with unstaged working-tree modifications remaining.',
    ),
    untrackedRemaining: nonNegativeIntSchema().describe(
      'Number of untracked files remaining in the working tree.',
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
      when: 'The repository is bare, so it has no working tree or index to stage into.',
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
      reason: 'paths_or_patch_required',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Neither or both of paths and patch were supplied.',
      recovery: 'Pass paths (use ["."] for everything) or patch, not both.',
      thrownBy: 'service',
    },
    {
      reason: 'pathspec_no_match',
      code: JsonRpcErrorCode.NotFound,
      when: 'A supplied pathspec matched no files.',
      recovery: 'Check the available repository paths with git_status and retry.',
      thrownBy: 'service',
    },
    {
      reason: 'patch_does_not_apply',
      code: JsonRpcErrorCode.Conflict,
      when: 'git read the patch, but it does not match the index: a hunk differs from the staged content, or its file is missing there.',
      recovery:
        'Regenerate the patch from a fresh git_diff and retry; hunks must match the content already in the index.',
      thrownBy: 'service',
    },
    {
      reason: 'patch_malformed',
      code: JsonRpcErrorCode.ValidationError,
      when: 'git cannot read the patch as a unified diff, even with a final newline added and the hunk line counts recomputed.',
      recovery:
        'Pass the text git_diff returns: the diff --git, --- and +++ header lines, then whole hunks where every line starts with a space, +, -, or \\.',
      thrownBy: 'service',
    },
    {
      reason: 'output_limit_exceeded',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Reading the index after staging exceeded the server output buffer limit; the staging itself completed.',
      recovery:
        'The changes were staged; inspect the index with git_diff { staged: true } or git_status { includeUntracked: false } before staging again.',
      thrownBy: 'service',
    },
  ],
  async handler(input, ctx) {
    const repo = await resolveRepository(ctx, input.path);
    ctx.enrich({ resolvedRepo: { root: repo.root, source: repo.source } });
    return stageChanges(
      repo,
      {
        ...(input.paths !== undefined ? { paths: input.paths } : {}),
        ...(input.patch !== undefined ? { patch: input.patch } : {}),
        trackedOnly: input.trackedOnly,
        force: input.force,
      },
      ctx,
    );
  },
  format(result) {
    const lines: string[] = [
      `**Unstaged remaining:** ${result.unstagedRemaining} | **Untracked remaining:** ${result.untrackedRemaining}`,
      ...renderListSection('Staged', result.staged.map(renderChangeEntry), 'none'),
    ];
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
