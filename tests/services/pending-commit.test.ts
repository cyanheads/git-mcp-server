/**
 * @fileoverview Tests for the message stripping behind a sequencer `continue`:
 * only the comment block git appended goes, whatever comment string it uses.
 * @module tests/services/pending-commit.test
 */

import { describe, expect, it } from 'vitest';
import {
  stripAppendedComments,
  stripTagSignatureCheck,
} from '@/services/git/operations/sequencer/pending-commit.js';

const CUT = `${'-'.repeat(24)} >8 ${'-'.repeat(24)}`;

describe('stripAppendedComments', () => {
  it.each([
    ['a conflict list', 's\n\n#1 kept\n\n# Conflicts:\n#\ta\n#\tb c\n', '#', 's\n\n#1 kept\n\n'],
    ['a list right under a last line with no newline', 's\n# Conflicts:\n#\ta\n', '#', 's\n'],
    ['a path holding a newline', 's\n\n# Conflicts:\n#\ta\n# b\n', '#', 's\n\n'],
    ['a longer comment string', 's\n\n# kept\n\n// Conflicts:\n//\ta\n', '//', 's\n\n# kept\n\n'],
    [
      'the scissors form',
      `s\n\n# kept\n\n# ${CUT}\n# Do not modify or remove the line above.\n# Everything below it will be ignored.\n#\n# Conflicts:\n#\ta\n`,
      '#',
      's\n\n# kept\n\n',
    ],
    [
      'the merge editor hint',
      's\n\n# kept\n\n# Please enter a commit message to explain why this merge is necessary,\n# especially if it merges an updated upstream into a topic branch.\n#\n',
      '#',
      's\n\n# kept\n\n',
    ],
    [
      'only the last of two lists',
      's\n\n# Conflicts:\n#\told\n\n# Conflicts:\n#\tnew\n',
      '#',
      's\n\n# Conflicts:\n#\told\n\n',
    ],
  ])('removes %s', (_label, message, comment, expected) => {
    expect(stripAppendedComments(message, comment)).toBe(expected);
  });

  it.each([
    ['trailing comment lines', 's\n\n#34\n# last\n', '#'],
    ['a bare heading that reads Conflicts', 's\n\n# Conflicts:\n', '#'],
    ['a list with text after it', 's\n\n# Conflicts:\n#\ta\nmore\n', '#'],
    ['a cut line with no list under it', `s\n\n# ${CUT}\nkept\n`, '#'],
    ['a list in another comment string', 's\n\n# Conflicts:\n#\ta\n', ';'],
    ['an empty message', '', '#'],
  ])('keeps %s', (_label, message, comment) => {
    expect(stripAppendedComments(message, comment)).toBe(message);
  });

  // Vitest cannot interrupt a synchronous body, so the bound is CPU time checked at each doubling.
  it.each([
    ['lists above a last line', (n: number) => `${'# Conflicts:\n#\ta\n'.repeat(n / 17)}end`],
    ['comment lines with no list', (n: number) => '#\ta\n'.repeat(n / 4)],
    ['line breaks only', (n: number) => '  \r\n'.repeat(n / 4)],
    ['one long line', (n: number) => `${'# x'.repeat(n / 3)}\ny`],
  ])(
    'stays linear on %s',
    (_label, build) => {
      const cpuMs = (input: string): number => {
        let least = Number.POSITIVE_INFINITY;
        for (let run = 0; run < 5; run += 1) {
          const start = process.threadCpuUsage();
          for (let i = 0; i < 20; i += 1) stripAppendedComments(input, '#');
          const { user, system } = process.threadCpuUsage(start);
          least = Math.min(least, (user + system) / 20_000);
        }
        return least;
      };
      for (let size = 5_000; size <= 320_000; size *= 2) {
        expect(cpuMs(build(size))).toBeLessThan(100);
      }
      const ratios = [0, 1, 2].map(() => {
        const small = cpuMs(build(5_000));
        return cpuMs(build(320_000)) / small;
      });
      expect(Math.min(...ratios)).toBeLessThan(256);
    },
    0,
  );
});

describe('stripTagSignatureCheck', () => {
  const tag = (body: string, signature: string): string =>
    `object 1\ntype commit\ntag v1\ntagger T <t@e> 1 +0000\n\n${body}${signature}`;
  const SIGNATURE = '-----BEGIN SSH SIGNATURE-----\nabc\n-----END SSH SIGNATURE-----\n';

  it('removes the check under a signed tag message and keeps what follows it', () => {
    const message = "Merge tag 'v1'\n\nv1\n\n# notes\n\n# Good signature\n# Key\n\n* log\n";
    expect(stripTagSignatureCheck(message, '#', tag('v1\n\n# notes\n', SIGNATURE))).toBe(
      "Merge tag 'v1'\n\nv1\n\n# notes\n\n\n* log\n",
    );
  });

  it('keeps comment lines under an unsigned tag, or a message that is not the tag', () => {
    const message = "Merge tag 'v1'\n\nv1\n\n# notes\n";
    expect(stripTagSignatureCheck(message, '#', tag('v1\n', ''))).toBe(message);
    expect(stripTagSignatureCheck(message, '#', tag('other\n', SIGNATURE))).toBe(message);
  });
});
