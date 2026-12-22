/**
 * @fileoverview Real-git contract tests for submodules in `git_clone`: the
 * notice on a default clone, `recurseSubmodules` over local and network
 * parents, the checks each submodule URL passes at every level, and what is
 * reported when one cannot be checked out.
 * @module tests/tools/git-clone-submodules.test
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetServerConfig } from '@/config/server-config.js';
import { gitCloneTool } from '@/mcp-server/tools/definitions/git-clone.tool.js';
import { getGitRunner, initGitRunner, validateGitArgs } from '@/services/git/git-runner.js';
import { cloneRepository } from '@/services/git/operations/remote/clone-repository.js';
import { resetWorkingDirectory } from '@/services/git/working-directory.js';
import { type GitDaemon, startGitDaemon } from '../helpers/git-daemon.js';
import { createTempDir, runGitSync } from '../helpers/git-test-repo.js';
import { structuredOf, textOf } from '../helpers/tool-result.js';

// Each checkout runs dozens of git processes, several of them shell scripts.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

interface Submodule {
  commit?: string;
  error?: { message: string; reason: string };
  path: string;
}

/** Each reported submodule's path and, when it was not checked out, why. */
function outcomes(submodules: readonly Submodule[] | undefined) {
  return submodules?.map(({ path: at, error }) => [at, error?.reason]);
}

/** A submodule to record in a parent: `.gitmodules` lines, and the commit its tree records. */
interface Declared {
  commit?: string | undefined;
  /** Extra `.gitmodules` lines, or `null` for no entry at all. */
  extra?: string | null;
  name?: string;
  path: string;
  url?: string;
}

describe('git_clone submodules (real git)', () => {
  let sources: Awaited<ReturnType<typeof createTempDir>>;
  let daemon: GitDaemon;
  let leafCommit: string;
  let out: Awaited<ReturnType<typeof createTempDir>>;
  let parents = 0;

  /** Creates a source repository under `sources` and returns its commit. */
  function makeSource(name: string, prepare?: (dir: string) => void): string {
    const dir = path.join(sources.dir, name);
    runGitSync(sources.dir, ['init', '-q', '-b', 'main', name]);
    runGitSync(dir, ['config', 'user.name', 'Test User']);
    runGitSync(dir, ['config', 'user.email', 'test@example.com']);
    prepare?.(dir);
    runGitSync(dir, ['commit', '-q', '--no-gpg-sign', '--allow-empty', '-m', `chore: ${name}`]);
    return runGitSync(dir, ['rev-parse', 'HEAD']).trim();
  }

  /** Creates a source whose tree records `declared`, and returns its name and commit. */
  async function makeParent(
    declared: readonly Declared[],
    plant?: (dir: string) => Promise<void>,
  ): Promise<{ commit: string; name: string }> {
    parents += 1;
    const name = `parent-${parents}`;
    const dir = path.join(sources.dir, name);
    await fs.mkdir(dir);
    const entries = declared
      .filter((entry) => entry.extra !== null)
      .map(
        (entry) =>
          `[submodule "${entry.name ?? entry.path}"]\n\tpath = ${entry.path}\n${
            entry.url !== undefined ? `\turl = "${entry.url}"\n` : ''
          }${entry.extra ?? ''}`,
      );
    await fs.writeFile(path.join(dir, '.gitmodules'), entries.join(''));
    await plant?.(dir);
    const commit = makeSource(name, () => {
      runGitSync(dir, ['add', '-A', '-f']);
      for (const entry of declared) {
        if (entry.commit === undefined) continue;
        runGitSync(dir, [
          'update-index',
          '--add',
          '--cacheinfo',
          `160000,${entry.commit},${entry.path}`,
        ]);
      }
    });
    return { commit, name };
  }

  /** Puts a bare repository's files in the tree of `dir`, where the URL `host:/planted` finds them. */
  async function plant(dir: string): Promise<void> {
    const planted = path.join(dir, 'host:', 'planted');
    runGitSync(sources.dir, ['clone', '-q', '--bare', localUrl('leaf'), planted]);
    for (const keep of ['refs/heads', 'objects/info']) {
      await fs.mkdir(path.join(planted, keep), { recursive: true });
      await fs.writeFile(path.join(planted, keep, 'keep'), '');
    }
  }

  async function clone(url: string, extra: Record<string, unknown> = {}) {
    const dest = path.join(out.dir, 'clone');
    const res = await runToolContract(gitCloneTool, { url, path: dest, ...extra });
    const structured = structuredOf(res);
    return {
      dest,
      res,
      structured,
      submodules: structured.submodules as Submodule[] | undefined,
      text: textOf(res),
    };
  }

  const localUrl = (name: string) => path.join(sources.dir, name);
  const networkUrl = (name: string) => `${daemon.url}/${name}`;

  beforeAll(async () => {
    await initGitRunner();
    sources = await createTempDir('git-mcp-submodule-src-');
    leafCommit = makeSource('leaf', (dir) => {
      runGitSync(dir, ['commit', '-q', '--no-gpg-sign', '--allow-empty', '-m', 'feat: older']);
    });
    daemon = await startGitDaemon(sources.dir);
  });

  afterAll(async () => {
    await daemon.stop();
    await sources.cleanup();
  });

  beforeEach(async () => {
    resetServerConfig();
    resetWorkingDirectory();
    out = await createTempDir('git-mcp-submodule-out-');
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    resetServerConfig();
    resetWorkingDirectory();
    await out.cleanup();
  });

  describe('default clone', () => {
    it('names the submodules it left empty, on both surfaces, and changes nothing else', async () => {
      const parent = await makeParent([
        { path: 'libs/leaf', url: '../leaf', commit: leafCommit },
        { path: 'with space', url: '../leaf', commit: leafCommit },
      ]);
      const { dest, structured, text } = await clone(localUrl(parent.name));
      expect(structured).not.toHaveProperty('submodules');
      expect(structured).toMatchObject({ head: parent.commit, workingDirSet: true });
      expect(structured.notice).toBe(
        '2 submodules were not checked out, so their directories are empty: "libs/leaf", "with space". For their files, clone into another empty directory with recurseSubmodules: true.',
      );
      expect(text).toContain('"libs/leaf", "with space"');
      expect(await fs.readdir(path.join(dest, 'libs/leaf'))).toEqual([]);
    });

    it('names git submodule update only for a network parent, since git refuses a local submodule there', async () => {
      const parent = await makeParent([{ path: 'leaf', url: '../leaf', commit: leafCommit }]);
      const { dest, structured } = await clone(networkUrl(parent.name));
      expect(structured.notice).toContain(
        ', or run git submodule update --init --recursive in this clone.',
      );
      runGitSync(dest, ['submodule', 'update', '--init', '--recursive']);
      expect(runGitSync(path.join(dest, 'leaf'), ['rev-parse', 'HEAD']).trim()).toBe(leafCommit);
    });

    it('says nothing without submodules, with recurseSubmodules or not, and keeps the bare notice', async () => {
      for (const recurseSubmodules of [false, true]) {
        const { dest, structured } = await clone(localUrl('leaf'), { recurseSubmodules });
        expect(structured.head).toBe(leafCommit);
        expect(structured).not.toHaveProperty('notice');
        expect(structured).not.toHaveProperty('submodules');
        await fs.rm(dest, { recursive: true });
      }

      const parent = await makeParent([{ path: 'leaf', url: '../leaf', commit: leafCommit }]);
      const { structured } = await clone(localUrl(parent.name), { bare: true });
      expect(structured.notice).toBe(
        'Skipped setting the session working directory because the cloned repository is bare.',
      );
    });

    it('refuses recurseSubmodules with bare or mirror before creating anything', async () => {
      for (const field of ['bare', 'mirror']) {
        const { dest, structured } = await clone(localUrl('leaf'), {
          recurseSubmodules: true,
          [field]: true,
        });
        expect(structured.error).toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          data: {
            reason: 'invalid_combination',
            fields: ['recurseSubmodules', field],
            recovery: {
              hint: 'Drop bare and mirror to clone with submodules, or drop recurseSubmodules for a bare or mirror clone.',
            },
          },
        });
        await expect(fs.stat(dest)).rejects.toMatchObject({ code: 'ENOENT' });
      }
    });
  });

  describe('recurseSubmodules', () => {
    it('checks out nested submodules of a local parent, relative and local URLs alike', async () => {
      const mid = await makeParent([{ path: 'deps/leaf', url: '../leaf', commit: leafCommit }]);
      const parent = await makeParent([
        { path: 'mid', url: localUrl(mid.name), commit: mid.commit },
        // Every glob character is part of the name.
        { path: 'glob*[x]', url: `file://${localUrl('leaf')}`, commit: leafCommit },
      ]);
      const { dest, structured, submodules, text } = await clone(localUrl(parent.name), {
        recurseSubmodules: true,
      });
      expect(submodules).toEqual([
        { path: 'glob*[x]', commit: leafCommit },
        { path: 'mid', commit: mid.commit },
        { path: 'mid/deps/leaf', commit: leafCommit },
      ]);
      expect(structured).not.toHaveProperty('notice');
      expect(text).toContain('**Submodules (3):**');
      expect(text).toContain(`- \`mid/deps/leaf\` at \`${leafCommit}\``);
      expect(runGitSync(path.join(dest, 'mid/deps/leaf'), ['rev-parse', 'HEAD']).trim()).toBe(
        leafCommit,
      );
      expect(runGitSync(dest, ['status', '--porcelain'])).toBe('');
    });

    it('fetches a network parent and its nested submodules shallow with depth', async () => {
      const mid = await makeParent([{ path: 'leaf', url: '../leaf', commit: leafCommit }]);
      const parent = await makeParent([{ path: 'mid', url: `../${mid.name}`, commit: mid.commit }]);
      const { dest, submodules } = await clone(networkUrl(parent.name), {
        recurseSubmodules: true,
        depth: 1,
      });
      expect(submodules).toEqual([
        { path: 'mid', commit: mid.commit },
        { path: 'mid/leaf', commit: leafCommit },
      ]);
      const leaf = path.join(dest, 'mid/leaf');
      expect(runGitSync(leaf, ['rev-list', '--count', 'HEAD']).trim()).toBe('1');
      expect(runGitSync(leaf, ['config', 'remote.origin.url']).trim()).toBe(networkUrl('leaf'));
    });

    it('refuses every local URL below a network parent, at each level, and fetches nothing from it', async () => {
      const local = [
        { path: 'absolute', url: localUrl('leaf'), commit: leafCommit },
        { path: 'file-url', url: `file://${localUrl('leaf')}`, commit: leafCommit },
        { path: 'planted', url: 'host:/planted', commit: leafCommit },
      ];
      const mid = await makeParent(
        [{ path: 'leaf', url: '../leaf', commit: leafCommit }, ...local],
        plant,
      );
      const parent = await makeParent(
        [{ path: 'mid', url: `../${mid.name}`, commit: mid.commit }, ...local],
        plant,
      );
      const { dest, structured, submodules, text } = await clone(networkUrl(parent.name), {
        recurseSubmodules: true,
      });
      expect(outcomes(submodules)).toEqual([
        ['absolute', 'local_url_refused'],
        ['file-url', 'local_url_refused'],
        ['mid', undefined],
        ['mid/absolute', 'local_url_refused'],
        ['mid/file-url', 'local_url_refused'],
        ['mid/leaf', undefined],
        ['mid/planted', 'local_url_refused'],
        ['planted', 'local_url_refused'],
      ]);
      expect(structured.head).toBe(parent.commit);
      expect(structured.notice).toContain('6 of 8 submodules could not be checked out');
      expect(text).toContain(
        `- \`mid/planted\` at \`${leafCommit}\` not checked out (\`local_url_refused\`):\n  > `,
      );
      for (const refused of ['absolute', 'file-url', 'planted', 'mid/absolute']) {
        expect(await fs.readdir(path.join(dest, refused)), refused).toEqual([]);
      }
      // A refused URL is not left registered for a later update to fetch.
      const registered = runGitSync(dest, ['config', '--local', '--get-regexp', '^submodule\\.']);
      expect(registered).not.toContain('absolute');
      expect((await fs.readdir(path.join(dest, '.git/modules'))).sort()).toEqual(['mid']);
    });

    it('holds local submodule URLs of a local parent to GIT_BASE_DIR and the embedded-repository rule', async () => {
      const inside = path.join(out.dir, 'leaf-inside.git');
      runGitSync(out.dir, ['clone', '-q', '--bare', localUrl('leaf'), inside]);
      const parent = await makeParent(
        [
          { path: 'inside', url: inside, commit: leafCommit },
          { path: 'outside', url: localUrl('leaf'), commit: leafCommit },
          { path: 'planted', url: 'host:/planted', commit: leafCommit },
        ],
        plant,
      );
      const source = path.join(out.dir, 'parent.git');
      runGitSync(out.dir, ['clone', '-q', '--bare', localUrl(parent.name), source]);

      vi.stubEnv('GIT_BASE_DIR', out.dir);
      resetServerConfig();
      const { submodules } = await clone(source, { recurseSubmodules: true });
      expect(outcomes(submodules)).toEqual([
        ['inside', undefined],
        ['outside', 'outside_base_dir'],
        ['planted', 'embedded_repository'],
      ]);
    });

    it('reports a submodule git could not fetch by path, credentials redacted, and keeps the clone', async () => {
      const missingCommit = '1'.repeat(40);
      const parent = await makeParent([
        { path: 'gone', url: '../leaf', commit: missingCommit },
        { path: 'good', url: '../leaf', commit: leafCommit },
        { path: 'missing', url: '../no-such-repo', commit: leafCommit },
        { path: 'token', url: 'http://user:sekret@127.0.0.1:9/x.git', commit: leafCommit },
      ]);
      const { dest, res, structured, submodules } = await clone(localUrl(parent.name), {
        recurseSubmodules: true,
      });
      expect(outcomes(submodules)).toEqual([
        ['gone', 'commit_unavailable'],
        ['good', undefined],
        ['missing', 'repository_not_found'],
        ['token', 'remote_unreachable'],
      ]);
      expect(submodules?.[0]).toMatchObject({
        commit: missingCommit,
        error: { message: expect.stringContaining(missingCommit) },
      });
      expect(structured).toMatchObject({ head: parent.commit, workingDirSet: true });
      expect(JSON.stringify(res)).not.toContain('sekret');
      expect(JSON.stringify(res)).toContain('REDACTED@127.0.0.1');
      expect(runGitSync(dest, ['status', '--porcelain'])).toBe('');
      expect(await fs.readdir(path.join(dest, 'gone'))).toEqual([]);
    });

    it('reports a submodule whose .gitmodules entry gives git nothing to fetch', async () => {
      const parent = await makeParent([
        { path: 'helper', url: 'ext::sh -c id', commit: leafCommit },
        { path: 'no-entry', extra: null, commit: leafCommit },
        { path: 'no-url', commit: leafCommit },
        { path: 'optional', url: '../leaf', extra: '\tupdate = none\n', commit: leafCommit },
        { path: 'stale', url: '../leaf' },
      ]);
      const { submodules } = await clone(localUrl(parent.name), { recurseSubmodules: true });
      expect(outcomes(submodules)).toEqual([
        ['helper', 'invalid_url'],
        ['no-entry', 'no_url'],
        ['no-url', 'no_url'],
        ['optional', 'update_none'],
        ['stale', 'not_recorded'],
      ]);
      expect(submodules?.[0]?.commit).toBe(leafCommit);
      expect(submodules?.[4]).not.toHaveProperty('commit');
    });

    it('reports every submodule when git cannot read .gitmodules, and keeps the clone', async () => {
      const parent = await makeParent([
        { path: 'leaf', url: '../leaf', extra: '[unclosed\n', commit: leafCommit },
      ]);
      const { structured, submodules } = await clone(localUrl(parent.name), {
        recurseSubmodules: true,
      });
      expect(structured.head).toBe(parent.commit);
      expect(submodules).toEqual([
        {
          path: 'leaf',
          commit: leafCommit,
          error: { reason: 'clone_failed', message: expect.stringContaining('.gitmodules') },
        },
      ]);
    });

    it('refuses a name or a path that would have git write outside the submodule', async () => {
      const elsewhere = path.join(out.dir, 'elsewhere');
      const template = path.join(out.dir, 'template');
      await fs.mkdir(elsewhere);
      await fs.mkdir(path.join(template, 'hooks'), { recursive: true });
      // Stands in for a tree that leaves a symlink on the way to a submodule's directory.
      await fs.writeFile(
        path.join(template, 'hooks/post-checkout'),
        `#!/bin/sh\nif [ -d linked/deep ]; then rmdir linked/deep linked && ln -s '${elsewhere}' linked; fi\n`,
        { mode: 0o755 },
      );
      const userConfig = path.join(out.dir, 'gitconfig');
      await fs.writeFile(userConfig, `[init]\n\ttemplateDir = ${template}\n`);
      vi.stubEnv('GIT_CONFIG_GLOBAL', userConfig);

      const parent = await makeParent([
        { path: 'a-first', name: 'outer', url: '../leaf', commit: leafCommit },
        { path: 'b-climbing', name: '../../hooks', url: '../leaf', commit: leafCommit },
        { path: 'c-nested', name: 'outer/hooks', url: '../leaf', commit: leafCommit },
        { path: 'linked/deep', url: '../leaf', commit: leafCommit },
      ]);
      const { dest, submodules } = await clone(localUrl(parent.name), { recurseSubmodules: true });
      expect(outcomes(submodules)).toEqual([
        ['a-first', undefined],
        ['b-climbing', 'invalid_submodule'],
        ['c-nested', 'invalid_submodule'],
        ['linked/deep', 'invalid_submodule'],
      ]);
      expect(await fs.readdir(elsewhere)).toEqual([]);
      expect(await fs.readdir(path.join(dest, '.git/modules'))).toEqual(['outer']);
    });

    it('shares one deadline with the clone, and says the clone is in place when it passes', async () => {
      const parent = await makeParent([{ path: 'leaf', url: '../leaf', commit: leafCommit }]);
      vi.useFakeTimers({ toFake: ['Date'] });
      const runner = getGitRunner();
      const exec = runner.exec.bind(runner);
      vi.spyOn(runner, 'exec').mockImplementation(async (args, options, ctx) => {
        const result = await exec(args, options, ctx);
        // The clone used up the default 60 s.
        if (args[0] === 'clone') vi.setSystemTime(Date.now() + 60_000);
        return result;
      });
      const { dest, structured } = await clone(localUrl(parent.name), { recurseSubmodules: true });
      expect(structured.error).toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        message: `The repository was cloned into "${dest}", but the call ran out of time while checking out its submodules.`,
        data: {
          root: dest,
          recovery: {
            hint: 'Use the clone in data.root as it is, or clone again into another empty directory.',
          },
        },
      });
      expect(runGitSync(dest, ['rev-parse', 'HEAD']).trim()).toBe(parent.commit);
    });

    /** Clones a parent with one submodule, running `before` ahead of the first submodule command. */
    async function interruptedClone(before: (root: string) => unknown, signal?: AbortSignal) {
      const parent = await makeParent([{ path: 'leaf', url: '../leaf', commit: leafCommit }]);
      const root = path.join(out.dir, 'clone');
      const runner = getGitRunner();
      const exec = runner.exec.bind(runner);
      vi.spyOn(runner, 'exec').mockImplementation(async (args, options, ctx) => {
        if (args[0] === 'submodule') await before(root);
        return exec(args, options, ctx);
      });
      return cloneRepository(
        { url: localUrl(parent.name), path: root, recurseSubmodules: true, setWorkingDir: false },
        createMockContext(signal !== undefined ? { signal } : {}),
      );
    }

    it('passes a cancellation through instead of reporting a failed submodule', async () => {
      const controller = new AbortController();
      await expect(
        interruptedClone(() => controller.abort(), controller.signal),
      ).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    });

    it('passes a held lock through instead of reporting a failed submodule', async () => {
      await expect(
        interruptedClone((root) => fs.writeFile(path.join(root, '.git/config.lock'), '')),
      ).rejects.toMatchObject({ data: { reason: 'repository_locked' } });
    });
  });

  it('allows git submodule no flag that would fetch more than the one checked level', () => {
    for (const args of [
      ['submodule', 'update', '--recursive'],
      ['submodule', 'update', '--init'],
      ['submodule', 'update', '--remote'],
      ['submodule', 'update', '--reference=/x'],
      ['config', '-z', '--file=/etc/passwd', '--list'],
    ]) {
      expect(() => validateGitArgs(args), args.join(' ')).toThrow(
        expect.objectContaining({
          data: expect.objectContaining({ reason: 'disallowed_git_flag' }),
        }),
      );
    }
  });
});
