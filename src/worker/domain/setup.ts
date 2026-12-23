/**
 * First-run setup state stored in the Workspace Durable Object's SQLite
 * database. The raw setup token never reaches storage: only its SHA-256 hash is
 * recorded, and setup is closed permanently once the singleton Workspace row
 * exists.
 */
import type { SessionDevice } from "../auth/device";
import { constantTimeEqualStrings } from "../security/tokens";
import { insertSession, type SessionIdentity } from "./auth";
import { ensureConversationReadPosition } from "./read-state";
import { consumeRateLimit, setupRateLimitBucket } from "./rate-limit";

export interface SetupStatus {
  setupRequired: boolean;
}

/** Whether a Workspace exists (setup has completed and can no longer be replayed). */
export function workspaceExists(sql: SqlStorage): boolean {
  const rows = sql
    .exec<{ present: number }>("SELECT 1 AS present FROM workspace WHERE singleton = 1")
    .toArray();
  return rows.length > 0;
}

export function getSetupStatus(sql: SqlStorage): SetupStatus {
  return { setupRequired: !workspaceExists(sql) };
}

/** Returns the currently stored setup token hash, if any. */
export function readSetupTokenHash(sql: SqlStorage): string | null {
  const rows = sql
    .exec<{ token_hash: string | null }>("SELECT token_hash FROM setup_state WHERE singleton = 1")
    .toArray();
  return rows[0]?.token_hash ?? null;
}

/**
 * Records the hash of the current setup token, replacing any previous token.
 * Called at startup while no Workspace exists, which is what rotates the token
 * across restarts before setup.
 */
export function storeSetupToken(sql: SqlStorage, tokenHash: string, issuedAt: string): void {
  sql.exec(
    `INSERT INTO setup_state (singleton, token_hash, token_issued_at, completed_at, updated_at)
     VALUES (1, ?, ?, NULL, ?)
     ON CONFLICT(singleton) DO UPDATE SET
       token_hash = excluded.token_hash,
       token_issued_at = excluded.token_issued_at,
       completed_at = NULL,
       updated_at = excluded.updated_at`,
    tokenHash,
    issuedAt,
    issuedAt,
  );
}

/** Defensively clears any setup token once a Workspace exists. */
export function clearSetupTokenIfPresent(sql: SqlStorage, now: string): void {
  sql.exec(
    "UPDATE setup_state SET token_hash = NULL, updated_at = ? WHERE singleton = 1 AND token_hash IS NOT NULL",
    now,
  );
}

export interface SetupAttemptInput {
  /** SHA-256 hash of the submitted setup token, or null when none was submitted. */
  tokenHash: string | null;
  /** Trusted client IP key (or "direct" when proxy IP forwarding is disabled). */
  clientIp: string;
  maxAttempts: number;
  windowSeconds: number;
}

export interface SetupAttemptResult {
  setupRequired: boolean;
  /** False when the setup rate limit was exceeded (only meaningful while setup is required). */
  allowed: boolean;
  retryAfterSeconds: number;
  /** Whether the submitted token matches the currently stored setup token hash. */
  tokenValid: boolean;
}

/**
 * Gate for POST /api/setup, executed in one DO transaction: refuses setup once
 * a Workspace exists, consumes a throttling attempt, and checks the submitted
 * setup token hash in constant time. Runs before password hashing so invalid
 * guesses stay cheap and rate-limited.
 */
export function beginSetupAttempt(
  sql: SqlStorage,
  input: SetupAttemptInput,
  nowMs: number = Date.now(),
): SetupAttemptResult {
  if (workspaceExists(sql)) {
    return { setupRequired: false, allowed: false, retryAfterSeconds: 0, tokenValid: false };
  }

  const rate = consumeRateLimit(
    sql,
    {
      bucket: setupRateLimitBucket(input.clientIp),
      maxAttempts: input.maxAttempts,
      windowSeconds: input.windowSeconds,
    },
    nowMs,
  );
  if (!rate.allowed) {
    return {
      setupRequired: true,
      allowed: false,
      retryAfterSeconds: rate.retryAfterSeconds,
      tokenValid: false,
    };
  }

  const storedHash = readSetupTokenHash(sql);
  const tokenValid =
    storedHash !== null &&
    input.tokenHash !== null &&
    constantTimeEqualStrings(storedHash, input.tokenHash);

  return { setupRequired: true, allowed: true, retryAfterSeconds: 0, tokenValid };
}

export interface CompleteSetupInput {
  /** SHA-256 hash of the submitted setup token; compared against the stored hash. */
  tokenHash: string;
  workspaceId: string;
  workspaceName: string;
  userId: string;
  email: string;
  handle: string;
  displayName: string;
  /** PBKDF2 encoded password hash computed by the caller; the raw password never reaches the DO. */
  passwordHash: string;
  sessionId: string;
  /** SHA-256 hash of the raw session token; the raw token is only set in the response cookie. */
  sessionTokenHash: string;
  /** Browser and system names for the Member's list of signed-in devices. */
  device: SessionDevice;
  /** Conversation ID of the fixed #general Channel (a Channel's ID is its Conversation ID). */
  generalConversationId: string;
}

export type CompleteSetupResult =
  | { status: "created"; identity: SessionIdentity }
  | { status: "already_completed" }
  | { status: "invalid_token" }
  | { status: "email_taken" }
  | { status: "handle_taken" };

/**
 * Atomically creates the Workspace, the first Admin User and active Admin
 * Membership, the fixed public #general Channel with the Admin as a member,
 * and the Admin's server-side session; then consumes the setup token and
 * closes setup. Must run inside one DO transaction: any failure rolls back
 * every row, leaving setup open.
 */
export function completeSetup(
  sql: SqlStorage,
  input: CompleteSetupInput,
  nowMs: number = Date.now(),
): CompleteSetupResult {
  if (workspaceExists(sql)) {
    return { status: "already_completed" };
  }

  const storedHash = readSetupTokenHash(sql);
  if (storedHash === null || !constantTimeEqualStrings(storedHash, input.tokenHash)) {
    return { status: "invalid_token" };
  }

  const emailTaken =
    sql
      .exec<{ present: number }>("SELECT 1 AS present FROM users WHERE email = ?", input.email)
      .toArray().length > 0;
  if (emailTaken) {
    return { status: "email_taken" };
  }
  const handleTaken =
    sql
      .exec<{ present: number }>("SELECT 1 AS present FROM users WHERE handle = ?", input.handle)
      .toArray().length > 0;
  if (handleTaken) {
    return { status: "handle_taken" };
  }

  const now = new Date(nowMs).toISOString();

  sql.exec(
    "INSERT INTO workspace (singleton, id, name, created_at, updated_at) VALUES (1, ?, ?, ?, ?)",
    input.workspaceId,
    input.workspaceName,
    now,
    now,
  );
  sql.exec(
    `INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    input.userId,
    input.email,
    input.handle,
    input.displayName,
    input.passwordHash,
    now,
    now,
  );
  sql.exec(
    `INSERT INTO memberships (user_id, workspace_id, role, status, created_at, updated_at)
     VALUES (?, ?, 'admin', 'active', ?, ?)`,
    input.userId,
    input.workspaceId,
    now,
    now,
  );
  sql.exec(
    "INSERT INTO conversations (id, kind, last_sequence, created_at) VALUES (?, 'channel', 0, ?)",
    input.generalConversationId,
    now,
  );
  sql.exec(
    `INSERT INTO channels (conversation_id, slug, visibility, is_general, created_at)
     VALUES (?, 'general', 'public', 1, ?)`,
    input.generalConversationId,
    now,
  );
  sql.exec(
    "INSERT INTO channel_members (conversation_id, user_id, joined_at) VALUES (?, ?, ?)",
    input.generalConversationId,
    input.userId,
    now,
  );
  // The first Admin starts with no Unread in #general.
  ensureConversationReadPosition(sql, input.generalConversationId, input.userId, nowMs);
  insertSession(
    sql,
    {
      sessionId: input.sessionId,
      userId: input.userId,
      tokenHash: input.sessionTokenHash,
      device: input.device,
      keepsDeviceCopy: true,
    },
    nowMs,
  );
  sql.exec(
    "UPDATE setup_state SET token_hash = NULL, completed_at = ?, updated_at = ? WHERE singleton = 1",
    now,
    now,
  );

  return {
    status: "created",
    identity: {
      user: {
        id: input.userId,
        email: input.email,
        handle: input.handle,
        displayName: input.displayName,
        avatarId: null,
        createdAt: now,
      },
      membership: { role: "admin", status: "active", createdAt: now },
      workspace: { id: input.workspaceId, name: input.workspaceName, createdAt: now },
      generalChannel: {
        id: input.generalConversationId,
        slug: "general",
        visibility: "public",
        isGeneral: true,
        joined: true,
        topic: null,
        archivedAt: null,
        previousSlugs: [],
      },
    },
  };
}
