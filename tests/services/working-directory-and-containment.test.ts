/**
 * @fileoverview Real-git tests for working-directory resolution (4-step chain
 * across stdio, stateful HTTP, sessionless HTTP, client roots, and launch
 * directory) and `GIT_BASE_DIR` realpath containment, including the local
 * clone sources and remote URLs git opens.
 * @module tests/services/working-directory-and-containment.test
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { AnyToolDefinition, Context } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  createMockContext,
  expectInputRequired,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getLaunchCwd, initServerConfig, resetServerConfig } from '@/config/server-config.js';
import { gitFetchTool } from '@/mcp-server/tools/definitions/git-fetch.tool.js';
import { gitRemoteTool } from '@/mcp-server/tools/definitions/git-remote.tool.js';
import { gitWorktreeTool } from '@/mcp-server/tools/definitions/git-worktree.tool.js';
import { initGitRunner, resetGitRunner } from '@/services/git/git-runner.js';
import { cloneRepository } from '@/services/git/operations/remote/clone-repository.js';
import { fetchRemote } from '@/services/git/operations/remote/fetch-remote.js';
import { initRepository } from '@/services/git/operations/remote/init-repository.js';
import { manageRemote } from '@/services/git/operations/remote/manage-remote.js';
import { pullRemote } from '@/services/git/operations/remote/pull-remote.js';
import { pushRemote } from '@/services/git/operations/remote/push-remote.js';
import {
  assertLocalUrlInsideBaseDir,
  assertPathInsideBaseDir,
  assertRepoFilePathsInsideBaseDir,
  clientRootPath,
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

  it('step 3 (client-root): skips a root URI with no path or with a raw ? or #', async () => {
    initWorkingDirectory({ mcpTransportType: 'http', mcpStatefulSessionStaleTimeoutMs: 60_000 });
    const repo = await makeRepo();
    const { href } = pathToFileURL(repo.dir);
    const withRoot = (uri: string) =>
      createMockContext({
        clientCapabilities: { roots: {} },
        inputResponses: { roots: { roots: [{ uri }] } },
      });

    expect((await resolveRepository(withRoot(href))).root).toBe(repo.dir);
    for (const uri of ['file://', 'file://localhost', `${href}?x`, `${href}#x`, `${href}/#x`]) {
      await expect(resolveRepository(withRoot(uri))).rejects.toMatchObject({
        data: { reason: 'no_working_directory' },
      });
    }
  });

  it('step 3 (client-root): reads a Windows drive path straight after file://', () => {
    for (const [uri, expected] of [
      ['file://C:\\Users\\me\\proj', 'C:\\Users\\me\\proj'],
      ['file://c:\\Users\\me\\my%20proj', 'c:\\Users\\me\\my proj'],
      ['file://C:\\Users/me\\proj', 'C:\\Users\\me\\proj'],
      ['file://C:/Users/me/proj', 'C:\\Users\\me\\proj'],
      ['file:///C:/Users/me/proj', 'C:\\Users\\me\\proj'],
      // No folder is named, or a raw `?` or `#` would name another one.
      ['file://', undefined],
      ['file://\\', undefined],
      ['file://C:', undefined],
      ['file://localhost', undefined],
      ['file://C:\\Users\\me\\#proj', undefined],
      ['file://C:\\Users\\me\\proj?x', undefined],
      ['file://C:\\Users\\me\\%zz', undefined],
    ] as const) {
      expect(clientRootPath(uri, true), uri).toBe(expected);
    }
    // On a POSIX host a lone backslash still names no folder.
    expect(clientRootPath('file://\\', false)).toBeUndefined();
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
      expect(cfg.baseDir).toEqual({ kind: 'fixed', path: expected });

      // Paths inside launch-cwd/src pass; sibling paths fail.
      const ctx = createMockContext();
      const inside = await assertPathInsideBaseDir(path.join(expected, 'index.ts'), ctx);
      expect(inside).toBe(path.join(expected, 'index.ts'));
      await expect(assertPathInsideBaseDir(os.tmpdir(), ctx)).rejects.toMatchObject({
        code: JsonRpcErrorCode.Forbidden,
        data: { reason: 'outside_base_dir' },
      });
    });

    it('rejects local file:// URLs and filesystem paths outside GIT_BASE_DIR via assertLocalUrlInsideBaseDir', async () => {
      const baseDir = await makeDir('git-mcp-base-url-');
      const insideRepo = await makeRepo({ parentDir: baseDir, prefix: 'inside-url-' });
      const outsideRepo = await makeRepo({ prefix: 'outside-url-' });

      initServerConfig({ GIT_BASE_DIR: baseDir });
      const ctx = createMockContext();

      // Local outside paths and file:// URLs must be rejected.
      await expect(
        assertLocalUrlInsideBaseDir(pathToFileURL(outsideRepo.dir).href, ctx),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.Forbidden,
        data: { reason: 'outside_base_dir' },
      });
      await expect(assertLocalUrlInsideBaseDir(outsideRepo.dir, ctx)).rejects.toMatchObject({
        code: JsonRpcErrorCode.Forbidden,
        data: { reason: 'outside_base_dir' },
      });

      // A file:// URL naming another host has no local path to check.
      await expect(
        assertLocalUrlInsideBaseDir(`file://otherhost${insideRepo.dir}`, ctx),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'invalid_url' },
      });

      // Local inside paths/file:// URLs and network URLs pass.
      await expect(
        assertLocalUrlInsideBaseDir(pathToFileURL(insideRepo.dir).href, ctx),
      ).resolves.toBeUndefined();
      await expect(assertLocalUrlInsideBaseDir(insideRepo.dir, ctx)).resolves.toBeUndefined();
      await expect(
        assertLocalUrlInsideBaseDir('https://github.com/cyanheads/git-mcp-server.git', ctx),
      ).resolves.toBeUndefined();
      await expect(
        assertLocalUrlInsideBaseDir('git@github.com:cyanheads/git-mcp-server.git', ctx),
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

    describe('local clone sources and remote URLs are judged by the path git opens', () => {
      const forbidden = { code: JsonRpcErrorCode.Forbidden, data: { reason: 'outside_base_dir' } };
      const invalidUrl = {
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'invalid_url' },
      };

      /**
       * A GIT_BASE_DIR holding `link-out`, a symlink to a sibling outside directory
       * that holds `src.git` (cloned from `source`) and an empty `push-target.git`.
       */
      async function makeEscapeFixture() {
        const baseDir = await makeDir('git-mcp-base-urlgit-');
        const outsideDir = await makeDir('git-mcp-outside-urlgit-');
        const source = await makeRepo({ parentDir: outsideDir, prefix: 'src-' });
        runGitSync(outsideDir, ['clone', '--bare', source.dir, 'src.git']);
        runGitSync(outsideDir, ['init', '--bare', '-b', 'main', 'push-target.git']);
        await fs.symlink(outsideDir, path.join(baseDir, 'link-out'));
        initServerConfig({ GIT_BASE_DIR: baseDir });
        return { baseDir, outsideDir, outsideName: path.basename(outsideDir), source };
      }

      function clone(url: string, dest: string) {
        return cloneRepository({ url, path: dest, setWorkingDir: false }, createMockContext());
      }

      it('git_clone refuses a file:// URL whose # or ? git reads as part of the path', async () => {
        const { baseDir, outsideName } = await makeEscapeFixture();

        for (const [char, dest] of [
          ['#', 'stolen-hash'],
          ['?', 'stolen-query'],
        ] as const) {
          await fs.mkdir(path.join(baseDir, `evil${char}`));
          await expect(
            clone(`file://${baseDir}/evil${char}/../../${outsideName}/src.git`, dest),
          ).rejects.toMatchObject(invalidUrl);
          await expect(fs.stat(path.join(baseDir, dest))).rejects.toMatchObject({ code: 'ENOENT' });
        }
      });

      it('git_clone refuses a symlink followed by .. that leaves GIT_BASE_DIR, as a path and a file:// URL', async () => {
        const { baseDir, outsideDir, outsideName } = await makeEscapeFixture();
        const viaLink = `${baseDir}/link-out/../${outsideName}/src.git`;

        await expect(clone(viaLink, 'stolen-path')).rejects.toMatchObject(forbidden);
        await expect(clone(`file://${viaLink}`, 'stolen-url')).rejects.toMatchObject(forbidden);

        // Controls refused before this change stay refused.
        await expect(clone(path.join(outsideDir, 'src.git'), 'ctl-outside')).rejects.toMatchObject(
          forbidden,
        );
        await expect(
          clone(path.join(baseDir, 'link-out', 'src.git'), 'ctl-link'),
        ).rejects.toMatchObject(forbidden);
        expect((await fs.readdir(baseDir)).sort()).toEqual(['link-out']);
      });

      it('git_clone refuses a bracketed-host form, a repository-name suffix, and a gitfile that reach outside', async () => {
        const { baseDir, outsideDir, source } = await makeEscapeFixture();

        // git reads `@[...]` as a bracketed host and opens the path after it.
        await expect(
          clone(`file://${baseDir}/x@[y]${outsideDir}/src.git`, 'stolen-bracket'),
        ).rejects.toMatchObject(invalidUrl);

        // With `<path>` missing, git opens `<path>.git`.
        await fs.symlink(path.join(outsideDir, 'src.git'), path.join(baseDir, 'alias.git'));
        await expect(clone(`${baseDir}/alias`, 'stolen-suffix')).rejects.toMatchObject(forbidden);

        // A gitfile sends git to the repository it names.
        await fs.mkdir(path.join(baseDir, 'pointer'));
        await fs.writeFile(
          path.join(baseDir, 'pointer', '.git'),
          `gitdir: ${path.join(source.dir, '.git')}\n`,
        );
        await expect(clone(`${baseDir}/pointer`, 'stolen-gitfile')).rejects.toMatchObject(
          forbidden,
        );
        await expect(
          clone(`file://${baseDir}/pointer`, 'stolen-gitfile-url'),
        ).rejects.toMatchObject(forbidden);
      });

      describe('a clone URL that also names something in the directory git runs in', () => {
        const embedded = {
          code: JsonRpcErrorCode.Forbidden,
          data: { reason: 'embedded_repository' },
        };

        const originalCwd = process.cwd();

        /** Runs the clone from `cwd`, the way a server launched there does. */
        function launchedIn(cwd: string) {
          process.chdir(cwd);
        }

        afterEach(() => {
          process.chdir(originalCwd);
        });

        it('git_clone refuses one that leads outside GIT_BASE_DIR, in every form git opens', async () => {
          const { baseDir, outsideDir, outsideName, source } = await makeEscapeFixture();
          launchedIn(baseDir);
          runGitSync(source.dir, ['bundle', 'create', `${outsideDir}/pack.bundle`, 'HEAD', 'main']);
          for (const dir of ['repos:', 'git@host:', 'https:/host', 'file:/x']) {
            await fs.mkdir(path.join(baseDir, dir), { recursive: true });
          }
          await fs.symlink(source.dir, path.join(baseDir, 'link:repo'));
          await fs.writeFile(
            path.join(baseDir, 'gitfile:repo'),
            `gitdir: ${path.join(source.dir, '.git')}\n`,
          );
          await fs.symlink(`${outsideDir}/pack.bundle`, path.join(baseDir, 'packed:repo.bundle'));
          const before = (await fs.readdir(baseDir)).sort();

          for (const url of [
            `repos:/../../${outsideName}/src.git`,
            `repos:/../../${outsideName}/src`,
            `repos:/../../${outsideName}/pack.bundle`,
            `git@host:/../../${outsideName}/src.git`,
            `https://host/../../../${outsideName}/pack.bundle`,
            `file:///x/../../../${outsideName}/pack.bundle`,
            'link:repo',
            'gitfile:repo',
            'packed:repo',
          ]) {
            const escaping = clone(url, 'stolen');
            await expect(escaping, url).rejects.toMatchObject(forbidden);
          }
          // Refused the same way when nothing is there, so the answer says nothing about outside paths.
          await expect(clone('repos:/../../no-such-dir', 'stolen')).rejects.toMatchObject(
            forbidden,
          );
          expect((await fs.readdir(baseDir)).sort()).toEqual(before);
        });

        it('git_clone still clones one that stays inside, and refuses it as an embedded repository', async () => {
          const { baseDir, source } = await makeEscapeFixture();
          launchedIn(baseDir);
          const head = source.git(['rev-parse', 'HEAD']).trim();
          await fs.mkdir(path.join(baseDir, 'repos:'));
          runGitSync(baseDir, ['clone', '--bare', source.dir, 'repos:/in.git']);
          expect((await clone('repos:/in.git', 'copy')).head).toBe(head);

          await makeRepo({ parentDir: path.join(baseDir, 'repos:'), prefix: 'tree-' });
          const [tree] = (await fs.readdir(path.join(baseDir, 'repos:'))).filter((name) =>
            name.startsWith('tree-'),
          );
          runGitSync(baseDir, ['clone', '--bare', source.dir, `repos:/${tree}/planted.git`]);
          await expect(clone(`repos:/${tree}/planted.git`, 'copy-2')).rejects.toMatchObject(
            embedded,
          );
        });

        it('git_clone leaves a remote that names nothing on disk to git, wherever the server was launched', async () => {
          const { baseDir, outsideDir } = await makeEscapeFixture();
          vi.stubEnv('GIT_SSH_COMMAND', 'false');
          await fs.mkdir(path.join(baseDir, 'host.invalid:'));
          await fs.mkdir(path.join(outsideDir, 'host.invalid:'));

          for (const cwd of [baseDir, outsideDir]) {
            launchedIn(cwd);
            for (const url of [
              'host.invalid:/srv/repo.git',
              'git@host.invalid:org/repo.git',
              `git@host.invalid:${'a'.repeat(300)}/repo.git`,
            ]) {
              await expect(clone(url, 'net'), `${cwd} ${url}`).rejects.toMatchObject({
                data: { reason: 'repository_not_found' },
              });
            }
          }
        });

        it('git_clone keeps cloning one outside when GIT_BASE_DIR is unset', async () => {
          const { baseDir, outsideName, source } = await makeEscapeFixture();
          initServerConfig({});
          launchedIn(baseDir);
          await fs.mkdir(path.join(baseDir, 'repos:'));
          const result = await clone(
            `repos:/../../${outsideName}/src.git`,
            path.join(baseDir, 'copy'),
          );
          expect(result.head).toBe(source.git(['rev-parse', 'HEAD']).trim());
        });

        it('git_fetch, git_pull, and git_push never open one as a path', async () => {
          const { baseDir, source } = await makeEscapeFixture();
          vi.stubEnv('GIT_SSH_COMMAND', 'false');
          const inside = await makeRepo({ parentDir: baseDir, prefix: 'inside-' });
          await fs.symlink(source.dir, path.join(inside.dir, 'link:repo'));
          const ctx = createMockContext();
          await manageRemote({ path: inside.dir, mode: 'add', name: 'scp', url: 'link:repo' }, ctx);
          const viaSsh = { data: { reason: 'repository_not_found' } };
          const target = { path: inside.dir, remote: 'scp' };
          await expect(fetchRemote(target, ctx)).rejects.toMatchObject(viaSsh);
          await expect(pullRemote({ ...target, branch: 'main' }, ctx)).rejects.toMatchObject(
            viaSsh,
          );
          await expect(pushRemote({ ...target, branch: 'main' }, ctx)).rejects.toMatchObject(
            viaSsh,
          );
        });
      });

      it('git_remote add and git_push refuse both forms, and nothing is pushed outside', async () => {
        const { baseDir, outsideDir, outsideName } = await makeEscapeFixture();
        await fs.mkdir(path.join(baseDir, 'evil#'));
        const inside = await makeRepo({ parentDir: baseDir, prefix: 'inside-' });
        const ctx = createMockContext();
        const hashUrl = `file://${baseDir}/evil#/../../${outsideName}/push-target.git`;
        const linkUrl = `${baseDir}/link-out/../${outsideName}/push-target.git`;

        await expect(
          manageRemote({ path: inside.dir, mode: 'add', name: 'w1', url: hashUrl }, ctx),
        ).rejects.toMatchObject(invalidUrl);
        await expect(
          manageRemote({ path: inside.dir, mode: 'add', name: 'w2', url: linkUrl }, ctx),
        ).rejects.toMatchObject(forbidden);
        expect(inside.git(['remote']).trim()).toBe('');

        // The same URLs configured outside the server are refused at push time.
        inside.git(['remote', 'add', 'w1', hashUrl]);
        inside.git(['remote', 'add', 'w2', linkUrl]);
        await expect(
          manageRemote({ path: inside.dir, mode: 'set-url', name: 'w1', url: linkUrl }, ctx),
        ).rejects.toMatchObject(forbidden);
        await expect(
          pushRemote({ path: inside.dir, remote: 'w1', branch: 'main' }, ctx),
        ).rejects.toMatchObject(invalidUrl);
        await expect(
          pushRemote({ path: inside.dir, remote: 'w2', branch: 'main' }, ctx),
        ).rejects.toMatchObject(forbidden);
        expect(runGitSync(path.join(outsideDir, 'push-target.git'), ['for-each-ref'])).toBe('');
      });

      it('keeps accepting local URLs inside GIT_BASE_DIR, .. segments that stay inside included', async () => {
        const { baseDir, source } = await makeEscapeFixture();
        const sourceHead = source.git(['rev-parse', 'HEAD']).trim();
        runGitSync(baseDir, ['clone', '--bare', source.dir, 'src-in.git']);
        await fs.mkdir(path.join(baseDir, 'inner'));
        await fs.mkdir(path.join(baseDir, 'dir#name'));
        runGitSync(baseDir, ['clone', '--bare', source.dir, path.join('dir#name', 'src.git')]);

        for (const [url, dest] of [
          [`${baseDir}/inner/../src-in.git`, 'clone-path'],
          [`file://${baseDir}/inner/../src-in.git`, 'clone-file-url'],
          [`${baseDir}/dir#name/src.git`, 'clone-hash-path'],
          [`file://${baseDir}/dir%23name/src.git`, 'clone-encoded-hash'],
        ] as const) {
          const result = await clone(url, dest);
          expect(result.root).toBe(path.join(baseDir, dest));
          expect(result.head).toBe(sourceHead);
        }

        runGitSync(baseDir, ['init', '--bare', '-b', 'main', 'push-in.git']);
        const inside = await makeRepo({ parentDir: baseDir, prefix: 'inside-' });
        const ctx = createMockContext();
        await manageRemote(
          { path: inside.dir, mode: 'add', name: 'in', url: `${baseDir}/inner/../push-in.git` },
          ctx,
        );
        await pushRemote({ path: inside.dir, remote: 'in', branch: 'main' }, ctx);
        expect(runGitSync(path.join(baseDir, 'push-in.git'), ['rev-parse', 'main']).trim()).toBe(
          inside.git(['rev-parse', 'HEAD']).trim(),
        );
      });

      it('git_fetch and git_push check the URL a url.<base>.insteadOf rewrite produces', async () => {
        const { baseDir, outsideDir } = await makeEscapeFixture();
        const inside = await makeRepo({ parentDir: baseDir, prefix: 'inside-' });
        const ctx = createMockContext();
        const outsideTarget = path.join(outsideDir, 'push-target.git');

        // Configured outside the server: an in-base URL that git rewrites to an outside repository.
        inside.git(['remote', 'add', 'r', `${baseDir}/alias-target.git`]);
        inside.git(['config', `url.${outsideTarget}.insteadOf`, `${baseDir}/alias-target.git`]);
        await expect(
          pushRemote({ path: inside.dir, remote: 'r', branch: 'main' }, ctx),
        ).rejects.toMatchObject(forbidden);
        await expect(fetchRemote({ path: inside.dir, remote: 'r' }, ctx)).rejects.toMatchObject(
          forbidden,
        );

        // pushInsteadOf, and an empty prefix, which matches every URL.
        inside.git(['config', '--unset', `url.${outsideTarget}.insteadOf`]);
        inside.git(['remote', 'add', 'net', 'https://example.invalid/repo.git']);
        inside.git(['config', `url.${outsideDir}/.pushInsteadOf`, 'https://example.invalid/']);
        await expect(
          pushRemote({ path: inside.dir, remote: 'net', branch: 'main' }, ctx),
        ).rejects.toMatchObject(forbidden);
        inside.git(['config', '--unset', `url.${outsideDir}/.pushInsteadOf`]);
        inside.git(['config', `url.${outsideTarget}.insteadOf`, '']);
        await expect(
          pushRemote({ path: inside.dir, remote: 'net', branch: 'main' }, ctx),
        ).rejects.toMatchObject(forbidden);
        expect(runGitSync(outsideTarget, ['for-each-ref'])).toBe('');

        // A rewrite that stays inside is followed.
        inside.git(['config', '--unset', `url.${outsideTarget}.insteadOf`]);
        runGitSync(baseDir, ['init', '--bare', '-b', 'main', 'push-in.git']);
        inside.git([
          'config',
          `url.${baseDir}/push-in.git.insteadOf`,
          `${baseDir}/alias-target.git`,
        ]);
        await pushRemote({ path: inside.dir, remote: 'r', branch: 'main' }, ctx);
        expect(runGitSync(path.join(baseDir, 'push-in.git'), ['rev-parse', 'main']).trim()).toBe(
          inside.git(['rev-parse', 'HEAD']).trim(),
        );
      });

      it('accepts a URL naming GIT_BASE_DIR itself, unless a suffixed sibling outside exists', async () => {
        const parent = await makeDir('git-mcp-base-self-');
        const repo = await makeRepo({ parentDir: parent, prefix: 'base-' });
        const ctx = createMockContext();
        initServerConfig({ GIT_BASE_DIR: repo.dir });
        const urls = [repo.dir, `${repo.dir}/`, pathToFileURL(repo.dir).href];

        for (const url of urls) {
          await expect(assertLocalUrlInsideBaseDir(url, ctx)).resolves.toBeUndefined();
        }
        expect((await clone(repo.dir, 'copy')).root).toBe(path.join(repo.dir, 'copy'));
        // A path that does not exist is still refused when it is the one the URL names.
        await expect(
          assertLocalUrlInsideBaseDir(path.join(parent, 'missing'), ctx),
        ).rejects.toMatchObject(forbidden);

        // git tries `<path>.git` and `<path>.bundle` beside the base; a dangling link may resolve later.
        for (const [suffix, create] of [
          ['.git', (p: string) => fs.mkdir(p)],
          ['.bundle', (p: string) => fs.writeFile(p, '')],
          ['.git', (p: string) => fs.symlink(path.join(parent, 'gone'), p)],
        ] as const) {
          const sibling = `${repo.dir}${suffix}`;
          await create(sibling);
          for (const url of urls) {
            await expect(assertLocalUrlInsideBaseDir(url, ctx)).rejects.toMatchObject(forbidden);
          }
          await fs.rm(sibling, { recursive: true });
        }
      });

      it('refuses configured local remote URLs git reads as a bracketed host or a home directory', async () => {
        const baseDir = await makeDir('git-mcp-base-urlforms-');
        const repo = await makeRepo({ parentDir: baseDir, prefix: 'inside-' });
        const ctx = createMockContext();
        initServerConfig({ GIT_BASE_DIR: baseDir });

        // Relative URLs reach these checks only from remote config set outside the server.
        for (const url of ['~/repo.git', '~root/repo.git', '[x]/repo.git', `${baseDir}/a@[b]/c`]) {
          await expect(assertLocalUrlInsideBaseDir(url, ctx, repo.dir)).rejects.toMatchObject(
            invalidUrl,
          );
        }
        for (const url of [`file://${baseDir}/a%00b`, `file://${baseDir}/%zz`]) {
          await expect(assertLocalUrlInsideBaseDir(url, ctx)).rejects.toMatchObject(invalidUrl);
        }
        await expect(
          assertLocalUrlInsideBaseDir('../sibling', ctx, repo.dir),
        ).resolves.toBeUndefined();
      });

      it('reads a gitfile target as git does, ending at a NUL byte', async () => {
        const { baseDir, source } = await makeEscapeFixture();
        const outsideGitDir = path.join(source.dir, '.git');
        // Past the NUL, `..` segments climb back to a path inside the base; git never reads them.
        const climb = '../'.repeat(outsideGitDir.split('/').length - 1);
        await fs.writeFile(
          path.join(baseDir, 'nul-pointer'),
          `gitdir: ${outsideGitDir}\0/${climb}${baseDir.slice(1)}/x\n`,
        );
        await expect(
          assertLocalUrlInsideBaseDir(`${baseDir}/nul-pointer`, createMockContext()),
        ).rejects.toMatchObject(forbidden);
      });
    });
  });

  describe('GIT_BASE_DIR_FROM_ROOTS resolves GIT_BASE_DIR against client roots', () => {
    const stdio = {
      mcpTransportType: 'stdio',
      mcpStatefulSessionStaleTimeoutMs: 60_000,
    } as const;
    const http = { ...stdio, mcpTransportType: 'http' } as const;
    const forbidden = { code: JsonRpcErrorCode.Forbidden, data: { reason: 'outside_base_dir' } };

    /** Turns the option on over stdio, with `GIT_BASE_DIR` set to `baseDir`. */
    function enable(baseDir = '.') {
      initServerConfig({ GIT_BASE_DIR: baseDir, GIT_BASE_DIR_FROM_ROOTS: 'true' });
      initWorkingDirectory(stdio);
    }

    /** Context options of a client that answered `roots/list` with `uris`. */
    function answered(uris: readonly string[]) {
      return {
        clientCapabilities: { roots: {} },
        inputResponses: { roots: { roots: uris.map((uri) => ({ uri })) } },
      };
    }

    function withRoots(...dirs: string[]) {
      return createMockContext(answered(dirs.map((dir) => pathToFileURL(dir).href)));
    }

    /** Clients that give the server no directory to resolve against. */
    const rootless = [
      ['declares no roots capability', {}],
      ['returns an empty roots list', answered([])],
      [
        'returns no usable file:// root',
        answered(['https://example.com/repo', 'file://otherhost/srv/%zz']),
      ],
      // A URL reader takes both for the filesystem root, which would allow every path.
      ['returns file:// roots with no path', answered(['file://', 'file://localhost'])],
      ['returns file:// roots with a raw ? or #', answered(['file:///?x', 'file:///#x'])],
    ] as const;

    it('fails at startup unless GIT_BASE_DIR is a relative path', async () => {
      for (const baseDir of [undefined, '', '/srv/repos', os.tmpdir()]) {
        expect(() =>
          initServerConfig({ GIT_BASE_DIR: baseDir, GIT_BASE_DIR_FROM_ROOTS: 'true' }),
        ).toThrow(
          expect.objectContaining({
            code: JsonRpcErrorCode.ConfigurationError,
            message: expect.stringContaining('GIT_BASE_DIR_FROM_ROOTS'),
          }),
        );
      }

      expect(
        initServerConfig({ GIT_BASE_DIR: '../repos', GIT_BASE_DIR_FROM_ROOTS: 'true' }).baseDir,
      ).toEqual({ kind: 'client-roots', relativePath: '../repos' });

      // Off or blank: GIT_BASE_DIR keeps resolving against the launch directory.
      const launchSrc = await fs.realpath(path.resolve(getLaunchCwd(), 'src'));
      for (const flag of ['false', '', undefined]) {
        expect(
          initServerConfig({ GIT_BASE_DIR: './src', GIT_BASE_DIR_FROM_ROOTS: flag }).baseDir,
        ).toEqual({ kind: 'fixed', path: launchSrc });
        expect(initServerConfig({ GIT_BASE_DIR_FROM_ROOTS: flag }).baseDir).toBeUndefined();
      }
    });

    it('fails at startup over HTTP, where the remote caller would choose its own boundary', () => {
      initServerConfig({ GIT_BASE_DIR: '.', GIT_BASE_DIR_FROM_ROOTS: 'true' });
      expect(() => initWorkingDirectory(http)).toThrow(
        expect.objectContaining({
          code: JsonRpcErrorCode.ConfigurationError,
          message: expect.stringContaining('GIT_BASE_DIR_FROM_ROOTS'),
        }),
      );
      expect(() => initWorkingDirectory(stdio)).not.toThrow();

      initServerConfig({ GIT_BASE_DIR: '.' });
      expect(() => initWorkingDirectory(http)).not.toThrow();
    });

    it('asks for roots before judging an explicit path, then confines the call to them', async () => {
      const inside = await makeRepo();
      const outside = await makeRepo();
      enable();

      const asked = await expectInputRequired(() =>
        resolveRepository(createMockContext({ clientCapabilities: { roots: {} } }), inside.dir),
      );
      expect(asked.inputRequests?.roots?.method).toBe('roots/list');

      const resolved = await resolveRepository(withRoots(inside.dir), inside.dir);
      expect(resolved).toMatchObject({ root: inside.dir, source: 'argument' });
      // The same root also supplies the repository when no path is passed.
      expect(await resolveRepository(withRoots(inside.dir))).toMatchObject({
        root: inside.dir,
        source: 'client-root',
      });

      await expect(resolveRepository(withRoots(inside.dir), outside.dir)).rejects.toMatchObject({
        ...forbidden,
        data: {
          reason: 'outside_base_dir',
          baseDir: inside.dir,
          recovery: { hint: expect.stringContaining(inside.dir) },
        },
      });
    });

    it.each(rootless)('refuses every path when the client %s', async (_case, context) => {
      const repo = await makeRepo();
      enable();

      const error = await resolveRepository(createMockContext(context), repo.dir).then(
        () => undefined,
        (reason: unknown) => reason as { data: Record<string, unknown>; message: string },
      );
      expect(error).toMatchObject({
        ...forbidden,
        message: expect.stringMatching(/GIT_BASE_DIR_FROM_ROOTS.*file:\/\/ root/),
        data: { recovery: { hint: expect.stringContaining('GIT_BASE_DIR_FROM_ROOTS') } },
      });
      expect(error?.data).not.toHaveProperty('baseDir');
      await expect(
        tryResolveRepository(createMockContext(context), repo.dir),
      ).rejects.toMatchObject(forbidden);

      // The launch directory is a repository, and is refused like any other path.
      await expect(resolveRepository(createMockContext(context))).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        message: expect.stringContaining('GIT_BASE_DIR_FROM_ROOTS'),
        data: {
          reason: 'no_working_directory',
          recovery: { hint: expect.stringContaining('GIT_BASE_DIR_FROM_ROOTS') },
        },
      });
      expect(await tryResolveRepository(createMockContext(context))).toBeNull();
    });

    it('accepts a path inside any of several roots and lists them all on a refusal', async () => {
      const [first, second, outside] = [await makeRepo(), await makeRepo(), await makeRepo()];
      enable();

      for (const repo of [first, second]) {
        const resolved = await resolveRepository(withRoots(first.dir, second.dir), repo.dir);
        expect(resolved.root).toBe(repo.dir);
      }
      await expect(
        resolveRepository(withRoots(first.dir, second.dir), outside.dir),
      ).rejects.toMatchObject({
        ...forbidden,
        data: {
          baseDir: [first.dir, second.dir],
          recovery: { hint: expect.stringContaining('data.baseDir') },
        },
      });
    });

    it('resolves .. and a subdirectory against each root', async () => {
      const workspace = await makeDir('git-mcp-ws-');
      const app = await makeRepo({ parentDir: workspace, prefix: 'app-' });
      const sibling = await makeRepo({ parentDir: workspace, prefix: 'sibling-' });
      const outside = await makeRepo();

      enable('..');
      expect((await resolveRepository(withRoots(app.dir), sibling.dir)).root).toBe(sibling.dir);
      await expect(resolveRepository(withRoots(app.dir), outside.dir)).rejects.toMatchObject({
        ...forbidden,
        data: { baseDir: workspace },
      });

      await fs.mkdir(path.join(workspace, 'nested'));
      const nested = await makeRepo({ parentDir: path.join(workspace, 'nested') });
      enable('./nested');
      expect((await resolveRepository(withRoots(workspace), nested.dir)).root).toBe(nested.dir);
      await expect(resolveRepository(withRoots(workspace), app.dir)).rejects.toMatchObject({
        ...forbidden,
        data: { baseDir: path.join(workspace, 'nested') },
      });
    });

    it('follows a symlinked root and refuses a symlink that leaves it', async () => {
      const workspace = await makeDir('git-mcp-ws-real-');
      const links = await makeDir('git-mcp-ws-links-');
      const repo = await makeRepo({ parentDir: workspace });
      const outside = await makeRepo();
      const rootLink = path.join(links, 'workspace');
      await fs.symlink(workspace, rootLink);
      await fs.symlink(outside.dir, path.join(workspace, 'escape'));
      enable();

      expect((await resolveRepository(withRoots(rootLink), repo.dir)).root).toBe(repo.dir);
      await expect(
        resolveRepository(withRoots(rootLink), path.join(workspace, 'escape')),
      ).rejects.toMatchObject({ ...forbidden, data: { baseDir: workspace } });
      await expect(
        assertRepoFilePathsInsideBaseDir(repo.dir, ['../escape/x'], withRoots(rootLink)),
      ).rejects.toMatchObject(forbidden);
    });

    it('reads a root URI as one folder, and skips one whose raw ? or # hides part of the path', async () => {
      const workspace = await makeDir('git-mcp-root-uri-');
      for (const name of ['#app', 'why?']) await fs.mkdir(path.join(workspace, name));
      const hash = await makeRepo({ parentDir: path.join(workspace, '#app') });
      const query = await makeRepo({ parentDir: path.join(workspace, 'why?') });
      const sibling = await makeRepo({ parentDir: workspace });
      enable();

      for (const [name, repo] of [
        ['#app', hash],
        ['why?', query],
      ] as const) {
        const { href } = pathToFileURL(path.join(workspace, name));
        const encoded = () => createMockContext(answered([href]));
        expect((await resolveRepository(encoded(), repo.dir)).root).toBe(repo.dir);
        await expect(resolveRepository(encoded(), sibling.dir)).rejects.toMatchObject(forbidden);

        // Written raw, the same folder would read as the workspace that holds it.
        const raw = `${pathToFileURL(workspace).href}/${name}`;
        for (const dir of [repo.dir, sibling.dir]) {
          const refused = resolveRepository(createMockContext(answered([raw])), dir);
          await expect(refused).rejects.toMatchObject({
            ...forbidden,
            data: { recovery: { hint: expect.stringContaining('%23') } },
          });
          // A usable root beside it still counts, and only that one.
          const mixed = createMockContext(answered([raw, href]));
          if (dir === repo.dir) expect((await resolveRepository(mixed, dir)).root).toBe(dir);
          else await expect(resolveRepository(mixed, dir)).rejects.toMatchObject(forbidden);
        }
      }

      // The filesystem root named outright is the client's choice.
      const everything = createMockContext(
        answered([pathToFileURL(path.parse(sibling.dir).root).href]),
      );
      expect((await resolveRepository(everything, sibling.dir)).root).toBe(sibling.dir);
    });

    it('honors every root for an explicit path, however many the client sends', async () => {
      const parent = await makeDir('git-mcp-many-roots-');
      const repo = await makeRepo();
      const roots = Array.from({ length: 54 }, (_, i) => path.join(parent, `r${i}`));
      enable();

      const resolved = await resolveRepository(withRoots(...roots, repo.dir), repo.dir);
      expect(resolved.root).toBe(repo.dir);
    });

    it('judges each call by the roots that call sends', async () => {
      const [first, second] = [await makeRepo(), await makeRepo()];
      enable();

      const firstCall = withRoots(first.dir);
      await setSessionWorkingDir(firstCall, (await resolveRepository(firstCall, first.dir)).root);
      expect((await resolveRepository(withRoots(first.dir))).source).toBe('session');
      await expect(resolveRepository(withRoots(second.dir))).rejects.toMatchObject({
        ...forbidden,
        data: { baseDir: second.dir },
      });
    });

    it('checks a local URL against the roots and asks for none to pass a network URL', async () => {
      const [inside, outside] = [await makeRepo(), await makeRepo()];
      enable();
      const unanswered = () => createMockContext({ clientCapabilities: { roots: {} } });

      for (const url of ['https://example.com/org/repo.git', 'git@example.com:org/repo.git']) {
        await expect(assertLocalUrlInsideBaseDir(url, unanswered())).resolves.toBeUndefined();
      }
      for (const url of [inside.dir, pathToFileURL(inside.dir).href]) {
        await expectInputRequired(() => assertLocalUrlInsideBaseDir(url, unanswered()));
        await expect(
          assertLocalUrlInsideBaseDir(url, withRoots(inside.dir)),
        ).resolves.toBeUndefined();
      }
      await expect(
        assertLocalUrlInsideBaseDir(outside.dir, withRoots(inside.dir)),
      ).rejects.toMatchObject({ ...forbidden, data: { baseDir: inside.dir } });
      await expect(
        assertLocalUrlInsideBaseDir(inside.dir, createMockContext()),
      ).rejects.toMatchObject({
        ...forbidden,
        data: { recovery: { hint: expect.stringContaining('GIT_BASE_DIR_FROM_ROOTS') } },
      });
    });

    it('git_clone and git_init place a relative path under a single root only', async () => {
      const workspace = await makeDir('git-mcp-ws-create-');
      const other = await makeDir('git-mcp-ws-other-');
      const source = await makeRepo({ parentDir: workspace, prefix: 'source-' });
      const before = (await fs.readdir(workspace)).length;
      enable();

      const create = (tool: 'clone' | 'init', target: string, ctx: Context) =>
        tool === 'clone'
          ? cloneRepository({ url: source.dir, path: target, setWorkingDir: false }, ctx)
          : initRepository({ path: target, setWorkingDir: false }, ctx);

      for (const tool of ['clone', 'init'] as const) {
        await expect(
          create(tool, `${tool}-several`, withRoots(workspace, other)),
        ).rejects.toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'path_not_absolute', baseDir: [workspace, other] },
        });
        await expect(create(tool, `${tool}-none`, withRoots())).rejects.toMatchObject({
          ...forbidden,
          data: { recovery: { hint: expect.stringContaining('GIT_BASE_DIR_FROM_ROOTS') } },
        });
        await expect(create(tool, `../${tool}-above`, withRoots(workspace))).rejects.toMatchObject({
          ...forbidden,
          data: { baseDir: workspace },
        });
      }
      expect(await fs.readdir(workspace)).toHaveLength(before);
      expect(await fs.readdir(other)).toEqual([]);

      for (const tool of ['clone', 'init'] as const) {
        const made = await create(tool, `${tool}-one`, withRoots(workspace));
        expect(made.root).toBe(path.join(workspace, `${tool}-one`));
        // An absolute path names its root, so several roots are no obstacle.
        const absolute = path.join(other, `${tool}-absolute`);
        expect((await create(tool, absolute, withRoots(workspace, other))).root).toBe(absolute);
      }
    });

    it('answers through the tools with the declared recovery, or the missing-roots one', async () => {
      const repo = await makeRepo();
      const outside = await makeRepo({ bare: true });
      repo.git(['remote', 'add', 'origin', outside.dir]);
      enable();

      const cases = [
        {
          tool: gitWorktreeTool,
          input: { path: repo.dir, mode: 'add', worktreePath: `${outside.dir}-wt`, branch: 'wt' },
          hint: 'Use paths inside GIT_BASE_DIR shown in data.baseDir.',
        },
        {
          tool: gitRemoteTool,
          input: { path: repo.dir, mode: 'add', name: 'extra', url: outside.dir },
          hint: 'Use a path or local URL inside GIT_BASE_DIR shown in data.baseDir.',
        },
        {
          tool: gitFetchTool,
          input: { path: repo.dir, remote: 'origin' },
          hint: 'Use a repository inside GIT_BASE_DIR (data.baseDir); a remote whose local URL resolves outside it cannot be fetched, so fetch another remote.',
        },
      ];
      for (const { tool, input, hint } of cases) {
        const context = answered([pathToFileURL(repo.dir).href]);
        const refused = await runToolContract(tool as AnyToolDefinition, input, { context });
        expect(refused.structuredContent).toMatchObject({
          error: {
            ...forbidden,
            data: { reason: 'outside_base_dir', baseDir: repo.dir, recovery: { hint } },
          },
        });

        const noRoots = await runToolContract(tool as AnyToolDefinition, input, { context: {} });
        expect(noRoots.structuredContent).toMatchObject({
          error: {
            ...forbidden,
            data: { recovery: { hint: expect.stringContaining('GIT_BASE_DIR_FROM_ROOTS') } },
          },
        });
        expect(JSON.stringify(noRoots.content)).toContain('GIT_BASE_DIR_FROM_ROOTS');
      }
      await expect(fs.stat(`${outside.dir}-wt`)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(repo.git(['remote']).trim()).toBe('origin');
    });
  });
});
