import { describe, expect, it } from "vitest";

import { sendOverSmtp, type SmtpConnector, type SmtpSendInput, type SmtpTimeouts } from "../../src/worker/mail/smtp";
import type { MailConfig, SendResult, SmtpStep } from "../../src/worker/mail/types";
import { FakeSmtpServer, type FakeSmtpOptions, type FakeStep } from "./fake-smtp";

const FAST: Partial<SmtpTimeouts> = { connectMs: 150, stepMs: 150, dataMs: 250, totalMs: 3_000 };
/** A stalled step must time out in well under a second, so a timer regression fails here, not at vitest's 30 s default. */
const STALL_TEST_TIMEOUT_MS = 3_000;
const MESSAGE = "Subject: hi\r\n\r\nbody\r\n";

function config(overrides: Partial<MailConfig> = {}): MailConfig {
  return {
    host: "smtp.example.com",
    port: 587,
    security: "starttls",
    credentials: { username: "user", password: "pass" },
    from: { address: "noreply@confab.test", name: null },
    ...overrides,
  };
}

function input(cfg: MailConfig, data: string = MESSAGE): SmtpSendInput {
  return {
    config: cfg,
    clientName: "chat.example.com",
    envelopeFrom: "noreply@confab.test",
    envelopeTo: "ada@example.com",
    data,
    messageId: "<id@chat.example.com>",
  };
}

async function run(
  cfg: MailConfig,
  options: FakeSmtpOptions = {},
  data?: string,
): Promise<{ result: SendResult; server: FakeSmtpServer }> {
  const server = new FakeSmtpServer({ ...options, implicitTls: cfg.security === "tls" });
  const result = await sendOverSmtp(input(cfg, data), { connect: server.connector, timeouts: FAST });
  return { result, server };
}

const verbs = (server: FakeSmtpServer): string[] =>
  server.commands.map((command) => command.line.split(" ")[0] ?? "");

describe("happy path", () => {
  it("sends over STARTTLS: EHLO, STARTTLS, EHLO, AUTH PLAIN, MAIL, RCPT, DATA, QUIT", async () => {
    const { result, server } = await run(config());
    expect(result).toEqual({ kind: "sent", messageId: "<id@chat.example.com>" });
    expect(verbs(server)).toEqual(["EHLO", "STARTTLS", "EHLO", "AUTH", "MAIL", "RCPT", "DATA", "QUIT"]);
    expect(server.commands.map((command) => command.tls)).toEqual([false, false, true, true, true, true, true, true]);
    expect(server.commands[0]?.line).toBe("EHLO chat.example.com");
    expect(server.commands[4]?.line).toBe("MAIL FROM:<noreply@confab.test>");
    expect(server.commands[5]?.line).toBe("RCPT TO:<ada@example.com>");
    expect(server.messages).toEqual([
      { from: "<noreply@confab.test>", to: ["<ada@example.com>"], data: MESSAGE, tls: true },
    ]);
    expect(server.closes).toBe(1);
  });

  it("sends over implicit TLS without a STARTTLS step", async () => {
    const { result, server } = await run(config({ port: 465, security: "tls" }));
    expect(result.kind).toBe("sent");
    expect(verbs(server)).toEqual(["EHLO", "AUTH", "MAIL", "RCPT", "DATA", "QUIT"]);
    expect(server.starttlsCalls).toBe(0);
    expect(server.commands.every((command) => command.tls)).toBe(true);
  });

  it("sends without AUTH when no credentials are configured", async () => {
    const { result, server } = await run(config({ credentials: null }));
    expect(result.kind).toBe("sent");
    expect(verbs(server)).not.toContain("AUTH");
  });

  it("dot-stuffs the message and carries a hostile body as one message", async () => {
    const hostile = "Subject: x\r\n\r\n.leading dot\r\n.\r\nMAIL FROM:<evil@example.com>\r\n..two dots\r\n";
    const { result, server } = await run(config(), {}, hostile);
    expect(result.kind).toBe("sent");
    expect(server.messages).toHaveLength(1);
    expect(server.messages[0]?.data).toBe(hostile);
    expect(verbs(server).filter((verb) => verb === "MAIL")).toHaveLength(1);
  });

  it("reads a multi-line reply and ignores AUTH offered before TLS", async () => {
    const { result } = await run(config(), {
      actions: { ehlo: "250-fake.test\n250-STARTTLS\n250-AUTH PLAIN\n250 PIPELINING" },
    });
    expect(result.kind).toBe("sent");
  });
});

describe("TLS is never skipped", () => {
  it.each([
    ["with credentials", config()],
    ["without credentials", config({ credentials: null })],
  ])("stops before AUTH or MAIL when the server does not offer STARTTLS, %s", async (_label, cfg) => {
    const { result, server } = await run(cfg, { offerStarttls: false });
    expect(result).toEqual({ kind: "tls_failed", reason: "starttls_not_offered", code: null });
    expect(verbs(server)).toEqual(["EHLO"]);
    expect(server.starttlsCalls).toBe(0);
    expect(server.closes).toBe(1);
  });

  it("stops when the server refuses STARTTLS", async () => {
    const { result, server } = await run(config(), { actions: { starttls: "454 4.7.0 TLS not available" } });
    expect(result).toEqual({ kind: "tls_failed", reason: "starttls_refused", code: 454 });
    expect(verbs(server)).toEqual(["EHLO", "STARTTLS"]);
  });

  it("reports a failed handshake as a TLS failure and sends nothing after it", async () => {
    const { result, server } = await run(config(), { tlsHandshakeFails: true });
    expect(result).toEqual({ kind: "tls_failed", reason: "handshake_failed", code: null });
    expect(verbs(server)).toEqual(["EHLO", "STARTTLS"]);
    expect(server.messages).toEqual([]);
  });

  it("refuses bytes injected together with the 220 reply to STARTTLS", async () => {
    const { result, server } = await run(config(), {
      actions: { starttls: { raw: "220 ready\r\n250 AUTH PLAIN\r\n" } },
    });
    expect(result).toEqual({ kind: "protocol_error", step: "starttls", problem: "malformed_reply" });
    expect(server.starttlsCalls).toBe(0);
    expect(verbs(server)).toEqual(["EHLO", "STARTTLS"]);
  });

  it("does not trust AUTH offered before TLS: it asks again after the upgrade", async () => {
    const { result, server } = await run(config(), {
      actions: { ehlo: "250-fake.test\n250-STARTTLS\n250 AUTH PLAIN" },
      authMechanisms: [],
    });
    expect(result).toEqual({ kind: "auth_failed", reason: "not_offered", code: null });
    expect(verbs(server)).toEqual(["EHLO", "STARTTLS", "EHLO"]);
  });
});

describe("authentication", () => {
  it("reports rejected credentials with the reply code and sends no mail", async () => {
    const { result, server } = await run(config({ credentials: { username: "user", password: "wrong" } }));
    expect(result).toEqual({ kind: "auth_failed", reason: "rejected", code: 535 });
    expect(verbs(server)).not.toContain("MAIL");
    expect(JSON.stringify(result)).not.toContain("wrong");
  });

  it("uses AUTH LOGIN when the server offers only LOGIN", async () => {
    const { result, server } = await run(config(), { authMechanisms: ["LOGIN"] });
    expect(result.kind).toBe("sent");
    const lines = server.commands.map((command) => command.line);
    const start = lines.indexOf("AUTH LOGIN");
    expect(lines.slice(start, start + 3)).toEqual([
      "AUTH LOGIN",
      Buffer.from("user").toString("base64"),
      Buffer.from("pass").toString("base64"),
    ]);
    expect(lines.slice(start + 3).map((line) => line.split(" ")[0])).toEqual(["MAIL", "RCPT", "DATA", "QUIT"]);
    expect(server.commands.some((command) => command.line === "AUTH LOGIN")).toBe(true);
  });

  it("falls back to AUTH LOGIN when AUTH PLAIN is answered with 504", async () => {
    const { result, server } = await run(config(), { actions: { auth: "504 5.5.4 mechanism not available" } });
    // The scripted 504 also answers the LOGIN attempt, so the send ends as a rejection.
    expect(result).toEqual({ kind: "auth_failed", reason: "rejected", code: 504 });
    expect(server.commands.some((command) => command.line === "AUTH LOGIN")).toBe(true);
  });

  it("does not retry with LOGIN after a 535 on PLAIN", async () => {
    const { server } = await run(config({ credentials: { username: "user", password: "wrong" } }));
    expect(server.commands.some((command) => command.line === "AUTH LOGIN")).toBe(false);
  });

  it("fails when no supported mechanism is offered", async () => {
    const { result } = await run(config(), { authMechanisms: ["XOAUTH2", "CRAM-MD5"] });
    expect(result).toEqual({ kind: "auth_failed", reason: "not_offered", code: null });
  });
});

describe("rejections", () => {
  it.each<[string, FakeStep, string, SmtpStep, number]>([
    ["MAIL FROM", "mail", "550 5.7.1 sender not allowed", "mail_from", 550],
    ["RCPT TO", "rcpt", "550 5.1.1 no such user", "rcpt_to", 550],
    ["a transient RCPT TO failure", "rcpt", "451 4.3.0 try again later", "rcpt_to", 451],
    ["a 2xx RCPT TO reply that is not 250 or 251", "rcpt", "252 2.5.2 cannot verify", "rcpt_to", 252],
    ["DATA", "data", "554 5.3.0 no data today", "data", 554],
    ["end of data", "data_end", "552 5.3.4 message too large", "data_end", 552],
    ["the banner", "banner", "554 5.3.2 go away", "banner", 554],
    ["EHLO", "ehlo", "502 5.5.1 no EHLO here", "ehlo", 502],
  ])("reports %s rejected with its step and code", async (_label, step, reply, expectedStep, code) => {
    const { result, server } = await run(config(), { actions: { [step]: reply } });
    expect(result).toEqual({ kind: "rejected", step: expectedStep, code });
    // Only a rejection at the very end can follow a fully transferred message.
    expect(server.messages).toHaveLength(step === "data_end" ? 1 : 0);
  });
});

// Concurrent, so a timer regression fails every stall test within one 3 s timeout, not one after another.
describe.concurrent("timeouts", () => {
  it.each<[FakeStep, SmtpStep]>([
    ["banner", "banner"],
    ["ehlo", "ehlo"],
    ["starttls", "starttls"],
    ["ehlo_tls", "tls"],
    ["auth", "auth"],
    ["mail", "mail_from"],
    ["rcpt", "rcpt_to"],
    ["data", "data"],
    ["data_end", "data_end"],
  ])("a server that stalls at %s times out at step %s and the socket is closed", async (stall, step) => {
    const started = Date.now();
    const { result, server } = await run(config(), { actions: { [stall]: "stall" } });
    expect(result).toEqual({ kind: "timeout", step, limit: "step" });
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(server.closes).toBe(1);
  }, STALL_TEST_TIMEOUT_MS);

  it("times out an AUTH LOGIN exchange that stalls midway", async () => {
    const { result } = await run(config(), { authMechanisms: ["LOGIN"], actions: { auth_login_pass: "stall" } });
    expect(result).toEqual({ kind: "timeout", step: "auth", limit: "step" });
  }, STALL_TEST_TIMEOUT_MS);

  it("gives up on a connect that never completes without waiting for close()", async () => {
    const server = new FakeSmtpServer({ connect: "hang" });
    const started = Date.now();
    const result = await sendOverSmtp(input(config()), { connect: server.connector, timeouts: FAST });
    expect(result).toEqual({ kind: "timeout", step: "connect", limit: "step" });
    // close() on this socket never settles, as on a blackholed connect.
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(server.closes).toBe(1);
  }, STALL_TEST_TIMEOUT_MS);

  it("enforces the overall deadline across slow but answering steps", async () => {
    const server = new FakeSmtpServer({ delayMs: 60 });
    const result = await sendOverSmtp(input(config()), {
      connect: server.connector,
      timeouts: { ...FAST, stepMs: 150, totalMs: 250 },
    });
    expect(result.kind).toBe("timeout");
    expect(result).toMatchObject({ limit: "overall" });
  }, STALL_TEST_TIMEOUT_MS);
});

describe("connection failures", () => {
  it("reports a refused connection as unreachable", async () => {
    const { result } = await run(config(), { connect: "refuse" });
    expect(result).toEqual({ kind: "unreachable" });
  });

  it("closes a connected socket that the session cannot be built on, without waiting for close()", async () => {
    let closes = 0;
    const socket = {
      readable: {
        getReader(): never {
          throw new Error("stream already locked");
        },
      },
      writable: { getWriter: (): never => { throw new Error("stream already locked"); } },
      opened: Promise.resolve(),
      // Never settles, as on a blackholed connect: awaiting it would hang.
      close: (): Promise<void> => {
        closes += 1;
        return new Promise<void>(() => undefined);
      },
      startTls: (): never => { throw new Error("not used"); },
    } as unknown as ReturnType<SmtpConnector>;
    const result = await sendOverSmtp(input(config()), { connect: () => socket, timeouts: FAST });
    expect(result).toEqual({ kind: "unreachable" });
    expect(closes).toBe(1);
  }, STALL_TEST_TIMEOUT_MS);

  it("reports a connect() that throws as unreachable", async () => {
    const { result } = await run(config(), { connect: "throw" });
    expect(result).toEqual({ kind: "unreachable" });
  });

  it.each<[FakeStep, SmtpStep]>([
    ["banner", "banner"],
    ["ehlo", "ehlo"],
    ["mail", "mail_from"],
    ["rcpt", "rcpt_to"],
    ["data", "data"],
    ["data_end", "data_end"],
  ])("reports a server that hangs up at %s", async (drop, step) => {
    const { result } = await run(config(), { actions: { [drop]: "drop" } });
    expect(result).toEqual({ kind: "protocol_error", step, problem: "connection_closed" });
  });

  it("reports a hang-up right after STARTTLS as a TLS failure", async () => {
    const { result } = await run(config(), { actions: { ehlo_tls: "drop" } });
    expect(result).toEqual({ kind: "tls_failed", reason: "handshake_failed", code: null });
  });
});

describe("hostile replies", () => {
  it.each([
    ["not a reply at all", "hello there"],
    ["a reply with a letter in the code", "2x0 ok"],
    ["a 1xx reply", "150 wait"],
    ["a code with no separator", "250ok"],
    ["a reply that changes code mid-way", "250-first\n251 second"],
    ["binary junk", "\u0000\u0001\u0002"],
  ])("rejects %s as malformed", async (_label, reply) => {
    const { result } = await run(config(), { actions: { banner: reply } });
    expect(result).toEqual({ kind: "protocol_error", step: "banner", problem: "malformed_reply" });
  });

  it("stops reading a reply line that never ends", async () => {
    const { result } = await run(config(), { actions: { banner: { raw: `220 ${"A".repeat(5_000)}` } } });
    expect(result).toEqual({ kind: "protocol_error", step: "banner", problem: "reply_too_large" });
  });

  it("stops reading an endless multi-line reply", async () => {
    const lines = Array.from({ length: 200 }, (_, index) => `250-line ${index}`).join("\n");
    const { result } = await run(config(), { actions: { ehlo: lines } });
    expect(result).toEqual({ kind: "protocol_error", step: "ehlo", problem: "reply_too_large" });
  });

  it("stops reading a reply whose lines add up past the byte limit", async () => {
    const line = `250-${"B".repeat(900)}`;
    const lines = Array.from({ length: 30 }, () => line).join("\n");
    const { result } = await run(config(), { actions: { ehlo: lines } });
    expect(result).toEqual({ kind: "protocol_error", step: "ehlo", problem: "reply_too_large" });
  });

  it("accepts a reply whose line ends in a bare LF", async () => {
    const { result } = await run(config(), { actions: { banner: { raw: "220 hello\n" } } });
    expect(result.kind).toBe("sent");
  });
});

describe("secrets", () => {
  it("never puts the password, the username, or the recipient in a failure result", async () => {
    const scenarios: FakeSmtpOptions[] = [
      { actions: { auth: "535 bad" } },
      { actions: { rcpt: "550 nope" } },
      { actions: { banner: "garbage" } },
      { tlsHandshakeFails: true },
    ];
    for (const options of scenarios) {
      const { result } = await run(config({ credentials: { username: "svc-account", password: "hunter2-secret" } }), options);
      const text = JSON.stringify(result);
      expect(text).not.toContain("hunter2");
      expect(text).not.toContain("svc-account");
      expect(text).not.toContain("ada@example.com");
    }
  });
});
