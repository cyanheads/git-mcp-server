/**
 * @fileoverview Commit and tag message helpers shared by the local-write and
 * sequencer operations: escape normalization for model-supplied messages, a
 * private temporary message file for `git ... -F`, and the config that keeps
 * git from dropping lines of a message it stores without an editor.
 * @module services/git/operations/commit-message
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Context } from '@cyanheads/mcp-ts-core';
import type { GitRunner } from '../git-runner.js';

/** Reads the user's `commit.cleanup`, or `''` when it is unset. */
export async function readCleanupMode(
  root: string,
  runner: GitRunner,
  ctx: Context,
): Promise<string> {
  const res = await runner.exec(
    ['config', '--get', 'commit.cleanup'],
    { cwd: root, allowNonZeroExit: [1] },
    ctx,
  );
  return res.stdout.trim();
}

/**
 * Reads the `configOverrides` that keep every line of a message on a call that
 * commits without an editor: `commit.cleanup=whitespace` in place of a user
 * setting listed in `dropping`, otherwise none, since git's own default and the
 * other modes already keep lines starting with the comment character.
 *
 * `scissors` drops only what follows a cut line. Name it in `dropping` where no
 * stop can follow: an operation that can stop on conflicts also uses it to lay
 * out `MERGE_MSG` for whoever concludes it.
 */
export async function readCleanupOverride(
  root: string,
  dropping: ReadonlyArray<'strip' | 'scissors'>,
  runner: GitRunner,
  ctx: Context,
): Promise<Record<string, string>> {
  const mode = await readCleanupMode(root, runner, ctx);
  return dropping.some((name) => name === mode) ? { 'commit.cleanup': 'whitespace' } : {};
}

/**
 * Normalizes model-escaped `\n`, `\r\n`, and `\t` sequences in a commit or
 * merge message when the message contains no real line breaks. Messages that
 * already contain real `\n` or `\r` characters are preserved verbatim so quoted
 * literal `\n` escapes survive untouched.
 */
export function normalizeCommitMessage(message: string): string {
  if (message.includes('\n') || message.includes('\r')) {
    return message;
  }
  return message.replaceAll('\\r\\n', '\n').replaceAll('\\n', '\n').replaceAll('\\t', '\t');
}

/**
 * Writes `content` to a message file inside a private `0700` temporary
 * directory, invokes `fn` with the file path, and always removes the directory
 * in `finally`.
 */
export async function withPrivateTempMessageFile<T>(
  content: Buffer | string,
  fn: (filePath: string) => Promise<T>,
): Promise<T> {
  // mkdtemp creates the directory with mode 0700.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'git-mcp-msg-'));
  try {
    const filePath = path.join(dir, 'message.txt');
    await fs.writeFile(filePath, content, { encoding: 'utf8', mode: 0o600 });
    return await fn(filePath);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
