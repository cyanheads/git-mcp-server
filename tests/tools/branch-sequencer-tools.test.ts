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
import { gitMergeTool } from '@/mcp-server/tools/definitions/git-merge.tool.js';
import { gitRebaseTool } from '@/mcp-server/tools/definitions/git-rebase.tool.js';
import { gitRevertTool } from '@/mcp-server/tools/definitions/git-revert.tool.js';
import { gitSwitchTool } from '@/mcp-server/tools/definitions/git-switch.tool.js';
import { gitTagTool } from '@/mcp-server/tools/definitions/git-tag.tool.js';
import { initGitRunner } from '@/services/git/git-runner.js';
import { resetWorkingDirectory } from '@/services/git/working-directory.js';
import { createTempGitRepo, type TempGitRepo } from '../helpers/git-test-repo.js';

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
      expect(getText(createRes.content)).toContain(`Repository: ${repo.dir}`);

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
      expect(getText(delForce.content)).toContain(`Repository: ${repo.dir}`);

      // Deleting currently checked-out branch -> branch_checked_out
      const delCurrent = await runToolContract(gitBranchTool, {
        path: repo.dir,
        mode: 'delete',
        name: 'main',
      });
      expect(delCurrent.isError).toBe(true);
      expect(getErrorData(delCurrent).data?.reason).toBe('branch_checked_out');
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
      expect(getText(overwrite.content)).toContain(`Repository: ${repo.dir}`);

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
      expect(getText(contRes.content)).toContain(`Repository: ${repo.dir}`);
    });
  });

  // ==========================================================================
  // 5. git_rebase
  // ==========================================================================
  describe('git_rebase', () => {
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
      expect(getText(autoRes.content)).toContain(`Repository: ${repo.dir}`);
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
      const skippedResult = getStructured(skipped).result;
      // Skipping commit 1 may conflict on commit 2 or finish if commit 2 applies cleanly.
      if (skippedResult === 'conflicts') {
        await repo.writeFile('shared.txt', 'resolved final\n');
        await runToolContract(gitAddTool, { path: repo.dir, paths: ['shared.txt'] });
        const cont = await runToolContract(gitRebaseTool, {
          path: repo.dir,
          mode: 'continue',
        });
        expect(cont.isError).not.toBe(true);
        expect(getStructured(cont).result).toBe('continued');
      } else {
        expect(skippedResult).toBe('skipped');
      }
    });
  });

  // ==========================================================================
  // 6. git_cherry_pick & git_revert
  // ==========================================================================
  describe('git_cherry_pick and git_revert', () => {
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
      expect(getText(cpApply.content)).toContain(`Repository: ${repo.dir}`);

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
      expect(getText(revCont.content)).toContain(`Repository: ${repo.dir}`);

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
  });
});
