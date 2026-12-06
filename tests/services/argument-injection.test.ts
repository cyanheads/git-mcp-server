/**
 * @fileoverview Argument-injection security tests across all three defense
 * layers: Zod input schemas, `GitRunner` per-subcommand flag allow-list
 * (`validateGitArgs`), and real-git option delimiter behavior on `git_add`,
 * `git_restore`, `git_clean`, and `git_blame`.
 * @module tests/services/argument-injection.test
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initServerConfig, resetServerConfig } from '@/config/server-config.js';
import { gitAddTool } from '@/mcp-server/tools/definitions/git-add.tool.js';
import { gitBlameTool } from '@/mcp-server/tools/definitions/git-blame.tool.js';
import { gitCleanTool } from '@/mcp-server/tools/definitions/git-clean.tool.js';
import { gitCloneTool } from '@/mcp-server/tools/definitions/git-clone.tool.js';
import { gitRemoteTool } from '@/mcp-server/tools/definitions/git-remote.tool.js';
import { gitRestoreTool } from '@/mcp-server/tools/definitions/git-restore.tool.js';
import { gitUrlSchema, isValidGitUrl } from '@/mcp-server/tools/schemas/git-url-schema.js';
import {
  safeBranchOrTagNameSchema,
  safePathSchema,
  safeRefSchema,
  safeRemoteNameSchema,
} from '@/mcp-server/tools/schemas/input-schemas.js';
import { initGitRunner, resetGitRunner, validateGitArgs } from '@/services/git/git-runner.js';
import { cleanRepository } from '@/services/git/operations/local-write/clean-repository.js';
import { restorePaths } from '@/services/git/operations/local-write/restore-paths.js';
import { stageChanges } from '@/services/git/operations/local-write/stage-changes.js';
import { blameFile } from '@/services/git/operations/read/blame-file.js';
import { initWorkingDirectory, resetWorkingDirectory } from '@/services/git/working-directory.js';
import { createTempGitRepo, type TempGitRepo, toResolvedRepo } from '../helpers/git-test-repo.js';

describe('Argument safety and option delimiter handling', () => {
  const cleanups: Array<() => Promise<void>> = [];

  beforeEach(async () => {
    resetServerConfig();
    resetWorkingDirectory();
    resetGitRunner();
    initServerConfig({});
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

  async function makeRepo(): Promise<TempGitRepo> {
    const repo = await createTempGitRepo();
    cleanups.push(repo.cleanup);
    return repo;
  }

  describe('Layer 1: Zod schema rejections', () => {
    it('rejects leading "-" on refs, paths, branch/tag names, and remote names', () => {
      for (const bad of ['-f', '--upload-pack=id', '--exec=sh', '-c']) {
        expect(safeRefSchema.safeParse(bad).success).toBe(false);
        expect(safePathSchema.safeParse(bad).success).toBe(false);
        expect(safeBranchOrTagNameSchema.safeParse(bad).success).toBe(false);
        expect(safeRemoteNameSchema.safeParse(bad).success).toBe(false);
      }

      // Literal leading-dash filenames are reachable via `./-name`.
      expect(safePathSchema.safeParse('./-weird.txt').success).toBe(true);
    });

    it('rejects leading "+" on branch, tag, and remote names (refspec force prefix)', () => {
      for (const bad of ['+main', '+v1.0.0', '+origin', '+refs/heads/main']) {
        expect(safeBranchOrTagNameSchema.safeParse(bad).success).toBe(false);
        expect(safeRemoteNameSchema.safeParse(bad).success).toBe(false);
      }

      expect(safeBranchOrTagNameSchema.safeParse('feat/normal-branch').success).toBe(true);
      expect(safeRemoteNameSchema.safeParse('upstream').success).toBe(true);
    });

    it('rejects ext:: transport, leading-dash SSH/HTTPS hosts, and leading-dash scp hosts/paths', () => {
      const maliciousUrls = [
        'ext::sh -c id% >&2',
        'EXT::sh -c touch% /tmp/pwn',
        'ssh://-oProxyCommand=id/repo.git',
        'ssh://git@-oProxyCommand=id/repo.git',
        'https://-evil.example.com/repo.git',
        'git://-oProxyCommand=id/repo.git',
        '-oProxyCommand=id:repo.git',
        'git@-host:org/repo.git',
        'git@github.com:-evil/repo.git',
        '/-leading-dash-root/repo',
      ];

      for (const url of maliciousUrls) {
        expect(isValidGitUrl(url), `expected isValidGitUrl to reject ${url}`).toBe(false);
        expect(gitUrlSchema.safeParse(url).success, `expected gitUrlSchema to reject ${url}`).toBe(
          false,
        );
        expect(gitCloneTool.input.safeParse({ url, path: '/tmp/dest' }).success).toBe(false);
        expect(gitRemoteTool.input.safeParse({ mode: 'add', name: 'origin', url }).success).toBe(
          false,
        );
      }

      // Legitimate URLs pass validation.
      const validUrls = [
        'https://github.com/cyanheads/git-mcp-server.git',
        'http://localhost:8080/org/repo.git',
        'ssh://git@github.com/cyanheads/git-mcp-server.git',
        'git://example.com/repo.git',
        'file:///tmp/local-repo',
        'git@github.com:cyanheads/git-mcp-server.git',
        '/tmp/local-repo',
      ];
      for (const url of validUrls) {
        expect(isValidGitUrl(url), `expected isValidGitUrl to accept ${url}`).toBe(true);
      }
    });
  });

  describe('Layer 2: validateGitArgs per-subcommand allow-list rejections', () => {
    const disallowed = {
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'disallowed_git_flag' },
    };

    /** Returns the error validateGitArgs throws for `argv`, or undefined when it accepts. */
    function rejectionOf(argv: readonly string[]): unknown {
      try {
        validateGitArgs(argv);
        return undefined;
      } catch (error) {
        return error;
      }
    }

    it('rejects forbidden flags across subcommands and top-level positions', () => {
      const forbiddenInvocations: ReadonlyArray<readonly string[]> = [
        ['clone', '--upload-pack=evil', 'https://example.com/repo.git', '/tmp/dest'],
        ['clone', '--upload-pack', 'evil', 'https://example.com/repo.git', '/tmp/dest'],
        ['clone', '-u', 'evil', 'https://example.com/repo.git', '/tmp/dest'],
        ['fetch', '--upload-pack=evil', 'origin'],
        ['push', '--receive-pack=evil', 'origin', 'main'],
        ['push', '--exec=evil', 'origin', 'main'],
        ['clone', '--exec=evil', 'https://example.com/repo.git', '/tmp/dest'],
        ['status', '--config=core.fsmonitor=evil'],
        ['status', '-c', 'core.fsmonitor=evil'],
        ['-c', 'core.sshCommand=evil', 'fetch', 'origin'],
        ['diff', '--output=/tmp/overwrite.txt'],
        ['log', '--output=/tmp/overwrite.txt'],
        ['fetch', '--server-option=evil', 'origin'],
        ['push', '--server-option=evil', 'origin', 'main'],
        ['clone', '--server-option=evil', 'https://example.com/repo.git', '/tmp/dest'],
        ['--git-dir=/tmp/elsewhere', 'status'],
        ['daemon', '--reuseaddr'],
      ];

      for (const argv of forbiddenInvocations) {
        expect(rejectionOf(argv), argv.join(' ')).toMatchObject(disallowed);
      }
    });

    it('rejects --end-of-options on pathspec-only commands and blame where it breaks "--"', () => {
      for (const argv of [
        ['add', '--end-of-options', '--', 'README.md'],
        ['restore', '--end-of-options', '--', 'README.md'],
        ['clean', '-n', '--end-of-options', '--', 'temp.txt'],
        ['blame', '--porcelain', '--end-of-options', 'HEAD', '--', 'README.md'],
      ]) {
        expect(rejectionOf(argv), argv.join(' ')).toMatchObject({
          ...disallowed,
          data: { ...disallowed.data, flag: '--end-of-options' },
        });
      }
    });

    it('passes the server-supplied value after -m / -F unchecked and checks every other flag value', () => {
      // Messages and temp-file paths may begin with "-"; they travel as the next argv entry.
      for (const argv of [
        ['stash', 'push', '-m', '--looks-like-a-flag'],
        ['tag', '-a', '-m', '-leading dash', '--end-of-options', 'v1.0.0'],
        ['commit', '-F', '-message-file', '--'],
        ['commit-tree', 'tree', '-p', 'parent', '-m', '-x'],
      ]) {
        expect(rejectionOf(argv), argv.join(' ')).toBeUndefined();
      }

      for (const argv of [
        ['log', '-n', '--exec=sh'],
        ['rebase', '--onto', '--upload-pack=x'],
        ['blame', '-L', '--reverse'],
        ['worktree', 'add', '-b', '--detach-me'],
      ]) {
        expect(rejectionOf(argv), argv.join(' ')).toMatchObject(disallowed);
      }
    });
  });

  describe('Layer 3: real-git option delimiter behavior', () => {
    it('git_add, git_restore, and git_clean handle real files including ./-weird.txt without --end-of-options breaking "--"', async () => {
      const repo = await makeRepo();
      const resolved = toResolvedRepo(repo);
      const ctx = createMockContext();

      // Create a literal leading-dash file (`-weird.txt`) and a regular file.
      await repo.writeFile('-weird.txt', 'initial weird content\n');
      await repo.writeFile('normal.txt', 'normal content\n');

      // Validate through real tool schemas, then execute the domain ops against real git.
      const addInput = gitAddTool.input.parse({
        path: repo.dir,
        paths: ['./-weird.txt', 'normal.txt'],
      });
      const addRes = await stageChanges(
        resolved,
        { paths: addInput.paths ?? [], trackedOnly: addInput.trackedOnly, force: addInput.force },
        ctx,
      );
      expect(addRes.staged.map((s) => s.path)).toEqual(
        expect.arrayContaining(['-weird.txt', 'normal.txt']),
      );

      // Commit both so we can test git_restore staged & worktree on `./-weird.txt`.
      repo.git(['commit', '--no-gpg-sign', '-m', 'feat: add weird and normal files']);
      await repo.writeFile('-weird.txt', 'dirty weird edit\n');

      await stageChanges(resolved, { paths: ['./-weird.txt'] }, ctx);

      const unstageInput = gitRestoreTool.input.parse({
        path: repo.dir,
        paths: ['./-weird.txt'],
        target: 'staged',
      });
      const unstageRes = await restorePaths(
        resolved,
        { paths: unstageInput.paths, target: unstageInput.target },
        ctx,
      );
      expect(unstageRes.status.stagedCount).toBe(0);
      expect(unstageRes.status.unstagedCount).toBe(1);

      const discardInput = gitRestoreTool.input.parse({
        path: repo.dir,
        paths: ['./-weird.txt'],
        target: 'worktree',
      });
      const discardRes = await restorePaths(
        resolved,
        { paths: discardInput.paths, target: discardInput.target },
        ctx,
      );
      expect(discardRes.status.unstagedCount).toBe(0);
      const restoredText = await fs.readFile(path.join(repo.dir, '-weird.txt'), 'utf8');
      expect(restoredText).toBe('initial weird content\n');

      // Create an untracked `./-untracked.txt` and verify git_clean preview and confirmed removal.
      await repo.writeFile('-untracked.txt', 'throwaway\n');
      const cleanPreviewInput = gitCleanTool.input.parse({
        path: repo.dir,
        preview: true,
        paths: ['./-untracked.txt'],
      });
      const cleanPreview = await cleanRepository(
        resolved,
        {
          preview: cleanPreviewInput.preview,
          directories: cleanPreviewInput.directories,
          ignored: cleanPreviewInput.ignored,
          ...(cleanPreviewInput.paths !== undefined ? { paths: cleanPreviewInput.paths } : {}),
        },
        ctx,
      );
      expect(cleanPreview.preview).toBe(true);
      expect(cleanPreview.files).toEqual(['-untracked.txt']);

      const cleanRemoveInput = gitCleanTool.input.parse({
        path: repo.dir,
        preview: false,
        confirmed: true,
        paths: ['./-untracked.txt'],
      });
      const cleanRemove = await cleanRepository(
        resolved,
        {
          preview: cleanRemoveInput.preview,
          confirmed: true,
          directories: cleanRemoveInput.directories,
          ignored: cleanRemoveInput.ignored,
          ...(cleanRemoveInput.paths !== undefined ? { paths: cleanRemoveInput.paths } : {}),
        },
        ctx,
      );
      expect(cleanRemove.preview).toBe(false);
      expect(cleanRemove.files).toEqual(['-untracked.txt']);
      await expect(fs.access(path.join(repo.dir, '-untracked.txt'))).rejects.toThrow();
    });

    it('git_blame works on real files with both revision and filePath without --end-of-options breaking "--"', async () => {
      const repo = await makeRepo();
      const firstCommit = await repo.commitFile(
        'lib.ts',
        'export const a = 1;\nexport const b = 2;\n',
        'feat: add lib.ts',
      );
      await repo.commitFile(
        'lib.ts',
        'export const a = 1;\nexport const b = 99;\n',
        'fix: update b',
      );
      const weirdCommit = await repo.commitFile(
        '-dashed.txt',
        'dashed line 1\ndashed line 2\n',
        'feat: add dashed file',
      );

      const resolved = toResolvedRepo(repo);
      const ctx = createMockContext();

      const firstInput = gitBlameTool.input.parse({
        path: repo.dir,
        filePath: 'lib.ts',
        revision: firstCommit,
      });
      const blameAtFirst = await blameFile(
        resolved,
        {
          filePath: firstInput.filePath,
          ...(firstInput.revision !== undefined ? { revision: firstInput.revision } : {}),
          ignoreWhitespace: firstInput.ignoreWhitespace,
          limit: firstInput.limit,
        },
        ctx,
      );
      expect(blameAtFirst.blame.lines).toEqual([
        { line: 1, hash: firstCommit, content: 'export const a = 1;' },
        { line: 2, hash: firstCommit, content: 'export const b = 2;' },
      ]);

      // Blame a leading-dash file via `./-dashed.txt` at explicit revision `HEAD`.
      const weirdInput = gitBlameTool.input.parse({
        path: repo.dir,
        filePath: './-dashed.txt',
        revision: 'HEAD',
      });
      const blameWeird = await blameFile(
        resolved,
        {
          filePath: weirdInput.filePath,
          ...(weirdInput.revision !== undefined ? { revision: weirdInput.revision } : {}),
          ignoreWhitespace: weirdInput.ignoreWhitespace,
          limit: weirdInput.limit,
        },
        ctx,
      );
      expect(blameWeird.blame.lines).toEqual([
        { line: 1, hash: weirdCommit, content: 'dashed line 1' },
        { line: 2, hash: weirdCommit, content: 'dashed line 2' },
      ]);
    });
  });
});
