/**
 * @fileoverview Finds the hook that made a git command fail, from the trace2
 * event stream git writes about itself: every hook git starts is a
 * `child_start` event naming it, and its exit code follows in `child_exit`. A
 * hook prints to the same streams as git and can print anything git does, so
 * its output never decides. The trace covers hooks wherever git finds them
 * (`core.hooksPath`, a template, a linked worktree, `hook.<name>.command`).
 * @module services/git/hook-trace
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { FailedHook, GitHookName, HookTrace } from './types.js';

/** The `reference-transaction` states whose failure stops the update; git ignores it in any other. */
const BLOCKING_TRANSACTION_STATES: ReadonlySet<string | undefined> = new Set([
  'preparing',
  'prepared',
]);

/** The fields read from a trace2 event; `sid` nests one `/` per git process started by another. */
interface TraceEvent {
  argv?: string[];
  child_id?: number;
  code?: number;
  event: string;
  hook_name?: string;
  name?: string;
  sid: string;
}

/** What one traced git process did. */
interface TracedProcess {
  argv: string[];
  exitCode?: number;
  name?: string;
  /** Hooks running now, by child id. */
  runningHooks: Map<number, { argv: string[]; name: string }>;
}

function parseEvent(line: string): TraceEvent | undefined {
  // A process stopped mid-write leaves a partial last line.
  try {
    return JSON.parse(line) as TraceEvent;
  } catch {
    return;
  }
}

/**
 * Reads which of `hooks` failed in a git command and the git processes it
 * started. Git run from inside a hook is left out, and so is the
 * `git receive-pack` a push to a local path starts: its hooks are the remote's.
 */
export function parseHookTrace(trace: string, hooks: readonly GitHookName[]): HookTrace {
  const watched: ReadonlySet<string> = new Set(hooks);
  const processes = new Map<string, TracedProcess>();
  const ignored = new Set<string>();
  const failedBySid = new Map<string, FailedHook>();
  let rootSid: string | undefined;

  for (const line of trace.split('\n')) {
    const event = line.length > 0 ? parseEvent(line) : undefined;
    if (event === undefined) continue;
    const { sid } = event;
    rootSid ??= sid;
    if (ignored.has(sid)) continue;

    let traced = processes.get(sid);
    if (traced === undefined) {
      const parentSid = sid.slice(0, sid.lastIndexOf('/'));
      const parent = sid === rootSid ? undefined : processes.get(parentSid);
      if (ignored.has(parentSid) || (parent?.runningHooks.size ?? 0) > 0) {
        ignored.add(sid);
        continue;
      }
      traced = { argv: [], runningHooks: new Map() };
      processes.set(sid, traced);
    }

    switch (event.event) {
      case 'start':
        traced.argv = event.argv ?? [];
        break;
      case 'cmd_name':
        traced.name = event.name ?? '';
        if (event.name === 'receive-pack') ignored.add(sid);
        break;
      case 'child_start':
        if (event.hook_name !== undefined && event.child_id !== undefined) {
          traced.runningHooks.set(event.child_id, {
            argv: event.argv ?? [],
            name: event.hook_name,
          });
        }
        break;
      case 'child_exit': {
        const hook = traced.runningHooks.get(event.child_id ?? -1);
        if (hook === undefined) break;
        traced.runningHooks.delete(event.child_id ?? -1);
        const blocks =
          hook.name !== 'reference-transaction' ||
          BLOCKING_TRANSACTION_STATES.has(hook.argv.at(-1));
        if (event.code !== 0 && watched.has(hook.name) && blocks) {
          failedBySid.set(sid, {
            name: hook.name as GitHookName,
            exitCode: event.code ?? -1,
            command: traced.argv,
            nested: sid !== rootSid,
          });
        }
        break;
      }
      case 'exit':
        traced.exitCode = event.code ?? 0;
        break;
    }
  }

  const rootName = rootSid !== undefined ? processes.get(rootSid)?.name : undefined;
  const otherFailures = [...processes].some(
    ([sid, traced]) =>
      sid !== rootSid &&
      traced.name === rootName &&
      traced.exitCode !== undefined &&
      traced.exitCode !== 0 &&
      ![...failedBySid.keys()].some((failed) => failed === sid || failed.startsWith(`${sid}/`)),
  );
  return { failed: [...failedBySid.values()], otherFailures };
}

/** A private file git appends its trace2 events to, for one command. */
export interface HookTraceFile {
  env: Record<string, string | undefined>;
  read(): Promise<string>;
  remove(): Promise<void>;
}

/**
 * Creates the trace file, or returns `undefined` when the temporary directory
 * cannot hold one: the command then runs untraced and a hook's failure is
 * reported as git's own. The directory is `0700`, since a trace holds argv.
 */
export async function createHookTraceFile(): Promise<HookTraceFile | undefined> {
  let dir: string;
  try {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'git-mcp-server-trace-'));
  } catch {
    return;
  }
  const file = path.join(dir, 'events');
  return {
    // Without a parent's session id, the command's own is the top of its trace.
    env: { GIT_TRACE2_EVENT: file, GIT_TRACE2_PARENT_SID: undefined },
    read: () => fs.readFile(file, 'utf8').catch(() => ''),
    remove: () => fs.rm(dir, { recursive: true, force: true }).catch(() => {}),
  };
}
