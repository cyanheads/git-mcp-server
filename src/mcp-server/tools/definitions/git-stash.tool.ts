/**
 * @fileoverview `git_stash` tool definition — push, pop, apply, drop, or clear
 * stash entries with flat multi-mode validation, recovery pinning for dropped
 * stashes and at-risk paths, and structured conflict handling.
 * @module mcp-server/tools/definitions/git-stash
 */

import { nextToolSuggestionsSchema, tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { stashOperation } from '@/services/git/operations/local-write-ops.js';
import { resolveRepository } from '@/services/git/working-directory.js';
import {
  ConflictEntrySchema,
  inlineSafe,
  optionalNonBlank,
  RecoveryEntrySchema,
  ResolvedRepoEnrichmentSchema,
  resolvedRepoEnrichmentTrailer,
  StatusCountsSchema,
  safeCodeSpan,
  safeNoticeEnrichmentTrailer,
  safePathSchema,
  safePositionalString,
} from '../schemas/common.js';

const StashSummarySchema = z
  .object({
    selector: z.string().describe('Stash selector (for example `stash@{0}`) or commit hash.'),
    hash: z.string().describe('Full commit SHA of the stash entry.'),
    message: z.string().describe('Description recorded for the stash entry.'),
  })
  .describe('Stash entry created or applied.');

const DroppedStashSchema = z
  .object({
    selector: z.string().describe('Selector of the dropped stash entry.'),
    hash: z.string().describe('Full commit SHA pinned for recovery.'),
  })
  .describe('Dropped stash entry (pinned under recovery).');

export const gitStashTool = tool('git_stash', {
  title: 'Git Stash',
  description:
    'Save, apply, pop, drop, or clear git stash entries. Use `git_list_refs { kind: "stashes" }` to list stashes. Dropped stashes (from `drop`, `clear`, or clean `pop`) and at-risk untracked/ignored paths are pinned under recovery before mutating; conflicts on `pop`/`apply` are returned structurally with the stash entry kept.',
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
      .enum(['push', 'pop', 'apply', 'drop', 'clear'])
      .describe(
        'Stash action: `push` (optional: `message`, `includeUntracked`, `keepIndex`, `paths`), `pop` or `apply` (optional: `stash`, `restoreIndex`), `drop` (optional: `stash`), `clear` (no mode-specific fields).',
      ),
    message: optionalNonBlank(z.string().max(1000)).describe(
      'Optional description for `mode: "push"`.',
    ),
    includeUntracked: z
      .boolean()
      .optional()
      .describe('For `mode: "push"`, include untracked files (`--include-untracked`).'),
    keepIndex: z
      .boolean()
      .optional()
      .describe('For `mode: "push"`, leave staged changes in the index (`--keep-index`).'),
    paths: z
      .array(safePathSchema.describe('Repository-relative file path or pathspec to stash.'))
      .min(1)
      .optional()
      .describe('For `mode: "push"`, limit stashing to these repository-relative pathspecs.'),
    stash: optionalNonBlank(safePositionalString).describe(
      'For `pop`, `apply`, or `drop`: stash selector (default `stash@{0}`; bare integer `n` normalizes to `stash@{n}`; `apply` also accepts a recovery commit hash).',
    ),
    restoreIndex: z
      .boolean()
      .optional()
      .describe('For `pop` or `apply`, also restore staged index state (`--index`).'),
  }),
  output: z.object({
    mode: z.enum(['push', 'pop', 'apply', 'drop', 'clear']).describe('Stash mode executed.'),
    stash: StashSummarySchema.optional().describe(
      'Stash entry created by `push` or applied by `pop`/`apply`.',
    ),
    dropped: z
      .array(DroppedStashSchema)
      .optional()
      .describe('Stash entries removed by `drop`, `clear`, or clean `pop`.'),
    recovery: z
      .array(RecoveryEntrySchema)
      .optional()
      .describe('Pinned recovery captures for dropped stash commits or at-risk files.'),
    conflicts: z
      .array(ConflictEntrySchema)
      .optional()
      .describe('Conflicted files when `pop` or `apply` encountered merge conflicts.'),
    nextToolSuggestions: nextToolSuggestionsSchema.describe(
      'Pre-filled follow-up calls when `pop` or `apply` produced conflicts (empty otherwise).',
    ),
    status: StatusCountsSchema.describe('Post-operation working-tree status counts.'),
  }),
  enrichment: {
    resolvedRepo: ResolvedRepoEnrichmentSchema.optional(),
    notice: z
      .string()
      .optional()
      .describe('Operational notice (for example stash kept on conflict).'),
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
      when: 'Capturing stash commits or at-risk paths failed before mutating.',
      recovery:
        "Nothing was changed. Check free disk space and write access to the repository's git directory, then retry.",
      thrownBy: 'service',
    },
    {
      reason: 'missing_field',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A field required by the selected stash mode was omitted.',
      recovery: 'Pass the required field for this mode, or choose a different mode.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_combination',
      code: JsonRpcErrorCode.ValidationError,
      when: 'One or more supplied fields do not apply to the selected stash mode.',
      recovery: 'Remove the fields in data.fields because they do not apply to this mode.',
      thrownBy: 'service',
    },
    {
      reason: 'no_local_changes',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Mode push was called with nothing to stash.',
      recovery: 'Nothing to stash; check working-tree state with git_status.',
      thrownBy: 'service',
    },
    {
      reason: 'stash_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The requested stash entry does not exist.',
      recovery: "List available stash entries with git_list_refs { kind: 'stashes' }.",
      thrownBy: 'service',
    },
    {
      reason: 'local_changes_conflict',
      code: JsonRpcErrorCode.Conflict,
      when: 'Applying or popping the stash would overwrite uncommitted local changes.',
      recovery: 'Commit or stash the current local changes first, then apply the stash again.',
      thrownBy: 'service',
    },
  ],
  async handler(input, ctx) {
    const repo = await resolveRepository(ctx, input.path);
    ctx.enrich({ resolvedRepo: { root: repo.root, source: repo.source } });

    const { conflictNotice, ...result } = await stashOperation(
      repo,
      {
        mode: input.mode,
        ...(input.path !== undefined ? { path: input.path } : {}),
        ...(input.message !== undefined ? { message: input.message } : {}),
        ...(input.includeUntracked !== undefined
          ? { includeUntracked: input.includeUntracked }
          : {}),
        ...(input.keepIndex !== undefined ? { keepIndex: input.keepIndex } : {}),
        ...(input.paths !== undefined ? { paths: input.paths } : {}),
        ...(input.stash !== undefined ? { stash: input.stash } : {}),
        ...(input.restoreIndex !== undefined ? { restoreIndex: input.restoreIndex } : {}),
      },
      ctx,
    );

    if (conflictNotice !== undefined) {
      ctx.enrich({ notice: conflictNotice });
    }

    return result;
  },
  format(result) {
    const { status } = result;
    const lines: string[] = [
      `Stash (${result.mode})`,
      `Status: branch=${status.branch !== null ? inlineSafe(status.branch) : 'detached'}, isClean=${String(status.isClean)}, staged=${status.stagedCount}, unstaged=${status.unstagedCount}, untracked=${status.untrackedCount}`,
    ];

    if (result.stash !== undefined) {
      lines.push(
        `Entry: ${safeCodeSpan(result.stash.selector)} (${safeCodeSpan(result.stash.hash)}) — ${inlineSafe(result.stash.message)}`,
      );
    }

    if (result.dropped !== undefined && result.dropped.length > 0) {
      lines.push(`Dropped (${result.dropped.length}):`);
      for (const item of result.dropped) {
        lines.push(`- ${safeCodeSpan(item.selector)} (${safeCodeSpan(item.hash)})`);
      }
    }

    if (result.conflicts !== undefined && result.conflicts.length > 0) {
      lines.push(`Conflicts (${result.conflicts.length}):`);
      for (const c of result.conflicts) {
        lines.push(`- ${safeCodeSpan(c.kind)} ${inlineSafe(c.path)}`);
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

    if (result.nextToolSuggestions.length > 0) {
      lines.push('Next steps:');
      for (const s of result.nextToolSuggestions) {
        lines.push(
          `- ${safeCodeSpan(s.toolName)} ${safeCodeSpan(JSON.stringify(s.args))} — ${inlineSafe(s.reason)}`,
        );
      }
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
