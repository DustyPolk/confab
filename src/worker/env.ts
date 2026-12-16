/**
 * Worker bindings. String bindings come from the env file passed to workerd
 * with `--env-file` (workerd does not read .env or .dev.vars on its own).
 * Static assets are only bound in the production-style config; Vite serves the
 * SPA in development.
 */
export interface Env {
  /** Public application URL; sole source of absolute links and the allowed Origin. */
  APP_URL?: string;
  /** Deployment environment name; "production" enables Secure session cookies. */
  ENVIRONMENT?: string;
  /** Optional explicit override for the session cookie Secure attribute ("true" | "false"). */
  SESSION_COOKIE_SECURE?: string;
  /** Setup throttling: maximum attempts per window (positive integer). */
  SETUP_RATE_LIMIT_MAX?: string;
  /** Setup throttling: window length in seconds (positive integer). */
  SETUP_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Sign-in throttling: maximum attempts per window (positive integer). */
  SIGN_IN_RATE_LIMIT_MAX?: string;
  /** Sign-in throttling: window length in seconds (positive integer). */
  SIGN_IN_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Password-change throttling: maximum attempts per window, per User (positive integer). */
  PASSWORD_CHANGE_RATE_LIMIT_MAX?: string;
  /** Password-change throttling: window length in seconds (positive integer). */
  PASSWORD_CHANGE_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Invite inspection throttling: maximum attempts per window, per deployment (positive integer). */
  INVITE_INSPECT_RATE_LIMIT_MAX?: string;
  /** Invite inspection throttling: window length in seconds (positive integer). */
  INVITE_INSPECT_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Invite acceptance throttling: maximum attempts per window, per deployment (positive integer). */
  INVITE_ACCEPT_RATE_LIMIT_MAX?: string;
  /** Invite acceptance throttling: window length in seconds (positive integer). */
  INVITE_ACCEPT_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Admin invite mutation throttling: maximum attempts per window, per Admin (positive integer). */
  ADMIN_INVITE_RATE_LIMIT_MAX?: string;
  /** Admin invite mutation throttling: window length in seconds (positive integer). */
  ADMIN_INVITE_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Password-reset inspection throttling: maximum attempts per window, per deployment (positive integer). */
  PASSWORD_RESET_INSPECT_RATE_LIMIT_MAX?: string;
  /** Password-reset inspection throttling: window length in seconds (positive integer). */
  PASSWORD_RESET_INSPECT_RATE_LIMIT_WINDOW_SECONDS?: string;
  /** Password-reset acceptance throttling: maximum attempts per window, per deployment (positive integer). */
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
  /**
   * Pending Attachment lifetime in seconds (positive integer; default 86400).
   * Unclaimed uploads are rejected after this and swept by the DO alarm.
   */
  ATTACHMENT_PENDING_TTL_SECONDS?: string;
  /**
   * Attachment maintenance sweep cadence in seconds (positive integer; default
   * 60). Bounds how quickly expired uploads and failed R2 cleanup retries run.
   */
  ATTACHMENT_CLEANUP_SWEEP_SECONDS?: string;
  /**
   * Local R2 bucket binding for Attachment bytes. Object keys are opaque random
   * IDs, never filenames; metadata lives in the Workspace DO's SQLite database.
   */
  FILES: R2Bucket;
  ASSETS?: Fetcher;
}

/** Name of the single Workspace Durable Object instance for this deployment. */
export const WORKSPACE_INSTANCE_NAME = "workspace";
