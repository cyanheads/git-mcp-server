/**
 * @fileoverview Tests for `git://working-directory` resource covering unset
 * state (`root: null`), active session state after `git_set_working_dir`, and
 * an ambiguous client-root resolution.
 * @module tests/resources/working-directory.test
 */

import { pathToFileURL } from 'node:url';
import {
  createMockContext,
  createMockSession,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetServerConfig } from '@/config/server-config.js';
import { workingDirectoryResource } from '@/mcp-server/resources/definitions/working-directory.resource.js';
import { gitSetWorkingDirTool } from '@/mcp-server/tools/definitions/git-set-working-dir.tool.js';
import { initGitRunner } from '@/services/git/git-runner.js';
import { initWorkingDirectory, resetWorkingDirectory } from '@/services/git/working-directory.js';
import { createTempDir, createTempGitRepo, type TempGitRepo } from '../helpers/git-test-repo.js';

describe('workingDirectoryResource (git://working-directory)', () => {
  let repo: TempGitRepo;
  let emptyBase: { cleanup: () => Promise<void>; dir: string };

  beforeAll(async () => {
    await initGitRunner();
  });

  beforeEach(async () => {
    vi.stubEnv('GIT_SIGN_COMMITS', 'false');
    resetServerConfig();
    resetWorkingDirectory();
    emptyBase = await createTempDir('git-mcp-res-base-');
    repo = await createTempGitRepo({ parentDir: emptyBase.dir });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    resetServerConfig();
    resetWorkingDirectory();
    await emptyBase.cleanup();
  });

  it('returns { root: null } with guidance note when no repository is active (stdio bounded by GIT_BASE_DIR)', async () => {
    vi.stubEnv('GIT_BASE_DIR', emptyBase.dir);
    resetServerConfig();

    const ctx = createMockContext({ uri: new URL('git://working-directory') });
    const result = await workingDirectoryResource.handler({}, ctx);

    expect(workingDirectoryResource.output?.parse(result)).toEqual(result);
    expect(result).toEqual({
      root: null,
      note: expect.stringContaining('git_set_working_dir'),
    });
  });

  it('returns { root, source: "session" } after git_set_working_dir sets the session repo', async () => {
    vi.stubEnv('GIT_BASE_DIR', emptyBase.dir);
    resetServerConfig();

    const setRes = await runToolContract(gitSetWorkingDirTool, { path: repo.dir });
    expect(setRes.isError).not.toBe(true);

    const ctx = createMockContext({ uri: new URL('git://working-directory') });
    const result = await workingDirectoryResource.handler({}, ctx);

    expect(workingDirectoryResource.output?.parse(result)).toEqual(result);
    expect(result).toEqual({
      root: repo.dir,
      source: 'session',
    });

    // Clearing the working directory returns root: null again.
    const clearRes = await runToolContract(gitSetWorkingDirTool, { path: null });
    expect(clearRes.isError).not.toBe(true);

    const afterClear = await workingDirectoryResource.handler({}, ctx);
    expect(afterClear.root).toBeNull();
    expect(afterClear.note).toBeTruthy();
  });

  it('tracks HTTP session-scoped working directory independently per session', async () => {
    initWorkingDirectory({
      mcpTransportType: 'http',
      mcpStatefulSessionStaleTimeoutMs: 60_000,
    });

    const session = createMockSession({
      sessionId: 'http-session-1',
      uri: new URL('git://working-directory'),
    });

    const initial = await workingDirectoryResource.handler({}, session.ctx);
    expect(initial.root).toBeNull();
    expect(initial.note).toContain('git_set_working_dir');

    // Call git_set_working_dir directly with the same session context so ctx.state persists.
    const setResult = await gitSetWorkingDirTool.handler(
      gitSetWorkingDirTool.input.parse({ path: repo.dir }),
      session.ctx as Parameters<typeof gitSetWorkingDirTool.handler>[1],
    );
    expect(setResult.root).toBe(repo.dir);

    const afterSet = await workingDirectoryResource.handler({}, session.ctx);
    expect(afterSet).toEqual({
      root: repo.dir,
      source: 'session',
    });
  });

  it('fails with ambiguous_working_directory rather than reporting no repository', async () => {
    initWorkingDirectory({
      mcpTransportType: 'http',
      mcpStatefulSessionStaleTimeoutMs: 60_000,
    });
    const other = await createTempGitRepo({ parentDir: emptyBase.dir });

    const ctx = createMockContext({
      uri: new URL('git://working-directory'),
      clientCapabilities: { roots: {} },
      inputResponses: {
        roots: {
          roots: [{ uri: pathToFileURL(repo.dir).href }, { uri: pathToFileURL(other.dir).href }],
        },
      },
    });
    await expect(workingDirectoryResource.handler({}, ctx)).rejects.toMatchObject({
      data: { reason: 'ambiguous_working_directory' },
    });
  });

  it('omits git_set_working_dir guidance on sessionless HTTP connections', async () => {
    initWorkingDirectory({
      mcpTransportType: 'http',
      mcpStatefulSessionStaleTimeoutMs: 60_000,
    });

    const ctx = createMockContext({ uri: new URL('git://working-directory') });
    const result = await workingDirectoryResource.handler({}, ctx);

    expect(result.root).toBeNull();
    expect(result.note).toContain('no session');
    expect(result.note).not.toContain('git_set_working_dir');
  });
});
