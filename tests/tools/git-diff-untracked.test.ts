/**
 * @fileoverview Real-git tests for `git_diff { includeUntracked: true }` on
 * entries git cannot diff as a plain file: symbolic links (whatever they point
 * to), nested repositories, unreadable and vanished files, unreadable
 * directories, and names `git diff --no-index` or a pathspec reads specially.
 * @module tests/tools/git-diff-untracked.test
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetServerConfig } from '@/config/server-config.js';
import { gitAddTool } from '@/mcp-server/tools/definitions/git-add.tool.js';
import { gitDiffTool } from '@/mcp-server/tools/definitions/git-diff.tool.js';
import { getGitRunner, initGitRunner } from '@/services/git/git-runner.js';
import { diffRepository } from '@/services/git/operations/read/diff-repository.js';
import { resetWorkingDirectory } from '@/services/git/working-directory.js';
import {
  createTempDir,
  createTempGitRepo,
  type TempGitRepo,
  toResolvedRepo,
} from '../helpers/git-test-repo.js';
import { textOf } from '../helpers/tool-result.js';

interface DiffOutput {
  files: Array<{
    binary: boolean;
    change: string;
    deletions: number;
    excluded?: boolean;
    insertions: number;
    path: string;
    truncated?: boolean;
  }>;
  notice?: string;
  patch?: string;
  totals: { deletions: number; files: number; insertions: number };
  truncated?: boolean;
  truncatedFiles?: string[];
}

/** Root reads a mode-000 file, so permission cases cannot be set up under it. */
const isRoot = process.getuid?.() === 0;

/** Names git quotes, or marks with a trailing tab, in a patch header. */
const ODD_NAMES = [
  'plain',
  'sp ace',
  'tab\there',
  'q"uote',
  'sp "q',
  'back\\slash',
  'new\nline',
  'bell\u0007',
  'caf\u00e9',
  '-',
  ':colon',
];

describe('git_diff includeUntracked (real git)', () => {
  let repo: TempGitRepo;
  const cleanups: Array<() => Promise<unknown>> = [];

  beforeAll(async () => {
    await initGitRunner();
  });

  beforeEach(async () => {
    vi.stubEnv('GIT_SIGN_COMMITS', 'false');
    resetServerConfig();
    resetWorkingDirectory();
    repo = await createTempGitRepo();
    await repo.commitFile('d/f.txt', 'f\n', 'feat: add d');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    resetServerConfig();
    resetWorkingDirectory();
    while (cleanups.length > 0) await cleanups.pop()?.();
    await repo.cleanup();
  });

  /** Runs the tool, asserts success, and returns both surfaces. */
  async function diff(
    input: Record<string, unknown> = {},
  ): Promise<{ output: DiffOutput; text: string }> {
    const res = await runToolContract(gitDiffTool, {
      path: repo.dir,
      includeUntracked: true,
      ...input,
    });
    const text = textOf(res);
    expect(res.isError, text).not.toBe(true);
    return { output: res.structuredContent as unknown as DiffOutput, text };
  }

  /** Creates a symbolic link inside the repository. */
  const link = (target: string, name: string) => fs.symlink(target, path.join(repo.dir, name));

  /** Removes a path's permissions until cleanup. */
  async function lock(relPath: string): Promise<void> {
    const full = path.join(repo.dir, relPath);
    await fs.chmod(full, 0o000);
    cleanups.push(() => fs.chmod(full, 0o755));
  }

  /** Runs `before` ahead of the first runner call whose argv matches. */
  function beforeGitCall(
    matches: (args: readonly string[]) => boolean,
    before: () => Promise<void> | void,
  ): void {
    const runner = getGitRunner();
    const exec = runner.exec.bind(runner);
    let done = false;
    vi.spyOn(runner, 'exec').mockImplementation(async (args, options, ctx) => {
      if (!done && matches(args)) {
        done = true;
        await before();
      }
      return await exec(args, options, ctx);
    });
  }

  describe('symbolic links', () => {
    it('shows a link to a directory as the section git shows once it is staged', async () => {
      await link('d', 'ldir');

      const { output, text } = await diff();

      expect(output.files).toEqual([
        { path: 'ldir', change: 'added', insertions: 1, deletions: 0, binary: false },
      ]);
      expect(output.totals).toEqual({ files: 1, insertions: 1, deletions: 0 });
      expect(output.patch).toBe(
        'diff --git a/ldir b/ldir\nnew file mode 120000\nindex 0000000..c59d9b6\n--- /dev/null\n+++ b/ldir\n@@ -0,0 +1 @@\n+d\n\\ No newline at end of file\n',
      );
      expect(output.notice).toBeUndefined();
      expect(output.truncatedFiles).toBeUndefined();
      expect(text).toContain('- `added` `ldir`: +1/-0');
      expect(text).toContain('new file mode 120000');
    });

    it("matches git's staged section for every kind of target", async () => {
      const targets = {
        absolute: path.join(repo.dir, 'd'),
        ends: 'ends\n',
        file: 'd/f.txt',
        lines: 'multi\nline',
        minus: '-- a/x',
        missing: 'no where',
        slash: 'd/',
        unicode: 'caf\u00e9',
      };
      for (const [name, target] of Object.entries(targets)) await link(target, name);

      const { output } = await diff();

      expect(output.files.map((f) => f.path)).toEqual(Object.keys(targets));
      expect(output.files.map((f) => f.insertions)).toEqual([1, 1, 1, 2, 1, 1, 1, 1]);
      repo.git(['add', '-A']);
      expect(output.patch).toBe(repo.git(['diff', '--cached', '--no-color']));
    });

    it('quotes a name as git does, and stages through git_add { patch }', async () => {
      for (const name of ODD_NAMES) await link('d', name);
      await link('ends\n', 't-ends');
      const { output } = await diff();
      expect(output.files.map((f) => f.path).toSorted()).toEqual(
        [...ODD_NAMES, 't-ends'].toSorted(),
      );

      const added = await runToolContract(gitAddTool, { path: repo.dir, patch: output.patch });

      expect(added.isError).not.toBe(true);
      expect(output.patch).toBe(repo.git(['diff', '--cached', '--no-color']));
      const fromPatch = repo.git(['ls-files', '-s', '-z']);
      repo.git(['add', '-A']);
      expect(fromPatch).toBe(repo.git(['ls-files', '-s', '-z']));
    });

    it('follows core.quotePath=false', async () => {
      repo.git(['config', 'core.quotePath', 'false']);
      await link('d', 'caf\u00e9 bar');

      const { output } = await diff();

      expect(output.patch).toContain(
        'diff --git a/caf\u00e9 bar b/caf\u00e9 bar\nnew file mode 120000\n',
      );
      expect(output.patch).toContain('+++ b/caf\u00e9 bar\t\n');
    });

    it('counts link lines without a patch under detail: "files"', async () => {
      await link('d', 'ldir');
      await link('multi\nline', 'two');

      const { output } = await diff({ detail: 'files' });

      expect(output.files.map((f) => [f.path, f.insertions])).toEqual([
        ['ldir', 1],
        ['two', 2],
      ]);
      expect(output.patch).toBeUndefined();
    });

    it('reads a link to a named pipe without waiting on the pipe', async () => {
      execFileSync('mkfifo', [path.join(repo.dir, 'pipe')]);
      await link('pipe', 'lpipe');

      const { output } = await diff();

      expect(output.files.map((f) => f.path)).toEqual(['lpipe']);
      expect(output.patch).toContain('+pipe\n');
    });

    it('omits a link section that does not fit maxBytes, and a generated lock file link', async () => {
      await repo.writeFile('a.txt', `${'a'.repeat(900)}\n`);
      await link('d', 'flake.lock');
      await link('d', 'ldir');

      const { output } = await diff({ maxBytes: 1024 });

      expect(output.truncatedFiles).toEqual(['ldir']);
      expect(output.files.find((f) => f.path === 'ldir')).toMatchObject({ truncated: true });
      expect(output.files.find((f) => f.path === 'flake.lock')).toMatchObject({ excluded: true });
      expect(output.patch).not.toContain('120000');
    });

    it('shows a link leaving GIT_BASE_DIR by its text, and still refuses it as a paths entry', async () => {
      const outside = await createTempDir('git-mcp-outside-');
      cleanups.push(outside.cleanup);
      await fs.writeFile(path.join(outside.dir, 'secret.txt'), 'outside contents\n');
      await link(outside.dir, 'out-dir');
      await link(path.join(outside.dir, 'secret.txt'), 'out-file');
      await repo.writeFile(':colon', 'c\n');
      vi.stubEnv('GIT_BASE_DIR', repo.dir);
      resetServerConfig();

      const { output } = await diff();

      expect(output.files.map((f) => f.path).toSorted()).toEqual([':colon', 'out-dir', 'out-file']);
      expect(output.patch).toContain(`+${outside.dir}\n`);
      expect(output.patch).not.toContain('outside contents');

      const refused = await runToolContract(gitDiffTool, {
        path: repo.dir,
        includeUntracked: true,
        paths: ['out-file'],
      });
      expect(refused.structuredContent).toMatchObject({
        error: { data: { reason: 'outside_base_dir' } },
      });
    });
  });

  describe('nested repositories', () => {
    it('lists one with a notice naming the path that shows its changes', async () => {
      const nested = path.join(repo.dir, 'n\u00e9sted repo');
      await fs.mkdir(nested);
      repo.git(['init', '-q', nested]);
      await fs.writeFile(path.join(nested, 'inner.txt'), 'inner\n');

      const { output, text } = await diff();

      const notice = `"n\u00e9sted repo/" is a nested repository, listed without its contents. Call git_diff with path "${nested}" to see its changes.`;
      expect(output.files).toEqual([
        { path: 'n\u00e9sted repo/', change: 'added', insertions: 0, deletions: 0, binary: false },
      ]);
      expect(output.patch).toBe('');
      expect(output.notice).toBe(notice);
      expect(output.truncatedFiles).toBeUndefined();
      expect(text).toContain('is a nested repository, listed without its contents');

      const inside = await runToolContract(gitDiffTool, { path: nested, includeUntracked: true });
      expect(inside.structuredContent).toMatchObject({ files: [{ path: 'inner.txt' }] });
    });

    it('covers a .git file, several at once, and a spent byte budget or file cap', async () => {
      const outer = path.join(repo.dir, 'z-dir');
      repo.git(['init', '-q', outer]);
      await fs.mkdir(path.join(repo.dir, 'z-file'));
      await fs.writeFile(path.join(repo.dir, 'z-file', '.git'), `gitdir: ${outer}/.git\n`);
      await repo.writeFile('big.txt', `${'b'.repeat(2000)}\n`);

      const { output } = await diff({ maxBytes: 1024 });

      expect(output.truncatedFiles).toEqual(['big.txt']);
      expect(output.files.map((f) => [f.path, f.truncated])).toEqual([
        ['big.txt', true],
        ['z-dir/', undefined],
        ['z-file/', undefined],
      ]);
      expect(output.notice).toContain(
        `The 2 paths ending in "/" are nested repositories, listed without their contents. Call git_diff with path set to one, such as "${outer}", to see its changes.`,
      );
      expect(output.notice).toContain('maxBytes');
    });
  });

  describe('entries git cannot read', () => {
    it.skipIf(isRoot)(
      'lists an unreadable file with the reason and still diffs the rest',
      async () => {
        await repo.writeFile('a.txt', 'a\n');
        await repo.writeFile('locked.txt', 'secret\n');
        await repo.writeFile('z.txt', 'z\n');
        await lock('locked.txt');

        for (const detail of ['patch', 'files']) {
          const { output, text } = await diff({ detail });

          expect(output.files.map((f) => [f.path, f.insertions])).toEqual([
            ['a.txt', 1],
            ['locked.txt', 0],
            ['z.txt', 1],
          ]);
          expect(output.totals).toEqual({ files: 3, insertions: 2, deletions: 0 });
          expect(output.notice).toBe(
            '1 untracked file could not be diffed, so its line counts or hunks are missing: "locked.txt" (open("locked.txt"): Permission denied).',
          );
          expect(text).toContain('could not be diffed');
          if (detail === 'patch') {
            expect(output.patch).toContain('+++ b/a.txt');
            expect(output.patch).toContain('+++ b/z.txt');
            expect(output.patch).not.toContain('locked.txt');
          }
        }
      },
    );

    it.skipIf(isRoot)('names a directory git could not open', async () => {
      await repo.writeFile('sealed/x.txt', 'x\n');
      await lock('sealed');

      const { output } = await diff();

      expect(output.files).toEqual([]);
      expect(output.notice).toBe(
        'No differences in working tree vs index. Untracked files under "sealed/" (Permission denied) are not listed, because git could not open the directory.',
      );

      // The other side: nothing unreadable where the pathspec looks, so nothing to report.
      await repo.writeFile('open/y.txt', 'y\n');
      const scoped = await diff({ paths: ['open'] });
      expect(scoped.output.files.map((f) => f.path)).toEqual(['open/y.txt']);
      expect(scoped.output.notice).toBeUndefined();
    });

    it.skipIf(isRoot)('says when tracked changes under a directory could not be read', async () => {
      await repo.commitFile('sealed/deep/t.txt', 'one\n', 'feat: tracked under sealed');
      await repo.commitFile('top.txt', 'one\n', 'feat: tracked at the top');
      await repo.writeFile('sealed/deep/t.txt', 'two\n');
      await repo.writeFile('top.txt', 'two\n');
      await lock('sealed/deep');
      const unread =
        'git could not read everything under "sealed/deep/" (Permission denied), so changes there may be missing or shown as deletions.';

      // git leaves the file out here, and lists it as deleted against a commit.
      const tracked = await diff({ includeUntracked: false });
      expect(tracked.output.files.map((f) => f.path)).toEqual(['top.txt']);
      expect(tracked.output.notice).toBe(unread);
      expect(tracked.text).toContain('could not read everything under');
      const sinceHead = await diff({ includeUntracked: false, base: 'HEAD', detail: 'files' });
      expect(sinceHead.output.files.map((f) => [f.path, f.change])).toEqual([
        ['sealed/deep/t.txt', 'deleted'],
        ['top.txt', 'modified'],
      ]);
      expect(sinceHead.output.notice).toBe(unread);

      // The other side: neither comparison looks under the directory.
      for (const input of [{ staged: true }, { paths: ['top.txt'] }]) {
        const { output } = await diff({ includeUntracked: false, ...input });
        expect(output.notice ?? '').not.toContain('could not read');
      }
    });

    it.each(['--numstat', '-U3'])(
      'lists a file deleted after the listing, before the %s read',
      async (flag) => {
        await repo.writeFile('gone.txt', 'gone\n');
        await repo.writeFile('kept.txt', 'kept\n');
        beforeGitCall(
          (args) =>
            args.includes('--no-index') && args.includes(flag) && args.at(-1) === 'gone.txt',
          () => fs.rm(path.join(repo.dir, 'gone.txt')),
        );

        const { output } = await diff();

        expect(output.files.map((f) => f.path)).toEqual(['gone.txt', 'kept.txt']);
        expect(output.patch).toContain('+kept');
        expect(output.patch).not.toContain('gone.txt');
        expect(output.notice).toContain('1 untracked file could not be diffed');
        expect(output.notice).toContain('"gone.txt" (');
      },
    );

    it('lists a file replaced by a named pipe after the listing without opening it', async () => {
      await repo.writeFile('swap', 'x\n');
      await repo.writeFile('also-gone', 'x\n');
      const runner = getGitRunner();
      const exec = runner.exec.bind(runner);
      vi.spyOn(runner, 'exec').mockImplementation(async (args, options, ctx) => {
        const res = await exec(args, options, ctx);
        if (args[0] === 'ls-files') {
          await fs.rm(path.join(repo.dir, 'swap'));
          await fs.rm(path.join(repo.dir, 'also-gone'));
          execFileSync('mkfifo', [path.join(repo.dir, 'swap')]);
        }
        return res;
      });

      const { output } = await diff();

      expect(output.notice).toBe(
        '2 untracked files could not be diffed, so their line counts or hunks are missing: "also-gone" (no such file), "swap" (not a regular file or symbolic link).',
      );
    });

    it('lists a file whose required clean filter fails', async () => {
      repo.git(['config', 'filter.bad.clean', 'exit 3']);
      repo.git(['config', 'filter.bad.required', 'true']);
      await repo.commitFile('.gitattributes', '*.lf filter=bad\n', 'chore: attributes');
      await repo.writeFile('a.lf', 'a\n');
      await repo.writeFile('b.txt', 'b\n');

      const { output } = await diff();

      expect(output.files.map((f) => f.path)).toEqual(['a.lf', 'b.txt']);
      expect(output.patch).toContain('+b\n');
      expect(output.notice).toContain('"a.lf" (');
      expect(output.notice).toContain('filter');
    });

    it('still fails the call on a timeout and on cancellation', async () => {
      repo.git(['config', 'filter.slow.clean', 'sleep 30']);
      await repo.commitFile('.gitattributes', '*.slow filter=slow\n', 'chore: attributes');
      await repo.writeFile('a.slow', 'a\n');
      vi.stubEnv('GIT_MAX_COMMAND_TIMEOUT_MS', '1000');
      resetServerConfig();

      const timedOut = await runToolContract(gitDiffTool, {
        path: repo.dir,
        includeUntracked: true,
      });
      expect(timedOut.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.Timeout },
      });

      const controller = new AbortController();
      beforeGitCall(
        (args) => args.includes('--no-index'),
        () => controller.abort(),
      );
      await expect(
        diffRepository(
          toResolvedRepo(repo),
          { includeUntracked: true },
          createMockContext({ signal: controller.signal }),
        ),
      ).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    });
  });

  it('truncates a file whose patch overruns the output buffer instead of failing', async () => {
    vi.stubEnv('GIT_MAX_BUFFER_SIZE_MB', '1');
    resetServerConfig();
    // Each newline costs two patch bytes, so the file fits maxBytes and its patch does not fit the buffer.
    await repo.writeFile('newlines.txt', '\n'.repeat(530_000));

    const { diff: output } = await diffRepository(
      toResolvedRepo(repo),
      { includeUntracked: true, maxBytes: 1_048_576 },
      createMockContext(),
    );

    expect(output.files).toEqual([
      {
        path: 'newlines.txt',
        change: 'added',
        insertions: 530_000,
        deletions: 0,
        binary: false,
        truncated: true,
      },
    ]);
    expect(output.truncatedFiles).toEqual(['newlines.txt']);
  });

  it('matches the staged section for regular, empty, binary, and specially named files', async () => {
    await repo.writeFile('text.txt', 'one\ntwo');
    await repo.writeFile('empty.txt', '');
    await repo.writeFile('bin.dat', 'a\0b');
    await repo.writeFile('-', 'dash\n+++ b/./-\n');
    await repo.writeFile(':colon', 'colon\n');
    await repo.writeFile('sp ace', 'space\n');
    await repo.writeFile('caf\u00e9', 'e\n');

    const { output } = await diff();

    repo.git(['add', '-A']);
    const sections = (patch: string) => patch.split(/^(?=diff --git )/m).toSorted();
    expect(sections(output.patch ?? '')).toEqual(
      sections(repo.git(['diff', '--cached', '--no-color'])),
    );
    expect(output.files.find((f) => f.path === 'bin.dat')?.binary).toBe(true);
    expect(output.notice).toBeUndefined();
  });
});
