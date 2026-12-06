/**
 * @fileoverview `git_reset` tool definition — move HEAD and optionally reset
 * the index and working tree, pinning uncommitted changes, at-risk paths, and
 * displaced commit tips under recovery before mutating.
 * @module mcp-server/tools/definitions/git-reset
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { resetRepository } from '@/services/git/operations/local-write-ops.js';
import { resolveRepository } from '@/services/git/working-directory.js';
import {
  inlineSafe,
  optionalNonBlank,
  positiveIntSchema,
  RecoveryEntrySchema,
  ResolvedRepoEnrichmentSchema,
  resolvedRepoEnrichmentTrailer,
  safeCodeSpan,
  safePathSchema,
  safeRefSchema,
} from '../schemas/common.js';

export const gitResetTool = tool('git_reset', {
  title: 'Git Reset',
  description:
    'Reset the current branch HEAD (and optionally the index and working tree) to `target` (default `HEAD`) using `soft`, `mixed` (default), `hard`, `merge`, or `keep`. Discarded changes, overwritten untracked/ignored files, and displaced branch tips are pinned under recovery before resetting.',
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
      .enum(['soft', 'mixed', 'hard', 'merge', 'keep'])
      .default('mixed')
      .describe(
        'Reset mode: `soft` moves HEAD only, `mixed` (default) also resets index, `hard` resets index and working tree, `merge` resets index/worktree preserving unstaged files, `keep` resets index/worktree while aborting on conflicting local edits.',
      ),
    target: optionalNonBlank(safeRefSchema).describe(
      'Target commit-ish to reset to (defaults to `HEAD`).',
    ),
  }),
  output: z.object({
    mode: z.enum(['soft', 'mixed', 'hard', 'merge', 'keep']).describe('Reset mode executed.'),
    previousHead: z.string().describe('Full commit SHA of HEAD prior to reset (empty if unborn).'),
    head: z.string().describe('Full commit SHA of HEAD after reset (empty if unborn).'),
    filesAffected: z
      .array(z.string().describe('Repository-relative path affected by the reset.'))
      .describe('Files differing between previous and new HEAD or changed in index/worktree.'),
    recovery: z
      .array(RecoveryEntrySchema)
      .optional()
      .describe(
        'Pinned recovery captures for discarded changes, at-risk files, or displaced tips.',
      ),
    commitsLeft: positiveIntSchema()
      .optional()
      .describe(
        'Number of commits no longer reachable from HEAD when resetting backward; restore via `git_reset { mode: "hard", target: "<previousHead>" }`.',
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
      when: 'The resolved repository lies outside GIT_BASE_DIR.',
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
      when: 'Capturing working-tree state or old tip failed before running reset.',
      recovery:
        "Nothing was changed. Check free disk space and write access to the repository's git directory, then retry.",
      thrownBy: 'service',
    },
    {
      reason: 'ref_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The reset target ref did not resolve to a commit.',
      recovery: 'Find a valid commit SHA with git_log or git_reflog and retry.',
      thrownBy: 'service',
    },
    {
      reason: 'local_changes_conflict',
      code: JsonRpcErrorCode.Conflict,
      when: 'Reset mode keep or merge would overwrite local changes.',
      recovery:
        "Stash local changes with git_stash { mode: 'push' } or use mode: 'hard' (changes are captured first).",
      thrownBy: 'service',
    },
  ],
  async handler(input, ctx) {
    const repo = await resolveRepository(ctx, input.path);
    ctx.enrich({ resolvedRepo: { root: repo.root, source: repo.source } });
    return resetRepository(
      repo,
      {
        mode: input.mode,
        ...(input.target !== undefined ? { target: input.target } : {}),
      },
      ctx,
    );
  },
  format(result) {
    const lines: string[] = [
      `Reset (${result.mode}): ${safeCodeSpan(result.previousHead || '(unborn)')} -> ${safeCodeSpan(result.head || '(unborn)')}`,
    ];
    if (result.commitsLeft !== undefined) {
      lines.push(`Commits left off branch: ${result.commitsLeft}`);
    }
    if (result.filesAffected.length > 0) {
      lines.push(`Files affected (${result.filesAffected.length}):`);
      for (const filePath of result.filesAffected) {
        lines.push(`- ${inlineSafe(filePath)}`);
      }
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
