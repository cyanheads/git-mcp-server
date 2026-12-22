/**
 * @fileoverview Table tests for `declaresBreakingChange`: the Conventional
 * Commits 1.0.0 breaking-change markers (`!` in the subject prefix, and the
 * `BREAKING CHANGE` / `BREAKING-CHANGE` footer) against text that only
 * resembles them.
 * @module tests/services/conventional-commit.test
 */

import { describe, expect, it } from 'vitest';
import { declaresBreakingChange } from '@/services/git/parsers/conventional-commit.js';

describe('declaresBreakingChange', () => {
  it.each([
    ['feat!: drop node 18'],
    ['feat(api)!: drop node 18'],
    ['feat(api/v2, core)!: drop node 18'],
    ['build-deps!: drop node 18'],
    ['Feat!: drop node 18'],
    ['feat!:drop node 18'],
  ])('reads the ! before the colon in %j', (subject) => {
    expect(declaresBreakingChange(subject, undefined)).toBe(true);
  });

  it.each([
    ['feat: drop node 18'],
    ['feat: stop shouting!: really'],
    ['fix: handle "feat!: x" subjects'],
    ['Revert "feat!: drop node 18"'],
    ['Hello world!: a greeting'],
    ['wow! a change'],
    ['!: no type'],
    ['feat!(api): the ! is not before the colon'],
    [''],
  ])('finds no marker in the subject %j', (subject) => {
    expect(declaresBreakingChange(subject, undefined)).toBe(false);
  });

  it.each([
    ['the whole body', 'BREAKING CHANGE: Node 20 is now required.'],
    ['the hyphenated token', 'BREAKING-CHANGE: Node 20 is now required.'],
    ['after a body paragraph', 'Some prose.\n\nBREAKING CHANGE: Node 20 is now required.'],
    ['after another footer', 'Prose.\n\nReviewed-by: Z\nBREAKING CHANGE: Node 20.'],
    ['after a "Fixes #12" footer', 'Fixes #12\nBREAKING CHANGE: Node 20.'],
    ['before other footers', 'BREAKING CHANGE: Node 20.\nRefs: #1'],
    [
      'after a footer whose value spans blank lines',
      'Prose.\n\nNotes: first\n\nstill the note\nBREAKING CHANGE: Node 20.',
    ],
    ['with its description on the next line', 'BREAKING CHANGE:\n\n- Node 20 is now required.'],
    ['with CRLF line endings', 'Prose.\r\n\r\nBREAKING CHANGE: Node 20.\r\n'],
    ['after a blank line of spaces', 'Prose.\n  \nBREAKING CHANGE: Node 20.'],
    ['in a squash message', '* feat: a\n\nBREAKING CHANGE: Node 20.\n\n* fix: b'],
  ])('reads a breaking-change footer %s', (_label, body) => {
    expect(declaresBreakingChange('refactor: drop node 18', body)).toBe(true);
  });

  it.each([
    ['a mention mid-sentence', 'This is not a BREAKING CHANGE: nothing moved.'],
    [
      'prose that wraps onto the words',
      'We considered whether this is a\nBREAKING CHANGE: it is not.',
    ],
    ['lower case', 'breaking change: Node 20.'],
    ['mixed case', 'Breaking Change: Node 20.'],
    ['no colon', 'BREAKING CHANGE Node 20.'],
    ['no space after the colon', 'BREAKING CHANGE:Node 20.'],
    ['the issue separator', 'BREAKING CHANGE #12'],
    ['a plural', 'BREAKING CHANGES: none'],
    ['a longer token', 'NON-BREAKING-CHANGE: Node 20.'],
    ['an indented line', 'Example:\n\n    BREAKING CHANGE: Node 20.'],
    ['a list item', 'Prose.\n\n- BREAKING CHANGE: Node 20.'],
    ['a quoted line', 'Prose.\n\n> BREAKING CHANGE: Node 20.'],
    ['no footer at all', 'Prose.\n\nReviewed-by: Z'],
  ])('finds no breaking-change footer in %s', (_label, body) => {
    expect(declaresBreakingChange('refactor: drop node 18', body)).toBe(false);
  });
});
