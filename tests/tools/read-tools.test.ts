/**
 * @fileoverview Real-git contract tests for all 10 read tools:
 * `git_set_working_dir`, `git_status`, `git_wrapup_instructions`, `git_diff`,
 * `git_log`, `git_show`, `git_blame`, `git_reflog`, `git_list_refs`, and
 * `git_changelog_analyze`. Validates both `structuredContent` and `content[]`
 * (including `Repository:` enrichment trailers) across happy, boundary,
 * zero-result, and error paths.
 * @module tests/tools/read-tools.test
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { initServerConfig, resetServerConfig } from '@/config/server-config.js';
import { gitBlameTool } from '@/mcp-server/tools/definitions/git-blame.tool.js';
import { gitBranchTool } from '@/mcp-server/tools/definitions/git-branch.tool.js';
import { gitChangelogAnalyzeTool } from '@/mcp-server/tools/definitions/git-changelog-analyze.tool.js';
import { gitDiffTool } from '@/mcp-server/tools/definitions/git-diff.tool.js';
import { gitListRefsTool } from '@/mcp-server/tools/definitions/git-list-refs.tool.js';
import { gitLogTool } from '@/mcp-server/tools/definitions/git-log.tool.js';
import { gitReflogTool } from '@/mcp-server/tools/definitions/git-reflog.tool.js';
import { gitSetWorkingDirTool } from '@/mcp-server/tools/definitions/git-set-working-dir.tool.js';
import { gitShowTool } from '@/mcp-server/tools/definitions/git-show.tool.js';
import { gitStatusTool } from '@/mcp-server/tools/definitions/git-status.tool.js';
import { createGitWrapupInstructionsTool } from '@/mcp-server/tools/definitions/git-wrapup-instructions.tool.js';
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

describe('Read tools (real git)', () => {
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
  // 1. git_set_working_dir
  // ==========================================================================
  describe('git_set_working_dir', () => {
    it('sets the session repository, returns orientation snapshot, and clears with path: null', async () => {
      repo.git(['tag', '-a', 'v0.1.0', '-m', 'First release']);

      const setRes = await runToolContract(gitSetWorkingDirTool, { path: repo.dir });
      expect(setRes.isError).not.toBe(true);

      const sc = getStructured(setRes) as {
        resolvedRepo?: { root: string; source: string };
        root: string | null;
        snapshot?: {
          branch: string | null;
          head: string | null;
          isClean: boolean;
          recentCommits: Array<{ hash: string; subject: string }>;
          recentTags: Array<{ name: string }>;
        };
      };

      expect(sc.root).toBe(repo.dir);
      expect(sc.resolvedRepo).toEqual({ root: repo.dir, source: 'argument' });
      expect(sc.snapshot?.branch).toBe('main');
      expect(sc.snapshot?.isClean).toBe(true);
      expect(sc.snapshot?.recentCommits[0]?.subject).toBe('chore: initial commit');
      expect(sc.snapshot?.recentTags.some((t) => t.name === 'v0.1.0')).toBe(true);

      const setText = getText(setRes.content);
      expect(setText).toContain(repo.dir);
      expect(setText).toContain('chore: initial commit');
      expect(setText).toContain('v0.1.0');
      expect(setText).toContain(`Repository: ${repo.dir} (argument)`);

      // Subsequent tool call can omit path and resolve from session.
      const statusRes = await runToolContract(gitStatusTool, {});
      expect(statusRes.isError).not.toBe(true);
      expect(getStructured(statusRes).resolvedRepo).toEqual({
        root: repo.dir,
        source: 'session',
      });
      expect(getText(statusRes.content)).toContain(`Repository: ${repo.dir} (session)`);

      // Clear session working directory.
      const clearRes = await runToolContract(gitSetWorkingDirTool, { path: null });
      expect(clearRes.isError).not.toBe(true);
      expect(clearRes.structuredContent).toMatchObject({
        root: null,
        previousRoot: repo.dir,
      });
      const clearText = getText(clearRes.content);
      expect(clearText).toContain('cleared');
      expect(clearText).toContain(repo.dir);
    });

    it('returns path_not_found for nonexistent paths and not_a_repository for non-git directories', async () => {
      const missingRes = await runToolContract(gitSetWorkingDirTool, {
        path: path.join(repo.dir, 'does-not-exist-subdir'),
      });
      expect(missingRes.isError).toBe(true);
      const missingErr = getErrorData(missingRes);
      expect(missingErr.code).toBe(JsonRpcErrorCode.NotFound);
      expect(missingErr.data?.reason).toBe('path_not_found');
      expect(getText(missingRes.content)).toContain('path_not_found');

      const nonRepo = await createTempDir('git-mcp-not-repo-');
      extraCleanups.push(nonRepo.cleanup);

      const nonRepoRes = await runToolContract(gitSetWorkingDirTool, { path: nonRepo.dir });
      expect(nonRepoRes.isError).toBe(true);
      const nonRepoErr = getErrorData(nonRepoRes);
      expect(nonRepoErr.code).toBe(JsonRpcErrorCode.NotFound);
      expect(nonRepoErr.data?.reason).toBe('not_a_repository');
      expect(getText(nonRepoRes.content)).toContain('not_a_repository');
    });
  });

  // ==========================================================================
  // 2. git_status
  // ==========================================================================
  describe('git_status', () => {
    it('reports clean status, staged rename with spaces, and includeUntracked: false', async () => {
      const cleanRes = await runToolContract(gitStatusTool, { path: repo.dir });
      expect(cleanRes.isError).not.toBe(true);
      expect(cleanRes.structuredContent).toMatchObject({
        branch: 'main',
        isClean: true,
        staged: [],
        unstaged: [],
        untracked: [],
        conflicts: [],
        stashCount: 0,
      });
      expect(getText(cleanRes.content)).toContain(`Repository: ${repo.dir}`);

      // Commit a file with spaces, then rename it and stage the rename + add an untracked file.
      await repo.commitFile('old name.txt', 'hello world\nwith spaces\n', 'feat: file with spaces');
      repo.git(['mv', 'old name.txt', 'new name.txt']);
      await repo.writeFile('scratch.txt', 'untracked content\n');

      const dirtyRes = await runToolContract(gitStatusTool, { path: repo.dir });
      expect(dirtyRes.isError).not.toBe(true);
      const dirtySc = getStructured(dirtyRes) as {
        isClean: boolean;
        staged: Array<{ change: string; from?: string; path: string }>;
        untracked: string[];
      };
      expect(dirtySc.isClean).toBe(false);
      expect(dirtySc.staged).toContainEqual({
        path: 'new name.txt',
        from: 'old name.txt',
        change: 'renamed',
      });
      expect(dirtySc.untracked).toContain('scratch.txt');

      const dirtyText = getText(dirtyRes.content);
      expect(dirtyText).toContain('new name.txt');
      expect(dirtyText).toContain('old name.txt');
      expect(dirtyText).toContain('scratch.txt');

      // Commit the rename so only the untracked file remains, then test includeUntracked: false.
      repo.git(['commit', '--no-gpg-sign', '-m', 'refactor: rename spaced file']);
      const noUntrackedRes = await runToolContract(gitStatusTool, {
        path: repo.dir,
        includeUntracked: false,
      });
      expect(noUntrackedRes.isError).not.toBe(true);
      expect(noUntrackedRes.structuredContent).toMatchObject({
        isClean: true,
        untracked: [],
      });
    });

    it('detects in-progress merge conflicts and emits nextToolSuggestions', async () => {
      await repo.commitFile('shared.txt', 'base\n', 'feat: add shared');
      repo.git(['checkout', '-b', 'branch-a']);
      await repo.commitFile('shared.txt', 'from branch-a\n', 'feat: edit on branch-a');
      repo.git(['checkout', 'main']);
      await repo.commitFile('shared.txt', 'from main\n', 'feat: edit on main');

      try {
        repo.git(['merge', 'branch-a']);
      } catch {
        // Expected merge conflict.
      }

      const res = await runToolContract(gitStatusTool, { path: repo.dir });
      expect(res.isError).not.toBe(true);

      const sc = getStructured(res) as {
        conflicts: Array<{ kind: string; path: string }>;
        nextToolSuggestions: Array<{ args: Record<string, unknown>; toolName: string }>;
        operation?: { kind: string };
      };
      expect(sc.operation?.kind).toBe('merge');
      expect(sc.conflicts).toEqual([{ path: 'shared.txt', kind: 'both-modified' }]);
      expect(sc.nextToolSuggestions.length).toBeGreaterThan(0);
      expect(sc.nextToolSuggestions.some((s) => s.toolName === 'git_merge')).toBe(true);

      const text = getText(res.content);
      expect(text).toContain('shared.txt');
      expect(text).toContain('kind=merge');
      expect(text).toContain('git_merge');
    });
  });

  // ==========================================================================
  // 3. git_wrapup_instructions
  // ==========================================================================
  describe('git_wrapup_instructions', () => {
    it('returns protocol with diagnostics, honors createTag: false, and succeeds without a repo', async () => {
      const wrapupTool = createGitWrapupInstructionsTool(false);
      await repo.writeFile('README.md', '# Modified\n');

      const withRepo = await runToolContract(wrapupTool, { path: repo.dir });
      expect(withRepo.isError).not.toBe(true);
      const sc = getStructured(withRepo) as {
        diagnostics?: {
          branch: string | null;
          headTagged: boolean;
          isClean: boolean;
          unstagedCount: number;
        };
        guidance: string;
        nextToolSuggestions: Array<{ toolName: string }>;
      };
      expect(sc.guidance).toContain('# Git Wrap-up');
      expect(sc.guidance).toContain('Annotated tag created');
      expect(sc.diagnostics).toMatchObject({
        branch: 'main',
        isClean: false,
        unstagedCount: 1,
        headTagged: false,
      });
      expect(sc.nextToolSuggestions.some((s) => s.toolName === 'git_diff')).toBe(true);
      expect(getText(withRepo.content)).toContain(`Repository: ${repo.dir}`);

      // createTag: false omits the tag criterion.
      const noTag = await runToolContract(wrapupTool, { path: repo.dir, createTag: false });
      expect(noTag.isError).not.toBe(true);
      expect((getStructured(noTag) as { guidance: string }).guidance).not.toContain(
        'Annotated tag created',
      );

      // Without a resolvable repo (bounded to an empty temp base dir), still succeeds with notice.
      const emptyBase = await createTempDir('git-mcp-wrapup-norepo-');
      extraCleanups.push(emptyBase.cleanup);
      vi.stubEnv('GIT_BASE_DIR', emptyBase.dir);
      resetServerConfig();

      const withoutRepo = await runToolContract(wrapupTool, {});
      expect(withoutRepo.isError).not.toBe(true);
      const noRepoSc = getStructured(withoutRepo) as {
        diagnostics?: unknown;
        guidance: string;
        notice?: string;
      };
      expect(noRepoSc.diagnostics).toBeUndefined();
      expect(noRepoSc.guidance).toContain('# Git Wrap-up');
      expect(noRepoSc.notice).toContain('No git repository resolved');
      expect(getText(withoutRepo.content)).toContain('No git repository resolved');
    });

    it('loads custom GIT_WRAPUP_INSTRUCTIONS_PATH and fails initServerConfig on unreadable path', async () => {
      const wrapupTool = createGitWrapupInstructionsTool(false);
      const customDir = await createTempDir('git-mcp-wrapup-custom-');
      extraCleanups.push(customDir.cleanup);

      const customFile = path.join(customDir.dir, 'custom-wrapup.md');
      await fs.writeFile(customFile, '# Custom Team Wrap-up\n- [ ] Run custom check\n', 'utf8');

      vi.stubEnv('GIT_WRAPUP_INSTRUCTIONS_PATH', customFile);
      resetServerConfig();

      const customRes = await runToolContract(wrapupTool, { path: repo.dir });
      expect(customRes.isError).not.toBe(true);
      expect((getStructured(customRes) as { guidance: string }).guidance).toContain(
        '# Custom Team Wrap-up',
      );
      expect(getText(customRes.content)).toContain('# Custom Team Wrap-up');

      // Unreadable / missing path fails initServerConfig with ConfigurationError.
      const missingFile = path.join(customDir.dir, 'nonexistent-wrapup.md');
      expect(() =>
        initServerConfig({
          GIT_WRAPUP_INSTRUCTIONS_PATH: missingFile,
        }),
      ).toThrow(McpError);

      try {
        initServerConfig({ GIT_WRAPUP_INSTRUCTIONS_PATH: missingFile });
      } catch (err) {
        expect(err).toMatchObject({
          code: JsonRpcErrorCode.ConfigurationError,
          data: { variable: 'GIT_WRAPUP_INSTRUCTIONS_PATH' },
        });
      }
    });
  });

  // ==========================================================================
  // 4. git_diff
  // ==========================================================================
  describe('git_diff', () => {
    it('covers the 5 comparison modes, includeUntracked, excludeGenerated, maxBytes truncation, head_requires_base, and zero-result notices', async () => {
      const baseSha = await repo.commitFile('app.ts', 'const a = 1;\n', 'feat: base app');

      // Branch divergence for base..head and mergeBase (base...head).
      repo.git(['checkout', '-b', 'feature']);
      await repo.commitFile('feature.ts', 'export const f = true;\n', 'feat: add feature');
      repo.git(['checkout', 'main']);
      await repo.commitFile('main-only.ts', 'export const m = 1;\n', 'feat: add main-only');

      // 1) base vs head (two-dot) includes both main-only.ts (deleted in feature) and feature.ts.
      const twoDot = await runToolContract(gitDiffTool, {
        path: repo.dir,
        base: 'main',
        head: 'feature',
      });
      expect(twoDot.isError).not.toBe(true);
      const twoDotSc = getStructured(twoDot);
      expect(twoDotSc.comparison).toBe('main..feature');
      const twoDotFiles = ((twoDotSc.files as Array<{ path: string }>) ?? []).map((f) => f.path);
      expect(twoDotFiles).toContain('feature.ts');
      expect(twoDotFiles).toContain('main-only.ts');

      // 2) mergeBase: true (three-dot main...feature) includes only feature.ts.
      const threeDot = await runToolContract(gitDiffTool, {
        path: repo.dir,
        base: 'main',
        head: 'feature',
        mergeBase: true,
      });
      expect(threeDot.isError).not.toBe(true);
      const threeDotSc = getStructured(threeDot);
      expect(threeDotSc.comparison).toBe('main...feature');
      const threeDotFiles = ((threeDotSc.files as Array<{ path: string }>) ?? []).map(
        (f) => f.path,
      );
      expect(threeDotFiles).toEqual(['feature.ts']);

      // 3) Staged vs HEAD and working tree vs index + zero-result notices.
      await repo.writeFile('app.ts', 'const a = 2;\n');
      repo.git(['add', 'app.ts']);
      await repo.writeFile('brand-new.txt', 'hello untracked line 1\nline 2\n');

      // Working tree vs index has 0 tracked diffs -> emits staged + untracked notices!
      const zeroWt = await runToolContract(gitDiffTool, { path: repo.dir });
      expect(zeroWt.isError).not.toBe(true);
      const zeroWtSc = getStructured(zeroWt);
      expect(zeroWtSc.files).toEqual([]);
      expect(zeroWtSc.notice).toContain('staged: true');
      expect(zeroWtSc.notice).toContain('includeUntracked: true');

      // Staged diff sees app.ts.
      const stagedDiff = await runToolContract(gitDiffTool, { path: repo.dir, staged: true });
      expect(stagedDiff.isError).not.toBe(true);
      const stagedSc = getStructured(stagedDiff);
      expect(stagedSc.comparison).toBe('index vs HEAD');
      expect(((stagedSc.files as Array<{ path: string }>) ?? [])[0]?.path).toBe('app.ts');
      expect(stagedSc.patch).toContain('+const a = 2;');

      // Working tree vs base sees app.ts and main-only.ts.
      const baseWt = await runToolContract(gitDiffTool, { path: repo.dir, base: baseSha });
      expect(baseWt.isError).not.toBe(true);
      expect(getStructured(baseWt).comparison).toBe(`working tree vs ${baseSha}`);

      // 4) includeUntracked: true shows non-empty untracked file via os.devNull without staging it.
      const withUntracked = await runToolContract(gitDiffTool, {
        path: repo.dir,
        includeUntracked: true,
      });
      expect(withUntracked.isError).not.toBe(true);
      const untrackedSc = getStructured(withUntracked);
      expect(
        ((untrackedSc.files as Array<{ change: string; path: string }>) ?? []).some(
          (f) => f.path === 'brand-new.txt' && f.change === 'added',
        ),
      ).toBe(true);
      expect(untrackedSc.patch).toContain('hello untracked line 1');

      // 5) excludeGenerated: true on package-lock.json lists it with excluded: true and omits patch.
      await repo.writeFile('package-lock.json', '{"name":"demo","lockfileVersion":3}\n');
      repo.git(['add', 'package-lock.json']);
      const lockDiff = await runToolContract(gitDiffTool, {
        path: repo.dir,
        staged: true,
        excludeGenerated: true,
      });
      expect(lockDiff.isError).not.toBe(true);
      const lockSc = getStructured(lockDiff);
      const lockEntry = ((lockSc.files as Array<{ excluded?: boolean; path: string }>) ?? []).find(
        (f) => f.path === 'package-lock.json',
      );
      expect(lockEntry?.excluded).toBe(true);
      expect(lockSc.patch).not.toContain('lockfileVersion');

      // 6) maxBytes truncation cuts at file boundary.
      const bigBodyA = `${'a'.repeat(80)}\n`.repeat(15);
      const bigBodyB = `${'b'.repeat(80)}\n`.repeat(15);
      await repo.writeFile('big-a.txt', bigBodyA);
      await repo.writeFile('big-b.txt', bigBodyB);
      repo.git(['add', 'big-a.txt', 'big-b.txt']);

      const truncRes = await runToolContract(gitDiffTool, {
        path: repo.dir,
        staged: true,
        maxBytes: 1024,
      });
      expect(truncRes.isError).not.toBe(true);
      const truncSc = getStructured(truncRes);
      expect(truncSc.truncated).toBe(true);
      const truncatedFiles = truncSc.truncatedFiles as string[] | undefined;
      expect(truncatedFiles && truncatedFiles.length > 0).toBe(true);
      expect(getText(truncRes.content)).toContain('Truncated files');
      expect(getText(truncRes.content)).toContain(`Repository: ${repo.dir}`);

      // 7) head without base fails with head_requires_base.
      const errRes = await runToolContract(gitDiffTool, { path: repo.dir, head: 'feature' });
      expect(errRes.isError).toBe(true);
      expect(getErrorData(errRes).data?.reason).toBe('head_requires_base');
      expect(getText(errRes.content)).toContain('head_requires_base');
    });
  });

  // ==========================================================================
  // 5. git_log
  // ==========================================================================
  describe('git_log', () => {
    it('supports filters, rename follow, detail levels, cursor pagination, and error paths', async () => {
      // Create commits with different authors, messages, content, rename, and a merge commit.
      await repo.writeFile('alpha.txt', 'needle_v1\n');
      repo.git(['add', 'alpha.txt']);
      repo.git([
        'commit',
        '--no-gpg-sign',
        '--author',
        'Alice <alice@example.com>',
        '-m',
        'feat: introduce alpha needle',
      ]);

      repo.git(['mv', 'alpha.txt', 'beta.txt']);
      repo.git(['commit', '--no-gpg-sign', '-m', 'refactor: rename alpha to beta']);

      await repo.commitFile('beta.txt', 'needle_v1\nregex_token_42\n', 'fix: add regex token');

      // Side branch + no-ff merge to test noMerges and firstParent.
      repo.git(['checkout', '-b', 'side']);
      await repo.commitFile('side.txt', 'side line\n', 'feat: side branch work');
      repo.git(['checkout', 'main']);
      repo.git(['merge', '--no-ff', '--no-gpg-sign', 'side', '-m', 'merge: bring in side']);

      // Author filter
      const authorRes = await runToolContract(gitLogTool, { path: repo.dir, author: 'Alice' });
      expect(authorRes.isError).not.toBe(true);
      const authorCommits = (getStructured(authorRes).commits as Array<{ subject: string }>) ?? [];
      expect(authorCommits.map((c) => c.subject)).toEqual(['feat: introduce alpha needle']);

      // Grep filter
      const grepRes = await runToolContract(gitLogTool, {
        path: repo.dir,
        grep: '^fix: add regex',
      });
      expect(grepRes.isError).not.toBe(true);
      const grepCommits = (getStructured(grepRes).commits as Array<{ subject: string }>) ?? [];
      expect(grepCommits.map((c) => c.subject)).toEqual(['fix: add regex token']);

      // Pickaxe literal (-S) and regex (-G)
      const pickaxeLit = await runToolContract(gitLogTool, {
        path: repo.dir,
        pickaxe: 'needle_v1',
      });
      expect(pickaxeLit.isError).not.toBe(true);
      expect(
        ((getStructured(pickaxeLit).commits as unknown[]) ?? []).length,
      ).toBeGreaterThanOrEqual(1);

      const pickaxeRx = await runToolContract(gitLogTool, {
        path: repo.dir,
        pickaxe: 'regex_token_[0-9]+',
        pickaxeRegex: true,
      });
      expect(pickaxeRx.isError).not.toBe(true);
      expect(
        ((getStructured(pickaxeRx).commits as Array<{ subject: string }>) ?? [])[0]?.subject,
      ).toBe('fix: add regex token');

      // Paths + follow across rename
      const followRes = await runToolContract(gitLogTool, {
        path: repo.dir,
        paths: ['beta.txt'],
        follow: true,
      });
      expect(followRes.isError).not.toBe(true);
      const followSubjects = (
        (getStructured(followRes).commits as Array<{ subject: string }>) ?? []
      ).map((c) => c.subject);
      expect(followSubjects).toContain('feat: introduce alpha needle');
      expect(followSubjects).toContain('refactor: rename alpha to beta');

      // noMerges excludes the merge commit; firstParent skips side branch commit.
      const noMergesRes = await runToolContract(gitLogTool, { path: repo.dir, noMerges: true });
      expect(noMergesRes.isError).not.toBe(true);
      expect(
        ((getStructured(noMergesRes).commits as Array<{ subject: string }>) ?? []).some(
          (c) => c.subject === 'merge: bring in side',
        ),
      ).toBe(false);

      const firstParentRes = await runToolContract(gitLogTool, {
        path: repo.dir,
        firstParent: true,
      });
      expect(firstParentRes.isError).not.toBe(true);
      expect(
        ((getStructured(firstParentRes).commits as Array<{ subject: string }>) ?? []).some(
          (c) => c.subject === 'feat: side branch work',
        ),
      ).toBe(false);

      // Detail modes: summary, stat, patch
      const statRes = await runToolContract(gitLogTool, {
        path: repo.dir,
        limit: 2,
        detail: 'stat',
        noMerges: true,
      });
      expect(statRes.isError).not.toBe(true);
      expect(
        ((getStructured(statRes).commits as Array<{ stat?: unknown[] }>) ?? [])[0]?.stat?.length,
      ).toBeGreaterThan(0);

      const patchRes = await runToolContract(gitLogTool, {
        path: repo.dir,
        limit: 1,
        detail: 'patch',
        noMerges: true,
      });
      expect(patchRes.isError).not.toBe(true);
      expect(
        ((getStructured(patchRes).commits as Array<{ patch?: string }>) ?? [])[0]?.patch,
      ).toContain('diff --git');

      // Cursor pagination across 2 pages
      const page1 = await runToolContract(gitLogTool, { path: repo.dir, limit: 2 });
      expect(page1.isError).not.toBe(true);
      const p1Sc = getStructured(page1);
      const p1Commits = (p1Sc.commits as Array<{ hash: string }>) ?? [];
      const nextCursor = p1Sc.nextCursor as string | undefined;
      expect(p1Commits).toHaveLength(2);
      expect(nextCursor).toBeTruthy();

      const page2 = await runToolContract(gitLogTool, {
        path: repo.dir,
        limit: 2,
        cursor: nextCursor,
      });
      expect(page2.isError).not.toBe(true);
      const p2Commits = (getStructured(page2).commits as Array<{ hash: string }>) ?? [];
      expect(p2Commits).toHaveLength(2);
      expect(p2Commits[0]?.hash).not.toBe(p1Commits[0]?.hash);
      expect(p2Commits[0]?.hash).not.toBe(p1Commits[1]?.hash);
      expect(getText(page1.content)).toContain(`Repository: ${repo.dir}`);

      // Error: follow_requires_single_path
      const badFollow = await runToolContract(gitLogTool, { path: repo.dir, follow: true });
      expect(badFollow.isError).toBe(true);
      expect(getErrorData(badFollow).data?.reason).toBe('follow_requires_single_path');

      // Error: invalid_cursor
      const badCursor = await runToolContract(gitLogTool, {
        path: repo.dir,
        cursor: 'not-a-valid-cursor!!!',
      });
      expect(badCursor.isError).toBe(true);
      expect(getErrorData(badCursor).data?.reason).toBe('invalid_cursor');

      // Zero-result notice
      const emptyRes = await runToolContract(gitLogTool, {
        path: repo.dir,
        author: 'nobody-matches-this-name',
      });
      expect(emptyRes.isError).not.toBe(true);
      const emptySc = getStructured(emptyRes);
      expect(emptySc.commits).toEqual([]);
      expect(emptySc.notice).toContain('No commits matched');
    });
  });

  // ==========================================================================
  // 6. git_show
  // ==========================================================================
  describe('git_show', () => {
    it('inspects commit (stat/patch/verifySignature), annotated tag, tree, blob, filePath, and error paths', async () => {
      await repo.commitFile('notes.md', 'hello notes\nline 2\n', 'feat: add notes');
      repo.git(['tag', '-a', 'v1.0.0', '-m', 'Release v1.0.0\n\nHighlights here.']);

      // Commit with stat + verifySignature
      const commitStat = await runToolContract(gitShowTool, {
        path: repo.dir,
        ref: 'HEAD',
        detail: 'stat',
        verifySignature: true,
      });
      expect(commitStat.isError).not.toBe(true);
      const commitStatSc = getStructured(commitStat);
      expect(commitStatSc).toMatchObject({
        type: 'commit',
        commit: { subject: 'feat: add notes' },
        signature: { status: 'unsigned' },
      });
      expect(commitStatSc.patch).toBeUndefined();
      expect(((commitStatSc.files as Array<{ path: string }>) ?? [])[0]?.path).toBe('notes.md');
      expect(getText(commitStat.content)).toContain('feat: add notes');
      expect(getText(commitStat.content)).toContain(`Repository: ${repo.dir}`);

      // Commit with patch
      const commitPatch = await runToolContract(gitShowTool, {
        path: repo.dir,
        ref: 'HEAD',
        detail: 'patch',
      });
      expect(commitPatch.isError).not.toBe(true);
      expect(getStructured(commitPatch).patch).toContain('+hello notes');

      // Annotated tag
      const tagRes = await runToolContract(gitShowTool, { path: repo.dir, ref: 'v1.0.0' });
      expect(tagRes.isError).not.toBe(true);
      expect(getStructured(tagRes)).toMatchObject({
        type: 'tag',
        tag: {
          name: 'v1.0.0',
          targetType: 'commit',
          subject: 'Release v1.0.0',
        },
      });
      expect(getText(tagRes.content)).toContain('Release v1.0.0');

      // Tree object
      const treeRes = await runToolContract(gitShowTool, { path: repo.dir, ref: 'HEAD^{tree}' });
      expect(treeRes.isError).not.toBe(true);
      const treeSc = getStructured(treeRes);
      expect(treeSc.type).toBe('tree');
      expect(
        ((treeSc.entries as Array<{ name: string }>) ?? []).some((e) => e.name === 'notes.md'),
      ).toBe(true);

      // Blob via ref:path
      const blobRes = await runToolContract(gitShowTool, { path: repo.dir, ref: 'HEAD:notes.md' });
      expect(blobRes.isError).not.toBe(true);
      expect(getStructured(blobRes)).toMatchObject({
        type: 'blob',
        binary: false,
        content: 'hello notes\nline 2\n',
      });

      // filePath at ref
      const fileAtRef = await runToolContract(gitShowTool, {
        path: repo.dir,
        ref: 'HEAD',
        filePath: 'notes.md',
      });
      expect(fileAtRef.isError).not.toBe(true);
      expect(getStructured(fileAtRef)).toMatchObject({
        type: 'blob',
        content: 'hello notes\nline 2\n',
      });

      // file_not_in_ref error
      const missingFile = await runToolContract(gitShowTool, {
        path: repo.dir,
        ref: 'HEAD',
        filePath: 'does-not-exist.md',
      });
      expect(missingFile.isError).toBe(true);
      expect(getErrorData(missingFile).data?.reason).toBe('file_not_in_ref');

      // ref_not_found error
      const missingRef = await runToolContract(gitShowTool, {
        path: repo.dir,
        ref: 'no-such-ref-xyz',
      });
      expect(missingRef.isError).toBe(true);
      expect(getErrorData(missingRef).data?.reason).toBe('ref_not_found');
    });
  });

  // ==========================================================================
  // 7. git_blame
  // ==========================================================================
  describe('git_blame', () => {
    it('attributes lines, respects startLine/endLine and limit truncation, and reports line_range_invalid + file_not_found', async () => {
      const content = Array.from({ length: 10 }, (_, idx) => `line ${idx + 1}`).join('\n');
      await repo.commitFile('multi.txt', `${content}\n`, 'feat: add 10-line file');

      // Range blame
      const rangeRes = await runToolContract(gitBlameTool, {
        path: repo.dir,
        filePath: 'multi.txt',
        startLine: 3,
        endLine: 5,
      });
      expect(rangeRes.isError).not.toBe(true);
      const rangeSc = getStructured(rangeRes);
      expect(rangeSc.range).toEqual({ start: 3, end: 5 });
      const lines = (rangeSc.lines as Array<{ content: string; line: number }>) ?? [];
      expect(lines.map((l) => l.line)).toEqual([3, 4, 5]);
      expect(lines[0]?.content).toBe('line 3');
      expect(getText(rangeRes.content)).toContain('lines 3–5');
      expect(getText(rangeRes.content)).toContain(`Repository: ${repo.dir}`);

      // Limit truncation when range is omitted
      const limitRes = await runToolContract(gitBlameTool, {
        path: repo.dir,
        filePath: 'multi.txt',
        limit: 4,
      });
      expect(limitRes.isError).not.toBe(true);
      expect(getStructured(limitRes)).toMatchObject({
        range: { start: 1, end: 4 },
        truncated: true,
        shown: 4,
        cap: 4,
      });

      // line_range_invalid includes data.lineCount
      const badRange = await runToolContract(gitBlameTool, {
        path: repo.dir,
        filePath: 'multi.txt',
        startLine: 1,
        endLine: 50,
      });
      expect(badRange.isError).toBe(true);
      expect(getErrorData(badRange).data?.reason).toBe('line_range_invalid');
      expect(getErrorData(badRange).data?.lineCount).toBe(10);

      // file_not_found
      const missingFile = await runToolContract(gitBlameTool, {
        path: repo.dir,
        filePath: 'no-such-file.txt',
      });
      expect(missingFile.isError).toBe(true);
      expect(getErrorData(missingFile).data?.reason).toBe('file_not_found');
    });
  });

  // ==========================================================================
  // 8. git_reflog
  // ==========================================================================
  describe('git_reflog', () => {
    it('lists reflog entries with cursor pagination and reports ref_not_found', async () => {
      await repo.commitFile('r1.txt', '1\n', 'feat: r1');
      await repo.commitFile('r2.txt', '2\n', 'feat: r2');
      await repo.commitFile('r3.txt', '3\n', 'feat: r3');

      const page1 = await runToolContract(gitReflogTool, { path: repo.dir, limit: 2 });
      expect(page1.isError).not.toBe(true);
      const p1Sc = getStructured(page1);
      const entries1 =
        (p1Sc.entries as Array<{ action: string; hash: string; selector: string }>) ?? [];
      expect(entries1).toHaveLength(2);
      expect(entries1[0]?.selector).toBe('HEAD@{0}');
      expect(p1Sc.nextCursor).toBeTruthy();
      expect(getText(page1.content)).toContain('HEAD@{0}');
      expect(getText(page1.content)).toContain(`Repository: ${repo.dir}`);

      const page2 = await runToolContract(gitReflogTool, {
        path: repo.dir,
        limit: 2,
        cursor: p1Sc.nextCursor as string,
      });
      expect(page2.isError).not.toBe(true);
      const entries2 = (getStructured(page2).entries as Array<{ selector: string }>) ?? [];
      expect(entries2.length).toBeGreaterThanOrEqual(1);
      expect(entries2[0]?.selector).not.toBe('HEAD@{0}');

      const missingRef = await runToolContract(gitReflogTool, {
        path: repo.dir,
        ref: 'nonexistent-branch-reflog',
      });
      expect(missingRef.isError).toBe(true);
      expect(getErrorData(missingRef).data?.reason).toBe('ref_not_found');
    });
  });

  // ==========================================================================
  // 9. git_list_refs
  // ==========================================================================
  describe('git_list_refs', () => {
    it('lists all 6 kinds (branches, tags, remotes, stashes, recovery, worktrees) and rejects invalid_combination', async () => {
      // Set up a bare remote + remote branch + local branches + tag + stash + recovery capture + linked worktree.
      const bareRemote = await createTempGitRepo({ bare: true });
      extraCleanups.push(bareRemote.cleanup);

      repo.git(['remote', 'add', 'origin', bareRemote.dir]);
      repo.git(['push', '-u', 'origin', 'main']);

      repo.git(['checkout', '-b', 'release/1.0']);
      const relSha = await repo.commitFile('rel.txt', 'release\n', 'feat: release 1.0');
      repo.git(['tag', '-a', 'v1.0.0', '-m', 'v1.0.0 tag']);
      repo.git(['checkout', 'main']);
      repo.git(['branch', 'merged-branch']);

      // Stash entry
      await repo.writeFile('README.md', '# Stashed change\n');
      repo.git(['stash', 'push', '-m', 'wip readme']);

      // Recovery capture via git_branch delete
      const delRes = await runToolContract(gitBranchTool, {
        path: repo.dir,
        mode: 'delete',
        name: 'merged-branch',
      });
      expect(delRes.isError).not.toBe(true);

      // Linked worktree
      const wtParent = await createTempDir('git-mcp-wt-');
      extraCleanups.push(wtParent.cleanup);
      const wtPath = path.join(wtParent.dir, 'linked-wt');
      repo.git(['worktree', 'add', '-b', 'wt-branch', wtPath]);

      // 1) branches: local, remote, all + filters
      const allBranches = await runToolContract(gitListRefsTool, {
        path: repo.dir,
        kind: 'branches',
        scope: 'all',
      });
      expect(allBranches.isError).not.toBe(true);
      const branchNames = (
        (getStructured(allBranches).branches as Array<{ name: string }>) ?? []
      ).map((b) => b.name);
      expect(branchNames).toContain('main');
      expect(branchNames).toContain('release/1.0');
      expect(branchNames).toContain('origin/main');
      expect(getText(allBranches.content)).toContain(`Repository: ${repo.dir}`);

      const remoteOnly = await runToolContract(gitListRefsTool, {
        path: repo.dir,
        kind: 'branches',
        scope: 'remote',
      });
      expect(remoteOnly.isError).not.toBe(true);
      expect(
        ((getStructured(remoteOnly).branches as Array<{ name: string }>) ?? []).every((b) =>
          b.name.startsWith('origin/'),
        ),
      ).toBe(true);

      const patternFiltered = await runToolContract(gitListRefsTool, {
        path: repo.dir,
        kind: 'branches',
        pattern: 'release/*',
        notMerged: 'main',
      });
      expect(patternFiltered.isError).not.toBe(true);
      expect(
        ((getStructured(patternFiltered).branches as Array<{ name: string }>) ?? []).map(
          (b) => b.name,
        ),
      ).toEqual(['release/1.0']);

      // 2) tags
      const tagsRes = await runToolContract(gitListRefsTool, {
        path: repo.dir,
        kind: 'tags',
        pointsAt: relSha,
      });
      expect(tagsRes.isError).not.toBe(true);
      expect(getStructured(tagsRes).tags).toMatchObject([
        { name: 'v1.0.0', annotated: true, target: relSha },
      ]);

      // 3) remotes
      const remotesRes = await runToolContract(gitListRefsTool, {
        path: repo.dir,
        kind: 'remotes',
      });
      expect(remotesRes.isError).not.toBe(true);
      expect(getStructured(remotesRes).remotes).toEqual([
        { name: 'origin', fetchUrl: bareRemote.dir, pushUrl: bareRemote.dir },
      ]);

      // 4) stashes
      const stashesRes = await runToolContract(gitListRefsTool, {
        path: repo.dir,
        kind: 'stashes',
      });
      expect(stashesRes.isError).not.toBe(true);
      expect(
        ((getStructured(stashesRes).stashes as Array<{ message: string }>) ?? [])[0]?.message,
      ).toContain('wip readme');

      // 5) recovery
      const recoveryRes = await runToolContract(gitListRefsTool, {
        path: repo.dir,
        kind: 'recovery',
        tool: 'git_branch',
      });
      expect(recoveryRes.isError).not.toBe(true);
      expect(
        ((getStructured(recoveryRes).recovery as Array<{ kind: string; tool: string }>) ?? [])[0],
      ).toMatchObject({
        tool: 'git_branch',
        kind: 'tip',
      });

      // 6) worktrees
      const worktreesRes = await runToolContract(gitListRefsTool, {
        path: repo.dir,
        kind: 'worktrees',
      });
      expect(worktreesRes.isError).not.toBe(true);
      const wtPaths = (
        (getStructured(worktreesRes).worktrees as Array<{ path: string }>) ?? []
      ).map((w) => w.path);
      expect(wtPaths).toContain(repo.dir);
      expect(wtPaths).toContain(wtPath);

      // Error: invalid_combination (branches-only scope passed with kind: 'remotes')
      const badCombo = await runToolContract(gitListRefsTool, {
        path: repo.dir,
        kind: 'remotes',
        scope: 'local',
      });
      expect(badCombo.isError).toBe(true);
      expect(getErrorData(badCombo).data?.reason).toBe('invalid_combination');
    });
  });

  // ==========================================================================
  // 10. git_changelog_analyze
  // ==========================================================================
  describe('git_changelog_analyze', () => {
    it('supports all 6 review types, sinceTag filtering, and emits nextToolSuggestions for gaps and breaking_changes', async () => {
      repo.git(['tag', '-a', 'v0.1.0', '-m', 'Initial tag']);
      await repo.commitFile('feat.ts', 'export const x = 1;\n', 'feat!: breaking api change');
      await repo.commitFile('sec.ts', 'export const s = 2;\n', 'fix(security): harden parser');

      const allTypes = [
        'security',
        'features',
        'storyline',
        'gaps',
        'breaking_changes',
        'quality',
      ] as const;

      const res = await runToolContract(gitChangelogAnalyzeTool, {
        path: repo.dir,
        reviewTypes: [...allTypes],
        sinceTag: 'v0.1.0',
      });
      expect(res.isError).not.toBe(true);

      const sc = getStructured(res) as {
        branch: string | null;
        commits: Array<{ subject: string }>;
        guidance: string;
        nextToolSuggestions: Array<{ args: Record<string, unknown>; toolName: string }>;
        tags: Array<{ name: string }>;
      };

      expect(sc.branch).toBe('main');
      expect(sc.commits.map((c) => c.subject)).toEqual([
        'fix(security): harden parser',
        'feat!: breaking api change',
      ]);
      expect(sc.tags.some((t) => t.name === 'v0.1.0')).toBe(true);
      // Verify guidance includes sections for all 6 review types.
      expect(sc.guidance.toLowerCase()).toContain('security');
      expect(sc.guidance.toLowerCase()).toContain('feature');
      expect(sc.guidance.toLowerCase()).toContain('storyline');
      expect(sc.guidance.toLowerCase()).toContain('gap');
      expect(sc.guidance.toLowerCase()).toContain('breaking');
      expect(sc.guidance.toLowerCase()).toContain('quality');

      // nextToolSuggestions populated for gaps & breaking_changes.
      expect(sc.nextToolSuggestions.length).toBeGreaterThan(0);
      expect(
        sc.nextToolSuggestions.some(
          (s) =>
            s.toolName === 'git_log' &&
            s.args.revision === 'v0.1.0..HEAD' &&
            s.args.detail === 'stat',
        ),
      ).toBe(true);

      const text = getText(res.content);
      expect(text).toContain('feat!: breaking api change');
      expect(text).toContain(`Repository: ${repo.dir}`);

      // Invalid sinceTag -> ref_not_found
      const badTag = await runToolContract(gitChangelogAnalyzeTool, {
        path: repo.dir,
        reviewTypes: ['gaps'],
        sinceTag: 'v999.0.0-nope',
      });
      expect(badTag.isError).toBe(true);
      expect(getErrorData(badTag).data?.reason).toBe('ref_not_found');
    });
  });
});
