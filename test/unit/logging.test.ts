import { describe, expect, it } from "vitest";

import { resolveMailConfig } from "../../src/worker/mail/config";
import {
  logHealthCheckFailure,
  logMailConfigInvalid,
  logSetupCompleted,
  logSetupRequired,
  logWorkspaceError,
  withRequestLogging,
  type AppLogEvent,
} from "../../src/worker/logging";

const FIXED_TIME = new Date("2026-12-16T12:00:00.000Z");

describe("application logging", () => {
  describe("withRequestLogging", () => {
    it("returns the handler response and emits a JSON-safe request event with allowlisted metadata", async () => {
      const events: AppLogEvent[] = [];
      let clock = 100;

      const response = await withRequestLogging(
        new Request(
          "https://chat.example.com/api/health?token=QUERY_SECRET&password=QUERY_SECRET#frag",
          { method: "GET" },
        ),
        async () => new Response("ok", { status: 200 }),
        {
          now: () => {
            clock += 1.23456;
            return clock;
          },
          timestamp: () => FIXED_TIME,
          write: (event) => events.push(event),
        },
      );

      expect(response.status).toBe(200);
      expect(await response.text()).toBe("ok");
      expect(events).toEqual([
        {
          ts: "2026-12-16T12:00:00.000Z",
          level: "info",
          event: "request",
          msg: "request completed",
          method: "GET",
          path: "/api/health",
          status: 200,
          durationMs: 1.235,
        },
      ]);
      expect(JSON.stringify(events)).not.toContain("QUERY_SECRET");
    });

    it("classifies 4xx responses as warn and 5xx responses as error", async () => {
      const events: AppLogEvent[] = [];

      await withRequestLogging(
        new Request("https://chat.example.com/api/missing?token=SECRET", { method: "GET" }),
        async () => new Response("not found", { status: 404 }),
        {
          now: () => 0,
          timestamp: () => FIXED_TIME,
          write: (event) => events.push(event),
        },
      );
      await withRequestLogging(
        new Request("https://chat.example.com/api/health", { method: "POST" }),
        async () => new Response("unavailable", { status: 503 }),
        {
          now: () => 0,
          timestamp: () => FIXED_TIME,
          write: (event) => events.push(event),
        },
      );

      expect(events.map((event) => event.level)).toEqual(["warn", "error"]);
      expect(JSON.stringify(events)).not.toContain("SECRET");
    });

    it("replaces unexpected methods, truncates long paths, and clamps negative durations", async () => {
      const events: AppLogEvent[] = [];
      let clock = 10;

      await withRequestLogging(
        new Request(`https://chat.example.com/${"a".repeat(700)}?password=SECRET`, {
          method: "BREW",
        }),
        async () => new Response("bad", { status: 400 }),
        {
          now: () => {
            const value = clock;
            clock -= 3;
            return value;
          },
          timestamp: () => FIXED_TIME,
          write: (event) => events.push(event),
        },
      );

      expect(events).toHaveLength(1);
      const event = events[0];
      expect(event?.event).toBe("request");
      if (event?.event === "request") {
        expect(event.method).toBe("OTHER");
        expect(event.path).toBe(`/${"a".repeat(511)}`);
        expect(event.path.length).toBeLessThanOrEqual(512);
        expect(event.durationMs).toBe(0);
      }
      expect(JSON.stringify(events)).not.toContain("SECRET");
    });

    it("masks the secret in a webhook's address, also in a mistyped one", async () => {
      const events: AppLogEvent[] = [];
      for (const path of ["/api/hooks/hook_SECRET", "/API/Hooks/SECRET/x", "/apihook_SECRET", "/api/hooks/"]) {
        await withRequestLogging(
          new Request(`https://chat.example.com${path}`, { method: "POST" }),
          async () => new Response("ok"),
          { timestamp: () => FIXED_TIME, write: (event) => events.push(event) },
        );
      }
      expect(events.map((event) => event.event === "request" && event.path)).toEqual([
        "/api/hooks/***",
        "/API/Hooks/***",
        "/apihook_***",
        "/api/hooks/",
      ]);
    });

    it("logs nothing of a bot's key, which travels in Authorization", async () => {
      const events: AppLogEvent[] = [];
      await withRequestLogging(
        new Request("https://chat.example.com/api/bot/channels", {
          headers: { authorization: "Bearer bot_SECRET" },
        }),
        async () => new Response("ok"),
        { timestamp: () => FIXED_TIME, write: (event) => events.push(event) },
      );
      expect(events).toHaveLength(1);
      expect(JSON.stringify(events)).not.toContain("SECRET");
    });

    it("turns an unhandled error into a safe 500 response and logs only allowlisted error metadata", async () => {
      const events: AppLogEvent[] = [];

      const response = await withRequestLogging(
        new Request("https://chat.example.com/api/messages?token=QUERY_SECRET", {
          method: "POST",
          body: "password=BODY_SECRET",
        }),
        async () => {
          throw new TypeError("password=BODY_SECRET token=BODY_SECRET");
        },
        {
          now: () => 0,
          timestamp: () => FIXED_TIME,
          write: (event) => events.push(event),
        },
      );

      expect(response.status).toBe(500);
      expect(response.headers.get("content-type")).toContain("application/json");
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("x-frame-options")).toBe("DENY");
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
      expect(response.headers.get("permissions-policy")).toBe(
        "camera=(), geolocation=(), microphone=(self), payment=(), usb=()",
      );
      expect(await response.json()).toEqual({
        error: { code: "internal_error", message: "Internal server error" },
      });
      expect(events).toEqual([
        {
          ts: "2026-12-16T12:00:00.000Z",
          level: "error",
          event: "error",
          msg: "request failed",
          errorName: "TypeError",
          method: "POST",
          path: "/api/messages",
        },
      ]);
      expect(JSON.stringify(events)).not.toContain("SECRET");
    });

    it("sanitizes non-Error thrown values and unsafe error names", async () => {
      const events: AppLogEvent[] = [];

      await withRequestLogging(
        new Request("https://chat.example.com/api/health"),
        async () => {
          throw "password=THROWN_SECRET";
        },
        {
          now: () => 0,
          timestamp: () => FIXED_TIME,
          write: (event) => events.push(event),
        },
      );

      const unsafeName = new Error("password=NAME_SECRET");
      unsafeName.name = "bad name\nSECRET";
      await withRequestLogging(
        new Request("https://chat.example.com/api/health"),
        async () => {
          throw unsafeName;
        },
        {
          now: () => 0,
          timestamp: () => FIXED_TIME,
          write: (event) => events.push(event),
        },
      );

      expect(events).toEqual([
        {
          ts: "2026-12-16T12:00:00.000Z",
          level: "error",
          event: "error",
          msg: "request failed",
          errorName: "UnknownError",
          method: "GET",
          path: "/api/health",
        },
        {
          ts: "2026-12-16T12:00:00.000Z",
          level: "error",
          event: "error",
          msg: "request failed",
          errorName: "Error",
          method: "GET",
          path: "/api/health",
        },
      ]);
      expect(JSON.stringify(events)).not.toContain("SECRET");
    });

    it("does not fail the request when the log sink throws", async () => {
      const response = await withRequestLogging(
        new Request("https://chat.example.com/api/health"),
        async () => new Response("still ok", { status: 200 }),
        {
          write: () => {
            throw new Error("stdout unavailable");
          },
        },
      );

      expect(response.status).toBe(200);
      expect(await response.text()).toBe("still ok");
    });
  });

  describe("logHealthCheckFailure", () => {
    it("logs a safe check label and error name without error details", () => {
      const events: AppLogEvent[] = [];
      const write = (event: AppLogEvent): void => {
        events.push(event);
      };

      logHealthCheckFailure(new Error("storage password=HEALTH_SECRET failed"), "workspace", {
        at: FIXED_TIME,
        write,
      });
      logHealthCheckFailure(new Error("boom"), "workspace\nINJECTED", {
        at: FIXED_TIME,
        write,
      });

      expect(events).toEqual([
        {
          ts: "2026-12-16T12:00:00.000Z",
          level: "error",
          event: "error",
          msg: "health check failed",
          errorName: "Error",
          check: "workspace",
        },
        {
          ts: "2026-12-16T12:00:00.000Z",
          level: "error",
          event: "error",
          msg: "health check failed",
          errorName: "Error",
          check: "unknown",
        },
      ]);
      expect(JSON.stringify(events)).not.toContain("HEALTH_SECRET");
      expect(JSON.stringify(events)).not.toContain("INJECTED");
    });
  });

  describe("Workspace and setup log helpers", () => {
    it("sanitizes Workspace DO error logs through SAFE_ERROR_NAME and emits allowlisted setup events", () => {
      const events: AppLogEvent[] = [];
      const write = (event: AppLogEvent): void => {
        events.push(event);
      };

      const unsafeError = new Error("secret message BODY_SECRET");
      unsafeError.name = "Evil\nError SECRET";
      logWorkspaceError(
        { msg: "workspace startup failed", error: unsafeError, at: FIXED_TIME },
        write,
      );
      logWorkspaceError(
        { msg: "attachment maintenance failed", error: "THROWN_SECRET", at: FIXED_TIME },
        write,
      );
      logWorkspaceError(
        {
          msg: "attachment cleanup retry scheduled",
          errorName: "AttachmentCleanupError",
          at: FIXED_TIME,
        },
        write,
      );
      logWorkspaceError(
        {
          msg: "first-run setup URL unavailable",
          errorName: "ConfigurationError",
          at: FIXED_TIME,
        },
        write,
      );
      logSetupRequired(
        { setupUrl: "https://chat.example.com/setup", setupToken: "tok_abc", at: FIXED_TIME },
        write,
      );
      logSetupCompleted(
        { workspaceId: "ws_1", adminUserId: "usr_1", at: FIXED_TIME },
        write,
      );

      expect(events).toEqual([
        {
          ts: "2026-12-16T12:00:00.000Z",
          level: "error",
          event: "error",
          msg: "workspace startup failed",
          errorName: "Error",
        },
        {
          ts: "2026-12-16T12:00:00.000Z",
          level: "error",
          event: "error",
          msg: "attachment maintenance failed",
          errorName: "UnknownError",
        },
        {
          ts: "2026-12-16T12:00:00.000Z",
          level: "error",
          event: "error",
          msg: "attachment cleanup retry scheduled",
          errorName: "AttachmentCleanupError",
        },
        {
          ts: "2026-12-16T12:00:00.000Z",
          level: "error",
          event: "error",
          msg: "first-run setup URL unavailable",
          errorName: "ConfigurationError",
        },
        {
          ts: "2026-12-16T12:00:00.000Z",
          level: "info",
          event: "setup",
          msg: "first-run setup required",
          setupUrl: "https://chat.example.com/setup",
          setupToken: "tok_abc",
        },
        {
          ts: "2026-12-16T12:00:00.000Z",
          level: "info",
          event: "setup",
          msg: "workspace setup completed",
          workspaceId: "ws_1",
          adminUserId: "usr_1",
        },
      ]);
      expect(JSON.stringify(events)).not.toContain("SECRET");
    });
  });

  describe("logMailConfigInvalid", () => {
    it("names the settings that are wrong and never repeats their values", () => {
      const events: AppLogEvent[] = [];
      const resolution = resolveMailConfig({
        SMTP_HOST: "10.1.2.3",
        SMTP_USERNAME: "SECRET_USER",
        SMTP_PASSWORD: "SECRET_PASSWORD",
        SMTP_PORT: "SECRET_PORT",
        MAIL_FROM: "SECRET_FROM",
      });
      if (resolution.ok) {
        throw new Error("expected an invalid configuration");
      }
      logMailConfigInvalid(resolution.problems, (event) => events.push(event));
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ level: "error", event: "config", msg: "mail configuration invalid" });
      expect(JSON.stringify(events)).toContain("SMTP_HOST");
      expect(JSON.stringify(events)).not.toContain("SECRET");
      expect(JSON.stringify(events)).not.toContain("10.1.2.3");
    });
  });
});
