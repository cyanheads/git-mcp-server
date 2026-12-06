/**
 * @fileoverview `content[]` renderers for working-tree, branch, and remote state
 * shared across tools: branch/HEAD, upstream tracking, an in-progress sequencer
 * operation, working-tree counts, conflicted files, stash entries, remote
 * summaries, and the SHA range of a fetched or pushed ref update.
 * @module mcp-server/tools/format/repository-state
 */

import type { z } from '@cyanheads/mcp-ts-core';
import type { InProgressOperationSchema, StatusCountsSchema } from '../schemas/output-schemas.js';
import { inlineSafe, safeCodeSpan } from './markdown-safety.js';
import { renderListSection } from './sections.js';

/** Renders a branch name as a code span, or `(detached HEAD)` when there is none. */
export function renderBranchName(branch: string | null): string {
  return branch !== null ? safeCodeSpan(branch) : '(detached HEAD)';
}

/** Renders a HEAD SHA as a code span, or `(unborn)` when it is null or empty. */
export function renderHeadSha(head: string | null): string {
  return head !== null && head !== '' ? safeCodeSpan(head) : '(unborn)';
}

/** Renders ``**Branch:** `name` | **HEAD:** `sha` ``. */
export function renderBranchHead(state: { branch: string | null; head: string | null }): string {
  return `**Branch:** ${renderBranchName(state.branch)} | **HEAD:** ${renderHeadSha(state.head)}`;
}

/**
 * Renders ``**Upstream:** `name` | **Ahead:** n | **Behind:** n | **Upstream gone:** bool``
 * from the fields present. Empty when none are.
 */
export function renderTracking(tracking: {
  upstream?: string | undefined;
  ahead?: number | undefined;
  behind?: number | undefined;
  upstreamGone?: boolean | undefined;
}): string[] {
  const parts: string[] = [];
  if (tracking.upstream !== undefined)
    parts.push(`**Upstream:** ${safeCodeSpan(tracking.upstream)}`);
  if (tracking.ahead !== undefined) parts.push(`**Ahead:** ${tracking.ahead}`);
  if (tracking.behind !== undefined) parts.push(`**Behind:** ${tracking.behind}`);
  if (tracking.upstreamGone !== undefined)
    parts.push(`**Upstream gone:** ${tracking.upstreamGone}`);
  return parts.length > 0 ? [parts.join(' | ')] : [];
}

/**
 * Renders ``**In-progress operation:** `kind` (step: n, total: n, onto: `ref`)``
 * from the fields present.
 */
export function renderInProgressOperation(
  operation: z.infer<typeof InProgressOperationSchema>,
): string {
  const attrs: string[] = [];
  if (operation.step !== undefined) attrs.push(`step: ${operation.step}`);
  if (operation.total !== undefined) attrs.push(`total: ${operation.total}`);
  if (operation.onto !== undefined) attrs.push(`onto: ${safeCodeSpan(operation.onto)}`);
  const attrPart = attrs.length > 0 ? ` (${attrs.join(', ')})` : '';
  return `**In-progress operation:** ${safeCodeSpan(operation.kind)}${attrPart}`;
}

/**
 * Renders ``**Clean:** bool | **Staged:** n | **Unstaged:** n | **Untracked:** n | **Conflicts:** n``
 * from the counts present.
 */
export function renderWorkingTreeCounts(counts: {
  isClean: boolean;
  stagedCount?: number | undefined;
  unstagedCount?: number | undefined;
  untrackedCount?: number | undefined;
  conflictCount?: number | undefined;
}): string {
  const parts = [`**Clean:** ${counts.isClean}`];
  if (counts.stagedCount !== undefined) parts.push(`**Staged:** ${counts.stagedCount}`);
  if (counts.unstagedCount !== undefined) parts.push(`**Unstaged:** ${counts.unstagedCount}`);
  if (counts.untrackedCount !== undefined) parts.push(`**Untracked:** ${counts.untrackedCount}`);
  if (counts.conflictCount !== undefined) parts.push(`**Conflicts:** ${counts.conflictCount}`);
  return parts.join(' | ');
}

/**
 * Renders a mutation result's post-operation status as
 * ``**Branch:** `name` | **Clean:** bool | **Staged:** n | **Unstaged:** n | **Untracked:** n``.
 */
export function renderStatusCounts(status: z.infer<typeof StatusCountsSchema>): string {
  return `**Branch:** ${renderBranchName(status.branch)} | ${renderWorkingTreeCounts(status)}`;
}

/**
 * Renders conflicted files as a `**Conflicts (N):**` list of ``- `kind` `path` ``
 * entries, dropping the kind when it is absent (merge preview). Empty when there
 * are no conflicts.
 */
export function renderConflicts(
  conflicts: readonly { path: string; kind?: string | undefined }[] | undefined,
): string[] {
  return renderListSection(
    'Conflicts',
    (conflicts ?? []).map((c) => {
      const kindPart = c.kind !== undefined ? `${safeCodeSpan(c.kind)} ` : '';
      return `- ${kindPart}${safeCodeSpan(c.path)}`;
    }),
  );
}

/**
 * Renders a stash entry as `` `selector` (`hash`, branch: `name`, date) — message ``
 * from the fields present; callers add the bullet or label.
 */
export function renderStashEntry(stash: {
  selector: string;
  hash: string;
  branch?: string | undefined;
  date?: string | undefined;
  message?: string | undefined;
}): string {
  const attrs = [safeCodeSpan(stash.hash)];
  if (stash.branch !== undefined) attrs.push(`branch: ${safeCodeSpan(stash.branch)}`);
  if (stash.date !== undefined) attrs.push(inlineSafe(stash.date));
  const messagePart = stash.message !== undefined ? ` — ${inlineSafe(stash.message)}` : '';
  return `${safeCodeSpan(stash.selector)} (${attrs.join(', ')})${messagePart}`;
}

/**
 * Renders a remote as `` `name` (fetch: `url`, push: `url`) `` from the URLs
 * present; callers add the bullet or label.
 */
export function renderRemoteSummary(remote: {
  name: string;
  fetchUrl?: string | undefined;
  pushUrl?: string | undefined;
}): string {
  const attrs: string[] = [];
  if (remote.fetchUrl !== undefined) attrs.push(`fetch: ${safeCodeSpan(remote.fetchUrl)}`);
  if (remote.pushUrl !== undefined) attrs.push(`push: ${safeCodeSpan(remote.pushUrl)}`);
  return `${safeCodeSpan(remote.name)}${attrs.length > 0 ? ` (${attrs.join(', ')})` : ''}`;
}

/**
 * Renders the SHA range of a fetched or pushed ref update as a suffix:
 * `` (`from` -> `to`)``, `` (`to`)`` for a new ref, `` (was `from`)`` for a
 * deleted one, or an empty string when git reported neither.
 */
export function renderShaRange(update: {
  from?: string | undefined;
  to?: string | undefined;
}): string {
  if (update.from !== undefined && update.to !== undefined) {
    return ` (${safeCodeSpan(update.from)} -> ${safeCodeSpan(update.to)})`;
  }
  if (update.to !== undefined) return ` (${safeCodeSpan(update.to)})`;
  if (update.from !== undefined) return ` (was ${safeCodeSpan(update.from)})`;
  return '';
}
