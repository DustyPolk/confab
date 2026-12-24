/**
 * Safe application logging for the Worker.
 *
 * Application logs are JSON lines written to stdout with `console.log`
 * (`console.warn`/`console.error` go to stderr, where workerd's plain-text
 * runtime logs live). The event builders only accept allowlisted metadata:
 * HTTP method, pathname, status, duration, error name, a safe check label, and
 * a fixed message. They never accept request/response headers, cookies, query
 * strings, request bodies, error messages, Attachment bytes, or Message
 * content, so passwords, session tokens, invite/reset tokens, and Message
 * bodies cannot reach the application logs by construction.
 */

import type { PushDeliveryReport } from "./push/send";
import { applyBaselineSecurityHeaders } from "./http-security";
import { describeMailConfigProblem, type MailConfigProblem } from "./mail/config";
import type { SendResult, SmtpStep } from "./mail/types";

export type LogLevel = "info" | "warn" | "error";

export interface RequestLogEvent {
  ts: string;
  level: LogLevel;
  event: "request";
  msg: "request completed";
  method: string;
  path: string;
  status: number;
  durationMs: number;
}

export type WorkspaceErrorMessage =
  | "workspace startup failed"
  | "workspace startup failed: database written by an unreleased Migration 18; reset the development database"
  | "attachment cleanup retry scheduled"
  | "avatar cleanup retry scheduled"
  | "attachment maintenance failed"
  | "reminders failed"
  | "scheduled message failed"
  | "first-run setup URL unavailable";

export type WorkspaceNamedError =
  | "AttachmentCleanupError"
  | "AvatarCleanupError"
  | "ConfigurationError";

export interface ErrorLogEvent {
  ts: string;
  level: "error";
  event: "error";
  msg: "request failed" | "health check failed" | WorkspaceErrorMessage;
  errorName: string;
  method?: string;
  path?: string;
  check?: string;
}

export interface SetupRequiredLogEvent {
  ts: string;
  level: "info";
  event: "setup";
  msg: "first-run setup required";
  setupUrl: string | null;
  setupToken: string;
}

export interface SetupCompletedLogEvent {
  ts: string;
  level: "info";
  event: "setup";
  msg: "workspace setup completed";
  workspaceId: string;
  adminUserId: string;
}

export type SetupLogEvent = SetupRequiredLogEvent | SetupCompletedLogEvent;

const SHARED_CLIENT_IP_KEY_WARNING =
  "TRUST_PROXY_CLIENT_IP is not true in production: every client shares one rate-limit bucket, so one client can lock everyone out of sign-in. Run workerd behind a proxy that overwrites X-Confab-Client-Ip and set TRUST_PROXY_CLIENT_IP=true.";

export interface ConfigWarningLogEvent {
  ts: string;
  level: "warn";
  event: "config";
  msg: typeof SHARED_CLIENT_IP_KEY_WARNING;
}

/**
 * Live Messages Search cannot find: their created_at is unreadable, or 1,024
 * Messages already share their search key block (see Migration 18).
 */
export interface UnsearchableMessagesLogEvent {
  ts: string;
  level: "warn";
  event: "search";
  msg: "messages not searchable";
  count: number;
}

/**
 * Migration 18's search index rebuild: progress at most every few seconds
 * and when it finishes (`done` of `total` Messages walked), and each failed
 * unit with the Message it stopped after and the one it was trying next.
 */
export type SearchIndexRebuildLogEvent =
  | {
      ts: string;
      level: "info";
      event: "search";
      msg: "search index rebuild progress" | "search index rebuild finished";
      done: number;
      total: number;
    }
  | {
      ts: string;
      level: "error";
      event: "search";
      msg: "search index rebuild failed";
      errorName: string;
      attempt: number;
      retryInMs: number;
      afterMessageId: string | null;
      nextMessageId: string | null;
    };

/**
 * An upload the Workspace storage quota refused. Deleted files keep their
 * space until the R2 delete grace has passed, so the event says how much of
 * the quota they hold and when the next of them is deleted.
 */
export interface StorageQuotaReachedLogEvent {
  ts: string;
  level: "warn";
  event: "storage";
  msg: "upload refused: workspace storage quota reached";
  upload: "attachment" | "attachment_preview" | "avatar" | "custom_emoji" | "link_preview";
  referencedBytes: number;
  waitingToBeDeletedBytes: number;
  quotaBytes: number;
  nextDeleteAt: string | null;
}

/** `ATTACHMENT_R2_DELETE_GRACE_SECONDS` is set to a value the Worker does not accept. */
export interface R2DeleteGraceInvalidLogEvent {
  ts: string;
  level: "warn";
  event: "config";
  msg: "ATTACHMENT_R2_DELETE_GRACE_SECONDS is not a whole number of seconds from 1 to 604800 (7 days); using the default";
  graceSeconds: number;
}

/** `BACKUP_STATUS_TOKEN_SHA256` is set to something that is not a SHA-256, so the status route is off. */
export interface BackupStatusTokenInvalidLogEvent {
  ts: string;
  level: "warn";
  event: "config";
  msg: "BACKUP_STATUS_TOKEN_SHA256 is not 64 hexadecimal characters; backup status posts are refused";
}

/** What a start did about `TURN_OFF_TWO_FACTOR_FOR`. Never the Handle in it, which may be a typo of anything. */
export interface OperatorTwoFactorLogEvent {
  ts: string;
  level: LogLevel;
  event: "config";
  msg: (typeof OPERATOR_TWO_FACTOR_MESSAGES)[keyof typeof OPERATOR_TWO_FACTOR_MESSAGES]["msg"];
  userId?: string;
}

const OPERATOR_TWO_FACTOR_MESSAGES = {
  unknown_handle: {
    level: "error",
    msg: "TURN_OFF_TWO_FACTOR_FOR matches no Member's Handle; nobody's two-factor sign-in was turned off",
  },
  not_on: {
    level: "warn",
    msg: "TURN_OFF_TWO_FACTOR_FOR names a Member whose two-factor sign-in is not on; nothing was changed",
  },
  turned_off: {
    level: "warn",
    msg: "two-factor sign-in was turned off for the Member in TURN_OFF_TWO_FACTOR_FOR; remove the setting now",
  },
  already_done: {
    level: "info",
    msg: "TURN_OFF_TWO_FACTOR_FOR was already used and does nothing now; to use it again, start once without it",
  },
} as const;

/**
 * An invalid email configuration. `problems` holds fixed sentences built from
 * setting names only, never from setting values.
 */
export interface MailConfigInvalidLogEvent {
  ts: string;
  level: "error";
  event: "config";
  msg: "mail configuration invalid";
  problems: string[];
}

export type MailPurpose = "invite" | "invite_resend" | "test" | "password_reset" | "admin_password_reset";

export interface MailSendLogEvent {
  ts: string;
  level: "info" | "warn";
  event: "mail";
  msg: "mail sent" | "mail send failed";
  purpose: MailPurpose;
  result: SendResult["kind"] | "internal_error" | "busy";
  step?: SmtpStep;
  code?: number;
  reason?: string;
}

/** What became of the preview of one link. Never the link, the site, or whose Message it was. */
export type LinkPreviewOutcome =
  | "added"
  /** The Message changed while its page was fetched. */
  | "not_wanted"
  /** The page answered, but has nothing to show. */
  | "no_preview"
  | "unreachable"
  /** Too many under way. */
  | "busy"
  /** Something went wrong in Confab. */
  | "failed";

export interface LinkPreviewLogEvent {
  ts: string;
  level: "info" | "warn";
  event: "link_preview";
  msg: "link preview";
  outcome: LinkPreviewOutcome;
}

/** One round of push notifications. Never an endpoint, a Member, or any Message content. */
export interface PushDeliveryLogEvent {
  ts: string;
  level: "info" | "warn";
  event: "push";
  msg: "push sent" | "push failed";
  sent: number;
  failed: number;
  /** Devices dropped because their push service no longer knows them. */
  gone: number;
  /** HTTP status of the first failure; 0 when the push service could not be reached. */
  status?: number;
}

/**
 * What became of one public reset request, as a category. It never carries an
 * address, a token, or a link. These categories are for the operator's log
 * only: the caller of the endpoint gets the same answer for all of them.
 */
export type PasswordResetRequestOutcome =
  | "email_off"
  | "invalid_address"
  | "no_send_capacity"
  | "no_active_member"
  | "rate_limited"
  | "link_created"
  | "internal_error";

export interface PasswordResetRequestLogEvent {
  ts: string;
  level: "info" | "warn";
  event: "password_reset_request";
  msg: "password reset request handled";
  outcome: PasswordResetRequestOutcome;
}

export type AppLogEvent =
  | RequestLogEvent
  | ErrorLogEvent
  | SetupLogEvent
  | ConfigWarningLogEvent
  | UnsearchableMessagesLogEvent
  | SearchIndexRebuildLogEvent
  | MailConfigInvalidLogEvent
  | MailSendLogEvent
  | PushDeliveryLogEvent
  | LinkPreviewLogEvent
  | PasswordResetRequestLogEvent
  | StorageQuotaReachedLogEvent
  | R2DeleteGraceInvalidLogEvent
  | BackupStatusTokenInvalidLogEvent
  | OperatorTwoFactorLogEvent;

export type LogWriter = (event: AppLogEvent) => void;

interface RequestLogInput {
  method: string;
  url: string | URL;
  status: number;
  durationMs: number;
  at?: Date;
}

interface RequestErrorLogInput {
  method: string;
  url: string | URL;
  at?: Date;
}

interface HealthCheckErrorLogInput {
  check: string;
  at?: Date;
}

export type WorkspaceErrorLogInput =
  | { msg: WorkspaceErrorMessage; error: unknown; at?: Date }
  | { msg: WorkspaceErrorMessage; errorName: WorkspaceNamedError; at?: Date };

export interface SetupRequiredLogInput {
  setupUrl: string | null;
  setupToken: string;
  at?: Date;
}

export interface SetupCompletedLogInput {
  workspaceId: string;
  adminUserId: string;
  at?: Date;
}

export interface RequestLoggingOptions {
  /** Monotonic clock in milliseconds; injectable for deterministic tests. */
  now?: () => number;
  /** Timestamp source; injectable for deterministic tests. */
  timestamp?: () => Date;
  /** Log sink; defaults to JSON lines on stdout (console.log). */
  write?: LogWriter;
}

const SAFE_METHODS: ReadonlySet<string> = new Set([
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
]);

const SAFE_ERROR_NAME = /^[A-Za-z][A-Za-z0-9_$.-]{0,63}$/;
const SAFE_CHECK_LABEL = /^[a-z][a-z0-9_-]{0,31}$/;
const MAX_PATH_LENGTH = 512;

const MESSAGE = {
  requestCompleted: "request completed",
  requestFailed: "request failed",
  healthCheckFailed: "health check failed",
} as const;

function isoTime(at: Date | undefined): string {
  const date = at ?? new Date();
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

/** Logs the HTTP verb only when it is a standard method; never an arbitrary token. */
function safeRequestMethod(method: string): string {
  const upper = method.trim().toUpperCase();
  return SAFE_METHODS.has(upper) ? upper : "OTHER";
}

/**
 * Logs only the URL pathname: query strings and fragments are dropped, the
 * path is bounded in length, and control characters are removed. Request URLs
 * must keep tokens out of the path (invite/reset tokens live in fragments and
 * are submitted in request bodies). The one exception is a webhook's address,
 * whose secret is masked here, also in a mistyped path.
 */
function safeRequestPath(url: string | URL): string {
  let pathname: string;
  try {
    const parsed = new URL(url instanceof URL ? url.href : url, "http://localhost");
    pathname = parsed.pathname;
  } catch {
    return "/";
  }
  pathname = pathname
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/(\/hooks\/|hook_).+/i, "$1***");
  if (!pathname.startsWith("/")) {
    pathname = `/${pathname}`;
  }
  return pathname.length > MAX_PATH_LENGTH ? pathname.slice(0, MAX_PATH_LENGTH) : pathname;
}

/** Logs the error class name only; error messages and stacks may carry user data. */
function safeErrorName(error: unknown): string {
  if (error instanceof Error) {
    const name = error.name.trim();
    return SAFE_ERROR_NAME.test(name) ? name : "Error";
  }
  return "UnknownError";
}

function safeCheckLabel(check: string): string {
  return SAFE_CHECK_LABEL.test(check) ? check : "unknown";
}

function safeStatus(status: number): number {
  return Number.isInteger(status) && status >= 100 && status <= 599 ? status : 0;
}

function safeDurationMs(durationMs: number): number {
  if (!Number.isFinite(durationMs) || durationMs <= 0) {
    return 0;
  }
  return Math.round(durationMs * 1000) / 1000;
}

function buildRequestLogEvent(input: RequestLogInput): RequestLogEvent {
  const status = safeStatus(input.status);
  const level: LogLevel = status >= 500 ? "error" : status >= 400 ? "warn" : "info";
  return {
    ts: isoTime(input.at),
    level,
    event: "request",
    msg: MESSAGE.requestCompleted,
    method: safeRequestMethod(input.method),
    path: safeRequestPath(input.url),
    status,
    durationMs: safeDurationMs(input.durationMs),
  };
}

function buildRequestErrorLogEvent(
  error: unknown,
  input: RequestErrorLogInput,
): ErrorLogEvent {
  return {
    ts: isoTime(input.at),
    level: "error",
    event: "error",
    msg: MESSAGE.requestFailed,
    errorName: safeErrorName(error),
    method: safeRequestMethod(input.method),
    path: safeRequestPath(input.url),
  };
}

function buildHealthCheckErrorLogEvent(
  error: unknown,
  input: HealthCheckErrorLogInput,
): ErrorLogEvent {
  return {
    ts: isoTime(input.at),
    level: "error",
    event: "error",
    msg: MESSAGE.healthCheckFailed,
    errorName: safeErrorName(error),
    check: safeCheckLabel(input.check),
  };
}

const defaultLogWriter: LogWriter = (event) => {
  console.log(JSON.stringify(event));
};

function writeSafely(event: AppLogEvent, write: LogWriter): void {
  try {
    write(event);
  } catch {
    // Logging must never take down request handling.
  }
}

/**
 * Wraps request handling: logs one JSON request event on completion, and on an
 * unhandled error logs a safe error event and returns a structured 500 that
 * carries no error details.
 */
export async function withRequestLogging(
  request: Request,
  handler: () => Promise<Response>,
  options: RequestLoggingOptions = {},
): Promise<Response> {
  const now = options.now ?? (() => performance.now());
  const timestamp = options.timestamp ?? (() => new Date());
  const write = options.write ?? defaultLogWriter;
  const startedAt = now();

  try {
    const response = await handler();
    writeSafely(
      buildRequestLogEvent({
        method: request.method,
        url: request.url,
        status: response.status,
        durationMs: now() - startedAt,
        at: timestamp(),
      }),
      write,
    );
    return response;
  } catch (error) {
    writeSafely(
      buildRequestErrorLogEvent(error, {
        method: request.method,
        url: request.url,
        at: timestamp(),
      }),
      write,
    );
    const headers = new Headers({
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    });
    applyBaselineSecurityHeaders(headers);
    return new Response(
      JSON.stringify({
        error: { code: "internal_error", message: "Internal server error" },
      }),
      { status: 500, headers },
    );
  }
}

export interface HealthCheckLogOptions {
  at?: Date;
  write?: LogWriter;
}

/** Logs a failed health check without exposing error details or configuration. */
export function logHealthCheckFailure(
  error: unknown,
  check: string,
  options: HealthCheckLogOptions = {},
): void {
  writeSafely(
    buildHealthCheckErrorLogEvent(error, { check, at: options.at }),
    options.write ?? defaultLogWriter,
  );
}

/**
 * Logs a Workspace DO startup, setup-config, or maintenance error using the
 * same `SAFE_ERROR_NAME` sanitization as Worker request errors.
 */
export function logWorkspaceError(
  input: WorkspaceErrorLogInput,
  write: LogWriter = defaultLogWriter,
): void {
  const errorName =
    "error" in input
      ? safeErrorName(input.error)
      : SAFE_ERROR_NAME.test(input.errorName)
        ? input.errorName
        : "Error";
  writeSafely(
    {
      ts: isoTime(input.at),
      level: "error",
      event: "error",
      msg: input.msg,
      errorName,
    },
    write,
  );
}

/** Warns that production rate limits share one client key (see `productionSharesOneClientIpKey`). */
export function logSharedClientIpKeyWarning(write: LogWriter = defaultLogWriter): void {
  writeSafely(
    {
      ts: new Date().toISOString(),
      level: "warn",
      event: "config",
      msg: SHARED_CLIENT_IP_KEY_WARNING,
    },
    write,
  );
}

/** Logs search index rebuild progress, or that it finished. */
export function logSearchIndexRebuildProgress(
  progress: { readonly finished: boolean; readonly done: number; readonly total: number },
  write: LogWriter = defaultLogWriter,
): void {
  writeSafely(
    {
      ts: new Date().toISOString(),
      level: "info",
      event: "search",
      msg: progress.finished ? "search index rebuild finished" : "search index rebuild progress",
      done: progress.done,
      total: progress.total,
    },
    write,
  );
}

/** Logs a failed search index rebuild unit and when it is retried. */
export function logSearchIndexRebuildFailed(
  input: {
    readonly error: unknown;
    readonly attempt: number;
    readonly retryInMs: number;
    readonly afterMessageId?: string | null;
    readonly nextMessageId?: string | null;
  },
  write: LogWriter = defaultLogWriter,
): void {
  writeSafely(
    {
      ts: new Date().toISOString(),
      level: "error",
      event: "search",
      msg: "search index rebuild failed",
      errorName: safeErrorName(input.error),
      attempt: input.attempt,
      retryInMs: input.retryInMs,
      afterMessageId: input.afterMessageId ?? null,
      nextMessageId: input.nextMessageId ?? null,
    },
    write,
  );
}

/** Warns that `count` live Messages have no search index entry. */
export function logUnsearchableMessages(count: number, write: LogWriter = defaultLogWriter): void {
  writeSafely(
    {
      ts: new Date().toISOString(),
      level: "warn",
      event: "search",
      msg: "messages not searchable",
      count,
    },
    write,
  );
}

/** Logs an upload refused by the Workspace storage quota, with what holds the quota. */
export function logStorageQuotaReached(
  input: Omit<StorageQuotaReachedLogEvent, "ts" | "level" | "event" | "msg">,
  write: LogWriter = defaultLogWriter,
): void {
  writeSafely(
    {
      ts: new Date().toISOString(),
      level: "warn",
      event: "storage",
      msg: "upload refused: workspace storage quota reached",
      upload: input.upload,
      referencedBytes: input.referencedBytes,
      waitingToBeDeletedBytes: input.waitingToBeDeletedBytes,
      quotaBytes: input.quotaBytes,
      nextDeleteAt: input.nextDeleteAt,
    },
    write,
  );
}

/** Warns that the R2 delete grace setting is invalid, naming the default used instead (never the raw value). */
export function logR2DeleteGraceInvalid(graceSeconds: number, write: LogWriter = defaultLogWriter): void {
  writeSafely(
    {
      ts: new Date().toISOString(),
      level: "warn",
      event: "config",
      msg: "ATTACHMENT_R2_DELETE_GRACE_SECONDS is not a whole number of seconds from 1 to 604800 (7 days); using the default",
      graceSeconds,
    },
    write,
  );
}

/** Warns that the status token setting is invalid (never the raw value). */
export function logBackupStatusTokenInvalid(write: LogWriter = defaultLogWriter): void {
  writeSafely(
    {
      ts: new Date().toISOString(),
      level: "warn",
      event: "config",
      msg: "BACKUP_STATUS_TOKEN_SHA256 is not 64 hexadecimal characters; backup status posts are refused",
    },
    write,
  );
}

/** Logs what a start did about the operator's `TURN_OFF_TWO_FACTOR_FOR`. */
export function logOperatorTwoFactor(
  result: { status: keyof typeof OPERATOR_TWO_FACTOR_MESSAGES; userId?: string },
  write: LogWriter = defaultLogWriter,
): void {
  const event: OperatorTwoFactorLogEvent = {
    ts: new Date().toISOString(),
    event: "config",
    ...OPERATOR_TWO_FACTOR_MESSAGES[result.status],
  };
  if (result.userId !== undefined) {
    event.userId = result.userId;
  }
  writeSafely(event, write);
}

/** Logs an invalid email configuration once per process. Names settings, never values. */
export function logMailConfigInvalid(
  problems: readonly MailConfigProblem[],
  write: LogWriter = defaultLogWriter,
): void {
  writeSafely(
    {
      ts: new Date().toISOString(),
      level: "error",
      event: "config",
      msg: "mail configuration invalid",
      problems: problems.map(describeMailConfigProblem),
    },
    write,
  );
}

export function logPushDelivery(
  report: PushDeliveryReport,
  write: LogWriter = defaultLogWriter,
): void {
  const event: PushDeliveryLogEvent = {
    ts: new Date().toISOString(),
    level: report.failed === 0 ? "info" : "warn",
    event: "push",
    msg: report.failed === 0 ? "push sent" : "push failed",
    sent: report.sent,
    failed: report.failed,
    gone: report.goneEndpoints.length,
  };
  if (report.firstFailureStatus !== null) {
    event.status = report.firstFailureStatus;
  }
  writeSafely(event, write);
}

export function logLinkPreview(
  outcome: LinkPreviewOutcome,
  write: LogWriter = defaultLogWriter,
): void {
  writeSafely(
    {
      ts: new Date().toISOString(),
      level: outcome === "busy" || outcome === "failed" ? "warn" : "info",
      event: "link_preview",
      msg: "link preview",
      outcome,
    },
    write,
  );
}

export function logMailSend(
  purpose: MailPurpose,
  result: SendResult | { readonly kind: "internal_error" | "busy" },
  write: LogWriter = defaultLogWriter,
): void {
  const event: MailSendLogEvent = {
    ts: new Date().toISOString(),
    level: result.kind === "sent" ? "info" : "warn",
    event: "mail",
    msg: result.kind === "sent" ? "mail sent" : "mail send failed",
    purpose,
    result: result.kind,
  };
  if (result.kind === "rejected") {
    event.step = result.step;
    event.code = result.code;
  } else if (result.kind === "timeout" || result.kind === "protocol_error") {
    event.step = result.step;
  } else if (result.kind === "tls_failed" || result.kind === "auth_failed") {
    event.reason = result.reason;
    if (result.code !== null) {
      event.code = result.code;
    }
  } else if (result.kind === "invalid_message") {
    event.reason = result.field;
  }
  writeSafely(event, write);
}

export function logPasswordResetRequest(
  outcome: PasswordResetRequestOutcome,
  write: LogWriter = defaultLogWriter,
): void {
  writeSafely(
    {
      ts: new Date().toISOString(),
      level: outcome === "internal_error" ? "warn" : "info",
      event: "password_reset_request",
      msg: "password reset request handled",
      outcome,
    },
    write,
  );
}

/**
 * Logs the first-run setup URL and setup token while setup is still required.
 * The setup token is the single deliberate secret written to stdout so the
 * self-hoster can complete first-run setup from container logs.
 */
export function logSetupRequired(
  input: SetupRequiredLogInput,
  write: LogWriter = defaultLogWriter,
): void {
  writeSafely(
    {
      ts: isoTime(input.at),
      level: "info",
      event: "setup",
      msg: "first-run setup required",
      setupUrl: input.setupUrl,
      setupToken: input.setupToken,
    },
    write,
  );
}

/** Logs completion of first-run Workspace setup with non-sensitive IDs only. */
export function logSetupCompleted(
  input: SetupCompletedLogInput,
  write: LogWriter = defaultLogWriter,
): void {
  writeSafely(
    {
      ts: isoTime(input.at),
      level: "info",
      event: "setup",
      msg: "workspace setup completed",
      workspaceId: input.workspaceId,
      adminUserId: input.adminUserId,
    },
    write,
  );
}
