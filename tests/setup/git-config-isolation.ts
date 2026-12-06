/**
 * @fileoverview Vitest setup for every project: git processes spawned by tests
 * and the server under test never read the host's global or system config.
 * @module tests/setup/git-config-isolation
 */

import os from 'node:os';

process.env.GIT_CONFIG_GLOBAL = os.devNull;
process.env.GIT_CONFIG_NOSYSTEM = '1';
