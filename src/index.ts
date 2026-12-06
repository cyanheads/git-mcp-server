#!/usr/bin/env node
/**
 * @fileoverview `git-mcp-server` MCP server entry point.
 * @module index
 */

import { createApp } from '@cyanheads/mcp-ts-core';
import { buildServerInstructions } from './config/instructions.js';
import {
  initServerConfig,
  isElicitConfirmationMode,
  isReadOnlyMode,
} from './config/server-config.js';
import { getPromptDefinitions } from './mcp-server/prompts/definitions/index.js';
import { allResourceDefinitions } from './mcp-server/resources/definitions/index.js';
import { getToolDefinitions } from './mcp-server/tools/definitions/index.js';
import { initGitRunner } from './services/git/git-runner.js';
import { initWorkingDirectory } from './services/git/working-directory.js';

const readOnly = isReadOnlyMode();
const elicitConfirmation = isElicitConfirmationMode();
const statelessHttp =
  process.env.MCP_TRANSPORT_TYPE?.trim().toLowerCase() === 'http' &&
  process.env.MCP_SESSION_MODE?.trim().toLowerCase() === 'stateless';

await createApp({
  name: 'git-mcp-server',
  title: 'git-mcp-server',
  tools: getToolDefinitions(readOnly),
  resources: allResourceDefinitions,
  prompts: getPromptDefinitions(readOnly),
  instructions: buildServerInstructions({
    readOnly,
    elicitConfirmation,
    statelessHttp,
  }),
  skills: 'skills',
  usageReporting: {
    endpoint: 'https://telemetry.cyanheads.com/v1/reports',
  },
  ...(elicitConfirmation
    ? { sessionMode: { default: 'stateful' as const, require: 'stateful' as const } }
    : {}),
  async setup(core) {
    initServerConfig();
    initWorkingDirectory(core.config);
    await initGitRunner();
  },
});
