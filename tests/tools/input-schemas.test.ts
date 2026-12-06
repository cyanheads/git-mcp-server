/**
 * @fileoverview Behavior of the shared input validators in
 * `src/mcp-server/tools/schemas/input-schemas.ts` beyond leading-dash and
 * control-character rejection (covered by the argument-injection suites).
 * @module tests/tools/input-schemas
 */

import { describe, expect, it } from 'vitest';
import { safePathSchema } from '@/mcp-server/tools/schemas/input-schemas.js';

describe('safePathSchema', () => {
  it('keeps leading and trailing spaces, which are part of a file name', () => {
    expect(safePathSchema.parse(' leading')).toBe(' leading');
    expect(safePathSchema.parse('trailing ')).toBe('trailing ');
  });

  it('rejects empty and whitespace-only paths', () => {
    expect(safePathSchema.safeParse('').success).toBe(false);
    expect(safePathSchema.safeParse('   ').success).toBe(false);
  });
});
