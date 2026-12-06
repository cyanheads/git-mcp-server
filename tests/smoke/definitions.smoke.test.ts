/**
 * @fileoverview Surface smoke tests for `git-mcp-server` definitions, schemas,
 * annotations, linter compliance, and published skill tree.
 * @module tests/smoke/definitions.smoke.test
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from '@cyanheads/mcp-ts-core';
import { validateDefinitions, validateSkillTree } from '@cyanheads/mcp-ts-core/linter';
import { describe, expect, it } from 'vitest';
import { allPromptDefinitions } from '@/mcp-server/prompts/definitions/index.js';
import { allResourceDefinitions } from '@/mcp-server/resources/definitions/index.js';
import { getToolDefinitions } from '@/mcp-server/tools/definitions/index.js';

const allToolDefinitions = getToolDefinitions(false);
const ALL_TOOL_NAMES = allToolDefinitions.map((t) => t.name);

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const EXPECTED_TOOL_NAMES: readonly string[] = [
  'git_set_working_dir',
  'git_status',
  'git_wrapup_instructions',
  'git_diff',
  'git_log',
  'git_show',
  'git_blame',
  'git_reflog',
  'git_list_refs',
  'git_changelog_analyze',
  'git_add',
  'git_commit',
  'git_restore',
  'git_reset',
  'git_stash',
  'git_clean',
  'git_switch',
  'git_branch',
  'git_tag',
  'git_merge',
  'git_rebase',
  'git_cherry_pick',
  'git_revert',
  'git_remote',
  'git_fetch',
  'git_pull',
  'git_push',
  'git_clone',
  'git_init',
  'git_worktree',
];

const EXPECTED_READ_ONLY_TOOLS = new Set<string>([
  'git_set_working_dir',
  'git_status',
  'git_wrapup_instructions',
  'git_diff',
  'git_log',
  'git_show',
  'git_blame',
  'git_reflog',
  'git_list_refs',
  'git_changelog_analyze',
]);

const EXPECTED_OPEN_WORLD_TOOLS = new Set<string>([
  'git_fetch',
  'git_pull',
  'git_push',
  'git_clone',
]);

const REGEX_LOOKAROUND_TOKENS = ['(?=', '(?!', '(?<=', '(?<!'] as const;

interface SchemaViolation {
  detail: string;
  jsonPath: string;
}

/** Recursively walks a JSON Schema tree and collects portability violations. */
function walkJsonSchema(node: unknown, jsonPath: string, violations: SchemaViolation[]): void {
  if (node === null || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      walkJsonSchema(node[i], `${jsonPath}[${i}]`, violations);
    }
    return;
  }

  const record = node as Record<string, unknown>;

  if (typeof record.pattern === 'string') {
    for (const token of REGEX_LOOKAROUND_TOKENS) {
      if (record.pattern.includes(token)) {
        violations.push({
          jsonPath: `${jsonPath}.pattern`,
          detail: `regex lookaround "${token}" in pattern ${JSON.stringify(record.pattern)}`,
        });
      }
    }
  }

  if (typeof record.exclusiveMinimum === 'number') {
    violations.push({
      jsonPath: `${jsonPath}.exclusiveMinimum`,
      detail: `Draft-7 numeric exclusiveMinimum (${record.exclusiveMinimum})`,
    });
  }

  for (const [key, value] of Object.entries(record)) {
    walkJsonSchema(value, `${jsonPath}.${key}`, violations);
  }
}

describe('git-mcp-server definition surface smoke tests', () => {
  it('registers the exact 30 tools, working-directory resource, and git_wrapup prompt', () => {
    expect(ALL_TOOL_NAMES).toHaveLength(30);
    expect(new Set(ALL_TOOL_NAMES)).toEqual(new Set(EXPECTED_TOOL_NAMES));
    expect(allToolDefinitions).toHaveLength(30);

    expect(allResourceDefinitions.map((r) => r.name)).toContain('working-directory');
    expect(allPromptDefinitions.map((p) => p.name)).toContain('git_wrapup');
  });

  it('passes validateDefinitions with 0 errors and 0 warnings', () => {
    const report = validateDefinitions({
      tools: allToolDefinitions,
      resources: allResourceDefinitions,
      prompts: allPromptDefinitions,
    });

    expect(report.errors).toEqual([]);
    expect(report.warnings).toEqual([]);
    expect(report.passed).toBe(true);
  });

  it('passes validateSkillTree("skills") with 0 problems', async () => {
    const problems = await validateSkillTree(path.join(REPO_ROOT, 'skills'));
    expect(problems).toEqual([]);
  });

  it('emits portable JSON Schemas without root combinators, lookarounds, or numeric exclusiveMinimum', () => {
    const rootCombinatorViolations: string[] = [];
    const nestedViolations: string[] = [];

    for (const def of allToolDefinitions) {
      const schema = z.toJSONSchema(def.input) as Record<string, unknown>;

      for (const combinator of ['anyOf', 'oneOf', 'allOf'] as const) {
        if (combinator in schema) {
          rootCombinatorViolations.push(`${def.name}: root contains "${combinator}"`);
        }
      }

      const found: SchemaViolation[] = [];
      walkJsonSchema(schema, def.name, found);
      for (const v of found) {
        nestedViolations.push(`${v.jsonPath}: ${v.detail}`);
      }
    }

    expect(rootCombinatorViolations).toEqual([]);
    expect(nestedViolations).toEqual([]);
  });

  it('declares truthful openWorldHint and readOnlyHint annotations on all 30 tools', () => {
    const openWorldTools = new Set<string>();
    const readOnlyTools = new Set<string>();

    for (const def of allToolDefinitions) {
      expect(def.annotations, `${def.name} must define annotations`).toBeDefined();
      expect(
        typeof def.annotations?.openWorldHint,
        `${def.name} must explicitly declare boolean openWorldHint`,
      ).toBe('boolean');
      expect(
        typeof def.annotations?.readOnlyHint,
        `${def.name} must explicitly declare boolean readOnlyHint`,
      ).toBe('boolean');

      if (def.annotations?.openWorldHint === true) {
        openWorldTools.add(def.name);
      }
      if (def.annotations?.readOnlyHint === true) {
        readOnlyTools.add(def.name);
      }
    }

    expect(openWorldTools).toEqual(EXPECTED_OPEN_WORLD_TOOLS);
    expect(readOnlyTools).toEqual(EXPECTED_READ_ONLY_TOOLS);
  });
});
