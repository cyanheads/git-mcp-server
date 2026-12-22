/**
 * @fileoverview MCP tool definition for `git_clone` — clone a remote or local
 * git repository into a target directory and optionally set it as the active
 * session repository.
 * @module mcp-server/tools/definitions/git-clone
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { renderCommitLine } from '@/mcp-server/tools/format/commits.js';
import { blockquoteLines, safeCodeSpan } from '@/mcp-server/tools/format/markdown-safety.js';
import {
  renderBranchHead,
  renderRemoteSummary,
} from '@/mcp-server/tools/format/repository-state.js';
import { renderListSection } from '@/mcp-server/tools/format/sections.js';
import {
  ResolvedRepoEnrichmentSchema,
  resolvedRepoEnrichmentTrailer,
  safeNoticeEnrichmentTrailer,
} from '@/mcp-server/tools/schemas/enrichment.js';
import { gitUrlSchema } from '@/mcp-server/tools/schemas/git-url-schema.js';
import {
  optionalNonBlank,
  positiveIntSchema,
  safeBranchOrTagNameSchema,
  safePathSchema,
} from '@/mcp-server/tools/schemas/input-schemas.js';
import { cloneRepository } from '@/services/git/operations/remote/clone-repository.js';

/** One submodule as a bullet; a failure's message, which can span lines, follows as a nested quote. */
function renderSubmodule({
  path,
  commit,
  error,
}: {
  commit?: string | undefined;
  error?: { message: string; reason: string } | undefined;
  path: string;
}): string {
  const at = commit !== undefined ? ` at ${safeCodeSpan(commit)}` : '';
  const item = `- ${safeCodeSpan(path)}${at}`;
  if (error === undefined) return item;
  const message = blockquoteLines(error.message).trimEnd().split('\n');
  return [`${item} not checked out (${safeCodeSpan(error.reason)}):`, ...message].join('\n  ');
}

export const gitCloneTool = tool('git_clone', {
  title: 'Git Clone',
  description:
    'Clone a git repository into a new or empty destination directory and by default set it as the active session repository (ignored for bare clones and sessionless HTTP connections). Large repositories can outlast a client request timeout, so pass depth to create a bounded shallow clone when full history is not needed. Submodules stay empty, named in a notice, unless recurseSubmodules is true. The destination path, any local file source, and any local submodule source obey GIT_BASE_DIR containment when configured.',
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
        'Create a shallow clone truncated to the specified number of recent commits (>= 1). git ignores depth for an absolute local path source; pass a file:// URL for a shallow local clone.',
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
    recurseSubmodules: z
      .boolean()
      .default(false)
      .describe(
        'Also check out every submodule, nested ones included, at the commit the repository records, with depth applied to each. A repository cloned over the network may not point a submodule at a local path. A submodule that fails is reported in submodules and the clone is kept. Cannot be combined with bare or mirror.',
      ),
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
      .describe(
        'Checked-out branch name (unborn when the source repository is empty), or null when HEAD is detached, as after cloning a tag.',
      ),
    head: z
      .string()
      .nullable()
      .describe('Full commit SHA of HEAD, or null if the cloned repository is empty.'),
    remote: z
      .object({
        name: z
          .string()
          .describe(
            'Name git gave the remote: origin unless clone.defaultRemoteName is configured.',
          ),
        fetchUrl: z.string().describe('Redacted fetch URL of the cloned remote.'),
      })
      .describe('Remote the repository was cloned from.'),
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
    submodules: z
      .array(
        z
          .object({
            path: z
              .string()
              .describe(
                'Submodule path relative to root, through its parent submodule when nested.',
              ),
            commit: z
              .string()
              .optional()
              .describe(
                'Full SHA of the commit the parent repository records, checked out unless error is present. Absent when the parent records no submodule at this path.',
              ),
            error: z
              .object({
                reason: z
                  .string()
                  .describe(
                    'Why it was not checked out: no_url, update_none, not_recorded, invalid_submodule, invalid_url, local_url_refused, outside_base_dir, embedded_repository, auth_failed, remote_unreachable, repository_not_found, commit_unavailable, checkout_failed, output_limit_exceeded, or clone_failed for anything else git reported.',
                  ),
                message: z.string().describe('What was refused or what git reported.'),
              })
              .optional()
              .describe('Present when the submodule was not checked out; its directory is empty.'),
          })
          .describe('One submodule of the clone.'),
      )
      .optional()
      .describe('Submodules, parents before children. Present when recurseSubmodules found any.'),
  }),
  enrichment: {
    resolvedRepo: ResolvedRepoEnrichmentSchema.optional(),
    notice: z
      .string()
      .optional()
      .describe(
        'Submodules left out of the clone or that failed to check out, by path, why setting the session working directory was skipped (bare clone or sessionless HTTP), and a post-checkout hook that failed after the clone, with its output.',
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
      when: 'recurseSubmodules: true was combined with bare or mirror (data.fields).',
      recovery:
        'Drop bare and mirror to clone with submodules, or drop recurseSubmodules for a bare or mirror clone.',
      thrownBy: 'service',
    },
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
      when: 'A relative destination path was passed while GIT_BASE_DIR is not configured, or covers several client roots (data.baseDir).',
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
      reason: 'embedded_repository',
      code: JsonRpcErrorCode.Forbidden,
      when: 'The local clone source is a git directory inside the working tree of another repository, or bare or mirror would create one there.',
      recovery:
        'Clone from a repository outside every other working tree, and choose a bare destination outside them too.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_url',
      code: JsonRpcErrorCode.ValidationError,
      when: 'With GIT_BASE_DIR set, a local source URL has no single path to check: a file:// URL naming a host other than localhost or carrying a raw ? or #, or a path git reads as a bracketed host.',
      recovery: 'Pass the source as an absolute path or a file:/// URL with no host.',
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
      when: 'The source URL or local path does not name an existing git repository.',
      recovery:
        'Check the repository URL; private repositories also report not found when credentials are missing.',
      thrownBy: 'service',
    },
    {
      reason: 'ref_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The requested branch or tag does not exist in the source repository.',
      recovery:
        'Omit branch to check out the remote default branch, or pass a branch or tag that exists in the source.',
      thrownBy: 'service',
    },
    {
      reason: 'hook_rejected',
      code: JsonRpcErrorCode.ValidationError,
      when: "A hook from the user's own git config or template refused a ref the clone creates (data.hook, with its output in data.hookOutput). git removed the unfinished clone.",
      recovery: 'Fix what data.hookOutput reports, then call git_clone again with the same input.',
      thrownBy: 'service',
    },
  ],

  handler(input, ctx) {
    return cloneRepository(input, ctx);
  },

  format: (result) => {
    const lines: string[] = [
      `Cloned into ${safeCodeSpan(result.root)}`,
      renderBranchHead(result),
      `**Remote:** ${renderRemoteSummary(result.remote)}`,
      `**Working dir set:** ${result.workingDirSet}`,
      ...renderListSection('Recent commits', result.recentCommits.map(renderCommitLine), 'none'),
      ...renderListSection('Submodules', (result.submodules ?? []).map(renderSubmodule)),
    ];

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
