/**
 * @fileoverview Real-git signing matrix tests across `GIT_SIGN_COMMITS` = unset,
 * `true`, and `false` using an ephemeral temp-dir SSH signing key (never
 * touching `~/.ssh`). Covers all seven commit/tag-creating operations:
 * `git_commit`, `git_tag`, `git_merge`, `git_rebase`, `git_cherry_pick`,
 * `git_revert`, and `git_pull` (both `merge` and `rebase` strategies).
 * @module tests/services/signing.test
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { initServerConfig, resetServerConfig } from '@/config/server-config.js';
import { getGitRunner, initGitRunner, resetGitRunner } from '@/services/git/git-runner.js';
import { commitChanges } from '@/services/git/operations/local-write/commit-changes.js';
import { manageTag } from '@/services/git/operations/local-write/manage-tag.js';
import { pullRemote } from '@/services/git/operations/remote/pull-remote.js';
import {
  cherryPickOperation,
  revertOperation,
} from '@/services/git/operations/sequencer/commit-replay.js';
import { mergeOperation } from '@/services/git/operations/sequencer/merge-operation.js';
import { rebaseOperation } from '@/services/git/operations/sequencer/rebase-operation.js';
import { detectInProgressOperation } from '@/services/git/parsers/status.js';
import { readCommitSigned, readCommitsAllSigned } from '@/services/git/signing.js';
import { initWorkingDirectory, resetWorkingDirectory } from '@/services/git/working-directory.js';
import {
  createTempDir,
  createTempGitRepo,
  type TempGitRepo,
  toResolvedRepo,
} from '../helpers/git-test-repo.js';

function hasCommitGpgSig(repo: TempGitRepo, sha: string): boolean {
  const raw = repo.git(['cat-file', 'commit', sha]);
  const blankIdx = raw.indexOf('\n\n');
  const headers = blankIdx === -1 ? raw : raw.slice(0, blankIdx);
  return /^(?:gpgsig|gpgsig-sha256)\s/m.test(headers);
}

function hasTagSshSig(repo: TempGitRepo, tagName: string): boolean {
  const type = repo.git(['cat-file', '-t', `refs/tags/${tagName}`]).trim();
  if (type !== 'tag') return false;
  const raw = repo.git(['cat-file', 'tag', `refs/tags/${tagName}`]);
  return raw.includes('-----BEGIN SSH SIGNATURE-----');
}

describe('SSH signing matrix across all commit/tag-creating operations', () => {
  let keyDir = '';
  let sshKeyPath = '';
  let brokenKeyPath = '';
  let keyDirCleanup: (() => Promise<void>) | undefined;
  const cleanups: Array<() => Promise<void>> = [];

  beforeAll(async () => {
    const tmp = await createTempDir('git-mcp-sshkey-');
    keyDir = tmp.dir;
    keyDirCleanup = tmp.cleanup;
    sshKeyPath = path.join(keyDir, 'id_ed25519');
    brokenKeyPath = path.join(keyDir, 'nonexistent_ed25519');
    execFileSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-f', sshKeyPath], {
      stdio: 'pipe',
    });
  });

  afterAll(async () => {
    if (keyDirCleanup) {
      await keyDirCleanup();
    }
  });

  beforeEach(async () => {
    resetServerConfig();
    resetWorkingDirectory();
    resetGitRunner();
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

  async function makeRepo(options?: Parameters<typeof createTempGitRepo>[0]): Promise<TempGitRepo> {
    const repo = await createTempGitRepo(options);
    cleanups.push(repo.cleanup);
    return repo;
  }

  function configureSshSigning(
    repo: TempGitRepo,
    keyPath: string,
    opts: { commitSign: boolean; tagSign: boolean },
  ): void {
    repo.git(['config', 'gpg.format', 'ssh']);
    repo.git(['config', 'user.signingkey', keyPath]);
    repo.git(['config', 'commit.gpgSign', opts.commitSign ? 'true' : 'false']);
    repo.git(['config', 'tag.gpgSign', opts.tagSign ? 'true' : 'false']);
  }

  /**
   * Builds a local clone paired with a bare origin remote where `main` has
   * diverged (1 local commit + 1 remote commit on non-overlapping files) so
   * `git_pull` creates either a real merge commit or a replayed rebase commit.
   */
  async function makeDivergedRemotePair(): Promise<{ local: TempGitRepo; remote: TempGitRepo }> {
    const remote = await makeRepo({ bare: true, prefix: 'git-mcp-remote-' });
    const seed = await makeRepo({ prefix: 'git-mcp-seed-' });
    seed.git(['remote', 'add', 'origin', remote.dir]);
    seed.git(['push', '-u', 'origin', 'main']);

    const localParent = await createTempDir('git-mcp-local-parent-');
    cleanups.push(localParent.cleanup);
    const localDir = path.join(localParent.dir, 'clone');
    execFileSync('git', ['clone', remote.dir, localDir], { stdio: 'pipe' });
    const realLocalDir = await fs.realpath(localDir);

    const local: TempGitRepo = {
      dir: realLocalDir,
      cleanup: async () => {},
      writeFile: async (relPath: string, content: string) => {
        const full = path.join(realLocalDir, relPath);
        await fs.mkdir(path.dirname(full), { recursive: true });
        await fs.writeFile(full, content, 'utf8');
        return full;
      },
      commitFile: async (relPath: string, content: string, message: string) => {
        const full = path.join(realLocalDir, relPath);
        await fs.mkdir(path.dirname(full), { recursive: true });
        await fs.writeFile(full, content, 'utf8');
        execFileSync('git', ['add', '--', relPath], { cwd: realLocalDir, stdio: 'pipe' });
        execFileSync('git', ['commit', '--no-gpg-sign', '-m', message], {
          cwd: realLocalDir,
          stdio: 'pipe',
        });
        return execFileSync('git', ['rev-parse', 'HEAD'], {
          cwd: realLocalDir,
          encoding: 'utf8',
        }).trim();
      },
      git: (args) =>
        execFileSync('git', [...args], {
          cwd: realLocalDir,
          encoding: 'utf8',
          stdio: ['pipe', 'pipe', 'pipe'],
        }),
    };

    local.git(['config', 'user.name', 'Test User']);
    local.git(['config', 'user.email', 'test@example.com']);
    local.git(['config', 'commit.gpgSign', 'false']);
    local.git(['config', 'tag.gpgSign', 'false']);

    await seed.commitFile('remote-only.txt', 'from remote\n', 'feat: remote commit');
    seed.git(['push', 'origin', 'main']);
    await local.commitFile('local-only.txt', 'from local\n', 'feat: local commit');

    return { local, remote };
  }

  describe('valid SSH key configured (signed: true verified via cat-file)', () => {
    it('signs commit, tag, merge, rebase, cherry-pick, and revert when GIT_SIGN_COMMITS is unset and git config enables signing', async () => {
      initServerConfig({});
      const ctx = createMockContext();

      const repo = await makeRepo();
      configureSshSigning(repo, sshKeyPath, { commitSign: true, tagSign: true });
      const resolved = toResolvedRepo(repo);

      // 1. git_commit
      await repo.writeFile('a.txt', 'hello\n');
      const commitRes = await commitChanges(
        resolved,
        { filesToStage: ['a.txt'], message: 'feat: signed commit' },
        ctx,
      );
      expect(commitRes.signed).toBe(true);
      expect(commitRes.signingWarning).toBeUndefined();
      expect(hasCommitGpgSig(repo, commitRes.commit.hash)).toBe(true);

      // 2. git_tag
      const tagRes = await manageTag(
        resolved,
        { mode: 'create', name: 'v1.0.0', message: 'Signed release' },
        ctx,
      );
      expect(tagRes.tag.signed).toBe(true);
      expect(tagRes.tag.annotated).toBe(true);
      expect(hasTagSshSig(repo, 'v1.0.0')).toBe(true);

      // 3. git_merge (non-fast-forward)
      repo.git(['checkout', '-b', 'feature']);
      const featCommit = await repo.commitFile('feat.txt', 'feature\n', 'feat: on branch');
      repo.git(['checkout', 'main']);
      await repo.commitFile('main-only.txt', 'main\n', 'feat: on main');

      const mergeRes = await mergeOperation(
        resolved,
        { mode: 'start', ref: 'feature', fastForward: 'never' },
        ctx,
      );
      expect(mergeRes.result).toBe('merged');
      expect(mergeRes.signed).toBe(true);
      expect(hasCommitGpgSig(repo, mergeRes.head)).toBe(true);

      // 4. git_cherry_pick
      repo.git(['checkout', '-b', 'pick-source']);
      const pickTarget = await repo.commitFile('picked.txt', 'pick me\n', 'feat: pickable');
      repo.git(['checkout', 'main']);

      const pickRes = await cherryPickOperation(
        resolved,
        { mode: 'start', commits: [pickTarget] },
        ctx,
      );
      expect(pickRes.result).toBe('applied');
      expect(pickRes.signed).toBe(true);
      expect(hasCommitGpgSig(repo, pickRes.head)).toBe(true);

      // 5. git_revert
      const revertRes = await revertOperation(
        resolved,
        { mode: 'start', commits: [pickRes.head] },
        ctx,
      );
      expect(revertRes.result).toBe('applied');
      expect(revertRes.signed).toBe(true);
      expect(hasCommitGpgSig(repo, revertRes.head)).toBe(true);

      // 6. git_rebase
      repo.git(['checkout', '-b', 'rebased-branch', featCommit]);
      await repo.commitFile('rebase-work.txt', 'rebased\n', 'feat: work to rebase');
      const rebaseRes = await rebaseOperation(resolved, { mode: 'start', upstream: 'main' }, ctx);
      expect(rebaseRes.result).toBe('rebased');
      expect(rebaseRes.signed).toBe(true);
      expect(hasCommitGpgSig(repo, rebaseRes.head)).toBe(true);
    });

    /** Pulls a diverged pair whose clone enables commit signing in git config, with GIT_SIGN_COMMITS unset. */
    async function pullWithConfigSigning(strategy: 'merge' | 'rebase') {
      initServerConfig({});
      const pair = await makeDivergedRemotePair();
      configureSshSigning(pair.local, sshKeyPath, { commitSign: true, tagSign: false });
      const res = await pullRemote({ path: pair.local.dir, strategy }, createMockContext());
      return { local: pair.local, res };
    }

    it('signs git_pull with the merge strategy when GIT_SIGN_COMMITS is unset and git config enables signing', async () => {
      const { local, res } = await pullWithConfigSigning('merge');
      expect(res.result).toBe('merged');
      expect(res.signed).toBe(true);
      expect(hasCommitGpgSig(local, res.head ?? '')).toBe(true);
    });

    it('signs git_pull with the rebase strategy when GIT_SIGN_COMMITS is unset and git config enables signing', async () => {
      const { local, res } = await pullWithConfigSigning('rebase');
      expect(res.result).toBe('rebased');
      expect(res.signed).toBe(true);
      expect(hasCommitGpgSig(local, res.head ?? '')).toBe(true);
    });

    it('signs when GIT_SIGN_COMMITS=true even if repo commit.gpgSign/tag.gpgSign are false', async () => {
      initServerConfig({ GIT_SIGN_COMMITS: 'true' });
      const repo = await makeRepo();
      configureSshSigning(repo, sshKeyPath, { commitSign: false, tagSign: false });
      const resolved = toResolvedRepo(repo);
      const ctx = createMockContext();

      await repo.writeFile('forced.txt', 'forced sign\n');
      const commitRes = await commitChanges(
        resolved,
        { filesToStage: ['forced.txt'], message: 'feat: env-forced signed commit' },
        ctx,
      );
      expect(commitRes.signed).toBe(true);
      expect(commitRes.signingWarning).toBeUndefined();
      expect(hasCommitGpgSig(repo, commitRes.commit.hash)).toBe(true);

      // Lightweight call becomes signed annotated tag when GIT_SIGN_COMMITS=true.
      const tagRes = await manageTag(resolved, { mode: 'create', name: 'v2.0.0' }, ctx);
      expect(tagRes.tag.signed).toBe(true);
      expect(hasTagSshSig(repo, 'v2.0.0')).toBe(true);
    });
  });

  describe('broken/missing signing key with GIT_SIGN_COMMITS=true (abort + unsigned fallback + warning)', () => {
    it('falls back to unsigned with signingWarning on commit, tag, merge, cherry-pick, and rebase', async () => {
      initServerConfig({ GIT_SIGN_COMMITS: 'true' });
      const ctx = createMockContext();

      const repo = await makeRepo();
      configureSshSigning(repo, brokenKeyPath, { commitSign: false, tagSign: false });
      const resolved = toResolvedRepo(repo);

      // 1. git_commit
      await repo.writeFile('c.txt', 'fallback commit\n');
      const commitRes = await commitChanges(
        resolved,
        { filesToStage: ['c.txt'], message: 'feat: unsigned fallback commit' },
        ctx,
      );
      expect(commitRes.signed).toBe(false);
      expect(commitRes.signingWarning).toBeTruthy();
      expect(hasCommitGpgSig(repo, commitRes.commit.hash)).toBe(false);

      // 2. git_tag
      const tagRes = await manageTag(
        resolved,
        { mode: 'create', name: 'v-fallback', message: 'Fallback tag' },
        ctx,
      );
      expect(tagRes.tag.signed).toBe(false);
      expect(tagRes.signingWarning).toBeTruthy();
      expect(hasTagSshSig(repo, 'v-fallback')).toBe(false);

      // 3. git_merge
      repo.git(['checkout', '-b', 'feat-fb']);
      const fbBase = await repo.commitFile('fb-branch.txt', 'fb\n', 'feat: fb branch');
      repo.git(['checkout', 'main']);
      await repo.commitFile('fb-main.txt', 'main\n', 'feat: fb main');

      const mergeRes = await mergeOperation(
        resolved,
        { mode: 'start', ref: 'feat-fb', fastForward: 'never' },
        ctx,
      );
      expect(mergeRes.result).toBe('merged');
      expect(mergeRes.signed).toBe(false);
      expect(mergeRes.signingWarning).toBeTruthy();
      expect(await detectInProgressOperation(resolved.gitDir)).toBeUndefined();

      // 4. git_cherry_pick
      repo.git(['checkout', '-b', 'cp-fb']);
      const cpSha = await repo.commitFile('cp-fb.txt', 'cp\n', 'feat: cp fallback');
      repo.git(['checkout', 'main']);

      const pickRes = await cherryPickOperation(resolved, { mode: 'start', commits: [cpSha] }, ctx);
      expect(pickRes.result).toBe('applied');
      expect(pickRes.signed).toBe(false);
      expect(pickRes.signingWarning).toBeTruthy();
      expect(await detectInProgressOperation(resolved.gitDir)).toBeUndefined();

      // 5. git_rebase
      repo.git(['checkout', '-b', 'rb-fb', fbBase]);
      await repo.commitFile('rb-fb.txt', 'rb\n', 'feat: rb fallback');
      const rebaseRes = await rebaseOperation(resolved, { mode: 'start', upstream: 'main' }, ctx);
      expect(rebaseRes.result).toBe('rebased');
      expect(rebaseRes.signed).toBe(false);
      expect(rebaseRes.signingWarning).toBeTruthy();
      expect(await detectInProgressOperation(resolved.gitDir)).toBeUndefined();
    });

    it('falls back to unsigned with signingWarning on git_revert', async () => {
      initServerConfig({ GIT_SIGN_COMMITS: 'true' });
      const ctx = createMockContext();

      const repo = await makeRepo();
      const target = await repo.commitFile('rev.txt', 'revert me\n', 'feat: commit to revert');
      configureSshSigning(repo, brokenKeyPath, { commitSign: false, tagSign: false });
      const resolved = toResolvedRepo(repo);

      const revertRes = await revertOperation(resolved, { mode: 'start', commits: [target] }, ctx);
      expect(revertRes.result).toBe('applied');
      expect(revertRes.signed).toBe(false);
      expect(revertRes.signingWarning).toBeTruthy();
      expect(await detectInProgressOperation(resolved.gitDir)).toBeUndefined();
    });

    it('falls back to unsigned with signingWarning on git_pull (merge and rebase)', async () => {
      initServerConfig({ GIT_SIGN_COMMITS: 'true' });
      const ctx = createMockContext();

      // 7a. git_pull (merge)
      const mergePair = await makeDivergedRemotePair();
      configureSshSigning(mergePair.local, brokenKeyPath, { commitSign: false, tagSign: false });
      const pullMerge = await pullRemote({ path: mergePair.local.dir, strategy: 'merge' }, ctx);
      expect(pullMerge.result).toBe('merged');
      expect(pullMerge.signed).toBe(false);
      expect(pullMerge.signingWarning).toBeTruthy();
      expect(
        await detectInProgressOperation(path.join(mergePair.local.dir, '.git')),
      ).toBeUndefined();

      // 7b. git_pull (rebase)
      const rebasePair = await makeDivergedRemotePair();
      configureSshSigning(rebasePair.local, brokenKeyPath, { commitSign: false, tagSign: false });
      const pullRebase = await pullRemote({ path: rebasePair.local.dir, strategy: 'rebase' }, ctx);
      expect(pullRebase.result).toBe('rebased');
      expect(pullRebase.signed).toBe(false);
      expect(pullRebase.signingWarning).toBeTruthy();
      expect(
        await detectInProgressOperation(path.join(rebasePair.local.dir, '.git')),
      ).toBeUndefined();
    });
  });

  describe('broken/missing signing key with GIT_SIGN_COMMITS unset and commit.gpgSign=true (abort + signing_failed)', () => {
    it('aborts partial state and throws signing_failed on commit, tag, merge, cherry-pick, and rebase', async () => {
      initServerConfig({});
      const ctx = createMockContext();

      const repo = await makeRepo();
      configureSshSigning(repo, brokenKeyPath, { commitSign: true, tagSign: true });
      const resolved = toResolvedRepo(repo);

      // 1. git_commit
      await repo.writeFile('fail-commit.txt', 'fail\n');
      await expect(
        commitChanges(resolved, { filesToStage: ['fail-commit.txt'], message: 'should fail' }, ctx),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ConfigurationError,
        data: { reason: 'signing_failed' },
      });
      repo.git(['reset', '--hard', 'HEAD']);

      // 2. git_tag
      await expect(
        manageTag(resolved, { mode: 'create', name: 'v-fail', message: 'should fail' }, ctx),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ConfigurationError,
        data: { reason: 'signing_failed' },
      });

      // 3. git_merge — verify MERGE_HEAD is cleaned up after abort.
      repo.git(['checkout', '-b', 'feat-fail']);
      const failBranchTip = await repo.commitFile('ff.txt', 'ff\n', 'feat: ff');
      repo.git(['checkout', 'main']);
      await repo.commitFile('mm.txt', 'mm\n', 'feat: mm');

      await expect(
        mergeOperation(resolved, { mode: 'start', ref: 'feat-fail', fastForward: 'never' }, ctx),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ConfigurationError,
        data: { reason: 'signing_failed' },
      });
      expect(await detectInProgressOperation(resolved.gitDir)).toBeUndefined();

      // 4. git_cherry_pick — verify CHERRY_PICK_HEAD is cleaned up.
      await expect(
        cherryPickOperation(resolved, { mode: 'start', commits: [failBranchTip] }, ctx),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ConfigurationError,
        data: { reason: 'signing_failed' },
      });
      expect(await detectInProgressOperation(resolved.gitDir)).toBeUndefined();

      // 5. git_rebase — verify rebase-merge/ is cleaned up.
      repo.git(['checkout', '-b', 'rb-fail', failBranchTip]);
      await repo.commitFile('rb-only.txt', 'rb\n', 'feat: rb-only');
      await expect(
        rebaseOperation(resolved, { mode: 'start', upstream: 'main' }, ctx),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ConfigurationError,
        data: { reason: 'signing_failed' },
      });
      expect(await detectInProgressOperation(resolved.gitDir)).toBeUndefined();
    });

    it('aborts partial state cleanly and throws signing_failed on git_revert', async () => {
      initServerConfig({});
      const ctx = createMockContext();

      const repo = await makeRepo();
      const target = await repo.commitFile('rev-fail.txt', 'revert me\n', 'feat: to revert');
      configureSshSigning(repo, brokenKeyPath, { commitSign: true, tagSign: false });
      const resolved = toResolvedRepo(repo);

      await expect(
        revertOperation(resolved, { mode: 'start', commits: [target] }, ctx),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ConfigurationError,
        data: { reason: 'signing_failed' },
      });
      expect(await detectInProgressOperation(resolved.gitDir)).toBeUndefined();
      // Abort on start must not leave partial staged revert changes behind.
      expect(repo.git(['status', '--porcelain']).trim()).toBe('');
    });

    it('aborts partial state and throws signing_failed on git_pull (merge and rebase)', async () => {
      initServerConfig({});
      const ctx = createMockContext();

      // 7a. git_pull (merge)
      const mergePair = await makeDivergedRemotePair();
      configureSshSigning(mergePair.local, brokenKeyPath, { commitSign: true, tagSign: false });
      await expect(
        pullRemote({ path: mergePair.local.dir, strategy: 'merge' }, ctx),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ConfigurationError,
        data: { reason: 'signing_failed' },
      });
      expect(
        await detectInProgressOperation(path.join(mergePair.local.dir, '.git')),
      ).toBeUndefined();

      // 7b. git_pull (rebase)
      const rebasePair = await makeDivergedRemotePair();
      configureSshSigning(rebasePair.local, brokenKeyPath, { commitSign: true, tagSign: false });
      await expect(
        pullRemote({ path: rebasePair.local.dir, strategy: 'rebase' }, ctx),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ConfigurationError,
        data: { reason: 'signing_failed' },
      });
      expect(
        await detectInProgressOperation(path.join(rebasePair.local.dir, '.git')),
      ).toBeUndefined();
    });
  });

  describe('continuing after a conflict', () => {
    const continueRebase = (repo: TempGitRepo) =>
      rebaseOperation(toResolvedRepo(repo), { mode: 'continue' }, createMockContext());

    /** Leaves a rebase of `topic` onto `main` stopped on a conflict, resolved and staged. */
    async function stopRebase(repo: TempGitRepo, rebaseArgs?: readonly string[]): Promise<void> {
      await repo.commitFile('c.txt', 'base\n', 'feat: base');
      repo.git(['checkout', '-b', 'topic']);
      await repo.commitFile('c.txt', 'topic\n', 'feat: topic');
      repo.git(['checkout', 'main']);
      await repo.commitFile('c.txt', 'main\n', 'feat: main');
      repo.git(['checkout', 'topic']);
      if (rebaseArgs !== undefined) {
        expect(() => repo.git(['rebase', ...rebaseArgs, 'main'])).toThrow();
      } else {
        await rebaseOperation(toResolvedRepo(repo), { upstream: 'main' }, createMockContext());
      }
      await repo.writeFile('c.txt', 'resolved\n');
      repo.git(['add', 'c.txt']);
    }

    it('signs a rebase continue as the rebase was started, with the key it was given', async () => {
      const repo = await makeRepo();
      configureSshSigning(repo, sshKeyPath, { commitSign: true, tagSign: false });
      await stopRebase(repo);
      expect(await continueRebase(repo)).toMatchObject({ result: 'continued', signed: true });
      expect(hasCommitGpgSig(repo, 'HEAD')).toBe(true);

      // Started by hand with a key id of its own, over a configured key that cannot sign.
      const keyed = await makeRepo();
      configureSshSigning(keyed, brokenKeyPath, { commitSign: false, tagSign: false });
      await stopRebase(keyed, [`-S${sshKeyPath}`]);
      await continueRebase(keyed);
      expect(hasCommitGpgSig(keyed, 'HEAD')).toBe(true);
    });

    it('leaves a rebase continue unsigned under GIT_SIGN_COMMITS=false', async () => {
      vi.stubEnv('GIT_SIGN_COMMITS', 'false');
      resetServerConfig();
      const repo = await makeRepo();
      configureSshSigning(repo, brokenKeyPath, { commitSign: true, tagSign: false });
      await stopRebase(repo);
      expect(await continueRebase(repo)).toMatchObject({ result: 'continued', signed: false });
    });

    it('keeps the resolution and the rebase when a continue cannot sign, then finishes it', async () => {
      const repo = await makeRepo();
      configureSshSigning(repo, sshKeyPath, { commitSign: true, tagSign: false });
      await stopRebase(repo);
      const head = repo.git(['rev-parse', 'HEAD']);
      repo.git(['config', 'user.signingkey', brokenKeyPath]);
      await expect(continueRebase(repo)).rejects.toMatchObject({
        data: { reason: 'signing_failed' },
      });
      expect(repo.git(['rev-parse', 'HEAD'])).toBe(head);
      expect(repo.git(['diff', '--cached', '--name-only']).trim()).toBe('c.txt');

      repo.git(['config', 'user.signingkey', sshKeyPath]);
      expect(await continueRebase(repo)).toMatchObject({ result: 'continued', signed: true });
    });
  });

  /** ssh-keygen then names only the key file and the passphrase, so the key's path must not say "ssh". */
  describe('a key locked with a passphrase', () => {
    let lockedKeyPath = '';

    beforeEach(async () => {
      const tmp = await createTempDir('git-mcp-locked-');
      cleanups.push(tmp.cleanup);
      lockedKeyPath = path.join(tmp.dir, 'id');
      execFileSync('ssh-keygen', ['-t', 'ed25519', '-N', 'secret', '-f', lockedKeyPath], {
        stdio: 'pipe',
      });
    });

    it('fails git_tag with signing_failed, and falls back unsigned with GIT_SIGN_COMMITS=true', async () => {
      const repo = await makeRepo();
      await repo.commitFile('a.txt', 'a\n', 'feat: a');
      configureSshSigning(repo, lockedKeyPath, { commitSign: false, tagSign: true });
      const createTag = () =>
        manageTag(
          toResolvedRepo(repo),
          { mode: 'create', name: 'v1', message: 'v1' },
          createMockContext(),
        );
      await expect(createTag()).rejects.toMatchObject({ data: { reason: 'signing_failed' } });

      vi.stubEnv('GIT_SIGN_COMMITS', 'true');
      resetServerConfig();
      expect(await createTag()).toMatchObject({
        signingWarning: expect.stringContaining('unsigned'),
        tag: { signed: false },
      });
      expect(hasTagSshSig(repo, 'v1')).toBe(false);
    });

    it.each(['continue', 'skip'] as const)(
      'fails a cherry-pick and rebase %s with signing_failed',
      async (mode) => {
        const repo = await makeRepo();
        await repo.commitFile('c.txt', 'base\n', 'feat: base');
        repo.git(['checkout', '-b', 'topic']);
        await repo.commitFile('c.txt', 'topic\n', 'feat: topic');
        await repo.commitFile('d.txt', 'd\n', 'feat: d');
        repo.git(['checkout', 'main']);
        await repo.commitFile('c.txt', 'main\n', 'feat: main');
        configureSshSigning(repo, lockedKeyPath, { commitSign: true, tagSign: false });
        const resolved = toResolvedRepo(repo);
        const ctx = createMockContext();
        const settle = async () => {
          if (mode === 'skip') return;
          await repo.writeFile('c.txt', 'resolved\n');
          repo.git(['add', 'c.txt']);
        };

        await cherryPickOperation(resolved, { commits: ['main..topic'] }, ctx);
        await settle();
        await expect(cherryPickOperation(resolved, { mode }, ctx)).rejects.toMatchObject({
          data: { reason: 'signing_failed' },
        });
        await cherryPickOperation(resolved, { mode: 'abort' }, ctx);

        repo.git(['checkout', 'topic']);
        await rebaseOperation(resolved, { upstream: 'main' }, ctx);
        await settle();
        await expect(rebaseOperation(resolved, { mode }, ctx)).rejects.toMatchObject({
          data: { reason: 'signing_failed' },
        });
      },
    );
  });

  describe('signature read-back', () => {
    it('reads up to 100 commits per git process and reports signed only when every commit carries a signature', async () => {
      initServerConfig({});
      const ctx = createMockContext();
      const repo = await makeRepo();
      configureSshSigning(repo, sshKeyPath, { commitSign: false, tagSign: false });
      await repo.writeFile('signed.txt', 'signed\n');
      repo.git(['add', '--', 'signed.txt']);
      repo.git(['commit', '--gpg-sign', '-m', 'feat: signed']);
      const signedSha = repo.git(['rev-parse', 'HEAD']).trim();
      const unsignedSha = await repo.commitFile('unsigned.txt', 'unsigned\n', 'feat: unsigned');

      const runner = getGitRunner();
      const execSpy = vi.spyOn(runner, 'exec');
      try {
        expect(await readCommitsAllSigned(repo.dir, Array(150).fill(signedSha), runner, ctx)).toBe(
          true,
        );
        expect(execSpy).toHaveBeenCalledTimes(2);

        expect(
          await readCommitsAllSigned(
            repo.dir,
            [...Array(100).fill(signedSha), unsignedSha],
            runner,
            ctx,
          ),
        ).toBe(false);
        expect(await readCommitsAllSigned(repo.dir, [], runner, ctx)).toBe(false);
        expect(await readCommitSigned(repo.dir, signedSha, runner, ctx)).toBe(true);
        expect(await readCommitSigned(repo.dir, unsignedSha, runner, ctx)).toBe(false);
      } finally {
        execSpy.mockRestore();
      }
    });
  });

  describe('GIT_SIGN_COMMITS=false (never sign even when repo enables signing)', () => {
    it('creates unsigned commit, tag, merge, rebase, cherry-pick, and revert with no signingWarning', async () => {
      initServerConfig({ GIT_SIGN_COMMITS: 'false' });
      const ctx = createMockContext();

      const repo = await makeRepo();
      configureSshSigning(repo, sshKeyPath, { commitSign: true, tagSign: true });
      const resolved = toResolvedRepo(repo);

      await repo.writeFile('unsigned.txt', 'unsigned\n');
      const commitRes = await commitChanges(
        resolved,
        { filesToStage: ['unsigned.txt'], message: 'feat: explicitly unsigned' },
        ctx,
      );
      expect(commitRes.signed).toBe(false);
      expect(commitRes.signingWarning).toBeUndefined();
      expect(hasCommitGpgSig(repo, commitRes.commit.hash)).toBe(false);

      const tagRes = await manageTag(
        resolved,
        { mode: 'create', name: 'v-unsigned', message: 'Unsigned annotated tag' },
        ctx,
      );
      expect(tagRes.tag.signed).toBe(false);
      expect(tagRes.signingWarning).toBeUndefined();
      expect(hasTagSshSig(repo, 'v-unsigned')).toBe(false);

      repo.git(['checkout', '-b', 'feat-nosign']);
      const branchTip = await repo.commitFile('ns.txt', 'ns\n', 'feat: ns');
      repo.git(['checkout', 'main']);
      await repo.commitFile('ns-main.txt', 'ns-main\n', 'feat: ns-main');

      const mergeRes = await mergeOperation(
        resolved,
        { mode: 'start', ref: 'feat-nosign', fastForward: 'never' },
        ctx,
      );
      expect(mergeRes.signed).toBe(false);
      expect(mergeRes.signingWarning).toBeUndefined();
      expect(hasCommitGpgSig(repo, mergeRes.head)).toBe(false);

      repo.git(['checkout', '-b', 'rb-nosign', branchTip]);
      await repo.commitFile('rb-ns.txt', 'rb-ns\n', 'feat: rb-ns');
      const rebaseRes = await rebaseOperation(resolved, { mode: 'start', upstream: 'main' }, ctx);
      expect(rebaseRes.signed).toBe(false);
      expect(rebaseRes.signingWarning).toBeUndefined();
      expect(hasCommitGpgSig(repo, rebaseRes.head)).toBe(false);

      repo.git(['checkout', '-b', 'pick-nosign-src']);
      const pickSrc = await repo.commitFile('pick-ns.txt', 'pick-ns\n', 'feat: pick-ns');
      repo.git(['checkout', 'main']);

      const pickRes = await cherryPickOperation(
        resolved,
        { mode: 'start', commits: [pickSrc] },
        ctx,
      );
      expect(pickRes.result).toBe('applied');
      expect(pickRes.signed).toBe(false);
      expect(pickRes.signingWarning).toBeUndefined();
      expect(hasCommitGpgSig(repo, pickRes.head)).toBe(false);

      const revertRes = await revertOperation(
        resolved,
        { mode: 'start', commits: [pickRes.head] },
        ctx,
      );
      expect(revertRes.signed).toBe(false);
      expect(revertRes.signingWarning).toBeUndefined();
      expect(hasCommitGpgSig(repo, revertRes.head)).toBe(false);
    });

    it('creates unsigned git_pull (merge and rebase) with no signingWarning', async () => {
      initServerConfig({ GIT_SIGN_COMMITS: 'false' });
      const ctx = createMockContext();

      const mergePair = await makeDivergedRemotePair();
      configureSshSigning(mergePair.local, sshKeyPath, { commitSign: true, tagSign: true });
      const pullMerge = await pullRemote({ path: mergePair.local.dir, strategy: 'merge' }, ctx);
      expect(pullMerge.signed).toBe(false);
      expect(pullMerge.signingWarning).toBeUndefined();
      expect(hasCommitGpgSig(mergePair.local, pullMerge.head ?? '')).toBe(false);

      const rebasePair = await makeDivergedRemotePair();
      configureSshSigning(rebasePair.local, sshKeyPath, { commitSign: true, tagSign: true });
      const pullRebase = await pullRemote({ path: rebasePair.local.dir, strategy: 'rebase' }, ctx);
      expect(pullRebase.signed).toBe(false);
      expect(pullRebase.signingWarning).toBeUndefined();
      expect(hasCommitGpgSig(rebasePair.local, pullRebase.head ?? '')).toBe(false);
    });
  });

  describe('tag.forceSignAnnotated (git config signs annotated tags only)', () => {
    async function makeForceSignAnnotatedRepo(keyPath: string): Promise<TempGitRepo> {
      const repo = await makeRepo();
      configureSshSigning(repo, keyPath, { commitSign: false, tagSign: false });
      repo.git(['config', 'tag.forceSignAnnotated', 'true']);
      return repo;
    }

    it('signs an annotated tag and leaves a lightweight tag lightweight when GIT_SIGN_COMMITS is unset', async () => {
      initServerConfig({});
      const ctx = createMockContext();
      const repo = await makeForceSignAnnotatedRepo(sshKeyPath);
      const resolved = toResolvedRepo(repo);

      const annotated = await manageTag(
        resolved,
        { mode: 'create', name: 'v1.0.0', message: 'Release' },
        ctx,
      );
      expect(annotated.tag).toMatchObject({ annotated: true, signed: true });
      expect(annotated.signingWarning).toBeUndefined();
      expect(hasTagSshSig(repo, 'v1.0.0')).toBe(true);

      const lightweight = await manageTag(resolved, { mode: 'create', name: 'v1-light' }, ctx);
      expect(lightweight.tag).toMatchObject({ annotated: false, signed: false });
    });

    it('throws signing_failed when the setting asks for a signature the key cannot make, with GIT_SIGN_COMMITS unset', async () => {
      initServerConfig({});
      const repo = await makeForceSignAnnotatedRepo(brokenKeyPath);

      await expect(
        manageTag(
          toResolvedRepo(repo),
          { mode: 'create', name: 'v-fail', message: 'should fail' },
          createMockContext(),
        ),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ConfigurationError,
        data: { reason: 'signing_failed' },
      });
      expect(repo.git(['tag', '--list'])).toBe('');
    });

    it('creates an unsigned annotated tag when GIT_SIGN_COMMITS=false', async () => {
      initServerConfig({ GIT_SIGN_COMMITS: 'false' });
      const repo = await makeForceSignAnnotatedRepo(sshKeyPath);

      const res = await manageTag(
        toResolvedRepo(repo),
        { mode: 'create', name: 'v-unsigned', message: 'Unsigned' },
        createMockContext(),
      );
      expect(res.tag).toMatchObject({ annotated: true, signed: false });
      expect(res.signingWarning).toBeUndefined();
      expect(hasTagSshSig(repo, 'v-unsigned')).toBe(false);
    });

    it('falls back to an unsigned annotated tag when GIT_SIGN_COMMITS=true and signing fails', async () => {
      initServerConfig({ GIT_SIGN_COMMITS: 'true' });
      const repo = await makeForceSignAnnotatedRepo(brokenKeyPath);

      const res = await manageTag(
        toResolvedRepo(repo),
        { mode: 'create', name: 'v-fallback', message: 'Fallback' },
        createMockContext(),
      );
      expect(res.tag).toMatchObject({ annotated: true, signed: false });
      expect(res.signingWarning).toBeTruthy();
      expect(hasTagSshSig(repo, 'v-fallback')).toBe(false);
    });
  });
});
