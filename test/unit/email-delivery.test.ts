import { describe, expect, it } from "vitest";

import type { EmailFailureReason } from "../../src/shared/api";
import { describeEmailFailure } from "../../src/web/email-delivery";

const REASONS: readonly EmailFailureReason[] = [
  "auth_failed",
  "tls_failed",
  "unreachable",
  "timeout",
  "recipient_rejected",
  "server_rejected",
  "protocol_error",
  "invalid_message",
  "internal_error",
];

describe("describeEmailFailure", () => {
  it.each(REASONS)("gives %s a sentence and a first thing to check", (reason) => {
    const text = describeEmailFailure(reason);
    expect(text.summary).toMatch(/[.]$/);
    expect(text.hint).toMatch(/[.]$/);
    expect(text.summary.length).toBeGreaterThan(10);
    expect(text.hint.length).toBeGreaterThan(10);
  });

  it("points the common failures at the setting to check", () => {
    expect(describeEmailFailure("auth_failed").hint).toContain("SMTP_USERNAME");
    expect(describeEmailFailure("auth_failed").hint).toContain("SMTP_PASSWORD");
    expect(describeEmailFailure("tls_failed").hint).toContain("SMTP_SECURITY");
    expect(describeEmailFailure("unreachable").hint).toContain("SMTP_HOST");
    expect(describeEmailFailure("timeout").hint).toContain("SMTP_PORT");
  });
});
