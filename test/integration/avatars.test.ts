import http from "node:http";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

import type {
  AdminMemberListResponse,
  ApiErrorBody,
  AuthSessionResponse,
  ChannelMemberListResponse,
  ConversationListResponse,
  MemberDirectoryResponse,
  MentionListResponse,
  MessageListResponse,
} from "../../src/shared/api";
import { MAX_AVATAR_BYTES } from "../../src/shared/avatar";
import {
  HttpClient,
  addReaction,
  assertAuthSessionResponse,
  assertConversationSummary,
  assertMemberDirectoryEntry,
  assertMemberSummary,
  assertMentionItem,
  assertMessageSummary,
  attachmentBytes,
  completeFirstRunSetup,
  downloadAvatar,
  joinViaInvite,
  minimalJpegBytes,
  minimalPngBytes,
  minimalWebpBytes,
  pollUntil,
  putAvatar,
  removeAvatar,
  retryEarlyClose,
  sendDirectMessage,
  sendMessage,
  sendReply,
  startApp,
  uniquePassword,
  uploadAttachment,
  uploadAvatar,
  uploadPendingAttachment,
  type RunningApp,
  type SetupInput,
  type StartAppOptions,
} from "../harness";
import { findDataDirBytes, SHORT_DELETE_GRACE_ENV, waitForDataDirBytesGone } from "./data-dir";

async function withApp<T>(
  fn: (app: RunningApp) => Promise<T>,
  options?: StartAppOptions,
): Promise<T> {
  const app = await startApp(options);
  try {
    return await fn(app);
  } finally {
    await app.stop();
  }
}

function setupInput(overrides: Partial<SetupInput> = {}): Partial<SetupInput> {
  return {
    workspaceName: "Avatar Test Workspace",
    email: "avatar-admin@example.test",
    handle: "avatar-admin",
    displayName: "Avatar Admin",
    password: uniquePassword("avatar-admin"),
    ...overrides,
  };
}

/** Builds a valid PNG payload carrying a unique ASCII canary for data-dir checks. */
function pngWithCanary(canary: string): Uint8Array {
  const base = minimalPngBytes();
  const suffix = new TextEncoder().encode(canary);
  const combined = new Uint8Array(base.byteLength + suffix.byteLength);
  combined.set(base, 0);
  combined.set(suffix, base.byteLength);
  return combined;
}

async function findWorkspaceSqlitePath(dataDir: string): Promise<string> {
  const doDir = path.join(dataDir, "confab-Workspace");
  const entries = await readdir(doDir);
  for (const entry of entries) {
    if (!entry.endsWith(".sqlite")) {
      continue;
    }
    const candidate = path.join(doDir, entry);
    const db = new DatabaseSync(candidate, { readOnly: true });
    try {
      const table = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'pending_avatars'")
        .get() as { name?: string } | undefined;
      if (table?.name === "pending_avatars") {
        return candidate;
      }
    } finally {
      db.close();
    }
  }
  throw new Error(`Could not locate Workspace SQLite database under ${doDir}.`);
}

/**
 * Sends a chunked HTTP/1.1 Avatar upload without Content-Length and optionally
 * leaves the body open so an early 413 cancellation is proven before EOF.
 */
function sendChunkedAvatarPut(
  baseUrl: string,
  options: {
    cookie: string;
    chunks: Uint8Array[];
    closeBody: boolean;
    timeoutMs?: number;
  },
): Promise<{ status: number; bodyText: string }> {
  const url = new URL("/api/auth/me/avatar", baseUrl);
  const timeoutMs = options.timeoutMs ?? 5_000;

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
        path: url.pathname,
        method: "PUT",
        headers: {
          origin: new URL(baseUrl).origin,
          cookie: options.cookie,
          "content-type": "image/png",
          "transfer-encoding": "chunked",
        },
      },
      (res) => {
        const parts: Buffer[] = [];
        res.on("data", (chunk: Buffer) => {
          parts.push(chunk);
        });
        res.on("end", () => {
          finish(() => {
            req.destroy();
            resolve({
              status: res.statusCode ?? 0,
              bodyText: Buffer.concat(parts).toString("utf8"),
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
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for streaming Avatar response`)),
      );
    }, timeoutMs);

    req.on("error", (error) => {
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
/**
 * Sends an HTTP/1.1 Avatar upload whose headers (and optional initial bytes)
 * are flushed immediately without closing the body stream, proving that the
 * server rejects before buffering the body when a response arrives before EOF.
 */
function sendUnfinishedAvatarPut(
  baseUrl: string,
  options: {
    cookie: string;
    contentLength?: number;
    initialChunk?: Uint8Array;
    timeoutMs?: number;
  },
): Promise<{ status: number; headers: http.IncomingHttpHeaders; bodyText: string }> {
  const url = new URL("/api/auth/me/avatar", baseUrl);
  const timeoutMs = options.timeoutMs ?? 5_000;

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

    const headers: http.OutgoingHttpHeaders = {
      origin: new URL(baseUrl).origin,
      cookie: options.cookie,
      "content-type": "image/png",
    };
    if (options.contentLength !== undefined) {
      headers["content-length"] = String(options.contentLength);
    } else {
      headers["transfer-encoding"] = "chunked";
    }

    const req = http.request(
      {
        hostname: url.hostname,
        port: Number(url.port),
        path: url.pathname,
        method: "PUT",
        headers,
      },
      (res) => {
        const parts: Buffer[] = [];
        res.on("data", (chunk: Buffer) => {
          parts.push(chunk);
        });
        res.on("end", () => {
          finish(() => {
            req.destroy();
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              bodyText: Buffer.concat(parts).toString("utf8"),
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
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for pre-body Avatar response`)),
      );
    }, timeoutMs);

    req.on("error", (error) => {
      if (!settled) {
        finish(() => reject(error));
      }
    });

    req.flushHeaders();
    if (options.initialChunk !== undefined) {
      req.write(options.initialChunk);
    }
  });
}

/**
 * Opens an in-flight chunked Avatar upload and leaves the body open until the
 * caller invokes `finish(remainingBytes)` or `abort()`.
 */
function openInFlightChunkedAvatarPut(
  baseUrl: string,
  options: {
    cookie: string;
    firstChunk: Uint8Array;
    timeoutMs?: number;
  },
): {
  response: Promise<{ status: number; bodyText: string }>;
  finish: (remaining?: Uint8Array) => void;
  abort: () => void;
} {
  const url = new URL("/api/auth/me/avatar", baseUrl);
  const timeoutMs = options.timeoutMs ?? 8_000;
  let req!: http.ClientRequest;

  const response = new Promise<{ status: number; bodyText: string }>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const done = (fn: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      fn();
    };

    req = http.request(
      {
        hostname: url.hostname,
        port: Number(url.port),
        path: url.pathname,
        method: "PUT",
        headers: {
          origin: new URL(baseUrl).origin,
          cookie: options.cookie,
          "content-type": "image/png",
          "transfer-encoding": "chunked",
        },
      },
      (res) => {
        const parts: Buffer[] = [];
        res.on("data", (chunk: Buffer) => parts.push(chunk));
        res.on("end", () => {
          done(() => {
            resolve({
              status: res.statusCode ?? 0,
              bodyText: Buffer.concat(parts).toString("utf8"),
            });
          });
        });
        res.on("error", (error) => done(() => reject(error)));
      },
    );

    timer = setTimeout(() => {
      req.destroy();
      done(() => reject(new Error(`Timed out after ${timeoutMs}ms waiting for in-flight Avatar`)));
    }, timeoutMs);

    req.on("error", (error) => {
      done(() => reject(error));
    });

    req.write(options.firstChunk);
  });

  return {
    response,
    finish(remaining?: Uint8Array) {
      if (remaining !== undefined && remaining.byteLength > 0) {
        req.write(remaining);
      }
      req.end();
    },
    abort() {
      response.catch(() => {});
      req.destroy();
    },
  };
}
describe("User Avatars API", () => {
  it("uploads PNG, replaces with WebP/JPEG, serves authenticated immutable responses, and removes back to initials", async () => {
    await withApp(async (app) => {
      const setup = await completeFirstRunSetup(app, setupInput());
      expect(setup.response.status).toBe(201);
      const initial = setup.response.json<AuthSessionResponse>();
      expect(initial.user.avatar.imageUrl).toBeNull();

      const pngBytes = minimalPngBytes();
      const webpBytes = minimalWebpBytes();
      const jpegBytes = minimalJpegBytes();

      // Upload PNG (even with generic octet-stream header — server trusts magic bytes).
      const pngUpload = await uploadAvatar(setup.client, {
        bytes: pngBytes,
        contentType: "application/octet-stream",
      });
      expect(pngUpload.imageUrl).toMatch(/^\/api\/avatars\/avt_/);

      // Authenticated Member downloads exact bytes with immutable + sandbox headers.
      const downloadPng = await downloadAvatar(setup.client, pngUpload.imageUrl);
      expect(downloadPng.status).toBe(200);
      expect(downloadPng.headers.get("content-type")).toBe("image/png");
      expect(downloadPng.headers.get("cache-control")).toBe(
        "private, max-age=31536000, immutable",
      );
      expect(downloadPng.headers.get("x-content-type-options")).toBe("nosniff");
      expect(downloadPng.headers.get("content-security-policy")).toBe(
        "default-src 'none'; sandbox",
      );
      expect(downloadPng.headers.get("content-disposition")).toBe("inline");
      expect(downloadPng.body).toEqual(pngBytes);

      // Unauthenticated requests never access Avatars.
      const anon = new HttpClient(app.baseUrl);
      const anonDownload = await downloadAvatar(anon, pngUpload.imageUrl);
      expect(anonDownload.status).toBe(401);

      // Replace with WebP: generates a new immutable URL and invalidates the old one.
      const webpUpload = await uploadAvatar(setup.client, {
        bytes: webpBytes,
        contentType: "image/webp",
      });
      expect(webpUpload.imageUrl).not.toBe(pngUpload.imageUrl);
      expect((await downloadAvatar(setup.client, pngUpload.imageUrl)).status).toBe(404);
      const downloadWebp = await downloadAvatar(setup.client, webpUpload.imageUrl);
      expect(downloadWebp.status).toBe(200);
      expect(downloadWebp.headers.get("content-type")).toBe("image/webp");
      expect(downloadWebp.body).toEqual(webpBytes);

      // Replace with JPEG.
      const jpegUpload = await uploadAvatar(setup.client, {
        bytes: jpegBytes,
        contentType: "image/jpeg",
      });
      const downloadJpeg = await downloadAvatar(setup.client, jpegUpload.imageUrl);
      expect(downloadJpeg.status).toBe(200);
      expect(downloadJpeg.headers.get("content-type")).toBe("image/jpeg");
      expect(downloadJpeg.body).toEqual(jpegBytes);

      // Remove Avatar: reverts imageUrl to null and invalidates previous URL.
      const removed = await removeAvatar(setup.client);
      expect(removed.avatar.imageUrl).toBeNull();
      expect((await downloadAvatar(setup.client, jpegUpload.imageUrl)).status).toBe(404);
    });
  });

  it("rejects spoofed Content-Type payloads (SVG/HTML/GIF), empty bodies, and oversized files", async () => {
    await withApp(async (app) => {
      const setup = await completeFirstRunSetup(app, setupInput());
      expect(setup.response.status).toBe(201);

      const encoder = new TextEncoder();
      const spoofedSvg = await putAvatar(setup.client, {
        bytes: encoder.encode(
          '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
        ),
        contentType: "image/png",
      });
      expect(spoofedSvg.status).toBe(422);
      expect(spoofedSvg.json<ApiErrorBody>().error.code).toBe("invalid_avatar_image");

      const spoofedGif = await putAvatar(setup.client, {
        bytes: encoder.encode("GIF89a\x01\x00\x01\x00\x00\x00\x00;"),
        contentType: "image/webp",
      });
      expect(spoofedGif.status).toBe(422);
      expect(spoofedGif.json<ApiErrorBody>().error.code).toBe("invalid_avatar_image");

      const empty = await putAvatar(setup.client, {
        bytes: new Uint8Array(),
        contentType: "image/png",
      });
      expect(empty.status).toBe(400);
      expect(empty.json<ApiErrorBody>().error.code).toBe("empty_avatar");

      // Few bytes, and too many pixels for the browsers of everyone who would see it.
      const enormous = minimalPngBytes();
      new DataView(enormous.buffer).setUint32(16, 50_000);
      for (const bytes of [enormous, minimalPngBytes().slice(0, 12)]) {
        const refused = await putAvatar(setup.client, { bytes, contentType: "image/png" });
        expect([refused.status, refused.json<ApiErrorBody>().error]).toEqual([
          422,
          {
            code: "invalid_avatar_image",
            message: "Use a picture that is at most 1024 pixels wide and high.",
          },
        ]);
      }

      const oversized = new Uint8Array(MAX_AVATAR_BYTES + 1);
      oversized.set(minimalPngBytes(), 0);
      const tooLarge = await retryEarlyClose(() =>
        putAvatar(setup.client, { bytes: oversized, contentType: "image/png" }),
      );
      expect(tooLarge.status).toBe(413);
      expect(tooLarge.json<ApiErrorBody>().error.code).toBe("avatar_too_large");

      // User still has no Avatar set after rejected attempts.
      const me = (await setup.client.get("/api/auth/me")).json<AuthSessionResponse>();
      expect(me.user.avatar.imageUrl).toBeNull();
    });
  });

  it("propagates uploaded Avatars across all Member/Message/DM/Mention surfaces and preserves deactivated Users' Avatars", async () => {
    await withApp(async (app) => {
      const setup = await completeFirstRunSetup(app, setupInput());
      expect(setup.response.status).toBe(201);
      const admin = setup.response.json<AuthSessionResponse>();
      const generalId = admin.generalChannel.id;

      const bob = await joinViaInvite(app, setup.client, {
        email: "bob@example.test",
        handle: "bob",
        displayName: "Bob Builder",
        password: uniquePassword("bob-avatar"),
      });
      const bobSession = bob.response.json<AuthSessionResponse>();

      // Bob uploads a PNG Avatar.
      const bobUpload = await uploadAvatar(bob.client, {
        bytes: minimalPngBytes(),
        contentType: "image/png",
      });
      const bobAvatarUrl = bobUpload.imageUrl;
      expect(bobAvatarUrl).toMatch(/^\/api\/avatars\/avt_/);

      // Admin can fetch Bob's Avatar image.
      expect((await downloadAvatar(setup.client, bobAvatarUrl)).status).toBe(200);

      // Bob posts a root Message mentioning Admin, replies, reacts, and DMs Admin.
      const root = await sendMessage(bob.client, generalId, {
        body: `Hey @${admin.user.handle} check my new avatar`,
      });
      expect(root.response.status).toBe(201);
      expect(root.message.author.avatar.imageUrl).toBe(bobAvatarUrl);

      const reply = await sendReply(bob.client, generalId, root.message.id, {
        body: "Replying here!",
      });
      expect(reply.response.status).toBe(201);
      expect(reply.message.author.avatar.imageUrl).toBe(bobAvatarUrl);

      await addReaction(bob.client, root.message.id, "👍");

      const adminMentionMsg = await sendMessage(setup.client, generalId, {
        body: "Looping in @bob",
      });
      expect(adminMentionMsg.response.status).toBe(201);
      expect(adminMentionMsg.message.mentions[0]?.avatar.imageUrl).toBe(bobAvatarUrl);

      const dm = await sendDirectMessage(bob.client, admin.user.id, {
        body: "Direct hello",
      });
      expect(dm.response.status).toBe(201);

      // Verify every read surface passes canonical contract checks and carries Bob's avatar.imageUrl.
      const messagesRes = await setup.client.get(
        `/api/conversations/${encodeURIComponent(generalId)}/messages`,
      );
      const messages = messagesRes.json<MessageListResponse>();
      for (const message of messages.messages) {
        assertMessageSummary(messagesRes, message);
      }
      const bobMsg = messages.messages.find((m) => m.id === root.message.id);
      expect(bobMsg?.author.avatar.imageUrl).toBe(bobAvatarUrl);
      expect(bobMsg?.thread?.lastReplyAuthor?.avatar.imageUrl).toBe(bobAvatarUrl);
      expect(bobMsg?.reactions[0]?.reactors[0]?.avatar.imageUrl).toBe(bobAvatarUrl);

      const conversationsRes = await setup.client.get("/api/conversations");
      const conversations = conversationsRes.json<ConversationListResponse>();
      for (const conversation of conversations.conversations) {
        assertConversationSummary(conversationsRes, conversation);
      }
      const bobDm = conversations.conversations.find((c) => c.kind === "dm");
      expect(bobDm?.dm?.counterpart?.avatar.imageUrl).toBe(bobAvatarUrl);

      const directoryRes = await setup.client.get("/api/members");
      const directory = directoryRes.json<MemberDirectoryResponse>();
      for (const member of directory.members) {
        assertMemberDirectoryEntry(directoryRes, member);
      }
      expect(directory.members.find((m) => m.id === bobSession.user.id)?.avatar.imageUrl).toBe(
        bobAvatarUrl,
      );

      const channelMembersRes = await setup.client.get(
        `/api/channels/${encodeURIComponent(generalId)}/members`,
      );
      const channelMembers = channelMembersRes.json<ChannelMemberListResponse>();
      for (const member of channelMembers.members) {
        assertMemberDirectoryEntry(channelMembersRes, member);
      }
      expect(
        channelMembers.members.find((m) => m.id === bobSession.user.id)?.avatar.imageUrl,
      ).toBe(bobAvatarUrl);

      const adminMembersRes = await setup.client.get("/api/admin/members");
      const adminMembers = adminMembersRes.json<AdminMemberListResponse>();
      for (const member of adminMembers.members) {
        assertMemberSummary(adminMembersRes, member);
      }
      expect(
        adminMembers.members.find((m) => m.id === bobSession.user.id)?.avatar.imageUrl,
      ).toBe(bobAvatarUrl);

      const adminMentionsRes = await setup.client.get("/api/mentions");
      const adminMentions = adminMentionsRes.json<MentionListResponse>();
      for (const item of adminMentions.mentions) {
        assertMentionItem(adminMentionsRes, item);
      }
      expect(adminMentions.mentions[0]?.message.author.avatar.imageUrl).toBe(bobAvatarUrl);

      // Deactivating Bob revokes Bob's own access to Avatars, while Admin still sees Bob's Avatar on past Messages.
      const deactivate = await setup.client.patch(
        `/api/admin/members/${encodeURIComponent(bobSession.user.id)}`,
        { json: { status: "deactivated" } },
      );
      expect(deactivate.status).toBe(200);
      expect((await downloadAvatar(bob.client, bobAvatarUrl)).status).toBe(401);
      expect((await downloadAvatar(setup.client, bobAvatarUrl)).status).toBe(200);
    });
  });

  it("enforces per-Member Avatar upload rate limiting (429 + Retry-After), preserves existing Avatar, and deletes the superseded object once its grace passes", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "confab-avatar-rate-"));
    try {
      const replacedCanary = "AVATAR_REPLACED_CANARY_MUST_BE_SWEPT_01";
      const activeCanary = "AVATAR_ACTIVE_CANARY_MUST_STAY_02";
      const rejectedCanary = "AVATAR_RATE_LIMITED_CANARY_429_03";
      const bobCanary = "AVATAR_BOB_INDEPENDENT_BUCKET_CANARY_04";
      const activePng = pngWithCanary(activeCanary);

      await withApp(
        async (app) => {
          const setup = await completeFirstRunSetup(app, setupInput());
          expect(setup.response.status).toBe(201);

          const bob = await joinViaInvite(app, setup.client, {
            email: "bob-rate@example.test",
            handle: "bob-rate",
            displayName: "Bob Rate",
            password: uniquePassword("bob-rate-avatar"),
          });

          // Upload #1 (will be superseded on Upload #2 and deleted once its grace passes).
          await uploadAvatar(setup.client, {
            bytes: pngWithCanary(replacedCanary),
            contentType: "image/png",
          });

          // Upload #2 hits the per-Member cap of 2 and supersedes Upload #1.
          const second = await uploadAvatar(setup.client, {
            bytes: activePng,
            contentType: "image/png",
          });
          const activeUrl = second.imageUrl;

          // Upload #3 exceeds the per-Member rate limit -> 429 + Retry-After, existing Avatar untouched.
          const throttled = await putAvatar(setup.client, {
            bytes: pngWithCanary(rejectedCanary),
            contentType: "image/png",
          });
          expect(throttled.status).toBe(429);
          expect(throttled.json<ApiErrorBody>().error.code).toBe("rate_limited");
          const retryAfter = Number(throttled.headers.get("retry-after"));
          expect(Number.isInteger(retryAfter) && retryAfter >= 1).toBe(true);

          const me = (await setup.client.get("/api/auth/me")).json<AuthSessionResponse>();
          expect(me.user.avatar.imageUrl).toBe(activeUrl);
          const downloaded = await downloadAvatar(setup.client, activeUrl);
          expect(downloaded.status).toBe(200);
          expect(downloaded.body).toEqual(activePng);

          // Bob has an independent per-Member Avatar upload bucket.
          await uploadAvatar(bob.client, {
            bytes: pngWithCanary(bobCanary),
            contentType: "image/png",
          });

          // The replaced object stays on disk through the grace, then the sweep deletes it.
          await waitForDataDirBytesGone(dataDir, [replacedCanary]);
        },
        {
          dataDir,
          env: {
            ...SHORT_DELETE_GRACE_ENV,
            AVATAR_UPLOAD_RATE_LIMIT_MAX: "2",
            AVATAR_UPLOAD_RATE_LIMIT_WINDOW_SECONDS: "60",
          },
        },
      );

      // Rate-limited bytes never hit R2.
      expect(findDataDirBytes(dataDir, replacedCanary)).toBe(false);
      expect(findDataDirBytes(dataDir, rejectedCanary)).toBe(false);
      expect(findDataDirBytes(dataDir, activeCanary)).toBe(true);
      expect(findDataDirBytes(dataDir, bobCanary)).toBe(true);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("deletes a removed Avatar once its grace passes and aborts oversized chunked or truncated uploads without leaking bytes", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "confab-avatar-cleanup-"));
    try {
      const removedCanary = "AVATAR_REMOVED_CANARY_MUST_BE_DELETED_01";
      const keptCanary = "AVATAR_KEPT_BEFORE_CHUNKS_CANARY_02";
      const oversizedCanary = "AVATAR_OVERSIZED_CHUNKED_CANARY_03";
      const truncatedCanary = "AVATAR_TRUNCATED_SOCKET_CANARY_04";

      await withApp(
        async (app) => {
          const setup = await completeFirstRunSetup(app, setupInput());
          expect(setup.response.status).toBe(201);
          const cookieHeader = setup.client.jar.headerValue()!;

          // Upload an Avatar and immediately delete it: the sweep removes its R2 bytes once the grace passes.
          await uploadAvatar(setup.client, {
            bytes: pngWithCanary(removedCanary),
            contentType: "image/png",
          });
          const deleted = await removeAvatar(setup.client);
          expect(deleted.avatar.imageUrl).toBeNull();

          // Upload a fresh Avatar, then send an oversized chunked upload left open (no EOF).
          const kept = await uploadAvatar(setup.client, {
            bytes: pngWithCanary(keptCanary),
            contentType: "image/png",
          });
          const keptUrl = kept.imageUrl;

          const oversizedFirstChunk = new Uint8Array(3 * 1024 * 1024);
          oversizedFirstChunk.set(pngWithCanary(oversizedCanary), 0);
          const oversizedSecondChunk = new Uint8Array(3 * 1024 * 1024);

          const chunkedTooLarge = await sendChunkedAvatarPut(app.baseUrl, {
            cookie: cookieHeader,
            chunks: [oversizedFirstChunk, oversizedSecondChunk],
            closeBody: false,
          });
          expect(chunkedTooLarge.status).toBe(413);
          expect((JSON.parse(chunkedTooLarge.bodyText) as ApiErrorBody).error.code).toBe(
            "avatar_too_large",
          );

          // Send a truncated upload (declares 4096 bytes, writes partial PNG, then drops connection).
          await new Promise<void>((resolve) => {
            const url = new URL("/api/auth/me/avatar", app.baseUrl);
            const partial = pngWithCanary(truncatedCanary);
            const req = http.request({
              hostname: url.hostname,
              port: Number(url.port),
              path: url.pathname,
              method: "PUT",
              headers: {
                origin: new URL(app.baseUrl).origin,
                cookie: cookieHeader,
                "content-type": "image/png",
                "content-length": "4096",
              },
            });
            req.on("error", () => resolve());
            req.on("close", () => resolve());
            req.write(partial, () => {
              setTimeout(() => req.destroy(), 25);
            });
          });

          // Existing Avatar stays intact and the Worker remains healthy after both aborted uploads.
          const me = (await setup.client.get("/api/auth/me")).json<AuthSessionResponse>();
          expect(me.user.avatar.imageUrl).toBe(keptUrl);
          expect((await downloadAvatar(setup.client, keptUrl)).status).toBe(200);

          await waitForDataDirBytesGone(dataDir, [removedCanary]);
        },
        { dataDir, env: { ...SHORT_DELETE_GRACE_ENV } },
      );

      expect(findDataDirBytes(dataDir, removedCanary)).toBe(false);
      expect(findDataDirBytes(dataDir, oversizedCanary)).toBe(false);
      expect(findDataDirBytes(dataDir, truncatedCanary)).toBe(false);
      expect(findDataDirBytes(dataDir, keptCanary)).toBe(true);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("tracks pending_avatars reservations, sweeps expired orphans via the workerd DO alarm, and preserves active Avatars", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "confab-avatar-pending-"));
    const env = {
      ...SHORT_DELETE_GRACE_ENV,
      AVATAR_PENDING_TTL_SECONDS: "1",
      AVATAR_UPLOAD_RATE_LIMIT_MAX: "5",
      AVATAR_UPLOAD_RATE_LIMIT_WINDOW_SECONDS: "60",
    };
    const orphanCanary = "AVATAR_PENDING_ORPHAN_CANARY_MUST_BE_SWEPT_01";
    const activeCanary = "AVATAR_ACTIVE_SURVIVES_PENDING_SWEEP_02";
    const activePng = pngWithCanary(activeCanary);

    try {
      let sessionToken = "";
      let userId = "";

      const first = await startApp({ dataDir, env });
      try {
        const setup = await completeFirstRunSetup(first, setupInput());
        expect(setup.response.status).toBe(201);
        sessionToken = setup.client.jar.get("confab_session") ?? "";
        userId = setup.response.json<AuthSessionResponse>().user.id;

        // Upload an Avatar through the real Worker so genuine local R2 bytes exist on disk.
        await uploadAvatar(setup.client, {
          bytes: pngWithCanary(orphanCanary),
          contentType: "image/png",
        });
      } finally {
        await first.stop();
      }

      expect(findDataDirBytes(dataDir, orphanCanary)).toBe(true);

      // Verify clean post-commit state, then stage that real R2 object as an interrupted
      // in-flight `pending_avatars` reservation (as if the Worker crashed after FILES.put
      // before calling setUserAvatar).
      const sqlitePath = await findWorkspaceSqlitePath(dataDir);
      let orphanAvatarId = "";
      {
        const db = new DatabaseSync(sqlitePath);
        try {
          expect(db.prepare("SELECT avatar_id FROM pending_avatars").all()).toEqual([]);
          expect(db.prepare("SELECT object_key FROM avatar_cleanup").all()).toEqual([]);

          const userRow = db
            .prepare(
              `SELECT avatar_id, avatar_object_key, avatar_content_type, avatar_byte_size
                 FROM users
                WHERE id = ?`,
            )
            .get(userId) as {
            avatar_id: string;
            avatar_object_key: string;
            avatar_content_type: string;
            avatar_byte_size: number;
          };
          expect(userRow.avatar_id).toMatch(/^avt_/);
          orphanAvatarId = userRow.avatar_id;

          const nowIso = new Date().toISOString();
          const expiresSoonIso = new Date(Date.now() + 250).toISOString();
          db.prepare(
            `UPDATE users
                SET avatar_id = NULL,
                    avatar_object_key = NULL,
                    avatar_content_type = NULL,
                    avatar_byte_size = NULL,
                    avatar_updated_at = NULL
              WHERE id = ?`,
          ).run(userId);
          db.prepare(
            `INSERT INTO pending_avatars (
               avatar_id, user_id, object_key, content_type, byte_size, created_at, expires_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            userRow.avatar_id,
            userId,
            userRow.avatar_object_key,
            userRow.avatar_content_type,
            userRow.avatar_byte_size,
            nowIso,
            expiresSoonIso,
          );
        } finally {
          db.close();
        }
      }

      // Restart workerd with short TTL + sweep cadence: pending Avatar is not downloadable,
      // a fresh Avatar upload schedules maintenance and commits cleanly, and the DO alarm
      // sweeps the expired pending reservation and deletes its R2 bytes.
      const second = await startApp({ dataDir, env });
      try {
        const client = second.client({
          defaultHeaders: { cookie: `confab_session=${sessionToken}` },
        });
        expect((await downloadAvatar(client, `/api/avatars/${orphanAvatarId}`)).status).toBe(404);

        const activeUpload = await uploadAvatar(client, {
          bytes: activePng,
          contentType: "image/png",
        });

        await waitForDataDirBytesGone(dataDir, [orphanCanary]);

        expect((await downloadAvatar(client, `/api/avatars/${orphanAvatarId}`)).status).toBe(404);
        const downloadedActive = await downloadAvatar(client, activeUpload.imageUrl);
        expect(downloadedActive.status).toBe(200);
        expect(downloadedActive.body).toEqual(activePng);
      } finally {
        await second.stop();
      }

      {
        const db = new DatabaseSync(sqlitePath, { readOnly: true });
        try {
          expect(db.prepare("SELECT avatar_id FROM pending_avatars").all()).toEqual([]);
          expect(db.prepare("SELECT object_key FROM avatar_cleanup").all()).toEqual([]);
        } finally {
          db.close();
        }
      }

      expect(findDataDirBytes(dataDir, orphanCanary)).toBe(false);
      expect(findDataDirBytes(dataDir, activeCanary)).toBe(true);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 20_000);

  it("rejects oversized, empty, and rate-limited Avatar uploads before buffering request bytes", async () => {
    await withApp(
      async (app) => {
        const setup = await completeFirstRunSetup(app, setupInput());
        expect(setup.response.status).toBe(201);
        const cookieHeader = setup.client.jar.headerValue()!;

        // Oversized Content-Length (> 5 MiB) is rejected immediately before reading any body bytes
        // and does not consume the Member's Avatar upload rate-limit budget.
        const preBodyTooLarge = await sendUnfinishedAvatarPut(app.baseUrl, {
          cookie: cookieHeader,
          contentLength: MAX_AVATAR_BYTES + 1,
        });
        expect(preBodyTooLarge.status).toBe(413);
        expect((JSON.parse(preBodyTooLarge.bodyText) as ApiErrorBody).error.code).toBe(
          "avatar_too_large",
        );

        // Non-positive Content-Length is rejected immediately without consuming rate-limit budget.
        const preBodyEmpty = await sendUnfinishedAvatarPut(app.baseUrl, {
          cookie: cookieHeader,
          contentLength: 0,
        });
        expect(preBodyEmpty.status).toBe(400);
        expect((JSON.parse(preBodyEmpty.bodyText) as ApiErrorBody).error.code).toBe("empty_avatar");

        // Consume the single allowed Avatar upload in this window.
        await uploadAvatar(setup.client, {
          bytes: minimalPngBytes(),
          contentType: "image/png",
        });

        // Subsequent 4 MiB upload whose body is never sent is rejected with 429 before reading bytes.
        const preBodyRateLimited = await sendUnfinishedAvatarPut(app.baseUrl, {
          cookie: cookieHeader,
          contentLength: 4 * 1024 * 1024,
        });
        expect(preBodyRateLimited.status).toBe(429);
        expect((JSON.parse(preBodyRateLimited.bodyText) as ApiErrorBody).error.code).toBe(
          "rate_limited",
        );
        const retryAfter = Number(preBodyRateLimited.headers["retry-after"]);
        expect(Number.isInteger(retryAfter) && retryAfter >= 1).toBe(true);

        // Chunked upload without Content-Length is also rejected pre-body when rate-limited.
        const preBodyChunkedRateLimited = await sendUnfinishedAvatarPut(app.baseUrl, {
          cookie: cookieHeader,
          initialChunk: minimalPngBytes().slice(0, 4),
        });
        expect(preBodyChunkedRateLimited.status).toBe(429);
        expect((JSON.parse(preBodyChunkedRateLimited.bodyText) as ApiErrorBody).error.code).toBe(
          "rate_limited",
        );
      },
      {
        env: {
          AVATAR_UPLOAD_RATE_LIMIT_MAX: "1",
          AVATAR_UPLOAD_RATE_LIMIT_WINDOW_SECONDS: "60",
        },
      },
    );
  });

  it("enforces the tight per-Member concurrent pending-Avatar cap (429 too_many_pending_avatars) and recovers when in-flight uploads finish", async () => {
    await withApp(
      async (app) => {
        const setup = await completeFirstRunSetup(app, setupInput());
        expect(setup.response.status).toBe(201);
        const aliceCookie = setup.client.jar.headerValue()!;

        const bob = await joinViaInvite(app, setup.client, {
          email: "bob-pending@example.test",
          handle: "bob-pending",
          displayName: "Bob Pending",
          password: uniquePassword("bob-pending"),
        });

        const png = minimalPngBytes();
        const splitAt = 8;

        // Hold two concurrent chunked Avatar uploads open after pre-body admission.
        const inFlight1 = openInFlightChunkedAvatarPut(app.baseUrl, {
          cookie: aliceCookie,
          firstChunk: png.slice(0, splitAt),
        });
        const inFlight2 = openInFlightChunkedAvatarPut(app.baseUrl, {
          cookie: aliceCookie,
          firstChunk: png.slice(0, splitAt),
        });

        try {
          // Wait until both in-flight requests have recorded their pending_avatars reservations
          // and a 3rd request from Alice is rejected with structured 429 too_many_pending_avatars.
          const capped = await pollUntil(
            async () => {
              const res = await sendUnfinishedAvatarPut(app.baseUrl, {
                cookie: aliceCookie,
                contentLength: png.byteLength,
              });
              if (res.status === 429) {
                return res;
              }
              return undefined;
            },
            {
              timeoutMs: 5_000,
              intervalMs: 50,
              description: "3rd concurrent Avatar upload to hit 429 too_many_pending_avatars",
            },
          );
          expect((JSON.parse(capped.bodyText) as ApiErrorBody).error.code).toBe(
            "too_many_pending_avatars",
          );

          // Bob has an independent pending-Avatar cap and can still upload cleanly.
          await uploadAvatar(bob.client, { bytes: png, contentType: "image/png" });

          // Finish both in-flight uploads cleanly; reservations clear on commit.
          inFlight1.finish(png.slice(splitAt));
          inFlight2.finish(png.slice(splitAt));
          const [res1, res2] = await Promise.all([inFlight1.response, inFlight2.response]);
          expect(res1.status).toBe(200);
          expect(res2.status).toBe(200);
        } finally {
          inFlight1.abort();
          inFlight2.abort();
        }

        // After in-flight uploads settle, Alice can upload again cleanly.
        const afterSettle = await uploadAvatar(setup.client, {
          bytes: minimalWebpBytes(),
          contentType: "image/webp",
        });
        expect(afterSettle.imageUrl).toMatch(/^\/api\/avatars\/avt_/);
      },
      {
        env: {
          AVATAR_UPLOAD_RATE_LIMIT_MAX: "50",
          AVATAR_UPLOAD_RATE_LIMIT_WINDOW_SECONDS: "60",
        },
      },
    );
  });

  it("enforces the unified Workspace local-R2 storage quota across Attachments and Avatars and reconciles conservative chunked reservations", async () => {
    const png = minimalPngBytes();
    const quotaBytes = png.byteLength + 300;

    // 1. Combined Attachment + Avatar Workspace quota enforcement & recovery.
    await withApp(
      async (app) => {
        const setup = await completeFirstRunSetup(app, setupInput());
        expect(setup.response.status).toBe(201);
        const bob = await joinViaInvite(app, setup.client, {
          email: "bob-quota@example.test",
          handle: "bob-quota",
          displayName: "Bob Quota",
          password: uniquePassword("bob-quota"),
        });
        const bobCookie = bob.client.jar.headerValue()!;

        // Alice uploads an active Avatar (png.byteLength bytes).
        await uploadAvatar(setup.client, { bytes: png, contentType: "image/png" });

        // Alice uploads a 250-byte pending Attachment -> remaining capacity is 50 bytes.
        await uploadPendingAttachment(setup.client, {
          filename: "shared.bin",
          contentType: "application/octet-stream",
          bytes: attachmentBytes(250, 1),
        });

        // Bob's Avatar upload exceeding remaining 50 bytes is rejected pre-body with 507.
        const avatarOverQuota = await sendUnfinishedAvatarPut(app.baseUrl, {
          cookie: bobCookie,
          contentLength: png.byteLength,
        });
        expect(avatarOverQuota.status).toBe(507);
        expect((JSON.parse(avatarOverQuota.bodyText) as ApiErrorBody).error.code).toBe(
          "workspace_storage_quota_exceeded",
        );

        // Chunked Avatar upload (conservatively reserving MAX_AVATAR_BYTES) is also rejected pre-body with 507.
        const chunkedOverQuota = await sendUnfinishedAvatarPut(app.baseUrl, {
          cookie: bobCookie,
          initialChunk: png.slice(0, 4),
        });
        expect(chunkedOverQuota.status).toBe(507);
        expect((JSON.parse(chunkedOverQuota.bodyText) as ApiErrorBody).error.code).toBe(
          "workspace_storage_quota_exceeded",
        );

        // Attachment upload exceeding remaining 50 bytes is also rejected with 507 because active Avatar bytes count.
        const attachmentOverQuota = await uploadAttachment(bob.client, {
          filename: "too-big.bin",
          contentType: "application/octet-stream",
          bytes: attachmentBytes(60, 2),
        });
        expect(attachmentOverQuota.status).toBe(507);
        expect(attachmentOverQuota.json<ApiErrorBody>().error.code).toBe(
          "attachment_quota_exceeded",
        );

        // Removing Alice's Avatar queues its bytes; they count until the delete grace ends, so
        // Bob's Avatar is refused at first and succeeds once the sweep removed the old object.
        await removeAvatar(setup.client);
        const duringGrace = await putAvatar(bob.client, { bytes: png, contentType: "image/png" });
        expect(duringGrace.status).toBe(507);
        expect(duringGrace.json<ApiErrorBody>().error.code).toBe("workspace_storage_quota_exceeded");
        const bobUploaded = await pollUntil(
          async () => {
            const response = await putAvatar(bob.client, { bytes: png, contentType: "image/png" });
            return response.status === 200 ? response : undefined;
          },
          { timeoutMs: 12_000, intervalMs: 250, description: "the removed Avatar's bytes to leave the quota after the grace" },
        );
        expect(assertAuthSessionResponse(bobUploaded, bobUploaded.json()).user.avatar.imageUrl).toMatch(/^\/api\/avatars\/avt_/);
      },
      {
        env: {
          ATTACHMENT_WORKSPACE_MAX_BYTES: String(quotaBytes),
          ATTACHMENT_R2_DELETE_GRACE_SECONDS: "3",
          ATTACHMENT_CLEANUP_SWEEP_SECONDS: "1",
        },
      },
    );

    // 2. Chunked Avatar upload conservatively reserves MAX_AVATAR_BYTES and reconciles exact byteSize on commit.
    await withApp(
      async (app) => {
        const setup = await completeFirstRunSetup(app, setupInput());
        expect(setup.response.status).toBe(201);
        const cookieHeader = setup.client.jar.headerValue()!;

        const chunkedUpload = await sendChunkedAvatarPut(app.baseUrl, {
          cookie: cookieHeader,
          chunks: [png.slice(0, 8), png.slice(8)],
          closeBody: true,
        });
        expect(chunkedUpload.status).toBe(200);

        // After commit, Workspace usage reconciled from 5 MiB down to png.byteLength,
        // so a 4 MiB Attachment fits cleanly inside the (5 MiB + 200 B) quota.
        const attachmentAfterReconcile = await uploadPendingAttachment(setup.client, {
          filename: "fits-after-reconcile.bin",
          contentType: "application/octet-stream",
          bytes: attachmentBytes(4 * 1024 * 1024, 3),
        });
        expect(attachmentAfterReconcile.attachment.byteSize).toBe(4 * 1024 * 1024);
      },
      {
        env: {
          ATTACHMENT_WORKSPACE_MAX_BYTES: String(MAX_AVATAR_BYTES + 200),
        },
      },
    );
  });

  it("drains >100 queued rows across both attachment_cleanup and avatar_cleanup in bounded batches via the workerd DO alarm", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "confab-bounded-cleanup-"));
    const env = {
      ATTACHMENT_CLEANUP_SWEEP_SECONDS: "1",
    };
    const tailAvatarCanary = "BOUNDED_BATCH_TAIL_AVATAR_CANARY_110";
    const tailAttachmentCanary = "BOUNDED_BATCH_TAIL_ATTACHMENT_CANARY_110";

    try {
      let avatarObjectKey = "";
      let attachmentObjectKey = "";

      const first = await startApp({ dataDir, env });
      try {
        const setup = await completeFirstRunSetup(first, setupInput());
        expect(setup.response.status).toBe(201);

        // Write one real Avatar and one real Attachment into local R2 so we can queue
        // them as the 110th (newest) rows after 109 older synthetic keys, proving the
        // second alarm sweep runs after hitting the 100-row batch limit.
        await uploadAvatar(setup.client, {
          bytes: pngWithCanary(tailAvatarCanary),
          contentType: "image/png",
        });
        await uploadPendingAttachment(setup.client, {
          filename: "tail.bin",
          contentType: "application/octet-stream",
          bytes: new TextEncoder().encode(tailAttachmentCanary),
        });
      } finally {
        await first.stop();
      }

      expect(findDataDirBytes(dataDir, tailAvatarCanary)).toBe(true);
      expect(findDataDirBytes(dataDir, tailAttachmentCanary)).toBe(true);

      const sqlitePath = await findWorkspaceSqlitePath(dataDir);
      {
        const db = new DatabaseSync(sqlitePath);
        try {
          const userRow = db
            .prepare("SELECT id, avatar_id, avatar_object_key FROM users WHERE avatar_id IS NOT NULL")
            .get() as { id: string; avatar_id: string; avatar_object_key: string };
          const attRow = db
            .prepare("SELECT id, object_key FROM attachments LIMIT 1")
            .get() as { id: string; object_key: string };
          avatarObjectKey = userRow.avatar_object_key;
          attachmentObjectKey = attRow.object_key;

          // Clear metadata rows and stage 109 older synthetic cleanup keys plus the real tail key (total 110 each).
          db.prepare(
            `UPDATE users
                SET avatar_id = NULL,
                    avatar_object_key = NULL,
                    avatar_content_type = NULL,
                    avatar_byte_size = NULL,
                    avatar_updated_at = NULL
              WHERE id = ?`,
          ).run(userRow.id);
          db.prepare("DELETE FROM attachments WHERE id = ?").run(attRow.id);

          const baseMs = Date.UTC(2026, 0, 1, 0, 0, 0);
          const insertAtt = db.prepare(
            `INSERT INTO attachment_cleanup (object_key, attachment_id, reason, queued_at)
             VALUES (?, ?, 'expired', ?)`,
          );
          const insertAvt = db.prepare(
            `INSERT INTO avatar_cleanup (object_key, avatar_id, reason, queued_at)
             VALUES (?, ?, 'abandoned', ?)`,
          );
          for (let index = 0; index < 109; index += 1) {
            const padded = String(index).padStart(3, "0");
            const queuedAt = new Date(baseMs + index * 1_000).toISOString();
            insertAtt.run(`obj_batch_${padded}`, `att_batch_${padded}`, queuedAt);
            insertAvt.run(`avtobj_batch_${padded}`, `avt_batch_${padded}`, queuedAt);
          }
          const tailQueuedAt = new Date(baseMs + 200_000).toISOString();
          insertAtt.run(attachmentObjectKey, attRow.id, tailQueuedAt);
          insertAvt.run(avatarObjectKey, userRow.avatar_id, tailQueuedAt);
        } finally {
          db.close();
        }
      }

      // Restart workerd: startup ensures the maintenance alarm, sweep 1 drains 100 rows per queue
      // and keeps the alarm armed, and sweep 2 drains the remaining 10 rows including the real R2 tail objects.
      const second = await startApp({ dataDir, env });
      try {
        await pollUntil(
          async () => {
            const health = await second.client().get("/api/health");
            expect(health.status).toBe(200);
            const db = new DatabaseSync(sqlitePath, { readOnly: true });
            try {
              const attCount = Number(
                (db.prepare("SELECT COUNT(*) AS count FROM attachment_cleanup").get() as { count: number })
                  .count,
              );
              const avtCount = Number(
                (db.prepare("SELECT COUNT(*) AS count FROM avatar_cleanup").get() as { count: number })
                  .count,
              );
              return attCount === 0 && avtCount === 0 ? true : undefined;
            } finally {
              db.close();
            }
          },
          {
            timeoutMs: 12_000,
            intervalMs: 250,
            description: "both attachment_cleanup and avatar_cleanup 110-row queues to drain completely",
          },
        );
      } finally {
        await second.stop();
      }

      expect(findDataDirBytes(dataDir, tailAttachmentCanary)).toBe(false);
      expect(findDataDirBytes(dataDir, tailAvatarCanary)).toBe(false);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 25_000);
});
