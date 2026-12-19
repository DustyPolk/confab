/**
 * Resolves the optional email settings from deployment configuration.
 *
 * Email is on only when `SMTP_HOST` and `MAIL_FROM` are both set. Any partial
 * or invalid combination is a startup error. The error text names settings
 * and never repeats a value, so a password pasted into the wrong setting
 * cannot reach a log.
 */
import { hasControlCharacter, isDnsName, parseSender } from "./address";
import type { MailConfig, MailSecurity } from "./types";

/** The settings the mail module reads. Declared on `ConfigEnv` in `../config.ts`. */
export interface MailEnv {
  /** Submission server DNS name. With `MAIL_FROM`, turns email on. */
  SMTP_HOST?: string;
  /** Submission port (default 587 for `starttls`, 465 for `tls`). */
  SMTP_PORT?: string;
  /** `starttls` (default) or `tls`. */
  SMTP_SECURITY?: string;
  /** Username for SMTP authentication. Set together with `SMTP_PASSWORD`. */
  SMTP_USERNAME?: string;
  /** Password for SMTP authentication. Never logged and never returned by the API. */
  SMTP_PASSWORD?: string;
  /** Sender: `ops@example.com` or `Confab <ops@example.com>`. With `SMTP_HOST`, turns email on. */
  MAIL_FROM?: string;
}

export type MailSettingName = keyof MailEnv;

export type MailConfigIssue =
  | "set_but_email_off"
  | "host_without_from"
  | "from_without_host"
  | "host_not_dns_name"
  | "port_invalid"
  | "port_security_mismatch"
  | "security_invalid"
  | "from_invalid"
  | "username_without_password"
  | "password_without_username"
  | "credentials_invalid";

export interface MailConfigProblem {
  readonly setting: MailSettingName;
  readonly issue: MailConfigIssue;
}

const ISSUE_TEXT: Record<MailConfigIssue, string> = {
  set_but_email_off:
    "is set but email is off. Set both SMTP_HOST and MAIL_FROM to turn email on, or remove every SMTP_* and MAIL_FROM setting",
  host_without_from: "is set, so MAIL_FROM must be set too",
  from_without_host: "is set, so SMTP_HOST must be set too",
  host_not_dns_name:
    "must be a DNS name such as smtp.example.com, not an IP address or a URL, so the server certificate can be checked by name",
  port_invalid: "must be a port number from 1 to 65535",
  port_security_mismatch:
    "does not match SMTP_SECURITY: port 465 is for implicit TLS (SMTP_SECURITY=tls) and port 587 is for STARTTLS (SMTP_SECURITY=starttls)",
  security_invalid: "must be starttls or tls. There is no plaintext mode",
  from_invalid: "must be one address, such as ops@example.com or Confab <ops@example.com>",
  username_without_password: "is set, so SMTP_PASSWORD must be set too",
  password_without_username: "is set, so SMTP_USERNAME must be set too",
  credentials_invalid: "must be 1 to 255 characters with no control characters",
};

/** Fixed sentence for one problem. Built only from setting names and the table above. */
export function describeMailConfigProblem(problem: MailConfigProblem): string {
  return `${problem.setting} ${ISSUE_TEXT[problem.issue]}.`;
}

export type MailConfigResolution =
  | {
      readonly ok: true;
      /** `null` means email is off. */
      readonly config: MailConfig | null;
    }
  | { readonly ok: false; readonly problems: readonly MailConfigProblem[] };

/** Thrown when a request meets an invalid email configuration. */
export class MailConfigurationError extends Error {
  readonly problems: readonly MailConfigProblem[];

  constructor(problems: readonly MailConfigProblem[]) {
    super(problems.map(describeMailConfigProblem).join(" "));
    this.name = "ConfigurationError";
    this.problems = problems;
  }
}

const SETTINGS: readonly MailSettingName[] = [
  "SMTP_HOST",
  "SMTP_PORT",
  "SMTP_SECURITY",
  "SMTP_USERNAME",
  "SMTP_PASSWORD",
  "MAIL_FROM",
];

const DEFAULT_PORT: Record<MailSecurity, number> = { starttls: 587, tls: 465 };

/** The well-known port of the other mode. A server there waits for the wrong handshake, so the client stalls to a timeout. */
const MISMATCHED_PORT: Record<MailSecurity, number> = { starttls: 465, tls: 587 };

function present(value: string | undefined): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function validCredential(value: string): boolean {
  return value.length >= 1 && value.length <= 255 && !hasControlCharacter(value);
}

/** Reads and validates every email setting at once, so one run reports every problem. */
export function resolveMailConfig(env: MailEnv): MailConfigResolution {
  const problems: MailConfigProblem[] = [];
  const problem = (setting: MailSettingName, issue: MailConfigIssue): void => {
    problems.push({ setting, issue });
  };

  const hostSet = present(env.SMTP_HOST);
  const fromSet = present(env.MAIL_FROM);

  if (!hostSet && !fromSet) {
    for (const setting of SETTINGS) {
      if (present(env[setting])) {
        problem(setting, "set_but_email_off");
      }
    }
    return problems.length === 0 ? { ok: true, config: null } : { ok: false, problems };
  }
  if (!hostSet) {
    problem("MAIL_FROM", "from_without_host");
  }
  if (!fromSet) {
    problem("SMTP_HOST", "host_without_from");
  }

  const host = hostSet ? (env.SMTP_HOST ?? "").trim() : "";
  if (hostSet && !isDnsName(host)) {
    problem("SMTP_HOST", "host_not_dns_name");
  }

  const securityRaw = present(env.SMTP_SECURITY) ? (env.SMTP_SECURITY ?? "").trim().toLowerCase() : "starttls";
  const security: MailSecurity | null =
    securityRaw === "starttls" || securityRaw === "tls" ? securityRaw : null;
  if (security === null) {
    problem("SMTP_SECURITY", "security_invalid");
  }

  let port: number | null = DEFAULT_PORT[security ?? "starttls"];
  if (present(env.SMTP_PORT)) {
    const raw = (env.SMTP_PORT ?? "").trim();
    port = /^[0-9]{1,5}$/.test(raw) && Number(raw) >= 1 && Number(raw) <= 65_535 ? Number(raw) : null;
    if (port === null) {
      problem("SMTP_PORT", "port_invalid");
    }
  }

  if (port !== null && security !== null && port === MISMATCHED_PORT[security]) {
    problem("SMTP_PORT", "port_security_mismatch");
  }

  const from = fromSet ? parseSender(env.MAIL_FROM ?? "") : null;
  if (fromSet && from === null) {
    problem("MAIL_FROM", "from_invalid");
  }

  const usernameSet = present(env.SMTP_USERNAME);
  // This module never trims a password: it may legitimately start or end with a
  // space. workerd's `--env-file` parser does trim an unquoted value, and cuts
  // it at `#`, so a password with either must be double-quoted in the env file.
  const passwordSet = typeof env.SMTP_PASSWORD === "string" && env.SMTP_PASSWORD.length > 0;
  const username = usernameSet ? (env.SMTP_USERNAME ?? "").trim() : "";
  const password = passwordSet ? (env.SMTP_PASSWORD ?? "") : "";
  if (usernameSet && !passwordSet) {
    problem("SMTP_USERNAME", "username_without_password");
  }
  if (passwordSet && !usernameSet) {
    problem("SMTP_PASSWORD", "password_without_username");
  }
  if (usernameSet && !validCredential(username)) {
    problem("SMTP_USERNAME", "credentials_invalid");
  }
  if (passwordSet && !validCredential(password)) {
    problem("SMTP_PASSWORD", "credentials_invalid");
  }

  if (problems.length > 0 || security === null || port === null || from === null) {
    return { ok: false, problems };
  }
  return {
    ok: true,
    config: {
      host,
      port,
      security,
      credentials: usernameSet && passwordSet ? { username, password } : null,
      from,
    },
  };
}
