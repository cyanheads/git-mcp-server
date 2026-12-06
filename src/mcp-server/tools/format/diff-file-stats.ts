/**
 * @fileoverview `content[]` renderers for per-path changes: the
 * ``- `change` `path` (from `old`)`` entry of `git_add` and `git_status`, and
 * the per-file diff statistics of `git_commit`, `git_diff`, `git_log`,
 * `git_merge`, and `git_show`.
 * @module mcp-server/tools/format/diff-file-stats
 */

import type { z } from '@cyanheads/mcp-ts-core';
import type { DiffFileStatSchema } from '../schemas/output-schemas.js';
import { safeCodeSpan } from './markdown-safety.js';
import { renderListSection } from './sections.js';

type DiffFileStat = z.infer<typeof DiffFileStatSchema>;

/** Renders a path change as ``- `change` `path` (from `old`)``, the rename source only when present. */
export function renderChangeEntry(entry: {
  change: string;
  path: string;
  from?: string | undefined;
}): string {
  const fromPart = entry.from !== undefined ? ` (from ${safeCodeSpan(entry.from)})` : '';
  return `- ${safeCodeSpan(entry.change)} ${safeCodeSpan(entry.path)}${fromPart}`;
}

/**
 * Renders one file as
 * ``- `change` `path` (from `old`): +ins/-del (binary: bool, excluded: bool, truncated: bool, unmerged: bool)``,
 * the excluded, truncated, and unmerged flags only when present.
 */
function renderFileStatLine(file: DiffFileStat): string {
  const flags = [`binary: ${file.binary}`];
  if (file.excluded !== undefined) flags.push(`excluded: ${file.excluded}`);
  if (file.truncated !== undefined) flags.push(`truncated: ${file.truncated}`);
  if (file.unmerged !== undefined) flags.push(`unmerged: ${file.unmerged}`);
  return `${renderChangeEntry(file)}: +${file.insertions}/-${file.deletions} (${flags.join(', ')})`;
}

/** Renders a `**Files (N):**` list of file-stat lines. Empty when there are no files. */
export function renderFileStatList(files: readonly DiffFileStat[] | undefined): string[] {
  return renderListSection('Files', (files ?? []).map(renderFileStatLine));
}
