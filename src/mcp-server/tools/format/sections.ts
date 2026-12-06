/**
 * @fileoverview Section labels for `content[]` rendering: the one
 * `**Label (N):**` bullet-list layout every tool uses for its lists.
 * @module mcp-server/tools/format/sections
 */

/**
 * Renders a `**Label (N):**` line followed by the pre-rendered bullet lines.
 * An empty list renders nothing under `'omit'` and `**Label:** none` under
 * `'none'`, for tools whose output always names the list.
 */
export function renderListSection(
  label: string,
  items: readonly string[],
  empty: 'omit' | 'none' = 'omit',
): string[] {
  if (items.length === 0) return empty === 'none' ? [`**${label}:** none`] : [];
  return [`**${label} (${items.length}):**`, ...items];
}

/**
 * Prefixes a non-empty block with a blank line, for tools that separate their
 * sections with blank lines. Empty blocks stay empty.
 */
export function spaced(block: readonly string[]): string[] {
  return block.length > 0 ? ['', ...block] : [];
}
