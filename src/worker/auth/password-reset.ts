/**
 * Pure password-reset link lifetime helpers.
 *
 * A password reset is single-use and expires 7 days after creation. Status is
 * derived from stored timestamps (never a mutable status column) so it cannot
 * drift; time is passed in explicitly so expiry behavior is unit-testable
 * without a production test clock.
 */
import type { PasswordResetStatus } from "../../shared/api";

export const PASSWORD_RESET_TTL_DAYS = 7;
export const PASSWORD_RESET_TTL_SECONDS = PASSWORD_RESET_TTL_DAYS * 24 * 60 * 60;
export const PASSWORD_RESET_TTL_MS = PASSWORD_RESET_TTL_SECONDS * 1000;

export interface PasswordResetTiming {
  expiresAt: string;
  usedAt: string | null;
  revokedAt: string | null;
}

/** Computes the reset-link expiry timestamp 7 days after `nowMs`. */
export function computePasswordResetExpiry(nowMs: number): string {
  return new Date(nowMs + PASSWORD_RESET_TTL_MS).toISOString();
}

/** A reset link is expired at or after its expiry instant (invalid dates count as expired). */
export function isPasswordResetExpired(expiresAtIso: string, nowMs: number): boolean {
  const expiresAtMs = Date.parse(expiresAtIso);
  return !Number.isFinite(expiresAtMs) || nowMs >= expiresAtMs;
}

/**
 * Derives a password reset's status at `nowMs`. Consumption and revocation are
 * terminal: a used or revoked link stays in that state after expiry passes.
 */
export function derivePasswordResetStatus(
  timing: PasswordResetTiming,
  nowMs: number,
): PasswordResetStatus {
  if (timing.usedAt !== null) {
    return "used";
  }
  if (timing.revokedAt !== null) {
    return "revoked";
  }
  return isPasswordResetExpired(timing.expiresAt, nowMs) ? "expired" : "pending";
}

/** Whether a reset link may still be inspected or accepted at `nowMs`. */
export function isPasswordResetPending(timing: PasswordResetTiming, nowMs: number): boolean {
  return derivePasswordResetStatus(timing, nowMs) === "pending";
}
