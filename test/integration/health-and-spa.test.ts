import { readdirSync } from "node:fs";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startApp, type RunningApp } from "../harness";

interface HealthBody {
  status: string;
  checks: Record<string, string>;
}

interface ErrorBody {
  error: { code: string; message: string };
}

describe("production-style app under pinned workerd", () => {
  let app: RunningApp;

  beforeAll(async () => {
    app = await startApp();
  });

  afterAll(async () => {
    await app?.stop();
  });

  describe("GET /api/health", () => {
    it("reports Worker, Workspace DO, SQLite storage, and R2 files liveness", async () => {
      const response = await app.client().get("/api/health");

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("application/json");
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.json<HealthBody>()).toEqual({
        status: "ok",
        checks: { worker: "ok", workspace: "ok", storage: "ok", files: "ok" },
      });
    });

    it("exposes no sensitive deployment details", async () => {
      const response = await app.client().get("/api/health");
      const body = response.json<HealthBody>();

      expect(Object.keys(body).sort()).toEqual(["checks", "status"]);
      expect(Object.keys(body.checks).sort()).toEqual(["files", "storage", "worker", "workspace"]);
      expect(response.bodyText).not.toContain(app.tempDir);
      expect(response.bodyText).not.toContain(app.dataDir);
      expect(response.bodyText).not.toContain(app.baseUrl);
      expect(response.bodyText).not.toContain("APP_URL");
      expect(response.bodyText).not.toContain("ENVIRONMENT");
    });

    it("runs the Workspace DO against SQLite in the fresh data directory", async () => {
      const response = await app.client().get("/api/health");
      expect(response.status).toBe(200);

      expect(readdirSync(app.dataDir)).toContain("team-chat-Workspace");
      const doStateDir = path.join(app.dataDir, "team-chat-Workspace");
      expect(readdirSync(doStateDir).some((name) => name.endsWith(".sqlite"))).toBe(true);
    });

    it("rejects methods other than GET", async () => {
      const response = await app.client().post("/api/health", { json: {} });

      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("GET");
      expect(response.json<ErrorBody>().error.code).toBe("method_not_allowed");
    });
  });

  describe("built SPA served by workerd", () => {
    it("serves index.html at the root with revalidation caching", async () => {
      const response = await app.client().get("/");

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/html");
      expect(response.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
      expect(response.bodyText).toContain('<div id="root">');
      expect(response.bodyText).toContain("/assets/");
      expect(response.bodyText).not.toContain("/@vite/client");
    });

    it("falls back to index.html for client-side routes", async () => {
      const root = await app.client().get("/");
      const fallback = await app.client().get("/channels/general/threads/123");

      expect(fallback.status).toBe(200);
      expect(fallback.headers.get("content-type")).toContain("text/html");
      expect(fallback.bodyText).toBe(root.bodyText);
    });

    it("serves hashed assets with immutable caching and 404s missing assets", async () => {
      const index = await app.client().get("/");
      const scriptPath = /<script[^>]+src="([^"]+\.js)"/.exec(index.bodyText)?.[1];
      expect(scriptPath).toMatch(/^\/assets\/.+\.js$/);

      const asset = await app.client().get(scriptPath ?? "");
      expect(asset.status).toBe(200);
      expect(asset.headers.get("content-type")).toContain("javascript");
      expect(asset.headers.get("cache-control")).toBe(
        "public, max-age=31536000, immutable",
      );
      expect(asset.bodyText.length).toBeGreaterThan(0);

      const missing = await app.client().get("/assets/missing-00000000.js");
      expect(missing.status).toBe(404);
      expect(missing.headers.get("content-type")).not.toContain("text/html");
    });
  });

  describe("Worker-first routing", () => {
    it("returns structured JSON 404 for unknown API routes instead of SPA HTML", async () => {
      for (const requestPath of ["/api/does-not-exist", "/api", "/api/"]) {
        const response = await app.client().get(requestPath);
        expect(response.status, requestPath).toBe(404);
        expect(response.headers.get("content-type"), requestPath).toContain("application/json");
        expect(response.json<ErrorBody>(), requestPath).toEqual({
          error: { code: "not_found", message: "Not found" },
        });
      }
    });

    it("keeps /ws on the Worker and requires a WebSocket upgrade", async () => {
      const response = await app.client().get("/ws");

      expect(response.status).toBe(426);
      expect(response.headers.get("content-type")).toContain("application/json");
      expect(response.json<ErrorBody>()).toEqual({
        error: { code: "upgrade_required", message: "WebSocket upgrade required." },
      });
    });

    it("rejects non-GET methods on /ws with an Allow header", async () => {
      const response = await app.client().post("/ws", { json: {} });

      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("GET");
      expect(response.json<ErrorBody>().error.code).toBe("method_not_allowed");
    });

    it("returns structured JSON 404 for unknown paths under /ws", async () => {
      const response = await app.client().get("/ws/anything");

      expect(response.status).toBe(404);
      expect(response.headers.get("content-type")).toContain("application/json");
      expect(response.json<ErrorBody>().error.code).toBe("not_found");
    });
  });
});
