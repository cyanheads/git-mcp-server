/**
 * @fileoverview Next-tool suggestion shape and the pre-filled conflict and
 * sequencer-continuation suggestions returned by `git_status`, `git_merge`,
 * `git_rebase`, `git_cherry_pick`, `git_revert`, `git_stash`, and `git_pull`.
 * @module services/git/operations/next-tool-suggestions
 */

import type { nextToolSuggestionSchema, z } from '@cyanheads/mcp-ts-core';
import { getServerConfig } from '@/config/server-config.js';
import type { ConflictEntry, InProgressOperationKind } from '../types.js';

/** Canonical next-tool suggestion shape from `@cyanheads/mcp-ts-core`. */
export type NextToolSuggestion = z.infer<typeof nextToolSuggestionSchema>;

/**
 * Writes a repository-relative path as a suggested call's `paths` entry that
 * names the literal file: `safePathSchema` rejects a leading `-`, and git reads
 * a leading `:` as pathspec magic, so `-name` and `:name` become `./-name` and
 * `./:name`.
 */
export function toSuggestedPath(filePath: string): string {
  return filePath.startsWith('-') || filePath.startsWith(':') ? `./${filePath}` : filePath;
}

/** Maps an active sequencer kind to its owning tool name. */
function sequencerOwnerTool(kind: InProgressOperationKind): string {
  switch (kind) {
    case 'merge':
      return 'git_merge';
    case 'rebase':
      return 'git_rebase';
    case 'cherry-pick':
      return 'git_cherry_pick';
    case 'revert':
      return 'git_revert';
  }
}

/**
 * Builds pre-filled `nextToolSuggestions` for conflicts or an active sequencer
 * operation. Returns an empty array in `GIT_READ_ONLY` mode so no suggestion
 * ever names a disabled write tool.
 */
export function buildSequencerSuggestions(
  owner: InProgressOperationKind | 'stash',
  conflicts: readonly ConflictEntry[],
  repoPath?: string,
): NextToolSuggestion[] {
  if (getServerConfig().readOnly) {
    return [];
  }

  const pathArg = repoPath !== undefined ? { path: repoPath } : {};
  const conflictedPaths = conflicts.map((c) => toSuggestedPath(c.path));
  const suggestions: NextToolSuggestion[] = [];

  if (conflictedPaths.length > 0) {
    suggestions.push({
      toolName: 'git_diff',
      reason: 'Inspect conflict markers in the conflicted files.',
      args: { ...pathArg, paths: conflictedPaths },
    });
    suggestions.push({
      toolName: 'git_add',
      reason: 'Stage the conflicted files once markers are resolved.',
      args: { ...pathArg, paths: conflictedPaths },
    });
  }

  if (owner === 'stash') {
    suggestions.push({
      toolName: 'git_reset',
      reason:
        'Back out the conflicted stash application (the stash entry remains kept in the stash list).',
      args: { ...pathArg, mode: 'merge' },
    });
    return suggestions;
  }

  const ownerTool = sequencerOwnerTool(owner);
  suggestions.push({
    toolName: ownerTool,
    reason: `Continue the in-progress ${owner} after staging conflict resolutions.`,
    args: { ...pathArg, mode: 'continue' },
  });
  suggestions.push({
    toolName: ownerTool,
    reason: `Abort the in-progress ${owner} and restore pre-operation state.`,
    args: { ...pathArg, mode: 'abort' },
  });

  return suggestions;
}
