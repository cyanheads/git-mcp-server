/**
 * @fileoverview MCP tool definition for `git_fetch` — download objects and
 * update remote-tracking refs from configured remotes.
 * @module mcp-server/tools/definitions/git-fetch
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { safeCodeSpan } from '@/mcp-server/tools/format/markdown-safety.js';
import { renderShaRange, renderTracking } from '@/mcp-server/tools/format/repository-state.js';
import { renderListSection } from '@/mcp-server/tools/format/sections.js';
import {
  ResolvedRepoEnrichmentSchema,
  resolvedRepoEnrichmentTrailer,
  safeNoticeEnrichmentTrailer,
} from '@/mcp-server/tools/schemas/enrichment.js';
import {
  nonNegativeIntSchema,
  optionalNonBlank,
  positiveIntSchema,
  safeBranchOrTagNameSchema,
  safePathSchema,
  safeRemoteNameSchema,
} from '@/mcp-server/tools/schemas/input-schemas.js';
import { fetchRemote } from '@/services/git/operations/remote/fetch-remote.js';

export const gitFetchTool = tool('git_fetch', {
  title: 'Git Fetch',
  description:
    'Download objects and update remote-tracking refs and tags from one configured remote or all configured remotes without modifying the working tree or local branches. Only configured remote names are accepted (raw URLs must be added with git_remote first).',
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  auth: ['tool:git:write'],
  input: z.object({
    path: optionalNonBlank(safePathSchema).describe(
      'Repository path (absolute, or relative to the active session repository). Omit to use the active repository.',
    ),
    remote: optionalNonBlank(safeRemoteNameSchema).describe(
      'Configured remote name to fetch from. Defaults to the current branch upstream remote, else the only configured remote, else "origin". Mutually exclusive with all: true.',
    ),
    all: z
      .boolean()
      .default(false)
      .describe(
        'When true, fetch from every configured remote instead of a single remote. Mutually exclusive with remote and branch.',
      ),
    branch: optionalNonBlank(safeBranchOrTagNameSchema).describe(
      'Fetch a single remote branch into its remote-tracking ref (+refs/heads/<branch>:refs/remotes/<remote>/<branch>, force-updated like a default fetch). Mutually exclusive with all: true.',
    ),
    prune: z
      .boolean()
      .default(false)
      .describe('Remove local remote-tracking refs that no longer exist on the remote.'),
    tags: z
      .boolean()
      .default(false)
      .describe('Fetch all tags from the remote in addition to reachable branch tags.'),
    depth: positiveIntSchema()
      .optional()
      .describe('Limit or deepen a shallow clone to the specified number of commits (>= 1).'),
    unshallow: z
      .boolean()
      .default(false)
      .describe('Convert a shallow repository into a complete one by fetching missing history.'),
  }),
  output: z.object({
    remotes: z
      .array(z.string().describe('Configured remote name that was fetched.'))
      .describe('Remotes fetched by this call.'),
    updated: z
      .array(
        z
          .object({
            ref: z.string().describe('Full remote-tracking or tag ref name that changed.'),
            change: z
              .enum(['new', 'updated', 'forced', 'deleted'])
              .describe('Kind of ref update detected across the fetch.'),
            from: z.string().optional().describe('Previous object SHA before the fetch.'),
            to: z.string().optional().describe('New object SHA after the fetch.'),
          })
          .describe('Single remote-tracking or tag ref update.'),
      )
      .describe('Refs added, updated, force-updated, or pruned by the fetch.'),
    branch: z
      .object({
        upstream: z.string().describe('Upstream tracking ref for the current branch.'),
        ahead: nonNegativeIntSchema().describe(
          'Commits on current branch ahead of upstream (0 when upstreamGone).',
        ),
        behind: nonNegativeIntSchema().describe(
          'Commits the current branch is behind upstream (0 when upstreamGone).',
        ),
        upstreamGone: z
          .boolean()
          .optional()
          .describe(
            'True when the configured upstream branch no longer exists on the remote; absent otherwise.',
          ),
      })
      .optional()
      .describe(
        'Post-fetch upstream divergence for the current branch, if an upstream is configured.',
      ),
  }),
  enrichment: {
    resolvedRepo: ResolvedRepoEnrichmentSchema.optional(),
    notice: z
      .string()
      .optional()
      .describe('Status notice emitted when the fetch produced no ref updates.'),
  },
  enrichmentTrailer: {
    resolvedRepo: resolvedRepoEnrichmentTrailer,
    notice: safeNoticeEnrichmentTrailer,
  },
  errors: [
    {
      reason: 'invalid_combination',
      code: JsonRpcErrorCode.ValidationError,
      when: 'all: true was combined with remote or branch (data.fields).',
      recovery:
        'Pass all true alone to fetch every remote, or drop all to fetch one remote or branch.',
      thrownBy: 'service',
    },
    {
      reason: 'remote_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The requested or default remote is not configured in this repository.',
      recovery:
        'List configured remotes with git_list_refs { kind: "remotes" }, or add one with git_remote.',
      thrownBy: 'service',
    },
    {
      reason: 'ref_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The requested remote branch does not exist on the remote.',
      recovery: 'Verify the remote branch name or fetch without branch to update all refs.',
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
        'Use a repository inside GIT_BASE_DIR (data.baseDir); a remote whose local URL resolves outside it cannot be fetched, so fetch another remote.',
      thrownBy: 'service',
    },
    {
      reason: 'embedded_repository',
      code: JsonRpcErrorCode.Forbidden,
      when: 'The repository path, or a local URL configured on the target remote, names a git directory inside the working tree of another repository.',
      recovery:
        "Re-point the remote with git_remote { mode: 'set-url' } to a repository outside every other working tree, or fetch another remote.",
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
      recovery: 'Fetch a single branch or remote, or pass depth to limit fetched history.',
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
    {
      reason: 'hook_rejected',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A reference-transaction hook refused ref updates (its output is in data.hookOutput) from the remotes in data.remotes. data.updated lists any refs that did change.',
      recovery: 'Fix what data.hookOutput reports, then call git_fetch again with the same input.',
      thrownBy: 'service',
    },
  ],

  handler(input, ctx) {
    return fetchRemote(input, ctx);
  },

  format: (result) => {
    const lines: string[] = [
      `Fetch from ${result.remotes.length > 0 ? result.remotes.map((r) => safeCodeSpan(r)).join(', ') : '(no remotes)'}`,
    ];

    const updatedLines = result.updated.map(
      (item) => `- ${safeCodeSpan(item.change)} ${safeCodeSpan(item.ref)}${renderShaRange(item)}`,
    );
    lines.push(...renderListSection('Updated refs', updatedLines, 'none'));

    if (result.branch !== undefined) {
      lines.push(...renderTracking(result.branch));
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
