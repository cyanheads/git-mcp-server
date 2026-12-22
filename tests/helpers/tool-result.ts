/**
 * @fileoverview Readers for the result `runToolContract` returns: its text,
 * structured output, and error. `successOf` also asserts the call succeeded.
 * @module tests/helpers/tool-result
 */

import type { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { expect } from 'vitest';

export type ContractResult = Awaited<ReturnType<typeof runToolContract>>;

/** Every text block of `content`, one per line. */
export function textOf(result: ContractResult): string {
  return result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n');
}

/** `structuredContent`, or an empty object when the result has none. */
export function structuredOf<T = Record<string, unknown>>(result: ContractResult): T {
  return (result.structuredContent ?? {}) as T;
}

/** Structured output of a call that must succeed. */
export function successOf(result: ContractResult): Record<string, unknown> {
  expect(result.isError, textOf(result)).not.toBe(true);
  return structuredOf(result);
}

/** The structured error, or an empty object for a result without one. */
export function errorOf(result: ContractResult): {
  code?: number;
  data?: Record<string, unknown> & { recovery?: { hint?: string } };
  message?: string;
} {
  return structuredOf<{ error?: ReturnType<typeof errorOf> }>(result).error ?? {};
}
