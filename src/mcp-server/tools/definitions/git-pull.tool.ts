/**
 * @fileoverview MCP tool definition for `git_pull` — fetch and integrate
 * incoming remote commits with safe ff-only default, pre-integration recovery
 * captures, signing policy handling, and structured conflict reporting.
 * @module mcp-server/tools/definitions/git-pull
 */

import { nextToolSuggestionsSchema, tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  ConflictEntrySchema,
  inlineSafe,
  nonNegativeIntSchema,
  optionalNonBlank,
  RecoveryEntrySchema,
  ResolvedRepoEnrichmentSchema,
  resolvedRepoEnrichmentTrailer,
  safeBranchOrTagNameSchema,
  safeCodeSpan,
  safePathSchema,
  safeRemoteNameSchema,
} from '@/mcp-server/tools/schemas/common.js';
import { pullRemote } from '@/services/git/operations/remote-ops.js';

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
      reason: 'signing_failed',
      code: JsonRpcErrorCode.ConfigurationError,
      when: 'Commit signing failed during merge or rebase commit creation.',
      recovery:
        'Fix the signing setup available to the server process (user.signingKey, gpg/ssh agent), set GIT_SIGN_COMMITS=true to fall back to unsigned, or GIT_SIGN_COMMITS=false to disable signing.',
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
      when: 'The resolved repository path lies outside GIT_BASE_DIR.',
      recovery: 'Use a repository path inside GIT_BASE_DIR shown in data.baseDir.',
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
        'Wait for the other git process to finish and retry, or have a person inspect data.lockFile.',
      thrownBy: 'service',
    },
  ],

  handler(input, ctx) {
    return pullRemote(input, ctx);
  },

  format: (result) => {
    const lines: string[] = [
      `## Git Pull (${inlineSafe(result.result)})`,
      `**Previous HEAD:** ${result.previousHead !== null ? safeCodeSpan(result.previousHead) : 'none (unborn)'}`,
      `**HEAD:** ${result.head !== null ? safeCodeSpan(result.head) : 'none (unborn)'}`,
      `**Commits Pulled:** ${result.commits}`,
    ];

    if (result.signed !== undefined) {
      lines.push(`**Signed:** ${String(result.signed)}`);
    }

    if (result.signingWarning !== undefined) {
      lines.push(`**Signing Warning:** ${inlineSafe(result.signingWarning)}`);
    }

    if (result.files !== undefined) {
      if (result.files.length === 0) {
        lines.push('**Files Changed:** none');
      } else {
        lines.push(`**Files Changed (${result.files.length}):**`);
        for (const file of result.files) {
          lines.push(`- ${safeCodeSpan(file)}`);
        }
      }
    }

    if (result.conflicts !== undefined && result.conflicts.length > 0) {
      lines.push(`**Conflicts (${result.conflicts.length}):**`);
      for (const entry of result.conflicts) {
        lines.push(`- ${safeCodeSpan(entry.path)} (${inlineSafe(entry.kind)})`);
      }
    }

    if (result.recovery !== undefined && result.recovery.length > 0) {
      lines.push('**Recovery Captures:**');
      for (const rec of result.recovery) {
        const pathNote =
          rec.paths !== undefined && rec.paths.length > 0
            ? ` — paths: ${rec.paths.map((p) => safeCodeSpan(p)).join(', ')}`
            : '';
        lines.push(
          `- ${safeCodeSpan(rec.ref)} (${inlineSafe(rec.kind)}, ${safeCodeSpan(rec.hash)})${pathNote}`,
        );
      }
    }

    if (result.nextToolSuggestions.length > 0) {
      lines.push('**Next Steps:**');
      for (const suggestion of result.nextToolSuggestions) {
        const argsJson = JSON.stringify(suggestion.args);
        lines.push(
          `- ${safeCodeSpan(suggestion.toolName)}: ${inlineSafe(suggestion.reason)} — args: ${safeCodeSpan(argsJson)}`,
        );
      }
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
