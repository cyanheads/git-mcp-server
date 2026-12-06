/**
 * @fileoverview `git_rebase` tool definition — standard, autosquash, or
 * declarative interactive `plan` rebase with start, continue, skip, and abort
 * modes, pre-rebase tip recovery capture, and structured conflict handling.
 * @module mcp-server/tools/definitions/git-rebase
 */

import { nextToolSuggestionsSchema, tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { rebaseOperation } from '@/services/git/operations/sequencer-ops.js';
import { resolveRepository } from '@/services/git/working-directory.js';
import {
  ConflictEntrySchema,
  inlineSafe,
  nonNegativeIntSchema,
  optionalNonBlank,
  positiveIntSchema,
  RecoveryEntrySchema,
  ResolvedRepoEnrichmentSchema,
  resolvedRepoEnrichmentTrailer,
  safeCodeSpan,
  safePathSchema,
  safeRefSchema,
} from '../schemas/common.js';

const RebasePlanEntrySchema = z
  .object({
    action: z
      .enum(['pick', 'reword', 'squash', 'fixup', 'drop'])
      .describe(
        'Action for this commit (`pick`, `reword`, `squash`, `fixup`, or `drop`). First entry cannot be `squash` or `fixup`.',
      ),
    commit: safeRefSchema.describe('Commit SHA or ref from the upstream..HEAD replay set.'),
    message: optionalNonBlank(z.string().max(10_000)).describe(
      'Required commit message for `reword`; optional override message for `squash`.',
    ),
  })
  .describe('Single declarative step in a rebase todo plan.');

export const gitRebaseTool = tool('git_rebase', {
  title: 'Git Rebase',
  description:
    'Rebase the current branch onto `upstream` (or `--onto`), optionally using a declarative `plan` (`pick`, `reword`, `squash`, `fixup`, `drop`) or `autosquash`. Requires a clean working tree, pins the pre-rebase tip under recovery before starting, and returns conflicts structurally with pre-filled `nextToolSuggestions`.',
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
      .enum(['start', 'continue', 'skip', 'abort'])
      .default('start')
      .describe(
        'Rebase phase: `start` (default; requires `upstream`; optional `onto`, `plan`, `autosquash`, `rebaseMerges`), `continue`, `skip`, or `abort` (no extra fields).',
      ),
    upstream: optionalNonBlank(safeRefSchema).describe(
      'Upstream ref defining the commit replay set (commits reachable from HEAD but not upstream). Required for `mode: "start"`.',
    ),
    onto: optionalNonBlank(safeRefSchema).describe(
      'For `mode: "start"`, replay commits onto this ref instead of `upstream` (`--onto`).',
    ),
    plan: z
      .array(RebasePlanEntrySchema)
      .min(1)
      .optional()
      .describe(
        'For `mode: "start"`, declarative interactive todo plan listing every commit in `upstream...HEAD` exactly once. Exclusive with `autosquash` and `rebaseMerges`.',
      ),
    autosquash: z
      .boolean()
      .optional()
      .describe(
        'For `mode: "start"`, automatically fold `fixup!` and `squash!` commits (`--autosquash`). Exclusive with `plan`.',
      ),
    rebaseMerges: z
      .boolean()
      .optional()
      .describe(
        'For `mode: "start"`, preserve merge commits during rebase (`--rebase-merges`). Exclusive with `plan`.',
      ),
  }),
  output: z.object({
    result: z
      .enum(['rebased', 'up-to-date', 'conflicts', 'continued', 'skipped', 'aborted'])
      .describe('Outcome of the rebase operation.'),
    head: z.string().describe('Full commit SHA of HEAD after the operation.'),
    previousHead: z
      .string()
      .describe('Full commit SHA of HEAD prior to this call (restore with `git_reset`).'),
    rewritten: nonNegativeIntSchema().describe('Number of commits replayed on the rebased branch.'),
    step: z
      .object({
        current: positiveIntSchema().describe('Current step index in the rebase todo.'),
        total: positiveIntSchema().describe('Total steps in the rebase todo.'),
      })
      .optional()
      .describe('Active rebase progress when stopped on conflicts.'),
    conflicts: z
      .array(ConflictEntrySchema)
      .optional()
      .describe('Conflicted files requiring resolution before continuing.'),
    signed: z
      .boolean()
      .optional()
      .describe('True only when every replayed commit carries a signature header.'),
    signingWarning: z
      .string()
      .optional()
      .describe('Warning emitted when signing failed and fell back unsigned.'),
    recovery: z
      .array(RecoveryEntrySchema)
      .optional()
      .describe(
        'Pinned recovery references (pre-rebase tip, at-risk files, or aborted conflict resolutions).',
      ),
    nextToolSuggestions: nextToolSuggestionsSchema.describe(
      'Pre-filled follow-up tool calls when stopped on conflicts.',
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
      when: 'Capturing the pre-rebase tip or abort state failed before mutating.',
      recovery:
        "Nothing was changed. Check free disk space and write access to the repository's git directory, then retry.",
      thrownBy: 'service',
    },
    {
      reason: 'missing_field',
      code: JsonRpcErrorCode.ValidationError,
      when: 'upstream was omitted for mode start.',
      recovery: 'Pass upstream when starting a rebase, or choose mode continue, skip, or abort.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_combination',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Start-only fields were supplied with mode continue, skip, or abort.',
      recovery: 'Remove the fields in data.fields because they only apply to mode start.',
      thrownBy: 'service',
    },
    {
      reason: 'ref_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The upstream or onto ref did not resolve.',
      recovery: "Check the reference name with git_list_refs { kind: 'branches', scope: 'all' }.",
      thrownBy: 'service',
    },
    {
      reason: 'local_changes_conflict',
      code: JsonRpcErrorCode.Conflict,
      when: 'The working tree or index has uncommitted changes when starting a rebase.',
      recovery:
        "Commit or stash the changes (git_commit or git_stash { mode: 'push' }), then rebase again.",
      thrownBy: 'service',
    },
    {
      reason: 'plan_mismatch',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The plan commit set does not match the replayable commits in upstream...HEAD.',
      recovery:
        "List every commit in data.expected exactly once, in the new order; use action 'drop' to remove one.",
      thrownBy: 'service',
    },
    {
      reason: 'invalid_plan',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The plan violates structural rules (reword without message, leading squash/fixup, duplicates, or incompatible flags).',
      recovery: 'Fix every issue listed in data.problems and retry git_rebase.',
      thrownBy: 'service',
    },
    {
      reason: 'operation_in_progress',
      code: JsonRpcErrorCode.Conflict,
      when: 'Another sequencer operation is already in progress.',
      recovery: 'Finish or abort the active operation first; git_status shows which one is active.',
      thrownBy: 'service',
    },
    {
      reason: 'no_operation_in_progress',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Mode continue, skip, or abort was called with no rebase in progress.',
      recovery: 'Nothing to continue, skip, or abort; inspect repository state with git_status.',
      thrownBy: 'service',
    },
    {
      reason: 'unresolved_conflicts',
      code: JsonRpcErrorCode.Conflict,
      when: 'Mode continue was called while conflicted files remain unstaged.',
      recovery: 'Resolve the listed files, stage them with git_add, then continue the rebase.',
      thrownBy: 'service',
    },
    {
      reason: 'signing_failed',
      code: JsonRpcErrorCode.ConfigurationError,
      when: 'Git config required commit signing and signing failed.',
      recovery:
        'Fix the signing setup available to the server process (user.signingKey, gpg/ssh agent), set GIT_SIGN_COMMITS=true to fall back to unsigned, or GIT_SIGN_COMMITS=false to disable signing.',
      thrownBy: 'service',
    },
  ],
  async handler(input, ctx) {
    const repo = await resolveRepository(ctx, input.path);
    ctx.enrich({ resolvedRepo: { root: repo.root, source: repo.source } });
    return rebaseOperation(
      repo,
      {
        mode: input.mode,
        ...(input.path !== undefined ? { path: input.path } : {}),
        ...(input.upstream !== undefined ? { upstream: input.upstream } : {}),
        ...(input.onto !== undefined ? { onto: input.onto } : {}),
        ...(input.plan !== undefined
          ? {
              plan: input.plan.map((entry) => ({
                action: entry.action,
                commit: entry.commit,
                ...(entry.message !== undefined ? { message: entry.message } : {}),
              })),
            }
          : {}),
        ...(input.autosquash !== undefined ? { autosquash: input.autosquash } : {}),
        ...(input.rebaseMerges !== undefined ? { rebaseMerges: input.rebaseMerges } : {}),
      },
      ctx,
    );
  },
  format(result) {
    const lines: string[] = [
      `Rebase (${result.result}): ${safeCodeSpan(result.previousHead || '(unborn)')} -> ${safeCodeSpan(result.head || '(unborn)')} | Rewritten: ${result.rewritten}`,
    ];
    if (result.step !== undefined) {
      lines.push(`Step: ${result.step.current}/${result.step.total}`);
    }
    if (result.signed !== undefined) {
      lines.push(`Signed: ${String(result.signed)}`);
    }
    if (result.signingWarning !== undefined) {
      lines.push(`Signing warning: ${inlineSafe(result.signingWarning)}`);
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
