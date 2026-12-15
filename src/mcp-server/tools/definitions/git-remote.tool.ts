/**
 * @fileoverview MCP tool definition for `git_remote` — add, remove, rename, or
 * update URLs on configured git remotes.
 * @module mcp-server/tools/definitions/git-remote
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { renderRemoteSummary } from '@/mcp-server/tools/format/repository-state.js';
import {
  ResolvedRepoEnrichmentSchema,
  resolvedRepoEnrichmentTrailer,
} from '@/mcp-server/tools/schemas/enrichment.js';
import { gitUrlSchema } from '@/mcp-server/tools/schemas/git-url-schema.js';
import {
  optionalNonBlank,
  safePathSchema,
  safeRemoteNameSchema,
} from '@/mcp-server/tools/schemas/input-schemas.js';
import { manageRemote } from '@/services/git/operations/remote/manage-remote.js';

export const gitRemoteTool = tool('git_remote', {
  title: 'Git Remote',
  description:
    'Add, remove, rename, or update URLs for configured git remotes. Use git_list_refs with kind "remotes" to inspect configured remotes. Local remote URLs must stay inside GIT_BASE_DIR when configured, and embedded credentials are redacted from all outputs.',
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
      .enum(['add', 'remove', 'rename', 'set-url'])
      .describe(
        'Remote operation mode: "add" requires name and url; "remove" requires name; "rename" requires name and newName; "set-url" requires name and url (optional push).',
      ),
    name: safeRemoteNameSchema.describe('Target remote name (for example "origin" or "upstream").'),
    url: optionalNonBlank(gitUrlSchema).describe(
      'Remote repository URL (required for "add" and "set-url"). Supports https, http, ssh, git, file, scp-style user@host:path, or an absolute local path.',
    ),
    newName: optionalNonBlank(safeRemoteNameSchema).describe(
      'Replacement remote name (required for "rename").',
    ),
    push: z
      .boolean()
      .optional()
      .describe(
        'When true in "set-url" mode, updates only the remote push URL without changing the fetch URL.',
      ),
  }),
  output: z.object({
    mode: z
      .enum(['add', 'remove', 'rename', 'set-url'])
      .describe('Remote operation mode that was executed.'),
    remote: z
      .object({
        name: z.string().describe('Remote name.'),
        fetchUrl: z.string().describe('Redacted fetch URL configured for the remote.'),
        pushUrl: z.string().describe('Redacted push URL configured for the remote.'),
      })
      .optional()
      .describe('Configured remote details after add, rename, or set-url.'),
    removed: z
      .object({
        name: z.string().describe('Removed remote name.'),
        fetchUrl: z.string().describe('Redacted fetch URL of the removed remote.'),
      })
      .optional()
      .describe('Removed remote details after mode "remove".'),
  }),
  enrichment: {
    resolvedRepo: ResolvedRepoEnrichmentSchema.optional(),
  },
  enrichmentTrailer: {
    resolvedRepo: resolvedRepoEnrichmentTrailer,
  },
  errors: [
    {
      reason: 'missing_field',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A field required by the chosen mode was not provided.',
      recovery:
        'Pass the required field reported in data.field for this mode, or pick another mode.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_combination',
      code: JsonRpcErrorCode.ValidationError,
      when: 'One or more fields do not apply to the chosen mode.',
      recovery: 'Remove the fields listed in data.fields because they do not apply to this mode.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_ref_name',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The remote name or newName violates git remote-name rules (for example "..", ".lock", "~", "^", or ":").',
      recovery:
        'Choose a valid git remote name without "..", whitespace, control characters, or trailing ".lock" and retry.',
      thrownBy: 'service',
    },
    {
      reason: 'remote_exists',
      code: JsonRpcErrorCode.Conflict,
      when: 'A remote with the requested name already exists.',
      recovery: 'Use mode set-url to re-point the existing remote, or choose another remote name.',
      thrownBy: 'service',
    },
    {
      reason: 'remote_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The specified remote name is not configured in this repository.',
      recovery: 'List configured remotes with git_list_refs { kind: "remotes" } before retrying.',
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
      when: 'The repository path or local remote URL resolves outside GIT_BASE_DIR.',
      recovery: 'Use a path or local URL inside GIT_BASE_DIR shown in data.baseDir.',
      thrownBy: 'service',
    },
    {
      reason: 'embedded_repository',
      code: JsonRpcErrorCode.Forbidden,
      when: 'The repository path, or the local remote URL, names a git directory inside the working tree of another repository.',
      recovery:
        'Point the remote at a repository outside every other working tree, such as the containing repository in data.containingRepository.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_url',
      code: JsonRpcErrorCode.ValidationError,
      when: 'With GIT_BASE_DIR set, a local remote URL has no single path to check: a file:// URL naming a host other than localhost or carrying a raw ? or #, or a path git reads as a bracketed host.',
      recovery: 'Pass the URL as an absolute path or a file:/// URL with no host.',
      thrownBy: 'service',
    },
    {
      reason: 'output_limit_exceeded',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Git output exceeded the server output buffer limit.',
      recovery:
        'Inspect configured remotes with git_list_refs { kind: "remotes" } before retrying.',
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
    return manageRemote(input, ctx);
  },

  format: (result) => {
    const lines: string[] = [`Remote (${result.mode})`];

    if (result.remote !== undefined) {
      lines.push(`**Remote:** ${renderRemoteSummary(result.remote)}`);
    }

    if (result.removed !== undefined) {
      lines.push(`**Removed:** ${renderRemoteSummary(result.removed)}`);
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
