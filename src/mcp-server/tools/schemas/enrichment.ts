/**
 * @fileoverview Shared enrichment schema and `enrichmentTrailer` renderers for
 * `git-mcp-server` tool definitions: the resolved-repository echo carried on
 * every repository-scoped tool, and a notice trailer that escapes untrusted
 * text in `content[]` while `structuredContent` keeps it raw.
 * @module mcp-server/tools/schemas/enrichment
 */

import { z } from '@cyanheads/mcp-ts-core';
import { blockquoteLines, safeCodeSpan } from '../format/markdown-safety.js';

/** Enrichment schema echoing the resolved repository root and resolution source. */
export const ResolvedRepoEnrichmentSchema = z
  .object({
    root: z
      .string()
      .describe('Normalized absolute path of the repository root used for this call.'),
    source: z
      .enum(['argument', 'session', 'client-root', 'launch-directory'])
      .describe('How the repository root was resolved.'),
  })
  .describe('Repository resolved and used for this operation.');

/** Trailer renderer config matching `enrichmentTrailer` for `resolvedRepo`. */
export const resolvedRepoEnrichmentTrailer = {
  render(value: z.infer<typeof ResolvedRepoEnrichmentSchema>): string {
    return `**Repository:** ${safeCodeSpan(value.root)} (${value.source})`;
  },
};

/**
 * Trailer renderer config for `notice` enrichment that escapes untrusted text
 * at render time while keeping `structuredContent.notice` raw.
 */
export const safeNoticeEnrichmentTrailer = {
  render(value: string): string {
    return blockquoteLines(value);
  },
};
