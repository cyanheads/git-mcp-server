/**
 * @fileoverview Real-git contract tests for remote, repository lifecycle, and
 * worktree tools: `git_remote`, `git_fetch`, `git_pull`, `git_push`,
 * `git_clone`, `git_init`, and `git_worktree`. Uses real local bare remotes to
 * exercise credential redaction, configured-remote enforcement, divergence and
 * conflict handling, protected-branch confirmation on `remoteBranch`, and
 * dirty worktree recovery capture.
 * @module tests/tools/remote-worktree-tools.test
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  createMockContext,
  expectInputRequired,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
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
import { pushRemote } from '@/services/git/operations/remote/push-remote.js';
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

/** Asserts the call failed with `data.reason === reason` and returns its error payload. */
function expectErrorReason(
  result: ContractResult,
  reason: string,
): ReturnType<typeof getErrorData> {
  expect(result.isError).toBe(true);
  const err = getErrorData(result);
  expect(err.data?.reason).toBe(reason);
  return err;
}

/** Asserts the failure's reason and code, and that the tool's declared recovery reached the wire. */
function expectDeclaredFailure(
  result: ContractResult,
  reason: string,
  code: JsonRpcErrorCode,
  hint: string,
): ReturnType<typeof getErrorData> {
  const err = expectErrorReason(result, reason);
  expect(err.code).toBe(code);
  expect(err.data?.recovery).toEqual({ hint });
  return err;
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

  /** Registers a temp fixture's cleanup for afterEach and returns the fixture. */
  async function track<T extends { cleanup: () => Promise<void> }>(
    fixture: Promise<T>,
  ): Promise<T> {
    const created = await fixture;
    extraCleanups.push(created.cleanup);
    return created;
  }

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
      const bare = await track(createTempGitRepo({ bare: true }));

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
      expect(getText(addRes.content).split('\n')[0]).toBe('Remote (add)');
      expect(getText(addRes.content)).toContain(`**Repository:** \`${repo.dir}\``);

      // remote_exists on duplicate add
      const dupRes = await runToolContract(gitRemoteTool, {
        path: repo.dir,
        mode: 'add',
        name: 'upstream',
        url: bare.dir,
      });
      expectErrorReason(dupRes, 'remote_exists');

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
      expectErrorReason(missingRes, 'remote_not_found');
    });

    it('refuses renaming a remote onto its own name as remote_exists', async () => {
      repo.git(['remote', 'add', 'origin', 'https://example.com/org/repo.git']);

      const res = await runToolContract(gitRemoteTool, {
        path: repo.dir,
        mode: 'rename',
        name: 'origin',
        newName: 'origin',
      });
      const err = expectErrorReason(res, 'remote_exists');
      expect(err.code).toBe(JsonRpcErrorCode.Conflict);
      expect(err.data?.name).toBe('origin');
      expect(repo.git(['remote', 'get-url', 'origin']).trim()).toBe(
        'https://example.com/org/repo.git',
      );
    });
  });

  // ==========================================================================
  // 2. git_fetch
  // ==========================================================================
  describe('git_fetch', () => {
    it('fetches from the only remote, whatever its name, when no upstream is configured', async () => {
      await setupBareAndPeer();
      repo.git(['switch', '--detach']);
      repo.git(['remote', 'rename', 'origin', 'hub']);

      const only = await runToolContract(gitFetchTool, { path: repo.dir });
      expect(only.isError, getText(only.content)).not.toBe(true);
      expect(getStructured(only)).toMatchObject({ remotes: ['hub'] });
      expect(getText(only.content)).toContain('Fetch from `hub`');

      // With two remotes and none named origin, there is nothing to choose by.
      repo.git(['remote', 'add', 'second', repo.dir]);
      const undecided = await runToolContract(gitFetchTool, { path: repo.dir });
      expect(getErrorData(undecided).data?.reason).toBe('remote_not_found');

      // origin wins among several.
      repo.git(['remote', 'rename', 'hub', 'origin']);
      const several = await runToolContract(gitFetchTool, { path: repo.dir });
      expect(getStructured(several)).toMatchObject({ remotes: ['origin'] });
    });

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
      expect(getText(fetch1.content).split('\n')[0]).toBe('Fetch from `origin`');
      expect(getText(fetch1.content)).toContain(`**Repository:** \`${repo.dir}\``);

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

      // Nothing new: all: true fetches every configured remote and notes the empty result.
      const fetchAll = await runToolContract(gitFetchTool, { path: repo.dir, all: true });
      expect(fetchAll.isError).not.toBe(true);
      expect(getStructured(fetchAll)).toMatchObject({
        remotes: ['origin'],
        updated: [],
        notice: 'Already up to date.',
      });
    });

    it('force-updates the tracking ref when fetching one branch that was force-pushed', async () => {
      const { peer } = await setupBareAndPeer();
      const original = await peer.commitFile('rewrite.txt', 'v1\n', 'feat: original');
      peer.git(['push', 'origin', 'main']);
      repo.git(['fetch', 'origin']);

      await peer.writeFile('rewrite.txt', 'v2\n');
      peer.git(['add', 'rewrite.txt']);
      peer.git(['commit', '--amend', '--no-gpg-sign', '-m', 'feat: rewritten']);
      peer.git(['push', '--force', 'origin', 'main']);
      const rewritten = peer.git(['rev-parse', 'HEAD']).trim();

      const res = await runToolContract(gitFetchTool, {
        path: repo.dir,
        remote: 'origin',
        branch: 'main',
      });
      expect(res.isError).not.toBe(true);
      expect(getStructured(res).updated).toEqual([
        { ref: 'refs/remotes/origin/main', change: 'forced', from: original, to: rewritten },
      ]);
      expect(getText(res.content)).toContain(
        `- \`forced\` \`refs/remotes/origin/main\` (\`${original}\` -> \`${rewritten}\`)`,
      );
      expect(repo.git(['rev-parse', 'refs/remotes/origin/main']).trim()).toBe(rewritten);
    });

    it('reports upstreamGone once the current branch upstream is deleted and pruned', async () => {
      const { bare } = await setupBareAndPeer();
      repo.git(['switch', '--create', 'feature']);
      await repo.commitFile('feature.txt', 'feature\n', 'feat: feature');
      repo.git(['push', '-u', 'origin', 'feature']);
      bare.git(['branch', '-D', 'feature']);

      const res = await runToolContract(gitFetchTool, { path: repo.dir, prune: true });
      expect(res.isError).not.toBe(true);
      const sc = getStructured(res);
      expect(sc.remotes).toEqual(['origin']);
      expect(sc.updated).toContainEqual(
        expect.objectContaining({ ref: 'refs/remotes/origin/feature', change: 'deleted' }),
      );
      expect(sc.branch).toEqual({
        upstream: 'origin/feature',
        ahead: 0,
        behind: 0,
        upstreamGone: true,
      });
      expect(getText(res.content)).toContain('**Upstream gone:** true');
    });

    it.each([
      { field: 'branch', input: { branch: 'main' } },
      { field: 'remote', input: { remote: 'origin' } },
    ])('refuses all: true with $field as invalid_combination', async ({ field, input }) => {
      const res = await runToolContract(gitFetchTool, { path: repo.dir, all: true, ...input });
      const err = expectDeclaredFailure(
        res,
        'invalid_combination',
        JsonRpcErrorCode.ValidationError,
        'Pass all true alone to fetch every remote, or drop all to fetch one remote or branch.',
      );
      expect(err.data?.fields).toEqual(['all', field]);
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
        files: ['incoming.txt'],
      });
      expect(getText(ffPull.content)).toMatch(
        /^Pull \(fast-forward\): `[0-9a-f]{40}` -> `[0-9a-f]{40}`\n/,
      );
      expect(getText(ffPull.content)).toContain(`**Repository:** \`${repo.dir}\``);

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

    it('pulls an upstream that was force-pushed after the last fetch', async () => {
      const { peer } = await setupBareAndPeer();
      const initial = repo.git(['rev-parse', 'HEAD']).trim();
      await peer.commitFile('rewrite.txt', 'v1\n', 'feat: original');
      peer.git(['push', 'origin', 'main']);
      repo.git(['fetch', 'origin']);

      await peer.writeFile('rewrite.txt', 'v2\n');
      peer.git(['add', 'rewrite.txt']);
      peer.git(['commit', '--amend', '--no-gpg-sign', '-m', 'feat: rewritten']);
      peer.git(['push', '--force', 'origin', 'main']);
      const rewritten = peer.git(['rev-parse', 'HEAD']).trim();

      const res = await runToolContract(gitPullTool, { path: repo.dir });
      expect(res.isError).not.toBe(true);
      expect(getStructured(res)).toMatchObject({
        result: 'fast-forward',
        previousHead: initial,
        head: rewritten,
        commits: 1,
        files: ['rewrite.txt'],
      });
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

    const operationInProgressHint =
      'Finish or abort the operation named in data.operation with its tool (git_merge, git_rebase, git_cherry_pick, or git_revert, mode continue or abort), then pull again.';

    it('refuses to merge a remote branch that shares no commit as unrelated_histories, and rebases it', async () => {
      const { peer } = await setupBareAndPeer();
      peer.git(['switch', '--orphan', 'island']);
      await peer.commitFile('island.txt', 'island\n', 'feat: island');
      peer.git(['push', 'origin', 'island']);
      const head = repo.git(['rev-parse', 'HEAD']);
      const input = { path: repo.dir, remote: 'origin', branch: 'island' };

      const merged = await runToolContract(gitPullTool, { ...input, strategy: 'merge' });

      const err = expectErrorReason(merged, 'unrelated_histories');
      expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(err.data?.recovery).toEqual({ hint: expect.stringContaining('strategy rebase') });
      expect(repo.git(['rev-parse', 'HEAD'])).toBe(head);
      expect(repo.git(['status', '--porcelain'])).toBe('');

      const rebased = await runToolContract(gitPullTool, { ...input, strategy: 'rebase' });
      expect(rebased.isError).not.toBe(true);
      expect(repo.git(['ls-tree', '--name-only', 'HEAD']).trim().split('\n')).toEqual([
        'README.md',
        'island.txt',
      ]);
    });

    it('merges across a shallow boundary once git_fetch unshallow brings the shared commit in', async () => {
      const { bare, peer } = await setupBareAndPeer();
      peer.git(['switch', '-c', 'side']);
      await peer.commitFile('side.txt', 'side\n', 'feat: side');
      peer.git(['switch', 'main']);
      await peer.commitFile('main.txt', 'main\n', 'feat: main');
      peer.git(['push', 'origin', 'main', 'side']);
      const parent = await track(createTempDir('git-mcp-shallow-'));
      const shallow = path.join(parent.dir, 'shallow');
      const cloned = await runToolContract(gitCloneTool, {
        url: `file://${bare.dir}`,
        path: shallow,
        depth: 1,
        setWorkingDir: false,
      });
      expect(cloned.isError).not.toBe(true);
      repo.git(['-C', shallow, 'config', 'user.name', 'Shallow User']);
      repo.git(['-C', shallow, 'config', 'user.email', 'shallow@example.com']);
      const pull = () =>
        runToolContract(gitPullTool, {
          path: shallow,
          remote: 'origin',
          branch: 'side',
          strategy: 'merge',
        });

      const err = expectErrorReason(await pull(), 'unrelated_histories');
      expect(err.data?.recovery).toEqual({ hint: expect.stringContaining('unshallow: true') });

      const fetched = await runToolContract(gitFetchTool, { path: shallow, unshallow: true });
      expect(fetched.isError).not.toBe(true);
      const merged = await pull();
      expect(merged.isError).not.toBe(true);
      expect(getStructured(merged).result).toBe('merged');
    });

    it('refuses to pull mid-rebase, with its conflicts staged, as operation_in_progress', async () => {
      const { peer } = await setupBareAndPeer();
      await peer.commitFile('conflict.txt', 'peer version\n', 'feat: peer conflict');
      peer.git(['push', 'origin', 'main']);
      await repo.commitFile('local-only.txt', 'local\n', 'feat: local only');
      await repo.commitFile('conflict.txt', 'local version\n', 'feat: local conflict');

      const started = await runToolContract(gitPullTool, { path: repo.dir, strategy: 'rebase' });
      expect(getStructured(started).result).toBe('conflicts');
      await repo.writeFile('conflict.txt', 'resolved\n');
      repo.git(['add', 'conflict.txt']);
      await peer.commitFile('peer-later.txt', 'later\n', 'feat: peer later');
      peer.git(['push', 'origin', 'main']);
      const midRebaseHead = repo.git(['rev-parse', 'HEAD']).trim();

      // HEAD is detached mid-rebase, so the remote and branch are named explicitly.
      const res = await runToolContract(gitPullTool, {
        path: repo.dir,
        remote: 'origin',
        branch: 'main',
        strategy: 'rebase',
      });
      const err = expectDeclaredFailure(
        res,
        'operation_in_progress',
        JsonRpcErrorCode.Conflict,
        operationInProgressHint,
      );
      expect(err.data?.operation).toBe('rebase');
      expect(repo.git(['rev-parse', 'HEAD']).trim()).toBe(midRebaseHead);
      expect((await fs.stat(path.join(repo.dir, '.git', 'rebase-merge'))).isDirectory()).toBe(true);
    });

    it('refuses to pull mid-cherry-pick, with its conflicts staged, naming the cherry-pick', async () => {
      const { peer } = await setupBareAndPeer();
      repo.git(['switch', '--create', 'other']);
      const picked = await repo.commitFile('pick.txt', 'other version\n', 'feat: other pick');
      repo.git(['switch', 'main']);
      await repo.commitFile('pick.txt', 'main version\n', 'feat: main pick');
      expect(() => repo.git(['cherry-pick', 'other'])).toThrow();
      await repo.writeFile('pick.txt', 'resolved\n');
      repo.git(['add', 'pick.txt']);
      await peer.commitFile('peer.txt', 'peer\n', 'feat: peer');
      peer.git(['push', 'origin', 'main']);
      const head = repo.git(['rev-parse', 'HEAD']).trim();

      const res = await runToolContract(gitPullTool, { path: repo.dir, strategy: 'merge' });
      const err = expectDeclaredFailure(
        res,
        'operation_in_progress',
        JsonRpcErrorCode.Conflict,
        operationInProgressHint,
      );
      expect(err.data?.operation).toBe('cherry-pick');
      expect(repo.git(['rev-parse', 'HEAD']).trim()).toBe(head);
      expect(repo.git(['rev-parse', 'CHERRY_PICK_HEAD']).trim()).toBe(picked);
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
      expect(getStructured(pushUp)).toMatchObject({
        remote: 'origin',
        upstreamSet: true,
        dryRun: false,
        updates: [
          { localRef: 'refs/heads/feature', remoteRef: 'refs/heads/feature', result: 'new' },
        ],
      });
      expect(getText(pushUp.content).split('\n')[0]).toBe('Push to `origin`');
      expect(getText(pushUp.content)).toContain(`**Repository:** \`${repo.dir}\``);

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

    it('reports the previous and new SHAs of a forced update in both surfaces', async () => {
      await setupBareAndPeer();
      repo.git(['checkout', '-b', 'topic']);
      const before = await repo.commitFile('t.txt', 't1\n', 'feat: t1');
      repo.git(['push', 'origin', 'topic']);
      repo.git(['commit', '--amend', '--no-gpg-sign', '-m', 'feat: t1 amended']);
      const fromShort = repo.git(['rev-parse', '--short', before]).trim();
      const toShort = repo.git(['rev-parse', '--short', 'HEAD']).trim();

      const res = await runToolContract(gitPushTool, {
        path: repo.dir,
        remote: 'origin',
        branch: 'topic',
        force: 'always',
      });
      expect(res.isError).not.toBe(true);
      expect(getStructured(res).updates).toEqual([
        {
          localRef: 'refs/heads/topic',
          remoteRef: 'refs/heads/topic',
          result: 'forced',
          from: fromShort,
          to: toShort,
        },
      ]);
      expect(getText(res.content)).toContain(
        `- \`forced\` \`refs/heads/topic\` -> \`refs/heads/topic\` (\`${fromShort}\` -> \`${toShort}\`)`,
      );
    });

    it('re-asks for an elicited force-push approval after git_remote re-points the remote', async () => {
      await setupBareAndPeer();
      await repo.commitFile('c2.txt', 'v2\n', 'feat: c2');
      const otherBare = await createTempGitRepo({ bare: true });
      extraCleanups.push(otherBare.cleanup);

      vi.stubEnv('GIT_ELICIT_CONFIRMATION', 'true');
      resetServerConfig();
      const pushInput = {
        path: repo.dir,
        remote: 'origin',
        branch: 'main',
        force: 'always' as const,
      };

      const round1Ctx = createMockContext();
      const asked = await expectInputRequired(() => pushRemote(pushInput, round1Ctx));
      const stateKey = `confirm/${asked.requestState as string}`;
      const record = await round1Ctx.state.get(stateKey);

      // Between the prompt and its answer, the remote is re-pointed through the server.
      const setUrl = await runToolContract(gitRemoteTool, {
        path: repo.dir,
        mode: 'set-url',
        name: 'origin',
        url: otherBare.dir,
      });
      expect(setUrl.isError).not.toBe(true);

      const round2Ctx = createMockContext({
        inputResponses: { confirm: { action: 'accept', content: { confirm: true } } },
        requestState: asked.requestState,
      });
      await round2Ctx.state.set(stateKey, record);
      const reasked = await expectInputRequired(() => pushRemote(pushInput, round2Ctx));
      expect(reasked.requestState).not.toBe(asked.requestState);
      expect(otherBare.git(['branch', '--list', 'main']).trim()).toBe('');
    });

    it('characterizes delete: true with tags: none tolerating force and setUpstream on a non-protected branch', async () => {
      const { bare } = await setupBareAndPeer();
      repo.git(['checkout', '-b', 'feature/delete-me']);
      await repo.commitFile('del.txt', 'x\n', 'feat: delete target');
      repo.git(['push', 'origin', 'feature/delete-me']);
      repo.git(['checkout', 'main']);

      const res = await runToolContract(gitPushTool, {
        path: repo.dir,
        remote: 'origin',
        remoteBranch: 'feature/delete-me',
        delete: true,
        tags: 'none',
        force: 'always',
        setUpstream: true,
      });
      expect(res.isError).not.toBe(true);
      expect(getStructured(res)).toMatchObject({
        remote: 'origin',
        upstreamSet: false,
        dryRun: false,
        updates: [{ remoteRef: 'refs/heads/feature/delete-me', result: 'deleted' }],
      });
      expect(bare.git(['branch', '--list', 'feature/delete-me']).trim()).toBe('');
    });

    const invalidCombinationHint =
      'Remove the conflicting fields in data.fields: delete branches with tags "none", omit branch/remoteBranch/setUpstream/tags when passing tag, and use force "always" to overwrite a remote tag.';

    it.each([
      { label: 'tags: follow', tags: 'follow' as const, extra: {} },
      { label: 'tags: all', tags: 'all' as const, extra: {} },
      { label: 'tags: all with dryRun: true', tags: 'all' as const, extra: { dryRun: true } },
      {
        label: 'tags: follow with dryRun: true',
        tags: 'follow' as const,
        extra: { dryRun: true },
      },
      {
        label: 'tags: all with force: always (before confirmation)',
        tags: 'all' as const,
        extra: { force: 'always' as const },
      },
    ])(
      'rejects delete: true combined with $label as invalid_combination before confirmation or git',
      async ({ tags, extra }) => {
        const { bare } = await setupBareAndPeer();
        repo.git(['checkout', '-b', 'feature/keep']);
        await repo.commitFile('keep.txt', 'keep\n', 'feat: keep');
        repo.git(['push', 'origin', 'feature/keep']);

        const res = await runToolContract(gitPushTool, {
          path: repo.dir,
          remote: 'origin',
          remoteBranch: 'feature/keep',
          delete: true,
          tags,
          ...extra,
        });
        const err = expectDeclaredFailure(
          res,
          'invalid_combination',
          JsonRpcErrorCode.ValidationError,
          invalidCombinationHint,
        );
        expect(err.data?.fields).toEqual(['delete', 'tags']);
        // Remote branch was never deleted.
        expect(bare.git(['branch', '--list', 'feature/keep']).trim()).toBe('feature/keep');
      },
    );

    it('pushes a single lightweight or annotated tag (including up-to-date and detached HEAD) and reports ref_not_found when missing', async () => {
      const { bare } = await setupBareAndPeer();
      repo.git(['tag', 'v1.0.0-lw']);
      repo.git(['tag', '-a', 'v1.0.0', '-m', 'Release v1.0.0']);
      repo.git(['tag', 'v1.0.0-other']);

      // 1) Push lightweight tag only — other local tags stay unpublished.
      const lwRes = await runToolContract(gitPushTool, {
        path: repo.dir,
        remote: 'origin',
        tag: 'v1.0.0-lw',
      });
      expect(lwRes.isError).not.toBe(true);
      expect(getStructured(lwRes)).toMatchObject({
        remote: 'origin',
        upstreamSet: false,
        dryRun: false,
        updates: [
          { localRef: 'refs/tags/v1.0.0-lw', remoteRef: 'refs/tags/v1.0.0-lw', result: 'new' },
        ],
      });
      expect(getText(lwRes.content)).toContain(
        '- `new` `refs/tags/v1.0.0-lw` -> `refs/tags/v1.0.0-lw`',
      );
      expect(bare.git(['tag', '--list']).trim().split('\n')).toEqual(['v1.0.0-lw']);

      // 2) Re-pushing unchanged tag reports up-to-date.
      const upToDateRes = await runToolContract(gitPushTool, {
        path: repo.dir,
        remote: 'origin',
        tag: 'v1.0.0-lw',
      });
      expect(upToDateRes.isError).not.toBe(true);
      expect(getStructured(upToDateRes)).toMatchObject({
        remote: 'origin',
        upstreamSet: false,
        updates: [
          {
            localRef: 'refs/tags/v1.0.0-lw',
            remoteRef: 'refs/tags/v1.0.0-lw',
            result: 'up-to-date',
          },
        ],
      });

      // 3) Detached HEAD: push annotated tag without specifying remote (falls back to origin).
      repo.git(['checkout', '--detach', 'HEAD']);
      const annRes = await runToolContract(gitPushTool, {
        path: repo.dir,
        tag: 'v1.0.0',
      });
      expect(annRes.isError).not.toBe(true);
      expect(getStructured(annRes)).toMatchObject({
        remote: 'origin',
        upstreamSet: false,
        dryRun: false,
        updates: [{ localRef: 'refs/tags/v1.0.0', remoteRef: 'refs/tags/v1.0.0', result: 'new' }],
      });
      expect(bare.git(['tag', '--list']).trim().split('\n').sort()).toEqual([
        'v1.0.0',
        'v1.0.0-lw',
      ]);

      // 4) Missing local tag fails with ref_not_found.
      const missingRes = await runToolContract(gitPushTool, {
        path: repo.dir,
        remote: 'origin',
        tag: 'v9.9.9-missing',
      });
      expect(expectErrorReason(missingRes, 'ref_not_found').code).toBe(JsonRpcErrorCode.NotFound);

      // 5) Detached HEAD with no origin and no explicit remote -> no_upstream; explicit remote works.
      repo.git(['remote', 'rename', 'origin', 'upstream']);
      const noRemoteRes = await runToolContract(gitPushTool, {
        path: repo.dir,
        tag: 'v1.0.0-other',
      });
      expect(expectErrorReason(noRemoteRes, 'no_upstream').code).toBe(
        JsonRpcErrorCode.ValidationError,
      );

      const explicitRemoteRes = await runToolContract(gitPushTool, {
        path: repo.dir,
        remote: 'upstream',
        tag: 'v1.0.0-other',
      });
      expect(explicitRemoteRes.isError).not.toBe(true);
      expect(getStructured(explicitRemoteRes)).toMatchObject({
        remote: 'upstream',
        upstreamSet: false,
        updates: [
          {
            localRef: 'refs/tags/v1.0.0-other',
            remoteRef: 'refs/tags/v1.0.0-other',
            result: 'new',
          },
        ],
      });
    });

    it('handles single-tag remote_tag_exists, dryRun bypass, forced overwrite, and confirmed delete (with force tolerated)', async () => {
      const { bare } = await setupBareAndPeer();
      const c1 = repo.git(['rev-parse', 'HEAD']).trim();
      const c1Short = repo.git(['rev-parse', '--short', c1]).trim();
      repo.git(['tag', 'v2.0.0']);
      repo.git(['push', 'origin', 'refs/tags/v2.0.0:refs/tags/v2.0.0']);

      const c2 = await repo.commitFile('v2.txt', 'v2\n', 'feat: v2');
      const c2Short = repo.git(['rev-parse', '--short', c2]).trim();
      repo.git(['tag', '-f', 'v2.0.0', c2]);

      // Without force -> remote_tag_exists.
      const existsRes = await runToolContract(gitPushTool, {
        path: repo.dir,
        remote: 'origin',
        tag: 'v2.0.0',
      });
      expect(expectErrorReason(existsRes, 'remote_tag_exists').code).toBe(
        JsonRpcErrorCode.Conflict,
      );

      // force: 'always' without confirmed -> confirmation_required.
      const unconfirmedForce = await runToolContract(gitPushTool, {
        path: repo.dir,
        remote: 'origin',
        tag: 'v2.0.0',
        force: 'always',
      });
      expect(expectErrorReason(unconfirmedForce, 'confirmation_required').code).toBe(
        JsonRpcErrorCode.ValidationError,
      );
      expect(bare.git(['rev-parse', 'refs/tags/v2.0.0']).trim()).toBe(c1);

      // force: 'always' + dryRun: true -> skips confirmation and does not move remote tag.
      const dryForce = await runToolContract(gitPushTool, {
        path: repo.dir,
        remote: 'origin',
        tag: 'v2.0.0',
        force: 'always',
        dryRun: true,
      });
      expect(dryForce.isError).not.toBe(true);
      expect(getStructured(dryForce)).toMatchObject({ dryRun: true, upstreamSet: false });
      expect(bare.git(['rev-parse', 'refs/tags/v2.0.0']).trim()).toBe(c1);

      // force: 'always' + confirmed: true -> overwrites remote tag and surfaces SHA range in both surfaces.
      const forcedTagInput = {
        path: repo.dir,
        remote: 'origin',
        tag: 'v2.0.0',
        force: 'always' as const,
        confirmed: true,
      };
      const forcedRes = await runToolContract(gitPushTool, forcedTagInput);
      expect(forcedRes.isError).not.toBe(true);
      expect(getStructured(forcedRes)).toMatchObject({
        remote: 'origin',
        upstreamSet: false,
        dryRun: false,
        updates: [
          {
            localRef: 'refs/tags/v2.0.0',
            remoteRef: 'refs/tags/v2.0.0',
            result: 'forced',
            from: c1Short,
            to: c2Short,
          },
        ],
      });
      expect(getText(forcedRes.content)).toContain(
        `- \`forced\` \`refs/tags/v2.0.0\` -> \`refs/tags/v2.0.0\` (\`${c1Short}\` -> \`${c2Short}\`)`,
      );
      expect(bare.git(['rev-parse', 'refs/tags/v2.0.0']).trim()).toBe(c2);

      // delete: true without confirmed -> confirmation_required.
      const unconfirmedDel = await runToolContract(gitPushTool, {
        path: repo.dir,
        remote: 'origin',
        tag: 'v2.0.0',
        delete: true,
      });
      expect(expectErrorReason(unconfirmedDel, 'confirmation_required').code).toBe(
        JsonRpcErrorCode.ValidationError,
      );
      expect(bare.git(['tag', '--list', 'v2.0.0']).trim()).toBe('v2.0.0');

      // delete: true + dryRun: true -> skips confirmation and keeps remote tag.
      const dryDel = await runToolContract(gitPushTool, {
        path: repo.dir,
        remote: 'origin',
        tag: 'v2.0.0',
        delete: true,
        dryRun: true,
      });
      expect(dryDel.isError).not.toBe(true);
      expect(bare.git(['tag', '--list', 'v2.0.0']).trim()).toBe('v2.0.0');

      // delete: true + confirmed: true (with force: 'with-lease' tolerated on delete) -> deletes remote tag.
      const deleteTagInput = {
        path: repo.dir,
        remote: 'origin',
        tag: 'v2.0.0',
        delete: true,
        force: 'with-lease' as const,
        confirmed: true,
      };
      const deletedRes = await runToolContract(gitPushTool, deleteTagInput);
      expect(deletedRes.isError).not.toBe(true);
      expect(getStructured(deletedRes)).toMatchObject({
        remote: 'origin',
        upstreamSet: false,
        dryRun: false,
        updates: [{ remoteRef: 'refs/tags/v2.0.0', result: 'deleted' }],
      });
      expect(getText(deletedRes.content)).toContain('- `deleted` `refs/tags/v2.0.0`');
      expect(bare.git(['tag', '--list', 'v2.0.0']).trim()).toBe('');
    });

    it.each([
      { label: 'branch', extra: { branch: 'main' }, expectedFields: ['tag', 'branch'] },
      {
        label: 'remoteBranch',
        extra: { remoteBranch: 'main' },
        expectedFields: ['tag', 'remoteBranch'],
      },
      {
        label: 'setUpstream: true',
        extra: { setUpstream: true },
        expectedFields: ['tag', 'setUpstream'],
      },
      {
        label: 'tags: follow',
        extra: { tags: 'follow' as const },
        expectedFields: ['tag', 'tags'],
      },
      { label: 'tags: all', extra: { tags: 'all' as const }, expectedFields: ['tag', 'tags'] },
      {
        label: 'force: with-lease (non-delete)',
        extra: { force: 'with-lease' as const },
        expectedFields: ['tag', 'force'],
      },
    ])(
      'rejects tag combined with $label as invalid_combination',
      async ({ extra, expectedFields }) => {
        await setupBareAndPeer();
        repo.git(['tag', 'v1.0.0']);

        const res = await runToolContract(gitPushTool, {
          path: repo.dir,
          remote: 'origin',
          tag: 'v1.0.0',
          ...extra,
        });
        const err = expectDeclaredFailure(
          res,
          'invalid_combination',
          JsonRpcErrorCode.ValidationError,
          invalidCombinationHint,
        );
        expect(err.data?.fields).toEqual(expectedFields);
      },
    );

    const invalidRefNameHint =
      'Pass one plain branch or tag name that satisfies git check-ref-format (no "..", "*", control characters, or ":" refspec separators).';

    it.each([
      { input: { branch: '*' }, fields: ['branch'] },
      { input: { branch: 'ma*' }, fields: ['branch'] },
      { input: { branch: '*', force: 'always' as const }, fields: ['branch'] },
      { input: { branch: '*', force: 'with-lease' as const }, fields: ['branch'] },
      {
        input: { branch: 'ma*', remoteBranch: 'ma*', force: 'always' as const },
        fields: ['branch', 'remoteBranch'],
      },
      { input: { remoteBranch: 'ma*', delete: true }, fields: ['remoteBranch'] },
      { input: { branch: '*', dryRun: true }, fields: ['branch'] },
      { input: { branch: '*', setUpstream: true }, fields: ['branch'] },
      { input: { tag: '*' }, fields: ['tag'] },
      { input: { tag: 'v*' }, fields: ['tag'] },
      { input: { tag: 'v*', force: 'always' as const, confirmed: true }, fields: ['tag'] },
      { input: { tag: 'v*', delete: true }, fields: ['tag'] },
    ])(
      'refuses a wildcard in $fields as invalid_ref_name, pushing nothing: $input',
      async ({ input, fields }) => {
        const { bare } = await setupBareAndPeer();
        repo.git(['tag', 'v1.0.0']);
        repo.git(['push', 'origin', 'refs/tags/v1.0.0']);
        repo.git(['commit', '--amend', '--allow-empty', '-m', 'rewritten main']);
        repo.git(['branch', 'side']);
        repo.git(['tag', '-f', 'v1.0.0']);
        repo.git(['tag', 'v2.0.0']);
        const remoteRefs = bare.git(['show-ref']);

        const res = await runToolContract(gitPushTool, {
          path: repo.dir,
          remote: 'origin',
          ...input,
        });

        const err = expectDeclaredFailure(
          res,
          'invalid_ref_name',
          JsonRpcErrorCode.ValidationError,
          invalidRefNameHint,
        );
        expect(err.data?.fields).toEqual(fields);
        expect(getText(res.content)).toContain('one branch or tag');
        expect(bare.git(['show-ref'])).toBe(remoteRefs);
      },
    );

    it('still confirms a force-push of a protected branch named in full', async () => {
      const { bare } = await setupBareAndPeer();
      repo.git(['commit', '--amend', '--allow-empty', '-m', 'rewritten main']);
      const remoteRefs = bare.git(['show-ref']);

      const res = await runToolContract(gitPushTool, {
        path: repo.dir,
        remote: 'origin',
        branch: 'main',
        force: 'always',
      });

      expectErrorReason(res, 'confirmation_required');
      expect(bare.git(['show-ref'])).toBe(remoteRefs);
    });

    it.each([
      { label: 'branch with ".."', input: { branch: 'bad..name' } },
      { label: 'remoteBranch with ".."', input: { branch: 'main', remoteBranch: 'bad..name' } },
      { label: 'tag with ".."', input: { tag: 'bad..tag' } },
      { label: 'delete branch with ".."', input: { remoteBranch: 'bad..name', delete: true } },
      { label: 'delete branch with ":"', input: { remoteBranch: 'a:b', delete: true } },
      {
        label: 'delete tag with ":"',
        input: { tag: 'a:b', delete: true, confirmed: true },
      },
      {
        label: 'delete tag with ".."',
        input: { tag: 'bad..tag', delete: true, confirmed: true },
      },
    ])('maps invalid ref name ($label) to declared invalid_ref_name', async ({ input }) => {
      await setupBareAndPeer();

      const res = await runToolContract(gitPushTool, {
        path: repo.dir,
        remote: 'origin',
        ...input,
      });
      expectDeclaredFailure(
        res,
        'invalid_ref_name',
        JsonRpcErrorCode.ValidationError,
        invalidRefNameHint,
      );
    });
  });

  // ==========================================================================
  // 4b. Remote containment shared by git_fetch, git_pull, and git_push
  // ==========================================================================
  describe('remote containment (git_fetch, git_pull, git_push)', () => {
    it('names the remote, not the repository, when a remote URL lies outside GIT_BASE_DIR', async () => {
      const outsideBare = await createTempGitRepo({ bare: true });
      extraCleanups.push(outsideBare.cleanup);
      repo.git(['remote', 'add', 'origin', outsideBare.dir]);
      vi.stubEnv('GIT_BASE_DIR', repo.dir);
      resetServerConfig();

      const cases = [
        {
          res: await runToolContract(gitFetchTool, { path: repo.dir, remote: 'origin' }),
          hint: 'Use a repository inside GIT_BASE_DIR (data.baseDir); a remote whose local URL resolves outside it cannot be fetched, so fetch another remote.',
        },
        {
          res: await runToolContract(gitPullTool, {
            path: repo.dir,
            remote: 'origin',
            branch: 'main',
          }),
          hint: 'Use a repository inside GIT_BASE_DIR (data.baseDir); a remote whose local URL resolves outside it cannot be pulled from, so pass another remote.',
        },
        {
          res: await runToolContract(gitPushTool, {
            path: repo.dir,
            remote: 'origin',
            branch: 'main',
          }),
          hint: 'Use a repository inside GIT_BASE_DIR (data.baseDir); a remote whose local URL resolves outside it cannot be pushed to, so pass another remote.',
        },
      ];
      for (const { res, hint } of cases) {
        expect(res.isError).toBe(true);
        const err = getErrorData(res);
        expect(err.code).toBe(JsonRpcErrorCode.Forbidden);
        expect(err.data?.reason).toBe('outside_base_dir');
        expect(err.data?.recovery).toEqual({ hint });
      }
    });
  });

  // ==========================================================================
  // 4c. GIT_BASE_DIR checks on destinations, URLs, and worktree paths
  // ==========================================================================
  describe('target containment (git_clone, git_init, git_remote, git_worktree)', () => {
    it("answers an outside target with the tool's own outside_base_dir recovery, creating nothing", async () => {
      const outside = await track(createTempDir('git-mcp-outside-'));
      const outsideBare = await track(createTempGitRepo({ bare: true }));
      vi.stubEnv('GIT_BASE_DIR', repo.dir);
      resetServerConfig();
      const cloneHint =
        'Choose a destination path and any local source inside GIT_BASE_DIR shown in data.baseDir.';

      const cases = [
        {
          res: await runToolContract(gitCloneTool, {
            url: 'https://example.com/org/repo.git',
            path: path.join(outside.dir, 'clone'),
          }),
          hint: cloneHint,
        },
        {
          res: await runToolContract(gitCloneTool, {
            url: outsideBare.dir,
            path: path.join(repo.dir, 'clone'),
          }),
          hint: cloneHint,
        },
        {
          res: await runToolContract(gitInitTool, { path: path.join(outside.dir, 'init') }),
          hint: 'Choose an initialization path inside GIT_BASE_DIR shown in data.baseDir.',
        },
        {
          res: await runToolContract(gitRemoteTool, {
            path: repo.dir,
            mode: 'add',
            name: 'upstream',
            url: outsideBare.dir,
          }),
          hint: 'Use a path or local URL inside GIT_BASE_DIR shown in data.baseDir.',
        },
        {
          res: await runToolContract(gitWorktreeTool, {
            path: repo.dir,
            mode: 'add',
            worktreePath: path.join(outside.dir, 'wt'),
            branch: 'lane',
          }),
          hint: 'Use paths inside GIT_BASE_DIR shown in data.baseDir.',
        },
      ];
      for (const { res, hint } of cases) {
        expectDeclaredFailure(res, 'outside_base_dir', JsonRpcErrorCode.Forbidden, hint);
      }
      expect(await fs.readdir(outside.dir)).toEqual([]);
      await expect(fs.access(path.join(repo.dir, 'clone'))).rejects.toThrow();
      expect(repo.git(['remote']).trim()).toBe('');
    });

    it('refuses a file:// URL that names another host as invalid_url', async () => {
      const otherHostUrl = `file://otherhost${repo.dir}`;
      repo.git(['remote', 'add', 'origin', otherHostUrl]);
      vi.stubEnv('GIT_BASE_DIR', repo.dir);
      resetServerConfig();
      const configuredHint =
        "Re-point the remote with git_remote { mode: 'set-url' } to an absolute path or a file:/// URL with no host.";

      const cases = [
        {
          res: await runToolContract(gitCloneTool, {
            url: otherHostUrl,
            path: path.join(repo.dir, 'clone'),
          }),
          hint: 'Pass the source as an absolute path or a file:/// URL with no host.',
        },
        {
          res: await runToolContract(gitRemoteTool, {
            path: repo.dir,
            mode: 'add',
            name: 'upstream',
            url: otherHostUrl,
          }),
          hint: 'Pass the URL as an absolute path or a file:/// URL with no host.',
        },
        {
          res: await runToolContract(gitFetchTool, { path: repo.dir, remote: 'origin' }),
          hint: configuredHint,
        },
        {
          res: await runToolContract(gitPullTool, {
            path: repo.dir,
            remote: 'origin',
            branch: 'main',
          }),
          hint: configuredHint,
        },
        {
          res: await runToolContract(gitPushTool, { path: repo.dir, remote: 'origin' }),
          hint: configuredHint,
        },
      ];
      for (const { res, hint } of cases) {
        expectDeclaredFailure(res, 'invalid_url', JsonRpcErrorCode.ValidationError, hint);
      }
      await expect(fs.access(path.join(repo.dir, 'clone'))).rejects.toThrow();
      expect(repo.git(['remote']).trim()).toBe('origin');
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

      const cloneBase = await track(createTempDir('git-mcp-clones-'));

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
      expect(getText(shallowRes.content).split('\n')[0]).toBe(`Cloned into \`${shallowDest}\``);
      expect(getText(shallowRes.content)).toContain(`**Repository:** \`${shallowDest}\``);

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
      expectErrorReason(existsRes, 'destination_exists');

      // path_not_absolute when GIT_BASE_DIR is unset and a relative path is passed
      const relRes = await runToolContract(gitCloneTool, {
        url: repo.dir,
        path: 'relative-clone-dest',
      });
      expectErrorReason(relRes, 'path_not_absolute');
    });

    it('reports the remote git configured, whatever clone.defaultRemoteName and the user config name', async () => {
      const cloneBase = await track(createTempDir('git-mcp-clones-'));
      const userConfig = path.join(cloneBase.dir, 'gitconfig');
      const clone = (dest: string, extra: Record<string, unknown> = {}) =>
        runToolContract(gitCloneTool, {
          url: repo.dir,
          path: path.join(cloneBase.dir, dest),
          setWorkingDir: false,
          ...extra,
        });

      expect(getStructured(await clone('default')).remote).toEqual({
        name: 'origin',
        fetchUrl: repo.dir,
      });

      // A remote in the user's own config belongs to no clone.
      await fs.writeFile(
        userConfig,
        '[clone]\n\tdefaultRemoteName = up\n[remote "origin"]\n\turl = https://example.invalid/other.git\n',
      );
      vi.stubEnv('GIT_CONFIG_GLOBAL', userConfig);
      const renamed = await clone('renamed');
      expect(getStructured(renamed).remote).toEqual({ name: 'up', fetchUrl: repo.dir });
      expect(getText(renamed.content)).toContain(`**Remote:** \`up\` (fetch: \`${repo.dir}\`)`);
      expect(getStructured(await clone('mirrored.git', { mirror: true })).remote).toEqual({
        name: 'up',
        fetchUrl: repo.dir,
      });
    });

    it('maps a branch missing from the source to ref_not_found', async () => {
      const cloneBase = await track(createTempDir('git-mcp-clones-'));

      const res = await runToolContract(gitCloneTool, {
        url: repo.dir,
        path: path.join(cloneBase.dir, 'missing-branch'),
        branch: 'no-such-branch',
      });
      const err = expectErrorReason(res, 'ref_not_found');
      expect(err.code).toBe(JsonRpcErrorCode.NotFound);
      expect(err.data?.ref).toBe('no-such-branch');
    });

    it('maps a local source path that does not exist to repository_not_found', async () => {
      const cloneBase = await track(createTempDir('git-mcp-clones-'));

      const res = await runToolContract(gitCloneTool, {
        url: path.join(cloneBase.dir, 'no-such-source'),
        path: path.join(cloneBase.dir, 'missing-source'),
      });
      expect(expectErrorReason(res, 'repository_not_found').code).toBe(JsonRpcErrorCode.NotFound);
    });
  });

  // ==========================================================================
  // 6. git_init
  // ==========================================================================
  describe('git_init', () => {
    it('initializes new repo with initialBranch, detects reinitialized: true, and supports bare repos', async () => {
      const initBase = await track(createTempDir('git-mcp-init-'));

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
      expect(getText(initRes.content).split('\n')[0]).toBe(`Initialized \`${newRepoPath}\``);
      expect(getText(initRes.content)).toContain(`**Repository:** \`${newRepoPath}\``);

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

    it('rejects a relative path as path_not_absolute when GIT_BASE_DIR is unset, creating nothing', async () => {
      const missingParent = `git-mcp-missing-parent-${randomUUID()}`;

      const res = await runToolContract(gitInitTool, { path: `${missingParent}/repo` });
      expect(expectErrorReason(res, 'path_not_absolute').code).toBe(
        JsonRpcErrorCode.ValidationError,
      );
      await expect(fs.access(path.resolve(missingParent))).rejects.toThrow();
    });

    it('reports branch null when re-initializing a repository whose HEAD is detached', async () => {
      repo.git(['checkout', '--detach']);

      const res = await runToolContract(gitInitTool, { path: repo.dir });
      expect(res.isError).not.toBe(true);
      expect(getStructured(res)).toMatchObject({
        root: repo.dir,
        branch: null,
        reinitialized: true,
      });
      expect(getText(res.content)).toContain('**Branch:** (detached HEAD)');
    });

    it('refuses bare: true on an existing working tree as bare_mismatch, writing nothing', async () => {
      const res = await runToolContract(gitInitTool, { path: repo.dir, bare: true });
      const err = expectErrorReason(res, 'bare_mismatch');
      expect(err.code).toBe(JsonRpcErrorCode.Conflict);
      expect(err.data?.bare).toBe(false);
      await expect(fs.access(path.join(repo.dir, 'HEAD'))).rejects.toThrow();
    });

    it('refuses a non-bare init on an existing bare repository as bare_mismatch, writing nothing', async () => {
      const bare = await track(createTempGitRepo({ bare: true }));

      const res = await runToolContract(gitInitTool, { path: bare.dir });
      const err = expectErrorReason(res, 'bare_mismatch');
      expect(err.code).toBe(JsonRpcErrorCode.Conflict);
      expect(err.data?.bare).toBe(true);
      await expect(fs.access(path.join(bare.dir, '.git'))).rejects.toThrow();
    });

    it('refuses a target that is a regular file as path_exists, leaving it untouched', async () => {
      const filePath = await repo.writeFile('not-a-dir', 'file\n');

      const res = await runToolContract(gitInitTool, { path: filePath });
      const err = expectDeclaredFailure(
        res,
        'path_exists',
        JsonRpcErrorCode.Conflict,
        'Pass a path that does not exist yet or is an existing directory.',
      );
      expect(err.data?.path).toBe(filePath);
      expect(await fs.readFile(filePath, 'utf8')).toBe('file\n');
    });
  });

  // ==========================================================================
  // 7. git_worktree
  // ==========================================================================
  describe('git_worktree', () => {
    /** Directory the worktrees of each test are added under. */
    let wtBase: string;

    beforeEach(async () => {
      wtBase = (await track(createTempDir('git-mcp-worktrees-'))).dir;
    });

    it('supports add (with parallel-agent notice), branch_checked_out, move, dirty remove -> force recovery, and prune', async () => {
      const wt1 = path.join(wtBase, 'agent-lane-1');
      const wt1Moved = path.join(wtBase, 'agent-lane-1-moved');
      const wt2 = path.join(wtBase, 'agent-lane-2');
      const wtPrune = path.join(wtBase, 'agent-lane-prune');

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
      expect(getText(addRes.content).split('\n')[0]).toBe('Worktree (add)');
      expect(getText(addRes.content)).toContain(`**Repository:** \`${repo.dir}\``);

      // 2) branch_checked_out when trying to check out already-active branch 'main'
      const dupBranch = await runToolContract(gitWorktreeTool, {
        path: repo.dir,
        mode: 'add',
        worktreePath: wt2,
        commitish: 'main',
      });
      expectErrorReason(dupBranch, 'branch_checked_out');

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
      expectErrorReason(dirtyErr, 'worktree_dirty');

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

      // 5) prune (dryRun first) reports the stale entry left after manual directory deletion
      await runToolContract(gitWorktreeTool, {
        path: repo.dir,
        mode: 'add',
        worktreePath: wtPrune,
        branch: 'lane-prune',
      });
      await fs.rm(wtPrune, { recursive: true, force: true });

      const dryRunRes = await runToolContract(gitWorktreeTool, {
        path: repo.dir,
        mode: 'prune',
        dryRun: true,
      });
      expect(dryRunRes.isError).not.toBe(true);
      expect(getStructured(dryRunRes)).toMatchObject({ mode: 'prune', pruned: [wtPrune] });

      const pruneRes = await runToolContract(gitWorktreeTool, {
        path: repo.dir,
        mode: 'prune',
      });
      expect(pruneRes.isError).not.toBe(true);
      expect(getStructured(pruneRes)).toMatchObject({ mode: 'prune', pruned: [wtPrune] });
    });

    it('maps a commitish that names nothing to ref_not_found', async () => {
      const badRef = path.join(wtBase, 'bad-ref');
      const res = await runToolContract(gitWorktreeTool, {
        path: repo.dir,
        mode: 'add',
        worktreePath: badRef,
        commitish: 'no-such-ref',
      });
      const err = expectErrorReason(res, 'ref_not_found');
      expect(err.code).toBe(JsonRpcErrorCode.NotFound);
      expect(err.data?.ref).toBe('no-such-ref');
      await expect(fs.access(badRef)).rejects.toThrow();
    });

    it('maps a new branch name that already exists to branch_exists', async () => {
      const dupBranch = path.join(wtBase, 'dup-branch');
      const res = await runToolContract(gitWorktreeTool, {
        path: repo.dir,
        mode: 'add',
        worktreePath: dupBranch,
        branch: 'main',
      });
      const err = expectErrorReason(res, 'branch_exists');
      expect(err.code).toBe(JsonRpcErrorCode.Conflict);
      expect(err.data?.branch).toBe('main');
      await expect(fs.access(dupBranch)).rejects.toThrow();
    });

    it('names the directory-derived branch when that branch is checked out in another worktree', async () => {
      const firstAdd = await runToolContract(gitWorktreeTool, {
        path: repo.dir,
        mode: 'add',
        worktreePath: path.join(wtBase, 'first'),
        branch: 'lane-x',
      });
      expect(firstAdd.isError).not.toBe(true);

      // With neither branch nor commitish, git checks out the branch named after the directory.
      await fs.mkdir(path.join(wtBase, 'nested'));
      const res = await runToolContract(gitWorktreeTool, {
        path: repo.dir,
        mode: 'add',
        worktreePath: path.join(wtBase, 'nested', 'lane-x'),
      });
      const err = expectErrorReason(res, 'branch_checked_out');
      expect(err.message).toContain('Branch "lane-x" is already checked out');
      expect(err.data?.branch).toBe('lane-x');
    });

    type RemoveOrMoveInput =
      { mode: 'remove'; force?: boolean } | { mode: 'move'; newPath: string };

    /** Remove and move attempts; a move lands at `<wtBase>/moved`. */
    const removeOrMoveAttempts: Array<{
      label: string;
      input: (base: string) => RemoveOrMoveInput;
    }> = [
      { label: 'remove', input: () => ({ mode: 'remove' }) },
      { label: 'force-remove', input: () => ({ mode: 'remove', force: true }) },
      { label: 'move', input: (base) => ({ mode: 'move', newPath: path.join(base, 'moved') }) },
    ];

    it.each(removeOrMoveAttempts)(
      'refuses to $label the main working tree as worktree_not_found, before any recovery capture',
      async ({ input }) => {
        await repo.writeFile('untracked.txt', 'untracked\n');

        const res = await runToolContract(gitWorktreeTool, {
          path: repo.dir,
          worktreePath: repo.dir,
          ...input(wtBase),
        });
        expect(expectErrorReason(res, 'worktree_not_found').data?.path).toBe(repo.dir);
        await expect(fs.access(path.join(wtBase, 'moved'))).rejects.toThrow();
        expect(repo.git(['for-each-ref', 'refs/git-mcp-server/recovery/']).trim()).toBe('');
      },
    );

    it.each(removeOrMoveAttempts)(
      'refuses to $label a locked worktree as worktree_locked, before any recovery capture',
      async ({ input }) => {
        const locked = path.join(wtBase, 'locked-lane');
        const addRes = await runToolContract(gitWorktreeTool, {
          path: repo.dir,
          mode: 'add',
          worktreePath: locked,
          branch: 'locked-lane',
          lock: true,
        });
        expect(addRes.isError).not.toBe(true);
        await fs.writeFile(path.join(locked, 'untracked.txt'), 'untracked\n', 'utf8');

        const res = await runToolContract(gitWorktreeTool, {
          path: repo.dir,
          worktreePath: locked,
          ...input(wtBase),
        });
        const err = expectErrorReason(res, 'worktree_locked');
        expect(err.code).toBe(JsonRpcErrorCode.Conflict);
        expect(err.data?.path).toBe(locked);
        expect(await fs.readFile(path.join(locked, 'untracked.txt'), 'utf8')).toBe('untracked\n');
        expect(repo.git(['for-each-ref', 'refs/git-mcp-server/recovery/']).trim()).toBe('');
      },
    );

    it('reports head null for a worktree added in a repository with no commits', async () => {
      const unborn = await track(createTempGitRepo({ initialCommit: false }));
      const wt = path.join(wtBase, 'unborn-lane');

      const res = await runToolContract(gitWorktreeTool, {
        path: unborn.dir,
        mode: 'add',
        worktreePath: wt,
      });
      expect(res.isError).not.toBe(true);
      expect(getStructured(res)).toMatchObject({ mode: 'add', worktree: { path: wt, head: null } });
      expect(getText(res.content)).toContain('**HEAD:** (unborn)');
    });

    it('refuses to remove without force or move a worktree with a checked-out submodule, and removes it with force', async () => {
      const submoduleSource = await track(createTempGitRepo({ prefix: 'git-mcp-submodule-' }));
      repo.git(['-c', 'protocol.file.allow=always', 'submodule', 'add', submoduleSource.dir, 'sm']);
      repo.git(['commit', '--no-gpg-sign', '-m', 'chore: add submodule']);
      const wt = path.join(wtBase, 'sm-lane');
      const addRes = await runToolContract(gitWorktreeTool, {
        path: repo.dir,
        mode: 'add',
        worktreePath: wt,
        branch: 'sm-lane',
      });
      expect(addRes.isError).not.toBe(true);
      repo.git(['-C', wt, '-c', 'protocol.file.allow=always', 'submodule', 'update', '--init']);

      const attempts = [
        { mode: 'remove' as const },
        { mode: 'move' as const, newPath: path.join(wtBase, 'moved') },
      ];
      for (const input of attempts) {
        const res = await runToolContract(gitWorktreeTool, {
          path: repo.dir,
          worktreePath: wt,
          ...input,
        });
        const err = expectDeclaredFailure(
          res,
          'worktree_has_submodules',
          JsonRpcErrorCode.Conflict,
          'Pass force true to remove it (its submodule checkouts are deleted uncaptured); git never moves such a worktree, so remove it and add a new one at newPath instead.',
        );
        expect(err.data?.path).toBe(wt);
      }
      expect(await fs.readFile(path.join(wt, 'sm', 'README.md'), 'utf8')).toBe('# Test Repo\n');
      await expect(fs.access(path.join(wtBase, 'moved'))).rejects.toThrow();

      const forced = await runToolContract(gitWorktreeTool, {
        path: repo.dir,
        mode: 'remove',
        worktreePath: wt,
        force: true,
      });
      expect(forced.isError).not.toBe(true);
      expect(getStructured(forced).removed).toBe(wt);
      await expect(fs.access(wt)).rejects.toThrow();
    });
  });
});
