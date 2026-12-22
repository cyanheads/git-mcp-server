/**
 * @fileoverview `git_cherry_pick` tool definition — replay one or more commits
 * (or commit ranges) onto HEAD with start, continue, skip, and abort modes,
 * recovery captures, signing fallback, and structured conflict handling.
 * @module mcp-server/tools/definitions/git-cherry-pick
 */

import { nextToolSuggestionsSchema, tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { cherryPickOperation } from '@/services/git/operations/sequencer/commit-replay.js';
import { resolveRepository } from '@/services/git/working-directory.js';
import {
  renderCreatedCommits,
  renderHeadTransition,
  renderSigningLines,
} from '../format/commits.js';
import { renderNextToolSuggestions } from '../format/next-tool-suggestions.js';
import { renderRecoveryCaptures } from '../format/recovery-captures.js';
import { renderConflicts } from '../format/repository-state.js';
import {
  ResolvedRepoEnrichmentSchema,
  resolvedRepoEnrichmentTrailer,
} from '../schemas/enrichment.js';
import {
  optionalNonBlank,
  positiveIntSchema,
  safePathSchema,
  safeRefSchema,
} from '../schemas/input-schemas.js';
import { ConflictEntrySchema, RecoveryEntrySchema } from '../schemas/output-schemas.js';

const CreatedCommitMapSchema = z
  .object({
    source: z.string().describe('Full SHA of the original commit this one replays.'),
    hash: z.string().describe('Newly created commit SHA on HEAD.'),
  })
  .describe('Mapping from source commit to created cherry-pick commit.');

export const gitCherryPickTool = tool('git_cherry_pick', {
  title: 'Git Cherry-Pick',
  description:
    'Apply changes introduced by existing commits or commit ranges onto the current branch (`mode: "start"`, default), or `continue`, `skip`, or `abort` an in-progress cherry-pick. Conflicts and empty commits are returned structurally with pre-filled `nextToolSuggestions`.',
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
        'Cherry-pick phase: `start` (default; requires `commits`; optional `mainline`, `noCommit`, `strategy`, `strategyOption`, `signoff`), `continue`, `skip`, or `abort` (no extra fields).',
      ),
    commits: z
      .array(safeRefSchema.describe('Commit SHA, ref, or commit range to cherry-pick.'))
      .min(1)
      .optional()
      .describe(
        'Commits or commit ranges (for example `HEAD~3..HEAD`). Single commits apply in the order given; once any entry is a range, git walks all entries together and applies them oldest first. Required for `mode: "start"`.',
      ),
    mainline: positiveIntSchema()
      .optional()
      .describe(
        'For `mode: "start"`, 1-based parent number when cherry-picking a merge commit (`-m`).',
      ),
    noCommit: z
      .boolean()
      .optional()
      .describe(
        'For `mode: "start"`, apply changes to index and working tree without committing (`--no-commit`).',
      ),
    strategy: z
      .enum(['ort', 'recursive', 'octopus', 'ours', 'subtree'])
      .optional()
      .describe('For `mode: "start"`, merge strategy (`--strategy`).'),
    strategyOption: z
      .enum(['ours', 'theirs'])
      .optional()
      .describe(
        'For `mode: "start"`, strategy option (`--strategy-option`) favoring one side on conflicts.',
      ),
    signoff: z
      .boolean()
      .optional()
      .describe('For `mode: "start"`, append a `Signed-off-by` trailer (`--signoff`).'),
  }),
  output: z.object({
    result: z
      .enum(['applied', 'conflicts', 'empty', 'continued', 'skipped', 'aborted'])
      .describe('Outcome of the cherry-pick operation.'),
    created: z
      .array(CreatedCommitMapSchema)
      .describe('Commits created by the cherry-pick mapped from their sources.'),
    head: z.string().describe('Full commit SHA of HEAD after the operation.'),
    previousHead: z.string().describe('Full commit SHA of HEAD before the operation.'),
    conflicts: z
      .array(ConflictEntrySchema)
      .optional()
      .describe('Conflicted files requiring resolution before continuing.'),
    signed: z
      .boolean()
      .optional()
      .describe('True only when every created commit carries a signature header.'),
    signingWarning: z
      .string()
      .optional()
      .describe('Warning emitted when signing failed and fell back unsigned.'),
    recovery: z
      .array(RecoveryEntrySchema)
      .optional()
      .describe(
        'Pinned recovery references for at-risk files, or for the work an abort or skip discarded.',
      ),
    nextToolSuggestions: nextToolSuggestionsSchema.describe(
      'Pre-filled follow-up tool calls when stopped on conflicts or an empty commit.',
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
      when: 'The repository is bare, so it has no working tree to cherry-pick into.',
      recovery:
        "Add a linked worktree with git_worktree { mode: 'add' } and pass its path, or pass path naming a non-bare clone.",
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
      when: 'Starting, skipping, or aborting would delete or overwrite files in a nested repository (data.paths), which a recovery capture cannot hold; a refused skip or abort leaves the cherry-pick in progress.',
      recovery:
        'Move the nested repositories in data.paths outside this working tree, or delete them if they are not needed, then retry.',
      thrownBy: 'service',
    },
    {
      reason: 'capture_failed',
      code: JsonRpcErrorCode.InternalError,
      when: 'Capturing at-risk files, or the work an abort or skip discards, failed before mutating.',
      recovery:
        "Nothing was changed. Check free disk space and write access to the repository's git directory, then retry.",
      thrownBy: 'service',
    },
    {
      reason: 'missing_field',
      code: JsonRpcErrorCode.ValidationError,
      when: 'commits was omitted for mode start.',
      recovery:
        'Pass commits when starting a cherry-pick, or choose mode continue, skip, or abort.',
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
      when: 'One or more commits or ranges could not be resolved to commits.',
      recovery: 'Check the commit SHAs or branch names with git_log and retry.',
      thrownBy: 'service',
    },
    {
      reason: 'empty_range',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The supplied commit range or negated commit specs resolved to zero commits.',
      recovery:
        'Check the commit range with git_log (ensure base..tip has commits in the right direction) and retry with a non-empty commit set.',
      thrownBy: 'service',
    },
    {
      reason: 'local_changes_conflict',
      code: JsonRpcErrorCode.Conflict,
      when: 'Local uncommitted changes would be overwritten by cherry-pick.',
      recovery:
        "Commit or stash the changes (git_commit or git_stash { mode: 'push' }), then cherry-pick again.",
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
      when: 'Mode continue, skip, or abort was called with no cherry-pick in progress.',
      recovery: 'Nothing to continue, skip, or abort; inspect repository state with git_status.',
      thrownBy: 'service',
    },
    {
      reason: 'unresolved_conflicts',
      code: JsonRpcErrorCode.Conflict,
      when: 'Mode continue was called while conflicted files remain unstaged, or mode start found conflicts an earlier operation left in the index (such as a conflicted stash pop).',
      recovery:
        'Resolve the files in data.paths (git_status lists them) and stage them with git_add, then retry the same call.',
      thrownBy: 'service',
    },
    {
      reason: 'mainline_required',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A merge commit was passed without mainline, or mainline names a parent the commit lacks. A multi-commit start stops at the merge and stays in progress.',
      recovery:
        'Pass mainline: 1 to use the first parent (the branch merged into). If git_status shows the cherry-pick still in progress, call mode abort first.',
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
    {
      reason: 'hook_rejected',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A git hook stopped the cherry-pick as it committed (data.hook, with its output in data.hookOutput). The message says what is staged and still in progress; data.created lists the commits made before it. Or a reference-transaction hook refused to abort; the message says what state it left.',
      recovery:
        "Fix what data.hookOutput reports. When git_status shows the cherry-pick in progress, call git_cherry_pick { mode: 'continue' } if changes are staged or { mode: 'skip' } if none are, or back out with { mode: 'abort' }. When it shows only staged changes, call git_reset { mode: 'merge' }, then pick again.",
      thrownBy: 'service',
    },
  ],
  async handler(input, ctx) {
    const repo = await resolveRepository(ctx, input.path);
    ctx.enrich({ resolvedRepo: { root: repo.root, source: repo.source } });
    return cherryPickOperation(
      repo,
      {
        mode: input.mode,
        ...(input.path !== undefined ? { path: input.path } : {}),
        ...(input.commits !== undefined ? { commits: input.commits } : {}),
        ...(input.mainline !== undefined ? { mainline: input.mainline } : {}),
        ...(input.noCommit !== undefined ? { noCommit: input.noCommit } : {}),
        ...(input.strategy !== undefined ? { strategy: input.strategy } : {}),
        ...(input.strategyOption !== undefined ? { strategyOption: input.strategyOption } : {}),
        ...(input.signoff !== undefined ? { signoff: input.signoff } : {}),
      },
      ctx,
    );
  },
  format(result) {
    const lines: string[] = [
      `Cherry-pick (${result.result}): ${renderHeadTransition(result.previousHead, result.head)}`,
      ...renderSigningLines(result),
      ...renderCreatedCommits(result.created),
      ...renderConflicts(result.conflicts),
      ...renderRecoveryCaptures(result.recovery),
      ...renderNextToolSuggestions(result.nextToolSuggestions),
    ];
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
