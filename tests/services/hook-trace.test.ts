/**
 * @fileoverview Tests for `parseHookTrace`: which hook failures in git's trace2
 * events belong to a command, on event streams with the fields git 2.56 writes.
 * @module tests/services/hook-trace.test
 */

import { describe, expect, it } from 'vitest';
import { parseHookTrace } from '@/services/git/hook-trace.js';

const TOP = '20261222T100000.000000Z-H1-P1';

/** One trace2 event line. */
function event(sid: string, fields: Record<string, unknown>): string {
  return JSON.stringify({ sid, thread: 'main', ...fields });
}

function start(sid: string, name: string, argv: string[] = ['git', name]): string[] {
  return [event(sid, { event: 'start', argv }), event(sid, { event: 'cmd_name', name })];
}

function hook(sid: string, id: number, name: string, code: number, args: string[] = []): string[] {
  return [
    event(sid, {
      event: 'child_start',
      child_id: id,
      child_class: 'hook',
      hook_name: name,
      argv: [`.git/hooks/${name}`, ...args],
    }),
    event(sid, { event: 'child_exit', child_id: id, pid: 9, code }),
  ];
}

describe('parseHookTrace', () => {
  it('reports a failed hook with the exit code and the command that ran it', () => {
    const trace = [
      ...start(TOP, 'switch', ['git', 'switch', 'n1']),
      ...hook(TOP, 0, 'post-checkout', 3),
    ];
    expect(parseHookTrace(trace.join('\n'), ['post-checkout'])).toEqual({
      failed: [
        { name: 'post-checkout', exitCode: 3, command: ['git', 'switch', 'n1'], nested: false },
      ],
      otherFailures: false,
    });
  });

  it('leaves out hooks that passed, hooks nobody asked about, and children that are not hooks', () => {
    const trace = [
      ...start(TOP, 'rebase'),
      ...hook(TOP, 0, 'pre-rebase', 0),
      ...hook(TOP, 1, 'post-rewrite', 1),
      event(TOP, { event: 'child_start', child_id: 2, child_class: '?', argv: ['git', 'notes'] }),
      event(TOP, { event: 'child_exit', child_id: 2, code: 1 }),
    ];
    expect(parseHookTrace(trace.join('\n'), ['pre-rebase']).failed).toEqual([]);
  });

  it('counts a reference-transaction failure only in the states that stop the update', () => {
    for (const [state, blocks] of [
      ['preparing', true],
      ['prepared', true],
      ['committed', false],
      ['aborted', false],
    ] as const) {
      const trace = [...start(TOP, 'branch'), ...hook(TOP, 0, 'reference-transaction', 1, [state])];
      const { failed } = parseHookTrace(trace.join('\n'), ['reference-transaction']);
      expect(failed, state).toHaveLength(blocks ? 1 : 0);
    }
  });

  it('reads hooks of git processes the command starts, but not of git run inside a hook', () => {
    const child = `${TOP}/c1`;
    const [hookStart, hookExit] = hook(TOP, 0, 'pre-commit', 0) as [string, string];
    const insideHook = [
      ...start(child, 'switch'),
      ...hook(child, 0, 'post-checkout', 7),
      ...start(`${child}/c2`, 'commit'),
      ...hook(`${child}/c2`, 0, 'pre-commit', 7),
    ];
    const watched = ['post-checkout', 'pre-commit'] as const;
    const during = [...start(TOP, 'commit'), hookStart, ...insideHook, hookExit].join('\n');
    expect(parseHookTrace(during, watched).failed).toEqual([]);
    expect(
      parseHookTrace([...start(TOP, 'rebase'), ...insideHook].join('\n'), watched).failed.map(
        (failed) => failed.name,
      ),
    ).toEqual(['post-checkout', 'pre-commit']);
  });

  it("leaves out the remote's hooks when a push to a local path runs receive-pack", () => {
    const remote = `${TOP}/r1`;
    const trace = [
      ...start(TOP, 'push'),
      ...start(remote, 'receive-pack'),
      ...hook(remote, 0, 'reference-transaction', 1, ['prepared']),
      ...start(`${remote}/r2`, 'update-ref'),
      ...hook(`${remote}/r2`, 0, 'reference-transaction', 1, ['prepared']),
    ];
    expect(parseHookTrace(trace.join('\n'), ['reference-transaction']).failed).toEqual([]);
  });

  it('says when the same command also failed for another remote without a hook', () => {
    const [one, two] = [`${TOP}/f1`, `${TOP}/f2`];
    const refused = [
      ...start(one, 'fetch', ['git', 'fetch', 'one']),
      ...hook(one, 0, 'reference-transaction', 1, ['prepared']),
      event(one, { event: 'exit', code: 128 }),
      // git's own connectivity check exits 1 on an ordinary fetch.
      ...start(`${one}/x`, 'rev-list'),
      event(`${one}/x`, { event: 'exit', code: 1 }),
    ];
    const second = (code: number) => [
      ...start(two, 'fetch', ['git', 'fetch', 'two']),
      event(two, { event: 'exit', code }),
    ];
    const parse = (code: number) =>
      parseHookTrace([...start(TOP, 'fetch'), ...refused, ...second(code)].join('\n'), [
        'reference-transaction',
      ]);
    expect(parse(0)).toMatchObject({
      failed: [{ command: ['git', 'fetch', 'one'], nested: true }],
      otherFailures: false,
    });
    expect(parse(128).otherFailures).toBe(true);
  });

  it('keeps what came before a line cut short, and reads an empty trace as no failure', () => {
    const trace = [...start(TOP, 'switch'), ...hook(TOP, 0, 'post-checkout', 1), '{"event":"exi'];
    expect(parseHookTrace(trace.join('\n'), ['post-checkout']).failed).toHaveLength(1);
    expect(parseHookTrace('', ['post-checkout'])).toEqual({ failed: [], otherFailures: false });
  });
});
