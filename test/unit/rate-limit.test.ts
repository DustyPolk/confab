import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { computeNextMaintenanceAlarmAt } from "../../src/worker/do-effects";
import { beginSignIn, completeSignIn, updateDisplayName } from "../../src/worker/domain/auth";
import type { DomainSqlStorage, DomainSqlValue } from "../../src/worker/domain/sql-storage";
import {
  RATE_LIMIT_PRUNE_BATCH_SIZE,
  adminInviteRateLimitBucket,
  adminMemberRateLimitBucket,
  attachmentUploadRateLimitBucket,
  avatarUploadRateLimitBucket,
  channelCreateRateLimitBucket,
  channelTopicRateLimitBucket,
  consumeRateLimit,
  consumeRateLimits,
  evaluateRateLimit,
  hasRateLimitBuckets,
  inviteAcceptRateLimitBucket,
  inviteInspectRateLimitBucket,
  isRateLimitBucketExpired,
  messageEditRateLimitBucket,
  memberRateLimitBucket,
  messageSendRateLimitBucket,
  passwordChangeRateLimitBucket,
  passwordResetAcceptRateLimitBucket,
  passwordResetInspectRateLimitBucket,
  pinToggleRateLimitBucket,
  profileUpdateRateLimitBucket,
  pruneExpiredRateLimitBuckets,
  reactionToggleRateLimitBucket,
  realtimeUpgradeIpRateLimitBucket,
  realtimeUpgradeRateLimitBucket,
  resetRateLimitBucketIfConfigured,
  resolveRateLimitBucketWindowSeconds,
  searchRateLimitBucket,
  setupRateLimitBucket,
  signInEmailGlobalRateLimitBucket,
  signInIpRateLimitBucket,
  signInRateLimitBucket,
  type RateLimitWindow,
} from "../../src/worker/domain/rate-limit";
import { MIGRATIONS } from "../../src/worker/migrations";

const LIMITS = { maxAttempts: 3, windowMs: 60_000 };
const WINDOW_START = Date.UTC(2026, 11, 16, 12, 0, 0);
const WINDOW_START_ISO = new Date(WINDOW_START).toISOString();

function existing(attempts: number): RateLimitWindow {
  return { windowStartedAtIso: WINDOW_START_ISO, attempts };
}

describe("evaluateRateLimit", () => {
  it("starts a new window and allows the first attempt", () => {
    const decision = evaluateRateLimit(null, WINDOW_START, LIMITS);
    expect(decision).toEqual({
      allowed: true,
      attempts: 1,
      windowStartedAtIso: WINDOW_START_ISO,
      retryAfterSeconds: 0,
    });
  });

  it("increments attempts within the active window", () => {
    const decision = evaluateRateLimit(existing(1), WINDOW_START + 10_000, LIMITS);
    expect(decision).toEqual({
      allowed: true,
      attempts: 2,
      windowStartedAtIso: WINDOW_START_ISO,
      retryAfterSeconds: 0,
    });
  });

  it("allows the attempt that reaches the limit and denies the next one", () => {
    const atLimit = evaluateRateLimit(existing(2), WINDOW_START + 10_000, LIMITS);
    expect(atLimit.allowed).toBe(true);
    expect(atLimit.attempts).toBe(3);

    const denied = evaluateRateLimit(existing(3), WINDOW_START + 10_000, LIMITS);
    expect(denied).toEqual({
      allowed: false,
      attempts: 3,
      windowStartedAtIso: WINDOW_START_ISO,
      retryAfterSeconds: 50,
    });
  });

  it("rounds Retry-After up to whole seconds", () => {
    expect(evaluateRateLimit(existing(3), WINDOW_START + 58_500, LIMITS).retryAfterSeconds).toBe(2);
    expect(evaluateRateLimit(existing(3), WINDOW_START + 59_999, LIMITS).retryAfterSeconds).toBe(1);
    expect(evaluateRateLimit(existing(3), WINDOW_START + 60_000, LIMITS)).toEqual({
      allowed: true,
      attempts: 1,
      windowStartedAtIso: new Date(WINDOW_START + 60_000).toISOString(),
      retryAfterSeconds: 0,
    });
  });

  it("starts a fresh window at the exact boundary and after it", () => {
    const atBoundary = evaluateRateLimit(null, WINDOW_START, LIMITS);
    expect(atBoundary.attempts).toBe(1);
    const afterBoundary = evaluateRateLimit(existing(3), WINDOW_START + 120_000, LIMITS);
    expect(afterBoundary.allowed).toBe(true);
    expect(afterBoundary.attempts).toBe(1);
    expect(afterBoundary.windowStartedAtIso).toBe(new Date(WINDOW_START + 120_000).toISOString());
  });

  it("keeps the window anchored when attempts are allowed", () => {
    const second = evaluateRateLimit(existing(1), WINDOW_START + 5_000, LIMITS);
    const third = evaluateRateLimit(
      { windowStartedAtIso: second.windowStartedAtIso, attempts: second.attempts },
      WINDOW_START + 20_000,
      LIMITS,
    );
    expect(third.windowStartedAtIso).toBe(WINDOW_START_ISO);
    expect(third.attempts).toBe(3);
  });

  it("rejects invalid limits instead of silently disabling throttling", () => {
    expect(() =>
      evaluateRateLimit(null, WINDOW_START, { maxAttempts: 0, windowMs: 60_000 }),
    ).toThrow(RangeError);
    expect(() => evaluateRateLimit(null, WINDOW_START, { maxAttempts: 3, windowMs: 0 })).toThrow(
      RangeError,
    );
    expect(() =>
      evaluateRateLimit(null, WINDOW_START, { maxAttempts: 3, windowMs: Number.NaN }),
    ).toThrow(RangeError);
  });
});

describe("partitioned rate-limit bucket keys and expiry math", () => {
  it("builds distinct composite keys for IP, (IP, email), email, and Member-scoped buckets", () => {
    expect(setupRateLimitBucket("203.0.113.10")).toBe("setup:203.0.113.10");
    expect(signInIpRateLimitBucket("203.0.113.10")).toBe("sign_in_ip:203.0.113.10");
    expect(signInRateLimitBucket("203.0.113.10", "admin@example.test")).toBe(
      "sign_in_ip_email:203.0.113.10|admin@example.test",
    );
    expect(signInRateLimitBucket("2001:0db8:0000:0000::/64", "admin@example.test")).toBe(
      "sign_in_ip_email:2001:0db8:0000:0000::/64|admin@example.test",
    );
    expect(signInEmailGlobalRateLimitBucket("admin@example.test")).toBe(
      "sign_in_email_global:admin@example.test",
    );
    expect(inviteInspectRateLimitBucket("2001:0db8:0000:0000::/64")).toBe(
      "invite_inspect:2001:0db8:0000:0000::/64",
    );
    expect(inviteAcceptRateLimitBucket("direct")).toBe("invite_accept:direct");
    expect(passwordResetInspectRateLimitBucket("203.0.113.10")).toBe(
      "password_reset_inspect:203.0.113.10",
    );
    expect(passwordResetAcceptRateLimitBucket("203.0.113.10")).toBe(
      "password_reset_accept:203.0.113.10",
    );
    expect(channelCreateRateLimitBucket("usr_123")).toBe("channel_create:usr_123");
    expect(attachmentUploadRateLimitBucket("usr_123")).toBe("attachment_upload:usr_123");
    expect(avatarUploadRateLimitBucket("usr_123")).toBe("avatar_upload:usr_123");
    expect(messageSendRateLimitBucket("usr_123")).toBe("message_send:usr_123");
    expect(messageEditRateLimitBucket("usr_123")).toBe("message_edit:usr_123");
    expect(reactionToggleRateLimitBucket("usr_123")).toBe("reaction_toggle:usr_123");
    expect(profileUpdateRateLimitBucket("usr_123")).toBe("profile_update:usr_123");
    expect(memberRateLimitBucket("sessionEnd", "usr_123")).toBe("session_end:usr_123");
    expect(realtimeUpgradeRateLimitBucket("usr_123")).toBe("realtime_upgrade:usr_123");
    expect(realtimeUpgradeIpRateLimitBucket("203.0.113.10")).toBe(
      "realtime_upgrade_ip:203.0.113.10",
    );
    expect(searchRateLimitBucket("usr_123")).toBe("search:usr_123");
    expect(channelTopicRateLimitBucket("usr_123")).toBe("channel_topic:usr_123");
    expect(pinToggleRateLimitBucket("usr_123")).toBe("pin_toggle:usr_123");
  });

  it("resolves per-bucket expiry windows from configuration and falls back safely for legacy/unknown keys", () => {
    const env = {
      SETUP_RATE_LIMIT_WINDOW_SECONDS: "120",
      SIGN_IN_RATE_LIMIT_WINDOW_SECONDS: "60",
      SIGN_IN_IP_RATE_LIMIT_WINDOW_SECONDS: "300",
      SIGN_IN_EMAIL_GLOBAL_RATE_LIMIT_WINDOW_SECONDS: "450",
      CHANNEL_CREATE_RATE_LIMIT_WINDOW_SECONDS: "180",
      ATTACHMENT_UPLOAD_RATE_LIMIT_WINDOW_SECONDS: "240",
      AVATAR_UPLOAD_RATE_LIMIT_WINDOW_SECONDS: "360",
      MESSAGE_SEND_RATE_LIMIT_WINDOW_SECONDS: "45",
      MESSAGE_EDIT_RATE_LIMIT_WINDOW_SECONDS: "50",
      REACTION_TOGGLE_RATE_LIMIT_WINDOW_SECONDS: "55",
      PROFILE_UPDATE_RATE_LIMIT_WINDOW_SECONDS: "400",
      REALTIME_UPGRADE_RATE_LIMIT_WINDOW_SECONDS: "70",
      REALTIME_UPGRADE_IP_RATE_LIMIT_WINDOW_SECONDS: "75",
      SEARCH_RATE_LIMIT_WINDOW_SECONDS: "80",
      CHANNEL_TOPIC_RATE_LIMIT_WINDOW_SECONDS: "320",
      PIN_TOGGLE_RATE_LIMIT_WINDOW_SECONDS: "85",
      PASSWORD_RESET_REQUEST_IP_RATE_LIMIT_WINDOW_SECONDS: "95",
      PASSWORD_RESET_REQUEST_EMAIL_RATE_LIMIT_WINDOW_SECONDS: "96",
      PASSWORD_RESET_REQUEST_GLOBAL_RATE_LIMIT_WINDOW_SECONDS: "97",
      BACKUP_STATUS_RATE_LIMIT_WINDOW_SECONDS: "98",
      TWO_FACTOR_CODE_RATE_LIMIT_WINDOW_SECONDS: "99",
    };

    expect(resolveRateLimitBucketWindowSeconds("setup:203.0.113.1", env)).toBe(120);
    expect(resolveRateLimitBucketWindowSeconds("sign_in_ip_email:203.0.113.1|a@b.test", env)).toBe(
      60,
    );
    expect(resolveRateLimitBucketWindowSeconds("sign_in_ip:203.0.113.1", env)).toBe(300);
    expect(resolveRateLimitBucketWindowSeconds("sign_in_email_global:a@b.test", env)).toBe(450);
    expect(resolveRateLimitBucketWindowSeconds("channel_create:usr_1", env)).toBe(180);
    expect(resolveRateLimitBucketWindowSeconds("attachment_upload:usr_1", env)).toBe(240);
    expect(resolveRateLimitBucketWindowSeconds("avatar_upload:usr_1", env)).toBe(360);
    expect(resolveRateLimitBucketWindowSeconds("message_send:usr_1", env)).toBe(45);
    expect(resolveRateLimitBucketWindowSeconds("message_edit:usr_1", env)).toBe(50);
    expect(resolveRateLimitBucketWindowSeconds("reaction_toggle:usr_1", env)).toBe(55);
    expect(resolveRateLimitBucketWindowSeconds("profile_update:usr_1", env)).toBe(400);
    expect(resolveRateLimitBucketWindowSeconds("realtime_upgrade:usr_1", env)).toBe(70);
    expect(resolveRateLimitBucketWindowSeconds("realtime_upgrade_ip:203.0.113.1", env)).toBe(75);
    expect(resolveRateLimitBucketWindowSeconds("search:usr_1", env)).toBe(80);
    expect(resolveRateLimitBucketWindowSeconds("channel_topic:usr_1", env)).toBe(320);
    expect(resolveRateLimitBucketWindowSeconds("pin_toggle:usr_1", env)).toBe(85);
    expect(resolveRateLimitBucketWindowSeconds("backup_status:all", env)).toBe(98);
    expect(resolveRateLimitBucketWindowSeconds("two_factor_code:usr_1", env)).toBe(99);
    expect(resolveRateLimitBucketWindowSeconds("password_reset_request_ip:203.0.113.1", env)).toBe(95);
    expect(resolveRateLimitBucketWindowSeconds("password_reset_request_email:0f3a", env)).toBe(96);
    expect(resolveRateLimitBucketWindowSeconds("password_reset_request_global:all", env)).toBe(97);
    // Legacy pre-migration bucket names map to their matching policy or max window.
    expect(resolveRateLimitBucketWindowSeconds("sign_in_email:a@b.test", env)).toBe(60);
    expect(resolveRateLimitBucketWindowSeconds("setup", env)).toBe(120);
    expect(resolveRateLimitBucketWindowSeconds("sign_in", env)).toBe(60);
    // Unknown buckets stay bounded by the maximum policy window so active unknown rows aren't dropped early.
    expect(resolveRateLimitBucketWindowSeconds("unknown_bucket:x", env)).toBe(900);
  });

  it("marks a bucket expired at and after its window boundary, or when its timestamp is invalid", () => {
    expect(isRateLimitBucketExpired(WINDOW_START_ISO, 60, WINDOW_START + 59_999)).toBe(false);
    expect(isRateLimitBucketExpired(WINDOW_START_ISO, 60, WINDOW_START + 60_000)).toBe(true);
    expect(isRateLimitBucketExpired(WINDOW_START_ISO, 60, WINDOW_START + 120_000)).toBe(true);
    expect(isRateLimitBucketExpired("not-a-date", 60, WINDOW_START)).toBe(true);
  });
});

function createRateLimitDb(): {
  db: DatabaseSync;
  sql: DomainSqlStorage;
} {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const migration of MIGRATIONS) {
    for (const statement of migration.statements) {
      db.exec(statement);
    }
  }
  const sql: DomainSqlStorage = {
    exec<T extends Record<string, DomainSqlValue>>(query: string, ...bindings: unknown[]) {
      const statement = db.prepare(query);
      const params = bindings as SQLInputValue[];
      if (/^\s*SELECT\b/i.test(query)) {
        const rows = statement.all(...params) as T[];
        return {
          toArray: () => rows,
          one: () => {
            if (rows.length !== 1) {
              throw new Error(`Expected 1 row, got ${rows.length}`);
            }
            return rows[0]!;
          },
        };
      }
      statement.run(...params);
      return {
        toArray: () => [] as T[],
        one: () => {
          throw new Error("No rows returned");
        },
      };
    },
  };
  return { db, sql };
}

describe("SQLite rate-limit persistence, policy reset semantics, and bounded indexed pruning", () => {
  it("persists expires_at on every write and enforces atomic multi-bucket consumption", () => {
    const { db, sql } = createRateLimitDb();
    try {
      const first = consumeRateLimits(
        sql,
        [
          { bucket: signInIpRateLimitBucket("203.0.113.1"), maxAttempts: 5, windowSeconds: 60 },
          {
            bucket: signInRateLimitBucket("203.0.113.1", "a@example.test"),
            maxAttempts: 1,
            windowSeconds: 120,
          },
        ],
        WINDOW_START,
      );
      expect(first).toEqual({ allowed: true, retryAfterSeconds: 0 });

      const rows = db
        .prepare("SELECT bucket, attempts, expires_at FROM rate_limit_buckets ORDER BY bucket ASC")
        .all() as Array<{ bucket: string; attempts: number; expires_at: string | null }>;
      expect(rows).toEqual([
        {
          bucket: "sign_in_ip:203.0.113.1",
          attempts: 1,
          expires_at: new Date(WINDOW_START + 60_000).toISOString(),
        },
        {
          bucket: "sign_in_ip_email:203.0.113.1|a@example.test",
          attempts: 1,
          expires_at: new Date(WINDOW_START + 120_000).toISOString(),
        },
      ]);

      // Second attempt is denied by the targeted pair bucket and leaves IP bucket at 1.
      const denied = consumeRateLimits(
        sql,
        [
          { bucket: signInIpRateLimitBucket("203.0.113.1"), maxAttempts: 5, windowSeconds: 60 },
          {
            bucket: signInRateLimitBucket("203.0.113.1", "a@example.test"),
            maxAttempts: 1,
            windowSeconds: 120,
          },
        ],
        WINDOW_START + 10_000,
      );
      expect(denied).toEqual({ allowed: false, retryAfterSeconds: 110 });

      const ipRow = db
        .prepare("SELECT attempts FROM rate_limit_buckets WHERE bucket = ?")
        .get("sign_in_ip:203.0.113.1") as { attempts: number };
      expect(ipRow.attempts).toBe(1);
    } finally {
      db.close();
    }
  });

  it("resets buckets on success only for policies configured with resetOnSuccess: true", () => {
    const { sql } = createRateLimitDb();
    const signInBucket = signInRateLimitBucket("203.0.113.1", "alice@example.test");
    const passwordBucket = passwordChangeRateLimitBucket("usr_1");
    const adminInviteBucket = adminInviteRateLimitBucket("usr_1");
    const adminMemberBucket = adminMemberRateLimitBucket("usr_1");
    const globalSignInBucket = signInEmailGlobalRateLimitBucket("alice@example.test");

    for (const bucket of [
      signInBucket,
      passwordBucket,
      adminInviteBucket,
      adminMemberBucket,
      globalSignInBucket,
    ]) {
      consumeRateLimit(sql, { bucket, maxAttempts: 1, windowSeconds: 60 }, WINDOW_START);
    }

    // Credential-verification policies reset on success.
    expect(resetRateLimitBucketIfConfigured(sql, "signIn", signInBucket)).toBe(true);
    expect(resetRateLimitBucketIfConfigured(sql, "passwordChange", passwordBucket)).toBe(true);
    expect(
      consumeRateLimit(sql, { bucket: signInBucket, maxAttempts: 1, windowSeconds: 60 }, WINDOW_START + 1_000)
        .allowed,
    ).toBe(true);
    expect(
      consumeRateLimit(sql, { bucket: passwordBucket, maxAttempts: 1, windowSeconds: 60 }, WINDOW_START + 1_000)
        .allowed,
    ).toBe(true);

    // Non-resetting Admin & global policies remain intact and continue enforcing the cap.
    expect(resetRateLimitBucketIfConfigured(sql, "adminInvite", adminInviteBucket)).toBe(false);
    expect(resetRateLimitBucketIfConfigured(sql, "adminMember", adminMemberBucket)).toBe(false);
    expect(resetRateLimitBucketIfConfigured(sql, "signInEmailGlobal", globalSignInBucket)).toBe(
      false,
    );
    expect(
      consumeRateLimit(
        sql,
        { bucket: adminInviteBucket, maxAttempts: 1, windowSeconds: 60 },
        WINDOW_START + 1_000,
      ).allowed,
    ).toBe(false);
    expect(
      consumeRateLimit(
        sql,
        { bucket: adminMemberBucket, maxAttempts: 1, windowSeconds: 60 },
        WINDOW_START + 1_000,
      ).allowed,
    ).toBe(false);
    expect(
      consumeRateLimit(
        sql,
        { bucket: globalSignInBucket, maxAttempts: 1, windowSeconds: 60 },
        WINDOW_START + 1_000,
      ).allowed,
    ).toBe(false);
  });

  it("prunes expired buckets in indexed bounded batches (LIMIT 500) and keeps the alarm armed while more remain", () => {
    const { db, sql } = createRateLimitDb();
    try {
      expect(RATE_LIMIT_PRUNE_BATCH_SIZE).toBe(500);

      // Verify the indexed expiry query uses rate_limit_buckets_expires_at_idx.
      const plan = db
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT bucket
             FROM rate_limit_buckets
            WHERE expires_at IS NOT NULL AND expires_at <= ?
            ORDER BY expires_at ASC
            LIMIT ?`,
        )
        .all(new Date(WINDOW_START + 120_000).toISOString(), RATE_LIMIT_PRUNE_BATCH_SIZE) as Array<{
        detail: string;
      }>;
      expect(plan.map((row) => row.detail).join(" ")).toContain(
        "rate_limit_buckets_expires_at_idx",
      );

      // Insert 620 expired buckets and 3 active buckets.
      const insert = db.prepare(
        `INSERT INTO rate_limit_buckets (bucket, window_started_at, attempts, updated_at, expires_at)
         VALUES (?, ?, ?, ?, ?)`,
      );
      const expiredIso = new Date(WINDOW_START + 60_000).toISOString();
      const activeIso = new Date(WINDOW_START + 600_000).toISOString();
      for (let i = 0; i < 620; i += 1) {
        insert.run(`setup:expired_${i}`, WINDOW_START_ISO, 1, WINDOW_START_ISO, expiredIso);
      }
      for (let i = 0; i < 3; i += 1) {
        insert.run(`setup:active_${i}`, WINDOW_START_ISO, 1, WINDOW_START_ISO, activeIso);
      }

      const sweepTime = WINDOW_START + 120_000;
      // First sweep is bounded to 500 rows; 120 expired + 3 active remain, so alarm stays scheduled.
      expect(pruneExpiredRateLimitBuckets(sql, {}, sweepTime)).toBe(500);
      expect(hasRateLimitBuckets(sql)).toBe(true);
      expect(
        computeNextMaintenanceAlarmAt({
          nowMs: sweepTime,
          sweepSeconds: 60,
          hasCadenceWork: hasRateLimitBuckets(sql),
          nextSessionExpiryMs: null,
        }),
      ).toBe(sweepTime + 60_000);

      // Second sweep prunes the remaining 120 expired rows and leaves the 3 active rows untouched.
      expect(pruneExpiredRateLimitBuckets(sql, {}, sweepTime)).toBe(120);
      const remaining = (
        db.prepare("SELECT bucket FROM rate_limit_buckets ORDER BY bucket ASC").all() as Array<{
          bucket: string;
        }>
      ).map((row) => row.bucket);
      expect(remaining).toEqual(["setup:active_0", "setup:active_1", "setup:active_2"]);

      // Once active rows also expire, the final sweep clears the table and alarm stops.
      expect(pruneExpiredRateLimitBuckets(sql, {}, WINDOW_START + 600_000)).toBe(3);
      expect(hasRateLimitBuckets(sql)).toBe(false);
      expect(
        computeNextMaintenanceAlarmAt({
          nowMs: WINDOW_START + 600_000,
          sweepSeconds: 60,
          hasCadenceWork: hasRateLimitBuckets(sql),
          nextSessionExpiryMs: null,
        }),
      ).toBeNull();
    } finally {
      db.close();
    }
  });

  it("safely prunes expired legacy rows with expires_at IS NULL and backfills active legacy rows without starvation", () => {
    const { db, sql } = createRateLimitDb();
    try {
      const insertLegacy = db.prepare(
        `INSERT INTO rate_limit_buckets (bucket, window_started_at, attempts, updated_at, expires_at)
         VALUES (?, ?, ?, ?, NULL)`,
      );
      // 3 active legacy rows (window 600s) + 2 expired legacy rows (window 60s) + 1 invalid timestamp row.
      insertLegacy.run("setup:legacy_active_1", WINDOW_START_ISO, 1, WINDOW_START_ISO);
      insertLegacy.run("setup:legacy_active_2", WINDOW_START_ISO, 1, WINDOW_START_ISO);
      insertLegacy.run("setup:legacy_active_3", WINDOW_START_ISO, 1, WINDOW_START_ISO);
      insertLegacy.run("sign_in_email:expired_1@example.test", WINDOW_START_ISO, 2, WINDOW_START_ISO);
      insertLegacy.run("sign_in_email:expired_2@example.test", WINDOW_START_ISO, 2, WINDOW_START_ISO);
      insertLegacy.run("sign_in_email:corrupt@example.test", "not-a-timestamp", 1, WINDOW_START_ISO);

      const env = {
        SETUP_RATE_LIMIT_WINDOW_SECONDS: "600",
        SIGN_IN_RATE_LIMIT_WINDOW_SECONDS: "60",
      };
      const sweepTime = WINDOW_START + 120_000;

      // With batchSize=3, first sweep visits 3 legacy rows (backfilling active ones so they leave the NULL set).
      const firstPruned = pruneExpiredRateLimitBuckets(sql, env, sweepTime, 3);
      // Second sweep processes the remaining 3 legacy rows (deleting expired ones).
      const secondPruned = pruneExpiredRateLimitBuckets(sql, env, sweepTime, 3);
      expect(firstPruned + secondPruned).toBe(3);

      // Every remaining row is active AND now has a non-null indexed expires_at.
      const remaining = db
        .prepare("SELECT bucket, expires_at FROM rate_limit_buckets ORDER BY bucket ASC")
        .all() as Array<{ bucket: string; expires_at: string | null }>;
      const expectedActiveExpiry = new Date(WINDOW_START + 600_000).toISOString();
      expect(remaining).toEqual([
        { bucket: "setup:legacy_active_1", expires_at: expectedActiveExpiry },
        { bucket: "setup:legacy_active_2", expires_at: expectedActiveExpiry },
        { bucket: "setup:legacy_active_3", expires_at: expectedActiveExpiry },
      ]);
    } finally {
      db.close();
    }
  });
});

describe("sign-in three-bucket throttling isolation and global circuit breaker", () => {
  function seedWorkspaceWithUser(db: DatabaseSync): void {
    db.exec(`
      INSERT INTO workspace (singleton, id, name, created_at, updated_at)
      VALUES (1, 'wsp_1', 'Test Workspace', '${WINDOW_START_ISO}', '${WINDOW_START_ISO}');
      INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at)
      VALUES ('usr_alice', 'alice@example.test', 'alice', 'Alice', 'hash_alice', '${WINDOW_START_ISO}', '${WINDOW_START_ISO}');
      INSERT INTO memberships (user_id, workspace_id, role, status, created_at, updated_at)
      VALUES ('usr_alice', 'wsp_1', 'admin', 'active', '${WINDOW_START_ISO}', '${WINDOW_START_ISO}');
      INSERT INTO conversations (id, kind, last_sequence, created_at)
      VALUES ('cnv_general', 'channel', 0, '${WINDOW_START_ISO}');
      INSERT INTO channels (conversation_id, slug, visibility, is_general, created_at)
      VALUES ('cnv_general', 'general', 'public', 1, '${WINDOW_START_ISO}');
      INSERT INTO channel_members (conversation_id, user_id, joined_at)
      VALUES ('cnv_general', 'usr_alice', '${WINDOW_START_ISO}');
    `);
  }

  it("isolates per-(clientIp, email) failures across IPs while enforcing the global per-email circuit breaker", () => {
    const { db, sql } = createRateLimitDb();
    try {
      seedWorkspaceWithUser(db);

      const limits = {
        maxAttempts: 2,
        windowSeconds: 60,
        ipMaxAttempts: 10,
        ipWindowSeconds: 60,
        emailGlobalMaxAttempts: 4,
        emailGlobalWindowSeconds: 60,
      };

      // Attacker on IP A exhausts the 2-attempt (IP A, alice) bucket.
      expect(
        beginSignIn(sql, { email: "alice@example.test", clientIp: "203.0.113.10", ...limits }, WINDOW_START)
          .allowed,
      ).toBe(true);
      expect(
        beginSignIn(
          sql,
          { email: "alice@example.test", clientIp: "203.0.113.10", ...limits },
          WINDOW_START + 1_000,
        ).allowed,
      ).toBe(true);
      expect(
        beginSignIn(
          sql,
          { email: "alice@example.test", clientIp: "203.0.113.10", ...limits },
          WINDOW_START + 2_000,
        ).allowed,
      ).toBe(false);

      // Legitimate Alice on IP B is NOT locked out and can sign in.
      const ipBAttempt = beginSignIn(
        sql,
        { email: "alice@example.test", clientIp: "203.0.113.20", ...limits },
        WINDOW_START + 3_000,
      );
      expect(ipBAttempt.allowed).toBe(true);

      const completed = completeSignIn(
        sql,
        {
          userId: "usr_alice",
          expectedPasswordHash: "hash_alice",
          clientIp: "203.0.113.20",
          sessionId: "ses_1",
          sessionTokenHash: "tok_hash_1",
          previousSessionTokenHash: null,
          device: { browser: null, system: null },
          keepsDeviceCopy: true,
          secondStep: null,
        },
        { maxAttempts: 10, windowSeconds: 3600 },
        WINDOW_START + 4_000,
      );
      expect(completed.status).toBe("created");

      // Completing sign-in on IP B did NOT clear IP A's targeted bucket.
      expect(
        beginSignIn(
          sql,
          { email: "alice@example.test", clientIp: "203.0.113.10", ...limits },
          WINDOW_START + 5_000,
        ).allowed,
      ).toBe(false);

      // Global counter now has 3 allowed attempts (2 from IP A + 1 from IP B).
      // One more distributed attempt from IP C succeeds (4th), then IP D hits the global cap.
      expect(
        beginSignIn(
          sql,
          { email: "alice@example.test", clientIp: "203.0.113.30", ...limits },
          WINDOW_START + 6_000,
        ).allowed,
      ).toBe(true);
      const globalBlocked = beginSignIn(
        sql,
        { email: "alice@example.test", clientIp: "203.0.113.40", ...limits },
        WINDOW_START + 7_000,
      );
      expect(globalBlocked.allowed).toBe(false);
      expect(globalBlocked.retryAfterSeconds).toBe(53);
    } finally {
      db.close();
    }
  });
});

describe("Display name update per-Member profileUpdate rate limit", () => {
  it("throttles Display name updates per Member without blocking other Members or resetting on success", () => {
    const { db, sql } = createRateLimitDb();
    try {
      db.exec(`
        INSERT INTO workspace (singleton, id, name, created_at, updated_at)
        VALUES (1, 'wsp_1', 'Profile Unit Workspace', '${WINDOW_START_ISO}', '${WINDOW_START_ISO}');
        INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at) VALUES
          ('usr_alice', 'alice@example.test', 'alice', 'Alice', 'hash_alice', '${WINDOW_START_ISO}', '${WINDOW_START_ISO}'),
          ('usr_bob', 'bob@example.test', 'bob', 'Bob', 'hash_bob', '${WINDOW_START_ISO}', '${WINDOW_START_ISO}'),
          ('usr_off', 'off@example.test', 'off', 'Off', 'hash_off', '${WINDOW_START_ISO}', '${WINDOW_START_ISO}');
        INSERT INTO memberships (user_id, workspace_id, role, status, created_at, updated_at) VALUES
          ('usr_alice', 'wsp_1', 'admin', 'active', '${WINDOW_START_ISO}', '${WINDOW_START_ISO}'),
          ('usr_bob', 'wsp_1', 'member', 'active', '${WINDOW_START_ISO}', '${WINDOW_START_ISO}'),
          ('usr_off', 'wsp_1', 'member', 'deactivated', '${WINDOW_START_ISO}', '${WINDOW_START_ISO}');
        INSERT INTO conversations (id, kind, last_sequence, created_at)
        VALUES ('cnv_general', 'channel', 0, '${WINDOW_START_ISO}');
        INSERT INTO channels (conversation_id, slug, visibility, is_general, created_at)
        VALUES ('cnv_general', 'general', 'public', 1, '${WINDOW_START_ISO}');
        INSERT INTO channel_members (conversation_id, user_id, joined_at) VALUES
          ('cnv_general', 'usr_alice', '${WINDOW_START_ISO}'),
          ('cnv_general', 'usr_bob', '${WINDOW_START_ISO}'),
          ('cnv_general', 'usr_off', '${WINDOW_START_ISO}');
      `);

      const tightLimit = { maxAttempts: 2, windowSeconds: 60 } as const;

      // Deactivated User returns inactive without writing a rate-limit bucket.
      expect(
        updateDisplayName(sql, { userId: "usr_off", displayName: "Should Not Update" }, tightLimit, WINDOW_START),
      ).toEqual({ status: "inactive" });
      expect(db.prepare("SELECT COUNT(*) AS count FROM rate_limit_buckets").get()).toEqual({
        count: 0,
      });

      // Alice's first two updates succeed.
      const first = updateDisplayName(
        sql,
        { userId: "usr_alice", displayName: "Alice One" },
        tightLimit,
        WINDOW_START,
      );
      expect(first.status).toBe("updated");
      const second = updateDisplayName(
        sql,
        { userId: "usr_alice", displayName: "Alice Two" },
        tightLimit,
        WINDOW_START + 5_000,
      );
      expect(second.status).toBe("updated");

      // Third update in the same window is throttled with Retry-After.
      expect(
        updateDisplayName(
          sql,
          { userId: "usr_alice", displayName: "Alice Three" },
          tightLimit,
          WINDOW_START + 20_000,
        ),
      ).toEqual({ status: "rate_limited", retryAfterSeconds: 40 });

      // Bob's independent bucket is unaffected.
      const bobUpdate = updateDisplayName(
        sql,
        { userId: "usr_bob", displayName: "Bob One" },
        tightLimit,
        WINDOW_START + 20_000,
      );
      expect(bobUpdate.status).toBe("updated");

      // After window expiry, Alice can update again.
      const recovered = updateDisplayName(
        sql,
        { userId: "usr_alice", displayName: "Alice Recovered" },
        tightLimit,
        WINDOW_START + 60_000,
      );
      expect(recovered.status).toBe("updated");
    } finally {
      db.close();
    }
  });
});
