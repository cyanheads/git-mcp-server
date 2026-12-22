/**
 * @fileoverview Markdown-safety primitives for `content[]` rendering: fenced
 * code blocks, blockquotes, inline escaping, and CommonMark code spans that
 * third-party repository content (diffs, file contents, commit messages, ref
 * and path names) cannot break out of.
 * @module mcp-server/tools/format/markdown-safety
 */

import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { hasAsciiControlChar } from '@/services/git/ascii-control-char.js';

/** Length of the longest run of consecutive backticks in `text`. */
function longestBacktickRun(text: string): number {
  let longest = 0;
  for (const run of text.matchAll(/`+/g)) {
    longest = Math.max(longest, run[0].length);
  }
  return longest;
}

/**
 * Wraps untrusted repository content (diffs, file contents, hook output) in a
 * fenced code block whose backtick fence is strictly longer than any run of
 * consecutive backticks inside `content`.
 */
export function fenceCodeBlock(content: string, lang = ''): string {
  const fence = '`'.repeat(Math.max(3, longestBacktickRun(content) + 1));
  const body = content.endsWith('\n') ? content.slice(0, -1) : content;
  return `${fence}${lang}\n${body}\n${fence}`;
}

/**
 * Formats untrusted multi-line text (commit messages, tag annotations, remote
 * hook messages) as a Markdown blockquote. Escapes each line via
 * `escapeMarkdownInline` and appends a trailing newline so a subsequent block
 * can never lazily continue the quote.
 */
export function blockquoteLines(text: string): string {
  const normalized = text.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
  const lines = normalized.split('\n');
  const quoted = lines.map((line) => (line.length === 0 ? '>' : `> ${escapeMarkdownInline(line)}`));
  return `${quoted.join('\n')}\n`;
}

/**
 * Safely formats untrusted text for inline Markdown slots (headings, list
 * items, table cells): collapses CR/LF line breaks to single spaces and escapes
 * Markdown syntax via `escapeMarkdownInline`.
 */
export function inlineSafe(text: string): string {
  const singleLine = text.replace(/\r\n|\r|\n/g, ' ');
  return escapeMarkdownInline(singleLine);
}

const C_QUOTE_ESCAPES: ReadonlyMap<string, string> = new Map([
  ['\t', '\\t'],
  ['\n', '\\n'],
  ['\r', '\\r'],
  ['"', '\\"'],
  ['\\', '\\\\'],
]);

/**
 * Returns `value` unchanged unless it holds an ASCII control character or
 * begins with `"`; then double-quotes it with git's C escapes (`\n`, `\t`,
 * `\033`, `\"`, `\\`), as git quotes such a path. Every value keeps exactly
 * one rendering, so a file named `x<LF>y` never reads as `x y`.
 */
function cQuoteIfNeeded(value: string): string {
  if (!value.startsWith('"') && !hasAsciiControlChar(value)) return value;
  let quoted = '';
  for (const ch of value) {
    quoted +=
      C_QUOTE_ESCAPES.get(ch) ??
      (hasAsciiControlChar(ch) ? `\\${ch.charCodeAt(0).toString(8).padStart(3, '0')}` : ch);
  }
  return `"${quoted}"`;
}

/**
 * Wraps untrusted inline text in a CommonMark §6.1 code span whose backtick
 * fence is strictly longer than any consecutive backtick run inside the value.
 * A value holding a control character renders C-quoted (see
 * `cQuoteIfNeeded`). Adds single-space padding when the text begins or ends
 * with a backtick or both begins and ends with a space (and is not all spaces).
 */
export function safeCodeSpan(value: string): string {
  const singleLine = cQuoteIfNeeded(value);
  if (singleLine.length === 0) {
    return '';
  }

  const fence = '`'.repeat(longestBacktickRun(singleLine) + 1);
  const needsPadding =
    singleLine.startsWith('`') ||
    singleLine.endsWith('`') ||
    (singleLine.startsWith(' ') && singleLine.endsWith(' ') && /[^ ]/.test(singleLine));
  return needsPadding ? `${fence} ${singleLine} ${fence}` : `${fence}${singleLine}${fence}`;
}
