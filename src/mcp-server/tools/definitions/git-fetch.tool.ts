/**
 * @fileoverview MCP tool definition for `git_fetch` — download objects and
 * update remote-tracking refs from configured remotes.
 * @module mcp-server/tools/definitions/git-fetch
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  inlineSafe,
  nonNegativeIntSchema,
  optionalNonBlank,
  positiveIntSchema,
  ResolvedRepoEnrichmentSchema,
  resolvedRepoEnrichmentTrailer,
  safeBranchOrTagNameSchema,
  safeCodeSpan,
  safeNoticeEnrichmentTrailer,
  safePathSchema,
  safeRemoteNameSchema,
} from '@/mcp-server/tools/schemas/common.js';
import { fetchRemote } from '@/services/git/operations/remote-ops.js';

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
      'Configured remote name to fetch from. Defaults to the current branch upstream remote, else "origin". Mutually exclusive with all: true.',
    ),
    all: z
      .boolean()
      .default(false)
      .describe(
        'When true, fetch from every configured remote instead of a single remote. Mutually exclusive with remote and branch.',
      ),
    branch: optionalNonBlank(safeBranchOrTagNameSchema).describe(
      'Fetch a single remote branch into its remote-tracking ref (refs/heads/<branch>:refs/remotes/<remote>/<branch>). Mutually exclusive with all: true.',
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
        ahead: nonNegativeIntSchema().describe('Commits on current branch ahead of upstream.'),
        behind: nonNegativeIntSchema().describe('Commits the current branch is behind upstream.'),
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
      when: 'The resolved repository path lies outside GIT_BASE_DIR.',
      recovery: 'Use a repository path inside GIT_BASE_DIR shown in data.baseDir.',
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
        'Wait for the other git process to finish and retry, or have a person inspect data.lockFile.',
      thrownBy: 'service',
    },
  ],

  handler(input, ctx) {
    return fetchRemote(input, ctx);
  },

  format: (result) => {
    const lines: string[] = [
      '## Git Fetch',
      `**Remotes:** ${result.remotes.length > 0 ? result.remotes.map((r) => safeCodeSpan(r)).join(', ') : 'none'}`,
    ];

    if (result.updated.length === 0) {
      lines.push('**Updated Refs:** none');
    } else {
      lines.push(`**Updated Refs (${result.updated.length}):**`);
      for (const item of result.updated) {
        const range =
          item.from !== undefined && item.to !== undefined
            ? ` (${inlineSafe(item.from)} -> ${inlineSafe(item.to)})`
            : item.to !== undefined
              ? ` (${inlineSafe(item.to)})`
              : item.from !== undefined
                ? ` (was ${inlineSafe(item.from)})`
                : '';
        lines.push(`- ${safeCodeSpan(item.ref)}: ${inlineSafe(item.change)}${range}`);
      }
    }

    if (result.branch !== undefined) {
      lines.push(
        `**Current Branch Upstream:** ${safeCodeSpan(result.branch.upstream)} (ahead ${result.branch.ahead}, behind ${result.branch.behind})`,
      );
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
