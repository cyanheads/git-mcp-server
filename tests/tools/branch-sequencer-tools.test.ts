/**
 * @fileoverview Real-git contract tests for branch, tag, and sequencer tools:
 * `git_switch`, `git_branch`, `git_tag`, `git_merge`, `git_rebase`,
 * `git_cherry_pick`, and `git_revert`. Covers branch lifecycle, recovery
 * captures, merge preview, declarative interactive rebase plans, autosquash,
 * mainline merge commits, empty commits, and conflict continue/skip/abort flows.
 * @module tests/tools/branch-sequencer-tools.test
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetServerConfig } from '@/config/server-config.js';
import { gitAddTool } from '@/mcp-server/tools/definitions/git-add.tool.js';
import { gitBranchTool } from '@/mcp-server/tools/definitions/git-branch.tool.js';
import { gitCherryPickTool } from '@/mcp-server/tools/definitions/git-cherry-pick.tool.js';
import { gitCommitTool } from '@/mcp-server/tools/definitions/git-commit.tool.js';
import { gitDiffTool } from '@/mcp-server/tools/definitions/git-diff.tool.js';
import { gitMergeTool } from '@/mcp-server/tools/definitions/git-merge.tool.js';
import { gitRebaseTool } from '@/mcp-server/tools/definitions/git-rebase.tool.js';
import { gitResetTool } from '@/mcp-server/tools/definitions/git-reset.tool.js';
import { gitRevertTool } from '@/mcp-server/tools/definitions/git-revert.tool.js';
import { gitSetWorkingDirTool } from '@/mcp-server/tools/definitions/git-set-working-dir.tool.js';
import { gitSwitchTool } from '@/mcp-server/tools/definitions/git-switch.tool.js';
import { gitTagTool } from '@/mcp-server/tools/definitions/git-tag.tool.js';
import { initGitRunner } from '@/services/git/git-runner.js';
import { resetWorkingDirectory } from '@/services/git/working-directory.js';
import {
  createTempDir,
  createTempGitRepo,
  runGitSync,
  type TempGitRepo,
} from '../helpers/git-test-repo.js';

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

describe('Branch, tag, and sequencer tools (real git)', () => {
  let repo: TempGitRepo;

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
  });

  /**
   * Leaves `s.txt` conflicted by a `git stash pop`, with nothing in progress,
   * and a branch `other` holding two commits (n1.txt, n2.txt) that apply cleanly.
   */
  async function popConflictingStash(): Promise<void> {
    await repo.commitFile('s.txt', 'v0\n', 'feat: s');
    repo.git(['checkout', '-b', 'other']);
    await repo.commitFile('n1.txt', 'n1\n', 'feat: n1');
    await repo.commitFile('n2.txt', 'n2\n', 'feat: n2');
    repo.git(['checkout', 'main']);
    await repo.writeFile('s.txt', 'stashed\n');
    repo.git(['stash']);
    await repo.commitFile('s.txt', 'main\n', 'feat: main s');
    expect(() => repo.git(['stash', 'pop'])).toThrow();
  }

  // ==========================================================================
  // 1. git_switch
  // ==========================================================================
  describe('git_switch', () => {
    it('supports create with startPoint, switch, detach, invalid_combination, and local_changes_conflict', async () => {
      const c1 = await repo.commitFile('base.txt', 'v1\n', 'feat: c1');
      await repo.commitFile('base.txt', 'v2\n', 'feat: c2');

      // Create new branch at startPoint c1
      const createRes = await runToolContract(gitSwitchTool, {
        path: repo.dir,
        target: 'feature/from-c1',
        create: true,
        startPoint: c1,
      });
      expect(createRes.isError).not.toBe(true);
      expect(getStructured(createRes)).toMatchObject({
        branch: 'feature/from-c1',
        head: c1,
        previousBranch: 'main',
        created: true,
      });
      expect(getText(createRes.content)).toContain('feature/from-c1');
      expect(getText(createRes.content)).toContain(`**Repository:** \`${repo.dir}\``);

      // Switch back to main
      const switchRes = await runToolContract(gitSwitchTool, {
        path: repo.dir,
        target: 'main',
      });
      expect(switchRes.isError).not.toBe(true);
      expect(getStructured(switchRes)).toMatchObject({
        branch: 'main',
        previousBranch: 'feature/from-c1',
        created: false,
      });

      // Detach HEAD at c1
      const detachRes = await runToolContract(gitSwitchTool, {
        path: repo.dir,
        target: c1,
        detach: true,
      });
      expect(detachRes.isError).not.toBe(true);
      expect(getStructured(detachRes)).toMatchObject({
        branch: null,
        head: c1,
        created: false,
      });

      // Return to main and introduce conflicting local edit on base.txt -> local_changes_conflict
      await runToolContract(gitSwitchTool, { path: repo.dir, target: 'main' });
      await repo.writeFile('base.txt', 'dirty edit conflicting with c1\n');
      const conflictRes = await runToolContract(gitSwitchTool, {
        path: repo.dir,
        target: 'feature/from-c1',
      });
      expect(conflictRes.isError).toBe(true);
      expect(getErrorData(conflictRes).code).toBe(JsonRpcErrorCode.Conflict);
      expect(getErrorData(conflictRes).data?.reason).toBe('local_changes_conflict');

      // invalid_combination: create + detach
      const badCombo = await runToolContract(gitSwitchTool, {
        path: repo.dir,
        target: 'oops',
        create: true,
        detach: true,
      });
      expect(badCombo.isError).toBe(true);
      expect(getErrorData(badCombo).data?.reason).toBe('invalid_combination');
    });

    it('captures an ignored file that a switch away from an unborn branch overwrites', async () => {
      await repo.commitFile('.env', 'COMMITTED=1\n', 'feat: commit .env');
      repo.git(['switch', '--orphan', 'fresh']);
      await fs.writeFile(path.join(repo.dir, '.git', 'info', 'exclude'), '.env\n');
      await repo.writeFile('.env', 'LOCAL_SECRET=1\n');

      const res = await runToolContract(gitSwitchTool, { path: repo.dir, target: 'main' });
      expect(res.isError).not.toBe(true);
      const sc = getStructured(res) as {
        branch: string;
        previousBranch?: string;
        recovery?: Array<{ hash: string; kind: string; paths?: string[] }>;
      };
      expect(sc.branch).toBe('main');
      expect(sc.previousBranch).toBe('fresh');
      expect(await fs.readFile(path.join(repo.dir, '.env'), 'utf8')).toBe('COMMITTED=1\n');
      expect(sc.recovery).toHaveLength(1);
      expect(sc.recovery?.[0]).toMatchObject({ kind: 'files', paths: ['.env'] });
      expect(repo.git(['show', `${sc.recovery?.[0]?.hash}:.env`])).toBe('LOCAL_SECRET=1\n');
    });

    it('maps a blocked branch name and a non-branch target to declared reasons', async () => {
      repo.git(['branch', 'feature']);
      const blocked = await runToolContract(gitSwitchTool, {
        path: repo.dir,
        target: 'feature/x',
        create: true,
      });
      expect(blocked.isError).toBe(true);
      expect(getErrorData(blocked).code).toBe(JsonRpcErrorCode.Conflict);
      expect(getErrorData(blocked).data).toMatchObject({
        reason: 'branch_exists',
        branch: 'feature/x',
      });

      repo.git(['tag', 'v1.0.0']);
      const tagTarget = await runToolContract(gitSwitchTool, { path: repo.dir, target: 'v1.0.0' });
      expect(tagTarget.isError).toBe(true);
      expect(getErrorData(tagTarget).code).toBe(JsonRpcErrorCode.NotFound);
      expect(getErrorData(tagTarget).data?.reason).toBe('branch_not_found');
      expect(getErrorData(tagTarget).data?.recovery).toEqual({
        hint: "List branches with git_list_refs { kind: 'branches', scope: 'all' }. For a remote-tracking name such as origin/topic, call git_switch { target: 'topic', create: true, startPoint: 'origin/topic', track: true }; otherwise pass create: true for a new branch, or detach: true for a tag or commit.",
      });
    });

    it('maps a target checked out in another worktree to branch_checked_out', async () => {
      const wtParent = await createTempDir('git-mcp-switch-wt-');
      try {
        const wt = path.join(wtParent.dir, 'side');
        repo.git(['worktree', 'add', '-b', 'side', wt]);

        const res = await runToolContract(gitSwitchTool, { path: wt, target: 'main' });
        expect(res.isError).toBe(true);
        const err = getErrorData(res);
        expect(err.code).toBe(JsonRpcErrorCode.Conflict);
        expect(err.data).toMatchObject({ reason: 'branch_checked_out', branch: 'main' });
        expect(err.data?.recovery).toEqual({
          hint: "Work in the worktree that has data.branch checked out (git_list_refs { kind: 'worktrees' } lists it), or here pass detach: true, or create: true with startPoint set to data.branch for a separate branch.",
        });
        expect(err.message).toContain('Branch "main" is already checked out in another worktree');
        expect(runGitSync(wt, ['branch', '--show-current']).trim()).toBe('side');

        // Both in-place moves the hint names succeed.
        const detached = await runToolContract(gitSwitchTool, {
          path: wt,
          target: 'main',
          detach: true,
        });
        expect(getStructured(detached)).toMatchObject({ branch: null });
        const separate = await runToolContract(gitSwitchTool, {
          path: wt,
          target: 'main-copy',
          create: true,
          startPoint: 'main',
        });
        expect(getStructured(separate)).toMatchObject({ branch: 'main-copy', created: true });
      } finally {
        await wtParent.cleanup();
      }
    });

    it('names a missing startPoint or detach target as ref_not_found, not the branch', async () => {
      const head = repo.git(['rev-parse', 'HEAD']).trim();

      const fromMissing = await runToolContract(gitSwitchTool, {
        path: repo.dir,
        target: 'topic',
        create: true,
        startPoint: 'no-such-ref',
      });
      expect(getErrorData(fromMissing)).toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'ref_not_found', ref: 'no-such-ref' },
      });
      expect(getErrorData(fromMissing).message).toContain('"no-such-ref"');
      expect(repo.git(['branch', '--list', 'topic']).trim()).toBe('');

      const detachMissing = await runToolContract(gitSwitchTool, {
        path: repo.dir,
        target: 'no-such-ref',
        detach: true,
      });
      expect(getErrorData(detachMissing)).toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'ref_not_found', ref: 'no-such-ref' },
      });
      expect(repo.git(['rev-parse', 'HEAD']).trim()).toBe(head);
    });

    it('reports an unborn HEAD as (unborn) after creating a branch before the first commit', async () => {
      const unborn = await createTempGitRepo({ initialCommit: false });
      try {
        const res = await runToolContract(gitSwitchTool, {
          path: unborn.dir,
          target: 'topic',
          create: true,
        });
        expect(res.isError).not.toBe(true);
        expect(getStructured(res)).toMatchObject({ branch: 'topic', head: '', created: true });
        expect(getText(res.content)).toContain('Switched to `topic` ((unborn))');
      } finally {
        await unborn.cleanup();
      }
    });
  });

  // ==========================================================================
  // 2. git_branch
  // ==========================================================================
  describe('git_branch', () => {
    it('creates, renames, deletes merged and unmerged branches (with recovery), and rejects branch_checked_out', async () => {
      // Create merged branch
      const createRes = await runToolContract(gitBranchTool, {
        path: repo.dir,
        mode: 'create',
        name: 'topic-a',
      });
      expect(createRes.isError).not.toBe(true);
      expect(getStructured(createRes)).toMatchObject({
        mode: 'create',
        branch: { name: 'topic-a' },
      });

      // Rename topic-a -> topic-b
      const renameRes = await runToolContract(gitBranchTool, {
        path: repo.dir,
        mode: 'rename',
        name: 'topic-a',
        newName: 'topic-b',
      });
      expect(renameRes.isError).not.toBe(true);
      expect(getStructured(renameRes)).toMatchObject({
        mode: 'rename',
        branch: { name: 'topic-b' },
        renamedFrom: 'topic-a',
      });

      // Delete merged branch topic-b -> succeeds with recovery pin
      const delMerged = await runToolContract(gitBranchTool, {
        path: repo.dir,
        mode: 'delete',
        name: 'topic-b',
      });
      expect(delMerged.isError).not.toBe(true);
      expect(
        (getStructured(delMerged).recovery as Array<{ kind: string }> | undefined)?.[0]?.kind,
      ).toBe('tip');

      // Create unmerged branch with its own commit
      repo.git(['checkout', '-b', 'unmerged-feat']);
      const unmergedSha = await repo.commitFile('u.txt', 'unmerged\n', 'feat: unmerged');
      repo.git(['checkout', 'main']);

      // Deleting unmerged without force -> branch_not_merged
      const delUnmergedErr = await runToolContract(gitBranchTool, {
        path: repo.dir,
        mode: 'delete',
        name: 'unmerged-feat',
      });
      expect(delUnmergedErr.isError).toBe(true);
      expect(getErrorData(delUnmergedErr).data?.reason).toBe('branch_not_merged');

      // Deleting unmerged with force: true -> succeeds with recovery pin pointing to unmergedSha
      const delForce = await runToolContract(gitBranchTool, {
        path: repo.dir,
        mode: 'delete',
        name: 'unmerged-feat',
        force: true,
      });
      expect(delForce.isError).not.toBe(true);
      const delRecovery =
        (getStructured(delForce).recovery as Array<{
          hash: string;
          kind: string;
          ref: string;
        }>) ?? [];
      expect(delRecovery[0]).toMatchObject({ kind: 'tip', hash: unmergedSha });
      expect(repo.git(['rev-parse', delRecovery[0]!.ref]).trim()).toBe(unmergedSha);
      expect(getText(delForce.content)).toContain(`**Repository:** \`${repo.dir}\``);

      // Deleting currently checked-out branch -> branch_checked_out
      const delCurrent = await runToolContract(gitBranchTool, {
        path: repo.dir,
        mode: 'delete',
        name: 'main',
      });
      expect(delCurrent.isError).toBe(true);
      expect(getErrorData(delCurrent).data?.reason).toBe('branch_checked_out');
    });

    it('maps blocked names and force-overwriting the checked-out branch to declared reasons', async () => {
      repo.git(['branch', 'feature']);
      const blockedCreate = await runToolContract(gitBranchTool, {
        path: repo.dir,
        mode: 'create',
        name: 'feature/x',
      });
      expect(getErrorData(blockedCreate).code).toBe(JsonRpcErrorCode.Conflict);
      expect(getErrorData(blockedCreate).data).toMatchObject({
        reason: 'branch_exists',
        branch: 'feature/x',
      });

      repo.git(['branch', 'topic']);
      const blockedRename = await runToolContract(gitBranchTool, {
        path: repo.dir,
        mode: 'rename',
        name: 'topic',
        newName: 'feature/y',
      });
      expect(getErrorData(blockedRename).data).toMatchObject({
        reason: 'branch_exists',
        branch: 'feature/y',
      });

      const c2 = await repo.commitFile('two.txt', '2\n', 'feat: two');
      const forceCurrent = await runToolContract(gitBranchTool, {
        path: repo.dir,
        mode: 'create',
        name: 'main',
        startPoint: 'feature',
        force: true,
      });
      expect(getErrorData(forceCurrent).code).toBe(JsonRpcErrorCode.Conflict);
      expect(getErrorData(forceCurrent).data).toMatchObject({
        reason: 'branch_checked_out',
        branch: 'main',
      });
      expect(repo.git(['rev-parse', 'main']).trim()).toBe(c2);
    });

    it('creates a branch at startPoint and refuses an unborn HEAD before pinning anything', async () => {
      const c1 = await repo.commitFile('one.txt', '1\n', 'feat: one');
      await repo.commitFile('two.txt', '2\n', 'feat: two');
      const created = await runToolContract(gitBranchTool, {
        path: repo.dir,
        mode: 'create',
        name: 'from-c1',
        startPoint: c1,
      });
      expect(getStructured(created)).toMatchObject({
        mode: 'create',
        branch: { name: 'from-c1', head: c1 },
      });
      expect(repo.git(['rev-parse', 'from-c1']).trim()).toBe(c1);

      const unborn = await createTempGitRepo({ initialCommit: false });
      try {
        const res = await runToolContract(gitBranchTool, {
          path: unborn.dir,
          mode: 'create',
          name: 'topic',
        });
        expect(getErrorData(res).code).toBe(JsonRpcErrorCode.NotFound);
        expect(getErrorData(res).data).toMatchObject({ reason: 'branch_not_found', ref: 'HEAD' });
        expect(unborn.git(['for-each-ref', 'refs/'])).toBe('');
      } finally {
        await unborn.cleanup();
      }
    });
  });

  // ==========================================================================
  // 3. git_tag
  // ==========================================================================
  describe('git_tag', () => {
    it('creates lightweight & annotated tags, force-overwrites and deletes with recovery, and reports tag_exists / tag_not_found', async () => {
      const c1 = await repo.commitFile('t1.txt', '1\n', 'feat: t1');
      const c2 = await repo.commitFile('t2.txt', '2\n', 'feat: t2');

      // Lightweight tag
      const lw = await runToolContract(gitTagTool, {
        path: repo.dir,
        mode: 'create',
        name: 'v0.1.0-lw',
        target: c1,
      });
      expect(lw.isError).not.toBe(true);
      expect(getStructured(lw)).toMatchObject({
        mode: 'create',
        tag: { name: 'v0.1.0-lw', target: c1, annotated: false, signed: false },
      });

      // Duplicate without force -> tag_exists
      const dup = await runToolContract(gitTagTool, {
        path: repo.dir,
        mode: 'create',
        name: 'v0.1.0-lw',
        target: c2,
      });
      expect(dup.isError).toBe(true);
      expect(getErrorData(dup).data?.reason).toBe('tag_exists');

      // Annotated tag + force overwrite with recovery
      const ann = await runToolContract(gitTagTool, {
        path: repo.dir,
        mode: 'create',
        name: 'v1.0.0',
        target: c1,
        message: 'Release 1.0.0',
      });
      expect(ann.isError).not.toBe(true);
      expect(getStructured(ann)).toMatchObject({
        tag: { name: 'v1.0.0', annotated: true, signed: false },
      });

      const overwrite = await runToolContract(gitTagTool, {
        path: repo.dir,
        mode: 'create',
        name: 'v1.0.0',
        target: c2,
        message: 'Release 1.0.0 revised',
        force: true,
      });
      expect(overwrite.isError).not.toBe(true);
      const overwriteSc = getStructured(overwrite);
      expect(overwriteSc.previousTarget).toBeTruthy();
      expect((overwriteSc.recovery as Array<{ kind: string }> | undefined)?.[0]?.kind).toBe('tag');
      expect(getText(overwrite.content)).toContain(`**Repository:** \`${repo.dir}\``);

      // Delete tag with recovery
      const del = await runToolContract(gitTagTool, {
        path: repo.dir,
        mode: 'delete',
        name: 'v1.0.0',
      });
      expect(del.isError).not.toBe(true);
      expect((getStructured(del).recovery as Array<{ kind: string }> | undefined)?.[0]?.kind).toBe(
        'tag',
      );

      // Delete missing tag -> tag_not_found
      const missing = await runToolContract(gitTagTool, {
        path: repo.dir,
        mode: 'delete',
        name: 'v9.9.9-missing',
      });
      expect(missing.isError).toBe(true);
      expect(getErrorData(missing).data?.reason).toBe('tag_not_found');
    });

    it('reads back the peeled target and tag shape, and maps a blocked tag name to tag_exists', async () => {
      const c1 = await repo.commitFile('t1.txt', '1\n', 'feat: t1');
      const c2 = await repo.commitFile('t2.txt', '2\n', 'feat: t2');
      repo.git(['tag', '-a', '-m', 'Release 1.0.0', 'v1.0.0', c1]);
      const oldTagObject = repo.git(['rev-parse', 'refs/tags/v1.0.0']).trim();

      const overwrite = await runToolContract(gitTagTool, {
        path: repo.dir,
        mode: 'create',
        name: 'v1.0.0',
        target: c2,
        force: true,
      });
      expect(getStructured(overwrite)).toMatchObject({
        tag: { name: 'v1.0.0', target: c2, annotated: false, signed: false },
        previousTarget: oldTagObject,
        recovery: [{ kind: 'tag', hash: oldTagObject }],
      });

      repo.git(['tag', '-a', '-m', 'Release 2.0.0', 'v2.0.0', c2]);
      const v2TagObject = repo.git(['rev-parse', 'refs/tags/v2.0.0']).trim();
      const del = await runToolContract(gitTagTool, {
        path: repo.dir,
        mode: 'delete',
        name: 'v2.0.0',
      });
      expect(getStructured(del)).toMatchObject({
        tag: { name: 'v2.0.0', annotated: true, signed: false },
        previousTarget: v2TagObject,
        recovery: [{ kind: 'tag', hash: v2TagObject }],
      });

      repo.git(['tag', 'v2']);
      const blocked = await runToolContract(gitTagTool, {
        path: repo.dir,
        mode: 'create',
        name: 'v2/rc1',
      });
      expect(getErrorData(blocked).code).toBe(JsonRpcErrorCode.Conflict);
      expect(getErrorData(blocked).data).toMatchObject({ reason: 'tag_exists', tag: 'v2/rc1' });
    });
  });

  // ==========================================================================
  // 4. git_merge
  // ==========================================================================
  describe('git_merge', () => {
    it('supports clean & conflicting preview, fast-forward, no-ff, squash, not_fast_forward, conflict continue, and abort with recovery', async () => {
      await repo.commitFile('base.txt', 'base\n', 'feat: base');

      // Clean preview + fast-forward
      repo.git(['checkout', '-b', 'ff-branch']);
      await repo.commitFile('ff.txt', 'ff\n', 'feat: ff commit');
      repo.git(['checkout', 'main']);

      const cleanPreview = await runToolContract(gitMergeTool, {
        path: repo.dir,
        ref: 'ff-branch',
        preview: true,
      });
      expect(cleanPreview.isError).not.toBe(true);
      expect(getStructured(cleanPreview)).toMatchObject({
        result: 'preview',
        wouldConflict: false,
      });

      const ffRes = await runToolContract(gitMergeTool, {
        path: repo.dir,
        ref: 'ff-branch',
        fastForward: 'only',
      });
      expect(ffRes.isError).not.toBe(true);
      expect(getStructured(ffRes).result).toBe('fast-forward');

      // No-ff merge commit
      repo.git(['checkout', '-b', 'noff-branch']);
      await repo.commitFile('noff.txt', 'noff\n', 'feat: noff commit');
      repo.git(['checkout', 'main']);

      const noffRes = await runToolContract(gitMergeTool, {
        path: repo.dir,
        ref: 'noff-branch',
        fastForward: 'never',
        message: 'merge: noff-branch explicitly',
      });
      expect(noffRes.isError).not.toBe(true);
      const noffSc = getStructured(noffRes);
      expect(noffSc.result).toBe('merged');
      expect(noffSc.mergeCommit).toBeTruthy();

      // Squash merge
      repo.git(['checkout', '-b', 'squash-branch']);
      await repo.commitFile('sq.txt', 'sq1\n', 'feat: sq1');
      await repo.commitFile('sq.txt', 'sq2\n', 'feat: sq2');
      repo.git(['checkout', 'main']);

      const sqRes = await runToolContract(gitMergeTool, {
        path: repo.dir,
        ref: 'squash-branch',
        squash: true,
      });
      expect(sqRes.isError).not.toBe(true);
      expect(getStructured(sqRes).result).toBe('squashed');
      repo.git(['commit', '--no-gpg-sign', '-m', 'feat: squashed commit']);

      // Diverged branches for not_fast_forward, conflicting preview, abort, and continue
      repo.git(['checkout', '-b', 'conflict-branch']);
      await repo.commitFile('base.txt', 'from conflict-branch\n', 'feat: conflict side');
      repo.git(['checkout', 'main']);
      await repo.commitFile('base.txt', 'from main\n', 'feat: main side');

      // fastForward: 'only' -> not_fast_forward
      const notFf = await runToolContract(gitMergeTool, {
        path: repo.dir,
        ref: 'conflict-branch',
        fastForward: 'only',
      });
      expect(notFf.isError).toBe(true);
      expect(getErrorData(notFf).data?.reason).toBe('not_fast_forward');

      // Conflicting preview
      const conflictPreview = await runToolContract(gitMergeTool, {
        path: repo.dir,
        ref: 'conflict-branch',
        preview: true,
      });
      expect(conflictPreview.isError).not.toBe(true);
      const conflictPreviewSc = getStructured(conflictPreview);
      expect(conflictPreviewSc).toMatchObject({
        result: 'preview',
        wouldConflict: true,
      });
      expect(
        ((conflictPreviewSc.conflicts as Array<{ path: string }>) ?? []).some(
          (c) => c.path === 'base.txt',
        ),
      ).toBe(true);

      // Start conflicting merge -> edit partial resolution -> abort captures recovery!
      const startConflict = await runToolContract(gitMergeTool, {
        path: repo.dir,
        ref: 'conflict-branch',
      });
      expect(startConflict.isError).not.toBe(true);
      const startConflictSc = getStructured(startConflict);
      expect(startConflictSc.result).toBe('conflicts');
      expect(
        ((startConflictSc.nextToolSuggestions as Array<{ toolName: string }>) ?? []).some(
          (s) => s.toolName === 'git_merge',
        ),
      ).toBe(true);

      await repo.writeFile('base.txt', 'partial resolution before abort\n');
      const abortRes = await runToolContract(gitMergeTool, {
        path: repo.dir,
        mode: 'abort',
      });
      expect(abortRes.isError).not.toBe(true);
      const abortSc = getStructured(abortRes);
      expect(abortSc.result).toBe('aborted');
      expect(abortSc.recovery).toBeDefined();

      // Start conflicting merge again -> resolve -> git_add -> continue
      const startAgain = await runToolContract(gitMergeTool, {
        path: repo.dir,
        ref: 'conflict-branch',
      });
      expect(getStructured(startAgain).result).toBe('conflicts');

      await repo.writeFile('base.txt', 'merged both sides cleanly\n');
      const stageRes = await runToolContract(gitAddTool, {
        path: repo.dir,
        paths: ['base.txt'],
      });
      expect(stageRes.isError).not.toBe(true);

      const contRes = await runToolContract(gitMergeTool, {
        path: repo.dir,
        mode: 'continue',
      });
      expect(contRes.isError).not.toBe(true);
      expect(getStructured(contRes).result).toBe('continued');
      expect(getText(contRes.content)).toContain(`**Repository:** \`${repo.dir}\``);
    });

    /** Commits `file` on main and on a `side` branch so merging `side` conflicts. */
    async function createConflictingSide(file = 'base.txt'): Promise<void> {
      await repo.commitFile(file, 'base\n', 'feat: base');
      repo.git(['checkout', '-b', 'side']);
      await repo.commitFile(file, 'from side\n', 'feat: side');
      repo.git(['checkout', 'main']);
      await repo.commitFile(file, 'from main\n', 'feat: main');
    }

    it('pre-fills the post-preview merge with every start field the preview was called with', async () => {
      repo.git(['checkout', '-b', 'topic']);
      await repo.commitFile('topic.txt', 'topic\n', 'feat: topic');
      repo.git(['checkout', 'main']);

      const preview = await runToolContract(gitMergeTool, {
        path: repo.dir,
        ref: 'topic',
        preview: true,
        fastForward: 'never',
        message: 'merge: topic without fast-forward',
      });
      const suggestions = getStructured(preview).nextToolSuggestions as Array<{
        args: Record<string, unknown>;
        toolName: string;
      }>;
      expect(suggestions).toHaveLength(1);
      expect(suggestions[0]?.toolName).toBe('git_merge');
      expect(suggestions[0]?.args).toEqual({
        path: repo.dir,
        ref: 'topic',
        fastForward: 'never',
        message: 'merge: topic without fast-forward',
      });

      const merged = await runToolContract(gitMergeTool, suggestions[0]?.args ?? {});
      expect(getStructured(merged).result).toBe('merged');
      expect(repo.git(['log', '-1', '--format=%s']).trim()).toBe(
        'merge: topic without fast-forward',
      );
    });

    it('captures an ignored file that a merge into an unborn branch overwrites', async () => {
      const unborn = await createTempGitRepo({ initialCommit: false });
      try {
        await unborn.commitFile('.env', 'COMMITTED=1\n', 'feat: commit .env');
        unborn.git(['branch', 'incoming']);
        unborn.git(['update-ref', '-d', 'refs/heads/main']);
        unborn.git(['rm', '--cached', '--quiet', '.env']);
        await unborn.writeFile('.git/info/exclude', '.env\n');
        await unborn.writeFile('.env', 'LOCAL_SECRET=1\n');

        const res = await runToolContract(gitMergeTool, { path: unborn.dir, ref: 'incoming' });
        expect(res.isError).not.toBe(true);
        expect(await fs.readFile(path.join(unborn.dir, '.env'), 'utf8')).toBe('COMMITTED=1\n');
        const recovery = getStructured(res).recovery as
          | Array<{ kind: string; paths?: string[]; ref: string }>
          | undefined;
        expect(recovery?.[0]).toMatchObject({ kind: 'files', paths: ['.env'] });
        expect(unborn.git(['show', `${recovery?.[0]?.ref}:.env`])).toBe('LOCAL_SECRET=1\n');
      } finally {
        await unborn.cleanup();
      }
    });

    it('reports up-to-date for a squash of a ref already merged into HEAD', async () => {
      repo.git(['checkout', '-b', 'merged-topic']);
      await repo.commitFile('m.txt', 'm\n', 'feat: m');
      repo.git(['checkout', 'main']);
      repo.git(['merge', '--no-ff', '--no-gpg-sign', '-m', 'merge: merged-topic', 'merged-topic']);

      const res = await runToolContract(gitMergeTool, {
        path: repo.dir,
        ref: 'merged-topic',
        squash: true,
      });
      expect(res.isError).not.toBe(true);
      expect(getStructured(res).result).toBe('up-to-date');
    });

    it('says when message was not used, on a fast-forward whose steps then record it', async () => {
      repo.git(['checkout', '-b', 'ff-topic']);
      await repo.commitFile('README.md', '# Edited\n', 'feat: edit');
      await repo.commitFile('ff.txt', 'ff\n', 'feat: ff');
      repo.git(['checkout', 'main']);
      const notice =
        'Fast-forwarded, so no merge commit was created and message was not used. To record a merge commit, call git_reset { mode: "keep", target: previousHead }, then merge again with fastForward: "never".';

      const merge = { path: repo.dir, ref: 'ff-topic', message: 'Merge ff-topic: adds ff' };
      const ff = await runToolContract(gitMergeTool, merge);
      expect(getStructured(ff)).toMatchObject({ result: 'fast-forward', notice });
      expect(getText(ff.content)).toContain(notice);

      // The steps in the notice, as given.
      await runToolContract(gitResetTool, {
        path: repo.dir,
        mode: 'keep',
        target: getStructured(ff).previousHead,
      });
      const recorded = await runToolContract(gitMergeTool, { ...merge, fastForward: 'never' });
      expect(getStructured(recorded).result).toBe('merged');
      expect(getStructured(recorded)).not.toHaveProperty('notice');
      expect(repo.git(['log', '-1', '--format=%B']).trim()).toBe(merge.message);
    });

    it('says when message was not used because nothing was merged, squash included, and only when one was given', async () => {
      repo.git(['branch', 'same']);
      const notice = 'Already up to date, so nothing was merged and message was not used.';
      for (const extra of [{}, { squash: true }, { fastForward: 'never' as const }]) {
        const args = { path: repo.dir, ref: 'same', ...extra };
        const res = await runToolContract(gitMergeTool, { ...args, message: 'Merge same' });
        expect(getStructured(res)).toMatchObject({ result: 'up-to-date', notice });
        expect(getText(res.content)).toContain(notice);
        const silent = await runToolContract(gitMergeTool, args);
        expect(getStructured(silent)).not.toHaveProperty('notice');
      }
    });

    it('names no reset when message was not used on a branch that had no commits', async () => {
      const tip = repo.git(['rev-parse', 'main']).trim();
      repo.git(['switch', '--orphan', 'fresh']);
      const res = await runToolContract(gitMergeTool, { path: repo.dir, ref: tip, message: 'm' });
      expect(getStructured(res)).toMatchObject({
        result: 'fast-forward',
        notice: 'Fast-forwarded, so no merge commit was created and message was not used.',
      });
    });

    it('suggests committing or resetting a conflicted squash, which leaves no merge to continue', async () => {
      await createConflictingSide();

      const res = await runToolContract(gitMergeTool, {
        path: repo.dir,
        ref: 'side',
        squash: true,
      });
      const sc = getStructured(res);
      expect(sc.result).toBe('conflicts');
      const suggestions = sc.nextToolSuggestions as Array<{
        args: Record<string, unknown>;
        toolName: string;
      }>;
      expect(suggestions.map((s) => s.toolName)).toEqual([
        'git_diff',
        'git_add',
        'git_commit',
        'git_reset',
      ]);
      expect(suggestions[3]?.args).toEqual({ path: repo.dir, mode: 'merge' });

      const cont = await runToolContract(gitMergeTool, { path: repo.dir, mode: 'continue' });
      expect(getErrorData(cont).data?.reason).toBe('no_operation_in_progress');
    });

    it('suggests a conflicted file named with a leading dash as ./-name, so the suggested calls run as given', async () => {
      await createConflictingSide('-file.txt');

      const start = await runToolContract(gitMergeTool, { path: repo.dir, ref: 'side' });
      const sc = getStructured(start);
      expect(sc.conflicts).toEqual([{ path: '-file.txt', kind: 'both-modified' }]);
      const suggestions = sc.nextToolSuggestions as Array<{
        args: Record<string, unknown>;
        toolName: string;
      }>;
      const diffArgs = suggestions.find((s) => s.toolName === 'git_diff')?.args ?? {};
      const addArgs = suggestions.find((s) => s.toolName === 'git_add')?.args ?? {};
      expect(diffArgs).toEqual({ path: repo.dir, paths: ['./-file.txt'] });
      expect(addArgs).toEqual({ path: repo.dir, paths: ['./-file.txt'] });

      const diff = await runToolContract(gitDiffTool, diffArgs);
      expect(diff.isError).not.toBe(true);
      expect((getStructured(diff).files as Array<{ path: string }>).map((f) => f.path)).toContain(
        '-file.txt',
      );
      expect(getStructured(diff).patch).toContain('<<<<<<<');

      await repo.writeFile('-file.txt', 'resolved\n');
      const add = await runToolContract(gitAddTool, addArgs);
      expect(add.isError).not.toBe(true);
      expect(getStructured(add).staged).toEqual([{ path: '-file.txt', change: 'modified' }]);
    });

    it('suggests ./-name for a leading-dash file in a conflicted squash, and the suggested git_add runs as given', async () => {
      await createConflictingSide('-file.txt');

      const res = await runToolContract(gitMergeTool, {
        path: repo.dir,
        ref: 'side',
        squash: true,
      });
      const sc = getStructured(res);
      expect(sc.result).toBe('conflicts');
      const suggestions = sc.nextToolSuggestions as Array<{
        args: Record<string, unknown>;
        toolName: string;
      }>;
      expect(suggestions.map((s) => s.toolName)).toEqual([
        'git_diff',
        'git_add',
        'git_commit',
        'git_reset',
      ]);
      expect(suggestions[0]?.args).toEqual({ path: repo.dir, paths: ['./-file.txt'] });
      expect(suggestions[1]?.args).toEqual({ path: repo.dir, paths: ['./-file.txt'] });

      await repo.writeFile('-file.txt', 'resolved\n');
      const add = await runToolContract(gitAddTool, suggestions[1]?.args ?? {});
      expect(add.isError).not.toBe(true);
      expect(getStructured(add).staged).toEqual([{ path: '-file.txt', change: 'modified' }]);
    });

    it('suggests a conflicted file named with a leading colon as ./:name, which git reads literally rather than as pathspec magic', async () => {
      // `./` keeps the fixture's own `git add` from reading the colon as magic.
      await createConflictingSide('./:file.txt');

      const start = await runToolContract(gitMergeTool, { path: repo.dir, ref: 'side' });
      const sc = getStructured(start);
      expect(sc.conflicts).toEqual([{ path: ':file.txt', kind: 'both-modified' }]);
      const suggestions = sc.nextToolSuggestions as Array<{
        args: Record<string, unknown>;
        toolName: string;
      }>;
      const diffArgs = suggestions.find((s) => s.toolName === 'git_diff')?.args ?? {};
      const addArgs = suggestions.find((s) => s.toolName === 'git_add')?.args ?? {};
      expect(diffArgs).toEqual({ path: repo.dir, paths: ['./:file.txt'] });
      expect(addArgs).toEqual({ path: repo.dir, paths: ['./:file.txt'] });

      const diff = await runToolContract(gitDiffTool, diffArgs);
      expect(diff.isError).not.toBe(true);
      expect((getStructured(diff).files as Array<{ path: string }>).map((f) => f.path)).toContain(
        ':file.txt',
      );

      await repo.writeFile(':file.txt', 'resolved\n');
      const add = await runToolContract(gitAddTool, addArgs);
      expect(add.isError).not.toBe(true);
      expect(getStructured(add).staged).toEqual([{ path: ':file.txt', change: 'modified' }]);
    });

    it('drops the commented conflict list from the merge commit message on continue', async () => {
      await createConflictingSide();
      const start = await runToolContract(gitMergeTool, { path: repo.dir, ref: 'side' });
      expect(getStructured(start).result).toBe('conflicts');
      await repo.writeFile('base.txt', 'resolved\n');
      repo.git(['add', 'base.txt']);

      const cont = await runToolContract(gitMergeTool, { path: repo.dir, mode: 'continue' });
      expect(getStructured(cont).result).toBe('continued');
      expect(repo.git(['log', '-1', '--format=%B'])).toBe("Merge branch 'side'\n\n");
    });

    it('captures an ignored file recreated at a path the conflicted merge renamed away before abort', async () => {
      await repo.commitFile('P.txt', 'tracked\n', 'feat: P');
      await repo.commitFile('base.txt', 'base\n', 'feat: base');
      repo.git(['checkout', '-b', 'renamer']);
      repo.git(['mv', 'P.txt', 'Q.txt']);
      await repo.commitFile('base.txt', 'from renamer\n', 'feat: rename P and edit base');
      repo.git(['checkout', 'main']);
      await repo.commitFile('base.txt', 'from main\n', 'feat: main');

      const start = await runToolContract(gitMergeTool, { path: repo.dir, ref: 'renamer' });
      expect(getStructured(start).result).toBe('conflicts');
      await repo.writeFile('.git/info/exclude', 'P.txt\n');
      await repo.writeFile('P.txt', 'local work\n');

      const abort = await runToolContract(gitMergeTool, { path: repo.dir, mode: 'abort' });
      expect(getStructured(abort).result).toBe('aborted');
      // `git merge --abort` restores HEAD's P.txt over the ignored file.
      expect(await fs.readFile(path.join(repo.dir, 'P.txt'), 'utf8')).toBe('tracked\n');
      const recovery = getStructured(abort).recovery as Array<{ paths?: string[]; ref: string }>;
      expect(recovery[0]?.paths).toEqual(['P.txt']);
      expect(repo.git(['show', `${recovery[0]?.ref}:P.txt`])).toBe('local work\n');
    });

    it('refuses to start over conflicts a stash pop left in the index', async () => {
      await popConflictingStash();
      const head = repo.git(['rev-parse', 'HEAD']).trim();

      const res = await runToolContract(gitMergeTool, { path: repo.dir, ref: 'other' });
      expect(getErrorData(res)).toMatchObject({
        code: JsonRpcErrorCode.Conflict,
        data: { reason: 'unresolved_conflicts', paths: ['s.txt'] },
      });
      expect(repo.git(['rev-parse', 'HEAD']).trim()).toBe(head);
      await expect(fs.stat(path.join(repo.dir, '.git', 'MERGE_HEAD'))).rejects.toThrow();
    });

    it('maps a hook rejecting the merge commit to hook_rejected on start and continue, leaving the merge to conclude', async () => {
      repo.git(['checkout', '-b', 'topic']);
      await repo.commitFile('t.txt', 't\n', 'feat: t');
      repo.git(['checkout', 'main']);
      await repo.commitFile('m.txt', 'm\n', 'feat: m');
      await fs.writeFile(
        path.join(repo.dir, '.git', 'hooks', 'commit-msg'),
        '#!/bin/sh\ngrep -q "^JIRA-" "$1" || { echo "message must start with JIRA-" >&2; exit 1; }\n',
        { mode: 0o755 },
      );

      const start = await runToolContract(gitMergeTool, { path: repo.dir, ref: 'topic' });
      expect(getErrorData(start)).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: {
          reason: 'hook_rejected',
          hookOutput: expect.stringContaining('message must start with JIRA-'),
          recovery: { hint: expect.stringContaining('git_commit') },
        },
      });
      expect(repo.git(['rev-parse', '-q', '--verify', 'MERGE_HEAD']).trim()).toBe(
        repo.git(['rev-parse', 'topic']).trim(),
      );

      // `git commit` reruns commit-msg on the unchanged MERGE_MSG.
      const cont = await runToolContract(gitMergeTool, { path: repo.dir, mode: 'continue' });
      expect(getErrorData(cont)).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'hook_rejected', hookOutput: 'message must start with JIRA-' },
      });

      const committed = await runToolContract(gitCommitTool, {
        path: repo.dir,
        message: 'JIRA-1 merge topic',
      });
      expect(committed.isError).not.toBe(true);
      expect(repo.git(['log', '-1', '--format=%P']).trim().split(' ')).toHaveLength(2);
    });

    it('reports no_commits for a preview on a branch with no commits, whether or not the target resolves', async () => {
      const noCommits = {
        code: JsonRpcErrorCode.ValidationError,
        data: {
          reason: 'no_commits',
          recovery: {
            hint: 'Make a first commit on this branch with git_commit, then preview the merge again.',
          },
        },
      };

      const unborn = await createTempGitRepo({ initialCommit: false });
      try {
        await unborn.writeFile('f.txt', 'staged\n');
        unborn.git(['add', 'f.txt']);
        const fresh = await runToolContract(gitMergeTool, {
          path: unborn.dir,
          ref: 'main',
          preview: true,
        });
        expect(getErrorData(fresh)).toMatchObject(noCommits);
      } finally {
        await unborn.cleanup();
      }

      repo.git(['switch', '--orphan', 'fresh']);
      const orphan = await runToolContract(gitMergeTool, {
        path: repo.dir,
        ref: 'main',
        preview: true,
      });
      expect(getErrorData(orphan)).toMatchObject(noCommits);
    });

    it('characterization: preserves squash with fastForward allow/only and preview with fastForward allow/never', async () => {
      await repo.commitFile('base.txt', 'base\n', 'feat: base');

      // squash + fastForward: 'allow' on diverged branch
      repo.git(['checkout', '-b', 'sq-allow']);
      await repo.commitFile('sq-allow.txt', 'allow\n', 'feat: sq allow');
      repo.git(['checkout', 'main']);
      await repo.commitFile('main-step.txt', 'main\n', 'feat: main step');

      const previewAllow = await runToolContract(gitMergeTool, {
        path: repo.dir,
        ref: 'sq-allow',
        preview: true,
        fastForward: 'allow',
      });
      expect(previewAllow.isError).not.toBe(true);
      expect(getStructured(previewAllow)).toMatchObject({
        result: 'preview',
        wouldConflict: false,
      });

      const previewNever = await runToolContract(gitMergeTool, {
        path: repo.dir,
        ref: 'sq-allow',
        preview: true,
        fastForward: 'never',
      });
      expect(previewNever.isError).not.toBe(true);
      expect(getStructured(previewNever)).toMatchObject({
        result: 'preview',
        wouldConflict: false,
      });

      const sqAllow = await runToolContract(gitMergeTool, {
        path: repo.dir,
        ref: 'sq-allow',
        squash: true,
        fastForward: 'allow',
      });
      expect(sqAllow.isError).not.toBe(true);
      expect(getStructured(sqAllow)).toMatchObject({
        result: 'squashed',
        nextToolSuggestions: [],
      });
      repo.git(['commit', '--no-gpg-sign', '-m', 'feat: commit sq-allow']);

      // squash + fastForward: 'only' on fast-forwardable branch
      repo.git(['checkout', '-b', 'sq-only']);
      await repo.commitFile('sq-only.txt', 'only\n', 'feat: sq only');
      repo.git(['checkout', 'main']);

      const sqOnly = await runToolContract(gitMergeTool, {
        path: repo.dir,
        ref: 'sq-only',
        squash: true,
        fastForward: 'only',
      });
      expect(sqOnly.isError).not.toBe(true);
      expect(getStructured(sqOnly)).toMatchObject({
        result: 'squashed',
        nextToolSuggestions: [],
      });
    });

    it('rejects squash with fastForward never as invalid_combination on both mutating and preview calls', async () => {
      repo.git(['checkout', '-b', 'topic']);
      await repo.commitFile('topic.txt', 'topic\n', 'feat: topic');
      repo.git(['checkout', 'main']);

      for (const preview of [false, true]) {
        const res = await runToolContract(gitMergeTool, {
          path: repo.dir,
          ref: 'topic',
          squash: true,
          fastForward: 'never',
          ...(preview ? { preview: true } : {}),
        });
        expect(res.isError).toBe(true);
        expect(getErrorData(res)).toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          data: {
            reason: 'invalid_combination',
            fields: ['squash', 'fastForward'],
          },
        });
      }
      expect(repo.git(['status', '--porcelain'])).toBe('');
    });

    it('pre-fills git_commit with normalized message on clean and conflicted squash merges, and keeps up-to-date empty', async () => {
      // 1) Clean squash with explicit path and escaped newline in message
      repo.git(['checkout', '-b', 'sq-clean']);
      await repo.commitFile('sq-clean.txt', 'clean\n', 'feat: sq clean');
      repo.git(['checkout', 'main']);

      const sqClean = await runToolContract(gitMergeTool, {
        path: repo.dir,
        ref: 'sq-clean',
        squash: true,
        message: 'feat: squashed clean\\n\\nwith body',
      });
      expect(sqClean.isError).not.toBe(true);
      const sqCleanSc = getStructured(sqClean);
      expect(sqCleanSc.result).toBe('squashed');
      expect(sqCleanSc.nextToolSuggestions).toEqual([
        expect.objectContaining({
          toolName: 'git_commit',
          args: {
            path: repo.dir,
            message: 'feat: squashed clean\n\nwith body',
          },
        }),
      ]);
      expect(getText(sqClean.content)).toContain('git_commit');
      expect(getText(sqClean.content)).toContain('feat: squashed clean');

      // Suggested git_commit runs as given and uses the exact normalized message.
      const suggestedCommit = (
        sqCleanSc.nextToolSuggestions as Array<{ args: Record<string, unknown> }>
      )[0];
      const committed = await runToolContract(gitCommitTool, suggestedCommit?.args ?? {});
      expect(committed.isError).not.toBe(true);
      expect(repo.git(['log', '-1', '--format=%B']).trim()).toBe(
        'feat: squashed clean\n\nwith body',
      );

      // 2) Clean squash via session working dir (path omitted) omits path from suggestion args
      repo.git(['checkout', '-b', 'sq-session']);
      await repo.commitFile('sq-session.txt', 'session\n', 'feat: sq session');
      repo.git(['checkout', 'main']);
      await runToolContract(gitSetWorkingDirTool, { path: repo.dir });

      const sqSession = await runToolContract(gitMergeTool, {
        ref: 'sq-session',
        squash: true,
        message: 'feat: session squash',
      });
      expect(sqSession.isError).not.toBe(true);
      expect(getStructured(sqSession).nextToolSuggestions).toEqual([
        expect.objectContaining({
          toolName: 'git_commit',
          args: { message: 'feat: session squash' },
        }),
      ]);
      repo.git(['reset', '--hard', 'HEAD']);

      // 3) Up-to-date squash with message keeps nextToolSuggestions empty
      repo.git(['checkout', '-b', 'sq-merged']);
      await repo.commitFile('sq-merged.txt', 'm\n', 'feat: sq merged');
      repo.git(['checkout', 'main']);
      repo.git(['merge', '--no-ff', '--no-gpg-sign', '-m', 'merge: sq-merged', 'sq-merged']);

      const sqUpToDate = await runToolContract(gitMergeTool, {
        path: repo.dir,
        ref: 'sq-merged',
        squash: true,
        message: 'feat: should not suggest',
      });
      expect(sqUpToDate.isError).not.toBe(true);
      expect(getStructured(sqUpToDate)).toMatchObject({
        result: 'up-to-date',
        nextToolSuggestions: [],
      });

      // 4) Conflicted squash with message includes normalized message in git_commit suggestion
      await createConflictingSide('sq-conflict.txt');
      const sqConflict = await runToolContract(gitMergeTool, {
        path: repo.dir,
        ref: 'side',
        squash: true,
        message: 'feat: resolved squash\\n\\ndetails',
      });
      expect(sqConflict.isError).not.toBe(true);
      const sqConflictSc = getStructured(sqConflict);
      expect(sqConflictSc.result).toBe('conflicts');
      const conflictSuggestions = sqConflictSc.nextToolSuggestions as Array<{
        args: Record<string, unknown>;
        toolName: string;
      }>;
      expect(conflictSuggestions.find((s) => s.toolName === 'git_commit')?.args).toEqual({
        path: repo.dir,
        message: 'feat: resolved squash\n\ndetails',
      });
      expect(getText(sqConflict.content)).toContain('feat: resolved squash');
    });

    it('honors fastForward only during preview (rejects diverged, allows fast-forwardable and up-to-date)', async () => {
      await repo.commitFile('base.txt', 'base\n', 'feat: base');

      // Fast-forwardable branch
      repo.git(['checkout', '-b', 'ff-ahead']);
      await repo.commitFile('ff.txt', 'ff\n', 'feat: ff');
      repo.git(['checkout', 'main']);

      const ffPreview = await runToolContract(gitMergeTool, {
        path: repo.dir,
        ref: 'ff-ahead',
        preview: true,
        fastForward: 'only',
      });
      expect(ffPreview.isError).not.toBe(true);
      expect(getStructured(ffPreview)).toMatchObject({
        result: 'preview',
        wouldConflict: false,
        nextToolSuggestions: [
          expect.objectContaining({
            toolName: 'git_merge',
            args: { path: repo.dir, ref: 'ff-ahead', fastForward: 'only' },
          }),
        ],
      });

      // Already-up-to-date branch (ref is ancestor of HEAD)
      repo.git(['branch', 'behind']);
      await repo.commitFile('main-ahead.txt', 'ahead\n', 'feat: main ahead');

      const behindPreview = await runToolContract(gitMergeTool, {
        path: repo.dir,
        ref: 'behind',
        preview: true,
        fastForward: 'only',
      });
      expect(behindPreview.isError).not.toBe(true);
      expect(getStructured(behindPreview)).toMatchObject({
        result: 'preview',
        wouldConflict: false,
      });

      const samePreview = await runToolContract(gitMergeTool, {
        path: repo.dir,
        ref: 'HEAD',
        preview: true,
        fastForward: 'only',
      });
      expect(samePreview.isError).not.toBe(true);
      expect(getStructured(samePreview)).toMatchObject({
        result: 'preview',
        wouldConflict: false,
      });

      // Diverged branch (clean merge content, but not fast-forwardable) -> not_fast_forward
      const divergedPreview = await runToolContract(gitMergeTool, {
        path: repo.dir,
        ref: 'ff-ahead',
        preview: true,
        fastForward: 'only',
      });
      expect(divergedPreview.isError).toBe(true);
      expect(getErrorData(divergedPreview)).toMatchObject({
        code: JsonRpcErrorCode.Conflict,
        data: { reason: 'not_fast_forward' },
      });
    });

    describe('histories that share no commit', () => {
      /** Creates branch `island` with its own root commit and two commits, then returns to `main`. */
      async function makeIsland(): Promise<{ first: string; tip: string }> {
        await repo.commitFile('main.txt', 'main\n', 'feat: main');
        repo.git(['switch', '--orphan', 'island']);
        const first = await repo.commitFile('island-1.txt', '1\n', 'feat: island 1');
        const tip = await repo.commitFile('island-2.txt', '2\n', 'feat: island 2');
        repo.git(['switch', 'main']);
        return { first, tip };
      }

      it.each([
        {},
        { fastForward: 'allow' },
        { fastForward: 'only' },
        { fastForward: 'never' },
        { squash: true },
        { message: 'chore: join' },
        { preview: true },
        { preview: true, fastForward: 'allow' },
        { preview: true, fastForward: 'only' },
        { preview: true, fastForward: 'never' },
        { preview: true, squash: true },
      ] as const)('refuses as unrelated_histories, changing nothing: %j', async (options) => {
        await makeIsland();
        const before = [repo.git(['show-ref']), repo.git(['status', '--porcelain'])];

        const res = await runToolContract(gitMergeTool, {
          path: repo.dir,
          ref: 'island',
          ...options,
        });

        expect(res.isError).toBe(true);
        expect(getErrorData(res)).toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          data: {
            reason: 'unrelated_histories',
            recovery: { hint: expect.stringContaining('git_rebase') },
          },
        });
        expect(getText(res.content)).toContain('git_rebase');
        expect([repo.git(['show-ref']), repo.git(['status', '--porcelain'])]).toEqual(before);
        await expect(fs.stat(path.join(repo.dir, '.git', 'MERGE_HEAD'))).rejects.toThrow();
      });

      it('joins them by the rebase or cherry-pick its recovery names', async () => {
        const { first } = await makeIsland();

        const picked = await runToolContract(gitCherryPickTool, {
          path: repo.dir,
          commits: [first],
        });
        expect(picked.isError).not.toBe(true);
        expect(getStructured(picked).result).toBe('applied');

        const rebased = await runToolContract(gitRebaseTool, {
          path: repo.dir,
          mode: 'start',
          upstream: 'island',
        });
        expect(rebased.isError).not.toBe(true);
        expect(repo.git(['ls-tree', '--name-only', 'HEAD']).trim().split('\n')).toEqual([
          'README.md',
          'island-1.txt',
          'island-2.txt',
          'main.txt',
        ]);
        expect(repo.git(['merge-base', 'HEAD', 'island'])).toBe(repo.git(['rev-parse', 'island']));
      });

      it('still reports diverged branches with a shared commit as not_fast_forward', async () => {
        repo.git(['branch', 'side']);
        await repo.commitFile('main.txt', 'main\n', 'feat: main');
        repo.git(['switch', 'side']);
        await repo.commitFile('side.txt', 'side\n', 'feat: side');

        for (const preview of [undefined, true]) {
          const res = await runToolContract(gitMergeTool, {
            path: repo.dir,
            ref: 'main',
            fastForward: 'only',
            preview,
          });
          expect(getErrorData(res).data?.reason).toBe('not_fast_forward');
        }
      });
    });

    it('maps caret-negated refs such as ^HEAD to ref_not_found on git_merge and git_rebase', async () => {
      const mergeMutating = await runToolContract(gitMergeTool, {
        path: repo.dir,
        ref: '^HEAD',
      });
      expect(mergeMutating.isError).toBe(true);
      expect(getErrorData(mergeMutating)).toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'ref_not_found', ref: '^HEAD' },
      });

      const mergePreview = await runToolContract(gitMergeTool, {
        path: repo.dir,
        ref: '^HEAD',
        preview: true,
      });
      expect(mergePreview.isError).toBe(true);
      expect(getErrorData(mergePreview)).toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'ref_not_found', ref: '^HEAD' },
      });

      const rebaseRes = await runToolContract(gitRebaseTool, {
        path: repo.dir,
        upstream: '^HEAD',
      });
      expect(rebaseRes.isError).toBe(true);
      expect(getErrorData(rebaseRes)).toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'ref_not_found', ref: '^HEAD' },
      });
    });
  });

  // ==========================================================================
  // 5. git_rebase
  // ==========================================================================
  describe('git_rebase', () => {
    it('reports no_commits for a start on a branch with no commits, ahead of local changes and an unresolved upstream', async () => {
      const noCommits = {
        code: JsonRpcErrorCode.ValidationError,
        data: {
          reason: 'no_commits',
          recovery: {
            hint: 'Make a first commit on this branch with git_commit; a branch with no commits has nothing to rebase.',
          },
        },
      };

      const unborn = await createTempGitRepo({ initialCommit: false });
      try {
        await unborn.writeFile('f.txt', 'staged\n');
        unborn.git(['add', 'f.txt']);
        const fresh = await runToolContract(gitRebaseTool, { path: unborn.dir, upstream: 'main' });
        expect(getErrorData(fresh)).toMatchObject(noCommits);
      } finally {
        await unborn.cleanup();
      }

      repo.git(['switch', '--orphan', 'fresh']);
      const orphan = await runToolContract(gitRebaseTool, { path: repo.dir, upstream: 'main' });
      expect(getErrorData(orphan)).toMatchObject(noCommits);
    });

    it('supports standard rebase, declarative plan (pick/reword/squash/fixup/drop), plan_mismatch, invalid_plan, and autosquash', async () => {
      // 1) Standard rebase
      const base = await repo.commitFile('base.txt', 'base\n', 'feat: base');
      repo.git(['checkout', '-b', 'feat-std']);
      await repo.commitFile('feat.txt', 'feat\n', 'feat: work');
      repo.git(['checkout', 'main']);
      await repo.commitFile('main-ahead.txt', 'ahead\n', 'feat: main ahead');
      repo.git(['checkout', 'feat-std']);

      const stdRebase = await runToolContract(gitRebaseTool, {
        path: repo.dir,
        upstream: 'main',
      });
      expect(stdRebase.isError).not.toBe(true);
      const stdSc = getStructured(stdRebase);
      expect(stdSc.result).toBe('rebased');
      expect(stdSc.rewritten).toBe(1);
      expect(stdSc.recovery).toBeDefined();

      // 2) Declarative plan exercising pick, reword, squash, fixup, and drop
      repo.git(['checkout', '-b', 'feat-plan', base]);
      const p1 = await repo.commitFile('p1.txt', 'p1\n', 'feat: p1 original');
      const p2 = await repo.commitFile('p2.txt', 'p2\n', 'feat: p2 to squash');
      const p3 = await repo.commitFile('p3.txt', 'p3\n', 'feat: p3 to fixup');
      const p4 = await repo.commitFile('p4.txt', 'p4\n', 'feat: p4 to reword');
      const p5 = await repo.commitFile('p5.txt', 'p5\n', 'feat: p5 to drop');

      // plan_mismatch (omitting p5)
      const mismatchRes = await runToolContract(gitRebaseTool, {
        path: repo.dir,
        upstream: base,
        plan: [
          { action: 'pick', commit: p1 },
          { action: 'pick', commit: p2 },
        ],
      });
      expect(mismatchRes.isError).toBe(true);
      expect(getErrorData(mismatchRes).data?.reason).toBe('plan_mismatch');

      // invalid_plan (leading squash + reword without message)
      const invalidPlanRes = await runToolContract(gitRebaseTool, {
        path: repo.dir,
        upstream: base,
        plan: [
          { action: 'squash', commit: p1 },
          { action: 'reword', commit: p2 },
          { action: 'pick', commit: p3 },
          { action: 'pick', commit: p4 },
          { action: 'drop', commit: p5 },
        ],
      });
      expect(invalidPlanRes.isError).toBe(true);
      expect(getErrorData(invalidPlanRes).data?.reason).toBe('invalid_plan');

      // Valid declarative plan: pick p1, squash p2, fixup p3, reword p4, drop p5
      const planRes = await runToolContract(gitRebaseTool, {
        path: repo.dir,
        upstream: base,
        plan: [
          { action: 'pick', commit: p1 },
          { action: 'squash', commit: p2, message: 'feat: combined p1+p2' },
          { action: 'fixup', commit: p3 },
          { action: 'reword', commit: p4, message: 'feat: p4 reworded cleanly' },
          { action: 'drop', commit: p5 },
        ],
      });
      expect(planRes.isError).not.toBe(true);
      expect(getStructured(planRes).result).toBe('rebased');

      const subjects = repo
        .git(['log', `${base}..HEAD`, '--format=%s'])
        .trim()
        .split('\n');
      expect(subjects).toEqual(['feat: p4 reworded cleanly', 'feat: combined p1+p2']);
      await expect(fs.stat(path.join(repo.dir, 'p5.txt'))).rejects.toThrow();
      await expect(fs.stat(path.join(repo.dir, 'p3.txt'))).resolves.toBeDefined();

      // 3) autosquash with fixup! commit
      repo.git(['checkout', '-b', 'feat-autosquash', base]);
      const a1 = await repo.commitFile('auto.txt', 'v1\n', 'feat: auto target');
      await repo.commitFile('other.txt', 'other\n', 'feat: unrelated commit');
      await repo.writeFile('auto.txt', 'v2\n');
      const fixupCommit = await runToolContract(gitCommitTool, {
        path: repo.dir,
        filesToStage: ['auto.txt'],
        fixup: a1,
      });
      expect(fixupCommit.isError).not.toBe(true);

      const autoRes = await runToolContract(gitRebaseTool, {
        path: repo.dir,
        upstream: base,
        autosquash: true,
      });
      expect(autoRes.isError).not.toBe(true);
      expect(getStructured(autoRes).result).toBe('rebased');
      const autoSubjects = repo
        .git(['log', `${base}..HEAD`, '--format=%s'])
        .trim()
        .split('\n');
      expect(autoSubjects).toEqual(['feat: unrelated commit', 'feat: auto target']);
      expect(await fs.readFile(path.join(repo.dir, 'auto.txt'), 'utf8')).toBe('v2\n');
      expect(getText(autoRes.content)).toContain(`**Repository:** \`${repo.dir}\``);
    });

    it('handles rebase conflicts with continue, skip, and abort', async () => {
      await repo.commitFile('shared.txt', 'v0\n', 'feat: v0');
      repo.git(['checkout', '-b', 'rb-conflict']);
      await repo.commitFile('shared.txt', 'branch change 1\n', 'feat: branch 1');
      await repo.commitFile('shared.txt', 'branch change 2\n', 'feat: branch 2');
      repo.git(['checkout', 'main']);
      await repo.commitFile('shared.txt', 'main change\n', 'feat: main');
      repo.git(['checkout', 'rb-conflict']);

      // Start -> conflicts -> abort
      const start1 = await runToolContract(gitRebaseTool, {
        path: repo.dir,
        upstream: 'main',
      });
      expect(start1.isError).not.toBe(true);
      const start1Sc = getStructured(start1);
      expect(start1Sc.result).toBe('conflicts');
      expect(start1Sc.step).toBeDefined();

      const aborted = await runToolContract(gitRebaseTool, {
        path: repo.dir,
        mode: 'abort',
      });
      expect(aborted.isError).not.toBe(true);
      expect(getStructured(aborted).result).toBe('aborted');

      // Start -> skip commit 1 -> resolve commit 2 -> continue
      const start2 = await runToolContract(gitRebaseTool, {
        path: repo.dir,
        upstream: 'main',
      });
      expect(getStructured(start2).result).toBe('conflicts');

      const skipped = await runToolContract(gitRebaseTool, {
        path: repo.dir,
        mode: 'skip',
      });
      expect(skipped.isError).not.toBe(true);
      // Commit 2 rewrites the same line main changed, so it conflicts once commit 1 is skipped.
      expect(getStructured(skipped)).toMatchObject({
        result: 'conflicts',
        step: { current: 2, total: 2 },
        conflicts: [{ path: 'shared.txt' }],
      });
      await repo.writeFile('shared.txt', 'resolved final\n');
      await runToolContract(gitAddTool, { path: repo.dir, paths: ['shared.txt'] });
      const cont = await runToolContract(gitRebaseTool, {
        path: repo.dir,
        mode: 'continue',
      });
      expect(cont.isError).not.toBe(true);
      expect(getStructured(cont)).toMatchObject({ result: 'continued', rewritten: 1 });
      expect(repo.git(['log', '-1', '--format=%s']).trim()).toBe('feat: branch 2');
    });

    it('captures a partial conflict resolution before skip discards it', async () => {
      await repo.commitFile('shared.txt', 'v0\n', 'feat: v0');
      repo.git(['checkout', '-b', 'rb-skip']);
      await repo.commitFile('shared.txt', 'branch change\n', 'feat: branch');
      repo.git(['checkout', 'main']);
      await repo.commitFile('shared.txt', 'main change\n', 'feat: main');
      repo.git(['checkout', 'rb-skip']);

      const start = await runToolContract(gitRebaseTool, { path: repo.dir, upstream: 'main' });
      expect(getStructured(start).result).toBe('conflicts');
      await repo.writeFile('shared.txt', 'half-resolved work\n');

      const skipped = await runToolContract(gitRebaseTool, { path: repo.dir, mode: 'skip' });
      const sc = getStructured(skipped);
      expect(sc.result).toBe('skipped');
      expect(await fs.readFile(path.join(repo.dir, 'shared.txt'), 'utf8')).toBe('main change\n');
      const recovery = sc.recovery as Array<{ kind: string; ref: string }> | undefined;
      expect(recovery?.[0]?.kind).toBe('files');
      expect(repo.git(['show', `${recovery?.[0]?.ref}:shared.txt`])).toBe('half-resolved work\n');
    });

    it('stops with result empty when a planned commit becomes empty, then skips it and keeps later rewords', async () => {
      repo.git(['checkout', '-b', 'rb-empty']);
      const t1 = await repo.commitFile('a.txt', 'line1\n', 'feat: t1 already upstream');
      const t2 = await repo.commitFile('b.txt', 'b\n', 'feat: t2');
      const t3 = await repo.commitFile('c.txt', 'c\n', 'feat: t3');
      repo.git(['checkout', 'main']);
      // Upstream carries t1's change in a larger commit, so t1 is no patch-id match and replays empty.
      await repo.writeFile('o.txt', 'other\n');
      repo.git(['add', 'o.txt']);
      await repo.commitFile('a.txt', 'line1\n', 'feat: main lands line1 with other');
      repo.git(['checkout', 'rb-empty']);

      const start = await runToolContract(gitRebaseTool, {
        path: repo.dir,
        upstream: 'main',
        plan: [
          { action: 'pick', commit: t1 },
          { action: 'pick', commit: t2 },
          { action: 'reword', commit: t3, message: 'feat: t3 reworded' },
        ],
      });
      expect(start.isError).not.toBe(true);
      const startSc = getStructured(start);
      expect(startSc.result).toBe('empty');
      expect(startSc.step).toEqual({ current: 1, total: 4 });
      expect(
        (startSc.nextToolSuggestions as Array<{ args: { mode?: string }; toolName: string }>).map(
          (s) => `${s.toolName}:${s.args.mode}`,
        ),
      ).toEqual(['git_rebase:skip', 'git_rebase:abort']);

      const skipped = await runToolContract(gitRebaseTool, { path: repo.dir, mode: 'skip' });
      expect(getStructured(skipped).result).toBe('skipped');
      expect(repo.git(['log', '--format=%s', 'main..HEAD']).trim().split('\n')).toEqual([
        'feat: t3 reworded',
        'feat: t2',
      ]);
    });

    it('refuses to start over conflicts a stash pop left in the index', async () => {
      await popConflictingStash();
      const head = repo.git(['rev-parse', 'HEAD']).trim();

      const res = await runToolContract(gitRebaseTool, { path: repo.dir, upstream: 'other' });
      expect(getErrorData(res)).toMatchObject({
        code: JsonRpcErrorCode.Conflict,
        data: { reason: 'unresolved_conflicts', paths: ['s.txt'] },
      });
      expect(repo.git(['rev-parse', 'HEAD']).trim()).toBe(head);
      await expect(fs.stat(path.join(repo.dir, '.git', 'rebase-merge'))).rejects.toThrow();
    });

    describe('a planned reword whose commit stops on a conflict', () => {
      let mainTip: string;
      let branchTip: string;
      let plan: Array<{ action: 'pick' | 'reword'; commit: string; message?: string }>;

      beforeEach(async () => {
        await repo.commitFile('shared.txt', 'v0\n', 'feat: v0');
        repo.git(['checkout', '-b', 'rb-reword']);
        const t1 = await repo.commitFile('shared.txt', 'branch\n', 'feat: t1');
        const t2 = await repo.commitFile('b.txt', 'b\n', 'feat: t2');
        const t3 = await repo.commitFile('c.txt', 'c\n', 'feat: t3');
        branchTip = t3;
        repo.git(['checkout', 'main']);
        mainTip = await repo.commitFile('shared.txt', 'main\n', 'feat: main');
        repo.git(['checkout', 'rb-reword']);
        plan = [
          { action: 'reword', commit: t1, message: 'feat: t1 reworded' },
          { action: 'pick', commit: t2 },
          { action: 'reword', commit: t3, message: 'feat: t3 reworded' },
        ];
        const start = await runToolContract(gitRebaseTool, {
          path: repo.dir,
          upstream: 'main',
          plan,
        });
        expect(getStructured(start)).toMatchObject({ result: 'conflicts', step: { current: 1 } });
      });

      it('leaves the previous commit untouched when the stopped commit is skipped', async () => {
        const skipped = await runToolContract(gitRebaseTool, { path: repo.dir, mode: 'skip' });
        expect(getStructured(skipped).result).toBe('skipped');
        expect(repo.git(['log', '--format=%s', 'main..HEAD']).trim().split('\n')).toEqual([
          'feat: t3 reworded',
          'feat: t2',
        ]);
        expect(repo.git(['rev-parse', 'HEAD~2']).trim()).toBe(mainTip);
      });

      it('rewords it on continue only when the resolution leaves something to commit', async () => {
        // Resolved to upstream's content, the commit has nothing left and git drops it.
        await repo.writeFile('shared.txt', 'main\n');
        await runToolContract(gitAddTool, { path: repo.dir, paths: ['shared.txt'] });
        const dropped = await runToolContract(gitRebaseTool, { path: repo.dir, mode: 'continue' });
        expect(getStructured(dropped).result).toBe('continued');
        expect(repo.git(['log', '--format=%s', 'main..HEAD']).trim().split('\n')).toEqual([
          'feat: t3 reworded',
          'feat: t2',
        ]);
        expect(repo.git(['rev-parse', 'HEAD~2']).trim()).toBe(mainTip);

        repo.git(['reset', '--hard', branchTip]);
        await runToolContract(gitRebaseTool, { path: repo.dir, upstream: 'main', plan });
        await repo.writeFile('shared.txt', 'resolved\n');
        await runToolContract(gitAddTool, { path: repo.dir, paths: ['shared.txt'] });
        const kept = await runToolContract(gitRebaseTool, { path: repo.dir, mode: 'continue' });
        expect(getStructured(kept).result).toBe('continued');
        expect(repo.git(['log', '--format=%s', 'main..HEAD']).trim().split('\n')).toEqual([
          'feat: t3 reworded',
          'feat: t2',
          'feat: t1 reworded',
        ]);
      });
    });
  });

  // ==========================================================================
  // 6. git_cherry_pick & git_revert
  // ==========================================================================
  describe('git_cherry_pick and git_revert', () => {
    type Created = Array<{ hash: string; source: string }>;
    const createdOf = (result: ContractResult): Created => getStructured(result).created as Created;
    const subjectOf = (sha: string): string => repo.git(['log', '-1', '--format=%s', sha]).trim();

    /**
     * Builds `side` with s1 (edits a.txt), s2 (adds s2.txt), s3 (edits b.txt),
     * and s4 (adds s4.txt), then edits a.txt and b.txt on `main`, so replaying
     * `main..side` onto `main` stops on s1 and again on s3.
     */
    async function buildConflictingSide(): Promise<[string, string, string, string]> {
      await repo.commitFile('a.txt', 'a base\n', 'feat: a');
      await repo.commitFile('b.txt', 'b base\n', 'feat: b');
      repo.git(['checkout', '-b', 'side']);
      const s1 = await repo.commitFile('a.txt', 'a side\n', 'feat: s1');
      const s2 = await repo.commitFile('s2.txt', 's2\n', 'feat: s2');
      const s3 = await repo.commitFile('b.txt', 'b side\n', 'feat: s3');
      const s4 = await repo.commitFile('s4.txt', 's4\n', 'feat: s4');
      repo.git(['checkout', 'main']);
      await repo.commitFile('a.txt', 'a main\n', 'feat: main a');
      await repo.commitFile('b.txt', 'b main\n', 'feat: main b');
      return [s1, s2, s3, s4];
    }

    it('supports apply, noCommit, merge commit mainline_required + mainline: 1, empty suggesting skip, and conflict continue/abort', async () => {
      await repo.commitFile('doc.txt', 'initial\n', 'feat: initial doc');

      // Side branch with normal commit + merge commit back to a second branch
      repo.git(['checkout', '-b', 'donor']);
      const donorCommit = await repo.commitFile('donor.txt', 'from donor\n', 'feat: donor file');
      const noCommitSrc = await repo.commitFile('nc.txt', 'no commit\n', 'feat: nc file');
      repo.git(['checkout', 'main']);

      // 1) Cherry-pick apply
      const cpApply = await runToolContract(gitCherryPickTool, {
        path: repo.dir,
        commits: [donorCommit],
      });
      expect(cpApply.isError).not.toBe(true);
      const cpApplySc = getStructured(cpApply);
      expect(cpApplySc.result).toBe('applied');
      expect(((cpApplySc.created as unknown[]) ?? []).length).toBe(1);
      expect(getText(cpApply.content)).toContain(`**Repository:** \`${repo.dir}\``);

      // 2) Cherry-pick same commit again -> empty result suggesting skip
      const cpEmpty = await runToolContract(gitCherryPickTool, {
        path: repo.dir,
        commits: [donorCommit],
      });
      expect(cpEmpty.isError).not.toBe(true);
      const cpEmptySc = getStructured(cpEmpty);
      expect(cpEmptySc.result).toBe('empty');
      const cpEmptySuggestions =
        (cpEmptySc.nextToolSuggestions as Array<{
          args: { mode?: string };
          toolName: string;
        }>) ?? [];
      expect(
        cpEmptySuggestions.some((s) => s.toolName === 'git_cherry_pick' && s.args.mode === 'skip'),
      ).toBe(true);
      // Clean up the empty cherry-pick state via skip.
      const cpSkip = await runToolContract(gitCherryPickTool, {
        path: repo.dir,
        mode: 'skip',
      });
      expect(cpSkip.isError).not.toBe(true);

      // 3) Cherry-pick with noCommit: true stages without creating a commit
      const headBeforeNc = repo.git(['rev-parse', 'HEAD']).trim();
      const cpNc = await runToolContract(gitCherryPickTool, {
        path: repo.dir,
        commits: [noCommitSrc],
        noCommit: true,
      });
      expect(cpNc.isError).not.toBe(true);
      const cpNcSc = getStructured(cpNc);
      expect(cpNcSc.result).toBe('applied');
      expect(cpNcSc.head).toBe(headBeforeNc);
      expect(repo.git(['diff', '--cached', '--name-only']).trim()).toBe('nc.txt');
      repo.git(['reset', '--hard', 'HEAD']);

      // 4) Merge commit -> mainline_required without mainline, succeeds with mainline: 1
      repo.git(['checkout', '-b', 'merge-src']);
      await repo.commitFile('m.txt', 'merged content\n', 'feat: m.txt');
      repo.git(['checkout', 'main']);
      repo.git(['merge', '--no-ff', '--no-gpg-sign', 'merge-src', '-m', 'merge: merge-src']);
      const mergeSha = repo.git(['rev-parse', 'HEAD']).trim();

      // Revert merge commit without mainline -> mainline_required
      const revNoMainline = await runToolContract(gitRevertTool, {
        path: repo.dir,
        commits: [mergeSha],
      });
      expect(revNoMainline.isError).toBe(true);
      expect(getErrorData(revNoMainline).data?.reason).toBe('mainline_required');

      // Revert merge commit with mainline: 1 -> applied!
      const revWithMainline = await runToolContract(gitRevertTool, {
        path: repo.dir,
        commits: [mergeSha],
        mainline: 1,
      });
      expect(revWithMainline.isError).not.toBe(true);
      expect(getStructured(revWithMainline).result).toBe('applied');
      await expect(fs.stat(path.join(repo.dir, 'm.txt'))).rejects.toThrow();

      // Cherry-pick merge commit onto another branch without mainline -> mainline_required, with mainline: 1 -> applied
      repo.git(['checkout', '-b', 'cp-target', 'main~2']);
      const cpNoMainline = await runToolContract(gitCherryPickTool, {
        path: repo.dir,
        commits: [mergeSha],
      });
      expect(cpNoMainline.isError).toBe(true);
      expect(getErrorData(cpNoMainline).data?.reason).toBe('mainline_required');

      const cpWithMainline = await runToolContract(gitCherryPickTool, {
        path: repo.dir,
        commits: [mergeSha],
        mainline: 1,
      });
      expect(cpWithMainline.isError).not.toBe(true);
      expect(getStructured(cpWithMainline).result).toBe('applied');

      // 5) Revert noCommit + conflict -> abort + continue
      repo.git(['checkout', 'main']);
      const revTarget = await repo.commitFile('rev.txt', 'step 1\n', 'feat: rev step 1');
      await repo.commitFile('rev.txt', 'step 2 overwrites line 1\n', 'feat: rev step 2');

      // Reverting revTarget conflicts with step 2 -> conflicts -> abort
      const revConflict = await runToolContract(gitRevertTool, {
        path: repo.dir,
        commits: [revTarget],
      });
      expect(revConflict.isError).not.toBe(true);
      expect(getStructured(revConflict).result).toBe('conflicts');

      const revAborted = await runToolContract(gitRevertTool, {
        path: repo.dir,
        mode: 'abort',
      });
      expect(revAborted.isError).not.toBe(true);
      expect(getStructured(revAborted).result).toBe('aborted');

      // Start again -> resolve -> git_add -> continue
      await runToolContract(gitRevertTool, { path: repo.dir, commits: [revTarget] });
      await repo.writeFile('rev.txt', 'resolved after revert\n');
      await runToolContract(gitAddTool, { path: repo.dir, paths: ['rev.txt'] });
      const revCont = await runToolContract(gitRevertTool, {
        path: repo.dir,
        mode: 'continue',
      });
      expect(revCont.isError).not.toBe(true);
      expect(getStructured(revCont).result).toBe('continued');
      expect(getText(revCont.content)).toContain(`**Repository:** \`${repo.dir}\``);

      // Revert with noCommit: true on a clean commit
      const cleanCommit = await repo.commitFile('clean-rev.txt', 'temp\n', 'feat: clean rev');
      const headBeforeRevNc = repo.git(['rev-parse', 'HEAD']).trim();
      const revNc = await runToolContract(gitRevertTool, {
        path: repo.dir,
        commits: [cleanCommit],
        noCommit: true,
      });
      expect(revNc.isError).not.toBe(true);
      const revNcSc = getStructured(revNc);
      expect(revNcSc.result).toBe('applied');
      expect(revNcSc.head).toBe(headBeforeRevNc);
    });

    it("maps created commits to their sources in git's replay order", async () => {
      const base = repo.git(['rev-parse', 'HEAD']).trim();
      const c1 = await repo.commitFile('r1.txt', '1\n', 'feat: r1');
      const c2 = await repo.commitFile('r2.txt', '2\n', 'feat: r2');
      const c3 = await repo.commitFile('r3.txt', '3\n', 'feat: r3');

      // A revert range reverts newest first.
      const reverted = await runToolContract(gitRevertTool, {
        path: repo.dir,
        commits: [`${c1}..${c3}`],
      });
      expect(getStructured(reverted).result).toBe('applied');
      expect(createdOf(reverted).map((c) => c.source)).toEqual([c3, c2]);
      expect(createdOf(reverted).map((c) => subjectOf(c.hash))).toEqual([
        'Revert "feat: r3"',
        'Revert "feat: r2"',
      ]);

      // A single entry beside a range is walked with it (c2 comes in through c3), not applied
      // first. Same-second commits make git's date order arbitrary, so pair by subject.
      repo.git(['checkout', '-b', 'pick-target', base]);
      const picked = await runToolContract(gitCherryPickTool, {
        path: repo.dir,
        commits: [c3, `${base}..${c1}`],
      });
      expect(getStructured(picked).result).toBe('applied');
      const pickedCreated = createdOf(picked);
      expect(pickedCreated.map((c) => c.source).toSorted()).toEqual([c1, c2, c3].toSorted());
      expect(pickedCreated.map((c) => subjectOf(c.hash))).toEqual(
        pickedCreated.map((c) => subjectOf(c.source)),
      );
    });

    it('captures an ignored file that a mainline cherry-pick of a merge overwrites', async () => {
      repo.git(['checkout', '-b', 'merge-src']);
      await repo.commitFile('m.txt', 'merged content\n', 'feat: m.txt');
      repo.git(['checkout', 'main']);
      await repo.commitFile('x.txt', 'x\n', 'feat: x');
      repo.git(['merge', '--no-ff', '--no-gpg-sign', 'merge-src', '-m', 'merge: merge-src']);
      const mergeSha = repo.git(['rev-parse', 'HEAD']).trim();

      repo.git(['checkout', '-b', 'cp-target', 'main~1']);
      await repo.commitFile('.gitignore', 'm.txt\n', 'chore: ignore m.txt');
      await repo.writeFile('m.txt', 'precious ignored content\n');

      const res = await runToolContract(gitCherryPickTool, {
        path: repo.dir,
        commits: [mergeSha],
        mainline: 1,
      });
      const sc = getStructured(res);
      expect(sc.result).toBe('applied');
      expect(await fs.readFile(path.join(repo.dir, 'm.txt'), 'utf8')).toBe('merged content\n');
      const recovery = (sc.recovery as Array<{ paths?: string[]; ref: string }> | undefined) ?? [];
      expect(recovery[0]?.paths).toEqual(['m.txt']);
      expect(repo.git(['show', `${recovery[0]?.ref}:m.txt`])).toBe('precious ignored content\n');

      // A mainline the commit lacks (merge-src's tip has one parent) is a mainline error.
      const tooHigh = await runToolContract(gitCherryPickTool, {
        path: repo.dir,
        commits: ['merge-src'],
        mainline: 2,
      });
      expect(tooHigh.isError).toBe(true);
      expect(getErrorData(tooHigh).data?.reason).toBe('mainline_required');
    });

    it('maps a multi-commit continue to its sources, including commits created before a later conflict', async () => {
      const [s1, s2, s3, s4] = await buildConflictingSide();
      const start = await runToolContract(gitCherryPickTool, {
        path: repo.dir,
        commits: ['main..side'],
      });
      expect(getStructured(start).result).toBe('conflicts');

      await repo.writeFile('a.txt', 'a resolved\n');
      await runToolContract(gitAddTool, { path: repo.dir, paths: ['a.txt'] });
      const toS3 = await runToolContract(gitCherryPickTool, { path: repo.dir, mode: 'continue' });
      expect(getStructured(toS3).result).toBe('conflicts');
      expect(createdOf(toS3).map((c) => c.source)).toEqual([s1, s2]);

      await repo.writeFile('b.txt', 'b resolved\n');
      await runToolContract(gitAddTool, { path: repo.dir, paths: ['b.txt'] });
      const done = await runToolContract(gitCherryPickTool, { path: repo.dir, mode: 'continue' });
      expect(getStructured(done).result).toBe('continued');
      expect(createdOf(done)).toEqual([
        { source: s3, hash: repo.git(['rev-parse', 'HEAD~1']).trim() },
        { source: s4, hash: repo.git(['rev-parse', 'HEAD']).trim() },
      ]);
    });

    it('pins a partial conflict resolution before skip discards it, and maps the commits skip replays', async () => {
      const [, s2, , s4] = await buildConflictingSide();
      await runToolContract(gitCherryPickTool, { path: repo.dir, commits: ['main..side'] });
      await repo.writeFile('a.txt', 'partial resolution\n');

      const toS3 = await runToolContract(gitCherryPickTool, { path: repo.dir, mode: 'skip' });
      const toS3Sc = getStructured(toS3);
      expect(toS3Sc.result).toBe('conflicts');
      expect(createdOf(toS3).map((c) => c.source)).toEqual([s2]);
      const recovery = (toS3Sc.recovery as Array<{ ref: string }> | undefined) ?? [];
      expect(repo.git(['show', `${recovery[0]?.ref}:a.txt`])).toBe('partial resolution\n');

      const done = await runToolContract(gitCherryPickTool, { path: repo.dir, mode: 'skip' });
      expect(getStructured(done).result).toBe('skipped');
      expect(createdOf(done).map((c) => c.source)).toEqual([s4]);
    });

    it('suggests no continue, skip, or abort when git leaves nothing in progress', async () => {
      const [s1] = await buildConflictingSide();
      const noCommit = await runToolContract(gitCherryPickTool, {
        path: repo.dir,
        commits: [s1],
        noCommit: true,
      });
      const noCommitSc = getStructured(noCommit);
      expect(noCommitSc.result).toBe('conflicts');
      const suggestions = noCommitSc.nextToolSuggestions as Array<{
        args: Record<string, unknown>;
        toolName: string;
      }>;
      expect(suggestions.some((s) => s.toolName === 'git_cherry_pick')).toBe(false);
      expect(suggestions).toContainEqual(
        expect.objectContaining({ toolName: 'git_reset', args: { path: repo.dir, mode: 'merge' } }),
      );
      repo.git(['reset', '--merge']);

      const target = await repo.commitFile('e.txt', 'e\n', 'feat: e');
      repo.git(['revert', '--no-edit', target]);
      const empty = await runToolContract(gitRevertTool, { path: repo.dir, commits: [target] });
      expect(getStructured(empty)).toMatchObject({ result: 'empty', nextToolSuggestions: [] });
      await expect(fs.stat(path.join(repo.dir, '.git', 'REVERT_HEAD'))).rejects.toThrow();
    });

    it('continues and skips unsigned under GIT_SIGN_COMMITS=false when repository config signs with a broken key', async () => {
      const [s1, , , s4] = await buildConflictingSide();
      repo.git(['config', 'commit.gpgSign', 'true']);
      repo.git(['config', 'gpg.format', 'openpgp']);
      repo.git(['config', 'gpg.program', 'false']);

      await runToolContract(gitCherryPickTool, { path: repo.dir, commits: [s1] });
      await repo.writeFile('a.txt', 'a resolved\n');
      await runToolContract(gitAddTool, { path: repo.dir, paths: ['a.txt'] });
      const continued = await runToolContract(gitCherryPickTool, {
        path: repo.dir,
        mode: 'continue',
      });
      expect(continued.isError).not.toBe(true);
      expect(getStructured(continued)).toMatchObject({ result: 'continued', signed: false });
      expect(createdOf(continued).map((c) => c.source)).toEqual([s1]);

      // s2 applies, s3 conflicts; the skip replays s4 in a later git process.
      await runToolContract(gitCherryPickTool, { path: repo.dir, commits: [`${s1}..side`] });
      const skipped = await runToolContract(gitCherryPickTool, { path: repo.dir, mode: 'skip' });
      expect(skipped.isError).not.toBe(true);
      expect(getStructured(skipped)).toMatchObject({ result: 'skipped', signed: false });
      expect(createdOf(skipped).map((c) => c.source)).toEqual([s4]);
    });

    it('falls back to unsigned when a multi-commit revert fails to sign under GIT_SIGN_COMMITS=true', async () => {
      vi.stubEnv('GIT_SIGN_COMMITS', 'true');
      resetServerConfig();
      const c1 = await repo.commitFile('f1.txt', '1\n', 'feat: f1');
      await repo.commitFile('f2.txt', '2\n', 'feat: f2');
      const c3 = await repo.commitFile('f3.txt', '3\n', 'feat: f3');
      repo.git(['config', 'gpg.format', 'openpgp']);
      repo.git(['config', 'gpg.program', 'false']);

      const res = await runToolContract(gitRevertTool, {
        path: repo.dir,
        commits: [`${c1}..${c3}`],
      });
      expect(res.isError).not.toBe(true);
      expect(getStructured(res)).toMatchObject({ result: 'applied', signed: false });
      expect(getStructured(res).signingWarning).toEqual(expect.stringContaining('unsigned'));
      expect(createdOf(res).map((c) => subjectOf(c.hash))).toEqual([
        'Revert "feat: f3"',
        'Revert "feat: f2"',
      ]);
      await expect(fs.stat(path.join(repo.dir, '.git', 'sequencer'))).rejects.toThrow();
    });

    it('refuses to start over conflicts a stash pop left in the index, leaving no sequencer behind', async () => {
      await popConflictingStash();
      const head = repo.git(['rev-parse', 'HEAD']).trim();
      const refused = {
        code: JsonRpcErrorCode.Conflict,
        data: { reason: 'unresolved_conflicts', paths: ['s.txt'] },
      };

      const picked = await runToolContract(gitCherryPickTool, {
        path: repo.dir,
        commits: ['other~1', 'other'],
      });
      expect(getErrorData(picked)).toMatchObject(refused);
      await expect(fs.stat(path.join(repo.dir, '.git', 'sequencer'))).rejects.toThrow();

      const reverted = await runToolContract(gitRevertTool, { path: repo.dir, commits: [head] });
      expect(getErrorData(reverted)).toMatchObject(refused);
      expect(repo.git(['rev-parse', 'HEAD']).trim()).toBe(head);
    });

    it('names the abort a multi-commit start needs after stopping at a merge without mainline', async () => {
      const base = repo.git(['rev-parse', 'HEAD']).trim();
      repo.git(['checkout', '-b', 'side']);
      const s1 = await repo.commitFile('s1.txt', 's1\n', 'feat: s1');
      repo.git(['checkout', '-b', 'merge-src', base]);
      await repo.commitFile('m.txt', 'm\n', 'feat: m');
      repo.git(['checkout', 'side']);
      repo.git(['merge', '--no-ff', '--no-gpg-sign', '-m', 'merge: merge-src', 'merge-src']);
      const mergeSha = repo.git(['rev-parse', 'HEAD']).trim();
      const s2 = await repo.commitFile('s2.txt', 's2\n', 'feat: s2');
      repo.git(['checkout', '-b', 'target', base]);
      const commits = [s1, mergeSha, s2];

      const stopped = await runToolContract(gitCherryPickTool, { path: repo.dir, commits });
      expect(getErrorData(stopped).data?.reason).toBe('mainline_required');
      expect(getErrorData(stopped).message).toContain("git_cherry_pick { mode: 'abort' }");
      expect(subjectOf('HEAD')).toBe('feat: s1');

      const aborted = await runToolContract(gitCherryPickTool, { path: repo.dir, mode: 'abort' });
      expect(getStructured(aborted)).toMatchObject({ result: 'aborted', head: base });

      const retried = await runToolContract(gitCherryPickTool, {
        path: repo.dir,
        commits,
        mainline: 1,
      });
      expect(getStructured(retried).result).toBe('applied');
      expect(createdOf(retried).map((c) => c.source)).toEqual(commits);
    });

    it('characterization: applies mixed non-empty ranges and maps unresolvable ranges to ref_not_found', async () => {
      const base = repo.git(['rev-parse', 'HEAD']).trim();
      repo.git(['checkout', '-b', 'feat']);
      const featCommit = await repo.commitFile('feat.txt', 'feat\n', 'feat: from feat');
      repo.git(['checkout', 'main']);

      // Mixed array with an empty range plus a non-empty ref still applies the remaining commit.
      const mixedPick = await runToolContract(gitCherryPickTool, {
        path: repo.dir,
        commits: ['HEAD..HEAD', 'feat'],
      });
      expect(mixedPick.isError).not.toBe(true);
      expect(getStructured(mixedPick).result).toBe('applied');
      expect(createdOf(mixedPick).map((c) => c.source)).toEqual([featCommit]);

      // Unresolvable ranges still report ref_not_found on both tools.
      for (const toolDef of [gitCherryPickTool, gitRevertTool]) {
        const badRange = await runToolContract(toolDef, {
          path: repo.dir,
          commits: [`${base}..no-such-ref`],
        });
        expect(badRange.isError).toBe(true);
        expect(getErrorData(badRange)).toMatchObject({
          code: JsonRpcErrorCode.NotFound,
          data: { reason: 'ref_not_found' },
        });
      }
    });

    it.each([
      ['git_cherry_pick', gitCherryPickTool],
      ['git_revert', gitRevertTool],
    ] as const)(
      'reports a range that starts at a blob or tree as ref_not_found on %s',
      async (_name, toolDef) => {
        await repo.commitFile('second.txt', '2\n', 'feat: second');
        const head = repo.git(['rev-parse', 'HEAD']);
        const blob = repo.git(['rev-parse', 'HEAD:README.md']).trim();
        const tree = repo.git(['rev-parse', 'HEAD^{tree}']).trim();

        for (const spec of [`${blob}..HEAD`, `${tree}..HEAD`]) {
          const res = await runToolContract(toolDef, { path: repo.dir, commits: [spec] });
          expect(res.isError).toBe(true);
          expect(getErrorData(res)).toMatchObject({
            code: JsonRpcErrorCode.NotFound,
            data: { reason: 'ref_not_found', recovery: { hint: expect.any(String) } },
          });
        }
        expect(repo.git(['rev-parse', 'HEAD'])).toBe(head);
      },
    );

    it.each([
      ['git_cherry_pick', gitCherryPickTool],
      ['git_revert', gitRevertTool],
    ] as const)(
      'rejects empty commit ranges and negated specs with empty_range on %s',
      async (_name, toolDef) => {
        await repo.commitFile('second.txt', '2\n', 'feat: second');
        const headBefore = repo.git(['rev-parse', 'HEAD']).trim();

        const emptyInputs: string[][] = [
          ['HEAD..HEAD'],
          ['main..main'],
          ['HEAD...HEAD'],
          ['HEAD..HEAD~1'],
          ['HEAD..HEAD', 'HEAD'],
          ['^HEAD'],
          ['HEAD', '^HEAD'],
        ];

        for (const commits of emptyInputs) {
          const res = await runToolContract(toolDef, {
            path: repo.dir,
            commits,
          });
          expect(res.isError).toBe(true);
          expect(getErrorData(res)).toMatchObject({
            code: JsonRpcErrorCode.ValidationError,
            data: {
              reason: 'empty_range',
              recovery: { hint: expect.stringContaining('git_log') },
            },
          });
        }

        expect(repo.git(['rev-parse', 'HEAD']).trim()).toBe(headBefore);
        await expect(fs.stat(path.join(repo.dir, '.git', 'sequencer'))).rejects.toThrow();
      },
    );
  });

  // ==========================================================================
  // 7. Sequencer-only state (no CHERRY_PICK_HEAD / REVERT_HEAD)
  // ==========================================================================
  describe('sequencer-only cherry-pick and revert stops', () => {
    /** Cherry-picks `side~1` (conflicts on `file`) and `side` (adds b.txt) with noCommit. */
    async function pickConflictingNoCommitSequence(file = 'a.txt'): Promise<ContractResult> {
      await repo.commitFile(file, 'base\n', 'feat: a');
      repo.git(['checkout', '-b', 'side']);
      await repo.commitFile(file, 'side\n', 'feat: side a');
      await repo.commitFile('b.txt', 'b\n', 'feat: side b');
      repo.git(['checkout', 'main']);
      await repo.commitFile(file, 'main\n', 'feat: main a');
      return await runToolContract(gitCherryPickTool, {
        path: repo.dir,
        commits: ['side~1', 'side'],
        noCommit: true,
      });
    }

    it('suggests committing a conflicted noCommit sequence before continuing it, and that path finishes it', async () => {
      const picked = await pickConflictingNoCommitSequence();
      expect(getStructured(picked).result).toBe('conflicts');
      const suggestions = getStructured(picked).nextToolSuggestions as Array<{
        args: Record<string, unknown>;
        toolName: string;
      }>;
      expect(suggestions.map((s) => s.toolName)).toEqual([
        'git_diff',
        'git_add',
        'git_commit',
        'git_cherry_pick',
      ]);
      expect(suggestions[3]?.args).toEqual({ path: repo.dir, mode: 'abort' });

      await repo.writeFile('a.txt', 'resolved\n');
      await runToolContract(gitAddTool, { path: repo.dir, paths: ['a.txt'] });
      const committed = await runToolContract(gitCommitTool, {
        path: repo.dir,
        message: 'feat: side a, resolved',
      });
      expect(committed.isError).not.toBe(true);
      const continued = await runToolContract(gitCherryPickTool, {
        path: repo.dir,
        mode: 'continue',
      });
      expect(getStructured(continued).result).toBe('continued');
      expect(repo.git(['diff', '--cached', '--name-only']).trim()).toBe('b.txt');
    });

    it('suggests ./-name for a leading-dash file in a conflicted noCommit sequence, and the suggested git_add runs as given', async () => {
      const picked = await pickConflictingNoCommitSequence('-a.txt');
      expect(getStructured(picked).result).toBe('conflicts');
      const suggestions = getStructured(picked).nextToolSuggestions as Array<{
        args: Record<string, unknown>;
        toolName: string;
      }>;
      expect(suggestions.map((s) => s.toolName)).toEqual([
        'git_diff',
        'git_add',
        'git_commit',
        'git_cherry_pick',
      ]);
      expect(suggestions[0]?.args).toEqual({ path: repo.dir, paths: ['./-a.txt'] });
      expect(suggestions[1]?.args).toEqual({ path: repo.dir, paths: ['./-a.txt'] });

      await repo.writeFile('-a.txt', 'resolved\n');
      const add = await runToolContract(gitAddTool, suggestions[1]?.args ?? {});
      expect(add.isError).not.toBe(true);
      expect(getStructured(add).staged).toEqual([{ path: '-a.txt', change: 'modified' }]);
    });

    it('aborts a conflicting noCommit sequence and skips an empty stop in a revert sequence', async () => {
      const picked = await pickConflictingNoCommitSequence();
      expect(getStructured(picked).result).toBe('conflicts');
      expect(getStructured(picked).nextToolSuggestions).toContainEqual(
        expect.objectContaining({
          toolName: 'git_cherry_pick',
          args: { path: repo.dir, mode: 'abort' },
        }),
      );
      const aborted = await runToolContract(gitCherryPickTool, { path: repo.dir, mode: 'abort' });
      expect(getStructured(aborted).result).toBe('aborted');
      expect(repo.git(['status', '--porcelain'])).toBe('');

      const addC = await repo.commitFile('c.txt', 'c\n', 'feat: c');
      const addD = await repo.commitFile('d.txt', 'd\n', 'feat: d');
      repo.git(['rm', '-q', 'c.txt']);
      repo.git(['commit', '--no-gpg-sign', '-m', 'chore: drop c']);

      const reverted = await runToolContract(gitRevertTool, {
        path: repo.dir,
        commits: [addC, addD],
      });
      expect(getStructured(reverted)).toMatchObject({
        result: 'empty',
        nextToolSuggestions: [
          { toolName: 'git_revert', args: { path: repo.dir, mode: 'skip' } },
          { toolName: 'git_revert', args: { path: repo.dir, mode: 'abort' } },
        ],
      });
      const skipped = await runToolContract(gitRevertTool, { path: repo.dir, mode: 'skip' });
      expect(getStructured(skipped)).toMatchObject({ result: 'skipped' });
      expect(repo.git(['log', '-1', '--format=%s']).trim()).toBe('Revert "feat: d"');
    });
  });

  // ==========================================================================
  // 8. Bare repositories on sequencer tools (#74 + bare preview suggestion guard)
  // ==========================================================================
  describe('bare repositories on sequencer tools', () => {
    /** Creates a populated bare clone with ff-ahead, diverged-clean, and diverged-conflict branches. */
    async function createPopulatedBareClone(): Promise<{
      bareDir: string;
      cleanup: () => Promise<void>;
      ffSha: string;
    }> {
      await repo.commitFile('base.txt', 'base\n', 'feat: base');

      repo.git(['checkout', '-b', 'diverged-clean']);
      const ffSha = await repo.commitFile('clean.txt', 'clean\n', 'feat: diverged clean');

      repo.git(['checkout', 'main']);
      repo.git(['checkout', '-b', 'diverged-conflict']);
      await repo.commitFile('base.txt', 'conflict side\n', 'feat: conflict side');

      repo.git(['checkout', 'main']);
      await repo.commitFile('base.txt', 'main side\n', 'feat: main side');
      repo.git(['checkout', '-b', 'ff-ahead']);
      await repo.commitFile('ahead.txt', 'ahead\n', 'feat: ahead');
      repo.git(['checkout', 'main']);

      const bareParent = await createTempDir('git-mcp-bare-seq-');
      const bareDir = path.join(bareParent.dir, 'origin.git');
      runGitSync(bareParent.dir, ['clone', '--bare', repo.dir, bareDir]);
      return { bareDir, cleanup: bareParent.cleanup, ffSha };
    }

    it('preserves bare git_merge preview without suggesting git_merge, and rejects non-preview git_merge modes with bare_repository', async () => {
      const { bareDir, cleanup } = await createPopulatedBareClone();
      try {
        const bareErr = {
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'bare_repository' },
        };

        // git_merge: non-preview start, continue, abort all fail bare_repository
        for (const args of [
          { path: bareDir, ref: 'ff-ahead' },
          { path: bareDir, mode: 'continue' as const },
          { path: bareDir, mode: 'abort' as const },
        ]) {
          const res = await runToolContract(gitMergeTool, args);
          expect(res.isError).toBe(true);
          expect(getErrorData(res)).toMatchObject(bareErr);
        }

        // git_merge preview: clean fast-forwardable succeeds on bare repo with empty nextToolSuggestions
        const cleanBarePreview = await runToolContract(gitMergeTool, {
          path: bareDir,
          ref: 'ff-ahead',
          preview: true,
          fastForward: 'only',
        });
        expect(cleanBarePreview.isError).not.toBe(true);
        expect(getStructured(cleanBarePreview)).toMatchObject({
          result: 'preview',
          wouldConflict: false,
          nextToolSuggestions: [],
        });
        expect(getText(cleanBarePreview.content)).not.toContain('Next steps');

        // git_merge preview: conflicting succeeds on bare repo
        const conflictBarePreview = await runToolContract(gitMergeTool, {
          path: bareDir,
          ref: 'diverged-conflict',
          preview: true,
        });
        expect(conflictBarePreview.isError).not.toBe(true);
        expect(getStructured(conflictBarePreview)).toMatchObject({
          result: 'preview',
          wouldConflict: true,
          conflicts: [{ path: 'base.txt' }],
          nextToolSuggestions: [],
        });

        // git_merge preview: diverged + fastForward: 'only' fails not_fast_forward on bare repo
        const divergedBarePreview = await runToolContract(gitMergeTool, {
          path: bareDir,
          ref: 'diverged-clean',
          preview: true,
          fastForward: 'only',
        });
        expect(divergedBarePreview.isError).toBe(true);
        expect(getErrorData(divergedBarePreview)).toMatchObject({
          code: JsonRpcErrorCode.Conflict,
          data: { reason: 'not_fast_forward' },
        });

        expect(runGitSync(bareDir, ['for-each-ref', 'refs/git-mcp-server/recovery/']).trim()).toBe(
          '',
        );
      } finally {
        await cleanup();
      }
    });

    it('rejects all git_rebase, git_cherry_pick, and git_revert modes on bare repos with bare_repository and zero recovery refs', async () => {
      const { bareDir, cleanup, ffSha } = await createPopulatedBareClone();
      try {
        const bareErr = {
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'bare_repository' },
        };

        for (const args of [
          { path: bareDir, upstream: 'ff-ahead' },
          { path: bareDir, mode: 'continue' as const },
          { path: bareDir, mode: 'skip' as const },
          { path: bareDir, mode: 'abort' as const },
        ]) {
          const res = await runToolContract(gitRebaseTool, args);
          expect(res.isError).toBe(true);
          expect(getErrorData(res)).toMatchObject(bareErr);
        }

        for (const args of [
          { path: bareDir, commits: [ffSha] },
          { path: bareDir, mode: 'continue' as const },
          { path: bareDir, mode: 'skip' as const },
          { path: bareDir, mode: 'abort' as const },
        ]) {
          const res = await runToolContract(gitCherryPickTool, args);
          expect(res.isError).toBe(true);
          expect(getErrorData(res)).toMatchObject(bareErr);
        }

        for (const args of [
          { path: bareDir, commits: ['HEAD'] },
          { path: bareDir, mode: 'continue' as const },
          { path: bareDir, mode: 'skip' as const },
          { path: bareDir, mode: 'abort' as const },
        ]) {
          const res = await runToolContract(gitRevertTool, args);
          expect(res.isError).toBe(true);
          expect(getErrorData(res)).toMatchObject(bareErr);
        }

        expect(runGitSync(bareDir, ['for-each-ref', 'refs/git-mcp-server/recovery/']).trim()).toBe(
          '',
        );
      } finally {
        await cleanup();
      }
    });
  });
});
