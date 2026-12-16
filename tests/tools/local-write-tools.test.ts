/**
 * @fileoverview Real-git contract tests for local write tools: `git_add`,
 * `git_commit`, `git_restore`, `git_reset`, `git_stash`, and `git_clean`.
 * Exercises staging/patch hunks, commit message normalization, amend recovery
 * and upstream notices, hooks, unborn restore, reset modes, stash conflicts,
 * and destructive clean confirmation gating.
 * @module tests/tools/local-write-tools.test
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetServerConfig } from '@/config/server-config.js';
import { gitAddTool } from '@/mcp-server/tools/definitions/git-add.tool.js';
import { gitCleanTool } from '@/mcp-server/tools/definitions/git-clean.tool.js';
import { gitCommitTool } from '@/mcp-server/tools/definitions/git-commit.tool.js';
import { gitResetTool } from '@/mcp-server/tools/definitions/git-reset.tool.js';
import { gitRestoreTool } from '@/mcp-server/tools/definitions/git-restore.tool.js';
import { gitStashTool } from '@/mcp-server/tools/definitions/git-stash.tool.js';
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

describe('Local write tools (real git)', () => {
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

  // ==========================================================================
  // 1. git_add
  // ==========================================================================
  describe('git_add', () => {
    it('stages by paths, trackedOnly, force (ignored), and patch hunk, and reports error contracts', async () => {
      await repo.commitFile('.gitignore', '*.log\n', 'chore: ignore logs');
      await repo.writeFile('README.md', '# Updated\n');
      await repo.writeFile('new.txt', 'untracked\n');
      await repo.writeFile('debug.log', 'ignored log\n');

      // trackedOnly: stages README.md, leaves new.txt untracked.
      const trackedRes = await runToolContract(gitAddTool, {
        path: repo.dir,
        paths: ['.'],
        trackedOnly: true,
      });
      expect(trackedRes.isError).not.toBe(true);
      expect(trackedRes.structuredContent).toMatchObject({
        staged: [{ path: 'README.md', change: 'modified' }],
        unstagedRemaining: 0,
        untrackedRemaining: 1,
      });
      expect(getText(trackedRes.content)).toContain('README.md');
      expect(getText(trackedRes.content)).toContain(`**Repository:** \`${repo.dir}\``);

      // force: stages .gitignore-matched file.
      const forceRes = await runToolContract(gitAddTool, {
        path: repo.dir,
        paths: ['debug.log'],
        force: true,
      });
      expect(forceRes.isError).not.toBe(true);
      expect(
        ((getStructured(forceRes).staged as Array<{ path: string }>) ?? []).some(
          (e) => e.path === 'debug.log',
        ),
      ).toBe(true);

      // Reset index before testing patch mode.
      repo.git(['reset', 'HEAD']);
      const baseLines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n');
      await repo.commitFile('hunks.txt', `${baseLines}\n`, 'feat: 20-line file');
      const modifiedLines = Array.from({ length: 20 }, (_, i) => {
        if (i === 1) return 'line 2 MODIFIED A';
        if (i === 18) return 'line 19 MODIFIED B';
        return `line ${i + 1}`;
      }).join('\n');
      await repo.writeFile('hunks.txt', `${modifiedLines}\n`);

      // Build a single-hunk patch for only the first modification.
      const singleHunkPatch = [
        'diff --git a/hunks.txt b/hunks.txt',
        '--- a/hunks.txt',
        '+++ b/hunks.txt',
        '@@ -1,4 +1,4 @@',
        ' line 1',
        '-line 2',
        '+line 2 MODIFIED A',
        ' line 3',
        ' line 4',
        '',
      ].join('\n');

      const patchRes = await runToolContract(gitAddTool, {
        path: repo.dir,
        patch: singleHunkPatch,
      });
      expect(patchRes.isError).not.toBe(true);
      const patchSc = getStructured(patchRes);
      expect(patchSc).toMatchObject({
        staged: [{ path: 'hunks.txt', change: 'modified' }],
      });
      // Second hunk must still remain unstaged.
      expect(patchSc.unstagedRemaining as number).toBeGreaterThanOrEqual(1);
      const stagedDiff = repo.git(['diff', '--cached', '--', 'hunks.txt']);
      expect(stagedDiff).toContain('+line 2 MODIFIED A');
      expect(stagedDiff).not.toContain('MODIFIED B');

      // Error: paths_or_patch_required (neither, and both)
      const neitherRes = await runToolContract(gitAddTool, { path: repo.dir });
      expect(neitherRes.isError).toBe(true);
      expect(getErrorData(neitherRes).data?.reason).toBe('paths_or_patch_required');

      const bothRes = await runToolContract(gitAddTool, {
        path: repo.dir,
        paths: ['hunks.txt'],
        patch: singleHunkPatch,
      });
      expect(bothRes.isError).toBe(true);
      expect(getErrorData(bothRes).data?.reason).toBe('paths_or_patch_required');

      // Error: patch_does_not_apply
      const badPatch = [
        'diff --git a/hunks.txt b/hunks.txt',
        '--- a/hunks.txt',
        '+++ b/hunks.txt',
        '@@ -1,3 +1,3 @@',
        '-this line does not exist',
        '+replacement',
        '',
      ].join('\n');
      const badPatchRes = await runToolContract(gitAddTool, {
        path: repo.dir,
        patch: badPatch,
      });
      expect(badPatchRes.isError).toBe(true);
      expect(getErrorData(badPatchRes).data?.reason).toBe('patch_does_not_apply');
    });

    it('keeps leading whitespace in paths for git_add, git_restore, and git_clean', async () => {
      await repo.writeFile(' leading.txt', 'space\n');
      await repo.writeFile('leading.txt', 'plain\n');

      const addRes = await runToolContract(gitAddTool, { path: repo.dir, paths: [' leading.txt'] });
      expect(addRes.isError).not.toBe(true);
      expect(getStructured(addRes).staged).toEqual([{ path: ' leading.txt', change: 'added' }]);

      const restoreRes = await runToolContract(gitRestoreTool, {
        path: repo.dir,
        paths: [' leading.txt'],
      });
      expect(getStructured(restoreRes)).toMatchObject({
        restored: [' leading.txt'],
        status: { stagedCount: 0 },
      });

      const cleanRes = await runToolContract(gitCleanTool, {
        path: repo.dir,
        paths: [' leading.txt'],
      });
      expect(getStructured(cleanRes).files).toEqual([' leading.txt']);
    });

    it('declares output_limit_exceeded when the post-stage status read overflows, after staging', async () => {
      vi.stubEnv('GIT_MAX_BUFFER_SIZE_MB', '1');
      resetServerConfig();
      // ~1.1 MB of untracked status output: 4,500 top-level files with 240-character names
      // (git status collapses an untracked directory to one line, so they sit at the root).
      await Promise.all(
        Array.from({ length: 4500 }, (_, i) =>
          fs.writeFile(path.join(repo.dir, `${String(i).padStart(5, '0')}${'u'.repeat(235)}`), ''),
        ),
      );
      await repo.writeFile('README.md', '# Changed\n');

      const res = await runToolContract(gitAddTool, { path: repo.dir, paths: ['README.md'] });
      expect(res.isError).toBe(true);
      expect(getErrorData(res).data?.reason).toBe('output_limit_exceeded');
      expect(getText(res.content)).toContain('git_diff { staged: true }');
      expect(repo.git(['diff', '--cached', '--name-only']).trim()).toBe('README.md');
    });
  });

  // ==========================================================================
  // 2. git_commit
  // ==========================================================================
  describe('git_commit', () => {
    it('supports filesToStage, literal \\n normalization vs real newlines preserved, author, and signoff', async () => {
      await repo.writeFile('a.txt', 'alpha\n');
      const res1 = await runToolContract(gitCommitTool, {
        path: repo.dir,
        filesToStage: ['a.txt'],
        message: 'feat: normalized subject\\n\\nBody paragraph line',
        author: { name: 'Ada Lovelace', email: 'ada@example.com' },
        signoff: true,
      });
      expect(res1.isError).not.toBe(true);
      const sc1 = getStructured(res1) as {
        commit: { author: { email: string; name: string }; hash: string; subject: string };
        signed: boolean;
      };
      expect(sc1.commit.subject).toBe('feat: normalized subject');
      expect(sc1.commit.author.name).toBe('Ada Lovelace');
      expect(sc1.commit.author.email).toBe('ada@example.com');
      expect(sc1.signed).toBe(false);

      const rawMsg1 = repo.git(['log', '-1', '--format=%B']);
      expect(rawMsg1).toContain('feat: normalized subject\n\nBody paragraph line');
      expect(rawMsg1).toContain('Signed-off-by:');
      expect(getText(res1.content)).toContain(sc1.commit.hash);
      expect(getText(res1.content)).toContain(`**Repository:** \`${repo.dir}\``);

      // Real newline present -> literal \n stays literal!
      await repo.writeFile('b.txt', 'beta\n');
      const res2 = await runToolContract(gitCommitTool, {
        path: repo.dir,
        filesToStage: ['b.txt'],
        message: 'docs: real newline\n\nPreserve literal \\n sequence.',
      });
      expect(res2.isError).not.toBe(true);
      const rawMsg2 = repo.git(['log', '-1', '--format=%B']);
      expect(rawMsg2).toContain('Preserve literal \\n sequence.');
    });

    it('supports amend with recovery pin + pushed-upstream notice, fixup, squash, and error contracts', async () => {
      const bareRemote = await createTempGitRepo({ bare: true });
      extraCleanups.push(bareRemote.cleanup);
      repo.git(['remote', 'add', 'origin', bareRemote.dir]);

      const targetSha = await repo.commitFile('base.txt', 'v1\n', 'feat: base feature');
      repo.git(['push', '-u', 'origin', 'main']);

      // Amend a pushed commit -> recovery pin + upstream notice.
      await repo.writeFile('base.txt', 'v1-amended\n');
      const amendRes = await runToolContract(gitCommitTool, {
        path: repo.dir,
        filesToStage: ['base.txt'],
        amend: true,
        message: 'feat: base feature (amended)',
      });
      expect(amendRes.isError).not.toBe(true);
      const amendSc = getStructured(amendRes) as {
        amended?: { before: string };
        commit: { hash: string };
        notice?: string;
        recovery?: Array<{ hash: string; kind: string; ref: string }>;
      };
      expect(amendSc.amended?.before).toBe(targetSha);
      expect(amendSc.recovery?.[0]).toMatchObject({ kind: 'tip', hash: targetSha });
      expect(amendSc.notice).toContain('already pushed');
      expect(amendSc.notice).toContain('with-lease');
      // Verify the recovery ref actually exists in git.
      const firstAmendPin = amendSc.recovery?.[0];
      expect(firstAmendPin).toBeDefined();
      expect(repo.git(['rev-parse', firstAmendPin!.ref]).trim()).toBe(targetSha);

      const newBaseSha = amendSc.commit.hash;

      // fixup commit
      await repo.writeFile('base.txt', 'v1-fixup\n');
      const fixupRes = await runToolContract(gitCommitTool, {
        path: repo.dir,
        filesToStage: ['base.txt'],
        fixup: newBaseSha,
      });
      expect(fixupRes.isError).not.toBe(true);
      expect((getStructured(fixupRes).commit as { subject: string }).subject).toBe(
        'fixup! feat: base feature (amended)',
      );

      // squash commit
      await repo.writeFile('base.txt', 'v1-squash\n');
      const squashRes = await runToolContract(gitCommitTool, {
        path: repo.dir,
        filesToStage: ['base.txt'],
        squash: newBaseSha,
        message: 'extra squash detail',
      });
      expect(squashRes.isError).not.toBe(true);
      expect((getStructured(squashRes).commit as { subject: string }).subject).toBe(
        'squash! feat: base feature (amended)',
      );

      // Errors: fixup_conflict, message_required, nothing_to_commit
      const conflictErr = await runToolContract(gitCommitTool, {
        path: repo.dir,
        amend: true,
        fixup: newBaseSha,
      });
      expect(conflictErr.isError).toBe(true);
      expect(getErrorData(conflictErr).data?.reason).toBe('fixup_conflict');

      const msgErr = await runToolContract(gitCommitTool, { path: repo.dir });
      expect(msgErr.isError).toBe(true);
      expect(getErrorData(msgErr).data?.reason).toBe('message_required');

      const nothingErr = await runToolContract(gitCommitTool, {
        path: repo.dir,
        message: 'chore: empty attempt',
      });
      expect(nothingErr.isError).toBe(true);
      expect(getErrorData(nothingErr).data?.reason).toBe('nothing_to_commit');
    });

    it('reports hook_rejected on failing pre-commit hook and succeeds with noVerify: true', async () => {
      const hookPath = path.join(repo.dir, '.git', 'hooks', 'pre-commit');
      await fs.writeFile(hookPath, '#!/bin/sh\necho "pre-commit lint check failed" >&2\nexit 1\n', {
        encoding: 'utf8',
        mode: 0o755,
      });

      await repo.writeFile('hooked.txt', 'content\n');
      const rejected = await runToolContract(gitCommitTool, {
        path: repo.dir,
        filesToStage: ['hooked.txt'],
        message: 'feat: blocked by hook',
      });
      expect(rejected.isError).toBe(true);
      expect(getErrorData(rejected).data?.reason).toBe('hook_rejected');
      expect(getText(rejected.content)).toContain('noVerify');

      const bypassed = await runToolContract(gitCommitTool, {
        path: repo.dir,
        message: 'feat: bypass hook',
        noVerify: true,
      });
      expect(bypassed.isError).not.toBe(true);
      expect((getStructured(bypassed).commit as { subject: string }).subject).toBe(
        'feat: bypass hook',
      );
    });

    it('reports hook_rejected for a failing hook whatever it prints', async () => {
      const hooksDir = path.join(repo.dir, '.git', 'hooks');
      await fs.writeFile(
        path.join(hooksDir, 'pre-commit'),
        '#!/bin/sh\necho "lint: 3 errors"\nexit 2\n',
        {
          mode: 0o755,
        },
      );
      await repo.writeFile('a.txt', 'a\n');
      const loud = await runToolContract(gitCommitTool, {
        path: repo.dir,
        filesToStage: ['a.txt'],
        message: 'feat: a',
      });
      expect(getErrorData(loud)).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'hook_rejected', hookOutput: 'lint: 3 errors' },
      });

      await fs.writeFile(path.join(hooksDir, 'pre-commit'), '#!/bin/sh\nexit 1\n');
      const silent = await runToolContract(gitCommitTool, { path: repo.dir, message: 'feat: a' });
      expect(getErrorData(silent).data).toMatchObject({ reason: 'hook_rejected', hookOutput: '' });

      await fs.rm(path.join(hooksDir, 'pre-commit'));
      await fs.writeFile(
        path.join(hooksDir, 'commit-msg'),
        '#!/bin/sh\necho "subject may not be empty" >&2\nexit 1\n',
        { mode: 0o755 },
      );
      const msgHook = await runToolContract(gitCommitTool, { path: repo.dir, message: 'feat: a' });
      expect(getErrorData(msgHook).data).toMatchObject({
        reason: 'hook_rejected',
        hookOutput: 'subject may not be empty',
      });
    });

    it('adds message as the body of a fixup commit', async () => {
      const targetSha = await repo.commitFile('base.txt', 'v1\n', 'feat: base');
      await repo.writeFile('base.txt', 'v2\n');
      const res = await runToolContract(gitCommitTool, {
        path: repo.dir,
        filesToStage: ['base.txt'],
        fixup: targetSha,
        message: 'tighten the base',
      });
      expect(res.isError).not.toBe(true);
      expect((getStructured(res).commit as { subject: string }).subject).toBe('fixup! feat: base');
      expect(repo.git(['log', '-1', '--format=%B'])).toBe(
        'fixup! feat: base\n\ntighten the base\n\n',
      );
    });

    it('rejects amend on an unborn repo before staging, and a message empty after cleanup', async () => {
      const unbornRepo = await createTempGitRepo({ initialCommit: false });
      extraCleanups.push(unbornRepo.cleanup);
      await unbornRepo.writeFile('first.txt', 'x\n');
      const amendRes = await runToolContract(gitCommitTool, {
        path: unbornRepo.dir,
        filesToStage: ['first.txt'],
        amend: true,
      });
      expect(getErrorData(amendRes).data?.reason).toBe('nothing_to_commit');
      expect(unbornRepo.git(['ls-files', '--cached'])).toBe('');

      await repo.writeFile('c.txt', 'c\n');
      const emptyRes = await runToolContract(gitCommitTool, {
        path: repo.dir,
        filesToStage: ['c.txt'],
        message: '\\n\\n',
      });
      expect(getErrorData(emptyRes).data?.reason).toBe('message_required');
    });

    it('maps a commit over unresolved conflicts, and an amend mid-merge, to declared reasons', async () => {
      await repo.commitFile('s.txt', 'v0\n', 'feat: v0');
      repo.git(['checkout', '-b', 'side']);
      await repo.commitFile('s.txt', 'side\n', 'feat: side');
      repo.git(['checkout', 'main']);
      await repo.commitFile('s.txt', 'main\n', 'feat: main');
      expect(() => repo.git(['merge', 'side'])).toThrow();

      const conflicted = await runToolContract(gitCommitTool, { path: repo.dir, message: 'm' });
      expect(getErrorData(conflicted)).toMatchObject({
        code: JsonRpcErrorCode.Conflict,
        data: { reason: 'unresolved_conflicts' },
      });

      await repo.writeFile('s.txt', 'resolved\n');
      repo.git(['add', 's.txt']);
      const amend = await runToolContract(gitCommitTool, { path: repo.dir, amend: true });
      expect(getErrorData(amend)).toMatchObject({
        code: JsonRpcErrorCode.Conflict,
        data: { reason: 'operation_in_progress', operation: 'merge' },
      });
    });

    it('declares outside_repository for a filesToStage entry outside the repository', async () => {
      const res = await runToolContract(gitCommitTool, {
        path: repo.dir,
        filesToStage: ['../outside.txt'],
        message: 'feat: outside',
      });
      expect(getErrorData(res)).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: {
          reason: 'outside_repository',
          recovery: {
            hint: 'Pass filesToStage entries relative to the repository root that stay inside it, or set path to the repository holding those files.',
          },
        },
      });
    });
  });

  // ==========================================================================
  // 3. git_restore
  // ==========================================================================
  describe('git_restore', () => {
    it('unstages on normal and unborn repos, restores worktree/both with recovery pin, and restores from source', async () => {
      const v1Sha = await repo.commitFile('file.txt', 'version 1\n', 'feat: v1');
      await repo.commitFile('file.txt', 'version 2\n', 'feat: v2');

      // 1) target: 'staged' (default)
      await repo.writeFile('file.txt', 'version 3\n');
      repo.git(['add', 'file.txt']);
      const unstageRes = await runToolContract(gitRestoreTool, {
        path: repo.dir,
        paths: ['file.txt'],
      });
      expect(unstageRes.isError).not.toBe(true);
      expect(getStructured(unstageRes)).toMatchObject({
        target: 'staged',
        restored: ['file.txt'],
        status: { stagedCount: 0, unstagedCount: 1 },
      });

      // 2) target: 'worktree' pins dirty working tree under recovery and discards edit
      const wtRes = await runToolContract(gitRestoreTool, {
        path: repo.dir,
        paths: ['file.txt'],
        target: 'worktree',
      });
      expect(wtRes.isError).not.toBe(true);
      const wtSc = getStructured(wtRes) as {
        recovery?: Array<{ hash: string; kind: string; ref: string }>;
        status: { isClean: boolean };
      };
      expect(wtSc.status.isClean).toBe(true);
      expect(wtSc.recovery?.[0]?.kind).toBe('files');
      const firstWtPin = wtSc.recovery?.[0];
      expect(firstWtPin).toBeDefined();
      expect(repo.git(['rev-parse', firstWtPin!.ref]).trim()).toBe(firstWtPin!.hash);
      expect(await fs.readFile(path.join(repo.dir, 'file.txt'), 'utf8')).toBe('version 2\n');

      // 3) target: 'both' with source restores from v1Sha and pins recovery
      await repo.writeFile('file.txt', 'dirty before source restore\n');
      repo.git(['add', 'file.txt']);
      const sourceRes = await runToolContract(gitRestoreTool, {
        path: repo.dir,
        paths: ['file.txt'],
        target: 'both',
        source: v1Sha,
      });
      expect(sourceRes.isError).not.toBe(true);
      expect(getStructured(sourceRes).recovery).toBeDefined();
      expect(await fs.readFile(path.join(repo.dir, 'file.txt'), 'utf8')).toBe('version 1\n');
      expect(getText(sourceRes.content)).toContain(`**Repository:** \`${repo.dir}\``);

      // 4) Unborn repo (0 commits) unstaging works via git rm --cached
      const unbornRepo = await createTempGitRepo({ initialCommit: false });
      extraCleanups.push(unbornRepo.cleanup);
      await unbornRepo.writeFile('first.txt', 'hello unborn\n');
      unbornRepo.git(['add', 'first.txt']);

      const unbornRes = await runToolContract(gitRestoreTool, {
        path: unbornRepo.dir,
        paths: ['first.txt'],
        target: 'staged',
      });
      expect(unbornRes.isError).not.toBe(true);
      expect(getStructured(unbornRes)).toMatchObject({
        target: 'staged',
        status: { stagedCount: 0, untrackedCount: 1 },
      });

      // 5) Unborn repo: unstaging a file edited after staging keeps the edit.
      await unbornRepo.writeFile('second.txt', 'staged\n');
      unbornRepo.git(['add', 'second.txt']);
      await unbornRepo.writeFile('second.txt', 'edited after staging\n');
      const editedRes = await runToolContract(gitRestoreTool, {
        path: unbornRepo.dir,
        paths: ['second.txt'],
      });
      expect(editedRes.isError).not.toBe(true);
      expect(getStructured(editedRes)).toMatchObject({
        restored: ['second.txt'],
        status: { stagedCount: 0, untrackedCount: 2 },
      });
      expect(await fs.readFile(path.join(unbornRepo.dir, 'second.txt'), 'utf8')).toBe(
        'edited after staging\n',
      );

      // 6) Unborn repo: target both discards a staged file entirely, capturing its edit first.
      unbornRepo.git(['add', 'second.txt']);
      await unbornRepo.writeFile('second.txt', 'edited again\n');
      const bothRes = await runToolContract(gitRestoreTool, {
        path: unbornRepo.dir,
        paths: ['second.txt'],
        target: 'both',
      });
      expect(bothRes.isError).not.toBe(true);
      const bothSc = getStructured(bothRes) as {
        recovery?: Array<{ hash: string; kind: string }>;
        restored: string[];
      };
      expect(bothSc).toMatchObject({
        restored: ['second.txt'],
        status: { stagedCount: 0, untrackedCount: 1 },
      });
      await expect(fs.stat(path.join(unbornRepo.dir, 'second.txt'))).rejects.toThrow();
      expect(unbornRepo.git(['show', `${bothSc.recovery?.[0]?.hash}:second.txt`])).toBe(
        'edited again\n',
      );
    });

    it('restores from a tree, whether named by SHA or as rev:directory', async () => {
      await repo.commitFile('snapshot/file.txt', 'from the snapshot\n', 'feat: snapshot');
      await repo.commitFile('file.txt', 'current\n', 'feat: file');
      const tree = repo.git(['rev-parse', 'HEAD:snapshot']).trim();

      for (const source of [tree, 'HEAD:snapshot']) {
        await repo.writeFile('file.txt', 'edited\n');
        const res = await runToolContract(gitRestoreTool, {
          path: repo.dir,
          paths: ['file.txt'],
          target: 'worktree',
          source,
        });
        expect(res.isError).not.toBe(true);
        expect(await fs.readFile(path.join(repo.dir, 'file.txt'), 'utf8')).toBe(
          'from the snapshot\n',
        );
      }
    });

    it('reports a source that is a file, not a commit or tree, as ref_not_found, changing nothing', async () => {
      await repo.writeFile('README.md', 'edited\n');
      const blob = repo.git(['rev-parse', 'HEAD:README.md']).trim();

      for (const source of [blob, 'HEAD:README.md']) {
        for (const target of ['staged', 'worktree', 'both'] as const) {
          const res = await runToolContract(gitRestoreTool, {
            path: repo.dir,
            paths: ['README.md'],
            target,
            source,
          });
          expect(res.isError).toBe(true);
          expect(getErrorData(res)).toMatchObject({
            code: JsonRpcErrorCode.NotFound,
            data: { reason: 'ref_not_found', ref: source, recovery: { hint: expect.any(String) } },
          });
        }
      }
      expect(await fs.readFile(path.join(repo.dir, 'README.md'), 'utf8')).toBe('edited\n');
      // Refused before the recovery capture, so no ref is left behind.
      expect(repo.git(['for-each-ref', 'refs/git-mcp-server'])).toBe('');
    });

    it('lists the paths a restore rewrites, not paths it leaves alone', async () => {
      const v1Sha = await repo.commitFile('a.txt', 'v1\n', 'feat: a v1');
      await repo.commitFile('a.txt', 'v2\n', 'feat: a v2');
      await repo.writeFile('a.txt', 'local\n');

      // a.txt stays " M" (worktree differs from the index) but its content changes.
      const sourceRes = await runToolContract(gitRestoreTool, {
        path: repo.dir,
        paths: ['.'],
        target: 'worktree',
        source: v1Sha,
      });
      expect(getStructured(sourceRes).restored).toEqual(['a.txt']);
      expect(await fs.readFile(path.join(repo.dir, 'a.txt'), 'utf8')).toBe('v1\n');

      const noopRes = await runToolContract(gitRestoreTool, {
        path: repo.dir,
        paths: ['README.md'],
        target: 'worktree',
      });
      expect(getStructured(noopRes).restored).toEqual([]);
    });

    it('captures a file the index records as deleted before target both overwrites it', async () => {
      await repo.commitFile('f.txt', 'committed\n', 'feat: f');
      repo.git(['rm', '--cached', '--quiet', '--', 'f.txt']);
      await repo.writeFile('f.txt', 'local only\n');

      const res = await runToolContract(gitRestoreTool, {
        path: repo.dir,
        paths: ['f.txt'],
        target: 'both',
      });
      expect(res.isError).not.toBe(true);
      expect(await fs.readFile(path.join(repo.dir, 'f.txt'), 'utf8')).toBe('committed\n');
      const sc = getStructured(res) as {
        recovery?: Array<{ hash: string; kind: string; paths?: string[] }>;
        restored: string[];
      };
      expect(sc.restored).toEqual(['f.txt']);
      const capture = sc.recovery?.find((r) => r.kind === 'files');
      expect(capture?.paths).toEqual(['f.txt']);
      expect(repo.git(['show', `${capture!.hash}:f.txt`])).toBe('local only\n');
    });
  });

  // ==========================================================================
  // 4. git_reset
  // ==========================================================================
  describe('git_reset', () => {
    it('supports soft, mixed, hard (with recovery & commitsLeft), merge, and keep local_changes_conflict', async () => {
      const c1 = await repo.commitFile('f1.txt', 'one\n', 'feat: c1');
      const c2 = await repo.commitFile('f2.txt', 'two\n', 'feat: c2');
      const c3 = await repo.commitFile('f3.txt', 'three\n', 'feat: c3');

      // soft: moves HEAD back 1, leaves f3.txt staged
      const softRes = await runToolContract(gitResetTool, {
        path: repo.dir,
        mode: 'soft',
        target: c2,
      });
      expect(softRes.isError).not.toBe(true);
      expect(getStructured(softRes)).toMatchObject({
        mode: 'soft',
        previousHead: c3,
        head: c2,
        commitsLeft: 1,
      });
      expect(repo.git(['diff', '--cached', '--name-only']).trim()).toBe('f3.txt');

      // mixed: unstages f3.txt while keeping file on disk
      const mixedRes = await runToolContract(gitResetTool, {
        path: repo.dir,
        mode: 'mixed',
        target: 'HEAD',
      });
      expect(mixedRes.isError).not.toBe(true);
      expect(repo.git(['diff', '--cached', '--name-only']).trim()).toBe('');

      // Restore back to c3 and test hard reset to c1 -> commitsLeft: 2 + tip & files recovery!
      await fs.rm(path.join(repo.dir, 'f3.txt'), { force: true });
      repo.git(['reset', '--hard', c3]);
      await repo.writeFile('f2.txt', 'dirty before hard reset\n');

      const hardRes = await runToolContract(gitResetTool, {
        path: repo.dir,
        mode: 'hard',
        target: c1,
      });
      expect(hardRes.isError).not.toBe(true);
      const hardSc = getStructured(hardRes) as {
        commitsLeft?: number;
        head: string;
        previousHead: string;
        recovery?: Array<{ hash: string; kind: string; ref: string }>;
      };
      expect(hardSc.previousHead).toBe(c3);
      expect(hardSc.head).toBe(c1);
      expect(hardSc.commitsLeft).toBe(2);
      expect(hardSc.recovery?.some((r) => r.kind === 'files')).toBe(true);
      expect(hardSc.recovery?.some((r) => r.kind === 'tip' && r.hash === c3)).toBe(true);
      expect(getText(hardRes.content)).toContain('**Commits left off branch:** 2');
      expect(getText(hardRes.content)).toContain(`**Repository:** \`${repo.dir}\``);

      // merge reset back to c2 cleanly
      const mergeRes = await runToolContract(gitResetTool, {
        path: repo.dir,
        mode: 'merge',
        target: c2,
      });
      expect(mergeRes.isError).not.toBe(true);
      expect(getStructured(mergeRes).head).toBe(c2);
      // Moving forward leaves no commit behind, so no tip is pinned.
      expect(getStructured(mergeRes).commitsLeft).toBeUndefined();

      // keep reset with conflicting local edit to f2.txt (which differs between c2 and c1) -> local_changes_conflict
      await repo.writeFile('f2.txt', 'conflicting unstaged edit\n');
      const keepErr = await runToolContract(gitResetTool, {
        path: repo.dir,
        mode: 'keep',
        target: c1,
      });
      expect(keepErr.isError).toBe(true);
      expect(getErrorData(keepErr).code).toBe(JsonRpcErrorCode.Conflict);
      expect(getErrorData(keepErr).data?.reason).toBe('local_changes_conflict');
    });

    it('captures files a hard reset writes over at paths the index records as deleted or renamed away', async () => {
      await repo.commitFile('deleted.txt', 'committed d\n', 'feat: d');
      await repo.commitFile('moved.txt', 'line1\nline2\nline3\nline4\n', 'feat: m');
      repo.git(['rm', '--cached', '--quiet', '--', 'deleted.txt']);
      await repo.writeFile('deleted.txt', 'local d\n');
      repo.git(['mv', 'moved.txt', 'renamed.txt']);
      await repo.writeFile('moved.txt', 'local m\n');

      const res = await runToolContract(gitResetTool, { path: repo.dir, mode: 'hard' });
      expect(res.isError).not.toBe(true);
      expect(await fs.readFile(path.join(repo.dir, 'deleted.txt'), 'utf8')).toBe('committed d\n');
      const capture = (
        getStructured(res).recovery as Array<{ hash: string; kind: string; paths?: string[] }>
      ).find((r) => r.kind === 'files');
      expect(capture?.paths?.toSorted()).toEqual(['deleted.txt', 'moved.txt']);
      expect(repo.git(['show', `${capture!.hash}:deleted.txt`])).toBe('local d\n');
      expect(repo.git(['show', `${capture!.hash}:moved.txt`])).toBe('local m\n');
    });

    it('declares no_commits for mode keep on a branch with no commits yet, and the hard reset it names works there', async () => {
      const unbornRepo = await createTempGitRepo({ initialCommit: false });
      extraCleanups.push(unbornRepo.cleanup);
      await unbornRepo.writeFile('staged.txt', 'staged\n');
      unbornRepo.git(['add', 'staged.txt']);
      await unbornRepo.writeFile('staged.txt', 'staged, then modified\n');
      await unbornRepo.writeFile('untracked.txt', 'untracked\n');

      const keep = await runToolContract(gitResetTool, { path: unbornRepo.dir, mode: 'keep' });
      expect(getErrorData(keep)).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: {
          reason: 'no_commits',
          recovery: {
            hint: "Reset with mode: 'hard' instead (local changes are captured first), or make a first commit with git_commit and reset again.",
          },
        },
      });
      expect(unbornRepo.git(['status', '--porcelain'])).toBe('AM staged.txt\n?? untracked.txt\n');

      const hard = await runToolContract(gitResetTool, { path: unbornRepo.dir, mode: 'hard' });
      expect(hard.isError).not.toBe(true);
      const capture = (getStructured(hard).recovery as Array<{ hash: string; kind: string }>).find(
        (r) => r.kind === 'files',
      );
      expect(unbornRepo.git(['show', `${capture!.hash}:staged.txt`])).toBe(
        'staged, then modified\n',
      );
      expect(unbornRepo.git(['status', '--porcelain'])).toBe('?? untracked.txt\n');
    });

    it('names a local_changes_conflict recovery that works on a branch with no commits yet', async () => {
      const unbornRepo = await createTempGitRepo({ initialCommit: false });
      extraCleanups.push(unbornRepo.cleanup);
      await unbornRepo.writeFile('f.txt', 'staged\n');
      unbornRepo.git(['add', 'f.txt']);
      await unbornRepo.writeFile('f.txt', 'staged, then modified\n');

      const merge = await runToolContract(gitResetTool, { path: unbornRepo.dir, mode: 'merge' });
      expect(getErrorData(merge)).toMatchObject({
        code: JsonRpcErrorCode.Conflict,
        data: {
          reason: 'local_changes_conflict',
          recovery: {
            hint: "Reset with mode: 'hard' instead (local changes are captured first), or, on a branch with commits, stash them with git_stash { mode: 'push' } and reset again.",
          },
        },
      });

      const hard = await runToolContract(gitResetTool, { path: unbornRepo.dir, mode: 'hard' });
      expect(hard.isError).not.toBe(true);
      expect(unbornRepo.git(['status', '--porcelain'])).toBe('');
    });
  });

  // ==========================================================================
  // 5. git_stash
  // ==========================================================================
  describe('git_stash', () => {
    it('supports push, apply, pop, drop, clear, bare integer selector, conflict result, and error contracts', async () => {
      // no_local_changes on clean repo
      const emptyPush = await runToolContract(gitStashTool, {
        path: repo.dir,
        mode: 'push',
      });
      expect(emptyPush.isError).toBe(true);
      expect(getErrorData(emptyPush).data?.reason).toBe('no_local_changes');

      // stash_not_found when stack is empty
      const missingStash = await runToolContract(gitStashTool, {
        path: repo.dir,
        mode: 'drop',
        stash: '0',
      });
      expect(missingStash.isError).toBe(true);
      expect(getErrorData(missingStash).data?.reason).toBe('stash_not_found');

      // Push first stash (with untracked file)
      await repo.writeFile('README.md', '# Stash one\n');
      await repo.writeFile('temp-untracked.txt', 'untracked stash\n');
      const push1 = await runToolContract(gitStashTool, {
        path: repo.dir,
        mode: 'push',
        message: 'first stash',
        includeUntracked: true,
      });
      expect(push1.isError).not.toBe(true);
      expect(getStructured(push1)).toMatchObject({
        mode: 'push',
        stash: { selector: 'stash@{0}' },
        status: { isClean: true },
      });

      // Apply with bare integer "0" keeps the stash on stack
      const applyRes = await runToolContract(gitStashTool, {
        path: repo.dir,
        mode: 'apply',
        stash: '0',
      });
      expect(applyRes.isError).not.toBe(true);
      expect(getStructured(applyRes)).toMatchObject({
        mode: 'apply',
        stash: { selector: 'stash@{0}' },
      });
      expect(await fs.readFile(path.join(repo.dir, 'README.md'), 'utf8')).toBe('# Stash one\n');

      // Reset worktree and clean pop -> drops stash and creates recovery pin
      repo.git(['checkout', '--', 'README.md']);
      await fs.rm(path.join(repo.dir, 'temp-untracked.txt'), { force: true });
      const popRes = await runToolContract(gitStashTool, {
        path: repo.dir,
        mode: 'pop',
        stash: '0',
      });
      expect(popRes.isError).not.toBe(true);
      const popSc = getStructured(popRes);
      expect((popSc.dropped as unknown[] | undefined)?.length).toBe(1);
      expect((popSc.recovery as Array<{ kind: string }> | undefined)?.[0]?.kind).toBe('stash');

      // Push two stashes -> drop one, then clear the rest
      await repo.writeFile('README.md', '# Stash A\n');
      await runToolContract(gitStashTool, { path: repo.dir, mode: 'push', message: 'stash A' });
      await repo.writeFile('README.md', '# Stash B\n');
      await runToolContract(gitStashTool, { path: repo.dir, mode: 'push', message: 'stash B' });

      const dropRes = await runToolContract(gitStashTool, {
        path: repo.dir,
        mode: 'drop',
        stash: '0',
      });
      expect(dropRes.isError).not.toBe(true);
      const dropSc = getStructured(dropRes);
      expect((dropSc.dropped as unknown[] | undefined)?.length).toBe(1);
      expect(dropSc.recovery).toBeDefined();

      const clearRes = await runToolContract(gitStashTool, {
        path: repo.dir,
        mode: 'clear',
      });
      expect(clearRes.isError).not.toBe(true);
      const clearSc = getStructured(clearRes);
      expect((clearSc.dropped as unknown[] | undefined)?.length).toBe(1);
      expect(clearSc.recovery).toBeDefined();

      // Conflict result on pop with nextToolSuggestions
      await repo.commitFile('conflict.txt', 'original line\n', 'feat: add conflict.txt');
      await repo.writeFile('conflict.txt', 'stashed version\n');
      await runToolContract(gitStashTool, {
        path: repo.dir,
        mode: 'push',
        message: 'conflicting stash',
      });
      await repo.commitFile('conflict.txt', 'committed version\n', 'feat: conflicting commit');

      const conflictPop = await runToolContract(gitStashTool, {
        path: repo.dir,
        mode: 'pop',
      });
      expect(conflictPop.isError).not.toBe(true);
      const conflictSc = getStructured(conflictPop) as {
        conflicts?: Array<{ kind: string; path: string }>;
        nextToolSuggestions: Array<{ toolName: string }>;
        notice?: string;
      };
      expect(conflictSc.conflicts).toEqual([{ path: 'conflict.txt', kind: 'both-modified' }]);
      expect(conflictSc.nextToolSuggestions.map((s) => s.toolName)).toEqual([
        'git_diff',
        'git_add',
        'git_reset',
      ]);
      expect(conflictSc.notice).toBeTruthy();
      expect(getText(conflictPop.content)).toContain('conflict.txt');
      expect(getText(conflictPop.content)).toContain(`**Repository:** \`${repo.dir}\``);
    });

    it('applies a pinned stash by hash, rejects a non-stash commit, and declares an unmatched push pathspec', async () => {
      await repo.writeFile('README.md', '# Dropped work\n');
      await runToolContract(gitStashTool, {
        path: repo.dir,
        mode: 'push',
        message: '-dash message',
      });
      const drop = await runToolContract(gitStashTool, { path: repo.dir, mode: 'drop' });
      const pinned = (getStructured(drop).recovery as Array<{ hash: string }>)[0]?.hash ?? '';
      expect(repo.git(['log', '-1', '--format=%s', pinned]).trim()).toBe('On main: -dash message');

      const restored = await runToolContract(gitStashTool, {
        path: repo.dir,
        mode: 'apply',
        stash: pinned,
      });
      expect(restored.isError).not.toBe(true);
      expect(getStructured(restored)).toMatchObject({
        mode: 'apply',
        stash: { selector: pinned, hash: pinned },
      });
      expect(await fs.readFile(path.join(repo.dir, 'README.md'), 'utf8')).toBe('# Dropped work\n');

      const head = repo.git(['rev-parse', 'HEAD']).trim();
      const notStash = await runToolContract(gitStashTool, {
        path: repo.dir,
        mode: 'apply',
        stash: head,
      });
      expect(getErrorData(notStash).code).toBe(JsonRpcErrorCode.NotFound);
      expect(getErrorData(notStash).data).toMatchObject({ reason: 'stash_not_found', stash: head });

      const noMatch = await runToolContract(gitStashTool, {
        path: repo.dir,
        mode: 'push',
        paths: ['no-such-file.txt'],
      });
      expect(getErrorData(noMatch).code).toBe(JsonRpcErrorCode.NotFound);
      expect(getErrorData(noMatch).data?.reason).toBe('pathspec_no_match');
      expect(getErrorData(noMatch).data?.recovery).toEqual({
        hint: 'Check the paths against git_status; pass includeUntracked: true to stash untracked files.',
      });
    });

    it('declares no_commits for push on a branch with no commits yet, and stashes once a first commit exists', async () => {
      const unbornRepo = await createTempGitRepo({ initialCommit: false });
      extraCleanups.push(unbornRepo.cleanup);
      await unbornRepo.writeFile('staged.txt', 'staged\n');
      unbornRepo.git(['add', 'staged.txt']);
      await unbornRepo.writeFile('staged.txt', 'staged, then modified\n');
      await unbornRepo.writeFile('untracked.txt', 'untracked\n');

      for (const includeUntracked of [false, true]) {
        const push = await runToolContract(gitStashTool, {
          path: unbornRepo.dir,
          mode: 'push',
          includeUntracked,
        });
        expect(getErrorData(push)).toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          data: {
            reason: 'no_commits',
            recovery: {
              hint: "Make a first commit with git_commit (filesToStage limits it to chosen files), then call git_stash { mode: 'push' } again.",
            },
          },
        });
      }

      const commit = await runToolContract(gitCommitTool, {
        path: unbornRepo.dir,
        message: 'feat: first',
      });
      expect(commit.isError).not.toBe(true);
      const push = await runToolContract(gitStashTool, {
        path: unbornRepo.dir,
        mode: 'push',
        includeUntracked: true,
      });
      expect(push.isError).not.toBe(true);
      expect(getStructured(push)).toMatchObject({ status: { isClean: true } });
    });
  });

  // ==========================================================================
  // 6. git_clean
  // ==========================================================================
  describe('git_clean', () => {
    it('previews safely, requires confirmed: true for deletion, and deletes files, directories, and ignored files', async () => {
      await repo.commitFile('.gitignore', '*.tmp\n', 'chore: ignore tmp');
      await repo.writeFile('untracked.txt', 'remove me\n');
      await repo.writeFile('untracked-dir/nested.txt', 'remove dir\n');
      await repo.writeFile('ignored.tmp', 'remove ignored\n');

      // Default preview: true lists untracked.txt without removing it.
      const previewRes = await runToolContract(gitCleanTool, {
        path: repo.dir,
        directories: true,
        ignored: true,
      });
      expect(previewRes.isError).not.toBe(true);
      const previewSc = getStructured(previewRes);
      expect(previewSc).toMatchObject({ preview: true });
      expect(previewSc.files).toContain('untracked.txt');
      expect(previewSc.files).toContain('ignored.tmp');
      expect(previewSc.directories).toContain('untracked-dir');
      // Still on disk after preview.
      await expect(fs.stat(path.join(repo.dir, 'untracked.txt'))).resolves.toBeDefined();

      // preview: false without confirmed: true -> confirmation_required
      const unconfirmed = await runToolContract(gitCleanTool, {
        path: repo.dir,
        preview: false,
      });
      expect(unconfirmed.isError).toBe(true);
      expect(getErrorData(unconfirmed).data?.reason).toBe('confirmation_required');

      // preview: false + confirmed: true removes untracked.txt only (directories/ignored false)
      const cleanFilesInput = {
        path: repo.dir,
        preview: false,
        confirmed: true,
      };
      const cleanFiles = await runToolContract(gitCleanTool, cleanFilesInput);
      expect(cleanFiles.isError).not.toBe(true);
      expect(getStructured(cleanFiles)).toMatchObject({
        preview: false,
        files: ['untracked.txt'],
        directories: [],
      });
      await expect(fs.stat(path.join(repo.dir, 'untracked.txt'))).rejects.toThrow();
      await expect(fs.stat(path.join(repo.dir, 'untracked-dir'))).resolves.toBeDefined();
      await expect(fs.stat(path.join(repo.dir, 'ignored.tmp'))).resolves.toBeDefined();

      // directories: true + ignored: true removes both remaining items.
      const cleanAllInput = {
        path: repo.dir,
        preview: false,
        directories: true,
        ignored: true,
        confirmed: true,
      };
      const cleanAll = await runToolContract(gitCleanTool, cleanAllInput);
      expect(cleanAll.isError).not.toBe(true);
      const cleanAllSc = getStructured(cleanAll);
      expect(cleanAllSc.files).toContain('ignored.tmp');
      expect(cleanAllSc.directories).toContain('untracked-dir');
      await expect(fs.stat(path.join(repo.dir, 'untracked-dir'))).rejects.toThrow();
      await expect(fs.stat(path.join(repo.dir, 'ignored.tmp'))).rejects.toThrow();
      expect(getText(cleanAll.content)).toContain(`**Repository:** \`${repo.dir}\``);
    });
  });
});
