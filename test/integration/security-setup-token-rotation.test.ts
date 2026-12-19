/**
 * Security audit PoC: the first-run setup token is regenerated in the
 * Workspace DO constructor, so any DO re-instantiation inside one running
 * workerd process (idle eviction, then a wake by a request or alarm) rotates
 * the token and rejects the one the operator copied from the logs.
 *
 * workerd evicts an idle DO after about 10 s, so the default 20 s idle gap is
 * enough. These tests document current behavior. The idle case is expected
 * to FAIL once the rotation is fixed; flip its assertions (one log line,
 * 201) then so it guards the fix.
 */
import { describe, expect, it } from "vitest";

import { startApp, waitForSetupInfo, type RunningApp } from "../harness";

const SETUP_LOG_MARKER = "first-run setup required";
const IDLE_MS = Number(process.env.SETUP_IDLE_MS ?? 20_000);

function setupLogLines(app: RunningApp): string[] {
  return app.logs.stdout.lines.filter((line) => line.includes(SETUP_LOG_MARKER));
}

function payload(setupToken: string): Record<string, unknown> {
  return {
    setupToken,
    workspaceName: "Audit Workspace",
    email: "admin@example.test",
    handle: "admin",
    displayName: "Admin User",
    password: "correct-horse-battery",
  };
}

describe("setup token lifetime across Durable Object idle eviction", () => {
  it(
    "with no traffic, an idle DO is evicted and the next POST /api/setup rotates the token",
    async () => {
      const app = await startApp();
      try {
        const info = await waitForSetupInfo(app);
        expect(setupLogLines(app)).toHaveLength(1);

        await new Promise((resolve) => setTimeout(resolve, IDLE_MS));

        const response = await app.client().post("/api/setup", { json: payload(info.setupToken) });
        const lines = setupLogLines(app);
        // eslint-disable-next-line no-console
        console.log(
          `[audit] idle ${IDLE_MS}ms -> status ${response.status}, setup log lines ${lines.length}`,
        );
        // Current (buggy) behavior: the wake re-ran the constructor, logged a
        // second token, and rejected the operator's copy.
        expect(lines.length).toBeGreaterThan(1);
        expect(response.status).toBe(403);
        expect(response.json<{ error: { code: string } }>().error.code).toBe("invalid_setup_token");
      } finally {
        await app.stop();
      }
    },
    IDLE_MS + 60_000,
  );

  it(
    "a /api/health probe every 5 s (Caddy's production health_interval) keeps the DO warm and the token valid",
    async () => {
      const app = await startApp();
      try {
        const info = await waitForSetupInfo(app);
        const deadline = Date.now() + IDLE_MS;
        while (Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 5_000));
          const health = await fetch(app.url("/api/health"));
          await health.arrayBuffer();
        }
        const response = await app.client().post("/api/setup", { json: payload(info.setupToken) });
        const lines = setupLogLines(app);
        // eslint-disable-next-line no-console
        console.log(
          `[audit] probed ${IDLE_MS}ms -> status ${response.status}, setup log lines ${lines.length}`,
        );
        expect(lines).toHaveLength(1);
        expect(response.status).toBe(201);
      } finally {
        await app.stop();
      }
    },
    IDLE_MS + 60_000,
  );
});
