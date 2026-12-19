import { afterEach, describe, expect, it, vi } from "vitest";

import type { ConfigEnv } from "../../src/worker/config";
import { hasInvalidMailConfiguration, resolutionFor } from "../../src/worker/mail/resolution";

function envOf(values: Partial<ConfigEnv>): ConfigEnv {
  return { APP_URL: "https://chat.example.com", ...values } as ConfigEnv;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the mail startup guard", () => {
  it("is quiet for a deployment with no email settings, and for a valid one", () => {
    expect(hasInvalidMailConfiguration(envOf({}))).toBe(false);
    expect(
      hasInvalidMailConfiguration(envOf({ SMTP_HOST: "smtp.example.com", MAIL_FROM: "ops@example.com" })),
    ).toBe(false);
  });

  it("flags an invalid configuration", () => {
    expect(hasInvalidMailConfiguration(envOf({ SMTP_HOST: "smtp.example.com" }))).toBe(true);
    const resolution = resolutionFor(envOf({ SMTP_HOST: "smtp.example.com" }));
    expect(resolution.ok).toBe(false);
  });

  it("validates once per isolate: the first answer for an env stands, and the log line is written once", () => {
    const written = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const env = envOf({ SMTP_HOST: "smtp.example.com" });

    expect(hasInvalidMailConfiguration(env)).toBe(true);
    // Bindings cannot change inside an isolate, so a changed object proves the result was not recomputed.
    env.MAIL_FROM = "ops@example.com";
    for (let request = 0; request < 5; request += 1) {
      expect(hasInvalidMailConfiguration(env)).toBe(true);
    }
    expect(resolutionFor(env).ok).toBe(false);

    const lines = written.mock.calls.map((call) => String(call[0])).filter((line) => line.includes("mail configuration invalid"));
    expect(lines).toHaveLength(1);
  });
});
