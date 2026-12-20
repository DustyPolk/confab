import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:sockets", () => ({ connect: () => { throw new Error("no socket in this test"); } }));

import type { Env } from "../../../src/worker/env";
import { sendGate } from "../../../src/worker/mail/send-gate";
import { handlePasswordResetRequest } from "../../../src/worker/routes/password-reset-request";

type RequestStatus = "rate_limited" | "no_active_member";

/**
 * A Workspace whose read-only check says a mail will go out and whose write
 * then disagrees, which is what a concurrent request for the same address
 * that won the race looks like.
 */
function contextWhereTheWriteDisagrees(status: RequestStatus): { ctx: ExecutionContext; settled: () => Promise<void> } {
  const pending: Promise<unknown>[] = [];
  const workspace = {
    throttlePasswordResetRequest: () => Promise.resolve({ status: "allowed" }),
    checkPasswordResetRequest: () => Promise.resolve({ status: "will_send" }),
    requestPasswordReset: () => Promise.resolve({ status }),
  };
  const ctx = {
    waitUntil: (promise: Promise<unknown>) => {
      pending.push(promise);
    },
    exports: { Workspace: { getByName: () => workspace } },
  } as unknown as ExecutionContext;
  return { ctx, settled: async () => void (await Promise.all(pending)) };
}

const env = {
  APP_URL: "https://chat.example.com",
  SMTP_HOST: "smtp.example.com",
  MAIL_FROM: "chat@example.com",
} as unknown as Env;

function resetRequest(): Request {
  return new Request("https://chat.example.com/api/password-resets/request", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "ada@example.com" }),
  });
}

describe("POST /api/password-resets/request", () => {
  it.each<RequestStatus>(["rate_limited", "no_active_member"])(
    "frees its send slot when the write answers %s after the check said a mail would go out",
    async (status) => {
      const before = sendGate.inFlight;
      const { ctx, settled } = contextWhereTheWriteDisagrees(status);

      const response = await handlePasswordResetRequest({ request: resetRequest(), env, ctx, params: {} } as never);
      expect(response.status).toBe(202);
      await settled();

      expect(sendGate.inFlight).toBe(before);
    },
  );
});
