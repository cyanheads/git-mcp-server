/**
 * @fileoverview Zod schema for a git remote or clone URL in a tool input.
 * @module mcp-server/tools/schemas/git-url-schema
 */

import { z } from '@cyanheads/mcp-ts-core';
import { isValidGitUrl } from '@/services/git/git-url.js';

/** Git URL schema allowing https, http, ssh, git, file, scp-style, or absolute local path. */
export const gitUrlSchema = z
  .string()
  .trim()
  .min(1, 'Git URL must not be empty.')
  .refine(
    isValidGitUrl,
    'URL must be https://, http://, ssh://, git://, file://, scp-style user@host:path, or an absolute local path, with no ext:: transport or leading "-" host/segment.',
  );
