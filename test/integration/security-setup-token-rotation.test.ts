/**
 * The first-run setup token must survive an idle Durable Object eviction
 * inside one running workerd process. workerd evicts an idle DO after about
 * 10 s, so the default 20 s idle gap re-creates the DO before the POST.
 * Rotation on process restart is covered in setup.test.ts.
 */
import { describe, expect, it } from "vitest";

import { startApp, waitForSetupInfo, type RunningApp } from "../harness";

const SETUP_LOG_MARKER = "first-run setup required";
const IDLE_MS = Number(process.env.SETUP_IDLE_MS ?? 20_000);

function setupLogLines(app: RunningApp): string[] {
  return app.logs.stdout.lines.filter((line) => line.includes(SETUP_LOG_MARKER));
}

describe("setup token lifetime across Durable Object idle eviction", () => {
  it(
    "keeps the logged token valid after the idle DO is evicted and woken by POST /api/setup",
    async () => {
      const app = await startApp();
      try {
        const info = await waitForSetupInfo(app);
        expect(setupLogLines(app)).toHaveLength(1);

        await new Promise((resolve) => setTimeout(resolve, IDLE_MS));

        const response = await app.client().post("/api/setup", {
          json: {
            setupToken: info.setupToken,
            workspaceName: "Audit Workspace",
            email: "admin@example.test",
            handle: "admin",
            displayName: "Admin User",
            password: "correct-horse-battery",
          },
        });
        const lines = setupLogLines(app);
        // eslint-disable-next-line no-console
        console.log(
          `[audit] idle ${IDLE_MS}ms -> status ${response.status}, setup log lines ${lines.length}`,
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
