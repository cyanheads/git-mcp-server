/**
 * @fileoverview Real-git tests that a truncation notice from `git_show`,
 * `git_diff`, or `git_changelog_analyze` offers only calls that return what was
 * left out: each case reads the notice, then makes the call it names.
 * @module tests/tools/truncation-notices.test
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetServerConfig } from '@/config/server-config.js';
import { gitChangelogAnalyzeTool } from '@/mcp-server/tools/definitions/git-changelog-analyze.tool.js';
import { gitDiffTool } from '@/mcp-server/tools/definitions/git-diff.tool.js';
import { gitListRefsTool } from '@/mcp-server/tools/definitions/git-list-refs.tool.js';
import { gitShowTool } from '@/mcp-server/tools/definitions/git-show.tool.js';
import { initGitRunner } from '@/services/git/git-runner.js';
import { resetWorkingDirectory } from '@/services/git/working-directory.js';
import { createTempGitRepo, isolatedGitEnv, type TempGitRepo } from '../helpers/git-test-repo.js';
import { type ContractResult, textOf as resultText, structuredOf } from '../helpers/tool-result.js';

const MAX_BYTES = 1_048_576;

/** `bytes` of 100-byte lines, each naming `tag`, so a patch adds about 1% to it. */
function textOf(tag: string, bytes: number): string {
  return `${tag.padEnd(99, '.')}\n`.repeat(Math.ceil(bytes / 100));
}

describe('truncation notices', () => {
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

  interface Result {
    content?: string;
    files: Array<{ path: string; truncated?: boolean }>;
    isError: boolean;
    notice: string;
    patch: string;
    text: string;
    truncated: boolean;
  }

  const read = (res: ContractResult): Result => {
    const sc = structuredOf(res);
    return {
      isError: res.isError === true,
      notice: String(sc.notice ?? ''),
      patch: String(sc.patch ?? ''),
      truncated: sc.truncated === true,
      files: (sc.files ?? []) as Result['files'],
      text: resultText(res),
      ...(sc.content !== undefined ? { content: String(sc.content) } : {}),
    };
  };
  const show = async (args: Record<string, unknown> = {}) =>
    read(await runToolContract(gitShowTool, { path: repo.dir, ...args }));
  const diff = async (args: Record<string, unknown> = {}) =>
    read(await runToolContract(gitDiffTool, { path: repo.dir, ...args }));

  const commitAll = (message: string): string => {
    repo.git(['add', '-A']);
    repo.git(['commit', '-m', message]);
    return repo.git(['rev-parse', 'HEAD']).trim();
  };
  const omittedPaths = (res: Result) => res.files.filter((f) => f.truncated).map((f) => f.path);

  /** A repository whose first commit holds `files`. */
  const rootCommit = async (files: Record<string, string>): Promise<string> => {
    await repo.cleanup();
    repo = await createTempGitRepo({ initialCommit: false });
    for (const [name, content] of Object.entries(files)) await repo.writeFile(name, content);
    return commitAll('feat: everything');
  };

  describe('git_show', () => {
    it('sends a root commit to git_show with filePath and a line range', async () => {
      const files = Object.fromEntries(
        Array.from({ length: 30 }, (_, i) => [
          `f${i}`,
          Array.from({ length: 1500 }, (_, n) => `f${i} line ${n + 1}\n`).join(''),
        ]),
      );
      const hash = await rootCommit(files);

      const res = await show();
      expect(res.truncated).toBe(true);
      expect(res.notice).toBe(
        `Commit patch exceeded maxBytes, and this commit has no parent in this repository to compare with; call git_show with ref: "${hash}", filePath naming an omitted text file, and a startLine/endLine range to read it.`,
      );
      expect(res.text).toContain('has no parent in this repository');

      const [omitted] = omittedPaths(res);
      const followed = await show({ ref: hash, filePath: omitted, startLine: 1, endLine: 2 });
      expect(followed.content).toBe(`${omitted} line 1\n${omitted} line 2\n`);
    });

    it('offers no call when a root commit omitted only a binary file', async () => {
      await rootCommit({ 'a.txt': textOf('a', 2000), 'z.bin': 'z\0z' });
      const whole = await show();
      expect(whole.truncated).toBe(false);

      const cut = await show({ maxBytes: Buffer.byteLength(whole.patch) - 1 });
      expect(omittedPaths(cut)).toEqual(['z.bin']);
      expect(cut.notice).toBe(
        'Commit patch exceeded maxBytes; the omitted files are binary or empty, so they have no text to read.',
      );
    });

    it('keeps pointing at git_diff when every omitted file fits its default budget', async () => {
      await repo.writeFile('a.txt', textOf('a', 60_000));
      await repo.writeFile('b.txt', textOf('b', 60_000));
      commitAll('feat: two files');

      const res = await show();
      expect(omittedPaths(res)).toEqual(['b.txt']);
      expect(res.notice).toBe(
        'Commit patch exceeded maxBytes; call git_diff with paths on the commit parent range to read omitted files.',
      );
      const followed = await diff({ base: 'HEAD~1', head: 'HEAD', paths: ['b.txt'] });
      expect(followed.patch).toContain('+b...');
    });

    it('reads a merge and a stash against the first parent, as its files are', async () => {
      repo.git(['switch', '-c', 'side']);
      await repo.writeFile('a.txt', textOf('a', 30_000));
      await repo.writeFile('b.txt', textOf('b', 90_000));
      commitAll('feat: side');
      repo.git(['switch', 'main']);
      await repo.commitFile('main.txt', 'main\n', 'feat: main');
      repo.git(['merge', '--no-ff', '--no-edit', 'side']);

      const merge = await show();
      expect(omittedPaths(merge)).toEqual(['b.txt']);
      expect(merge.notice).toContain('call git_diff with paths on the commit parent range');
      const mergeFollowed = await diff({ base: 'HEAD~1', head: 'HEAD', paths: ['b.txt'] });
      expect(mergeFollowed.patch).toContain('+b...');

      // A stash commit, built with plumbing: parents are HEAD and an index commit.
      await fs.appendFile(path.join(repo.dir, 'a.txt'), textOf('A', 60_000));
      await fs.appendFile(path.join(repo.dir, 'b.txt'), textOf('B', 60_000));
      const stash = repo.git(['stash', 'create']).trim();
      const stashed = await show({ ref: stash });
      expect(omittedPaths(stashed)).toEqual(['b.txt']);
      const stashFollowed = await diff({ base: `${stash}^`, head: stash, paths: ['b.txt'] });
      expect(stashFollowed.patch).toContain('+B...');
    });

    it('names the git_diff inputs an omitted file needs: maxBytes, a lock file, a rename', async () => {
      await repo.writeFile('c-old.txt', textOf('c', 300_000));
      commitAll('feat: base');
      await repo.writeFile('a.txt', textOf('a', 95_000));
      await repo.writeFile('b.txt', textOf('b', 300_000));
      await repo.writeFile('package-lock.json', textOf('lock', 60_000));
      await fs.rename(path.join(repo.dir, 'c-old.txt'), path.join(repo.dir, 'c-new.txt'));
      await fs.appendFile(path.join(repo.dir, 'c-new.txt'), textOf('added', 5000));
      commitAll('feat: change');

      const res = await show();
      expect(omittedPaths(res).sort()).toEqual(['b.txt', 'c-new.txt', 'package-lock.json']);
      expect(res.notice).toBe(
        'Commit patch exceeded maxBytes; call git_diff with paths on the commit parent range to read omitted files. A patch over 100000 bytes also needs a larger maxBytes there (up to 1048576). A generated lock file also needs excludeGenerated: false. A renamed file needs both its from and its path in paths.',
      );

      const range = { base: 'HEAD~1', head: 'HEAD' };
      expect((await diff({ ...range, paths: ['b.txt'], maxBytes: MAX_BYTES })).patch).toContain(
        '+b...',
      );
      expect(
        (await diff({ ...range, paths: ['package-lock.json'], excludeGenerated: false })).patch,
      ).toContain('+lock...');
      const renamed = await diff({ ...range, paths: ['c-old.txt', 'c-new.txt'] });
      expect(renamed.patch).toContain('rename from c-old.txt');
      expect(renamed.patch).toContain('+added...');
    });

    it.each([100_000, MAX_BYTES])(
      'sends a file whose own patch is over the maximum to git_show at the side holding it (maxBytes %i)',
      async (maxBytes) => {
        await repo.writeFile('gone.txt', textOf('gone', 1_200_000));
        const parent = commitAll('feat: gone');
        await fs.rm(path.join(repo.dir, 'gone.txt'));
        await repo.writeFile('big.txt', textOf('big', 1_200_000));
        const hash = commitAll('feat: replace');

        const res = await show({ maxBytes });
        expect(omittedPaths(res)).toEqual(['big.txt', 'gone.txt']);
        expect(res.notice).toBe(
          `Commit patch exceeded maxBytes. "big.txt" has a patch over the 1048576-byte maximum, so it cannot be returned as a patch; call git_show with ref: "${hash}", filePath: "big.txt", and a startLine/endLine range to read the file. "gone.txt" has a patch over the 1048576-byte maximum, so it cannot be returned as a patch; call git_show with ref: "${parent}", filePath: "gone.txt", and a startLine/endLine range to read the file.`,
        );

        const lastTwo = { startLine: 11_999, endLine: 12_000 };
        const big = await show({ ref: hash, filePath: 'big.txt', ...lastTwo });
        expect(big.content).toBe(textOf('big', 200));
        const gone = await show({ ref: parent, filePath: 'gone.txt', startLine: 1, endLine: 1 });
        expect(gone.content).toBe(textOf('gone', 100));
      },
    );

    it('reads the old side of a large file replaced by a symlink, and the new side of the reverse', async () => {
      const link = path.join(repo.dir, 'n');
      await repo.writeFile('n', textOf('old', 1_200_000));
      const text = commitAll('feat: text');
      await fs.rm(link);
      await fs.symlink('target', link);
      const symlink = commitAll('feat: link');
      await fs.rm(link);
      await repo.writeFile('n', textOf('new', 1_200_000));
      const again = commitAll('feat: text again');

      const at = (ref: string) => `call git_show with ref: "${ref}", filePath: "n", and`;
      expect((await show({ ref: symlink })).notice).toContain(at(text));
      expect((await show({ ref: again })).notice).toContain(at(again));
      expect((await diff({ base: text, head: symlink })).notice).toContain(at(text));

      // In the working tree the link is on disk, and only the index holds the text.
      await fs.rm(link);
      await fs.symlink('target', link);
      expect((await diff()).notice).toContain('call git_show with ref: ":0:n" and');
    });

    it('says a shallow boundary commit has no parent here, as for a root commit', async () => {
      await repo.writeFile('a.txt', textOf('a', 60_000));
      await repo.writeFile('b.txt', textOf('b', 60_000));
      commitAll('feat: two');
      const hash = repo.git(['commit-tree', '-m', 'graft', '-p', 'HEAD', 'HEAD^{tree}']).trim();
      await fs.writeFile(path.join(repo.dir, '.git', 'shallow'), `${hash}\n`);

      const res = await show({ ref: hash });
      expect(res.notice).toContain('this commit has no parent in this repository to compare with');
      const [omitted] = omittedPaths(res);
      const followed = await show({ ref: hash, filePath: omitted, startLine: 1, endLine: 1 });
      expect(followed.content).toBe(textOf('b', 100));
    });

    it('separates omitted files that fit from one that never will', async () => {
      await repo.writeFile('a.txt', textOf('a', 60_000));
      await repo.writeFile('b.txt', textOf('b', 60_000));
      await repo.writeFile('c.txt', textOf('c', 1_200_000));
      const hash = commitAll('feat: mixed');

      expect((await show()).notice).toBe(
        `Commit patch exceeded maxBytes; call git_diff with paths on the commit parent range to read omitted files. "c.txt" has a patch over the 1048576-byte maximum, so it cannot be returned as a patch; call git_show with ref: "${hash}", filePath: "c.txt", and a startLine/endLine range to read the file.`,
      );
    });

    it('names a spec git_show accepts for a path that reads as a flag, and none for one it refuses', async () => {
      await repo.writeFile('-dash.txt', textOf('dash', 1_200_000));
      await repo.writeFile('tab\there.txt', textOf('tab', 1_200_000));
      const hash = commitAll('feat: odd names');

      const { notice } = await show();
      expect(notice).toContain(
        `"-dash.txt" has a patch over the 1048576-byte maximum, so it cannot be returned as a patch; call git_show with ref: "${hash}:-dash.txt" and a startLine/endLine range to read the file.`,
      );
      expect(notice).toContain(
        '"tab\\there.txt" has a patch over the 1048576-byte maximum, so it cannot be returned as a patch.',
      );
      const followed = await show({ ref: `${hash}:-dash.txt`, startLine: 1, endLine: 1 });
      expect(followed.content).toBe(textOf('dash', 100));
    });

    it('offers a next line only when the blob has one', async () => {
      await repo.commitFile('one.txt', 'x'.repeat(5000), 'feat: one line');
      await repo.commitFile('one-nl.txt', `${'x'.repeat(5000)}\n`, 'feat: one ended line');
      await repo.commitFile('two.txt', `${'x'.repeat(5000)}\nsecond`, 'feat: two lines');
      await repo.commitFile('min.js', 'x'.repeat(1_200_000), 'feat: minified');

      for (const filePath of ['one.txt', 'one-nl.txt']) {
        expect((await show({ filePath, maxBytes: 1024 })).notice).toBe(
          'Line 1 exceeded maxBytes and was truncated at a UTF-8 boundary; pass a larger maxBytes up to 1048576 to read more of this line.',
        );
      }
      expect((await show({ filePath: 'min.js', maxBytes: MAX_BYTES })).notice).toBe(
        'Line 1 exceeded the 1048576-byte maxBytes ceiling and was truncated at a UTF-8 boundary; git_show cannot return the rest of it.',
      );

      expect((await show({ filePath: 'two.txt', maxBytes: 1024 })).notice).toContain(
        'or startLine: 2 (with optional endLine) to continue at the next line.',
      );
      expect((await show({ filePath: 'two.txt', startLine: 2 })).content).toBe('second');
      // The caller asked for line 1 alone, so line 2 was not left out.
      expect(
        (await show({ filePath: 'two.txt', startLine: 1, endLine: 1, maxBytes: 1024 })).notice,
      ).not.toContain('startLine');
    });
  });

  describe('git_diff', () => {
    const ISOLATE_OR_RAISE =
      'Patch reached maxBytes and omitted whole files listed in truncatedFiles; call git_diff with paths to isolate one file, or raise maxBytes (up to 1048576).';
    const DIRECT = (name: string) =>
      `"${name}" has a patch over the 1048576-byte maximum, so it cannot be returned as a patch; read the file directly, or use detail: "files" for its line counts.`;
    const SHOW = (args: string, name: string) =>
      `"${name}" has a patch over the 1048576-byte maximum, so it cannot be returned as a patch; call git_show with ${args}, and a startLine/endLine range to read the file.`;
    const REACHED = 'Patch reached maxBytes and omitted whole files listed in truncatedFiles.';
    const REACHED_MAX =
      'Patch reached the maximum maxBytes limit and omitted whole files listed in truncatedFiles.';

    it('keeps its wording where isolating one file, or raising maxBytes, works', async () => {
      await repo.writeFile('a.txt', textOf('a', 60_000));
      await repo.writeFile('b.txt', textOf('b', 60_000));
      commitAll('feat: two');
      const range = { base: 'HEAD~1', head: 'HEAD' };

      const res = await diff(range);
      expect(res.notice).toBe(ISOLATE_OR_RAISE);
      expect((await diff({ ...range, paths: ['b.txt'] })).patch).toContain('+b...');
      expect((await diff({ ...range, maxBytes: MAX_BYTES })).truncated).toBe(false);

      await repo.writeFile('a.txt', textOf('A', 700_000));
      await repo.writeFile('b.txt', textOf('B', 700_000));
      commitAll('feat: larger');
      expect((await diff({ ...range, maxBytes: MAX_BYTES })).notice).toBe(
        'Patch reached the maximum maxBytes limit and omitted whole files listed in truncatedFiles; call git_diff with paths to isolate one file, or use detail: "files".',
      );
      const isolated = await diff({ ...range, paths: ['b.txt'], maxBytes: MAX_BYTES });
      expect(isolated.patch).toContain('+B...');
    });

    it('drops the step that would not help: isolating a lone file, or raising alone', async () => {
      const range = { base: 'HEAD~1', head: 'HEAD' };
      await repo.writeFile('a.txt', textOf('a', 300_000));
      commitAll('feat: one');
      expect((await diff(range)).notice).toBe(
        'Patch reached maxBytes and omitted whole files listed in truncatedFiles; raise maxBytes (up to 1048576).',
      );
      expect((await diff({ ...range, maxBytes: MAX_BYTES })).truncated).toBe(false);

      // Untracked files stop at the first that overflows, which a.txt does at any budget.
      await repo.writeFile('u1.txt', textOf('u1', 1_200_000));
      await repo.writeFile('u2.txt', textOf('u2', 50_000));
      const untracked = await diff({ includeUntracked: true });
      expect(omittedPaths(untracked)).toEqual(['u1.txt', 'u2.txt']);
      expect(untracked.notice).toBe(
        `Patch reached maxBytes and omitted whole files listed in truncatedFiles; call git_diff with paths to isolate one file, or use detail: "files". ${DIRECT('u1.txt')}`,
      );
      expect(omittedPaths(await diff({ includeUntracked: true, maxBytes: MAX_BYTES }))).toEqual([
        'u1.txt',
        'u2.txt',
      ]);
      expect((await diff({ includeUntracked: true, paths: ['u2.txt'] })).patch).toContain('+u2...');
    });

    it('asks for both steps when neither alone returns an omitted file', async () => {
      await repo.writeFile('a.txt', textOf('a', 90_000));
      await repo.writeFile('b.txt', textOf('b', 1_000_000));
      commitAll('feat: near the maximum');
      const range = { base: 'HEAD~1', head: 'HEAD' };

      expect((await diff(range)).notice).toBe(
        'Patch reached maxBytes and omitted whole files listed in truncatedFiles; call git_diff with paths to isolate one file and raise maxBytes (up to 1048576).',
      );
      expect(omittedPaths(await diff({ ...range, maxBytes: MAX_BYTES }))).toEqual(['b.txt']);
      expect(omittedPaths(await diff({ ...range, paths: ['b.txt'] }))).toEqual(['b.txt']);
      const both = await diff({ ...range, paths: ['b.txt'], maxBytes: MAX_BYTES });
      expect(both.patch).toContain('+b...');
    });

    it('asks for both names of an omitted rename', async () => {
      await repo.writeFile('b-old.txt', textOf('b', 1_200_000));
      commitAll('feat: base');
      await repo.writeFile('a.txt', textOf('a', 95_000));
      await fs.rename(path.join(repo.dir, 'b-old.txt'), path.join(repo.dir, 'b-new.txt'));
      await fs.appendFile(path.join(repo.dir, 'b-new.txt'), textOf('added', 5000));
      commitAll('feat: rename');
      const range = { base: 'HEAD~1', head: 'HEAD' };

      const res = await diff(range);
      expect(omittedPaths(res)).toEqual(['b-new.txt']);
      expect(res.notice).toBe(
        `${ISOLATE_OR_RAISE} A renamed file needs both its from and its path in paths.`,
      );
      expect((await diff({ ...range, paths: ['b-old.txt', 'b-new.txt'] })).patch).toContain(
        '+added...',
      );
    });

    it('sends an oversized file between two refs to git_show at the side holding it', async () => {
      const first = repo.git(['rev-parse', 'HEAD']).trim();
      await repo.writeFile('big.txt', textOf('big', 1_200_000));
      const second = commitAll('feat: big');

      const added = await diff({
        base: first,
        head: 'main',
        paths: ['big.txt'],
        maxBytes: MAX_BYTES,
      });
      expect(added.notice).toBe(
        `${REACHED_MAX} ${SHOW('ref: "main", filePath: "big.txt"', 'big.txt')}`,
      );
      expect((await diff({ base: first, head: 'main' })).notice).toBe(
        `${REACHED} ${SHOW('ref: "main", filePath: "big.txt"', 'big.txt')}`,
      );
      const followed = await show({ ref: 'main', filePath: 'big.txt', startLine: 2, endLine: 2 });
      expect(followed.content).toBe(textOf('big', 100));

      const deleted = await diff({ base: second, head: first });
      expect(deleted.notice).toBe(
        `${REACHED} ${SHOW(`ref: "${second}", filePath: "big.txt"`, 'big.txt')}`,
      );

      // main deletes the file too, so for main...side only the merge base holds it.
      repo.git(['switch', '-c', 'side']);
      repo.git(['rm', '-q', 'big.txt']);
      repo.git(['commit', '-m', 'feat: drop on side']);
      repo.git(['switch', 'main']);
      repo.git(['rm', '-q', 'big.txt']);
      repo.git(['commit', '-m', 'feat: drop on main']);
      const merged = await diff({ base: 'main', head: 'side', mergeBase: true });
      expect(merged.notice).toBe(
        `${REACHED} ${SHOW(`ref: "${second}", filePath: "big.txt"`, 'big.txt')}`,
      );
    });

    it('resolves the side of a tree, a subtree, and a blob comparison', async () => {
      await repo.writeFile('d/big.txt', textOf('one', 1_200_000));
      commitAll('feat: one');
      await repo.writeFile('d/big.txt', textOf('two', 1_200_000));
      commitAll('feat: two');

      const tree = await diff({ base: 'HEAD~1^{tree}', head: 'HEAD^{tree}' });
      expect(tree.notice).toContain('ref: "HEAD^{tree}", filePath: "d/big.txt"');

      const subtreeSha = repo.git(['rev-parse', 'HEAD:d']).trim();
      const subtree = await diff({ base: 'HEAD~1:d', head: 'HEAD:d' });
      expect(subtree.notice).toContain(`ref: "${subtreeSha}", filePath: "big.txt"`);
      const fromSubtree = await show({
        ref: subtreeSha,
        filePath: 'big.txt',
        startLine: 1,
        endLine: 1,
      });
      expect(fromSubtree.content).toBe(textOf('two', 100));

      const blob = await diff({ base: 'HEAD~1:d/big.txt', head: 'HEAD:d/big.txt' });
      expect(blob.notice).toContain('call git_show with ref: "HEAD:d/big.txt" and a startLine');
    });

    it('sends an oversized working-tree or index file to the file itself', async () => {
      await repo.writeFile('big.txt', textOf('old', 1_200_000));
      commitAll('feat: big');
      await repo.writeFile('big.txt', textOf('new', 1_200_000));

      const expected = `${REACHED} ${DIRECT('big.txt')}`;
      expect((await diff()).notice).toBe(expected);
      expect((await diff({ base: 'HEAD' })).notice).toBe(expected);
      expect((await diff({ paths: ['big.txt'], maxBytes: MAX_BYTES })).notice).toBe(
        `${REACHED_MAX} ${DIRECT('big.txt')}`,
      );
      repo.git(['add', '-A']);
      expect((await diff({ staged: true })).notice).toBe(expected);

      // Staged, then removed from disk: only the index still holds it.
      await fs.rm(path.join(repo.dir, 'big.txt'));
      expect((await diff({ staged: true })).notice).toContain(
        'call git_show with ref: ":0:big.txt" and a startLine/endLine range',
      );
      expect((await show({ ref: ':0:big.txt', startLine: 1, endLine: 1 })).content).toBe(
        textOf('new', 100),
      );
    });

    it('sends an oversized working-tree or index deletion to the side that still holds it', async () => {
      await repo.writeFile('big.txt', textOf('old', 1_200_000));
      commitAll('feat: big');
      await fs.rm(path.join(repo.dir, 'big.txt'));

      expect((await diff()).notice).toContain('ref: ":0:big.txt"');
      expect((await diff({ base: 'main' })).notice).toBe(
        `${REACHED} ${SHOW('ref: "main", filePath: "big.txt"', 'big.txt')}`,
      );
      repo.git(['add', '-A']);
      expect((await diff({ staged: true })).notice).toBe(
        `${REACHED} ${SHOW('ref: "HEAD", filePath: "big.txt"', 'big.txt')}`,
      );
      const followed = await show({ ref: 'HEAD', filePath: 'big.txt', startLine: 1, endLine: 1 });
      expect(followed.content).toBe(textOf('old', 100));
    });

    it('sends an oversized untracked file to the file itself', async () => {
      await repo.writeFile('a.txt', textOf('a', 1_200_000));
      expect((await diff({ includeUntracked: true })).notice).toBe(`${REACHED} ${DIRECT('a.txt')}`);
    });

    it('measures untracked files, whose patch can be far larger than the file', async () => {
      const untracked = { includeUntracked: true };
      // 800 KB of two-byte lines is a 1.2 MB patch; with b.txt first, c.txt is never read.
      await repo.writeFile('b.txt', textOf('b', 200_000));
      await repo.writeFile('c.txt', 'x\n'.repeat(400_000));
      const res = await diff(untracked);
      expect(omittedPaths(res)).toEqual(['b.txt', 'c.txt']);
      expect(res.notice).toBe(
        `Patch reached maxBytes and omitted whole files listed in truncatedFiles; raise maxBytes (up to 1048576). ${DIRECT('c.txt')}`,
      );
      expect((await diff({ ...untracked, maxBytes: MAX_BYTES })).patch).toContain('+b...');

      await repo.writeFile('d.txt', 'small\n');
      expect((await diff(untracked)).notice).toBe(`${ISOLATE_OR_RAISE} ${DIRECT('c.txt')}`);
      expect((await diff({ ...untracked, paths: ['d.txt'] })).patch).toContain('+small');
    });

    it('settles an untracked file beside either limit by its real patch size', async () => {
      const untracked = { includeUntracked: true };
      const RAISE =
        'Patch reached maxBytes and omitted whole files listed in truncatedFiles; raise maxBytes (up to 1048576).';
      await repo.writeFile('a.txt', textOf('a', 150_000));
      // 60 KB of two-byte lines is a 90 KB patch, and 80 KB of them a 120 KB one.
      await repo.writeFile('b.txt', 'x\n'.repeat(30_000));
      expect((await diff(untracked)).notice).toBe(ISOLATE_OR_RAISE);
      expect((await diff({ ...untracked, paths: ['b.txt'] })).truncated).toBe(false);
      await repo.writeFile('b.txt', 'x\n'.repeat(40_000));
      expect((await diff(untracked)).notice).toBe(RAISE);
      expect((await diff({ ...untracked, paths: ['b.txt'] })).truncated).toBe(true);

      // 1 MB of 100-byte lines still fits the maximum, where two-byte lines did not.
      await repo.writeFile('b.txt', textOf('b', 1_000_000));
      expect((await diff(untracked)).notice).toBe(RAISE);
      const largest = await diff({ ...untracked, paths: ['b.txt'], maxBytes: MAX_BYTES });
      expect(largest.truncated).toBe(false);
    });

    it.skipIf(process.platform === 'win32')(
      'sizes an omitted symlink by its own text, never reading what it points to',
      async () => {
        const pipe = path.join(repo.dir, '.git', 'pipe');
        execFileSync('mkfifo', [pipe]);
        await repo.writeFile('a.txt', textOf('a', 5000));
        const link = `z${'l'.repeat(90)}`;
        await fs.symlink(pipe, path.join(repo.dir, link));

        // Opening the pipe would block until the git timeout.
        vi.stubEnv('GIT_MAX_COMMAND_TIMEOUT_MS', '2000');
        resetServerConfig();
        const res = await diff({ includeUntracked: true, maxBytes: 1024 });
        expect(res.isError).toBe(false);
        expect(omittedPaths(res)).toEqual(['a.txt', link]);
        expect(res.notice).toContain('raise maxBytes (up to 1048576).');
      },
    );

    it('counts oversized files past the first few instead of listing every name', async () => {
      for (let i = 1; i <= 7; i += 1) {
        await repo.writeFile(`big${i}.txt`, textOf(`big${i}`, 1_100_000));
      }
      expect((await diff({ includeUntracked: true })).notice).toBe(
        `${REACHED} "big1.txt", "big2.txt", "big3.txt", and 4 more files each have a patch over the 1048576-byte maximum, so they cannot be returned as patches; read the files directly, or use detail: "files" for their line counts.`,
      );
    });
  });

  it('names only read tools, so every notice holds under GIT_READ_ONLY', async () => {
    await repo.writeFile('a.txt', textOf('a', 60_000));
    await repo.writeFile('b.txt', textOf('b', 60_000));
    await repo.writeFile('c.txt', textOf('c', 1_200_000));
    commitAll('feat: mixed');
    const notices = [
      (await show()).notice,
      (await diff({ base: 'HEAD~1', head: 'HEAD' })).notice,
      (await show({ ref: 'HEAD~1' })).notice,
    ].join(' ');
    expect(new Set(notices.match(/git_\w+/g))).toEqual(new Set(['git_diff', 'git_show']));
  });

  describe('git_changelog_analyze', () => {
    const analyze = async (args: Record<string, unknown> = {}) => {
      const res = await runToolContract(gitChangelogAnalyzeTool, {
        path: repo.dir,
        reviewTypes: ['gaps'],
        ...args,
      });
      const sc = structuredOf(res);
      return {
        notice: sc.notice,
        subjects: (sc.commits as Array<{ subject: string }>).map((c) => c.subject),
        commits: sc.commits as Array<{ hash: string; subject: string }>,
        tags: (sc.tags as Array<{ name: string }>).map((t) => t.name),
      };
    };

    /** Adds `count` empty commits `c1`…, each tagged `t1`…, in one git process. */
    const importHistory = (count: number) => {
      const lines: string[] = [];
      for (let i = 1; i <= count; i += 1) {
        lines.push(
          'commit refs/heads/main',
          `committer T <t@example.com> ${1_700_000_000 + i} +0000`,
          `data ${`c${i}`.length}`,
          `c${i}`,
          ...(i === 1 ? ['from refs/heads/main^0'] : []),
          '',
          `reset refs/tags/t${i}`,
          'from refs/heads/main',
          '',
        );
      }
      execFileSync('git', ['fast-import', '--quiet'], {
        cwd: repo.dir,
        env: isolatedGitEnv(),
        input: lines.join('\n'),
      });
    };

    it('below the maximums, offers a higher cap, and a later sinceTag only when one is set', async () => {
      importHistory(5);
      expect((await analyze({ maxCommits: 2, maxTags: 2 })).notice).toBe(
        'Commits capped at maxCommits=2; raise maxCommits or pass sinceTag to inspect more. Tags capped at maxTags=2; raise maxTags to inspect older tags.',
      );

      const since = { sinceTag: 't1', maxCommits: 2 };
      const res = await analyze(since);
      expect(res.subjects).toEqual(['c5', 'c4']);
      expect(res.notice).toBe(
        'Commits capped at maxCommits=2; raise maxCommits, or pass a later tag or commit as sinceTag.',
      );
      const raised = await analyze({ ...since, maxCommits: 4 });
      expect(raised.subjects).toEqual(['c5', 'c4', 'c3', 'c2']);
    });

    it('at the maximums, offers no higher cap and a call that reaches the rest', async () => {
      importHistory(1002);

      const tagNote = 'Tags capped at maxTags=1; raise maxTags to inspect older tags.';
      const since = await analyze({ sinceTag: 't1', maxCommits: 1000, maxTags: 1 });
      expect(since.notice).toBe(
        `Commits capped at maxCommits=1000, the maximum; pass a later tag or commit as sinceTag. ${tagNote}`,
      );
      const later = await analyze({ sinceTag: 't2', maxCommits: 1000, maxTags: 1 });
      expect(later.notice).toBe(tagNote);

      const all = await analyze({ maxCommits: 1000, maxTags: 1000 });
      expect(all.notice).toBe(
        'Commits capped at maxCommits=1000, the maximum; pass an older tag or commit as branch to inspect earlier commits. Tags capped at maxTags=1000, the maximum; call git_list_refs with kind: "tags" to page through every tag.',
      );
      const oldest = all.commits.at(-1);
      expect(oldest?.subject).toBe('c3');
      const earlier = await analyze({ branch: oldest?.hash, maxCommits: 1000 });
      expect(earlier.subjects).toEqual(['c3', 'c2', 'c1', 'chore: initial commit']);

      const seen = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = await runToolContract(gitListRefsTool, {
          path: repo.dir,
          kind: 'tags',
          limit: 500,
          ...(cursor !== undefined ? { cursor } : {}),
        });
        const sc = page.structuredContent as { nextCursor?: string; tags: Array<{ name: string }> };
        for (const tag of sc.tags) seen.add(tag.name);
        cursor = sc.nextCursor;
      } while (cursor !== undefined);
      expect(seen.size).toBe(1002);
      expect(all.tags.every((name) => seen.has(name))).toBe(true);
    });
  });
});
