/**
 * Data shapes for outbound email. Everything else in `src/worker/mail/` is
 * written against these types. See ADR 0008.
 */

/** How the connection to the mail host is secured. There is no plaintext mode. */
export type MailSecurity = "starttls" | "tls";

export interface MailCredentials {
  readonly username: string;
  readonly password: string;
}

/** The `From` identity: a bare addr-spec plus an optional display name. */
export interface MailSender {
  readonly address: string;
  readonly name: string | null;
}

/**
 * Validated SMTP submission settings. Only exists when email is on, so a
 * `MailConfig` in hand always means a host and a sender are both known.
 */
export interface MailConfig {
  /** DNS name of the submission server. Never an IP address, so the certificate can be verified by name. */
  readonly host: string;
  readonly port: number;
  readonly security: MailSecurity;
  /** `null` for a relay that does not require authentication. */
  readonly credentials: MailCredentials | null;
  readonly from: MailSender;
}

/** One message to one recipient. Every field is validated again when the message is built. */
export interface OutboundMessage {
  /** A single addr-spec such as `ada@example.com`. */
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly html: string;
}

/** The point in the SMTP conversation where something happened. */
export type SmtpStep =
  | "connect"
  | "banner"
  | "ehlo"
  | "starttls"
  | "tls"
  | "auth"
  | "mail_from"
  | "rcpt_to"
  | "data"
  | "data_end";

/** The field of an `OutboundMessage` (or the sender) that failed validation. */
export type InvalidMessageField = "to" | "from" | "subject" | "text" | "html" | "message";

/**
 * The outcome of one send. `send()` never throws and never retries: callers
 * decide what each outcome means. Only `kind` and the small fields below are
 * meant for logs; none of them can carry a credential or a message body.
 */
export type SendResult =
  /** The server accepted the message for delivery (final `250`). */
  | { readonly kind: "sent"; readonly messageId: string }
  /** The server answered a step with a reply that is not the expected success. `4xx` is transient, `5xx` permanent. */
  | { readonly kind: "rejected"; readonly step: SmtpStep; readonly code: number }
  /**
   * No connection was made. Refused, unknown host, a launch policy that
   * blocks private addresses, and an implicit-TLS handshake failure all look
   * the same to the Worker, so they share this result.
   */
  | { readonly kind: "unreachable" }
  /** A step, or the overall deadline, ran out. */
  | { readonly kind: "timeout"; readonly step: SmtpStep; readonly limit: "step" | "overall" }
  /**
   * TLS was required and could not be established. Nothing was authenticated
   * or sent. `refused` carries the server's reply code to `STARTTLS`.
   */
  | {
      readonly kind: "tls_failed";
      readonly reason: "starttls_not_offered" | "starttls_refused" | "handshake_failed";
      readonly code: number | null;
    }
  /** The server did not accept the credentials, or offers no mechanism Confab supports. */
  | {
      readonly kind: "auth_failed";
      readonly reason: "not_offered" | "rejected";
      readonly code: number | null;
    }
  /** The server broke the protocol: it hung up, sent garbage, or sent more than the Worker will buffer. */
  | {
      readonly kind: "protocol_error";
      readonly step: SmtpStep;
      readonly problem: "connection_closed" | "malformed_reply" | "reply_too_large";
    }
  /** The message was refused before any connection, for example a header-injection attempt. */
  | { readonly kind: "invalid_message"; readonly field: InvalidMessageField };

/** Email is off. There is nothing to send with, so callers must branch on `enabled`. */
export interface DisabledMailer {
  readonly enabled: false;
}

/** Per-send settings. A caller that is waiting on the result sets a shorter budget than the default. */
export interface SendOptions {
  /** Total time for the whole conversation, in milliseconds. Defaults to the mailer's own limit. */
  readonly deadlineMs?: number;
}

export interface EnabledMailer {
  readonly enabled: true;
  /** The bare sender address, safe to show an operator. */
  readonly fromAddress: string;
  send(message: OutboundMessage, options?: SendOptions): Promise<SendResult>;
}

/**
 * Either email is on or it is off, and the compiler forces a caller to check
 * which before it can call `send`.
 */
export type Mailer = DisabledMailer | EnabledMailer;
