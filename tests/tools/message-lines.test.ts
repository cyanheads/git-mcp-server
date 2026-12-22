/**
 * @fileoverview Real-git contract tests for message fidelity: every path that
 * creates a tag or commit without an editor stores the message as written,
 * lines starting with `#` included, and concluding a stopped operation removes
 * only the comment block git itself added.
 * @module tests/tools/message-lines.test
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetServerConfig } from '@/config/server-config.js';
import { gitCherryPickTool } from '@/mcp-server/tools/definitions/git-cherry-pick.tool.js';
import { gitCommitTool } from '@/mcp-server/tools/definitions/git-commit.tool.js';
import { gitMergeTool } from '@/mcp-server/tools/definitions/git-merge.tool.js';
import { gitPullTool } from '@/mcp-server/tools/definitions/git-pull.tool.js';
import { gitRebaseTool } from '@/mcp-server/tools/definitions/git-rebase.tool.js';
import { gitRevertTool } from '@/mcp-server/tools/definitions/git-revert.tool.js';
import { gitTagTool } from '@/mcp-server/tools/definitions/git-tag.tool.js';
import { initGitRunner } from '@/services/git/git-runner.js';
import { resetWorkingDirectory } from '@/services/git/working-directory.js';
import { createTempDir, createTempGitRepo, type TempGitRepo } from '../helpers/git-test-repo.js';
import { type ContractResult, structuredOf as structured } from '../helpers/tool-result.js';

/** Author unlike the repository's own identity, with a fixed date and timezone. */
const OTHER_AUTHOR = {
  GIT_AUTHOR_NAME: 'Ada Ünal',
  GIT_AUTHOR_EMAIL: 'ada@example.org',
  GIT_AUTHOR_DATE: '@1000000000 +0530',
};
const OTHER_AUTHOR_LINE = 'Ada Ünal <ada@example.org> 1000000000 +0530';

describe('messages keep the lines git reads as comments (real git)', () => {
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
    cleanups.push(repo.cleanup);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    resetServerConfig();
    resetWorkingDirectory();
    for (const cleanup of cleanups.splice(0)) await cleanup();
  });

  /** The stored message, without the newline `git log` ends its output with. */
  const messageOf = (rev = 'HEAD'): string => repo.git(['log', '-1', '--format=%B', rev]).trimEnd();

  const authorOf = (rev = 'HEAD'): string =>
    repo.git(['log', '-1', '--format=%an <%ae> %ad', '--date=raw', rev]).trim();

  /** Commits `content` at `file` with `message` stored byte for byte, by another author. */
  async function commitVerbatim(file: string, content: string, message: string): Promise<string> {
    await repo.writeFile(file, content);
    repo.git(['add', '--', file]);
    const messageFile = path.join(repo.dir, '.git', 'test-message');
    await fs.writeFile(messageFile, message);
    repo.git(['commit', '--cleanup=verbatim', '-F', messageFile], OTHER_AUTHOR);
    return repo.git(['rev-parse', 'HEAD']).trim();
  }

  async function resolve(file: string, content = 'resolved\n'): Promise<void> {
    await repo.writeFile(file, content);
    repo.git(['add', '--', file]);
  }

  /** Writes a hook that logs its name and arguments, one line per run. */
  async function logHooks(...names: string[]): Promise<() => Promise<string[]>> {
    const log = path.join(repo.dir, '.git', 'hook-log');
    for (const name of names) {
      await fs.writeFile(
        path.join(repo.dir, '.git', 'hooks', name),
        `#!/bin/sh\necho "${name} $2" >> '${log}'\n`,
        { mode: 0o755 },
      );
    }
    return async () => {
      const lines = (await fs.readFile(log, 'utf8')).trim().split('\n');
      return lines.map((line) => line.trim());
    };
  }

  // ==========================================================================
  // Messages stored on creation
  // ==========================================================================
  describe('git_tag', () => {
    const contents = (tag: string): string =>
      repo.git(['for-each-ref', '--format=%(contents)', `refs/tags/${tag}`]).trimEnd();

    it('stores headings and issue references that start a line', async () => {
      const message =
        'Release theme\n\n## Added\n\n- thing one\n\n## Fixed\n\n- #12 thing two\n#34 at line start';
      const res = await runToolContract(gitTagTool, {
        path: repo.dir,
        mode: 'create',
        name: 'v1.0.0',
        message,
      });
      expect(res.isError).not.toBe(true);
      expect(contents('v1.0.0')).toBe(message);
    });

    it('stores a message that is only a heading, and still trims blank lines', async () => {
      await runToolContract(gitTagTool, {
        path: repo.dir,
        mode: 'create',
        name: 'heading',
        message: '# 1.0.0',
      });
      expect(contents('heading')).toBe('# 1.0.0');

      await runToolContract(gitTagTool, {
        path: repo.dir,
        mode: 'create',
        name: 'blanks',
        message: '\n\ntheme  \n\n\n\nbody\n\n\n',
      });
      expect(contents('blanks')).toBe('theme\n\nbody');
    });
  });

  describe.each([
    ['with commit.cleanup unset', undefined],
    ['with commit.cleanup=strip', 'strip'],
  ])('commits created without an editor, %s', (_label, cleanup) => {
    const BODY = '\n\n## Notes\n\n#34 done\n- x';

    beforeEach(() => {
      if (cleanup !== undefined) repo.git(['config', 'commit.cleanup', cleanup]);
    });

    it('git_commit keeps them on a new commit, an amend, a kept message, and a fixup body', async () => {
      const commit = (args: Record<string, unknown>) =>
        runToolContract(gitCommitTool, { path: repo.dir, allowEmpty: true, ...args });

      await commit({ message: `feat: one${BODY}` });
      expect(messageOf()).toBe(`feat: one${BODY}`);
      await commit({ message: `feat: two${BODY}`, amend: true });
      expect(messageOf()).toBe(`feat: two${BODY}`);
      await commit({ amend: true });
      expect(messageOf()).toBe(`feat: two${BODY}`);
      await commit({ fixup: 'HEAD', message: '#35 why' });
      expect(messageOf()).toBe('fixup! feat: two\n\n#35 why');
      await commit({ squash: 'HEAD~1', message: '#36 why' });
      expect(messageOf()).toBe('squash! feat: two\n\n#36 why');
    });

    it('git_merge stores only the caller message, whatever merge.log adds', async () => {
      repo.git(['config', 'merge.log', 'true']);
      repo.git(['checkout', '-b', 'topic']);
      await repo.commitFile('t.txt', 't\n', 'feat: t');
      repo.git(['checkout', 'main']);
      const res = await runToolContract(gitMergeTool, {
        path: repo.dir,
        ref: 'topic',
        fastForward: 'never',
        message: `Merge topic${BODY}`,
      });
      expect(structured(res).result).toBe('merged');
      expect(messageOf()).toBe(`Merge topic${BODY}`);
    });

    it('git_cherry_pick and git_rebase keep them on clean replays', async () => {
      repo.git(['checkout', '-b', 'topic']);
      const t1 = await commitVerbatim('t1.txt', 't1\n', `feat: t1${BODY}\n`);
      const t2 = await commitVerbatim('t2.txt', 't2\n', `feat: t2${BODY}\n`);
      repo.git(['checkout', 'main']);
      await repo.commitFile('m.txt', 'm\n', 'feat: m');

      repo.git(['checkout', '-b', 'picked']);
      await runToolContract(gitCherryPickTool, { path: repo.dir, commits: [t1, t2] });
      expect([messageOf('HEAD~1'), messageOf()]).toEqual([`feat: t1${BODY}`, `feat: t2${BODY}`]);

      repo.git(['checkout', '-b', 'plain', 'topic']);
      await runToolContract(gitRebaseTool, { path: repo.dir, upstream: 'main' });
      expect([messageOf('HEAD~1'), messageOf()]).toEqual([`feat: t1${BODY}`, `feat: t2${BODY}`]);

      repo.git(['checkout', '-b', 'planned', 'topic']);
      await runToolContract(gitRebaseTool, {
        path: repo.dir,
        upstream: 'main',
        plan: [
          { action: 'pick', commit: t1 },
          { action: 'reword', commit: t2, message: `feat: t2 reworded${BODY}` },
        ],
      });
      expect([messageOf('HEAD~1'), messageOf()]).toEqual([
        `feat: t1${BODY}`,
        `feat: t2 reworded${BODY}`,
      ]);
    });

    it('git_pull keeps them on the commits its rebase replays', async () => {
      const remote = await createTempGitRepo({ bare: true });
      cleanups.push(remote.cleanup);
      repo.git(['remote', 'add', 'origin', remote.dir]);
      repo.git(['push', '-u', 'origin', 'main']);
      await repo.commitFile('r.txt', 'r\n', 'feat: remote');
      repo.git(['push']);
      repo.git(['reset', '--hard', 'HEAD~1']);
      await commitVerbatim('l.txt', 'l\n', `feat: local${BODY}\n`);

      const res = await runToolContract(gitPullTool, { path: repo.dir, strategy: 'rebase' });
      expect(structured(res).result).toBe('rebased');
      expect(messageOf()).toBe(`feat: local${BODY}`);
    });

    it('a rebase keeps them on the commits it replays after a stop, continued or skipped', async () => {
      await repo.commitFile('a.txt', 'base\n', 'feat: a');
      repo.git(['checkout', '-b', 'topic']);
      await commitVerbatim('a.txt', 'topic\n', `feat: t1${BODY}\n`);
      await commitVerbatim('t2.txt', 't2\n', `feat: t2${BODY}\n`);
      repo.git(['checkout', 'main']);
      await repo.commitFile('a.txt', 'main\n', 'feat: main a');

      for (const mode of ['continue', 'skip'] as const) {
        repo.git(['checkout', '-B', mode, 'topic']);
        const start = await runToolContract(gitRebaseTool, { path: repo.dir, upstream: 'main' });
        expect(structured(start).result).toBe('conflicts');
        if (mode === 'continue') await resolve('a.txt');
        await runToolContract(gitRebaseTool, { path: repo.dir, mode });
        expect(messageOf()).toBe(`feat: t2${BODY}`);
        if (mode === 'continue') expect(messageOf('HEAD~1')).toBe(`feat: t1${BODY}`);
      }
    });
  });

  describe('cleanup modes the user chose that keep comment lines', () => {
    it('leaves verbatim in force, and a replayed message byte for byte when none is set', async () => {
      const spaced = 'feat: spaced\n\n\n\n#1 body\n';
      repo.git(['checkout', '-b', 'topic']);
      const t1 = await commitVerbatim('t1.txt', 't1\n', spaced);
      repo.git(['checkout', 'main']);
      await repo.commitFile('m.txt', 'm\n', 'feat: m');
      await runToolContract(gitCherryPickTool, { path: repo.dir, commits: [t1] });
      expect(messageOf()).toBe(spaced.trimEnd());

      repo.git(['config', 'commit.cleanup', 'verbatim']);
      await runToolContract(gitCommitTool, { path: repo.dir, allowEmpty: true, message: spaced });
      expect(messageOf()).toBe(spaced.trimEnd());
    });

    it('stores a message past a cut line of its own under commit.cleanup=scissors', async () => {
      repo.git(['config', 'commit.cleanup', 'scissors']);
      const message = `docs: cut lines\n\n# ${'-'.repeat(24)} >8 ${'-'.repeat(24)}\nkept`;
      await runToolContract(gitCommitTool, { path: repo.dir, allowEmpty: true, message });
      expect(messageOf()).toBe(message);
    });
  });

  // ==========================================================================
  // Concluding a stopped operation
  // ==========================================================================
  describe('concluding a stopped operation', () => {
    const NOTES = '\n\n## Notes\n\n#34 done\n- x\n\n# last line';

    /** `topic` holds t1 (edits a.txt) and t2 (edits b.txt); both conflict with `main`. */
    async function buildTopic(tail = NOTES): Promise<[string, string]> {
      await repo.commitFile('a.txt', 'base\n', 'feat: a');
      await repo.commitFile('b.txt', 'base\n', 'feat: b');
      repo.git(['checkout', '-b', 'topic']);
      const t1 = await commitVerbatim('a.txt', 'topic\n', `feat: t1${tail}\n`);
      const t2 = await commitVerbatim('b.txt', 'topic\n', `feat: t2${tail}\n`);
      repo.git(['checkout', 'main']);
      await repo.commitFile('a.txt', 'main\n', 'feat: main a');
      await repo.commitFile('b.txt', 'main\n', 'feat: main b');
      return [t1, t2];
    }

    it.each([
      ['the default', []],
      ['a one-character comment prefix', [['core.commentChar', ';']]],
      ['an automatic comment character', [['core.commentChar', 'auto']]],
      ['the scissors cleanup', [['commit.cleanup', 'scissors']]],
      ['the strip cleanup', [['commit.cleanup', 'strip']]],
    ] as Array<[string, Array<[string, string]>]>)(
      'keeps the caller lines and drops the conflict list with %s',
      async (_label, config) => {
        for (const [key, value] of config) repo.git(['config', key, value]);
        const [t1] = await buildTopic();

        const message = `Merge topic${NOTES}\n; semicolon`;
        const merge = await runToolContract(gitMergeTool, {
          path: repo.dir,
          ref: 'topic',
          message,
        });
        expect(structured(merge).result).toBe('conflicts');
        await resolve('a.txt');
        await resolve('b.txt');
        const merged = await runToolContract(gitMergeTool, { path: repo.dir, mode: 'continue' });
        expect(structured(merged).result).toBe('continued');
        expect(messageOf()).toBe(message);

        repo.git(['reset', '--hard', 'HEAD~1']);
        await runToolContract(gitCherryPickTool, { path: repo.dir, commits: [t1] });
        await resolve('a.txt');
        const picked = await runToolContract(gitCherryPickTool, {
          path: repo.dir,
          mode: 'continue',
        });
        expect(structured(picked)).toMatchObject({
          result: 'continued',
          created: [{ source: t1, hash: structured(picked).head }],
        });
        expect(messageOf()).toBe(`feat: t1${NOTES}`);
        expect(authorOf()).toBe(OTHER_AUTHOR_LINE);
      },
    );

    it('continues a two-commit cherry-pick through two stops, paired with its sources', async () => {
      const [t1, t2] = await buildTopic();
      const start = await runToolContract(gitCherryPickTool, {
        path: repo.dir,
        commits: ['main..topic'],
      });
      expect(structured(start).result).toBe('conflicts');
      await resolve('a.txt');
      const second = await runToolContract(gitCherryPickTool, { path: repo.dir, mode: 'continue' });
      const first = repo.git(['rev-parse', 'HEAD']).trim();
      expect(structured(second)).toMatchObject({
        result: 'conflicts',
        created: [{ source: t1, hash: first }],
      });
      await resolve('b.txt');
      const done = await runToolContract(gitCherryPickTool, { path: repo.dir, mode: 'continue' });
      expect(structured(done)).toMatchObject({
        result: 'continued',
        created: [{ source: t2, hash: structured(done).head }],
      });
      expect([messageOf('HEAD~1'), messageOf()]).toEqual([`feat: t1${NOTES}`, `feat: t2${NOTES}`]);
      expect([authorOf('HEAD~1'), authorOf()]).toEqual([OTHER_AUTHOR_LINE, OTHER_AUTHOR_LINE]);
      await expect(fs.stat(path.join(repo.dir, '.git', 'sequencer'))).rejects.toThrow();
    });

    it('pairs the commits left in a sequence once git_commit concluded the stopped one', async () => {
      const [t1, t2] = await buildTopic();
      await repo.writeFile('b.txt', 'base\n');
      repo.git(['commit', '-am', 'feat: b back to base']);
      await runToolContract(gitCherryPickTool, { path: repo.dir, commits: [t1, t2] });
      await resolve('a.txt');
      await runToolContract(gitCommitTool, { path: repo.dir, message: 'by hand' });
      const res = await runToolContract(gitCherryPickTool, { path: repo.dir, mode: 'continue' });
      expect(structured(res)).toMatchObject({
        result: 'continued',
        created: [{ source: t2, hash: structured(res).head }],
      });
    });

    it('continues a conflicted revert with no conflict list', async () => {
      const [t1] = await buildTopic();
      repo.git(['checkout', 'topic']);
      await repo.commitFile('a.txt', 'later\n', 'feat: later');
      await runToolContract(gitRevertTool, { path: repo.dir, commits: [t1] });
      await resolve('a.txt');
      const res = await runToolContract(gitRevertTool, { path: repo.dir, mode: 'continue' });
      expect(structured(res).result).toBe('continued');
      expect(messageOf()).toBe(`Revert "feat: t1"\n\nThis reverts commit ${t1}.`);
    });

    it('rebases through two stops with messages, authors, and hooks as git runs them', async () => {
      await buildTopic();
      repo.git(['checkout', 'topic']);
      const readLog = await logHooks('pre-commit', 'commit-msg', 'prepare-commit-msg');
      const start = await runToolContract(gitRebaseTool, { path: repo.dir, upstream: 'main' });
      expect(structured(start).result).toBe('conflicts');
      await resolve('a.txt');
      const second = await runToolContract(gitRebaseTool, { path: repo.dir, mode: 'continue' });
      expect(structured(second)).toMatchObject({
        result: 'conflicts',
        step: { current: 2, total: 2 },
      });
      await resolve('b.txt');
      const done = await runToolContract(gitRebaseTool, { path: repo.dir, mode: 'continue' });
      expect(structured(done)).toMatchObject({ result: 'continued', rewritten: 2 });
      expect([messageOf('HEAD~1'), messageOf()]).toEqual([`feat: t1${NOTES}`, `feat: t2${NOTES}`]);
      expect([authorOf('HEAD~1'), authorOf()]).toEqual([OTHER_AUTHOR_LINE, OTHER_AUTHOR_LINE]);
      // `git rebase --continue` commits with --no-verify, which skips pre-commit and commit-msg only.
      expect(await readLog()).toEqual(['prepare-commit-msg message', 'prepare-commit-msg message']);
      expect(repo.git(['reflog', '-3', '--format=%gs', 'HEAD'])).toContain(
        'rebase (continue): feat: t2',
      );
    });

    it('runs the commit hooks on a cherry-pick and merge continue, with the source git reports', async () => {
      const [t1] = await buildTopic();
      const readLog = await logHooks('pre-commit', 'commit-msg', 'prepare-commit-msg');
      const hookRun = ['pre-commit', 'prepare-commit-msg merge', 'commit-msg'];
      await runToolContract(gitCherryPickTool, { path: repo.dir, commits: [t1] });
      await resolve('a.txt');
      await runToolContract(gitCherryPickTool, { path: repo.dir, mode: 'continue' });
      expect(await readLog()).toEqual(hookRun);
      await runToolContract(gitMergeTool, { path: repo.dir, ref: 'topic', message: 'Merge topic' });
      await resolve('a.txt');
      await resolve('b.txt');
      await runToolContract(gitMergeTool, { path: repo.dir, mode: 'continue' });
      expect(await readLog()).toEqual([...hookRun, ...hookRun]);
    });

    it('drops only the block git added when the source message already ends in one', async () => {
      const leftover = '\n\n# Conflicts:\n#\told.txt';
      const [t1] = await buildTopic(leftover);
      await runToolContract(gitCherryPickTool, { path: repo.dir, commits: [t1] });
      await resolve('a.txt');

      // A rejected commit leaves the message as git wrote it, so the retry removes the same block.
      const hook = path.join(repo.dir, '.git', 'hooks', 'pre-commit');
      const pending = await fs.readFile(path.join(repo.dir, '.git', 'MERGE_MSG'), 'utf8');
      await fs.writeFile(hook, '#!/bin/sh\necho no >&2\nexit 1\n', { mode: 0o755 });
      const rejected = await runToolContract(gitCherryPickTool, {
        path: repo.dir,
        mode: 'continue',
      });
      expect(rejected.isError).toBe(true);
      expect(await fs.readFile(path.join(repo.dir, '.git', 'MERGE_MSG'), 'utf8')).toBe(pending);
      await fs.rm(hook);

      await runToolContract(gitCherryPickTool, { path: repo.dir, mode: 'continue' });
      expect(messageOf()).toBe(`feat: t1${leftover}`);

      repo.git(['reset', '--hard', 'HEAD~1']);
      repo.git(['checkout', 'topic']);
      await runToolContract(gitRebaseTool, { path: repo.dir, upstream: 'main' });
      await resolve('a.txt');
      await runToolContract(gitRebaseTool, { path: repo.dir, mode: 'continue' });
      expect(messageOf()).toBe(`feat: t1${leftover}`);
    });

    it('reports hook_rejected for a merge and keeps it continuable with the same message', async () => {
      await buildTopic();
      const message = `Merge topic${NOTES}`;
      await runToolContract(gitMergeTool, { path: repo.dir, ref: 'topic', message });
      await resolve('a.txt');
      await resolve('b.txt');
      const hook = path.join(repo.dir, '.git', 'hooks', 'commit-msg');
      await fs.writeFile(hook, '#!/bin/sh\necho blocked >&2\nexit 1\n', { mode: 0o755 });
      const rejected = await runToolContract(gitMergeTool, { path: repo.dir, mode: 'continue' });
      expect(structured(rejected).error).toMatchObject({
        data: { reason: 'hook_rejected', hookOutput: 'blocked' },
      });
      await fs.rm(hook);
      await runToolContract(gitMergeTool, { path: repo.dir, mode: 'continue' });
      expect(messageOf()).toBe(message);
    });

    it('continues a merge stopped without conflicts, keeping a trailing comment line', async () => {
      repo.git(['checkout', '-b', 'topic']);
      await repo.commitFile('t.txt', 't\n', 'feat: t');
      repo.git(['checkout', 'main']);
      await repo.commitFile('m.txt', 'm\n', 'feat: m');
      const hook = path.join(repo.dir, '.git', 'hooks', 'pre-merge-commit');
      await fs.writeFile(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      const message = 'Merge topic\n\n#34\n#35';
      await runToolContract(gitMergeTool, { path: repo.dir, ref: 'topic', message });
      await fs.rm(hook);
      await runToolContract(gitMergeTool, { path: repo.dir, mode: 'continue' });
      expect(messageOf()).toBe(message);
    });

    it('keeps the bytes of a message in another commit encoding', async () => {
      repo.git(['config', 'i18n.commitEncoding', 'ISO-8859-1']);
      await repo.commitFile('a.txt', 'base\n', 'feat: a');
      repo.git(['checkout', '-b', 'topic']);
      await repo.writeFile('a.txt', 'topic\n');
      repo.git(['add', 'a.txt']);
      const messageFile = path.join(repo.dir, '.git', 'test-message');
      await fs.writeFile(messageFile, Buffer.from('feat: caf\u00e9\n\n#1 na\u00efve\n', 'latin1'));
      repo.git(['commit', '-F', messageFile]);
      const t1 = repo.git(['rev-parse', 'HEAD']).trim();
      repo.git(['checkout', 'main']);
      await repo.commitFile('a.txt', 'main\n', 'feat: main a');
      await runToolContract(gitCherryPickTool, { path: repo.dir, commits: [t1] });
      await resolve('a.txt');
      await runToolContract(gitCherryPickTool, { path: repo.dir, mode: 'continue' });
      expect(repo.git(['log', '-1', '--encoding=UTF-8', '--format=%B']).trimEnd()).toBe(
        'feat: caf\u00e9\n\n#1 na\u00efve',
      );
    });

    it.each([
      [
        'merge',
        gitMergeTool,
        ['merge', 'topic'],
        'Merge topic: \u043f\u0440\u0438\u0432\u0435\u0442',
      ],
      [
        'cherry-pick',
        gitCherryPickTool,
        ['cherry-pick', 'topic'],
        '\u043f\u0440\u0438\u0432\u0435\u0442\n\n#1',
      ],
      [
        'rebase',
        gitRebaseTool,
        ['rebase', 'main', 'topic'],
        '\u043f\u0440\u0438\u0432\u0435\u0442\n\n#1',
      ],
    ] as const)(
      'reads the message of a %s git stopped under a KOI8-R commit encoding',
      async (kind, tool, args, message) => {
        const KOI8_PRIVET = Buffer.from([0xd0, 0xd2, 0xc9, 0xd7, 0xc5, 0xd4]);
        const messageFile = path.join(repo.dir, '.git', 'test-message');
        repo.git(['config', 'i18n.commitEncoding', 'KOI8-R']);
        await repo.commitFile('a.txt', 'base\n', 'feat: a');
        repo.git(['checkout', '-b', 'topic']);
        await resolve('a.txt', 'topic\n');
        await fs.writeFile(messageFile, Buffer.concat([KOI8_PRIVET, Buffer.from('\n\n#1\n')]));
        repo.git(['commit', '-F', messageFile]);
        repo.git(['checkout', 'main']);
        await repo.commitFile('a.txt', 'main\n', 'feat: main a');
        await fs.writeFile(messageFile, Buffer.concat([Buffer.from('Merge topic: '), KOI8_PRIVET]));
        const byHand = kind === 'merge' ? ['merge', '-F', messageFile, 'topic'] : args;
        expect(() => repo.git([...byHand])).toThrow();
        await resolve('a.txt');

        if (kind !== 'rebase') {
          const pendingPath = path.join(repo.dir, '.git', 'MERGE_MSG');
          const pending = await fs.readFile(pendingPath);
          const hook = path.join(repo.dir, '.git', 'hooks', 'commit-msg');
          await fs.writeFile(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
          await runToolContract(tool, { path: repo.dir, mode: 'continue' });
          expect(await fs.readFile(pendingPath)).toEqual(pending);
          await fs.rm(hook);
        }
        await runToolContract(tool, { path: repo.dir, mode: 'continue' });
        expect(repo.git(['log', '-1', '--encoding=UTF-8', '--format=%B']).trimEnd()).toBe(message);
      },
    );

    it.each([
      ['an edit stop', ['rebase', '-i', 'main'], '1s/^pick/edit/'],
      ['a squash', ['rebase', '-i', 'main'], '2s/^pick/squash/'],
      ['a rebase with its own dates', ['rebase', '-i', '--ignore-date', 'main'], ''],
      ['the apply backend', ['rebase', '--apply', 'main'], ''],
    ] as const)(
      "keeps a KOI8-R message when git's own continue finishes %s begun by hand",
      async (_name, args, edit) => {
        const commitKoi8 = async (subject: string, files: Record<string, string>) => {
          for (const [file, content] of Object.entries(files)) await resolve(file, content);
          const messageFile = path.join(repo.dir, '.git', 'test-message');
          const greeting = Buffer.from([0xd0, 0xd2, 0xc9, 0xd7, 0xc5, 0xd4]);
          await fs.writeFile(messageFile, Buffer.concat([Buffer.from(`${subject} `), greeting]));
          repo.git(['commit', '-F', messageFile]);
        };
        repo.git(['config', 'i18n.commitEncoding', 'KOI8-R']);
        await repo.commitFile('a.txt', 'base\n', 'feat: a');
        repo.git(['checkout', '-b', 'topic']);
        await commitKoi8('one', { 'one.txt': '1\n' });
        await commitKoi8('two', { 'a.txt': 'topic\n' });
        await commitKoi8('three', { 'three.txt': '3\n' });
        repo.git(['checkout', 'main']);
        await repo.commitFile('a.txt', 'main\n', 'feat: main a');
        repo.git(['checkout', 'topic']);
        repo.git(['config', 'sequence.editor', edit === '' ? 'true' : `sed -i.bak '${edit}'`]);
        // An edit stop exits 0, a conflict 1.
        if (edit.endsWith('/edit/')) repo.git([...args]);
        else expect(() => repo.git([...args])).toThrow();

        let result: unknown = 'conflicts';
        for (let step = 0; step < 2 && result !== 'continued'; step += 1) {
          await resolve('a.txt', `resolved ${step}\n`);
          const res = await runToolContract(gitRebaseTool, { path: repo.dir, mode: 'continue' });
          result = structured(res).result;
        }
        expect(result).toBe('continued');
        const messages = repo.git(['log', '--encoding=UTF-8', '--format=%B', 'main..topic']);
        for (const subject of ['one', 'two', 'three']) {
          expect(messages).toContain(`${subject} \u043f\u0440\u0438\u0432\u0435\u0442`);
        }
      },
    );

    it("drops git's signature check when continuing the merge of a signed tag", async () => {
      const keys = await createTempDir('git-mcp-tagkey-');
      cleanups.push(keys.cleanup);
      const key = path.join(keys.dir, 'id');
      execFileSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-f', key], { stdio: 'pipe' });
      repo.git(['config', 'gpg.format', 'ssh']);
      repo.git(['config', 'user.signingkey', key]);
      await buildTopic();
      const messageFile = path.join(repo.dir, '.git', 'test-message');
      await fs.writeFile(messageFile, 'v1\n\n## Added\n\n#34 thing\n');
      repo.git(['tag', '-s', '--cleanup=whitespace', '-F', messageFile, 'v1', 'topic']);

      await runToolContract(gitMergeTool, { path: repo.dir, ref: 'v1' });
      const pending = await fs.readFile(path.join(repo.dir, '.git', 'MERGE_MSG'), 'utf8');
      expect(pending).toMatch(/#34 thing\n\n# .+\n/);
      await resolve('a.txt');
      await resolve('b.txt');
      await runToolContract(gitMergeTool, { path: repo.dir, mode: 'continue' });
      expect(messageOf()).toBe("Merge tag 'v1'\n\nv1\n\n## Added\n\n#34 thing");
    });

    it('leaves a commit whose resolution matches HEAD to git, as before', async () => {
      const [t1] = await buildTopic();
      await runToolContract(gitCherryPickTool, { path: repo.dir, commits: [t1] });
      await resolve('a.txt', 'main\n');
      const res = await runToolContract(gitCherryPickTool, { path: repo.dir, mode: 'continue' });
      expect(structured(res)).toMatchObject({ result: 'empty', created: [] });
    });

    it('still rewords a commit whose continue was interrupted after committing it', async () => {
      const [t1, t2] = await buildTopic();
      repo.git(['checkout', 'topic']);
      await runToolContract(gitRebaseTool, {
        path: repo.dir,
        upstream: 'main',
        plan: [
          { action: 'reword', commit: t1, message: '#1 reworded' },
          { action: 'drop', commit: t2 },
        ],
      });
      await resolve('a.txt');
      // Dirties the tree once the pick is committed, so git refuses the rest of the continue.
      await fs.writeFile(
        path.join(repo.dir, '.git', 'hooks', 'post-commit'),
        '#!/bin/sh\nrm "$0"\necho dirty > b.txt\n',
        { mode: 0o755 },
      );
      const interrupted = await runToolContract(gitRebaseTool, {
        path: repo.dir,
        mode: 'continue',
      });
      expect(interrupted.isError).toBe(true);
      expect(messageOf()).toBe(`feat: t1${NOTES}`);

      repo.git(['checkout', '--', 'b.txt']);
      const res = await runToolContract(gitRebaseTool, { path: repo.dir, mode: 'continue' });
      expect(structured(res)).toMatchObject({ result: 'continued', rewritten: 1 });
      expect(messageOf()).toBe('#1 reworded');
    });

    it('keeps the date handling of a rebase started with --ignore-date', async () => {
      await buildTopic();
      repo.git(['checkout', 'topic']);
      expect(() => repo.git(['rebase', '--ignore-date', 'main'])).toThrow();
      await resolve('a.txt');
      await runToolContract(gitRebaseTool, { path: repo.dir, mode: 'continue' });
      expect(authorOf()).toMatch(/^Ada Ünal <ada@example\.org> (?!1000000000 )\d+ [+-]\d{4}$/);
    });
  });

  // ==========================================================================
  // Plan squash without a message
  // ==========================================================================
  describe('a plan squash without message', () => {
    const tail = (n: number): string => `\n\n## H${n}\n\n#${n} body`;

    async function buildStack(): Promise<string[]> {
      await repo.commitFile('s.txt', 'base\n', 'feat: base');
      repo.git(['branch', 'base']);
      const shas: string[] = [];
      for (const n of [1, 2, 3, 4]) {
        shas.push(await commitVerbatim(`f${n}.txt`, `${n}\n`, `feat: ${n}${tail(n)}\n`));
      }
      return shas;
    }

    it.each([
      ['unset', undefined],
      ['strip', 'strip'],
      ['verbatim', 'verbatim'],
    ])('joins the folded messages in order with commit.cleanup %s', async (_label, cleanup) => {
      if (cleanup !== undefined) repo.git(['config', 'commit.cleanup', cleanup]);
      const [c1, c2, c3, c4] = (await buildStack()) as [string, string, string, string];
      const res = await runToolContract(gitRebaseTool, {
        path: repo.dir,
        upstream: 'base',
        plan: [
          { action: 'pick', commit: c1 },
          { action: 'squash', commit: c2 },
          { action: 'fixup', commit: c3 },
          { action: 'squash', commit: c4 },
        ],
      });
      expect(structured(res)).toMatchObject({ result: 'rebased', rewritten: 1 });
      expect(messageOf()).toBe(`feat: 1${tail(1)}\n\nfeat: 2${tail(2)}\n\nfeat: 4${tail(4)}`);
      expect(authorOf()).toBe(OTHER_AUTHOR_LINE);
    });

    it.each(['continue', 'skip'] as const)(
      'still joins the messages on %s when the step that joins them was stopped',
      async (mode) => {
        const [c1, c2, c3, c4] = (await buildStack()) as [string, string, string, string];
        // The first run commits the squash, the second amends it with the joined message.
        const count = path.join(repo.dir, '.git', 'hook-count');
        const hook = path.join(repo.dir, '.git', 'hooks', 'prepare-commit-msg');
        await fs.writeFile(
          hook,
          `#!/bin/sh\necho x >> '${count}'\n[ $(wc -l < '${count}') -ne 2 ]\n`,
          {
            mode: 0o755,
          },
        );
        const stopped = await runToolContract(gitRebaseTool, {
          path: repo.dir,
          upstream: 'base',
          plan: [
            { action: 'pick', commit: c1 },
            { action: 'squash', commit: c2 },
            { action: 'pick', commit: c3 },
            { action: 'pick', commit: c4 },
          ],
        });
        expect(structured(stopped).error).toMatchObject({ data: { reason: 'hook_rejected' } });

        const res = await runToolContract(gitRebaseTool, { path: repo.dir, mode });
        expect(structured(res).error).toBeUndefined();
        expect(messageOf('HEAD~2')).toBe(`feat: 1${tail(1)}\n\nfeat: 2${tail(2)}`);
      },
    );

    it('keeps the messages apart when a commit was stored without a final newline', async () => {
      await repo.commitFile('base.txt', 'base\n', 'feat: base');
      repo.git(['branch', 'base-commit']);
      const one = await commitVerbatim('one.txt', '1\n', 'feat: one (#1)');
      const two = await commitVerbatim('two.txt', '2\n', 'feat: two (#2)');
      await runToolContract(gitRebaseTool, {
        path: repo.dir,
        upstream: 'base-commit',
        plan: [
          { action: 'pick', commit: one },
          { action: 'squash', commit: two },
        ],
      });
      expect(messageOf()).toBe('feat: one (#1)\n\nfeat: two (#2)');
    });

    it('starts from the message a reword or an earlier squash gave, and drops squash! subjects', async () => {
      const [c1, c2, c3, c4] = (await buildStack()) as [string, string, string, string];
      await commitVerbatim('f5.txt', '5\n', 'squash! feat: 4\n\n#5 why\n');
      // The last fold holds comment lines only, which git's own cleanup would leave empty.
      const res = await runToolContract(gitRebaseTool, {
        path: repo.dir,
        upstream: 'base',
        plan: [
          { action: 'reword', commit: c1, message: '#1 reworded\n\nbody' },
          { action: 'squash', commit: c2 },
          { action: 'pick', commit: c3 },
          { action: 'squash', commit: c4, message: '# own message' },
          { action: 'squash', commit: 'HEAD' },
        ],
      });
      expect(structured(res)).toMatchObject({ result: 'rebased', rewritten: 2 });
      expect(messageOf('HEAD~1')).toBe(`#1 reworded\n\nbody\n\nfeat: 2${tail(2)}`);
      expect(messageOf()).toBe('# own message\n\n#5 why');
    });

    describe('when a squash stops on a conflict', () => {
      let start: ContractResult;

      beforeEach(async () => {
        await repo.commitFile('s.txt', 'base\n', 'feat: base');
        repo.git(['checkout', '-b', 'topic']);
        const c1 = await commitVerbatim('f1.txt', '1\n', `feat: 1${tail(1)}\n`);
        const c2 = await commitVerbatim('s.txt', 'topic\n', `feat: 2${tail(2)}\n`);
        const c3 = await commitVerbatim('f3.txt', '3\n', `feat: 3${tail(3)}\n`);
        repo.git(['checkout', 'main']);
        await repo.commitFile('s.txt', 'main\n', 'feat: main');
        repo.git(['checkout', 'topic']);
        start = await runToolContract(gitRebaseTool, {
          path: repo.dir,
          upstream: 'main',
          plan: [
            { action: 'pick', commit: c1 },
            { action: 'squash', commit: c2 },
            { action: 'squash', commit: c3 },
          ],
        });
      });

      it('joins its message once the resolution is continued', async () => {
        expect(structured(start).result).toBe('conflicts');
        await resolve('s.txt');
        const res = await runToolContract(gitRebaseTool, { path: repo.dir, mode: 'continue' });
        expect(structured(res)).toMatchObject({ result: 'continued', rewritten: 1 });
        expect(messageOf()).toBe(`feat: 1${tail(1)}\n\nfeat: 2${tail(2)}\n\nfeat: 3${tail(3)}`);
      });

      it('leaves its message out once the commit is skipped', async () => {
        const res = await runToolContract(gitRebaseTool, { path: repo.dir, mode: 'skip' });
        expect(structured(res)).toMatchObject({ result: 'skipped', rewritten: 1 });
        expect(messageOf()).toBe(`feat: 1${tail(1)}\n\nfeat: 3${tail(3)}`);
      });
    });

    it('continues a conflicted squash whose messages hold comment lines only', async () => {
      await repo.commitFile('s.txt', 'base\n', 'feat: base');
      repo.git(['checkout', '-b', 'topic']);
      const c1 = await commitVerbatim('f1.txt', '1\n', '#1 one\n');
      const c2 = await commitVerbatim('s.txt', 'topic\n', '#2 two\n');
      const c3 = await commitVerbatim('f3.txt', '3\n', '#3 three\n');
      repo.git(['checkout', 'main']);
      await repo.commitFile('s.txt', 'main\n', 'feat: main');
      repo.git(['checkout', 'topic']);
      await runToolContract(gitRebaseTool, {
        path: repo.dir,
        upstream: 'main',
        plan: [
          { action: 'pick', commit: c1 },
          { action: 'squash', commit: c2 },
          { action: 'squash', commit: c3 },
        ],
      });
      await resolve('s.txt');
      const res = await runToolContract(gitRebaseTool, { path: repo.dir, mode: 'continue' });
      expect(structured(res)).toMatchObject({ result: 'continued', rewritten: 1 });
      expect(messageOf()).toBe('#1 one\n\n#2 two\n\n#3 three');
    });

    it('characterization: autosquash keeps the cleanup git gives it, under commit.cleanup=strip too', async () => {
      repo.git(['config', 'commit.cleanup', 'strip']);
      await repo.commitFile('s.txt', 'base\n', 'feat: base');
      repo.git(['branch', 'base']);
      await repo.commitFile('f1.txt', '1\n', 'feat: 1');
      await commitVerbatim('f1.txt', '1b\n', 'squash! feat: 1\n\n#5 why\nplain\n');
      await runToolContract(gitRebaseTool, {
        path: repo.dir,
        upstream: 'base',
        autosquash: true,
      });
      expect(messageOf()).toBe('feat: 1\n\nplain');
    });
  });
});
