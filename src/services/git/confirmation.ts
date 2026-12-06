/**
 * @fileoverview Irreversible-operation confirmation gate supporting both
 * `confirmed: true` argument confirmation (`GIT_ELICIT_CONFIRMATION=false`)
 * and single-use `ctx.state`-bound MCP elicitation (`GIT_ELICIT_CONFIRMATION=true`).
 * @module services/git/confirmation
 */

import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { type Context, inputRequired, z } from '@cyanheads/mcp-ts-core';
import { validationError } from '@cyanheads/mcp-ts-core/errors';
import { getServerConfig } from '@/config/server-config.js';

const CONFIRM_STATE_PREFIX = 'confirm/';
const CONFIRM_TTL_SECONDS = 300;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ElicitConfirmSchema = z.object({
  confirm: z
    .boolean()
    .describe('Set to true to confirm and proceed with this irreversible action.'),
});

const PendingApprovalSchema = z.object({
  clientId: z.string(),
  operation: z.string(),
  subject: z.string(),
  target: z.string(),
  tenantId: z.string(),
});

/** Parameters for `requireDestructiveConfirmation`. */
export interface ConfirmationRequest {
  /** Value of the tool's `confirmed` argument (used when `GIT_ELICIT_CONFIRMATION=false`). */
  confirmed?: boolean;
  /** Error message thrown when the user declines or cancels elicitation. */
  declinedMessage: string;
  /** Manual CLI command hint surfaced on `client_capability_missing` refusals. */
  fallbackHint: string;
  /** Human-readable prompt displayed to the user during elicitation. */
  message: string;
  /** Error message thrown when `confirmed !== true` in argument-confirmation mode. */
  notConfirmedMessage: string;
  /** Stable operation identifier (e.g. `git_clean` or `git_push:force`). */
  operation: string;
  /** Exact target bound to the approval (e.g. repository root + branch or pathspecs). */
  target: string;
}

/**
 * Enforces confirmation for irreversible operations (`git_clean` with
 * `preview: false` and protected-branch force-push / delete):
 *
 * - When `GIT_ELICIT_CONFIRMATION=false`: checks `confirmed === true`, else
 *   throws `ValidationError` (`reason: 'confirmation_required'`).
 * - When `GIT_ELICIT_CONFIRMATION=true`: redeems a single-use `ctx.state`
 *   record bound to `(operation, target, tenantId, clientId, subject)` keyed by
 *   the opaque UUID in `requestState`. Rejects declines/cancels with
 *   `confirmation_declined` (never re-asks), and re-issues a fresh approval
 *   request on any missing, expired, replayed, or mismatched record.
 */
export async function requireDestructiveConfirmation(
  ctx: Context,
  request: ConfirmationRequest,
): Promise<{ confirmed: true }> {
  if (!getServerConfig().elicitConfirmation) {
    if (request.confirmed === true) {
      return { confirmed: true };
    }
    throw validationError(request.notConfirmedMessage, {
      reason: 'confirmation_required',
      operation: request.operation,
      target: request.target,
    });
  }

  // 1. Redeem first: load and immediately delete any referenced approval record
  //    so an approved response can never be replayed.
  const rawState = ctx.inputs.state<unknown>();
  const approvalId =
    typeof rawState === 'string' && UUID_RE.test(rawState)
      ? rawState
      : typeof rawState === 'object' &&
          rawState !== null &&
          typeof (rawState as { approvalId?: unknown }).approvalId === 'string' &&
          UUID_RE.test((rawState as { approvalId: string }).approvalId)
        ? (rawState as { approvalId: string }).approvalId
        : undefined;

  let storedRecord: z.infer<typeof PendingApprovalSchema> | null = null;
  if (approvalId !== undefined) {
    const key = `${CONFIRM_STATE_PREFIX}${approvalId}`;
    storedRecord = await ctx.state.get(key, PendingApprovalSchema);
    if (storedRecord !== null) {
      await ctx.state.delete(key);
    }
  }

  // 2. Compare stored record against this exact operation, target, and caller.
  const expected: z.infer<typeof PendingApprovalSchema> = {
    operation: request.operation,
    target: request.target,
    tenantId: ctx.tenantId ?? 'default',
    clientId: ctx.auth?.clientId ?? '',
    subject: ctx.auth?.sub ?? '',
  };
  const recordMatches = storedRecord !== null && isDeepStrictEqual(storedRecord, expected);

  // 3. Evaluate elicitation response only when backed by a valid, matching record.
  const view = ctx.inputs.view('confirm');
  if (recordMatches && view.kind === 'elicit') {
    if (view.action !== 'accept') {
      throw validationError(request.declinedMessage, {
        reason: 'confirmation_declined',
        operation: request.operation,
        target: request.target,
      });
    }

    const accepted = ctx.inputs.accepted('confirm', ElicitConfirmSchema);
    if (accepted?.confirm === true) {
      return { confirmed: true };
    }
    throw validationError(request.declinedMessage, {
      reason: 'confirmation_declined',
      operation: request.operation,
      target: request.target,
    });
  }

  // 4. Missing, mismatched, expired, or replayed: mint a fresh single-use record
  //    and suspend the handler via ctx.requestInput.
  const freshId = randomUUID();
  await ctx.state.set(`${CONFIRM_STATE_PREFIX}${freshId}`, expected, {
    ttl: CONFIRM_TTL_SECONDS,
  });

  return ctx.requestInput(
    {
      inputRequests: {
        confirm: inputRequired.elicit({
          message: request.message,
          requestedSchema: ElicitConfirmSchema,
        }),
      },
      requestState: freshId,
    },
    { fallbackHint: request.fallbackHint },
  );
}
