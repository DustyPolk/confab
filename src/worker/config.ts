/**
 * Deployment configuration defaults. These are ordinary deployment settings
 * read from the workerd env file, not test-only switches.
 */
import {
  buildOneTimeTokenLink,
  INVITE_PATH,
  RESET_PATH,
} from "../shared/one-time-token-link";

/**
 * Pending Attachment lifetime in seconds (deployment default: 24 hours).
 * Unclaimed uploads older than this are rejected on claim/download and removed
 * by the Workspace DO's maintenance sweep.
 */
export const DEFAULT_ATTACHMENT_PENDING_TTL_SECONDS = 24 * 60 * 60;

/**
 * Pending Avatar upload reservation lifetime in seconds (deployment default:
 * 15 minutes). Interrupted or abandoned Avatar uploads older than this are
 * moved to `avatar_cleanup` and deleted from local R2 by the maintenance sweep.
 */
export const DEFAULT_AVATAR_PENDING_TTL_SECONDS = 15 * 60;

/**
 * Maintenance sweep cadence in seconds (deployment default: 60). The DO alarm
 * sweeps expired pending Attachments, retries failed R2 cleanup, and prunes
 * expired/revoked sessions and expired rate-limit buckets on this cadence.
 */
export const DEFAULT_ATTACHMENT_CLEANUP_SWEEP_SECONDS = 60;

/** Default per-Member cap on unclaimed pending Attachments (20 files). */
export const DEFAULT_ATTACHMENT_PENDING_MAX_COUNT = 20;

/** Default per-Member cap on unclaimed pending Attachment bytes (250 MB). */
export const DEFAULT_ATTACHMENT_PENDING_MAX_BYTES = 250 * 1024 * 1024;

/** Default Workspace-wide total Attachment byte quota across pending + attached rows (5 GB). */
export const DEFAULT_ATTACHMENT_WORKSPACE_MAX_BYTES = 5 * 1024 * 1024 * 1024;

export interface AttachmentQuotas {
  readonly maxPendingCount: number;
  readonly maxPendingBytes: number;
  readonly maxWorkspaceBytes: number;
}

/**
 * Maximum concurrent `/ws` WebSocket connections allowed per User (deployment
 * default: 16). Excess upgrades are rejected with `429 rate_limited` without
 * disrupting existing active sockets.
 */
export const DEFAULT_MAX_WEBSOCKETS_PER_USER = 16;

/**
 * Header overwritten by Caddy production ingress with `{remote_host}` on every
 * proxied request. Ignored by the Worker unless `TRUST_PROXY_CLIENT_IP=true`.
 */
export const TRUSTED_CLIENT_IP_HEADER = "x-team-chat-client-ip";

/** Non-spoofable fallback client key when trusted-proxy forwarding is disabled or absent. */
export const DIRECT_CLIENT_IP_KEY = "direct";

const MAX_CLIENT_IP_LENGTH = 128;

export interface RateLimitConfig {
  readonly maxAttempts: number;
  readonly windowSeconds: number;
}

/**
 * Deployment configuration fields this module reads. Kept structural so the
 * pure config helpers do not depend on Workers runtime globals. Worker `Env`
 * extends this interface directly so bindings stay defined in one place.
 */
export interface ConfigEnv {
  /** Public application URL; sole source of absolute links and the allowed Origin. */
  APP_URL?: string;
  /** Deployment environment name; "production" enables Secure session cookies. */
  ENVIRONMENT?: string;
  /** Optional explicit override for the session cookie Secure attribute ("true" | "false"). */
  SESSION_COOKIE_SECURE?: string;
  /**
   * Explicit opt-in flag ("true") enabling trusted client IP extraction from
   * `X-Team-Chat-Client-Ip` set by Caddy production ingress. Defaults to false
   * so direct deployments never trust client-supplied headers.
   */
  TRUST_PROXY_CLIENT_IP?: string;
  /** Setup throttling: maximum attempts per window (positive integer). */
  SETUP_RATE_LIMIT_MAX?: string;
  /** Setup throttling: window length in seconds (positive integer). */
  SETUP_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Sign-in per-email throttling: maximum attempts per window (positive integer). */
  SIGN_IN_RATE_LIMIT_MAX?: string;
  /** Sign-in per-email throttling: window length in seconds (positive integer). */
  SIGN_IN_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Sign-in per-IP throttling: maximum attempts per window (positive integer). */
  SIGN_IN_IP_RATE_LIMIT_MAX?: string;
  /** Sign-in per-IP throttling: window length in seconds (positive integer). */
  SIGN_IN_IP_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Password-change throttling: maximum attempts per window, per User (positive integer). */
  PASSWORD_CHANGE_RATE_LIMIT_MAX?: string;
  /** Password-change throttling: window length in seconds (positive integer). */
  PASSWORD_CHANGE_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Invite inspection throttling: maximum attempts per window, per client IP (positive integer). */
  INVITE_INSPECT_RATE_LIMIT_MAX?: string;
  /** Invite inspection throttling: window length in seconds (positive integer). */
  INVITE_INSPECT_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Invite acceptance throttling: maximum attempts per window, per client IP (positive integer). */
  INVITE_ACCEPT_RATE_LIMIT_MAX?: string;
  /** Invite acceptance throttling: window length in seconds (positive integer). */
  INVITE_ACCEPT_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Admin invite mutation throttling: maximum attempts per window, per Admin (positive integer). */
  ADMIN_INVITE_RATE_LIMIT_MAX?: string;
  /** Admin invite mutation throttling: window length in seconds (positive integer). */
  ADMIN_INVITE_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Password-reset inspection throttling: maximum attempts per window, per client IP (positive integer). */
  PASSWORD_RESET_INSPECT_RATE_LIMIT_MAX?: string;
  /** Password-reset inspection throttling: window length in seconds (positive integer). */
  PASSWORD_RESET_INSPECT_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Password-reset acceptance throttling: maximum attempts per window, per client IP (positive integer). */
  PASSWORD_RESET_ACCEPT_RATE_LIMIT_MAX?: string;
  /** Password-reset acceptance throttling: window length in seconds (positive integer). */
  PASSWORD_RESET_ACCEPT_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Admin Member-management throttling: maximum attempts per window, per Admin (positive integer). */
  ADMIN_MEMBER_RATE_LIMIT_MAX?: string;
  /** Admin Member-management throttling: window length in seconds (positive integer). */
  ADMIN_MEMBER_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Admin Workspace throttling: maximum attempts per window, per Admin (positive integer). */
  ADMIN_WORKSPACE_RATE_LIMIT_MAX?: string;
  /** Admin Workspace throttling: window length in seconds (positive integer). */
  ADMIN_WORKSPACE_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Channel creation throttling: maximum attempts per window, per Member (positive integer). */
  CHANNEL_CREATE_RATE_LIMIT_MAX?: string;
  /** Channel creation throttling: window length in seconds (positive integer). */
  CHANNEL_CREATE_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Attachment upload throttling: maximum attempts per window, per Member (positive integer). */
  ATTACHMENT_UPLOAD_RATE_LIMIT_MAX?: string;
  /** Attachment upload throttling: window length in seconds (positive integer). */
  ATTACHMENT_UPLOAD_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Avatar upload throttling: maximum attempts per window, per Member (positive integer). */
  AVATAR_UPLOAD_RATE_LIMIT_MAX?: string;
  /** Avatar upload throttling: window length in seconds (positive integer). */
  AVATAR_UPLOAD_RATE_LIMIT_WINDOW_SECONDS?: string;
  /**
   * Pending Avatar upload reservation lifetime in seconds (positive integer;
   * default 900). Interrupted uploads older than this are swept by the DO alarm.
   */
  AVATAR_PENDING_TTL_SECONDS?: string;
  /**
   * Pending Attachment lifetime in seconds (positive integer; default 86400).
   * Unclaimed uploads are rejected after this and swept by the DO alarm.
   */
  ATTACHMENT_PENDING_TTL_SECONDS?: string;
  /**
   * Maintenance sweep cadence in seconds (positive integer; default 60).
   * Bounds how quickly expired uploads, failed R2 cleanup retries, and pruned
   * lifecycle rows run through the DO alarm.
   */
  ATTACHMENT_CLEANUP_SWEEP_SECONDS?: string;
  /** Per-Member cap on unclaimed pending Attachment count (positive integer; default 20). */
  ATTACHMENT_PENDING_MAX_COUNT?: string;
  /** Per-Member cap on unclaimed pending Attachment bytes (positive integer; default 250 MB). */
  ATTACHMENT_PENDING_MAX_BYTES?: string;
  /** Workspace-wide total Attachment byte quota across pending + attached rows (positive integer; default 5 GB). */
  ATTACHMENT_WORKSPACE_MAX_BYTES?: string;
  /**
   * Maximum concurrent WebSocket connections allowed per User (positive
   * integer; default 16).
   */
  MAX_WEBSOCKETS_PER_USER?: string;
}

export interface RateLimitPolicyDefinition {
  readonly maxEnvVar: keyof ConfigEnv;
  readonly windowEnvVar: keyof ConfigEnv;
  readonly defaultMaxAttempts: number;
  readonly defaultWindowSeconds: number;
}

/**
 * Authoritative policy table for every rate-limited endpoint. Preserves every
 * V1 environment variable name and default while driving `resolveRateLimit`
 * and maintenance expiry pruning from one source of truth.
 */
export const RATE_LIMIT_POLICIES = {
  setup: {
    maxEnvVar: "SETUP_RATE_LIMIT_MAX",
    windowEnvVar: "SETUP_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 10,
    defaultWindowSeconds: 900,
  },
  signIn: {
    maxEnvVar: "SIGN_IN_RATE_LIMIT_MAX",
    windowEnvVar: "SIGN_IN_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 10,
    defaultWindowSeconds: 900,
  },
  signInIp: {
    maxEnvVar: "SIGN_IN_IP_RATE_LIMIT_MAX",
    windowEnvVar: "SIGN_IN_IP_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 50,
    defaultWindowSeconds: 900,
  },
  passwordChange: {
    maxEnvVar: "PASSWORD_CHANGE_RATE_LIMIT_MAX",
    windowEnvVar: "PASSWORD_CHANGE_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 10,
    defaultWindowSeconds: 900,
  },
  inviteInspect: {
    maxEnvVar: "INVITE_INSPECT_RATE_LIMIT_MAX",
    windowEnvVar: "INVITE_INSPECT_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 10,
    defaultWindowSeconds: 900,
  },
  inviteAccept: {
    maxEnvVar: "INVITE_ACCEPT_RATE_LIMIT_MAX",
    windowEnvVar: "INVITE_ACCEPT_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 10,
    defaultWindowSeconds: 900,
  },
  adminInvite: {
    maxEnvVar: "ADMIN_INVITE_RATE_LIMIT_MAX",
    windowEnvVar: "ADMIN_INVITE_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 10,
    defaultWindowSeconds: 900,
  },
  passwordResetInspect: {
    maxEnvVar: "PASSWORD_RESET_INSPECT_RATE_LIMIT_MAX",
    windowEnvVar: "PASSWORD_RESET_INSPECT_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 10,
    defaultWindowSeconds: 900,
  },
  passwordResetAccept: {
    maxEnvVar: "PASSWORD_RESET_ACCEPT_RATE_LIMIT_MAX",
    windowEnvVar: "PASSWORD_RESET_ACCEPT_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 10,
    defaultWindowSeconds: 900,
  },
  adminMember: {
    maxEnvVar: "ADMIN_MEMBER_RATE_LIMIT_MAX",
    windowEnvVar: "ADMIN_MEMBER_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 10,
    defaultWindowSeconds: 900,
  },
  adminWorkspace: {
    maxEnvVar: "ADMIN_WORKSPACE_RATE_LIMIT_MAX",
    windowEnvVar: "ADMIN_WORKSPACE_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 10,
    defaultWindowSeconds: 900,
  },
  channelCreate: {
    maxEnvVar: "CHANNEL_CREATE_RATE_LIMIT_MAX",
    windowEnvVar: "CHANNEL_CREATE_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 10,
    defaultWindowSeconds: 900,
  },
  attachmentUpload: {
    maxEnvVar: "ATTACHMENT_UPLOAD_RATE_LIMIT_MAX",
    windowEnvVar: "ATTACHMENT_UPLOAD_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 60,
    defaultWindowSeconds: 900,
  },
  avatarUpload: {
    maxEnvVar: "AVATAR_UPLOAD_RATE_LIMIT_MAX",
    windowEnvVar: "AVATAR_UPLOAD_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 60,
    defaultWindowSeconds: 900,
  },
} as const satisfies Record<string, RateLimitPolicyDefinition>;

export type RateLimitPolicyName = keyof typeof RATE_LIMIT_POLICIES;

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
  return origin === null ? null : buildOneTimeTokenLink(origin, INVITE_PATH, rawToken);
}

/**
 * Builds the one-time password-reset URL from APP_URL, or null when APP_URL is
 * unusable. The raw reset token is placed in the URL fragment so it never
 * appears in server access logs or request paths.
 */
export function resolveResetUrl(env: ConfigEnv, rawToken: string): string | null {
  const origin = resolveAppOrigin(env);
  return origin === null ? null : buildOneTimeTokenLink(origin, RESET_PATH, rawToken);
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

/**
 * Whether the Worker trusts the dedicated proxy-overwritten client IP header
 * (`X-Team-Chat-Client-Ip`). Must be explicitly opted in via
 * `TRUST_PROXY_CLIENT_IP=true` (enabled in production behind Caddy).
 */
export function resolveTrustProxyClientIp(env: ConfigEnv): boolean {
  return env.TRUST_PROXY_CLIENT_IP?.trim().toLowerCase() === "true";
}

/**
 * Resolves the client IP key used to partition unauthenticated rate-limit
 * buckets. When `TRUST_PROXY_CLIENT_IP` is not enabled, ignores any request
 * header and returns `"direct"` so clients cannot spoof bucket keys.
 */
export function resolveClientIpKey(request: Request, env: ConfigEnv): string {
  if (!resolveTrustProxyClientIp(env)) {
    return DIRECT_CLIENT_IP_KEY;
  }
  const raw = request.headers.get(TRUSTED_CLIENT_IP_HEADER);
  if (raw === null) {
    return DIRECT_CLIENT_IP_KEY;
  }
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_CLIENT_IP_LENGTH ||
    /[\s,\u0000-\u001f\u007f]/.test(trimmed)
  ) {
    return DIRECT_CLIENT_IP_KEY;
  }
  const unwrapped =
    trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
  if (unwrapped.length === 0) {
    return DIRECT_CLIENT_IP_KEY;
  }
  return unwrapped.toLowerCase();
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

/** Reads throttling limits for one named policy from deployment configuration. */
export function resolveRateLimit(env: ConfigEnv, policy: RateLimitPolicyName): RateLimitConfig {
  const definition = RATE_LIMIT_POLICIES[policy];
  return {
    maxAttempts: positiveInteger(env[definition.maxEnvVar], definition.defaultMaxAttempts),
    windowSeconds: positiveInteger(env[definition.windowEnvVar], definition.defaultWindowSeconds),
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
 * Reads the pending Avatar upload reservation TTL in seconds from deployment
 * configuration (default 15 minutes). Interrupted uploads older than this are
 * swept into `avatar_cleanup` by the maintenance pass.
 */
export function resolveAvatarPendingTtlSeconds(env: ConfigEnv): number {
  return positiveInteger(env.AVATAR_PENDING_TTL_SECONDS, DEFAULT_AVATAR_PENDING_TTL_SECONDS);
}

/**
 * Reads the maintenance sweep cadence in seconds from deployment
 * configuration. The same cadence bounds how quickly failed R2 object cleanup
 * retries and lifecycle pruning run through the DO alarm.
 */
export function resolveAttachmentCleanupSweepSeconds(env: ConfigEnv): number {
  return positiveInteger(
    env.ATTACHMENT_CLEANUP_SWEEP_SECONDS,
    DEFAULT_ATTACHMENT_CLEANUP_SWEEP_SECONDS,
  );
}

/**
 * Reads per-Member pending Attachment caps and the Workspace-wide total
 * Attachment byte quota from deployment configuration.
 */
export function resolveAttachmentQuotas(env: ConfigEnv): AttachmentQuotas {
  return {
    maxPendingCount: positiveInteger(
      env.ATTACHMENT_PENDING_MAX_COUNT,
      DEFAULT_ATTACHMENT_PENDING_MAX_COUNT,
    ),
    maxPendingBytes: positiveInteger(
      env.ATTACHMENT_PENDING_MAX_BYTES,
      DEFAULT_ATTACHMENT_PENDING_MAX_BYTES,
    ),
    maxWorkspaceBytes: positiveInteger(
      env.ATTACHMENT_WORKSPACE_MAX_BYTES,
      DEFAULT_ATTACHMENT_WORKSPACE_MAX_BYTES,
    ),
  };
}

/**
 * Reads the maximum concurrent WebSocket connections allowed per User from
 * deployment configuration (default 16).
 */
export function resolveMaxWebSocketsPerUser(env: ConfigEnv): number {
  return positiveInteger(env.MAX_WEBSOCKETS_PER_USER, DEFAULT_MAX_WEBSOCKETS_PER_USER);
}
