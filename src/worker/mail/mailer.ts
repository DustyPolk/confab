import { addressDomain, isDnsName } from "./address";
import { buildMessage } from "./message";
import { sendOverSmtp, type SmtpConnector, type SmtpTimeouts } from "./smtp";
import type { MailConfig, Mailer, OutboundMessage, SendOptions, SendResult } from "./types";

export interface MailerDeps {
  readonly connect: SmtpConnector;
  /** The configured `APP_URL` origin, or null when it is unusable. Its host names this server in `EHLO` and `Message-ID`. */
  readonly appOrigin: string | null;
  readonly timeouts?: Partial<SmtpTimeouts>;
  /** Injectable for tests. */
  readonly now?: () => Date;
  /** Injectable for tests: returns 8 to 64 `[A-Za-z0-9]` characters. */
  readonly randomToken?: () => string;
}

const DISABLED: Mailer = { enabled: false };

function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The `APP_URL` host when it is a DNS name, otherwise the sender's domain. */
function identityDomain(config: MailConfig, appOrigin: string | null): string {
  if (appOrigin !== null) {
    try {
      const { hostname } = new URL(appOrigin);
      if (isDnsName(hostname)) {
        return hostname;
      }
    } catch {
      // fall through
    }
  }
  return addressDomain(config.from.address);
}

/**
 * Builds the mailer for a resolved configuration. `null` yields the disabled
 * mailer, so the "email is off" state is one value that callers must check,
 * not a flag read in several places.
 */
export function createMailer(config: MailConfig | null, deps: MailerDeps): Mailer {
  if (config === null) {
    return DISABLED;
  }
  const domain = identityDomain(config, deps.appOrigin);
  const now = deps.now ?? (() => new Date());
  const token = deps.randomToken ?? randomToken;
  return {
    enabled: true,
    fromAddress: config.from.address,
    async send(message: OutboundMessage, options?: SendOptions): Promise<SendResult> {
      const built = buildMessage({
        from: config.from,
        message,
        messageIdDomain: domain,
        now: now(),
        token: token(),
      });
      if (!built.ok) {
        return { kind: "invalid_message", field: built.field };
      }
      return sendOverSmtp(
        {
          config,
          clientName: domain,
          envelopeFrom: config.from.address,
          envelopeTo: message.to,
          data: built.raw,
          messageId: built.messageId,
        },
        {
          connect: deps.connect,
          timeouts: options?.deadlineMs === undefined ? deps.timeouts : { ...deps.timeouts, totalMs: options.deadlineMs },
        },
      );
    },
  };
}
