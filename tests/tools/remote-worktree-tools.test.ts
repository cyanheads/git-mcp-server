/**
 * @fileoverview Real-git contract tests for remote, repository lifecycle, and
 * worktree tools: `git_remote`, `git_fetch`, `git_pull`, `git_push`,
 * `git_clone`, `git_init`, and `git_worktree`. Uses real local bare remotes to
 * exercise credential redaction, configured-remote enforcement, divergence and
 * conflict handling, protected-branch confirmation on `remoteBranch`, and
 * dirty worktree recovery capture.
 * @module tests/tools/remote-worktree-tools.test
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetServerConfig } from '@/config/server-config.js';
import { gitCloneTool } from '@/mcp-server/tools/definitions/git-clone.tool.js';
import { gitFetchTool } from '@/mcp-server/tools/definitions/git-fetch.tool.js';
import { gitInitTool } from '@/mcp-server/tools/definitions/git-init.tool.js';
import { gitPullTool } from '@/mcp-server/tools/definitions/git-pull.tool.js';
import { gitPushTool } from '@/mcp-server/tools/definitions/git-push.tool.js';
import { gitRemoteTool } from '@/mcp-server/tools/definitions/git-remote.tool.js';
import { gitWorktreeTool } from '@/mcp-server/tools/definitions/git-worktree.tool.js';
import { initGitRunner } from '@/services/git/git-runner.js';
import { resetWorkingDirectory } from '@/services/git/working-directory.js';
import { createTempDir, createTempGitRepo, type TempGitRepo } from '../helpers/git-test-repo.js';

type ContractResult = Awaited<ReturnType<typeof runToolContract>>;

function getText(content: ReadonlyArray<{ text?: string; type: string }>): string {
  return content
    .filter((b) => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

function getStructured(result: ContractResult): Record<string, unknown> {
  return (result.structuredContent ?? {}) as Record<string, unknown>;
}

function getErrorData(result: ContractResult): {
  code?: number;
  data?: Record<string, unknown>;
  message?: string;
} {
  const err = getStructured(result).error as
    | { code?: number; data?: Record<string, unknown>; message?: string }
    | undefined;
  return err ?? {};
}

describe('Remote, clone/init, and worktree tools (real git)', () => {
  let repo: TempGitRepo;
  const extraCleanups: Array<() => Promise<void>> = [];

  beforeAll(async () => {
    await initGitRunner();
  });

  beforeEach(async () => {
    vi.stubEnv('GIT_SIGN_COMMITS', 'false');
    resetServerConfig();
    resetWorkingDirectory();
    repo = await createTempGitRepo();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    resetServerConfig();
    resetWorkingDirectory();
    await repo.cleanup();
    while (extraCleanups.length > 0) {
      const fn = extraCleanups.pop();
      if (fn) await fn();
    }
  });

  /** Helper creating a local bare remote plus a second peer clone pushing to it. */
  async function setupBareAndPeer(): Promise<{ bare: TempGitRepo; peer: TempGitRepo }> {
    const bare = await createTempGitRepo({ bare: true });
    extraCleanups.push(bare.cleanup);

    repo.git(['remote', 'add', 'origin', bare.dir]);
    repo.git(['push', '-u', 'origin', 'main']);

    const peerParent = await createTempDir('git-mcp-peer-');
    extraCleanups.push(peerParent.cleanup);
    const peerDir = path.join(peerParent.dir, 'peer');
    repo.git(['clone', bare.dir, peerDir]);

    const peerRepo: TempGitRepo = {
      dir: await fs.realpath(peerDir),
      cleanup: async () => {},
      writeFile: async (relPath, content) => {
        const full = path.join(peerDir, relPath);
        await fs.mkdir(path.dirname(full), { recursive: true });
        await fs.writeFile(full, content, 'utf8');
        return full;
      },
      commitFile: async (relPath, content, message) => {
        const full = path.join(peerDir, relPath);
        await fs.mkdir(path.dirname(full), { recursive: true });
        await fs.writeFile(full, content, 'utf8');
        repo.git(['-C', peerDir, 'add', '--', relPath]);
        repo.git(['-C', peerDir, 'commit', '--no-gpg-sign', '-m', message]);
        return repo.git(['-C', peerDir, 'rev-parse', 'HEAD']).trim();
      },
      git: (args) => repo.git(['-C', peerDir, ...args]),
    };
    peerRepo.git(['config', 'user.name', 'Peer User']);
    peerRepo.git(['config', 'user.email', 'peer@example.com']);
    peerRepo.git(['config', 'commit.gpgSign', 'false']);
    peerRepo.git(['config', 'tag.gpgSign', 'false']);

    return { bare, peer: peerRepo };
  }

  // ==========================================================================
  // 1. git_remote
  // ==========================================================================
  describe('git_remote', () => {
    it('supports add, rename, set-url with credential redaction, remove, remote_exists, and remote_not_found', async () => {
      const bare = await createTempGitRepo({ bare: true });
      extraCleanups.push(bare.cleanup);

      // add
      const addRes = await runToolContract(gitRemoteTool, {
        path: repo.dir,
        mode: 'add',
        name: 'upstream',
        url: bare.dir,
      });
      expect(addRes.isError).not.toBe(true);
      expect(getStructured(addRes)).toMatchObject({
        mode: 'add',
        remote: { name: 'upstream', fetchUrl: bare.dir, pushUrl: bare.dir },
      });
      expect(getText(addRes.content)).toContain(`Repository: ${repo.dir}`);

      // remote_exists on duplicate add
      const dupRes = await runToolContract(gitRemoteTool, {
        path: repo.dir,
        mode: 'add',
        name: 'upstream',
        url: bare.dir,
      });
      expect(dupRes.isError).toBe(true);
      expect(getErrorData(dupRes).data?.reason).toBe('remote_exists');

      // rename upstream -> origin
      const renameRes = await runToolContract(gitRemoteTool, {
        path: repo.dir,
        mode: 'rename',
        name: 'upstream',
        newName: 'origin',
      });
      expect(renameRes.isError).not.toBe(true);
      expect(getStructured(renameRes)).toMatchObject({
        mode: 'rename',
        remote: { name: 'origin' },
      });

      // set-url with embedded credentials -> redacted in both structuredContent and content[]
      const setUrlRes = await runToolContract(gitRemoteTool, {
        path: repo.dir,
        mode: 'set-url',
        name: 'origin',
        url: 'https://bot:super-secret-token@example.com/org/repo.git',
      });
      expect(setUrlRes.isError).not.toBe(true);
      const remoteObj = getStructured(setUrlRes).remote as {
        fetchUrl: string;
        pushUrl: string;
      };
      expect(remoteObj.fetchUrl).toBe('https://REDACTED@example.com/org/repo.git');
      expect(remoteObj.pushUrl).toBe('https://REDACTED@example.com/org/repo.git');
      expect(getText(setUrlRes.content)).not.toContain('super-secret-token');
      expect(getText(setUrlRes.content)).toContain('REDACTED@example.com');

      // remove
      const removeRes = await runToolContract(gitRemoteTool, {
        path: repo.dir,
        mode: 'remove',
        name: 'origin',
      });
      expect(removeRes.isError).not.toBe(true);
      expect(getStructured(removeRes)).toMatchObject({
        mode: 'remove',
        removed: { name: 'origin', fetchUrl: 'https://REDACTED@example.com/org/repo.git' },
      });

      // remote_not_found
      const missingRes = await runToolContract(gitRemoteTool, {
        path: repo.dir,
        mode: 'remove',
        name: 'origin',
      });
      expect(missingRes.isError).toBe(true);
      expect(getErrorData(missingRes).data?.reason).toBe('remote_not_found');
    });
  });

  // ==========================================================================
  // 2. git_fetch
  // ==========================================================================
  describe('git_fetch', () => {
    it('reports new, updated, forced, and deleted refs, and rejects raw URLs as remote_not_found', async () => {
      const { bare, peer } = await setupBareAndPeer();

      // Configured-remote-only enforcement: raw local path rejected as remote_not_found.
      const rawUrlRes = await runToolContract(gitFetchTool, {
        path: repo.dir,
        remote: bare.dir,
      });
      expect(rawUrlRes.isError).toBe(true);
      expect(getErrorData(rawUrlRes).data?.reason).toBe('remote_not_found');

      // Peer pushes a new branch + updates main.
      await peer.commitFile('peer-main.txt', 'v1\n', 'feat: peer update on main');
      peer.git(['push', 'origin', 'main']);
      peer.git(['checkout', '-b', 'ephemeral']);
      await peer.commitFile('eph.txt', 'eph\n', 'feat: ephemeral branch');
      peer.git(['push', 'origin', 'ephemeral']);

      const fetch1 = await runToolContract(gitFetchTool, { path: repo.dir, remote: 'origin' });
      expect(fetch1.isError).not.toBe(true);
      const updates1 =
        (getStructured(fetch1).updated as Array<{ change: string; ref: string }>) ?? [];
      expect(updates1).toContainEqual(
        expect.objectContaining({ ref: 'refs/remotes/origin/main', change: 'updated' }),
      );
      expect(updates1).toContainEqual(
        expect.objectContaining({ ref: 'refs/remotes/origin/ephemeral', change: 'new' }),
      );
      expect(getText(fetch1.content)).toContain(`Repository: ${repo.dir}`);

      // Peer force-rewrites ephemeral, then deletes it on a subsequent fetch.
      await peer.writeFile('eph.txt', 'rewritten\n');
      peer.git(['add', 'eph.txt']);
      peer.git(['commit', '--amend', '--no-gpg-sign', '-m', 'feat: rewritten ephemeral']);
      peer.git(['push', '--force', 'origin', 'ephemeral']);

      const fetchForced = await runToolContract(gitFetchTool, {
        path: repo.dir,
        remote: 'origin',
      });
      expect(fetchForced.isError).not.toBe(true);
      expect(getStructured(fetchForced).updated).toContainEqual(
        expect.objectContaining({ ref: 'refs/remotes/origin/ephemeral', change: 'forced' }),
      );

      // Peer deletes ephemeral -> fetch with prune: true reports 'deleted'.
      peer.git(['push', 'origin', '--delete', 'ephemeral']);
      const fetchPrune = await runToolContract(gitFetchTool, {
        path: repo.dir,
        remote: 'origin',
        prune: true,
      });
      expect(fetchPrune.isError).not.toBe(true);
      expect(getStructured(fetchPrune).updated).toContainEqual(
        expect.objectContaining({ ref: 'refs/remotes/origin/ephemeral', change: 'deleted' }),
      );
    });
  });

  // ==========================================================================
  // 3. git_pull
  // ==========================================================================
  describe('git_pull', () => {
    it('supports ff-only, diverged error with ahead/behind, rebase, and merge', async () => {
      const { peer } = await setupBareAndPeer();

      // 1) ff-only fast-forward
      await peer.commitFile('incoming.txt', 'hello\n', 'feat: peer commit 1');
      peer.git(['push', 'origin', 'main']);

      const ffPull = await runToolContract(gitPullTool, { path: repo.dir });
      expect(ffPull.isError).not.toBe(true);
      expect(getStructured(ffPull)).toMatchObject({
        result: 'fast-forward',
        commits: 1,
      });
      expect(getText(ffPull.content)).toContain(`Repository: ${repo.dir}`);

      // 2) Diverged branches: ff-only -> diverged with ahead & behind; rebase -> rebased
      await peer.commitFile('peer-a.txt', 'a\n', 'feat: peer diverge 1');
      peer.git(['push', 'origin', 'main']);
      await repo.commitFile('local-a.txt', 'local\n', 'feat: local diverge 1');

      const divergedRes = await runToolContract(gitPullTool, {
        path: repo.dir,
        strategy: 'ff-only',
      });
      expect(divergedRes.isError).toBe(true);
      const divErr = getErrorData(divergedRes);
      expect(divErr.code).toBe(JsonRpcErrorCode.Conflict);
      expect(divErr.data?.reason).toBe('diverged');
      expect(divErr.data?.ahead).toBe(1);
      expect(divErr.data?.behind).toBe(1);

      const rebasePull = await runToolContract(gitPullTool, {
        path: repo.dir,
        strategy: 'rebase',
      });
      expect(rebasePull.isError).not.toBe(true);
      const rebaseSc = getStructured(rebasePull);
      expect(rebaseSc.result).toBe('rebased');
      expect(rebaseSc.recovery).toBeDefined();

      // Sync peer with repo so we can test strategy: 'merge' cleanly.
      repo.git(['push', 'origin', 'main']);
      peer.git(['pull', '--ff-only', 'origin', 'main']);

      await peer.commitFile('peer-b.txt', 'b\n', 'feat: peer merge side');
      peer.git(['push', 'origin', 'main']);
      await repo.commitFile('local-b.txt', 'lb\n', 'feat: local merge side');

      const mergePull = await runToolContract(gitPullTool, {
        path: repo.dir,
        strategy: 'merge',
      });
      expect(mergePull.isError).not.toBe(true);
      expect(getStructured(mergePull).result).toBe('merged');
    });

    it('returns conflict suggestions matching merge and rebase owners', async () => {
      const { peer } = await setupBareAndPeer();

      await peer.commitFile('conflict.txt', 'peer version\n', 'feat: peer conflict');
      peer.git(['push', 'origin', 'main']);
      await repo.commitFile('conflict.txt', 'local version\n', 'feat: local conflict');

      // Merge pull conflict suggests git_merge
      const mergeConflict = await runToolContract(gitPullTool, {
        path: repo.dir,
        strategy: 'merge',
      });
      expect(mergeConflict.isError).not.toBe(true);
      const mergeConflictSc = getStructured(mergeConflict);
      expect(mergeConflictSc.result).toBe('conflicts');
      expect(
        ((mergeConflictSc.nextToolSuggestions as Array<{ toolName: string }>) ?? []).some(
          (s) => s.toolName === 'git_merge',
        ),
      ).toBe(true);
      repo.git(['merge', '--abort']);

      // Rebase pull conflict suggests git_rebase
      const rebaseConflict = await runToolContract(gitPullTool, {
        path: repo.dir,
        strategy: 'rebase',
      });
      expect(rebaseConflict.isError).not.toBe(true);
      const rebaseConflictSc = getStructured(rebaseConflict);
      expect(rebaseConflictSc.result).toBe('conflicts');
      expect(
        ((rebaseConflictSc.nextToolSuggestions as Array<{ toolName: string }>) ?? []).some(
          (s) => s.toolName === 'git_rebase',
        ),
      ).toBe(true);
      repo.git(['rebase', '--abort']);
    });
  });

  // ==========================================================================
  // 4. git_push
  // ==========================================================================
  describe('git_push', () => {
    it('supports setUpstream, dryRun, tags follow/all, non_fast_forward, lease_rejected, protected remoteBranch check, and protected delete', async () => {
      const { bare, peer } = await setupBareAndPeer();

      // Create feature branch, dryRun first, then push with setUpstream
      repo.git(['checkout', '-b', 'feature']);
      await repo.commitFile('feat.txt', 'feature\n', 'feat: new feature');

      const dryRunRes = await runToolContract(gitPushTool, {
        path: repo.dir,
        remote: 'origin',
        branch: 'feature',
        dryRun: true,
      });
      expect(dryRunRes.isError).not.toBe(true);
      expect(getStructured(dryRunRes).dryRun).toBe(true);
      // Confirm bare remote does NOT have refs/heads/feature yet.
      expect(bare.git(['branch', '--list', 'feature']).trim()).toBe('');

      const pushUp = await runToolContract(gitPushTool, {
        path: repo.dir,
        remote: 'origin',
        branch: 'feature',
        setUpstream: true,
      });
      expect(pushUp.isError).not.toBe(true);
      expect(getStructured(pushUp).upstreamSet).toBe(true);
      expect(getText(pushUp.content)).toContain(`Repository: ${repo.dir}`);

      // Tags: 'follow' pushes annotated reachable tag; 'all' pushes lightweight tag too.
      repo.git(['tag', '-a', 'v1.0.0', '-m', 'Annotated release tag']);
      repo.git(['tag', 'v1.0.0-lw']);

      const pushFollow = await runToolContract(gitPushTool, {
        path: repo.dir,
        remote: 'origin',
        branch: 'feature',
        tags: 'follow',
      });
      expect(pushFollow.isError).not.toBe(true);
      expect(bare.git(['tag', '--list']).trim().split('\n')).toEqual(['v1.0.0']);

      const pushAllTags = await runToolContract(gitPushTool, {
        path: repo.dir,
        remote: 'origin',
        branch: 'feature',
        tags: 'all',
      });
      expect(pushAllTags.isError).not.toBe(true);
      expect(bare.git(['tag', '--list']).trim().split('\n').sort()).toEqual([
        'v1.0.0',
        'v1.0.0-lw',
      ]);

      // non_fast_forward & lease_rejected: peer advances origin/main behind our back
      repo.git(['checkout', 'main']);
      await peer.commitFile('peer-ahead.txt', 'peer\n', 'feat: peer advances main');
      peer.git(['push', 'origin', 'main']);
      await repo.commitFile('local-ahead.txt', 'local\n', 'feat: local diverges main');

      const nffRes = await runToolContract(gitPushTool, {
        path: repo.dir,
        remote: 'origin',
        branch: 'main',
      });
      expect(nffRes.isError).toBe(true);
      expect(getErrorData(nffRes).data?.reason).toBe('non_fast_forward');

      // force: 'with-lease' with confirmed: true fails with lease_rejected because our remote-tracking ref is stale!
      const leaseInput = {
        path: repo.dir,
        remote: 'origin',
        branch: 'main',
        force: 'with-lease' as const,
        confirmed: true,
      };
      const leaseRes = await runToolContract(gitPushTool, leaseInput);
      expect(leaseRes.isError).toBe(true);
      expect(getErrorData(leaseRes).data?.reason).toBe('lease_rejected');

      // Protected-branch check must inspect `remoteBranch` even when local `branch` is non-protected!
      // Pushing local non-protected branch `feature` onto protected `remoteBranch: 'main'` with force: 'always'
      // MUST require confirmed: true.
      const unconfirmedCrossBranch = await runToolContract(gitPushTool, {
        path: repo.dir,
        remote: 'origin',
        branch: 'feature',
        remoteBranch: 'main',
        force: 'always',
      });
      expect(unconfirmedCrossBranch.isError).toBe(true);
      expect(getErrorData(unconfirmedCrossBranch).data?.reason).toBe('confirmation_required');

      // With confirmed: true, force-pushing feature -> main succeeds.
      const confirmedCrossInput = {
        path: repo.dir,
        remote: 'origin',
        branch: 'feature',
        remoteBranch: 'main',
        force: 'always' as const,
        confirmed: true,
      };
      const confirmedCrossBranch = await runToolContract(gitPushTool, confirmedCrossInput);
      expect(confirmedCrossBranch.isError).not.toBe(true);
      expect(
        ((getStructured(confirmedCrossBranch).updates as Array<{ result: string }>) ?? []).some(
          (u) => u.result === 'forced',
        ),
      ).toBe(true);

      // Deleting a protected remote branch without confirmed: true -> confirmation_required
      const delProtected = await runToolContract(gitPushTool, {
        path: repo.dir,
        remote: 'origin',
        remoteBranch: 'main',
        delete: true,
      });
      expect(delProtected.isError).toBe(true);
      expect(getErrorData(delProtected).data?.reason).toBe('confirmation_required');

      // Deleting non-protected remote branch `feature` succeeds without confirmed
      const delFeature = await runToolContract(gitPushTool, {
        path: repo.dir,
        remote: 'origin',
        remoteBranch: 'feature',
        delete: true,
      });
      expect(delFeature.isError).not.toBe(true);
      expect(bare.git(['branch', '--list', 'feature']).trim()).toBe('');
    });
  });

  // ==========================================================================
  // 5. git_clone
  // ==========================================================================
  describe('git_clone', () => {
    it('supports depth, branch, bare, setWorkingDir, destination_exists, and path_not_absolute', async () => {
      await repo.commitFile('c1.txt', '1\n', 'feat: c1');
      await repo.commitFile('c2.txt', '2\n', 'feat: c2');
      repo.git(['checkout', '-b', 'dev']);
      await repo.commitFile('dev.txt', 'dev\n', 'feat: dev');
      repo.git(['checkout', 'main']);

      const cloneBase = await createTempDir('git-mcp-clones-');
      extraCleanups.push(cloneBase.cleanup);

      // Shallow clone of specific branch with setWorkingDir: true (default)
      const shallowDest = path.join(cloneBase.dir, 'shallow-dev');
      const shallowRes = await runToolContract(gitCloneTool, {
        url: `file://${repo.dir}`,
        path: shallowDest,
        branch: 'dev',
        depth: 1,
        setWorkingDir: true,
      });
      expect(shallowRes.isError).not.toBe(true);
      const shallowSc = getStructured(shallowRes);
      expect(shallowSc).toMatchObject({
        root: shallowDest,
        branch: 'dev',
        workingDirSet: true,
      });
      expect(((shallowSc.recentCommits as unknown[]) ?? []).length).toBe(1);
      expect(getText(shallowRes.content)).toContain(`Repository: ${shallowDest}`);

      // Bare clone skips setWorkingDir and emits a notice
      const bareDest = path.join(cloneBase.dir, 'bare-clone.git');
      const bareRes = await runToolContract(gitCloneTool, {
        url: repo.dir,
        path: bareDest,
        bare: true,
        setWorkingDir: true,
      });
      expect(bareRes.isError).not.toBe(true);
      const bareSc = getStructured(bareRes);
      expect(bareSc).toMatchObject({
        root: bareDest,
        workingDirSet: false,
      });
      expect(bareSc.notice).toBeTruthy();

      // destination_exists when target dir is non-empty
      const existsRes = await runToolContract(gitCloneTool, {
        url: repo.dir,
        path: shallowDest,
      });
      expect(existsRes.isError).toBe(true);
      expect(getErrorData(existsRes).data?.reason).toBe('destination_exists');

      // path_not_absolute when GIT_BASE_DIR is unset and a relative path is passed
      const relRes = await runToolContract(gitCloneTool, {
        url: repo.dir,
        path: 'relative-clone-dest',
      });
      expect(relRes.isError).toBe(true);
      expect(getErrorData(relRes).data?.reason).toBe('path_not_absolute');
    });
  });

  // ==========================================================================
  // 6. git_init
  // ==========================================================================
  describe('git_init', () => {
    it('initializes new repo with initialBranch, detects reinitialized: true, and supports bare repos', async () => {
      const initBase = await createTempDir('git-mcp-init-');
      extraCleanups.push(initBase.cleanup);

      const newRepoPath = path.join(initBase.dir, 'fresh-repo');
      const initRes = await runToolContract(gitInitTool, {
        path: newRepoPath,
        initialBranch: 'trunk',
      });
      expect(initRes.isError).not.toBe(true);
      expect(getStructured(initRes)).toMatchObject({
        root: newRepoPath,
        branch: 'trunk',
        bare: false,
        reinitialized: false,
        workingDirSet: true,
      });
      expect(getText(initRes.content)).toContain(`Repository: ${newRepoPath}`);

      // Re-initializing existing repo sets reinitialized: true
      const reinitRes = await runToolContract(gitInitTool, {
        path: newRepoPath,
      });
      expect(reinitRes.isError).not.toBe(true);
      expect(getStructured(reinitRes)).toMatchObject({
        root: newRepoPath,
        reinitialized: true,
      });

      // Bare init sets bare: true, workingDirSet: false, and notice
      const bareRepoPath = path.join(initBase.dir, 'bare.git');
      const bareRes = await runToolContract(gitInitTool, {
        path: bareRepoPath,
        bare: true,
      });
      expect(bareRes.isError).not.toBe(true);
      const bareSc = getStructured(bareRes);
      expect(bareSc).toMatchObject({
        root: bareRepoPath,
        bare: true,
        reinitialized: false,
        workingDirSet: false,
      });
      expect(bareSc.notice).toBeTruthy();
    });
  });

  // ==========================================================================
  // 7. git_worktree
  // ==========================================================================
  describe('git_worktree', () => {
    it('supports add (with parallel-agent notice), branch_checked_out, move, dirty remove -> force recovery, and prune', async () => {
      const wtBase = await createTempDir('git-mcp-worktrees-');
      extraCleanups.push(wtBase.cleanup);

      const wt1 = path.join(wtBase.dir, 'agent-lane-1');
      const wt1Moved = path.join(wtBase.dir, 'agent-lane-1-moved');
      const wt2 = path.join(wtBase.dir, 'agent-lane-2');
      const wtPrune = path.join(wtBase.dir, 'agent-lane-prune');

      // 1) add worktree with new branch -> emits parallel-agent notice
      const addRes = await runToolContract(gitWorktreeTool, {
        path: repo.dir,
        mode: 'add',
        worktreePath: wt1,
        branch: 'lane-1',
      });
      expect(addRes.isError).not.toBe(true);
      const addSc = getStructured(addRes);
      expect(addSc).toMatchObject({
        mode: 'add',
        worktree: { path: wt1, branch: 'lane-1' },
      });
      expect(addSc.notice).toContain('path');
      expect(getText(addRes.content)).toContain(`Repository: ${repo.dir}`);

      // 2) branch_checked_out when trying to check out already-active branch 'main'
      const dupBranch = await runToolContract(gitWorktreeTool, {
        path: repo.dir,
        mode: 'add',
        worktreePath: wt2,
        commitish: 'main',
      });
      expect(dupBranch.isError).toBe(true);
      expect(getErrorData(dupBranch).data?.reason).toBe('branch_checked_out');

      // 3) move wt1 -> wt1Moved
      const moveRes = await runToolContract(gitWorktreeTool, {
        path: repo.dir,
        mode: 'move',
        worktreePath: wt1,
        newPath: wt1Moved,
      });
      expect(moveRes.isError).not.toBe(true);
      expect(getStructured(moveRes)).toMatchObject({
        mode: 'move',
        moved: { from: wt1, to: wt1Moved },
      });

      // 4) Dirty worktree remove -> worktree_dirty, then force: true captures tracked + untracked under recovery
      await fs.writeFile(path.join(wt1Moved, 'README.md'), '# Tracked edit in worktree\n', 'utf8');
      await fs.writeFile(
        path.join(wt1Moved, 'untracked-wt.txt'),
        'untracked worktree file\n',
        'utf8',
      );

      const dirtyErr = await runToolContract(gitWorktreeTool, {
        path: repo.dir,
        mode: 'remove',
        worktreePath: wt1Moved,
      });
      expect(dirtyErr.isError).toBe(true);
      expect(getErrorData(dirtyErr).data?.reason).toBe('worktree_dirty');

      const forceRemove = await runToolContract(gitWorktreeTool, {
        path: repo.dir,
        mode: 'remove',
        worktreePath: wt1Moved,
        force: true,
      });
      expect(forceRemove.isError).not.toBe(true);
      const forceSc = getStructured(forceRemove);
      expect(forceSc.removed).toBe(wt1Moved);
      const recovery = forceSc.recovery as
        | Array<{ hash: string; kind: string; paths?: string[]; ref: string }>
        | undefined;
      expect(recovery && recovery.length > 0).toBe(true);
      expect(recovery?.[0]?.kind).toBe('files');
      expect(recovery?.[0]?.paths).toContain('untracked-wt.txt');
      expect(repo.git(['rev-parse', recovery![0]!.ref]).trim()).toBe(recovery![0]!.hash);

      // 5) prune removes stale administrative entry after manual directory deletion
      await runToolContract(gitWorktreeTool, {
        path: repo.dir,
        mode: 'add',
        worktreePath: wtPrune,
        branch: 'lane-prune',
      });
      await fs.rm(wtPrune, { recursive: true, force: true });

      const pruneRes = await runToolContract(gitWorktreeTool, {
        path: repo.dir,
        mode: 'prune',
      });
      expect(pruneRes.isError).not.toBe(true);
      const pruneSc = getStructured(pruneRes);
      expect(pruneSc.mode).toBe('prune');
      expect(((pruneSc.pruned as string[]) ?? []).length).toBeGreaterThanOrEqual(1);
    });
  });
});
