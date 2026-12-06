/**
 * @fileoverview POSIX `/bin/sh` single-quoting for values embedded in
 * server-built shell text: `git_clean` and `git_push` manual-fallback hints and
 * `git_rebase` plan `exec` lines and sequence-editor commands.
 * @module services/git/operations/posix-shell-quote
 */

/** Single-quotes an arbitrary value for safe POSIX `/bin/sh` interpolation. */
export function posixShellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
