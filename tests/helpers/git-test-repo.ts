/**
 * @fileoverview Shared real-git temporary repository helper for unit and
 * integration tests. Creates isolated temp directories on demand (never at
 * module load) with local git user identity and deterministic cleanup by exact
 * path.
 * @module tests/helpers/git-test-repo
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ResolvedRepo } from '@/services/git/types.js';

/** Isolated git environment that ignores host global/system gitconfig. */
export function isolatedGitEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    LC_ALL: 'C',
    ...extra,
  };
}

/** Runs a real `git` CLI command synchronously in a test fixture directory. */
export function runGitSync(
  cwd: string,
  args: readonly string[],
  envExtra: Record<string, string | undefined> = {},
): string {
  return execFileSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    env: isolatedGitEnv(envExtra),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

/** Handle for a temporary real git repository created for a test. */
export interface TempGitRepo {
  /** Removes this temp directory by exact path. */
  cleanup: () => Promise<void>;
  /** Stages and commits a file (or all changes) with deterministic author/committer identity. */
  commitFile: (relPath: string, content: string, message: string) => Promise<string>;
  /** Realpath-normalized absolute directory path. */
  dir: string;
  /** Runs a raw git command inside `dir`. */
  git: (args: readonly string[], envExtra?: Record<string, string | undefined>) => string;
  /** Writes a file relative to `dir` (creating parent dirs) and returns its absolute path. */
  writeFile: (relPath: string, content: string) => Promise<string>;
}

/**
 * Creates a fresh temporary directory inside `os.tmpdir()` and initializes a
 * real git repository (unless `init: false`). Call inside `beforeEach`/`beforeAll`
 * or a test body — never at module load.
 */
export async function createTempGitRepo(
  options: {
    bare?: boolean;
    initialBranch?: string;
    initialCommit?: boolean;
    init?: boolean;
    parentDir?: string;
    prefix?: string;
  } = {},
): Promise<TempGitRepo> {
  const baseParent = options.parentDir ?? os.tmpdir();
  const rawDir = await fs.mkdtemp(path.join(baseParent, options.prefix ?? 'git-mcp-test-'));
  const dir = await fs.realpath(rawDir);

  const shouldInit = options.init ?? true;
  const bare = options.bare ?? false;
  const initialBranch = options.initialBranch ?? 'main';

  if (shouldInit) {
    const initArgs = bare ? ['init', '--bare', `-b`, initialBranch] : ['init', `-b`, initialBranch];
    runGitSync(dir, initArgs);
    if (!bare) {
      runGitSync(dir, ['config', 'user.name', 'Test User']);
      runGitSync(dir, ['config', 'user.email', 'test@example.com']);
      runGitSync(dir, ['config', 'commit.gpgSign', 'false']);
      runGitSync(dir, ['config', 'tag.gpgSign', 'false']);
    }
  }

  const writeFile = async (relPath: string, content: string): Promise<string> => {
    const full = path.join(dir, relPath);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, content, 'utf8');
    return full;
  };

  const commitFile = async (relPath: string, content: string, message: string): Promise<string> => {
    await writeFile(relPath, content);
    runGitSync(dir, ['add', '--', relPath]);
    runGitSync(dir, ['commit', '--no-gpg-sign', '-m', message]);
    return runGitSync(dir, ['rev-parse', 'HEAD']).trim();
  };

  if (shouldInit && !bare && (options.initialCommit ?? true)) {
    await commitFile('README.md', '# Test Repo\n', 'chore: initial commit');
  }

  const cleanup = async (): Promise<void> => {
    await fs.rm(dir, { recursive: true, force: true });
  };

  return {
    dir,
    cleanup,
    writeFile,
    commitFile,
    git: (args, envExtra) => runGitSync(dir, args, envExtra),
  };
}

/** Resolves a non-bare temp repository the way an explicit `path` argument would. */
export function toResolvedRepo(repo: TempGitRepo): ResolvedRepo {
  return {
    root: repo.dir,
    gitDir: path.join(repo.dir, '.git'),
    bare: false,
    source: 'argument',
  };
}

/** Creates an empty temporary directory (not a git repo) with exact-path cleanup. */
export async function createTempDir(
  prefix = 'git-mcp-dir-',
): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const raw = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const dir = await fs.realpath(raw);
  return {
    dir,
    cleanup: () => fs.rm(dir, { recursive: true, force: true }),
  };
}
