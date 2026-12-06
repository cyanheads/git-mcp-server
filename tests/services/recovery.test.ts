/**
 * @fileoverview Real-git tests for non-expiring recovery captures under
 * `refs/git-mcp-server/recovery/`: every destructive trigger, unborn-repo
 * capture, mid-conflict UU/DU capture, per-path untracked/ignored capture under
 * `git_switch`, restore round-trips, `git gc --prune=now --aggressive`
 * survival, and `capture_failed` atomic gating.
 * @module tests/services/recovery.test
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initServerConfig, resetServerConfig } from '@/config/server-config.js';
import { getGitRunner, initGitRunner, resetGitRunner } from '@/services/git/git-runner.js';
import { manageBranch } from '@/services/git/operations/local-write/manage-branch.js';
import { manageTag } from '@/services/git/operations/local-write/manage-tag.js';
import { resetRepository } from '@/services/git/operations/local-write/reset-repository.js';
import { restorePaths } from '@/services/git/operations/local-write/restore-paths.js';
import { stashOperation } from '@/services/git/operations/local-write/stash-operation.js';
import { switchBranch } from '@/services/git/operations/local-write/switch-branch.js';
import { mergeOperation } from '@/services/git/operations/sequencer/merge-operation.js';
import { RECOVERY_REF_PREFIX } from '@/services/git/parsers/refs.js';
import { captureWorkingTreeAndPaths } from '@/services/git/recovery.js';
import { createTempGitRepo, type TempGitRepo, toResolvedRepo } from '../helpers/git-test-repo.js';

describe('Recovery captures and restore round-trips', () => {
  const cleanups: Array<() => Promise<void>> = [];

  beforeEach(async () => {
    resetServerConfig();
    resetGitRunner();
    initServerConfig({});
    await initGitRunner();
  });

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
    resetGitRunner();
    resetServerConfig();
    vi.unstubAllEnvs();
  });

  async function makeRepo(options?: Parameters<typeof createTempGitRepo>[0]): Promise<TempGitRepo> {
    const repo = await createTempGitRepo(options);
    cleanups.push(repo.cleanup);
    return repo;
  }

  describe('capture triggers', () => {
    it('git_reset --hard and --merge capture dirty tracked changes and old tip', async () => {
      const repo = await makeRepo();
      const c1 = await repo.commitFile('notes.txt', 'v1\n', 'feat: v1');
      const c2 = await repo.commitFile('notes.txt', 'v2\n', 'feat: v2');
      await repo.writeFile('notes.txt', 'uncommitted hard edit\n');

      const ctx = createMockContext();
      const resolved = toResolvedRepo(repo);

      const hardRes = await resetRepository(resolved, { mode: 'hard', target: c1 }, ctx);
      expect(hardRes.head).toBe(c1);
      expect(hardRes.previousHead).toBe(c2);
      expect(hardRes.commitsLeft).toBe(1);

      const filesPin = hardRes.recovery?.find((r) => r.kind === 'files');
      const tipPin = hardRes.recovery?.find((r) => r.kind === 'tip');
      expect(filesPin?.ref.startsWith(RECOVERY_REF_PREFIX)).toBe(true);
      expect(tipPin?.hash).toBe(c2);

      // Verify captured file content matches the discarded edit.
      const capturedText = repo.git(['show', `${filesPin?.hash}:notes.txt`]);
      expect(capturedText).toBe('uncommitted hard edit\n');

      // Also verify `git_reset --merge` captures dirty staged/tracked changes.
      await repo.writeFile('notes.txt', 'staged merge-reset edit\n');
      repo.git(['add', '--', 'notes.txt']);
      const mergeRes = await resetRepository(resolved, { mode: 'merge', target: 'HEAD' }, ctx);
      const mergeFilesPin = mergeRes.recovery?.find((r) => r.kind === 'files');
      expect(mergeFilesPin).toBeDefined();
      expect(repo.git(['show', `${mergeFilesPin?.hash}:notes.txt`])).toBe(
        'staged merge-reset edit\n',
      );
    });

    it('git_restore (worktree and both) captures discarded tracked edits', async () => {
      const repo = await makeRepo();
      await repo.commitFile('doc.txt', 'committed\n', 'feat: add doc');
      await repo.writeFile('doc.txt', 'discarded worktree draft\n');

      const ctx = createMockContext();
      const resolved = toResolvedRepo(repo);

      const wtRes = await restorePaths(resolved, { paths: ['doc.txt'], target: 'worktree' }, ctx);
      const wtPin = wtRes.recovery?.find((r) => r.kind === 'files');
      expect(wtPin).toBeDefined();
      expect(repo.git(['show', `${wtPin?.hash}:doc.txt`])).toBe('discarded worktree draft\n');
      expect(await fs.readFile(path.join(repo.dir, 'doc.txt'), 'utf8')).toBe('committed\n');

      // Test `target: 'both'` with staged + unstaged edits.
      await repo.writeFile('doc.txt', 'staged draft\n');
      repo.git(['add', '--', 'doc.txt']);
      await repo.writeFile('doc.txt', 'worktree on top of staged\n');

      const bothRes = await restorePaths(resolved, { paths: ['doc.txt'], target: 'both' }, ctx);
      const bothPin = bothRes.recovery?.find((r) => r.kind === 'files');
      expect(bothPin).toBeDefined();
      expect(repo.git(['show', `${bothPin?.hash}:doc.txt`])).toBe('worktree on top of staged\n');
      // Second parent of the capture holds the index snapshot.
      expect(repo.git(['show', `${bothPin?.hash}^2:doc.txt`])).toBe('staged draft\n');
    });

    it('git_reset --hard captures an untracked file that an incoming directory replaces, without sweeping untracked directories', async () => {
      const repo = await makeRepo();
      const base = repo.git(['rev-parse', 'HEAD']).trim();
      await repo.writeFile('d/a.txt', 'incoming file\n');
      await repo.writeFile('vendor/new.txt', 'incoming vendor file\n');
      repo.git(['add', '--', 'd/a.txt', 'vendor/new.txt']);
      repo.git(['commit', '--no-gpg-sign', '-m', 'feat: add d/a.txt and vendor/new.txt']);
      const withDirs = repo.git(['rev-parse', 'HEAD']).trim();
      repo.git(['reset', '--hard', base]);

      await repo.writeFile('d', 'precious untracked file\n');
      await repo.writeFile('vendor/keep.txt', 'unrelated untracked file\n');

      const ctx = createMockContext();
      const res = await resetRepository(
        toResolvedRepo(repo),
        { mode: 'hard', target: withDirs },
        ctx,
      );

      expect(await fs.readFile(path.join(repo.dir, 'd/a.txt'), 'utf8')).toBe('incoming file\n');
      const cap = res.recovery?.find((r) => r.kind === 'files');
      expect(cap?.paths).toEqual(['d']);
      expect(repo.git(['show', `${cap?.hash}:d`])).toBe('precious untracked file\n');
      expect(repo.git(['ls-tree', '-r', '--name-only', cap?.hash ?? ''])).not.toContain(
        'vendor/keep.txt',
      );
    });

    it('git_reset --hard mid-conflict keeps a staged resolution in the index capture while another path is still conflicted', async () => {
      const repo = await makeRepo();
      await repo.writeFile('a.txt', 'base a\n');
      await repo.writeFile('b.txt', 'base b\n');
      repo.git(['add', '--', 'a.txt', 'b.txt']);
      repo.git(['commit', '--no-gpg-sign', '-m', 'feat: base']);
      repo.git(['checkout', '-b', 'theirs']);
      await repo.writeFile('a.txt', 'theirs a\n');
      await repo.writeFile('b.txt', 'theirs b\n');
      repo.git(['commit', '--no-gpg-sign', '-am', 'feat: theirs']);
      repo.git(['checkout', 'main']);
      await repo.writeFile('a.txt', 'ours a\n');
      await repo.writeFile('b.txt', 'ours b\n');
      repo.git(['commit', '--no-gpg-sign', '-am', 'feat: ours']);

      const ctx = createMockContext();
      const resolved = toResolvedRepo(repo);
      const start = await mergeOperation(resolved, { mode: 'start', ref: 'theirs' }, ctx);
      expect(start.result).toBe('conflicts');

      // Resolve and stage a.txt, then keep editing it; b.txt stays conflicted.
      await repo.writeFile('a.txt', 'staged resolution\n');
      repo.git(['add', '--', 'a.txt']);
      await repo.writeFile('a.txt', 'later unstaged edit\n');

      const resetRes = await resetRepository(resolved, { mode: 'hard', target: 'HEAD' }, ctx);
      expect(await fs.readFile(path.join(repo.dir, 'a.txt'), 'utf8')).toBe('ours a\n');
      const cap = resetRes.recovery?.find((r) => r.kind === 'files');
      expect(cap).toBeDefined();

      // Second parent = index as it was: the staged resolution, and HEAD's version of the conflicted path.
      expect(repo.git(['show', `${cap?.hash}^2:a.txt`])).toBe('staged resolution\n');
      expect(repo.git(['show', `${cap?.hash}^2:b.txt`])).toBe('ours b\n');
      // Capture tree = working tree, conflict markers included.
      expect(repo.git(['show', `${cap?.hash}:a.txt`])).toBe('later unstaged edit\n');
      expect(repo.git(['show', `${cap?.hash}:b.txt`])).toContain('<<<<<<<');
    });

    it('captures cleanly in an unborn repository (no HEAD commit yet) as a parentless recovery commit', async () => {
      const repo = await makeRepo({ initialCommit: false });
      await repo.writeFile('draft.txt', 'unborn staged content\n');
      repo.git(['add', '--', 'draft.txt']);
      await repo.writeFile('draft.txt', 'unborn working tree content\n');
      await repo.writeFile('untracked.txt', 'at-risk untracked\n');

      const runner = getGitRunner();
      const ctx = createMockContext();
      const entry = await captureWorkingTreeAndPaths({
        root: repo.dir,
        gitDir: path.join(repo.dir, '.git'),
        tool: 'git_restore',
        mode: 'worktree',
        includeTracked: true,
        explicitUntrackedPaths: ['untracked.txt'],
        runner,
        ctx,
      });

      expect(entry).not.toBeNull();
      expect(entry?.kind).toBe('files');
      expect(entry?.ref.startsWith(RECOVERY_REF_PREFIX)).toBe(true);

      // Verify the recovery commit has zero parents (parentless root commit).
      const rawCommit = repo.git(['cat-file', '-p', entry?.hash ?? '']);
      expect(rawCommit).not.toMatch(/^parent /m);
      expect(repo.git(['show', `${entry?.hash}:draft.txt`])).toBe('unborn working tree content\n');
      expect(repo.git(['show', `${entry?.hash}:untracked.txt`])).toBe('at-risk untracked\n');
    });

    it('captures mid-conflict UU and DU partial resolutions when aborting a merge', async () => {
      const repo = await makeRepo();
      await repo.commitFile('shared.txt', 'base shared\n', 'feat: add shared');
      await repo.commitFile('removed-by-us.txt', 'base removable\n', 'feat: add removable');

      // Branch `theirs` modifies both files.
      repo.git(['checkout', '-b', 'theirs']);
      await repo.commitFile('shared.txt', 'theirs shared\n', 'feat: theirs modifies shared');
      await repo.commitFile(
        'removed-by-us.txt',
        'theirs modified removable\n',
        'feat: theirs modifies removable',
      );

      // Branch `main` modifies `shared.txt` (UU) and deletes `removed-by-us.txt` (DU).
      repo.git(['checkout', 'main']);
      await repo.commitFile('shared.txt', 'ours shared\n', 'feat: ours modifies shared');
      repo.git(['rm', '--', 'removed-by-us.txt']);
      repo.git(['commit', '--no-gpg-sign', '-m', 'chore: ours deletes removable']);

      const ctx = createMockContext();
      const resolved = toResolvedRepo(repo);

      const mergeStart = await mergeOperation(resolved, { mode: 'start', ref: 'theirs' }, ctx);
      expect(mergeStart.result).toBe('conflicts');
      const byPath = new Map((mergeStart.conflicts ?? []).map((c) => [c.path, c.kind]));
      expect(byPath.get('shared.txt')).toBe('both-modified');
      expect(byPath.get('removed-by-us.txt')).toBe('deleted-by-us');

      // Write partial human/agent conflict resolution into working tree before aborting.
      await repo.writeFile('shared.txt', 'careful partial resolution\n');
      await repo.writeFile('removed-by-us.txt', 'partial resolution for DU file\n');

      const abortRes = await mergeOperation(resolved, { mode: 'abort' }, ctx);
      expect(abortRes.result).toBe('aborted');
      const cap = abortRes.recovery?.find((r) => r.kind === 'files');
      expect(cap).toBeDefined();

      // Both partial resolutions must be preserved in the recovery capture tree.
      expect(repo.git(['show', `${cap?.hash}:shared.txt`])).toBe('careful partial resolution\n');
      expect(repo.git(['show', `${cap?.hash}:removed-by-us.txt`])).toBe(
        'partial resolution for DU file\n',
      );

      // No leftover temporary index files in `.git`.
      const gitDirEntries = await fs.readdir(path.join(repo.dir, '.git'));
      expect(gitDirEntries.some((name) => name.startsWith('git-mcp-recovery-index-'))).toBe(false);
    });

    it('captures per-path ignored .env overwritten by git_switch without sweeping an unrelated untracked dir', async () => {
      const repo = await makeRepo();
      await repo.commitFile('.gitignore', '.env\n', 'chore: ignore .env');

      // Branch `with-env` commits `.env`.
      repo.git(['checkout', '-b', 'with-env']);
      await repo.writeFile('.env', 'SECRET=from-branch\n');
      repo.git(['add', '-f', '--', '.env']);
      repo.git(['commit', '--no-gpg-sign', '-m', 'chore: commit .env on branch']);

      // Back on `main`, place a local ignored `.env` AND an unrelated untracked nested dir.
      repo.git(['checkout', 'main']);
      await repo.writeFile('.env', 'SECRET=precious-local\n');
      await repo.writeFile('untracked-dir/sub/keep.txt', 'unrelated untracked content\n');

      const ctx = createMockContext();
      const resolved = toResolvedRepo(repo);

      const switchRes = await switchBranch(resolved, { target: 'with-env' }, ctx);
      expect(switchRes.branch).toBe('with-env');

      // Local `.env` was overwritten by the branch commit, so it must be captured.
      expect(await fs.readFile(path.join(repo.dir, '.env'), 'utf8')).toBe('SECRET=from-branch\n');
      const cap = switchRes.recovery?.find((r) => r.kind === 'files');
      expect(cap).toBeDefined();
      expect(cap?.paths).toEqual(['.env']);
      expect(repo.git(['show', `${cap?.hash}:.env`])).toBe('SECRET=precious-local\n');

      // The unrelated untracked directory must NOT be swept into the capture commit tree.
      const treeFiles = repo
        .git(['ls-tree', '-r', '--name-only', cap?.hash ?? ''])
        .trim()
        .split('\n');
      expect(treeFiles).toContain('.env');
      expect(treeFiles).not.toContain('untracked-dir/sub/keep.txt');
      // And the unrelated untracked file remains untouched on disk.
      expect(await fs.readFile(path.join(repo.dir, 'untracked-dir/sub/keep.txt'), 'utf8')).toBe(
        'unrelated untracked content\n',
      );
    });

    it('pins old tips on git_branch delete, force-create, and force-rename', async () => {
      const repo = await makeRepo();
      const baseSha = repo.git(['rev-parse', 'HEAD']).trim();

      repo.git(['checkout', '-b', 'feat-delete']);
      const delTip = await repo.commitFile('del.txt', 'delete me\n', 'feat: delete branch tip');
      repo.git(['checkout', 'main']);

      repo.git(['checkout', '-b', 'feat-overwrite']);
      const overwriteTip = await repo.commitFile(
        'over.txt',
        'overwrite me\n',
        'feat: overwrite branch tip',
      );
      repo.git(['checkout', 'main']);

      repo.git(['checkout', '-b', 'feat-target']);
      const renameTargetTip = await repo.commitFile(
        'target.txt',
        'target tip\n',
        'feat: rename target tip',
      );
      repo.git(['checkout', 'main']);
      repo.git(['branch', 'feat-source', baseSha]);

      const ctx = createMockContext();
      const resolved = toResolvedRepo(repo);

      // Delete unmerged branch with force.
      const delRes = await manageBranch(
        resolved,
        { mode: 'delete', name: 'feat-delete', force: true },
        ctx,
      );
      expect(delRes.recovery?.[0]).toMatchObject({ kind: 'tip', hash: delTip });

      // Force-create existing branch at main.
      const forceCreateRes = await manageBranch(
        resolved,
        { mode: 'create', name: 'feat-overwrite', startPoint: 'main', force: true },
        ctx,
      );
      expect(forceCreateRes.recovery?.[0]).toMatchObject({ kind: 'tip', hash: overwriteTip });

      // Force-rename onto existing branch.
      const forceRenameRes = await manageBranch(
        resolved,
        { mode: 'rename', name: 'feat-source', newName: 'feat-target', force: true },
        ctx,
      );
      expect(forceRenameRes.recovery?.[0]).toMatchObject({ kind: 'tip', hash: renameTargetTip });
    });

    it('pins old tag objects on git_tag delete and force-create', async () => {
      const repo = await makeRepo();
      const c1 = repo.git(['rev-parse', 'HEAD']).trim();
      await repo.commitFile('next.txt', 'next\n', 'feat: second commit');

      repo.git(['tag', '-a', 'v1.0', '-m', 'Initial annotated tag', c1]);
      const tagObjSha = repo.git(['rev-parse', 'refs/tags/v1.0']).trim();

      const ctx = createMockContext();
      const resolved = toResolvedRepo(repo);

      // Force-repoint tag to HEAD.
      const forceTagRes = await manageTag(
        resolved,
        { mode: 'create', name: 'v1.0', target: 'HEAD', message: 'Moved tag', force: true },
        ctx,
      );
      expect(forceTagRes.recovery?.[0]).toMatchObject({ kind: 'tag', hash: tagObjSha });

      const movedTagSha = repo.git(['rev-parse', 'refs/tags/v1.0']).trim();

      // Delete tag.
      const delTagRes = await manageTag(resolved, { mode: 'delete', name: 'v1.0' }, ctx);
      expect(delTagRes.recovery?.[0]).toMatchObject({ kind: 'tag', hash: movedTagSha });
    });

    it('pins dropped stash commits on git_stash drop, clear, and clean pop', async () => {
      const repo = await makeRepo();
      const ctx = createMockContext();
      const resolved = toResolvedRepo(repo);

      // Push 3 stashes.
      await repo.writeFile('README.md', '# stash 1\n');
      const push1 = await stashOperation(resolved, { mode: 'push', message: 'stash-1' }, ctx);
      const hash1 = push1.stash?.hash ?? '';

      await repo.writeFile('README.md', '# stash 2\n');
      const push2 = await stashOperation(resolved, { mode: 'push', message: 'stash-2' }, ctx);
      const hash2 = push2.stash?.hash ?? '';

      await repo.writeFile('README.md', '# stash 3\n');
      const push3 = await stashOperation(resolved, { mode: 'push', message: 'stash-3' }, ctx);
      const hash3 = push3.stash?.hash ?? '';

      // Clean pop pins hash3 (stash@{0}).
      const popRes = await stashOperation(resolved, { mode: 'pop' }, ctx);
      expect(popRes.recovery?.find((r) => r.kind === 'stash')?.hash).toBe(hash3);
      // Reset working tree before drop/clear.
      repo.git(['checkout', '--', 'README.md']);

      // Drop pins hash2 (now stash@{0}).
      const dropRes = await stashOperation(resolved, { mode: 'drop', stash: '0' }, ctx);
      expect(dropRes.recovery?.[0]).toMatchObject({ kind: 'stash', hash: hash2 });

      // Clear pins remaining hash1.
      const clearRes = await stashOperation(resolved, { mode: 'clear' }, ctx);
      expect(clearRes.recovery?.map((r) => r.hash)).toEqual([hash1]);
    });
  });

  describe('restore round-trips and GC survival', () => {
    it('round-trips files, tip, tag, and stash captures and survives git gc --prune=now --aggressive', async () => {
      const repo = await makeRepo();
      const c1 = await repo.commitFile('app.txt', 'v1\n', 'feat: v1');
      const c2 = await repo.commitFile('app.txt', 'v2\n', 'feat: v2');
      repo.git(['tag', 'v2-tag', c2]);

      const ctx = createMockContext();
      const resolved = toResolvedRepo(repo);

      // 1. Files + tip capture via hard reset.
      await repo.writeFile('app.txt', 'unsaved work\n');
      const resetRes = await resetRepository(resolved, { mode: 'hard', target: c1 }, ctx);
      const filesCap = resetRes.recovery?.find((r) => r.kind === 'files');
      const tipCap = resetRes.recovery?.find((r) => r.kind === 'tip');
      expect(filesCap).toBeDefined();
      expect(tipCap).toBeDefined();

      // 2. Tag capture via tag delete.
      const tagDel = await manageTag(resolved, { mode: 'delete', name: 'v2-tag' }, ctx);
      const tagCap = tagDel.recovery?.[0];
      expect(tagCap).toBeDefined();

      // 3. Stash capture via stash push + drop.
      await repo.writeFile('app.txt', 'stashed work\n');
      await stashOperation(resolved, { mode: 'push', message: 'save-me' }, ctx);
      const stashDrop = await stashOperation(resolved, { mode: 'drop' }, ctx);
      const stashCap = stashDrop.recovery?.[0];
      expect(stashCap).toBeDefined();

      // Expire reflogs and run aggressive GC with immediate pruning.
      repo.git(['reflog', 'expire', '--expire=now', '--all']);
      repo.git(['gc', '--prune=now', '--aggressive']);

      // All four recovery objects and refs must survive GC intact.
      if (!filesCap || !tipCap || !tagCap || !stashCap) {
        throw new Error('Expected all four recovery captures to be defined.');
      }
      for (const cap of [filesCap, tipCap, tagCap, stashCap]) {
        expect(repo.git(['rev-parse', '--verify', cap.ref]).trim()).toBe(cap.hash);
        repo.git(['cat-file', '-e', cap.hash]);
      }

      // Restore round-trip 1: files via git_restore { paths, target: 'worktree', source: hash }.
      await restorePaths(
        resolved,
        { paths: ['app.txt'], target: 'worktree', source: filesCap.hash },
        ctx,
      );
      expect(await fs.readFile(path.join(repo.dir, 'app.txt'), 'utf8')).toBe('unsaved work\n');

      // Restore round-trip 2: tip via git_branch create and git_reset hard.
      const branchRestored = await manageBranch(
        resolved,
        { mode: 'create', name: 'recovered-tip', startPoint: tipCap.hash },
        ctx,
      );
      expect(branchRestored.branch.head).toBe(c2);
      const resetRestored = await resetRepository(
        resolved,
        { mode: 'hard', target: tipCap.hash },
        ctx,
      );
      expect(resetRestored.head).toBe(c2);

      // Restore round-trip 3: tag via git_tag create.
      const tagRestored = await manageTag(
        resolved,
        { mode: 'create', name: 'v2-tag', target: tagCap.hash },
        ctx,
      );
      expect(tagRestored.tag.target).toBe(c2);

      // Restore round-trip 4: stash commit applied via git_stash apply { stash: hash }.
      // Reset to c1 first so the stash diff applies cleanly against its base.
      repo.git(['reset', '--hard', c1]);
      const stashRestored = await stashOperation(
        resolved,
        { mode: 'apply', stash: stashCap.hash },
        ctx,
      );
      expect(stashRestored.mode).toBe('apply');
      expect(await fs.readFile(path.join(repo.dir, 'app.txt'), 'utf8')).toBe('stashed work\n');
    });
  });

  describe('capture_failed atomic gating', () => {
    it('throws capture_failed and leaves the repository untouched when pinning recovery ref fails', async () => {
      const repo = await makeRepo();
      const c1 = await repo.commitFile('important.txt', 'v1\n', 'feat: v1');
      const c2 = await repo.commitFile('important.txt', 'v2\n', 'feat: v2');
      await repo.writeFile('important.txt', 'precious uncommitted edit\n');

      // Block `refs/git-mcp-server/recovery/*` creation with a regular file at `refs/git-mcp-server`.
      const blockerPath = path.join(repo.dir, '.git', 'refs', 'git-mcp-server');
      await fs.writeFile(blockerPath, 'ref namespace blocker\n', 'utf8');

      const ctx = createMockContext();
      const resolved = toResolvedRepo(repo);

      await expect(
        resetRepository(resolved, { mode: 'hard', target: c1 }, ctx),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.InternalError,
        data: {
          reason: 'capture_failed',
          step: 'pin-ref',
        },
      });

      // Repository HEAD and precious working-tree edit must remain completely untouched.
      expect(repo.git(['rev-parse', 'HEAD']).trim()).toBe(c2);
      expect(await fs.readFile(path.join(repo.dir, 'important.txt'), 'utf8')).toBe(
        'precious uncommitted edit\n',
      );
    });
  });
});
