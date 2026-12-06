/**
 * @fileoverview Flat multi-mode input validation for tools whose `mode` /
 * `kind` discriminator selects which fields apply (`git_list_refs`,
 * `git_stash`, `git_branch`, `git_tag`, `git_remote`, `git_worktree`, and the
 * four sequencer tools).
 * @module services/git/operations/multi-mode-fields
 */

import { validationError } from '@cyanheads/mcp-ts-core/errors';

/**
 * Enforces flat multi-mode tool input rules: verifies every required field for
 * the selected `mode` / `kind` is present (`missing_field`) and no disallowed
 * field from another arm was supplied (`invalid_combination`).
 */
export function assertMultiModeFields(
  discriminatorValue: string,
  input: Record<string, unknown>,
  required: readonly string[],
  allowed: readonly string[],
): void {
  const allowedSet = new Set(allowed);

  for (const field of required) {
    const value = input[field];
    const isEmptyString = typeof value === 'string' && value.trim().length === 0;
    const isEmptyArray = Array.isArray(value) && value.length === 0;
    if (value === undefined || value === null || isEmptyString || isEmptyArray) {
      throw validationError(`Field "${field}" is required for mode "${discriminatorValue}".`, {
        reason: 'missing_field',
        field,
        mode: discriminatorValue,
      });
    }
  }

  const disallowed: string[] = [];
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue;
    if (!allowedSet.has(key)) {
      disallowed.push(key);
    }
  }

  if (disallowed.length > 0) {
    throw validationError(
      `Field(s) ${disallowed.join(', ')} do not apply to mode "${discriminatorValue}".`,
      {
        reason: 'invalid_combination',
        fields: disallowed,
        mode: discriminatorValue,
      },
    );
  }
}
