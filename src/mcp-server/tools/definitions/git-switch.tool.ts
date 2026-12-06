/**
 * @fileoverview `git_switch` tool definition — switch branches, create and
 * switch to a new branch, or detach HEAD at a commit without discarding local
 * changes, capturing at-risk untracked/ignored files first.
 * @module mcp-server/tools/definitions/git-switch
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { switchBranch } from '@/services/git/operations/local-write-ops.js';
import { resolveRepository } from '@/services/git/working-directory.js';
import {
  inlineSafe,
  nonNegativeIntSchema,
  optionalNonBlank,
  RecoveryEntrySchema,
  ResolvedRepoEnrichmentSchema,
  resolvedRepoEnrichmentTrailer,
  safeCodeSpan,
  safePathSchema,
  safeRefSchema,
} from '../schemas/common.js';

const SwitchCommitSchema = z
  .object({
    hash: z.string().describe('Full commit SHA.'),
    shortHash: z.string().describe('Abbreviated commit SHA.'),
    subject: z.string().describe('Commit subject line.'),
    author: z.string().describe('Author name.'),
    date: z.string().describe('ISO 8601 author timestamp.'),
  })
  .describe('Recent commit on the switched-to HEAD.');

export const gitSwitchTool = tool('git_switch', {
  title: 'Git Switch',
  description:
    'Switch to an existing local or remote-tracking branch, create and switch to a new branch (`create: true`), or detach HEAD (`detach: true`). Never uses force: conflicting local changes fail safely, and any untracked/ignored files that would be overwritten are pinned under recovery first.',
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
    target: safeRefSchema.describe(
      'Branch name to switch to, new branch name when `create` is true, or any commit-ish when `detach` is true.',
    ),
    create: z
      .boolean()
      .default(false)
      .describe(
        'Create a new branch named `target` and switch to it (`--create`). Exclusive with `detach`.',
      ),
    startPoint: optionalNonBlank(safeRefSchema).describe(
      'Optional starting commit or branch when `create` is true.',
    ),
    detach: z
      .boolean()
      .default(false)
      .describe('Detach HEAD at `target` (`--detach`). Exclusive with `create`.'),
    track: z
      .boolean()
      .optional()
      .describe(
        'When `create` is true from a remote-tracking branch, explicitly enable or disable upstream tracking.',
      ),
  }),
  output: z.object({
    branch: z
      .string()
      .nullable()
      .describe('Active branch name after switching, or null when detached.'),
    head: z.string().describe('Full commit SHA of HEAD after switching.'),
    previousBranch: z
      .string()
      .optional()
      .describe('Previous branch name before switching (omitted if previously detached).'),
    created: z.boolean().describe('True when a new branch was created.'),
    upstream: z.string().optional().describe('Configured upstream tracking branch, if any.'),
    snapshot: z
      .object({
        isClean: z.boolean().describe('True when the working tree has no pending changes.'),
        stagedCount: nonNegativeIntSchema().describe('Number of staged entries.'),
        unstagedCount: nonNegativeIntSchema().describe('Number of unstaged tracked modifications.'),
        recentCommits: z
          .array(SwitchCommitSchema)
          .describe('Up to 3 most recent commits reachable from the new HEAD.'),
      })
      .describe('Post-switch repository orientation snapshot.'),
    recovery: z
      .array(RecoveryEntrySchema)
      .optional()
      .describe(
        'Pinned recovery captures for at-risk untracked/ignored paths overwritten on switch.',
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
      when: 'Capturing at-risk untracked or ignored files failed before switching.',
      recovery:
        "Nothing was changed. Check free disk space and write access to the repository's git directory, then retry.",
      thrownBy: 'service',
    },
    {
      reason: 'branch_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'No local or matching remote branch or target ref was found.',
      recovery:
        "List branches with git_list_refs { kind: 'branches', scope: 'all' }, or pass create: true.",
      thrownBy: 'service',
    },
    {
      reason: 'branch_exists',
      code: JsonRpcErrorCode.Conflict,
      when: 'create: true was passed for an already existing branch name.',
      recovery: 'Switch to the existing branch without create: true, or pick another branch name.',
      thrownBy: 'service',
    },
    {
      reason: 'local_changes_conflict',
      code: JsonRpcErrorCode.Conflict,
      when: 'Switching would overwrite uncommitted local changes.',
      recovery:
        "Stash them with git_stash { mode: 'push' } or discard them with git_restore { paths: data.paths, target: 'worktree' }, then switch again.",
      thrownBy: 'service',
    },
    {
      reason: 'operation_in_progress',
      code: JsonRpcErrorCode.Conflict,
      when: 'A merge, rebase, cherry-pick, or revert is currently in progress.',
      recovery:
        'Finish or abort the in-progress operation first; git_status shows which one is active.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_combination',
      code: JsonRpcErrorCode.ValidationError,
      when: 'create was combined with detach, or startPoint/track was passed without create.',
      recovery:
        'Use create for a new branch or detach for a commit, not both, and pass startPoint/track only with create.',
      thrownBy: 'service',
    },
  ],
  async handler(input, ctx) {
    const repo = await resolveRepository(ctx, input.path);
    ctx.enrich({ resolvedRepo: { root: repo.root, source: repo.source } });
    return switchBranch(
      repo,
      {
        target: input.target,
        create: input.create,
        detach: input.detach,
        ...(input.startPoint !== undefined ? { startPoint: input.startPoint } : {}),
        ...(input.track !== undefined ? { track: input.track } : {}),
      },
      ctx,
    );
  },
  format(result) {
    const targetLabel = result.branch !== null ? inlineSafe(result.branch) : 'HEAD (detached)';
    const lines: string[] = [
      `Switched to ${targetLabel} (${safeCodeSpan(result.head)}) | created=${String(result.created)}`,
    ];
    if (result.previousBranch !== undefined) {
      lines.push(`Previous branch: ${inlineSafe(result.previousBranch)}`);
    }
    if (result.upstream !== undefined) {
      lines.push(`Upstream: ${inlineSafe(result.upstream)}`);
    }
    lines.push(
      `Snapshot: isClean=${String(result.snapshot.isClean)}, staged=${result.snapshot.stagedCount}, unstaged=${result.snapshot.unstagedCount}`,
    );
    if (result.snapshot.recentCommits.length > 0) {
      lines.push('Recent commits:');
      for (const c of result.snapshot.recentCommits) {
        lines.push(
          `- ${safeCodeSpan(c.shortHash)} (${c.hash}) ${inlineSafe(c.subject)} — ${inlineSafe(c.author)} (${c.date})`,
        );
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
