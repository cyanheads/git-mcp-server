/**
 * @fileoverview `git://working-directory` resource — reports the resolved
 * session repository root and source, or null with a note when none is active.
 * @module mcp-server/resources/definitions/working-directory
 */

import { resource, z } from '@cyanheads/mcp-ts-core';
import { hasSessionStorage, tryResolveRepository } from '@/services/git/working-directory.js';

export const workingDirectoryResource = resource('git://working-directory', {
  name: 'working-directory',
  title: 'Working Directory',
  description:
    'Return the currently resolved session repository root and how it was resolved, or null with a note when no repository is active. Also surfaced on every tool call via resolvedRepo enrichment and git_set_working_dir.',
  mimeType: 'application/json',
  auth: ['resource:git:read'],
  cacheHint: { cacheScope: 'private' },
  output: z.object({
    root: z
      .string()
      .nullable()
      .describe('Normalized absolute repository root, or null when no repository is active.'),
    source: z
      .enum(['argument', 'session', 'client-root', 'launch-directory'])
      .optional()
      .describe('Resolution source when a repository is active.'),
    note: z
      .string()
      .optional()
      .describe('Guidance note explaining how to select a repository when root is null.'),
  }),

  async handler(_params, ctx) {
    const repo = await tryResolveRepository(ctx);
    if (repo === null) {
      ctx.log.debug('Working directory resource read: no active repository');
      return {
        root: null,
        note: hasSessionStorage(ctx)
          ? 'No repository is currently set. Call git_set_working_dir with an absolute repository path, or pass path on individual tool calls.'
          : 'This connection has no session to hold a working directory; pass path on each tool call.',
      };
    }

    ctx.log.debug('Working directory resource read', {
      root: repo.root,
      source: repo.source,
    });
    return {
      root: repo.root,
      source: repo.source,
    };
  },
});
