import { describe, expect, it } from "vitest";

import {
  describeMailConfigProblem,
  resolveMailConfig,
  type MailConfigProblem,
  type MailEnv,
} from "../../src/worker/mail/config";

function problemsOf(env: MailEnv): MailConfigProblem[] {
  const resolution = resolveMailConfig(env);
  if (resolution.ok) {
    throw new Error("expected a configuration problem");
  }
  return [...resolution.problems];
}

describe("resolveMailConfig", () => {
  it("is off, with no problems, when nothing is set", () => {
    expect(resolveMailConfig({})).toEqual({ ok: true, config: null });
  });

  it("treats blank values (an empty line in the env file) as unset", () => {
    expect(
      resolveMailConfig({
        SMTP_HOST: "",
        SMTP_PORT: "  ",
        SMTP_SECURITY: "",
        SMTP_USERNAME: "",
        SMTP_PASSWORD: "",
        MAIL_FROM: "",
      }),
    ).toEqual({ ok: true, config: null });
  });

  it("turns email on with just a host and a sender, defaulting to STARTTLS on 587 with no credentials", () => {
    expect(resolveMailConfig({ SMTP_HOST: "smtp.example.com", MAIL_FROM: "ops@example.com" })).toEqual({
      ok: true,
      config: {
        host: "smtp.example.com",
        port: 587,
        security: "starttls",
        credentials: null,
        from: { address: "ops@example.com", name: null },
      },
    });
  });

  it("reads every setting", () => {
    expect(
      resolveMailConfig({
        SMTP_HOST: " smtp.example.com ",
        SMTP_PORT: "2587",
        SMTP_SECURITY: "TLS",
        SMTP_USERNAME: " apikey ",
        SMTP_PASSWORD: " s3cret ",
        MAIL_FROM: "Confab <ops@example.com>",
      }),
    ).toEqual({
      ok: true,
      config: {
        host: "smtp.example.com",
        port: 2587,
        security: "tls",
        credentials: { username: "apikey", password: " s3cret " },
        from: { address: "ops@example.com", name: "Confab" },
      },
    });
  });

  it("defaults the port to 465 for implicit TLS", () => {
    const resolution = resolveMailConfig({ SMTP_HOST: "smtp.example.com", MAIL_FROM: "ops@example.com", SMTP_SECURITY: "tls" });
    expect(resolution.ok && resolution.config?.port).toBe(465);
  });

  it.each([
    [{ SMTP_HOST: "smtp.example.com" }, [{ setting: "SMTP_HOST", issue: "host_without_from" }]],
    [{ MAIL_FROM: "ops@example.com" }, [{ setting: "MAIL_FROM", issue: "from_without_host" }]],
    [
      { SMTP_PORT: "25", SMTP_USERNAME: "u" },
      [
        { setting: "SMTP_PORT", issue: "set_but_email_off" },
        { setting: "SMTP_USERNAME", issue: "set_but_email_off" },
      ],
    ],
    [
      { SMTP_HOST: "smtp.example.com", MAIL_FROM: "ops@example.com", SMTP_USERNAME: "u" },
      [{ setting: "SMTP_USERNAME", issue: "username_without_password" }],
    ],
    [
      { SMTP_HOST: "smtp.example.com", MAIL_FROM: "ops@example.com", SMTP_PASSWORD: "p" },
      [{ setting: "SMTP_PASSWORD", issue: "password_without_username" }],
    ],
  ] satisfies [MailEnv, MailConfigProblem[]][])("rejects the partial combination %j", (env, expected) => {
    expect(problemsOf(env)).toEqual(expected);
  });

  const base = { SMTP_HOST: "smtp.example.com", MAIL_FROM: "ops@example.com" } as const;

  it.each([
    ["an IPv4 address", "192.0.2.10"],
    ["a loopback IP", "127.0.0.1"],
    ["an IPv6 literal", "[2001:db8::1]"],
    ["a URL", "smtp://smtp.example.com"],
    ["a host with a port", "smtp.example.com:587"],
    ["a host with a space", "smtp .example.com"],
    ["a host with a path", "smtp.example.com/x"],
    ["a leading hyphen label", "-smtp.example.com"],
  ])("rejects SMTP_HOST as %s", (_label, host) => {
    expect(problemsOf({ ...base, SMTP_HOST: host })).toEqual([{ setting: "SMTP_HOST", issue: "host_not_dns_name" }]);
  });

  it.each(["0", "65536", "-1", "58 7", "587.5", "abc", "1e3", "0x10"])("rejects SMTP_PORT %j", (port) => {
    expect(problemsOf({ ...base, SMTP_PORT: port })).toEqual([{ setting: "SMTP_PORT", issue: "port_invalid" }]);
  });

  it.each([
    ["465", "starttls"],
    ["587", "tls"],
  ])("rejects port %s with SMTP_SECURITY %s, which waits for a banner that never comes", (port, security) => {
    const problems = problemsOf({ ...base, SMTP_PORT: port, SMTP_SECURITY: security });
    expect(problems).toEqual([{ setting: "SMTP_PORT", issue: "port_security_mismatch" }]);
    const sentence = describeMailConfigProblem(problems[0] as MailConfigProblem);
    expect(sentence).toContain("SMTP_PORT");
    expect(sentence).toContain("SMTP_SECURITY");
  });

  it.each([
    ["465", "tls"],
    ["587", "starttls"],
    ["25", "starttls"],
    ["25", "tls"],
    ["2465", "starttls"],
    ["2587", "tls"],
  ])("allows port %s with SMTP_SECURITY %s", (port, security) => {
    expect(resolveMailConfig({ ...base, SMTP_PORT: port, SMTP_SECURITY: security }).ok).toBe(true);
  });

  it.each(["none", "plain", "ssl", "false", "STARTTLS-OPTIONAL"])("rejects SMTP_SECURITY %j: there is no plaintext mode", (value) => {
    expect(problemsOf({ ...base, SMTP_SECURITY: value })).toEqual([{ setting: "SMTP_SECURITY", issue: "security_invalid" }]);
  });

  it.each(["Confab", "a@b", "Confab <a@b.test>, <c@d.test>", "x@y.test\r\nBcc: z@y.test"])(
    "rejects MAIL_FROM %j",
    (from) => {
      expect(problemsOf({ ...base, MAIL_FROM: from })).toEqual([{ setting: "MAIL_FROM", issue: "from_invalid" }]);
    },
  );

  it("rejects control characters and over-long credentials", () => {
    expect(problemsOf({ ...base, SMTP_USERNAME: "u\u0000x", SMTP_PASSWORD: "p" })).toEqual([
      { setting: "SMTP_USERNAME", issue: "credentials_invalid" },
    ]);
    expect(problemsOf({ ...base, SMTP_USERNAME: "u", SMTP_PASSWORD: "p\r\nQUIT" })).toEqual([
      { setting: "SMTP_PASSWORD", issue: "credentials_invalid" },
    ]);
    expect(problemsOf({ ...base, SMTP_USERNAME: "u", SMTP_PASSWORD: "p".repeat(256) })).toEqual([
      { setting: "SMTP_PASSWORD", issue: "credentials_invalid" },
    ]);
  });

  it("reports every problem at once", () => {
    expect(
      problemsOf({ SMTP_HOST: "10.0.0.1", MAIL_FROM: "nope", SMTP_PORT: "x", SMTP_SECURITY: "none" }).map((p) => p.setting),
    ).toEqual(["SMTP_HOST", "SMTP_SECURITY", "SMTP_PORT", "MAIL_FROM"]);
  });

  it("never repeats a setting value in a problem message", () => {
    const secrets = ["hunter2-pass", "svc-user-name", "10.9.8.7", "not-an-address-secret"];
    const messages = problemsOf({
      SMTP_HOST: secrets[2],
      SMTP_PORT: secrets[0],
      SMTP_SECURITY: secrets[0],
      SMTP_USERNAME: secrets[1],
      MAIL_FROM: secrets[3],
      SMTP_PASSWORD: `${secrets[0]}\u0000`,
    }).map(describeMailConfigProblem);
    expect(messages.length).toBeGreaterThan(3);
    for (const message of messages) {
      for (const secret of secrets) {
        expect(message).not.toContain(secret);
      }
    }
  });
});
