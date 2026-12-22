/**
 * @fileoverview Real-git tests that the seven tools with a maximum reduce a
 * larger value to it and say so, reject everything else as before, and reject
 * the larger value too with `GIT_CLAMP_LIMITS=false`.
 * @module tests/tools/clamped-limits.test
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { type AnyToolDefinition, z } from '@cyanheads/mcp-ts-core';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetServerConfig } from '@/config/server-config.js';
import { getToolDefinitions } from '@/mcp-server/tools/definitions/index.js';
import { initGitRunner } from '@/services/git/git-runner.js';
import { encodeOffsetCursor } from '@/services/git/parsers/log.js';
import { resetWorkingDirectory } from '@/services/git/working-directory.js';
import { createTempGitRepo, isolatedGitEnv, type TempGitRepo } from '../helpers/git-test-repo.js';
import { structuredOf as structured, textOf } from '../helpers/tool-result.js';

const counted = vi.hoisted(() => [] as Array<{ attributes: unknown; name: string; value: number }>);

vi.mock('@cyanheads/mcp-ts-core/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cyanheads/mcp-ts-core/utils')>()),
  createCounter: (name: string) => ({
    add: (value: number, attributes: unknown) => counted.push({ attributes, name, value }),
  }),
}));

/** Every field with a maximum, and the other inputs its tool needs. */
const FIELDS = [
  { tool: 'git_log', field: 'limit', min: 1, max: 500, args: {} },
  { tool: 'git_reflog', field: 'limit', min: 1, max: 500, args: {} },
  { tool: 'git_list_refs', field: 'limit', min: 1, max: 500, args: {} },
  { tool: 'git_blame', field: 'limit', min: 1, max: 5000, args: { filePath: 'README.md' } },
  {
    tool: 'git_changelog_analyze',
    field: 'maxCommits',
    min: 1,
    max: 1000,
    args: { reviewTypes: ['gaps'] },
  },
  {
    tool: 'git_changelog_analyze',
    field: 'maxTags',
    min: 1,
    max: 1000,
    args: { reviewTypes: ['gaps'] },
  },
  { tool: 'git_diff', field: 'maxBytes', min: 1024, max: 1_048_576, args: {} },
  { tool: 'git_diff', field: 'contextLines', min: 0, max: 100, args: {} },
  { tool: 'git_show', field: 'maxBytes', min: 1024, max: 1_048_576, args: {} },
] as const;

function toolNamed(name: string, tools = getToolDefinitions(false)): AnyToolDefinition {
  const found = tools.find((def) => def.name === name);
  if (found === undefined) throw new Error(`No tool named ${name}`);
  return found;
}

describe('inputs over their maximum', () => {
  let repo: TempGitRepo;

  beforeAll(async () => {
    await initGitRunner();
  });

  beforeEach(async () => {
    vi.stubEnv('GIT_SIGN_COMMITS', 'false');
    resetServerConfig();
    resetWorkingDirectory();
    repo = await createTempGitRepo();
    counted.length = 0;
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    resetServerConfig();
    resetWorkingDirectory();
    await repo.cleanup();
  });

  const call = (tool: string, args: Record<string, unknown> = {}) =>
    runToolContract(toolNamed(tool), { path: repo.dir, ...args });

  /** Adds `count` empty commits `c1`…, each tagged `t1`…, in one git process. */
  const importHistory = (count: number) => {
    const lines: string[] = [];
    for (let i = 1; i <= count; i += 1) {
      lines.push(
        'commit refs/heads/main',
        `committer T <t@example.com> ${1_700_000_000 + i} +0000`,
        `data ${`c${i}`.length}`,
        `c${i}`,
        ...(i === 1 ? ['from refs/heads/main^0'] : []),
        '',
        `reset refs/tags/t${i}`,
        'from refs/heads/main',
        '',
      );
    }
    execFileSync('git', ['fast-import', '--quiet'], {
      cwd: repo.dir,
      env: isolatedGitEnv(),
      input: lines.join('\n'),
    });
  };

  describe.each(FIELDS)('$tool $field', ({ tool, field, min, max, args }) => {
    it.each([
      [max + 1, String(max + 1)],
      [1e20, '100000000000000000000'],
    ])('reduces %d to the maximum and says so on both surfaces', async (requested, shown) => {
      const res = await call(tool, { ...args, [field]: requested });

      expect(res.isError, textOf(res)).toBeFalsy();
      const notice = `${field} ${shown} reduced to the maximum of ${max}.`;
      expect(structured(res).notice).toContain(notice);
      expect(textOf(res)).toContain(notice);
    });

    it('accepts the maximum itself, and the minimum, without a clamp notice', async () => {
      for (const value of [min, max]) {
        const res = await call(tool, { ...args, [field]: value });
        expect(res.isError, textOf(res)).toBeFalsy();
        expect(textOf(res)).not.toContain('reduced to the maximum');
      }
      expect(counted).toEqual([]);
    });

    it.each([
      [min - 1, `Too small: expected number to be >=${min}`],
      [-1e20, `Too small: expected number to be >=${min}`],
      [min + 0.5, 'Invalid input: expected int, received number'],
      [max + 0.5, 'Invalid input: expected int, received number'],
      [Number.NaN, 'Invalid input: expected number, received NaN'],
      [Number.POSITIVE_INFINITY, 'Invalid input: expected number, received Infinity'],
      ['many', 'Invalid input: expected number, received string'],
    ])('still rejects %s', async (value, message) => {
      const res = await call(tool, { ...args, [field]: value });
      expect(res.isError).toBe(true);
      expect(textOf(res)).toContain(`${field}: `);
      expect(textOf(res)).toContain(message);
    });

    it('advertises an integer with its minimum, and the maximum in the description only', () => {
      const schema = z.toJSONSchema(toolNamed(tool).input, { io: 'input' });
      const property = (schema.properties as Record<string, Record<string, unknown>>)[field];
      expect(property).toMatchObject({ type: 'integer', minimum: min });
      expect(property).not.toHaveProperty('maximum');
      expect(property?.description).toContain(`${min}–${max}`);
    });
  });

  it('writes one log record and one count per clamped field, the count without the value', async () => {
    const tool = toolNamed('git_diff');
    const ctx = createMockContext();
    await tool.handler(
      tool.input.parse({ path: repo.dir, maxBytes: 5_000_000, contextLines: 400 }),
      ctx as never,
    );

    const { calls } = ctx.log as typeof ctx.log & { calls: Array<{ data?: unknown; msg: string }> };
    expect(calls.filter((entry) => entry.msg.includes('maximum')).map((c) => c.data)).toEqual([
      { tool: 'git_diff', field: 'maxBytes', requested: 5_000_000, maximum: 1_048_576 },
      { tool: 'git_diff', field: 'contextLines', requested: 400, maximum: 100 },
    ]);
    expect(counted.map(({ value, attributes }) => ({ value, attributes }))).toEqual([
      { value: 1, attributes: { 'mcp.tool.name': 'git_diff', 'git.input.field': 'maxBytes' } },
      { value: 1, attributes: { 'mcp.tool.name': 'git_diff', 'git.input.field': 'contextLines' } },
    ]);
  });

  it('git_log pages at the maximum, and a cursor call clamps again', async () => {
    importHistory(700);

    const first = await call('git_log', { limit: 1000 });
    const page = structured(first);
    expect(page.commits).toHaveLength(500);
    expect(page.appliedFilters).toMatchObject({ limit: 500 });
    expect(textOf(first)).toContain('limit: 500');
    expect(page.notice).toBe('limit 1000 reduced to the maximum of 500; continue with nextCursor.');

    const atMaximum = structured(await call('git_log', { limit: 500 }));
    expect(page.nextCursor).toBe(atMaximum.nextCursor);

    const last = structured(await call('git_log', { limit: 1000, cursor: page.nextCursor }));
    expect(last.commits).toHaveLength(201);
    expect(last).not.toHaveProperty('nextCursor');
    expect(last.notice).toBe('limit 1000 reduced to the maximum of 500.');
  });

  it('git_log joins the clamp to a zero-result notice', async () => {
    const res = structured(await call('git_log', { limit: 1000, grep: '4242' }));
    expect(res.notice).toBe(
      'limit 1000 reduced to the maximum of 500. No commits matched grep=4242.',
    );
  });

  it('git_reflog pages at the maximum', async () => {
    const head = repo.git(['rev-parse', 'HEAD']).trim();
    const entries = Array.from(
      { length: 600 },
      (_, i) => `${head} ${head} T <t@example.com> ${1_700_000_000 + i} +0000\tcommit: e${i}\n`,
    );
    await fs.writeFile(path.join(repo.dir, '.git/logs/HEAD'), entries.join(''));

    const page = structured(await call('git_reflog', { limit: 1000 }));
    expect(page.entries).toHaveLength(500);
    expect(page.notice).toBe('limit 1000 reduced to the maximum of 500; continue with nextCursor.');

    const last = structured(await call('git_reflog', { limit: 1000, cursor: page.nextCursor }));
    expect(last.entries).toHaveLength(100);
    expect(last.notice).toBe('limit 1000 reduced to the maximum of 500.');

    const past = structured(
      await call('git_reflog', { limit: 1000, cursor: encodeOffsetCursor(600) }),
    );
    expect(past.notice).toMatch(/^limit 1000 reduced to the maximum of 500\. No more reflog /);
  });

  it('git_list_refs and git_changelog_analyze join the clamp to the notice for the maximum', async () => {
    importHistory(1002);

    const refs = structured(await call('git_list_refs', { kind: 'tags', limit: 2000 }));
    expect(refs).toMatchObject({ shown: 500, cap: 500, totalCount: 1002 });
    expect(refs.notice).toBe(
      'limit 2000 reduced to the maximum of 500. Showing 500 of 1002 tags; pass nextCursor to read the next page.',
    );

    const analyzed = structured(
      await call('git_changelog_analyze', {
        reviewTypes: ['gaps'],
        maxCommits: 5000,
        maxTags: 2000,
      }),
    );
    expect(analyzed).toMatchObject({ shown: 1000, cap: 1000 });
    expect(analyzed.notice).toBe(
      'maxCommits 5000 reduced to the maximum of 1000. maxTags 2000 reduced to the maximum of 1000. Commits capped at maxCommits=1000, the maximum; pass an older tag or commit as branch to inspect earlier commits. Tags capped at maxTags=1000, the maximum; call git_list_refs with kind: "tags" to page through every tag.',
    );
  });

  it('git_blame continues from the maximum, and says limit is unused for a full range', async () => {
    await repo.commitFile('long.txt', 'line\n'.repeat(6000), 'feat: long file');

    const cut = structured(await call('git_blame', { filePath: 'long.txt', limit: 9000 }));
    expect(cut).toMatchObject({ range: { start: 1, end: 5000 }, shown: 5000, cap: 5000 });
    expect(cut.notice).toBe(
      'limit 9000 reduced to the maximum of 5000. File has 6000 lines; showing 1–5000. Pass startLine: 5001 to continue.',
    );

    const range = structured(
      await call('git_blame', { filePath: 'long.txt', startLine: 1, endLine: 6000, limit: 9000 }),
    );
    expect(range.lines).toHaveLength(6000);
    expect(range.notice).toBe(
      'limit 9000 reduced to the maximum of 5000; it does not apply when both startLine and endLine are passed.',
    );
  });

  it('git_diff applies both maximums, and its truncation notice offers no larger maxBytes', async () => {
    const numbered = (edit: string) =>
      Array.from({ length: 400 }, (_, i) => (i === 200 ? edit : `line ${i}`)).join('\n');
    await repo.commitFile('context.txt', numbered('before'), 'feat: context');
    await repo.writeFile('context.txt', numbered('after'));
    const small = structured(await call('git_diff', { contextLines: 400 }));
    expect(String(small.patch)).toContain('@@ -101,201 +101,201 @@');

    await repo.writeFile('a.txt', `${'a'.repeat(99)}\n`.repeat(9000));
    await repo.writeFile('b.txt', `${'b'.repeat(99)}\n`.repeat(9000));
    repo.git(['add', '-A']);
    const cut = structured(
      await call('git_diff', { staged: true, maxBytes: 5_000_000, contextLines: 400 }),
    );
    expect(cut).toMatchObject({ truncated: true, cap: 1_048_576, truncatedFiles: ['b.txt'] });
    expect(cut.notice).toBe(
      'maxBytes 5000000 reduced to the maximum of 1048576. contextLines 400 reduced to the maximum of 100. Patch reached the maximum maxBytes limit and omitted whole files listed in truncatedFiles; call git_diff with paths to isolate one file, or use detail: "files".',
    );
  });

  it('git_show joins the clamp to its ceiling and binary notices', async () => {
    await repo.writeFile('big.txt', 'x'.repeat(1_200_000));
    await repo.writeFile('z.bin', 'z\0z');
    repo.git(['add', '-A']);
    repo.git(['commit', '-m', 'feat: big']);

    const cut = structured(await call('git_show', { filePath: 'big.txt', maxBytes: 5_000_000 }));
    expect(cut).toMatchObject({ truncated: true, cap: 1_048_576 });
    expect(cut.notice).toBe(
      'maxBytes 5000000 reduced to the maximum of 1048576. Line 1 exceeded the 1048576-byte maxBytes ceiling and was truncated at a UTF-8 boundary; git_show cannot return the rest of it.',
    );

    const binary = structured(await call('git_show', { filePath: 'z.bin', maxBytes: 5_000_000 }));
    expect(binary.notice).toBe(
      'maxBytes 5000000 reduced to the maximum of 1048576. Binary blob content is omitted from text output; size reports byte length.',
    );
  });

  describe('with GIT_CLAMP_LIMITS=false', () => {
    let tools: AnyToolDefinition[];

    beforeEach(async () => {
      vi.stubEnv('GIT_CLAMP_LIMITS', 'false');
      vi.resetModules();
      const registry = await import('@/mcp-server/tools/definitions/index.js');
      const runner = await import('@/services/git/git-runner.js');
      await runner.initGitRunner();
      tools = registry.getToolDefinitions(false);
    });

    afterEach(() => {
      vi.resetModules();
    });

    it.each(FIELDS)('$tool advertises and enforces the $field maximum', async (entry) => {
      const { tool, field, min, max, args } = entry;
      const definition = toolNamed(tool, tools);
      const schema = z.toJSONSchema(definition.input, { io: 'input' });
      expect((schema.properties as Record<string, unknown>)[field]).toMatchObject({
        type: 'integer',
        minimum: min,
        maximum: max,
      });

      const rejected = await runToolContract(definition, {
        path: repo.dir,
        ...args,
        [field]: max + 1,
      });
      expect(rejected.isError).toBe(true);
      expect(textOf(rejected)).toContain(
        `Invalid arguments for tool ${tool}: ${field}: Too big: expected number to be <=${max}`,
      );

      const accepted = await runToolContract(definition, {
        path: repo.dir,
        ...args,
        [field]: max,
      });
      expect(accepted.isError, textOf(accepted)).toBeFalsy();
      expect(counted).toEqual([]);
    });
  });
});
