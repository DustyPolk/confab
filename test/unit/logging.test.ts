import { describe, expect, it } from "vitest";

import {
  buildHealthCheckErrorLogEvent,
  buildRequestErrorLogEvent,
  buildRequestLogEvent,
  logSetupCompleted,
  logSetupRequired,
  logWorkspaceError,
  withRequestLogging,
  type AppLogEvent,
} from "../../src/worker/logging";

const FIXED_TIME = new Date("2026-12-16T12:00:00.000Z");

describe("application log events", () => {
  describe("buildRequestLogEvent", () => {
    it("emits a JSON-safe request event with only allowlisted request metadata", () => {
      const event = buildRequestLogEvent({
        method: "get",
        url: "https://chat.example.com/api/health?token=QUERY_SECRET&password=QUERY_SECRET#frag",
        status: 200,
        durationMs: 1.23456,
        at: FIXED_TIME,
      });

      expect(event).toEqual({
        ts: "2026-12-16T12:00:00.000Z",
        level: "info",
        event: "request",
        msg: "request completed",
        method: "GET",
        path: "/api/health",
        status: 200,
        durationMs: 1.235,
      });
      expect(JSON.stringify(event)).not.toContain("QUERY_SECRET");
    });

    it("classifies client errors as warn and server errors as error", () => {
      const notFound = buildRequestLogEvent({
        method: "GET",
        url: "https://chat.example.com/api/missing?token=SECRET",
        status: 404,
        durationMs: 0.5,
        at: FIXED_TIME,
      });
      const failed = buildRequestLogEvent({
        method: "POST",
        url: "https://chat.example.com/api/health",
        status: 503,
        durationMs: 2,
        at: FIXED_TIME,
      });

      expect(notFound.level).toBe("warn");
      expect(failed.level).toBe("error");
    });

    it("replaces unexpected methods and reduces paths to a bounded pathname", () => {
      const event = buildRequestLogEvent({
        method: "BREW /password=SECRET",
        url: `https://chat.example.com/${"a".repeat(700)}?password=SECRET`,
        status: 400,
        durationMs: -3,
        at: FIXED_TIME,
      });

      expect(event.method).toBe("OTHER");
      expect(event.path).toBe(`/${"a".repeat(511)}`);
      expect(event.path.length).toBeLessThanOrEqual(512);
      expect(event.durationMs).toBe(0);
      expect(JSON.stringify(event)).not.toContain("SECRET");
    });

    it("handles relative and malformed URLs without logging anything but a path", () => {
      const relative = buildRequestLogEvent({
        method: "GET",
        url: "/api/health?token=SECRET",
        status: 200,
        durationMs: 0,
        at: FIXED_TIME,
      });
      const malformed = buildRequestLogEvent({
        method: "GET",
        url: "http://[bad?token=SECRET",
        status: 200,
        durationMs: 0,
        at: FIXED_TIME,
      });

      expect(relative.path).toBe("/api/health");
      expect(malformed.path).toBe("/");
      expect(JSON.stringify([relative, malformed])).not.toContain("SECRET");
    });
  });

  describe("error log events", () => {
    it("logs only the error name and request metadata, never the error message", () => {
      const error = new TypeError("password=ERROR_MESSAGE_SECRET token=ERROR_MESSAGE_SECRET");

      const event = buildRequestErrorLogEvent(error, {
        method: "post",
        url: "https://chat.example.com/api/auth/login?token=QUERY_SECRET",
        at: FIXED_TIME,
      });

      expect(event).toEqual({
        ts: "2026-12-16T12:00:00.000Z",
        level: "error",
        event: "error",
        msg: "request failed",
        errorName: "TypeError",
        method: "POST",
        path: "/api/auth/login",
      });
      expect(JSON.stringify(event)).not.toContain("SECRET");
    });

    it("never logs non-Error thrown values or unsafe error names", () => {
      const thrownString = buildRequestErrorLogEvent("password=THROWN_SECRET", {
        method: "GET",
        url: "https://chat.example.com/api/health",
        at: FIXED_TIME,
      });
      const unsafeName = new Error("password=NAME_SECRET");
      unsafeName.name = "bad name\nSECRET";
      const event = buildRequestErrorLogEvent(unsafeName, {
        method: "GET",
        url: "https://chat.example.com/api/health",
        at: FIXED_TIME,
      });

      expect(thrownString.errorName).toBe("UnknownError");
      expect(event.errorName).toBe("Error");
      expect(JSON.stringify([thrownString, event])).not.toContain("SECRET");
    });

    it("logs health check failures with a safe check label and no error details", () => {
      const event = buildHealthCheckErrorLogEvent(
        new Error("storage password=HEALTH_SECRET failed"),
        { check: "workspace", at: FIXED_TIME },
      );

      expect(event).toEqual({
        ts: "2026-12-16T12:00:00.000Z",
        level: "error",
        event: "error",
        msg: "health check failed",
        errorName: "Error",
        check: "workspace",
      });
      expect(JSON.stringify(event)).not.toContain("HEALTH_SECRET");

      const unsafeCheck = buildHealthCheckErrorLogEvent(new Error("boom"), {
        check: "workspace\nINJECTED",
        at: FIXED_TIME,
      });
      expect(unsafeCheck.check).toBe("unknown");
    });

    it("sanitizes Workspace DO error logs through SAFE_ERROR_NAME and emits allowlisted setup events", () => {
      const events: AppLogEvent[] = [];
      const write = (event: AppLogEvent): void => {
        events.push(event);
      };

      const unsafeError = new Error("secret message BODY_SECRET");
      unsafeError.name = "Evil\nError SECRET";
      logWorkspaceError({ msg: "workspace startup failed", error: unsafeError, at: FIXED_TIME }, write);
      logWorkspaceError({ msg: "attachment maintenance failed", error: "THROWN_SECRET", at: FIXED_TIME }, write);
      logWorkspaceError(
        { msg: "attachment cleanup retry scheduled", errorName: "AttachmentCleanupError", at: FIXED_TIME },
        write,
      );
      logWorkspaceError(
        { msg: "first-run setup URL unavailable", errorName: "ConfigurationError", at: FIXED_TIME },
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

  describe("withRequestLogging", () => {
    it("returns the handler response and logs one request event with status and duration", async () => {
      const events: AppLogEvent[] = [];
      let clock = 100;

      const response = await withRequestLogging(
        new Request("https://chat.example.com/api/health?token=QUERY_SECRET", { method: "GET" }),
        async () => new Response("ok", { status: 200 }),
        {
          now: () => {
            clock += 12.5;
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
          durationMs: 12.5,
        },
      ]);
      expect(JSON.stringify(events)).not.toContain("QUERY_SECRET");
    });

    it("turns an unhandled error into a safe 500 response and logs only safe error metadata", async () => {
      const events: AppLogEvent[] = [];

      const response = await withRequestLogging(
        new Request("https://chat.example.com/api/messages?token=QUERY_SECRET", {
          method: "POST",
          body: "password=BODY_SECRET",
        }),
        async () => {
          throw new Error("password=BODY_SECRET token=BODY_SECRET");
        },
        {
          now: () => 0,
          timestamp: () => FIXED_TIME,
          write: (event) => events.push(event),
        },
      );

      expect(response.status).toBe(500);
      expect(response.headers.get("content-type")).toContain("application/json");
      expect(await response.json()).toEqual({
        error: { code: "internal_error", message: "Internal server error" },
      });
      expect(events).toEqual([
        {
          ts: "2026-12-16T12:00:00.000Z",
          level: "error",
          event: "error",
          msg: "request failed",
          errorName: "Error",
          method: "POST",
          path: "/api/messages",
        },
      ]);
      expect(JSON.stringify(events)).not.toContain("SECRET");
    });

    it("does not fail the request when the log sink fails", async () => {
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
});
