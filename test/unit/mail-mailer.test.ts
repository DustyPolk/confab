import { describe, expect, it } from "vitest";

import { createMailer } from "../../src/worker/mail/mailer";
import type { SmtpConnector } from "../../src/worker/mail/smtp";
import type { MailConfig } from "../../src/worker/mail/types";
import { FakeSmtpServer } from "./fake-smtp";

const CONFIG: MailConfig = {
  host: "smtp.example.com",
  port: 587,
  security: "starttls",
  credentials: { username: "user", password: "pass" },
  from: { address: "noreply@confab.test", name: "Confab" },
};

const NOW = new Date("2026-12-19T12:00:00Z");

function deps(connect: SmtpConnector, appOrigin: string | null = "https://chat.example.com:8443") {
  return { connect, appOrigin, now: () => NOW, randomToken: () => "abcdef0123456789", timeouts: { stepMs: 150, connectMs: 150, dataMs: 250 } };
}

describe("createMailer", () => {
  it("is the disabled mailer for a null config and never opens a connection", () => {
    let connects = 0;
    const mailer = createMailer(null, deps(() => {
      connects += 1;
      throw new Error("must not connect");
    }));
    expect(mailer).toEqual({ enabled: false });
    expect(connects).toBe(0);
  });

  it("sends a complete message with the APP_URL host in EHLO and Message-ID", async () => {
    const server = new FakeSmtpServer();
    const mailer = createMailer(CONFIG, deps(server.connector));
    if (!mailer.enabled) {
      throw new Error("expected an enabled mailer");
    }
    expect(mailer.fromAddress).toBe("noreply@confab.test");
    const result = await mailer.send({ to: "ada@example.com", subject: "Welcome", text: "Hi", html: "<p>Hi</p>" });
    expect(result).toEqual({ kind: "sent", messageId: "<abcdef0123456789@chat.example.com>" });
    expect(server.commands[0]?.line).toBe("EHLO chat.example.com");
    const data = server.messages[0]?.data ?? "";
    expect(data).toContain("Message-ID: <abcdef0123456789@chat.example.com>\r\n");
    expect(data).toContain("From: Confab <noreply@confab.test>\r\n");
  });

  it("falls back to the sender's domain when APP_URL is unusable or an IP address", async () => {
    for (const appOrigin of [null, "http://127.0.0.1:8787", "http://[::1]:8787"]) {
      const server = new FakeSmtpServer();
      const mailer = createMailer(CONFIG, deps(server.connector, appOrigin));
      if (!mailer.enabled) {
        throw new Error("expected an enabled mailer");
      }
      await mailer.send({ to: "ada@example.com", subject: "s", text: "t", html: "h" });
      expect(server.commands[0]?.line).toBe("EHLO confab.test");
    }
  });

  it("refuses an injected recipient or subject before opening a connection", async () => {
    let connects = 0;
    const connector: SmtpConnector = () => {
      connects += 1;
      throw new Error("must not connect");
    };
    const mailer = createMailer(CONFIG, deps(connector));
    if (!mailer.enabled) {
      throw new Error("expected an enabled mailer");
    }
    await expect(mailer.send({ to: "a@b.test\r\nRCPT TO:<evil@x.test>", subject: "s", text: "t", html: "h" })).resolves.toEqual({
      kind: "invalid_message",
      field: "to",
    });
    await expect(mailer.send({ to: "ada@example.com", subject: "x\r\nBcc: evil@x.test", text: "t", html: "h" })).resolves.toEqual({
      kind: "invalid_message",
      field: "subject",
    });
    expect(connects).toBe(0);
  });

  it("never rejects: failures come back as results", async () => {
    const mailer = createMailer(CONFIG, deps(new FakeSmtpServer({ connect: "refuse" }).connector));
    if (!mailer.enabled) {
      throw new Error("expected an enabled mailer");
    }
    await expect(mailer.send({ to: "ada@example.com", subject: "s", text: "t", html: "h" })).resolves.toEqual({ kind: "unreachable" });
  });
});
