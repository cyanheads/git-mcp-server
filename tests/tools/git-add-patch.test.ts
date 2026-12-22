/**
 * @fileoverview Real-git tests for `git_add { patch }`: a patch git reads is
 * applied as sent, one it cannot read is retried with a final newline and
 * recomputed hunk counts, and the two failure reasons stay apart.
 * @module tests/tools/git-add-patch.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetServerConfig } from '@/config/server-config.js';
import { gitAddTool } from '@/mcp-server/tools/definitions/git-add.tool.js';
import { gitDiffTool } from '@/mcp-server/tools/definitions/git-diff.tool.js';
import { initGitRunner } from '@/services/git/git-runner.js';
import { resetWorkingDirectory } from '@/services/git/working-directory.js';
import { createTempGitRepo, type TempGitRepo } from '../helpers/git-test-repo.js';

const FIVE = 'line 5';
const THIRTY = 'line 30';

/** 40 numbered lines with the named ones replaced. */
const fileWith = (changes: Record<string, string> = {}): string =>
  Array.from({ length: 40 }, (_, i) => `line ${i + 1}`)
    .map((line) => `${changes[line] ?? line}\n`)
    .join('');

const FIRST_HUNK_STAGED = fileWith({ [FIVE]: 'FIVE' });

describe('git_add patch reading (real git)', () => {
  let repo: TempGitRepo;
  /** `git_diff` output for `f.txt`: a header, a hunk at line 5, and a hunk at line 30. */
  let full: string;
  /** The header and first hunk, ending in a newline. */
  let firstHunk: string;

  beforeAll(async () => {
    await initGitRunner();
  });

  beforeEach(async () => {
    resetServerConfig();
    resetWorkingDirectory();
    repo = await createTempGitRepo();
    await repo.commitFile('f.txt', fileWith(), 'feat: f');
    await repo.commitFile('g.txt', 'a\nb\nc\n', 'feat: g');
    await repo.writeFile('f.txt', fileWith({ [FIVE]: 'FIVE', [THIRTY]: 'THIRTY' }));
    const diff = await runToolContract(gitDiffTool, { path: repo.dir });
    full = (diff.structuredContent as { patch: string }).patch;
    firstHunk = full.slice(0, full.indexOf('@@ -27'));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    resetServerConfig();
    resetWorkingDirectory();
    await repo.cleanup();
  });

  const stage = (patch: string) => runToolContract(gitAddTool, { path: repo.dir, patch });
  const staged = (file = 'f.txt') => repo.git(['show', `:${file}`]);
  const expectStaged = async (patch: string, content: string) => {
    const result = await stage(patch);
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    expect(staged()).toBe(content);
    return result;
  };
  const expectRefused = async (patch: string, reason: string, code: JsonRpcErrorCode) => {
    const result = await stage(patch);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ error: { code, data: { reason } } });
    expect(repo.git(['diff', '--cached', '--name-only'])).toBe('');
    return result;
  };

  /** Both working files changed, as one patch. */
  const twoFilePatch = async (): Promise<string> => {
    await repo.writeFile('g.txt', 'a\nB\nc\n');
    return repo.git(['diff']);
  };

  describe('stages a patch git cannot read as sent', () => {
    it('without its final newline', async () => {
      const result = await expectStaged(firstHunk.trimEnd(), FIRST_HUNK_STAGED);
      expect(result.structuredContent).toMatchObject({
        staged: [{ path: 'f.txt', change: 'modified' }],
        unstagedRemaining: 1,
      });
      expect(JSON.stringify(result.content)).toContain('f.txt');
    });

    it.each([
      ['too high', '-2,9 +2,9'],
      ['too low on one side', '-2,7 +2,6'],
      ['too low on both sides', '-2,3 +2,3'],
    ])('with hunk counts %s', async (_, header) => {
      const patch = firstHunk.replace('-2,7 +2,7', header);
      expect(patch).not.toBe(firstHunk);
      await expectStaged(patch, FIRST_HUNK_STAGED);
    });

    it('with wrong counts and no final newline, or an extra blank line at the end', async () => {
      const patch = firstHunk.replace('-2,7 +2,7', '-2,9 +2,9');
      await expectStaged(patch.trimEnd(), FIRST_HUNK_STAGED);
      repo.git(['reset', '-q']);
      await expectStaged(`${patch}\n`, FIRST_HUNK_STAGED);
    });

    it('with a line trimmed out of a hunk that is not the last', async () => {
      const everything = fileWith({ [FIVE]: 'FIVE', [THIRTY]: 'THIRTY' });
      await expectStaged(full.replace(' line 8\n', ''), everything);
      expect(repo.git(['diff', '--name-only'])).toBe('');
    });

    it('spanning files set apart by a blank line, with or without wrong counts', async () => {
      const patch = (await twoFilePatch()).replace('\ndiff --git a/g', '\n\ndiff --git a/g');
      expect(patch).toContain('\n\ndiff --git a/g');
      for (const broken of [patch.trimEnd(), patch.replace('-2,7 +2,7', '-2,9 +2,9')]) {
        await expectStaged(broken, fileWith({ [FIVE]: 'FIVE', [THIRTY]: 'THIRTY' }));
        expect(staged('g.txt')).toBe('a\nB\nc\n');
        repo.git(['reset', '-q']);
      }
    });

    it('that only changes a file mode, without its final newline', async () => {
      await expectStaged(
        'diff --git a/g.txt b/g.txt\nold mode 100644\nnew mode 100755',
        fileWith(),
      );
      expect(repo.git(['ls-files', '--stage', 'g.txt'])).toMatch(/^100755 /);
    });
  });

  describe('applies a patch git reads exactly as sent', () => {
    it('with trailing blank lines', async () => {
      await expectStaged(`${firstHunk}\n`, FIRST_HUNK_STAGED);
      repo.git(['reset', '-q']);
      await expectStaged(`${firstHunk}\n\n`, FIRST_HUNK_STAGED);
    });

    it('with a "\\ No newline at end of file" marker, ended by a newline or not', async () => {
      await repo.writeFile('g.txt', 'a\nb\nC');
      const patch = repo.git(['diff', 'g.txt']);
      expect(patch).toContain('\\ No newline at end of file');
      for (const sent of [patch, patch.trimEnd()]) {
        await expectStaged(sent, fileWith());
        expect(staged('g.txt')).toBe('a\nb\nC');
        repo.git(['reset', '-q']);
      }
    });

    it('spanning several files', async () => {
      await expectStaged(await twoFilePatch(), fileWith({ [FIVE]: 'FIVE', [THIRTY]: 'THIRTY' }));
      expect(staged('g.txt')).toBe('a\nB\nc\n');
    });
  });

  it('refuses a readable patch whose context differs, with exact or wrong counts, as patch_does_not_apply', async () => {
    const mismatch = firstHunk.replace(' line 6', ' not line 6');
    for (const patch of [
      mismatch,
      mismatch.trimEnd(),
      mismatch.replace('-2,7 +2,7', '-2,9 +2,9'),
      firstHunk.replaceAll('f.txt', 'missing.txt'),
    ]) {
      const refused = await expectRefused(patch, 'patch_does_not_apply', JsonRpcErrorCode.Conflict);
      expect(JSON.stringify(refused.content)).toContain('match the content already in the index');
    }
  });

  it('keeps patch_does_not_apply for a patch git reads and refuses for its path', async () => {
    const outside =
      'diff --git a/../x b/../x\nnew file mode 100644\n--- /dev/null\n+++ b/../x\n@@ -0,0 +1 @@\n+x\n';
    await expectRefused(outside, 'patch_does_not_apply', JsonRpcErrorCode.Conflict);
  });

  it.each([
    ['prose', () => 'please stage the first hunk\n'],
    ['a header with no hunk', () => firstHunk.slice(0, firstHunk.indexOf('@@'))],
    ['a hunk with no header', () => firstHunk.slice(firstHunk.indexOf('@@'))],
    ['a context line without its leading space', () => firstHunk.replace('\n line 6', '\nline 6')],
  ])('refuses %s as patch_malformed', async (_, build) => {
    const refused = await expectRefused(
      build(),
      'patch_malformed',
      JsonRpcErrorCode.ValidationError,
    );
    const text = JSON.stringify(refused.content);
    expect(text).toContain('git cannot read the patch');
    expect(text).toContain('every line starts with a space');
  });
});
