import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  connectWebSocket,
  pollUntil,
  startApp,
  WebSocketUpgradeError,
  type RunningApp,
  type StartAppOptions,
} from ".";

const runningApps: RunningApp[] = [];

async function launch(options?: StartAppOptions): Promise<RunningApp> {
  const app = await startApp(options);
  runningApps.push(app);
  return app;
}

afterEach(async () => {
  for (const app of runningApps.splice(0).reverse()) {
    await app.stop().catch(() => undefined);
  }
});

describe("startApp lifecycle", () => {
  it("starts on a random port with a fresh data directory, captures logs, and cleans up", async () => {
    const app = await launch();

    expect(app.port).toBeGreaterThan(0);
    expect(app.baseUrl).toBe(`http://127.0.0.1:${app.port}`);
    expect(app.isRunning()).toBe(true);
    expect(existsSync(app.dataDir)).toBe(true);
    expect(app.dataDir.startsWith(app.tempDir)).toBe(true);

    const listeningLine = await app.waitForLog(/Listening on http:\/\/127\.0\.0\.1:\d+/);
    expect(listeningLine).toContain(`127.0.0.1:${app.port}`);
    expect(app.logs.stderr.text).toContain("Listening on");
    expect(app.logs.combined.text).toContain("Listening on");

    const health = await app.client().get("/api/health");
    expect(health.status).toBe(200);

    await app.stop();

    expect(app.isRunning()).toBe(false);
    expect(existsSync(app.tempDir)).toBe(false);
    expect(existsSync(app.dataDir)).toBe(false);

    const exit = await app.exited;
    expect(exit.code !== null || exit.signal !== null).toBe(true);

    await pollUntil(
      async () => {
        try {
          await fetch(`${app.baseUrl}/api/health`, { signal: AbortSignal.timeout(500) });
          return false;
        } catch {
          return true;
        }
      },
      { timeoutMs: 3_000, intervalMs: 25, description: "the app port to be released" },
    );

    // stop() is idempotent.
    await app.stop();
    expect(existsSync(app.tempDir)).toBe(false);
  });

  it("gives concurrent apps distinct ports and data directories", async () => {
    const [first, second] = await Promise.all([launch(), launch()]);

    expect(first.port).not.toBe(second.port);
    expect(first.tempDir).not.toBe(second.tempDir);
    expect(first.dataDir).not.toBe(second.dataDir);

    const [firstHealth, secondHealth] = await Promise.all([
      first.client().get("/api/health"),
      second.client().get("/api/health"),
    ]);
    expect(firstHealth.status).toBe(200);
    expect(secondHealth.status).toBe(200);

    await Promise.all([first.stop(), second.stop()]);
    expect(existsSync(first.tempDir)).toBe(false);
    expect(existsSync(second.tempDir)).toBe(false);
  });

  it("reuses a caller-provided data directory across restarts and leaves it in place", async () => {
    const customDataDir = await mkdtemp(path.join(tmpdir(), "team-chat-restart-"));
    try {
      expect(readdirSync(customDataDir)).toEqual([]);

      const first = await startApp({ dataDir: customDataDir });
      runningApps.push(first);
      expect(first.dataDir).toBe(customDataDir);
      expect((await first.client().get("/api/health")).status).toBe(200);
      expect(readdirSync(customDataDir)).toContain("team-chat-Workspace");
      await first.stop();

      // A caller-provided data directory survives stop().
      expect(existsSync(customDataDir)).toBe(true);
      expect(readdirSync(customDataDir)).toContain("team-chat-Workspace");

      // Restarting against the same directory re-runs startup (and migrations) cleanly.
      const second = await startApp({ dataDir: customDataDir });
      runningApps.push(second);
      expect(second.dataDir).toBe(customDataDir);
      expect((await second.client().get("/api/health")).status).toBe(200);
      await second.stop();
      expect(existsSync(customDataDir)).toBe(true);
    } finally {
      await rm(customDataDir, { recursive: true, force: true });
    }
  });

  it("reports WebSocket upgrade rejection from the running app", async () => {
    const app = await launch();

    const error = await connectWebSocket(app.baseUrl, "/ws").then(
      () => null,
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(WebSocketUpgradeError);
    const upgradeError = error as WebSocketUpgradeError;
    expect(upgradeError.status).toBe(501);
    expect(upgradeError.headers.get("content-type")).toContain("application/json");
    expect(JSON.parse(upgradeError.body)).toEqual({
      error: { code: "not_implemented", message: "WebSocket endpoint is not implemented yet" },
    });

    // The rejected upgrade does not disturb the running app.
    expect((await app.client().get("/api/health")).status).toBe(200);
  });
});
