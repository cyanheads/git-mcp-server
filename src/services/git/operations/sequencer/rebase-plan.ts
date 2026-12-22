/**
 * @fileoverview Compiles a declarative `git_rebase` plan into the todo list,
 * message files, and sequence editor git runs it with, keeps that private
 * temporary directory until the rebase ends, and picks the message cleanup the
 * plan's commits need.
 * @module services/git/operations/sequencer/rebase-plan
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Context } from '@cyanheads/mcp-ts-core';
import { validationError } from '@cyanheads/mcp-ts-core/errors';
import type { GitRunner } from '../../git-runner.js';
import { readGitDirMarker } from '../../parsers/status.js';
import type { ResolvedRepo } from '../../types.js';
import { normalizeCommitMessage, readCleanupMode } from '../commit-message.js';
import { posixShellQuote } from '../posix-shell-quote.js';
import { readOutputBytes } from './pending-commit.js';

export type RebasePlanAction = 'pick' | 'reword' | 'squash' | 'fixup' | 'drop';

const REBASE_TMP_PREFIX = 'git-mcp-server-rebase-';
const REBASE_TMP_POINTER_FILE = 'git-mcp-server-rebase-tmpdir';

/** A plan entry's message file, named for its commit so a stopped rebase can tell whose amend comes next. */
const planMessagePath = (runDir: string, sha: string): string =>
  path.join(runDir, `msg-${sha}.txt`);

/** The todo `exec` that amends the commit just replayed with the UTF-8 message in `msgPath`, before signing flags. */
const amendExecLine = (msgPath: string): string =>
  `exec git -c i18n.commitEncoding=UTF-8 commit --amend --no-verify --cleanup=whitespace -F ${posixShellQuote(msgPath)}`;

/** Whether a todo line is a plan's amend `exec` reading a message file whose path contains `pathPart`. */
const isPlanAmend = (line: string | undefined, pathPart: string): boolean =>
  line?.startsWith('exec git ') === true &&
  line.includes(' commit --amend ') &&
  line.includes(pathPart);

/**
 * The todo `exec` that writes HEAD's message, a blank line, and the message in
 * `foldedPath` to `msgPath`. It runs ahead of a `squash`, so the joined message
 * follows what the rebase really left at HEAD: a reword, an earlier squash, or
 * a commit made by hand at a stop, and nothing of a commit that was skipped.
 * The `echo` separates a message stored without a final newline; the amend's
 * cleanup collapses the extra blank line after any other.
 */
const joinExecLine = (msgPath: string, foldedPath: string): string => {
  const target = posixShellQuote(msgPath);
  return `exec git -c log.showSignature=false -c i18n.logOutputEncoding=UTF-8 show -s --format=%B HEAD > ${target} && echo >> ${target} && cat ${posixShellQuote(foldedPath)} >> ${target}`;
};

/**
 * Returns the part of a squashed commit's message that git joins: all of it,
 * except the subject paragraph of a `squash!`, `fixup!`, or `amend!` commit.
 */
function foldedMessage(message: string): string {
  if (!/^(?:amend|fixup|squash)!/.test(message)) return message;
  const subjectEnd = message.indexOf('\n\n');
  return subjectEnd === -1 ? '' : message.slice(subjectEnd + 2);
}

/** Rejects any path containing CR/LF before it is embedded in a rebase todo or shell command. */
function assertNoNewlinesInPath(filePath: string, label: string): void {
  if (/[\r\n]/.test(filePath)) {
    throw validationError(
      `Cannot build rebase plan because ${label} contains newline characters.`,
      { reason: 'invalid_plan' },
    );
  }
}

/** Cleans up any server-owned rebase temp directory tracked by `gitDir`. */
export async function cleanupRebaseTempDir(gitDir: string): Promise<void> {
  const pointerPath = path.join(gitDir, REBASE_TMP_POINTER_FILE);
  try {
    const tracked = (await fs.readFile(pointerPath, 'utf8')).trim();
    if (tracked.length > 0 && path.basename(tracked).startsWith(REBASE_TMP_PREFIX)) {
      const tmpReal = await fs.realpath(os.tmpdir()).catch(() => path.resolve(os.tmpdir()));
      const trackedReal = await fs.realpath(tracked).catch(() => path.resolve(tracked));
      const rel = path.relative(tmpReal, trackedReal);
      if (rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        await fs.rm(trackedReal, { recursive: true, force: true }).catch(() => {});
      }
    }
  } catch {
    // Pointer absent or already removed.
  }
  await fs.rm(pointerPath, { force: true }).catch(() => {});
}

/**
 * Writes the server-generated todo list, message files, and sequence editor
 * script into a private `0700` directory under `os.tmpdir()` (tracked via a
 * pointer file inside `gitDir` for cleanup on `continue`/`skip`/`abort`).
 */
export async function materializeRebasePlan(
  repo: ResolvedRepo,
  resolvedPlan: ReadonlyArray<{ action: RebasePlanAction; message?: string; sha: string }>,
  signingFlags: readonly string[],
  runner: GitRunner,
  ctx: Context,
): Promise<{ editorCommand: string; todoPath: string }> {
  const { gitDir } = repo;
  const tmpRoot = os.tmpdir();
  assertNoNewlinesInPath(tmpRoot, 'temporary directory');
  assertNoNewlinesInPath(process.execPath, 'runtime executable path');

  await cleanupRebaseTempDir(gitDir);

  // mkdtemp creates the directory `0700` with a suffix of letters and digits, so paths under it carry no newline either.
  const runDir = await fs.mkdtemp(path.join(tmpRoot, REBASE_TMP_PREFIX));
  try {
    const signingTail = signingFlags.length > 0 ? ` ${signingFlags.join(' ')}` : '';
    const todoLines: string[] = [];

    /**
     * `reword` picks the commit, then amends it with the message from a file;
     * a `squash` amends the folded commit the same way. Without a message, its
     * file is written during the rebase, by an `exec` that joins the messages:
     * git's own join would drop their lines that start with `#`. Plan validation
     * allows a message only on those two actions.
     */
    for (const entry of resolvedPlan) {
      const msgPath = planMessagePath(runDir, entry.sha);
      if (entry.message !== undefined) {
        await fs.writeFile(msgPath, normalizeCommitMessage(entry.message), {
          encoding: 'utf8',
          mode: 0o600,
        });
      } else if (entry.action === 'squash') {
        const message = await readOutputBytes(
          repo.root,
          ['show', '-s', '--format=%B', '--end-of-options', entry.sha],
          runner,
          ctx,
          { 'i18n.logOutputEncoding': 'UTF-8' },
        );
        const foldedPath = path.join(runDir, `folded-${entry.sha}.txt`);
        await fs.writeFile(foldedPath, foldedMessage(message), { encoding: 'latin1', mode: 0o600 });
        todoLines.push(joinExecLine(msgPath, foldedPath));
      }
      todoLines.push(`${entry.action === 'reword' ? 'pick' : entry.action} ${entry.sha}`);
      if (entry.message !== undefined || entry.action === 'squash') {
        todoLines.push(`${amendExecLine(msgPath)}${signingTail}`);
      }
    }

    const todoPath = path.join(runDir, 'git-rebase-todo');
    const editorScriptPath = path.join(runDir, 'seq-editor.mjs');

    await fs.writeFile(todoPath, `${todoLines.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 });

    const scriptSource =
      "import fs from 'node:fs';\nfs.copyFileSync(process.env.GIT_MCP_TODO_SRC, process.argv[2]);\n";
    await fs.writeFile(editorScriptPath, scriptSource, { encoding: 'utf8', mode: 0o700 });

    await fs.writeFile(path.join(gitDir, REBASE_TMP_POINTER_FILE), runDir, {
      encoding: 'utf8',
      mode: 0o600,
    });

    const editorCommand = `${posixShellQuote(process.execPath)} ${posixShellQuote(editorScriptPath)}`;
    return { editorCommand, todoPath };
  } catch (error) {
    await fs.rm(runDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

/**
 * Removes the plan's amend `exec` for the commit the rebase stopped on when it
 * is the next todo line. Skipping that commit, or continuing with nothing to
 * commit, leaves it unreplayed, and its amend would rewrite the previous commit
 * with this commit's message.
 */
export async function dropStoppedCommitAmend(gitDir: string): Promise<void> {
  const [runDir, done] = await Promise.all([
    readGitDirMarker(gitDir, REBASE_TMP_POINTER_FILE),
    readGitDirMarker(gitDir, 'rebase-merge/done'),
  ]);
  // The last `done` line is the command the rebase stopped on (`pick <sha>`, `squash <sha>`, …).
  const stoppedCommand = done?.split('\n').at(-1);
  const stoppedSha = stoppedCommand?.match(/^\S+ ([0-9a-f]+)/)?.[1];
  if (runDir === null || stoppedSha === undefined) return;

  const todoPath = path.join(gitDir, 'rebase-merge', 'git-rebase-todo');
  const [next, ...rest] = (await fs.readFile(todoPath, 'utf8')).split('\n');
  if (isPlanAmend(next, path.basename(planMessagePath(runDir, stoppedSha)))) {
    await fs.writeFile(todoPath, rest.join('\n'));
  }
}

/** First line of the commented template git commits for a `squash`, for the plan's amend to replace. */
const FOLD_TEMPLATE_RE = /^\S+ This is a combination of \d+ commits\.\n/;

/**
 * Puts a plan's amend `exec` back at the top of the todo when a hook or a
 * timeout stopped it before it replaced git's `squash` template. git does not
 * run a failed `exec` again, so going on would leave the template as the
 * commit's message.
 */
export async function requeueStoppedAmend(
  repo: ResolvedRepo,
  runner: GitRunner,
  ctx: Context,
): Promise<void> {
  const [runDir, done] = await Promise.all([
    readGitDirMarker(repo.gitDir, REBASE_TMP_POINTER_FILE),
    readGitDirMarker(repo.gitDir, 'rebase-merge/done'),
  ]);
  const stoppedCommand = done?.split('\n').at(-1);
  if (runDir === null || !isPlanAmend(stoppedCommand, path.basename(runDir))) return;

  const headMessage = await readOutputBytes(
    repo.root,
    ['show', '-s', '--format=%B', '--end-of-options', 'HEAD'],
    runner,
    ctx,
  );
  if (!FOLD_TEMPLATE_RE.test(headMessage)) return;
  const todoPath = path.join(repo.gitDir, 'rebase-merge', 'git-rebase-todo');
  const todo = await fs.readFile(todoPath, 'utf8');
  if (!todo.startsWith(`${stoppedCommand}\n`)) {
    await fs.writeFile(todoPath, `${stoppedCommand}\n${todo}`);
  }
}

/**
 * Reads the `configOverrides` for a rebase whose every `squash` is followed by
 * a plan amend. Its picks keep every line, and with `hasSquash` git's
 * commented fold template is committed for the amend to replace: git's own
 * cleanup would leave nothing, and stop the rebase, when every folded line
 * starts with `#`.
 */
export async function readPlanCleanup(
  root: string,
  hasSquash: boolean,
  runner: GitRunner,
  ctx: Context,
): Promise<Record<string, string>> {
  const mode = await readCleanupMode(root, runner, ctx);
  if (mode === 'strip') return { 'commit.cleanup': 'whitespace' };
  // `verbatim` is how a rebase already stores picks when the user sets no mode.
  if (hasSquash && (mode === '' || mode === 'default')) return { 'commit.cleanup': 'verbatim' };
  return {};
}

/** Todo commands that commit, if at all, without opening an editor on the message. */
const NO_EDITOR_COMMAND_RE =
  /^(?:(?:p|pick|d|drop|x|exec|b|break|l|label|t|reset|u|update-ref|noop)(?= |$)|(?:f|fixup) (?!-c )|(?:m|merge) -C )/;

/**
 * Reads the `configOverrides` for the rest of a rebase, so the commits it still
 * picks keep every line. None when git would open an editor on the way (to
 * commit staged changes itself, to finish a fold, or for a `squash`, `reword`,
 * or `merge`) and no plan amend follows: the server's editor changes nothing,
 * so git's own cleanup has to drop the template it shows there.
 */
export async function readRemainingPicksCleanup(
  repo: ResolvedRepo,
  gitCommitsStaged: boolean,
  runner: GitRunner,
  ctx: Context,
): Promise<Record<string, string>> {
  const [todo, amend] = await Promise.all([
    readGitDirMarker(repo.gitDir, 'rebase-merge/git-rebase-todo'),
    readGitDirMarker(repo.gitDir, 'rebase-merge/amend'),
  ]);
  const lines = todo?.split('\n') ?? [];
  const isSquash = (line: string) => line.startsWith('squash ');
  const isAmended = (idx: number) => isPlanAmend(lines[idx], REBASE_TMP_PREFIX);
  const finishesFold = amend !== null || gitCommitsStaged;
  const opensNoEditor =
    (!finishesFold || isAmended(0)) &&
    lines.every(
      (line, idx) => NO_EDITOR_COMMAND_RE.test(line) || (isSquash(line) && isAmended(idx + 1)),
    );
  if (!opensNoEditor) return {};
  return await readPlanCleanup(repo.root, finishesFold || lines.some(isSquash), runner, ctx);
}
