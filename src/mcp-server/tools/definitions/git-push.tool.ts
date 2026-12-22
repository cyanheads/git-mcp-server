/**
 * @fileoverview MCP tool definition for `git_push` — publish local branches and
 * tags (bulk or a single named tag), configure upstream tracking, or delete a
 * remote branch or tag with protected-branch and tag confirmation gating.
 * @module mcp-server/tools/definitions/git-push
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { isElicitConfirmationMode } from '@/config/server-config.js';
import {
  fenceCodeBlock,
  inlineSafe,
  safeCodeSpan,
} from '@/mcp-server/tools/format/markdown-safety.js';
import { renderShaRange } from '@/mcp-server/tools/format/repository-state.js';
import { renderListSection } from '@/mcp-server/tools/format/sections.js';
import {
  ResolvedRepoEnrichmentSchema,
  resolvedRepoEnrichmentTrailer,
  safeNoticeEnrichmentTrailer,
} from '@/mcp-server/tools/schemas/enrichment.js';
import {
  optionalNonBlank,
  safeBranchOrTagNameSchema,
  safePathSchema,
  safeRemoteNameSchema,
} from '@/mcp-server/tools/schemas/input-schemas.js';
import { pushRemote } from '@/services/git/operations/remote/push-remote.js';

const basePushInputFields = {
  path: optionalNonBlank(safePathSchema).describe(
    'Repository path (absolute, or relative to the active session repository). Omit to use the active repository.',
  ),
  remote: optionalNonBlank(safeRemoteNameSchema).describe(
    'Configured remote name. Defaults to the upstream remote of the pushed branch (or current branch when pushing a tag), else "origin".',
  ),
  branch: optionalNonBlank(safeBranchOrTagNameSchema).describe(
    'Local branch to push. Defaults to the currently checked-out branch. Mutually exclusive with tag.',
  ),
  remoteBranch: optionalNonBlank(safeBranchOrTagNameSchema).describe(
    'Destination branch name on the remote. Defaults to the same name as branch. Mutually exclusive with tag.',
  ),
  tag: optionalNonBlank(safeBranchOrTagNameSchema).describe(
    'Single local tag to push (refs/tags/<tag>:refs/tags/<tag>), or remote tag to delete when delete is true. Works on detached HEAD. Mutually exclusive with branch, remoteBranch, setUpstream: true, tags ("follow" or "all"), and non-delete force: "with-lease".',
  ),
  setUpstream: z
    .boolean()
    .default(false)
    .describe(
      'Configure upstream tracking (--set-upstream) for the pushed branch. Mutually exclusive with tag.',
    ),
  force: z
    .enum(['none', 'with-lease', 'always'])
    .default('none')
    .describe(
      'Force-push mode: "none" (default), "with-lease" (refuses if remote moved since last fetch; not supported for non-delete tag pushes), or "always" (unconditional force; required to overwrite a remote tag).',
    ),
  delete: z
    .boolean()
    .default(false)
    .describe(
      'Delete remoteBranch (defaulting to branch), or tag when tag is set, on the remote instead of pushing. Mutually exclusive with tags ("follow" or "all").',
    ),
  tags: z
    .enum(['none', 'follow', 'all'])
    .default('none')
    .describe(
      'Tag publishing mode: "none" (default), "follow" (annotated tags reachable from pushed commits), or "all" (all local tags). Mutually exclusive with delete: true and tag.',
    ),
  dryRun: z
    .boolean()
    .default(false)
    .describe('Simulate the push (--dry-run) without updating remote refs.'),
};

const pushInputSchema = isElicitConfirmationMode()
  ? z.object(basePushInputFields)
  : z.object({
      ...basePushInputFields,
      confirmed: z
        .boolean()
        .default(false)
        .describe(
          'Required true for force-push or delete targeting a protected branch (GIT_PROTECTED_BRANCHES), any force-push with tags ("follow" or "all"), force-pushing a single tag (force: "always"), or deleting a remote tag. Ignored on dryRun.',
        ),
    });

export const gitPushTool = tool('git_push', {
  title: 'Git Push',
  description:
    'Publish local commits or tags to a configured remote, set upstream tracking, or delete a remote branch or tag. Pass tag to push or delete a single named tag (including from detached HEAD). Force-pushing or deleting a branch matching GIT_PROTECTED_BRANCHES, force-pushing tags (which can move published tags), or deleting a remote tag requires explicit confirmation unless dryRun is true. Only configured remote names are accepted.',
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: true,
  },
  auth: ['tool:git:write'],
  input: pushInputSchema,
  output: z.object({
    remote: z.string().describe('Configured remote name that was pushed to.'),
    updates: z
      .array(
        z
          .object({
            localRef: z
              .string()
              .optional()
              .describe('Local ref pushed (omitted for remote deletions).'),
            remoteRef: z.string().describe('Destination ref updated on the remote.'),
            result: z
              .enum(['new', 'fast-forward', 'forced', 'deleted', 'up-to-date', 'rejected'])
              .describe('Outcome for this ref update.'),
            from: z.string().optional().describe('Previous remote SHA when reported by git.'),
            to: z.string().optional().describe('New remote SHA when reported by git.'),
            reason: z.string().optional().describe('Rejection summary when result is "rejected".'),
          })
          .describe('Per-ref push outcome.'),
      )
      .describe('Per-ref push outcomes returned by git.'),
    upstreamSet: z.boolean().describe('True when upstream tracking was configured by this push.'),
    dryRun: z
      .boolean()
      .describe('True when the push ran in dry-run mode without modifying remote refs.'),
    remoteMessages: z
      .array(z.string().describe('Single server hook or banner message line from the remote.'))
      .optional()
      .describe('Redacted server-side remote: hook messages emitted during the push.'),
  }),
  enrichment: {
    resolvedRepo: ResolvedRepoEnrichmentSchema.optional(),
    notice: z
      .string()
      .optional()
      .describe(
        'Says that the push succeeded but a reference-transaction hook kept the remote-tracking branches from being updated, with its output.',
      ),
  },
  enrichmentTrailer: {
    resolvedRepo: resolvedRepoEnrichmentTrailer,
    notice: safeNoticeEnrichmentTrailer,
  },
  errors: [
    {
      reason: 'invalid_combination',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Incompatible options were combined: delete: true with tags ("follow" or "all"), or tag with branch, remoteBranch, setUpstream: true, tags ("follow" or "all"), or non-delete force: "with-lease" (data.fields).',
      recovery:
        'Remove the conflicting fields in data.fields: delete branches with tags "none", omit branch/remoteBranch/setUpstream/tags when passing tag, and use force "always" to overwrite a remote tag.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_ref_name',
      code: JsonRpcErrorCode.ValidationError,
      when: 'branch, remoteBranch, or tag violates git ref-format rules, or contains "*" or a refspec separator.',
      recovery:
        'Pass one plain branch or tag name that satisfies git check-ref-format (no "..", "*", control characters, or ":" refspec separators).',
      thrownBy: 'service',
    },
    {
      reason: 'non_fast_forward',
      code: JsonRpcErrorCode.Conflict,
      when: 'The remote branch contains commits that the local branch lacks.',
      recovery:
        'Call git_fetch, then git_rebase or git_merge against the remote branch, then push again.',
      thrownBy: 'service',
    },
    {
      reason: 'remote_tag_exists',
      code: JsonRpcErrorCode.Conflict,
      when: 'A pushed tag already exists on the remote pointing at a different object.',
      recovery:
        'Tag the release under a new name because moving a published tag breaks clones that already fetched it.',
      thrownBy: 'service',
    },
    {
      reason: 'lease_rejected',
      code: JsonRpcErrorCode.Conflict,
      when: 'Force-with-lease failed because the remote branch moved since the last fetch.',
      recovery:
        'Call git_fetch and review the new remote commits before attempting force-with-lease again.',
      thrownBy: 'service',
    },
    {
      reason: 'confirmation_required',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Force-push or delete targeted a protected branch, a force-push included tags, or a single-tag force-push or delete ran without confirmed set to true.',
      recovery:
        'Force-pushing or deleting a protected branch rewrites shared history, and force-pushing or deleting remote tags alters published tags; retry with confirmed true only if intended.',
      thrownBy: 'service',
    },
    {
      reason: 'confirmation_declined',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The user declined or cancelled the interactive confirmation prompt.',
      recovery:
        'The user declined the destructive push; push without force or target a different branch or tag.',
      thrownBy: 'service',
    },
    {
      reason: 'remote_rejected',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A server-side hook or branch protection rule rejected the push.',
      recovery:
        'Read data.remoteMessages from the remote; branch protection usually requires opening a pull request instead.',
      thrownBy: 'service',
    },
    {
      reason: 'hook_rejected',
      code: JsonRpcErrorCode.ValidationError,
      when: "This repository's own pre-push hook, or a submodule's, stopped the push before anything reached the remote (data.hook, with its output in data.hookOutput).",
      recovery: 'Fix what data.hookOutput reports, then call git_push again with the same input.',
      thrownBy: 'service',
    },
    {
      reason: 'no_upstream',
      code: JsonRpcErrorCode.ValidationError,
      when: 'No upstream remote, local branch, or tag could be determined for the push.',
      recovery:
        'Pass remote (and branch or tag) explicitly, or set setUpstream true on the first branch push.',
      thrownBy: 'service',
    },
    {
      reason: 'remote_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The requested or upstream remote is not configured in this repository.',
      recovery:
        'List configured remotes with git_list_refs { kind: "remotes" }, or add one with git_remote.',
      thrownBy: 'service',
    },
    {
      reason: 'ref_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'branch names no local branch, or tag names no local tag.',
      recovery:
        'Check the name with git_list_refs { kind: "branches" } or { kind: "tags" }, or omit branch to push the current branch.',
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
        'Use a repository inside GIT_BASE_DIR (data.baseDir); a remote whose local URL resolves outside it cannot be pushed to, so pass another remote.',
      thrownBy: 'service',
    },
    {
      reason: 'embedded_repository',
      code: JsonRpcErrorCode.Forbidden,
      when: 'The repository path, or a local URL configured on the target remote, names a git directory inside the working tree of another repository.',
      recovery:
        "Re-point the remote with git_remote { mode: 'set-url' } to a repository outside every other working tree, or push to another remote.",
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
      recovery: 'Push one branch at a time or avoid tags: "all" when pushing many refs.',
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
    return pushRemote(input, ctx);
  },

  format: (result) => {
    const lines: string[] = [
      `Push to ${safeCodeSpan(result.remote)}`,
      `**Dry run:** ${result.dryRun} | **Upstream set:** ${result.upstreamSet}`,
    ];

    const updateLines = result.updates.map((update) => {
      const refSpec =
        update.localRef !== undefined
          ? `${safeCodeSpan(update.localRef)} -> ${safeCodeSpan(update.remoteRef)}`
          : safeCodeSpan(update.remoteRef);
      const reasonText = update.reason !== undefined ? ` — ${inlineSafe(update.reason)}` : '';
      return `- ${safeCodeSpan(update.result)} ${refSpec}${renderShaRange(update)}${reasonText}`;
    });
    lines.push(...renderListSection('Updates', updateLines, 'none'));

    if (result.remoteMessages !== undefined && result.remoteMessages.length > 0) {
      lines.push('**Remote messages:**');
      lines.push(fenceCodeBlock(result.remoteMessages.join('\n'), 'text'));
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
