import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { describe, expect, it } from "vitest";

import {
  checkPasswordResetRequest,
  completePasswordResetAccept,
  createPasswordReset,
  requestPasswordReset,
  throttlePasswordResetRequest,
  type RequestPasswordResetInput,
} from "../../src/worker/domain/password-resets";
import type { DomainSqlStorage } from "../../src/worker/domain/sql-storage";
import { MIGRATIONS } from "../../src/worker/migrations";

const NOW = Date.parse("2026-12-19T12:00:00.000Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function createDatabase(): { db: DatabaseSync; sql: DomainSqlStorage } {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const migration of MIGRATIONS) {
    for (const statement of migration.statements) {
      db.exec(statement);
    }
  }
  const sql = {
    exec(query: string, ...bindings: unknown[]) {
      const statement = db.prepare(query);
      const params = bindings as SQLInputValue[];
      if (/^\s*SELECT\b/i.test(query)) {
        const rows = statement.all(...params);
        return { toArray: () => rows };
      }
      statement.run(...params);
      return { toArray: () => [] };
    },
  } as unknown as DomainSqlStorage;
  const at = new Date(NOW).toISOString();
  db.prepare("INSERT INTO workspace (singleton, id, name, created_at, updated_at) VALUES (1, 'wsp_1', 'Acme Chat', ?, ?)").run(at, at);
  return { db, sql };
}

function addUser(
  db: DatabaseSync,
  id: string,
  email: string,
  options: { role?: "admin" | "member"; status?: "active" | "deactivated"; name?: string } = {},
): void {
  const at = new Date(NOW).toISOString();
  db.prepare(
    "INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, 'old-hash', ?, ?)",
  ).run(id, email, id.replace("usr_", "h"), options.name ?? `Name ${id}`, at, at);
  db.prepare("INSERT INTO memberships (user_id, workspace_id, role, status, created_at, updated_at) VALUES (?, 'wsp_1', ?, ?, ?, ?)").run(
    id,
    options.role ?? "member",
    options.status ?? "active",
    at,
    at,
  );
}

let counter = 0;
function input(email: string, overrides: Partial<RequestPasswordResetInput> = {}): RequestPasswordResetInput {
  counter += 1;
  return {
    email,
    emailHash: `hash-of-${email}`,
    resetId: `pwr_${String(counter)}`,
    tokenHash: `token-hash-${String(counter)}`,
    emailMaxAttempts: 3,
    emailWindowSeconds: 3600,
    globalMaxAttempts: 30,
    globalWindowSeconds: 3600,
    ...overrides,
  };
}

interface ResetRow {
  id: string;
  user_id: string;
  created_by: string;
  created_at: string;
  expires_at: string;
  used_at: string | null;
  revoked_at: string | null;
  revoked_by: string | null;
}

const resets = (db: DatabaseSync): ResetRow[] =>
  db.prepare("SELECT * FROM password_resets ORDER BY rowid").all() as unknown as ResetRow[];
const bucketCount = (db: DatabaseSync): number =>
  (db.prepare("SELECT count(*) AS n FROM rate_limit_buckets").get() as { n: number }).n;

describe("requestPasswordReset", () => {
  it("stores a one-hour link that records the Member as its own creator", () => {
    const { db, sql } = createDatabase();
    addUser(db, "usr_ada", "ada@example.com", { name: "Ada Lovelace" });

    const result = requestPasswordReset(sql, input("ada@example.com"), NOW);

    expect(result).toEqual({
      status: "created",
      workspaceName: "Acme Chat",
      memberName: "Ada Lovelace",
      expiresAt: new Date(NOW + HOUR).toISOString(),
    });
    const [row] = resets(db);
    expect(resets(db)).toHaveLength(1);
    expect(row).toMatchObject({
      user_id: "usr_ada",
      created_by: "usr_ada",
      created_at: new Date(NOW).toISOString(),
      expires_at: new Date(NOW + HOUR).toISOString(),
      used_at: null,
      revoked_at: null,
    });
  });

  it("writes nothing at all for an unknown address, so probing cannot grow the limiter or spend the budget", () => {
    const { db, sql } = createDatabase();
    addUser(db, "usr_ada", "ada@example.com");

    for (let attempt = 0; attempt < 50; attempt += 1) {
      expect(requestPasswordReset(sql, input(`nobody${String(attempt)}@example.com`), NOW)).toEqual({ status: "no_active_member" });
    }

    expect(resets(db)).toHaveLength(0);
    expect(bucketCount(db)).toBe(0);
    expect(requestPasswordReset(sql, input("ada@example.com", { globalMaxAttempts: 1 }), NOW).status).toBe("created");
  });

  it("gives a deactivated Member nothing", () => {
    const { db, sql } = createDatabase();
    addUser(db, "usr_gone", "gone@example.com", { status: "deactivated" });

    expect(requestPasswordReset(sql, input("gone@example.com"), NOW)).toEqual({ status: "no_active_member" });
    expect(resets(db)).toHaveLength(0);
    expect(bucketCount(db)).toBe(0);
  });

  it("stops at the per-address cap, leaves earlier links valid, and starts again when the window ends", () => {
    const { db, sql } = createDatabase();
    addUser(db, "usr_ada", "ada@example.com");

    const statuses = [0, 1, 2, 3, 4].map((minute) =>
      requestPasswordReset(sql, input("ada@example.com"), NOW + minute * MINUTE).status,
    );
    expect(statuses).toEqual(["created", "created", "created", "rate_limited", "rate_limited"]);
    expect(resets(db)).toHaveLength(3);
    expect(resets(db).every((row) => row.revoked_at === null)).toBe(true);

    expect(requestPasswordReset(sql, input("ada@example.com"), NOW + HOUR + MINUTE).status).toBe("created");
    expect(resets(db)).toHaveLength(4);
  });

  it("does not let requesting again invalidate a link the Member already has", () => {
    const { db, sql } = createDatabase();
    addUser(db, "usr_ada", "ada@example.com");

    requestPasswordReset(sql, input("ada@example.com"), NOW);
    const first = resets(db)[0];
    requestPasswordReset(sql, input("ada@example.com"), NOW + MINUTE);
    requestPasswordReset(sql, input("ada@example.com"), NOW + 2 * MINUTE);
    requestPasswordReset(sql, input("ada@example.com"), NOW + 3 * MINUTE);

    expect(resets(db)[0]).toEqual(first);
    expect(resets(db).filter((row) => row.revoked_at !== null)).toEqual([]);
  });

  it("never revokes an Admin-issued link, and an Admin's new link revokes the self-service ones as before", () => {
    const { db, sql } = createDatabase();
    addUser(db, "usr_admin", "admin@example.com", { role: "admin" });
    addUser(db, "usr_ada", "ada@example.com");
    const issued = createPasswordReset(
      sql,
      { actingUserId: "usr_admin", targetUserId: "usr_ada", resetId: "pwr_admin", tokenHash: "admin-token", maxAttempts: 10, windowSeconds: 900 },
      NOW,
    );
    expect(issued.status).toBe("created");

    requestPasswordReset(sql, input("ada@example.com"), NOW + MINUTE);
    expect(resets(db).map((row) => [row.id, row.revoked_at])).toEqual([
      ["pwr_admin", null],
      [expect.any(String), null],
    ]);
    expect(resets(db)[0]?.created_by).toBe("usr_admin");

    createPasswordReset(
      sql,
      { actingUserId: "usr_admin", targetUserId: "usr_ada", resetId: "pwr_admin2", tokenHash: "admin-token-2", maxAttempts: 10, windowSeconds: 900 },
      NOW + 2 * MINUTE,
    );
    expect(resets(db).map((row) => row.revoked_at !== null)).toEqual([true, true, false]);
  });

  it("stops everyone at the Workspace cap without moving the per-address counter", () => {
    const { db, sql } = createDatabase();
    addUser(db, "usr_ada", "ada@example.com");
    addUser(db, "usr_bob", "bob@example.com");
    const tight = { globalMaxAttempts: 2 };

    expect(requestPasswordReset(sql, input("ada@example.com", tight), NOW).status).toBe("created");
    expect(requestPasswordReset(sql, input("bob@example.com", tight), NOW).status).toBe("created");
    expect(requestPasswordReset(sql, input("ada@example.com", tight), NOW).status).toBe("rate_limited");
    expect(resets(db)).toHaveLength(2);

    const ada = db.prepare("SELECT attempts FROM rate_limit_buckets WHERE bucket = ?").get("password_reset_request_email:hash-of-ada@example.com") as { attempts: number };
    expect(ada.attempts).toBe(1);
  });

  it("does not spend the Workspace budget on a request the per-address cap already refuses", () => {
    const { db, sql } = createDatabase();
    addUser(db, "usr_ada", "ada@example.com");
    const options = { emailMaxAttempts: 1, globalMaxAttempts: 5 };
    requestPasswordReset(sql, input("ada@example.com", options), NOW);
    for (let attempt = 0; attempt < 10; attempt += 1) {
      expect(requestPasswordReset(sql, input("ada@example.com", options), NOW).status).toBe("rate_limited");
    }
    const global = db.prepare("SELECT attempts FROM rate_limit_buckets WHERE bucket = ?").get("password_reset_request_global:all") as { attempts: number };
    expect(global.attempts).toBe(1);
  });

  it("keeps no address in the limiter table, only the hash it was given", () => {
    const { db, sql } = createDatabase();
    addUser(db, "usr_ada", "ada@example.com");
    requestPasswordReset(sql, input("ada@example.com", { emailHash: "9f86d081884c7d65" }), NOW);
    const buckets = (db.prepare("SELECT bucket FROM rate_limit_buckets").all() as { bucket: string }[]).map((row) => row.bucket);
    expect(buckets.sort()).toEqual(["password_reset_request_email:9f86d081884c7d65", "password_reset_request_global:all"]);
    expect(buckets.join(" ")).not.toContain("ada");
  });
});

describe("checkPasswordResetRequest", () => {
  it("says will_send exactly when requestPasswordReset would create a link, and writes nothing", () => {
    const { db, sql } = createDatabase();
    addUser(db, "usr_ada", "ada@example.com");
    addUser(db, "usr_gone", "gone@example.com", { status: "deactivated" });

    expect(checkPasswordResetRequest(sql, input("nobody@example.com"), NOW)).toEqual({ status: "no_active_member" });
    expect(checkPasswordResetRequest(sql, input("gone@example.com"), NOW)).toEqual({ status: "no_active_member" });
    for (let minute = 0; minute < 5; minute += 1) {
      const at = NOW + minute * MINUTE;
      const check = checkPasswordResetRequest(sql, input("ada@example.com"), at).status;
      const request = requestPasswordReset(sql, input("ada@example.com"), at).status;
      expect([check, request]).toEqual(minute < 3 ? ["will_send", "created"] : ["rate_limited", "rate_limited"]);
    }
    const before = { resets: resets(db).length, buckets: db.prepare("SELECT * FROM rate_limit_buckets ORDER BY bucket").all() };
    for (let attempt = 0; attempt < 20; attempt += 1) {
      checkPasswordResetRequest(sql, input("ada@example.com"), NOW + 10 * MINUTE);
      checkPasswordResetRequest(sql, input(`nobody${String(attempt)}@example.com`), NOW + 10 * MINUTE);
    }
    expect({ resets: resets(db).length, buckets: db.prepare("SELECT * FROM rate_limit_buckets ORDER BY bucket").all() }).toEqual(before);
  });

  it("says rate_limited once the Workspace cap is spent", () => {
    const { db, sql } = createDatabase();
    addUser(db, "usr_ada", "ada@example.com");
    addUser(db, "usr_bob", "bob@example.com");
    expect(requestPasswordReset(sql, input("ada@example.com", { globalMaxAttempts: 1 }), NOW).status).toBe("created");
    expect(checkPasswordResetRequest(sql, input("bob@example.com", { globalMaxAttempts: 1 }), NOW)).toEqual({ status: "rate_limited" });
  });
});

describe("throttlePasswordResetRequest", () => {
  it("counts every request for one client IP, whatever address it named, and denies past the limit", () => {
    const { sql } = createDatabase();
    const limits = { maxAttempts: 3, windowSeconds: 900 };
    const results = [0, 1, 2, 3].map(() => throttlePasswordResetRequest(sql, { clientIp: "203.0.113.9", ...limits }, NOW).status);
    expect(results).toEqual(["ok", "ok", "ok", "rate_limited"]);
    expect(throttlePasswordResetRequest(sql, { clientIp: "203.0.113.10", ...limits }, NOW).status).toBe("ok");
    expect(throttlePasswordResetRequest(sql, { clientIp: "203.0.113.9", ...limits }, NOW + 901_000).status).toBe("ok");
  });
});

describe("completing a reset", () => {
  it("ends every session, consumes the link used, and revokes every other pending link", () => {
    const { db, sql } = createDatabase();
    addUser(db, "usr_admin", "admin@example.com", { role: "admin" });
    addUser(db, "usr_ada", "ada@example.com");
    addUser(db, "usr_bob", "bob@example.com");
    const at = new Date(NOW).toISOString();
    const later = new Date(NOW + 30 * MINUTE).toISOString();
    for (const [id, user] of [["ses_1", "usr_ada"], ["ses_2", "usr_ada"], ["ses_bob", "usr_bob"]] as const) {
      db.prepare("INSERT INTO sessions (id, user_id, token_hash, created_at, last_used_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, user, `${id}-hash`, at, at, later);
    }

    requestPasswordReset(sql, input("ada@example.com", { tokenHash: "link-a" }), NOW);
    requestPasswordReset(sql, input("ada@example.com", { tokenHash: "link-b" }), NOW + MINUTE);
    requestPasswordReset(sql, input("bob@example.com", { tokenHash: "link-bob" }), NOW + MINUTE);

    const completed = completePasswordResetAccept(
      sql,
      { tokenHash: "link-b", newPasswordHash: "new-hash", presentedSessionTokenHash: null },
      NOW + 2 * MINUTE,
    );
    expect(completed).toMatchObject({ status: "changed", userId: "usr_ada" });

    const byToken = new Map(
      (db.prepare("SELECT token_hash, used_at, revoked_at, revoked_by, user_id FROM password_resets").all() as { token_hash: string; used_at: string | null; revoked_at: string | null; revoked_by: string | null; user_id: string }[]).map((row) => [row.token_hash, row]),
    );
    expect(byToken.get("link-b")?.used_at).not.toBeNull();
    expect(byToken.get("link-a")).toMatchObject({ used_at: null, revoked_by: "usr_ada" });
    expect(byToken.get("link-a")?.revoked_at).not.toBeNull();
    expect(byToken.get("link-bob")).toMatchObject({ used_at: null, revoked_at: null });

    const sessions = db.prepare("SELECT id, revoked_at FROM sessions ORDER BY id").all() as { id: string; revoked_at: string | null }[];
    expect(sessions.map((session) => [session.id, session.revoked_at !== null])).toEqual([
      ["ses_1", true],
      ["ses_2", true],
      ["ses_bob", false],
    ]);
    expect(
      completePasswordResetAccept(sql, { tokenHash: "link-a", newPasswordHash: "x", presentedSessionTokenHash: null }, NOW + 3 * MINUTE),
    ).toEqual({ status: "unavailable" });
    expect(completePasswordResetAccept(sql, { tokenHash: "link-b", newPasswordHash: "x", presentedSessionTokenHash: null }, NOW + 3 * MINUTE)).toEqual({ status: "unavailable" });
    expect((db.prepare("SELECT password_hash FROM users WHERE id = 'usr_ada'").get() as { password_hash: string }).password_hash).toBe("new-hash");
  });

  it("lets an expired self-service link go unused: it is not usable after an hour", () => {
    const { db, sql } = createDatabase();
    addUser(db, "usr_ada", "ada@example.com");
    requestPasswordReset(sql, input("ada@example.com", { tokenHash: "link-a" }), NOW);
    expect(
      completePasswordResetAccept(sql, { tokenHash: "link-a", newPasswordHash: "x", presentedSessionTokenHash: null }, NOW + HOUR),
    ).toEqual({ status: "unavailable" });
    expect(
      completePasswordResetAccept(sql, { tokenHash: "link-a", newPasswordHash: "x", presentedSessionTokenHash: null }, NOW + HOUR - 1),
    ).toMatchObject({ status: "changed" });
  });
});
