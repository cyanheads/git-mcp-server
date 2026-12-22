/**
 * @fileoverview Integer inputs with a maximum: the schema that validates and
 * advertises them, and the clamp that reduces a larger value to the maximum and
 * says so. With `GIT_CLAMP_LIMITS=false` the schema rejects the larger value,
 * so none reaches the clamp.
 * @module mcp-server/tools/schemas/capped-inputs
 */

import { type Context, z } from '@cyanheads/mcp-ts-core';
import { ATTR_MCP_TOOL_NAME, createCounter } from '@cyanheads/mcp-ts-core/utils';
import { isClampLimitsMode } from '@/config/server-config.js';

/** Largest page `git_log`, `git_reflog`, and `git_list_refs` return. */
export const MAX_PAGE_SIZE = 500;

const clampedInputs = createCounter(
  'git.input.clamped',
  'Tool inputs above their maximum, reduced to it',
  '{inputs}',
);

/**
 * Integer from `min` to `max`. While clamping is on, a larger integer of any
 * size also passes and the advertised schema carries no `maximum`: state it in
 * the description, and pass the value through {@link clampInputs}.
 */
export function cappedIntSchema(min: number, max: number) {
  const strict = z.number().int().min(min).max(max);
  if (!isClampLimitsMode()) return strict;
  // Not `.int()`: it also rejects integers past the safe-integer range. The strict schema words every rejection.
  return z
    .number()
    .check((payload) => {
      const { value } = payload;
      if (Number.isInteger(value) && value >= min) return;
      for (const issue of strict.safeParse(value).error?.issues ?? []) {
        // A finished issue is a valid raw one; only Zod's `invalid_format` typing, not produced here, disagrees.
        payload.issues.push({ ...issue, input: value } as z.core.$ZodRawIssue);
      }
    })
    .meta({ type: 'integer', minimum: min });
}

/** Inputs after {@link clampInputs}, and the notice for those it reduced. */
export interface ClampedInputs<Field extends string> {
  /**
   * Puts the clamp's sentences before `notice`. `consequence` ends the last of
   * them, for what the reduced value means to this result. Without a clamp,
   * returns `notice` as it came.
   */
  joinNotice<Notice extends string | undefined>(
    notice: Notice,
    consequence?: string,
  ): Notice | string;
  /** The values to use, each at most its maximum. */
  values: Record<Field, number>;
}

/** Reduces each input over its maximum, writing one log record and one count for it. */
export function clampInputs<Field extends string>(
  ctx: Context,
  tool: string,
  input: Readonly<Record<NoInfer<Field>, number>>,
  maximums: Readonly<Record<Field, number>>,
): ClampedInputs<Field> {
  const values: Record<Field, number> = { ...maximums };
  const sentences: string[] = [];
  for (const field of Object.keys(maximums) as Field[]) {
    const requested = input[field];
    const maximum = maximums[field];
    if (requested <= maximum) {
      values[field] = requested;
      continue;
    }
    ctx.log.info('Input reduced to its maximum', { tool, field, requested, maximum });
    clampedInputs.add(1, { [ATTR_MCP_TOOL_NAME]: tool, 'git.input.field': field });
    sentences.push(`${field} ${requested} reduced to the maximum of ${maximum}`);
  }
  return {
    values,
    joinNotice(notice, consequence) {
      if (sentences.length === 0) return notice;
      const ending = consequence === undefined ? '' : `; ${consequence}`;
      const clamped = `${sentences.join('. ')}${ending}.`;
      return notice === undefined ? clamped : `${clamped} ${notice}`;
    },
  };
}
