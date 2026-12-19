import { describe, expect, it } from "vitest";

import type { EmailDelivery } from "../../src/shared/api";
import { toEmailDelivery } from "../../src/worker/mail/outcome";
import type { SendResult } from "../../src/worker/mail/types";

const CASES: ReadonlyArray<readonly [string, SendResult, EmailDelivery]> = [
  ["sent", { kind: "sent", messageId: "<abc@chat.example.com>" }, { status: "sent" }],
  ["unreachable", { kind: "unreachable" }, { status: "failed", reason: "unreachable" }],
  ["a step timeout", { kind: "timeout", step: "banner", limit: "step" }, { status: "failed", reason: "timeout" }],
  ["an overall timeout", { kind: "timeout", step: "data", limit: "overall" }, { status: "failed", reason: "timeout" }],
  [
    "STARTTLS not offered",
    { kind: "tls_failed", reason: "starttls_not_offered", code: null },
    { status: "failed", reason: "tls_failed" },
  ],
  [
    "a failed handshake",
    { kind: "tls_failed", reason: "handshake_failed", code: null },
    { status: "failed", reason: "tls_failed" },
  ],
  [
    "rejected credentials",
    { kind: "auth_failed", reason: "rejected", code: 535 },
    { status: "failed", reason: "auth_failed" },
  ],
  [
    "no login mechanism offered",
    { kind: "auth_failed", reason: "not_offered", code: null },
    { status: "failed", reason: "auth_failed" },
  ],
  [
    "a refused recipient",
    { kind: "rejected", step: "rcpt_to", code: 550 },
    { status: "failed", reason: "recipient_rejected" },
  ],
  [
    "a refused sender",
    { kind: "rejected", step: "mail_from", code: 553 },
    { status: "failed", reason: "server_rejected" },
  ],
  [
    "a refused message",
    { kind: "rejected", step: "data_end", code: 554 },
    { status: "failed", reason: "server_rejected" },
  ],
  [
    "a refusal at the banner",
    { kind: "rejected", step: "banner", code: 554 },
    { status: "failed", reason: "server_rejected" },
  ],
  [
    "a dropped connection",
    { kind: "protocol_error", step: "ehlo", problem: "connection_closed" },
    { status: "failed", reason: "protocol_error" },
  ],
  ["an invalid message", { kind: "invalid_message", field: "subject" }, { status: "failed", reason: "invalid_message" }],
];

describe("toEmailDelivery", () => {
  it.each(CASES)("maps %s", (_label, result, expected) => {
    expect(toEmailDelivery(result)).toEqual(expected);
  });

  it("covers every SendResult kind", () => {
    const covered = new Set(CASES.map(([, result]) => result.kind));
    expect([...covered].sort()).toEqual(
      ["auth_failed", "invalid_message", "protocol_error", "rejected", "sent", "timeout", "tls_failed", "unreachable"],
    );
  });

  it("never carries a code, a step, or any server text into the outcome", () => {
    for (const [, result] of CASES) {
      expect(JSON.stringify(toEmailDelivery(result))).not.toMatch(/\d{3}|step|banner|rcpt|535/);
    }
  });
});
