import type { EmailDelivery } from "../../shared/api";
import type { SendResult } from "./types";

/**
 * Turns the mail module's `SendResult` into the typed outcome the API returns
 * to an Admin. Only the failure category survives: reply codes, steps, and any
 * server text stay in the Worker (the log gets `kind` and the step), so a
 * response can never echo what a mail server said.
 */
export function toEmailDelivery(result: SendResult): EmailDelivery {
  switch (result.kind) {
    case "sent":
      return { status: "sent" };
    case "unreachable":
      return { status: "failed", reason: "unreachable" };
    case "timeout":
      return { status: "failed", reason: "timeout" };
    case "tls_failed":
      return { status: "failed", reason: "tls_failed" };
    case "auth_failed":
      return { status: "failed", reason: "auth_failed" };
    case "rejected":
      return {
        status: "failed",
        reason: result.step === "rcpt_to" ? "recipient_rejected" : "server_rejected",
      };
    case "protocol_error":
      return { status: "failed", reason: "protocol_error" };
    case "invalid_message":
      return { status: "failed", reason: "invalid_message" };
  }
}
