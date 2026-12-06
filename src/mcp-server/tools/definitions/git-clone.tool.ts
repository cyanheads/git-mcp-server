/**
 * @fileoverview MCP tool definition for `git_clone` — clone a remote or local
 * git repository into a target directory and optionally set it as the active
 * session repository.
 * @module mcp-server/tools/definitions/git-clone
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  gitUrlSchema,
  inlineSafe,
  optionalNonBlank,
  positiveIntSchema,
  ResolvedRepoEnrichmentSchema,
  resolvedRepoEnrichmentTrailer,
  safeBranchOrTagNameSchema,
  safeCodeSpan,
  safeNoticeEnrichmentTrailer,
  safePathSchema,
} from '@/mcp-server/tools/schemas/common.js';
import { cloneRepository } from '@/services/git/operations/remote-ops.js';

export const gitCloneTool = tool('git_clone', {
  title: 'Git Clone',
  description:
    'Clone a git repository into a new or empty destination directory and by default set it as the active session repository (ignored for bare clones and sessionless HTTP connections). Large repositories can outlast a client request timeout, so pass depth to create a bounded shallow clone when full history is not needed. Both the destination path and any local file source obey GIT_BASE_DIR containment when configured.',
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: true,
  },
  auth: ['tool:git:write'],
  input: z.object({
    url: gitUrlSchema.describe(
      'Source repository URL (https, http, ssh, git, file, scp-style user@host:path, or an absolute local path).',
    ),
    path: safePathSchema.describe(
      'Destination directory (absolute path, or relative to GIT_BASE_DIR when GIT_BASE_DIR is configured). Must not exist or must be empty.',
    ),
    branch: optionalNonBlank(safeBranchOrTagNameSchema).describe(
      'Branch or tag to check out instead of the remote default HEAD.',
    ),
    depth: positiveIntSchema()
      .optional()
      .describe(
        'Create a shallow clone truncated to the specified number of recent commits (>= 1).',
      ),
    singleBranch: z
      .boolean()
      .default(false)
      .describe('Clone only the history leading to the tip of a single branch.'),
    bare: z.boolean().default(false).describe('Create a bare repository without a working tree.'),
    mirror: z
      .boolean()
      .default(false)
      .describe('Set up a full mirror of the source repository (implies bare).'),
    setWorkingDir: z
      .boolean()
      .default(true)
      .describe(
        'Set the cloned repository as the active session working directory (skipped for bare clones and sessionless HTTP connections).',
      ),
  }),
  output: z.object({
    root: z.string().describe('Normalized absolute path of the cloned repository root.'),
    branch: z
      .string()
      .nullable()
      .describe('Checked-out branch name, or null if detached or empty.'),
    head: z
      .string()
      .nullable()
      .describe('Full commit SHA of HEAD, or null if the cloned repository is empty.'),
    remote: z
      .object({
        name: z.string().describe('Configured origin remote name.'),
        fetchUrl: z.string().describe('Redacted fetch URL of the cloned remote.'),
      })
      .describe('Configured origin remote metadata.'),
    workingDirSet: z
      .boolean()
      .describe('True when the cloned repository was set as the active session repository.'),
    recentCommits: z
      .array(
        z
          .object({
            hash: z.string().describe('Full commit SHA.'),
            shortHash: z.string().describe('Abbreviated commit SHA.'),
            subject: z.string().describe('Commit subject line.'),
            author: z.string().describe('Commit author name.'),
            date: z.string().describe('ISO 8601 author timestamp.'),
          })
          .describe('Recent commit entry in the cloned repository.'),
      )
      .describe('Up to 3 most recent commits in the cloned repository.'),
  }),
  enrichment: {
    resolvedRepo: ResolvedRepoEnrichmentSchema.optional(),
    notice: z
      .string()
      .optional()
      .describe(
        'Notice emitted when setting the session working directory was skipped (bare clone or sessionless HTTP).',
      ),
  },
  enrichmentTrailer: {
    resolvedRepo: resolvedRepoEnrichmentTrailer,
    notice: safeNoticeEnrichmentTrailer,
  },
  errors: [
    {
      reason: 'destination_exists',
      code: JsonRpcErrorCode.Conflict,
      when: 'The destination path already exists and is not an empty directory.',
      recovery:
        'Choose a new or empty destination directory, or open the existing repository with git_set_working_dir.',
      thrownBy: 'service',
    },
    {
      reason: 'path_not_absolute',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A relative destination path was passed while GIT_BASE_DIR is not configured.',
      recovery: 'Pass an absolute destination path for the clone before retrying.',
      thrownBy: 'service',
    },
    {
      reason: 'outside_base_dir',
      code: JsonRpcErrorCode.Forbidden,
      when: 'The destination path or local clone source resolves outside GIT_BASE_DIR.',
      recovery:
        'Choose a destination path and any local source inside GIT_BASE_DIR shown in data.baseDir.',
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
      recovery: 'Check network connectivity and verify the source repository URL, then retry.',
      thrownBy: 'service',
    },
    {
      reason: 'repository_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The remote host reported that no such repository exists.',
      recovery:
        'Check the repository URL; private repositories also report not found when credentials are missing.',
      thrownBy: 'service',
    },
  ],

  handler(input, ctx) {
    return cloneRepository(input, ctx);
  },

  format: (result) => {
    const lines: string[] = [
      '## Git Clone',
      `**Root:** ${safeCodeSpan(result.root)}`,
      `**Branch:** ${result.branch !== null ? safeCodeSpan(result.branch) : 'none'}`,
      `**HEAD:** ${result.head !== null ? safeCodeSpan(result.head) : 'none (empty)'}`,
      `**Remote:** ${safeCodeSpan(result.remote.name)} -> ${safeCodeSpan(result.remote.fetchUrl)}`,
      `**Working Dir Set:** ${String(result.workingDirSet)}`,
    ];

    if (result.recentCommits.length === 0) {
      lines.push('**Recent Commits:** none');
    } else {
      lines.push(`**Recent Commits (${result.recentCommits.length}):**`);
      for (const commit of result.recentCommits) {
        lines.push(
          `- ${safeCodeSpan(commit.shortHash)} (${safeCodeSpan(commit.hash)}) ${inlineSafe(commit.subject)} — ${inlineSafe(commit.author)} (${inlineSafe(commit.date)})`,
        );
      }
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
