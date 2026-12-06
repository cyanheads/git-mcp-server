/**
 * @fileoverview Barrel export collecting all 30 MCP tool definitions for
 * `git-mcp-server` with `GIT_READ_ONLY` gating (`disabledTool()`).
 * @module mcp-server/tools/definitions
 */

import { type AnyToolDefinition, disabledTool } from '@cyanheads/mcp-ts-core';
import { isReadOnlyMode } from '@/config/server-config.js';
import { gitAddTool } from './git-add.tool.js';
import { gitBlameTool } from './git-blame.tool.js';
import { gitBranchTool } from './git-branch.tool.js';
import { gitChangelogAnalyzeTool } from './git-changelog-analyze.tool.js';
import { gitCherryPickTool } from './git-cherry-pick.tool.js';
import { gitCleanTool } from './git-clean.tool.js';
import { gitCloneTool } from './git-clone.tool.js';
import { gitCommitTool } from './git-commit.tool.js';
import { gitDiffTool } from './git-diff.tool.js';
import { gitFetchTool } from './git-fetch.tool.js';
import { gitInitTool } from './git-init.tool.js';
import { gitListRefsTool } from './git-list-refs.tool.js';
import { gitLogTool } from './git-log.tool.js';
import { gitMergeTool } from './git-merge.tool.js';
import { gitPullTool } from './git-pull.tool.js';
import { gitPushTool } from './git-push.tool.js';
import { gitRebaseTool } from './git-rebase.tool.js';
import { createGitReflogTool } from './git-reflog.tool.js';
import { gitRemoteTool } from './git-remote.tool.js';
import { gitResetTool } from './git-reset.tool.js';
import { gitRestoreTool } from './git-restore.tool.js';
import { gitRevertTool } from './git-revert.tool.js';
import { gitSetWorkingDirTool } from './git-set-working-dir.tool.js';
import { gitShowTool } from './git-show.tool.js';
import { gitStashTool } from './git-stash.tool.js';
import { gitStatusTool } from './git-status.tool.js';
import { gitSwitchTool } from './git-switch.tool.js';
import { gitTagTool } from './git-tag.tool.js';
import { gitWorktreeTool } from './git-worktree.tool.js';
import { createGitWrapupInstructionsTool } from './git-wrapup-instructions.tool.js';

const READ_ONLY_DISABLED_META = {
  reason: 'GIT_READ_ONLY is set.',
  hint: 'Unset GIT_READ_ONLY or set GIT_READ_ONLY=false to enable write operations.',
} as const;

/** Write-annotated tools disabled when `GIT_READ_ONLY=true`. */
const WRITE_TOOLS: readonly AnyToolDefinition[] = [
  gitAddTool,
  gitCommitTool,
  gitRestoreTool,
  gitResetTool,
  gitStashTool,
  gitCleanTool,
  gitSwitchTool,
  gitBranchTool,
  gitTagTool,
  gitMergeTool,
  gitRebaseTool,
  gitCherryPickTool,
  gitRevertTool,
  gitRemoteTool,
  gitFetchTool,
  gitPullTool,
  gitPushTool,
  gitCloneTool,
  gitInitTool,
  gitWorktreeTool,
];

/**
 * Builds the 30 tool definitions for the given read-only posture.
 * When `readOnly` is true, 9 read tools remain active while `git_wrapup_instructions`
 * and all 20 write tools are wrapped in `disabledTool()`.
 */
export function getToolDefinitions(readOnly = isReadOnlyMode()): AnyToolDefinition[] {
  const readTools: AnyToolDefinition[] = [
    gitSetWorkingDirTool,
    gitStatusTool,
    createGitWrapupInstructionsTool(readOnly),
    gitDiffTool,
    gitLogTool,
    gitShowTool,
    gitBlameTool,
    createGitReflogTool(readOnly),
    gitListRefsTool,
    gitChangelogAnalyzeTool,
  ];

  const writeTools: AnyToolDefinition[] = readOnly
    ? WRITE_TOOLS.map((def) => disabledTool(def, READ_ONLY_DISABLED_META))
    : [...WRITE_TOOLS];

  return [...readTools, ...writeTools];
}

/** All 30 tool definitions for the current environment. */
export const allToolDefinitions: AnyToolDefinition[] = getToolDefinitions();

/** Canonical list of all 30 registered tool names. */
export const ALL_TOOL_NAMES: readonly string[] = allToolDefinitions.map((t) => t.name);
