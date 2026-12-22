/**
 * @fileoverview `git_reset` tool definition — move HEAD and optionally reset
 * the index and working tree, pinning uncommitted changes, at-risk paths, and
 * displaced commit tips under recovery before mutating.
 * @module mcp-server/tools/definitions/git-reset
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { resetRepository } from '@/services/git/operations/local-write/reset-repository.js';
import { resolveRepository } from '@/services/git/working-directory.js';
import { renderHeadTransition } from '../format/commits.js';
import { safeCodeSpan } from '../format/markdown-safety.js';
import { renderRecoveryCaptures } from '../format/recovery-captures.js';
import { renderListSection } from '../format/sections.js';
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
import { RecoveryEntrySchema } from '../schemas/output-schemas.js';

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
    notice: z
      .string()
      .optional()
      .describe(
        'Says that a reference-transaction hook failed on a reset that left HEAD where it already was, with its output.',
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
      reason: 'bare_repository',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The repository is bare and mode is not soft, so there is no index or working tree to reset.',
      recovery:
        "Pass mode: 'soft' to move HEAD in the bare repository, or pass path naming a non-bare clone or linked worktree.",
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
      when: 'A hard, merge, or keep reset would delete or overwrite files in a nested repository (data.paths), which a recovery capture cannot hold.',
      recovery:
        'Move the nested repositories in data.paths outside this working tree, or delete them if they are not needed, then retry.',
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
        "Reset with mode: 'hard' instead (local changes are captured first), or, on a branch with commits, stash them with git_stash { mode: 'push' } and reset again.",
      thrownBy: 'service',
    },
    {
      reason: 'no_commits',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Mode keep was used on a branch with no commits yet; git needs a HEAD commit to keep local changes against.',
      recovery:
        "Reset with mode: 'hard' instead (local changes are captured first), or make a first commit with git_commit and reset again.",
      thrownBy: 'service',
    },
    {
      reason: 'output_limit_exceeded',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Reading repository status or the changed paths exceeded the server output buffer limit, before or after resetting.',
      recovery:
        'Check where HEAD points with git_status { includeUntracked: false } before resetting again.',
      thrownBy: 'service',
    },
    {
      reason: 'hook_rejected',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A reference-transaction hook refused to move HEAD (its output is in data.hookOutput) after git had reset the index, and the files where the mode writes them. data.captures lists what was captured first.',
      recovery: 'Fix what data.hookOutput reports, then call git_reset again with the same input.',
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
      `Reset (${result.mode}): ${renderHeadTransition(result.previousHead, result.head)}`,
    ];
    if (result.commitsLeft !== undefined) {
      lines.push(`**Commits left off branch:** ${result.commitsLeft}`);
    }
    lines.push(
      ...renderListSection(
        'Files affected',
        result.filesAffected.map((filePath) => `- ${safeCodeSpan(filePath)}`),
      ),
      ...renderRecoveryCaptures(result.recovery),
    );
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
