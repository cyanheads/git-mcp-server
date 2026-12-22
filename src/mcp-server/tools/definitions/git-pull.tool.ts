/**
 * @fileoverview MCP tool definition for `git_pull` — fetch and integrate
 * incoming remote commits with safe ff-only default, pre-integration recovery
 * captures, signing policy handling, and structured conflict reporting.
 * @module mcp-server/tools/definitions/git-pull
 */

import { nextToolSuggestionsSchema, tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { renderHeadTransition, renderSigningLines } from '@/mcp-server/tools/format/commits.js';
import { safeCodeSpan } from '@/mcp-server/tools/format/markdown-safety.js';
import { renderNextToolSuggestions } from '@/mcp-server/tools/format/next-tool-suggestions.js';
import { renderRecoveryCaptures } from '@/mcp-server/tools/format/recovery-captures.js';
import { renderConflicts } from '@/mcp-server/tools/format/repository-state.js';
import { renderListSection } from '@/mcp-server/tools/format/sections.js';
import {
  ResolvedRepoEnrichmentSchema,
  resolvedRepoEnrichmentTrailer,
} from '@/mcp-server/tools/schemas/enrichment.js';
import {
  nonNegativeIntSchema,
  optionalNonBlank,
  safeBranchOrTagNameSchema,
  safePathSchema,
  safeRemoteNameSchema,
} from '@/mcp-server/tools/schemas/input-schemas.js';
import {
  ConflictEntrySchema,
  RecoveryEntrySchema,
} from '@/mcp-server/tools/schemas/output-schemas.js';
import { pullRemote } from '@/services/git/operations/remote/pull-remote.js';

export const gitPullTool = tool('git_pull', {
  title: 'Git Pull',
  description:
    'Fetch from a configured remote and integrate incoming commits into the current branch. Defaults to strategy "ff-only" so local commits are never rewritten or merged unexpectedly; pass "rebase" or "merge" when histories have diverged. Captures at-risk untracked/ignored files (and the old tip before rebase) under recovery refs, and returns merge or rebase conflicts as structured output with nextToolSuggestions instead of throwing.',
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: true,
  },
  auth: ['tool:git:write'],
  input: z.object({
    path: optionalNonBlank(safePathSchema).describe(
      'Repository path (absolute, or relative to the active session repository). Omit to use the active repository.',
    ),
    remote: optionalNonBlank(safeRemoteNameSchema).describe(
      'Configured remote name. Defaults to the current branch upstream remote.',
    ),
    branch: optionalNonBlank(safeBranchOrTagNameSchema).describe(
      'Remote branch name to integrate. Defaults to the current branch upstream branch.',
    ),
    strategy: z
      .enum(['ff-only', 'rebase', 'merge'])
      .default('ff-only')
      .describe(
        'Integration strategy: "ff-only" (default, refuses diverged history), "rebase" (replay local commits onto incoming), or "merge" (create a merge commit when diverged).',
      ),
  }),
  output: z.object({
    result: z
      .enum(['up-to-date', 'fast-forward', 'rebased', 'merged', 'conflicts'])
      .describe('Outcome of the pull operation.'),
    previousHead: z
      .string()
      .nullable()
      .describe('Full commit SHA of HEAD before the pull, or null on an unborn repository.'),
    head: z
      .string()
      .nullable()
      .describe('Full commit SHA of HEAD after the pull, or null if unborn.'),
    commits: nonNegativeIntSchema().describe(
      'Number of incoming commits pulled into the branch (0 when up-to-date or conflicted).',
    ),
    files: z
      .array(z.string().describe('Repository-relative file path changed by the pull.'))
      .optional()
      .describe('Files changed between previousHead and head on a non-conflicting pull.'),
    conflicts: z
      .array(ConflictEntrySchema)
      .optional()
      .describe('Conflicted files when result is "conflicts".'),
    signed: z
      .boolean()
      .optional()
      .describe(
        'True when every commit created by a merge or rebase pull carries a cryptographic signature header.',
      ),
    signingWarning: z
      .string()
      .optional()
      .describe(
        'Warning emitted when commit signing failed and the server fell back to completing unsigned.',
      ),
    recovery: z
      .array(RecoveryEntrySchema)
      .optional()
      .describe(
        'Pinned recovery entries created before integrating incoming files or rebasing the branch tip.',
      ),
    nextToolSuggestions: nextToolSuggestionsSchema.describe(
      'Pre-filled follow-up tool calls (populated when conflicts require resolution and continuation or abort).',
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
      reason: 'diverged',
      code: JsonRpcErrorCode.Conflict,
      when: 'Strategy is ff-only and both local and remote branches have unshared commits.',
      recovery:
        'Call git_pull with strategy rebase to replay local commits, or strategy merge to create a merge commit.',
      thrownBy: 'service',
    },
    {
      reason: 'unrelated_histories',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Strategy is merge and the local and remote branches share no commit; git refuses to merge them.',
      recovery:
        'In a shallow clone the shared commits may be missing: call git_fetch { unshallow: true }, then pull again. Otherwise call git_pull with strategy rebase to replay local commits onto the remote branch.',
      thrownBy: 'service',
    },
    {
      reason: 'no_upstream',
      code: JsonRpcErrorCode.ValidationError,
      when: 'No upstream branch is configured and remote or branch was omitted.',
      recovery:
        'Pass remote and branch explicitly, or set upstream tracking with git_push setUpstream true.',
      thrownBy: 'service',
    },
    {
      reason: 'remote_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The requested or upstream remote is not configured in this repository.',
      recovery: 'List configured remotes with git_list_refs { kind: "remotes" } before retrying.',
      thrownBy: 'service',
    },
    {
      reason: 'ref_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The target branch could not be found on the remote.',
      recovery:
        'Verify the remote branch name with git_list_refs { kind: "branches", scope: "all" } before retrying.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_ref_name',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The requested branch produces an invalid git refspec (for example containing "..", ":", "~", or ".lock").',
      recovery:
        'Pass a plain valid branch name without refspec syntax (":"), "..", or trailing ".lock" and retry.',
      thrownBy: 'service',
    },
    {
      reason: 'auth_failed',
      code: JsonRpcErrorCode.ConfigurationError,
      when: 'The remote rejected or never received authentication credentials.',
      recovery:
        'Make credentials available to the server process via SSH_AUTH_SOCK or a git credential helper, then retry.',
      thrownBy: 'service',
    },
    {
      reason: 'remote_unreachable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'DNS resolution, network connection, or TLS verification failed.',
      retryable: true,
      recovery:
        'Check network connectivity and the remote URL with git_list_refs { kind: "remotes" }, then retry.',
      thrownBy: 'service',
    },
    {
      reason: 'repository_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The remote host reported that no such repository exists.',
      recovery:
        'Check the remote URL; private repositories also report not found when credentials are missing.',
      thrownBy: 'service',
    },
    {
      reason: 'local_changes_conflict',
      code: JsonRpcErrorCode.Conflict,
      when: 'Uncommitted local changes would be overwritten by incoming commits.',
      recovery:
        'Commit local changes with git_commit or stash them with git_stash { mode: "push" } before pulling again.',
      thrownBy: 'service',
    },
    {
      reason: 'unresolved_conflicts',
      code: JsonRpcErrorCode.Conflict,
      when: 'The repository already has unresolved merge or rebase conflicts.',
      recovery:
        'Inspect conflicts with git_status and resolve or abort the active operation before pulling.',
      thrownBy: 'service',
    },
    {
      reason: 'operation_in_progress',
      code: JsonRpcErrorCode.Conflict,
      when: 'A merge, rebase, cherry-pick, or revert is already in progress (data.operation names it).',
      recovery:
        'Finish or abort the operation named in data.operation with its tool (git_merge, git_rebase, git_cherry_pick, or git_revert, mode continue or abort), then pull again.',
      thrownBy: 'service',
    },
    {
      reason: 'hook_rejected',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A git hook rejected the merge commit (its output is in data.hookOutput); the merge stays in progress. Or a hook (data.hook) stopped the fetch, fast-forward, or rebase; the message says what state it left.',
      recovery:
        "Fix what data.hookOutput reports, then conclude the merge with git_commit (with a message the hook accepts, if it checks messages), or back out with git_merge { mode: 'abort' }.",
      thrownBy: 'service',
    },
    {
      reason: 'signing_failed',
      code: JsonRpcErrorCode.ConfigurationError,
      when: 'Commit signing failed during merge or rebase commit creation.',
      recovery:
        'Fix the signing setup available to the server process (user.signingKey, gpg/ssh agent), set GIT_SIGN_COMMITS=true to fall back to unsigned, or GIT_SIGN_COMMITS=false to disable signing.',
      thrownBy: 'service',
    },
    {
      reason: 'nested_repository',
      code: JsonRpcErrorCode.Conflict,
      when: 'Integrating the fetched commits would delete or overwrite files in a nested repository (data.paths), which a recovery capture cannot hold.',
      recovery:
        'Move the nested repositories in data.paths outside this working tree, or delete them if they are not needed, then retry.',
      thrownBy: 'service',
    },
    {
      reason: 'capture_failed',
      code: JsonRpcErrorCode.InternalError,
      when: 'Pre-integration recovery capture failed; the pull integration did not run.',
      recovery:
        'Nothing was changed. Check free disk space and write access to the repository git directory, then retry.',
      thrownBy: 'service',
    },
    {
      reason: 'no_working_directory',
      code: JsonRpcErrorCode.ValidationError,
      when: 'No repository path could be resolved from arguments, session, client roots, or launch directory.',
      recovery:
        'Pass an absolute path, or call git_set_working_dir with the repository path first.',
      thrownBy: 'service',
    },
    {
      reason: 'ambiguous_working_directory',
      code: JsonRpcErrorCode.ValidationError,
      when: 'More than one MCP client root resolves to a git repository.',
      recovery:
        'Pass path naming one of the repositories in data.roots, or call git_set_working_dir.',
      thrownBy: 'service',
    },
    {
      reason: 'path_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The resolved repository path does not exist on disk.',
      recovery:
        'Check that the directory exists, then call git_set_working_dir with its absolute path.',
      thrownBy: 'service',
    },
    {
      reason: 'not_a_repository',
      code: JsonRpcErrorCode.NotFound,
      when: 'The resolved path exists but is not inside a git repository.',
      recovery:
        'Call git_init to create a repository there, or git_set_working_dir with an existing one.',
      thrownBy: 'service',
    },
    {
      reason: 'outside_base_dir',
      code: JsonRpcErrorCode.Forbidden,
      when: 'The resolved repository path, or a local URL configured on the target remote, lies outside GIT_BASE_DIR.',
      recovery:
        'Use a repository inside GIT_BASE_DIR (data.baseDir); a remote whose local URL resolves outside it cannot be pulled from, so pass another remote.',
      thrownBy: 'service',
    },
    {
      reason: 'embedded_repository',
      code: JsonRpcErrorCode.Forbidden,
      when: 'The repository path, or a local URL configured on the target remote, names a git directory inside the working tree of another repository.',
      recovery:
        "Re-point the remote with git_remote { mode: 'set-url' } to a repository outside every other working tree, or pull from another remote.",
      thrownBy: 'service',
    },
    {
      reason: 'bare_repository',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The repository is bare, so it has no working tree to integrate pulled commits into.',
      recovery:
        "Use git_fetch to update refs in the bare repository, or add a linked worktree with git_worktree { mode: 'add' } and pull there.",
      thrownBy: 'service',
    },
    {
      reason: 'invalid_url',
      code: JsonRpcErrorCode.ValidationError,
      when: 'With GIT_BASE_DIR set, a local URL configured on the target remote has no single path to check: a file:// URL naming a host other than localhost or carrying a raw ? or #, or a path git reads as a bracketed host or ~ home directory.',
      recovery:
        "Re-point the remote with git_remote { mode: 'set-url' } to an absolute path or a file:/// URL with no host.",
      thrownBy: 'service',
    },
    {
      reason: 'output_limit_exceeded',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Git output exceeded the server output buffer limit.',
      recovery:
        'Call git_fetch for the single target branch first, then integrate with git_merge or git_rebase.',
      thrownBy: 'service',
    },
    {
      reason: 'repository_locked',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Another git process held the repository lock through the retry window.',
      retryable: true,
      recovery:
        'Another git process is using this repository; retry shortly. If none is running and the lock is old, a crashed process left data.lockFile behind and a person must delete it.',
      thrownBy: 'service',
    },
  ],

  handler(input, ctx) {
    return pullRemote(input, ctx);
  },

  format: (result) => {
    const lines: string[] = [
      `Pull (${result.result}): ${renderHeadTransition(result.previousHead, result.head)}`,
      `**Commits pulled:** ${result.commits}`,
      ...renderSigningLines(result),
    ];

    if (result.files !== undefined) {
      lines.push(
        ...renderListSection(
          'Files changed',
          result.files.map((file) => `- ${safeCodeSpan(file)}`),
          'none',
        ),
      );
    }

    lines.push(
      ...renderConflicts(result.conflicts),
      ...renderRecoveryCaptures(result.recovery),
      ...renderNextToolSuggestions(result.nextToolSuggestions),
    );

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
