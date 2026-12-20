import { afterEach, describe, expect, it, vi } from "vitest";

import type { ConfigEnv } from "../../src/worker/config";
import { FakeSmtpServer } from "./fake-smtp";

const sockets = vi.hoisted(() => ({
  current: undefined as undefined | ((target: { host: string; port: number; security: "starttls" | "tls" }) => unknown),
}));

vi.mock("cloudflare:sockets", () => ({
  connect: (address: { hostname: string; port: number }, options: { secureTransport: string }) => {
    if (sockets.current === undefined) {
      throw new Error("no fake server");
    }
    return sockets.current({
      host: address.hostname,
      port: address.port,
      security: options.secureTransport === "on" ? "tls" : "starttls",
    });
  },
}));

const { ADMIN_SEND_DEADLINE_MS, deliverEmail } = await import("../../src/worker/mail");

const ENABLED = {
  APP_URL: "https://chat.example.com",
  SMTP_HOST: "smtp.example.com",
  MAIL_FROM: "noreply@confab.test",
} as ConfigEnv;

const MESSAGE = { to: "ada@example.com", subject: "Hi", text: "Hi", html: "<p>Hi</p>" };

afterEach(() => {
  sockets.current = undefined;
  vi.restoreAllMocks();
});

function quietLogs(): void {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
}

describe("deliverEmail", () => {
  it("gives an Admin's send a total budget of about 25 seconds", () => {
    expect(ADMIN_SEND_DEADLINE_MS).toBe(25_000);
  });

  it("waits only as long as the deadline it was given, however slow the server is", async () => {
    quietLogs();
    const server = new FakeSmtpServer({ delayMs: 120 });
    sockets.current = server.connector as typeof sockets.current;

    const startedAt = Date.now();
    const bounded = await deliverEmail(ENABLED, "invite", () => MESSAGE, { deadlineMs: 250 });
    expect(bounded).toEqual({ status: "failed", reason: "timeout" });
    expect(Date.now() - startedAt).toBeLessThan(1_000);
  });

  it("keeps the mailer's longer default for a send that has no deadline", async () => {
    quietLogs();
    const server = new FakeSmtpServer({ delayMs: 120 });
    sockets.current = server.connector as typeof sockets.current;

    await expect(deliverEmail(ENABLED, "invite", () => MESSAGE)).resolves.toEqual({ status: "sent" });
  });

  it("reports not_configured and never connects when email is off", async () => {
    sockets.current = () => {
      throw new Error("must not connect");
    };
    await expect(
      deliverEmail({ APP_URL: "https://chat.example.com" } as ConfigEnv, "invite", () => MESSAGE),
    ).resolves.toEqual({ status: "not_configured" });
  });

  it("never throws: an unusable mail configuration is an internal_error outcome, not an exception", async () => {
    const logged = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const invalid = { APP_URL: "https://chat.example.com", SMTP_HOST: "smtp.example.com" } as ConfigEnv;

    await expect(deliverEmail(invalid, "invite", () => MESSAGE)).resolves.toEqual({
      status: "failed",
      reason: "internal_error",
    });
    expect(logged.mock.calls.map((call) => String(call[0])).some((line) => line.includes("internal_error"))).toBe(true);
  });

  it("never throws when building the message throws", async () => {
    quietLogs();
    sockets.current = () => {
      throw new Error("must not connect");
    };
    await expect(
      deliverEmail(ENABLED, "invite", () => {
        throw new Error("template bug");
      }),
    ).resolves.toEqual({ status: "failed", reason: "internal_error" });
  });
});
