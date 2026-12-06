/**
 * @fileoverview Commit and tag message helpers shared by the local-write and
 * sequencer operations: escape normalization for model-supplied messages and a
 * private temporary message file for `git ... -F`.
 * @module services/git/operations/commit-message
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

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
  content: string,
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
