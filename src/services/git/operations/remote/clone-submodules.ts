/**
 * @fileoverview Submodules of a fresh clone: lists the ones its tree records,
 * and checks them out one at a time, level by level.
 *
 * `.gitmodules` comes from the cloned repository, so its names, paths, and URLs
 * are untrusted. git registers each submodule first (`submodule init`), which
 * records the URL it resolved without fetching; that URL passes every check
 * `git_clone { url }` gets, and only then does `submodule update` fetch it.
 * @module services/git/operations/remote/clone-submodules
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import type { Context } from '@cyanheads/mcp-ts-core';
import { McpError, timeout } from '@cyanheads/mcp-ts-core/errors';
import { getGitRunner, LITERAL_PATHSPECS, redactCredentials } from '../../git-runner.js';
import { isValidGitUrl } from '../../git-url.js';
import { isGitDirectory } from '../../repository-layout.js';
import type { FailedHook, GitRunOptions, GitRunResult } from '../../types.js';
import { assertCloneSourceAllowed, isLocalCloneSource } from '../../working-directory.js';
import { failedHookOf } from '../hook-failure.js';
import { readCloneSource } from '../remote-config.js';

const SUBMODULE_RECORD_PREFIX = '160000 ';

/** The runner's allowed protocols without `file`, so git itself refuses to open a local path. */
const NETWORK_PROTOCOLS = 'https:http:ssh:git';

/** A submodule as the parent's tree records it. */
export interface RecordedSubmodule {
  commit: string;
  path: string;
}

/** Why a submodule was not checked out. `reason` is stable; `message` carries what git said. */
export interface SubmoduleFailure {
  message: string;
  reason: string;
}

/** One submodule of the clone; `path` is relative to the clone's root, nested levels included. */
export interface ClonedSubmodule {
  /** The commit the parent records. Absent when the parent records no submodule at `path`. */
  commit?: string;
  /** Present when the submodule was not checked out. */
  error?: SubmoduleFailure;
  path: string;
}

/** Settings of one checkout run. */
export interface CheckoutSubmodulesOptions {
  /** `Date.now()` value the whole tool call must finish by. */
  deadlineMs: number;
  /** History depth for each submodule; full history when absent. */
  depth?: number | undefined;
  /** Called for a submodule that was checked out before its `post-checkout` hook failed. */
  onHookFailure: (submodulePath: string, res: GitRunResult, hook: FailedHook) => void;
}

/** What a `.gitmodules` entry says about the submodule at its path. */
interface DeclaredSubmodule {
  name: string;
  update?: string;
  url?: string;
}

/** A checked-out repository whose submodules are next. */
interface ParentRepository {
  gitDir: string;
  /** Some repository above this one came over the network. */
  networkAncestor: boolean;
  /** Prefix of its submodules' reported paths: `''` for the clone, else `<path>/`. */
  prefix: string;
  root: string;
}

/** Lists the submodules recorded in the index of the working tree at `root`. */
export async function listRecordedSubmodules(
  root: string,
  ctx: Context,
  options: Pick<GitRunOptions, 'timeoutMs'> = {},
): Promise<RecordedSubmodule[]> {
  const submodules: RecordedSubmodule[] = [];
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  let pending = '';
  // Streamed: the listing names every tracked file, which can outgrow the output buffer.
  await getGitRunner().exec(
    ['ls-files', '--stage', '-z'],
    {
      ...options,
      cwd: root,
      onStdoutChunk(chunk) {
        const records = (pending + decoder.decode(chunk, { stream: true })).split('\0');
        pending = records.pop() ?? '';
        for (const record of records) {
          // `<mode> <commit> <stage>\t<path>`
          if (!record.startsWith(SUBMODULE_RECORD_PREFIX)) continue;
          const [, commit = ''] = record.split(' ', 2);
          submodules.push({ commit, path: record.slice(record.indexOf('\t') + 1) });
        }
      },
    },
    ctx,
  );
  return submodules;
}

/**
 * Checks out every submodule of the clone at `root`, nested ones included,
 * parents before children. One that cannot be checked out is returned with an
 * `error`, its directory left empty, and the rest continue.
 *
 * @throws {McpError} On cancellation, a held repository lock, or when
 * `deadlineMs` passes (`Timeout`); what was checked out by then stays.
 */
export async function checkoutSubmodules(
  root: string,
  options: CheckoutSubmodulesOptions,
  ctx: Context,
): Promise<ClonedSubmodule[]> {
  const run = new SubmoduleCheckout(options, ctx);
  await run.checkoutLevel({
    gitDir: path.join(root, '.git'),
    networkAncestor: false,
    prefix: '',
    root,
  });
  return run.results;
}

/** One checkout run: its results so far, under one deadline. */
class SubmoduleCheckout {
  readonly results: ClonedSubmodule[] = [];
  private readonly ctx: Context;
  private readonly options: CheckoutSubmodulesOptions;

  constructor(options: CheckoutSubmodulesOptions, ctx: Context) {
    this.options = options;
    this.ctx = ctx;
  }

  /** Checks out the submodules of one repository, descending into each as it lands. */
  async checkoutLevel(parent: ParentRepository): Promise<void> {
    const recorded = await listRecordedSubmodules(parent.root, this.ctx, {
      timeoutMs: this.remainingMs(),
    });
    const declared = await this.readGitmodules(parent.root);
    if (!(declared instanceof Map)) {
      for (const submodule of recorded) this.report(parent, submodule, declared);
      return;
    }

    if (recorded.length > 0) {
      const { url } = await readCloneSource(parent.root, this.ctx);
      const overNetwork = parent.networkAncestor || !isStoredLocalUrl(url);
      for (const submodule of recorded) {
        const entry = declared.get(submodule.path);
        const failure = await this.checkoutOne(parent, submodule, entry, overNetwork);
        this.report(parent, submodule, failure);
        if (failure !== undefined || entry === undefined) continue;
        await this.checkoutLevel({
          gitDir: submoduleGitDir(parent, entry.name),
          networkAncestor: overNetwork,
          prefix: `${parent.prefix}${submodule.path}/`,
          root: path.join(parent.root, submodule.path),
        });
      }
    }

    const recordedPaths = new Set(recorded.map((submodule) => submodule.path));
    for (const declaredPath of declared.keys()) {
      if (recordedPaths.has(declaredPath)) continue;
      this.report(
        parent,
        { path: declaredPath },
        {
          reason: 'not_recorded',
          message:
            '.gitmodules names this path, but the commit records no submodule there, so there is nothing to check out.',
        },
      );
    }
  }

  private report(
    parent: ParentRepository,
    submodule: { commit?: string; path: string },
    failure: SubmoduleFailure | undefined,
  ): void {
    this.results.push({
      ...submodule,
      path: `${parent.prefix}${submodule.path}`,
      ...(failure !== undefined ? { error: failure } : {}),
    });
  }

  /** Registers, checks, fetches, and checks out one submodule; returns why it could not. */
  private async checkoutOne(
    parent: ParentRepository,
    submodule: RecordedSubmodule,
    entry: DeclaredSubmodule | undefined,
    overNetwork: boolean,
  ): Promise<SubmoduleFailure | undefined> {
    if (entry?.url === undefined) {
      return { reason: 'no_url', message: 'No .gitmodules entry gives this path a URL.' };
    }
    if (entry.update === 'none') {
      return {
        reason: 'update_none',
        message: 'Its .gitmodules entry sets update = none, so git skips it.',
      };
    }
    const unsafe = await findUnsafeLocation(parent, submodule.path, entry.name);
    if (unsafe !== undefined) return unsafe;

    const failure =
      (await this.attempt(parent.root, ['submodule', 'init', '--', submodule.path], {
        isWrite: true,
        env: LITERAL_PATHSPECS,
      })) ?? (await this.fetchChecked(parent, submodule, entry.name, overNetwork));
    if (failure !== undefined) {
      // Unregisters it and empties its directory, so a refused URL is not left for a later update.
      await this.attempt(parent.root, ['submodule', 'deinit', '-f', '--', submodule.path], {
        isWrite: true,
        env: LITERAL_PATHSPECS,
      });
    }
    return failure;
  }

  /** Checks the URL git registered, then fetches from it and checks out the recorded commit. */
  private async fetchChecked(
    parent: ParentRepository,
    submodule: RecordedSubmodule,
    name: string,
    overNetwork: boolean,
  ): Promise<SubmoduleFailure | undefined> {
    const registered = await this.git(
      parent.root,
      ['config', '-z', '--local', '--get', `submodule.${name}.url`],
      { allowNonZeroExit: [1] },
    );
    if (registered.exitCode !== 0) {
      return { reason: 'no_url', message: 'git registered no URL for this submodule.' };
    }
    const url = registered.stdout.replace(/\0$/, '');
    const isLocal = await isLocalCloneSource(url, parent.root);
    const refused = await this.findRefusal(url, parent.root, isLocal, overNetwork);
    if (refused !== undefined) return refused;

    this.ctx.log.info('Checking out submodule', {
      path: `${parent.prefix}${submodule.path}`,
      url: redactCredentials(url),
    });
    const args = ['submodule', 'update', '--quiet', '--checkout'];
    if (this.options.depth !== undefined) args.push(`--depth=${this.options.depth}`);
    const { failure, res } = await this.git(parent.root, [...args, '--', submodule.path], {
      isWrite: true,
      env: {
        ...LITERAL_PATHSPECS,
        ...(isLocal ? {} : { GIT_ALLOW_PROTOCOL: NETWORK_PROTOCOLS }),
      },
      blockingHooks: ['post-checkout'],
    }).then(
      (updated) => ({ failure: undefined, res: updated }),
      (error: unknown) => ({ failure: toSubmoduleFailure(error), res: undefined }),
    );

    const root = path.join(parent.root, submodule.path);
    if (failure === undefined) {
      const head = await this.git(root, ['rev-parse', '--verify', '--quiet', 'HEAD'], {
        allowNonZeroExit: [1, 128],
      });
      if (head.stdout.trim() === submodule.commit) {
        const failedHook = failedHookOf(res);
        if (failedHook !== undefined) {
          this.options.onHookFailure(`${parent.prefix}${submodule.path}`, res, failedHook);
        }
        return undefined;
      }
      return {
        reason: 'checkout_failed',
        message: `git finished without checking out ${submodule.commit}.`,
      };
    }
    // Cloned, but without the commit; a failure to reach the source keeps its own reason.
    if (
      failure.reason !== 'auth_failed' &&
      failure.reason !== 'remote_unreachable' &&
      (await isRegularFile(path.join(root, '.git'))) &&
      !(await this.hasCommit(root, submodule.commit))
    ) {
      return {
        reason: 'commit_unavailable',
        message: `Its source did not provide the recorded commit ${submodule.commit}. ${failure.message}`,
      };
    }
    return failure;
  }

  /** The refusal for a submodule URL, or undefined when `git_clone` would accept it from this parent. */
  private async findRefusal(
    url: string,
    parentRoot: string,
    isLocal: boolean,
    overNetwork: boolean,
  ): Promise<SubmoduleFailure | undefined> {
    const quoted = `Submodule URL "${redactCredentials(url)}"`;
    if (url !== url.trim() || !isValidGitUrl(url)) {
      return {
        reason: 'invalid_url',
        message: `${quoted} is not an https, http, ssh, git, or file URL, an scp-style address, or an absolute path.`,
      };
    }
    if (isLocal && overNetwork) {
      return {
        reason: 'local_url_refused',
        message: `${quoted} names a path on this machine, which a repository cloned over the network may not point at.`,
      };
    }
    try {
      await assertCloneSourceAllowed(url, this.ctx, parentRoot);
      return undefined;
    } catch (error) {
      if (!(error instanceof McpError) || typeof error.data?.reason !== 'string') throw error;
      return { reason: error.data.reason, message: error.message };
    }
  }

  private async hasCommit(root: string, commit: string): Promise<boolean> {
    const res = await this.git(root, ['cat-file', '-e', '--end-of-options', `${commit}^{commit}`], {
      allowNonZeroExit: [1, 128],
    });
    return res.exitCode === 0;
  }

  /**
   * Maps each path `.gitmodules` declares to its entry, as git reads the file
   * (a later value replaces an earlier one). Returns a failure when the file
   * cannot be read, which then holds for every submodule beside it.
   */
  private async readGitmodules(
    root: string,
  ): Promise<Map<string, DeclaredSubmodule> | SubmoduleFailure> {
    const byPath = new Map<string, DeclaredSubmodule>();
    if ((await lstatOrNull(path.join(root, '.gitmodules'))) === null) return byPath;

    let listing: GitRunResult;
    try {
      listing = await this.git(root, ['config', '-z', '--file=.gitmodules', '--list']);
    } catch (error) {
      return toSubmoduleFailure(error);
    }
    const byName = new Map<string, DeclaredSubmodule & { path?: string }>();
    for (const record of listing.stdout.split('\0')) {
      // `submodule.<name>.<variable>\n<value>`; a name may hold dots.
      const match = /^submodule\.(.+)\.([^.\n]+)\n([\s\S]*)$/.exec(record);
      if (match === null) continue;
      const [, name = '', variable, value = ''] = match;
      const entry = byName.get(name) ?? { name };
      if (variable === 'path') entry.path = value;
      else if (variable === 'url') entry.url = value;
      else if (variable === 'update') entry.update = value;
      byName.set(name, entry);
    }
    for (const { path: declaredPath, ...entry } of byName.values()) {
      if (declaredPath !== undefined) byPath.set(declaredPath.replace(/\/+$/, ''), entry);
    }
    return byPath;
  }

  /** Runs git and returns the failure it reported, or undefined on success. */
  private async attempt(
    cwd: string,
    args: readonly string[],
    options: GitRunOptions,
  ): Promise<SubmoduleFailure | undefined> {
    try {
      await this.git(cwd, args, options);
      return undefined;
    } catch (error) {
      return toSubmoduleFailure(error);
    }
  }

  private git(
    cwd: string,
    args: readonly string[],
    options: GitRunOptions = {},
  ): Promise<GitRunResult> {
    return getGitRunner().exec(args, { ...options, cwd, timeoutMs: this.remainingMs() }, this.ctx);
  }

  /** Milliseconds left for the next git command. */
  private remainingMs(): number {
    const remaining = this.options.deadlineMs - Date.now();
    if (remaining <= 0) throw timeout('git submodule had no time left.');
    return remaining;
  }
}

/** True for the URL git stores when it cloned from this machine: an absolute path or a `file://` URL. */
export function isStoredLocalUrl(url: string): boolean {
  return path.isAbsolute(url) || /^file:\/\//i.test(url);
}

/** Where git keeps the submodule named `name` of `parent`. */
function submoduleGitDir(parent: ParentRepository, name: string): string {
  return path.join(parent.gitDir, 'modules', name);
}

/**
 * Refuses a submodule whose name or path would have git write anywhere but its
 * own directory under `modules/` and its own directory in the working tree. git
 * checks the same, but how completely depends on its version.
 */
async function findUnsafeLocation(
  parent: ParentRepository,
  submodulePath: string,
  name: string,
): Promise<SubmoduleFailure | undefined> {
  const invalid = (message: string) => ({ reason: 'invalid_submodule', message });

  const nameSegments = name.split(/[\\/]/);
  if (nameSegments.includes('..')) {
    return invalid(`Its name "${name}" leaves the directory git keeps submodules in.`);
  }
  const outerNames = nameSegments.slice(1).map((_, i) => nameSegments.slice(0, i + 1).join('/'));
  for (const outer of outerNames) {
    if (await isGitDirectory(submoduleGitDir(parent, outer))) {
      return invalid(`Its name "${name}" lies inside the git directory of submodule "${outer}".`);
    }
  }
  if (await lstatOrNull(submoduleGitDir(parent, name))) {
    return invalid(`Its name "${name}" is already in use by another submodule.`);
  }

  let current = parent.root;
  for (const segment of submodulePath.split('/')) {
    current = path.join(current, segment);
    const stat = await lstatOrNull(current);
    if (stat === null) break;
    if (!stat.isDirectory()) {
      return invalid(`Its path passes through "${current}", which is not a directory.`);
    }
  }
  return undefined;
}

function lstatOrNull(target: string) {
  return fs.lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
}

async function isRegularFile(target: string): Promise<boolean> {
  return (await lstatOrNull(target))?.isFile() ?? false;
}

/**
 * Reads a failed git command as this submodule's failure. Anything that is not
 * git's own report of one (cancellation, a timeout, a held lock) is rethrown.
 */
function toSubmoduleFailure(error: unknown): SubmoduleFailure {
  if (!(error instanceof McpError)) throw error;
  const { reason, stderr } = error.data ?? {};
  if (reason === 'output_limit_exceeded') return { reason, message: error.message };
  if (typeof stderr !== 'string' || reason === 'repository_locked') throw error;
  if (/repository '.*' does not exist/i.test(stderr)) {
    return { reason: 'repository_not_found', message: error.message };
  }
  return {
    reason: typeof reason === 'string' ? reason : 'clone_failed',
    message: error.message,
  };
}
