/**
 * Deployment configuration defaults. These are ordinary deployment settings
 * read from the workerd env file, not test-only switches.
 */
import { INVITE_PATH, inviteLinkFragment } from "../shared/invite-link";
import { RESET_PATH, resetLinkFragment } from "../shared/reset-link";

/** Maximum setup attempts allowed per rate-limit window (deployment default). */
export const DEFAULT_SETUP_RATE_LIMIT_MAX = 10;

/** Length of the setup rate-limit window in seconds (deployment default). */
export const DEFAULT_SETUP_RATE_LIMIT_WINDOW_SECONDS = 900;

/** Maximum sign-in attempts allowed per rate-limit window (deployment default). */
export const DEFAULT_SIGN_IN_RATE_LIMIT_MAX = 10;

/** Length of the sign-in rate-limit window in seconds (deployment default). */
export const DEFAULT_SIGN_IN_RATE_LIMIT_WINDOW_SECONDS = 900;

/** Maximum password-change attempts allowed per rate-limit window (deployment default). */
export const DEFAULT_PASSWORD_CHANGE_RATE_LIMIT_MAX = 10;

/** Length of the password-change rate-limit window in seconds (deployment default). */
export const DEFAULT_PASSWORD_CHANGE_RATE_LIMIT_WINDOW_SECONDS = 900;

/** Maximum invite-inspection attempts allowed per rate-limit window (deployment default). */
export const DEFAULT_INVITE_INSPECT_RATE_LIMIT_MAX = 10;

/** Length of the invite-inspection rate-limit window in seconds (deployment default). */
export const DEFAULT_INVITE_INSPECT_RATE_LIMIT_WINDOW_SECONDS = 900;

/** Maximum invite-acceptance attempts allowed per rate-limit window (deployment default). */
export const DEFAULT_INVITE_ACCEPT_RATE_LIMIT_MAX = 10;

/** Length of the invite-acceptance rate-limit window in seconds (deployment default). */
export const DEFAULT_INVITE_ACCEPT_RATE_LIMIT_WINDOW_SECONDS = 900;

/** Maximum Admin invite mutations allowed per Admin per rate-limit window (deployment default). */
export const DEFAULT_ADMIN_INVITE_RATE_LIMIT_MAX = 10;

/** Length of the Admin invite rate-limit window in seconds (deployment default). */
export const DEFAULT_ADMIN_INVITE_RATE_LIMIT_WINDOW_SECONDS = 900;

/** Maximum password-reset inspection attempts allowed per rate-limit window (deployment default). */
export const DEFAULT_PASSWORD_RESET_INSPECT_RATE_LIMIT_MAX = 10;

/** Length of the password-reset inspection rate-limit window in seconds (deployment default). */
export const DEFAULT_PASSWORD_RESET_INSPECT_RATE_LIMIT_WINDOW_SECONDS = 900;

/** Maximum password-reset acceptance attempts allowed per rate-limit window (deployment default). */
export const DEFAULT_PASSWORD_RESET_ACCEPT_RATE_LIMIT_MAX = 10;

/** Length of the password-reset acceptance rate-limit window in seconds (deployment default). */
export const DEFAULT_PASSWORD_RESET_ACCEPT_RATE_LIMIT_WINDOW_SECONDS = 900;

/** Maximum Admin Member-management mutations allowed per Admin per window (deployment default). */
export const DEFAULT_ADMIN_MEMBER_RATE_LIMIT_MAX = 10;

/** Length of the Admin Member-management rate-limit window in seconds (deployment default). */
export const DEFAULT_ADMIN_MEMBER_RATE_LIMIT_WINDOW_SECONDS = 900;

/** Maximum Admin Workspace mutations allowed per Admin per window (deployment default). */
export const DEFAULT_ADMIN_WORKSPACE_RATE_LIMIT_MAX = 10;

/** Length of the Admin Workspace rate-limit window in seconds (deployment default). */
export const DEFAULT_ADMIN_WORKSPACE_RATE_LIMIT_WINDOW_SECONDS = 900;

/**
 * Pending Attachment lifetime in seconds (deployment default: 24 hours).
 * Unclaimed uploads older than this are rejected on claim/download and removed
 * by the Workspace DO's attachment maintenance sweep.
 */
export const DEFAULT_ATTACHMENT_PENDING_TTL_SECONDS = 24 * 60 * 60;

/**
 * Attachment maintenance cadence in seconds (deployment default: 60). The DO
 * alarm sweeps expired pending Attachments and retries failed R2 cleanup on
 * this cadence, so a failed object delete is retried within a minute rather
 * than waiting for the 24-hour pending expiry.
 */
export const DEFAULT_ATTACHMENT_CLEANUP_SWEEP_SECONDS = 60;

export interface RateLimitConfig {
  readonly maxAttempts: number;
  readonly windowSeconds: number;
}

/** Setup throttling configuration (same shape as every throttled endpoint). */
export type SetupRateLimitConfig = RateLimitConfig;

/**
 * Deployment configuration fields this module reads. Kept structural so the
 * pure config helpers do not depend on Workers runtime globals.
 */
export interface ConfigEnv {
  APP_URL?: string;
  ENVIRONMENT?: string;
  SESSION_COOKIE_SECURE?: string;
  SETUP_RATE_LIMIT_MAX?: string;
  SETUP_RATE_LIMIT_WINDOW_SECONDS?: string;
  SIGN_IN_RATE_LIMIT_MAX?: string;
  SIGN_IN_RATE_LIMIT_WINDOW_SECONDS?: string;
  PASSWORD_CHANGE_RATE_LIMIT_MAX?: string;
  PASSWORD_CHANGE_RATE_LIMIT_WINDOW_SECONDS?: string;
  INVITE_INSPECT_RATE_LIMIT_MAX?: string;
  INVITE_INSPECT_RATE_LIMIT_WINDOW_SECONDS?: string;
  INVITE_ACCEPT_RATE_LIMIT_MAX?: string;
  INVITE_ACCEPT_RATE_LIMIT_WINDOW_SECONDS?: string;
  ADMIN_INVITE_RATE_LIMIT_MAX?: string;
  ADMIN_INVITE_RATE_LIMIT_WINDOW_SECONDS?: string;
  PASSWORD_RESET_INSPECT_RATE_LIMIT_MAX?: string;
  PASSWORD_RESET_INSPECT_RATE_LIMIT_WINDOW_SECONDS?: string;
  PASSWORD_RESET_ACCEPT_RATE_LIMIT_MAX?: string;
  PASSWORD_RESET_ACCEPT_RATE_LIMIT_WINDOW_SECONDS?: string;
  ADMIN_MEMBER_RATE_LIMIT_MAX?: string;
  ADMIN_MEMBER_RATE_LIMIT_WINDOW_SECONDS?: string;
  ADMIN_WORKSPACE_RATE_LIMIT_MAX?: string;
  ADMIN_WORKSPACE_RATE_LIMIT_WINDOW_SECONDS?: string;
  ATTACHMENT_PENDING_TTL_SECONDS?: string;
  ATTACHMENT_CLEANUP_SWEEP_SECONDS?: string;
}

/**
 * Resolves the configured public application origin from APP_URL. The request
 * Host header is never used for links, origin checks, or Workspace selection.
 * Returns null when APP_URL is missing or not a plain http(s) origin.
 */
export function resolveAppOrigin(env: ConfigEnv): string | null {
  const raw = env.APP_URL;
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return null;
  }
  if (url.username !== "" || url.password !== "") {
    return null;
  }
  return url.origin;
}

/** Builds the first-run setup URL from APP_URL, or null when APP_URL is unusable. */
export function resolveSetupUrl(env: ConfigEnv): string | null {
  const origin = resolveAppOrigin(env);
  return origin === null ? null : `${origin}/setup`;
}

/**
 * Builds the one-time invite URL from APP_URL, or null when APP_URL is
 * unusable. The raw invite token is placed in the URL fragment so it never
 * appears in server access logs or request paths.
 */
export function resolveInviteUrl(env: ConfigEnv, rawToken: string): string | null {
  const origin = resolveAppOrigin(env);
  return origin === null ? null : `${origin}${INVITE_PATH}${inviteLinkFragment(rawToken)}`;
}

/**
 * Builds the one-time password-reset URL from APP_URL, or null when APP_URL is
 * unusable. The raw reset token is placed in the URL fragment so it never
 * appears in server access logs or request paths.
 */
export function resolveResetUrl(env: ConfigEnv, rawToken: string): string | null {
  const origin = resolveAppOrigin(env);
  return origin === null ? null : `${origin}${RESET_PATH}${resetLinkFragment(rawToken)}`;
}

/**
 * Same-origin check for state-changing requests: the Origin header must
 * serialize exactly the configured APP_URL origin. Missing, opaque ("null"),
 * malformed, or cross-origin values are rejected.
 */
export function isOriginAllowed(originHeader: string | null, env: ConfigEnv): boolean {
  const allowed = resolveAppOrigin(env);
  if (allowed === null || originHeader === null) {
    return false;
  }
  let origin: URL;
  try {
    origin = new URL(originHeader);
  } catch {
    return false;
  }
  if (origin.username !== "" || origin.password !== "") {
    return false;
  }
  if (origin.pathname !== "/" || origin.search !== "" || origin.hash !== "") {
    return false;
  }
  return origin.origin === allowed;
}

/**
 * Whether the session cookie carries the Secure attribute. Production and
 * HTTPS APP_URLs default to Secure; SESSION_COOKIE_SECURE=true|false overrides
 * this explicitly for local HTTPS-less production-like setups and tests.
 */
export function resolveCookieSecure(env: ConfigEnv): boolean {
  const override = env.SESSION_COOKIE_SECURE?.trim().toLowerCase();
  if (override === "true") {
    return true;
  }
  if (override === "false") {
    return false;
  }
  if (env.ENVIRONMENT?.trim().toLowerCase() === "production") {
    return true;
  }
  return resolveAppOrigin(env)?.startsWith("https://") ?? false;
}

function positiveInteger(raw: string | undefined, fallback: number): number {
  if (typeof raw !== "string") {
    return fallback;
  }
  const trimmed = raw.trim();
  if (!/^[0-9]+$/.test(trimmed)) {
    return fallback;
  }
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(value) || value < 1) {
    return fallback;
  }
  return value;
}

/** Reads setup throttling limits from deployment configuration. */
export function resolveSetupRateLimit(env: ConfigEnv): SetupRateLimitConfig {
  return {
    maxAttempts: positiveInteger(env.SETUP_RATE_LIMIT_MAX, DEFAULT_SETUP_RATE_LIMIT_MAX),
    windowSeconds: positiveInteger(
      env.SETUP_RATE_LIMIT_WINDOW_SECONDS,
      DEFAULT_SETUP_RATE_LIMIT_WINDOW_SECONDS,
    ),
  };
}

/** Reads sign-in throttling limits from deployment configuration. */
export function resolveSignInRateLimit(env: ConfigEnv): RateLimitConfig {
  return {
    maxAttempts: positiveInteger(env.SIGN_IN_RATE_LIMIT_MAX, DEFAULT_SIGN_IN_RATE_LIMIT_MAX),
    windowSeconds: positiveInteger(
      env.SIGN_IN_RATE_LIMIT_WINDOW_SECONDS,
      DEFAULT_SIGN_IN_RATE_LIMIT_WINDOW_SECONDS,
    ),
  };
}

/** Reads password-change throttling limits from deployment configuration. */
export function resolvePasswordChangeRateLimit(env: ConfigEnv): RateLimitConfig {
  return {
    maxAttempts: positiveInteger(
      env.PASSWORD_CHANGE_RATE_LIMIT_MAX,
      DEFAULT_PASSWORD_CHANGE_RATE_LIMIT_MAX,
    ),
    windowSeconds: positiveInteger(
      env.PASSWORD_CHANGE_RATE_LIMIT_WINDOW_SECONDS,
      DEFAULT_PASSWORD_CHANGE_RATE_LIMIT_WINDOW_SECONDS,
    ),
  };
}

/** Reads invite-inspection throttling limits from deployment configuration. */
export function resolveInviteInspectRateLimit(env: ConfigEnv): RateLimitConfig {
  return {
    maxAttempts: positiveInteger(
      env.INVITE_INSPECT_RATE_LIMIT_MAX,
      DEFAULT_INVITE_INSPECT_RATE_LIMIT_MAX,
    ),
    windowSeconds: positiveInteger(
      env.INVITE_INSPECT_RATE_LIMIT_WINDOW_SECONDS,
      DEFAULT_INVITE_INSPECT_RATE_LIMIT_WINDOW_SECONDS,
    ),
  };
}

/** Reads invite-acceptance throttling limits from deployment configuration. */
export function resolveInviteAcceptRateLimit(env: ConfigEnv): RateLimitConfig {
  return {
    maxAttempts: positiveInteger(
      env.INVITE_ACCEPT_RATE_LIMIT_MAX,
      DEFAULT_INVITE_ACCEPT_RATE_LIMIT_MAX,
    ),
    windowSeconds: positiveInteger(
      env.INVITE_ACCEPT_RATE_LIMIT_WINDOW_SECONDS,
      DEFAULT_INVITE_ACCEPT_RATE_LIMIT_WINDOW_SECONDS,
    ),
  };
}

/** Reads Admin invite-mutation throttling limits from deployment configuration. */
export function resolveAdminInviteRateLimit(env: ConfigEnv): RateLimitConfig {
  return {
    maxAttempts: positiveInteger(
      env.ADMIN_INVITE_RATE_LIMIT_MAX,
      DEFAULT_ADMIN_INVITE_RATE_LIMIT_MAX,
    ),
    windowSeconds: positiveInteger(
      env.ADMIN_INVITE_RATE_LIMIT_WINDOW_SECONDS,
      DEFAULT_ADMIN_INVITE_RATE_LIMIT_WINDOW_SECONDS,
    ),
  };
}

/** Reads password-reset inspection throttling limits from deployment configuration. */
export function resolvePasswordResetInspectRateLimit(env: ConfigEnv): RateLimitConfig {
  return {
    maxAttempts: positiveInteger(
      env.PASSWORD_RESET_INSPECT_RATE_LIMIT_MAX,
      DEFAULT_PASSWORD_RESET_INSPECT_RATE_LIMIT_MAX,
    ),
    windowSeconds: positiveInteger(
      env.PASSWORD_RESET_INSPECT_RATE_LIMIT_WINDOW_SECONDS,
      DEFAULT_PASSWORD_RESET_INSPECT_RATE_LIMIT_WINDOW_SECONDS,
    ),
  };
}

/** Reads password-reset acceptance throttling limits from deployment configuration. */
export function resolvePasswordResetAcceptRateLimit(env: ConfigEnv): RateLimitConfig {
  return {
    maxAttempts: positiveInteger(
      env.PASSWORD_RESET_ACCEPT_RATE_LIMIT_MAX,
      DEFAULT_PASSWORD_RESET_ACCEPT_RATE_LIMIT_MAX,
    ),
    windowSeconds: positiveInteger(
      env.PASSWORD_RESET_ACCEPT_RATE_LIMIT_WINDOW_SECONDS,
      DEFAULT_PASSWORD_RESET_ACCEPT_RATE_LIMIT_WINDOW_SECONDS,
    ),
  };
}

/** Reads Admin Member-management throttling limits from deployment configuration. */
export function resolveAdminMemberRateLimit(env: ConfigEnv): RateLimitConfig {
  return {
    maxAttempts: positiveInteger(
      env.ADMIN_MEMBER_RATE_LIMIT_MAX,
      DEFAULT_ADMIN_MEMBER_RATE_LIMIT_MAX,
    ),
    windowSeconds: positiveInteger(
      env.ADMIN_MEMBER_RATE_LIMIT_WINDOW_SECONDS,
      DEFAULT_ADMIN_MEMBER_RATE_LIMIT_WINDOW_SECONDS,
    ),
  };
}

/** Reads Admin Workspace throttling limits from deployment configuration. */
export function resolveAdminWorkspaceRateLimit(env: ConfigEnv): RateLimitConfig {
  return {
    maxAttempts: positiveInteger(
      env.ADMIN_WORKSPACE_RATE_LIMIT_MAX,
      DEFAULT_ADMIN_WORKSPACE_RATE_LIMIT_MAX,
    ),
    windowSeconds: positiveInteger(
      env.ADMIN_WORKSPACE_RATE_LIMIT_WINDOW_SECONDS,
      DEFAULT_ADMIN_WORKSPACE_RATE_LIMIT_WINDOW_SECONDS,
    ),
  };
}

/**
 * Reads the pending Attachment TTL in seconds from deployment configuration.
 * Production defaults to 24 hours; tests may configure a short lifetime to
 * exercise expiry and cleanup through the real alarm path.
 */
export function resolveAttachmentPendingTtlSeconds(env: ConfigEnv): number {
  return positiveInteger(
    env.ATTACHMENT_PENDING_TTL_SECONDS,
    DEFAULT_ATTACHMENT_PENDING_TTL_SECONDS,
  );
}

/**
 * Reads the Attachment maintenance sweep cadence in seconds from deployment
 * configuration. The same cadence bounds how quickly failed R2 object cleanup
 * is retried through the DO alarm.
 */
export function resolveAttachmentCleanupSweepSeconds(env: ConfigEnv): number {
  return positiveInteger(
    env.ATTACHMENT_CLEANUP_SWEEP_SECONDS,
    DEFAULT_ATTACHMENT_CLEANUP_SWEEP_SECONDS,
  );
}
