import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  attachRolledSessionCookie,
  buildClearSessionCookie,
  buildSessionCookie,
} from "../../src/worker/auth/session";
import { resolveCookieSecure, type ConfigEnv } from "../../src/worker/config";
import {
  BASELINE_SECURITY_HEADERS,
  SVG_SANDBOX_CONTENT_SECURITY_POLICY,
  buildSpaContentSecurityPolicy,
} from "../../src/worker/http-security";
import {
  createRouter,
  decodePathSegment,
  defineRoutes,
  errorResponse,
  jsonResponse,
  type RouterAuthHandlers,
} from "../../src/worker/router";
import { handleSpaAsset, handleStaticAsset } from "../../src/worker/static-assets";

interface TestAuth {
  readonly userId: string;
  readonly role: "member" | "admin";
}

const APP_ORIGIN = "https://chat.example.test";
const TEST_ENV: ConfigEnv = { APP_URL: APP_ORIGIN };

/** For routers in which no route takes a bot's key. */
const noBots = () => {
  throw new Error("No route here takes a bot key.");
};

const ALLOW_ALL_AUTH: RouterAuthHandlers<ConfigEnv, null, TestAuth> = {
  authenticateBot: noBots,
  authenticateMember: () => ({ ok: true, context: { userId: "usr_1", role: "member" } }),
  authenticateAdmin: () => ({ ok: true, context: { userId: "usr_1", role: "admin" } }),
};

function makeRequest(
  path: string,
  options: { method?: string; origin?: string | null; headers?: Record<string, string> } = {},
): Request {
  const headers = new Headers(options.headers);
  if (options.origin !== undefined && options.origin !== null) {
    headers.set("origin", options.origin);
  }
  return new Request(`${APP_ORIGIN}${path}`, {
    method: options.method ?? "GET",
    headers,
  });
}

const EXPECTED_PERMISSIONS_POLICY =
  "camera=(), geolocation=(), microphone=(self), payment=(), usb=()";

function expectBaselineHeaders(response: Response): void {
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(response.headers.get("x-frame-options")).toBe("DENY");
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  expect(response.headers.get("permissions-policy")).toBe(EXPECTED_PERMISSIONS_POLICY);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
}

describe("decodePathSegment", () => {
  it("decodes valid plain, percent-encoded, and multi-byte UTF-8 segments", () => {
    expect(decodePathSegment("cnv_123")).toBe("cnv_123");
    expect(decodePathSegment("hello%20world")).toBe("hello world");
    expect(decodePathSegment("%F0%9F%91%8D")).toBe("👍");
    expect(decodePathSegment("%E2%9D%A4%EF%B8%8F")).toBe("❤️");
  });

  it("rejects undefined, empty, malformed percent-encoding, and encoded slashes", () => {
    expect(decodePathSegment(undefined)).toBeNull();
    expect(decodePathSegment("")).toBeNull();
    expect(decodePathSegment("%E0%A4%A")).toBeNull();
    expect(decodePathSegment("%ZZ")).toBeNull();
    expect(decodePathSegment("abc%")).toBeNull();
    expect(decodePathSegment("%2F")).toBeNull();
    expect(decodePathSegment("%2f")).toBeNull();
    expect(decodePathSegment("a%2Fb")).toBeNull();
  });
});

describe("createRouter — path matching and decoding", () => {
  it("matches static and multi-parameter routes, decodes params, and prefers static over :param", async () => {
    const routes = defineRoutes<ConfigEnv, null, TestAuth>((r) => [
      r.public("GET", "/api/health", () => jsonResponse({ route: "health" })),
      r.public("GET", "/api/items/special", () => jsonResponse({ route: "special" })),
      r.public("GET", "/api/items/:itemId", ({ params }) =>
        jsonResponse({ route: "item", itemId: params.itemId }),
      ),
      r.public("GET", "/api/conversations/:conversationId/threads/:rootMessageId", ({ params }) =>
        jsonResponse({
          route: "thread",
          conversationId: params.conversationId,
          rootMessageId: params.rootMessageId,
        }),
      ),
    ]);
    const router = createRouter({ routes, auth: ALLOW_ALL_AUTH });

    const health = await router.handle(makeRequest("/api/health"), TEST_ENV, null);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ route: "health" });

    const special = await router.handle(makeRequest("/api/items/special"), TEST_ENV, null);
    expect(special.status).toBe(200);
    expect(await special.json()).toEqual({ route: "special" });

    const item = await router.handle(makeRequest("/api/items/item%2042"), TEST_ENV, null);
    expect(item.status).toBe(200);
    expect(await item.json()).toEqual({ route: "item", itemId: "item 42" });

    const thread = await router.handle(
      makeRequest("/api/conversations/cnv_1/threads/msg_%F0%9F%91%8D"),
      TEST_ENV,
      null,
    );
    expect(thread.status).toBe(200);
    expect(await thread.json()).toEqual({
      route: "thread",
      conversationId: "cnv_1",
      rootMessageId: "msg_👍",
    });
  });

  it("returns 404 with baseline security headers for unknown, trailing-slash, empty-segment, and malformed URLs", async () => {
    const routes = defineRoutes<ConfigEnv, null, TestAuth>((r) => [
      r.public("GET", "/api/health", () => jsonResponse({ ok: true })),
      r.public("GET", "/api/avatars/:avatarId", ({ params }) =>
        jsonResponse({ id: params.avatarId }),
      ),
      r.public("POST", "/api/channels/:channelId/join", ({ params }) =>
        jsonResponse({ id: params.channelId }),
      ),
    ]);
    const router = createRouter({ routes, auth: ALLOW_ALL_AUTH });

    for (const badPath of [
      "/api",
      "/api/unknown",
      "/api/health/",
      "/api/health/extra",
      "/api/avatars/",
      "/api/avatars//abc",
      "/api/avatars/%E0%A4%A",
      "/api/avatars/a%2Fb",
      "/api/avatars/a%2fb",
      "/api/channels//join",
      "/api/channels/ch_1/%6aoin",
    ]) {
      const response = await router.handle(makeRequest(badPath), TEST_ENV, null);
      expect(response.status, badPath).toBe(404);
      expectBaselineHeaders(response);
      expect(await response.json(), badPath).toEqual({
        error: { code: "not_found", message: "Not found" },
      });
    }
  });

  it("throws at router creation time on malformed, duplicate, or conflicting route definitions", () => {
    const invalidPaths = [
      "",
      "api/health",
      "/api/health/",
      "/api//health",
      "/api/health?foo=1",
      "/api/health#frag",
      "/api/:",
      "/api/:123bad",
      "/api/:id/sub/:id",
    ];
    for (const badPath of invalidPaths) {
      const routes = defineRoutes<ConfigEnv, null, TestAuth>((r) => [
        r.public("GET", badPath, () => jsonResponse({ ok: true })),
      ]);
      expect(() => createRouter({ routes, auth: ALLOW_ALL_AUTH }), `path=${badPath}`).toThrow();
    }

    const duplicateMethod = defineRoutes<ConfigEnv, null, TestAuth>((r) => [
      r.public("GET", "/api/health", () => jsonResponse({ a: 1 })),
      r.public("GET", "/api/health", () => jsonResponse({ a: 2 })),
    ]);
    expect(() => createRouter({ routes: duplicateMethod, auth: ALLOW_ALL_AUTH })).toThrow();

    const conflictingParamNames = defineRoutes<ConfigEnv, null, TestAuth>((r) => [
      r.public("GET", "/api/items/:itemId", () => jsonResponse({ a: 1 })),
      r.public("DELETE", "/api/items/:id", () => jsonResponse({ a: 2 })),
    ]);
    expect(() => createRouter({ routes: conflictingParamNames, auth: ALLOW_ALL_AUTH })).toThrow();
  });
});

describe("createRouter — method allowlists (405)", () => {
  it("returns 405 with exact Allow header in registration order before checking Origin or auth", async () => {
    let authCalls = 0;
    let handlerCalls = 0;
    const routes = defineRoutes<ConfigEnv, null, TestAuth>((r) => [
      r.member("GET", "/api/workspace", () => {
        handlerCalls += 1;
        return jsonResponse({ ok: true });
      }),
      r.admin("PATCH", "/api/workspace", () => {
        handlerCalls += 1;
        return jsonResponse({ ok: true });
      }),
      r.member("PUT", "/api/auth/me/avatar", () => {
        handlerCalls += 1;
        return jsonResponse({ ok: true });
      }),
      r.member("DELETE", "/api/auth/me/avatar", () => {
        handlerCalls += 1;
        return jsonResponse({ ok: true });
      }),
    ]);
    const auth: RouterAuthHandlers<ConfigEnv, null, TestAuth> = {
      authenticateBot: noBots,
      authenticateMember: () => {
        authCalls += 1;
        return { ok: true, context: { userId: "usr_1", role: "member" } };
      },
      authenticateAdmin: () => {
        authCalls += 1;
        return { ok: true, context: { userId: "usr_1", role: "admin" } };
      },
    };
    const router = createRouter({ routes, auth });

    for (const method of ["POST", "PUT", "DELETE", "HEAD", "OPTIONS"]) {
      const response = await router.handle(
        makeRequest("/api/workspace", { method, origin: "https://evil.example" }),
        TEST_ENV,
        null,
      );
      expect(response.status, method).toBe(405);
      expect(response.headers.get("allow"), method).toBe("GET, PATCH");
      expectBaselineHeaders(response);
      expect(await response.json(), method).toEqual({
        error: { code: "method_not_allowed", message: "Method not allowed" },
      });
    }

    const avatarPost = await router.handle(
      makeRequest("/api/auth/me/avatar", { method: "POST" }),
      TEST_ENV,
      null,
    );
    expect(avatarPost.status).toBe(405);
    expect(avatarPost.headers.get("allow")).toBe("PUT, DELETE");
    expect(authCalls).toBe(0);
    expect(handlerCalls).toBe(0);
  });
});

describe("createRouter — CSRF Origin enforcement", () => {
  it("allows safe GET requests regardless of Origin while enforcing same-origin on POST/PUT/PATCH/DELETE before auth", async () => {
    let authCalls = 0;
    let handlerCalls = 0;
    const routes = defineRoutes<ConfigEnv, null, TestAuth>((r) => [
      r.public("GET", "/api/thing", () => {
        handlerCalls += 1;
        return jsonResponse({ method: "GET" });
      }),
      r.public("POST", "/api/thing", () => {
        handlerCalls += 1;
        return jsonResponse({ method: "POST" });
      }),
      r.member("PUT", "/api/thing", () => {
        handlerCalls += 1;
        return jsonResponse({ method: "PUT" });
      }),
      r.admin("PATCH", "/api/thing", () => {
        handlerCalls += 1;
        return jsonResponse({ method: "PATCH" });
      }),
      r.member("DELETE", "/api/thing", () => {
        handlerCalls += 1;
        return jsonResponse({ method: "DELETE" });
      }),
    ]);
    const auth: RouterAuthHandlers<ConfigEnv, null, TestAuth> = {
      authenticateBot: noBots,
      authenticateMember: () => {
        authCalls += 1;
        return { ok: true, context: { userId: "usr_1", role: "member" } };
      },
      authenticateAdmin: () => {
        authCalls += 1;
        return { ok: true, context: { userId: "usr_1", role: "admin" } };
      },
    };
    const router = createRouter({ routes, auth });

    // Safe GET works with missing, cross-origin, or opaque null Origin, and never sets CORS headers.
    for (const origin of [null, "https://evil.example", "null"]) {
      const response = await router.handle(
        makeRequest("/api/thing", { method: "GET", origin }),
        TEST_ENV,
        null,
      );
      expect(response.status, String(origin)).toBe(200);
      expect(response.headers.get("access-control-allow-origin"), String(origin)).toBeNull();
    }

    // Non-safe methods reject missing, cross-origin, opaque null, and different-port/scheme origins BEFORE auth.
    const badOrigins: (string | null)[] = [
      null,
      "https://evil.example",
      "http://chat.example.test",
      "https://chat.example.test:8443",
      "null",
      "not-a-url",
    ];
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      for (const origin of badOrigins) {
        const response = await router.handle(
          makeRequest("/api/thing", { method, origin }),
          TEST_ENV,
          null,
        );
        expect(response.status, `${method} origin=${String(origin)}`).toBe(403);
        expect(response.headers.get("access-control-allow-origin")).toBeNull();
        expectBaselineHeaders(response);
        expect(await response.json()).toEqual({
          error: {
            code: "origin_not_allowed",
            message: "Requests must come from the configured application origin.",
          },
        });
      }
    }
    expect(authCalls).toBe(0);
    expect(handlerCalls).toBe(3);

    // Same-origin POST succeeds and never adds CORS headers.
    const sameOriginPost = await router.handle(
      makeRequest("/api/thing", { method: "POST", origin: APP_ORIGIN }),
      TEST_ENV,
      null,
    );
    expect(sameOriginPost.status).toBe(200);
    expect(sameOriginPost.headers.get("access-control-allow-origin")).toBeNull();
    expect(await sameOriginPost.json()).toEqual({ method: "POST" });
  });
});

describe("createRouter — webhook routes", () => {
  it("skips the Origin check and authentication for them alone, and passes on no identity", async () => {
    let seen: object | null = null;
    const refuse = () => {
      throw new Error("A webhook route must not authenticate.");
    };
    const router = createRouter({
      routes: defineRoutes<ConfigEnv, null, TestAuth>((r) => [
        r.webhook("POST", "/api/hooks/:token", (context) => {
          seen = context;
          return jsonResponse({ token: context.params.token });
        }),
        r.public("POST", "/api/thing", () => jsonResponse({})),
      ]),
      auth: { authenticateMember: refuse, authenticateAdmin: refuse, authenticateBot: noBots },
    });
    for (const origin of [null, "https://evil.example"]) {
      const post = (path: string) =>
        router.handle(makeRequest(path, { method: "POST", origin }), TEST_ENV, null);
      expect((await post("/api/hooks/abc")).status).toBe(200);
      expect((await post("/api/thing")).status).toBe(403);
    }
    expect(Object.keys(seen!).sort()).toEqual(["ctx", "env", "params", "request"]);
  });
});

describe("createRouter — bot routes", () => {
  const reads = () => {
    throw new Error("A bot route must not authenticate by cookie.");
  };

  it("skips the Origin check, passes on only the key's hash, and never refreshes a cookie", async () => {
    let seen: object | null = null;
    const router = createRouter({
      routes: defineRoutes<ConfigEnv, null, TestAuth>((r) => [
        r.bot("POST", "/api/bot/things", (context) => {
          seen = context;
          return jsonResponse({});
        }),
      ]),
      auth: {
        authenticateMember: reads,
        authenticateAdmin: reads,
        authenticateBot: () => ({ ok: true, context: { botKeyHash: "hash" } }),
      },
      onAuthenticatedResponse: () => {
        throw new Error("A bot route has no session to refresh.");
      },
    });
    for (const origin of [null, "https://evil.example"]) {
      const response = await router.handle(
        makeRequest("/api/bot/things", { method: "POST", origin, headers: { cookie: "a=b" } }),
        TEST_ENV,
        null,
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("set-cookie")).toBeNull();
    }
    expect(seen).toMatchObject({ botKeyHash: "hash" });
    expect(Object.keys(seen!).sort()).toEqual(["botKeyHash", "ctx", "env", "params", "request"]);
  });

  it("answers what the key check answers, without running the handler", async () => {
    const router = createRouter({
      routes: defineRoutes<ConfigEnv, null, TestAuth>((r) => [
        r.bot("GET", "/api/bot/things", () => {
          throw new Error("No key, no handler.");
        }),
      ]),
      auth: {
        authenticateMember: reads,
        authenticateAdmin: reads,
        authenticateBot: () => ({ ok: false, response: jsonResponse({}, { status: 401 }) }),
      },
    });
    const response = await router.handle(makeRequest("/api/bot/things"), TEST_ENV, null);
    expect(response.status).toBe(401);
  });
});

describe("createRouter — declarative auth gating (public, member, admin)", () => {
  it("gates public, member, and admin routes independently, including mixed-auth methods on one path", async () => {
    const calls: string[] = [];
    const routes = defineRoutes<ConfigEnv, null, TestAuth>((r) => [
      r.public("GET", "/api/health", () => {
        calls.push("health");
        return jsonResponse({ ok: true });
      }),
      r.member("GET", "/api/workspace", ({ userId, role }) => {
        calls.push(`workspace:get:${userId}`);
        return jsonResponse({ userId, role });
      }),
      r.admin("PATCH", "/api/workspace", ({ userId, role }) => {
        calls.push(`workspace:patch:${userId}`);
        return jsonResponse({ userId, role, updated: true });
      }),
      r.admin("DELETE", "/api/admin/invites/:inviteId", ({ userId, params }) => {
        calls.push(`invite:delete:${userId}:${params.inviteId}`);
        return jsonResponse({ revoked: params.inviteId });
      }),
    ]);

    const auth: RouterAuthHandlers<ConfigEnv, null, TestAuth> = {
      authenticateBot: noBots,
      authenticateMember(request) {
        const token = request.headers.get("x-test-auth");
        if (token === "member") {
          return { ok: true, context: { userId: "usr_member", role: "member" } };
        }
        if (token === "admin") {
          return { ok: true, context: { userId: "usr_admin", role: "admin" } };
        }
        return {
          ok: false,
          response: errorResponse(401, "unauthenticated", "Sign in to continue."),
        };
      },
      authenticateAdmin(request) {
        const token = request.headers.get("x-test-auth");
        if (token === "admin") {
          return { ok: true, context: { userId: "usr_admin", role: "admin" } };
        }
        if (token === "member") {
          return {
            ok: false,
            response: errorResponse(403, "forbidden", "Admin access is required."),
          };
        }
        return {
          ok: false,
          response: errorResponse(401, "unauthenticated", "Sign in to continue."),
        };
      },
    };
    const router = createRouter({ routes, auth });

    // Public route skips auth completely.
    const health = await router.handle(makeRequest("/api/health"), TEST_ENV, null);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true });

    // Member route rejects unauthenticated, allows member and admin.
    const anonWorkspace = await router.handle(makeRequest("/api/workspace"), TEST_ENV, null);
    expect(anonWorkspace.status).toBe(401);
    expect(await anonWorkspace.json()).toEqual({
      error: { code: "unauthenticated", message: "Sign in to continue." },
    });

    const memberWorkspace = await router.handle(
      makeRequest("/api/workspace", { headers: { "x-test-auth": "member" } }),
      TEST_ENV,
      null,
    );
    expect(memberWorkspace.status).toBe(200);
    expect(await memberWorkspace.json()).toEqual({ userId: "usr_member", role: "member" });

    // Admin method on the same path rejects unauthenticated (401) and ordinary member (403), allows admin.
    const anonPatch = await router.handle(
      makeRequest("/api/workspace", { method: "PATCH", origin: APP_ORIGIN }),
      TEST_ENV,
      null,
    );
    expect(anonPatch.status).toBe(401);

    const memberPatch = await router.handle(
      makeRequest("/api/workspace", {
        method: "PATCH",
        origin: APP_ORIGIN,
        headers: { "x-test-auth": "member" },
      }),
      TEST_ENV,
      null,
    );
    expect(memberPatch.status).toBe(403);
    expect(await memberPatch.json()).toEqual({
      error: { code: "forbidden", message: "Admin access is required." },
    });

    const adminPatch = await router.handle(
      makeRequest("/api/workspace", {
        method: "PATCH",
        origin: APP_ORIGIN,
        headers: { "x-test-auth": "admin" },
      }),
      TEST_ENV,
      null,
    );
    expect(adminPatch.status).toBe(200);
    expect(await adminPatch.json()).toEqual({
      userId: "usr_admin",
      role: "admin",
      updated: true,
    });

    // Parameterized admin route receives decoded params and verified admin context.
    const adminDelete = await router.handle(
      makeRequest("/api/admin/invites/inv_abc%201", {
        method: "DELETE",
        origin: APP_ORIGIN,
        headers: { "x-test-auth": "admin" },
      }),
      TEST_ENV,
      null,
    );
    expect(adminDelete.status).toBe(200);
    expect(await adminDelete.json()).toEqual({ revoked: "inv_abc 1" });

    expect(calls).toEqual([
      "health",
      "workspace:get:usr_member",
      "workspace:patch:usr_admin",
      "invite:delete:usr_admin:inv_abc 1",
    ]);
  });

  it("refreshes Set-Cookie via onAuthenticatedResponse when a session rolls without clobbering explicit cookies or public/failed routes", async () => {
    interface RolledAuth {
      readonly userId: string;
      readonly sessionToken: string;
      readonly rolled: boolean;
    }

    const routes = defineRoutes<ConfigEnv, null, RolledAuth>((r) => [
      r.public("GET", "/api/public", () => jsonResponse({ public: true })),
      r.member("GET", "/api/workspace", ({ userId }) => jsonResponse({ userId })),
      r.admin("PATCH", "/api/workspace", ({ userId }) => jsonResponse({ updated: userId })),
      r.member("POST", "/api/auth/logout", () =>
        jsonResponse(
          { loggedOut: true },
          { headers: { "set-cookie": buildClearSessionCookie({ secure: true }) } },
        ),
      ),
      r.member("POST", "/api/auth/rotate", () =>
        jsonResponse(
          { rotated: true },
          { headers: { "set-cookie": buildSessionCookie({ token: "sess_new", createdAt: new Date().toISOString() }, { secure: true }) } },
        ),
      ),
      r.member("GET", "/api/revoked-midflight", () =>
        errorResponse(401, "unauthenticated", "Sign in to continue."),
      ),
    ]);

    const auth: RouterAuthHandlers<ConfigEnv, null, RolledAuth> = {
      authenticateBot: noBots,
      authenticateMember(request) {
        const mode = request.headers.get("x-roll");
        if (mode === "rolled" || mode === "unrolled") {
          return {
            ok: true,
            context: { userId: "usr_1", sessionToken: "sess_tok", rolled: mode === "rolled" },
          };
        }
        return {
          ok: false,
          response: errorResponse(401, "unauthenticated", "Sign in to continue."),
        };
      },
      authenticateAdmin(request) {
        const mode = request.headers.get("x-roll");
        if (mode === "rolled" || mode === "unrolled") {
          return {
            ok: true,
            context: { userId: "usr_admin", sessionToken: "sess_admin", rolled: mode === "rolled" },
          };
        }
        return {
          ok: false,
          response: errorResponse(403, "forbidden", "Admin access is required."),
        };
      },
    };

    let hookCalls = 0;
    const router = createRouter({
      routes,
      auth,
      onAuthenticatedResponse: (response, { env, auth: authCtx }) => {
        hookCalls += 1;
        return attachRolledSessionCookie(
          response,
          { token: authCtx.sessionToken, createdAt: new Date().toISOString(), rolled: authCtx.rolled },
          { secure: resolveCookieSecure(env) },
        );
      },
    });

    // Public route and failed auth never invoke onAuthenticatedResponse.
    const pub = await router.handle(makeRequest("/api/public"), TEST_ENV, null);
    expect(pub.headers.get("set-cookie")).toBeNull();
    const anon = await router.handle(makeRequest("/api/workspace"), TEST_ENV, null);
    expect(anon.status).toBe(401);
    expect(anon.headers.get("set-cookie")).toBeNull();
    expect(hookCalls).toBe(0);

    // Unrolled authenticated member GET emits no Set-Cookie.
    const unrolled = await router.handle(
      makeRequest("/api/workspace", { headers: { "x-roll": "unrolled" } }),
      TEST_ENV,
      null,
    );
    expect(unrolled.status).toBe(200);
    expect(unrolled.headers.getSetCookie()).toEqual([]);

    // Rolled authenticated member GET automatically attaches refreshed Set-Cookie.
    const rolledMember = await router.handle(
      makeRequest("/api/workspace", { headers: { "x-roll": "rolled" } }),
      TEST_ENV,
      null,
    );
    expect(rolledMember.status).toBe(200);
    expect(rolledMember.headers.getSetCookie()).toEqual([
      "__Host-confab_session=sess_tok; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000; Secure",
    ]);

    // Rolled authenticated admin PATCH automatically attaches refreshed Set-Cookie.
    const rolledAdmin = await router.handle(
      makeRequest("/api/workspace", {
        method: "PATCH",
        origin: APP_ORIGIN,
        headers: { "x-roll": "rolled" },
      }),
      TEST_ENV,
      null,
    );
    expect(rolledAdmin.status).toBe(200);
    expect(rolledAdmin.headers.getSetCookie()).toEqual([
      "__Host-confab_session=sess_admin; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000; Secure",
    ]);

    // Handler that already cleared or rotated Set-Cookie keeps ONLY its own Set-Cookie.
    const logout = await router.handle(
      makeRequest("/api/auth/logout", {
        method: "POST",
        origin: APP_ORIGIN,
        headers: { "x-roll": "rolled" },
      }),
      TEST_ENV,
      null,
    );
    expect(logout.headers.getSetCookie()).toEqual([
      "__Host-confab_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Secure",
    ]);

    const rotated = await router.handle(
      makeRequest("/api/auth/rotate", {
        method: "POST",
        origin: APP_ORIGIN,
        headers: { "x-roll": "rolled" },
      }),
      TEST_ENV,
      null,
    );
    expect(rotated.headers.getSetCookie()).toEqual([
      "__Host-confab_session=sess_new; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000; Secure",
    ]);

    // Handler returning 401 never receives a refreshed cookie even if auth rolled.
    const midflight401 = await router.handle(
      makeRequest("/api/revoked-midflight", { headers: { "x-roll": "rolled" } }),
      TEST_ENV,
      null,
    );
    expect(midflight401.status).toBe(401);
    expect(midflight401.headers.getSetCookie()).toEqual([]);
  });
});

describe("HTTP security policy — CSP and static assets", () => {
  function expectSecurityBaseline(response: Response): void {
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("permissions-policy")).toBe(EXPECTED_PERMISSIONS_POLICY);
  }

  it("derives SPA connect-src strictly from APP_URL and restricts img-src to 'self' blob:", () => {
    expect(buildSpaContentSecurityPolicy({ APP_URL: "https://chat.example.test" })).toBe(
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; font-src 'self'; connect-src 'self' wss://chat.example.test; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'",
    );

    expect(buildSpaContentSecurityPolicy({ APP_URL: "https://chat.example.test:8443/app" })).toBe(
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; font-src 'self'; connect-src 'self' wss://chat.example.test:8443; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'",
    );

    expect(buildSpaContentSecurityPolicy({ APP_URL: "http://127.0.0.1:8787" })).toBe(
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; font-src 'self'; connect-src 'self' ws://127.0.0.1:8787; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'",
    );

    // Missing or invalid APP_URL fails closed to 'self' without wildcard ws:/wss:.
    for (const badEnv of [{}, { APP_URL: "" }, { APP_URL: "javascript:alert(1)" }]) {
      const csp = buildSpaContentSecurityPolicy(badEnv);
      expect(csp).toContain("img-src 'self' blob: data:;");
      expect(csp.match(/data:/g)).toHaveLength(1);
      expect(csp).toContain("connect-src 'self';");
      expect(csp).not.toMatch(/\bws:\b/);
      expect(csp).not.toMatch(/\bwss:\b/);
    }
  });

  it("applies tight SPA CSP to HTML, sandbox CSP to SVGs, and 200-only immutable caching to hashed assets", async () => {
    const fakeAssets = {
      async fetch(request: Request): Promise<Response> {
        const { pathname } = new URL(request.url);
        if (pathname === "/assets/app-abc123.js") {
          if (request.method !== "GET" && request.method !== "HEAD") {
            return new Response(null, { status: 405, headers: { allow: "GET, HEAD" } });
          }
          return new Response("console.log('ok');", {
            status: 200,
            headers: { "content-type": "application/javascript; charset=utf-8" },
          });
        }
        if (pathname === "/assets/logo-abc123.svg") {
          return new Response("<svg/>", {
            status: 200,
            headers: { "content-type": "image/svg+xml" },
          });
        }
        if (pathname === "/assets/missing.js") {
          return new Response("<html>spa</html>", {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        }
        if (pathname === "/favicon.svg") {
          return new Response("<svg/>", {
            status: 200,
            headers: { "content-type": "image/svg+xml; charset=utf-8" },
          });
        }
        return new Response("<!doctype html><html></html>", {
          status: 200,
          headers: {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "public, max-age=0, must-revalidate",
          },
        });
      },
    };
    const env = { APP_URL: APP_ORIGIN, ASSETS: fakeAssets };

    // 1) Hashed JS asset on 200 gets immutable caching + baseline headers.
    const jsOk = await handleStaticAsset(makeRequest("/assets/app-abc123.js"), env);
    expect(jsOk.status).toBe(200);
    expectSecurityBaseline(jsOk);
    expect(jsOk.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");

    // 2) Non-200 on hashed asset (e.g. 405) gets no-store + baseline headers, never immutable.
    const js405 = await handleStaticAsset(
      makeRequest("/assets/app-abc123.js", { method: "POST" }),
      env,
    );
    expect(js405.status).toBe(405);
    expectSecurityBaseline(js405);
    expect(js405.headers.get("cache-control")).toBe("no-store");

    // 3) Hashed SVG asset on 200 gets SVG sandbox CSP + immutable caching + baseline headers.
    const svgHashed = await handleStaticAsset(makeRequest("/assets/logo-abc123.svg"), env);
    expect(svgHashed.status).toBe(200);
    expectSecurityBaseline(svgHashed);
    expect(svgHashed.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(svgHashed.headers.get("content-security-policy")).toBe(
      SVG_SANDBOX_CONTENT_SECURITY_POLICY,
    );

    // 4) Missing hashed asset returns 404 plain text with no-store + baseline headers.
    const jsMissing = await handleStaticAsset(makeRequest("/assets/missing.js"), env);
    expect(jsMissing.status).toBe(404);
    expectSecurityBaseline(jsMissing);
    expect(jsMissing.headers.get("cache-control")).toBe("no-store");

    // 5) Root /favicon.svg gets SVG sandbox CSP + baseline headers.
    const favicon = await handleSpaAsset(makeRequest("/favicon.svg"), env);
    expect(favicon.status).toBe(200);
    expectSecurityBaseline(favicon);
    expect(favicon.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");

    // 6) SPA HTML gets tightened CSP derived from APP_URL + baseline headers.
    const spaHtml = await handleSpaAsset(makeRequest("/"), env);
    expect(spaHtml.status).toBe(200);
    expectSecurityBaseline(spaHtml);
    expect(spaHtml.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
    expect(spaHtml.headers.get("content-security-policy")).toBe(
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; font-src 'self'; connect-src 'self' wss://chat.example.test; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'",
    );
  });

  it("keeps docker/Caddyfile baseline headers and deferred fallback CSP aligned with the Worker policy", () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
    const caddyfile = fs.readFileSync(path.join(repoRoot, "docker", "Caddyfile"), "utf8");

    const headerBlockMatch = /\bheader\s*\{([\s\S]*?)\n\t\}/.exec(caddyfile);
    expect(headerBlockMatch, "header block in docker/Caddyfile").not.toBeNull();
    const headerBlock = headerBlockMatch![1]!;

    expect(headerBlock).toMatch(/^\s*defer\s*$/m);
    expect(headerBlock).toContain(
      `X-Content-Type-Options "${BASELINE_SECURITY_HEADERS["x-content-type-options"]}"`,
    );
    expect(headerBlock).toContain(
      `X-Frame-Options "${BASELINE_SECURITY_HEADERS["x-frame-options"]}"`,
    );
    expect(headerBlock).toContain(
      `Referrer-Policy "${BASELINE_SECURITY_HEADERS["referrer-policy"]}"`,
    );
    expect(headerBlock).toContain(
      `Permissions-Policy "${BASELINE_SECURITY_HEADERS["permissions-policy"]}"`,
    );

    // Must use `?Content-Security-Policy` (deferred default) so Worker sandbox
    // CSP on Attachments, Avatars, and static SVGs is never overwritten.
    const cspMatch = /^\s*\?Content-Security-Policy\s+"([^"]+)"\s*$/m.exec(headerBlock);
    expect(cspMatch, "deferred ?Content-Security-Policy in docker/Caddyfile").not.toBeNull();
    const caddyCsp = cspMatch![1]!;

    expect(caddyCsp).toContain("img-src 'self' blob: data:;");
    // `data:` is for the whiteboard editor's images and for nothing else.
    expect(caddyCsp.match(/data:/g)).toHaveLength(1);
    expect(caddyCsp).toContain("connect-src 'self' wss://{$CONFAB_DOMAIN};");
    expect(caddyCsp).not.toMatch(/\bws:\b/);
    expect(caddyCsp).not.toMatch(/\bwss:\s/);
    expect(caddyCsp.replace("{$CONFAB_DOMAIN}", "chat.example.test")).toBe(
      buildSpaContentSecurityPolicy({ APP_URL: "https://chat.example.test" }),
    );
  });
});
