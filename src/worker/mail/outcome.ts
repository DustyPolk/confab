import type { EmailDelivery } from "../../shared/api";
import type { SendResult } from "./types";

/** A `4xx` reply means the server could not do it now and asks the sender to try again later. */
const isTemporary = (code: number | null): boolean => code !== null && code >= 400 && code < 500;

/**
 * Maps a send result to the outcome the API returns. Only the kind of failure
 * and whether it is temporary survive: never the step's wording, a code, or any
 * server text.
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
      return { status: "failed", reason: isTemporary(result.code) ? "temporary_failure" : "tls_failed" };
    case "auth_failed":
      return { status: "failed", reason: isTemporary(result.code) ? "temporary_failure" : "auth_failed" };
    case "rejected":
      if (isTemporary(result.code)) {
        return { status: "failed", reason: "temporary_failure" };
      }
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
