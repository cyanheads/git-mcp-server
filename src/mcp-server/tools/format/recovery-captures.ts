/**
 * @fileoverview `content[]` renderers for the pinned recovery captures
 * (`refs/git-mcp-server/recovery/`): the captures every destructive tool
 * returns (`git_branch`, `git_cherry_pick`, `git_commit`, `git_merge`,
 * `git_pull`, `git_rebase`, `git_reset`, `git_restore`, `git_revert`,
 * `git_stash`, `git_switch`, `git_tag`, `git_worktree`) and the captures
 * `git_list_refs` lists.
 * @module mcp-server/tools/format/recovery-captures
 */

import type { z } from '@cyanheads/mcp-ts-core';
import type { RecoveryEntrySchema } from '../schemas/output-schemas.js';
import { inlineSafe, safeCodeSpan } from './markdown-safety.js';
import { renderListSection } from './sections.js';

type RecoveryEntry = z.infer<typeof RecoveryEntrySchema>;

/**
 * Renders one capture as ``- `kind` `ref` -> `hash` (paths: `a`, `b`)``. The
 * listing fields of `git_list_refs` render as ``(tool: `name`, date) — subject``
 * when present.
 */
export function renderRecoveryCaptureLine(entry: {
  kind: string;
  ref: string;
  hash: string;
  paths?: readonly string[] | undefined;
  tool?: string | undefined;
  date?: string | undefined;
  subject?: string | undefined;
}): string {
  const attrs: string[] = [];
  if (entry.paths !== undefined && entry.paths.length > 0) {
    attrs.push(`paths: ${entry.paths.map((p) => safeCodeSpan(p)).join(', ')}`);
  }
  if (entry.tool !== undefined) attrs.push(`tool: ${safeCodeSpan(entry.tool)}`);
  if (entry.date !== undefined) attrs.push(inlineSafe(entry.date));
  const attrPart = attrs.length > 0 ? ` (${attrs.join(', ')})` : '';
  const subjectPart = entry.subject !== undefined ? ` — ${inlineSafe(entry.subject)}` : '';
  return `- ${safeCodeSpan(entry.kind)} ${safeCodeSpan(entry.ref)} -> ${safeCodeSpan(entry.hash)}${attrPart}${subjectPart}`;
}

/**
 * Renders the captures a destructive operation pinned as a
 * `**Recovery captures (N):**` list. Empty when there are none.
 */
export function renderRecoveryCaptures(recovery: readonly RecoveryEntry[] | undefined): string[] {
  return renderListSection('Recovery captures', (recovery ?? []).map(renderRecoveryCaptureLine));
}
