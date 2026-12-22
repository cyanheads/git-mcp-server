/**
 * @fileoverview Validation of a git remote or clone URL, for tool inputs and
 * for the URLs a cloned repository's `.gitmodules` names: allows https, http,
 * ssh, git, file, scp-style, and absolute local paths; rejects the `ext::`
 * helper transport and any leading `-` in the userinfo, host, or first path
 * segment, without regex lookarounds.
 * @module services/git/git-url
 */

import path from 'node:path';
import { hasAsciiControlChar } from './ascii-control-char.js';

const ALLOWED_URL_SCHEMES = new Set(['https:', 'http:', 'ssh:', 'git:', 'file:']);
const SCP_URL_RE = /^([a-zA-Z0-9._-]+@)?([a-zA-Z0-9._-]+):(.+)$/;

/** Validates a git remote/clone URL without lookaround regexes. */
export function isValidGitUrl(raw: string): boolean {
  const value = raw.trim();
  if (value.length === 0 || value.startsWith('-') || hasAsciiControlChar(value)) {
    return false;
  }

  // Reject `ext::` helper transport in any casing.
  if (value.slice(0, 5).toLowerCase() === 'ext::') {
    return false;
  }

  // Scheme URLs: https://, http://, ssh://, git://, file://
  const schemeIdx = value.indexOf('://');
  if (schemeIdx > 0) {
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      return false;
    }
    if (!ALLOWED_URL_SCHEMES.has(parsed.protocol)) {
      return false;
    }
    if (parsed.username.startsWith('-')) {
      return false;
    }
    try {
      if (decodeURIComponent(parsed.username).startsWith('-')) {
        return false;
      }
    } catch {
      // Ignore malformed percent-encoding here; raw userinfo check below still applies.
    }
    // Check raw authority userinfo and host directly (URL parser may normalize `-` or percent-encode).
    const afterScheme = value.slice(schemeIdx + 3);
    let authorityEnd = afterScheme.length;
    for (const delim of ['/', '?', '#']) {
      const idx = afterScheme.indexOf(delim);
      if (idx !== -1 && idx < authorityEnd) {
        authorityEnd = idx;
      }
    }
    const authority = afterScheme.slice(0, authorityEnd);
    const atIdx = authority.lastIndexOf('@');
    if (atIdx !== -1 && authority.slice(0, atIdx).startsWith('-')) {
      return false;
    }
    if (parsed.protocol === 'file:') {
      if (parsed.hostname.startsWith('-')) return false;
      return parsed.pathname.length > 0;
    }
    if (parsed.hostname.length === 0 || parsed.hostname.startsWith('-')) {
      return false;
    }
    const hostPart = atIdx === -1 ? authority : authority.slice(atIdx + 1);
    if (hostPart.startsWith('-')) {
      return false;
    }
    return true;
  }

  // Local absolute paths (POSIX `/...` or Windows `C:\...` / `C:/...`).
  if (path.isAbsolute(value) || /^[a-zA-Z]:[\\/]/.test(value)) {
    const firstSegment = value
      .replace(/^[a-zA-Z]:/, '')
      .replace(/^[\\/]+/, '')
      .split(/[\\/]/)[0];
    if (firstSegment?.startsWith('-')) {
      return false;
    }
    return true;
  }

  // SCP-style `[user@]host:path`.
  const scpMatch = SCP_URL_RE.exec(value);
  if (scpMatch?.[2] && scpMatch[3]) {
    const host = scpMatch[2];
    const repoPath = scpMatch[3];
    if (host.startsWith('-') || repoPath.startsWith('-') || repoPath.startsWith(':')) {
      return false;
    }
    return true;
  }

  return false;
}
