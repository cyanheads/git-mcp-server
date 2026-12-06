/**
 * @fileoverview `git_merge` tool definition — non-mutating conflict preview
 * (`merge-tree --write-tree`), merge start, continue, and abort with recovery
 * captures and structured conflict results.
 * @module mcp-server/tools/definitions/git-merge
 */

import { nextToolSuggestionsSchema, tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { mergeOperation } from '@/services/git/operations/sequencer-ops.js';
import { resolveRepository } from '@/services/git/working-directory.js';
import {
  DiffFileStatSchema,
  inlineSafe,
  optionalNonBlank,
  RecoveryEntrySchema,
  ResolvedRepoEnrichmentSchema,
  resolvedRepoEnrichmentTrailer,
  safeCodeSpan,
  safePathSchema,
  safeRefSchema,
} from '../schemas/common.js';

const MergeConflictSchema = z
  .object({
    path: z.string().describe('Repository-relative path of the conflicted file.'),
    kind: z
      .enum([
        'both-modified',
        'both-added',
        'deleted-by-us',
        'deleted-by-them',
        'added-by-us',
        'added-by-them',
        'both-deleted',
      ])
      .optional()
      .describe('Conflict classification (omitted on read-only preview).'),
  })
  .describe('Conflicted file reported by merge or merge preview.');

export const gitMergeTool = tool('git_merge', {
  title: 'Git Merge',
  description:
    'Merge a branch or commit into the current branch, preview merge conflicts without modifying the working tree (`preview: true`, git >= 2.38), continue after resolving conflicts (`mode: "continue"`), or abort (`mode: "abort"`). Conflicts are returned as structured results with pre-filled `nextToolSuggestions`, never thrown.',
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
      .enum(['start', 'continue', 'abort'])
      .default('start')
      .describe(
        'Merge phase: `start` (default; requires `ref`; optional `preview`, `fastForward`, `squash`, `message`, `strategy`, `strategyOption`), `continue` (no extra fields), `abort` (no extra fields).',
      ),
    ref: optionalNonBlank(safeRefSchema).describe(
      'Branch or commit ref to merge into HEAD. Required for `mode: "start"`.',
    ),
    preview: z
      .boolean()
      .optional()
      .describe(
        'For `mode: "start"`, report merge conflicts without modifying the index, working tree, or HEAD (requires git >= 2.38).',
      ),
    fastForward: z
      .enum(['allow', 'only', 'never'])
      .optional()
      .describe('For `mode: "start"`, fast-forward policy (`--ff`, `--ff-only`, or `--no-ff`).'),
    squash: z
      .boolean()
      .optional()
      .describe(
        'For `mode: "start"`, stage merged changes without creating a merge commit (`--squash`).',
      ),
    message: optionalNonBlank(z.string().max(10_000)).describe(
      'For `mode: "start"`, custom merge commit message.',
    ),
    strategy: z
      .enum(['ort', 'recursive', 'octopus', 'ours', 'subtree'])
      .optional()
      .describe('For `mode: "start"`, git merge strategy (`-s`).'),
    strategyOption: z
      .enum(['ours', 'theirs'])
      .optional()
      .describe(
        'For `mode: "start"`, strategy option (`-X`) favoring one side on conflicting hunks.',
      ),
  }),
  output: z.object({
    result: z
      .enum([
        'preview',
        'up-to-date',
        'fast-forward',
        'merged',
        'squashed',
        'conflicts',
        'continued',
        'aborted',
      ])
      .describe('Outcome of the merge operation.'),
    head: z.string().describe('Full commit SHA of HEAD after the operation.'),
    previousHead: z.string().describe('Full commit SHA of HEAD before the operation.'),
    mergeCommit: z
      .string()
      .optional()
      .describe('Full SHA of the created merge commit, when applicable.'),
    files: z
      .array(DiffFileStatSchema)
      .optional()
      .describe('Per-file diff statistics of the merged changes.'),
    conflicts: z
      .array(MergeConflictSchema)
      .optional()
      .describe('Conflicted files when the merge or preview encountered conflicts.'),
    wouldConflict: z
      .boolean()
      .optional()
      .describe('Present on `preview`: true when merging would produce conflicts.'),
    signed: z
      .boolean()
      .optional()
      .describe('True when a cryptographic signature was read back from the merge commit.'),
    signingWarning: z
      .string()
      .optional()
      .describe('Warning emitted when merge signing failed and fell back unsigned.'),
    recovery: z
      .array(RecoveryEntrySchema)
      .optional()
      .describe('Pinned recovery captures for at-risk files or aborted conflict resolutions.'),
    nextToolSuggestions: nextToolSuggestionsSchema.describe(
      'Pre-filled follow-up tool calls based on the merge outcome.',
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
      when: 'Capturing at-risk files or conflict resolutions failed before mutating.',
      recovery:
        "Nothing was changed. Check free disk space and write access to the repository's git directory, then retry.",
      thrownBy: 'service',
    },
    {
      reason: 'missing_field',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A field required by the selected merge mode was omitted.',
      recovery: 'Pass ref when starting a merge, or switch to mode continue or abort.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_combination',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Start-only fields were supplied with mode continue or abort.',
      recovery: 'Remove the fields in data.fields because they only apply to mode start.',
      thrownBy: 'service',
    },
    {
      reason: 'ref_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The target ref to merge did not resolve.',
      recovery: "Check the reference name with git_list_refs { kind: 'branches', scope: 'all' }.",
      thrownBy: 'service',
    },
    {
      reason: 'local_changes_conflict',
      code: JsonRpcErrorCode.Conflict,
      when: 'Uncommitted local changes would be overwritten by the merge.',
      recovery:
        "Commit or stash them (git_commit or git_stash { mode: 'push' }), then merge again.",
      thrownBy: 'service',
    },
    {
      reason: 'operation_in_progress',
      code: JsonRpcErrorCode.Conflict,
      when: 'Another sequencer operation is already active when starting a merge.',
      recovery: 'Finish or abort the active operation first; git_status shows which one is active.',
      thrownBy: 'service',
    },
    {
      reason: 'no_operation_in_progress',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Mode continue or abort was called with no merge in progress.',
      recovery: 'Nothing to continue or abort; inspect repository state with git_status.',
      thrownBy: 'service',
    },
    {
      reason: 'unresolved_conflicts',
      code: JsonRpcErrorCode.Conflict,
      when: 'Mode continue was called while conflicted files remain unstaged.',
      recovery: 'Resolve the listed files, stage them with git_add, then continue the merge.',
      thrownBy: 'service',
    },
    {
      reason: 'not_fast_forward',
      code: JsonRpcErrorCode.Conflict,
      when: 'fastForward is only and histories have diverged.',
      recovery: "Rebase first with git_rebase, or merge again with fastForward: 'allow'.",
      thrownBy: 'service',
    },
    {
      reason: 'git_version_unsupported',
      code: JsonRpcErrorCode.ConfigurationError,
      when: 'Merge preview was requested on git older than 2.38.',
      recovery:
        "Upgrade git to 2.38 or newer, or merge without preview and use mode: 'abort' if it conflicts.",
      thrownBy: 'service',
    },
    {
      reason: 'signing_failed',
      code: JsonRpcErrorCode.ConfigurationError,
      when: 'Git config required merge commit signing and signing failed.',
      recovery:
        'Fix the signing setup available to the server process (user.signingKey, gpg/ssh agent), set GIT_SIGN_COMMITS=true to fall back to unsigned, or GIT_SIGN_COMMITS=false to disable signing.',
      thrownBy: 'service',
    },
  ],
  async handler(input, ctx) {
    const repo = await resolveRepository(ctx, input.path);
    ctx.enrich({ resolvedRepo: { root: repo.root, source: repo.source } });
    return mergeOperation(
      repo,
      {
        mode: input.mode,
        ...(input.path !== undefined ? { path: input.path } : {}),
        ...(input.ref !== undefined ? { ref: input.ref } : {}),
        ...(input.preview !== undefined ? { preview: input.preview } : {}),
        ...(input.fastForward !== undefined ? { fastForward: input.fastForward } : {}),
        ...(input.squash !== undefined ? { squash: input.squash } : {}),
        ...(input.message !== undefined ? { message: input.message } : {}),
        ...(input.strategy !== undefined ? { strategy: input.strategy } : {}),
        ...(input.strategyOption !== undefined ? { strategyOption: input.strategyOption } : {}),
      },
      ctx,
    );
  },
  format(result) {
    const lines: string[] = [
      `Merge (${result.result}): ${safeCodeSpan(result.previousHead || '(unborn)')} -> ${safeCodeSpan(result.head || '(unborn)')}`,
    ];
    if (result.mergeCommit !== undefined) {
      lines.push(`Merge commit: ${safeCodeSpan(result.mergeCommit)}`);
    }
    if (result.wouldConflict !== undefined) {
      lines.push(`Would conflict: ${String(result.wouldConflict)}`);
    }
    if (result.signed !== undefined) {
      lines.push(`Signed: ${String(result.signed)}`);
    }
    if (result.signingWarning !== undefined) {
      lines.push(`Signing warning: ${inlineSafe(result.signingWarning)}`);
    }
    if (result.files !== undefined && result.files.length > 0) {
      lines.push(`Files (${result.files.length}):`);
      for (const file of result.files) {
        const fromPart = file.from !== undefined ? ` (from ${inlineSafe(file.from)})` : '';
        const flags: string[] = [`binary=${String(file.binary)}`];
        if (file.excluded !== undefined) flags.push(`excluded=${String(file.excluded)}`);
        if (file.truncated !== undefined) flags.push(`truncated=${String(file.truncated)}`);
        lines.push(
          `- ${safeCodeSpan(file.change)} ${inlineSafe(file.path)}${fromPart} (+${file.insertions}/-${file.deletions}, ${flags.join(', ')})`,
        );
      }
    }
    if (result.conflicts !== undefined && result.conflicts.length > 0) {
      lines.push(`Conflicts (${result.conflicts.length}):`);
      for (const c of result.conflicts) {
        const kindPart = c.kind !== undefined ? `${safeCodeSpan(c.kind)} ` : '';
        lines.push(`- ${kindPart}${inlineSafe(c.path)}`);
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
