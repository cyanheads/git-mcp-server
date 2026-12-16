/**
 * @fileoverview MCP tool definition for `git_init` — initialize a new git
 * repository or safely re-initialize an existing one.
 * @module mcp-server/tools/definitions/git-init
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { safeCodeSpan } from '@/mcp-server/tools/format/markdown-safety.js';
import { renderBranchName } from '@/mcp-server/tools/format/repository-state.js';
import {
  ResolvedRepoEnrichmentSchema,
  resolvedRepoEnrichmentTrailer,
  safeNoticeEnrichmentTrailer,
} from '@/mcp-server/tools/schemas/enrichment.js';
import {
  optionalNonBlank,
  safeBranchOrTagNameSchema,
  safePathSchema,
} from '@/mcp-server/tools/schemas/input-schemas.js';
import { initRepository } from '@/services/git/operations/remote/init-repository.js';

export const gitInitTool = tool('git_init', {
  title: 'Git Init',
  description:
    'Create a new git repository (or safely re-initialize an existing one) at the specified path and by default set it as the active session repository (skipped for bare repositories and sessionless HTTP connections). The parent directory must already exist, and the target path obeys GIT_BASE_DIR containment when configured.',
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  auth: ['tool:git:write'],
  input: z.object({
    path: safePathSchema.describe(
      'Directory to initialize (absolute path, or relative to GIT_BASE_DIR when configured). Parent directory must exist.',
    ),
    initialBranch: optionalNonBlank(safeBranchOrTagNameSchema).describe(
      'Name of the initial branch for a newly created repository (ignored when re-initializing an existing one). Defaults to "main".',
    ),
    bare: z.boolean().default(false).describe('Create a bare repository without a working tree.'),
    setWorkingDir: z
      .boolean()
      .default(true)
      .describe(
        'Set the initialized repository as the active session working directory (skipped for bare repositories and sessionless HTTP connections).',
      ),
  }),
  output: z.object({
    root: z.string().describe('Normalized absolute path of the initialized repository root.'),
    branch: z
      .string()
      .nullable()
      .describe(
        'Current branch name (the initial branch for a new repository), or null when re-initializing a repository whose HEAD is detached.',
      ),
    bare: z.boolean().describe('True when initialized as a bare repository.'),
    reinitialized: z
      .boolean()
      .describe('True when an existing git repository at this path was re-initialized.'),
    workingDirSet: z
      .boolean()
      .describe('True when the initialized repository was set as the active session repository.'),
  }),
  enrichment: {
    resolvedRepo: ResolvedRepoEnrichmentSchema.optional(),
    notice: z
      .string()
      .optional()
      .describe(
        'Notice emitted when setting the session working directory was skipped (bare repository or sessionless HTTP).',
      ),
  },
  enrichmentTrailer: {
    resolvedRepo: resolvedRepoEnrichmentTrailer,
    notice: safeNoticeEnrichmentTrailer,
  },
  errors: [
    {
      reason: 'outside_base_dir',
      code: JsonRpcErrorCode.Forbidden,
      when: 'The target directory resolves outside GIT_BASE_DIR.',
      recovery: 'Choose an initialization path inside GIT_BASE_DIR shown in data.baseDir.',
      thrownBy: 'service',
    },
    {
      reason: 'embedded_repository',
      code: JsonRpcErrorCode.Forbidden,
      when: 'bare is true and the target sits inside the working tree of another repository.',
      recovery:
        'Choose a path outside every working tree for a bare repository, or omit bare to create a normal one.',
      thrownBy: 'service',
    },
    {
      reason: 'path_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The parent directory of the target path does not exist.',
      recovery: 'Ensure the parent directory exists on disk before calling git_init.',
      thrownBy: 'service',
    },
    {
      reason: 'path_exists',
      code: JsonRpcErrorCode.Conflict,
      when: 'The target path exists and is a file, not a directory.',
      recovery: 'Pass a path that does not exist yet or is an existing directory.',
      thrownBy: 'service',
    },
    {
      reason: 'path_not_absolute',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A relative path was passed while GIT_BASE_DIR is not configured, or covers several client roots (data.baseDir).',
      recovery: 'Pass an absolute path for the repository to initialize, then retry.',
      thrownBy: 'service',
    },
    {
      reason: 'bare_mismatch',
      code: JsonRpcErrorCode.Conflict,
      when: 'The target already holds a repository of the other layout: bare requested on a working tree, or non-bare on a bare repository (data.bare is the existing layout).',
      recovery:
        'Pass bare matching the existing repository (data.bare) to re-initialize it, or choose a different path.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_ref_name',
      code: JsonRpcErrorCode.ValidationError,
      when: 'initialBranch violates git ref-format rules (for example "..", ".lock", "~", "^", or ":").',
      recovery:
        'Pass a valid git branch name for initialBranch without "..", whitespace, or trailing ".lock" and retry.',
      thrownBy: 'service',
    },
  ],

  handler(input, ctx) {
    return initRepository(input, ctx);
  },

  format: (result) => {
    const lines: string[] = [
      `Initialized ${safeCodeSpan(result.root)}`,
      `**Branch:** ${renderBranchName(result.branch)}`,
      `**Bare:** ${result.bare} | **Reinitialized:** ${result.reinitialized} | **Working dir set:** ${result.workingDirSet}`,
    ];

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
