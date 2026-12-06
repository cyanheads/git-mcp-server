/**
 * @fileoverview Barrel export collecting all MCP resource definitions for
 * `git-mcp-server`.
 * @module mcp-server/resources/definitions
 */

import type { AnyResourceDefinition } from '@cyanheads/mcp-ts-core';
import { workingDirectoryResource } from './working-directory.resource.js';

/** All resource definitions registered with `createApp()`. */
export const allResourceDefinitions: AnyResourceDefinition[] = [workingDirectoryResource];
