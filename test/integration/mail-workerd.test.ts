import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startFakeSmtpServer, type StartedFakeSmtpServer } from "../harness/fake-smtp-server";
import { startMailWorkerd, type RunningMailWorkerd } from "../harness/mail-workerd";
import { createTestPki, type TestPki } from "../harness/test-pki";

const PASSWORD = "p4ss-w0rd-unlikely-to-collide";
const USERNAME = "mailer-account";

const MESSAGE = {
  to: "ada@example.com",
  subject: "Welcome to Café Workspace",
  text: "Hello Ada,\n.This line starts with a dot.\nFollow https://chat.example.com/invite#abc\n",
  html: '<p>Hello Ada</p>\n<p><a href="https://chat.example.com/invite#abc">Join</a></p>\n',
};

const EXPECTED_MESSAGE = [
  "Date: Sat, 19 Dec 2026 12:00:00 +0000",
  "From: Confab <noreply@confab.test>",
  "To: <ada@example.com>",
  "Subject: =?UTF-8?B?V2VsY29tZSB0byBDYWbDqSBXb3Jrc3BhY2U=?=",
  "Message-ID: <0123456789abcdef@chat.example.com>",
  "MIME-Version: 1.0",
  "Auto-Submitted: auto-generated",
  'Content-Type: multipart/alternative; boundary="confab-0123456789abcdef"',
  "",
  "--confab-0123456789abcdef",
  "Content-Type: text/plain; charset=utf-8",
  "Content-Transfer-Encoding: quoted-printable",
  "",
  "Hello Ada,",
  ".This line starts with a dot.",
  "Follow https://chat.example.com/invite#abc",
  "",
  "--confab-0123456789abcdef",
  "Content-Type: text/html; charset=utf-8",
  "Content-Transfer-Encoding: quoted-printable",
  "",
  "<p>Hello Ada</p>",
  '<p><a href=3D"https://chat.example.com/invite#abc">Join</a></p>',
  "",
  "--confab-0123456789abcdef--",
  "",
].join("\r\n");

async function send(
  worker: RunningMailWorkerd,
  timeouts?: Record<string, number>,
): Promise<unknown> {
  const response = await fetch(worker.url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: MESSAGE, timeouts }),
  });
  return response.json();
}

describe("mail module in real workerd", () => {
  let pki: TestPki;
  let smtp: StartedFakeSmtpServer;
  const workers: RunningMailWorkerd[] = [];

  const baseEnv = (port: number, security: "starttls" | "tls", overrides: Record<string, string> = {}) => ({
    APP_URL: "https://chat.example.com",
    SMTP_HOST: "localhost",
    SMTP_PORT: String(port),
    SMTP_SECURITY: security,
    SMTP_USERNAME: USERNAME,
    SMTP_PASSWORD: PASSWORD,
    MAIL_FROM: "Confab <noreply@confab.test>",
    ...overrides,
  });

  const launch = async (
    env: Record<string, string>,
    trusted = true,
  ): Promise<RunningMailWorkerd> => {
    const worker = await startMailWorkerd({ env, trustedCaPem: trusted ? pki.caPem : undefined });
    workers.push(worker);
    return worker;
  };

  beforeAll(async () => {
    pki = await createTestPki();
    smtp = await startFakeSmtpServer({
      key: pki.leafKey,
      cert: pki.leafCert,
      username: USERNAME,
      password: PASSWORD,
    });
  }, 60_000);

  afterAll(async () => {
    await Promise.all(workers.map((worker) => worker.stop()));
    await smtp?.stop();
    await pki?.remove();
  });

  it("delivers the exact message over STARTTLS, authenticated, after the TLS upgrade", async () => {
    const worker = await launch(baseEnv(smtp.starttlsPort, "starttls"));
    const before = smtp.messages.length;
    const result = await send(worker);

    expect(result).toEqual({ kind: "sent", messageId: "<0123456789abcdef@chat.example.com>" });
    const received = smtp.messages.slice(before);
    expect(received).toEqual([
      {
        from: "<noreply@confab.test>",
        to: ["<ada@example.com>"],
        data: EXPECTED_MESSAGE,
        tls: true,
        authenticatedAs: USERNAME,
      },
    ]);
    // Nothing but EHLO and STARTTLS crossed the wire before TLS.
    const plaintext = smtp.commands.filter((command) => !command.tls).map((command) => command.line.split(" ")[0]);
    expect(plaintext.slice(-2)).toEqual(["EHLO", "STARTTLS"]);
  });

  it("delivers the exact message over implicit TLS", async () => {
    const worker = await launch(baseEnv(smtp.tlsPort, "tls"));
    const before = smtp.messages.length;
    const result = await send(worker);

    expect(result).toEqual({ kind: "sent", messageId: "<0123456789abcdef@chat.example.com>" });
    expect(smtp.messages.slice(before)).toEqual([
      {
        from: "<noreply@confab.test>",
        to: ["<ada@example.com>"],
        data: EXPECTED_MESSAGE,
        tls: true,
        authenticatedAs: USERNAME,
      },
    ]);
  });

  it("reports a bad password as auth_failed, and the password appears nowhere in the result or the logs", async () => {
    const worker = await launch(baseEnv(smtp.starttlsPort, "starttls", { SMTP_PASSWORD: "wrong-password-value" }));
    const before = smtp.messages.length;
    const result = await send(worker);

    expect(result).toEqual({ kind: "auth_failed", reason: "rejected", code: 535 });
    expect(smtp.messages.length).toBe(before);
    for (const text of [JSON.stringify(result), worker.logs.text]) {
      expect(text).not.toContain("wrong-password-value");
      expect(text).not.toContain(PASSWORD);
    }
  });

  it("refuses a server certificate from a CA the Worker does not trust, before any credential is sent", async () => {
    const commandsBefore = smtp.commands.length;
    const messagesBefore = smtp.messages.length;
    const untrusted = await launch(baseEnv(smtp.starttlsPort, "starttls"), false);
    expect(await send(untrusted)).toEqual({ kind: "tls_failed", reason: "handshake_failed", code: null });
    const implicit = await launch(baseEnv(smtp.tlsPort, "tls"), false);
    expect(await send(implicit)).toEqual({ kind: "unreachable" });

    expect(smtp.messages.length).toBe(messagesBefore);
    const verbs = smtp.commands.slice(commandsBefore).map((command) => command.line.split(" ")[0]);
    expect(verbs).toEqual(["EHLO", "STARTTLS"]);
  });

  it("refuses plaintext bytes injected right after the 220 reply to STARTTLS, and never sends AUTH or MAIL", async () => {
    const worker = await launch(baseEnv(smtp.injectPort, "starttls"));
    const commandsBefore = smtp.commands.length;
    const messagesBefore = smtp.messages.length;
    const result = await send(worker, { stepMs: 2_000 });

    expect(result).toEqual({ kind: "tls_failed", reason: "handshake_failed", code: null });
    const verbs = smtp.commands.slice(commandsBefore).map((command) => command.line.split(" ")[0]);
    expect(verbs).toEqual(["EHLO", "STARTTLS"]);
    expect(smtp.messages.length).toBe(messagesBefore);
  }, 15_000);

  it("times out a server that accepts the connection and never speaks, without hanging the request", async () => {
    const worker = await launch(baseEnv(smtp.silentPort, "starttls"));
    const started = Date.now();
    const result = await send(worker, { stepMs: 300, connectMs: 1_000 });
    expect(result).toEqual({ kind: "timeout", step: "banner", limit: "step" });
    expect(Date.now() - started).toBeLessThan(5_000);
  }, 10_000);

  it("reports a port with nothing listening as unreachable", async () => {
    const probeServer = await startFakeSmtpServer({ key: pki.leafKey, cert: pki.leafCert });
    const port = probeServer.silentPort;
    await probeServer.stop();
    const worker = await launch(baseEnv(port, "starttls"));
    expect(await send(worker)).toEqual({ kind: "unreachable" });
  });

  it("reads the same settings the app reads: a partial configuration is reported, not sent", async () => {
    const worker = await launch({ APP_URL: "https://chat.example.com", SMTP_HOST: "localhost" });
    const response = await fetch(worker.url, { method: "POST", body: JSON.stringify({ message: MESSAGE }) });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ configProblems: [{ setting: "SMTP_HOST", issue: "host_without_from" }] });
  });
});
