/**
 * @fileoverview Real-git tests for working-directory resolution (4-step chain
 * across stdio, stateful HTTP, sessionless HTTP, client roots, and launch
 * directory) and `GIT_BASE_DIR` realpath containment.
 * @module tests/services/working-directory-and-containment.test
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, expectInputRequired } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getLaunchCwd, initServerConfig, resetServerConfig } from '@/config/server-config.js';
import { initGitRunner, resetGitRunner } from '@/services/git/git-runner.js';
import {
  assertLocalUrlInsideBaseDir,
  assertPathInsideBaseDir,
  assertRepoFilePathsInsideBaseDir,
  getSessionWorkingDir,
  initWorkingDirectory,
  normalizeRepositoryRoot,
  resetWorkingDirectory,
  resolveRepository,
  setSessionWorkingDir,
  tryResolveRepository,
} from '@/services/git/working-directory.js';
import {
  createTempDir,
  createTempGitRepo,
  runGitSync,
  type TempGitRepo,
} from '../helpers/git-test-repo.js';

describe('WorkingDirectory resolution and GIT_BASE_DIR containment', () => {
  const cleanups: Array<() => Promise<void>> = [];

  beforeEach(async () => {
    resetServerConfig();
    resetWorkingDirectory();
    resetGitRunner();
    initServerConfig({});
    await initGitRunner();
  });

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
    resetWorkingDirectory();
    resetGitRunner();
    resetServerConfig();
    vi.unstubAllEnvs();
  });

  async function makeRepo(options?: Parameters<typeof createTempGitRepo>[0]): Promise<TempGitRepo> {
    const repo = await createTempGitRepo(options);
    cleanups.push(repo.cleanup);
    return repo;
  }

  async function makeDir(prefix?: string): Promise<string> {
    const temp = await createTempDir(prefix);
    cleanups.push(temp.cleanup);
    return temp.dir;
  }

  describe('4-step working-directory resolution chain', () => {
    it('step 1 (argument): resolves absolute path and normalizes subdirectory to repo root', async () => {
      initWorkingDirectory({ mcpTransportType: 'stdio', mcpStatefulSessionStaleTimeoutMs: 60_000 });
      const repo = await makeRepo();
      const subDir = path.join(repo.dir, 'packages', 'core');
      await fs.mkdir(subDir, { recursive: true });

      const ctx = createMockContext();
      const resolved = await resolveRepository(ctx, subDir);
      expect(resolved).toEqual({
        root: repo.dir,
        gitDir: path.join(repo.dir, '.git'),
        bare: false,
        source: 'argument',
      });
    });

    it('step 1 (argument): resolves relative path against active session and rejects without session', async () => {
      initWorkingDirectory({ mcpTransportType: 'http', mcpStatefulSessionStaleTimeoutMs: 60_000 });
      const parent = await makeDir('git-mcp-rel-');
      const repoA = await makeRepo({ parentDir: parent, prefix: 'repo-a-' });
      const repoB = await makeRepo({ parentDir: parent, prefix: 'repo-b-' });

      const ctxNoSession = createMockContext({ sessionId: 'sess-empty' });
      await expect(
        resolveRepository(ctxNoSession, `../${path.basename(repoB.dir)}`),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'no_working_directory' },
      });

      await setSessionWorkingDir(ctxNoSession, repoA.dir);
      const resolved = await resolveRepository(ctxNoSession, `../${path.basename(repoB.dir)}`);
      expect(resolved.root).toBe(repoB.dir);
      expect(resolved.source).toBe('argument');
    });

    it('step 1 (argument): keeps leading and trailing spaces instead of resolving a different directory', async () => {
      initWorkingDirectory({ mcpTransportType: 'stdio', mcpStatefulSessionStaleTimeoutMs: 60_000 });
      const repo = await makeRepo();
      const trailingSpaceDir = `${repo.dir} `;
      await fs.mkdir(trailingSpaceDir);
      cleanups.push(() => fs.rm(trailingSpaceDir, { recursive: true, force: true }));
      runGitSync(trailingSpaceDir, ['init', '-b', 'main']);
      for (const name of [' inner', 'inner']) {
        await fs.mkdir(path.join(repo.dir, name));
        runGitSync(path.join(repo.dir, name), ['init', '-b', 'main']);
      }

      const ctx = createMockContext();
      expect((await resolveRepository(ctx, trailingSpaceDir)).root).toBe(trailingSpaceDir);

      await setSessionWorkingDir(ctx, repo.dir);
      expect((await resolveRepository(ctx, ' inner')).root).toBe(path.join(repo.dir, ' inner'));
    });

    it('step 2 (session): stdio uses process memory, stateful HTTP uses ctx.state, sessionless HTTP throws session_unavailable', async () => {
      const repoA = await makeRepo();
      const repoB = await makeRepo();

      // stdio: process memory works without sessionId and does not touch ctx.state.
      initWorkingDirectory({ mcpTransportType: 'stdio', mcpStatefulSessionStaleTimeoutMs: 60_000 });
      const stdioCtx1 = createMockContext();
      const stdioCtx2 = createMockContext();
      expect(await setSessionWorkingDir(stdioCtx1, repoA.dir)).toBeNull();
      expect(await getSessionWorkingDir(stdioCtx2)).toBe(repoA.dir);
      const stdioResolved = await resolveRepository(stdioCtx2);
      expect(stdioResolved.root).toBe(repoA.dir);
      expect(stdioResolved.source).toBe('session');

      // Stateful HTTP: stored per sessionId in ctx.state.
      resetWorkingDirectory();
      initWorkingDirectory({ mcpTransportType: 'http', mcpStatefulSessionStaleTimeoutMs: 60_000 });
      const httpCtx = createMockContext({ sessionId: 'session-1' });
      expect(await setSessionWorkingDir(httpCtx, repoB.dir)).toBeNull();
      expect(await httpCtx.state.get('workingDir/session-1')).toBe(repoB.dir);
      const httpResolved = await resolveRepository(httpCtx);
      expect(httpResolved.root).toBe(repoB.dir);
      expect(httpResolved.source).toBe('session');

      // Sessionless HTTP: setting throws session_unavailable; reading returns null.
      const statelessCtx = createMockContext();
      await expect(setSessionWorkingDir(statelessCtx, repoA.dir)).rejects.toMatchObject({
        code: JsonRpcErrorCode.InvalidRequest,
        data: { reason: 'session_unavailable' },
      });
      expect(await getSessionWorkingDir(statelessCtx)).toBeNull();
    });

    it('step 3 (client-root): requests roots when capability is present and skips requestInput when absent', async () => {
      initWorkingDirectory({ mcpTransportType: 'http', mcpStatefulSessionStaleTimeoutMs: 60_000 });

      // Capability present, no roots supplied yet -> triggers InputRequiredSignal.
      const ctxWithCap = createMockContext({ clientCapabilities: { roots: {} } });
      const asked = await expectInputRequired(() => resolveRepository(ctxWithCap));
      expect(asked.inputRequests?.roots?.method).toBe('roots/list');

      // Capability absent -> does NOT call requestInput; fails with no_working_directory on HTTP.
      const ctxNoCap = createMockContext();
      await expect(resolveRepository(ctxNoCap)).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'no_working_directory' },
      });
    });

    it('step 3 (client-root): handles 0 repo roots (fallthrough), 1 repo root (resolves), and 2 repo roots (ambiguous)', async () => {
      initWorkingDirectory({ mcpTransportType: 'http', mcpStatefulSessionStaleTimeoutMs: 60_000 });
      const nonRepo = await makeDir('git-mcp-nonrepo-');
      const repo1 = await makeRepo();
      const repo2 = await makeRepo();

      // 0 repo roots -> falls through past step 3 (on HTTP, ends in no_working_directory).
      const ctxZero = createMockContext({
        clientCapabilities: { roots: {} },
        inputResponses: {
          roots: { roots: [{ uri: pathToFileURL(nonRepo).href, name: 'plain' }] },
        },
      });
      await expect(resolveRepository(ctxZero)).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'no_working_directory' },
      });

      // 1 repo root (plus a non-repo root) -> resolves with source: 'client-root'.
      const ctxOne = createMockContext({
        clientCapabilities: { roots: {} },
        inputResponses: {
          roots: {
            roots: [
              { uri: pathToFileURL(nonRepo).href, name: 'plain' },
              { uri: pathToFileURL(repo1.dir).href, name: 'repo1' },
            ],
          },
        },
      });
      const resolvedOne = await resolveRepository(ctxOne);
      expect(resolvedOne.root).toBe(repo1.dir);
      expect(resolvedOne.source).toBe('client-root');

      // 2 distinct repo roots -> throws ambiguous_working_directory with data.roots.
      const ctxTwo = createMockContext({
        clientCapabilities: { roots: {} },
        inputResponses: {
          roots: {
            roots: [
              { uri: pathToFileURL(repo1.dir).href, name: 'repo1' },
              { uri: pathToFileURL(repo2.dir).href, name: 'repo2' },
            ],
          },
        },
      });
      try {
        await resolveRepository(ctxTwo);
        throw new Error('Expected ambiguous_working_directory error.');
      } catch (error) {
        expect(error).toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'ambiguous_working_directory' },
        });
        const roots = (error as { data?: { roots?: string[] } }).data?.roots ?? [];
        expect(roots).toHaveLength(2);
        expect(roots).toContain(repo1.dir);
        expect(roots).toContain(repo2.dir);
      }
    });

    it('step 4 (launch-directory): resolves on stdio only when launch cwd is a repo, never on HTTP', async () => {
      // Test runner executes inside git-mcp-server, which is itself a git repository.
      const launchReal = await fs.realpath(getLaunchCwd());

      initWorkingDirectory({ mcpTransportType: 'stdio', mcpStatefulSessionStaleTimeoutMs: 60_000 });
      const stdioCtx = createMockContext();
      const resolvedStdio = await resolveRepository(stdioCtx);
      expect(resolvedStdio.source).toBe('launch-directory');
      expect(resolvedStdio.root).toBe(launchReal);

      // 0 client roots on stdio also falls through to launch-directory.
      const nonRepo = await makeDir('git-mcp-nonrepo-stdio-');
      const stdioZeroRootsCtx = createMockContext({
        clientCapabilities: { roots: {} },
        inputResponses: {
          roots: { roots: [{ uri: pathToFileURL(nonRepo).href }] },
        },
      });
      const fellThrough = await resolveRepository(stdioZeroRootsCtx);
      expect(fellThrough.source).toBe('launch-directory');
      expect(fellThrough.root).toBe(launchReal);

      // HTTP never falls back to launch-directory.
      initWorkingDirectory({ mcpTransportType: 'http', mcpStatefulSessionStaleTimeoutMs: 60_000 });
      const httpCtx = createMockContext();
      await expect(resolveRepository(httpCtx)).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'no_working_directory' },
      });
    });
  });

  describe('tryResolveRepository', () => {
    it('returns null when no repository resolves and propagates ambiguity and cancellation', async () => {
      initWorkingDirectory({ mcpTransportType: 'http', mcpStatefulSessionStaleTimeoutMs: 60_000 });
      const repo1 = await makeRepo();
      const repo2 = await makeRepo();

      expect(await tryResolveRepository(createMockContext())).toBeNull();
      expect(
        await tryResolveRepository(createMockContext(), path.join(repo1.dir, 'missing')),
      ).toBeNull();

      const twoRepoRoots = createMockContext({
        clientCapabilities: { roots: {} },
        inputResponses: {
          roots: {
            roots: [
              { uri: pathToFileURL(repo1.dir).href, name: 'repo1' },
              { uri: pathToFileURL(repo2.dir).href, name: 'repo2' },
            ],
          },
        },
      });
      await expect(tryResolveRepository(twoRepoRoots)).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'ambiguous_working_directory' },
      });

      const cancelled = new AbortController();
      cancelled.abort();
      await expect(
        tryResolveRepository(createMockContext({ signal: cancelled.signal }), repo1.dir),
      ).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    });
  });

  describe('GIT_BASE_DIR containment', () => {
    it('rejects a symlink inside GIT_BASE_DIR pointing outside GIT_BASE_DIR', async () => {
      const baseDir = await makeDir('git-mcp-base-');
      const outsideRepo = await makeRepo({ prefix: 'git-mcp-outside-' });

      const escapeLink = path.join(baseDir, 'escape-link');
      await fs.symlink(outsideRepo.dir, escapeLink);

      initServerConfig({ GIT_BASE_DIR: baseDir });
      const ctx = createMockContext();

      await expect(assertPathInsideBaseDir(escapeLink, ctx)).rejects.toMatchObject({
        code: JsonRpcErrorCode.Forbidden,
        data: { reason: 'outside_base_dir' },
      });
      await expect(normalizeRepositoryRoot(escapeLink, ctx)).rejects.toMatchObject({
        code: JsonRpcErrorCode.Forbidden,
        data: { reason: 'outside_base_dir' },
      });

      // Also catch symlinks inside a contained repo pointing outside GIT_BASE_DIR.
      const insideRepo = await makeRepo({ parentDir: baseDir, prefix: 'inside-repo-' });
      const fileEscapeLink = path.join(insideRepo.dir, 'sneaky.txt');
      await fs.symlink(path.join(outsideRepo.dir, 'README.md'), fileEscapeLink);
      await expect(
        assertRepoFilePathsInsideBaseDir(insideRepo.dir, ['sneaky.txt'], ctx),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.Forbidden,
        data: { reason: 'outside_base_dir' },
      });
    });

    it('rejects a not-yet-existing destination under an outside-pointing symlink', async () => {
      const baseDir = await makeDir('git-mcp-base-future-');
      const outsideDir = await makeDir('git-mcp-outside-future-');

      const escapeLink = path.join(baseDir, 'out');
      await fs.symlink(outsideDir, escapeLink);

      initServerConfig({ GIT_BASE_DIR: baseDir });
      const ctx = createMockContext();

      const futureCloneDest = path.join(escapeLink, 'brand-new-repo', 'nested');
      await expect(assertPathInsideBaseDir(futureCloneDest, ctx)).rejects.toMatchObject({
        code: JsonRpcErrorCode.Forbidden,
        data: { reason: 'outside_base_dir' },
      });

      // A not-yet-existing destination truly inside baseDir is allowed.
      const safeFutureDest = path.join(baseDir, 'new-clone', 'nested');
      const resolved = await assertPathInsideBaseDir(safeFutureDest, ctx);
      expect(resolved).toBe(path.join(baseDir, 'new-clone', 'nested'));
    });

    it('accepts a repository whose name begins with two dots and rejects a ".." escape', async () => {
      const baseDir = await makeDir('git-mcp-base-dots-');
      const dottedRepo = await makeRepo({ parentDir: baseDir, prefix: '..cache-' });

      initServerConfig({ GIT_BASE_DIR: baseDir });
      const ctx = createMockContext();

      expect((await resolveRepository(ctx, dottedRepo.dir)).root).toBe(dottedRepo.dir);
      await expect(
        assertPathInsideBaseDir(path.join(baseDir, '..', 'sibling'), ctx),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.Forbidden,
        data: { reason: 'outside_base_dir' },
      });
    });

    it('resolves a relative GIT_BASE_DIR once against launch cwd', async () => {
      const expected = await fs.realpath(path.resolve(getLaunchCwd(), 'src'));
      const cfg = initServerConfig({ GIT_BASE_DIR: './src' });
      expect(cfg.baseDir).toBe(expected);

      // Paths inside launch-cwd/src pass; sibling paths fail.
      const inside = await assertPathInsideBaseDir(path.join(expected, 'index.ts'));
      expect(inside).toBe(path.join(expected, 'index.ts'));
      await expect(assertPathInsideBaseDir(os.tmpdir())).rejects.toMatchObject({
        code: JsonRpcErrorCode.Forbidden,
        data: { reason: 'outside_base_dir' },
      });
    });

    it('rejects local file:// URLs and filesystem paths outside GIT_BASE_DIR via assertLocalUrlInsideBaseDir', async () => {
      const baseDir = await makeDir('git-mcp-base-url-');
      const insideRepo = await makeRepo({ parentDir: baseDir, prefix: 'inside-url-' });
      const outsideRepo = await makeRepo({ prefix: 'outside-url-' });

      initServerConfig({ GIT_BASE_DIR: baseDir });

      // Local outside paths and file:// URLs must be rejected.
      await expect(
        assertLocalUrlInsideBaseDir(pathToFileURL(outsideRepo.dir).href),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.Forbidden,
        data: { reason: 'outside_base_dir' },
      });
      await expect(assertLocalUrlInsideBaseDir(outsideRepo.dir)).rejects.toMatchObject({
        code: JsonRpcErrorCode.Forbidden,
        data: { reason: 'outside_base_dir' },
      });

      // A file:// URL naming another host has no local path to check.
      await expect(
        assertLocalUrlInsideBaseDir(`file://otherhost${insideRepo.dir}`),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'invalid_url' },
      });

      // Local inside paths/file:// URLs and network URLs pass.
      await expect(
        assertLocalUrlInsideBaseDir(pathToFileURL(insideRepo.dir).href),
      ).resolves.toBeUndefined();
      await expect(assertLocalUrlInsideBaseDir(insideRepo.dir)).resolves.toBeUndefined();
      await expect(
        assertLocalUrlInsideBaseDir('https://github.com/cyanheads/git-mcp-server.git'),
      ).resolves.toBeUndefined();
      await expect(
        assertLocalUrlInsideBaseDir('git@github.com:cyanheads/git-mcp-server.git'),
      ).resolves.toBeUndefined();
    });

    it('rejects a subdirectory inside GIT_BASE_DIR whose parent .git root lives outside GIT_BASE_DIR', async () => {
      // Create a parent repo outside GIT_BASE_DIR, then confine GIT_BASE_DIR to a child subdir.
      const parentRepo = await makeRepo({ prefix: 'git-mcp-parent-' });
      const containedSubdir = path.join(parentRepo.dir, 'allowed-subdir');
      await fs.mkdir(containedSubdir, { recursive: true });

      initServerConfig({ GIT_BASE_DIR: containedSubdir });
      const ctx = createMockContext();

      // Even though `containedSubdir` itself lies inside GIT_BASE_DIR, its normalized
      // git repository root (`parentRepo.dir`) escapes GIT_BASE_DIR and must be rejected.
      await expect(normalizeRepositoryRoot(containedSubdir, ctx)).rejects.toMatchObject({
        code: JsonRpcErrorCode.Forbidden,
        data: { reason: 'outside_base_dir' },
      });
    });
  });
});
