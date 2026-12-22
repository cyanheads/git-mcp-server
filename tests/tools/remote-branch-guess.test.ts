/**
 * @fileoverview Real-git contract tests for names git guesses from
 * remote-tracking branches: `git_switch` captures against the ref git checks
 * out, and `git_switch` and `git_worktree` answer a name several remotes share
 * with `ambiguous_branch` and a call that works.
 * @module tests/tools/remote-branch-guess.test
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetServerConfig } from '@/config/server-config.js';
import { gitSwitchTool } from '@/mcp-server/tools/definitions/git-switch.tool.js';
import { gitWorktreeTool } from '@/mcp-server/tools/definitions/git-worktree.tool.js';
import { initGitRunner } from '@/services/git/git-runner.js';
import { resetWorkingDirectory } from '@/services/git/working-directory.js';
import { createTempDir, createTempGitRepo, type TempGitRepo } from '../helpers/git-test-repo.js';
import { type ContractResult, errorOf, structuredOf, textOf } from '../helpers/tool-result.js';

describe('Names guessed from remote-tracking branches (real git)', () => {
  let repo: TempGitRepo;
  let source: TempGitRepo;

  beforeAll(async () => {
    await initGitRunner();
  });

  /**
   * `repo` ignores `.env` and tracks `topic` from every remote in `remotes`,
   * where only the last remote's `topic` commits `.env`, naming that remote.
   */
  beforeEach(async () => {
    vi.stubEnv('GIT_SIGN_COMMITS', 'false');
    resetServerConfig();
    resetWorkingDirectory();
    source = await createTempGitRepo();
    repo = await createTempGitRepo();
    await fs.writeFile(path.join(repo.dir, '.git/info/exclude'), '.env\n');
    source.git(['branch', 'topic']);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    resetServerConfig();
    resetWorkingDirectory();
    await Promise.all([repo.cleanup(), source.cleanup()]);
  });

  async function addRemotes(...remotes: string[]): Promise<void> {
    const last = remotes.at(-1);
    for (const remote of remotes) {
      if (remote === last) {
        source.git(['checkout', '-q', 'topic']);
        await source.commitFile('.env', `FROM=${remote}\n`, 'feat: env');
      }
      repo.git(['remote', 'add', remote, source.dir]);
      repo.git(['fetch', '-q', remote]);
    }
  }

  /** Asserts the switch pinned the ignored `.env` it overwrote. */
  function expectEnvCaptured(result: ContractResult): void {
    const recovery = structuredOf(result).recovery as
      | Array<{ hash: string; paths?: string[] }>
      | undefined;
    expect(recovery?.[0]?.paths).toEqual(['.env']);
    expect(repo.git(['show', `${recovery?.[0]?.hash}:.env`])).toBe('MINE=1\n');
    expect(textOf(result)).toContain(recovery?.[0]?.hash);
  }

  describe('the capture before git_switch', () => {
    it.each([
      ['upstream', 'upstream'],
      ['a remote named with a slash', 'team/fork'],
    ])('follows checkout.defaultRemote to %s', async (_label, remote) => {
      await addRemotes('origin', remote);
      repo.git(['config', 'checkout.defaultRemote', remote]);
      await repo.writeFile('.env', 'MINE=1\n');

      const res = await runToolContract(gitSwitchTool, { path: repo.dir, target: 'topic' });
      expect(res.isError).not.toBe(true);
      expect(structuredOf(res)).toMatchObject({ branch: 'topic', upstream: `${remote}/topic` });
      expect(await fs.readFile(path.join(repo.dir, '.env'), 'utf8')).toBe(`FROM=${remote}\n`);
      expectEnvCaptured(res);
    });

    it.each([
      ['a remote named with a slash', 'team/fork', []],
      [
        'a fetch refspec outside refs/remotes',
        'mirror',
        ['config', 'remote.mirror.fetch', '+refs/heads/*:refs/copies/mirror/*'],
      ],
    ])('follows the only match, on %s', async (_label, remote, config) => {
      source.git(['checkout', '-q', 'topic']);
      await source.commitFile('.env', `FROM=${remote}\n`, 'feat: env');
      repo.git(['remote', 'add', remote, source.dir]);
      if (config.length > 0) repo.git(config);
      repo.git(['fetch', '-q', remote]);
      await repo.writeFile('.env', 'MINE=1\n');

      const res = await runToolContract(gitSwitchTool, { path: repo.dir, target: 'topic' });
      expect(res.isError).not.toBe(true);
      expect(await fs.readFile(path.join(repo.dir, '.env'), 'utf8')).toBe(`FROM=${remote}\n`);
      expectEnvCaptured(res);
    });

    it('takes the local branch over a remote one, and captures nothing it does not overwrite', async () => {
      await addRemotes('origin', 'upstream');
      repo.git(['branch', 'topic']);
      await repo.writeFile('.env', 'MINE=1\n');
      const res = await runToolContract(gitSwitchTool, { path: repo.dir, target: 'topic' });
      expect(res.isError).not.toBe(true);
      expect(structuredOf(res)).not.toHaveProperty('recovery');
      expect(await fs.readFile(path.join(repo.dir, '.env'), 'utf8')).toBe('MINE=1\n');
    });
  });

  describe('git_switch to a name several remotes share', () => {
    it('returns ambiguous_branch with candidates, and the recovery call works for each', async () => {
      await addRemotes('origin', 'team/fork', 'upstream');
      const res = await runToolContract(gitSwitchTool, { path: repo.dir, target: 'topic' });
      expect(res.isError).toBe(true);
      expect(errorOf(res)).toMatchObject({
        code: JsonRpcErrorCode.Conflict,
        message:
          'No local branch is named "topic", and 3 remote-tracking branches match it: "origin/topic", "team/fork/topic", "upstream/topic".',
        data: {
          reason: 'ambiguous_branch',
          target: 'topic',
          candidates: ['origin/topic', 'team/fork/topic', 'upstream/topic'],
          recovery: {
            hint: 'Call git_switch again with the same target plus create: true, startPoint set to one of data.candidates, and track: true; that creates the local branch from the one you pick.',
          },
        },
      });
      expect(textOf(res)).toContain('team/fork/topic');

      repo.git(['config', 'branch.autoSetupMerge', 'false']);
      for (const startPoint of ['origin/topic', 'team/fork/topic', 'upstream/topic']) {
        const retry = await runToolContract(gitSwitchTool, {
          path: repo.dir,
          target: 'topic',
          create: true,
          startPoint,
          track: true,
        });
        expect(retry.isError).not.toBe(true);
        expect(structuredOf(retry)).toMatchObject({ branch: 'topic', upstream: startPoint });
        repo.git(['checkout', '-q', 'main']);
        repo.git(['branch', '-qD', 'topic']);
      }
    });

    it('offers candidates that resolve when a tag or branch shares the short name', async () => {
      await addRemotes('origin', 'upstream');
      repo.git(['tag', 'origin/topic']);
      const res = await runToolContract(gitSwitchTool, { path: repo.dir, target: 'topic' });
      expect(errorOf(res).data?.candidates).toEqual(['remotes/origin/topic', 'upstream/topic']);
      const retry = await runToolContract(gitSwitchTool, {
        path: repo.dir,
        target: 'topic',
        create: true,
        startPoint: 'remotes/origin/topic',
        track: true,
      });
      expect(retry.isError).not.toBe(true);
      expect(repo.git(['config', 'branch.topic.remote']).trim()).toBe('origin');
    });

    it('answers a checkout.defaultRemote without the branch the same way', async () => {
      await addRemotes('origin', 'upstream');
      repo.git(['config', 'checkout.defaultRemote', 'elsewhere']);
      const res = await runToolContract(gitSwitchTool, { path: repo.dir, target: 'topic' });
      expect(errorOf(res).data?.reason).toBe('ambiguous_branch');
    });

    it('keeps branch_not_found for a name no remote has and for a remote-tracking name', async () => {
      await addRemotes('origin', 'upstream');
      for (const target of ['nowhere', 'origin/topic']) {
        const res = await runToolContract(gitSwitchTool, { path: repo.dir, target });
        expect(errorOf(res)).toMatchObject({
          code: JsonRpcErrorCode.NotFound,
          data: {
            reason: 'branch_not_found',
            recovery: {
              hint: expect.stringContaining(
                "git_switch { target: 'topic', create: true, startPoint: 'origin/topic', track: true }",
              ),
            },
          },
        });
      }
    });

    it.each([
      ['detach', { target: 'topic', detach: true }, 'Detach target "topic"'],
      ['startPoint', { target: 'new', create: true, startPoint: 'topic' }, 'Start point "topic"'],
    ])('names the matching branches when %s takes the bare name', async (_label, args, subject) => {
      await addRemotes('origin', 'upstream');
      const res = await runToolContract(gitSwitchTool, { path: repo.dir, ...args });
      expect(errorOf(res)).toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        message: `${subject} does not resolve to a commit; remote-tracking branches "origin/topic", "upstream/topic" match it.`,
        data: {
          reason: 'ref_not_found',
          ref: 'topic',
          candidates: ['origin/topic', 'upstream/topic'],
        },
      });
      const missing = await runToolContract(gitSwitchTool, {
        path: repo.dir,
        target: 'nowhere',
        detach: true,
      });
      expect(errorOf(missing).message).toBe(
        'Detach target "nowhere" does not resolve to a commit.',
      );
      expect(errorOf(missing).data).not.toHaveProperty('candidates');
    });
  });

  describe('git_worktree add of a name several remotes share', () => {
    it('returns ambiguous_branch, and the recovery call works', async () => {
      await addRemotes('origin', 'upstream');
      const base = await createTempDir();
      try {
        const worktreePath = path.join(base.dir, 'lane');
        const res = await runToolContract(gitWorktreeTool, {
          path: repo.dir,
          mode: 'add',
          worktreePath,
          commitish: 'topic',
        });
        expect(errorOf(res)).toMatchObject({
          code: JsonRpcErrorCode.Conflict,
          data: {
            reason: 'ambiguous_branch',
            target: 'topic',
            candidates: ['origin/topic', 'upstream/topic'],
          },
        });
        await expect(fs.stat(worktreePath)).rejects.toThrow();

        const other = await runToolContract(gitWorktreeTool, {
          path: repo.dir,
          mode: 'add',
          worktreePath,
          commitish: 'topic',
          branch: 'lane',
        });
        expect(errorOf(other).data).toMatchObject({
          reason: 'ref_not_found',
          ref: 'topic',
          candidates: ['origin/topic', 'upstream/topic'],
        });

        const retry = await runToolContract(gitWorktreeTool, {
          path: repo.dir,
          mode: 'add',
          worktreePath,
          branch: 'topic',
          commitish: 'upstream/topic',
        });
        expect(retry.isError).not.toBe(true);
        expect(structuredOf(retry)).toMatchObject({ worktree: { branch: 'topic' } });
      } finally {
        await base.cleanup();
      }
    });
  });
});
