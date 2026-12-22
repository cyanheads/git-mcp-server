/**
 * @fileoverview Ref resolution shared across read, write, sequencer, and remote
 * operations: ref and `HEAD` SHA lookup, resolve-or-throw for caller-supplied
 * refs, and the current branch name.
 * @module services/git/operations/ref-resolution
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { notFound } from '@cyanheads/mcp-ts-core/errors';
import { getGitRunner } from '../git-runner.js';

/**
 * Resolves a git ref to its full commit/object SHA, returning `null` when the
 * ref does not exist (such as `HEAD` in an unborn repository), is a negated
 * revision spec (such as `^HEAD`), or names no object in the repository. A
 * `rev:path` spec resolves without that object check, so a submodule's gitlink
 * entry still resolves.
 */
export async function resolveRefSha(
  root: string,
  ref: string,
  ctx: Context,
): Promise<string | null> {
  if (ref.startsWith('^')) return null;
  const runner = getGitRunner();
  // `rev-parse --verify` echoes any full-length hex SHA unchecked; `^{object}` requires the object.
  const spec = ref.includes(':') ? ref : `${ref}^{object}`;
  const res = await runner.exec(
    ['rev-parse', '--verify', '--end-of-options', spec],
    { cwd: root, allowNonZeroExit: [1, 128] },
    ctx,
  );
  if (res.exitCode !== 0) return null;
  const sha = res.stdout.trim();
  return sha.length > 0 && !sha.startsWith('^') ? sha : null;
}

/**
 * Resolves a git ref to its full SHA like `resolveRefSha`, but throws
 * `NotFound` with the caller's `message` and `data` when it does not resolve.
 * Both are caller-visible, so each call site keeps its own wording and
 * `data.reason` (usually `ref_not_found`).
 */
export async function requireRefSha(
  root: string,
  ref: string,
  ctx: Context,
  message: string,
  data: { reason: string } & Record<string, unknown>,
): Promise<string> {
  const sha = await resolveRefSha(root, ref, ctx);
  if (sha === null) {
    throw notFound(message, data);
  }
  return sha;
}

/** Returns the current `HEAD` commit SHA, or `null` in an unborn repository. */
export function getHeadSha(root: string, ctx: Context): Promise<string | null> {
  return resolveRefSha(root, 'HEAD^{commit}', ctx);
}

/**
 * Returns the name of the branch `HEAD` points at (an unborn branch included),
 * or `null` when `HEAD` is detached. Read from the full ref: `--short` turns a
 * name a tag also uses into `heads/<name>`, which names no branch.
 */
export async function readCurrentBranch(root: string, ctx: Context): Promise<string | null> {
  const runner = getGitRunner();
  const res = await runner.exec(
    ['symbolic-ref', 'HEAD'],
    { cwd: root, allowNonZeroExit: [1, 128] },
    ctx,
  );
  return res.exitCode === 0 ? res.stdout.trim().replace(/^refs\/heads\//, '') || null : null;
}
