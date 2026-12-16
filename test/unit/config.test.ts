import { describe, expect, it } from "vitest";

import {
  DEFAULT_ADMIN_INVITE_RATE_LIMIT_MAX,
  DEFAULT_ADMIN_INVITE_RATE_LIMIT_WINDOW_SECONDS,
  DEFAULT_ADMIN_MEMBER_RATE_LIMIT_MAX,
  DEFAULT_ADMIN_MEMBER_RATE_LIMIT_WINDOW_SECONDS,
  DEFAULT_ADMIN_WORKSPACE_RATE_LIMIT_MAX,
  DEFAULT_ADMIN_WORKSPACE_RATE_LIMIT_WINDOW_SECONDS,
  DEFAULT_ATTACHMENT_CLEANUP_SWEEP_SECONDS,
  DEFAULT_ATTACHMENT_PENDING_TTL_SECONDS,
  DEFAULT_INVITE_ACCEPT_RATE_LIMIT_MAX,
  DEFAULT_INVITE_ACCEPT_RATE_LIMIT_WINDOW_SECONDS,
  DEFAULT_INVITE_INSPECT_RATE_LIMIT_MAX,
  DEFAULT_INVITE_INSPECT_RATE_LIMIT_WINDOW_SECONDS,
  DEFAULT_PASSWORD_CHANGE_RATE_LIMIT_MAX,
  DEFAULT_PASSWORD_CHANGE_RATE_LIMIT_WINDOW_SECONDS,
  DEFAULT_PASSWORD_RESET_ACCEPT_RATE_LIMIT_MAX,
  DEFAULT_PASSWORD_RESET_ACCEPT_RATE_LIMIT_WINDOW_SECONDS,
  DEFAULT_PASSWORD_RESET_INSPECT_RATE_LIMIT_MAX,
  DEFAULT_PASSWORD_RESET_INSPECT_RATE_LIMIT_WINDOW_SECONDS,
  DEFAULT_SETUP_RATE_LIMIT_MAX,
  DEFAULT_SETUP_RATE_LIMIT_WINDOW_SECONDS,
  DEFAULT_SIGN_IN_RATE_LIMIT_MAX,
  DEFAULT_SIGN_IN_RATE_LIMIT_WINDOW_SECONDS,
  isOriginAllowed,
  resolveAdminInviteRateLimit,
  resolveAdminMemberRateLimit,
  resolveAdminWorkspaceRateLimit,
  resolveAppOrigin,
  resolveAttachmentCleanupSweepSeconds,
  resolveAttachmentPendingTtlSeconds,
  resolveCookieSecure,
  resolveInviteAcceptRateLimit,
  resolveInviteInspectRateLimit,
  resolveInviteUrl,
  resolvePasswordChangeRateLimit,
  resolvePasswordResetAcceptRateLimit,
  resolvePasswordResetInspectRateLimit,
  resolveResetUrl,
  resolveSetupRateLimit,
  resolveSetupUrl,
  resolveSignInRateLimit,
} from "../../src/worker/config";

describe("resolveAppOrigin", () => {
  it("normalizes a configured http(s) application URL to its origin", () => {
    expect(resolveAppOrigin({ APP_URL: "http://localhost:5173" })).toBe("http://localhost:5173");
    expect(resolveAppOrigin({ APP_URL: "https://chat.example.test/" })).toBe("https://chat.example.test");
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
    expect(resolveSetupUrl({ APP_URL: "http://localhost:5173" })).toBe("http://localhost:5173/setup");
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
    expect(resolveCookieSecure({ ENVIRONMENT: "test", APP_URL: "http://127.0.0.1:4000" })).toBe(false);
    expect(resolveCookieSecure({ ENVIRONMENT: "development", APP_URL: "http://localhost:5173" })).toBe(
      false,
    );
  });

  it("is true in production and when APP_URL is https", () => {
    expect(resolveCookieSecure({ ENVIRONMENT: "production", APP_URL: "https://chat.example.test" })).toBe(
      true,
    );
    expect(resolveCookieSecure({ ENVIRONMENT: "test", APP_URL: "https://chat.example.test" })).toBe(true);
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

describe("resolveSetupRateLimit", () => {
  it("uses documented deployment defaults", () => {
    expect(resolveSetupRateLimit({})).toEqual({
      maxAttempts: DEFAULT_SETUP_RATE_LIMIT_MAX,
      windowSeconds: DEFAULT_SETUP_RATE_LIMIT_WINDOW_SECONDS,
    });
    expect(DEFAULT_SETUP_RATE_LIMIT_MAX).toBe(10);
    expect(DEFAULT_SETUP_RATE_LIMIT_WINDOW_SECONDS).toBe(900);
  });

  it("reads positive integer overrides from environment configuration", () => {
    expect(
      resolveSetupRateLimit({
        SETUP_RATE_LIMIT_MAX: "3",
        SETUP_RATE_LIMIT_WINDOW_SECONDS: "60",
      }),
    ).toEqual({ maxAttempts: 3, windowSeconds: 60 });
  });

  it("falls back to defaults for missing, zero, negative, or non-integer values", () => {
    for (const value of ["", "0", "-5", "1.5", "abc", " "]) {
      expect(resolveSetupRateLimit({ SETUP_RATE_LIMIT_MAX: value })).toEqual({
        maxAttempts: DEFAULT_SETUP_RATE_LIMIT_MAX,
        windowSeconds: DEFAULT_SETUP_RATE_LIMIT_WINDOW_SECONDS,
      });
      expect(resolveSetupRateLimit({ SETUP_RATE_LIMIT_WINDOW_SECONDS: value })).toEqual({
        maxAttempts: DEFAULT_SETUP_RATE_LIMIT_MAX,
        windowSeconds: DEFAULT_SETUP_RATE_LIMIT_WINDOW_SECONDS,
      });
    }
  });
});

describe("resolveSignInRateLimit", () => {
  it("uses documented deployment defaults", () => {
    expect(resolveSignInRateLimit({})).toEqual({
      maxAttempts: DEFAULT_SIGN_IN_RATE_LIMIT_MAX,
      windowSeconds: DEFAULT_SIGN_IN_RATE_LIMIT_WINDOW_SECONDS,
    });
    expect(DEFAULT_SIGN_IN_RATE_LIMIT_MAX).toBe(10);
    expect(DEFAULT_SIGN_IN_RATE_LIMIT_WINDOW_SECONDS).toBe(900);
  });

  it("reads positive integer overrides from environment configuration", () => {
    expect(
      resolveSignInRateLimit({
        SIGN_IN_RATE_LIMIT_MAX: "4",
        SIGN_IN_RATE_LIMIT_WINDOW_SECONDS: "120",
      }),
    ).toEqual({ maxAttempts: 4, windowSeconds: 120 });
  });

  it("falls back to defaults for missing, zero, negative, or non-integer values", () => {
    for (const value of ["", "0", "-5", "1.5", "abc", " "]) {
      expect(resolveSignInRateLimit({ SIGN_IN_RATE_LIMIT_MAX: value })).toEqual({
        maxAttempts: DEFAULT_SIGN_IN_RATE_LIMIT_MAX,
        windowSeconds: DEFAULT_SIGN_IN_RATE_LIMIT_WINDOW_SECONDS,
      });
      expect(resolveSignInRateLimit({ SIGN_IN_RATE_LIMIT_WINDOW_SECONDS: value })).toEqual({
        maxAttempts: DEFAULT_SIGN_IN_RATE_LIMIT_MAX,
        windowSeconds: DEFAULT_SIGN_IN_RATE_LIMIT_WINDOW_SECONDS,
      });
    }
  });

  it("is independent of setup throttling settings", () => {
    expect(
      resolveSignInRateLimit({
        SETUP_RATE_LIMIT_MAX: "1",
        SETUP_RATE_LIMIT_WINDOW_SECONDS: "1",
      }),
    ).toEqual({
      maxAttempts: DEFAULT_SIGN_IN_RATE_LIMIT_MAX,
      windowSeconds: DEFAULT_SIGN_IN_RATE_LIMIT_WINDOW_SECONDS,
    });
  });
});

describe("resolvePasswordChangeRateLimit", () => {
  it("uses documented deployment defaults", () => {
    expect(resolvePasswordChangeRateLimit({})).toEqual({
      maxAttempts: DEFAULT_PASSWORD_CHANGE_RATE_LIMIT_MAX,
      windowSeconds: DEFAULT_PASSWORD_CHANGE_RATE_LIMIT_WINDOW_SECONDS,
    });
    expect(DEFAULT_PASSWORD_CHANGE_RATE_LIMIT_MAX).toBe(10);
    expect(DEFAULT_PASSWORD_CHANGE_RATE_LIMIT_WINDOW_SECONDS).toBe(900);
  });

  it("reads positive integer overrides from environment configuration", () => {
    expect(
      resolvePasswordChangeRateLimit({
        PASSWORD_CHANGE_RATE_LIMIT_MAX: "3",
        PASSWORD_CHANGE_RATE_LIMIT_WINDOW_SECONDS: "60",
      }),
    ).toEqual({ maxAttempts: 3, windowSeconds: 60 });
  });

  it("falls back to defaults for missing, zero, negative, or non-integer values", () => {
    for (const value of ["", "0", "-5", "1.5", "abc", " "]) {
      expect(resolvePasswordChangeRateLimit({ PASSWORD_CHANGE_RATE_LIMIT_MAX: value })).toEqual({
        maxAttempts: DEFAULT_PASSWORD_CHANGE_RATE_LIMIT_MAX,
        windowSeconds: DEFAULT_PASSWORD_CHANGE_RATE_LIMIT_WINDOW_SECONDS,
      });
      expect(
        resolvePasswordChangeRateLimit({ PASSWORD_CHANGE_RATE_LIMIT_WINDOW_SECONDS: value }),
      ).toEqual({
        maxAttempts: DEFAULT_PASSWORD_CHANGE_RATE_LIMIT_MAX,
        windowSeconds: DEFAULT_PASSWORD_CHANGE_RATE_LIMIT_WINDOW_SECONDS,
      });
    }
  });
});

describe("resolveInviteInspectRateLimit", () => {
  it("uses documented deployment defaults", () => {
    expect(resolveInviteInspectRateLimit({})).toEqual({
      maxAttempts: DEFAULT_INVITE_INSPECT_RATE_LIMIT_MAX,
      windowSeconds: DEFAULT_INVITE_INSPECT_RATE_LIMIT_WINDOW_SECONDS,
    });
    expect(DEFAULT_INVITE_INSPECT_RATE_LIMIT_MAX).toBe(10);
    expect(DEFAULT_INVITE_INSPECT_RATE_LIMIT_WINDOW_SECONDS).toBe(900);
  });

  it("reads positive integer overrides from environment configuration", () => {
    expect(
      resolveInviteInspectRateLimit({
        INVITE_INSPECT_RATE_LIMIT_MAX: "3",
        INVITE_INSPECT_RATE_LIMIT_WINDOW_SECONDS: "60",
      }),
    ).toEqual({ maxAttempts: 3, windowSeconds: 60 });
  });

  it("falls back to defaults for missing, zero, negative, or non-integer values", () => {
    for (const value of ["", "0", "-5", "1.5", "abc", " "]) {
      expect(resolveInviteInspectRateLimit({ INVITE_INSPECT_RATE_LIMIT_MAX: value })).toEqual({
        maxAttempts: DEFAULT_INVITE_INSPECT_RATE_LIMIT_MAX,
        windowSeconds: DEFAULT_INVITE_INSPECT_RATE_LIMIT_WINDOW_SECONDS,
      });
      expect(
        resolveInviteInspectRateLimit({ INVITE_INSPECT_RATE_LIMIT_WINDOW_SECONDS: value }),
      ).toEqual({
        maxAttempts: DEFAULT_INVITE_INSPECT_RATE_LIMIT_MAX,
        windowSeconds: DEFAULT_INVITE_INSPECT_RATE_LIMIT_WINDOW_SECONDS,
      });
    }
  });
});

describe("resolveInviteAcceptRateLimit", () => {
  it("uses documented deployment defaults", () => {
    expect(resolveInviteAcceptRateLimit({})).toEqual({
      maxAttempts: DEFAULT_INVITE_ACCEPT_RATE_LIMIT_MAX,
      windowSeconds: DEFAULT_INVITE_ACCEPT_RATE_LIMIT_WINDOW_SECONDS,
    });
    expect(DEFAULT_INVITE_ACCEPT_RATE_LIMIT_MAX).toBe(10);
    expect(DEFAULT_INVITE_ACCEPT_RATE_LIMIT_WINDOW_SECONDS).toBe(900);
  });

  it("reads positive integer overrides from environment configuration", () => {
    expect(
      resolveInviteAcceptRateLimit({
        INVITE_ACCEPT_RATE_LIMIT_MAX: "4",
        INVITE_ACCEPT_RATE_LIMIT_WINDOW_SECONDS: "120",
      }),
    ).toEqual({ maxAttempts: 4, windowSeconds: 120 });
  });

  it("is independent of invite inspection and admin invite throttling", () => {
    expect(
      resolveInviteAcceptRateLimit({
        INVITE_INSPECT_RATE_LIMIT_MAX: "1",
        INVITE_INSPECT_RATE_LIMIT_WINDOW_SECONDS: "1",
        ADMIN_INVITE_RATE_LIMIT_MAX: "1",
        ADMIN_INVITE_RATE_LIMIT_WINDOW_SECONDS: "1",
      }),
    ).toEqual({
      maxAttempts: DEFAULT_INVITE_ACCEPT_RATE_LIMIT_MAX,
      windowSeconds: DEFAULT_INVITE_ACCEPT_RATE_LIMIT_WINDOW_SECONDS,
    });
  });

  it("falls back to defaults for invalid values", () => {
    for (const value of ["", "0", "-5", "1.5", "abc", " "]) {
      expect(resolveInviteAcceptRateLimit({ INVITE_ACCEPT_RATE_LIMIT_MAX: value })).toEqual({
        maxAttempts: DEFAULT_INVITE_ACCEPT_RATE_LIMIT_MAX,
        windowSeconds: DEFAULT_INVITE_ACCEPT_RATE_LIMIT_WINDOW_SECONDS,
      });
      expect(
        resolveInviteAcceptRateLimit({ INVITE_ACCEPT_RATE_LIMIT_WINDOW_SECONDS: value }),
      ).toEqual({
        maxAttempts: DEFAULT_INVITE_ACCEPT_RATE_LIMIT_MAX,
        windowSeconds: DEFAULT_INVITE_ACCEPT_RATE_LIMIT_WINDOW_SECONDS,
      });
    }
  });
});

describe("resolveAdminInviteRateLimit", () => {
  it("uses documented deployment defaults", () => {
    expect(resolveAdminInviteRateLimit({})).toEqual({
      maxAttempts: DEFAULT_ADMIN_INVITE_RATE_LIMIT_MAX,
      windowSeconds: DEFAULT_ADMIN_INVITE_RATE_LIMIT_WINDOW_SECONDS,
    });
    expect(DEFAULT_ADMIN_INVITE_RATE_LIMIT_MAX).toBe(10);
    expect(DEFAULT_ADMIN_INVITE_RATE_LIMIT_WINDOW_SECONDS).toBe(900);
  });

  it("reads positive integer overrides and ignores unrelated throttle settings", () => {
    expect(
      resolveAdminInviteRateLimit({
        ADMIN_INVITE_RATE_LIMIT_MAX: "5",
        ADMIN_INVITE_RATE_LIMIT_WINDOW_SECONDS: "300",
        INVITE_ACCEPT_RATE_LIMIT_MAX: "99",
      }),
    ).toEqual({ maxAttempts: 5, windowSeconds: 300 });
  });

  it("falls back to defaults for invalid values", () => {
    for (const value of ["", "0", "-5", "1.5", "abc", " "]) {
      expect(resolveAdminInviteRateLimit({ ADMIN_INVITE_RATE_LIMIT_MAX: value })).toEqual({
        maxAttempts: DEFAULT_ADMIN_INVITE_RATE_LIMIT_MAX,
        windowSeconds: DEFAULT_ADMIN_INVITE_RATE_LIMIT_WINDOW_SECONDS,
      });
      expect(
        resolveAdminInviteRateLimit({ ADMIN_INVITE_RATE_LIMIT_WINDOW_SECONDS: value }),
      ).toEqual({
        maxAttempts: DEFAULT_ADMIN_INVITE_RATE_LIMIT_MAX,
        windowSeconds: DEFAULT_ADMIN_INVITE_RATE_LIMIT_WINDOW_SECONDS,
      });
    }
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

describe("resolvePasswordResetInspectRateLimit", () => {
  it("uses documented deployment defaults", () => {
    expect(resolvePasswordResetInspectRateLimit({})).toEqual({
      maxAttempts: DEFAULT_PASSWORD_RESET_INSPECT_RATE_LIMIT_MAX,
      windowSeconds: DEFAULT_PASSWORD_RESET_INSPECT_RATE_LIMIT_WINDOW_SECONDS,
    });
    expect(DEFAULT_PASSWORD_RESET_INSPECT_RATE_LIMIT_MAX).toBe(10);
    expect(DEFAULT_PASSWORD_RESET_INSPECT_RATE_LIMIT_WINDOW_SECONDS).toBe(900);
  });

  it("reads positive integer overrides and ignores unrelated throttles", () => {
    expect(
      resolvePasswordResetInspectRateLimit({
        PASSWORD_RESET_INSPECT_RATE_LIMIT_MAX: "4",
        PASSWORD_RESET_INSPECT_RATE_LIMIT_WINDOW_SECONDS: "120",
        INVITE_INSPECT_RATE_LIMIT_MAX: "99",
        PASSWORD_RESET_ACCEPT_RATE_LIMIT_MAX: "99",
      }),
    ).toEqual({ maxAttempts: 4, windowSeconds: 120 });
  });

  it("falls back to defaults for invalid values", () => {
    for (const value of ["", "0", "-5", "1.5", "abc", " "]) {
      expect(resolvePasswordResetInspectRateLimit({ PASSWORD_RESET_INSPECT_RATE_LIMIT_MAX: value })).toEqual({
        maxAttempts: DEFAULT_PASSWORD_RESET_INSPECT_RATE_LIMIT_MAX,
        windowSeconds: DEFAULT_PASSWORD_RESET_INSPECT_RATE_LIMIT_WINDOW_SECONDS,
      });
      expect(
        resolvePasswordResetInspectRateLimit({ PASSWORD_RESET_INSPECT_RATE_LIMIT_WINDOW_SECONDS: value }),
      ).toEqual({
        maxAttempts: DEFAULT_PASSWORD_RESET_INSPECT_RATE_LIMIT_MAX,
        windowSeconds: DEFAULT_PASSWORD_RESET_INSPECT_RATE_LIMIT_WINDOW_SECONDS,
      });
    }
  });
});

describe("resolvePasswordResetAcceptRateLimit", () => {
  it("uses documented deployment defaults", () => {
    expect(resolvePasswordResetAcceptRateLimit({})).toEqual({
      maxAttempts: DEFAULT_PASSWORD_RESET_ACCEPT_RATE_LIMIT_MAX,
      windowSeconds: DEFAULT_PASSWORD_RESET_ACCEPT_RATE_LIMIT_WINDOW_SECONDS,
    });
    expect(DEFAULT_PASSWORD_RESET_ACCEPT_RATE_LIMIT_MAX).toBe(10);
    expect(DEFAULT_PASSWORD_RESET_ACCEPT_RATE_LIMIT_WINDOW_SECONDS).toBe(900);
  });

  it("reads positive integer overrides and ignores unrelated throttles", () => {
    expect(
      resolvePasswordResetAcceptRateLimit({
        PASSWORD_RESET_ACCEPT_RATE_LIMIT_MAX: "3",
        PASSWORD_RESET_ACCEPT_RATE_LIMIT_WINDOW_SECONDS: "60",
        PASSWORD_RESET_INSPECT_RATE_LIMIT_MAX: "99",
        ADMIN_MEMBER_RATE_LIMIT_MAX: "99",
      }),
    ).toEqual({ maxAttempts: 3, windowSeconds: 60 });
  });

  it("falls back to defaults for invalid values", () => {
    for (const value of ["", "0", "-5", "1.5", "abc", " "]) {
      expect(resolvePasswordResetAcceptRateLimit({ PASSWORD_RESET_ACCEPT_RATE_LIMIT_MAX: value })).toEqual({
        maxAttempts: DEFAULT_PASSWORD_RESET_ACCEPT_RATE_LIMIT_MAX,
        windowSeconds: DEFAULT_PASSWORD_RESET_ACCEPT_RATE_LIMIT_WINDOW_SECONDS,
      });
      expect(
        resolvePasswordResetAcceptRateLimit({ PASSWORD_RESET_ACCEPT_RATE_LIMIT_WINDOW_SECONDS: value }),
      ).toEqual({
        maxAttempts: DEFAULT_PASSWORD_RESET_ACCEPT_RATE_LIMIT_MAX,
        windowSeconds: DEFAULT_PASSWORD_RESET_ACCEPT_RATE_LIMIT_WINDOW_SECONDS,
      });
    }
  });
});

describe("resolveAdminMemberRateLimit", () => {
  it("uses documented deployment defaults", () => {
    expect(resolveAdminMemberRateLimit({})).toEqual({
      maxAttempts: DEFAULT_ADMIN_MEMBER_RATE_LIMIT_MAX,
      windowSeconds: DEFAULT_ADMIN_MEMBER_RATE_LIMIT_WINDOW_SECONDS,
    });
    expect(DEFAULT_ADMIN_MEMBER_RATE_LIMIT_MAX).toBe(10);
    expect(DEFAULT_ADMIN_MEMBER_RATE_LIMIT_WINDOW_SECONDS).toBe(900);
  });

  it("reads positive integer overrides and ignores unrelated throttles", () => {
    expect(
      resolveAdminMemberRateLimit({
        ADMIN_MEMBER_RATE_LIMIT_MAX: "5",
        ADMIN_MEMBER_RATE_LIMIT_WINDOW_SECONDS: "300",
        ADMIN_INVITE_RATE_LIMIT_MAX: "99",
        ADMIN_WORKSPACE_RATE_LIMIT_MAX: "99",
      }),
    ).toEqual({ maxAttempts: 5, windowSeconds: 300 });
  });

  it("falls back to defaults for invalid values", () => {
    for (const value of ["", "0", "-5", "1.5", "abc", " "]) {
      expect(resolveAdminMemberRateLimit({ ADMIN_MEMBER_RATE_LIMIT_MAX: value })).toEqual({
        maxAttempts: DEFAULT_ADMIN_MEMBER_RATE_LIMIT_MAX,
        windowSeconds: DEFAULT_ADMIN_MEMBER_RATE_LIMIT_WINDOW_SECONDS,
      });
      expect(resolveAdminMemberRateLimit({ ADMIN_MEMBER_RATE_LIMIT_WINDOW_SECONDS: value })).toEqual({
        maxAttempts: DEFAULT_ADMIN_MEMBER_RATE_LIMIT_MAX,
        windowSeconds: DEFAULT_ADMIN_MEMBER_RATE_LIMIT_WINDOW_SECONDS,
      });
    }
  });
});

describe("resolveAdminWorkspaceRateLimit", () => {
  it("uses documented deployment defaults", () => {
    expect(resolveAdminWorkspaceRateLimit({})).toEqual({
      maxAttempts: DEFAULT_ADMIN_WORKSPACE_RATE_LIMIT_MAX,
      windowSeconds: DEFAULT_ADMIN_WORKSPACE_RATE_LIMIT_WINDOW_SECONDS,
    });
    expect(DEFAULT_ADMIN_WORKSPACE_RATE_LIMIT_MAX).toBe(10);
    expect(DEFAULT_ADMIN_WORKSPACE_RATE_LIMIT_WINDOW_SECONDS).toBe(900);
  });

  it("reads positive integer overrides and ignores unrelated throttles", () => {
    expect(
      resolveAdminWorkspaceRateLimit({
        ADMIN_WORKSPACE_RATE_LIMIT_MAX: "2",
        ADMIN_WORKSPACE_RATE_LIMIT_WINDOW_SECONDS: "30",
        ADMIN_MEMBER_RATE_LIMIT_MAX: "99",
      }),
    ).toEqual({ maxAttempts: 2, windowSeconds: 30 });
  });

  it("falls back to defaults for invalid values", () => {
    for (const value of ["", "0", "-5", "1.5", "abc", " "]) {
      expect(resolveAdminWorkspaceRateLimit({ ADMIN_WORKSPACE_RATE_LIMIT_MAX: value })).toEqual({
        maxAttempts: DEFAULT_ADMIN_WORKSPACE_RATE_LIMIT_MAX,
        windowSeconds: DEFAULT_ADMIN_WORKSPACE_RATE_LIMIT_WINDOW_SECONDS,
      });
      expect(resolveAdminWorkspaceRateLimit({ ADMIN_WORKSPACE_RATE_LIMIT_WINDOW_SECONDS: value })).toEqual({
        maxAttempts: DEFAULT_ADMIN_WORKSPACE_RATE_LIMIT_MAX,
        windowSeconds: DEFAULT_ADMIN_WORKSPACE_RATE_LIMIT_WINDOW_SECONDS,
      });
    }
  });
});

describe("attachment expiry and cleanup configuration", () => {
  it("defaults to a 24-hour pending TTL and a 60-second cleanup sweep", () => {
    expect(DEFAULT_ATTACHMENT_PENDING_TTL_SECONDS).toBe(24 * 60 * 60);
    expect(DEFAULT_ATTACHMENT_CLEANUP_SWEEP_SECONDS).toBe(60);
    expect(resolveAttachmentPendingTtlSeconds({})).toBe(DEFAULT_ATTACHMENT_PENDING_TTL_SECONDS);
    expect(resolveAttachmentCleanupSweepSeconds({})).toBe(DEFAULT_ATTACHMENT_CLEANUP_SWEEP_SECONDS);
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
