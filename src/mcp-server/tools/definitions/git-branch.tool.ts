/**
 * @fileoverview `git_branch` tool definition — create, delete, or rename local
 * branches with flat multi-mode validation and recovery pinning before delete
 * or force overwrite.
 * @module mcp-server/tools/definitions/git-branch
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { manageBranch } from '@/services/git/operations/local-write/manage-branch.js';
import { resolveRepository } from '@/services/git/working-directory.js';
import { safeCodeSpan } from '../format/markdown-safety.js';
import { renderRecoveryCaptures } from '../format/recovery-captures.js';
import {
  ResolvedRepoEnrichmentSchema,
  resolvedRepoEnrichmentTrailer,
} from '../schemas/enrichment.js';
import {
  optionalNonBlank,
  safeBranchOrTagNameSchema,
  safePathSchema,
  safeRefSchema,
} from '../schemas/input-schemas.js';
import { RecoveryEntrySchema } from '../schemas/output-schemas.js';

export const gitBranchTool = tool('git_branch', {
  title: 'Git Branch',
  description:
    'Create, delete, or rename local git branches. Old branch tips are pinned under recovery before deletion, force-create overwrites, or force-rename overwrites so displaced branches remain recoverable. Use `git_list_refs { kind: "branches" }` to list branches.',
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
      .enum(['create', 'delete', 'rename'])
      .describe(
        'Branch operation: `create` (requires `name`; optional `startPoint`, `force`), `delete` (requires `name`; optional `force`), `rename` (requires `newName`; optional `name` defaulting to current branch, `force`).',
      ),
    name: optionalNonBlank(safeBranchOrTagNameSchema).describe(
      'Target branch name. Required for `create` and `delete`; optional source branch for `rename` (defaults to the current branch).',
    ),
    newName: optionalNonBlank(safeBranchOrTagNameSchema).describe(
      'New branch name. Required for `mode: "rename"`.',
    ),
    startPoint: optionalNonBlank(safeRefSchema).describe(
      'Starting commit or ref for `mode: "create"` (defaults to `HEAD`).',
    ),
    force: z
      .boolean()
      .optional()
      .describe(
        'Overwrite an existing branch (`create`/`rename`) or force-delete an unmerged branch (`delete`).',
      ),
  }),
  output: z.object({
    mode: z.enum(['create', 'delete', 'rename']).describe('Branch mode executed.'),
    branch: z
      .object({
        name: z.string().describe('Branch name affected.'),
        head: z.string().describe('Full commit SHA at the branch tip.'),
      })
      .describe('Branch name and tip commit SHA.'),
    previousHead: z
      .string()
      .optional()
      .describe('Previous tip SHA replaced or deleted (pinned under recovery).'),
    renamedFrom: z.string().optional().describe('Original branch name prior to rename.'),
    recovery: z
      .array(RecoveryEntrySchema)
      .optional()
      .describe('Pinned recovery references for deleted or overwritten branch tips.'),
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
      reason: 'repository_locked',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Another git process held the repository lock across retries.',
      retryable: true,
      recovery:
        'Another git process is using this repository; retry shortly. If none is running and the lock is old, a crashed process left data.lockFile behind and a person must delete it.',
      thrownBy: 'service',
    },
    {
      reason: 'capture_failed',
      code: JsonRpcErrorCode.InternalError,
      when: 'Pinning the previous branch tip failed before mutating.',
      recovery:
        "Nothing was changed. Check free disk space and write access to the repository's git directory, then retry.",
      thrownBy: 'service',
    },
    {
      reason: 'missing_field',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A field required by the chosen branch mode was omitted.',
      recovery: 'Pass the required field for this mode, or choose a different mode.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_combination',
      code: JsonRpcErrorCode.ValidationError,
      when: 'One or more supplied fields do not apply to the chosen branch mode.',
      recovery: 'Remove the fields in data.fields because they do not apply to this mode.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_ref_name',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The requested branch name or newName violates git ref-format rules (for example "..", ".lock", "~", "^", ":", or reserved names like HEAD).',
      recovery:
        'Choose a valid git branch name without "..", whitespace, control characters, or trailing ".lock" and retry.',
      thrownBy: 'service',
    },
    {
      reason: 'branch_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The named branch or start point does not exist, or create has no startPoint and HEAD has no commit yet.',
      recovery: "List available local branches with git_list_refs { kind: 'branches' }.",
      thrownBy: 'service',
    },
    {
      reason: 'branch_exists',
      code: JsonRpcErrorCode.Conflict,
      when: 'The create or rename target branch already exists without force: true, or an existing branch blocks the name (`a` blocks `a/b`).',
      recovery:
        'Pick another branch name, or pass force: true to overwrite a branch of exactly that name (its current tip is returned and pinned).',
      thrownBy: 'service',
    },
    {
      reason: 'branch_not_merged',
      code: JsonRpcErrorCode.Conflict,
      when: 'Deleting an unmerged branch without force: true.',
      recovery:
        'Merge the branch first, or pass force: true (the deleted tip is pinned for recovery).',
      thrownBy: 'service',
    },
    {
      reason: 'branch_checked_out',
      code: JsonRpcErrorCode.Conflict,
      when: 'Deleting, or force-overwriting with create or rename, the current branch or one checked out in a worktree.',
      recovery:
        'Switch away with git_switch, remove the linked worktree with git_worktree, or move the current branch with git_reset.',
      thrownBy: 'service',
    },
    {
      reason: 'hook_rejected',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A reference-transaction hook refused the branch update (its output is in data.hookOutput). The message says where the branch points now.',
      recovery: 'Fix what data.hookOutput reports, then call git_branch again with the same input.',
      thrownBy: 'service',
    },
  ],
  async handler(input, ctx) {
    const repo = await resolveRepository(ctx, input.path);
    ctx.enrich({ resolvedRepo: { root: repo.root, source: repo.source } });
    return manageBranch(
      repo,
      {
        mode: input.mode,
        ...(input.path !== undefined ? { path: input.path } : {}),
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.newName !== undefined ? { newName: input.newName } : {}),
        ...(input.startPoint !== undefined ? { startPoint: input.startPoint } : {}),
        ...(input.force !== undefined ? { force: input.force } : {}),
      },
      ctx,
    );
  },
  format(result) {
    const lines: string[] = [
      `Branch (${result.mode}): ${safeCodeSpan(result.branch.name)} (${safeCodeSpan(result.branch.head)})`,
    ];
    if (result.renamedFrom !== undefined) {
      lines.push(`**Renamed from:** ${safeCodeSpan(result.renamedFrom)}`);
    }
    if (result.previousHead !== undefined) {
      lines.push(`**Previous HEAD:** ${safeCodeSpan(result.previousHead)}`);
    }
    lines.push(...renderRecoveryCaptures(result.recovery));
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
