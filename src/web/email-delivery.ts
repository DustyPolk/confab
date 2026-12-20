import type { EmailFailureReason } from "../shared/api";

export interface EmailFailureText {
  /** What went wrong, in one sentence. */
  summary: string;
  /** What the operator should check first. Names the settings, never their values. */
  hint: string;
}

export function describeEmailFailure(reason: EmailFailureReason): EmailFailureText {
  switch (reason) {
    case "auth_failed":
      return {
        summary: "The mail server rejected the sign-in.",
        hint: "Check SMTP_USERNAME and SMTP_PASSWORD in the env file, then restart Confab.",
      };
    case "tls_failed":
      return {
        summary: "A secure connection to the mail server could not be set up.",
        hint: "Check that SMTP_SECURITY matches SMTP_PORT (starttls for 587, tls for 465), and that the server's certificate is valid for SMTP_HOST and issued by a public certificate authority.",
      };
    case "unreachable":
      return {
        summary: "Confab could not connect to the mail server.",
        hint: "Check SMTP_HOST and SMTP_PORT, that the host name resolves to a public address, and that this deployment is allowed to reach it.",
      };
    case "timeout":
      return {
        summary: "The mail server did not answer in time.",
        hint: "Check SMTP_HOST and SMTP_PORT, and that a firewall is not silently dropping the connection.",
      };
    case "recipient_rejected":
      return {
        summary: "The mail server refused the recipient address.",
        hint: "Check the address. If it is right, the mail server may not accept mail for it.",
      };
    case "temporary_failure":
      return {
        summary: "The mail server asked Confab to try again later.",
        hint: "Wait a few minutes and send again. If it keeps happening, check the mail server's status and its sending limits.",
      };
    case "server_rejected":
      return {
        summary: "The mail server refused the message.",
        hint: "Check that MAIL_FROM is an address the mail server lets this account send from.",
      };
    case "protocol_error":
      return {
        summary: "The mail server answered with something Confab could not understand.",
        hint: "Check that SMTP_PORT is a mail submission port (587 or 465), not a web or database port.",
      };
    case "invalid_message":
      return {
        summary: "The message was refused before it was sent.",
        hint: "Check the address for unusual characters.",
      };
    case "busy":
      return {
        summary: "Confab is already sending several emails.",
        hint: "Wait a minute and send again, or copy the link and share it by hand.",
      };
    case "internal_error":
      return {
        summary: "Something went wrong inside Confab.",
        hint: "Check the server logs.",
      };
  }
}
