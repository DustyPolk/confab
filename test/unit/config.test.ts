import { describe, expect, it } from "vitest";

import {
  DEFAULT_PASSWORD_CHANGE_RATE_LIMIT_MAX,
  DEFAULT_PASSWORD_CHANGE_RATE_LIMIT_WINDOW_SECONDS,
  DEFAULT_SETUP_RATE_LIMIT_MAX,
  DEFAULT_SETUP_RATE_LIMIT_WINDOW_SECONDS,
  DEFAULT_SIGN_IN_RATE_LIMIT_MAX,
  DEFAULT_SIGN_IN_RATE_LIMIT_WINDOW_SECONDS,
  isOriginAllowed,
  resolveAppOrigin,
  resolveCookieSecure,
  resolvePasswordChangeRateLimit,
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
