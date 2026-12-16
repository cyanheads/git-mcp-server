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
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Context } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, expectInputRequired } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  initServerConfig,
  matchesProtectedBranch,
  resetServerConfig,
} from '@/config/server-config.js';
import { safePathSchema } from '@/mcp-server/tools/schemas/input-schemas.js';
import { initGitRunner, resetGitRunner } from '@/services/git/git-runner.js';
import { cleanRepository } from '@/services/git/operations/local-write/clean-repository.js';
import { fetchRemote } from '@/services/git/operations/remote/fetch-remote.js';
import { manageWorktree } from '@/services/git/operations/remote/manage-worktree.js';
import { pullRemote } from '@/services/git/operations/remote/pull-remote.js';
import { pushRemote } from '@/services/git/operations/remote/push-remote.js';
import { rebaseOperation } from '@/services/git/operations/sequencer/rebase-operation.js';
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
  toResolvedRepo,
} from '../helpers/git-test-repo.js';

describe('Security hardening regressions (Batch 1)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  beforeEach(async () => {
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

    it('matchesProtectedBranch matches names a case-folding filesystem stores as the protected one', () => {
      // APFS opens refs/heads/ma\u017fter as refs/heads/master, and a decomposed name as its composed form.
      expect(matchesProtectedBranch('ma\u017fter', ['master'])).toBe(true);
      expect(matchesProtectedBranch('refs/heads/MA\u017fTER', ['master'])).toBe(true);
      expect(matchesProtectedBranch('cafe\u0301/1', ['caf\u00e9/*'])).toBe(true);
      expect(matchesProtectedBranch('ma\u200bster', ['master'])).toBe(false);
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

    describe('a confirmation on a repository that came from client roots', () => {
      const accept = { action: 'accept', content: { confirm: true } };

      /** Runs a destructive `git_clean` with no path, as one round of a multi-round call. */
      function cleanFromRoots(ctx: Context): Promise<unknown> {
        return resolveRepository(ctx).then((repo) =>
          cleanRepository(repo, { preview: false }, ctx),
        );
      }

      /** A round answering with `responses`, sharing the approval store of the round before it. */
      function round(
        previous: Context | undefined,
        responses?: Record<string, unknown>,
        requestState?: unknown,
      ): Context {
        const ctx = createMockContext({
          clientCapabilities: { roots: {}, elicitation: { form: {} } },
          ...(responses !== undefined ? { inputResponses: responses } : {}),
          ...(requestState !== undefined ? { requestState } : {}),
        });
        return previous === undefined ? ctx : Object.assign(ctx, { state: previous.state });
      }

      async function makeJunkRepo(): Promise<{ junk: string; repo: TempGitRepo }> {
        initServerConfig({ GIT_ELICIT_CONFIRMATION: 'true' });
        const repo = await makeRepo();
        return { repo, junk: await repo.writeFile('junk.txt', 'junk\n') };
      }

      const rootsOf = (repo: TempGitRepo) => ({ roots: [{ uri: pathToFileURL(repo.dir).href }] });

      it('asks for the roots again beside the confirmation, so the answered round acts', async () => {
        const { junk, repo } = await makeJunkRepo();

        const first = round(undefined);
        const askedRoots = await expectInputRequired(() => cleanFromRoots(first));
        expect(Object.keys(askedRoots.inputRequests ?? {})).toEqual(['roots']);

        const second = round(first, { roots: rootsOf(repo) }, askedRoots.requestState);
        const askedConfirm = await expectInputRequired(() => cleanFromRoots(second));
        expect(Object.keys(askedConfirm.inputRequests ?? {}).toSorted()).toEqual([
          'confirm',
          'roots',
        ]);
        expect(await fs.readFile(junk, 'utf8')).toBe('junk\n');

        const third = round(
          second,
          { roots: rootsOf(repo), confirm: accept },
          askedConfirm.requestState,
        );
        await expect(cleanFromRoots(third)).resolves.toMatchObject({ files: ['junk.txt'] });
        await expect(fs.access(junk)).rejects.toThrow();
      });

      it('never acts on a confirmation no round asked for, or one asked for another repository', async () => {
        const { junk, repo } = await makeJunkRepo();
        const other = await makeRepo();
        const otherJunk = await other.writeFile('junk.txt', 'junk\n');

        const unasked = round(undefined, { roots: rootsOf(repo), confirm: accept });
        const asked = await expectInputRequired(() => cleanFromRoots(unasked));

        const switched = round(
          unasked,
          { roots: rootsOf(other), confirm: accept },
          asked.requestState,
        );
        const reasked = await expectInputRequired(() => cleanFromRoots(switched));
        expect(reasked.requestState).not.toBe(asked.requestState);
        expect(await fs.readFile(junk, 'utf8')).toBe('junk\n');
        expect(await fs.readFile(otherJunk, 'utf8')).toBe('junk\n');
      });

      it('asks only for the confirmation when the repository came from a path', async () => {
        const { repo } = await makeJunkRepo();

        const asked = await expectInputRequired(() =>
          cleanRepository(toResolvedRepo(repo), { preview: false }, round(undefined)),
        );

        expect(Object.keys(asked.inputRequests ?? {})).toEqual(['confirm']);
      });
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

    it('pushRemote tag force-push binds approval to tag SHA and URL (TOCTOU) and surfaces tag-specific fallbackHint', async () => {
      const bare = await makeRepo({ bare: true });
      const otherBare = await makeRepo({ bare: true });
      const repo = await makeRepo();
      repo.git(['remote', 'add', 'origin', bare.dir]);
      repo.git(['push', '-u', 'origin', 'main']);
      const c1 = repo.git(['rev-parse', 'HEAD']).trim();
      repo.git(['tag', 'v1.0.0']);
      repo.git(['push', 'origin', 'refs/tags/v1.0.0:refs/tags/v1.0.0']);

      const c2 = await repo.commitFile('v2.txt', 'v2\n', 'feat: v2');
      repo.git(['tag', '-f', 'v1.0.0', c2]);

      initServerConfig({ GIT_ELICIT_CONFIRMATION: 'true' });

      // Round 1: elicits confirmation for forced single-tag overwrite.
      const round1Ctx = createMockContext();
      const reqSpy = vi.spyOn(round1Ctx, 'requestInput');
      const asked = await expectInputRequired(() =>
        pushRemote(
          {
            path: repo.dir,
            remote: 'origin',
            tag: 'v1.0.0',
            force: 'always',
          },
          round1Ctx,
        ),
      );

      const promptMessage = (
        asked.inputRequests?.confirm?.params as { message?: string } | undefined
      )?.message;
      expect(promptMessage).toContain('v1.0.0');
      expect(promptMessage).toContain('origin');
      const fallbackHint = reqSpy.mock.calls[0]?.[1]?.fallbackHint;
      expect(fallbackHint).toContain('--force --end-of-options');
      expect(fallbackHint).toContain("'refs/tags/v1.0.0:refs/tags/v1.0.0'");

      const stateKey = `confirm/${asked.requestState as string}`;
      const record = await round1Ctx.state.get(stateKey);
      expect(record).not.toBeNull();

      // Move local tag to a third commit before redeeming -> MUST re-prompt (TOCTOU)!
      const c3 = await repo.commitFile('v3.txt', 'v3\n', 'feat: v3');
      repo.git(['tag', '-f', 'v1.0.0', c3]);

      const movedCtx = createMockContext({
        inputResponses: { confirm: { action: 'accept', content: { confirm: true } } },
        requestState: asked.requestState,
      });
      await movedCtx.state.set(stateKey, record);

      const reaskedOnMove = await expectInputRequired(() =>
        pushRemote(
          {
            path: repo.dir,
            remote: 'origin',
            tag: 'v1.0.0',
            force: 'always',
          },
          movedCtx,
        ),
      );
      expect(reaskedOnMove.requestState).not.toBe(asked.requestState);
      expect(bare.git(['rev-parse', 'refs/tags/v1.0.0']).trim()).toBe(c1);

      // Re-point remote URL before redeeming the new approval -> MUST re-prompt!
      const stateKey2 = `confirm/${reaskedOnMove.requestState as string}`;
      const record2 = await movedCtx.state.get(stateKey2);
      repo.git(['remote', 'set-url', 'origin', otherBare.dir]);

      const repointedCtx = createMockContext({
        inputResponses: { confirm: { action: 'accept', content: { confirm: true } } },
        requestState: reaskedOnMove.requestState,
      });
      await repointedCtx.state.set(stateKey2, record2);

      const reaskedOnUrl = await expectInputRequired(() =>
        pushRemote(
          {
            path: repo.dir,
            remote: 'origin',
            tag: 'v1.0.0',
            force: 'always',
          },
          repointedCtx,
        ),
      );
      expect(reaskedOnUrl.requestState).not.toBe(reaskedOnMove.requestState);
      expect(otherBare.git(['tag', '--list', 'v1.0.0']).trim()).toBe('');

      // Restore original remote and redeem a fresh matching approval -> succeeds.
      repo.git(['remote', 'set-url', 'origin', bare.dir]);
      const freshCtx = createMockContext();
      const freshAsked = await expectInputRequired(() =>
        pushRemote(
          {
            path: repo.dir,
            remote: 'origin',
            tag: 'v1.0.0',
            force: 'always',
          },
          freshCtx,
        ),
      );
      const freshKey = `confirm/${freshAsked.requestState as string}`;
      const freshRecord = await freshCtx.state.get(freshKey);

      const confirmCtx = createMockContext({
        inputResponses: { confirm: { action: 'accept', content: { confirm: true } } },
        requestState: freshAsked.requestState,
      });
      await confirmCtx.state.set(freshKey, freshRecord);

      const pushed = await pushRemote(
        {
          path: repo.dir,
          remote: 'origin',
          tag: 'v1.0.0',
          force: 'always',
        },
        confirmCtx,
      );
      expect(pushed.updates).toMatchObject([
        { localRef: 'refs/tags/v1.0.0', remoteRef: 'refs/tags/v1.0.0', result: 'forced' },
      ]);
      expect(bare.git(['rev-parse', 'refs/tags/v1.0.0']).trim()).toBe(c3);
    });

    it('pushRemote tag delete under GIT_ELICIT_CONFIRMATION enforces elicitation, surfaces tag fallbackHint, and handles decline and accept', async () => {
      const bare = await makeRepo({ bare: true });
      const repo = await makeRepo();
      repo.git(['remote', 'add', 'origin', bare.dir]);
      repo.git(['push', '-u', 'origin', 'main']);
      repo.git(['tag', 'v1.0.0']);
      repo.git(['push', 'origin', 'refs/tags/v1.0.0:refs/tags/v1.0.0']);

      initServerConfig({ GIT_ELICIT_CONFIRMATION: 'true' });

      const round1Ctx = createMockContext();
      const reqSpy = vi.spyOn(round1Ctx, 'requestInput');
      const asked = await expectInputRequired(() =>
        pushRemote(
          {
            path: repo.dir,
            remote: 'origin',
            tag: 'v1.0.0',
            delete: true,
          },
          round1Ctx,
        ),
      );

      const fallbackHint = reqSpy.mock.calls[0]?.[1]?.fallbackHint;
      expect(fallbackHint).toContain('--delete --end-of-options');
      expect(fallbackHint).toContain("'refs/tags/v1.0.0'");

      const stateKey = `confirm/${asked.requestState as string}`;
      const record = await round1Ctx.state.get(stateKey);

      // Decline throws confirmation_declined and leaves remote tag intact.
      const declineCtx = createMockContext({
        inputResponses: { confirm: { action: 'decline' } },
        requestState: asked.requestState,
      });
      await declineCtx.state.set(stateKey, record);

      await expect(
        pushRemote(
          {
            path: repo.dir,
            remote: 'origin',
            tag: 'v1.0.0',
            delete: true,
          },
          declineCtx,
        ),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'confirmation_declined' },
      });
      expect(bare.git(['tag', '--list', 'v1.0.0']).trim()).toBe('v1.0.0');

      // Fresh elicitation + accept deletes the remote tag.
      const askAgainCtx = createMockContext();
      const asked2 = await expectInputRequired(() =>
        pushRemote(
          {
            path: repo.dir,
            remote: 'origin',
            tag: 'v1.0.0',
            delete: true,
          },
          askAgainCtx,
        ),
      );
      const stateKey2 = `confirm/${asked2.requestState as string}`;
      const record2 = await askAgainCtx.state.get(stateKey2);

      const acceptCtx = createMockContext({
        inputResponses: { confirm: { action: 'accept', content: { confirm: true } } },
        requestState: asked2.requestState,
      });
      await acceptCtx.state.set(stateKey2, record2);

      const deleted = await pushRemote(
        {
          path: repo.dir,
          remote: 'origin',
          tag: 'v1.0.0',
          delete: true,
        },
        acceptCtx,
      );
      expect(deleted.updates).toEqual([{ remoteRef: 'refs/tags/v1.0.0', result: 'deleted' }]);
      expect(bare.git(['tag', '--list', 'v1.0.0']).trim()).toBe('');
    });

    it('gitPushTool input schema carries tag with leading-dash/+ safety in both standard and GIT_ELICIT_CONFIRMATION modes', async () => {
      for (const elicit of ['false', 'true'] as const) {
        vi.stubEnv('GIT_ELICIT_CONFIRMATION', elicit);
        vi.resetModules();
        const { gitPushTool } = await import('@/mcp-server/tools/definitions/git-push.tool.js');
        const shapeKeys = Object.keys(gitPushTool.input.shape);
        expect(shapeKeys).toContain('tag');
        if (elicit === 'true') {
          expect(shapeKeys).not.toContain('confirmed');
        } else {
          expect(shapeKeys).toContain('confirmed');
        }

        expect(gitPushTool.input.safeParse({ tag: 'v1.2.3' }).success).toBe(true);
        expect(gitPushTool.input.parse({ tag: '   ' }).tag).toBeUndefined();
        for (const bad of ['-f', '--delete', '+v1.2.3', 'v1 2', 'v1\n2']) {
          expect(gitPushTool.input.safeParse({ tag: bad }).success, `${elicit}: ${bad}`).toBe(
            false,
          );
        }
      }
      vi.resetModules();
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
