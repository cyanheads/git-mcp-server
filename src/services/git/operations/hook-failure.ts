/**
 * @fileoverview Reports a hook that failed a git command: a notice when the
 * operation had already finished, or `hook_rejected` with the state it left.
 * The caller reads that state; nothing here interprets what the hook printed.
 * @module services/git/operations/hook-failure
 */

import { type McpError, validationError } from '@cyanheads/mcp-ts-core/errors';
import { redactCredentials } from '../git-runner.js';
import type { FailedHook, GitRunResult, RecoveryEntry } from '../types.js';

/** The hook that failed `res`, or `undefined` when none did. */
export function failedHookOf(res: GitRunResult): FailedHook | undefined {
  return res.hookTrace?.failed[0];
}

/**
 * Everything git and the hook printed, redacted. git sends a hook's stdout to
 * stderr, except `pre-push`, whose stdout is the command's own.
 */
function hookOutputOf(res: GitRunResult, hook: FailedHook): string {
  const output = hook.name === 'pre-push' ? `${res.stdout}${res.stderr}` : res.stderr;
  return redactCredentials(output.trim());
}

function describeExit({ exitCode }: FailedHook): string {
  return exitCode === -1 ? 'could not be started' : `exited with code ${exitCode}`;
}

/**
 * `hook_rejected` for a `git commit` that exit 1 and no other cause show a hook
 * stopped, without naming which: stderr holds only that hook's output.
 */
export function unnamedCommitHookError(res: GitRunResult): McpError {
  const stderr = redactCredentials(res.stderr.trim());
  return validationError(
    `git commit was rejected by a hook: ${stderr || '(the hook printed nothing)'}`,
    { reason: 'hook_rejected', hookOutput: stderr },
  );
}

/** The notice for `operation` ("The switch"), which was complete when `hook` failed. */
export function hookFailedAfterNotice(
  operation: string,
  res: GitRunResult,
  hook: FailedHook,
): string {
  return `${operation} is complete, but the ${hook.name} hook then ${describeExit(hook)}, so what it sets up may be missing. git and the hook printed:\n${hookOutputOf(res, hook) || '(nothing)'}`;
}

/**
 * Builds `hook_rejected` for an operation `hook` stopped. `state` says in
 * sentences what the failure left behind, `hint` how to go on from there, and
 * `captures` lists the recovery captures made before the operation ran.
 */
export function hookRejectedError(
  res: GitRunResult,
  hook: FailedHook,
  failure: {
    captures?: readonly RecoveryEntry[] | undefined;
    command: string;
    data?: Record<string, unknown>;
    hint: string;
    state: string;
  },
): McpError {
  const hookOutput = hookOutputOf(res, hook);
  const captures = failure.captures ?? [];
  const captured =
    captures.length > 0
      ? ` Captured before it ran: ${captures.map((entry) => `${entry.kind} ${entry.hash}`).join(', ')}.`
      : '';
  return validationError(
    `git ${failure.command} was rejected by the ${hook.name} hook, which ${describeExit(hook)}. ${failure.state}${captured} git and the hook printed: ${hookOutput || '(nothing)'}`,
    {
      reason: 'hook_rejected',
      hook: hook.name,
      hookOutput,
      ...failure.data,
      ...(captures.length > 0 ? { captures } : {}),
      recovery: { hint: failure.hint },
    },
  );
}
