/**
 * @fileoverview `git_list_refs` tool — unified read-only listing for branches,
 * tags, remotes, stashes, server recovery captures, and worktrees with flat
 * multi-mode inputs and offset-cursor pagination.
 * @module mcp-server/tools/definitions/git-list-refs
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { isReadOnlyMode } from '@/config/server-config.js';
import { listRefs } from '@/services/git/operations/read-ops.js';
import { resolveRepository } from '@/services/git/working-directory.js';
import {
  blockquoteLines,
  inlineSafe,
  optionalNonBlank,
  positiveIntSchema,
  ResolvedRepoEnrichmentSchema,
  resolvedRepoEnrichmentTrailer,
  safeCodeSpan,
  safeNoticeEnrichmentTrailer,
  safePathSchema,
  safePositionalString,
  safeRefSchema,
} from '../schemas/common.js';

const BranchRefSchema = z
  .object({
    name: z.string().describe('Short branch name.'),
    current: z.boolean().describe('True when this branch is currently checked out.'),
    remote: z.string().optional().describe('Remote name for remote-tracking branches.'),
    head: z.string().describe('Full commit SHA at the branch tip.'),
    upstream: z.string().optional().describe('Configured upstream tracking branch, if any.'),
    ahead: z.number().int().min(0).optional().describe('Commits ahead of upstream.'),
    behind: z.number().int().min(0).optional().describe('Commits behind upstream.'),
    upstreamGone: z
      .boolean()
      .optional()
      .describe('True when the tracked upstream branch no longer exists on the remote.'),
    date: z.string().describe('ISO 8601 committer date of the tip commit.'),
    subject: z.string().describe('Subject line of the tip commit.'),
  })
  .describe('Branch reference entry.');

const TagRefSchema = z
  .object({
    name: z.string().describe('Tag name.'),
    target: z.string().describe('Target object SHA (peeled for annotated tags).'),
    targetType: z.string().describe('Target object type (typically "commit").'),
    annotated: z.boolean().describe('True for annotated tags, false for lightweight tags.'),
    tagger: z.string().optional().describe('Tagger name for annotated tags.'),
    date: z.string().optional().describe('ISO 8601 creator date.'),
    subject: z.string().optional().describe('Tag annotation or target commit subject.'),
    body: z.string().optional().describe('Tag annotation body, if present.'),
  })
  .describe('Tag reference entry.');

const RemoteRefSchema = z
  .object({
    name: z.string().describe('Remote name.'),
    fetchUrl: z.string().describe('Credential-redacted fetch URL.'),
    pushUrl: z.string().describe('Credential-redacted push URL.'),
  })
  .describe('Configured remote entry.');

const StashRefSchema = z
  .object({
    selector: z.string().describe('Stash selector such as stash@{0}.'),
    hash: z.string().describe('Full stash commit SHA.'),
    branch: z.string().describe('Branch name recorded when the stash was created.'),
    message: z.string().describe('Stash description message.'),
    date: z.string().describe('ISO 8601 author timestamp of the stash.'),
  })
  .describe('Stash list entry.');

const RecoveryRefSchema = z
  .object({
    ref: z.string().describe('Full recovery ref under refs/git-mcp-server/recovery/.'),
    hash: z.string().describe('Full SHA of the pinned recovery object.'),
    date: z.string().describe('ISO 8601 capture timestamp parsed from the ref name.'),
    tool: z.string().describe('Tool that created the recovery capture.'),
    kind: z
      .enum(['files', 'tip', 'stash', 'tag'])
      .describe('Kind of state captured (`files`, `tip`, `stash`, or `tag`).'),
    subject: z.string().describe('Subject line of the pinned object.'),
  })
  .describe('Server recovery capture entry.');

const WorktreeRefSchema = z
  .object({
    path: z.string().describe('Absolute filesystem path of the worktree.'),
    head: z.string().describe('Full commit SHA checked out in the worktree.'),
    branch: z.string().optional().describe('Checked-out branch name, when not detached.'),
    detached: z.boolean().describe('True when HEAD is detached in this worktree.'),
    bare: z.boolean().describe('True when this entry represents a bare repository.'),
    locked: z.boolean().describe('True when the worktree is locked.'),
    lockReason: z.string().optional().describe('Lock reason text when locked with a reason.'),
    prunable: z.boolean().describe('True when the worktree administrative directory is prunable.'),
    current: z.boolean().describe('True when this worktree matches the resolved repository root.'),
  })
  .describe('Linked or main worktree entry.');

const NOT_A_REPO_RECOVERY = isReadOnlyMode()
  ? 'Call git_set_working_dir with an existing repository.'
  : 'Call git_init to create a repository there, or git_set_working_dir with an existing repository.';

export const gitListRefsTool = tool('git_list_refs', {
  title: 'Git List Refs',
  description:
    'List branches, tags, remotes, stashes, worktrees, or server recovery captures with per-kind filtering and cursor pagination. Read-only across every kind.',
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  auth: ['tool:git:read'],
  input: z.object({
    path: optionalNonBlank(safePathSchema).describe(
      'Repository path (absolute, or relative to the session repository).',
    ),
    kind: z
      .enum(['branches', 'tags', 'remotes', 'stashes', 'recovery', 'worktrees'])
      .default('branches')
      .describe(
        'Ref kind to list. Optional arm fields: branches (scope, merged, notMerged, contains, pattern); tags (pattern, contains, pointsAt); recovery (tool); remotes, stashes, worktrees (none). No arm requires extra fields.',
      ),
    scope: z
      .enum(['local', 'remote', 'all'])
      .optional()
      .describe('Branches only: whether to list local (default), remote, or all branches.'),
    merged: optionalNonBlank(safeRefSchema).describe(
      'Branches only: include only branches whose tips are reachable from this ref (use "HEAD" for merged into current HEAD).',
    ),
    notMerged: optionalNonBlank(safeRefSchema).describe(
      'Branches only: include only branches whose tips are not reachable from this ref.',
    ),
    contains: optionalNonBlank(safeRefSchema).describe(
      'Branches or tags only: include only refs that contain this commit.',
    ),
    pattern: optionalNonBlank(safePositionalString.max(256)).describe(
      'Branches or tags only: glob pattern matched against short ref names (for example "release/*").',
    ),
    pointsAt: optionalNonBlank(safeRefSchema).describe(
      'Tags only: include only tags pointing at this object.',
    ),
    tool: optionalNonBlank(safePositionalString).describe(
      'Recovery only: filter captures to those created by a specific tool name (for example "git_reset").',
    ),
    limit: positiveIntSchema(500).default(25).describe('Maximum entries per page (1–500).'),
    cursor: optionalNonBlank(z.string().trim().min(1).max(512)).describe(
      'Opaque pagination cursor from a previous nextCursor response.',
    ),
  }),
  output: z.object({
    kind: z
      .enum(['branches', 'tags', 'remotes', 'stashes', 'recovery', 'worktrees'])
      .describe('Kind of references returned.'),
    branches: z
      .array(BranchRefSchema)
      .optional()
      .describe('Branch entries when kind is "branches".'),
    tags: z
      .array(TagRefSchema)
      .optional()
      .describe('Tag entries (newest first) when kind is "tags".'),
    remotes: z
      .array(RemoteRefSchema)
      .optional()
      .describe('Configured remotes with redacted URLs when kind is "remotes".'),
    stashes: z.array(StashRefSchema).optional().describe('Stash entries when kind is "stashes".'),
    recovery: z
      .array(RecoveryRefSchema)
      .optional()
      .describe('Server recovery captures (newest first) when kind is "recovery".'),
    worktrees: z
      .array(WorktreeRefSchema)
      .optional()
      .describe('Worktree entries when kind is "worktrees".'),
    nextCursor: z
      .string()
      .optional()
      .describe('Opaque cursor to fetch the next page when more entries remain.'),
  }),
  enrichment: {
    resolvedRepo: ResolvedRepoEnrichmentSchema.optional(),
    totalCount: z.number().optional().describe('Total matching entries across all pages.'),
    truncated: z.boolean().optional().describe('True when more entries remain beyond this page.'),
    shown: z.number().optional().describe('Number of entries returned on this page.'),
    cap: z.number().optional().describe('Page limit applied.'),
    notice: z.string().optional().describe('Empty-result or pagination notice.'),
  },
  enrichmentTrailer: {
    resolvedRepo: resolvedRepoEnrichmentTrailer,
    notice: safeNoticeEnrichmentTrailer,
  },
  errors: [
    {
      reason: 'no_working_directory',
      code: JsonRpcErrorCode.ValidationError,
      when: 'No path, session repository, client root, or launch repository resolved.',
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
      when: 'The resolved repository path does not exist.',
      recovery: 'Check the directory exists, then call git_set_working_dir with its absolute path.',
      thrownBy: 'service',
    },
    {
      reason: 'not_a_repository',
      code: JsonRpcErrorCode.NotFound,
      when: 'The path exists but is not inside a git repository.',
      recovery: NOT_A_REPO_RECOVERY,
      thrownBy: 'service',
    },
    {
      reason: 'outside_base_dir',
      code: JsonRpcErrorCode.Forbidden,
      when: 'The resolved real path lies outside GIT_BASE_DIR.',
      recovery:
        'Use a path inside GIT_BASE_DIR (data.baseDir); call git_set_working_dir with a repository under it.',
      thrownBy: 'service',
    },
    {
      reason: 'missing_field',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A field required by the chosen kind is absent (data.field, data.mode).',
      recovery: 'Pass data.field, which this mode requires, or choose a different mode.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_combination',
      code: JsonRpcErrorCode.ValidationError,
      when: 'One or more supplied fields do not apply to the chosen kind (data.fields).',
      recovery: 'Remove the fields in data.fields; they do not apply to this mode.',
      thrownBy: 'service',
    },
    {
      reason: 'ref_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'A filter ref (merged, notMerged, contains, or pointsAt) does not resolve.',
      recovery: 'Check the name with git_list_refs { kind: "branches", scope: "all" }.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_cursor',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The pagination cursor failed to decode.',
      recovery: 'Call git_list_refs again without cursor to restart from the first page.',
      thrownBy: 'service',
    },
    {
      reason: 'output_limit_exceeded',
      code: JsonRpcErrorCode.ValidationError,
      when: 'git ref listing output exceeded the server output buffer limit.',
      recovery: 'Narrow the listing with pattern, scope, or contains, or reduce limit.',
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    const repo = await resolveRepository(ctx, input.path);
    ctx.enrich({ resolvedRepo: { root: repo.root, source: repo.source } });

    const res = await listRefs(
      repo,
      {
        kind: input.kind,
        ...(input.scope !== undefined ? { scope: input.scope } : {}),
        ...(input.merged !== undefined ? { merged: input.merged } : {}),
        ...(input.notMerged !== undefined ? { notMerged: input.notMerged } : {}),
        ...(input.contains !== undefined ? { contains: input.contains } : {}),
        ...(input.pattern !== undefined ? { pattern: input.pattern } : {}),
        ...(input.pointsAt !== undefined ? { pointsAt: input.pointsAt } : {}),
        ...(input.tool !== undefined ? { tool: input.tool } : {}),
        limit: input.limit,
        ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
      },
      ctx,
    );

    ctx.enrich.total(res.totalCount);
    if (res.truncated) {
      ctx.enrich.truncated({
        shown: res.shown,
        cap: res.cap,
        guidance: `Showing ${res.shown} of ${res.totalCount} ${res.kind}; pass nextCursor to read the next page.`,
      });
    } else if (res.notice !== undefined) {
      ctx.enrich.notice(res.notice);
    }

    return {
      kind: res.kind,
      ...(res.branches !== undefined ? { branches: res.branches } : {}),
      ...(res.tags !== undefined ? { tags: res.tags } : {}),
      ...(res.remotes !== undefined ? { remotes: res.remotes } : {}),
      ...(res.stashes !== undefined ? { stashes: res.stashes } : {}),
      ...(res.recovery !== undefined ? { recovery: res.recovery } : {}),
      ...(res.worktrees !== undefined ? { worktrees: res.worktrees } : {}),
      ...(res.nextCursor !== undefined ? { nextCursor: res.nextCursor } : {}),
    };
  },

  format(result) {
    const lines: string[] = [`**Ref kind:** ${result.kind}`];

    if (result.branches !== undefined) {
      lines.push('');
      lines.push('### Branches');
      if (result.branches.length === 0) {
        lines.push('No branches listed.');
      }
      for (const b of result.branches) {
        const meta: string[] = [`current: ${b.current}`, `head: ${safeCodeSpan(b.head)}`];
        if (b.remote !== undefined) meta.push(`remote: ${inlineSafe(b.remote)}`);
        if (b.upstream !== undefined) meta.push(`upstream: ${safeCodeSpan(b.upstream)}`);
        if (b.ahead !== undefined) meta.push(`ahead: ${b.ahead}`);
        if (b.behind !== undefined) meta.push(`behind: ${b.behind}`);
        if (b.upstreamGone !== undefined) meta.push(`upstreamGone: ${b.upstreamGone}`);
        meta.push(inlineSafe(b.date));
        lines.push(`- ${safeCodeSpan(b.name)} (${meta.join(', ')}) — ${inlineSafe(b.subject)}`);
      }
    }

    if (result.tags !== undefined) {
      lines.push('');
      lines.push('### Tags');
      if (result.tags.length === 0) {
        lines.push('No tags listed.');
      }
      for (const t of result.tags) {
        const meta: string[] = [
          `target: ${inlineSafe(t.targetType)} ${safeCodeSpan(t.target)}`,
          `annotated: ${t.annotated}`,
        ];
        if (t.tagger !== undefined) meta.push(`tagger: ${inlineSafe(t.tagger)}`);
        if (t.date !== undefined) meta.push(inlineSafe(t.date));
        const subj = t.subject !== undefined ? ` — ${inlineSafe(t.subject)}` : '';
        lines.push(`- ${safeCodeSpan(t.name)} (${meta.join(', ')})${subj}`);
        if (t.body !== undefined) {
          lines.push(blockquoteLines(t.body));
        }
      }
    }

    if (result.remotes !== undefined) {
      lines.push('');
      lines.push('### Remotes');
      if (result.remotes.length === 0) {
        lines.push('No remotes configured.');
      }
      for (const r of result.remotes) {
        lines.push(
          `- **${inlineSafe(r.name)}** — fetch: ${safeCodeSpan(r.fetchUrl)} | push: ${safeCodeSpan(r.pushUrl)}`,
        );
      }
    }

    if (result.stashes !== undefined) {
      lines.push('');
      lines.push('### Stashes');
      if (result.stashes.length === 0) {
        lines.push('No stashes listed.');
      }
      for (const s of result.stashes) {
        lines.push(
          `- ${safeCodeSpan(s.selector)} (${safeCodeSpan(s.hash)}, branch ${safeCodeSpan(s.branch)}, ${inlineSafe(s.date)}) — ${inlineSafe(s.message)}`,
        );
      }
    }

    if (result.recovery !== undefined) {
      lines.push('');
      lines.push('### Recovery Captures');
      if (result.recovery.length === 0) {
        lines.push('No recovery captures listed.');
      }
      for (const r of result.recovery) {
        lines.push(
          `- ${safeCodeSpan(r.ref)} (${safeCodeSpan(r.hash)}, kind=${r.kind}, tool=${inlineSafe(r.tool)}, ${inlineSafe(r.date)}) — ${inlineSafe(r.subject)}`,
        );
      }
    }

    if (result.worktrees !== undefined) {
      lines.push('');
      lines.push('### Worktrees');
      if (result.worktrees.length === 0) {
        lines.push('No worktrees listed.');
      }
      for (const w of result.worktrees) {
        const meta: string[] = [
          `head: ${safeCodeSpan(w.head)}`,
          `current: ${w.current}`,
          `detached: ${w.detached}`,
          `bare: ${w.bare}`,
          `locked: ${w.locked}`,
          `prunable: ${w.prunable}`,
        ];
        if (w.branch !== undefined) meta.push(`branch: ${safeCodeSpan(w.branch)}`);
        if (w.lockReason !== undefined) meta.push(`lockReason: ${inlineSafe(w.lockReason)}`);
        lines.push(`- ${safeCodeSpan(w.path)} (${meta.join(', ')})`);
      }
    }

    if (result.nextCursor !== undefined) {
      lines.push('');
      lines.push(`**Next cursor:** ${safeCodeSpan(result.nextCursor)}`);
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
