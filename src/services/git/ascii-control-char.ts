/**
 * @fileoverview The ASCII control character check shared by input validation,
 * URL validation, and path rendering.
 * @module services/git/ascii-control-char
 */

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
