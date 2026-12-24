import { chmodSync } from "node:fs";
import http from "node:http";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  completeFirstRunSetup,
  connectWebSocket,
  createChannel,
  downloadAttachment,
  downloadAvatar,
  joinViaInvite,
  minimalPngBytes,
  patchMessage,
  postReaction,
  requestDeleteMessage,
  requestDeleteReaction,
  sendDirectMessage,
  sendMessage,
  startApp,
  tinyPngBytes,
  uploadAttachment,
  uploadAvatar,
  uploadPendingAttachment,
  WebSocketUpgradeError,
  type CompletedSetup,
  type RunningApp,
  type StartAppOptions,
} from "../harness";
import type { ApiErrorBody, AuthSessionResponse } from "../../src/shared/api";

const ADMIN_INPUT = {
  workspaceName: "HTTP Hardening Workspace",
  email: "admin-http@example.test",
  handle: "admin-http",
  displayName: "Admin HTTP",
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

interface ChunkedHttpResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  bodyText: string;
}

/**
 * Sends a chunked HTTP/1.1 request (no Content-Length) that writes `chunks` and
 * optionally leaves the request body open (never calling `req.end()`) until the
 * server responds or `timeoutMs` elapses. A server that buffers the entire body
 * with `request.text()` will never respond while the stream stays open; a
 * streaming byte-capped reader cancels immediately and returns 413.
 */
function sendChunkedRequest(
  baseUrl: string,
  options: {
    method: string;
    path: string;
    headers?: Record<string, string>;
    chunks: Uint8Array[];
    closeBody: boolean;
    timeoutMs?: number;
  },
): Promise<ChunkedHttpResult> {
  const url = new URL(options.path, baseUrl);
  const timeoutMs = options.timeoutMs ?? 2_000;

  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (fn: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      fn();
    };

    const req = http.request(
      {
        hostname: url.hostname,
        port: Number(url.port),
        path: `${url.pathname}${url.search}`,
        method: options.method,
        headers: {
          origin: new URL(baseUrl).origin,
          "content-type": "application/json",
          "transfer-encoding": "chunked",
          ...options.headers,
        },
      },
      (res) => {
        const parts: Buffer[] = [];
        res.on("data", (chunk: Buffer) => {
          parts.push(chunk);
        });
        res.on("end", () => {
          finish(() => {
            const bodyText = Buffer.concat(parts).toString("utf8");
            req.destroy();
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              bodyText,
            });
          });
        });
        res.on("error", (error) => {
          finish(() => reject(error));
        });
      },
    );

    timer = setTimeout(() => {
      req.destroy();
      finish(() =>
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for early streaming response`)),
      );
    }, timeoutMs);

    req.on("error", (error) => {
      // Ignoring EPIPE/ECONNRESET once a response is already flowing or settled.
      if (!settled) {
        finish(() => reject(error));
      }
    });

    for (const chunk of options.chunks) {
      req.write(chunk);
    }
    if (options.closeBody) {
      req.end();
    }
  });
}

describe("HTTP request hardening", () => {
  describe("streaming UTF-8 byte-capped JSON reading", () => {
    it("aborts oversized chunked JSON bodies while streaming before EOF on unauthenticated endpoints", async () => {
      await withApp(async (app) => {
        const oversizedChunks = [
          new TextEncoder().encode(`{"email":"${"a".repeat(9 * 1024)}`),
          new TextEncoder().encode(`${"b".repeat(9 * 1024)}"}`),
        ];

        for (const requestPath of [
          "/api/setup",
          "/api/auth/login",
          "/api/invites/inspect",
          "/api/password-resets/inspect",
        ]) {
          const result = await sendChunkedRequest(app.baseUrl, {
            method: "POST",
            path: requestPath,
            chunks: oversizedChunks,
            // Intentionally leave the request stream open: the Worker must
            // cancel and return 413 once maxBytes (16 KiB) is exceeded without
            // waiting for EOF.
            closeBody: false,
          });

          expect(result.status, requestPath).toBe(413);
          const parsed = JSON.parse(result.bodyText) as ApiErrorBody;
          expect(parsed.error.code, requestPath).toBe("payload_too_large");
        }
      });
    });

    it("aborts oversized chunked JSON bodies on Message sends at 128 KiB and accepts split multi-byte UTF-8 chunks within the limit", async () => {
      await withApp(async (app) => {
        const admin = await setupAdmin(app);
        const generalId = admin.response.json<AuthSessionResponse>().generalChannel.id;
        const cookieHeader = admin.client.jar.headerValue();
        expect(cookieHeader).toBeDefined();

        // 1) Multi-chunk valid JSON with a 4-byte emoji (😀 = F0 9F 98 80) split
        // across two chunks, sent with chunked transfer encoding (no Content-Length).
        const fullPayload = new TextEncoder().encode(
          JSON.stringify({
            body: "Hello 😀 world",
            clientMessageId: "chunked-utf8-split-1",
          }),
        );
        const emojiStart = fullPayload.indexOf(0xf0);
        expect(emojiStart).toBeGreaterThan(0);
        const splitPoint = emojiStart + 2;

        const validChunked = await sendChunkedRequest(app.baseUrl, {
          method: "POST",
          path: `/api/conversations/${generalId}/messages`,
          headers: { cookie: cookieHeader! },
          chunks: [fullPayload.subarray(0, splitPoint), fullPayload.subarray(splitPoint)],
          closeBody: true,
        });
        expect(validChunked.status).toBe(201);
        expect(JSON.parse(validChunked.bodyText).message.body).toBe("Hello 😀 world");

        // 2) Oversized chunked Message body (> 128 KiB) left open must reject
        // immediately with 413 without waiting for EOF.
        const chunk65k = new TextEncoder().encode("x".repeat(65 * 1024));
        const oversizedMessage = await sendChunkedRequest(app.baseUrl, {
          method: "POST",
          path: `/api/conversations/${generalId}/messages`,
          headers: { cookie: cookieHeader! },
          chunks: [
            new TextEncoder().encode('{"body":"'),
            chunk65k,
            chunk65k,
          ],
          closeBody: false,
        });
        expect(oversizedMessage.status).toBe(413);
        expect((JSON.parse(oversizedMessage.bodyText) as ApiErrorBody).error.code).toBe(
          "payload_too_large",
        );

        // Sanity: the Workspace remains healthy and responsive after the cancelled stream.
        const followUp = await sendMessage(admin.client, generalId, {
          body: "Still healthy",
        });
        expect(followUp.message.body).toBe("Still healthy");
      });
    });

    it("enforces UTF-8 byte count rather than UTF-16 code-unit length on chunked bodies", async () => {
      await withApp(async (app) => {
        // Each '€' is 1 UTF-16 code unit (16 KiB / 3 ~ 5461) but 3 UTF-8 bytes.
        // 6,000 '€' chars = 6,000 UTF-16 units (< 16,384) but 18,000 UTF-8 bytes (> 16,384).
        const utf8Oversized = new TextEncoder().encode(
          JSON.stringify({ email: `${"€".repeat(6_000)}@example.test`, password: "x" }),
        );
        expect(utf8Oversized.byteLength).toBeGreaterThan(16 * 1024);

        const result = await sendChunkedRequest(app.baseUrl, {
          method: "POST",
          path: "/api/auth/login",
          chunks: [
            utf8Oversized.subarray(0, 9_000),
            utf8Oversized.subarray(9_000),
          ],
          closeBody: false,
        });
        expect(result.status).toBe(413);
        expect((JSON.parse(result.bodyText) as ApiErrorBody).error.code).toBe(
          "payload_too_large",
        );
      });
    });
  });

  describe("opaque private-Conversation Message 404s", () => {
    it("returns byte-identical 404 message_not_found for nonexistent and inaccessible private Channel and DM Messages across edit, delete, and Reactions for Members and non-member Admins", async () => {
      await withApp(async (app) => {
        const admin = await setupAdmin(app);
        const alice = await joinViaInvite(app, admin.client, {
          email: "alice-opaque@example.test",
          handle: "alice-opaque",
          displayName: "Alice Opaque",
          password: "correct-horse-battery",
        });
        const bob = await joinViaInvite(app, admin.client, {
          email: "bob-opaque@example.test",
          handle: "bob-opaque",
          displayName: "Bob Opaque",
          password: "correct-horse-battery",
        });
        const carol = await joinViaInvite(app, admin.client, {
          email: "carol-opaque@example.test",
          handle: "carol-opaque",
          displayName: "Carol Opaque",
          password: "correct-horse-battery",
        });

        const privateChannel = await createChannel(alice.client, {
          slug: "opaque-private",
          visibility: "private",
        });
        const privateMessage = await sendMessage(alice.client, privateChannel.channel.id, {
          body: "Secret private channel message",
        });
        const bobUserId = bob.response.json<AuthSessionResponse>().user.id;
        const dm = await sendDirectMessage(alice.client, bobUserId, {
          body: "Secret direct message",
        });

        const unknownMessageId = "msg_0000000000000000";
        const expectedBody = JSON.stringify({
          error: { code: "message_not_found", message: "Message not found." },
        });

        // Both an ordinary Member outsider (Carol) and a non-member Admin must
        // observe byte-identical 404 message_not_found responses across all 4
        // Message-scoped endpoints for unknown, private-Channel, and DM IDs.
        for (const [actorLabel, client] of [
          ["member outsider", carol.client],
          ["non-member admin", admin.client],
        ] as const) {
          const unknownEdit = await patchMessage(client, unknownMessageId, { body: "probe" });
          const unknownDelete = await requestDeleteMessage(client, unknownMessageId);
          const unknownReactAdd = await postReaction(client, unknownMessageId, { emoji: "👍" });
          const unknownReactDel = await requestDeleteReaction(client, unknownMessageId, "👍");

          for (const baseline of [unknownEdit, unknownDelete, unknownReactAdd, unknownReactDel]) {
            expect(baseline.status, `${actorLabel} baseline`).toBe(404);
            expect(baseline.bodyText, `${actorLabel} baseline`).toBe(expectedBody);
          }

          for (const [targetLabel, messageId] of [
            ["private channel message", privateMessage.message.id],
            ["DM message", dm.message.id],
          ] as const) {
            const editRes = await patchMessage(client, messageId, { body: "probe" });
            const deleteRes = await requestDeleteMessage(client, messageId);
            const reactAddRes = await postReaction(client, messageId, { emoji: "👍" });
            const reactDelRes = await requestDeleteReaction(client, messageId, "👍");

            expect(editRes.status, `${actorLabel} edit ${targetLabel}`).toBe(404);
            expect(editRes.bodyText, `${actorLabel} edit ${targetLabel}`).toBe(
              unknownEdit.bodyText,
            );
            expect(deleteRes.status, `${actorLabel} delete ${targetLabel}`).toBe(404);
            expect(deleteRes.bodyText, `${actorLabel} delete ${targetLabel}`).toBe(
              unknownDelete.bodyText,
            );
            expect(reactAddRes.status, `${actorLabel} react add ${targetLabel}`).toBe(404);
            expect(reactAddRes.bodyText, `${actorLabel} react add ${targetLabel}`).toBe(
              unknownReactAdd.bodyText,
            );
            expect(reactDelRes.status, `${actorLabel} react delete ${targetLabel}`).toBe(404);
            expect(reactDelRes.bodyText, `${actorLabel} react delete ${targetLabel}`).toBe(
              unknownReactDel.bodyText,
            );
          }
        }
      });
    });
  });

  describe("central Origin enforcement and consistent path segment decoding", () => {
    it("rejects missing, cross-origin, and opaque Origins centrally across POST, PATCH, and DELETE routes while keeping /ws Origin checks", async () => {
      await withApp(async (app) => {
        const admin = await setupAdmin(app);
        const generalId = admin.response.json<AuthSessionResponse>().generalChannel.id;
        const msg = await sendMessage(admin.client, generalId, { body: "Origin target" });

        const routes: Array<{ method: "POST" | "PATCH" | "DELETE"; path: string; json?: unknown }> = [
          { method: "POST", path: "/api/channels", json: { slug: "csrf-test", visibility: "public" } },
          { method: "PATCH", path: "/api/workspace", json: { name: "Hijacked" } },
          { method: "PATCH", path: `/api/messages/${msg.message.id}`, json: { body: "Hijacked" } },
          { method: "DELETE", path: `/api/messages/${msg.message.id}` },
          { method: "DELETE", path: "/api/admin/invites/inv_does_not_exist" },
        ];

        for (const route of routes) {
          for (const [label, origin] of [
            ["missing", null],
            ["cross-origin", "https://evil.example"],
            ["opaque", "null"],
          ] as const) {
            const response = await admin.client.request(route.method, route.path, {
              ...(route.json !== undefined ? { json: route.json } : {}),
              origin,
            });
            expect(response.status, `${route.method} ${route.path} (${label})`).toBe(403);
            expect(
              response.json<ApiErrorBody>().error.code,
              `${route.method} ${route.path} (${label})`,
            ).toBe("origin_not_allowed");
          }
        }

        // /ws retains its Origin check at the upgrade seam.
        await expect(
          connectWebSocket(app.baseUrl, "/ws", {
            jar: admin.client.jar,
            origin: "https://evil.example",
          }),
        ).rejects.toSatisfy((error: unknown) => {
          return error instanceof WebSocketUpgradeError && error.status === 403;
        });
      });
    });

    it("applies consistent path segment decoding on /api/admin/invites/:inviteId", async () => {
      await withApp(async (app) => {
        const admin = await setupAdmin(app);

        for (const badPath of [
          "/api/admin/invites/%E0%A4%A",
          "/api/admin/invites/inv%2Fslash",
        ]) {
          const response = await admin.client.delete(badPath);
          expect(response.status, badPath).toBe(404);
          expect(response.json<ApiErrorBody>().error.code, badPath).toBe("not_found");
        }

        // Valid percent-encoded invite ID reaches the route handler and gets invite_not_found.
        const encodedMissing = await admin.client.delete("/api/admin/invites/inv%5Fmissing");
        expect(encodedMissing.status).toBe(404);
        expect(encodedMissing.json<ApiErrorBody>().error.code).toBe("invite_not_found");
      });
    });
  });

  describe("baseline security headers", () => {
    const EXPECTED_PERMISSIONS_POLICY =
      "camera=(), geolocation=(), microphone=(self), payment=(), usb=()";

    function expectedSpaCspFor(wsOrigin: string): string {
      return `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; font-src 'self'; connect-src 'self' ${wsOrigin}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'`;
    }

    function expectBaselineHeaders(headers: Headers, label: string): void {
      expect(headers.get("x-content-type-options"), label).toBe("nosniff");
      expect(headers.get("x-frame-options"), label).toBe("DENY");
      expect(headers.get("referrer-policy"), label).toBe("no-referrer");
      expect(headers.get("permissions-policy"), label).toBe(EXPECTED_PERMISSIONS_POLICY);
    }

    it("attaches baseline security headers and tight CSP across API JSON, SPA HTML, SVG, hashed assets, 4xx/5xx, Attachments, and Avatars", async () => {
      await withApp(async (app) => {
        const anon = app.client();
        const wsOrigin = `ws://${new URL(app.baseUrl).host}`;
        const expectedSpaCsp = expectedSpaCspFor(wsOrigin);

        // 1) JSON API success & 4xx error responses
        const health = await anon.get("/api/health");
        expect(health.status).toBe(200);
        expectBaselineHeaders(health.headers, "GET /api/health");

        const missingApi = await anon.get("/api/does-not-exist");
        expect(missingApi.status).toBe(404);
        expectBaselineHeaders(missingApi.headers, "GET /api/does-not-exist");

        const methodNotAllowedApi = await anon.post("/api/health", { json: {} });
        expect(methodNotAllowedApi.status).toBe(405);
        expectBaselineHeaders(methodNotAllowedApi.headers, "POST /api/health (405)");

        const badOrigin = await anon.post("/api/auth/login", {
          json: { email: "a@b.test", password: "secret" },
          origin: "https://evil.example",
        });
        expect(badOrigin.status).toBe(403);
        expectBaselineHeaders(badOrigin.headers, "403 origin_not_allowed");

        // 2) SPA HTML root and client-side fallback carry exact-origin WS CSP and no data: img-src
        const root = await anon.get("/");
        expect(root.status).toBe(200);
        expectBaselineHeaders(root.headers, "GET /");
        expect(root.headers.get("content-security-policy")).toBe(expectedSpaCsp);
        expect(root.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");

        const fallback = await anon.get("/channels/general/threads/42");
        expect(fallback.status).toBe(200);
        expectBaselineHeaders(fallback.headers, "SPA fallback");
        expect(fallback.headers.get("content-security-policy")).toBe(expectedSpaCsp);

        // 3) Static SVG asset (/favicon.svg) carries sandbox CSP + baseline headers
        const favicon = await anon.get("/favicon.svg");
        expect(favicon.status).toBe(200);
        expect(favicon.headers.get("content-type")).toContain("image/svg+xml");
        expectBaselineHeaders(favicon.headers, "GET /favicon.svg");
        expect(favicon.headers.get("content-security-policy")).toBe(
          "default-src 'none'; sandbox",
        );

        // 4) Static assets: 200 hashed JS is immutable; non-200 (405, 404) is no-store
        const scriptPath = /<script[^>]+src="([^"]+\.js)"/.exec(root.bodyText)?.[1];
        expect(scriptPath).toMatch(/^\/assets\/.+\.js$/);
        const asset = await anon.get(scriptPath!);
        expect(asset.status).toBe(200);
        expectBaselineHeaders(asset.headers, "GET /assets/*.js");
        expect(asset.headers.get("cache-control")).toBe(
          "public, max-age=31536000, immutable",
        );

        const assetMethodNotAllowed = await anon.post(scriptPath!, { body: "" });
        expect(assetMethodNotAllowed.status).toBe(405);
        expectBaselineHeaders(assetMethodNotAllowed.headers, "POST /assets/*.js (405)");
        expect(assetMethodNotAllowed.headers.get("cache-control")).toBe("no-store");

        const missingAsset = await anon.get("/assets/missing-00000000.js");
        expect(missingAsset.status).toBe(404);
        expectBaselineHeaders(missingAsset.headers, "404 /assets/missing");
        expect(missingAsset.headers.get("cache-control")).toBe("no-store");

        // 5) Attachment download retains sandbox CSP alongside all baseline headers
        const admin = await setupAdmin(app);
        const generalId = admin.response.json<AuthSessionResponse>().generalChannel.id;
        const uploaded = await uploadPendingAttachment(admin.client, {
          filename: "preview.png",
          contentType: "image/png",
          bytes: tinyPngBytes(),
        });
        await sendMessage(admin.client, generalId, {
          body: "With image",
          attachmentIds: [uploaded.attachment.id],
        });

        const downloaded = await downloadAttachment(admin.client, uploaded.attachment.id);
        expect(downloaded.status).toBe(200);
        expectBaselineHeaders(downloaded.headers, "GET /api/attachments/:id");
        expect(downloaded.headers.get("content-security-policy")).toBe(
          "default-src 'none'; sandbox",
        );

        // 6) Avatar download retains sandbox CSP and immutable private cache alongside baseline headers
        const avatar = await uploadAvatar(admin.client, {
          bytes: minimalPngBytes(),
          contentType: "image/png",
        });
        const avatarDownload = await downloadAvatar(admin.client, avatar.imageUrl);
        expect(avatarDownload.status).toBe(200);
        expectBaselineHeaders(avatarDownload.headers, "GET /api/avatars/:id");
        expect(avatarDownload.headers.get("content-security-policy")).toBe(
          "default-src 'none'; sandbox",
        );
        expect(avatarDownload.headers.get("cache-control")).toBe(
          "private, max-age=31536000, immutable",
        );
      });
    });

    it("derives wss:// connect-src from an HTTPS APP_URL and emits baseline headers on 5xx responses", async () => {
      await withApp(
        async (app) => {
          const anon = app.client();
          const root = await anon.get("/");
          expect(root.status).toBe(200);
          expectBaselineHeaders(root.headers, "HTTPS APP_URL GET /");
          expect(root.headers.get("content-security-policy")).toBe(
            expectedSpaCspFor("wss://chat.example.test"),
          );
        },
        { env: { APP_URL: "https://chat.example.test" } },
      );

      // 507 structured API 5xx response carries full baseline headers.
      await withApp(
        async (app) => {
          const admin = await setupAdmin(app);
          const quotaExceeded = await uploadAttachment(admin.client, {
            filename: "too-big.png",
            contentType: "image/png",
            bytes: tinyPngBytes(),
          });
          expect(quotaExceeded.status).toBe(507);
          expectBaselineHeaders(quotaExceeded.headers, "507 attachment_quota_exceeded");
        },
        { env: { ATTACHMENT_WORKSPACE_MAX_BYTES: "1" } },
      );

      // 503 health failure + unhandled 500 fallback in withRequestLogging both carry full baseline headers.
      await withApp(async (app) => {
        const admin = await setupAdmin(app);
        const avatar = await uploadAvatar(admin.client, {
          bytes: minimalPngBytes(),
          contentType: "image/png",
        });
        const r2Dir = path.join(app.dataDir, "r2");
        try {
          chmodSync(r2Dir, 0o000);

          const degradedHealth = await app.client().get("/api/health");
          expect(degradedHealth.status).toBe(503);
          expectBaselineHeaders(degradedHealth.headers, "503 GET /api/health");
          expect(degradedHealth.headers.get("cache-control")).toBe("no-store");

          const unhandled500 = await downloadAvatar(admin.client, avatar.imageUrl);
          expect(unhandled500.status).toBe(500);
          expectBaselineHeaders(unhandled500.headers, "500 internal_error fallback");
          expect(unhandled500.headers.get("cache-control")).toBe("no-store");
          expect(JSON.parse(new TextDecoder().decode(unhandled500.body))).toEqual({
            error: { code: "internal_error", message: "Internal server error" },
          });
        } finally {
          chmodSync(r2Dir, 0o755);
        }
      });
    });
  });
});
