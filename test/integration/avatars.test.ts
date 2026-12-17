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
} from "../harness";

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
});
