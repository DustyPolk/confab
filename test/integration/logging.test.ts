import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { pollUntil, startApp, type RunningApp } from "../harness";

interface AppLogLine {
  ts?: string;
  level?: string;
  event?: string;
  msg?: string;
  method?: string;
  path?: string;
  status?: number;
  durationMs?: number;
  errorName?: string;
  check?: string;
}

function parseJsonLines(text: string): AppLogLine[] {
  return text
    .split(/\r?\n/)
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as AppLogLine);
}

function isRequestEvent(line: AppLogLine): boolean {
  return (
    line.event === "request" &&
    typeof line.method === "string" &&
    typeof line.path === "string" &&
    typeof line.status === "number"
  );
}

describe("application JSON logging to stdout", () => {
  let app: RunningApp;

  beforeAll(async () => {
    app = await startApp();
  });

  afterAll(async () => {
    await app?.stop();
  });

  it("emits request logs as JSON lines on stdout while workerd runtime logs stay plain text on stderr", async () => {
    await app.waitForLog(/"event":"request"/, { stream: "stdout" });

    const stdoutLines = app.logs.stdout.lines;
    expect(stdoutLines.length).toBeGreaterThan(0);
    // Every application line on stdout is JSON, including the startup readiness probe.
    const events = parseJsonLines(app.logs.stdout.text);
    expect(events.length).toBeGreaterThan(0);

    const readiness = events.find(
      (event) => isRequestEvent(event) && event.method === "GET" && event.path === "/api/health",
    );
    expect(readiness).toBeDefined();
    expect(readiness?.level).toBe("info");
    expect(readiness?.msg).toBe("request completed");
    expect(readiness?.status).toBe(200);
    expect(readiness?.durationMs).toBeGreaterThanOrEqual(0);
    expect(Number.isNaN(Date.parse(readiness?.ts ?? ""))).toBe(false);
    for (const event of events) {
      expect(typeof event.ts).toBe("string");
      expect(["info", "warn", "error"]).toContain(event.level);
      expect(typeof event.event).toBe("string");
    }

    // workerd's own startup/runtime lines remain plain text and are not JSON.
    const stderrLines = app.logs.stderr.lines;
    expect(stderrLines.some((line) => line.startsWith("Listening on "))).toBe(true);
    const plainText = stderrLines.find((line) => line.startsWith("Listening on "));
    expect(() => JSON.parse(plainText ?? "")).toThrow();

    // Application logs are not duplicated onto stderr.
    expect(app.logs.stderr.text).not.toContain('"event":"request"');
  });

  it("never logs query strings, headers, or request bodies containing sensitive values", async () => {
    const queryCanary = "QUERY_CANARY_9f3a7c";
    const headerCanary = "HEADER_CANARY_4b1d8e";
    const bodyCanary = "BODY_CANARY_62e0aa";

    const missing = await app.client().get(`/api/missing?token=${queryCanary}&password=${queryCanary}`);
    expect(missing.status).toBe(404);

    const post = await app.client().post("/api/health", {
      headers: {
        cookie: `session=${headerCanary}`,
        authorization: `Bearer ${headerCanary}`,
      },
      body: JSON.stringify({
        password: bodyCanary,
        token: bodyCanary,
        message: bodyCanary,
        attachment: bodyCanary,
      }),
    });
    expect(post.status).toBe(405);

    const loggedMissing = await pollUntil(
      () =>
        parseJsonLines(app.logs.stdout.text).find(
          (event) => event.event === "request" && event.path === "/api/missing",
        ),
      { timeoutMs: 5_000, intervalMs: 25, description: "the 404 request log event" },
    );
    const loggedPost = await pollUntil(
      () =>
        parseJsonLines(app.logs.stdout.text).find(
          (event) =>
            event.event === "request" && event.method === "POST" && event.path === "/api/health",
        ),
      { timeoutMs: 5_000, intervalMs: 25, description: "the 405 request log event" },
    );

    expect(loggedMissing.status).toBe(404);
    expect(loggedMissing.level).toBe("warn");
    expect(loggedMissing.path).toBe("/api/missing");
    expect(loggedPost.status).toBe(405);
    expect(loggedPost.level).toBe("warn");
    expect(loggedPost.path).toBe("/api/health");

    for (const canary of [queryCanary, headerCanary, bodyCanary]) {
      expect(app.logs.stdout.text, `stdout leaked ${canary}`).not.toContain(canary);
      expect(app.logs.stderr.text, `stderr leaked ${canary}`).not.toContain(canary);
      expect(app.logs.combined.text, `combined logs leaked ${canary}`).not.toContain(canary);
    }
  });
});
