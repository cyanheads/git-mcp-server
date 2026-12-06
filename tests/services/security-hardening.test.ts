/**
 * @fileoverview Security hardening regression tests (Wave 4.4 Batch 1):
 * 1. Critical #1: Newline injection in `git_rebase` declarative plans & `safePathSchema`
 * 2. High #2: Case-insensitive protected-branch matching
 * 3. High #3: Confirmation target binding & TOCTOU protection (`git_push` and `git_clean`)
 * 4. High #4: `GIT_BASE_DIR` containment gaps (gitfile, existence oracle, client roots,
 *    pathspec magic, pre-configured local remotes, worktree gitDir, `GIT_ALLOW_PROTOCOL`)
 * @module tests/services/security-hardening.test
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, expectInputRequired } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  initServerConfig,
  matchesProtectedBranch,
  resetServerConfig,
} from '@/config/server-config.js';
import { safePathSchema } from '@/mcp-server/tools/schemas/common.js';
import { initGitRunner, resetGitRunner } from '@/services/git/git-runner.js';
import { cleanRepository } from '@/services/git/operations/local-write-ops.js';
import {
  fetchRemote,
  manageWorktree,
  pullRemote,
  pushRemote,
} from '@/services/git/operations/remote-ops.js';
import { rebaseOperation } from '@/services/git/operations/sequencer-ops.js';
import type { ResolvedRepo } from '@/services/git/types.js';
import {
  assertRepoFilePathsInsideBaseDir,
  initWorkingDirectory,
  normalizeRepositoryRoot,
  resetWorkingDirectory,
  resolveRepository,
} from '@/services/git/working-directory.js';
import {
  createTempDir,
  createTempGitRepo,
  runGitSync,
  type TempGitRepo,
} from '../helpers/git-test-repo.js';

function toResolvedRepo(repo: TempGitRepo): ResolvedRepo {
  return {
    root: repo.dir,
    gitDir: path.join(repo.dir, '.git'),
    bare: false,
    source: 'argument',
  };
}

describe('Security hardening regressions (Batch 1)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  beforeEach(async () => {
    vi.stubEnv('GIT_CONFIG_GLOBAL', os.devNull);
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    resetServerConfig();
    resetWorkingDirectory();
    resetGitRunner();
    initServerConfig({});
    initWorkingDirectory({ mcpTransportType: 'http', mcpStatefulSessionStaleTimeoutMs: 60_000 });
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

  // ==========================================================================
  // 1. Critical #1: Newline injection in git_rebase declarative plans
  // ==========================================================================
  describe('Critical #1: git_rebase newline injection & safePathSchema control chars', () => {
    it('safePathSchema rejects ASCII control characters including newlines and CR', () => {
      expect(safePathSchema.safeParse('repo\nexec touch pwn\n#').success).toBe(false);
      expect(safePathSchema.safeParse('repo\rexec touch pwn').success).toBe(false);
      expect(safePathSchema.safeParse('repo\x07bell').success).toBe(false);
      expect(safePathSchema.safeParse('repo\0nul').success).toBe(false);
      expect(safePathSchema.safeParse('src/valid-file.ts').success).toBe(true);
    });

    it('rebaseOperation declarative plan neutralizes newline-bearing repo path without executing injected todo commands', async () => {
      const outer = await makeDir('git-mcp-nl-');
      const pwnMarker = path.join(outer, 'pwned-marker');
      const evilRepoDir = path.join(outer, `repo\nexec touch '${pwnMarker}'\n#`);
      await fs.mkdir(evilRepoDir, { recursive: true });

      runGitSync(evilRepoDir, ['init', '-b', 'main']);
      runGitSync(evilRepoDir, ['config', 'user.name', 'Test User']);
      runGitSync(evilRepoDir, ['config', 'user.email', 'test@example.com']);
      runGitSync(evilRepoDir, ['config', 'commit.gpgSign', 'false']);
      await fs.writeFile(path.join(evilRepoDir, 'a.txt'), 'v1\n', 'utf8');
      runGitSync(evilRepoDir, ['add', 'a.txt']);
      runGitSync(evilRepoDir, ['commit', '-m', 'chore: base']);
      const baseSha = runGitSync(evilRepoDir, ['rev-parse', 'HEAD']).trim();

      await fs.writeFile(path.join(evilRepoDir, 'b.txt'), 'v2\n', 'utf8');
      runGitSync(evilRepoDir, ['add', 'b.txt']);
      runGitSync(evilRepoDir, ['commit', '-m', 'feat: original message']);
      const tipSha = runGitSync(evilRepoDir, ['rev-parse', 'HEAD']).trim();

      const resolved: ResolvedRepo = {
        root: evilRepoDir,
        gitDir: path.join(evilRepoDir, '.git'),
        bare: false,
        source: 'argument',
      };

      const ctx = createMockContext();
      const res = await rebaseOperation(
        resolved,
        {
          mode: 'start',
          upstream: baseSha,
          plan: [{ action: 'reword', commit: tipSha, message: 'feat: safely reworded' }],
        },
        ctx,
      );

      expect(res.result).toBe('rebased');
      // The injected `exec touch` must NEVER have executed.
      await expect(fs.stat(pwnMarker)).rejects.toThrow();
      expect(runGitSync(evilRepoDir, ['log', '-1', '--format=%s']).trim()).toBe(
        'feat: safely reworded',
      );
    });

    it('rebaseOperation rejects a newline-bearing TMPDIR with validationError before writing todo', async () => {
      const outer = await makeDir('git-mcp-nl-tmp-');
      const evilTmp = path.join(outer, 'tmp\nexec false');
      await fs.mkdir(evilTmp, { recursive: true });

      const repo = await makeRepo();
      const baseSha = repo.git(['rev-parse', 'HEAD']).trim();
      const tipSha = await repo.commitFile('b.txt', 'b\n', 'feat: b');

      vi.stubEnv('TMPDIR', evilTmp);
      const ctx = createMockContext();

      await expect(
        rebaseOperation(
          toResolvedRepo(repo),
          {
            mode: 'start',
            upstream: baseSha,
            plan: [{ action: 'reword', commit: tipSha, message: 'feat: reworded' }],
          },
          ctx,
        ),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'invalid_plan' },
      });
    });
  });

  // ==========================================================================
  // 2. High #2: Case-insensitive protected-branch bypass
  // ==========================================================================
  describe('High #2: case-insensitive protected-branch matching', () => {
    it('matchesProtectedBranch matches uppercase and mixed-case branch names and patterns', () => {
      expect(matchesProtectedBranch('MAIN', ['main'])).toBe(true);
      expect(matchesProtectedBranch('Main', ['main'])).toBe(true);
      expect(matchesProtectedBranch('PRODUCTION', ['production'])).toBe(true);
      expect(matchesProtectedBranch('refs/heads/MAIN', ['main'])).toBe(true);
      expect(matchesProtectedBranch('REFS/HEADS/Release/1.0', ['release/*'])).toBe(true);
      expect(matchesProtectedBranch('feature/abc', ['main', 'production'])).toBe(false);
    });

    it('pushRemote rejects unconfirmed force-push and delete targeting uppercase MAIN', async () => {
      const bare = await makeRepo({ bare: true });
      const repo = await makeRepo();
      repo.git(['remote', 'add', 'origin', bare.dir]);
      repo.git(['push', '-u', 'origin', 'main']);
      await repo.commitFile('upper.txt', 'hello\n', 'feat: upper');

      const ctx = createMockContext();

      await expect(
        pushRemote(
          {
            path: repo.dir,
            remote: 'origin',
            remoteBranch: 'MAIN',
            delete: true,
          },
          ctx,
        ),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'confirmation_required' },
      });

      await expect(
        pushRemote(
          {
            path: repo.dir,
            remote: 'origin',
            branch: 'main',
            remoteBranch: 'MAIN',
            force: 'always',
          },
          ctx,
        ),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'confirmation_required' },
      });
    });
  });

  // ==========================================================================
  // 3. High #3: Consent gate under-binding & TOCTOU (git_push and git_clean)
  // ==========================================================================
  describe('High #3: consent gate binding and TOCTOU protection', () => {
    it('pushRemote approval for force: with-lease cannot be redeemed for force: always', async () => {
      const bare = await makeRepo({ bare: true });
      const repo = await makeRepo();
      repo.git(['remote', 'add', 'origin', bare.dir]);
      repo.git(['push', '-u', 'origin', 'main']);
      await repo.commitFile('c2.txt', 'v2\n', 'feat: c2');

      initServerConfig({ GIT_ELICIT_CONFIRMATION: 'true' });

      // Round 1: request confirmation for force: 'with-lease'
      const round1Ctx = createMockContext();
      const asked = await expectInputRequired(() =>
        pushRemote(
          {
            path: repo.dir,
            remote: 'origin',
            branch: 'main',
            force: 'with-lease',
          },
          round1Ctx,
        ),
      );

      const stateKey = `confirm/${asked.requestState as string}`;
      const record = await round1Ctx.state.get(stateKey);
      expect(record).not.toBeNull();

      // Round 2: attempt to redeem the with-lease approval with force: 'always' -> MUST re-prompt!
      const escalatedCtx = createMockContext({
        inputResponses: {
          confirm: { action: 'accept', content: { confirm: true } },
        },
        requestState: asked.requestState,
      });
      await escalatedCtx.state.set(stateKey, record);

      const reasked = await expectInputRequired(() =>
        pushRemote(
          {
            path: repo.dir,
            remote: 'origin',
            branch: 'main',
            force: 'always',
          },
          escalatedCtx,
        ),
      );
      expect(reasked.requestState).not.toBe(asked.requestState);
    });

    it('pushRemote approval bound to one commit SHA cannot be redeemed after a new commit is made', async () => {
      const bare = await makeRepo({ bare: true });
      const repo = await makeRepo();
      repo.git(['remote', 'add', 'origin', bare.dir]);
      repo.git(['push', '-u', 'origin', 'main']);
      await repo.commitFile('c2.txt', 'v2\n', 'feat: c2');

      initServerConfig({ GIT_ELICIT_CONFIRMATION: 'true' });

      const round1Ctx = createMockContext();
      const asked = await expectInputRequired(() =>
        pushRemote(
          {
            path: repo.dir,
            remote: 'origin',
            branch: 'main',
            force: 'always',
          },
          round1Ctx,
        ),
      );

      const stateKey = `confirm/${asked.requestState as string}`;
      const record = await round1Ctx.state.get(stateKey);

      // A different commit lands locally before the approval is redeemed.
      await repo.commitFile('c3.txt', 'v3\n', 'feat: unexpected commit');

      const round2Ctx = createMockContext({
        inputResponses: {
          confirm: { action: 'accept', content: { confirm: true } },
        },
        requestState: asked.requestState,
      });
      await round2Ctx.state.set(stateKey, record);

      const reasked = await expectInputRequired(() =>
        pushRemote(
          {
            path: repo.dir,
            remote: 'origin',
            branch: 'main',
            force: 'always',
          },
          round2Ctx,
        ),
      );
      expect(reasked.requestState).not.toBe(asked.requestState);
    });

    it('pushRemote with force: always and tags: all on a non-protected branch requires confirmation', async () => {
      const bare = await makeRepo({ bare: true });
      const repo = await makeRepo();
      repo.git(['remote', 'add', 'origin', bare.dir]);
      repo.git(['checkout', '-b', 'feature/tags']);
      await repo.commitFile('feat.txt', 'v1\n', 'feat: tag test');
      repo.git(['tag', 'v1.0.0']);

      const ctx = createMockContext();

      await expect(
        pushRemote(
          {
            path: repo.dir,
            remote: 'origin',
            branch: 'feature/tags',
            force: 'always',
            tags: 'all',
          },
          ctx,
        ),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'confirmation_required' },
      });
    });

    it('cleanRepository approval for {a.txt} cannot be redeemed after secret.txt appears (TOCTOU)', async () => {
      const repo = await makeRepo();
      await repo.writeFile('a.txt', 'disposable\n');

      initServerConfig({ GIT_ELICIT_CONFIRMATION: 'true' });

      // Round 1: elicits confirmation when only a.txt is untracked.
      const round1Ctx = createMockContext();
      const asked = await expectInputRequired(() =>
        cleanRepository(toResolvedRepo(repo), { preview: false }, round1Ctx),
      );

      const stateKey = `confirm/${asked.requestState as string}`;
      const record = await round1Ctx.state.get(stateKey);
      expect(record).not.toBeNull();
      const promptMessage = (
        asked.inputRequests?.confirm?.params as { message?: string } | undefined
      )?.message;
      expect(promptMessage).toContain('1 file(s) and 0 directory(ies)');
      expect(promptMessage).toContain('a.txt');

      // New untracked file appears before confirmation is redeemed.
      await repo.writeFile('secret.txt', 'do not delete\n');

      // Round 2: attempting to redeem the old approval must re-prompt and keep secret.txt intact!
      const round2Ctx = createMockContext({
        inputResponses: {
          confirm: { action: 'accept', content: { confirm: true } },
        },
        requestState: asked.requestState,
      });
      await round2Ctx.state.set(stateKey, record);

      const reasked = await expectInputRequired(() =>
        cleanRepository(toResolvedRepo(repo), { preview: false }, round2Ctx),
      );
      expect(reasked.requestState).not.toBe(asked.requestState);
      await expect(fs.stat(path.join(repo.dir, 'secret.txt'))).resolves.toBeDefined();
      await expect(fs.stat(path.join(repo.dir, 'a.txt'))).resolves.toBeDefined();
    });

    it('cleanRepository distinguishes ["a, b"] from ["a", "b"] in confirmation target binding', async () => {
      const repo = await makeRepo();
      await repo.writeFile('a, b', 'one\n');
      await repo.writeFile('a', 'two\n');
      await repo.writeFile('b', 'three\n');

      initServerConfig({ GIT_ELICIT_CONFIRMATION: 'true' });

      const round1Ctx = createMockContext();
      const asked = await expectInputRequired(() =>
        cleanRepository(toResolvedRepo(repo), { preview: false, paths: ['a, b'] }, round1Ctx),
      );

      const stateKey = `confirm/${asked.requestState as string}`;
      const record = await round1Ctx.state.get(stateKey);

      const round2Ctx = createMockContext({
        inputResponses: {
          confirm: { action: 'accept', content: { confirm: true } },
        },
        requestState: asked.requestState,
      });
      await round2Ctx.state.set(stateKey, record);

      const reasked = await expectInputRequired(() =>
        cleanRepository(toResolvedRepo(repo), { preview: false, paths: ['a', 'b'] }, round2Ctx),
      );
      expect(reasked.requestState).not.toBe(asked.requestState);
    });
  });

  // ==========================================================================
  // 4. High #4: GIT_BASE_DIR containment gaps
  // ==========================================================================
  describe('High #4: GIT_BASE_DIR containment gaps', () => {
    it('rejects a .git gitfile inside GIT_BASE_DIR pointing to an outside repo .git dir', async () => {
      const baseDir = await makeDir('git-mcp-base-gitfile-');
      const outsideRepo = await makeRepo({ prefix: 'git-mcp-outside-gitfile-' });
      const insideFakeRepo = path.join(baseDir, 'fake-repo');
      await fs.mkdir(insideFakeRepo, { recursive: true });
      await fs.writeFile(
        path.join(insideFakeRepo, '.git'),
        `gitdir: ${path.join(outsideRepo.dir, '.git')}\n`,
        'utf8',
      );

      initServerConfig({ GIT_BASE_DIR: baseDir });
      const ctx = createMockContext();

      await expect(normalizeRepositoryRoot(insideFakeRepo, ctx)).rejects.toMatchObject({
        code: JsonRpcErrorCode.Forbidden,
        data: { reason: 'outside_base_dir' },
      });
    });

    it('rejects non-existent path outside GIT_BASE_DIR with outside_base_dir (no existence oracle)', async () => {
      const baseDir = await makeDir('git-mcp-base-oracle-');
      const outsideDir = await makeDir('git-mcp-outside-oracle-');
      const missingOutsidePath = path.join(outsideDir, 'definitely-does-not-exist');

      initServerConfig({ GIT_BASE_DIR: baseDir });
      const ctx = createMockContext();

      await expect(normalizeRepositoryRoot(missingOutsidePath, ctx)).rejects.toMatchObject({
        code: JsonRpcErrorCode.Forbidden,
        data: { reason: 'outside_base_dir' },
      });
    });

    it('rejects pre-configured local remotes outside GIT_BASE_DIR on git_fetch, git_pull, and git_push', async () => {
      const baseDir = await makeDir('git-mcp-base-remote-');
      const outsideBare = await makeRepo({ bare: true, prefix: 'git-mcp-outside-bare-' });
      const insideRepo = await makeRepo({ parentDir: baseDir, prefix: 'inside-repo-' });

      // Pre-configure remote pointing outside GIT_BASE_DIR directly via git CLI (bypassing git_remote).
      insideRepo.git(['remote', 'add', 'origin', outsideBare.dir]);
      insideRepo.git(['push', '-u', 'origin', 'main']);

      initServerConfig({ GIT_BASE_DIR: baseDir });
      const ctx = createMockContext();

      await expect(
        fetchRemote({ path: insideRepo.dir, remote: 'origin' }, ctx),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.Forbidden,
        data: { reason: 'outside_base_dir' },
      });

      await expect(fetchRemote({ path: insideRepo.dir, all: true }, ctx)).rejects.toMatchObject({
        code: JsonRpcErrorCode.Forbidden,
        data: { reason: 'outside_base_dir' },
      });

      await expect(
        pullRemote({ path: insideRepo.dir, remote: 'origin', branch: 'main' }, ctx),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.Forbidden,
        data: { reason: 'outside_base_dir' },
      });

      await expect(
        pushRemote({ path: insideRepo.dir, remote: 'origin', branch: 'main' }, ctx),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.Forbidden,
        data: { reason: 'outside_base_dir' },
      });
    });

    it('rejects git pathspec magic (leading ":") when GIT_BASE_DIR is set', async () => {
      const baseDir = await makeDir('git-mcp-base-pathspec-');
      const insideRepo = await makeRepo({ parentDir: baseDir, prefix: 'inside-ps-' });

      initServerConfig({ GIT_BASE_DIR: baseDir });
      const ctx = createMockContext();

      await expect(
        assertRepoFilePathsInsideBaseDir(insideRepo.dir, [':(top)escape'], ctx),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.Forbidden,
        data: { reason: 'outside_base_dir' },
      });
    });

    it('skips client roots outside GIT_BASE_DIR without leaking them in ambiguous_working_directory', async () => {
      const baseDir = await makeDir('git-mcp-base-roots-');
      const insideRepo = await makeRepo({ parentDir: baseDir, prefix: 'inside-r1-' });
      const outsideRepo = await makeRepo({ prefix: 'outside-r2-' });

      initServerConfig({ GIT_BASE_DIR: baseDir });
      const ctx = createMockContext({
        clientCapabilities: { roots: {} },
        inputResponses: {
          roots: {
            roots: [
              { uri: pathToFileURL(insideRepo.dir).href, name: 'inside' },
              { uri: pathToFileURL(outsideRepo.dir).href, name: 'outside' },
            ],
          },
        },
      });

      // Because outsideRepo is filtered out before probing, insideRepo is the single valid root
      // and outsideRepo is never leaked in an ambiguous_working_directory error.
      const resolved = await resolveRepository(ctx);
      expect(resolved.root).toBe(insideRepo.dir);
      expect(resolved.source).toBe('client-root');

      // With two inside repos and one outside repo, data.roots must contain ONLY the inside repos.
      const insideRepo2 = await makeRepo({ parentDir: baseDir, prefix: 'inside-r2-' });
      const ctxAmbiguous = createMockContext({
        clientCapabilities: { roots: {} },
        inputResponses: {
          roots: {
            roots: [
              { uri: pathToFileURL(insideRepo.dir).href, name: 'inside1' },
              { uri: pathToFileURL(insideRepo2.dir).href, name: 'inside2' },
              { uri: pathToFileURL(outsideRepo.dir).href, name: 'outside' },
            ],
          },
        },
      });

      const err = await resolveRepository(ctxAmbiguous).catch((e) => e);
      expect(err).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'ambiguous_working_directory' },
      });
      const roots = (err as { data?: { roots?: string[] } }).data?.roots ?? [];
      expect(roots).toHaveLength(2);
      expect(roots).toContain(insideRepo.dir);
      expect(roots).toContain(insideRepo2.dir);
      expect(roots).not.toContain(outsideRepo.dir);
    });

    it('manageWorktree remove rejects a worktree whose gitDir resolves outside GIT_BASE_DIR', async () => {
      const baseDir = await makeDir('git-mcp-base-wt-');
      const outsideRepo = await makeRepo({ prefix: 'outside-wt-admin-' });
      const insideRepo = await makeRepo({ parentDir: baseDir, prefix: 'inside-wt-main-' });
      const wtPath = path.join(baseDir, 'linked-wt');
      insideRepo.git(['worktree', 'add', '-b', 'wt-branch', wtPath]);

      // Replace the worktree's .git gitfile so it points to outsideRepo's .git.
      await fs.writeFile(
        path.join(wtPath, '.git'),
        `gitdir: ${path.join(outsideRepo.dir, '.git')}\n`,
        'utf8',
      );

      initServerConfig({ GIT_BASE_DIR: baseDir });
      const ctx = createMockContext();

      await expect(
        manageWorktree(
          {
            mode: 'remove',
            path: insideRepo.dir,
            worktreePath: wtPath,
            force: true,
          },
          ctx,
        ),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.Forbidden,
        data: { reason: 'outside_base_dir' },
      });
    });

    it('GIT_ALLOW_PROTOCOL blocks pre-configured ext:: remote even with protocol.ext.allow=always', async () => {
      const repo = await makeRepo();
      const markerDir = await makeDir('git-mcp-ext-');
      const markerFile = path.join(markerDir, 'ext-ran');
      repo.git(['config', 'protocol.ext.allow', 'always']);
      repo.git(['remote', 'add', 'evil', `ext::sh -c touch% ${markerFile}`]);

      const ctx = createMockContext();
      await expect(fetchRemote({ path: repo.dir, remote: 'evil' }, ctx)).rejects.toThrow();
      await expect(fs.stat(markerFile)).rejects.toThrow();
    });
  });
});
