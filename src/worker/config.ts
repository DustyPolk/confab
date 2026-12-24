/**
 * Deployment configuration defaults. These are ordinary deployment settings
 * read from the workerd env file, not test-only switches.
 */
import type { MailEnv } from "./mail/config";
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
 * Default per-Member cap on concurrent in-flight pending Avatar reservations
 * (`pending_avatars` rows). Tightly bounded so repeated interrupted or
 * concurrent uploads cannot accumulate pending local-R2 objects.
 */
export const DEFAULT_AVATAR_PENDING_MAX_COUNT = 2;

/**
 * Maintenance sweep cadence in seconds (deployment default: 60). The DO alarm
 * sweeps expired pending Attachments, retries failed R2 cleanup, and prunes
 * expired/revoked sessions and expired rate-limit buckets on this cadence.
 */
export const DEFAULT_ATTACHMENT_CLEANUP_SWEEP_SECONDS = 60;

/**
 * How long an R2 object stays on disk after its last reference was removed
 * (6 hours). A database snapshot taken at time T therefore never references
 * an object that is deleted shortly after T, which lets a backup copy the
 * database and the objects it references at slightly different moments
 * (ADR 0005). The `backup_contract` view reports the value in force.
 */
export const R2_DELETE_GRACE_SECONDS = 6 * 60 * 60;

/**
 * The longest R2 delete grace the Worker accepts (7 days). The grace holds
 * disk space and is longer than any backup needs; a much larger value would
 * also put the drain's cutoff time outside what a Date can hold.
 */
export const R2_DELETE_GRACE_MAX_SECONDS = 7 * 24 * 60 * 60;

/** Default per-Member cap on unclaimed pending Attachments (20 files). */
export const DEFAULT_ATTACHMENT_PENDING_MAX_COUNT = 20;

/** Default per-Member cap on unclaimed pending Attachment bytes (250 MB). */
export const DEFAULT_ATTACHMENT_PENDING_MAX_BYTES = 250 * 1024 * 1024;

/** Default Workspace-wide local-R2 byte quota across Attachments and Avatars (5 GB). */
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
 * Header overwritten by Caddy production ingress with `{client_ip}` on every
 * proxied request. Ignored by the Worker unless `TRUST_PROXY_CLIENT_IP=true`.
 */
export const TRUSTED_CLIENT_IP_HEADER = "x-confab-client-ip";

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
export interface ConfigEnv extends MailEnv {
  /**
   * SHA-256 (64 hex characters) of the token the backup script posts its
   * status with. Unset, the internal status route does not exist.
   */
  BACKUP_STATUS_TOKEN_SHA256?: string;
  /** Backup status posts that carry the token: maximum per window, for the whole Workspace (positive integer). */
  BACKUP_STATUS_RATE_LIMIT_MAX?: string;
  /** Backup status posts: window length in seconds (positive integer). */
  BACKUP_STATUS_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Public application URL; sole source of absolute links and the allowed Origin. */
  APP_URL?: string;
  /** "true" turns on phone and desktop push notifications. Needs outbound network access. */
  PUSH_NOTIFICATIONS?: string;
  /** Extra push service hosts (`host` or `host:port`, comma separated) beyond the browsers' own. */
  PUSH_EXTRA_HOSTS?: string;
  /** "true" lets the server fetch the pages that Messages link to. Needs outbound network access. */
  LINK_PREVIEWS?: string;
  /** Extra hosts (`host` or `host:port`, comma separated) that previews may fetch besides names on the usual ports. */
  LINK_PREVIEW_EXTRA_HOSTS?: string;
  /** Deployment environment name; "production" enables Secure session cookies. */
  ENVIRONMENT?: string;
  /** Optional explicit override for the session cookie Secure attribute ("true" | "false"). */
  SESSION_COOKIE_SECURE?: string;
  /**
   * Explicit opt-in flag ("true") enabling trusted client IP extraction from
   * `X-Confab-Client-Ip` set by Caddy production ingress. Defaults to false
   * so direct deployments never trust client-supplied headers.
   */
  TRUST_PROXY_CLIENT_IP?: string;
  /** Setup throttling: maximum attempts per window (positive integer). */
  SETUP_RATE_LIMIT_MAX?: string;
  /** Setup throttling: window length in seconds (positive integer). */
  SETUP_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Sign-in per-(client IP, email) throttling: maximum attempts per window (positive integer). */
  SIGN_IN_RATE_LIMIT_MAX?: string;
  /** Sign-in per-(client IP, email) throttling: window length in seconds (positive integer). */
  SIGN_IN_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Sign-in per-IP throttling: maximum attempts per window (positive integer). */
  SIGN_IN_IP_RATE_LIMIT_MAX?: string;
  /** Sign-in per-IP throttling: window length in seconds (positive integer). */
  SIGN_IN_IP_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Sign-in global per-email distributed-attack circuit breaker: maximum attempts per window (positive integer). */
  SIGN_IN_EMAIL_GLOBAL_RATE_LIMIT_MAX?: string;
  /** Sign-in global per-email distributed-attack circuit breaker: window length in seconds (positive integer). */
  SIGN_IN_EMAIL_GLOBAL_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Password-change throttling: maximum attempts per window, per User (positive integer). */
  PASSWORD_CHANGE_RATE_LIMIT_MAX?: string;
  /** Password-change throttling: window length in seconds (positive integer). */
  PASSWORD_CHANGE_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Authenticator code throttling: maximum guesses per window, per User (positive integer). */
  TWO_FACTOR_CODE_RATE_LIMIT_MAX?: string;
  /** Authenticator code throttling: window length in seconds (positive integer). */
  TWO_FACTOR_CODE_RATE_LIMIT_WINDOW_SECONDS?: string;
  /**
   * The Handle of a Member whose two-factor sign-in the next start turns off,
   * once. See `applyOperatorTurnOff`.
   */
  TURN_OFF_TWO_FACTOR_FOR?: string;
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
  /** Self-service password-reset request throttling: maximum requests per window, per client IP (positive integer). */
  PASSWORD_RESET_REQUEST_IP_RATE_LIMIT_MAX?: string;
  /** Self-service password-reset request throttling: window length in seconds (positive integer). */
  PASSWORD_RESET_REQUEST_IP_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Self-service password-reset mail cap: maximum mails per window, per target address (positive integer). */
  PASSWORD_RESET_REQUEST_EMAIL_RATE_LIMIT_MAX?: string;
  /** Self-service password-reset mail cap: window length in seconds (positive integer). */
  PASSWORD_RESET_REQUEST_EMAIL_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Self-service password-reset mail cap: maximum mails per window across the whole Workspace (positive integer). */
  PASSWORD_RESET_REQUEST_GLOBAL_RATE_LIMIT_MAX?: string;
  /** Self-service password-reset mail cap: window length in seconds (positive integer). */
  PASSWORD_RESET_REQUEST_GLOBAL_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Admin invite resend throttling (each attempt can send an email): maximum attempts per window, per Admin (positive integer). */
  ADMIN_INVITE_RESEND_RATE_LIMIT_MAX?: string;
  /** Admin invite resend throttling: window length in seconds (positive integer). */
  ADMIN_INVITE_RESEND_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Admin "Send test email" throttling: maximum attempts per window, per Admin (positive integer). */
  ADMIN_EMAIL_TEST_RATE_LIMIT_MAX?: string;
  /** Admin "Send test email" throttling: window length in seconds (positive integer). */
  ADMIN_EMAIL_TEST_RATE_LIMIT_WINDOW_SECONDS?: string;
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
  /** Throttling of the previews that browsers add to photos: maximum attempts per window, per Member (positive integer). */
  ATTACHMENT_PREVIEW_UPLOAD_RATE_LIMIT_MAX?: string;
  /** Throttling of the previews that browsers add to photos: window length in seconds (positive integer). */
  ATTACHMENT_PREVIEW_UPLOAD_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Avatar upload throttling: maximum attempts per window, per Member (positive integer). */
  AVATAR_UPLOAD_RATE_LIMIT_MAX?: string;
  /** Avatar upload throttling: window length in seconds (positive integer). */
  AVATAR_UPLOAD_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Custom emoji throttling, for adding and removing: maximum attempts per window, per Member (positive integer). */
  CUSTOM_EMOJI_WRITE_RATE_LIMIT_MAX?: string;
  /** Custom emoji throttling: window length in seconds (positive integer). */
  CUSTOM_EMOJI_WRITE_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Message & Reply creation throttling: maximum attempts per window, per Member (positive integer). */
  MESSAGE_SEND_RATE_LIMIT_MAX?: string;
  /** Message & Reply creation throttling: window length in seconds (positive integer). */
  MESSAGE_SEND_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Message editing throttling: maximum attempts per window, per Member (positive integer). */
  MESSAGE_EDIT_RATE_LIMIT_MAX?: string;
  /** Message editing throttling: window length in seconds (positive integer). */
  MESSAGE_EDIT_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Reaction toggling throttling: maximum attempts per window, per Member (positive integer). */
  REACTION_TOGGLE_RATE_LIMIT_MAX?: string;
  /** Reaction toggling throttling: window length in seconds (positive integer). */
  REACTION_TOGGLE_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Display name update throttling: maximum attempts per window, per Member (positive integer). */
  PROFILE_UPDATE_RATE_LIMIT_MAX?: string;
  /** Display name update throttling: window length in seconds (positive integer). */
  PROFILE_UPDATE_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Ending a signed-in device's session: maximum attempts per window, per Member (positive integer). */
  SESSION_END_RATE_LIMIT_MAX?: string;
  /** Ending a signed-in device's session: window length in seconds (positive integer). */
  SESSION_END_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** A Member cancelling a reset link an Admin made for them: maximum attempts per window (positive integer). */
  ADMIN_RESET_CANCEL_RATE_LIMIT_MAX?: string;
  /** A Member cancelling a reset link an Admin made for them: window length in seconds (positive integer). */
  ADMIN_RESET_CANCEL_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** WebSocket upgrade throttling: maximum attempts per window, per User (positive integer). */
  REALTIME_UPGRADE_RATE_LIMIT_MAX?: string;
  /** WebSocket upgrade throttling: window length in seconds (positive integer). */
  REALTIME_UPGRADE_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Unauthenticated WebSocket upgrade throttling: maximum attempts per window, per client IP (positive integer). */
  REALTIME_UPGRADE_IP_RATE_LIMIT_MAX?: string;
  /** Unauthenticated WebSocket upgrade throttling: window length in seconds (positive integer). */
  REALTIME_UPGRADE_IP_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Message search throttling: maximum queries per window, per Member (positive integer). */
  SEARCH_RATE_LIMIT_MAX?: string;
  /** Message search throttling: window length in seconds (positive integer). */
  SEARCH_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Most Messages one search index rebuild unit indexes (positive integer); see `resolveSearchIndexRebuildUnitMessages`. */
  SEARCH_INDEX_REBUILD_UNIT_MESSAGES?: string;
  /** Channel topic update throttling: maximum attempts per window, per Member (positive integer). */
  CHANNEL_TOPIC_RATE_LIMIT_MAX?: string;
  /** Channel topic update throttling: window length in seconds (positive integer). */
  CHANNEL_TOPIC_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Conversation Pin mutation throttling: maximum attempts per window, per Member (positive integer). */
  PIN_TOGGLE_RATE_LIMIT_MAX?: string;
  /** Conversation Pin mutation throttling: window length in seconds (positive integer). */
  PIN_TOGGLE_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Project and Task mutation throttling: maximum attempts per window, per Member (positive integer). */
  PROJECT_WRITE_RATE_LIMIT_MAX?: string;
  /** Project and Task mutation throttling: window length in seconds (positive integer). */
  PROJECT_WRITE_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Whiteboard mutation throttling: maximum attempts per window, per Member (positive integer). */
  WHITEBOARD_WRITE_RATE_LIMIT_MAX?: string;
  /** Whiteboard mutation throttling: window length in seconds (positive integer). */
  WHITEBOARD_WRITE_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Note mutation throttling: maximum attempts per window, per Member (positive integer). */
  NOTE_WRITE_RATE_LIMIT_MAX?: string;
  /** Note mutation throttling: window length in seconds (positive integer). */
  NOTE_WRITE_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Later list change throttling: maximum attempts per window, per Member (positive integer). */
  LATER_WRITE_RATE_LIMIT_MAX?: string;
  /** Later list change throttling: window length in seconds (positive integer). */
  LATER_WRITE_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Later list read throttling: maximum attempts per window, per Member (positive integer). */
  LATER_READ_RATE_LIMIT_MAX?: string;
  /** Later list read throttling: window length in seconds (positive integer). */
  LATER_READ_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Threads view throttling: maximum attempts per window, per Member (positive integer). */
  THREAD_LIST_RATE_LIMIT_MAX?: string;
  /** Threads view throttling: window length in seconds (positive integer). */
  THREAD_LIST_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Channel join, leave, member add, and member remove throttling: maximum attempts per window, per Member (positive integer). */
  CHANNEL_MEMBERSHIP_RATE_LIMIT_MAX?: string;
  /** Channel join, leave, member add, and member remove throttling: window length in seconds (positive integer). */
  CHANNEL_MEMBERSHIP_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Conversation and Thread read marking throttling: maximum attempts per window, per Member (positive integer). */
  READ_MARK_RATE_LIMIT_MAX?: string;
  /** Conversation and Thread read marking throttling: window length in seconds (positive integer). */
  READ_MARK_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Notification preference change throttling: maximum attempts per window, per Member (positive integer). */
  NOTIFICATION_PREFERENCE_RATE_LIMIT_MAX?: string;
  /** Notification preference change throttling: window length in seconds (positive integer). */
  NOTIFICATION_PREFERENCE_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Message deletion throttling: maximum attempts per window, per Member (positive integer). */
  MESSAGE_DELETE_RATE_LIMIT_MAX?: string;
  /** Message deletion throttling: window length in seconds (positive integer). */
  MESSAGE_DELETE_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Push notification on/off throttling: maximum attempts per window, per Member (positive integer). */
  PUSH_SUBSCRIPTION_RATE_LIMIT_MAX?: string;
  /** Push notification on/off throttling: window length in seconds (positive integer). */
  PUSH_SUBSCRIPTION_RATE_LIMIT_WINDOW_SECONDS?: string;
  /**
   * Pending Avatar upload reservation lifetime in seconds (positive integer;
   * default 900). Interrupted uploads older than this are swept by the DO alarm.
   */
  AVATAR_PENDING_TTL_SECONDS?: string;
  /**
   * Per-Member cap on concurrent in-flight pending Avatar upload reservations
   * (positive integer; default 2).
   */
  AVATAR_PENDING_MAX_COUNT?: string;
  /**
   * Pending Attachment lifetime in seconds (positive integer; default 86400).
   * Unclaimed uploads are rejected after this and swept by the DO alarm.
   */
  ATTACHMENT_PENDING_TTL_SECONDS?: string;
  /**
   * Seconds an R2 object stays on disk after its last reference was removed
   * (whole number from 1 to 604800, seven days; default 21600, six hours; an
   * invalid value logs a warning and uses the default). Backups taken while chat runs
   * depend on it: keep the default. Integration tests set it to a few seconds.
   */
  ATTACHMENT_R2_DELETE_GRACE_SECONDS?: string;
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
  /** Workspace-wide local-R2 byte quota across Attachments and Avatars (positive integer; default 5 GB). */
  ATTACHMENT_WORKSPACE_MAX_BYTES?: string;
  /**
   * Maximum concurrent WebSocket connections allowed per User (positive
   * integer; default 16).
   */
  MAX_WEBSOCKETS_PER_USER?: string;
  /** Requests of a Slack import: maximum per Admin and window (positive integer). */
  SLACK_IMPORT_RATE_LIMIT_MAX?: string;
  /** Requests of a Slack import: window length in seconds (positive integer). */
  SLACK_IMPORT_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Making, changing, and deleting webhooks: maximum per Member and window (positive integer). */
  WEBHOOK_WRITE_RATE_LIMIT_MAX?: string;
  /** Webhook changes: window length in seconds (positive integer). */
  WEBHOOK_WRITE_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Messages posted by one webhook: maximum per window (positive integer). */
  WEBHOOK_POST_RATE_LIMIT_MAX?: string;
  /** Messages posted by one webhook: window length in seconds (positive integer). */
  WEBHOOK_POST_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Posts to a webhook address that leads nowhere: maximum per client IP and window (positive integer). */
  WEBHOOK_UNKNOWN_RATE_LIMIT_MAX?: string;
  /** Posts to an unknown webhook address: window length in seconds (positive integer). */
  WEBHOOK_UNKNOWN_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Making and stopping bots and giving them new keys: maximum per Member and window (positive integer). */
  BOT_WRITE_RATE_LIMIT_MAX?: string;
  /** Bot changes: window length in seconds (positive integer). */
  BOT_WRITE_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Messages and Replies posted by one bot: maximum per window (positive integer). */
  BOT_POST_RATE_LIMIT_MAX?: string;
  /** Messages posted by one bot: window length in seconds (positive integer). */
  BOT_POST_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Requests for Messages by one bot: maximum per window (positive integer). */
  BOT_READ_RATE_LIMIT_MAX?: string;
  /** Requests for Messages by one bot: window length in seconds (positive integer). */
  BOT_READ_RATE_LIMIT_WINDOW_SECONDS?: string;
}

export type RateLimitPartitionKind =
  | "ip"
  | "ip_and_email"
  | "email"
  | "user"
  | "webhook"
  | "bot"
  | "global";

export interface RateLimitPolicyDefinition {
  readonly maxEnvVar: keyof ConfigEnv;
  readonly windowEnvVar: keyof ConfigEnv;
  readonly defaultMaxAttempts: number;
  readonly defaultWindowSeconds: number;
  readonly partition: RateLimitPartitionKind;
  readonly resetOnSuccess: boolean;
}

/**
 * Authoritative Abuse-Control policy table for every rate-limited action.
 * Declares each action's env var names, deployment defaults, partition kind,
 * and whether a successful credential check clears the bucket, driving
 * `resolveRateLimit`, success-reset enforcement, and maintenance pruning from
 * one source of truth.
 */
export const RATE_LIMIT_POLICIES = {
  setup: {
    maxEnvVar: "SETUP_RATE_LIMIT_MAX",
    windowEnvVar: "SETUP_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 10,
    defaultWindowSeconds: 900,
    partition: "ip",
    resetOnSuccess: false,
  },
  signIn: {
    maxEnvVar: "SIGN_IN_RATE_LIMIT_MAX",
    windowEnvVar: "SIGN_IN_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 10,
    defaultWindowSeconds: 900,
    partition: "ip_and_email",
    resetOnSuccess: true,
  },
  signInIp: {
    maxEnvVar: "SIGN_IN_IP_RATE_LIMIT_MAX",
    windowEnvVar: "SIGN_IN_IP_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 50,
    defaultWindowSeconds: 900,
    partition: "ip",
    resetOnSuccess: false,
  },
  signInEmailGlobal: {
    maxEnvVar: "SIGN_IN_EMAIL_GLOBAL_RATE_LIMIT_MAX",
    windowEnvVar: "SIGN_IN_EMAIL_GLOBAL_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 100,
    defaultWindowSeconds: 900,
    partition: "email",
    resetOnSuccess: false,
  },
  passwordChange: {
    maxEnvVar: "PASSWORD_CHANGE_RATE_LIMIT_MAX",
    windowEnvVar: "PASSWORD_CHANGE_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 10,
    defaultWindowSeconds: 900,
    partition: "user",
    resetOnSuccess: true,
  },
  // Each guess has about 3 chances in a million, so 10 an hour make a break-in
  // unlikely for months, for someone who already has the password.
  twoFactorCode: {
    maxEnvVar: "TWO_FACTOR_CODE_RATE_LIMIT_MAX",
    windowEnvVar: "TWO_FACTOR_CODE_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 10,
    defaultWindowSeconds: 3600,
    partition: "user",
    resetOnSuccess: true,
  },
  inviteInspect: {
    maxEnvVar: "INVITE_INSPECT_RATE_LIMIT_MAX",
    windowEnvVar: "INVITE_INSPECT_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 10,
    defaultWindowSeconds: 900,
    partition: "ip",
    resetOnSuccess: false,
  },
  inviteAccept: {
    maxEnvVar: "INVITE_ACCEPT_RATE_LIMIT_MAX",
    windowEnvVar: "INVITE_ACCEPT_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 10,
    defaultWindowSeconds: 900,
    partition: "ip",
    resetOnSuccess: false,
  },
  adminInvite: {
    maxEnvVar: "ADMIN_INVITE_RATE_LIMIT_MAX",
    windowEnvVar: "ADMIN_INVITE_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 10,
    defaultWindowSeconds: 900,
    partition: "user",
    resetOnSuccess: false,
  },
  // Every attempt can send an email, so resend has a bucket of its own: it
  // does not share the create/revoke budget, and a flood of resends cannot be
  // hidden among invite creations.
  adminInviteResend: {
    maxEnvVar: "ADMIN_INVITE_RESEND_RATE_LIMIT_MAX",
    windowEnvVar: "ADMIN_INVITE_RESEND_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 10,
    defaultWindowSeconds: 900,
    partition: "user",
    resetOnSuccess: false,
  },
  // The test email goes only to the Admin's own address, but each attempt holds
  // an SMTP connection for up to a minute when the server is unreachable.
  adminEmailTest: {
    maxEnvVar: "ADMIN_EMAIL_TEST_RATE_LIMIT_MAX",
    windowEnvVar: "ADMIN_EMAIL_TEST_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 5,
    defaultWindowSeconds: 900,
    partition: "user",
    resetOnSuccess: false,
  },
  passwordResetInspect: {
    maxEnvVar: "PASSWORD_RESET_INSPECT_RATE_LIMIT_MAX",
    windowEnvVar: "PASSWORD_RESET_INSPECT_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 10,
    defaultWindowSeconds: 900,
    partition: "ip",
    resetOnSuccess: false,
  },
  // Self-service reset requests are public and each one that matches an active
  // Member can send an email, so three independent limits apply: per caller,
  // per target address (stored hashed), and for the whole Workspace. One
  // caller's hourly allowance (5) stays below the Workspace's (30), so a single
  // IP that knows many addresses cannot spend the whole Workspace's budget.
  passwordResetRequestIp: {
    maxEnvVar: "PASSWORD_RESET_REQUEST_IP_RATE_LIMIT_MAX",
    windowEnvVar: "PASSWORD_RESET_REQUEST_IP_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 5,
    defaultWindowSeconds: 3600,
    partition: "ip",
    resetOnSuccess: false,
  },
  passwordResetRequestEmail: {
    maxEnvVar: "PASSWORD_RESET_REQUEST_EMAIL_RATE_LIMIT_MAX",
    windowEnvVar: "PASSWORD_RESET_REQUEST_EMAIL_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 3,
    defaultWindowSeconds: 3600,
    partition: "email",
    resetOnSuccess: false,
  },
  passwordResetRequestGlobal: {
    maxEnvVar: "PASSWORD_RESET_REQUEST_GLOBAL_RATE_LIMIT_MAX",
    windowEnvVar: "PASSWORD_RESET_REQUEST_GLOBAL_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 30,
    defaultWindowSeconds: 3600,
    partition: "global",
    resetOnSuccess: false,
  },
  passwordResetAccept: {
    maxEnvVar: "PASSWORD_RESET_ACCEPT_RATE_LIMIT_MAX",
    windowEnvVar: "PASSWORD_RESET_ACCEPT_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 10,
    defaultWindowSeconds: 900,
    partition: "ip",
    resetOnSuccess: false,
  },
  adminMember: {
    maxEnvVar: "ADMIN_MEMBER_RATE_LIMIT_MAX",
    windowEnvVar: "ADMIN_MEMBER_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 10,
    defaultWindowSeconds: 900,
    partition: "user",
    resetOnSuccess: false,
  },
  adminWorkspace: {
    maxEnvVar: "ADMIN_WORKSPACE_RATE_LIMIT_MAX",
    windowEnvVar: "ADMIN_WORKSPACE_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 10,
    defaultWindowSeconds: 900,
    partition: "user",
    resetOnSuccess: false,
  },
  channelCreate: {
    maxEnvVar: "CHANNEL_CREATE_RATE_LIMIT_MAX",
    windowEnvVar: "CHANNEL_CREATE_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 10,
    defaultWindowSeconds: 900,
    partition: "user",
    resetOnSuccess: false,
  },
  attachmentUpload: {
    maxEnvVar: "ATTACHMENT_UPLOAD_RATE_LIMIT_MAX",
    windowEnvVar: "ATTACHMENT_UPLOAD_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 60,
    defaultWindowSeconds: 900,
    partition: "user",
    resetOnSuccess: false,
  },
  attachmentPreviewUpload: {
    maxEnvVar: "ATTACHMENT_PREVIEW_UPLOAD_RATE_LIMIT_MAX",
    windowEnvVar: "ATTACHMENT_PREVIEW_UPLOAD_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 60,
    defaultWindowSeconds: 900,
    partition: "user",
    resetOnSuccess: false,
  },
  avatarUpload: {
    maxEnvVar: "AVATAR_UPLOAD_RATE_LIMIT_MAX",
    windowEnvVar: "AVATAR_UPLOAD_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 60,
    defaultWindowSeconds: 900,
    partition: "user",
    resetOnSuccess: false,
  },
  customEmojiWrite: {
    maxEnvVar: "CUSTOM_EMOJI_WRITE_RATE_LIMIT_MAX",
    windowEnvVar: "CUSTOM_EMOJI_WRITE_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 60,
    defaultWindowSeconds: 900,
    partition: "user",
    resetOnSuccess: false,
  },
  messageSend: {
    maxEnvVar: "MESSAGE_SEND_RATE_LIMIT_MAX",
    windowEnvVar: "MESSAGE_SEND_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 120,
    defaultWindowSeconds: 60,
    partition: "user",
    resetOnSuccess: false,
  },
  messageEdit: {
    maxEnvVar: "MESSAGE_EDIT_RATE_LIMIT_MAX",
    windowEnvVar: "MESSAGE_EDIT_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 60,
    defaultWindowSeconds: 60,
    partition: "user",
    resetOnSuccess: false,
  },
  reactionToggle: {
    maxEnvVar: "REACTION_TOGGLE_RATE_LIMIT_MAX",
    windowEnvVar: "REACTION_TOGGLE_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 120,
    defaultWindowSeconds: 60,
    partition: "user",
    resetOnSuccess: false,
  },
  profileUpdate: {
    maxEnvVar: "PROFILE_UPDATE_RATE_LIMIT_MAX",
    windowEnvVar: "PROFILE_UPDATE_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 20,
    defaultWindowSeconds: 900,
    partition: "user",
    resetOnSuccess: false,
  },
  sessionEnd: {
    maxEnvVar: "SESSION_END_RATE_LIMIT_MAX",
    windowEnvVar: "SESSION_END_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 60,
    defaultWindowSeconds: 900,
    partition: "user",
    resetOnSuccess: false,
  },
  adminResetCancel: {
    maxEnvVar: "ADMIN_RESET_CANCEL_RATE_LIMIT_MAX",
    windowEnvVar: "ADMIN_RESET_CANCEL_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 20,
    defaultWindowSeconds: 900,
    partition: "user",
    resetOnSuccess: false,
  },
  realtimeUpgrade: {
    maxEnvVar: "REALTIME_UPGRADE_RATE_LIMIT_MAX",
    windowEnvVar: "REALTIME_UPGRADE_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 60,
    defaultWindowSeconds: 60,
    partition: "user",
    resetOnSuccess: false,
  },
  realtimeUpgradeIp: {
    maxEnvVar: "REALTIME_UPGRADE_IP_RATE_LIMIT_MAX",
    windowEnvVar: "REALTIME_UPGRADE_IP_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 60,
    defaultWindowSeconds: 60,
    partition: "ip",
    resetOnSuccess: false,
  },
  search: {
    maxEnvVar: "SEARCH_RATE_LIMIT_MAX",
    windowEnvVar: "SEARCH_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 60,
    defaultWindowSeconds: 60,
    partition: "user",
    resetOnSuccess: false,
  },
  channelTopic: {
    maxEnvVar: "CHANNEL_TOPIC_RATE_LIMIT_MAX",
    windowEnvVar: "CHANNEL_TOPIC_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 20,
    defaultWindowSeconds: 900,
    partition: "user",
    resetOnSuccess: false,
  },
  pinToggle: {
    maxEnvVar: "PIN_TOGGLE_RATE_LIMIT_MAX",
    windowEnvVar: "PIN_TOGGLE_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 60,
    defaultWindowSeconds: 60,
    partition: "user",
    resetOnSuccess: false,
  },
  // An open editor saves at most about twice a second while its Member draws.
  whiteboardWrite: {
    maxEnvVar: "WHITEBOARD_WRITE_RATE_LIMIT_MAX",
    windowEnvVar: "WHITEBOARD_WRITE_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 300,
    defaultWindowSeconds: 60,
    partition: "user",
    resetOnSuccess: false,
  },
  // An open Note saves at most about twice a second while its Member writes.
  noteWrite: {
    maxEnvVar: "NOTE_WRITE_RATE_LIMIT_MAX",
    windowEnvVar: "NOTE_WRITE_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 300,
    defaultWindowSeconds: 60,
    partition: "user",
    resetOnSuccess: false,
  },
  projectWrite: {
    maxEnvVar: "PROJECT_WRITE_RATE_LIMIT_MAX",
    windowEnvVar: "PROJECT_WRITE_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 120,
    defaultWindowSeconds: 60,
    partition: "user",
    resetOnSuccess: false,
  },
  laterWrite: {
    maxEnvVar: "LATER_WRITE_RATE_LIMIT_MAX",
    windowEnvVar: "LATER_WRITE_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 120,
    defaultWindowSeconds: 60,
    partition: "user",
    resetOnSuccess: false,
  },
  // Every open tab reads the IDs by itself, and an open list loads again after changes.
  laterRead: {
    maxEnvVar: "LATER_READ_RATE_LIMIT_MAX",
    windowEnvVar: "LATER_READ_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 300,
    defaultWindowSeconds: 60,
    partition: "user",
    resetOnSuccess: false,
  },
  // An open Threads view loads again after some changes.
  threadList: {
    maxEnvVar: "THREAD_LIST_RATE_LIMIT_MAX",
    windowEnvVar: "THREAD_LIST_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 300,
    defaultWindowSeconds: 60,
    partition: "user",
    resetOnSuccess: false,
  },
  // Joining, leaving, and adding or removing a member share one budget: each makes every open tab in
  // the Channel fetch the member list again.
  channelMembership: {
    maxEnvVar: "CHANNEL_MEMBERSHIP_RATE_LIMIT_MAX",
    windowEnvVar: "CHANNEL_MEMBERSHIP_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 60,
    defaultWindowSeconds: 60,
    partition: "user",
    resetOnSuccess: false,
  },
  // The web app marks as read by itself, so this has to stay far above fast reading on several
  // devices.
  readMark: {
    maxEnvVar: "READ_MARK_RATE_LIMIT_MAX",
    windowEnvVar: "READ_MARK_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 1200,
    defaultWindowSeconds: 60,
    partition: "user",
    resetOnSuccess: false,
  },
  notificationPreference: {
    maxEnvVar: "NOTIFICATION_PREFERENCE_RATE_LIMIT_MAX",
    windowEnvVar: "NOTIFICATION_PREFERENCE_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 60,
    defaultWindowSeconds: 60,
    partition: "user",
    resetOnSuccess: false,
  },
  messageDelete: {
    maxEnvVar: "MESSAGE_DELETE_RATE_LIMIT_MAX",
    windowEnvVar: "MESSAGE_DELETE_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 60,
    defaultWindowSeconds: 60,
    partition: "user",
    resetOnSuccess: false,
  },
  // A device with push on registers again on every page load.
  pushSubscription: {
    maxEnvVar: "PUSH_SUBSCRIPTION_RATE_LIMIT_MAX",
    windowEnvVar: "PUSH_SUBSCRIPTION_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 60,
    defaultWindowSeconds: 60,
    partition: "user",
    resetOnSuccess: false,
  },
  // Only a request that carries the token is counted: a run posts once, and a drill once a week.
  backupStatus: {
    maxEnvVar: "BACKUP_STATUS_RATE_LIMIT_MAX",
    windowEnvVar: "BACKUP_STATUS_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 30,
    defaultWindowSeconds: 3600,
    partition: "global",
    resetOnSuccess: false,
  },
  slackImport: {
    maxEnvVar: "SLACK_IMPORT_RATE_LIMIT_MAX",
    windowEnvVar: "SLACK_IMPORT_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 1200,
    defaultWindowSeconds: 60,
    partition: "user",
    resetOnSuccess: false,
  },
  webhookWrite: {
    maxEnvVar: "WEBHOOK_WRITE_RATE_LIMIT_MAX",
    windowEnvVar: "WEBHOOK_WRITE_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 30,
    defaultWindowSeconds: 900,
    partition: "user",
    resetOnSuccess: false,
  },
  webhookPost: {
    maxEnvVar: "WEBHOOK_POST_RATE_LIMIT_MAX",
    windowEnvVar: "WEBHOOK_POST_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 60,
    defaultWindowSeconds: 60,
    partition: "webhook",
    resetOnSuccess: false,
  },
  // Only posts to an address that leads nowhere count, so a tool with an old one can't stop the others.
  webhookUnknown: {
    maxEnvVar: "WEBHOOK_UNKNOWN_RATE_LIMIT_MAX",
    windowEnvVar: "WEBHOOK_UNKNOWN_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 60,
    defaultWindowSeconds: 60,
    partition: "ip",
    resetOnSuccess: false,
  },
  botWrite: {
    maxEnvVar: "BOT_WRITE_RATE_LIMIT_MAX",
    windowEnvVar: "BOT_WRITE_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 30,
    defaultWindowSeconds: 900,
    partition: "user",
    resetOnSuccess: false,
  },
  botPost: {
    maxEnvVar: "BOT_POST_RATE_LIMIT_MAX",
    windowEnvVar: "BOT_POST_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 60,
    defaultWindowSeconds: 60,
    partition: "bot",
    resetOnSuccess: false,
  },
  botRead: {
    maxEnvVar: "BOT_READ_RATE_LIMIT_MAX",
    windowEnvVar: "BOT_READ_RATE_LIMIT_WINDOW_SECONDS",
    defaultMaxAttempts: 300,
    defaultWindowSeconds: 60,
    partition: "bot",
    resetOnSuccess: false,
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

/** Builds the address that a webhook's tool posts to, or null when APP_URL is unusable. */
export function resolveWebhookAddress(env: ConfigEnv, rawToken: string): string | null {
  const origin = resolveAppOrigin(env);
  return origin === null ? null : `${origin}/api/hooks/${rawToken}`;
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
 * (`X-Confab-Client-Ip`). Must be explicitly opted in via
 * `TRUST_PROXY_CLIENT_IP=true` (enabled in production behind Caddy).
 */
export function resolveTrustProxyClientIp(env: ConfigEnv): boolean {
  return env.TRUST_PROXY_CLIENT_IP?.trim().toLowerCase() === "true";
}

/**
 * Production without `TRUST_PROXY_CLIENT_IP=true` keys every unauthenticated
 * rate limit on `"direct"`, so one client can lock everyone out of sign-in.
 */
export function productionSharesOneClientIpKey(env: ConfigEnv): boolean {
  return env.ENVIRONMENT?.trim().toLowerCase() === "production" && !resolveTrustProxyClientIp(env);
}

const IPV4_OCTET_PATTERN = /^(?:0|[1-9][0-9]{0,2})$/;
const IPV6_HEXTET_PATTERN = /^[0-9a-fA-F]{1,4}$/;
const IPV6_ZONE_PATTERN = /^[A-Za-z0-9._-]+$/;

function parseIpv4Octets(input: string): readonly [number, number, number, number] | null {
  const parts = input.split(".");
  if (parts.length !== 4) {
    return null;
  }
  const octets: number[] = [];
  for (const part of parts) {
    if (!IPV4_OCTET_PATTERN.test(part)) {
      return null;
    }
    const value = Number.parseInt(part, 10);
    if (value < 0 || value > 255) {
      return null;
    }
    octets.push(value);
  }
  const [a, b, c, d] = octets;
  if (a === undefined || b === undefined || c === undefined || d === undefined) {
    return null;
  }
  return [a, b, c, d];
}

function parseIpv6Side(
  side: string,
  allowTrailingIpv4: boolean,
): readonly number[] | null {
  if (side.length === 0) {
    return [];
  }
  const tokens = side.split(":");
  const hextets: number[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === undefined || token.length === 0) {
      return null;
    }
    if (token.includes(".")) {
      if (!allowTrailingIpv4 || index !== tokens.length - 1) {
        return null;
      }
      const octets = parseIpv4Octets(token);
      if (octets === null) {
        return null;
      }
      hextets.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      continue;
    }
    if (!IPV6_HEXTET_PATTERN.test(token)) {
      return null;
    }
    hextets.push(Number.parseInt(token, 16));
  }
  return hextets;
}

function parseIpv6Hextets(input: string): readonly number[] | null {
  let address = input;
  const zoneIndex = address.indexOf("%");
  if (zoneIndex !== -1) {
    const zone = address.slice(zoneIndex + 1);
    if (!IPV6_ZONE_PATTERN.test(zone)) {
      return null;
    }
    address = address.slice(0, zoneIndex);
  }
  if (!address.includes(":")) {
    return null;
  }

  const compressionParts = address.split("::");
  if (compressionParts.length > 2) {
    return null;
  }
  const hasCompression = compressionParts.length === 2;
  const leftPart = compressionParts[0] ?? "";
  const rightPart = hasCompression ? (compressionParts[1] ?? "") : "";

  const left = parseIpv6Side(leftPart, !hasCompression);
  const right = hasCompression ? parseIpv6Side(rightPart, true) : [];
  if (left === null || right === null) {
    return null;
  }

  const total = left.length + right.length;
  if (hasCompression) {
    if (total >= 8) {
      return null;
    }
    const zeroFill = Array.from({ length: 8 - total }, () => 0);
    return [...left, ...zeroFill, ...right];
  }
  return total === 8 ? left : null;
}

function formatHextet(value: number): string {
  return value.toString(16).padStart(4, "0");
}

/**
 * Canonicalizes a client IP header value into a stable rate-limit partition key:
 * - IPv4 addresses normalize to canonical dotted-quad (`a.b.c.d`).
 * - IPv4-mapped IPv6 addresses (`::ffff:a.b.c.d` or hex equivalent) normalize to IPv4.
 * - Native IPv6 addresses (compressed, full, bracketed, or zone-qualified) canonicalize
 *   to their expanded `/64` network prefix (`<h1:h2:h3:h4>::/64`).
 * - Unparseable values return null so callers fall back safely to `"direct"`.
 */
export function canonicalizeClientIp(raw: string): string | null {
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_CLIENT_IP_LENGTH ||
    /[\s,\u0000-\u001f\u007f]/.test(trimmed)
  ) {
    return null;
  }

  const hasOpenBracket = trimmed.startsWith("[");
  const hasCloseBracket = trimmed.endsWith("]");
  if (hasOpenBracket !== hasCloseBracket) {
    return null;
  }

  if (!hasOpenBracket) {
    const ipv4 = parseIpv4Octets(trimmed);
    if (ipv4 !== null) {
      return `${ipv4[0]}.${ipv4[1]}.${ipv4[2]}.${ipv4[3]}`;
    }
  }

  const candidate = hasOpenBracket ? trimmed.slice(1, -1) : trimmed;
  const hextets = parseIpv6Hextets(candidate);
  if (hextets === null) {
    return null;
  }

  const [h0, h1, h2, h3, h4, h5, h6, h7] = hextets;
  if (
    h0 === undefined ||
    h1 === undefined ||
    h2 === undefined ||
    h3 === undefined ||
    h4 === undefined ||
    h5 === undefined ||
    h6 === undefined ||
    h7 === undefined
  ) {
    return null;
  }

  // IPv4-mapped IPv6 (`::ffff:0:0/96`) maps onto the corresponding IPv4 address.
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) {
    return `${(h6 >> 8) & 0xff}.${h6 & 0xff}.${(h7 >> 8) & 0xff}.${h7 & 0xff}`;
  }

  return `${formatHextet(h0)}:${formatHextet(h1)}:${formatHextet(h2)}:${formatHextet(h3)}::/64`;
}

/**
 * Resolves the client IP key used to partition unauthenticated rate-limit
 * buckets. When `TRUST_PROXY_CLIENT_IP` is not enabled, ignores any request
 * header and returns `"direct"` so clients cannot spoof bucket keys.
 * IPv4-mapped IPv6 addresses normalize to IPv4 and native IPv6 addresses
 * canonicalize to their expanded `/64` prefix; unparseable headers fall back
 * safely to `"direct"`.
 */
export function resolveClientIpKey(request: Request, env: ConfigEnv): string {
  if (!resolveTrustProxyClientIp(env)) {
    return DIRECT_CLIENT_IP_KEY;
  }
  const raw = request.headers.get(TRUSTED_CLIENT_IP_HEADER);
  if (raw === null) {
    return DIRECT_CLIENT_IP_KEY;
  }
  return canonicalizeClientIp(raw) ?? DIRECT_CLIENT_IP_KEY;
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
 * Reads the per-Member concurrent pending-Avatar reservation cap from
 * deployment configuration (default 2).
 */
export function resolveAvatarPendingMaxCount(env: ConfigEnv): number {
  return positiveInteger(env.AVATAR_PENDING_MAX_COUNT, DEFAULT_AVATAR_PENDING_MAX_COUNT);
}

/**
 * The configured status token hash in lowercase, or null when the setting is
 * unset or is not a SHA-256 in hex (which leaves the route off).
 */
export function resolveBackupStatusTokenHash(env: ConfigEnv): string | null {
  const raw = env.BACKUP_STATUS_TOKEN_SHA256?.trim().toLowerCase() ?? "";
  return /^[0-9a-f]{64}$/.test(raw) ? raw : null;
}

/** The Handle in the operator's `TURN_OFF_TWO_FACTOR_FOR`, typed with or without its @, or null when unset. */
export function resolveTurnOffTwoFactorHandle(env: ConfigEnv): string | null {
  return env.TURN_OFF_TWO_FACTOR_FOR?.trim().replace(/^@/, "").toLowerCase() || null;
}

/** Whether the status token setting holds something that is not a SHA-256 in hex. */
export function isBackupStatusTokenHashInvalid(env: ConfigEnv): boolean {
  return (env.BACKUP_STATUS_TOKEN_SHA256?.trim() ?? "") !== "" && resolveBackupStatusTokenHash(env) === null;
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
 * Reads the R2 delete grace setting: a whole number of seconds from 1 to
 * `R2_DELETE_GRACE_MAX_SECONDS`, or the default (6 hours) when unset. A value
 * set but outside that is `invalid`, and the default is used.
 */
export function readR2DeleteGraceSetting(env: ConfigEnv): { seconds: number; invalid: boolean } {
  const raw = env.ATTACHMENT_R2_DELETE_GRACE_SECONDS;
  if (raw === undefined || raw.trim() === "") {
    return { seconds: R2_DELETE_GRACE_SECONDS, invalid: false };
  }
  const seconds = positiveInteger(raw, 0);
  return seconds >= 1 && seconds <= R2_DELETE_GRACE_MAX_SECONDS
    ? { seconds, invalid: false }
    : { seconds: R2_DELETE_GRACE_SECONDS, invalid: true };
}

/** Reads the R2 delete grace in seconds from deployment configuration (default 6 hours, at most 7 days). */
export function resolveR2DeleteGraceSeconds(env: ConfigEnv): number {
  return readR2DeleteGraceSetting(env).seconds;
}

/**
 * Reads the most Messages one unit of Migration 18's search index rebuild may
 * index, falling back to `fallback`. Lowering it makes each unit, and so each
 * pause it adds to requests, smaller; tests use it to rebuild in many units.
 */
export function resolveSearchIndexRebuildUnitMessages(env: ConfigEnv, fallback: number): number {
  return positiveInteger(env.SEARCH_INDEX_REBUILD_UNIT_MESSAGES, fallback);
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
