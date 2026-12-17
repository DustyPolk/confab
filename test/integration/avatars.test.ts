import { describe, expect, it } from "vitest";

import { MAX_AVATAR_BYTES } from "../../src/shared/avatar";
import {
  HttpClient,
  completeFirstRunSetup,
  joinViaInvite,
  sendDirectMessage,
  sendMessage,
  sendReply,
  startApp,
  uniquePassword,
  type RunningApp,
  type SetupInput,
} from "../harness";
import type {
  AdminMemberListBody,
  ApiErrorBody,
  ChannelMemberListBody,
  ConversationListBody,
  MemberDirectoryBody,
  MentionListBody,
  MessageListBody,
  SessionBody,
} from "./api-types";

async function withApp<T>(fn: (app: RunningApp) => Promise<T>): Promise<T> {
  const app = await startApp();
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

/** Valid 1x1 PNG (magic bytes + IHDR + IDAT + IEND). */
const VALID_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
  0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00,
  0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49,
  0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

/** Minimal JPEG magic-byte header + EOI. */
const VALID_JPEG = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9,
]);

/** Minimal WebP magic-byte header ("RIFF" + size + "WEBP" + "VP8 "). */
const VALID_WEBP = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x0c, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
  0x56, 0x50, 0x38, 0x20, 0x00, 0x00, 0x00, 0x00,
]);

describe("User Avatars API", () => {
  it("uploads PNG, replaces with WebP/JPEG, serves authenticated immutable responses, and removes back to initials", async () => {
    await withApp(async (app) => {
      const setup = await completeFirstRunSetup(app, setupInput());
      expect(setup.response.status).toBe(201);
      const initial = setup.response.json<SessionBody>();
      expect(initial.user.avatar.imageUrl).toBeNull();

      // Upload PNG (even with generic octet-stream header — server trusts magic bytes).
      const uploadPng = await setup.client.put("/api/auth/me/avatar", {
        body: VALID_PNG,
        headers: { "content-type": "application/octet-stream" },
      });
      expect(uploadPng.status).toBe(200);
      const afterPng = uploadPng.json<SessionBody>();
      const pngUrl = afterPng.user.avatar.imageUrl;
      expect(pngUrl).toMatch(/^\/api\/avatars\/avt_/);

      // Authenticated Member downloads exact bytes with immutable + sandbox headers.
      const downloadPng = await setup.client.get(pngUrl!);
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
      expect(downloadPng.body).toEqual(VALID_PNG);

      // Unauthenticated requests never access Avatars.
      const anon = new HttpClient(app.baseUrl);
      const anonDownload = await anon.get(pngUrl!);
      expect(anonDownload.status).toBe(401);

      // Replace with WebP: generates a new immutable URL and invalidates the old one.
      const uploadWebp = await setup.client.put("/api/auth/me/avatar", {
        body: VALID_WEBP,
        headers: { "content-type": "image/webp" },
      });
      expect(uploadWebp.status).toBe(200);
      const webpUrl = uploadWebp.json<SessionBody>().user.avatar.imageUrl!;
      expect(webpUrl).not.toBe(pngUrl);
      expect((await setup.client.get(pngUrl!)).status).toBe(404);
      const downloadWebp = await setup.client.get(webpUrl);
      expect(downloadWebp.status).toBe(200);
      expect(downloadWebp.headers.get("content-type")).toBe("image/webp");
      expect(downloadWebp.body).toEqual(VALID_WEBP);

      // Replace with JPEG.
      const uploadJpeg = await setup.client.put("/api/auth/me/avatar", {
        body: VALID_JPEG,
        headers: { "content-type": "image/jpeg" },
      });
      expect(uploadJpeg.status).toBe(200);
      const jpegUrl = uploadJpeg.json<SessionBody>().user.avatar.imageUrl!;
      const downloadJpeg = await setup.client.get(jpegUrl);
      expect(downloadJpeg.status).toBe(200);
      expect(downloadJpeg.headers.get("content-type")).toBe("image/jpeg");
      expect(downloadJpeg.body).toEqual(VALID_JPEG);

      // Remove Avatar: reverts imageUrl to null and invalidates previous URL.
      const removed = await setup.client.delete("/api/auth/me/avatar");
      expect(removed.status).toBe(200);
      expect(removed.json<SessionBody>().user.avatar.imageUrl).toBeNull();
      expect((await setup.client.get(jpegUrl)).status).toBe(404);
    });
  });

  it("rejects spoofed Content-Type payloads (SVG/HTML/GIF), empty bodies, and oversized files", async () => {
    await withApp(async (app) => {
      const setup = await completeFirstRunSetup(app, setupInput());
      expect(setup.response.status).toBe(201);

      const encoder = new TextEncoder();
      const spoofedSvg = await setup.client.put("/api/auth/me/avatar", {
        body: encoder.encode(
          '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
        ),
        headers: { "content-type": "image/png" },
      });
      expect(spoofedSvg.status).toBe(422);
      expect(spoofedSvg.json<ApiErrorBody>().error.code).toBe("invalid_avatar_image");

      const spoofedGif = await setup.client.put("/api/auth/me/avatar", {
        body: encoder.encode("GIF89a\x01\x00\x01\x00\x00\x00\x00;"),
        headers: { "content-type": "image/webp" },
      });
      expect(spoofedGif.status).toBe(422);
      expect(spoofedGif.json<ApiErrorBody>().error.code).toBe("invalid_avatar_image");

      const empty = await setup.client.put("/api/auth/me/avatar", {
        body: new Uint8Array(),
        headers: { "content-type": "image/png" },
      });
      expect(empty.status).toBe(400);
      expect(empty.json<ApiErrorBody>().error.code).toBe("empty_avatar");

      const oversized = new Uint8Array(MAX_AVATAR_BYTES + 1);
      oversized.set(VALID_PNG, 0);
      const tooLarge = await setup.client.put("/api/auth/me/avatar", {
        body: oversized,
        headers: { "content-type": "image/png" },
      });
      expect(tooLarge.status).toBe(413);
      expect(tooLarge.json<ApiErrorBody>().error.code).toBe("avatar_too_large");

      // User still has no Avatar set after rejected attempts.
      const me = (await setup.client.get("/api/auth/me")).json<SessionBody>();
      expect(me.user.avatar.imageUrl).toBeNull();
    });
  });

  it("propagates uploaded Avatars across all Member/Message/DM/Mention surfaces and preserves deactivated Users' Avatars", async () => {
    await withApp(async (app) => {
      const setup = await completeFirstRunSetup(app, setupInput());
      expect(setup.response.status).toBe(201);
      const admin = setup.response.json<SessionBody>();
      const generalId = admin.generalChannel.id;

      const bob = await joinViaInvite(app, setup.client, {
        email: "bob@example.test",
        handle: "bob",
        displayName: "Bob Builder",
        password: uniquePassword("bob-avatar"),
      });
      const bobSession = bob.response.json<SessionBody>();

      // Bob uploads a PNG Avatar.
      const bobUpload = await bob.client.put("/api/auth/me/avatar", {
        body: VALID_PNG,
        headers: { "content-type": "image/png" },
      });
      expect(bobUpload.status).toBe(200);
      const bobAvatarUrl = bobUpload.json<SessionBody>().user.avatar.imageUrl!;
      expect(bobAvatarUrl).toMatch(/^\/api\/avatars\/avt_/);

      // Admin can fetch Bob's Avatar image.
      expect((await setup.client.get(bobAvatarUrl)).status).toBe(200);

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

      const react = await bob.client.post(
        `/api/messages/${encodeURIComponent(root.message.id)}/reactions`,
        { json: { emoji: "👍" } },
      );
      expect(react.status).toBe(200);

      const adminMentionMsg = await sendMessage(setup.client, generalId, {
        body: "Looping in @bob",
      });
      expect(adminMentionMsg.response.status).toBe(201);
      expect(adminMentionMsg.message.mentions[0]?.avatar.imageUrl).toBe(bobAvatarUrl);

      const dm = await sendDirectMessage(bob.client, admin.user.id, {
        body: "Direct hello",
      });
      expect(dm.response.status).toBe(201);

      // Verify every read surface carries Bob's avatar.imageUrl.
      const messages = (
        await setup.client.get(`/api/conversations/${encodeURIComponent(generalId)}/messages`)
      ).json<MessageListBody>();
      const bobMsg = messages.messages.find((m) => m.id === root.message.id);
      expect(bobMsg?.author.avatar.imageUrl).toBe(bobAvatarUrl);
      expect(bobMsg?.thread?.lastReplyAuthor?.avatar.imageUrl).toBe(bobAvatarUrl);
      expect(bobMsg?.reactions[0]?.reactors[0]?.avatar.imageUrl).toBe(bobAvatarUrl);

      const conversations = (
        await setup.client.get("/api/conversations")
      ).json<ConversationListBody>();
      const bobDm = conversations.conversations.find((c) => c.kind === "dm");
      expect(bobDm?.dm?.counterpart.avatar.imageUrl).toBe(bobAvatarUrl);

      const directory = (await setup.client.get("/api/members")).json<MemberDirectoryBody>();
      expect(directory.members.find((m) => m.id === bobSession.user.id)?.avatar.imageUrl).toBe(
        bobAvatarUrl,
      );

      const channelMembers = (
        await setup.client.get(`/api/channels/${encodeURIComponent(generalId)}/members`)
      ).json<ChannelMemberListBody>();
      expect(
        channelMembers.members.find((m) => m.id === bobSession.user.id)?.avatar.imageUrl,
      ).toBe(bobAvatarUrl);

      const adminMembers = (
        await setup.client.get("/api/admin/members")
      ).json<AdminMemberListBody>();
      expect(
        adminMembers.members.find((m) => m.id === bobSession.user.id)?.avatar.imageUrl,
      ).toBe(bobAvatarUrl);

      const adminMentions = (await setup.client.get("/api/mentions")).json<MentionListBody>();
      expect(adminMentions.mentions[0]?.message.author.avatar.imageUrl).toBe(bobAvatarUrl);

      // Deactivating Bob revokes Bob's own access to Avatars, while Admin still sees Bob's Avatar on past Messages.
      const deactivate = await setup.client.patch(
        `/api/admin/members/${encodeURIComponent(bobSession.user.id)}`,
        { json: { status: "deactivated" } },
      );
      expect(deactivate.status).toBe(200);
      expect((await bob.client.get(bobAvatarUrl)).status).toBe(401);
      expect((await setup.client.get(bobAvatarUrl)).status).toBe(200);
    });
  });
});
