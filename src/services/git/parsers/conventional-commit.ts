/**
 * @fileoverview Breaking-change markers of a Conventional Commits 1.0.0
 * message (https://www.conventionalcommits.org/en/v1.0.0/#specification).
 * @module services/git/parsers/conventional-commit
 */

/** A type and optional scope with `!` immediately before the colon. */
const BREAKING_SUBJECT_RE = /^[^\s():!]+(?:\([^()]*\))?!:/;
/** A footer's word token and separator, `: ` or ` #`. */
const FOOTER_START_RE = /^[\w-]+(?:: | #)/;
/** The token is upper case; git's message cleanup drops the space after a colon that ends its line. */
const BREAKING_FOOTER_RE = /^BREAKING[ -]CHANGE:(?: |$)/;

/**
 * Whether a commit declares a breaking change: `!` before the colon of its
 * subject prefix, or a `BREAKING CHANGE:` / `BREAKING-CHANGE:` footer. Footers
 * start after a blank line and run to the end of the message, since a footer's
 * value may span lines, so the same words inside a body paragraph don't count.
 */
export function declaresBreakingChange(subject: string, body: string | undefined): boolean {
  if (BREAKING_SUBJECT_RE.test(subject)) return true;
  if (body === undefined) return false;

  let inFooters = false;
  let afterBlankLine = true;
  for (const line of body.split(/\r?\n/)) {
    if (inFooters || afterBlankLine) {
      if (BREAKING_FOOTER_RE.test(line)) return true;
      inFooters ||= FOOTER_START_RE.test(line);
    }
    afterBlankLine = line.trim().length === 0;
  }
  return false;
}
