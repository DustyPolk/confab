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
  assertConversationSummary,
  assertMemberDirectoryEntry,
  assertMemberSummary,
  assertMentionItem,
  assertMessageSummary,
  completeFirstRunSetup,
  downloadAvatar,
  joinViaInvite,
  minimalJpegBytes,
  minimalPngBytes,
  minimalWebpBytes,
  putAvatar,
  removeAvatar,
  sendDirectMessage,
  sendMessage,
  sendReply,
  startApp,
  uniquePassword,
  uploadAvatar,
  type RunningApp,
  type SetupInput,
  type StartAppOptions,
} from "../harness";
import { findDataDirBytes } from "./data-dir";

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
  const doDir = path.join(dataDir, "team-chat-Workspace");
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

      const oversized = new Uint8Array(MAX_AVATAR_BYTES + 1);
      oversized.set(minimalPngBytes(), 0);
      const tooLarge = await putAvatar(setup.client, {
        bytes: oversized,
        contentType: "image/png",
      });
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
      expect(bobDm?.dm?.counterpart.avatar.imageUrl).toBe(bobAvatarUrl);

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

  it("enforces per-Member Avatar upload rate limiting (429 + Retry-After), preserves existing Avatar, and awaits superseded cleanup", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "team-chat-avatar-rate-"));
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

          // Upload #1 (will be superseded and awaited-deleted on Upload #2).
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
        },
        {
          dataDir,
          env: {
            AVATAR_UPLOAD_RATE_LIMIT_MAX: "2",
            AVATAR_UPLOAD_RATE_LIMIT_WINDOW_SECONDS: "60",
          },
        },
      );

      // Replaced Avatar was awaited-deleted before PUT returned; rate-limited bytes never hit R2.
      expect(findDataDirBytes(dataDir, replacedCanary)).toBe(false);
      expect(findDataDirBytes(dataDir, rejectedCanary)).toBe(false);
      expect(findDataDirBytes(dataDir, activeCanary)).toBe(true);
      expect(findDataDirBytes(dataDir, bobCanary)).toBe(true);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("awaits R2 deletion when removing an Avatar and aborts oversized chunked or truncated uploads without leaking bytes", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "team-chat-avatar-cleanup-"));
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

          // Upload an Avatar and immediately delete it: awaited maintenance must remove R2 bytes.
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
        },
        { dataDir },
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
    const dataDir = await mkdtemp(path.join(tmpdir(), "team-chat-avatar-pending-"));
    const env = {
      AVATAR_PENDING_TTL_SECONDS: "1",
      ATTACHMENT_CLEANUP_SWEEP_SECONDS: "1",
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
        sessionToken = setup.client.jar.get("team_chat_session") ?? "";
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
          defaultHeaders: { cookie: `team_chat_session=${sessionToken}` },
        });
        expect((await downloadAvatar(client, `/api/avatars/${orphanAvatarId}`)).status).toBe(404);

        const activeUpload = await uploadAvatar(client, {
          bytes: activePng,
          contentType: "image/png",
        });

        await new Promise((resolve) => setTimeout(resolve, 2_500));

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
});
