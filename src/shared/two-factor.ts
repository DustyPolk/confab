/** Two-factor sign-in facts that the browser and the Worker share. */

/** Base32 (RFC 4648), as authenticator apps read keys. Recovery codes use it too. */
export const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export const TOTP_DIGITS = 6;
/** 80 random bits. */
export const RECOVERY_CODE_LENGTH = 16;
export const RECOVERY_CODE_COUNT = 10;

/** What someone typed or pasted for the second step, without spaces and dashes. */
export interface SecondStepCode {
  readonly kind: "app" | "recovery";
  readonly code: string;
}

const APP_CODE = new RegExp(`^[0-9]{${TOTP_DIGITS}}$`);
const RECOVERY_CODE = new RegExp(`^[A-Z2-7]{${RECOVERY_CODE_LENGTH}}$`);

/** Reads either kind of code, or null when it can't be one. */
export function parseSecondStepCode(raw: unknown): SecondStepCode | null {
  if (typeof raw !== "string" || raw.length > 64) {
    return null;
  }
  const code = raw.replace(/[\s\p{Dash}]/gu, "").toUpperCase();
  if (APP_CODE.test(code)) {
    return { kind: "app", code };
  }
  return RECOVERY_CODE.test(code) ? { kind: "recovery", code } : null;
}

/** Splits a key or recovery code into groups of four, to read and type it. */
export function inGroupsOfFour(text: string, separator: string): string {
  return (text.match(/.{1,4}/g) ?? []).join(separator);
}

/**
 * The link an authenticator app reads, from the QR code or tapped on a phone. It
 * holds the key, so it is built in the browser and goes only to that app.
 */
export function authenticatorLink(input: {
  workspaceName: string;
  email: string;
  secret: string;
}): string {
  // A colon separates the two parts of the label, so neither may hold one.
  // A long name would make the QR code too fine to scan.
  const issuer = [...input.workspaceName.replaceAll(":", " ").trim()].slice(0, 30).join("");
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(input.email)}`;
  return `otpauth://totp/${label}?secret=${input.secret}&issuer=${encodeURIComponent(issuer)}`;
}

export type TwoFactorNoticeKind =
  | "turned_on"
  | "turned_off"
  | "turned_off_by_operator"
  | "recovery_code_used";

/** Something that happened to the Member's two-factor sign-in away from this session. */
export interface TwoFactorNotice {
  id: number;
  kind: TwoFactorNoticeKind;
  at: string;
}

/** Response of GET /api/auth/me/two-factor. */
export interface TwoFactorState {
  on: boolean;
  recoveryCodesLeft: number;
  /** What this session has not dismissed yet, newest first. */
  notices: TwoFactorNotice[];
}

/** Response of POST /api/auth/me/two-factor: the key for the authenticator app. Nothing is on yet. */
export interface StartTwoFactorResponse {
  secret: string;
}

/** Response of POST /api/auth/me/two-factor/confirm. The codes are never shown again. */
export interface ConfirmTwoFactorResponse {
  recoveryCodes: string[];
}

/** Response of POST /api/auth/me/two-factor/off. */
export interface TurnOffTwoFactorResponse {
  turnedOff: true;
}

/** Response of POST /api/auth/me/two-factor/notices. */
export interface DismissTwoFactorNoticesResponse {
  dismissed: true;
}
