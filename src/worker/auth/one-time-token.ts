/**
 * Pure one-time token link lifetime helpers shared by Invites and
 * password-reset links.
 *
 * Every one-time token link is single-use and expires 7 days after creation.
 * Status is derived from stored timestamps (never a mutable status column) so
 * it cannot drift; time is passed in explicitly so expiry behavior is
 * unit-testable without a production test clock.
 */
import type { OneTimeTokenStatus } from "../../shared/api";

export const TOKEN_LINK_TTL_DAYS = 7;
export const TOKEN_LINK_TTL_SECONDS = TOKEN_LINK_TTL_DAYS * 24 * 60 * 60;
export const TOKEN_LINK_TTL_MS = TOKEN_LINK_TTL_SECONDS * 1000;

/** A self-service reset link sits in a mailbox, so it lives one hour, not seven days. */
export const SELF_SERVICE_RESET_TTL_MINUTES = 60;
export const SELF_SERVICE_RESET_TTL_MS = SELF_SERVICE_RESET_TTL_MINUTES * 60 * 1000;

export interface OneTimeTokenTiming {
  expiresAt: string;
  usedAt: string | null;
  revokedAt: string | null;
}

/** Computes the one-time token link expiry timestamp 7 days after `nowMs`. */
export function computeOneTimeTokenExpiry(nowMs: number): string {
  return new Date(nowMs + TOKEN_LINK_TTL_MS).toISOString();
}

/** Computes the expiry of an emailed self-service reset link, one hour after `nowMs`. */
export function computeSelfServiceResetExpiry(nowMs: number): string {
  return new Date(nowMs + SELF_SERVICE_RESET_TTL_MS).toISOString();
}

/** A token link is expired at or after its expiry instant (invalid dates count as expired). */
export function isOneTimeTokenExpired(expiresAtIso: string, nowMs: number): boolean {
  const expiresAtMs = Date.parse(expiresAtIso);
  return !Number.isFinite(expiresAtMs) || nowMs >= expiresAtMs;
}

/**
 * Derives a one-time token link's status at `nowMs`. Consumption and
 * revocation are terminal: a used or revoked link stays in that state after
 * its expiry instant passes.
 */
export function deriveOneTimeTokenStatus(
  timing: OneTimeTokenTiming,
  nowMs: number,
): OneTimeTokenStatus {
  if (timing.usedAt !== null) {
    return "used";
  }
  if (timing.revokedAt !== null) {
    return "revoked";
  }
  return isOneTimeTokenExpired(timing.expiresAt, nowMs) ? "expired" : "pending";
}

/** Whether a one-time token link may still be inspected, accepted, or revoked at `nowMs`. */
export function isOneTimeTokenPending(timing: OneTimeTokenTiming, nowMs: number): boolean {
  return deriveOneTimeTokenStatus(timing, nowMs) === "pending";
}
