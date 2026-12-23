/**
 * Session authentication, sign-in, and identity reads against the Workspace DO
 * database. Callers must run these inside a DO transaction so session updates,
 * credential checks, and identity reads are consistent.
 */
import { isBot } from "../../shared/bots";
import type { ChannelSummary, MembershipStatus, Role } from "../../shared/api";
import {
  isSessionActive,
  rollSession,
  shouldRollSession,
} from "../auth/session";
import type { SessionDevice } from "../auth/device";
import type { RateLimitConfig } from "../config";
import {
  consumeRateLimit,
  consumeRateLimits,
  passwordChangeRateLimitBucket,
  profileUpdateRateLimitBucket,
  realtimeUpgradeIpRateLimitBucket,
  realtimeUpgradeRateLimitBucket,
  resetRateLimitBucketIfConfigured,
  signInEmailGlobalRateLimitBucket,
  signInIpRateLimitBucket,
  signInRateLimitBucket,
} from "./rate-limit";
import { queryInBatches } from "./sql-batch";
import type { DomainSqlStorage } from "./sql-storage";
import {
  addTwoFactorNotice,
  moveTwoFactorNotices,
  passSecondStep,
  readTwoFactorSecret,
  type SecondStepProof,
} from "./two-factor";

export interface SessionIdentity {
  user: {
    id: string;
    email: string;
    handle: string;
    displayName: string;
    avatarId: string | null;
    createdAt: string;
  };
  membership: {
    role: Role;
    status: MembershipStatus;
    createdAt: string;
  };
  workspace: {
    id: string;
    name: string;
    createdAt: string;
  };
  generalChannel: ChannelSummary;
}

/** An authenticated request's identity plus the server-side session that proved it. */
export interface AuthenticatedSession {
  identity: SessionIdentity;
  sessionId: string;
  /** When the session began, which bounds how long its cookie may last. */
  sessionCreatedAt: string;
  /** False when the Member chose at sign-in that nothing is kept on the device. */
  keepsDeviceCopy: boolean;
  /** Whether this authentication check rolled `last_used_at` and `expires_at` forward. */
  rolled: boolean;
}

/**
 * Whether a User currently holds an active Admin Membership. Used by the
 * Workspace DO to re-check Admin authority inside Admin-only transactions.
 */
export function isActiveAdmin(sql: DomainSqlStorage, userId: string): boolean {
  const rows = sql
    .exec<{ role: string; status: string }>(
      "SELECT role, status FROM memberships WHERE user_id = ?",
      userId,
    )
    .toArray();
  const row = rows[0];
  return row !== undefined && row.role === "admin" && row.status === "active";
}

/**
 * Whether a User currently holds an active Membership of either role. Channel
 * reads and mutations re-check this inside the Workspace DO so access depends
 * on the current Membership status, never on a cached session.
 */
export function isActiveMember(sql: DomainSqlStorage, userId: string): boolean {
  const rows = sql
    .exec<{ status: string }>("SELECT status FROM memberships WHERE user_id = ?", userId)
    .toArray();
  return rows[0]?.status === "active";
}

type IdentityRow = {
  user_id: string;
  email: string;
  handle: string;
  display_name: string;
  avatar_id: string | null;
  user_created_at: string;
  role: string;
  status: string;
  membership_created_at: string;
  workspace_id: string;
  workspace_name: string;
  workspace_created_at: string;
};

const IDENTITY_SELECT = `SELECT
    u.id AS user_id,
    u.email,
    u.handle,
    u.display_name,
    u.avatar_id,
    u.created_at AS user_created_at,
    m.role,
    m.status,
    m.created_at AS membership_created_at,
    w.id AS workspace_id,
    w.name AS workspace_name,
    w.created_at AS workspace_created_at
  FROM users u
  JOIN memberships m ON m.user_id = u.id
  JOIN workspace w ON w.id = m.workspace_id`;

/**
 * Reads the fixed public #general Channel and whether the given User belongs
 * to it. Returns null only if the Workspace has no #general Channel (which
 * cannot happen after setup).
 */
export function readGeneralChannel(
  sql: DomainSqlStorage,
  userId: string,
): SessionIdentity["generalChannel"] | null {
  const rows = sql
    .exec<{ id: string; slug: string; visibility: string; is_general: number; topic: string | null }>(
      "SELECT conversation_id AS id, slug, visibility, is_general, topic FROM channels WHERE is_general = 1",
    )
    .toArray();
  const row = rows[0];
  if (row === undefined) {
    return null;
  }
  const joinedRows = sql
    .exec<{ present: number }>(
      "SELECT 1 AS present FROM channel_members WHERE conversation_id = ? AND user_id = ?",
      row.id,
      userId,
    )
    .toArray();
  return {
    id: row.id,
    slug: row.slug,
    visibility: row.visibility === "private" ? "private" : "public",
    isGeneral: row.is_general === 1,
    joined: joinedRows.length > 0,
    topic: row.topic ?? null,
    // The #general Channel can be neither renamed nor archived.
    archivedAt: null,
    previousSlugs: [],
  };
}

function identityFromRow(sql: DomainSqlStorage, row: IdentityRow): SessionIdentity | null {
  if (row.status !== "active") {
    return null;
  }
  if (row.role !== "admin" && row.role !== "member") {
    return null;
  }
  const generalChannel = readGeneralChannel(sql, row.user_id);
  if (generalChannel === null) {
    return null;
  }
  return {
    user: {
      id: row.user_id,
      email: row.email,
      handle: row.handle,
      displayName: row.display_name,
      avatarId: row.avatar_id,
      createdAt: row.user_created_at,
    },
    membership: {
      role: row.role,
      status: "active",
      createdAt: row.membership_created_at,
    },
    workspace: {
      id: row.workspace_id,
      name: row.workspace_name,
      createdAt: row.workspace_created_at,
    },
    generalChannel,
  };
}

/**
 * Reads the acting identity for a User whose Membership is active. Returns null
 * for missing users, inactive Memberships, or a Workspace without #general.
 */
export function readUserIdentity(sql: DomainSqlStorage, userId: string): SessionIdentity | null {
  const rows = sql.exec<IdentityRow>(`${IDENTITY_SELECT} WHERE u.id = ?`, userId).toArray();
  const row = rows[0];
  return row === undefined ? null : identityFromRow(sql, row);
}

interface ActiveSessionRecord {
  readonly sessionId: string;
  readonly createdAt: string;
  readonly lastUsedAt: string;
  readonly keepsDeviceCopy: boolean;
  readonly identity: SessionIdentity;
}

/**
 * Validates an opaque session token hash and active Membership strictly
 * read-only (zero SQLite writes). Returns null for unknown, expired, revoked,
 * or deactivated sessions.
 */
function readActiveSession(
  sql: DomainSqlStorage,
  tokenHash: string,
  nowMs: number,
): ActiveSessionRecord | null {
  const rows = sql
    .exec<{
      session_id: string;
      user_id: string;
      created_at: string;
      last_used_at: string;
      expires_at: string;
      revoked_at: string | null;
      keeps_device_copy: number;
    }>(
      "SELECT id AS session_id, user_id, created_at, last_used_at, expires_at, revoked_at, keeps_device_copy FROM sessions WHERE token_hash = ?",
      tokenHash,
    )
    .toArray();
  const session = rows[0];
  if (session === undefined) {
    return null;
  }
  if (!isSessionActive({ expiresAt: session.expires_at, revokedAt: session.revoked_at }, nowMs)) {
    return null;
  }
  const identity = readUserIdentity(sql, session.user_id);
  if (identity === null) {
    return null;
  }
  return {
    sessionId: session.session_id,
    createdAt: session.created_at,
    lastUsedAt: session.last_used_at,
    keepsDeviceCopy: session.keeps_device_copy === 1,
    identity,
  };
}

/**
 * Rolls a validated session's `last_used_at` and `expires_at` forward, never
 * past 90 days after sign-in, only when at least `SESSION_ROLL_INTERVAL_MS` has
 * elapsed (or `last_used_at` is unparseable). A session from before devices
 * were recorded takes the names of the one using it. Returns whether SQLite
 * was updated.
 */
function rollSessionRecordIfDue(
  sql: DomainSqlStorage,
  session: ActiveSessionRecord,
  nowMs: number,
  device: SessionDevice | undefined,
): boolean {
  const rolled = shouldRollSession(session.lastUsedAt, nowMs);
  if (rolled) {
    const nextTiming = rollSession(session.createdAt, nowMs);
    sql.exec(
      `UPDATE sessions
          SET last_used_at = ?, expires_at = ?,
              browser = COALESCE(browser, ?), system = COALESCE(system, ?)
        WHERE id = ?`,
      nextTiming.lastUsedAt,
      nextTiming.expiresAt,
      device?.browser ?? null,
      device?.system ?? null,
      session.sessionId,
    );
  }
  return rolled;
}

/**
 * Validates an opaque session token hash, checks the Membership is active,
 * rolls the session's expiry forward when at least
 * `SESSION_ROLL_INTERVAL_MS` has elapsed since `last_used_at` (or when
 * `last_used_at` is unparseable), and returns the acting identity, session id,
 * and whether rolling wrote to SQLite. Unrolled reads execute zero SQLite
 * writes. Returns null for unknown, expired, revoked, or deactivated sessions.
 */
export function authenticateSession(
  sql: DomainSqlStorage,
  tokenHash: string,
  nowMs: number = Date.now(),
  device?: SessionDevice,
): AuthenticatedSession | null {
  const active = readActiveSession(sql, tokenHash, nowMs);
  if (active === null) {
    return null;
  }
  const rolled = rollSessionRecordIfDue(sql, active, nowMs, device);
  return {
    identity: active.identity,
    sessionId: active.sessionId,
    sessionCreatedAt: active.createdAt,
    keepsDeviceCopy: active.keepsDeviceCopy,
    rolled,
  };
}

export interface AuthenticateRealtimeUpgradeInput {
  readonly tokenHash: string;
  readonly device?: SessionDevice;
  /** Canonical client IP key used to throttle unauthenticated upgrade handshakes. */
  readonly clientIp: string;
  readonly userMaxAttempts: number;
  readonly userWindowSeconds: number;
  readonly ipMaxAttempts: number;
  readonly ipWindowSeconds: number;
  /**
   * Optional per-User concurrent socket capacity check run inside the same
   * transaction after rate-limit admission and before rolling the session.
   * When it returns false, the upgrade is rejected as `too_many_sockets`
   * without rolling `sessions.last_used_at` or `sessions.expires_at`.
   */
  readonly canAcceptSocket?: (session: {
    readonly userId: string;
    readonly sessionId: string;
  }) => boolean;
}

export type AuthenticateRealtimeUpgradeResult =
  | {
      readonly status: "authenticated";
      readonly session: AuthenticatedSession;
      /** True whenever session rolling or rate-limit writes mutated SQLite. */
      readonly stateChanged: boolean;
    }
  | {
      readonly status: "unauthenticated";
      readonly stateChanged: boolean;
    }
  | {
      readonly status: "rate_limited";
      readonly retryAfterSeconds: number;
      readonly stateChanged: boolean;
    }
  | {
      readonly status: "too_many_sockets";
      readonly stateChanged: boolean;
    };

/**
 * Single-pass Workspace DO session authentication and upgrade throttling for
 * `/ws`. Validates session usability read-only first: invalid/revoked/
 * deactivated tokens consume the per-IP unauthenticated bucket
 * (`realtimeUpgradeIp`); active sessions check the per-User bucket
 * (`realtimeUpgrade`) and optional concurrent-socket capacity before rolling
 * `sessions.last_used_at` / `sessions.expires_at`, so rejected `429` upgrades
 * never roll the session. Reports `stateChanged` accurately so the DO only
 * runs maintenance alarm scheduling when session or rate-limit rows changed.
 */
export function authenticateRealtimeUpgrade(
  sql: DomainSqlStorage,
  input: AuthenticateRealtimeUpgradeInput,
  nowMs: number = Date.now(),
): AuthenticateRealtimeUpgradeResult {
  const active = readActiveSession(sql, input.tokenHash, nowMs);
  if (active === null) {
    const ipRate = consumeRateLimit(
      sql,
      {
        bucket: realtimeUpgradeIpRateLimitBucket(input.clientIp),
        maxAttempts: input.ipMaxAttempts,
        windowSeconds: input.ipWindowSeconds,
      },
      nowMs,
    );
    if (!ipRate.allowed) {
      return {
        status: "rate_limited",
        retryAfterSeconds: ipRate.retryAfterSeconds,
        stateChanged: false,
      };
    }
    return { status: "unauthenticated", stateChanged: true };
  }

  const userRate = consumeRateLimit(
    sql,
    {
      bucket: realtimeUpgradeRateLimitBucket(active.identity.user.id),
      maxAttempts: input.userMaxAttempts,
      windowSeconds: input.userWindowSeconds,
    },
    nowMs,
  );
  if (!userRate.allowed) {
    return {
      status: "rate_limited",
      retryAfterSeconds: userRate.retryAfterSeconds,
      stateChanged: false,
    };
  }

  if (
    input.canAcceptSocket !== undefined &&
    !input.canAcceptSocket({ userId: active.identity.user.id, sessionId: active.sessionId })
  ) {
    return { status: "too_many_sockets", stateChanged: true };
  }

  const rolled = rollSessionRecordIfDue(sql, active, nowMs, input.device);
  return {
    status: "authenticated",
    session: {
      identity: active.identity,
      sessionId: active.sessionId,
      sessionCreatedAt: active.createdAt,
      keepsDeviceCopy: active.keepsDeviceCopy,
      rolled,
    },
    stateChanged: true,
  };
}

export interface NewSessionRecord {
  readonly sessionId: string;
  readonly userId: string;
  readonly tokenHash: string;
  readonly device: SessionDevice;
  /** Whether Messages may be kept on the device. Only the sign-in page offers to keep nothing. */
  readonly keepsDeviceCopy: boolean;
  /** When the Member signed in, for a session that goes on under a new token. Defaults to now. */
  readonly signedInAt?: string;
}

/** Stores a session that is used first at `nowMs`. The only place a session row is created. */
export function insertSession(sql: DomainSqlStorage, session: NewSessionRecord, nowMs: number): void {
  const createdAt = session.signedInAt ?? new Date(nowMs).toISOString();
  const { lastUsedAt, expiresAt } = rollSession(createdAt, nowMs);
  sql.exec(
    `INSERT INTO sessions
       (id, user_id, token_hash, created_at, last_used_at, expires_at, revoked_at, browser, system,
        keeps_device_copy)
     VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
    session.sessionId,
    session.userId,
    session.tokenHash,
    createdAt,
    lastUsedAt,
    expiresAt,
    session.device.browser,
    session.device.system,
    session.keepsDeviceCopy ? 1 : 0,
  );
}

export interface SignInCandidate {
  userId: string;
  passwordHash: string;
  membershipStatus: MembershipStatus;
  /** The key to check an authenticator code against, or null while two-factor sign-in is off. */
  twoFactorSecret: string | null;
}

export interface BeginSignInInput {
  /** Normalized lowercase email submitted on the sign-in form. */
  email: string;
  /** Trusted client IP key (or "direct" when proxy IP forwarding is disabled). */
  clientIp: string;
  maxAttempts: number;
  windowSeconds: number;
  ipMaxAttempts: number;
  ipWindowSeconds: number;
  emailGlobalMaxAttempts: number;
  emailGlobalWindowSeconds: number;
}

export interface BeginSignInResult {
  /** False when the sign-in throttle window is exhausted. */
  allowed: boolean;
  retryAfterSeconds: number;
  /** Credential material for the email, or null when no User has that email. */
  candidate: SignInCandidate | null;
}

/**
 * Gate for POST /api/auth/login, executed in one DO transaction: atomically
 * evaluates three buckets before any KDF work — per-IP spraying (`signInIp`),
 * per-`(clientIp, email)` targeted attempts (`signIn`), and a high-threshold
 * global per-email circuit breaker (`signInEmailGlobal`) — then reads the
 * candidate User's stored password hash and Membership status by normalized
 * email. The Worker performs the password verification; the raw password never
 * reaches the Durable Object.
 */
export function beginSignIn(
  sql: DomainSqlStorage,
  input: BeginSignInInput,
  nowMs: number = Date.now(),
): BeginSignInResult {
  const rate = consumeRateLimits(
    sql,
    [
      {
        bucket: signInIpRateLimitBucket(input.clientIp),
        maxAttempts: input.ipMaxAttempts,
        windowSeconds: input.ipWindowSeconds,
      },
      {
        bucket: signInRateLimitBucket(input.clientIp, input.email),
        maxAttempts: input.maxAttempts,
        windowSeconds: input.windowSeconds,
      },
      {
        bucket: signInEmailGlobalRateLimitBucket(input.email),
        maxAttempts: input.emailGlobalMaxAttempts,
        windowSeconds: input.emailGlobalWindowSeconds,
      },
    ],
    nowMs,
  );
  if (!rate.allowed) {
    return { allowed: false, retryAfterSeconds: rate.retryAfterSeconds, candidate: null };
  }

  const rows = sql
    .exec<{ user_id: string; password_hash: string; status: string }>(
      `SELECT u.id AS user_id, u.password_hash, m.status
         FROM users u
         JOIN memberships m ON m.user_id = u.id
        WHERE u.email = ?`,
      input.email,
    )
    .toArray();
  const row = rows[0];
  if (row === undefined || isBot(row.user_id)) {
    return { allowed: true, retryAfterSeconds: 0, candidate: null };
  }
  return {
    allowed: true,
    retryAfterSeconds: 0,
    candidate: {
      userId: row.user_id,
      passwordHash: row.password_hash,
      membershipStatus: row.status === "active" ? "active" : "deactivated",
      twoFactorSecret: readTwoFactorSecret(sql, row.user_id),
    },
  };
}

export interface CompleteSignInInput {
  userId: string;
  /** The password hash the Worker verified; re-checked so a concurrent password change wins. */
  expectedPasswordHash: string;
  /** Canonical client IP key for targeted `(clientIp, email)` bucket reset. */
  clientIp: string;
  sessionId: string;
  /** SHA-256 hash of the fresh raw session token; the raw token is only set in the response cookie. */
  sessionTokenHash: string;
  /**
   * Hash of any session cookie presented on the sign-in request. That session
   * is rotated out so a shared device does not keep an old session alive.
   */
  previousSessionTokenHash: string | null;
  /** Browser and system names for the Member's list of signed-in devices. */
  device: SessionDevice;
  keepsDeviceCopy: boolean;
  /** What the Worker found out about the code of the second step, or null without one. */
  secondStep: SecondStepProof | null;
}

export type CompleteSignInResult =
  | {
      status: "created";
      identity: SessionIdentity;
      /** Session rotated out by presenting an existing cookie, or null. */
      revokedSessionId: string | null;
      /** The Member's other sessions have something new to show. */
      usedRecoveryCode: boolean;
    }
  | { status: "invalid" }
  | { status: "two_factor_required" }
  | { status: "two_factor_wrong_code" }
  | { status: "rate_limited"; retryAfterSeconds: number };

/**
 * Atomically re-checks that the User is still active with the verified
 * password hash, uses up the second step when two-factor sign-in is on, rotates out any previously presented session, creates a fresh
 * server-side session, and clears the sign-in throttling window after the
 * successful credential check.
 */
export function completeSignIn(
  sql: DomainSqlStorage,
  input: CompleteSignInInput,
  twoFactorRateLimit: RateLimitConfig,
  nowMs: number = Date.now(),
): CompleteSignInResult {
  const rows = sql
    .exec<{ password_hash: string; status: string }>(
      `SELECT u.password_hash, m.status
         FROM users u
         JOIN memberships m ON m.user_id = u.id
        WHERE u.id = ?`,
      input.userId,
    )
    .toArray();
  const row = rows[0];
  if (row === undefined || row.status !== "active" || row.password_hash !== input.expectedPasswordHash) {
    return { status: "invalid" };
  }
  const identity = readUserIdentity(sql, input.userId);
  if (identity === null) {
    return { status: "invalid" };
  }
  const second = passSecondStep(sql, input.userId, input.secondStep, twoFactorRateLimit, nowMs);
  switch (second.status) {
    case "missing":
      return { status: "two_factor_required" };
    case "wrong":
      return { status: "two_factor_wrong_code" };
    case "rate_limited":
      return second;
    case "not_on":
    case "passed":
      break;
  }

  const now = new Date(nowMs).toISOString();
  let revokedSessionId: string | null = null;
  if (input.previousSessionTokenHash !== null) {
    const previous = sql
      .exec<{ id: string }>(
        "SELECT id FROM sessions WHERE token_hash = ? AND revoked_at IS NULL",
        input.previousSessionTokenHash,
      )
      .toArray()[0];
    revokedSessionId = previous?.id ?? null;
    sql.exec(
      "UPDATE sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL",
      now,
      input.previousSessionTokenHash,
    );
  }
  insertSession(
    sql,
    {
      sessionId: input.sessionId,
      userId: input.userId,
      tokenHash: input.sessionTokenHash,
      device: input.device,
      keepsDeviceCopy: input.keepsDeviceCopy,
    },
    nowMs,
  );
  const usedRecoveryCode = second.status === "passed" && second.by === "recovery";
  if (usedRecoveryCode) {
    addTwoFactorNotice(
      sql,
      { userId: input.userId, kind: "recovery_code_used", sessionId: input.sessionId },
      nowMs,
    );
  }
  // Successful sign-in resets only this `(clientIp, email)` targeted bucket
  // (driven by `RATE_LIMIT_POLICIES.signIn.resetOnSuccess`), never clearing
  // another IP's targeted bucket, another User's bucket, the IP-wide spraying
  // budget, or the global per-email emergency circuit breaker.
  resetRateLimitBucketIfConfigured(
    sql,
    "signIn",
    signInRateLimitBucket(input.clientIp, identity.user.email),
  );

  return { status: "created", identity, revokedSessionId, usedRecoveryCode };
}

/**
 * Revokes one session by its server-side record id (used by logout). Returns
 * whether an active session row was revoked.
 */
export function revokeSessionById(
  sql: DomainSqlStorage,
  sessionId: string,
  nowMs: number = Date.now(),
): boolean {
  const rows = sql
    .exec<{ id: string }>("SELECT id FROM sessions WHERE id = ? AND revoked_at IS NULL", sessionId)
    .toArray();
  if (rows.length === 0) {
    return false;
  }
  sql.exec(
    "UPDATE sessions SET revoked_at = ? WHERE id = ?",
    new Date(nowMs).toISOString(),
    sessionId,
  );
  return true;
}

export interface UpdateDisplayNameInput {
  userId: string;
  displayName: string;
}

export type UpdateDisplayNameResult =
  | { status: "updated"; identity: SessionIdentity }
  | { status: "inactive" }
  | { status: "rate_limited"; retryAfterSeconds: number };

/**
 * Updates a User's editable display name. Handle and email are immutable and
 * have no update path here. Re-checks that the Membership is still active,
 * enforces the per-Member `profileUpdate` rate limit (never reset on success),
 * and returns the refreshed identity for the response.
 */
export function updateDisplayName(
  sql: DomainSqlStorage,
  input: UpdateDisplayNameInput,
  rateLimit: RateLimitConfig,
  nowMs: number = Date.now(),
): UpdateDisplayNameResult {
  const memberships = sql
    .exec<{ status: string }>("SELECT status FROM memberships WHERE user_id = ?", input.userId)
    .toArray();
  const membership = memberships[0];
  if (membership === undefined || membership.status !== "active") {
    return { status: "inactive" };
  }
  const rate = consumeRateLimit(
    sql,
    {
      bucket: profileUpdateRateLimitBucket(input.userId),
      maxAttempts: rateLimit.maxAttempts,
      windowSeconds: rateLimit.windowSeconds,
    },
    nowMs,
  );
  if (!rate.allowed) {
    return { status: "rate_limited", retryAfterSeconds: rate.retryAfterSeconds };
  }
  sql.exec(
    "UPDATE users SET display_name = ?, updated_at = ? WHERE id = ?",
    input.displayName,
    new Date(nowMs).toISOString(),
    input.userId,
  );
  const identity = readUserIdentity(sql, input.userId);
  return identity === null ? { status: "inactive" } : { status: "updated", identity };
}

export interface RevokeSessionsForUserOptions {
  /** When set, this session is retained (for example the current session after a password change). */
  exceptSessionId?: string;
  nowMs?: number;
}

/**
 * Revokes every active session for a User, optionally retaining one session.
 * Reusable for password changes (retaining the current session), password
 * resets, and Membership deactivation.
 */
export function revokeSessionsForUser(
  sql: DomainSqlStorage,
  userId: string,
  options: RevokeSessionsForUserOptions = {},
): void {
  const now = new Date(options.nowMs ?? Date.now()).toISOString();
  if (options.exceptSessionId === undefined) {
    sql.exec(
      "UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
      now,
      userId,
    );
    return;
  }
  sql.exec(
    "UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND id != ? AND revoked_at IS NULL",
    now,
    userId,
    options.exceptSessionId,
  );
}

/**
 * Classification of a session id/User pair for realtime socket authorization.
 * A deactivated Membership takes precedence over session state; unknown,
 * mismatched, revoked, or expired sessions are `session_revoked`.
 */
export type SessionUsability = "active" | "session_revoked" | "membership_deactivated";

function isSessionUsableForUser(
  sql: DomainSqlStorage,
  sessionId: string,
  userId: string,
  nowMs: number,
): boolean {
  return checkSessionUsability(sql, sessionId, userId, nowMs) === "active";
}

/** A socket's claimed session and owning User. */
export interface SessionOwner {
  readonly sessionId: string;
  readonly userId: string;
}

type SessionStateRow = { id: string; user_id: string; expires_at: string; revoked_at: string | null };

function classifySessionUsability(
  identity: SessionOwner,
  session: SessionStateRow | undefined,
  membershipStatus: string | undefined,
  nowMs: number,
): SessionUsability {
  if (membershipStatus !== undefined && membershipStatus !== "active") {
    return "membership_deactivated";
  }
  if (
    session === undefined ||
    session.user_id !== identity.userId ||
    !isSessionActive({ expiresAt: session.expires_at, revokedAt: session.revoked_at }, nowMs) ||
    membershipStatus !== "active"
  ) {
    return "session_revoked";
  }
  return "active";
}

/**
 * Re-checks realtime sockets' owning Users and sessions against current state,
 * returning one classification per identity in input order. Each publish
 * re-authorizes the sockets of its audience with this inside the DO
 * transaction, so a socket whose session was revoked or expired, or whose
 * Membership was deactivated, receives no further event even before it is
 * closed. Session and Membership rows are read in batches, so the cost does
 * not grow by one query per socket.
 */
export function checkSessionUsabilities(
  sql: DomainSqlStorage,
  identities: readonly SessionOwner[],
  nowMs: number = Date.now(),
): SessionUsability[] {
  const sessions = new Map<string, SessionStateRow>();
  for (const row of queryInBatches<SessionStateRow, string>(
    sql,
    identities.map((identity) => identity.sessionId),
    (placeholders, batch) => ({
      query: `SELECT id, user_id, expires_at, revoked_at FROM sessions WHERE id IN (${placeholders})`,
      params: batch,
    }),
  )) {
    sessions.set(row.id, row);
  }
  const membershipStatuses = new Map<string, string>();
  for (const row of queryInBatches<{ user_id: string; status: string }, string>(
    sql,
    identities.map((identity) => identity.userId),
    (placeholders, batch) => ({
      query: `SELECT user_id, status FROM memberships WHERE user_id IN (${placeholders})`,
      params: batch,
    }),
  )) {
    membershipStatuses.set(row.user_id, row.status);
  }
  return identities.map((identity) =>
    classifySessionUsability(
      identity,
      sessions.get(identity.sessionId),
      membershipStatuses.get(identity.userId),
      nowMs,
    ),
  );
}

/** Single-socket form of `checkSessionUsabilities`. */
export function checkSessionUsability(
  sql: DomainSqlStorage,
  sessionId: string,
  userId: string,
  nowMs: number = Date.now(),
): SessionUsability {
  return checkSessionUsabilities(sql, [{ sessionId, userId }], nowMs)[0]!;
}

export interface BeginPasswordChangeInput {
  userId: string;
  sessionId: string;
  maxAttempts: number;
  windowSeconds: number;
}

export type BeginPasswordChangeResult =
  | { status: "ok"; passwordHash: string }
  | { status: "rate_limited"; retryAfterSeconds: number }
  | { status: "unauthenticated" };

/**
 * Gate for POST /api/auth/me/password, executed in one DO transaction:
 * re-checks that the current session and Membership are still usable, consumes
 * a per-User password-change throttling attempt before any KDF work, and
 * returns the stored hash for the Worker to verify the current password.
 */
export function beginPasswordChange(
  sql: DomainSqlStorage,
  input: BeginPasswordChangeInput,
  nowMs: number = Date.now(),
): BeginPasswordChangeResult {
  if (!isSessionUsableForUser(sql, input.sessionId, input.userId, nowMs)) {
    return { status: "unauthenticated" };
  }

  const rate = consumeRateLimit(
    sql,
    {
      bucket: passwordChangeRateLimitBucket(input.userId),
      maxAttempts: input.maxAttempts,
      windowSeconds: input.windowSeconds,
    },
    nowMs,
  );
  if (!rate.allowed) {
    return { status: "rate_limited", retryAfterSeconds: rate.retryAfterSeconds };
  }

  const users = sql
    .exec<{ password_hash: string }>("SELECT password_hash FROM users WHERE id = ?", input.userId)
    .toArray();
  const user = users[0];
  if (user === undefined) {
    return { status: "unauthenticated" };
  }
  return { status: "ok", passwordHash: user.password_hash };
}

export interface CompletePasswordChangeInput {
  userId: string;
  sessionId: string;
  /** The password hash the Worker just verified; re-checked so a concurrent change wins. */
  expectedPasswordHash: string;
  newPasswordHash: string;
  /** Newly minted session ID replacing the prior current session on rotation. */
  newSessionId: string;
  /** SHA-256 hash of the newly minted 256-bit session token. */
  newSessionTokenHash: string;
  /** Browser and system names for the Member's list of signed-in devices. */
  device: SessionDevice;
}

export type CompletePasswordChangeResult =
  /** `signedInAt` is when the Member signed in, which the renewed session keeps. */
  | { status: "changed"; signedInAt: string }
  | { status: "invalid_current_password" }
  | { status: "unauthenticated" };

/**
 * Atomically installs the new salted password hash, revokes every prior session
 * for the User (including the old current session) and every pending reset link
 * for them, inserts a freshly minted rotated session, and clears the
 * password-change throttling window. The rotated session keeps the sign-in time
 * of the old one, so its 90 days go on, and what the Member chose for the device.
 */
export function completePasswordChange(
  sql: DomainSqlStorage,
  input: CompletePasswordChangeInput,
  nowMs: number = Date.now(),
): CompletePasswordChangeResult {
  if (!isSessionUsableForUser(sql, input.sessionId, input.userId, nowMs)) {
    return { status: "unauthenticated" };
  }
  const users = sql
    .exec<{ password_hash: string }>("SELECT password_hash FROM users WHERE id = ?", input.userId)
    .toArray();
  const user = users[0];
  if (user === undefined || user.password_hash !== input.expectedPasswordHash) {
    return { status: "invalid_current_password" };
  }
  const old = sql
    .exec<{ created_at: string; keeps_device_copy: number }>(
      "SELECT created_at, keeps_device_copy FROM sessions WHERE id = ?",
      input.sessionId,
    )
    .one();

  const now = new Date(nowMs).toISOString();
  sql.exec(
    "UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?",
    input.newPasswordHash,
    now,
    input.userId,
  );
  revokeSessionsForUser(sql, input.userId, { nowMs });
  sql.exec(
    `UPDATE password_resets
        SET revoked_at = ?, revoked_by = ?
      WHERE user_id = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?`,
    now,
    input.userId,
    input.userId,
    now,
  );
  insertSession(
    sql,
    {
      sessionId: input.newSessionId,
      userId: input.userId,
      tokenHash: input.newSessionTokenHash,
      device: input.device,
      keepsDeviceCopy: old.keeps_device_copy !== 0,
      signedInAt: old.created_at,
    },
    nowMs,
  );
  moveTwoFactorNotices(sql, { fromSessionId: input.sessionId, toSessionId: input.newSessionId });
  // The device keeps its notifications across the rotation.
  sql.exec(
    "UPDATE push_subscriptions SET session_id = ? WHERE session_id = ?",
    input.newSessionId,
    input.sessionId,
  );
  resetRateLimitBucketIfConfigured(
    sql,
    "passwordChange",
    passwordChangeRateLimitBucket(input.userId),
  );
  return { status: "changed", signedInAt: old.created_at };
}

/**
 * Deletes expired or revoked session rows without touching active sessions.
 * Returns the number of pruned rows.
 */
export function pruneSessions(sql: DomainSqlStorage, nowMs: number = Date.now()): number {
  const nowIso = new Date(nowMs).toISOString();
  const rows = sql
    .exec<{ id: string }>(
      "SELECT id FROM sessions WHERE revoked_at IS NOT NULL OR expires_at <= ?",
      nowIso,
    )
    .toArray();
  if (rows.length > 0) {
    sql.exec(
      "DELETE FROM sessions WHERE revoked_at IS NOT NULL OR expires_at <= ?",
      nowIso,
    );
  }
  return rows.length;
}

/** Whether any revoked or already-expired session row is ready for maintenance pruning. */
export function hasPrunableSessions(sql: DomainSqlStorage, nowMs: number = Date.now()): boolean {
  const nowIso = new Date(nowMs).toISOString();
  return (
    sql
      .exec<{ present: number }>(
        "SELECT 1 AS present FROM sessions WHERE revoked_at IS NOT NULL OR expires_at <= ? LIMIT 1",
        nowIso,
      )
      .toArray().length > 0
  );
}

/**
 * Earliest expiry timestamp (ms) among currently active sessions, or null when
 * no active sessions exist. Lets the DO alarm wake at session expiry when no
 * shorter-cadence maintenance work is pending.
 */
export function nextActiveSessionExpiryMs(sql: DomainSqlStorage): number | null {
  const row = sql
    .exec<{ next_expires_at: string | null }>(
      "SELECT MIN(expires_at) AS next_expires_at FROM sessions WHERE revoked_at IS NULL",
    )
    .toArray()[0];
  if (row === undefined || row.next_expires_at === null) {
    return null;
  }
  const ms = Date.parse(row.next_expires_at);
  return Number.isFinite(ms) ? ms : null;
}
