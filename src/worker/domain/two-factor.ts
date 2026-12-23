/**
 * Two-factor sign-in against the Workspace DO database (ADR-0014).
 *
 * It is on for a User exactly while they have a `two_factor` row. The Worker does
 * the cryptography and brings its outcome here as a `SecondStepProof`; whether it
 * counts is decided here, in the transaction that acts on it.
 * Callers must run these inside a DO transaction.
 */
import type { TwoFactorNoticeKind, TwoFactorState } from "../../shared/two-factor";
import type { RateLimitConfig } from "../config";
import {
  beginPasswordChange,
  checkSessionUsability,
  type BeginPasswordChangeInput,
  type SessionOwner,
} from "./auth";
import {
  consumeRateLimit,
  memberRateLimitBucket,
  passwordChangeRateLimitBucket,
  resetRateLimitBucketIfConfigured,
} from "./rate-limit";
import type { DomainSqlStorage } from "./sql-storage";

/** How long a new key waits for its first code. */
const SETUP_TTL_MS = 15 * 60 * 1000;
/** A session that begins later than this after an event is not told about it. */
const NOTICE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const NOTICES_SHOWN = 10;

/** What the Worker found out about the code someone gave. */
export type SecondStepProof =
  /** `step` is the 30-second step that the code matches for `secret`, or null when it is wrong. */
  | { readonly kind: "app"; readonly secret: string; readonly step: number | null }
  | { readonly kind: "recovery"; readonly codeHash: string };

export type SecondStepOutcome =
  | { status: "not_on" }
  | { status: "passed"; by: SecondStepProof["kind"] }
  | { status: "missing" }
  | { status: "wrong" }
  | { status: "rate_limited"; retryAfterSeconds: number };

/** The key to check an app code against, or null while two-factor sign-in is off. */
export function readTwoFactorSecret(sql: DomainSqlStorage, userId: string): string | null {
  return (
    sql
      .exec<{ secret: string }>("SELECT secret FROM two_factor WHERE user_id = ?", userId)
      .toArray()[0]?.secret ?? null
  );
}

/**
 * Checks and uses up the second step. Guesses of app codes are counted for each
 * User, from every address together. Recovery codes are too long to guess and do
 * not count, so nobody who knows the password can lock the Member out with guesses.
 */
export function passSecondStep(
  sql: DomainSqlStorage,
  userId: string,
  proof: SecondStepProof | null,
  rateLimit: RateLimitConfig,
  nowMs: number,
): SecondStepOutcome {
  const row = sql
    .exec<{ secret: string; last_step: number }>(
      "SELECT secret, last_step FROM two_factor WHERE user_id = ?",
      userId,
    )
    .toArray()[0];
  if (row === undefined) {
    return { status: "not_on" };
  }
  if (proof === null) {
    return { status: "missing" };
  }
  if (proof.kind === "recovery") {
    const known = sql
      .exec<{ present: number }>(
        "SELECT 1 AS present FROM two_factor_recovery_codes WHERE user_id = ? AND code_hash = ?",
        userId,
        proof.codeHash,
      )
      .toArray();
    if (known.length === 0) {
      return { status: "wrong" };
    }
    sql.exec(
      "DELETE FROM two_factor_recovery_codes WHERE user_id = ? AND code_hash = ?",
      userId,
      proof.codeHash,
    );
    return { status: "passed", by: "recovery" };
  }
  const bucket = memberRateLimitBucket("twoFactorCode", userId);
  const rate = consumeRateLimit(sql, { bucket, ...rateLimit }, nowMs);
  if (!rate.allowed) {
    return { status: "rate_limited", retryAfterSeconds: rate.retryAfterSeconds };
  }
  if (proof.secret !== row.secret || proof.step === null || proof.step <= row.last_step) {
    return { status: "wrong" };
  }
  sql.exec("UPDATE two_factor SET last_step = ? WHERE user_id = ?", proof.step, userId);
  resetRateLimitBucketIfConfigured(sql, "twoFactorCode", bucket);
  return { status: "passed", by: "app" };
}

/** Records an event for the User's other sessions. `sessionId` is the one that did it, if any. */
export function addTwoFactorNotice(
  sql: DomainSqlStorage,
  notice: { userId: string; kind: TwoFactorNoticeKind; sessionId: string | null },
  nowMs: number,
): void {
  sql.exec(
    "INSERT INTO two_factor_notices (user_id, kind, session_id, created_at) VALUES (?, ?, ?, ?)",
    notice.userId,
    notice.kind,
    notice.sessionId,
    new Date(nowMs).toISOString(),
  );
}

/**
 * Whether it is on, and what this session should tell the Member. A session is
 * not told what it did itself. One that began later is still told of a used
 * recovery code or of turning off, because whoever did that may have ended every
 * session there was; only "turned on" is no news to someone who then signed in.
 */
export function readTwoFactorState(
  sql: DomainSqlStorage,
  { userId, sessionId }: SessionOwner,
  nowMs: number,
): TwoFactorState {
  const notices = sql
    .exec<{ id: number; kind: string; created_at: string }>(
      `SELECT n.id, n.kind, n.created_at
         FROM two_factor_notices n
         JOIN sessions s ON s.id = ? AND s.user_id = n.user_id
        WHERE n.user_id = ? AND n.id > s.two_factor_notice_seen
          AND n.session_id IS NOT s.id AND n.created_at > ?
          AND (n.kind <> 'turned_on' OR n.created_at >= s.created_at)
        ORDER BY n.id DESC
        LIMIT ?`,
      sessionId,
      userId,
      new Date(nowMs - NOTICE_MAX_AGE_MS).toISOString(),
      NOTICES_SHOWN,
    )
    .toArray()
    .map((row) => ({ id: row.id, kind: row.kind as TwoFactorNoticeKind, at: row.created_at }));
  const { count } = sql
    .exec<{ count: number }>(
      "SELECT count(*) AS count FROM two_factor_recovery_codes WHERE user_id = ?",
      userId,
    )
    .toArray()[0]!;
  return {
    on: readTwoFactorSecret(sql, userId) !== null,
    recoveryCodesLeft: count,
    notices,
  };
}

/** The session has shown every notice up to `lastSeenId`. */
export function dismissTwoFactorNotices(
  sql: DomainSqlStorage,
  { userId, sessionId, lastSeenId }: SessionOwner & { lastSeenId: number },
): { status: "dismissed" } {
  // Never past the newest one there is, or a later one would stay hidden.
  sql.exec(
    `UPDATE sessions
        SET two_factor_notice_seen = MAX(two_factor_notice_seen, MIN(?,
              (SELECT COALESCE(MAX(id), 0) FROM two_factor_notices)))
      WHERE id = ? AND user_id = ?`,
    lastSeenId,
    sessionId,
    userId,
  );
  return { status: "dismissed" };
}

/** A password change starts a new session on the same device: what the old one did and saw carries over. */
export function moveTwoFactorNotices(
  sql: DomainSqlStorage,
  { fromSessionId, toSessionId }: { fromSessionId: string; toSessionId: string },
): void {
  sql.exec(
    `UPDATE sessions
        SET two_factor_notice_seen = (SELECT two_factor_notice_seen FROM sessions WHERE id = ?)
      WHERE id = ?`,
    fromSessionId,
    toSessionId,
  );
  sql.exec(
    "UPDATE two_factor_notices SET session_id = ? WHERE session_id = ?",
    toSessionId,
    fromSessionId,
  );
}

export type BeginTwoFactorChangeResult =
  | { status: "ok"; passwordHash: string; secret: string | null }
  | { status: "rate_limited"; retryAfterSeconds: number }
  | { status: "unauthenticated" };

/**
 * Gate for turning it on or off: checks the session and counts one guess of the
 * password, in the same window as changing the password.
 */
export function beginTwoFactorChange(
  sql: DomainSqlStorage,
  input: BeginPasswordChangeInput,
  nowMs: number,
): BeginTwoFactorChangeResult {
  const begun = beginPasswordChange(sql, input, nowMs);
  return begun.status === "ok"
    ? { ...begun, secret: readTwoFactorSecret(sql, input.userId) }
    : begun;
}

export interface VerifiedPasswordInput extends SessionOwner {
  /** The password hash the Worker just verified; checked again so a concurrent change wins. */
  readonly expectedPasswordHash: string;
}

/** For a change that takes the password: it still has to hold in the transaction that makes it. */
export function recheckPassword(
  sql: DomainSqlStorage,
  { userId, sessionId, expectedPasswordHash }: VerifiedPasswordInput,
  nowMs: number,
): { status: "unauthenticated" } | { status: "invalid_current_password" } | null {
  if (checkSessionUsability(sql, sessionId, userId, nowMs) !== "active") {
    return { status: "unauthenticated" };
  }
  const user = sql
    .exec<{ password_hash: string }>("SELECT password_hash FROM users WHERE id = ?", userId)
    .toArray()[0];
  if (user?.password_hash !== expectedPasswordHash) {
    return { status: "invalid_current_password" };
  }
  resetRateLimitBucketIfConfigured(sql, "passwordChange", passwordChangeRateLimitBucket(userId));
  return null;
}

export type StartTwoFactorResult =
  | { status: "started" }
  | { status: "already_on" }
  | { status: "invalid_current_password" }
  | { status: "unauthenticated" };

/** Keeps a new key, for this session only, until a code confirms it. */
export function startTwoFactor(
  sql: DomainSqlStorage,
  input: VerifiedPasswordInput & { readonly secret: string },
  nowMs: number,
): StartTwoFactorResult {
  const refused = recheckPassword(sql, input, nowMs);
  if (refused !== null) {
    return refused;
  }
  if (readTwoFactorSecret(sql, input.userId) !== null) {
    return { status: "already_on" };
  }
  sql.exec(
    `INSERT INTO two_factor_setups (user_id, session_id, secret, expires_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       session_id = excluded.session_id, secret = excluded.secret, expires_at = excluded.expires_at`,
    input.userId,
    input.sessionId,
    input.secret,
    new Date(nowMs + SETUP_TTL_MS).toISOString(),
  );
  return { status: "started" };
}

function readSetupSecret(
  sql: DomainSqlStorage,
  { userId, sessionId }: SessionOwner,
  nowMs: number,
): string | null {
  return (
    sql
      .exec<{ secret: string }>(
        "SELECT secret FROM two_factor_setups WHERE user_id = ? AND session_id = ? AND expires_at > ?",
        userId,
        sessionId,
        new Date(nowMs).toISOString(),
      )
      .toArray()[0]?.secret ?? null
  );
}

export type BeginTwoFactorConfirmResult =
  | { status: "ok"; secret: string }
  | { status: "setup_expired" }
  | { status: "rate_limited"; retryAfterSeconds: number };

/**
 * Counts one try and reads the key that this session's code has to match. With no
 * set-up waiting it counts as a profile change, so that somebody without the
 * password can't use up the tries that sign-in needs.
 */
export function beginTwoFactorConfirm(
  sql: DomainSqlStorage,
  input: SessionOwner,
  rateLimits: Readonly<Record<"twoFactorCode" | "profileUpdate", RateLimitConfig>>,
  nowMs: number,
): BeginTwoFactorConfirmResult {
  const secret = readSetupSecret(sql, input, nowMs);
  const policy = secret === null ? "profileUpdate" : "twoFactorCode";
  const rate = consumeRateLimit(
    sql,
    { bucket: memberRateLimitBucket(policy, input.userId), ...rateLimits[policy] },
    nowMs,
  );
  if (!rate.allowed) {
    return { status: "rate_limited", retryAfterSeconds: rate.retryAfterSeconds };
  }
  return secret === null ? { status: "setup_expired" } : { status: "ok", secret };
}

export interface ConfirmTwoFactorInput extends SessionOwner {
  readonly secret: string;
  /** The step of the code that proved the app has the key. It can't be used again. */
  readonly step: number;
  readonly recoveryCodeHashes: readonly string[];
}

export type ConfirmTwoFactorResult =
  | { status: "turned_on" }
  | { status: "setup_expired" }
  | { status: "unauthenticated" };

/** Turns it on with the key this session set up. */
export function confirmTwoFactor(
  sql: DomainSqlStorage,
  input: ConfirmTwoFactorInput,
  nowMs: number,
): ConfirmTwoFactorResult {
  const { userId, sessionId } = input;
  if (checkSessionUsability(sql, sessionId, userId, nowMs) !== "active") {
    return { status: "unauthenticated" };
  }
  if (readSetupSecret(sql, input, nowMs) !== input.secret) {
    return { status: "setup_expired" };
  }
  sql.exec("DELETE FROM two_factor_setups WHERE user_id = ?", userId);
  sql.exec(
    "INSERT INTO two_factor (user_id, secret, last_step, turned_on_at) VALUES (?, ?, ?, ?)",
    userId,
    input.secret,
    input.step,
    new Date(nowMs).toISOString(),
  );
  for (const codeHash of input.recoveryCodeHashes) {
    sql.exec(
      "INSERT INTO two_factor_recovery_codes (user_id, code_hash) VALUES (?, ?)",
      userId,
      codeHash,
    );
  }
  resetRateLimitBucketIfConfigured(
    sql,
    "twoFactorCode",
    memberRateLimitBucket("twoFactorCode", userId),
  );
  addTwoFactorNotice(sql, { userId, kind: "turned_on", sessionId }, nowMs);
  return { status: "turned_on" };
}

function forgetTwoFactor(sql: DomainSqlStorage, userId: string): void {
  sql.exec("DELETE FROM two_factor WHERE user_id = ?", userId);
  sql.exec("DELETE FROM two_factor_setups WHERE user_id = ?", userId);
  sql.exec("DELETE FROM two_factor_recovery_codes WHERE user_id = ?", userId);
}

export type TurnOffTwoFactorResult =
  | { status: "turned_off" }
  | { status: "invalid_current_password" }
  | { status: "unauthenticated" }
  | Exclude<SecondStepOutcome, { status: "passed" }>;

/** The Member turns it off, with the password and a code. */
export function turnOffTwoFactor(
  sql: DomainSqlStorage,
  input: VerifiedPasswordInput & { readonly proof: SecondStepProof | null },
  rateLimit: RateLimitConfig,
  nowMs: number,
): TurnOffTwoFactorResult {
  const refused = recheckPassword(sql, input, nowMs);
  if (refused !== null) {
    return refused;
  }
  const { userId, sessionId } = input;
  const outcome = passSecondStep(sql, userId, input.proof, rateLimit, nowMs);
  if (outcome.status !== "passed") {
    return outcome;
  }
  forgetTwoFactor(sql, userId);
  addTwoFactorNotice(sql, { userId, kind: "turned_off", sessionId }, nowMs);
  return { status: "turned_off" };
}

export type OperatorTurnOffResult =
  | { status: "not_set" }
  /** An earlier start acted on this same value. */
  | { status: "already_done" }
  | { status: "unknown_handle" }
  | { status: "not_on"; userId: string }
  | { status: "turned_off"; userId: string };

/**
 * Acts on the operator's `TURN_OFF_TWO_FACTOR_FOR` setting, once for each time it
 * is set: the first start that sees a value uses it up, whatever comes of it, and
 * a start without the setting makes the same value count again. So a setting left
 * in place never turns it off later. A Handle that matches nobody is reported at
 * every start.
 */
export function applyOperatorTurnOff(
  sql: DomainSqlStorage,
  handle: string | null,
  nowMs: number,
): OperatorTurnOffResult {
  if (handle === null) {
    sql.exec("DELETE FROM two_factor_operator_setting");
    return { status: "not_set" };
  }
  const usedUp =
    sql
      .exec<{ handle: string }>("SELECT handle FROM two_factor_operator_setting")
      .toArray()[0]?.handle === handle;
  if (!usedUp) {
    sql.exec(
      `INSERT INTO two_factor_operator_setting (singleton, handle) VALUES (1, ?)
       ON CONFLICT(singleton) DO UPDATE SET handle = excluded.handle`,
      handle,
    );
  }
  const userId = sql
    .exec<{ id: string }>("SELECT id FROM users WHERE handle = ?", handle)
    .toArray()[0]?.id;
  if (userId === undefined) {
    return { status: "unknown_handle" };
  }
  if (usedUp) {
    return { status: "already_done" };
  }
  if (readTwoFactorSecret(sql, userId) === null) {
    return { status: "not_on", userId };
  }
  forgetTwoFactor(sql, userId);
  addTwoFactorNotice(sql, { userId, kind: "turned_off_by_operator", sessionId: null }, nowMs);
  return { status: "turned_off", userId };
}
