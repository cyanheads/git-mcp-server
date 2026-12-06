/**
 * @fileoverview Barrel export for MCP prompt definitions with read-only mode
 * gating (`git_wrapup` is excluded when `GIT_READ_ONLY=true`).
 * @module mcp-server/prompts/definitions
 */

import type { AnyPromptDefinition } from '@cyanheads/mcp-ts-core';
import { isReadOnlyMode } from '@/config/server-config.js';
import { gitWrapupPrompt } from './git-wrapup.prompt.js';

/** Returns the prompt definitions active for the given read-only posture. */
export function getPromptDefinitions(readOnly = isReadOnlyMode()): AnyPromptDefinition[] {
  return readOnly ? [] : [gitWrapupPrompt];
}

/** Prompt definitions registered with `createApp()` under the current environment. */
export const allPromptDefinitions: AnyPromptDefinition[] = getPromptDefinitions();
