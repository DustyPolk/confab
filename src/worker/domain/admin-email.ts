/**
 * Authority and throttling for the Admin "Send test email" action. The SMTP
 * conversation itself runs in the Worker after this transaction commits.
 */
import { isActiveAdmin } from "./auth";
import { adminEmailTestRateLimitBucket, consumeRateLimit } from "./rate-limit";

export interface AuthorizeTestEmailInput {
  actingUserId: string;
  maxAttempts: number;
  windowSeconds: number;
}

export type AuthorizeTestEmailResult =
  | {
      status: "ok";
      /** The Admin's own address: the only place a test message is ever sent. */
      recipient: string;
      workspaceName: string;
      adminName: string;
    }
  | { status: "forbidden" }
  | { status: "rate_limited"; retryAfterSeconds: number };

/**
 * Re-checks that the caller is still an active Admin, counts the attempt
 * against the Admin's test-email bucket, and reads the Admin's own address from
 * storage. The recipient comes from the database, never from the request, so
 * the action cannot be pointed at another mailbox.
 */
export function authorizeTestEmail(
  sql: SqlStorage,
  input: AuthorizeTestEmailInput,
  nowMs: number = Date.now(),
): AuthorizeTestEmailResult {
  if (!isActiveAdmin(sql, input.actingUserId)) {
    return { status: "forbidden" };
  }
  const rate = consumeRateLimit(
    sql,
    {
      bucket: adminEmailTestRateLimitBucket(input.actingUserId),
      maxAttempts: input.maxAttempts,
      windowSeconds: input.windowSeconds,
    },
    nowMs,
  );
  if (!rate.allowed) {
    return { status: "rate_limited", retryAfterSeconds: rate.retryAfterSeconds };
  }
  const row = sql
    .exec<{ email: string; display_name: string; workspace_name: string }>(
      `SELECT u.email AS email, u.display_name AS display_name, w.name AS workspace_name
         FROM users u, workspace w
        WHERE u.id = ? AND w.singleton = 1`,
      input.actingUserId,
    )
    .toArray()[0];
  if (row === undefined) {
    return { status: "forbidden" };
  }
  return {
    status: "ok",
    recipient: row.email,
    workspaceName: row.workspace_name,
    adminName: row.display_name,
  };
}
