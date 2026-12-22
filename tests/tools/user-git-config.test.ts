/**
 * @fileoverview Real-git tests that a tool's result, and the refs and files it
 * changes, follow the call's inputs and not the user's git config: untracked
 * files, root commits, rename following, ref names, text encoding, submodule
 * diffs, color, patch whitespace, merge fast-forward policy, pruning, tag publishing,
 * stacked-branch updates, and submodule recursion.
 * @module tests/tools/user-git-config.test
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetServerConfig } from '@/config/server-config.js';
import { gitAddTool } from '@/mcp-server/tools/definitions/git-add.tool.js';
import { gitCommitTool } from '@/mcp-server/tools/definitions/git-commit.tool.js';
import { gitDiffTool } from '@/mcp-server/tools/definitions/git-diff.tool.js';
import { gitFetchTool } from '@/mcp-server/tools/definitions/git-fetch.tool.js';
import { gitLogTool } from '@/mcp-server/tools/definitions/git-log.tool.js';
import { gitPullTool } from '@/mcp-server/tools/definitions/git-pull.tool.js';
import { gitPushTool } from '@/mcp-server/tools/definitions/git-push.tool.js';
import { gitRebaseTool } from '@/mcp-server/tools/definitions/git-rebase.tool.js';
import { gitResetTool } from '@/mcp-server/tools/definitions/git-reset.tool.js';
import { gitRestoreTool } from '@/mcp-server/tools/definitions/git-restore.tool.js';
import { gitShowTool } from '@/mcp-server/tools/definitions/git-show.tool.js';
import { gitStatusTool } from '@/mcp-server/tools/definitions/git-status.tool.js';
import { gitSwitchTool } from '@/mcp-server/tools/definitions/git-switch.tool.js';
import { gitWorktreeTool } from '@/mcp-server/tools/definitions/git-worktree.tool.js';
import { initGitRunner } from '@/services/git/git-runner.js';
import { resetWorkingDirectory } from '@/services/git/working-directory.js';
import { createTempDir, createTempGitRepo, type TempGitRepo } from '../helpers/git-test-repo.js';
import { successOf as output, textOf } from '../helpers/tool-result.js';

const refNames = (repo: TempGitRepo, pattern: string): string[] =>
  repo
    .git(['for-each-ref', '--format=%(refname)', pattern])
    .split('\n')
    .filter((name) => name.length > 0 && !name.endsWith('/HEAD'));

describe("tool results follow the call, not the user's git config (real git)", () => {
  let repo: TempGitRepo;
  const cleanups: Array<() => Promise<void>> = [];

  const track = async <T extends { cleanup: () => Promise<void> }>(created: Promise<T>) => {
    const value = await created;
    cleanups.push(value.cleanup);
    return value;
  };

  beforeAll(async () => {
    await initGitRunner();
  });

  beforeEach(async () => {
    vi.stubEnv('GIT_SIGN_COMMITS', 'false');
    resetServerConfig();
    resetWorkingDirectory();
    repo = await track(createTempGitRepo());
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    resetServerConfig();
    resetWorkingDirectory();
    while (cleanups.length > 0) await cleanups.pop()?.();
  });

  /** Adds a bare `origin` (or another remote) and pushes `main` to it. */
  const addRemote = async (name = 'origin'): Promise<TempGitRepo> => {
    const remote = await track(createTempGitRepo({ bare: true }));
    repo.git(['remote', 'add', name, remote.dir]);
    repo.git(['push', '-u', name, 'main']);
    return remote;
  };

  /** Clones `remote` into a second working repository that moves it ahead. */
  const cloneOf = async (remote: TempGitRepo): Promise<TempGitRepo> => {
    const other = await track(createTempGitRepo({ initialCommit: false }));
    other.git(['remote', 'add', 'origin', remote.dir]);
    other.git(['fetch', 'origin']);
    other.git(['reset', '--hard', 'origin/main']);
    return other;
  };

  describe('reads', () => {
    it('counts untracked files under status.showUntrackedFiles=no, and still omits them on request', async () => {
      repo.git(['config', 'status.showUntrackedFiles', 'no']);
      await repo.writeFile('new.txt', 'n\n');
      await repo.writeFile('dir/inner.txt', 'i\n');

      const status = await runToolContract(gitStatusTool, { path: repo.dir });
      expect(output(status)).toMatchObject({ isClean: false, untracked: ['dir/', 'new.txt'] });
      expect(textOf(status)).toContain('new.txt');
      expect(
        output(await runToolContract(gitStatusTool, { path: repo.dir, includeUntracked: false })),
      ).toMatchObject({ untracked: [] });
    });

    it('collapses untracked directories under status.showUntrackedFiles=all, as by default', async () => {
      repo.git(['config', 'status.showUntrackedFiles', 'all']);
      await repo.writeFile('dir/inner.txt', 'i\n');
      expect(output(await runToolContract(gitStatusTool, { path: repo.dir }))).toMatchObject({
        untracked: ['dir/'],
      });
    });

    it("reports a root commit's files in show, log, and commit under log.showRoot=false", async () => {
      repo.git(['config', 'log.showRoot', 'false']);
      const rootFile = { path: 'README.md', change: 'added', insertions: 1 };

      expect(
        output(
          await runToolContract(gitShowTool, { path: repo.dir, ref: 'HEAD', detail: 'patch' }),
        ),
      ).toMatchObject({
        files: [rootFile],
        patch: expect.stringContaining('+# Test Repo'),
      });
      expect(
        output(await runToolContract(gitLogTool, { path: repo.dir, detail: 'stat' })),
      ).toMatchObject({ commits: [{ stat: [rootFile] }] });

      const unborn = await track(createTempGitRepo({ initialCommit: false }));
      unborn.git(['config', 'log.showRoot', 'false']);
      await unborn.writeFile('first.txt', 'one\n');
      unborn.git(['add', 'first.txt']);
      expect(
        output(await runToolContract(gitCommitTool, { path: unborn.dir, message: 'feat: first' })),
      ).toMatchObject({ files: [{ path: 'first.txt', change: 'added' }] });
    });

    it.each(['off', 'combined'])(
      "shows a merge's first-parent changes under log.diffMerges=%s",
      async (value) => {
        repo.git(['switch', '-c', 'side']);
        await repo.commitFile('side.txt', 's\n', 'feat: side');
        repo.git(['switch', 'main']);
        repo.git(['merge', '--no-ff', '--no-edit', 'side']);
        repo.git(['config', 'log.diffMerges', value]);
        expect(
          output(await runToolContract(gitShowTool, { path: repo.dir, detail: 'patch' })),
        ).toMatchObject({
          files: [{ path: 'side.txt', change: 'added', insertions: 1 }],
          patch: expect.stringContaining('+s'),
        });
      },
    );

    it('reads commits under i18n.logOutputEncoding=UTF-16', async () => {
      await repo.commitFile('a.txt', 'a\n', 'feat: café');
      repo.git(['config', 'i18n.logOutputEncoding', 'UTF-16']);
      expect(output(await runToolContract(gitLogTool, { path: repo.dir }))).toMatchObject({
        commits: [{ subject: 'feat: café' }, { subject: 'chore: initial commit' }],
      });
    });

    it('follows renames only when asked under log.follow=true', async () => {
      await repo.commitFile('old.txt', 'a\nb\nc\n', 'feat: old');
      repo.git(['mv', 'old.txt', 'new.txt']);
      repo.git(['commit', '--no-gpg-sign', '-m', 'refactor: rename']);
      repo.git(['config', 'log.follow', 'true']);
      const subjects = async (follow: boolean) => {
        const log = await runToolContract(gitLogTool, {
          path: repo.dir,
          paths: ['new.txt'],
          follow,
        });
        return (output(log).commits as Array<{ subject: string }>).map((c) => c.subject);
      };

      expect(await subjects(false)).toEqual(['refactor: rename']);
      expect(await subjects(true)).toEqual(['refactor: rename', 'feat: old']);
    });

    it('names refs in git_show as git_log does under log.decorate=full', async () => {
      repo.git(['config', 'log.decorate', 'full']);
      expect(
        output(await runToolContract(gitShowTool, { path: repo.dir, ref: 'HEAD' })),
      ).toMatchObject({ commit: { refs: ['HEAD -> main'] } });
    });

    it.each(['log', 'diff'])(
      'returns a submodule change as a patch git_add stages under diff.submodule=%s',
      async (format) => {
        const oldPin = '1'.repeat(40);
        const newPin = '2'.repeat(40);
        repo.git(['update-index', '--add', '--cacheinfo', `160000,${oldPin},sm`]);
        repo.git(['commit', '--no-gpg-sign', '-m', 'chore: pin']);
        repo.git(['update-index', '--cacheinfo', `160000,${newPin},sm`]);
        repo.git(['config', 'diff.submodule', format]);

        const diff = output(
          await runToolContract(gitDiffTool, { path: repo.dir, staged: true, paths: ['sm'] }),
        );
        expect(diff.patch).toContain(`+Subproject commit ${newPin}`);
        repo.git(['reset', '-q']);
        output(await runToolContract(gitAddTool, { path: repo.dir, patch: diff.patch }));
        expect(repo.git(['ls-files', '--stage', 'sm'])).toContain(newPin);
      },
    );
  });

  describe('local writes', () => {
    it.each(['error', 'error-all', 'fix'])(
      'stages exactly the patch content under apply.whitespace=%s',
      async (mode) => {
        await repo.commitFile('f.txt', 'one\ntwo\n', 'feat: f');
        await repo.writeFile('f.txt', 'one\ntwo trailing  \n');
        const patch = repo.git(['diff', 'f.txt']);
        repo.git(['config', 'apply.whitespace', mode]);

        output(await runToolContract(gitAddTool, { path: repo.dir, patch }));
        expect(repo.git(['show', ':f.txt'])).toBe('one\ntwo trailing  \n');
      },
    );

    it('commits a non-ASCII message intact under i18n.commitEncoding=ISO-8859-1', async () => {
      await repo.writeFile('a.txt', 'a\n');
      repo.git(['add', 'a.txt']);
      repo.git(['config', 'i18n.commitEncoding', 'ISO-8859-1']);
      expect(
        output(await runToolContract(gitCommitTool, { path: repo.dir, message: 'feat: café' })),
      ).toMatchObject({ commit: { subject: 'feat: café' } });
      expect(repo.git(['log', '-1', '--encoding=utf-8', '--format=%s'])).toBe('feat: café\n');
    });

    it('refuses a plain worktree remove over untracked files under status.showUntrackedFiles=no', async () => {
      const parent = await track(createTempDir());
      const worktree = path.join(parent.dir, 'wt');
      repo.git(['worktree', 'add', '-b', 'side', worktree]);
      repo.git(['config', 'status.showUntrackedFiles', 'no']);
      await fs.writeFile(path.join(worktree, 'notes.txt'), 'keep me\n');

      const removed = await runToolContract(gitWorktreeTool, {
        path: repo.dir,
        mode: 'remove',
        worktreePath: worktree,
      });
      expect(removed.isError).toBe(true);
      expect(await fs.readFile(path.join(worktree, 'notes.txt'), 'utf8')).toBe('keep me\n');
    });

    it('leaves a stacked branch in place on rebase under rebase.updateRefs=true', async () => {
      repo.git(['switch', '-c', 'topic']);
      await repo.commitFile('t1.txt', '1\n', 'feat: t1');
      repo.git(['branch', 'stacked']);
      const stackedTip = repo.git(['rev-parse', 'stacked']);
      await repo.commitFile('t2.txt', '2\n', 'feat: t2');
      repo.git(['switch', 'main']);
      await repo.commitFile('m.txt', 'm\n', 'feat: main');
      repo.git(['switch', 'topic']);
      repo.git(['config', 'rebase.updateRefs', 'true']);

      expect(
        output(
          await runToolContract(gitRebaseTool, {
            path: repo.dir,
            mode: 'start',
            upstream: 'main',
          }),
        ),
      ).toMatchObject({ result: 'rebased' });
      expect(repo.git(['rev-parse', 'stacked'])).toBe(stackedTip);
    });
  });

  describe('git_fetch and git_pull', () => {
    /** One local-only tag plus a tracking ref whose remote branch is gone. */
    const staleRefs = async (remoteName = 'origin') => {
      const remote = await addRemote(remoteName);
      repo.git(['push', remoteName, 'main:gone']);
      repo.git(['fetch', remoteName]);
      remote.git(['branch', '-D', 'gone']);
      repo.git(['tag', 'localonly']);
      return remote;
    };

    const pruneSettings = [
      ['general', 'fetch.prune', 'fetch.pruneTags'],
      ['per-remote', 'remote.origin.prune', 'remote.origin.pruneTags'],
    ] as const;

    it.each(pruneSettings)(
      'prunes nothing it was not asked to with %s prune settings on',
      async (_, prune, pruneTags) => {
        await staleRefs();
        repo.git(['config', prune, 'true']);
        repo.git(['config', pruneTags, 'true']);

        for (const input of [{}, { all: true }, { branch: 'main' }, { tags: true }]) {
          const fetched = await runToolContract(gitFetchTool, { path: repo.dir, ...input });
          expect(output(fetched).updated, JSON.stringify(input)).toEqual([]);
        }
        output(await runToolContract(gitPullTool, { path: repo.dir }));
        expect(refNames(repo, 'refs/remotes')).toEqual([
          'refs/remotes/origin/gone',
          'refs/remotes/origin/main',
        ]);
        expect(refNames(repo, 'refs/tags')).toEqual(['refs/tags/localonly']);

        // prune: true still removes the stale tracking ref, and only that.
        const pruned = await runToolContract(gitFetchTool, { path: repo.dir, prune: true });
        expect(output(pruned).updated).toMatchObject([
          { ref: 'refs/remotes/origin/gone', change: 'deleted' },
        ]);
        expect(refNames(repo, 'refs/tags')).toEqual(['refs/tags/localonly']);
      },
    );

    it('keeps every remote unpruned on all: true, and prunes only tracking refs when asked', async () => {
      await staleRefs('origin');
      await staleRefs('backup').catch(() => undefined);
      for (const name of ['origin', 'backup']) {
        repo.git(['config', `remote.${name}.prune`, 'true']);
        repo.git(['config', `remote.${name}.pruneTags`, 'true']);
      }
      const stale = ['refs/remotes/backup/gone', 'refs/remotes/origin/gone'];

      output(await runToolContract(gitFetchTool, { path: repo.dir, all: true }));
      expect(refNames(repo, 'refs/remotes')).toEqual(expect.arrayContaining(stale));

      const pruned = await runToolContract(gitFetchTool, {
        path: repo.dir,
        all: true,
        prune: true,
      });
      expect(output(pruned).updated).toMatchObject(
        stale.map((ref) => ({ ref, change: 'deleted' })),
      );
      expect(refNames(repo, 'refs/tags')).toEqual(['refs/tags/localonly']);
    });

    it.each(['only', 'false'])('merges diverged histories under merge.ff=%s', async (ff) => {
      const other = await cloneOf(await addRemote());
      await other.commitFile('theirs.txt', 't\n', 'feat: theirs');
      other.git(['push', 'origin', 'main']);
      await repo.commitFile('ours.txt', 'o\n', 'feat: ours');
      repo.git(['config', 'merge.ff', ff]);

      expect(
        output(await runToolContract(gitPullTool, { path: repo.dir, strategy: 'merge' })),
      ).toMatchObject({ result: 'merged', files: ['theirs.txt'] });
      expect(repo.git(['rev-list', '--parents', '-1', 'HEAD']).trim().split(' ')).toHaveLength(3);
    });

    it('fast-forwards an ff-only pull under merge.ff=false', async () => {
      const other = await cloneOf(await addRemote());
      const tip = await other.commitFile('theirs.txt', 't\n', 'feat: theirs');
      other.git(['push', 'origin', 'main']);
      repo.git(['config', 'merge.ff', 'false']);
      expect(output(await runToolContract(gitPullTool, { path: repo.dir }))).toMatchObject({
        result: 'fast-forward',
        head: tip,
      });
    });
  });

  describe("the user's hooks see the user's own settings", () => {
    /** Writes a hook that fails unless `check` holds. */
    const addHook = (name: string, check: string) =>
      fs.writeFile(path.join(repo.dir, '.git/hooks', name), `#!/bin/sh\n${check}\n`, {
        mode: 0o755,
      });
    const CLEAN_TREE = '[ -z "$(git status --porcelain | grep -v "^A ")" ]';

    it('git_commit and git_push pass a clean-tree hook that status.showUntrackedFiles=no satisfies', async () => {
      const remote = await addRemote();
      repo.git(['config', 'status.showUntrackedFiles', 'no']);
      await repo.writeFile('untracked.txt', 'u\n');
      await repo.writeFile('a.txt', 'a\n');
      repo.git(['add', 'a.txt']);
      await addHook('pre-commit', CLEAN_TREE);
      await addHook('pre-push', CLEAN_TREE);

      output(await runToolContract(gitCommitTool, { path: repo.dir, message: 'feat: a' }));
      output(await runToolContract(gitPushTool, { path: repo.dir }));
      expect(remote.git(['rev-parse', 'main'])).toBe(repo.git(['rev-parse', 'HEAD']));
    });

    it('a hook of git_commit that pushes, fetches, rebases, or applies a patch does so by them', async () => {
      const settings = [
        ['push.followTags', 'true'],
        ['fetch.prune', 'true'],
        ['fetch.pruneTags', 'true'],
        ['rebase.updateRefs', 'true'],
        ['apply.whitespace', 'error'],
      ] as const;
      for (const [key, value] of settings) repo.git(['config', key, value]);
      await repo.writeFile('a.txt', 'a\n');
      repo.git(['add', 'a.txt']);
      await addHook(
        'pre-commit',
        settings.map(([key, value]) => `[ "$(git config ${key})" = ${value} ]`).join(' && '),
      );
      output(await runToolContract(gitCommitTool, { path: repo.dir, message: 'feat: a' }));
    });
  });

  it('publishes no tag with tags: none under push.followTags=true, and still follows on request', async () => {
    const remote = await addRemote();
    await repo.commitFile('a.txt', 'a\n', 'feat: a');
    repo.git(['tag', '-a', 'v1', '-m', 'one']);
    repo.git(['config', 'push.followTags', 'true']);

    expect(output(await runToolContract(gitPushTool, { path: repo.dir })).updates).toMatchObject([
      { remoteRef: 'refs/heads/main', result: 'fast-forward' },
    ]);
    expect(refNames(remote, 'refs/tags')).toEqual([]);

    output(await runToolContract(gitPushTool, { path: repo.dir, tags: 'follow' }));
    expect(refNames(remote, 'refs/tags')).toEqual(['refs/tags/v1']);
  });

  it.each(['color.ui', 'color.remote', 'color.advice'])(
    'returns remote messages and git hints without escape codes under %s=always',
    async (key) => {
      const remote = await addRemote();
      await fs.writeFile(
        path.join(remote.dir, 'hooks/pre-receive'),
        '#!/bin/sh\necho "error: policy says no" >&2\nexit 1\n',
        { mode: 0o755 },
      );
      await repo.commitFile('.gitignore', '*.log\n', 'chore: ignore');
      await repo.writeFile('a.log', 'l\n');
      repo.git(['config', key, 'always']);

      const pushed = await runToolContract(gitPushTool, { path: repo.dir });
      expect(pushed.structuredContent).toMatchObject({
        error: { data: { remoteMessages: ['error: policy says no'] } },
      });
      const added = await runToolContract(gitAddTool, { path: repo.dir, paths: ['a.log'] });
      expect(added.isError).toBe(true);
      expect(textOf(added)).toContain('hint: ');
      expect(textOf(added)).not.toContain('\u001b');
    },
  );

  describe('submodules', () => {
    /** Superproject with submodule `sm` checked out on `main`, both with bare remotes. */
    const withSubmodule = async () => {
      const subRemote = await track(createTempGitRepo({ bare: true }));
      const subSeed = await track(createTempGitRepo());
      subSeed.git(['push', subRemote.dir, 'main']);
      repo.git(['-c', 'protocol.file.allow=always', 'submodule', 'add', subRemote.dir, 'sm']);
      repo.git(['commit', '--no-gpg-sign', '-m', 'chore: add submodule']);
      const remote = await addRemote();
      const inSub = (args: readonly string[]) =>
        repo.git(['-C', 'sm', '-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args]);
      return { inSub, remote, subRemote, subSeed };
    };

    /** Moves the submodule remote ahead and publishes a superproject commit pinning it. */
    const publishSubmoduleBump = async (
      { remote, subRemote, subSeed }: Awaited<ReturnType<typeof withSubmodule>>,
      message = 'chore: bump submodule',
    ): Promise<string> => {
      const subTip = await subSeed.commitFile('next.txt', `${message}\n`, 'feat: next');
      subSeed.git(['push', subRemote.dir, 'main']);
      const other = await cloneOf(remote);
      other.git(['update-index', '--cacheinfo', `160000,${subTip},sm`]);
      other.git(['commit', '--no-gpg-sign', '-m', message]);
      other.git(['push', 'origin', 'main']);
      return subTip;
    };

    const hasCommit = (inSub: (args: readonly string[]) => string, sha: string): boolean => {
      try {
        inSub(['cat-file', '-e', `${sha}^{commit}`]);
        return true;
      } catch {
        return false;
      }
    };

    it.each([
      ['git_fetch', gitFetchTool],
      ['git_pull', gitPullTool],
    ] as const)(
      '%s fetches a new submodule commit by default and under submodule.recurse=true, and not under fetch.recurseSubmodules=false',
      async (_, tool) => {
        const fixture = await withSubmodule();
        const fetchBump = async (message: string) => {
          const tip = await publishSubmoduleBump(fixture, message);
          output(await runToolContract(tool, { path: repo.dir }));
          return hasCommit(fixture.inSub, tip);
        };
        const checkedOut = fixture.inSub(['rev-parse', 'HEAD']);

        expect(await fetchBump('default')).toBe(true);
        repo.git(['config', 'submodule.recurse', 'true']);
        expect(await fetchBump('recurse')).toBe(true);
        repo.git(['config', 'fetch.recurseSubmodules', 'false']);
        expect(await fetchBump('off')).toBe(false);
        // Fetching never moves the submodule's checkout.
        expect(fixture.inSub(['rev-parse', 'HEAD'])).toBe(checkedOut);
      },
    );

    it('git_pull leaves the submodule checkout alone on every strategy under submodule.recurse=true', async () => {
      const fixture = await withSubmodule();
      repo.git(['config', 'submodule.recurse', 'true']);
      const checkedOut = fixture.inSub(['rev-parse', 'HEAD']);

      for (const strategy of ['ff-only', 'merge', 'rebase'] as const) {
        await publishSubmoduleBump(fixture, `bump for ${strategy}`);
        if (strategy !== 'ff-only') await repo.commitFile(`${strategy}.txt`, 'l\n', 'feat: local');
        output(await runToolContract(gitPullTool, { path: repo.dir, strategy }));
        expect(fixture.inSub(['rev-parse', 'HEAD']), strategy).toBe(checkedOut);
        repo.git(['push', 'origin', 'main']);
      }
    });

    it('reset, restore, and switch keep edits inside a submodule under submodule.recurse=true', async () => {
      const { inSub } = await withSubmodule();
      repo.git(['branch', 'before', 'HEAD~1']);
      inSub(['commit', '--no-gpg-sign', '--allow-empty', '-m', 'feat: sub']);
      repo.git(['commit', '--no-gpg-sign', '-am', 'chore: bump submodule']);
      repo.git(['config', 'submodule.recurse', 'true']);
      await repo.writeFile('sm/README.md', 'edited\n');
      const edited = () => fs.readFile(path.join(repo.dir, 'sm/README.md'), 'utf8');
      const subHead = inSub(['rev-parse', 'HEAD']);

      output(await runToolContract(gitResetTool, { path: repo.dir, mode: 'hard' }));
      expect(await edited(), 'reset --hard').toBe('edited\n');
      output(
        await runToolContract(gitResetTool, { path: repo.dir, mode: 'hard', target: 'HEAD~1' }),
      );
      expect(await edited(), 'reset --hard HEAD~1').toBe('edited\n');
      output(
        await runToolContract(gitRestoreTool, {
          path: repo.dir,
          paths: ['.'],
          target: 'worktree',
        }),
      );
      expect(await edited(), 'restore').toBe('edited\n');
      await runToolContract(gitSwitchTool, { path: repo.dir, target: 'before' });
      expect(await edited(), 'switch').toBe('edited\n');
      expect(inSub(['rev-parse', 'HEAD'])).toBe(subHead);
    });

    describe('git_push', () => {
      /** A superproject commit pinning a submodule commit the submodule remote lacks. */
      const unpushedSubmodule = async () => {
        const fixture = await withSubmodule();
        fixture.inSub(['commit', '--no-gpg-sign', '--allow-empty', '-m', 'feat: sub']);
        const subTip = fixture.inSub(['rev-parse', 'HEAD']);
        repo.git(['commit', '--no-gpg-sign', '-am', 'chore: bump submodule']);
        const subRemoteHasTip = () => fixture.subRemote.git(['rev-parse', 'main']) === subTip;
        return { ...fixture, subRemoteHasTip };
      };

      it('pushes no submodule under submodule.recurse=true', async () => {
        const { remote, subRemoteHasTip } = await unpushedSubmodule();
        repo.git(['config', 'submodule.recurse', 'true']);

        output(await runToolContract(gitPushTool, { path: repo.dir }));
        expect(remote.git(['rev-parse', 'main'])).toBe(repo.git(['rev-parse', 'HEAD']));
        expect(subRemoteHasTip()).toBe(false);
      });

      it.each([
        ['alone', []],
        ['ahead of submodule.recurse=true', ['true']],
      ] as const)('applies push.recurseSubmodules set %s', async (_, recurse) => {
        const { remote, subRemoteHasTip } = await unpushedSubmodule();
        const before = remote.git(['rev-parse', 'main']);
        repo.git(['config', 'push.recurseSubmodules', 'check']);
        for (const value of recurse) repo.git(['config', 'submodule.recurse', value]);

        const refused = await runToolContract(gitPushTool, { path: repo.dir });
        expect(refused.isError).toBe(true);
        expect(remote.git(['rev-parse', 'main'])).toBe(before);

        repo.git(['config', 'push.recurseSubmodules', 'on-demand']);
        output(await runToolContract(gitPushTool, { path: repo.dir }));
        expect(subRemoteHasTip()).toBe(true);
      });

      it.each(['check', 'on-demand'])(
        'pushes this repository alone when submodule.recurse=false follows push.recurseSubmodules=%s, as git does',
        async (setting) => {
          const { remote, subRemoteHasTip } = await unpushedSubmodule();
          repo.git(['config', 'push.recurseSubmodules', setting]);
          repo.git(['config', 'submodule.recurse', 'false']);

          output(await runToolContract(gitPushTool, { path: repo.dir }));
          expect(remote.git(['rev-parse', 'main'])).toBe(repo.git(['rev-parse', 'HEAD']));
          expect(subRemoteHasTip()).toBe(false);
        },
      );
    });
  });
});
