/**
 * Pure invite lifetime helpers.
 *
 * An Invite is single-use and expires 7 days after creation. Status is derived
 * from stored timestamps (never a mutable status column) so it cannot drift;
 * time is passed in explicitly so expiry behavior is unit-testable without a
 * production test clock.
 */
import type { InviteStatus } from "../../shared/api";

export const INVITE_TTL_DAYS = 7;
export const INVITE_TTL_SECONDS = INVITE_TTL_DAYS * 24 * 60 * 60;
export const INVITE_TTL_MS = INVITE_TTL_SECONDS * 1000;

export interface InviteTiming {
  expiresAt: string;
  usedAt: string | null;
  revokedAt: string | null;
}

/** Computes the invite expiry timestamp 7 days after `nowMs`. */
export function computeInviteExpiry(nowMs: number): string {
  return new Date(nowMs + INVITE_TTL_MS).toISOString();
}

/** An invite is expired at or after its expiry instant (invalid dates count as expired). */
export function isInviteExpired(expiresAtIso: string, nowMs: number): boolean {
  const expiresAtMs = Date.parse(expiresAtIso);
  return !Number.isFinite(expiresAtMs) || nowMs >= expiresAtMs;
}

/**
 * Derives an invite's status at `nowMs`. Consumption and revocation are
 * terminal: a used or revoked invite stays in that state after its expiry
 * instant passes.
 */
export function deriveInviteStatus(timing: InviteTiming, nowMs: number): InviteStatus {
  if (timing.usedAt !== null) {
    return "used";
  }
  if (timing.revokedAt !== null) {
    return "revoked";
  }
  return isInviteExpired(timing.expiresAt, nowMs) ? "expired" : "pending";
}

/** Whether an invite may still be inspected, accepted, or revoked at `nowMs`. */
export function isInvitePending(timing: InviteTiming, nowMs: number): boolean {
  return deriveInviteStatus(timing, nowMs) === "pending";
}
