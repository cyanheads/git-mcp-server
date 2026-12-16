/**
 * @fileoverview Shared Zod input building blocks for `git-mcp-server` tool
 * definitions: positional, ref, branch/tag, remote, path, and free-text
 * validators that enforce leading-dash / leading-plus argument safety and
 * refuse NUL bytes without regex lookarounds, integer bounds, and form-client
 * blank-string normalization.
 * @module mcp-server/tools/schemas/input-schemas
 */

import { z } from '@cyanheads/mcp-ts-core';

/** Checks whether a string contains ASCII control characters (0x00–0x1F or 0x7F). */
export function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/** Checks whether a string contains any ASCII whitespace character. */
function hasWhitespace(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) {
      return true;
    }
  }
  return false;
}

/**
 * Wraps an optional string-backed schema so blank / whitespace-only strings
 * from form-based clients normalize to `undefined`. Attach `.describe()` on
 * the outer returned schema (never inside the wrapped schema).
 */
export function optionalNonBlank<T extends z.ZodType>(schema: T) {
  return z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    schema.optional(),
  );
}

/**
 * Positive integer schema using `.int().min(1)` (never `.positive()`, which
 * emits Draft-7-only numeric `exclusiveMinimum: 0`).
 */
export function positiveIntSchema(max?: number) {
  const base = z.number().int().min(1);
  return max !== undefined ? base.max(max) : base;
}

/** Non-negative integer schema using `.int().min(0)`. */
export function nonNegativeIntSchema(max?: number) {
  const base = z.number().int().min(0);
  return max !== undefined ? base.max(max) : base;
}

/**
 * Free text (messages, names, patterns, dates) rejecting only NUL bytes, which
 * neither a process argument nor a commit message can carry. Chain `.trim()`,
 * `.min()`, and `.max()` as the field needs.
 */
export const safeTextSchema = z
  .string()
  .refine((v) => !v.includes('\0'), 'Value must not contain NUL bytes.');

/** Required non-empty positional string rejecting leading `-` and NUL bytes. */
export const safePositionalString = safeTextSchema
  .trim()
  .min(1, 'Value must not be empty.')
  .refine((v) => !v.startsWith('-'), 'Value must not start with "-".');

/** Git ref or revision range rejecting leading `-`, NUL, and ASCII control chars. */
export const safeRefSchema = z
  .string()
  .trim()
  .min(1, 'Reference must not be empty.')
  .refine((v) => !v.startsWith('-'), 'Reference must not start with "-".')
  .refine((v) => !hasAsciiControlChar(v), 'Reference must not contain control characters.');

/** Git branch or tag name rejecting leading `-`, leading `+`, whitespace, and control chars. */
export const safeBranchOrTagNameSchema = z
  .string()
  .trim()
  .min(1, 'Name must not be empty.')
  .refine((v) => !v.startsWith('-'), 'Name must not start with "-".')
  .refine((v) => !v.startsWith('+'), 'Name must not start with "+".')
  .refine((v) => !hasAsciiControlChar(v), 'Name must not contain control characters.')
  .refine((v) => !hasWhitespace(v), 'Name must not contain whitespace.');

/** Git remote name rejecting leading `-`, leading `+`, whitespace, and control chars. */
export const safeRemoteNameSchema = z
  .string()
  .trim()
  .min(1, 'Remote name must not be empty.')
  .refine((v) => !v.startsWith('-'), 'Remote name must not start with "-".')
  .refine((v) => !v.startsWith('+'), 'Remote name must not start with "+".')
  .refine((v) => !hasAsciiControlChar(v), 'Remote name must not contain control characters.')
  .refine((v) => !hasWhitespace(v), 'Remote name must not contain whitespace.');

/**
 * Filesystem path or pathspec rejecting blank values, leading `-`, and ASCII
 * control characters. Never trimmed: a leading or trailing space is part of a
 * file name, and ` a` and `a` are different files.
 */
export const safePathSchema = z
  .string()
  .min(1, 'Path must not be empty.')
  .refine((v) => v.trim().length > 0, 'Path must not be only whitespace.')
  .refine(
    (v) => !v.startsWith('-'),
    'Path must not start with "-" (use "./-name" for literal files).',
  )
  .refine((v) => !hasAsciiControlChar(v), 'Path must not contain control characters.');
