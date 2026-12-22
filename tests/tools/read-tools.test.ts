/**
 * @fileoverview Real-git contract tests for all 10 read tools:
 * `git_set_working_dir`, `git_status`, `git_wrapup_instructions`, `git_diff`,
 * `git_log`, `git_show`, `git_blame`, `git_reflog`, `git_list_refs`, and
 * `git_changelog_analyze`. Validates both `structuredContent` and `content[]`
 * (including `Repository:` enrichment trailers) across happy, boundary,
 * zero-result, and error paths.
 * @module tests/tools/read-tools.test
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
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
import { getGitRunner, initGitRunner } from '@/services/git/git-runner.js';
import { encodeLogCursor, encodeOffsetCursor } from '@/services/git/parsers/log.js';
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
      expect(setText).toContain(`**Repository:** \`${repo.dir}\` (argument)`);

      // Subsequent tool call can omit path and resolve from session.
      const statusRes = await runToolContract(gitStatusTool, {});
      expect(statusRes.isError).not.toBe(true);
      expect(getStructured(statusRes).resolvedRepo).toEqual({
        root: repo.dir,
        source: 'session',
      });
      expect(getText(statusRes.content)).toContain(`**Repository:** \`${repo.dir}\` (session)`);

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

    it('sets the session repository and reports a failed snapshot part as a snapshot warning', async () => {
      await fs.writeFile(path.join(repo.dir, '.git', 'index'), 'garbage\n');

      const res = await runToolContract(gitSetWorkingDirTool, { path: repo.dir });
      expect(res.isError).not.toBe(true);
      const sc = getStructured(res) as {
        root: string | null;
        snapshot?: Record<string, unknown> & { recentCommits: Array<{ subject: string }> };
        snapshotWarnings?: string[];
      };
      expect(sc.root).toBe(repo.dir);
      expect(sc.snapshot?.recentCommits[0]?.subject).toBe('chore: initial commit');
      // A failed status read omits every status field rather than reporting a clean tree.
      expect(Object.keys(sc.snapshot ?? {}).toSorted()).toEqual([
        'recentCommits',
        'recentTags',
        'remotes',
      ]);
      expect(sc.snapshotWarnings).toHaveLength(1);
      expect(sc.snapshotWarnings?.[0]).toMatch(/^Status snapshot failed: /);
      const text = getText(res.content);
      expect(text).toContain('**Snapshot warning:** Status snapshot failed: ');
      expect(text).not.toContain('**Clean:**');
      expect(text).not.toContain('**Branch:**');
    });
  });

  // ==========================================================================
  // 2. git_status
  // ==========================================================================
  describe('git_status', () => {
    it.skipIf(process.getuid?.() === 0)(
      'says when a directory git could not read may hide changes',
      async () => {
        await repo.commitFile('sealed/tracked.txt', 'one\n', 'feat: tracked under sealed');
        await repo.writeFile('sealed/tracked.txt', 'two\n');
        const sealed = path.join(repo.dir, 'sealed');
        const unread =
          'git could not read everything under "sealed/" (Permission denied), so changes there may be missing or shown as deletions.';
        const status = async (input: { includeUntracked?: boolean } = {}) =>
          await runToolContract(gitStatusTool, { path: repo.dir, ...input });

        try {
          await fs.chmod(sealed, 0o000);
          for (const input of [{}, { includeUntracked: false }]) {
            const res = await status(input);
            expect(getStructured(res)).toMatchObject({ isClean: true, notice: unread });
            expect(getStructured(res)).not.toHaveProperty('unreadNotice');
            expect(getText(res.content)).toContain('could not read everything under');
          }
          const session = await runToolContract(gitSetWorkingDirTool, { path: repo.dir });
          expect(getStructured(session)).toMatchObject({ snapshotWarnings: [unread] });
        } finally {
          await fs.chmod(sealed, 0o755);
        }

        const readable = getStructured(await status());
        expect(readable).toMatchObject({ isClean: false });
        expect(readable).not.toHaveProperty('notice');
      },
    );

    it.skipIf(process.getuid?.() === 0)(
      'does not take a filter or a global attributes file for a directory git could not read',
      async () => {
        const home = await createTempDir();
        onTestFinished(home.cleanup);
        const attributesFile = path.join(home.dir, '.gitattributes');
        await fs.writeFile(attributesFile, '*.x text\n', { mode: 0o000 });
        repo.git(['config', 'core.attributesFile', attributesFile]);
        repo.git([
          'config',
          'filter.noisy.clean',
          "echo 'data/model.bin: Permission denied' >&2; cat",
        ]);
        await repo.writeFile('.gitattributes', '*.flt filter=noisy\n');
        await repo.commitFile('a.flt', '1\n', 'feat: filtered');
        await repo.writeFile('a.flt', '2\n');

        for (const definition of [gitStatusTool, gitDiffTool] as const) {
          const res = await runToolContract(definition, { path: repo.dir });
          expect(getText(res.content)).toContain('a.flt');
          expect(getText(res.content)).not.toContain('could not read');
        }
      },
    );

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
      expect(getText(cleanRes.content)).toContain(`**Repository:** \`${repo.dir}\``);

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
      expect(text).toContain('**Conflicts (1):**\n- `both-modified` `shared.txt`');
      expect(text).toContain('**In-progress operation:** `merge`');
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
      expect(getText(withRepo.content)).toContain(`**Repository:** \`${repo.dir}\``);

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

    it('names the path argument when it does not resolve, and declares outside_base_dir', async () => {
      const wrapupTool = createGitWrapupInstructionsTool(false);
      const notRepo = await createTempDir('git-mcp-wrapup-notrepo-');
      extraCleanups.push(notRepo.cleanup);

      const badPath = await runToolContract(wrapupTool, { path: notRepo.dir });
      expect(badPath.isError).not.toBe(true);
      const sc = getStructured(badPath) as { diagnostics?: unknown; notice?: string };
      expect(sc.diagnostics).toBeUndefined();
      expect(sc.notice).toBe(
        'The path argument did not resolve to a git repository; diagnostics omitted. Pass the path of an existing repository to include them.',
      );

      vi.stubEnv('GIT_BASE_DIR', notRepo.dir);
      resetServerConfig();
      const outside = await runToolContract(wrapupTool, { path: repo.dir });
      expect(outside.isError).toBe(true);
      expect(getErrorData(outside).code).toBe(JsonRpcErrorCode.Forbidden);
      expect(getErrorData(outside).data?.reason).toBe('outside_base_dir');
      expect(getErrorData(outside).data?.recovery).toEqual({
        hint: `Use a path inside GIT_BASE_DIR (${notRepo.dir}); call git_set_working_dir with a repository under it.`,
      });
    });

    it('returns diagnostics with headTagged: false in a repository with no commits', async () => {
      const wrapupTool = createGitWrapupInstructionsTool(false);
      const unborn = await createTempGitRepo({ initialCommit: false });
      extraCleanups.push(unborn.cleanup);

      const res = await runToolContract(wrapupTool, { path: unborn.dir });
      expect(res.isError).not.toBe(true);
      const sc = getStructured(res) as {
        diagnostics?: Record<string, unknown>;
        guidance: string;
        snapshotWarnings?: string[];
      };
      expect(sc.guidance).toContain('# Git Wrap-up');
      expect(sc.diagnostics).toMatchObject({
        branch: 'main',
        isClean: true,
        headTagged: false,
        recentCommits: [],
        recentTags: [],
      });
      expect(sc.snapshotWarnings).toBeUndefined();
      expect(getText(res.content)).toContain('**HEAD tagged:** false');
    });

    it('omits status diagnostics and their suggestions when the status read fails', async () => {
      const wrapupTool = createGitWrapupInstructionsTool(false);
      await fs.writeFile(path.join(repo.dir, '.git', 'index'), 'garbage\n');

      const res = await runToolContract(wrapupTool, { path: repo.dir });
      expect(res.isError).not.toBe(true);
      const sc = getStructured(res) as {
        diagnostics?: Record<string, unknown>;
        nextToolSuggestions: unknown[];
        snapshotWarnings?: string[];
      };
      expect(Object.keys(sc.diagnostics ?? {}).toSorted()).toEqual([
        'headTagged',
        'recentCommits',
        'recentTags',
      ]);
      expect(sc.nextToolSuggestions).toEqual([]);
      expect(sc.snapshotWarnings?.[0]).toMatch(/^Status snapshot failed: /);
      const text = getText(res.content);
      expect(text).toContain('**HEAD tagged:** false');
      expect(text).not.toContain('**Clean:**');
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

      // 4) includeUntracked: true shows non-empty untracked file without staging it.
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
      expect(getText(truncRes.content)).toContain(
        `**Truncated files (${truncatedFiles?.length}):**`,
      );
      expect(getText(truncRes.content)).toContain(`**Repository:** \`${repo.dir}\``);

      // 7) head without base fails with head_requires_base.
      const errRes = await runToolContract(gitDiffTool, { path: repo.dir, head: 'feature' });
      expect(errRes.isError).toBe(true);
      expect(getErrorData(errRes).data?.reason).toBe('head_requires_base');
      expect(getText(errRes.content)).toContain('head_requires_base');
    });

    it('names the untracked file cap, not maxBytes, when more than 200 untracked files are listed', async () => {
      for (let i = 0; i < 201; i += 1) {
        await repo.writeFile(`u-${String(i).padStart(3, '0')}.txt`, 'x\n');
      }

      const res = await runToolContract(gitDiffTool, {
        path: repo.dir,
        includeUntracked: true,
        detail: 'files',
      });
      expect(res.isError).not.toBe(true);
      const sc = getStructured(res);
      const notice =
        'Diffed the first 200 untracked files; truncatedFiles lists the remaining 1 without line counts or hunks. Call git_diff with paths to diff them.';
      expect(sc.truncatedFiles).toEqual(['u-200.txt']);
      expect(sc.truncated).toBeUndefined();
      expect(sc.notice).toBe(notice);
      expect(getText(res.content)).toContain(notice);
    });

    it('budgets an untracked symlink by its link text, not the size of the file it points to', async () => {
      await repo.commitFile(
        'big-target.txt',
        `${'t'.repeat(99)}\n`.repeat(50),
        'chore: add big target',
      );
      await fs.symlink('big-target.txt', path.join(repo.dir, 'link-to-big'));

      const res = await runToolContract(gitDiffTool, {
        path: repo.dir,
        includeUntracked: true,
        maxBytes: 1024,
      });
      expect(res.isError).not.toBe(true);
      const sc = getStructured(res);
      expect(sc.files).toEqual([
        { path: 'link-to-big', change: 'added', insertions: 1, deletions: 0, binary: false },
      ]);
      expect(sc.patch).toContain('+++ b/link-to-big\n@@ -0,0 +1 @@\n+big-target.txt\n');
      expect(sc.truncated).toBeUndefined();
    });

    it('points output_limit_exceeded at paths and detail: "files", which avoid the patch read', async () => {
      await repo.commitFile('huge.txt', `${'h'.repeat(1023)}\n`.repeat(1100), 'chore: add huge');
      vi.stubEnv('GIT_MAX_BUFFER_SIZE_MB', '1');
      resetServerConfig();

      const patchRes = await runToolContract(gitDiffTool, {
        path: repo.dir,
        base: 'HEAD~1',
        head: 'HEAD',
        maxBytes: 1024,
      });
      expect(patchRes.isError).toBe(true);
      expect(getErrorData(patchRes).data).toMatchObject({
        reason: 'output_limit_exceeded',
        maxBufferBytes: 1_048_576,
        recovery: {
          hint: 'Narrow the diff with paths, or use detail: "files" to list changed files without hunks.',
        },
      });
      // The message states the overflow; the advice is the declared recovery alone.
      expect(getErrorData(patchRes).message).toBe(
        'git diff output exceeded the 1 MB output buffer (1048576 bytes).',
      );
      expect(getText(patchRes.content)).not.toContain('maxBytes');

      const filesRes = await runToolContract(gitDiffTool, {
        path: repo.dir,
        base: 'HEAD~1',
        head: 'HEAD',
        detail: 'files',
      });
      expect(filesRes.isError).not.toBe(true);
      expect(getStructured(filesRes).totals).toEqual({ files: 1, insertions: 1100, deletions: 0 });
    });

    it('lists an unmerged path once, marked unmerged, in working-tree and staged diffs during a conflict', async () => {
      await repo.commitFile('f.txt', 'a\nb\n', 'feat: base');
      await repo.commitFile('other.txt', 'one\n', 'feat: other');
      repo.git(['checkout', '-b', 'side']);
      await repo.commitFile('f.txt', 'a\nside\n', 'feat: side');
      repo.git(['checkout', 'main']);
      await repo.commitFile('f.txt', 'a\nmain\n', 'feat: main');
      expect(() => repo.git(['merge', 'side'])).toThrow();
      await repo.writeFile('other.txt', 'two\n');

      // git prints `U f.txt` then `M f.txt` here; the M row compares the working tree with HEAD's side.
      const res = await runToolContract(gitDiffTool, { path: repo.dir });
      expect(res.isError).not.toBe(true);
      const sc = getStructured(res);
      expect(sc.files).toEqual([
        {
          path: 'f.txt',
          change: 'modified',
          insertions: 4,
          deletions: 0,
          binary: false,
          unmerged: true,
        },
        { path: 'other.txt', change: 'modified', insertions: 1, deletions: 1, binary: false },
      ]);
      expect(sc.totals).toEqual({ files: 2, insertions: 5, deletions: 1 });
      expect(sc.patch).toContain('diff --cc f.txt');
      expect(getText(res.content)).toContain(
        '- `modified` `f.txt`: +4/-0 (binary: false, unmerged: true)',
      );

      const staged = await runToolContract(gitDiffTool, { path: repo.dir, staged: true });
      expect(getStructured(staged).files).toEqual([
        {
          path: 'f.txt',
          change: 'modified',
          insertions: 0,
          deletions: 0,
          binary: false,
          unmerged: true,
        },
      ]);
    });

    it('diffs working tree and index against merge-base(base, HEAD) without head, and rejects unrelated histories or unborn HEAD with no_merge_base', async () => {
      const baseSha = await repo.commitFile('app.ts', 'const a = 1;\n', 'feat: base app');

      repo.git(['checkout', '-b', 'feature/alpha']);
      await repo.commitFile('feature.ts', 'export const f = true;\n', 'feat: alpha only');

      repo.git(['checkout', 'main']);
      await repo.commitFile('main-only.ts', 'export const m = 1;\n', 'feat: main only');
      await repo.writeFile('staged.ts', 'export const s = 1;\n');
      repo.git(['add', 'staged.ts']);
      await repo.writeFile('app.ts', 'const a = 2;\n');
      await repo.writeFile('untracked.txt', 'hello\n');

      // 1) base + mergeBase: true without head (working tree) omits feature.ts.
      const wtRes = await runToolContract(gitDiffTool, {
        path: repo.dir,
        base: 'feature/alpha',
        mergeBase: true,
        detail: 'files',
      });
      expect(wtRes.isError).not.toBe(true);
      const wtSc = getStructured(wtRes);
      expect(wtSc.comparison).toBe('working tree vs merge-base(feature/alpha, HEAD)');
      const wtPaths = ((wtSc.files as Array<{ path: string }>) ?? []).map((f) => f.path).toSorted();
      expect(wtPaths).toEqual(['app.ts', 'main-only.ts', 'staged.ts']);
      expect(wtPaths).not.toContain('feature.ts');

      // 2) Patch mode + includeUntracked: true still includes untracked files.
      const wtUntracked = await runToolContract(gitDiffTool, {
        path: repo.dir,
        base: 'feature/alpha',
        mergeBase: true,
        includeUntracked: true,
      });
      expect(wtUntracked.isError).not.toBe(true);
      const wtUntrackedSc = getStructured(wtUntracked);
      expect(wtUntrackedSc.comparison).toBe('working tree vs merge-base(feature/alpha, HEAD)');
      expect(((wtUntrackedSc.files as Array<{ path: string }>) ?? []).map((f) => f.path)).toContain(
        'untracked.txt',
      );
      expect(wtUntrackedSc.patch).toContain('+const a = 2;');
      expect(wtUntrackedSc.patch).not.toContain('feature.ts');

      // 3) base + mergeBase: true + staged: true diffs index against merge-base(base, HEAD).
      const stagedRes = await runToolContract(gitDiffTool, {
        path: repo.dir,
        base: 'feature/alpha',
        mergeBase: true,
        staged: true,
      });
      expect(stagedRes.isError).not.toBe(true);
      const stagedSc = getStructured(stagedRes);
      expect(stagedSc.comparison).toBe('index vs merge-base(feature/alpha, HEAD)');
      const stagedPaths = ((stagedSc.files as Array<{ path: string }>) ?? [])
        .map((f) => f.path)
        .toSorted();
      expect(stagedPaths).toEqual(['main-only.ts', 'staged.ts']);
      expect(stagedSc.patch).not.toContain('+const a = 2;');

      // 4) Ancestor base (no divergence) also succeeds with merge-base comparison label.
      const ancRes = await runToolContract(gitDiffTool, {
        path: repo.dir,
        base: baseSha,
        mergeBase: true,
        detail: 'files',
      });
      expect(ancRes.isError).not.toBe(true);
      expect(getStructured(ancRes).comparison).toBe(`working tree vs merge-base(${baseSha}, HEAD)`);

      // 5) Unrelated history (orphan branch): both without head and with head return no_merge_base.
      repo.git(['checkout', '--orphan', 'orphan']);
      repo.git(['rm', '-rf', '-q', '.']);
      await repo.commitFile('orphan.txt', 'orphan\n', 'feat: orphan root');

      const unrelatedNoHead = await runToolContract(gitDiffTool, {
        path: repo.dir,
        base: 'main',
        mergeBase: true,
      });
      expect(unrelatedNoHead.isError).toBe(true);
      expect(getErrorData(unrelatedNoHead)).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'no_merge_base' },
      });
      expect(getText(unrelatedNoHead.content)).toContain('no_merge_base');

      const unrelatedWithHead = await runToolContract(gitDiffTool, {
        path: repo.dir,
        base: 'main',
        head: 'orphan',
        mergeBase: true,
      });
      expect(unrelatedWithHead.isError).toBe(true);
      expect(getErrorData(unrelatedWithHead)).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'no_merge_base' },
      });
      expect(getText(unrelatedWithHead.content)).toContain('no_merge_base');

      // 6) Unborn HEAD with existing base returns no_merge_base.
      repo.git(['checkout', '--orphan', 'unborn']);
      repo.git(['rm', '-rf', '-q', '.']);
      const unbornHead = await runToolContract(gitDiffTool, {
        path: repo.dir,
        base: 'main',
        mergeBase: true,
      });
      expect(unbornHead.isError).toBe(true);
      expect(getErrorData(unbornHead)).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'no_merge_base' },
      });

      // 7) Preserves head_requires_base and bare_repository.
      const noBase = await runToolContract(gitDiffTool, { path: repo.dir, mergeBase: true });
      expect(getErrorData(noBase).data?.reason).toBe('head_requires_base');

      const bareDir = await createTempDir('git-mcp-bare-diff-');
      extraCleanups.push(bareDir.cleanup);
      repo.git(['clone', '--bare', '-q', repo.dir, bareDir.dir]);
      const bareRes = await runToolContract(gitDiffTool, {
        path: bareDir.dir,
        base: 'main',
        mergeBase: true,
      });
      expect(getErrorData(bareRes).data?.reason).toBe('bare_repository');
    });

    describe('a blob or tree where a comparison needs a commit', () => {
      /** Commits three versions of `a.txt` and returns specs naming a file and a directory listing. */
      async function commitVersions(): Promise<{ blob: string; tree: string }> {
        await repo.commitFile('a.txt', 'one\n', 'feat: one');
        await repo.commitFile('a.txt', 'one\ntwo\n', 'feat: two');
        await repo.commitFile('b.txt', 'b\n', 'feat: b');
        return {
          blob: repo.git(['rev-parse', 'HEAD~2:a.txt']).trim(),
          tree: repo.git(['rev-parse', 'HEAD~2^{tree}']).trim(),
        };
      }

      it('reports no_merge_base for a blob or tree on either side of mergeBase, naming what it is', async () => {
        const { blob, tree } = await commitVersions();
        const cases = [
          { input: { base: blob, head: 'HEAD' }, type: 'blob' },
          { input: { base: 'HEAD~1', head: blob }, type: 'blob' },
          { input: { base: tree, head: 'HEAD' }, type: 'tree' },
          { input: { base: 'HEAD~1', head: tree }, type: 'tree' },
          { input: { base: 'HEAD~2:a.txt', head: 'HEAD:a.txt' }, type: 'blob' },
          { input: { base: blob, head: 'HEAD', detail: 'files' as const }, type: 'blob' },
          { input: { base: blob }, type: 'blob' },
          { input: { base: tree }, type: 'tree' },
          { input: { base: 'HEAD:a.txt', staged: true }, type: 'blob' },
        ];

        for (const { input, type } of cases) {
          const res = await runToolContract(gitDiffTool, {
            path: repo.dir,
            mergeBase: true,
            ...input,
          });
          const label = JSON.stringify(input);
          expect(res.isError, label).toBe(true);
          const err = getErrorData(res);
          expect(err, label).toMatchObject({
            code: JsonRpcErrorCode.ValidationError,
            data: {
              reason: 'no_merge_base',
              base: input.base,
              recovery: { hint: expect.stringContaining('commit, branch, or tag') },
            },
          });
          expect(err.message, label).toContain(`is a ${type}, not a commit`);
          expect(err.message, label).not.toContain('HEAD has no commits yet');
          expect(getText(res.content), label).toContain('commit, branch, or tag');
        }
      });

      it('keeps ref_not_found for a ref that names nothing, with mergeBase or without', async () => {
        for (const mergeBase of [true, false]) {
          for (const input of [
            { base: 'gone', head: 'HEAD' },
            { base: 'HEAD', head: 'gone' },
          ]) {
            const res = await runToolContract(gitDiffTool, { path: repo.dir, mergeBase, ...input });
            expect(getErrorData(res).data).toMatchObject({ reason: 'ref_not_found', ref: 'gone' });
          }
        }
      });

      it('compares two trees, a tree and a commit, or two files directly', async () => {
        const { blob, tree } = await commitVersions();

        for (const input of [
          { base: tree, head: 'HEAD' },
          { base: 'HEAD~2', head: 'HEAD^{tree}' },
          { base: tree, head: 'HEAD^{tree}' },
        ]) {
          const res = await runToolContract(gitDiffTool, { path: repo.dir, ...input });
          expect(res.isError).not.toBe(true);
          expect((getStructured(res).files as Array<{ path: string }>).map((f) => f.path)).toEqual([
            'a.txt',
            'b.txt',
          ]);
        }

        for (const base of [blob, 'HEAD~2:a.txt']) {
          const res = await runToolContract(gitDiffTool, {
            path: repo.dir,
            base,
            head: 'HEAD:a.txt',
          });
          expect(res.isError).not.toBe(true);
          expect(getStructured(res).totals).toEqual({ files: 1, insertions: 1, deletions: 0 });
          expect(getStructured(res).patch).toContain('+two');
        }
      });

      it('reports a file compared with anything but one file as incomparable_refs', async () => {
        const { blob, tree } = await commitVersions();
        const cases = [
          { input: { base: blob, head: 'HEAD' }, ref: blob },
          { input: { base: 'HEAD', head: 'HEAD~2:a.txt' }, ref: 'HEAD~2:a.txt' },
          { input: { base: tree, head: blob }, ref: blob },
          { input: { base: blob }, ref: blob },
          { input: { base: blob, staged: true }, ref: blob },
          { input: { base: blob, paths: ['a.txt', 'b.txt'] }, ref: blob },
          { input: { base: blob, paths: ['.'] }, ref: blob },
          { input: { base: blob, head: 'HEAD:a.txt', paths: ['a.txt'] }, ref: blob },
          { input: { base: blob, head: 'HEAD', detail: 'files' as const }, ref: blob },
        ];

        for (const { input, ref } of cases) {
          const res = await runToolContract(gitDiffTool, { path: repo.dir, ...input });
          const label = JSON.stringify(input);
          expect(res.isError, label).toBe(true);
          expect(getErrorData(res), label).toMatchObject({
            code: JsonRpcErrorCode.ValidationError,
            data: {
              reason: 'incomparable_refs',
              ref,
              recovery: { hint: expect.stringContaining('only paths entry') },
            },
          });
          expect(getText(res.content), label).not.toContain('usage: git diff');
        }
      });

      it('compares a file with the working tree by the single paths entry its recovery names', async () => {
        const { blob } = await commitVersions();
        await repo.writeFile('a.txt', 'one\ntwo\nthree\n');

        const res = await runToolContract(gitDiffTool, {
          path: repo.dir,
          base: blob,
          paths: ['a.txt'],
        });

        expect(res.isError).not.toBe(true);
        expect(getStructured(res)).toMatchObject({
          files: [{ path: 'a.txt', insertions: 2 }],
          totals: { files: 1, insertions: 2, deletions: 0 },
        });
      });

      it('reports a paths entry missing from the working tree as file_not_found', async () => {
        await repo.commitFile('src/old.ts', 'export const a = 1;\n', 'feat: add old');
        repo.git(['mv', 'src/old.ts', 'src/new.ts']);
        repo.git(['commit', '-m', 'refactor: rename']);
        const base = 'HEAD~1:src/old.ts';
        const cases = [
          { paths: ['src/old.ts'] },
          { paths: ['gone-dir/'], detail: 'files' as const },
          // A parent that is a file: git's stat fails with "Not a directory".
          { paths: ['src/new.ts/old.ts'] },
          { paths: [':(top)src/old.ts'] },
        ];

        for (const input of cases) {
          const res = await runToolContract(gitDiffTool, { path: repo.dir, base, ...input });
          const label = JSON.stringify(input);
          expect(res.isError, label).toBe(true);
          expect(getErrorData(res), label).toMatchObject({
            code: JsonRpcErrorCode.NotFound,
            message: `File "${input.paths[0]}" is not present in the working tree, so "${base}" has nothing to compare with.`,
            data: {
              reason: 'file_not_found',
              filePath: input.paths[0],
              recovery: {
                hint: 'Check the path with git_status, or find where it moved with git_log { paths, follow: true }.',
              },
            },
          });
          expect(getText(res.content), label).toContain('git_log { paths, follow: true }');
        }

        const moved = await runToolContract(gitDiffTool, {
          path: repo.dir,
          base,
          paths: ['src/new.ts'],
        });
        expect(moved.isError).not.toBe(true);
      });

      it('keeps incomparable_refs for a missing path outside a one-file working-tree comparison', async () => {
        const { blob } = await commitVersions();
        await repo.commitFile('dir/x.txt', 'x\n', 'feat: dir');
        const cases = [
          { base: blob, paths: ['gone.txt'], staged: true },
          { base: blob, paths: ['gone.txt'], head: 'HEAD' },
          { base: blob, paths: ['gone.txt', 'also-gone.txt'] },
          { base: blob, paths: ['dir'] },
          { base: blob, paths: [':(top)dir'] },
          { base: blob, paths: [':!gone.txt'] },
          { base: blob, paths: [] },
        ];

        for (const input of cases) {
          const res = await runToolContract(gitDiffTool, { path: repo.dir, ...input });
          expect(getErrorData(res).data, JSON.stringify(input)).toMatchObject({
            reason: 'incomparable_refs',
            ref: blob,
          });
        }
      });

      it.skipIf(process.getuid?.() === 0)(
        "passes on git's reason when the one working-tree file cannot be read",
        async () => {
          const { blob } = await commitVersions();
          await fs.chmod(path.join(repo.dir, 'a.txt'), 0o000);

          const res = await runToolContract(gitDiffTool, {
            path: repo.dir,
            base: blob,
            paths: ['a.txt'],
          });

          expect(res.isError).toBe(true);
          expect(getErrorData(res).data?.reason).not.toBe('incomparable_refs');
          expect(getErrorData(res).message).toContain('Permission denied');
        },
      );
    });

    describe('no merge base in a shallow clone', () => {
      const shallowRecovery =
        'In a shallow clone the shared commits may be missing: call git_fetch { unshallow: true }, then git_diff again. Otherwise set mergeBase: false to compare the two sides directly, which also shows what changed on base.';

      /** Clones `feat` at depth 1 and fetches `main` at depth 1, leaving out the commit they share. */
      async function shallowClone(): Promise<string> {
        repo.git(['checkout', '-b', 'feat']);
        await repo.commitFile('feature.txt', 'f\n', 'feat: feature');
        repo.git(['checkout', 'main']);
        await repo.commitFile('main-only.txt', 'm\n', 'feat: main only');
        const clone = await createTempDir('git-mcp-shallow-');
        extraCleanups.push(clone.cleanup);
        const url = `file://${repo.dir}`;
        repo.git(['clone', '-q', '--depth', '1', '--branch', 'feat', url, clone.dir]);
        repo.git([
          '-C',
          clone.dir,
          'fetch',
          '-q',
          '--depth',
          '1',
          'origin',
          'main:refs/remotes/origin/main',
        ]);
        return clone.dir;
      }

      it('says none was found and leads the recovery with the missing history, with or without head', async () => {
        const clone = await shallowClone();
        const cases = [
          { input: { head: 'feat' }, other: '"feat"' },
          { input: {}, other: 'HEAD' },
          { input: { staged: true }, other: 'HEAD' },
        ];

        for (const { input, other } of cases) {
          const res = await runToolContract(gitDiffTool, {
            path: clone,
            base: 'origin/main',
            mergeBase: true,
            ...input,
          });
          expect(getErrorData(res), other).toMatchObject({
            code: JsonRpcErrorCode.ValidationError,
            message: `No merge base was found between "origin/main" and ${other}.`,
            data: { reason: 'no_merge_base', recovery: { hint: shallowRecovery } },
          });
          expect(getText(res.content), other).toContain('unshallow: true');
          expect(getText(res.content), other).not.toContain('unrelated');
        }

        // Following the recovery finds the shared commit.
        repo.git(['-C', clone, 'fetch', '-q', '--unshallow', 'origin']);
        const res = await runToolContract(gitDiffTool, {
          path: clone,
          base: 'origin/main',
          head: 'feat',
          mergeBase: true,
        });
        expect((getStructured(res).files as Array<{ path: string }>).map((f) => f.path)).toEqual([
          'feature.txt',
        ]);
      });

      it('names no disabled tool under GIT_READ_ONLY', async () => {
        const clone = await shallowClone();
        vi.stubEnv('GIT_READ_ONLY', 'true');
        vi.resetModules();
        try {
          const readOnlyTool = await import('@/mcp-server/tools/definitions/git-diff.tool.js');
          const runner = await import('@/services/git/git-runner.js');
          await runner.initGitRunner();

          const res = await runToolContract(readOnlyTool.gitDiffTool, {
            path: clone,
            base: 'origin/main',
            mergeBase: true,
          });

          expect(getErrorData(res).data).toMatchObject({
            reason: 'no_merge_base',
            recovery: {
              hint: 'In a shallow clone the shared commits may be missing: have the full history fetched outside this server, then call git_diff again. Otherwise set mergeBase: false to compare the two sides directly, which also shows what changed on base.',
            },
          });
          expect(getText(res.content)).not.toContain('git_fetch');
        } finally {
          vi.resetModules();
        }
      });

      it('keeps the first-commit recovery for an unborn HEAD', async () => {
        repo.git(['checkout', '--orphan', 'unborn']);

        const res = await runToolContract(gitDiffTool, {
          path: repo.dir,
          base: 'main',
          mergeBase: true,
        });

        expect(getErrorData(res)).toMatchObject({
          message: 'No merge base exists between "main" and HEAD (HEAD has no commits yet).',
          data: {
            reason: 'no_merge_base',
            recovery: {
              hint: 'Set mergeBase: false to compare directly without a merge base, or make an initial commit on HEAD first.',
            },
          },
        });
      });
    });

    it('reads untracked files where the platform null device is not a path git opens', async () => {
      const devNull = Object.getOwnPropertyDescriptor(os, 'devNull') as PropertyDescriptor;
      Object.defineProperty(os, 'devNull', { ...devNull, value: '\\\\.\\nul' });
      try {
        await repo.writeFile('new.txt', 'one\ntwo\n');

        const res = await runToolContract(gitDiffTool, { path: repo.dir, includeUntracked: true });

        expect(res.isError).not.toBe(true);
        expect(getStructured(res)).toMatchObject({
          files: [{ path: 'new.txt', change: 'added', insertions: 2 }],
          totals: { files: 1, insertions: 2, deletions: 0 },
          patch: expect.stringContaining('+two'),
        });
      } finally {
        Object.defineProperty(os, 'devNull', devNull);
      }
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
      expect(getText(page1.content)).toContain(`**Repository:** \`${repo.dir}\``);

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

    const subjects = (result: ContractResult): string[] =>
      ((getStructured(result).commits as Array<{ subject: string }>) ?? []).map((c) => c.subject);

    it('returns an empty history on an unborn HEAD whether revision is omitted or "HEAD"', async () => {
      const unborn = await createTempGitRepo({ initialCommit: false });
      extraCleanups.push(unborn.cleanup);

      for (const input of [{ path: unborn.dir }, { path: unborn.dir, revision: 'HEAD' }]) {
        const res = await runToolContract(gitLogTool, input);
        expect(res.isError).not.toBe(true);
        expect(getStructured(res)).toMatchObject({
          commits: [],
          notice: 'Repository has no commits yet.',
        });
      }

      const missing = await runToolContract(gitLogTool, { path: unborn.dir, revision: 'main~1' });
      expect(getErrorData(missing).data).toMatchObject({ reason: 'ref_not_found', ref: 'main~1' });
    });

    it('resolves two- and three-dot ranges, reports the missing side, and pages a range by cursor', async () => {
      repo.git(['checkout', '-b', 'side']);
      await repo.commitFile('s1.txt', '1\n', 'feat: side one');
      await repo.commitFile('s2.txt', '2\n', 'feat: side two');
      await repo.commitFile('s3.txt', '3\n', 'feat: side three');
      repo.git(['checkout', 'main']);
      await repo.commitFile('m1.txt', '1\n', 'feat: main one');

      const twoDot = await runToolContract(gitLogTool, { path: repo.dir, revision: 'main..side' });
      expect(subjects(twoDot)).toEqual(['feat: side three', 'feat: side two', 'feat: side one']);

      const threeDot = await runToolContract(gitLogTool, {
        path: repo.dir,
        revision: 'main...side',
      });
      expect(subjects(threeDot).toSorted()).toEqual([
        'feat: main one',
        'feat: side one',
        'feat: side three',
        'feat: side two',
      ]);

      // An omitted side means HEAD (main here).
      const openRight = await runToolContract(gitLogTool, { path: repo.dir, revision: 'side..' });
      expect(subjects(openRight)).toEqual(['feat: main one']);

      const page1 = await runToolContract(gitLogTool, {
        path: repo.dir,
        revision: 'main..side',
        limit: 2,
      });
      expect(subjects(page1)).toEqual(['feat: side three', 'feat: side two']);
      const page2 = await runToolContract(gitLogTool, {
        path: repo.dir,
        revision: 'main..side',
        limit: 2,
        cursor: getStructured(page1).nextCursor as string,
      });
      expect(subjects(page2)).toEqual(['feat: side one']);
      expect(getStructured(page2).nextCursor).toBeUndefined();

      const badLeft = await runToolContract(gitLogTool, { path: repo.dir, revision: 'gone..side' });
      expect(getErrorData(badLeft).data).toMatchObject({ reason: 'ref_not_found', ref: 'gone' });
      const badRight = await runToolContract(gitLogTool, {
        path: repo.dir,
        revision: 'main..gone',
      });
      expect(getErrorData(badRight).data).toMatchObject({ reason: 'ref_not_found', ref: 'gone' });
      const bothBad = await runToolContract(gitLogTool, {
        path: repo.dir,
        revision: 'left..right',
      });
      expect(getErrorData(bothBad).data).toMatchObject({ reason: 'ref_not_found', ref: 'left' });

      const staleCursor = Buffer.from(JSON.stringify({ tip: '0'.repeat(40), offset: 2 })).toString(
        'base64url',
      );
      const stale = await runToolContract(gitLogTool, { path: repo.dir, cursor: staleCursor });
      expect(getErrorData(stale).data?.reason).toBe('invalid_cursor');
    });

    it('reports a three-dot range with a blob or tree side as ref_not_found', async () => {
      const blob = repo.git(['rev-parse', 'HEAD:README.md']).trim();
      const tree = repo.git(['rev-parse', 'HEAD^{tree}']).trim();

      for (const revision of [`HEAD...${blob}`, `${tree}...HEAD`]) {
        const res = await runToolContract(gitLogTool, { path: repo.dir, revision });
        expect(res.isError).toBe(true);
        expect(getErrorData(res)).toMatchObject({
          code: JsonRpcErrorCode.NotFound,
          data: { reason: 'ref_not_found', recovery: { hint: expect.any(String) } },
        });
      }
    });

    it('suggests follow in the zero-result notice only when exactly one path is given', async () => {
      const single = await runToolContract(gitLogTool, { path: repo.dir, paths: ['gone.txt'] });
      expect(getStructured(single).notice).toBe(
        'No commits matched paths=[gone.txt]. Hints: if the file was renamed, set follow: true.',
      );

      const multi = await runToolContract(gitLogTool, {
        path: repo.dir,
        paths: ['gone-a.txt', 'gone-b.txt'],
      });
      expect(getStructured(multi).notice).toBe(
        'No commits matched paths=[gone-a.txt, gone-b.txt].',
      );
    });

    it('echoes the applied filters in structuredContent and an Applied filters trailer', async () => {
      const res = await runToolContract(gitLogTool, {
        path: repo.dir,
        paths: ['README.md'],
        author: 'Test',
        pickaxe: 'Test Repo',
        pickaxeRegex: true,
        noMerges: true,
      });
      expect(res.isError).not.toBe(true);
      expect(getStructured(res).appliedFilters).toEqual({
        revision: 'HEAD',
        detail: 'summary',
        limit: 20,
        paths: ['README.md'],
        author: 'Test',
        pickaxe: 'Test Repo',
        pickaxeRegex: true,
        noMerges: true,
      });
      expect(getText(res.content)).toContain(
        '**Applied filters:** revision: `HEAD`, detail: summary, limit: 20, paths: `README.md`, author: `Test`, pickaxe: `Test Repo` (regex), noMerges: true',
      );
    });

    type StatEntry = { path: string; from?: string; change: string };
    const statOf = (result: ContractResult, index: number): StatEntry[] =>
      ((getStructured(result).commits as Array<{ stat?: StatEntry[] }>)[index]?.stat ?? []).map(
        ({ path: p, from, change }) => ({
          path: p,
          ...(from !== undefined ? { from } : {}),
          change,
        }),
      );

    it('labels stat entries added, deleted, renamed, or modified, including a followed file', async () => {
      await repo.commitFile('old.txt', 'old\n', 'feat: add old');
      await repo.writeFile('README.md', '# Changed\n');
      await repo.writeFile('new.txt', 'new\n');
      repo.git(['rm', '-q', 'old.txt']);
      repo.git(['add', 'README.md', 'new.txt']);
      repo.git(['commit', '-m', 'chore: mixed changes']);
      repo.git(['mv', 'new.txt', 'moved.txt']);
      repo.git(['commit', '-m', 'refactor: move new']);

      const res = await runToolContract(gitLogTool, { path: repo.dir, detail: 'stat', limit: 2 });
      expect(statOf(res, 0)).toEqual([{ path: 'moved.txt', from: 'new.txt', change: 'renamed' }]);
      expect(statOf(res, 1)).toEqual([
        { path: 'README.md', change: 'modified' },
        { path: 'new.txt', change: 'added' },
        { path: 'old.txt', change: 'deleted' },
      ]);

      const followed = await runToolContract(gitLogTool, {
        path: repo.dir,
        paths: ['moved.txt'],
        follow: true,
        detail: 'stat',
      });
      expect(statOf(followed, 1)).toEqual([{ path: 'new.txt', change: 'added' }]);
    });

    it('holds both ends of a range still when its left side moves between pages', async () => {
      repo.git(['branch', 'base']);
      repo.git(['switch', '-c', 'side']);
      await repo.commitFile('s1.txt', '1\n', 'feat: side one');
      await repo.commitFile('s2.txt', '2\n', 'feat: side two');
      await repo.commitFile('s3.txt', '3\n', 'feat: side three');

      const page1 = await runToolContract(gitLogTool, {
        path: repo.dir,
        revision: 'base..side',
        limit: 2,
      });
      expect(subjects(page1)).toEqual(['feat: side three', 'feat: side two']);

      repo.git(['branch', '-f', 'base', 'side~1']);
      const page2 = await runToolContract(gitLogTool, {
        path: repo.dir,
        revision: 'base..side',
        limit: 2,
        cursor: getStructured(page1).nextCursor as string,
      });
      expect(subjects(page2)).toEqual(['feat: side one']);

      const staleBase = Buffer.from(
        JSON.stringify({
          tip: repo.git(['rev-parse', 'side']).trim(),
          offset: 2,
          base: { sha: '0'.repeat(40), op: '..' },
        }),
      ).toString('base64url');
      const stale = await runToolContract(gitLogTool, { path: repo.dir, cursor: staleBase });
      expect(getErrorData(stale).data?.reason).toBe('invalid_cursor');
    });

    it('reads an SSH signature git cannot check without allowedSignersFile as no-trust-config', async () => {
      const keyDir = await createTempDir('git-mcp-sshkey-');
      extraCleanups.push(keyDir.cleanup);
      const keyPath = path.join(keyDir.dir, 'id_ed25519');
      execFileSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-q', '-f', keyPath], {
        stdio: 'pipe',
      });
      repo.git(['config', 'gpg.format', 'ssh']);
      repo.git(['config', 'user.signingkey', keyPath]);
      await repo.writeFile('signed.txt', 'signed\n');
      repo.git(['add', 'signed.txt']);
      repo.git(['commit', '-S', '-m', 'feat: ssh signed']);
      await repo.commitFile('plain.txt', 'plain\n', 'feat: unsigned');

      const expected = {
        status: 'no-trust-config',
        format: 'ssh',
        detail:
          'error: gpg.ssh.allowedSignersFile needs to be configured and exist for ssh signature verification',
      };
      const log = await runToolContract(gitLogTool, { path: repo.dir, verifySignatures: true });
      const signatures = (getStructured(log).commits as Array<{ signature?: unknown }>).map(
        (c) => c.signature,
      );
      expect(signatures).toEqual([{ status: 'unsigned' }, expected, { status: 'unsigned' }]);

      const show = await runToolContract(gitShowTool, {
        path: repo.dir,
        ref: 'HEAD~1',
        detail: 'stat',
        verifySignature: true,
      });
      expect(getStructured(show).signature).toEqual(expected);
    });

    it('rejects an invalid regex as invalid_pattern and a path outside the repository as outside_repository', async () => {
      for (const input of [
        { grep: '(' },
        { author: '(' },
        { pickaxe: '(', pickaxeRegex: true },
        { pickaxe: '(?i)test', pickaxeRegex: true },
      ]) {
        const res = await runToolContract(gitLogTool, { path: repo.dir, ...input });
        expect(getErrorData(res), JSON.stringify(input)).toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          data: {
            reason: 'invalid_pattern',
            recovery: {
              hint: 'Fix the regular expression the error message quotes (backslash-escape metacharacters to match them literally), or set pickaxeRegex: false to search pickaxe as plain text.',
            },
          },
        });
      }

      const outside = await runToolContract(gitLogTool, {
        path: repo.dir,
        paths: ['../elsewhere'],
      });
      expect(getErrorData(outside)).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: {
          reason: 'outside_repository',
          recovery: {
            hint: 'Pass paths relative to the repository root that stay inside it, or set path to the repository holding those files.',
          },
        },
      });
    });

    it.each([
      { filter: { author: 'TEST' }, label: 'author=TEST' },
      { filter: { author: '(nobody|TEST) user' }, label: 'author=(nobody|TEST) user' },
      { filter: { grep: 'CHORE' }, label: 'grep=CHORE' },
      { filter: { pickaxe: 'test repo' }, label: 'pickaxe=test repo' },
      { filter: { pickaxe: '^# TEST', pickaxeRegex: true }, label: 'pickaxe=^# TEST' },
    ])(
      'matches $label in either case only with ignoreCase, and the empty notice suggests it',
      async ({ filter, label }) => {
        const [field = ''] = Object.keys(filter);
        const nameHint =
          field === 'author' ? 'author matches name or email substrings; check spelling; ' : '';
        for (const input of [filter, { ...filter, ignoreCase: false }]) {
          const miss = await runToolContract(gitLogTool, { path: repo.dir, ...input });
          expect(subjects(miss)).toEqual([]);
          const notice = `No commits matched ${label}. Hints: ${nameHint}${field} matched case-sensitively; set ignoreCase: true for either case.`;
          expect(getStructured(miss).notice).toBe(notice);
          expect(getStructured(miss).appliedFilters).not.toHaveProperty('ignoreCase');
        }

        const hit = await runToolContract(gitLogTool, {
          path: repo.dir,
          ...filter,
          ignoreCase: true,
        });
        expect(subjects(hit)).toEqual(['chore: initial commit']);
        expect(getStructured(hit)).toMatchObject({ appliedFilters: { ignoreCase: true } });
        expect(getText(hit.content)).toContain('ignoreCase: true');
      },
    );

    it('names every case-sensitive filter in the hint, and drops the hint where case cannot matter', async () => {
      const notice = async (input: Record<string, unknown>) =>
        getStructured(await runToolContract(gitLogTool, { path: repo.dir, ...input } as never))
          .notice;

      expect(await notice({ author: 'TEST', grep: 'CHORE', pickaxe: 'nope' })).toContain(
        'author, grep, and pickaxe matched case-sensitively; set ignoreCase: true for either case',
      );
      expect(await notice({ author: 'TEST', grep: 'CHORE' })).toContain(
        'author and grep matched case-sensitively',
      );
      expect(await notice({ grep: '#4242' })).toBe('No commits matched grep=#4242.');
      expect(await notice({ paths: ['gone-a.txt', 'gone-b.txt'], ignoreCase: true })).toBe(
        'No commits matched paths=[gone-a.txt, gone-b.txt].',
      );
      expect(await notice({ grep: 'nope', ignoreCase: true })).toBe(
        'No commits matched grep=nope, ignoreCase=true.',
      );

      // git runs under LC_ALL=C, so only ASCII letters fold.
      await repo.commitFile('cafe.txt', 'x\n', 'docs: CAFÉ hours');
      expect(await notice({ grep: 'café', ignoreCase: true })).toBe(
        'No commits matched grep=café, ignoreCase=true. Hints: ignoreCase folds ASCII letters only, so match any other letter in its exact case.',
      );
      const exact = await runToolContract(gitLogTool, {
        path: repo.dir,
        grep: 'cafÉ',
        ignoreCase: true,
      });
      expect(subjects(exact)).toEqual(['docs: CAFÉ hours']);
    });

    it('leaves revision and paths case-sensitive under ignoreCase, and takes it again on a later page', async () => {
      await repo.commitFile('Mixed.txt', 'x\n', 'FEAT: two');
      await repo.commitFile('Mixed.txt', 'y\n', 'feat: three');

      const paths = await runToolContract(gitLogTool, {
        path: repo.dir,
        paths: ['mixed.txt'],
        ignoreCase: true,
      });
      expect(subjects(paths)).toEqual([]);

      const page1 = await runToolContract(gitLogTool, {
        path: repo.dir,
        grep: '^feat',
        ignoreCase: true,
        limit: 1,
      });
      expect(subjects(page1)).toEqual(['feat: three']);
      const page2 = await runToolContract(gitLogTool, {
        path: repo.dir,
        grep: '^feat',
        ignoreCase: true,
        limit: 1,
        cursor: getStructured(page1).nextCursor as string,
      });
      expect(subjects(page2)).toEqual(['FEAT: two']);
    });

    it('matches author as an extended regex with or without grep, and pickaxe character classes', async () => {
      const alternation = await runToolContract(gitLogTool, {
        path: repo.dir,
        author: '(Test|Nobody) User',
      });
      expect(subjects(alternation)).toEqual(['chore: initial commit']);

      const classes = await runToolContract(gitLogTool, {
        path: repo.dir,
        pickaxe: '[Tt]est [Rr]epo',
        pickaxeRegex: true,
      });
      expect(subjects(classes)).toEqual(['chore: initial commit']);
    });

    it('resolves since and until via one parallel rev-parse into appliedFilters, content trailer, and empty notices without throwing on out-of-range epochs', async () => {
      // Pin the initial commit in the past so unparseable `since: "not-a-date"` (which git resolves to `now`) always returns 0 commits.
      repo.git(['commit', '--amend', '--no-edit', '--no-gpg-sign'], {
        GIT_AUTHOR_DATE: '2025-06-01T00:00:00Z',
        GIT_COMMITTER_DATE: '2025-06-01T00:00:00Z',
      });

      const execSpy = vi.spyOn(getGitRunner(), 'exec');
      try {
        // 0 rev-parse date-bound calls when neither since nor until is supplied.
        execSpy.mockClear();
        const plain = await runToolContract(gitLogTool, { path: repo.dir, limit: 5 });
        expect(plain.isError).not.toBe(true);
        const plainDateCalls = execSpy.mock.calls.filter(
          ([args]) =>
            args[0] === 'rev-parse' &&
            args.some((a) => a.startsWith('--since=') || a.startsWith('--until=')),
        );
        expect(plainDateCalls).toHaveLength(0);
        const plainAf = getStructured(plain).appliedFilters as Record<string, unknown>;
        expect(plainAf.sinceResolved).toBeUndefined();
        expect(plainAf.untilResolved).toBeUndefined();

        // 1 combined rev-parse call when both since and until are supplied.
        execSpy.mockClear();
        const bounded = await runToolContract(gitLogTool, {
          path: repo.dir,
          since: '2026-01-01T00:00:00Z',
          until: '2026-02-01T00:00:00Z',
        });
        expect(bounded.isError).not.toBe(true);
        const boundedDateCalls = execSpy.mock.calls.filter(
          ([args]) =>
            args[0] === 'rev-parse' &&
            args.some((a) => a.startsWith('--since=') || a.startsWith('--until=')),
        );
        expect(boundedDateCalls).toHaveLength(1);
        expect(getStructured(bounded).appliedFilters).toMatchObject({
          since: '2026-01-01T00:00:00Z',
          sinceResolved: '2026-01-01T00:00:00.000Z',
          until: '2026-02-01T00:00:00Z',
          untilResolved: '2026-02-01T00:00:00.000Z',
        });
        const boundedText = getText(bounded.content);
        expect(boundedText).toContain(
          'since: `2026-01-01T00:00:00Z` (resolved: `2026-01-01T00:00:00.000Z`)',
        );
        expect(boundedText).toContain(
          'until: `2026-02-01T00:00:00Z` (resolved: `2026-02-01T00:00:00.000Z`)',
        );
        expect(getStructured(bounded).notice).toContain(
          'since=2026-01-01T00:00:00Z (resolved to 2026-01-01T00:00:00.000Z)',
        );
        expect(getStructured(bounded).notice).toContain(
          'until=2026-02-01T00:00:00Z (resolved to 2026-02-01T00:00:00.000Z)',
        );
        // Non-empty result with since also populates sinceResolved without a notice.
        const matchingSince = await runToolContract(gitLogTool, {
          path: repo.dir,
          since: '2020-01-01T00:00:00Z',
        });
        expect(matchingSince.isError).not.toBe(true);
        const matchingSc = getStructured(matchingSince);
        expect((matchingSc.commits as unknown[]).length).toBeGreaterThanOrEqual(1);
        expect(matchingSc.notice).toBeUndefined();
        expect(matchingSc.appliedFilters).toMatchObject({
          since: '2020-01-01T00:00:00Z',
          sinceResolved: '2020-01-01T00:00:00.000Z',
        });
        expect(getText(matchingSince.content)).toContain(
          'since: `2020-01-01T00:00:00Z` (resolved: `2020-01-01T00:00:00.000Z`)',
        );
      } finally {
        execSpy.mockRestore();
      }

      // Unparseable date is accepted (not rejected) and surfaces what git resolved it to.
      const badSince = await runToolContract(gitLogTool, {
        path: repo.dir,
        since: 'not-a-date',
      });
      expect(badSince.isError).not.toBe(true);
      const badSinceSc = getStructured(badSince);
      const badSinceAf = badSinceSc.appliedFilters as Record<string, unknown>;
      expect(badSinceAf.since).toBe('not-a-date');
      expect(badSinceAf.sinceResolved).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.000Z$/);
      expect(badSinceSc.notice).toContain(
        `since=not-a-date (resolved to ${badSinceAf.sinceResolved})`,
      );
      expect(getText(badSince.content)).toContain(String(badSinceAf.sinceResolved));

      const badUntil = await runToolContract(gitLogTool, {
        path: repo.dir,
        until: '2026-13-45',
      });
      expect(badUntil.isError).not.toBe(true);
      const badUntilAf = getStructured(badUntil).appliedFilters as Record<string, unknown>;
      expect(badUntilAf.until).toBe('2026-13-45');
      expect(badUntilAf.untilResolved).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.000Z$/);
      expect(getText(badUntil.content)).toContain(String(badUntilAf.untilResolved));

      // Out-of-range uint64 epoch never throws RangeError; resolved field is omitted.
      const overflow = await runToolContract(gitLogTool, {
        path: repo.dir,
        since: '8640000000000',
      });
      expect(overflow.isError).not.toBe(true);
      const overflowAf = getStructured(overflow).appliedFilters as Record<string, unknown>;
      expect(overflowAf.since).toBe('8640000000000');
      expect(overflowAf.sinceResolved).toBeUndefined();
      expect(getText(overflow.content)).toContain('since: `8640000000000`');
      expect(getText(overflow.content)).not.toContain('since: `8640000000000` (resolved:');
    });

    it('emits an end-of-pagination notice on exhausted cursors and echoes effectiveRevision on cursor pages', async () => {
      await repo.commitFile('m2.txt', '2\n', 'feat: main two');
      const mainTip = repo.git(['rev-parse', 'main']).trim();
      repo.git(['checkout', '-b', 'feature/alpha']);
      await repo.commitFile('f1.txt', '1\n', 'feat: alpha one');
      const alphaTip = repo.git(['rev-parse', 'feature/alpha']).trim();
      repo.git(['checkout', 'main']);

      // Page 1 from main -> nextCursor pins mainTip.
      const page1 = await runToolContract(gitLogTool, {
        path: repo.dir,
        revision: 'main',
        limit: 1,
      });
      const nextCursor = getStructured(page1).nextCursor as string;
      expect(nextCursor).toBeTruthy();

      // Page 2 passes an ignored revision: feature/alpha -> echoes pinned mainTip instead.
      const page2 = await runToolContract(gitLogTool, {
        path: repo.dir,
        revision: 'feature/alpha',
        limit: 1,
        cursor: nextCursor,
      });
      expect(page2.isError).not.toBe(true);
      expect(subjects(page2)).toEqual(['chore: initial commit']);
      expect(getStructured(page2).appliedFilters).toMatchObject({ revision: mainTip });
      expect(getText(page2.content)).toContain(`revision: \`${mainTip}\``);
      expect(getText(page2.content)).not.toContain('feature/alpha');

      // Exhausted cursor (offset > 0) emits end-of-pagination notice in structuredContent & content[].
      const exhaustedCursor = encodeLogCursor({ tip: mainTip, offset: 5 });
      const exhausted = await runToolContract(gitLogTool, {
        path: repo.dir,
        cursor: exhaustedCursor,
      });
      expect(exhausted.isError).not.toBe(true);
      expect(getStructured(exhausted)).toMatchObject({
        commits: [],
        notice: 'No more commits after offset 5.',
        appliedFilters: { revision: mainTip },
      });
      expect(getText(exhausted.content)).toContain('No more commits after offset 5.');

      // Range cursor echoes base..tip and base...tip, and offset-0 empty notice echoes effectiveRevision.
      const rangeCursorZero = encodeLogCursor({
        tip: alphaTip,
        base: { sha: mainTip, op: '..' },
        offset: 0,
      });
      const rangeEmpty = await runToolContract(gitLogTool, {
        path: repo.dir,
        revision: 'feature/alpha',
        author: 'nobody-matches-this',
        cursor: rangeCursorZero,
      });
      expect(rangeEmpty.isError).not.toBe(true);
      const expectedRange = `${mainTip}..${alphaTip}`;
      expect(getStructured(rangeEmpty)).toMatchObject({
        commits: [],
        appliedFilters: { revision: expectedRange },
      });
      expect(getStructured(rangeEmpty).notice).toContain(`revision=${expectedRange}`);
      expect(getStructured(rangeEmpty).notice).not.toContain('feature/alpha');
      expect(getText(rangeEmpty.content)).toContain(`revision: \`${expectedRange}\``);

      const threeDotCursor = encodeLogCursor({
        tip: alphaTip,
        base: { sha: mainTip, op: '...' },
        offset: 0,
      });
      const threeDotPage = await runToolContract(gitLogTool, {
        path: repo.dir,
        cursor: threeDotCursor,
      });
      expect(threeDotPage.isError).not.toBe(true);
      expect(getStructured(threeDotPage).appliedFilters).toMatchObject({
        revision: `${mainTip}...${alphaTip}`,
      });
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
      expect(getText(commitStat.content)).toContain(`**Repository:** \`${repo.dir}\``);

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

    it('reports ref_not_found, not an internal error, for an object this repository does not hold', async () => {
      const missing = 'a'.repeat(40);
      repo.git(['update-index', '--add', '--cacheinfo', `160000,${missing},vendor/sub`]);
      repo.git(['commit', '-m', 'chore: add submodule gitlink']);

      const gitlink = await runToolContract(gitShowTool, {
        path: repo.dir,
        filePath: 'vendor/sub',
      });
      expect(gitlink.isError).toBe(true);
      expect(getErrorData(gitlink)).toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        message: `"HEAD:vendor/sub" resolves to object ${missing}, which is not in this repository: it may be a submodule commit or a commit not fetched yet.`,
        data: { reason: 'ref_not_found', ref: 'HEAD:vendor/sub' },
      });

      const unfetched = await runToolContract(gitShowTool, { path: repo.dir, ref: 'b'.repeat(40) });
      expect(getErrorData(unfetched)).toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'ref_not_found' },
      });
    });

    it('reads a merge commit against its first parent in both files and patch', async () => {
      repo.git(['switch', '-c', 'side']);
      await repo.commitFile('side.txt', 'side\n', 'feat: side');
      repo.git(['switch', 'main']);
      await repo.commitFile('main.txt', 'main\n', 'feat: main');
      repo.git(['merge', '--no-ff', '--no-edit', 'side']);

      const res = await runToolContract(gitShowTool, { path: repo.dir });
      const sc = getStructured(res);
      expect(sc.files).toEqual([
        { path: 'side.txt', change: 'added', insertions: 1, deletions: 0, binary: false },
      ]);
      expect(sc.patch).toContain('diff --git a/side.txt b/side.txt\nnew file mode 100644\n');
      expect(sc.patch).toContain('\n+side\n');
    });

    it('keeps files and patches intact when log.showSignature is set and commits are SSH-signed', async () => {
      const keyDir = await createTempDir('git-mcp-sshkey-');
      extraCleanups.push(keyDir.cleanup);
      const keyPath = path.join(keyDir.dir, 'id_ed25519');
      execFileSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-q', '-f', keyPath], {
        stdio: 'pipe',
      });
      repo.git(['config', 'gpg.format', 'ssh']);
      repo.git(['config', 'user.signingkey', keyPath]);
      repo.git(['config', 'log.showSignature', 'true']);
      for (const name of ['one', 'two']) {
        await repo.writeFile(`${name}.txt`, `${name}\n`);
        repo.git(['add', `${name}.txt`]);
        repo.git(['commit', '-S', '-m', `feat: ${name}`]);
      }

      const show = await runToolContract(gitShowTool, { path: repo.dir, detail: 'stat' });
      expect(getStructured(show)).toMatchObject({
        type: 'commit',
        commit: { subject: 'feat: two' },
      });
      expect(getStructured(show).files).toEqual([
        { path: 'two.txt', change: 'added', insertions: 1, deletions: 0, binary: false },
      ]);

      const log = await runToolContract(gitLogTool, { path: repo.dir, detail: 'patch', limit: 2 });
      const commits = getStructured(log).commits as Array<{ subject: string; patch?: string }>;
      expect(commits.map((c) => c.subject)).toEqual(['feat: two', 'feat: one']);
      expect(commits[0]?.patch?.endsWith('\n+two\n')).toBe(true);
      expect(commits[1]?.patch?.endsWith('\n+one\n')).toBe(true);
      expect(JSON.stringify(log.structuredContent)).not.toContain('No signature');

      const reflog = await runToolContract(gitReflogTool, { path: repo.dir, limit: 2 });
      const entries = getStructured(reflog).entries as Array<{ hash: string; selector: string }>;
      expect(entries.map((e) => e.selector)).toEqual(['HEAD@{0}', 'HEAD@{1}']);
      expect(entries[0]?.hash).toBe(repo.git(['rev-parse', 'HEAD']).trim());
      expect(JSON.stringify(reflog.structuredContent)).not.toContain('No signature');
    });

    it('stops offering a larger maxBytes at its ceiling, and shows the start of a blob larger than the output buffer', async () => {
      await repo.commitFile('large.txt', `${'l'.repeat(1023)}\n`.repeat(1100), 'chore: add large');

      const atCeiling = await runToolContract(gitShowTool, {
        path: repo.dir,
        filePath: 'large.txt',
        maxBytes: 1_048_576,
      });
      expect(atCeiling.isError).not.toBe(true);
      const atCeilingSc = getStructured(atCeiling);
      expect(atCeilingSc.range).toBeUndefined();
      expect(atCeilingSc).toMatchObject({
        type: 'blob',
        size: 1_126_400,
        truncated: true,
        shown: 1_048_576,
        cap: 1_048_576,
      });
      expect(atCeilingSc.notice).toContain('startLine: 1025');
      expect(atCeilingSc.notice).toContain('endLine');
      expect(atCeilingSc.notice).not.toContain('cannot return the rest');

      // 1,126,400 bytes is over the 1 MB buffer, which a read of the whole blob would exceed.
      vi.stubEnv('GIT_MAX_BUFFER_SIZE_MB', '1');
      resetServerConfig();
      const overBuffer = await runToolContract(gitShowTool, {
        path: repo.dir,
        filePath: 'large.txt',
        maxBytes: 1024,
      });
      expect(overBuffer.isError).not.toBe(true);
      const overBufferSc = getStructured(overBuffer);
      expect(overBufferSc.range).toBeUndefined();
      expect(overBufferSc).toMatchObject({
        type: 'blob',
        binary: false,
        size: 1_126_400,
        content: `${'l'.repeat(1023)}\n`,
        truncated: true,
        shown: 1024,
        cap: 1024,
      });
      expect(overBufferSc.notice).toContain('startLine: 2');
      expect(overBufferSc.notice).toContain('endLine');
    });

    it('stops reading a blob past maxBytes without splitting a multi-byte character', async () => {
      // 10,000 bytes of two-byte characters; byte 9001 falls inside the 4501st.
      await repo.commitFile('accents.txt', 'é'.repeat(5000), 'feat: accents');

      const res = await runToolContract(gitShowTool, {
        path: repo.dir,
        filePath: 'accents.txt',
        maxBytes: 9001,
      });
      expect(getStructured(res)).toMatchObject({
        size: 10_000,
        content: 'é'.repeat(4500),
        truncated: true,
        shown: 9000,
        cap: 9001,
      });
    });

    it('reads blobs by startLine/endLine across filePath, ref:path, and raw blob SHA, preserving CRLF/LF and UTF-8 across chunks', async () => {
      await repo.commitFile('lines.txt', 'line1\nline2\nline3\nline4\n', 'feat: lf file');
      await repo.commitFile('no-trail.txt', 'a\nb\nc', 'feat: no trailing newline');
      await repo.commitFile('crlf.txt', 'r1\r\nr2\r\nr3\r\n', 'feat: crlf file');
      // > 80 KB of 4-byte emoji + accented UTF-8 lines to cross multiple pipe chunks.
      const utf8Lines = Array.from(
        { length: 400 },
        (_, i) => `L${String(i + 1).padStart(3, '0')}:${'é😀'.repeat(30)}\n`,
      );
      await repo.commitFile('utf8-multi.txt', utf8Lines.join(''), 'feat: multi-chunk utf8');

      // Consecutive slices concatenate byte-for-byte; range appears in structuredContent & content[].
      const s1 = await runToolContract(gitShowTool, {
        path: repo.dir,
        filePath: 'lines.txt',
        startLine: 1,
        endLine: 2,
      });
      const s2 = await runToolContract(gitShowTool, {
        path: repo.dir,
        filePath: 'lines.txt',
        startLine: 3,
        endLine: 4,
      });
      expect(getStructured(s1)).toMatchObject({
        type: 'blob',
        binary: false,
        content: 'line1\nline2\n',
        range: { start: 1, end: 2 },
      });
      expect(getText(s1.content)).toContain('**Range:** lines 1–2');
      expect(getStructured(s2)).toMatchObject({
        content: 'line3\nline4\n',
        range: { start: 3, end: 4 },
      });
      expect(`${String(getStructured(s1).content)}${String(getStructured(s2).content)}`).toBe(
        'line1\nline2\nline3\nline4\n',
      );

      // endLine alone defaults startLine to 1; startLine alone reads to EOF; endLine past EOF clamps.
      const endOnly = await runToolContract(gitShowTool, {
        path: repo.dir,
        ref: 'HEAD:lines.txt',
        endLine: 2,
      });
      expect(getStructured(endOnly)).toMatchObject({
        content: 'line1\nline2\n',
        range: { start: 1, end: 2 },
      });

      const blobSha = repo.git(['rev-parse', 'HEAD:lines.txt']).trim();
      const clamped = await runToolContract(gitShowTool, {
        path: repo.dir,
        ref: blobSha,
        startLine: 3,
        endLine: 99,
      });
      expect(getStructured(clamped)).toMatchObject({
        content: 'line3\nline4\n',
        range: { start: 3, end: 4 },
      });

      // File without trailing newline.
      const noTrail = await runToolContract(gitShowTool, {
        path: repo.dir,
        filePath: 'no-trail.txt',
        startLine: 2,
      });
      expect(getStructured(noTrail)).toMatchObject({
        content: 'b\nc',
        range: { start: 2, end: 3 },
      });
      const pastNoTrail = await runToolContract(gitShowTool, {
        path: repo.dir,
        filePath: 'no-trail.txt',
        startLine: 4,
      });
      expect(getErrorData(pastNoTrail)).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'line_range_invalid', lineCount: 3 },
      });

      // CRLF preserved verbatim and concatenates byte-for-byte.
      const crlf1 = await runToolContract(gitShowTool, {
        path: repo.dir,
        filePath: 'crlf.txt',
        startLine: 1,
        endLine: 2,
      });
      const crlf2 = await runToolContract(gitShowTool, {
        path: repo.dir,
        filePath: 'crlf.txt',
        startLine: 3,
        endLine: 3,
      });
      expect(getStructured(crlf1).content).toBe('r1\r\nr2\r\n');
      expect(getStructured(crlf2).content).toBe('r3\r\n');

      // Multi-chunk UTF-8 slice mid-file decodes cleanly with zero replacement chars.
      const utf8Slice = await runToolContract(gitShowTool, {
        path: repo.dir,
        filePath: 'utf8-multi.txt',
        startLine: 200,
        endLine: 350,
      });
      expect(utf8Slice.isError).not.toBe(true);
      const utf8Content = String(getStructured(utf8Slice).content);
      expect(utf8Content).toBe(utf8Lines.slice(199, 350).join(''));
      expect(utf8Content).not.toContain('\uFFFD');
      expect(getStructured(utf8Slice).range).toEqual({ start: 200, end: 350 });
    });

    it('streams blobs past 1 MiB and GIT_MAX_BUFFER_SIZE_MB in consecutive slices and reports accurate ranged truncation notices', async () => {
      const lines = Array.from(
        { length: 1200 },
        (_, i) => `L${String(i + 1).padStart(4, '0')}-${'x'.repeat(1017)}\n`,
      );
      const fullContent = lines.join('');
      expect(Buffer.byteLength(fullContent, 'utf8')).toBe(1_228_800);
      await repo.commitFile('huge.txt', fullContent, 'chore: add 1.2 MiB file');

      vi.stubEnv('GIT_MAX_BUFFER_SIZE_MB', '1');
      resetServerConfig();

      const sliceA = await runToolContract(gitShowTool, {
        path: repo.dir,
        filePath: 'huge.txt',
        startLine: 1,
        endLine: 600,
        maxBytes: 1_048_576,
      });
      const sliceB = await runToolContract(gitShowTool, {
        path: repo.dir,
        filePath: 'huge.txt',
        startLine: 601,
        endLine: 1200,
        maxBytes: 1_048_576,
      });
      expect(sliceA.isError).not.toBe(true);
      expect(sliceB.isError).not.toBe(true);
      expect(getStructured(sliceA).truncated).toBeUndefined();
      expect(getStructured(sliceB).truncated).toBeUndefined();
      expect(getStructured(sliceA).range).toEqual({ start: 1, end: 600 });
      expect(getStructured(sliceB).range).toEqual({ start: 601, end: 1200 });
      expect(
        `${String(getStructured(sliceA).content)}${String(getStructured(sliceB).content)}`,
      ).toBe(fullContent);

      // Exact maxBytes fit for the requested slice is NOT marked truncated.
      const exactFit = await runToolContract(gitShowTool, {
        path: repo.dir,
        filePath: 'huge.txt',
        startLine: 1,
        endLine: 1,
        maxBytes: 1024,
      });
      expect(exactFit.isError).not.toBe(true);
      expect(getStructured(exactFit)).toMatchObject({
        range: { start: 1, end: 1 },
        content: lines[0],
      });
      expect(getStructured(exactFit).truncated).toBeUndefined();

      // Ranged truncation on exact line boundary updates range and points to nextStartLine.
      const rangedTrunc = await runToolContract(gitShowTool, {
        path: repo.dir,
        filePath: 'huge.txt',
        startLine: 500,
        endLine: 700,
        maxBytes: 2048,
      });
      expect(rangedTrunc.isError).not.toBe(true);
      expect(getStructured(rangedTrunc)).toMatchObject({
        range: { start: 500, end: 501 },
        truncated: true,
        shown: 2048,
        cap: 2048,
      });
      expect(getStructured(rangedTrunc).notice).toContain('startLine: 502');
      expect(getText(rangedTrunc.content)).toContain('**Range:** lines 500–501');

      // Mid-line truncation trims back to the last complete line boundary so range.end is truthful
      // and following startLine: 2 concatenates without duplicating partial line bytes.
      const midLineTrunc = await runToolContract(gitShowTool, {
        path: repo.dir,
        filePath: 'huge.txt',
        startLine: 1,
        maxBytes: 1500,
      });
      expect(midLineTrunc.isError).not.toBe(true);
      expect(getStructured(midLineTrunc)).toMatchObject({
        range: { start: 1, end: 1 },
        content: lines[0],
        truncated: true,
        shown: 1024,
        cap: 1500,
      });
      expect(getStructured(midLineTrunc).notice).toContain('startLine: 2');
      expect(getStructured(midLineTrunc).notice).toContain('line boundary');

      // Non-power-of-two >1 MiB blob: following the unranged ceiling notice's startLine verbatim
      // reconstructs the entire blob byte-for-byte with zero duplicated bytes.
      const oddLines = Array.from(
        { length: 17_000 },
        (_, i) => `L${String(i + 1).padStart(6, '0')}:${'a'.repeat(64)}\n`,
      );
      const oddFull = oddLines.join('');
      expect(Buffer.byteLength(oddFull, 'utf8')).toBe(1_241_000);
      await repo.commitFile('odd-big.txt', oddFull, 'chore: add non-power-of-two >1 MiB file');

      const oddFirst = await runToolContract(gitShowTool, {
        path: repo.dir,
        filePath: 'odd-big.txt',
        maxBytes: 1_048_576,
      });
      expect(oddFirst.isError).not.toBe(true);
      const oddFirstSc = getStructured(oddFirst);
      expect(oddFirstSc.range).toBeUndefined();
      expect(oddFirstSc.truncated).toBe(true);
      const nextMatch = /startLine:\s*(\d+)/.exec(String(oddFirstSc.notice));
      expect(nextMatch?.[1]).toBe('14365');
      expect(String(oddFirstSc.content).endsWith('\n')).toBe(true);

      const oddSecond = await runToolContract(gitShowTool, {
        path: repo.dir,
        filePath: 'odd-big.txt',
        startLine: Number(nextMatch?.[1]),
        maxBytes: 1_048_576,
      });
      expect(oddSecond.isError).not.toBe(true);
      const oddSecondSc = getStructured(oddSecond);
      expect(oddSecondSc.truncated).toBeUndefined();
      expect(oddSecondSc.range).toEqual({ start: 14_365, end: 17_000 });
      expect(`${String(oddFirstSc.content)}${String(oddSecondSc.content)}`).toBe(oddFull);
    });

    it('rejects line ranges on non-blobs, invalid ranges, and empty blobs, and preserves binary blob handling', async () => {
      await repo.commitFile('sub/file.txt', 'one\ntwo\nthree\n', 'feat: nested file');
      await repo.commitFile('empty.txt', '', 'feat: empty file');
      // Binary file with NUL after 10 ASCII lines (around byte 4000, inside 8 KB sniff window).
      const lateBin = Buffer.concat([
        Buffer.from('header-line\n'.repeat(350), 'utf8'),
        Buffer.from([0x00, 0x01, 0x02]),
        Buffer.from('tail\n', 'utf8'),
      ]);
      await fs.writeFile(path.join(repo.dir, 'late-bin.dat'), lateBin);
      repo.git(['add', 'late-bin.dat']);
      repo.git(['commit', '-m', 'feat: late binary']);
      repo.git(['tag', '-a', 'v-range-test', '-m', 'Annotated tag']);

      // Non-blob objects -> invalid_combination with data.fields.
      const onCommit = await runToolContract(gitShowTool, {
        path: repo.dir,
        ref: 'HEAD',
        startLine: 1,
      });
      expect(getErrorData(onCommit)).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'invalid_combination', fields: ['startLine'] },
      });

      const onTag = await runToolContract(gitShowTool, {
        path: repo.dir,
        ref: 'v-range-test',
        endLine: 2,
      });
      expect(getErrorData(onTag)).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'invalid_combination', fields: ['endLine'] },
      });

      const onTree = await runToolContract(gitShowTool, {
        path: repo.dir,
        ref: 'HEAD^{tree}',
        startLine: 1,
        endLine: 2,
      });
      expect(getErrorData(onTree)).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'invalid_combination', fields: ['startLine', 'endLine'] },
      });

      const onDir = await runToolContract(gitShowTool, {
        path: repo.dir,
        filePath: 'sub',
        startLine: 1,
      });
      expect(getErrorData(onDir)).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'invalid_combination', fields: ['startLine'] },
      });

      // startLine > endLine -> line_range_invalid.
      const inverted = await runToolContract(gitShowTool, {
        path: repo.dir,
        filePath: 'sub/file.txt',
        startLine: 3,
        endLine: 1,
      });
      expect(getErrorData(inverted)).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'line_range_invalid' },
      });

      // startLine past EOF -> line_range_invalid with data.lineCount.
      const pastEof = await runToolContract(gitShowTool, {
        path: repo.dir,
        filePath: 'sub/file.txt',
        startLine: 4,
      });
      expect(getErrorData(pastEof)).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'line_range_invalid', lineCount: 3 },
      });

      // Empty blob: unranged works without range; ranged fails with lineCount: 0.
      const emptyUnranged = await runToolContract(gitShowTool, {
        path: repo.dir,
        filePath: 'empty.txt',
      });
      expect(emptyUnranged.isError).not.toBe(true);
      expect(getStructured(emptyUnranged)).toMatchObject({
        type: 'blob',
        binary: false,
        size: 0,
        content: '',
      });
      expect(getStructured(emptyUnranged).range).toBeUndefined();

      const emptyRanged = await runToolContract(gitShowTool, {
        path: repo.dir,
        filePath: 'empty.txt',
        startLine: 1,
      });
      expect(getErrorData(emptyRanged)).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'line_range_invalid', lineCount: 0 },
      });

      // Binary blob with NUL at ~4200 bytes still detects binary even for startLine: 1, endLine: 2.
      const binRanged = await runToolContract(gitShowTool, {
        path: repo.dir,
        filePath: 'late-bin.dat',
        startLine: 1,
        endLine: 2,
      });
      expect(binRanged.isError).not.toBe(true);
      const binSc = getStructured(binRanged);
      expect(binSc).toMatchObject({
        type: 'blob',
        binary: true,
        size: lateBin.byteLength,
      });
      expect(binSc.content).toBeUndefined();
      expect(binSc.range).toBeUndefined();
      expect(binSc.notice).toContain('Binary blob content is omitted');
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
      expect(getText(rangeRes.content)).toContain(`**Repository:** \`${repo.dir}\``);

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
        startLine: 11,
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

    describe('line windows', () => {
      const blame = async (args: Record<string, unknown>) => {
        const res = await runToolContract(gitBlameTool, {
          path: repo.dir,
          filePath: 'big',
          ...args,
        });
        const sc = getStructured(res);
        return {
          res,
          sc,
          range: sc.range,
          count: (sc.lines as unknown[] | undefined)?.length,
          notice: sc.notice,
          text: getText(res.content),
        };
      };

      beforeEach(async () => {
        const content = Array.from({ length: 3000 }, (_, i) => `l${i + 1}\n`).join('');
        await repo.commitFile('big', content, 'feat: big');
      });

      it('caps a start-only call at limit and pages to the last line without repeating or skipping one', async () => {
        const first = await blame({ startLine: 10, limit: 20 });
        expect(first.sc).toMatchObject({
          range: { start: 10, end: 29 },
          truncated: true,
          shown: 20,
          cap: 20,
          notice: 'File has 3000 lines; showing 10–29. Pass startLine: 30 to continue.',
        });
        expect(first.count).toBe(20);
        expect(first.text).toContain('Pass startLine: 30 to continue.');

        expect((await blame({ startLine: 30, limit: 20 })).range).toEqual({ start: 30, end: 49 });

        // The default limit applies too.
        expect((await blame({ startLine: 2000 })).sc).toMatchObject({
          range: { start: 2000, end: 2499 },
          cap: 500,
          notice: 'File has 3000 lines; showing 2000–2499. Pass startLine: 2500 to continue.',
        });

        // A window that reaches the last line exactly, or runs past it, is not truncated.
        for (const args of [
          { startLine: 2981, limit: 20 },
          { startLine: 2990, limit: 20 },
          { startLine: 3000, limit: 1 },
        ]) {
          const last = await blame(args);
          expect(last.range).toEqual({ start: args.startLine, end: 3000 });
          expect(last.sc.truncated).toBeUndefined();
          expect(last.notice).toBeUndefined();
        }
      });

      it('caps an end-only call at limit and keeps every continuation inside both limit and endLine', async () => {
        const first = await blame({ endLine: 50, limit: 20 });
        expect(first.sc).toMatchObject({
          range: { start: 1, end: 20 },
          truncated: true,
          shown: 20,
          cap: 20,
          notice:
            'File has 3000 lines; showing 1–20 of the requested 1–50. Pass startLine: 21 and endLine: 40 to continue.',
        });
        expect((await blame({ startLine: 21, endLine: 40, limit: 20 })).count).toBe(20);

        // The last continuation stops at the requested endLine.
        expect((await blame({ endLine: 30, limit: 20 })).notice).toBe(
          'File has 3000 lines; showing 1–20 of the requested 1–30. Pass startLine: 21 and endLine: 30 to continue.',
        );

        const whole = await blame({ endLine: 20, limit: 20 });
        expect(whole.range).toEqual({ start: 1, end: 20 });
        expect(whole.sc.truncated).toBeUndefined();

        // endLine past the last line clamps before limit is applied.
        const clamped = await blame({ endLine: 9999, limit: 2999 });
        expect(clamped.sc).toMatchObject({ range: { start: 1, end: 2999 }, truncated: true });
        expect(clamped.notice).toBe(
          'File has 3000 lines; showing 1–2999 of the requested 1–3000. Pass startLine: 3000 and endLine: 3000 to continue.',
        );
        expect((await blame({ endLine: 9999, limit: 3000 })).sc.truncated).toBeUndefined();
      });

      it('returns a whole explicit range whatever limit is, clamping endLine to the last line', async () => {
        const whole = await blame({ startLine: 1, endLine: 3000, limit: 5 });
        expect(whole.range).toEqual({ start: 1, end: 3000 });
        expect(whole.count).toBe(3000);
        expect(whole.sc.truncated).toBeUndefined();

        const lastPage = await blame({ startLine: 2990, endLine: 3100 });
        expect(lastPage.range).toEqual({ start: 2990, end: 3000 });
        expect(lastPage.count).toBe(11);
        expect(lastPage.text).toContain('lines 2990–3000');

        const atRevision = await blame({ startLine: 2990, endLine: 3100, revision: 'HEAD' });
        expect(atRevision.range).toEqual({ start: 2990, end: 3000 });
      });

      it('rejects a startLine past the last line, an inverted range, and any range on an empty file', async () => {
        for (const args of [{ startLine: 3001 }, { startLine: 3001, endLine: 3100 }]) {
          expect(getErrorData((await blame(args)).res)).toMatchObject({
            message: 'Requested startLine (3001) is past the end of "big" (3000 lines).',
            data: { reason: 'line_range_invalid', lineCount: 3000 },
          });
        }
        expect(getErrorData((await blame({ startLine: 5, endLine: 4 })).res)).toMatchObject({
          data: { reason: 'line_range_invalid', lineCount: 3000 },
        });

        await repo.commitFile('empty', '', 'feat: empty');
        for (const args of [{ startLine: 1 }, { endLine: 5 }]) {
          const res = await blame({ filePath: 'empty', ...args });
          expect(getErrorData(res.res).data).toMatchObject({
            reason: 'line_range_invalid',
            lineCount: 0,
          });
        }
      });

      it('pages from line 1 when neither end is given', async () => {
        expect((await blame({ limit: 4 })).notice).toBe(
          'File has 3000 lines; showing 1–4. Pass startLine: 5 to continue.',
        );
      });
    });

    it('reports file_not_found for a directory path at a revision', async () => {
      await repo.commitFile('src/a.txt', 'a\n', 'feat: add src');

      const res = await runToolContract(gitBlameTool, {
        path: repo.dir,
        filePath: 'src',
        revision: 'HEAD',
      });
      expect(res.isError).toBe(true);
      expect(getErrorData(res)).toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'file_not_found', filePath: 'src', revision: 'HEAD' },
      });
    });

    it('reports a tree passed as revision as ref_not_found', async () => {
      const res = await runToolContract(gitBlameTool, {
        path: repo.dir,
        filePath: 'README.md',
        revision: 'HEAD^{tree}',
      });

      expect(res.isError).toBe(true);
      expect(getErrorData(res)).toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'ref_not_found', recovery: { hint: expect.any(String) } },
      });
      expect(getText(res.content)).toContain('needs a commit');
    });

    it('separates a file over the output buffer from blame output that overflows it', async () => {
      await repo.commitFile('huge.txt', `${'h'.repeat(1023)}\n`.repeat(1100), 'chore: add huge');
      // ~60 KB of short lines whose porcelain blame (a header line per line) passes 1 MB.
      await repo.commitFile('many.txt', 'x\n'.repeat(30_000), 'chore: add many lines');
      vi.stubEnv('GIT_MAX_BUFFER_SIZE_MB', '1');
      resetServerConfig();
      const hint =
        'A file larger than data.maxBufferBytes (data.sizeBytes is set, or data.subcommand is "cat-file") cannot be blamed at any line range until the operator raises GIT_MAX_BUFFER_SIZE_MB. When data.subcommand is "blame", only the blame output overflowed: pass a narrower startLine/endLine pair, or a smaller limit when either is omitted.';

      const workingTree = await runToolContract(gitBlameTool, {
        path: repo.dir,
        filePath: 'huge.txt',
        startLine: 1,
        endLine: 3,
      });
      expect(getErrorData(workingTree)).toMatchObject({
        message:
          'File "huge.txt" (1126400 bytes) exceeds the 1048576-byte output buffer limit, so it cannot be blamed at any line range.',
        data: { reason: 'output_limit_exceeded', sizeBytes: 1_126_400, recovery: { hint } },
      });

      const atRevision = await runToolContract(gitBlameTool, {
        path: repo.dir,
        filePath: 'huge.txt',
        startLine: 1,
        endLine: 3,
        revision: 'HEAD',
      });
      expect(getErrorData(atRevision)).toMatchObject({
        message: 'git cat-file output exceeded the 1 MB output buffer (1048576 bytes).',
        data: { reason: 'output_limit_exceeded', subcommand: 'cat-file', recovery: { hint } },
      });

      const wide = await runToolContract(gitBlameTool, {
        path: repo.dir,
        filePath: 'many.txt',
        startLine: 1,
        endLine: 30_000,
      });
      expect(getErrorData(wide)).toMatchObject({
        message: 'git blame output exceeded the 1 MB output buffer (1048576 bytes).',
        data: { reason: 'output_limit_exceeded', subcommand: 'blame', recovery: { hint } },
      });
      const narrow = await runToolContract(gitBlameTool, {
        path: repo.dir,
        filePath: 'many.txt',
        startLine: 1,
        endLine: 100,
      });
      expect(narrow.isError).not.toBe(true);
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
      expect(getText(page1.content)).toContain(`**Repository:** \`${repo.dir}\``);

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

    it('returns an empty page with a notice for a ref that has no reflog', async () => {
      repo.git(['tag', 'v-light']);
      const res = await runToolContract(gitReflogTool, { path: repo.dir, ref: 'v-light' });
      expect(res.isError).not.toBe(true);
      expect(getStructured(res)).toMatchObject({
        entries: [],
        notice: 'No reflog entries recorded for v-light.',
      });
      expect(getText(res.content)).toContain('No reflog entries returned.');
    });

    it('dates each entry by when the ref moved, not by the commit it moved to', async () => {
      await repo.writeFile('old.txt', 'old\n');
      repo.git(['add', 'old.txt']);
      repo.git(['commit', '--no-gpg-sign', '-m', 'feat: old'], {
        GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z',
      });
      await repo.commitFile('new.txt', 'new\n', 'feat: new');
      repo.git(['reset', '--hard', 'HEAD~1'], { GIT_COMMITTER_DATE: '2024-06-01T12:00:00Z' });

      const page1 = await runToolContract(gitReflogTool, { path: repo.dir, limit: 1 });
      expect(getStructured(page1).entries).toMatchObject([
        { selector: 'HEAD@{0}', action: 'reset', date: '2024-06-01T12:00:00Z' },
      ]);

      const page2 = await runToolContract(gitReflogTool, {
        path: repo.dir,
        limit: 1,
        cursor: getStructured(page1).nextCursor as string,
      });
      expect(getStructured(page2).entries).toMatchObject([
        { selector: 'HEAD@{1}', action: 'commit', message: 'feat: new' },
      ]);
    });

    it('emits an end-of-pagination notice when a reflog cursor offset is past the end', async () => {
      const exhausted = encodeOffsetCursor(100);

      const headRes = await runToolContract(gitReflogTool, {
        path: repo.dir,
        cursor: exhausted,
      });
      expect(headRes.isError).not.toBe(true);
      expect(getStructured(headRes)).toMatchObject({
        entries: [],
        notice: 'No more reflog entries for HEAD after offset 100.',
      });
      expect(getText(headRes.content)).toContain(
        'No more reflog entries for HEAD after offset 100.',
      );

      const mainRes = await runToolContract(gitReflogTool, {
        path: repo.dir,
        ref: 'main',
        cursor: exhausted,
      });
      expect(mainRes.isError).not.toBe(true);
      expect(getStructured(mainRes)).toMatchObject({
        entries: [],
        notice: 'No more reflog entries for main after offset 100.',
      });
      expect(getText(mainRes.content)).toContain(
        'No more reflog entries for main after offset 100.',
      );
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
      expect(getText(allBranches.content)).toContain(`**Repository:** \`${repo.dir}\``);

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

    it('pages a listing by cursor with truncation disclosure and rejects a malformed cursor', async () => {
      repo.git(['branch', 'b-one']);
      repo.git(['branch', 'b-two']);

      const page1 = await runToolContract(gitListRefsTool, { path: repo.dir, limit: 2 });
      const sc1 = getStructured(page1);
      expect((sc1.branches as Array<{ name: string }>).map((b) => b.name)).toEqual([
        'b-one',
        'b-two',
      ]);
      expect(sc1).toMatchObject({ totalCount: 3, truncated: true, shown: 2, cap: 2 });
      expect(sc1.notice).toBe(
        'Showing 2 of 3 branches, by name; pass nextCursor to read the next page.',
      );

      const page2 = await runToolContract(gitListRefsTool, {
        path: repo.dir,
        limit: 2,
        cursor: sc1.nextCursor as string,
      });
      const sc2 = getStructured(page2);
      expect((sc2.branches as Array<{ name: string }>).map((b) => b.name)).toEqual(['main']);
      expect(sc2.totalCount).toBe(3);
      expect(sc2.truncated).toBeUndefined();
      expect(sc2.nextCursor).toBeUndefined();

      const bad = await runToolContract(gitListRefsTool, {
        path: repo.dir,
        cursor: 'not-a-cursor',
      });
      expect(getErrorData(bad).data?.reason).toBe('invalid_cursor');
    });

    describe('sort', () => {
      type Named = Array<{ name: string }>;
      const list = async (input: Record<string, unknown> = {}) => {
        const res = await runToolContract(gitListRefsTool, { path: repo.dir, ...input } as never);
        return { res, sc: getStructured(res) };
      };
      const branchNames = (sc: Record<string, unknown>) =>
        (sc.branches as Named).map((b) => b.name);

      /** Creates `name` as a branch whose tip is committed on 2030-01-<day>. */
      const branchOnDay = (name: string, day: string): void => {
        const date = `2030-01-${day}T00:00:00Z`;
        const sha = repo
          .git(['commit-tree', '-m', name, 'HEAD^{tree}'], {
            GIT_AUTHOR_DATE: date,
            GIT_COMMITTER_DATE: date,
          })
          .trim();
        repo.git(['update-ref', name.startsWith('refs/') ? name : `refs/heads/${name}`, sha]);
      };

      beforeEach(() => {
        // Among these, a is newest, b is oldest, and c and d share a second.
        branchOnDay('a', '09');
        branchOnDay('b', '01');
        branchOnDay('d', '05');
        branchOnDay('c', '05');
      });

      it('lists branches by most recent commit across every page, with the order held by the cursor', async () => {
        // `main` was committed by the fixture at the current time, before 2030.
        const pages: string[][] = [];
        let cursor: string | undefined;
        for (let i = 0; i < 5; i += 1) {
          const { sc } = await list(
            cursor === undefined ? { sort: 'date', limit: 2 } : { limit: 2, cursor },
          );
          pages.push(branchNames(sc));
          if (i < 2) {
            expect(sc.notice).toBe(
              'Showing 2 of 5 branches, most recent first; pass nextCursor to read the next page.',
            );
          }
          cursor = sc.nextCursor as string | undefined;
          if (cursor === undefined) break;
        }
        expect(pages).toEqual([['a', 'c'], ['d', 'b'], ['main']]);
      });

      it('orders by name when sort is omitted or "name", and keeps a cursor issued without an order', async () => {
        for (const input of [{}, { sort: 'name' }]) {
          expect(branchNames((await list(input)).sc)).toEqual(['a', 'b', 'c', 'd', 'main']);
        }
        const { sc } = await list({ limit: 2 });
        expect(sc.nextCursor).toBe(encodeOffsetCursor(2));
        expect(branchNames((await list({ cursor: encodeOffsetCursor(3) })).sc)).toEqual([
          'd',
          'main',
        ]);
      });

      it('keeps the order of the cursor over a different sort, and says so on both surfaces', async () => {
        const first = await list({ sort: 'date', limit: 3 });
        const cursor = first.sc.nextCursor as string;
        const same = await list({ sort: 'date', cursor });
        expect(same.sc.notice).toBeUndefined();

        const switched = await list({ sort: 'name', cursor });
        expect(branchNames(switched.sc)).toEqual(['b', 'main']);
        const notice =
          'Order stays most recent first, as the cursor began; omit cursor to change sort.';
        expect(switched.sc.notice).toBe(notice);
        expect(getText(switched.res.content)).toContain(notice);

        const paged = await list({ sort: 'date', cursor: encodeOffsetCursor(0), limit: 1 });
        expect(branchNames(paged.sc)).toEqual(['a']);
        expect(paged.sc.notice).toBe(
          'Showing 1 of 5 branches, by name; pass nextCursor to read the next page. Order stays by name, as the cursor began; omit cursor to change sort.',
        );
      });

      it('mixes local and remote-tracking branches by date, and applies after filters', async () => {
        branchOnDay('refs/remotes/origin/r', '07');
        const all = await list({ sort: 'date', scope: 'all' });
        expect(branchNames(all.sc)).toEqual(['a', 'origin/r', 'c', 'd', 'b', 'main']);
        const globbed = await list({ sort: 'date', pattern: '?', notMerged: 'b', limit: 2 });
        expect(branchNames(globbed.sc)).toEqual(['a', 'c']);
        expect(globbed.sc.totalCount).toBe(3);
      });

      it('rejects sort on every other kind, and an unknown order in a cursor', async () => {
        for (const kind of ['tags', 'remotes', 'stashes', 'recovery', 'worktrees']) {
          const { res } = await list({ kind, sort: 'date' });
          expect(getErrorData(res).data).toMatchObject({
            reason: 'invalid_combination',
            fields: ['sort'],
          });
        }
        const forged = Buffer.from('{"offset":0,"sort":"size"}').toString('base64url');
        const { res } = await list({ cursor: forged });
        expect(getErrorData(res).data?.reason).toBe('invalid_cursor');
      });

      it('orders tags created in the same second by version, and other tags by date, in every tag read', async () => {
        const at = (date: string) => ({ GIT_COMMITTER_DATE: date });
        for (const tag of ['v0.10.0', 'v0.9.0', 'v1.0.0-rc.1', 'v1.0.0', 'v1.0.0-rc.10']) {
          repo.git(['tag', '-a', tag, '-m', tag], at('2031-01-02T00:00:00Z'));
        }
        repo.git(['tag', '-a', 'v0.0.1', '-m', 'later'], at('2031-01-03T00:00:00Z'));
        repo.git(['tag', '-a', 'v9.0.0', '-m', 'earlier'], at('2031-01-01T00:00:00Z'));
        const expected = [
          'v0.0.1',
          'v1.0.0',
          'v1.0.0-rc.10',
          'v1.0.0-rc.1',
          'v0.10.0',
          'v0.9.0',
          'v9.0.0',
        ];
        const names = (tags: unknown) => (tags as Named).map((t) => t.name);

        expect(names((await list({ kind: 'tags' })).sc.tags)).toEqual(expected);

        const changelog = await runToolContract(gitChangelogAnalyzeTool, {
          path: repo.dir,
          reviewTypes: ['gaps'],
          maxTags: 4,
        });
        expect(names(getStructured(changelog).tags)).toEqual(expected.slice(0, 4));

        const snapshot = await runToolContract(gitSetWorkingDirTool, { path: repo.dir });
        expect(getStructured(snapshot)).toMatchObject({
          snapshot: { recentTags: expected.slice(0, 3).map((name) => ({ name })) },
        });
      });
    });

    it('explains empty listings per kind and rejects unresolvable filter refs', async () => {
      const notices: Array<[Record<string, unknown>, string | undefined]> = [
        [{ kind: 'tags', pattern: 'nope*' }, 'No tags matched the filter; drop it to list all.'],
        [{ kind: 'remotes' }, 'No remotes are configured in this repository.'],
        [
          { kind: 'recovery', tool: 'git_reset' },
          'No recovery captures matched tool "git_reset"; drop the tool filter to list all.',
        ],
        [{ kind: 'branches', scope: 'remote' }, undefined],
      ];
      for (const [input, notice] of notices) {
        const res = await runToolContract(gitListRefsTool, { path: repo.dir, ...input });
        expect(res.isError).not.toBe(true);
        expect(getStructured(res)).toMatchObject({ totalCount: 0 });
        expect(getStructured(res).notice).toBe(notice);
      }

      for (const input of [
        { kind: 'branches', contains: 'no-such-ref' },
        { kind: 'tags', pointsAt: 'no-such-ref' },
      ] as const) {
        const res = await runToolContract(gitListRefsTool, { path: repo.dir, ...input });
        expect(getErrorData(res).data).toMatchObject({
          reason: 'ref_not_found',
          ref: 'no-such-ref',
        });
      }
    });

    it.each([
      { kind: 'branches', filter: 'merged' },
      { kind: 'branches', filter: 'notMerged' },
      { kind: 'branches', filter: 'contains' },
      { kind: 'tags', filter: 'contains' },
    ])(
      'reports a blob or tree passed as $filter on $kind as ref_not_found',
      async ({ kind, filter }) => {
        for (const ref of ['HEAD^{tree}', repo.git(['rev-parse', 'HEAD:README.md']).trim()]) {
          const res = await runToolContract(gitListRefsTool, {
            path: repo.dir,
            kind,
            [filter]: ref,
          } as never);
          expect(res.isError).toBe(true);
          expect(getErrorData(res)).toMatchObject({
            code: JsonRpcErrorCode.NotFound,
            data: { reason: 'ref_not_found', recovery: { hint: expect.any(String) } },
          });
        }
      },
    );

    it('lists tags pointing at a blob, which pointsAt accepts', async () => {
      const blob = repo.git(['rev-parse', 'HEAD:README.md']).trim();
      repo.git(['tag', 'readme-blob', blob]);

      const res = await runToolContract(gitListRefsTool, {
        path: repo.dir,
        kind: 'tags',
        pointsAt: blob,
      });

      expect(res.isError).not.toBe(true);
      expect(getStructured(res).tags).toMatchObject([{ name: 'readme-blob', target: blob }]);
    });

    it('names the filters that narrow git output in the output_limit_exceeded recovery hint', async () => {
      const msgDir = await createTempDir('git-mcp-big-tag-');
      extraCleanups.push(msgDir.cleanup);
      const msgFile = path.join(msgDir.dir, 'msg.txt');
      await fs.writeFile(msgFile, `big tag\n\n${'x'.repeat(1_200_000)}\n`, 'utf8');
      repo.git(['tag', '-a', 'v-big', '-F', msgFile]);
      vi.stubEnv('GIT_MAX_BUFFER_SIZE_MB', '1');
      resetServerConfig();

      const res = await runToolContract(gitListRefsTool, { path: repo.dir, kind: 'tags' });
      expect(getErrorData(res).data).toMatchObject({
        reason: 'output_limit_exceeded',
        recovery: {
          hint: 'Narrow the listing with scope, merged, notMerged, contains, or pointsAt; pattern and limit filter only after git lists every ref.',
        },
      });
    });
  });

  // ==========================================================================
  // 10. git_changelog_analyze
  // ==========================================================================
  describe('git_changelog_analyze', () => {
    it('returns commit bodies and flags breaking changes on both output surfaces', async () => {
      await repo.commitFile(
        'a.txt',
        'a\n',
        'refactor: drop node 18\n\nThe `old` runtime is gone.\n\nBREAKING CHANGE: Node 20 is now required.',
      );
      await repo.commitFile('b.txt', 'b\n', 'feat(api)!: rename the flag');
      await repo.commitFile('c.txt', 'c\n', 'fix: typo\n\nThis is not a BREAKING CHANGE: at all.');
      await repo.commitFile('d.txt', 'd\n', 'fix: plain');

      const res = await runToolContract(gitChangelogAnalyzeTool, {
        path: repo.dir,
        reviewTypes: ['breaking_changes'],
        maxCommits: 4,
      });
      expect(res.isError).not.toBe(true);
      const commits = getStructured(res).commits as Array<Record<string, unknown>>;
      expect(commits.map(({ subject, body, breaking }) => ({ subject, body, breaking }))).toEqual([
        { subject: 'fix: plain', body: undefined, breaking: undefined },
        {
          subject: 'fix: typo',
          body: 'This is not a BREAKING CHANGE: at all.',
          breaking: undefined,
        },
        { subject: 'feat(api)!: rename the flag', body: undefined, breaking: true },
        {
          subject: 'refactor: drop node 18',
          body: 'The `old` runtime is gone.\n\nBREAKING CHANGE: Node 20 is now required.',
          breaking: true,
        },
      ]);
      // Absent, not undefined-valued or false, on a commit with neither.
      expect(Object.keys(commits[0] ?? {})).not.toEqual(
        expect.arrayContaining([expect.stringMatching(/^(body|breaking)$/)]),
      );

      // content[] quotes each body inside its commit's list item.
      const list = getText(res.content).split('**Commits (4):**\n')[1]?.split('\n\n')[0];
      const [, typo, rename, drop] = commits.map(
        ({ shortHash, hash, subject, date }) =>
          `- \`${shortHash}\` (\`${hash}\`) ${subject} — Test User (${date})`,
      );
      expect(list?.split('\n').slice(1)).toEqual([
        typo,
        '  > This is not a BREAKING CHANGE: at all.',
        `${rename} — **Breaking:** true`,
        `${drop} — **Breaking:** true`,
        '  > The \\`old\\` runtime is gone.',
        '  >',
        '  > BREAKING CHANGE: Node 20 is now required.',
      ]);
    });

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
      expect(text).toContain(`**Repository:** \`${repo.dir}\``);

      // Invalid sinceTag -> ref_not_found
      const badTag = await runToolContract(gitChangelogAnalyzeTool, {
        path: repo.dir,
        reviewTypes: ['gaps'],
        sinceTag: 'v999.0.0-nope',
      });
      expect(badTag.isError).toBe(true);
      expect(getErrorData(badTag).data?.reason).toBe('ref_not_found');
    });

    it('reports a detached HEAD, caps commits at maxCommits, and points a bad branch at the branch listing', async () => {
      await repo.commitFile('a.txt', 'a\n', 'feat: a');
      repo.git(['checkout', '--detach', 'HEAD']);

      const res = await runToolContract(gitChangelogAnalyzeTool, {
        path: repo.dir,
        reviewTypes: ['quality'],
        maxCommits: 1,
      });
      expect(res.isError).not.toBe(true);
      const sc = getStructured(res);
      expect(sc.branch).toBeNull();
      expect((sc.commits as Array<{ subject: string }>).map((c) => c.subject)).toEqual(['feat: a']);
      expect(sc).toMatchObject({ commitsTruncated: true, truncated: true, shown: 1, cap: 1 });
      expect(sc.notice).toBe(
        'Commits capped at maxCommits=1; raise maxCommits or pass sinceTag to inspect more.',
      );
      expect(getText(res.content)).toContain('**Branch:** (detached HEAD)');

      const badBranch = await runToolContract(gitChangelogAnalyzeTool, {
        path: repo.dir,
        reviewTypes: ['gaps'],
        branch: 'no-such-branch',
      });
      expect(getErrorData(badBranch).data).toMatchObject({
        reason: 'ref_not_found',
        ref: 'no-such-branch',
      });
      expect(getErrorData(badBranch).data?.recovery).toMatchObject({
        hint: expect.stringContaining('git_list_refs { kind: "branches" } for branch'),
      });
    });
  });
});
