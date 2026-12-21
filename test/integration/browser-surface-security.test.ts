import http from "node:http";

import { describe, expect, it } from "vitest";

import {
  completeFirstRunSetup,
  connectWebSocket,
  downloadAttachment,
  joinViaInvite,
  sendMessage,
  startApp,
  uploadPendingAttachment,
  WebSocketUpgradeError,
  type CompletedSetup,
  type RunningApp,
  type StartAppOptions,
} from "../harness";
import type { ApiErrorBody, AuthSessionResponse } from "../../src/shared/api";

const ADMIN_INPUT = {
  workspaceName: "Browser Surface Workspace",
  email: "admin-surface@example.test",
  handle: "admin-surface",
  displayName: "Admin Surface",
  password: "correct-horse-battery",
} as const;

async function withApp(
  fn: (app: RunningApp) => Promise<void>,
  options?: StartAppOptions,
): Promise<void> {
  const app = await startApp(options);
  try {
    await fn(app);
  } finally {
    await app.stop();
  }
}

function setupAdmin(app: RunningApp): Promise<CompletedSetup> {
  return completeFirstRunSetup(app, ADMIN_INPUT);
}

interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  bodyText: string;
}

/** Sends a request with an exact, un-normalized request-target (fetch would collapse `..`). */
function rawRequest(
  app: RunningApp,
  rawPath: string,
  options: { method?: string; headers?: Record<string, string> } = {},
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: app.port,
        path: rawPath,
        method: options.method ?? "GET",
        headers: options.headers,
      },
      (res) => {
        const parts: Buffer[] = [];
        res.on("data", (chunk: Buffer) => parts.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            bodyText: Buffer.concat(parts).toString("utf8"),
          }),
        );
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end();
  });
}

/** Every state-changing API route in src/worker/app.ts, with placeholder IDs. */
const STATE_CHANGING_ROUTES: ReadonlyArray<{ method: string; path: string }> = [
  { method: "POST", path: "/api/setup" },
  { method: "PATCH", path: "/api/workspace" },
  { method: "PATCH", path: "/api/admin/members/usr_x" },
  { method: "POST", path: "/api/admin/members/usr_x/password-resets" },
  { method: "POST", path: "/api/auth/login" },
  { method: "POST", path: "/api/auth/logout" },
  { method: "PATCH", path: "/api/auth/me" },
  { method: "POST", path: "/api/auth/me/password" },
  { method: "PUT", path: "/api/auth/me/avatar" },
  { method: "DELETE", path: "/api/auth/me/avatar" },
  { method: "POST", path: "/api/invites/inspect" },
  { method: "POST", path: "/api/invites/accept" },
  { method: "POST", path: "/api/password-resets/inspect" },
  { method: "POST", path: "/api/password-resets/accept" },
  { method: "POST", path: "/api/admin/invites" },
  { method: "DELETE", path: "/api/admin/invites/inv_x" },
  { method: "POST", path: "/api/channels" },
  { method: "PATCH", path: "/api/channels/ch_x/topic" },
  { method: "POST", path: "/api/channels/ch_x/join" },
  { method: "POST", path: "/api/channels/ch_x/leave" },
  { method: "POST", path: "/api/channels/ch_x/members" },
  { method: "DELETE", path: "/api/channels/ch_x/members/usr_x" },
  { method: "PUT", path: "/api/conversations/c_x/notifications" },
  { method: "POST", path: "/api/conversations/c_x/pins" },
  { method: "DELETE", path: "/api/conversations/c_x/pins/m_x" },
  { method: "POST", path: "/api/conversations/c_x/read" },
  { method: "POST", path: "/api/conversations/c_x/threads/m_x/read" },
  { method: "POST", path: "/api/conversations/c_x/messages" },
  { method: "POST", path: "/api/dm/usr_x/messages" },
  { method: "POST", path: "/api/conversations/c_x/threads/m_x/replies" },
  { method: "PATCH", path: "/api/messages/m_x" },
  { method: "DELETE", path: "/api/messages/m_x" },
  { method: "POST", path: "/api/messages/m_x/reactions" },
  { method: "DELETE", path: "/api/messages/m_x/reactions/%F0%9F%91%8D" },
  { method: "POST", path: "/api/channels/ch_x/projects" },
  { method: "PATCH", path: "/api/projects/prj_x" },
  { method: "DELETE", path: "/api/projects/prj_x" },
  { method: "POST", path: "/api/projects/prj_x/tasks" },
  { method: "PATCH", path: "/api/tasks/tsk_x" },
  { method: "DELETE", path: "/api/tasks/tsk_x" },
  { method: "POST", path: "/api/attachments" },
];

describe("browser-facing surface security", () => {
  it("rejects every state-changing route, public ones included, unless Origin is exactly APP_URL", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const appOrigin = new URL(app.baseUrl);
      const hostileOrigins: ReadonlyArray<string | null> = [
        null,
        "null",
        "https://evil.example",
        `${app.baseUrl}.evil.example`,
        `http://evil.example:${appOrigin.port}`,
        `https://${appOrigin.host}`,
        `http://${appOrigin.hostname}`,
        `http://localhost:${appOrigin.port}`,
        `${app.baseUrl}/path`,
        `http://user@${appOrigin.host}`,
      ];

      for (const route of STATE_CHANGING_ROUTES) {
        for (const origin of hostileOrigins) {
          const response = await admin.client.request(route.method, route.path, {
            body: "{}",
            headers: { "content-type": "text/plain" },
            origin,
          });
          const label = `${route.method} ${route.path} origin=${String(origin)}`;
          expect(response.status, label).toBe(403);
          expect(response.json<ApiErrorBody>().error.code, label).toBe("origin_not_allowed");
        }
      }
    });
  });

  it("never answers with CORS headers, even to a preflight or a credentialed cross-origin read", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const preflight = await admin.client.request("OPTIONS", "/api/auth/me", {
        headers: {
          origin: "https://evil.example",
          "access-control-request-method": "PATCH",
          "access-control-request-headers": "content-type",
        },
      });
      const read = await admin.client.get("/api/auth/me", {
        headers: { origin: "https://evil.example" },
      });
      expect(read.status).toBe(200);
      for (const response of [preflight, read]) {
        for (const [name] of response.headers) {
          expect(name.startsWith("access-control-"), name).toBe(false);
        }
      }
      expect(preflight.status).toBe(405);
    });
  });

  it("rejects /ws upgrades whose Origin is missing or only resembles APP_URL", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      for (const origin of [
        undefined,
        `${app.baseUrl}.evil.example`,
        `http://localhost:${new URL(app.baseUrl).port}`,
      ]) {
        await expect(
          connectWebSocket(app.baseUrl, "/ws", {
            jar: admin.client.jar,
            ...(origin === undefined ? { origin: null } : { origin }),
          }),
          String(origin),
        ).rejects.toSatisfy(
          (error: unknown) => error instanceof WebSocketUpgradeError && error.status === 403,
        );
      }
    });
  });

  it("never serves active content from an upload inline on the app origin", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const generalId = admin.response.json<AuthSessionResponse>().generalChannel.id;
      const html = new TextEncoder().encode("<script>parent.__xss=1</script>");
      const svg = new TextEncoder().encode(
        '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(2)</script></svg>',
      );
      const cases = [
        { filename: "page.html", contentType: "text/html", bytes: html },
        { filename: "page.xhtml", contentType: "application/xhtml+xml", bytes: html },
        { filename: "image.svg", contentType: "image/svg+xml", bytes: svg },
        { filename: "doc.xml", contentType: "text/xml", bytes: svg },
        { filename: "doc.pdf", contentType: "application/pdf", bytes: html },
        { filename: "app.js", contentType: "text/javascript", bytes: html },
        { filename: "noext", contentType: "application/octet-stream", bytes: html },
        { filename: "evil.html", contentType: "image/png", bytes: html },
        { filename: 'q"uote;\u202Egnp.html', contentType: "text/html; charset=utf-7", bytes: html },
      ];

      for (const entry of cases) {
        const uploaded = await uploadPendingAttachment(admin.client, entry);
        await sendMessage(admin.client, generalId, {
          body: entry.filename,
          attachmentIds: [uploaded.attachment.id],
        });
        const download = await downloadAttachment(admin.client, uploaded.attachment.id);
        const label = `${entry.contentType} ${entry.filename}`;
        expect(download.status, label).toBe(200);
        expect(download.headers.get("x-content-type-options"), label).toBe("nosniff");
        expect(download.headers.get("content-security-policy"), label).toBe(
          "default-src 'none'; sandbox",
        );
        expect(download.headers.get("cache-control"), label).toBe("private, no-store");
        const disposition = download.headers.get("content-disposition") ?? "";
        if (entry.contentType === "image/png") {
          expect(disposition.startsWith("inline;"), label).toBe(true);
          expect(download.headers.get("content-type"), label).toBe("image/png");
        } else {
          expect(disposition.startsWith("attachment;"), label).toBe(true);
        }
        expect(disposition, label).not.toMatch(/[\r\n]/);
        expect(disposition.match(/"/g)?.length ?? 0, label).toBe(2);
      }
    });
  });

  it("does not let encoded dot-segments escape the static asset directory", async () => {
    await withApp(async (app) => {
      const probes = [
        "/assets/..%2f..%2fpackage.json",
        "/assets/%2e%2e/%2e%2e/package.json",
        "/assets/%2e%2e%2f%2e%2e%2fwrangler.jsonc",
        "/assets/..%5c..%5cpackage.json",
        "/assets/....//....//package.json",
        "/..%2f..%2fpackage.json",
        "/%2e%2e/%2e%2e/package.json",
        "/..%2fworker%2findex.js",
        "/%2e%2e/worker/index.js",
        "/assets/..%2f..%2fworker%2findex.js",
        "/assets/%252e%252e/%252e%252e/package.json",
        "/..;/package.json",
      ];
      for (const probe of probes) {
        const response = await rawRequest(app, probe);
        expect(response.status, probe).not.toBe(500);
        expect(response.bodyText, probe).not.toContain('"packageManager"');
        expect(response.bodyText, probe).not.toContain("compatibility_date");
        expect(response.bodyText, probe).not.toContain("class Workspace");
        if (response.status === 200) {
          expect(response.headers["content-type"], probe).toMatch(/^text\/html/);
          expect(response.bodyText, probe).toContain('<div id="root"');
        }
      }
    });
  });

  it("only redirects to same-origin paths, so no route is an open redirect", async () => {
    await withApp(async (app) => {
      await setupAdmin(app);
      for (const probe of [
        "//evil.example/",
        "//evil.example/index.html?x",
        "///evil.example/",
        "/\\evil.example/",
        "/%2f%2fevil.example/",
        "/%5c%5cevil.example/",
        "/%5c/evil.example/index.html",
        "//%2fevil.example/index.html",
        "/x/..//evil.example/",
        "/.//evil.example/",
        "/https:%2f%2fevil.example/index.html",
        "/index.html?a=//evil.example",
        "/signin?next=https://evil.example",
        "/api/..%2f%2fevil.example",
        "/assets/%2f%2fevil.example",
        "/ws/%2f%2fevil.example",
      ]) {
        const response = await rawRequest(app, probe);
        const location = response.headers.location;
        if (location === undefined) {
          expect(response.status >= 300 && response.status < 400, probe).toBe(false);
          continue;
        }
        expect(location, probe).toMatch(/^\/(?![/\\])/);
        expect(new URL(location, app.baseUrl).origin, probe).toBe(new URL(app.baseUrl).origin);
      }
    });
  });

  // The server trusts the first session cookie value in the Cookie header. A
  // sibling subdomain can plant `confab_session=<attacker token>;
  // Domain=<parent>; Path=/api`, which browsers send before the host-only
  // cookie. Secure deployments name the cookie `__Host-confab_session`,
  // which browsers refuse to accept with a Domain attribute, and ignore the
  // bare name, so the planted cookie cannot fix the victim's session.
  it("binds the Secure session cookie to the exact host so a sibling subdomain cannot shadow it", async () => {
    await withApp(
      async (app) => {
        const admin = await setupAdmin(app);
        const attacker = await joinViaInvite(app, admin.client, {
          email: "attacker@example.test",
          handle: "attacker",
          displayName: "Attacker",
        });
        const sessionCookie = (setCookies: string[]): [string, string] => {
          const pair = setCookies[0]!.split(";")[0]!;
          const equals = pair.indexOf("=");
          return [pair.slice(0, equals), pair.slice(equals + 1)];
        };
        const [cookieName, victimToken] = sessionCookie(admin.response.setCookies);
        const [, attackerToken] = sessionCookie(attacker.response.setCookies);

        expect(cookieName).toBe("__Host-confab_session");

        const shadowed = await app.client().get("/api/auth/me", {
          headers: { cookie: `confab_session=${attackerToken}; ${cookieName}=${victimToken}` },
        });
        expect(shadowed.status).toBe(200);
        expect(shadowed.json<AuthSessionResponse>().user.id).toBe(
          admin.response.json<AuthSessionResponse>().user.id,
        );

        const bareNameOnly = await app.client().get("/api/auth/me", {
          headers: { cookie: `confab_session=${victimToken}` },
        });
        expect(bareNameOnly.status).toBe(401);
      },
      { env: { SESSION_COOKIE_SECURE: "true" } },
    );
  });

  // A Worker reached through a TLS terminator other than the shipped Caddy
  // must still send HSTS when APP_URL is https, so the first plain-HTTP visit
  // cannot be downgraded.
  it("sends HSTS from the Worker itself when APP_URL is https", async () => {
    await withApp(
      async (app) => {
        for (const path of ["/", "/api/health", "/api/nope"]) {
          const response = await app.client().get(path);
          expect(response.headers.get("strict-transport-security"), path).toBe(
            "max-age=31536000; includeSubDomains",
          );
        }
      },
      { env: { APP_URL: "https://chat.example.test" } },
    );
  });

  it("does not send HSTS when APP_URL is plain http", async () => {
    await withApp(async (app) => {
      const root = await app.client().get("/");
      expect(root.status).toBe(200);
      expect(root.headers.get("strict-transport-security")).toBeNull();
    });
  });
});
