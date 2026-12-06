/**
 * @fileoverview `content[]` renderer for `nextToolSuggestions`, shared by every
 * tool that pre-fills follow-up calls.
 * @module mcp-server/tools/format/next-tool-suggestions
 */

import type { nextToolSuggestionSchema, z } from '@cyanheads/mcp-ts-core';
import { inlineSafe, safeCodeSpan } from './markdown-safety.js';
import { renderListSection } from './sections.js';

/**
 * Renders suggestions as a `**Next steps (N):**` list of
 * ``- `toolName` `{args JSON}` — reason`` entries. Empty when there are none.
 */
export function renderNextToolSuggestions(
  suggestions: readonly z.infer<typeof nextToolSuggestionSchema>[],
): string[] {
  return renderListSection(
    'Next steps',
    suggestions.map(
      (s) =>
        `- ${safeCodeSpan(s.toolName)} ${safeCodeSpan(JSON.stringify(s.args))} — ${inlineSafe(s.reason)}`,
    ),
  );
}
