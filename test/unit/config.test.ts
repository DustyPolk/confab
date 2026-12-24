import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  DEFAULT_ATTACHMENT_CLEANUP_SWEEP_SECONDS,
  DEFAULT_ATTACHMENT_PENDING_MAX_BYTES,
  DEFAULT_ATTACHMENT_PENDING_MAX_COUNT,
  DEFAULT_ATTACHMENT_PENDING_TTL_SECONDS,
  DEFAULT_ATTACHMENT_WORKSPACE_MAX_BYTES,
  DEFAULT_AVATAR_PENDING_MAX_COUNT,
  DEFAULT_AVATAR_PENDING_TTL_SECONDS,
  DEFAULT_MAX_WEBSOCKETS_PER_USER,
  DIRECT_CLIENT_IP_KEY,
  RATE_LIMIT_POLICIES,
  TRUSTED_CLIENT_IP_HEADER,
  isOriginAllowed,
  resolveAppOrigin,
  resolveAttachmentCleanupSweepSeconds,
  resolveAttachmentPendingTtlSeconds,
  resolveAttachmentQuotas,
  readR2DeleteGraceSetting,
  resolveR2DeleteGraceSeconds,
  resolveAvatarPendingMaxCount,
  resolveAvatarPendingTtlSeconds,
  resolveClientIpKey,
  resolveCookieSecure,
  resolveInviteUrl,
  resolveMaxWebSocketsPerUser,
  resolveRateLimit,
  resolveResetUrl,
  resolveSetupUrl,
  resolveTrustProxyClientIp,
  type ConfigEnv,
  type RateLimitPartitionKind,
  type RateLimitPolicyName,
} from "../../src/worker/config";

describe("resolveAppOrigin", () => {
  it("normalizes a configured http(s) application URL to its origin", () => {
    expect(resolveAppOrigin({ APP_URL: "http://localhost:5173" })).toBe("http://localhost:5173");
    expect(resolveAppOrigin({ APP_URL: "https://chat.example.test/" })).toBe(
      "https://chat.example.test",
    );
    expect(resolveAppOrigin({ APP_URL: "https://chat.example.test/some/path" })).toBe(
      "https://chat.example.test",
    );
  });

  it("returns null when APP_URL is missing, blank, or not an http(s) URL", () => {
    expect(resolveAppOrigin({})).toBeNull();
    expect(resolveAppOrigin({ APP_URL: "   " })).toBeNull();
    expect(resolveAppOrigin({ APP_URL: "not a url" })).toBeNull();
    expect(resolveAppOrigin({ APP_URL: "ftp://chat.example.test" })).toBeNull();
    expect(resolveAppOrigin({ APP_URL: "javascript:alert(1)" })).toBeNull();
    expect(resolveAppOrigin({ APP_URL: "https://user:pass@chat.example.test" })).toBeNull();
  });
});

describe("resolveSetupUrl", () => {
  it("builds the setup URL from APP_URL, never from request headers", () => {
    expect(resolveSetupUrl({ APP_URL: "http://localhost:5173" })).toBe(
      "http://localhost:5173/setup",
    );
    expect(resolveSetupUrl({ APP_URL: "https://chat.example.test/" })).toBe(
      "https://chat.example.test/setup",
    );
  });

  it("returns null when APP_URL is unusable", () => {
    expect(resolveSetupUrl({})).toBeNull();
    expect(resolveSetupUrl({ APP_URL: "nonsense" })).toBeNull();
  });
});

describe("resolveInviteUrl", () => {
  it("builds an /invite link with the raw token in the URL fragment from APP_URL", () => {
    expect(resolveInviteUrl({ APP_URL: "http://localhost:5173" }, "inv_abc")).toBe(
      "http://localhost:5173/invite#inv_abc",
    );
    expect(resolveInviteUrl({ APP_URL: "https://chat.example.test/" }, "inv_abc")).toBe(
      "https://chat.example.test/invite#inv_abc",
    );
  });

  it("keeps the token out of the path, query, and origin", () => {
    const inviteUrl = resolveInviteUrl({ APP_URL: "https://chat.example.test" }, "inv_secret");
    expect(inviteUrl).not.toBeNull();
    const parsed = new URL(inviteUrl ?? "");
    expect(parsed.origin).toBe("https://chat.example.test");
    expect(parsed.pathname).toBe("/invite");
    expect(parsed.search).toBe("");
    expect(parsed.hash).toBe("#inv_secret");
  });

  it("returns null when APP_URL is unusable", () => {
    expect(resolveInviteUrl({}, "inv_abc")).toBeNull();
    expect(resolveInviteUrl({ APP_URL: "nonsense" }, "inv_abc")).toBeNull();
    expect(resolveInviteUrl({ APP_URL: "ftp://chat.example.test" }, "inv_abc")).toBeNull();
  });
});

describe("resolveResetUrl", () => {
  it("builds a /reset link with the raw token in the URL fragment from APP_URL", () => {
    expect(resolveResetUrl({ APP_URL: "http://localhost:5173" }, "rst_abc")).toBe(
      "http://localhost:5173/reset#rst_abc",
    );
    expect(resolveResetUrl({ APP_URL: "https://chat.example.test/" }, "rst_abc")).toBe(
      "https://chat.example.test/reset#rst_abc",
    );
  });

  it("keeps the token out of the path, query, and origin", () => {
    const resetUrl = resolveResetUrl({ APP_URL: "https://chat.example.test" }, "rst_secret");
    expect(resetUrl).not.toBeNull();
    const parsed = new URL(resetUrl ?? "");
    expect(parsed.origin).toBe("https://chat.example.test");
    expect(parsed.pathname).toBe("/reset");
    expect(parsed.search).toBe("");
    expect(parsed.hash).toBe("#rst_secret");
  });

  it("returns null when APP_URL is unusable", () => {
    expect(resolveResetUrl({}, "rst_abc")).toBeNull();
    expect(resolveResetUrl({ APP_URL: "nonsense" }, "rst_abc")).toBeNull();
    expect(resolveResetUrl({ APP_URL: "ftp://chat.example.test" }, "rst_abc")).toBeNull();
  });
});

describe("isOriginAllowed", () => {
  it("accepts only the exact configured origin", () => {
    const env = { APP_URL: "http://localhost:5173" };
    expect(isOriginAllowed("http://localhost:5173", env)).toBe(true);
    expect(isOriginAllowed("http://localhost:5173/", env)).toBe(true);
    expect(isOriginAllowed("https://localhost:5173", env)).toBe(false);
    expect(isOriginAllowed("http://localhost:5174", env)).toBe(false);
    expect(isOriginAllowed("http://localhost:5173.evil.test", env)).toBe(false);
    expect(isOriginAllowed("http://evil.test", env)).toBe(false);
  });

  it("rejects missing, 'null', malformed, and multiple origins", () => {
    const env = { APP_URL: "http://localhost:5173" };
    expect(isOriginAllowed(null, env)).toBe(false);
    expect(isOriginAllowed("", env)).toBe(false);
    expect(isOriginAllowed("null", env)).toBe(false);
    expect(isOriginAllowed("not an origin", env)).toBe(false);
    expect(isOriginAllowed("http://localhost:5173, http://evil.test", env)).toBe(false);
  });

  it("fails closed when APP_URL is not configured", () => {
    expect(isOriginAllowed("http://localhost:5173", {})).toBe(false);
    expect(isOriginAllowed("http://localhost:5173", { APP_URL: "not a url" })).toBe(false);
  });
});

describe("resolveCookieSecure", () => {
  it("is false outside production over plain HTTP", () => {
    expect(resolveCookieSecure({ ENVIRONMENT: "test", APP_URL: "http://127.0.0.1:4000" })).toBe(
      false,
    );
    expect(
      resolveCookieSecure({ ENVIRONMENT: "development", APP_URL: "http://localhost:5173" }),
    ).toBe(false);
  });

  it("is true in production and when APP_URL is https", () => {
    expect(
      resolveCookieSecure({ ENVIRONMENT: "production", APP_URL: "https://chat.example.test" }),
    ).toBe(true);
    expect(
      resolveCookieSecure({ ENVIRONMENT: "test", APP_URL: "https://chat.example.test" }),
    ).toBe(true);
  });

  it("honors an explicit SESSION_COOKIE_SECURE override", () => {
    expect(
      resolveCookieSecure({
        ENVIRONMENT: "production",
        APP_URL: "https://chat.example.test",
        SESSION_COOKIE_SECURE: "false",
      }),
    ).toBe(false);
    expect(
      resolveCookieSecure({
        ENVIRONMENT: "test",
        APP_URL: "http://127.0.0.1:4000",
        SESSION_COOKIE_SECURE: "true",
      }),
    ).toBe(true);
  });

  it("ignores unrecognized override values", () => {
    expect(
      resolveCookieSecure({
        ENVIRONMENT: "test",
        APP_URL: "http://127.0.0.1:4000",
        SESSION_COOKIE_SECURE: "maybe",
      }),
    ).toBe(false);
    expect(
      resolveCookieSecure({
        ENVIRONMENT: "production",
        APP_URL: "https://chat.example.test",
        SESSION_COOKIE_SECURE: "  ",
      }),
    ).toBe(true);
  });
});

describe("trusted client IP forwarding configuration", () => {
  it("defaults to untrusted and enables only on explicit TRUST_PROXY_CLIENT_IP=true", () => {
    expect(TRUSTED_CLIENT_IP_HEADER).toBe("x-confab-client-ip");
    expect(DIRECT_CLIENT_IP_KEY).toBe("direct");
    expect(resolveTrustProxyClientIp({})).toBe(false);
    expect(resolveTrustProxyClientIp({ ENVIRONMENT: "production" })).toBe(false);
    expect(resolveTrustProxyClientIp({ TRUST_PROXY_CLIENT_IP: "false" })).toBe(false);
    expect(resolveTrustProxyClientIp({ TRUST_PROXY_CLIENT_IP: "1" })).toBe(false);
    expect(resolveTrustProxyClientIp({ TRUST_PROXY_CLIENT_IP: "yes" })).toBe(false);
    expect(resolveTrustProxyClientIp({ TRUST_PROXY_CLIENT_IP: "true" })).toBe(true);
    expect(resolveTrustProxyClientIp({ TRUST_PROXY_CLIENT_IP: " TRUE " })).toBe(true);
  });

  it("ignores the forwarded header when trust is disabled", () => {
    const request = new Request("https://chat.example.test/api/auth/login", {
      headers: { [TRUSTED_CLIENT_IP_HEADER]: "203.0.113.10" },
    });
    expect(resolveClientIpKey(request, {})).toBe("direct");
    expect(resolveClientIpKey(request, { TRUST_PROXY_CLIENT_IP: "false" })).toBe("direct");
  });

  it("extracts and normalizes IPv4, IPv4-mapped IPv6, and IPv6 /64 prefixes when trust is enabled", () => {
    const env: ConfigEnv = { TRUST_PROXY_CLIENT_IP: "true" };
    const ipKey = (headerValue: string): string =>
      resolveClientIpKey(
        new Request("https://chat.example.test/api/auth/login", {
          headers: { [TRUSTED_CLIENT_IP_HEADER]: headerValue },
        }),
        env,
      );

    // IPv4 addresses stay canonical IPv4.
    expect(ipKey("  203.0.113.42  ")).toBe("203.0.113.42");
    expect(ipKey("0.0.0.0")).toBe("0.0.0.0");
    expect(ipKey("255.255.255.255")).toBe("255.255.255.255");

    // IPv4-mapped IPv6 (dotted-quad, hex, bracketed, uppercase, full) normalize to IPv4.
    for (const mapped of [
      "::ffff:203.0.113.42",
      "[::FFFF:203.0.113.42]",
      "0:0:0:0:0:ffff:203.0.113.42",
      "::ffff:cb00:712a",
      "0000:0000:0000:0000:0000:ffff:cb00:712a",
      "::ffff:203.0.113.42%eth0",
    ]) {
      expect(ipKey(mapped), mapped).toBe("203.0.113.42");
    }

    // Native IPv6 (compressed, full, uppercase, bracketed, zone-qualified) canonicalizes to /64.
    for (const samePrefix of [
      "[2001:DB8::1]",
      "2001:db8::2",
      "2001:0db8:0000:0000:0000:0000:0000:0001",
      "2001:db8:0:0:abcd:ef01:2345:6789",
      "2001:db8:0:0:ffff:ffff:ffff:ffff%eth0",
    ]) {
      expect(ipKey(samePrefix), samePrefix).toBe("2001:0db8:0000:0000::/64");
    }
    expect(ipKey("2001:db8:0:1::1")).toBe("2001:0db8:0000:0001::/64");
    expect(ipKey("fe80::1%eth0")).toBe("fe80:0000:0000:0000::/64");
    expect(ipKey("[fe80::abcd:1234%en0]")).toBe("fe80:0000:0000:0000::/64");
    expect(ipKey("::1")).toBe("0000:0000:0000:0000::/64");
    expect(ipKey("::")).toBe("0000:0000:0000:0000::/64");
    expect(ipKey("64:ff9b::203.0.113.42")).toBe("0064:ff9b:0000:0000::/64");
  });

  it("falls back to direct when the header is missing, empty, multi-valued, or unparseable", () => {
    const env: ConfigEnv = { TRUST_PROXY_CLIENT_IP: "true" };
    expect(resolveClientIpKey(new Request("https://chat.example.test/api/auth/login"), env)).toBe(
      "direct",
    );
    for (const invalid of [
      "",
      "   ",
      "not-an-ip",
      "203.0.113.1, 203.0.113.2",
      "203.0.113.1 extra",
      "999.0.0.1",
      "203.0.113.01",
      "203.0.113",
      "203.0.113.1.2",
      "[203.0.113.1]",
      "[2001:db8::1",
      "2001:db8::1]",
      "2001:db8:::1",
      "2001:db8::1::2",
      "1:2:3:4:5:6:7:8:9",
      "1:2:3:4:5:6:7",
      "1:2:3:4:5:6:7:8::",
      ":1",
      "1:",
      "2001:db8::gggg",
      "2001:db8::1%",
      "2001:db8::1%eth0%extra",
      "a".repeat(129),
    ]) {
      const request = new Request("https://chat.example.test/api/auth/login", {
        headers: { [TRUSTED_CLIENT_IP_HEADER]: invalid },
      });
      expect(resolveClientIpKey(request, env), JSON.stringify(invalid)).toBe("direct");
    }
  });
});

describe("RATE_LIMIT_POLICIES and resolveRateLimit", () => {
  const EXPECTED_POLICIES: ReadonlyArray<{
    policy: RateLimitPolicyName;
    maxEnvVar: keyof ConfigEnv;
    windowEnvVar: keyof ConfigEnv;
    defaultMaxAttempts: number;
    defaultWindowSeconds: number;
    partition: RateLimitPartitionKind;
    resetOnSuccess: boolean;
  }> = [
    {
      policy: "setup",
      maxEnvVar: "SETUP_RATE_LIMIT_MAX",
      windowEnvVar: "SETUP_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 10,
      defaultWindowSeconds: 900,
      partition: "ip",
      resetOnSuccess: false,
    },
    {
      policy: "signIn",
      maxEnvVar: "SIGN_IN_RATE_LIMIT_MAX",
      windowEnvVar: "SIGN_IN_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 10,
      defaultWindowSeconds: 900,
      partition: "ip_and_email",
      resetOnSuccess: true,
    },
    {
      policy: "signInIp",
      maxEnvVar: "SIGN_IN_IP_RATE_LIMIT_MAX",
      windowEnvVar: "SIGN_IN_IP_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 50,
      defaultWindowSeconds: 900,
      partition: "ip",
      resetOnSuccess: false,
    },
    {
      policy: "signInEmailGlobal",
      maxEnvVar: "SIGN_IN_EMAIL_GLOBAL_RATE_LIMIT_MAX",
      windowEnvVar: "SIGN_IN_EMAIL_GLOBAL_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 100,
      defaultWindowSeconds: 900,
      partition: "email",
      resetOnSuccess: false,
    },
    {
      policy: "passwordChange",
      maxEnvVar: "PASSWORD_CHANGE_RATE_LIMIT_MAX",
      windowEnvVar: "PASSWORD_CHANGE_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 10,
      defaultWindowSeconds: 900,
      partition: "user",
      resetOnSuccess: true,
    },
    {
      policy: "inviteInspect",
      maxEnvVar: "INVITE_INSPECT_RATE_LIMIT_MAX",
      windowEnvVar: "INVITE_INSPECT_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 10,
      defaultWindowSeconds: 900,
      partition: "ip",
      resetOnSuccess: false,
    },
    {
      policy: "inviteAccept",
      maxEnvVar: "INVITE_ACCEPT_RATE_LIMIT_MAX",
      windowEnvVar: "INVITE_ACCEPT_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 10,
      defaultWindowSeconds: 900,
      partition: "ip",
      resetOnSuccess: false,
    },
    {
      policy: "adminInvite",
      maxEnvVar: "ADMIN_INVITE_RATE_LIMIT_MAX",
      windowEnvVar: "ADMIN_INVITE_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 10,
      defaultWindowSeconds: 900,
      partition: "user",
      resetOnSuccess: false,
    },
    {
      policy: "adminInviteResend",
      maxEnvVar: "ADMIN_INVITE_RESEND_RATE_LIMIT_MAX",
      windowEnvVar: "ADMIN_INVITE_RESEND_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 10,
      defaultWindowSeconds: 900,
      partition: "user",
      resetOnSuccess: false,
    },
    {
      policy: "backupStatus",
      maxEnvVar: "BACKUP_STATUS_RATE_LIMIT_MAX",
      windowEnvVar: "BACKUP_STATUS_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 30,
      defaultWindowSeconds: 3600,
      partition: "global",
      resetOnSuccess: false,
    },
    {
      policy: "slackImport",
      maxEnvVar: "SLACK_IMPORT_RATE_LIMIT_MAX",
      windowEnvVar: "SLACK_IMPORT_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 1200,
      defaultWindowSeconds: 60,
      partition: "user",
      resetOnSuccess: false,
    },
    {
      policy: "webhookWrite",
      maxEnvVar: "WEBHOOK_WRITE_RATE_LIMIT_MAX",
      windowEnvVar: "WEBHOOK_WRITE_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 30,
      defaultWindowSeconds: 900,
      partition: "user",
      resetOnSuccess: false,
    },
    {
      policy: "webhookPost",
      maxEnvVar: "WEBHOOK_POST_RATE_LIMIT_MAX",
      windowEnvVar: "WEBHOOK_POST_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 60,
      defaultWindowSeconds: 60,
      partition: "webhook",
      resetOnSuccess: false,
    },
    {
      policy: "webhookUnknown",
      maxEnvVar: "WEBHOOK_UNKNOWN_RATE_LIMIT_MAX",
      windowEnvVar: "WEBHOOK_UNKNOWN_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 60,
      defaultWindowSeconds: 60,
      partition: "ip",
      resetOnSuccess: false,
    },
    {
      policy: "botWrite",
      maxEnvVar: "BOT_WRITE_RATE_LIMIT_MAX",
      windowEnvVar: "BOT_WRITE_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 30,
      defaultWindowSeconds: 900,
      partition: "user",
      resetOnSuccess: false,
    },
    {
      policy: "botPost",
      maxEnvVar: "BOT_POST_RATE_LIMIT_MAX",
      windowEnvVar: "BOT_POST_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 60,
      defaultWindowSeconds: 60,
      partition: "bot",
      resetOnSuccess: false,
    },
    {
      policy: "botRead",
      maxEnvVar: "BOT_READ_RATE_LIMIT_MAX",
      windowEnvVar: "BOT_READ_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 300,
      defaultWindowSeconds: 60,
      partition: "bot",
      resetOnSuccess: false,
    },
    {
      policy: "adminEmailTest",
      maxEnvVar: "ADMIN_EMAIL_TEST_RATE_LIMIT_MAX",
      windowEnvVar: "ADMIN_EMAIL_TEST_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 5,
      defaultWindowSeconds: 900,
      partition: "user",
      resetOnSuccess: false,
    },
    {
      policy: "twoFactorCode",
      maxEnvVar: "TWO_FACTOR_CODE_RATE_LIMIT_MAX",
      windowEnvVar: "TWO_FACTOR_CODE_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 10,
      defaultWindowSeconds: 3600,
      partition: "user",
      resetOnSuccess: true,
    },
    {
      policy: "passwordResetInspect",
      maxEnvVar: "PASSWORD_RESET_INSPECT_RATE_LIMIT_MAX",
      windowEnvVar: "PASSWORD_RESET_INSPECT_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 10,
      defaultWindowSeconds: 900,
      partition: "ip",
      resetOnSuccess: false,
    },
    {
      policy: "passwordResetAccept",
      maxEnvVar: "PASSWORD_RESET_ACCEPT_RATE_LIMIT_MAX",
      windowEnvVar: "PASSWORD_RESET_ACCEPT_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 10,
      defaultWindowSeconds: 900,
      partition: "ip",
      resetOnSuccess: false,
    },
    {
      policy: "passwordResetRequestIp",
      maxEnvVar: "PASSWORD_RESET_REQUEST_IP_RATE_LIMIT_MAX",
      windowEnvVar: "PASSWORD_RESET_REQUEST_IP_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 5,
      defaultWindowSeconds: 3600,
      partition: "ip",
      resetOnSuccess: false,
    },
    {
      policy: "passwordResetRequestEmail",
      maxEnvVar: "PASSWORD_RESET_REQUEST_EMAIL_RATE_LIMIT_MAX",
      windowEnvVar: "PASSWORD_RESET_REQUEST_EMAIL_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 3,
      defaultWindowSeconds: 3600,
      partition: "email",
      resetOnSuccess: false,
    },
    {
      policy: "passwordResetRequestGlobal",
      maxEnvVar: "PASSWORD_RESET_REQUEST_GLOBAL_RATE_LIMIT_MAX",
      windowEnvVar: "PASSWORD_RESET_REQUEST_GLOBAL_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 30,
      defaultWindowSeconds: 3600,
      partition: "global",
      resetOnSuccess: false,
    },
    {
      policy: "adminMember",
      maxEnvVar: "ADMIN_MEMBER_RATE_LIMIT_MAX",
      windowEnvVar: "ADMIN_MEMBER_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 10,
      defaultWindowSeconds: 900,
      partition: "user",
      resetOnSuccess: false,
    },
    {
      policy: "adminWorkspace",
      maxEnvVar: "ADMIN_WORKSPACE_RATE_LIMIT_MAX",
      windowEnvVar: "ADMIN_WORKSPACE_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 10,
      defaultWindowSeconds: 900,
      partition: "user",
      resetOnSuccess: false,
    },
    {
      policy: "channelCreate",
      maxEnvVar: "CHANNEL_CREATE_RATE_LIMIT_MAX",
      windowEnvVar: "CHANNEL_CREATE_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 10,
      defaultWindowSeconds: 900,
      partition: "user",
      resetOnSuccess: false,
    },
    {
      policy: "attachmentUpload",
      maxEnvVar: "ATTACHMENT_UPLOAD_RATE_LIMIT_MAX",
      windowEnvVar: "ATTACHMENT_UPLOAD_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 60,
      defaultWindowSeconds: 900,
      partition: "user",
      resetOnSuccess: false,
    },
    {
      policy: "attachmentPreviewUpload",
      maxEnvVar: "ATTACHMENT_PREVIEW_UPLOAD_RATE_LIMIT_MAX",
      windowEnvVar: "ATTACHMENT_PREVIEW_UPLOAD_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 60,
      defaultWindowSeconds: 900,
      partition: "user",
      resetOnSuccess: false,
    },
    {
      policy: "avatarUpload",
      maxEnvVar: "AVATAR_UPLOAD_RATE_LIMIT_MAX",
      windowEnvVar: "AVATAR_UPLOAD_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 60,
      defaultWindowSeconds: 900,
      partition: "user",
      resetOnSuccess: false,
    },
    {
      policy: "customEmojiWrite",
      maxEnvVar: "CUSTOM_EMOJI_WRITE_RATE_LIMIT_MAX",
      windowEnvVar: "CUSTOM_EMOJI_WRITE_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 60,
      defaultWindowSeconds: 900,
      partition: "user",
      resetOnSuccess: false,
    },
    {
      policy: "messageSend",
      maxEnvVar: "MESSAGE_SEND_RATE_LIMIT_MAX",
      windowEnvVar: "MESSAGE_SEND_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 120,
      defaultWindowSeconds: 60,
      partition: "user",
      resetOnSuccess: false,
    },
    {
      policy: "messageEdit",
      maxEnvVar: "MESSAGE_EDIT_RATE_LIMIT_MAX",
      windowEnvVar: "MESSAGE_EDIT_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 60,
      defaultWindowSeconds: 60,
      partition: "user",
      resetOnSuccess: false,
    },
    {
      policy: "reactionToggle",
      maxEnvVar: "REACTION_TOGGLE_RATE_LIMIT_MAX",
      windowEnvVar: "REACTION_TOGGLE_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 120,
      defaultWindowSeconds: 60,
      partition: "user",
      resetOnSuccess: false,
    },
    {
      policy: "profileUpdate",
      maxEnvVar: "PROFILE_UPDATE_RATE_LIMIT_MAX",
      windowEnvVar: "PROFILE_UPDATE_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 20,
      defaultWindowSeconds: 900,
      partition: "user",
      resetOnSuccess: false,
    },
    {
      policy: "sessionEnd",
      maxEnvVar: "SESSION_END_RATE_LIMIT_MAX",
      windowEnvVar: "SESSION_END_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 60,
      defaultWindowSeconds: 900,
      partition: "user",
      resetOnSuccess: false,
    },
    {
      policy: "adminResetCancel",
      maxEnvVar: "ADMIN_RESET_CANCEL_RATE_LIMIT_MAX",
      windowEnvVar: "ADMIN_RESET_CANCEL_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 20,
      defaultWindowSeconds: 900,
      partition: "user",
      resetOnSuccess: false,
    },
    {
      policy: "realtimeUpgrade",
      maxEnvVar: "REALTIME_UPGRADE_RATE_LIMIT_MAX",
      windowEnvVar: "REALTIME_UPGRADE_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 60,
      defaultWindowSeconds: 60,
      partition: "user",
      resetOnSuccess: false,
    },
    {
      policy: "realtimeUpgradeIp",
      maxEnvVar: "REALTIME_UPGRADE_IP_RATE_LIMIT_MAX",
      windowEnvVar: "REALTIME_UPGRADE_IP_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 60,
      defaultWindowSeconds: 60,
      partition: "ip",
      resetOnSuccess: false,
    },
    {
      policy: "search",
      maxEnvVar: "SEARCH_RATE_LIMIT_MAX",
      windowEnvVar: "SEARCH_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 60,
      defaultWindowSeconds: 60,
      partition: "user",
      resetOnSuccess: false,
    },
    {
      policy: "channelTopic",
      maxEnvVar: "CHANNEL_TOPIC_RATE_LIMIT_MAX",
      windowEnvVar: "CHANNEL_TOPIC_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 20,
      defaultWindowSeconds: 900,
      partition: "user",
      resetOnSuccess: false,
    },
    {
      policy: "pinToggle",
      maxEnvVar: "PIN_TOGGLE_RATE_LIMIT_MAX",
      windowEnvVar: "PIN_TOGGLE_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 60,
      defaultWindowSeconds: 60,
      partition: "user",
      resetOnSuccess: false,
    },
    {
      policy: "projectWrite",
      maxEnvVar: "PROJECT_WRITE_RATE_LIMIT_MAX",
      windowEnvVar: "PROJECT_WRITE_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 120,
      defaultWindowSeconds: 60,
      partition: "user",
      resetOnSuccess: false,
    },
    {
      policy: "whiteboardWrite",
      maxEnvVar: "WHITEBOARD_WRITE_RATE_LIMIT_MAX",
      windowEnvVar: "WHITEBOARD_WRITE_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 300,
      defaultWindowSeconds: 60,
      partition: "user",
      resetOnSuccess: false,
    },
    {
      policy: "noteWrite",
      maxEnvVar: "NOTE_WRITE_RATE_LIMIT_MAX",
      windowEnvVar: "NOTE_WRITE_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 300,
      defaultWindowSeconds: 60,
      partition: "user",
      resetOnSuccess: false,
    },
    {
      policy: "laterWrite",
      maxEnvVar: "LATER_WRITE_RATE_LIMIT_MAX",
      windowEnvVar: "LATER_WRITE_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 120,
      defaultWindowSeconds: 60,
      partition: "user",
      resetOnSuccess: false,
    },
    {
      policy: "laterRead",
      maxEnvVar: "LATER_READ_RATE_LIMIT_MAX",
      windowEnvVar: "LATER_READ_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 300,
      defaultWindowSeconds: 60,
      partition: "user",
      resetOnSuccess: false,
    },
    {
      policy: "threadList",
      maxEnvVar: "THREAD_LIST_RATE_LIMIT_MAX",
      windowEnvVar: "THREAD_LIST_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 300,
      defaultWindowSeconds: 60,
      partition: "user",
      resetOnSuccess: false,
    },
    {
      policy: "channelMembership",
      maxEnvVar: "CHANNEL_MEMBERSHIP_RATE_LIMIT_MAX",
      windowEnvVar: "CHANNEL_MEMBERSHIP_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 60,
      defaultWindowSeconds: 60,
      partition: "user",
      resetOnSuccess: false,
    },
    {
      policy: "readMark",
      maxEnvVar: "READ_MARK_RATE_LIMIT_MAX",
      windowEnvVar: "READ_MARK_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 1200,
      defaultWindowSeconds: 60,
      partition: "user",
      resetOnSuccess: false,
    },
    {
      policy: "notificationPreference",
      maxEnvVar: "NOTIFICATION_PREFERENCE_RATE_LIMIT_MAX",
      windowEnvVar: "NOTIFICATION_PREFERENCE_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 60,
      defaultWindowSeconds: 60,
      partition: "user",
      resetOnSuccess: false,
    },
    {
      policy: "messageDelete",
      maxEnvVar: "MESSAGE_DELETE_RATE_LIMIT_MAX",
      windowEnvVar: "MESSAGE_DELETE_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 60,
      defaultWindowSeconds: 60,
      partition: "user",
      resetOnSuccess: false,
    },
    {
      policy: "pushSubscription",
      maxEnvVar: "PUSH_SUBSCRIPTION_RATE_LIMIT_MAX",
      windowEnvVar: "PUSH_SUBSCRIPTION_RATE_LIMIT_WINDOW_SECONDS",
      defaultMaxAttempts: 60,
      defaultWindowSeconds: 60,
      partition: "user",
      resetOnSuccess: false,
    },
  ];

  it("preserves every documented environment variable name, partition, resetOnSuccess flag, and deployment default", () => {
    expect(Object.keys(RATE_LIMIT_POLICIES).sort()).toEqual(
      EXPECTED_POLICIES.map((entry) => entry.policy).sort(),
    );

    for (const entry of EXPECTED_POLICIES) {
      expect(RATE_LIMIT_POLICIES[entry.policy]).toEqual({
        maxEnvVar: entry.maxEnvVar,
        windowEnvVar: entry.windowEnvVar,
        defaultMaxAttempts: entry.defaultMaxAttempts,
        defaultWindowSeconds: entry.defaultWindowSeconds,
        partition: entry.partition,
        resetOnSuccess: entry.resetOnSuccess,
      });
      expect(resolveRateLimit({}, entry.policy), entry.policy).toEqual({
        maxAttempts: entry.defaultMaxAttempts,
        windowSeconds: entry.defaultWindowSeconds,
      });
    }
  });

  it("documents every abuse-control policy env var and default in env/production.env.example", () => {
    const template = readFileSync(
      path.resolve(import.meta.dirname, "../../env/production.env.example"),
      "utf8",
    );
    for (const entry of EXPECTED_POLICIES) {
      expect(template, entry.maxEnvVar).toContain(
        `# ${entry.maxEnvVar}=${entry.defaultMaxAttempts}`,
      );
      expect(template, entry.windowEnvVar).toContain(
        `# ${entry.windowEnvVar}=${entry.defaultWindowSeconds}`,
      );
    }
  });

  it("reads positive integer overrides per policy without cross-talk", () => {
    for (const entry of EXPECTED_POLICIES) {
      const overrideEnv: ConfigEnv = {
        [entry.maxEnvVar]: "4",
        [entry.windowEnvVar]: "120",
      };
      expect(resolveRateLimit(overrideEnv, entry.policy), entry.policy).toEqual({
        maxAttempts: 4,
        windowSeconds: 120,
      });
      for (const other of EXPECTED_POLICIES) {
        if (other.policy === entry.policy) {
          continue;
        }
        expect(resolveRateLimit(overrideEnv, other.policy), `${entry.policy} -> ${other.policy}`).toEqual({
          maxAttempts: other.defaultMaxAttempts,
          windowSeconds: other.defaultWindowSeconds,
        });
      }
    }
  });

  it("falls back to defaults for missing, zero, negative, or non-integer values", () => {
    for (const entry of EXPECTED_POLICIES) {
      for (const value of ["", "0", "-5", "1.5", "abc", " "]) {
        expect(
          resolveRateLimit({ [entry.maxEnvVar]: value }, entry.policy),
          `${entry.policy} max=${JSON.stringify(value)}`,
        ).toEqual({
          maxAttempts: entry.defaultMaxAttempts,
          windowSeconds: entry.defaultWindowSeconds,
        });
        expect(
          resolveRateLimit({ [entry.windowEnvVar]: value }, entry.policy),
          `${entry.policy} window=${JSON.stringify(value)}`,
        ).toEqual({
          maxAttempts: entry.defaultMaxAttempts,
          windowSeconds: entry.defaultWindowSeconds,
        });
      }
    }
  });
});

describe("R2 delete grace configuration", () => {
  it("defaults to 6 hours, reads a positive integer override, and rejects anything else", () => {
    expect(resolveR2DeleteGraceSeconds({})).toBe(6 * 60 * 60);
    expect(resolveR2DeleteGraceSeconds({ ATTACHMENT_R2_DELETE_GRACE_SECONDS: "90" })).toBe(90);
    for (const bad of ["0", "-5", "1.5", "six", ""]) {
      expect(resolveR2DeleteGraceSeconds({ ATTACHMENT_R2_DELETE_GRACE_SECONDS: bad }), bad).toBe(6 * 60 * 60);
    }
  });

  it("accepts at most 7 days and flags a value it falls back from, but not an unset one", () => {
    expect(readR2DeleteGraceSetting({})).toEqual({ seconds: 21_600, invalid: false });
    expect(readR2DeleteGraceSetting({ ATTACHMENT_R2_DELETE_GRACE_SECONDS: "604800" })).toEqual({ seconds: 604_800, invalid: false });
    // 1e13 seconds puts the drain's cutoff past what a Date holds, so toISOString() would throw on every sweep.
    for (const bad of ["604801", "10000000000000", "0", "1.5", "six"]) {
      expect(readR2DeleteGraceSetting({ ATTACHMENT_R2_DELETE_GRACE_SECONDS: bad }), bad).toEqual({ seconds: 21_600, invalid: true });
    }
  });
});

describe("attachment expiry and cleanup configuration", () => {
  it("defaults to a 24-hour pending TTL and a 60-second cleanup sweep", () => {
    expect(DEFAULT_ATTACHMENT_PENDING_TTL_SECONDS).toBe(24 * 60 * 60);
    expect(DEFAULT_ATTACHMENT_CLEANUP_SWEEP_SECONDS).toBe(60);
    expect(resolveAttachmentPendingTtlSeconds({})).toBe(DEFAULT_ATTACHMENT_PENDING_TTL_SECONDS);
    expect(resolveAttachmentCleanupSweepSeconds({})).toBe(
      DEFAULT_ATTACHMENT_CLEANUP_SWEEP_SECONDS,
    );
  });

  it("reads positive integer deployment overrides without cross-talk", () => {
    expect(
      resolveAttachmentPendingTtlSeconds({
        ATTACHMENT_PENDING_TTL_SECONDS: "3600",
        ATTACHMENT_CLEANUP_SWEEP_SECONDS: "5",
      }),
    ).toBe(3600);
    expect(
      resolveAttachmentCleanupSweepSeconds({
        ATTACHMENT_PENDING_TTL_SECONDS: "3600",
        ATTACHMENT_CLEANUP_SWEEP_SECONDS: "5",
      }),
    ).toBe(5);
    expect(resolveAttachmentPendingTtlSeconds({ ATTACHMENT_PENDING_TTL_SECONDS: "1" })).toBe(1);
    expect(resolveAttachmentCleanupSweepSeconds({ ATTACHMENT_CLEANUP_SWEEP_SECONDS: "2" })).toBe(2);
  });

  it("falls back to defaults for invalid values", () => {
    for (const value of ["", "0", "-5", "1.5", "abc", " "]) {
      expect(resolveAttachmentPendingTtlSeconds({ ATTACHMENT_PENDING_TTL_SECONDS: value })).toBe(
        DEFAULT_ATTACHMENT_PENDING_TTL_SECONDS,
      );
      expect(resolveAttachmentCleanupSweepSeconds({ ATTACHMENT_CLEANUP_SWEEP_SECONDS: value })).toBe(
        DEFAULT_ATTACHMENT_CLEANUP_SWEEP_SECONDS,
      );
    }
  });
});

describe("attachment pending caps and Workspace byte quota configuration", () => {
  it("defaults to 20 pending files, 250 MB pending bytes per Member, and 5 GB Workspace bytes", () => {
    expect(DEFAULT_ATTACHMENT_PENDING_MAX_COUNT).toBe(20);
    expect(DEFAULT_ATTACHMENT_PENDING_MAX_BYTES).toBe(250 * 1024 * 1024);
    expect(DEFAULT_ATTACHMENT_WORKSPACE_MAX_BYTES).toBe(5 * 1024 * 1024 * 1024);
    expect(resolveAttachmentQuotas({})).toEqual({
      maxPendingCount: 20,
      maxPendingBytes: 250 * 1024 * 1024,
      maxWorkspaceBytes: 5 * 1024 * 1024 * 1024,
    });
  });

  it("reads positive integer overrides and falls back to defaults for invalid values", () => {
    expect(
      resolveAttachmentQuotas({
        ATTACHMENT_PENDING_MAX_COUNT: "3",
        ATTACHMENT_PENDING_MAX_BYTES: "4096",
        ATTACHMENT_WORKSPACE_MAX_BYTES: "16384",
      }),
    ).toEqual({
      maxPendingCount: 3,
      maxPendingBytes: 4096,
      maxWorkspaceBytes: 16384,
    });

    for (const invalid of ["", "0", "-10", "1.5", "abc", " "]) {
      expect(
        resolveAttachmentQuotas({
          ATTACHMENT_PENDING_MAX_COUNT: invalid,
          ATTACHMENT_PENDING_MAX_BYTES: invalid,
          ATTACHMENT_WORKSPACE_MAX_BYTES: invalid,
        }),
      ).toEqual({
        maxPendingCount: DEFAULT_ATTACHMENT_PENDING_MAX_COUNT,
        maxPendingBytes: DEFAULT_ATTACHMENT_PENDING_MAX_BYTES,
        maxWorkspaceBytes: DEFAULT_ATTACHMENT_WORKSPACE_MAX_BYTES,
      });
    }
  });
});

describe("pending Avatar TTL and reservation cap configuration", () => {
  it("defaults to a 15-minute pending TTL and reads positive integer overrides", () => {
    expect(DEFAULT_AVATAR_PENDING_TTL_SECONDS).toBe(15 * 60);
    expect(resolveAvatarPendingTtlSeconds({})).toBe(DEFAULT_AVATAR_PENDING_TTL_SECONDS);
    expect(resolveAvatarPendingTtlSeconds({ AVATAR_PENDING_TTL_SECONDS: "30" })).toBe(30);
    expect(resolveAvatarPendingTtlSeconds({ AVATAR_PENDING_TTL_SECONDS: " 1 " })).toBe(1);
    for (const invalid of ["", "0", "-5", "1.5", "abc", " "]) {
      expect(resolveAvatarPendingTtlSeconds({ AVATAR_PENDING_TTL_SECONDS: invalid })).toBe(
        DEFAULT_AVATAR_PENDING_TTL_SECONDS,
      );
    }
  });

  it("defaults to 2 concurrent pending Avatar reservations per Member and reads positive integer overrides", () => {
    expect(DEFAULT_AVATAR_PENDING_MAX_COUNT).toBe(2);
    expect(resolveAvatarPendingMaxCount({})).toBe(2);
    expect(resolveAvatarPendingMaxCount({ AVATAR_PENDING_MAX_COUNT: "1" })).toBe(1);
    expect(resolveAvatarPendingMaxCount({ AVATAR_PENDING_MAX_COUNT: " 5 " })).toBe(5);
    for (const invalid of ["", "0", "-2", "1.5", "abc", " "]) {
      expect(resolveAvatarPendingMaxCount({ AVATAR_PENDING_MAX_COUNT: invalid })).toBe(
        DEFAULT_AVATAR_PENDING_MAX_COUNT,
      );
    }
  });

  it("documents Avatar rate-limit, pending TTL, pending cap, and unified storage quota knobs in env/production.env.example", () => {
    const template = readFileSync(
      path.resolve(import.meta.dirname, "../../env/production.env.example"),
      "utf8",
    );
    expect(template).toContain("# AVATAR_UPLOAD_RATE_LIMIT_MAX=60");
    expect(template).toContain("# AVATAR_UPLOAD_RATE_LIMIT_WINDOW_SECONDS=900");
    expect(template).toContain("# AVATAR_PENDING_TTL_SECONDS=900");
    expect(template).toContain("# AVATAR_PENDING_MAX_COUNT=2");
    expect(template).toContain("# ATTACHMENT_WORKSPACE_MAX_BYTES=5368709120");
  });
});

describe("realtime WebSocket quota configuration", () => {
  it("defaults to 16 concurrent WebSockets per User", () => {
    expect(DEFAULT_MAX_WEBSOCKETS_PER_USER).toBe(16);
    expect(resolveMaxWebSocketsPerUser({})).toBe(16);
  });

  it("reads positive integer overrides and falls back for invalid values", () => {
    expect(resolveMaxWebSocketsPerUser({ MAX_WEBSOCKETS_PER_USER: "4" })).toBe(4);
    expect(resolveMaxWebSocketsPerUser({ MAX_WEBSOCKETS_PER_USER: " 1 " })).toBe(1);
    for (const value of ["", "0", "-3", "2.5", "abc", " "]) {
      expect(resolveMaxWebSocketsPerUser({ MAX_WEBSOCKETS_PER_USER: value })).toBe(
        DEFAULT_MAX_WEBSOCKETS_PER_USER,
      );
    }
  });
});
