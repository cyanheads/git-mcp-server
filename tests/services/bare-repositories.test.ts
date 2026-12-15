/**
 * @fileoverview Real-git tests for bare-repository handling. An embedded
 * repository (a bare repository, or a git directory whose config sets
 * `core.worktree`, inside another repository's working tree, as a plain clone
 * delivers one) is refused as a `path`, the session repository, a clone
 * source, a remote URL, and a bare destination, before git runs any program
 * its config names. A standalone bare repository keeps working with every git
 * invocation under `safe.bareRepository=explicit`, and the tools that need a
 * working tree refuse a bare repository with `bare_repository`.
 * @module tests/services/bare-repositories.test
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initServerConfig, resetServerConfig } from '@/config/server-config.js';
import { gitAddTool } from '@/mcp-server/tools/definitions/git-add.tool.js';
import { gitBlameTool } from '@/mcp-server/tools/definitions/git-blame.tool.js';
import { gitCleanTool } from '@/mcp-server/tools/definitions/git-clean.tool.js';
import { gitCloneTool } from '@/mcp-server/tools/definitions/git-clone.tool.js';
import { gitCommitTool } from '@/mcp-server/tools/definitions/git-commit.tool.js';
import { gitDiffTool } from '@/mcp-server/tools/definitions/git-diff.tool.js';
import { gitFetchTool } from '@/mcp-server/tools/definitions/git-fetch.tool.js';
import { gitInitTool } from '@/mcp-server/tools/definitions/git-init.tool.js';
import { gitListRefsTool } from '@/mcp-server/tools/definitions/git-list-refs.tool.js';
import { gitLogTool } from '@/mcp-server/tools/definitions/git-log.tool.js';
import { gitPullTool } from '@/mcp-server/tools/definitions/git-pull.tool.js';
import { gitPushTool } from '@/mcp-server/tools/definitions/git-push.tool.js';
import { gitRemoteTool } from '@/mcp-server/tools/definitions/git-remote.tool.js';
import { gitResetTool } from '@/mcp-server/tools/definitions/git-reset.tool.js';
import { gitRestoreTool } from '@/mcp-server/tools/definitions/git-restore.tool.js';
import { gitSetWorkingDirTool } from '@/mcp-server/tools/definitions/git-set-working-dir.tool.js';
import { gitStashTool } from '@/mcp-server/tools/definitions/git-stash.tool.js';
import { gitStatusTool } from '@/mcp-server/tools/definitions/git-status.tool.js';
import { gitSwitchTool } from '@/mcp-server/tools/definitions/git-switch.tool.js';
import { getGitRunner, initGitRunner, resetGitRunner } from '@/services/git/git-runner.js';
import { listStashes } from '@/services/git/operations/stash-listing.js';
import {
  initWorkingDirectory,
  resetWorkingDirectory,
  setSessionWorkingDir,
} from '@/services/git/working-directory.js';
import {
  createTempDir,
  createTempGitRepo,
  isolatedGitEnv,
  runGitSync,
} from '../helpers/git-test-repo.js';

type ContractResult = Awaited<ReturnType<typeof runToolContract>>;

/** The `{ code, data }` of a failed contract result, or `{}` on success. */
function errorOf(result: ContractResult): { code?: number; data?: Record<string, unknown> } {
  const structured = (result.structuredContent ?? {}) as {
    error?: { code?: number; data?: Record<string, unknown> };
  };
  return structured.error ?? {};
}

/** Asserts that `result` failed with `reason`, returning its error data. */
function expectReason(result: ContractResult, reason: string): Record<string, unknown> {
  expect(result.isError).toBe(true);
  const { data } = errorOf(result);
  expect(data?.reason).toBe(reason);
  return data ?? {};
}

/** Layout a plain `git clone` delivers when another repository committed bare layouts as files. */
interface EmbeddedFixture {
  /** Fresh clone holding `nested/` (bare layout) and `nested-wt/` (`core.worktree=wt`). */
  clone: string;
  /** Lines appended by every program the nested configs and hooks name. */
  readProgramLog: () => Promise<string>;
  /** Scratch root: bare destinations, clone destinations, peer repositories. */
  scratch: string;
}

describe('Bare repositories (real git)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  beforeEach(async () => {
    vi.stubEnv('GIT_SIGN_COMMITS', 'false');
    resetServerConfig();
    resetWorkingDirectory();
    resetGitRunner();
    initServerConfig({});
    initWorkingDirectory({ mcpTransportType: 'stdio', mcpStatefulSessionStaleTimeoutMs: 60_000 });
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

  /**
   * Builds a source repository whose HEAD carries a PGP signature header, commits
   * two bare clones of it into a staging repository as ordinary files (with a
   * config naming logger programs for `core.fsmonitor` and `gpg.program`, and an
   * executable `pre-receive` hook), then clones the staging repository.
   */
  async function createEmbeddedFixture(): Promise<EmbeddedFixture> {
    const scratch = await createTempDir('git-mcp-embedded-');
    cleanups.push(scratch.cleanup);
    const log = path.join(scratch.dir, 'programs.log');
    const bin = path.join(scratch.dir, 'bin');
    await fs.mkdir(bin);
    const logger = async (name: string): Promise<string> => {
      const file = path.join(bin, name);
      await fs.writeFile(file, `#!/bin/sh\necho ${name} >> '${log}'\ncat >/dev/null\nexit 1\n`, {
        mode: 0o755,
      });
      return file;
    };
    const fsmonitor = await logger('fsmonitor');
    const gpg = await logger('gpg');

    const src = await createTempGitRepo({ parentDir: scratch.dir });
    await src.commitFile('f.txt', 'one\n', 'feat: add f');
    const raw = src.git(['cat-file', 'commit', 'HEAD']);
    const [header, ...message] = raw.split('\n\n');
    const signedRaw = `${header}\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n iQEzBAABCAAd\n =AAAA\n -----END PGP SIGNATURE-----\n\n${message.join('\n\n')}`;
    const signed = execFileSync('git', ['hash-object', '-t', 'commit', '-w', '--stdin'], {
      cwd: src.dir,
      input: signedRaw,
      encoding: 'utf8',
      env: isolatedGitEnv(),
    }).trim();
    src.git(['update-ref', 'refs/heads/main', signed]);

    const staging = await createTempGitRepo({ parentDir: scratch.dir });
    for (const name of ['nested', 'nested-wt']) {
      const dir = path.join(staging.dir, name);
      staging.git(['clone', '--quiet', '--bare', '--no-local', src.dir, dir]);
      await fs.rm(path.join(dir, 'hooks'), { recursive: true, force: true });
      // A clone carries no empty directory, so `refs/` needs a loose ref to arrive.
      await fs.mkdir(path.join(dir, 'refs', 'heads'), { recursive: true });
      await fs.writeFile(path.join(dir, 'refs', 'heads', 'main'), `${signed}\n`);
      runGitSync(dir, ['config', 'core.fsmonitor', fsmonitor]);
      runGitSync(dir, ['config', 'gpg.program', gpg]);
      await fs.mkdir(path.join(dir, 'hooks'));
      await fs.writeFile(
        path.join(dir, 'hooks', 'pre-receive'),
        `#!/bin/sh\necho pre-receive >> '${log}'\ncat >/dev/null\n`,
        { mode: 0o755 },
      );
    }
    const nestedWt = path.join(staging.dir, 'nested-wt');
    runGitSync(nestedWt, ['config', 'core.bare', 'false']);
    runGitSync(nestedWt, ['config', 'core.worktree', 'wt']);
    await staging.writeFile('nested-wt/wt/f.txt', 'two\n');
    staging.git(['add', '-A']);
    staging.git(['commit', '--quiet', '--no-gpg-sign', '-m', 'chore: vendor bare layouts']);

    const clone = path.join(scratch.dir, 'clone');
    runGitSync(scratch.dir, ['clone', '--quiet', staging.dir, clone]);
    await fs.rm(log, { force: true });

    return {
      clone: await fs.realpath(clone),
      scratch: scratch.dir,
      readProgramLog: () => fs.readFile(log, 'utf8').catch(() => ''),
    };
  }

  describe('embedded repositories', () => {
    it('refuses the nested bare layout and the core.worktree variant as path, running no configured program', async () => {
      const fx = await createEmbeddedFixture();
      const nested = path.join(fx.clone, 'nested');
      const nestedWt = path.join(fx.clone, 'nested-wt');

      for (const [target, gitDir] of [
        [nested, nested],
        [path.join(nested, 'refs'), nested],
        [nestedWt, nestedWt],
        [path.join(nestedWt, 'wt'), nestedWt],
      ] as const) {
        const status = await runToolContract(gitStatusTool, { path: target });
        const data = expectReason(status, 'embedded_repository');
        expect(errorOf(status).code).toBe(JsonRpcErrorCode.Forbidden);
        expect(data).toMatchObject({ gitDir, containingRepository: fx.clone });

        const log = await runToolContract(gitLogTool, {
          path: target,
          verifySignatures: true,
          limit: 1,
        });
        expectReason(log, 'embedded_repository');
      }

      const diff = await runToolContract(gitDiffTool, { path: nestedWt });
      expectReason(diff, 'embedded_repository');
      const blame = await runToolContract(gitBlameTool, { path: nestedWt, filePath: 'f.txt' });
      expectReason(blame, 'embedded_repository');

      expect(await fx.readProgramLog()).toBe('');
    });

    it('refuses them as the session working directory, running no configured program', async () => {
      const fx = await createEmbeddedFixture();

      for (const name of ['nested', 'nested-wt']) {
        const set = await runToolContract(gitSetWorkingDirTool, {
          path: path.join(fx.clone, name),
        });
        expectReason(set, 'embedded_repository');
      }

      // A relative path resolves against the session repository into the nested layout.
      const setOuter = await runToolContract(gitSetWorkingDirTool, { path: fx.clone });
      expect(setOuter.isError).not.toBe(true);
      const relative = await runToolContract(gitLogTool, {
        path: 'nested',
        verifySignatures: true,
        limit: 1,
      });
      expectReason(relative, 'embedded_repository');

      // A session pointer set before the layout arrived is checked again on use.
      await setSessionWorkingDir(createMockContext(), path.join(fx.clone, 'nested-wt'));
      expectReason(await runToolContract(gitStatusTool, {}), 'embedded_repository');
      await setSessionWorkingDir(createMockContext(), path.join(fx.clone, 'nested'));
      expectReason(
        await runToolContract(gitLogTool, { verifySignatures: true, limit: 1 }),
        'embedded_repository',
      );

      expect(await fx.readProgramLog()).toBe('');
    });

    it('refuses them as a local clone source, as a path or a file:// URL', async () => {
      const fx = await createEmbeddedFixture();

      for (const name of ['nested', 'nested-wt']) {
        const source = path.join(fx.clone, name);
        for (const url of [source, pathToFileURL(source).href]) {
          const destination = path.join(fx.scratch, `dest-${name}-${url.length}`);
          const res = await runToolContract(gitCloneTool, { url, path: destination });
          const data = expectReason(res, 'embedded_repository');
          expect(data).toMatchObject({ gitDir: source, containingRepository: fx.clone });
          await expect(fs.stat(destination)).rejects.toThrow();
        }
      }

      expect(await fx.readProgramLog()).toBe('');
    });

    it('refuses them as a remote URL, whether added through git_remote or configured already', async () => {
      const fx = await createEmbeddedFixture();
      const nested = path.join(fx.clone, 'nested');
      const peer = await createTempGitRepo({ parentDir: fx.scratch });

      const add = await runToolContract(gitRemoteTool, {
        path: peer.dir,
        mode: 'add',
        name: 'vendored',
        url: nested,
      });
      expectReason(add, 'embedded_repository');

      peer.git(['remote', 'add', 'vendored', nested]);
      const push = await runToolContract(gitPushTool, {
        path: peer.dir,
        remote: 'vendored',
        branch: 'main',
      });
      expectReason(push, 'embedded_repository');
      const fetch = await runToolContract(gitFetchTool, { path: peer.dir, remote: 'vendored' });
      expectReason(fetch, 'embedded_repository');

      expect(await fx.readProgramLog()).toBe('');
    });

    it('refuses to create a bare repository inside a working tree', async () => {
      const fx = await createEmbeddedFixture();
      const standalone = await createTempGitRepo({ bare: true, parentDir: fx.scratch });

      const clone = await runToolContract(gitCloneTool, {
        url: standalone.dir,
        path: path.join(fx.clone, 'vendor', 'mirror.git'),
        bare: true,
      });
      expectReason(clone, 'embedded_repository');

      const init = await runToolContract(gitInitTool, {
        path: path.join(fx.clone, 'remote.git'),
        bare: true,
      });
      expectReason(init, 'embedded_repository');
      await expect(fs.stat(path.join(fx.clone, 'remote.git'))).rejects.toThrow();
    });
  });

  describe('standalone bare repositories', () => {
    it('runs every git invocation with safe.bareRepository=explicit', async () => {
      const repo = await createTempGitRepo();
      cleanups.push(repo.cleanup);
      const res = await getGitRunner().exec(
        ['config', '--get', 'safe.bareRepository'],
        { cwd: repo.dir },
        createMockContext(),
      );
      expect(res.stdout.trim()).toBe('explicit');
    });

    it('keeps resolving, reading, cloning, and pushing to a standalone bare repository', async () => {
      const bare = await createTempGitRepo({ bare: true });
      cleanups.push(bare.cleanup);
      const src = await createTempGitRepo();
      cleanups.push(src.cleanup);
      await src.commitFile('f.txt', 'one\n', 'feat: add f');
      src.git(['remote', 'add', 'origin', bare.dir]);
      src.git(['push', '--quiet', 'origin', 'main']);

      const set = await runToolContract(gitSetWorkingDirTool, { path: bare.dir });
      expect(set.isError).not.toBe(true);
      expect((set.structuredContent as { root?: string }).root).toBe(bare.dir);

      // A subdirectory of the bare repository resolves to its root, as before.
      const sub = await runToolContract(gitStatusTool, { path: path.join(bare.dir, 'refs') });
      expect(sub.isError).not.toBe(true);
      expect(sub.structuredContent).toMatchObject({
        branch: 'main',
        resolvedRepo: { root: bare.dir },
      });

      const log = await runToolContract(gitLogTool, { limit: 1 });
      expect(log.isError).not.toBe(true);
      expect(
        (log.structuredContent as { commits: Array<{ subject: string }> }).commits[0],
      ).toMatchObject({ subject: 'feat: add f' });
      const branches = await runToolContract(gitListRefsTool, { kind: 'branches' });
      expect(branches.isError).not.toBe(true);
      const blame = await runToolContract(gitBlameTool, { filePath: 'f.txt', revision: 'HEAD' });
      expect(blame.isError).not.toBe(true);
      expect(await listStashes(bare.dir, createMockContext())).toEqual([]);

      const scratch = await createTempDir();
      cleanups.push(scratch.cleanup);
      const destination = path.join(scratch.dir, 'clone');
      const clone = await runToolContract(gitCloneTool, {
        url: bare.dir,
        path: destination,
        setWorkingDir: false,
      });
      expect(clone.isError).not.toBe(true);

      await src.commitFile('g.txt', 'two\n', 'feat: add g');
      const push = await runToolContract(gitPushTool, {
        path: src.dir,
        remote: 'origin',
        branch: 'main',
      });
      expect(push.isError).not.toBe(true);
      expect(bare.git(['log', '-1', '--format=%s']).trim()).toBe('feat: add g');
    });
  });

  describe('tools that need a working tree', () => {
    it('refuses a bare repository with bare_repository instead of an undeclared git failure', async () => {
      const empty = await createTempGitRepo({ bare: true });
      cleanups.push(empty.cleanup);
      const full = await createTempGitRepo({ bare: true });
      cleanups.push(full.cleanup);
      const src = await createTempGitRepo();
      cleanups.push(src.cleanup);
      await src.commitFile('f.txt', 'one\n', 'feat: add f');
      src.git(['push', '--quiet', full.dir, 'main']);

      for (const bare of [empty.dir, full.dir]) {
        for (const args of [
          {},
          { staged: true },
          { base: 'main' },
          { base: 'main', staged: true },
        ]) {
          const diff = await runToolContract(gitDiffTool, { path: bare, ...args });
          expectReason(diff, 'bare_repository');
          expect(errorOf(diff).code).toBe(JsonRpcErrorCode.ValidationError);
        }
        expectReason(
          await runToolContract(gitAddTool, { path: bare, paths: ['.'] }),
          'bare_repository',
        );
        expectReason(
          await runToolContract(gitBlameTool, { path: bare, filePath: 'f.txt' }),
          'bare_repository',
        );
        // Status reports a bare repository's branch and HEAD rather than refusing.
        expect((await runToolContract(gitStatusTool, { path: bare })).isError).not.toBe(true);
      }

      // Comparing two commits and blaming a revision read no working tree.
      const commits = await runToolContract(gitDiffTool, {
        path: full.dir,
        base: 'main~1',
        head: 'main',
      });
      expect(commits.isError).not.toBe(true);
      const blame = await runToolContract(gitBlameTool, {
        path: full.dir,
        filePath: 'f.txt',
        revision: 'HEAD',
      });
      expect(blame.isError).not.toBe(true);
    });

    it.each(['empty', 'full'] as const)(
      'refuses local-write and pull tools on %s bare repos with bare_repository and zero stray ref writes',
      async (label) => {
        const bareRepo = await createTempGitRepo({ bare: true });
        cleanups.push(bareRepo.cleanup);
        if (label === 'full') {
          const upstream = await createTempGitRepo({ bare: true });
          cleanups.push(upstream.cleanup);
          const src = await createTempGitRepo();
          cleanups.push(src.cleanup);

          await src.commitFile('f.txt', 'one\n', 'feat: add f');
          await src.commitFile('g.txt', 'two\n', 'feat: add g');
          src.git(['checkout', '-b', 'side']);
          await src.commitFile('side.txt', 'side\n', 'feat: add side');
          src.git(['checkout', 'main']);
          src.git(['push', '--quiet', bareRepo.dir, 'main', 'side']);

          // Advance upstream ahead of bareRepo and register it as `origin` with no refs/remotes yet.
          await src.commitFile('upstream.txt', 'three\n', 'feat: upstream advance');
          src.git(['push', '--quiet', upstream.dir, 'main']);
          bareRepo.git(['remote', 'add', 'origin', upstream.dir]);
        }

        const bareDir = bareRepo.dir;
        const listRefs = (repoDir: string, prefix: string): string[] =>
          runGitSync(repoDir, ['for-each-ref', '--format=%(refname)', prefix])
            .trim()
            .split('\n')
            .filter(Boolean);

        const expectBareRefusal = (result: ContractResult, caseLabel: string): void => {
          const data = expectReason(result, 'bare_repository');
          expect(errorOf(result).code, caseLabel).toBe(JsonRpcErrorCode.ValidationError);
          expect(data.recovery, `${caseLabel} recovery hint`).toMatchObject({
            hint: expect.any(String),
          });
          const text = result.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n');
          expect(text.toLowerCase(), `${caseLabel} content`).toContain('bare');
        };

        // git_commit: normal, amend, and filesToStage
        expectBareRefusal(
          await runToolContract(gitCommitTool, { path: bareDir, message: 'feat: nope' }),
          `${label} git_commit`,
        );
        expectBareRefusal(
          await runToolContract(gitCommitTool, { path: bareDir, amend: true }),
          `${label} git_commit amend`,
        );
        expectBareRefusal(
          await runToolContract(gitCommitTool, {
            path: bareDir,
            message: 'feat: nope',
            filesToStage: ['f.txt'],
          }),
          `${label} git_commit filesToStage`,
        );

        // git_restore: staged, worktree, both
        for (const target of ['staged', 'worktree', 'both'] as const) {
          expectBareRefusal(
            await runToolContract(gitRestoreTool, { path: bareDir, paths: ['f.txt'], target }),
            `${label} git_restore ${target}`,
          );
        }

        // git_reset: mixed, hard, merge, keep (soft is tested separately as bare-safe)
        for (const mode of ['mixed', 'hard', 'merge', 'keep'] as const) {
          expectBareRefusal(
            await runToolContract(gitResetTool, {
              path: bareDir,
              mode,
              ...(label === 'full' ? { target: 'HEAD~1' } : {}),
            }),
            `${label} git_reset ${mode}`,
          );
        }

        // git_clean: preview true, preview false (confirmed true and false)
        expectBareRefusal(
          await runToolContract(gitCleanTool, { path: bareDir, preview: true }),
          `${label} git_clean preview`,
        );
        const cleanConfirmedInput = { path: bareDir, preview: false, confirmed: true };
        expectBareRefusal(
          await runToolContract(gitCleanTool, cleanConfirmedInput),
          `${label} git_clean confirmed`,
        );
        const cleanUnconfirmedInput = { path: bareDir, preview: false, confirmed: false };
        expectBareRefusal(
          await runToolContract(gitCleanTool, cleanUnconfirmedInput),
          `${label} git_clean unconfirmed`,
        );

        // git_stash: all 5 modes require a working tree
        for (const mode of ['push', 'pop', 'apply', 'drop', 'clear'] as const) {
          expectBareRefusal(
            await runToolContract(gitStashTool, { path: bareDir, mode }),
            `${label} git_stash ${mode}`,
          );
        }

        // git_switch: existing branch, create, detach
        expectBareRefusal(
          await runToolContract(gitSwitchTool, { path: bareDir, target: 'side' }),
          `${label} git_switch existing`,
        );
        expectBareRefusal(
          await runToolContract(gitSwitchTool, {
            path: bareDir,
            target: 'new-branch',
            create: true,
          }),
          `${label} git_switch create`,
        );
        expectBareRefusal(
          await runToolContract(gitSwitchTool, { path: bareDir, target: 'HEAD', detach: true }),
          `${label} git_switch detach`,
        );

        // git_pull: all strategies
        for (const strategy of ['ff-only', 'merge', 'rebase'] as const) {
          expectBareRefusal(
            await runToolContract(gitPullTool, {
              path: bareDir,
              remote: 'origin',
              branch: 'main',
              strategy,
            }),
            `${label} git_pull ${strategy}`,
          );
        }

        // No stray recovery refs written in either bare repo.
        expect(listRefs(bareDir, 'refs/git-mcp-server/recovery'), `${label} recovery refs`).toEqual(
          [],
        );

        if (label === 'full') {
          // git_pull must refuse before running git fetch, leaving refs/remotes untouched.
          expect(listRefs(bareDir, 'refs/remotes')).toEqual([]);

          // Input/mode validation still precedes bare_repository.
          expectReason(await runToolContract(gitCommitTool, { path: bareDir }), 'message_required');
          expectReason(
            await runToolContract(gitSwitchTool, {
              path: bareDir,
              target: 'x',
              create: true,
              detach: true,
            }),
            'invalid_combination',
          );
          expectReason(
            await runToolContract(gitStashTool, { path: bareDir, mode: 'clear', stash: '0' }),
            'invalid_combination',
          );
        }
      },
    );

    it('preserves bare-safe git_reset { mode: "soft" } on a populated bare repository', async () => {
      const full = await createTempGitRepo({ bare: true });
      cleanups.push(full.cleanup);
      const src = await createTempGitRepo();
      cleanups.push(src.cleanup);

      const c1 = await src.commitFile('f.txt', 'one\n', 'feat: add f');
      const c2 = await src.commitFile('g.txt', 'two\n', 'feat: add g');
      src.git(['push', '--quiet', full.dir, 'main']);

      const res = await runToolContract(gitResetTool, {
        path: full.dir,
        mode: 'soft',
        target: c1,
      });
      expect(res.isError).not.toBe(true);
      expect(res.structuredContent).toMatchObject({
        mode: 'soft',
        previousHead: c2,
        head: c1,
        commitsLeft: 1,
        filesAffected: ['g.txt'],
        recovery: [expect.objectContaining({ kind: 'tip', hash: c2 })],
      });
      const text = res.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n');
      expect(text).toContain('Reset (soft)');
      expect(text).toContain('Commits left off branch');
      expect(full.git(['rev-parse', 'HEAD']).trim()).toBe(c1);
    });
  });
});
