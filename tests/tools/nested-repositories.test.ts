/**
 * @fileoverview Real-git contract tests for nested repositories in the working
 * tree: every tool that captures before it rewrites files refuses with
 * `nested_repository` before changing anything, and registered submodules,
 * paths the target records as a submodule, and nested repositories the
 * operation leaves alone still pass.
 * @module tests/tools/nested-repositories.test
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetServerConfig } from '@/config/server-config.js';
import { gitCherryPickTool } from '@/mcp-server/tools/definitions/git-cherry-pick.tool.js';
import { gitMergeTool } from '@/mcp-server/tools/definitions/git-merge.tool.js';
import { gitPullTool } from '@/mcp-server/tools/definitions/git-pull.tool.js';
import { gitRebaseTool } from '@/mcp-server/tools/definitions/git-rebase.tool.js';
import { gitResetTool } from '@/mcp-server/tools/definitions/git-reset.tool.js';
import { gitRestoreTool } from '@/mcp-server/tools/definitions/git-restore.tool.js';
import { gitRevertTool } from '@/mcp-server/tools/definitions/git-revert.tool.js';
import { gitStashTool } from '@/mcp-server/tools/definitions/git-stash.tool.js';
import { gitSwitchTool } from '@/mcp-server/tools/definitions/git-switch.tool.js';
import { gitWorktreeTool } from '@/mcp-server/tools/definitions/git-worktree.tool.js';
import { initGitRunner } from '@/services/git/git-runner.js';
import { resetWorkingDirectory } from '@/services/git/working-directory.js';
import {
  createTempDir,
  createTempGitRepo,
  runGitSync,
  type TempGitRepo,
} from '../helpers/git-test-repo.js';
import { type ContractResult, errorOf, structuredOf, textOf } from '../helpers/tool-result.js';

const IDENTITY = ['-c', 'user.name=Nested', '-c', 'user.email=nested@example.com'];

function getRecovery(
  result: ContractResult,
): Array<{ hash: string; kind: string; paths?: string[] }> {
  const { recovery } = structuredOf<{
    recovery?: Array<{ hash: string; kind: string; paths?: string[] }>;
  }>(result);
  return recovery ?? [];
}

describe('Nested repositories (real git)', () => {
  let repo: TempGitRepo;
  const cleanups: Array<() => Promise<void>> = [];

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
    while (cleanups.length > 0) await cleanups.pop()?.();
  });

  /** Creates a repository at `relPath` inside `root`, holding a committed `x` unless `commit` is false. */
  async function nest(relPath: string, options: { commit?: boolean; root?: string } = {}) {
    const dir = path.join(options.root ?? repo.dir, relPath);
    await fs.mkdir(dir, { recursive: true });
    runGitSync(dir, ['init', '-q', '-b', 'main']);
    await fs.writeFile(path.join(dir, 'x'), 'nested x\n');
    if (options.commit !== false) {
      runGitSync(dir, ['add', 'x']);
      runGitSync(dir, [...IDENTITY, 'commit', '-q', '--no-gpg-sign', '-m', 'nested']);
    }
    return dir;
  }

  /** Commits `files` on a new branch `name` from the current HEAD, then returns to `main`. */
  async function commitBranch(name: string, files: Record<string, string>): Promise<string> {
    repo.git(['checkout', '-q', '-b', name]);
    for (const [file, content] of Object.entries(files)) await repo.writeFile(file, content);
    repo.git(['--literal-pathspecs', 'add', '-f', '--', ...Object.keys(files)]);
    repo.git(['commit', '-q', '--no-gpg-sign', '-m', `feat: ${name}`]);
    const sha = repo.git(['rev-parse', 'HEAD']).trim();
    repo.git(['checkout', '-q', 'main']);
    return sha;
  }

  async function ignore(...patterns: string[]): Promise<void> {
    await fs.writeFile(path.join(repo.dir, '.git/info/exclude'), `${patterns.join('\n')}\n`);
  }

  /** Asserts the refusal, that no recovery ref was pinned, and that the nested repository survived. */
  async function expectRefused(
    result: ContractResult,
    nestedPaths: string[],
    root: string = repo.dir,
  ): Promise<void> {
    expect(errorOf(result)).toMatchObject({
      code: JsonRpcErrorCode.Conflict,
      data: { reason: 'nested_repository', paths: nestedPaths },
    });
    expect(result.isError).toBe(true);
    for (const nested of nestedPaths) {
      expect(errorOf(result).message).toContain(nested);
      await expect(fs.lstat(path.join(root, nested, '.git'))).resolves.toBeDefined();
    }
    expect(repo.git(['for-each-ref', 'refs/git-mcp-server'])).toBe('');
  }

  describe('a directory the target replaces with a file', () => {
    it('refuses git_reset hard and git_restore from source, and succeeds once the repository moves', async () => {
      await commitBranch('t', { nested: 'a file\n' });
      const dir = await nest('nested');
      const head = repo.git(['rev-parse', 'HEAD']);

      const reset = await runToolContract(gitResetTool, {
        path: repo.dir,
        mode: 'hard',
        target: 't',
      });
      await expectRefused(reset, ['nested']);
      expect(errorOf(reset).data?.recovery).toEqual({
        hint: 'Move the nested repositories in data.paths outside this working tree, or delete them if they are not needed, then retry.',
      });
      expect(textOf(reset)).toContain('nested');
      expect(repo.git(['rev-parse', 'HEAD'])).toBe(head);

      for (const target of ['worktree', 'both'] as const) {
        const restore = await runToolContract(gitRestoreTool, {
          path: repo.dir,
          paths: ['nested'],
          source: 't',
          target,
        });
        await expectRefused(restore, ['nested']);
      }
      expect(await fs.readFile(path.join(dir, 'x'), 'utf8')).toBe('nested x\n');

      const elsewhere = await createTempDir();
      cleanups.push(elsewhere.cleanup);
      await fs.rename(dir, path.join(elsewhere.dir, 'moved'));
      const retry = await runToolContract(gitResetTool, {
        path: repo.dir,
        mode: 'hard',
        target: 't',
      });
      expect(retry.isError).not.toBe(true);
      expect(await fs.readFile(path.join(repo.dir, 'nested'), 'utf8')).toBe('a file\n');
    });

    it.each([
      ['a space and non-ASCII', 'n\u00e9sted repo'],
      ['glob characters', 'n[a-z]*?'],
      ['pathspec magic', ':(glob)n'],
    ])('names a path with %s', async (_label, name) => {
      await commitBranch('t', { [name]: 'a file\n' });
      await nest(name);
      await expectRefused(
        await runToolContract(gitResetTool, { path: repo.dir, mode: 'hard', target: 't' }),
        [name],
      );
    });

    it('finds repositories several levels down, one with no commits, and one whose .git is a file', async () => {
      await commitBranch('t', { d: 'a file\n' });
      await repo.writeFile('d/plain.txt', 'untracked\n');
      await nest('d/one/two/deep');
      await nest('d/unborn', { commit: false });
      const elsewhere = await createTempDir();
      cleanups.push(elsewhere.cleanup);
      repo.git([
        'init',
        '-q',
        `--separate-git-dir=${path.join(elsewhere.dir, 'store')}`,
        path.join(repo.dir, 'd/linked'),
      ]);
      expect((await fs.lstat(path.join(repo.dir, 'd/linked/.git'))).isFile()).toBe(true);

      await expectRefused(
        await runToolContract(gitResetTool, { path: repo.dir, mode: 'hard', target: 't' }),
        ['d/linked', 'd/one/two/deep', 'd/unborn'],
      );
    });

    it('finds a repository created over files this repository tracks', async () => {
      await repo.commitFile('over/lay/a.txt', 'a\n', 'feat: overlay');
      repo.git(['checkout', '-q', '-b', 't']);
      repo.git(['rm', '-rq', 'over']);
      await repo.commitFile('over', 'a file\n', 'feat: file');
      repo.git(['checkout', '-q', 'main']);
      repo.git(['init', '-q', path.join(repo.dir, 'over/lay')]);

      await expectRefused(await runToolContract(gitSwitchTool, { path: repo.dir, target: 't' }), [
        'over/lay',
      ]);
    });
  });

  describe('a tracked file replaced on disk by a nested repository', () => {
    beforeEach(async () => {
      await repo.commitFile('nested', 'tracked file\n', 'feat: nested as a file');
      await fs.rm(path.join(repo.dir, 'nested'));
    });

    it('refuses git_reset hard to HEAD and git_restore from the index', async () => {
      await nest('nested');
      await expectRefused(await runToolContract(gitResetTool, { path: repo.dir, mode: 'hard' }), [
        'nested',
      ]);
      await expectRefused(
        await runToolContract(gitRestoreTool, {
          path: repo.dir,
          paths: ['nested'],
          target: 'worktree',
        }),
        ['nested'],
      );
    });

    it('refuses git_stash push', async () => {
      await nest('nested');
      await expectRefused(await runToolContract(gitStashTool, { path: repo.dir, mode: 'push' }), [
        'nested',
      ]);
      expect(repo.git(['stash', 'list'])).toBe('');
    });

    it('leaves git_reset merge alone, which keeps the unstaged replacement', async () => {
      const dir = await nest('nested');
      const res = await runToolContract(gitResetTool, { path: repo.dir, mode: 'merge' });
      expect(res.isError).not.toBe(true);
      expect(await fs.readFile(path.join(dir, 'x'), 'utf8')).toBe('nested x\n');
    });

    it.each([
      ['git_reset hard', (path: string) => runToolContract(gitResetTool, { path, mode: 'hard' })],
      ['git_stash push', (path: string) => runToolContract(gitStashTool, { path, mode: 'push' })],
    ])('%s captures plain untracked files in a directory there', async (_label, operation) => {
      await repo.writeFile('nested/precious.txt', 'precious\n');
      const res = await operation(repo.dir);
      expect(res.isError).not.toBe(true);
      expect(textOf(res)).toContain('nested/precious.txt');
      expect(await fs.readFile(path.join(repo.dir, 'nested'), 'utf8')).toBe('tracked file\n');
      const [capture] = getRecovery(res);
      expect(capture?.paths).toEqual(['nested/precious.txt']);
      expect(repo.git(['show', `${capture?.hash}:nested/precious.txt`])).toBe('precious\n');
    });
  });

  describe('a file or directory the target places inside a nested repository', () => {
    it('refuses when anything stands at the path: a file, a link, a directory, or a file where a directory goes', async () => {
      await commitBranch('same', { 'nested/x': 'incoming\n' });
      await commitBranch('link', { 'nested/dangling': 'incoming\n' });
      await commitBranch('dir', { 'nested/kept': 'incoming\n' });
      await commitBranch('deep', { 'nested/x/b/c.txt': 'incoming\n' });
      const dir = await nest('nested');
      await fs.writeFile(path.join(dir, 'x'), 'uncommitted\n');
      await fs.symlink('nowhere', path.join(dir, 'dangling'));
      await fs.mkdir(path.join(dir, 'kept'));
      await fs.writeFile(path.join(dir, 'kept/file'), 'kept\n');

      for (const target of ['same', 'link', 'dir', 'deep']) {
        await expectRefused(
          await runToolContract(gitResetTool, { path: repo.dir, mode: 'hard', target }),
          ['nested'],
        );
      }
      await expectRefused(
        await runToolContract(gitRestoreTool, {
          path: repo.dir,
          paths: ['nested/x'],
          source: 'same',
          target: 'worktree',
        }),
        ['nested'],
      );
      expect(await fs.readFile(path.join(dir, 'x'), 'utf8')).toBe('uncommitted\n');
      expect(await fs.readFile(path.join(dir, 'kept/file'), 'utf8')).toBe('kept\n');
    });

    it('adds files where nothing stands, directly or in a subdirectory, and leaves the repository as it was', async () => {
      await commitBranch('added', { 'nested/new.txt': 'incoming\n', 'nested/a/b.txt': 'deep\n' });
      const dir = await nest('nested');
      await fs.writeFile(path.join(dir, 'x'), 'uncommitted\n');
      const nestedHead = runGitSync(dir, ['rev-parse', 'HEAD']);

      const res = await runToolContract(gitResetTool, {
        path: repo.dir,
        mode: 'hard',
        target: 'added',
      });
      expect(res.isError).not.toBe(true);
      expect(await fs.readFile(path.join(dir, 'new.txt'), 'utf8')).toBe('incoming\n');
      expect(await fs.readFile(path.join(dir, 'a/b.txt'), 'utf8')).toBe('deep\n');
      expect(await fs.readFile(path.join(dir, 'x'), 'utf8')).toBe('uncommitted\n');
      expect(runGitSync(dir, ['rev-parse', 'HEAD'])).toBe(nestedHead);
    });

    it('switches away from and back to a branch whose directory became a repository', async () => {
      await commitBranch('without', { 'other.txt': 'o\n' });
      await repo.commitFile('lib/a.txt', 'a\n', 'feat: lib');
      runGitSync(path.join(repo.dir, 'lib'), ['init', '-q', '-b', 'main']);

      for (const target of ['without', 'main']) {
        const res = await runToolContract(gitSwitchTool, { path: repo.dir, target });
        expect(res.isError).not.toBe(true);
      }
      expect(await fs.readFile(path.join(repo.dir, 'lib/a.txt'), 'utf8')).toBe('a\n');
      await expect(fs.stat(path.join(repo.dir, 'lib/.git/HEAD'))).resolves.toBeDefined();
    });
  });

  describe('operations that overwrite an ignored nested repository', () => {
    beforeEach(async () => {
      await ignore('nested');
    });

    const start = { mode: 'start' as const };
    const operations: Record<string, (path: string) => Promise<ContractResult>> = {
      git_switch: (path) => runToolContract(gitSwitchTool, { path, target: 't' }),
      'git_switch create': (path) =>
        runToolContract(gitSwitchTool, { path, target: 'new', create: true, startPoint: 't' }),
      'git_switch detach': (path) =>
        runToolContract(gitSwitchTool, { path, target: 't', detach: true }),
      git_merge: (path) => runToolContract(gitMergeTool, { path, ...start, ref: 't' }),
      git_rebase: (path) => runToolContract(gitRebaseTool, { path, ...start, upstream: 't' }),
      git_cherry_pick: (path) =>
        runToolContract(gitCherryPickTool, { path, ...start, commits: ['t'] }),
    };

    it.each(Object.entries(operations))('refuses %s', async (_label, operation) => {
      await commitBranch('t', { nested: 'a file\n' });
      await repo.commitFile('main.txt', 'main\n', 'feat: diverge');
      await nest('nested');
      const head = repo.git(['rev-parse', 'HEAD']);

      await expectRefused(await operation(repo.dir), ['nested']);
      expect(repo.git(['rev-parse', 'HEAD'])).toBe(head);
      expect(repo.git(['branch', '--show-current']).trim()).toBe('main');
    });

    describe('at a path only a replayed commit writes', () => {
      /** Leaves `main` with one commit adding `nested` and one removing it, behind `up`, which `origin/main` tracks. */
      async function addThenRemove(): Promise<void> {
        await commitBranch('up', { 'up.txt': 'u\n' });
        repo.git(['remote', 'add', 'origin', repo.dir]);
        repo.git(['config', 'remote.origin.fetch', '+refs/heads/up:refs/remotes/origin/up']);
        repo.git(['fetch', '-q', 'origin']);
        await repo.writeFile('nested', 'a file\n');
        repo.git(['add', '-f', 'nested']);
        repo.git(['commit', '-q', '--no-gpg-sign', '-m', 'feat: add']);
        repo.git(['rm', '-q', 'nested']);
        repo.git(['commit', '-q', '--no-gpg-sign', '-m', 'chore: remove']);
      }
      const rebases: Record<string, (path: string) => Promise<ContractResult>> = {
        git_rebase: (path) => runToolContract(gitRebaseTool, { path, ...start, upstream: 'up' }),
        'git_pull rebase': (path) =>
          runToolContract(gitPullTool, {
            path,
            remote: 'origin',
            branch: 'up',
            strategy: 'rebase',
          }),
      };

      it.each(Object.entries(rebases))('refuses %s over a nested repository', async (_l, run) => {
        await addThenRemove();
        await nest('nested');
        await expectRefused(await run(repo.dir), ['nested']);
      });

      it.each(Object.entries(rebases))('captures an ignored file before %s', async (_l, run) => {
        await addThenRemove();
        await repo.writeFile('nested', 'mine\n');
        const res = await run(repo.dir);
        expect(res.isError).not.toBe(true);
        const capture = getRecovery(res).find((entry) => entry.kind === 'files');
        expect(capture?.paths).toEqual(['nested']);
        expect(repo.git(['show', `${capture?.hash}:nested`])).toBe('mine\n');
      });
    });

    it('lets git_merge with the ours strategy through, which writes no files', async () => {
      await commitBranch('t', { nested: 'a file\n' });
      const dir = await nest('nested');
      const res = await runToolContract(gitMergeTool, {
        path: repo.dir,
        mode: 'start',
        ref: 't',
        strategy: 'ours',
      });
      expect(res.isError).not.toBe(true);
      expect(await fs.readFile(path.join(dir, 'x'), 'utf8')).toBe('nested x\n');
    });

    it('refuses git_revert of the commit that removed the file', async () => {
      await repo.writeFile('nested', 'a file\n');
      repo.git(['add', '-f', 'nested']);
      repo.git(['commit', '-q', '--no-gpg-sign', '-m', 'feat: file']);
      repo.git(['rm', '-q', 'nested']);
      repo.git(['commit', '-q', '--no-gpg-sign', '-m', 'chore: remove file']);
      await nest('nested');
      await expectRefused(
        await runToolContract(gitRevertTool, {
          path: repo.dir,
          mode: 'start',
          commits: ['HEAD'],
        }),
        ['nested'],
      );
    });

    it('refuses git_stash apply and pop, for a tracked and an untracked stashed file', async () => {
      await repo.writeFile('nested', 'staged\n');
      repo.git(['add', '-f', 'nested']);
      repo.git(['stash', 'push', '-q']);
      await nest('nested');
      for (const mode of ['apply', 'pop'] as const) {
        await expectRefused(await runToolContract(gitStashTool, { path: repo.dir, mode }), [
          'nested',
        ]);
      }
      expect(repo.git(['stash', 'list'])).not.toBe('');

      await fs.rm(path.join(repo.dir, 'nested'), { recursive: true });
      await ignore('');
      await repo.writeFile('nested', 'untracked\n');
      repo.git(['stash', 'push', '-q', '-u']);
      await nest('nested');
      await expectRefused(await runToolContract(gitStashTool, { path: repo.dir, mode: 'apply' }), [
        'nested',
      ]);
    });

    it.each(['ff-only', 'merge', 'rebase'] as const)('refuses git_pull %s', async (strategy) => {
      const remote = await createTempGitRepo();
      cleanups.push(remote.cleanup);
      repo.git(['remote', 'add', 'origin', remote.dir]);
      repo.git(['fetch', '-q', 'origin']);
      repo.git(['reset', '-q', '--hard', 'origin/main']);
      repo.git(['branch', '-q', '--set-upstream-to=origin/main']);
      await remote.commitFile('nested', 'a file\n', 'feat: file');
      if (strategy !== 'ff-only') await repo.commitFile('local.txt', 'l\n', 'feat: diverge');
      await nest('nested');
      const head = repo.git(['rev-parse', 'HEAD']);

      await expectRefused(await runToolContract(gitPullTool, { path: repo.dir, strategy }), [
        'nested',
      ]);
      expect(repo.git(['rev-parse', 'HEAD'])).toBe(head);
    });
  });

  describe('aborts and skips', () => {
    /** Leaves `kind` stopped on a conflict in c.txt, with `gone` tracked at HEAD and changed by the other side. */
    async function stopOnConflict(): Promise<void> {
      await repo.writeFile('c.txt', 'base\n');
      await repo.writeFile('gone', 'base\n');
      await repo.writeFile('still', 'base\n');
      repo.git(['add', '.']);
      repo.git(['commit', '-q', '--no-gpg-sign', '-m', 'feat: base']);
      repo.git(['checkout', '-q', '-b', 'other']);
      await repo.writeFile('c.txt', 'other\n');
      repo.git(['rm', '-q', 'gone']);
      repo.git(['commit', '-qa', '--no-gpg-sign', '-m', 'feat: other']);
      repo.git(['checkout', '-q', 'main']);
      await repo.commitFile('c.txt', 'main\n', 'feat: main');
    }

    it.each([
      ['git_merge', gitMergeTool, ['merge', 'other'], 'MERGE_HEAD'],
      ['git_cherry_pick', gitCherryPickTool, ['cherry-pick', 'other'], 'CHERRY_PICK_HEAD'],
    ] as const)('refuses %s abort, which stays in progress', async (_name, tool, start, marker) => {
      await stopOnConflict();
      expect(() => repo.git(start)).toThrow();
      await nest('gone');
      const abort = () => runToolContract(tool, { path: repo.dir, mode: 'abort' });

      await expectRefused(await abort(), ['gone']);
      await expect(fs.stat(path.join(repo.dir, '.git', marker))).resolves.toBeDefined();
      expect(repo.git(['status', '--porcelain'])).toContain('c.txt');

      await fs.rm(path.join(repo.dir, 'gone'), { recursive: true });
      expect((await abort()).isError).not.toBe(true);
      expect(await fs.readFile(path.join(repo.dir, 'gone'), 'utf8')).toBe('base\n');
    });

    it('refuses git_rebase abort and skip over a tracked file replaced by a nested repository', async () => {
      await stopOnConflict();
      expect(() => repo.git(['rebase', 'other'])).toThrow();
      await fs.rm(path.join(repo.dir, 'still'));
      await nest('still');

      for (const mode of ['abort', 'skip'] as const) {
        await expectRefused(await runToolContract(gitRebaseTool, { path: repo.dir, mode }), [
          'still',
        ]);
        await expect(fs.stat(path.join(repo.dir, '.git/rebase-merge'))).resolves.toBeDefined();
      }
    });

    it('refuses git_revert abort', async () => {
      await repo.commitFile('c.txt', 'one\n', 'feat: one');
      await repo.commitFile('gone', 'g\n', 'feat: gone');
      await repo.writeFile('c.txt', 'two\n');
      await repo.writeFile('gone', 'g2\n');
      repo.git(['commit', '-qa', '--no-gpg-sign', '-m', 'feat: two']);
      const two = repo.git(['rev-parse', 'HEAD']).trim();
      await repo.commitFile('c.txt', 'three\n', 'feat: three');
      expect(() => repo.git(['revert', '--no-edit', two])).toThrow();
      await fs.rm(path.join(repo.dir, 'gone'));
      await nest('gone');

      await expectRefused(await runToolContract(gitRevertTool, { path: repo.dir, mode: 'abort' }), [
        'gone',
      ]);
      await expect(fs.stat(path.join(repo.dir, '.git/REVERT_HEAD'))).resolves.toBeDefined();
    });
  });

  describe('git_worktree remove', () => {
    async function addLinkedWorktree(): Promise<string> {
      const base = await createTempDir();
      cleanups.push(base.cleanup);
      const linked = path.join(base.dir, 'linked');
      repo.git(['worktree', 'add', '-q', '-b', 'linked', linked]);
      return linked;
    }

    it.each([true, false])('refuses a forced removal (nested commits: %s)', async (commit) => {
      const linked = await addLinkedWorktree();
      await nest('sub dir/nested', { root: linked, commit });
      await expectRefused(
        await runToolContract(gitWorktreeTool, {
          path: repo.dir,
          mode: 'remove',
          worktreePath: linked,
          force: true,
        }),
        ['sub dir/nested'],
        linked,
      );
    });

    it('refuses with and without force when a repository was created over tracked files', async () => {
      await repo.commitFile('app/a.txt', 'a\n', 'feat: app');
      const linked = await addLinkedWorktree();
      runGitSync(linked, ['init', '-q', 'app']);
      for (const force of [true, false]) {
        await expectRefused(
          await runToolContract(gitWorktreeTool, {
            path: repo.dir,
            mode: 'remove',
            worktreePath: linked,
            force,
          }),
          ['app'],
          linked,
        );
      }
    });

    it('still removes a worktree whose nested repository is ignored', async () => {
      await ignore('nested');
      const linked = await addLinkedWorktree();
      await nest('nested', { root: linked });
      const res = await runToolContract(gitWorktreeTool, {
        path: repo.dir,
        mode: 'remove',
        worktreePath: linked,
        force: true,
      });
      expect(res.isError).not.toBe(true);
      await expect(fs.stat(linked)).rejects.toThrow();
    });
  });

  describe('nested repositories the operation does not touch', () => {
    /** Adds a submodule `sm` on the current branch. */
    async function addSubmodule(): Promise<void> {
      const source = await createTempGitRepo();
      cleanups.push(source.cleanup);
      repo.git(['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', source.dir, 'sm']);
      repo.git(['commit', '-q', '--no-gpg-sign', '-m', 'chore: add sm']);
    }

    // Git leaves the directory of a submodule the target adds, whatever repository is in it.
    it.each([true, false])('switches to a branch adding it (commits: %s)', async (commit) => {
      repo.git(['checkout', '-q', '-b', 'with-sm']);
      await addSubmodule();
      repo.git(['checkout', '-q', 'main']);
      await fs.rm(path.join(repo.dir, 'sm'), { recursive: true, force: true });
      const dir = await nest('sm', { commit });

      const res = await runToolContract(gitSwitchTool, { path: repo.dir, target: 'with-sm' });
      expect(res.isError).not.toBe(true);
      expect(getRecovery(res)).toEqual([]);
      expect(await fs.readFile(path.join(dir, 'x'), 'utf8')).toBe('nested x\n');
    });

    it('lets a registered submodule through git_reset hard', async () => {
      await addSubmodule();
      const before = repo.git(['rev-parse', 'HEAD~1']).trim();
      await repo.writeFile('README.md', 'edited\n');
      runGitSync(path.join(repo.dir, 'sm'), [
        ...IDENTITY,
        'commit',
        '-q',
        '--allow-empty',
        '--no-gpg-sign',
        '-m',
        'moved',
      ]);
      const same = await runToolContract(gitResetTool, { path: repo.dir, mode: 'hard' });
      expect(same.isError).not.toBe(true);
      const back = await runToolContract(gitResetTool, {
        path: repo.dir,
        mode: 'hard',
        target: before,
      });
      expect(back.isError).not.toBe(true);
      await expect(fs.stat(path.join(repo.dir, 'sm/README.md'))).resolves.toBeDefined();
    });

    it('ignores nested repositories away from the incoming paths', async () => {
      await commitBranch('t', { 'dir/file.txt': 'f\n', 'nested.txt': 'n\n' });
      const beside = await nest('dir/nested');
      const sibling = await nest('nested');
      const res = await runToolContract(gitResetTool, {
        path: repo.dir,
        mode: 'hard',
        target: 't',
      });
      expect(res.isError).not.toBe(true);
      for (const dir of [beside, sibling]) {
        expect(await fs.readFile(path.join(dir, 'x'), 'utf8')).toBe('nested x\n');
      }
    });

    it('captures and updates files this repository already tracks under a directory holding .git', async () => {
      await repo.commitFile('over/a.txt', 'a\n', 'feat: a');
      await commitBranch('t', { 'over/a.txt': 'a2\n', 'over/b.txt': 'b2\n' });
      repo.git(['init', '-q', path.join(repo.dir, 'over')]);
      await repo.writeFile('over/a.txt', 'edited\n');
      await repo.writeFile('over/b.txt', 'untracked\n');

      const res = await runToolContract(gitResetTool, {
        path: repo.dir,
        mode: 'hard',
        target: 't',
      });
      expect(res.isError).not.toBe(true);
      await expect(fs.stat(path.join(repo.dir, 'over/.git'))).resolves.toBeDefined();
      const [capture] = getRecovery(res);
      expect(capture?.paths).toEqual(['over/b.txt']);
      expect(repo.git(['show', `${capture?.hash}:over/a.txt`])).toBe('edited\n');
      expect(repo.git(['show', `${capture?.hash}:over/b.txt`])).toBe('untracked\n');
    });

    it('lets a target that only deletes the path through, since git keeps the directory', async () => {
      await commitBranch('without', { 'other.txt': 'o\n' });
      await repo.commitFile('nested', 'a file\n', 'feat: file');
      await fs.rm(path.join(repo.dir, 'nested'));
      const dir = await nest('nested');
      const res = await runToolContract(gitResetTool, {
        path: repo.dir,
        mode: 'hard',
        target: 'without',
      });
      expect(res.isError).not.toBe(true);
      expect(await fs.readFile(path.join(dir, 'x'), 'utf8')).toBe('nested x\n');
    });
  });
});
