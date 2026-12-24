import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  addReaction,
  completeFirstRunSetup,
  createChannel,
  fetchThread,
  joinViaInvite,
  pollUntil,
  postDirectMessage,
  postMessage,
  sendDirectMessage,
  sendMessage,
  sendReply,
  startApp,
  uniqueClientMessageId,
  uploadPendingAttachment,
  type HttpClient,
  type RunningApp,
  type StartAppOptions,
} from "../harness";
import type {
  ApiErrorBody,
  AuthSessionResponse,
  ConversationListResponse,
  Message,
  MessageListResponse,
  SendMessageResponse,
} from "../../src/shared/api";

const ADMIN_INPUT = {
  workspaceName: "Messages Workspace",
  email: "admin-messages@example.test",
  handle: "admin-messages",
  displayName: "Admin Messages",
  password: "correct-horse-battery",
} as const;

const MESSAGE_KEYS = [
  "attachments",
  "author",
  "body",
  "channelMention",
  "clientMessageId",
  "conversationId",
  "createdAt",
  "deletedAt",
  "editedAt",
  "id",
  "linkPreview",
  "linkPreviewVersion",
  "mentions",
  "reactions",
  "reactionsVersion",
  "rootMessageId",
  "sequence",
  "thread",
  "threadParticipant",
  "unreadReplyCount",
];

const AUTHOR_KEYS = ["avatar", "displayName", "handle", "id"];
const AVATAR_KEYS = ["color", "imageUrl", "initials"];
const EMPTY_THREAD = {
  replyCount: 0,
  lastReplyAt: null,
  lastReplyAuthor: null,
  version: 0,
} as const;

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

interface AdminSession {
  client: HttpClient;
  session: AuthSessionResponse;
}

async function setupAdmin(
  app: RunningApp,
  input: Partial<typeof ADMIN_INPUT> = {},
): Promise<AdminSession> {
  const setup = await completeFirstRunSetup(app, { ...ADMIN_INPUT, ...input });
  expect(setup.response.status).toBe(201);
  return { client: setup.client, session: setup.response.json<AuthSessionResponse>() };
}

function messagePath(conversationId: string): string {
  return `/api/conversations/${encodeURIComponent(conversationId)}/messages`;
}

async function listMessages(
  client: HttpClient,
  conversationId: string,
  query = "",
): Promise<{ status: number; body: MessageListResponse; bodyText: string }> {
  const response = await client.get(`${messagePath(conversationId)}${query}`);
  return {
    status: response.status,
    body: response.json<MessageListResponse>(),
    bodyText: response.bodyText,
  };
}

function expectEmailFree(bodyText: string, emails: readonly string[]): void {
  expect(bodyText).not.toContain("@example.test");
  for (const email of emails) {
    expect(bodyText).not.toContain(email);
  }
}

/**
 * Recomputes the viewer-specific root participation flag for a different
 * viewer, leaving every other field untouched. Root Messages are viewer-aware
 * (`threadParticipant` is true only for the viewer's own roots), so cross-viewer
 * list comparisons normalize that field.
 */
function messagesAsViewedBy<T extends { author: { id: string }; threadParticipant: boolean }>(
  messages: readonly T[],
  viewerUserId: string,
): T[] {
  return messages.map((message) => ({
    ...message,
    threadParticipant: message.author.id === viewerUserId,
  }));
}

function expectMessageAuthor(
  message: Message,
  user: AuthSessionResponse["user"],
): void {
  expect(Object.keys(message.author).sort()).toEqual(AUTHOR_KEYS);
  expect(Object.keys(message.author.avatar).sort()).toEqual(AVATAR_KEYS);
  expect(message.author).toEqual({
    id: user.id,
    handle: user.handle,
    displayName: user.displayName,
    avatar: user.avatar,
  });
}

function assertCanonicalMessageShape(message: Message): void {
  expect(Object.keys(message).sort()).toEqual(MESSAGE_KEYS);
  expect(message.id).toMatch(/^msg_[A-Za-z0-9_-]{16}$/);
  expect(Number.isInteger(message.sequence)).toBe(true);
  expect(message.sequence).toBeGreaterThanOrEqual(1);
  expect(Number.isNaN(Date.parse(message.createdAt))).toBe(false);
  expect(message.rootMessageId).toBeNull();
  expect(message.thread).toEqual(EMPTY_THREAD);
  // The sender is the root author, so the viewer-specific Thread fields reflect participation.
  expect(message.threadParticipant).toBe(true);
  expect(message.unreadReplyCount).toBe(0);
  expect(message.editedAt).toBeNull();
  expect(message.deletedAt).toBeNull();
}

describe("Sending and reading root Messages in a Channel", () => {
  it("lets a Channel member send and read a canonical, email-free root Message; non-member Admins must join first", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await joinViaInvite(app, admin.client, {
        email: "alice-messages@example.test",
        handle: "alice-messages",
        displayName: "Alice Messages",
      });
      const aliceSession = alice.response.json<AuthSessionResponse>();

      const room = await createChannel(alice.client, { slug: "messaging-room", visibility: "public" });

      const clientMessageId = uniqueClientMessageId();
      const body = "Hello team! 👋\nSecond line";
      const sent = await sendMessage(alice.client, room.channel.id, { body, clientMessageId });
      expect(sent.response.status).toBe(201);
      expect(sent.response.headers.get("content-type")).toContain("application/json");
      expect(sent.response.headers.get("cache-control")).toBe("no-store");
      const sentBody = sent.response.json<SendMessageResponse>();
      expect(Object.keys(sentBody)).toEqual(["message"]);
      const message = sentBody.message;
      assertCanonicalMessageShape(message);
      expect(message).toEqual({
        id: message.id,
        conversationId: room.channel.id,
        sequence: 1,
        author: {
          id: aliceSession.user.id,
          handle: aliceSession.user.handle,
          displayName: aliceSession.user.displayName,
          avatar: aliceSession.user.avatar,
        },
        body,
        attachments: [],
        mentions: [],
        channelMention: null,
        clientMessageId,
        rootMessageId: null,
        thread: EMPTY_THREAD,
        reactions: [],
        reactionsVersion: 0,
        linkPreview: null,
        linkPreviewVersion: 0,
        threadParticipant: true,
        unreadReplyCount: 0,
        createdAt: message.createdAt,
        editedAt: null,
        deletedAt: null,
      } satisfies Message);
      expectMessageAuthor(message, aliceSession.user);
      expectEmailFree(sent.response.bodyText, [ADMIN_INPUT.email, alice.email]);

      // The sender reads the canonical Message back with the same shape and order.
      const aliceRead = await listMessages(alice.client, room.channel.id);
      expect(aliceRead.status).toBe(200);
      expect(Object.keys(aliceRead.body).sort()).toEqual([
        "hasNewer",
        "hasOlder",
        "latestSequence",
        "messages",
        "nextAfterCursor",
        "nextBeforeCursor",
        "nextCursor",
      ]);
      expect(aliceRead.body.messages).toEqual([message]);
      expect(aliceRead.body.nextCursor).toBeNull();
      expect(aliceRead.body.hasOlder).toBe(false);
      expect(aliceRead.body.hasNewer).toBe(false);
      expect(aliceRead.body.nextBeforeCursor).toBeNull();
      expect(aliceRead.body.nextAfterCursor).toBeNull();
      expect(aliceRead.body.latestSequence).toBe(1);
      expectEmailFree(aliceRead.bodyText, [ADMIN_INPUT.email, alice.email]);

      // The Admin has no implicit read or write authority in a public Channel.
      const adminReadBefore = await admin.client.get(messagePath(room.channel.id));
      expect(adminReadBefore.status).toBe(403);
      expect(adminReadBefore.json<ApiErrorBody>().error.code).toBe("channel_member_required");
      expect(adminReadBefore.bodyText).not.toContain(body);
      const adminSendBefore = await postMessage(admin.client, room.channel.id, { body: "Admin early" });
      expect(adminSendBefore.status).toBe(403);
      expect(adminSendBefore.json<ApiErrorBody>().error.code).toBe("channel_member_required");
      expect(adminSendBefore.bodyText).not.toContain("Admin early");
      expect((await listMessages(alice.client, room.channel.id)).body.messages).toHaveLength(1);

      // Joining like any Member gives the Admin access; posting assigns the next sequence.
      expect((await admin.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);
      const adminReadAfter = await admin.client.get(messagePath(room.channel.id));
      expect(adminReadAfter.status).toBe(200);
      // The Admin is not the root author, so Alice's root is not their Thread participation.
      expect(adminReadAfter.json<MessageListResponse>().messages).toEqual(
        messagesAsViewedBy([message], admin.session.user.id),
      );
      const adminSend = await sendMessage(admin.client, room.channel.id, { body: "Admin joined" });
      expect(adminSend.message.sequence).toBe(2);
      expectMessageAuthor(adminSend.message, admin.session.user);
      const both = await listMessages(alice.client, room.channel.id);
      expect(both.body.messages.map((entry) => entry.sequence)).toEqual([2, 1]);
      expect(both.body.messages.map((entry) => entry.body)).toEqual(["Admin joined", body]);
    });
  });

  it("rejects unauthenticated, non-member, private, unknown, and deactivated callers without revealing private Channels", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await joinViaInvite(app, admin.client, {
        email: "alice-authz@example.test",
        handle: "alice-authz",
        displayName: "Alice Authz",
      });
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-authz@example.test",
        handle: "bob-authz",
        displayName: "Bob Authz",
      });
      const bobSession = bob.response.json<AuthSessionResponse>();
      const publicRoom = await createChannel(alice.client, { slug: "open-messages", visibility: "public" });
      const privateRoom = await createChannel(alice.client, { slug: "private-messages", visibility: "private" });
      await sendMessage(alice.client, publicRoom.channel.id, { body: "PUBLIC_MESSAGE_TEXT" });
      await sendMessage(alice.client, privateRoom.channel.id, { body: "PRIVATE_MESSAGE_TEXT" });

      const unknownId = "cnv_unknown_messages";
      const anonymous = app.client();

      // Unauthenticated requests: GET and authenticated-only POST are rejected before any data is read.
      for (const conversationId of [publicRoom.channel.id, privateRoom.channel.id, unknownId]) {
        const get = await anonymous.get(messagePath(conversationId));
        expect(get.status, `anonymous GET ${conversationId}`).toBe(401);
        expect(get.json<ApiErrorBody>().error.code).toBe("unauthenticated");
        expect(get.bodyText).not.toMatch(/PUBLIC_MESSAGE_TEXT|PRIVATE_MESSAGE_TEXT/);
      }
      const anonymousNoOrigin = await anonymous.post(messagePath(publicRoom.channel.id), {
        json: { body: "SHOULD_NOT_EXIST", clientMessageId: uniqueClientMessageId() },
        origin: null,
      });
      expect(anonymousNoOrigin.status).toBe(403);
      expect(anonymousNoOrigin.json<ApiErrorBody>().error.code).toBe("origin_not_allowed");
      expect(anonymousNoOrigin.headers.get("access-control-allow-origin")).toBeNull();
      const anonymousWithOrigin = await anonymous.post(messagePath(publicRoom.channel.id), {
        json: { body: "SHOULD_NOT_EXIST", clientMessageId: uniqueClientMessageId() },
      });
      expect(anonymousWithOrigin.status).toBe(401);
      expect(anonymousWithOrigin.json<ApiErrorBody>().error.code).toBe("unauthenticated");

      // A public Channel non-member gets the established 403 member-required behavior.
      const publicRead = await bob.client.get(messagePath(publicRoom.channel.id));
      expect(publicRead.status).toBe(403);
      expect(publicRead.json<ApiErrorBody>().error.code).toBe("channel_member_required");
      expect(publicRead.bodyText).not.toContain("PUBLIC_MESSAGE_TEXT");
      const publicSend = await postMessage(bob.client, publicRoom.channel.id, {
        body: "BOB_SHOULD_NOT_POST",
      });
      expect(publicSend.status).toBe(403);
      expect(publicSend.json<ApiErrorBody>().error.code).toBe("channel_member_required");
      expect(publicSend.bodyText).not.toContain("BOB_SHOULD_NOT_POST");

      // Unknown and private Channel responses are byte-identical for reads and writes.
      const unknownRead = await bob.client.get(messagePath(unknownId));
      expect(unknownRead.status).toBe(404);
      expect(unknownRead.json<ApiErrorBody>().error.code).toBe("channel_not_found");
      const unknownSend = await postMessage(bob.client, unknownId, { body: "UNKNOWN_SEND" });
      expect(unknownSend.status).toBe(404);
      expect(unknownSend.json<ApiErrorBody>().error.code).toBe("channel_not_found");
      for (const [client, label] of [
        [bob.client, "member"],
        [admin.client, "admin"],
      ] as const) {
        const privateRead = await client.get(messagePath(privateRoom.channel.id));
        expect(privateRead.status, `${label} private read`).toBe(404);
        expect(privateRead.bodyText, `${label} private read`).toBe(unknownRead.bodyText);
        expect(privateRead.bodyText).not.toContain("PRIVATE_MESSAGE_TEXT");
        const privateSend = await postMessage(client, privateRoom.channel.id, {
          body: "PRIVATE_SHOULD_NOT_POST",
        });
        expect(privateSend.status, `${label} private send`).toBe(404);
        expect(privateSend.bodyText, `${label} private send`).toBe(unknownSend.bodyText);
        expect(privateSend.bodyText).not.toContain("PRIVATE_MESSAGE_TEXT");
      }

      // Rejected requests created nothing and consumed no sequence; Alice's timeline is unchanged.
      const alicePublic = await listMessages(alice.client, publicRoom.channel.id);
      expect(alicePublic.body.messages.map((entry) => entry.body)).toEqual(["PUBLIC_MESSAGE_TEXT"]);
      const alicePrivate = await listMessages(alice.client, privateRoom.channel.id);
      expect(alicePrivate.body.messages.map((entry) => entry.body)).toEqual(["PRIVATE_MESSAGE_TEXT"]);

      // Once Bob joins the public Channel he can read and send; private access remains denied.
      expect((await bob.client.post(`/api/channels/${publicRoom.channel.id}/join`)).status).toBe(200);
      const bobRead = await bob.client.get(messagePath(publicRoom.channel.id));
      expect(bobRead.status).toBe(200);
      expect(bobRead.json<MessageListResponse>().messages.map((entry) => entry.body)).toEqual([
        "PUBLIC_MESSAGE_TEXT",
      ]);
      const bobSend = await sendMessage(bob.client, publicRoom.channel.id, { body: "Bob joined" });
      expect(bobSend.message.sequence).toBe(2);
      expect((await bob.client.get(messagePath(privateRoom.channel.id))).status).toBe(404);
      expect((await postMessage(bob.client, privateRoom.channel.id, { body: "still no" })).status).toBe(404);

      // Deactivated Members lose access immediately, even with a previously valid cookie.
      expect(
        (
          await admin.client.patch(`/api/admin/members/${bobSession.user.id}`, {
            json: { status: "deactivated" },
          })
        ).status,
      ).toBe(200);
      const deactivatedRead = await bob.client.get(messagePath(publicRoom.channel.id));
      expect(deactivatedRead.status).toBe(401);
      expect(deactivatedRead.json<ApiErrorBody>().error.code).toBe("unauthenticated");
      const deactivatedSend = await postMessage(bob.client, publicRoom.channel.id, {
        body: "DEACTIVATED_SEND",
      });
      expect(deactivatedSend.status).toBe(401);

      // Only GET and POST exist; malformed Conversation paths return plain not-found.
      for (const method of ["PUT", "PATCH", "DELETE"] as const) {
        const wrong = await alice.client.request(method, messagePath(publicRoom.channel.id), {
          json: {},
        });
        expect(wrong.status, method).toBe(405);
        expect(wrong.headers.get("allow"), method).toBe("GET, POST");
        expect(wrong.json<ApiErrorBody>().error.code, method).toBe("method_not_allowed");
      }
      for (const badPath of [
        `/api/conversations/${publicRoom.channel.id}/messages/extra`,
        "/api/conversations/%2F/messages",
        "/api/conversations/%E0%A4%A/messages",
        "/api/conversations//messages",
      ]) {
        const bad = await alice.client.get(badPath);
        expect(bad.status, badPath).toBe(404);
        expect(bad.json<ApiErrorBody>().error.code, badPath).toBe("not_found");
      }
    });
  });
});

describe("Message validation and bounds", () => {
  it("enforces body and client-key rules, the 10,000-character boundary, Origin, and JSON bounds", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await joinViaInvite(app, admin.client, {
        email: "alice-validation@example.test",
        handle: "alice-validation",
        displayName: "Alice Validation",
      });
      const room = await createChannel(alice.client, { slug: "validate-room", visibility: "public" });
      const channelId = room.channel.id;

      // Empty or whitespace-only text alone is rejected until Attachments exist.
      for (const body of ["", "   ", " \n\t ", "\u00a0\u00a0"]) {
        const rejected = await postMessage(alice.client, channelId, { body });
        expect(rejected.status, JSON.stringify(body)).toBe(422);
        expect(rejected.json<ApiErrorBody>().error.code).toBe("validation_failed");
        expect(Object.keys(rejected.json<ApiErrorBody>().error.fields ?? {})).toEqual(["body"]);
        expect(rejected.json<ApiErrorBody>().error.fields?.body).toMatch(/enter a message/i);
      }

      // Missing and malformed fields report per-field errors without echoing values.
      const missing = await alice.client.post(messagePath(channelId), {
        json: {},
      });
      expect(missing.status).toBe(422);
      expect(Object.keys(missing.json<ApiErrorBody>().error.fields ?? {}).sort()).toEqual([
        "body",
        "clientMessageId",
      ]);
      for (const clientMessageId of ["", "   ", "bad key", "bad/slash", "x".repeat(129)]) {
        const rejected = await alice.client.post(messagePath(channelId), {
          json: { body: "Hello", clientMessageId },
        });
        expect(rejected.status, JSON.stringify(clientMessageId)).toBe(422);
        expect(Object.keys(rejected.json<ApiErrorBody>().error.fields ?? {})).toEqual([
          "clientMessageId",
        ]);
        expect(rejected.bodyText).not.toContain("Hello");
      }
      const nonStringBody = await alice.client.post(messagePath(channelId), {
        json: { body: 42, clientMessageId: uniqueClientMessageId() },
      });
      expect(nonStringBody.status).toBe(422);
      expect(Object.keys(nonStringBody.json<ApiErrorBody>().error.fields ?? {})).toEqual(["body"]);

      // A root reference in the body is rejected explicitly rather than silently
      // creating a root; Attachment IDs are validated and claimed separately.
      const unsupported = await alice.client.post(messagePath(channelId), {
        json: {
          body: "Hello",
          clientMessageId: uniqueClientMessageId(),
          rootMessageId: "msg_parent",
          attachmentIds: ["att_1"],
        },
      });
      expect(unsupported.status).toBe(422);
      expect(Object.keys(unsupported.json<ApiErrorBody>().error.fields ?? {})).toEqual([
        "rootMessageId",
      ]);

      // Origin is required on sends, checked before authentication, and never adds CORS headers.
      for (const origin of [null, "http://evil.example", "null", `${app.baseUrl}:1`]) {
        const rejected = await alice.client.post(messagePath(channelId), {
          json: { body: "Origin blocked", clientMessageId: uniqueClientMessageId() },
          origin,
        });
        expect(rejected.status, String(origin)).toBe(403);
        expect(rejected.json<ApiErrorBody>().error.code, String(origin)).toBe("origin_not_allowed");
        expect(rejected.headers.get("access-control-allow-origin")).toBeNull();
        expect(rejected.bodyText).not.toContain("Origin blocked");
      }

      // The 10,000-code-point boundary: ASCII and astral emoji both count by code point.
      const asciiLimit = "a".repeat(10_000);
      const asciiSent = await sendMessage(alice.client, channelId, { body: asciiLimit });
      expect(asciiSent.message.sequence).toBe(1);
      expect(asciiSent.message.body).toBe(asciiLimit);
      const emojiLimit = "🙂".repeat(10_000);
      const emojiSent = await sendMessage(alice.client, channelId, { body: emojiLimit });
      expect(emojiSent.message.sequence).toBe(2);
      expect(emojiSent.message.body).toBe(emojiLimit);
      expect(Array.from(emojiSent.message.body)).toHaveLength(10_000);

      const overCanary = "CANARY_OVER_LIMIT_" + "b".repeat(10_000);
      const overAscii = await postMessage(alice.client, channelId, { body: overCanary });
      expect(overAscii.status).toBe(422);
      expect(overAscii.json<ApiErrorBody>().error.fields?.body).toMatch(/10,000/);
      expect(overAscii.bodyText).not.toContain("CANARY_OVER_LIMIT_");
      const overEmoji = await postMessage(alice.client, channelId, {
        body: "🙂".repeat(10_001),
      });
      expect(overEmoji.status).toBe(422);
      expect(overEmoji.json<ApiErrorBody>().error.fields?.body).toMatch(/10,000/);

      // Raw source text is preserved, including surrounding spaces and newlines.
      const padded = await sendMessage(alice.client, channelId, { body: "  padded\nline  " });
      expect(padded.message.sequence).toBe(3);
      expect(padded.message.body).toBe("  padded\nline  ");

      // Malformed JSON, non-object JSON, and oversized payloads get structured errors.
      const malformed = await alice.client.post(messagePath(channelId), {
        body: "{not json",
        headers: { "content-type": "application/json" },
      });
      expect(malformed.status).toBe(400);
      expect(malformed.json<ApiErrorBody>().error.code).toBe("invalid_json");
      const arrayBody = await alice.client.post(messagePath(channelId), {
        json: ["not", "an", "object"],
      });
      expect(arrayBody.status).toBe(400);
      expect(arrayBody.json<ApiErrorBody>().error.code).toBe("invalid_json");
      const oversized = await alice.client.post(messagePath(channelId), {
        body: JSON.stringify({
          body: "x".repeat(200_000),
          clientMessageId: uniqueClientMessageId(),
        }),
        headers: { "content-type": "application/json" },
      });
      expect(oversized.status).toBe(413);
      expect(oversized.json<ApiErrorBody>().error.code).toBe("payload_too_large");

      // Invalid pagination parameters are rejected; valid empty pages are 200.
      for (const query of ["?before=abc", "?before=0", "?limit=0", "?limit=abc", "?before=abc&limit=0"]) {
        const rejected = await alice.client.get(`${messagePath(channelId)}${query}`);
        expect(rejected.status, query).toBe(422);
        expect(rejected.json<ApiErrorBody>().error.code, query).toBe("validation_failed");
      }
      const beforeNewest = await listMessages(alice.client, channelId, "?before=1");
      expect(beforeNewest.status).toBe(200);
      expect(beforeNewest.body).toEqual({
        messages: [],
        nextCursor: null,
        hasOlder: false,
        hasNewer: false,
        nextBeforeCursor: null,
        nextAfterCursor: null,
        latestSequence: 3,
      });
      const ignoredQuery = await listMessages(alice.client, channelId, "?unknown=value");
      expect(ignoredQuery.status).toBe(200);
      expect(ignoredQuery.body.messages.map((entry) => entry.sequence)).toEqual([3, 2, 1]);
    });
  });
});

describe("Idempotent sends", () => {
  it("replays the original Message for a matching retry and rejects reusing a key for different content or Conversation", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await joinViaInvite(app, admin.client, {
        email: "alice-idempotent@example.test",
        handle: "alice-idempotent",
        displayName: "Alice Idempotent",
      });
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-idempotent@example.test",
        handle: "bob-idempotent",
        displayName: "Bob Idempotent",
      });
      const roomA = await createChannel(alice.client, { slug: "idempotent-a", visibility: "public" });
      const roomB = await createChannel(alice.client, { slug: "idempotent-b", visibility: "public" });
      expect((await bob.client.post(`/api/channels/${roomA.channel.id}/join`)).status).toBe(200);

      const key = uniqueClientMessageId();
      const body = "Hello idempotent";
      const first = await sendMessage(alice.client, roomA.channel.id, { body, clientMessageId: key });
      expect(first.message.sequence).toBe(1);

      // Retrying the exact same key and compatible payload returns the original Message without consuming a sequence.
      const retry = await postMessage(alice.client, roomA.channel.id, { body, clientMessageId: key });
      expect(retry.status).toBe(200);
      expect(retry.headers.get("cache-control")).toBe("no-store");
      expect(Object.keys(retry.json<SendMessageResponse>())).toEqual(["message"]);
      expect(retry.json<SendMessageResponse>().message).toEqual(first.message);
      expect((await listMessages(alice.client, roomA.channel.id)).body.messages).toHaveLength(1);

      const second = await sendMessage(alice.client, roomA.channel.id, { body: "Second message" });
      expect(second.message.sequence).toBe(2);
      const retryAfterLater = await postMessage(alice.client, roomA.channel.id, {
        body,
        clientMessageId: key,
      });
      expect(retryAfterLater.status).toBe(200);
      expect(retryAfterLater.json<SendMessageResponse>().message).toEqual(first.message);
      const afterRetry = await listMessages(alice.client, roomA.channel.id);
      expect(afterRetry.body.messages.map((entry) => entry.sequence)).toEqual([2, 1]);

      // Reusing the key for different content in the same Conversation is a conflict, not a replay.
      const conflictBody = await postMessage(alice.client, roomA.channel.id, {
        body: "Different content",
        clientMessageId: key,
      });
      expect(conflictBody.status).toBe(409);
      expect(conflictBody.json<ApiErrorBody>().error.code).toBe("client_message_id_conflict");
      expect(conflictBody.bodyText).not.toContain("Different content");
      expect(conflictBody.bodyText).not.toContain(body);
      const whitespaceConflict = await postMessage(alice.client, roomA.channel.id, {
        body: `${body} `,
        clientMessageId: key,
      });
      expect(whitespaceConflict.status).toBe(409);
      expect((await listMessages(alice.client, roomA.channel.id)).body.messages).toHaveLength(2);

      // Reusing the key for a different Conversation is also rejected, even with the same body.
      const wrongTargetSameBody = await postMessage(alice.client, roomB.channel.id, {
        body,
        clientMessageId: key,
      });
      expect(wrongTargetSameBody.status).toBe(409);
      expect(wrongTargetSameBody.json<ApiErrorBody>().error.code).toBe("client_message_id_conflict");
      const wrongTargetDifferentBody = await postMessage(alice.client, roomB.channel.id, {
        body: "Other room",
        clientMessageId: key,
      });
      expect(wrongTargetDifferentBody.status).toBe(409);
      expect(wrongTargetDifferentBody.bodyText).not.toContain("Other room");
      expect((await listMessages(alice.client, roomB.channel.id)).body.messages).toEqual([]);

      // No sequence was consumed in room B; the first fresh send there starts at 1.
      const roomBFirst = await sendMessage(alice.client, roomB.channel.id, {
        body: "Room B first",
        clientMessageId: uniqueClientMessageId(),
      });
      expect(roomBFirst.message.sequence).toBe(1);

      // Idempotency is per author: another Member can use the same client key independently.
      const bobFirst = await sendMessage(bob.client, roomA.channel.id, {
        body: "Bob same key",
        clientMessageId: key,
      });
      expect(bobFirst.message.sequence).toBe(3);
      expect(bobFirst.message.id).not.toBe(first.message.id);
      const bobRetry = await postMessage(bob.client, roomA.channel.id, {
        body: "Bob same key",
        clientMessageId: key,
      });
      expect(bobRetry.status).toBe(200);
      expect(bobRetry.json<SendMessageResponse>().message).toEqual(bobFirst.message);
      const roomATimeline = await listMessages(bob.client, roomA.channel.id);
      expect(roomATimeline.body.messages.map((entry) => entry.sequence)).toEqual([3, 2, 1]);
      expect(roomATimeline.body.messages.map((entry) => entry.body)).toEqual([
        "Bob same key",
        "Second message",
        body,
      ]);
    });
  });

  it("serializes concurrent sends, assigns monotonic sequences per Conversation, and resolves racing retries once", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await joinViaInvite(app, admin.client, {
        email: "alice-race@example.test",
        handle: "alice-race",
        displayName: "Alice Race",
      });
      const room = await createChannel(alice.client, { slug: "race-room", visibility: "public" });
      expect((await admin.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);

      // Ten concurrent sends from two Members all create distinct Messages in one sequence space.
      const aliceBodies = ["a1", "a2", "a3", "a4", "a5"];
      const adminBodies = ["b1", "b2", "b3", "b4", "b5"];
      const created = await Promise.all([
        ...aliceBodies.map((body) => sendMessage(alice.client, room.channel.id, { body })),
        ...adminBodies.map((body) => sendMessage(admin.client, room.channel.id, { body })),
      ]);
      expect(created).toHaveLength(10);
      const sequences = created.map((entry) => entry.message.sequence).sort((a, b) => a - b);
      expect(sequences).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      expect(new Set(created.map((entry) => entry.message.id)).size).toBe(10);
      expect(new Set(created.map((entry) => entry.message.body)).size).toBe(10);

      // Racing identical retries: one creation and the rest replays, all returning the same canonical Message.
      const sameKey = uniqueClientMessageId();
      const sameBody = "Race same key";
      const sameKeyResponses = await Promise.all(
        Array.from({ length: 4 }, () =>
          postMessage(alice.client, room.channel.id, { body: sameBody, clientMessageId: sameKey }),
        ),
      );
      expect(sameKeyResponses.map((response) => response.status).sort()).toEqual([200, 200, 200, 201]);
      const sameKeyMessages = sameKeyResponses.map(
        (response) => response.json<SendMessageResponse>().message,
      );
      for (const message of sameKeyMessages) {
        expect(message).toEqual(sameKeyMessages[0]);
      }
      expect(sameKeyMessages[0]?.sequence).toBe(11);

      // Racing conflicting payloads for one key: exactly one wins with 201; the other is 409.
      const conflictKey = uniqueClientMessageId();
      const conflictResponses = await Promise.all([
        postMessage(alice.client, room.channel.id, { body: "Conflict alpha", clientMessageId: conflictKey }),
        postMessage(alice.client, room.channel.id, { body: "Conflict beta", clientMessageId: conflictKey }),
      ]);
      expect(conflictResponses.map((response) => response.status).sort()).toEqual([201, 409]);
      const winner = conflictResponses.find((response) => response.status === 201)!;
      const loser = conflictResponses.find((response) => response.status === 409)!;
      expect(winner.json<SendMessageResponse>().message.sequence).toBe(12);
      expect(loser.json<ApiErrorBody>().error.code).toBe("client_message_id_conflict");

      const timeline = await listMessages(alice.client, room.channel.id);
      expect(timeline.body.messages.map((entry) => entry.sequence)).toEqual([
        12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1,
      ]);
      expect(timeline.body.nextCursor).toBeNull();
      expect(timeline.body.messages.filter((entry) => entry.body === sameBody)).toHaveLength(1);

      // Sequence counters are per Conversation: a second Channel starts at 1.
      const other = await createChannel(alice.client, { slug: "race-room-two", visibility: "public" });
      const otherFirst = await sendMessage(alice.client, other.channel.id, { body: "Other first" });
      expect(otherFirst.message.sequence).toBe(1);
    });
  });
});

describe("Message pagination", () => {
  it("pages older Messages by stable sequence cursor without gaps or duplicates", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const room = await createChannel(admin.client, { slug: "paged-room", visibility: "public" });
      for (let index = 1; index <= 5; index += 1) {
        const sent = await sendMessage(admin.client, room.channel.id, { body: `m${index}` });
        expect(sent.message.sequence).toBe(index);
      }

      const all = await listMessages(admin.client, room.channel.id);
      expect(all.body.messages.map((entry) => entry.sequence)).toEqual([5, 4, 3, 2, 1]);
      expect(all.body.nextCursor).toBeNull();

      // Newest-first cursor pagination with a small limit.
      const pageOne = await listMessages(admin.client, room.channel.id, "?limit=2");
      expect(pageOne.body.messages.map((entry) => entry.body)).toEqual(["m5", "m4"]);
      expect(pageOne.body.nextCursor).toBe("4");
      const pageTwo = await listMessages(
        admin.client,
        room.channel.id,
        `?limit=2&before=${pageOne.body.nextCursor}`,
      );
      expect(pageTwo.body.messages.map((entry) => entry.body)).toEqual(["m3", "m2"]);
      expect(pageTwo.body.nextCursor).toBe("2");
      const pageThree = await listMessages(
        admin.client,
        room.channel.id,
        `?limit=2&before=${pageTwo.body.nextCursor}`,
      );
      expect(pageThree.body.messages.map((entry) => entry.body)).toEqual(["m1"]);
      expect(pageThree.body.nextCursor).toBeNull();
      const pagedSequences = [
        ...pageOne.body.messages,
        ...pageTwo.body.messages,
        ...pageThree.body.messages,
      ].map((entry) => entry.sequence);
      expect(pagedSequences).toEqual([5, 4, 3, 2, 1]);
      expect(new Set(pagedSequences).size).toBe(5);

      // A cursor stays stable when a newer Message arrives between page requests.
      const firstPageBeforeNew = await listMessages(admin.client, room.channel.id, "?limit=2");
      expect(firstPageBeforeNew.body.nextCursor).toBe("4");
      const m6 = await sendMessage(admin.client, room.channel.id, { body: "m6" });
      expect(m6.message.sequence).toBe(6);
      const olderAfterNew = await listMessages(
        admin.client,
        room.channel.id,
        `?limit=2&before=${firstPageBeforeNew.body.nextCursor}`,
      );
      expect(olderAfterNew.body.messages.map((entry) => entry.body)).toEqual(["m3", "m2"]);
      expect(olderAfterNew.body.nextCursor).toBe("2");
      const nextOlder = await listMessages(
        admin.client,
        room.channel.id,
        `?limit=2&before=${olderAfterNew.body.nextCursor}`,
      );
      expect(nextOlder.body.messages.map((entry) => entry.body)).toEqual(["m1"]);
      expect(nextOlder.body.nextCursor).toBeNull();
      const newestPage = await listMessages(admin.client, room.channel.id, "?limit=2");
      expect(newestPage.body.messages.map((entry) => entry.body)).toEqual(["m6", "m5"]);
      expect(newestPage.body.nextCursor).toBe("5");

      // A cursor at the oldest sequence returns nothing; a cursor above the newest returns the full page.
      expect((await listMessages(admin.client, room.channel.id, "?before=1")).body).toEqual({
        messages: [],
        nextCursor: null,
        hasOlder: false,
        hasNewer: false,
        nextBeforeCursor: null,
        nextAfterCursor: null,
        latestSequence: 6,
      });
      const aboveNewest = await listMessages(admin.client, room.channel.id, "?before=999");
      expect(aboveNewest.body.messages.map((entry) => entry.body)).toEqual([
        "m6",
        "m5",
        "m4",
        "m3",
        "m2",
        "m1",
      ]);
      expect(aboveNewest.body.nextCursor).toBeNull();
      expect(
        (await listMessages(admin.client, room.channel.id, "?limit=1")).body.messages.map(
          (entry) => entry.body,
        ),
      ).toEqual(["m6"]);
    });
  });

  it("defaults to 50 per page, caps at 100, and traverses 105 Messages with no gaps or duplicates", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const room = await createChannel(admin.client, { slug: "bulk-room", visibility: "public" });
      const bodies = Array.from({ length: 105 }, (_value, index) => `p${index + 1}`);
      const sent = await Promise.all(
        bodies.map((body) => sendMessage(admin.client, room.channel.id, { body })),
      );
      expect(sent.map((entry) => entry.message.sequence).sort((a, b) => a - b)).toEqual(
        Array.from({ length: 105 }, (_value, index) => index + 1),
      );

      // Default page size is 50.
      const defaultPage = await listMessages(admin.client, room.channel.id);
      expect(defaultPage.body.messages).toHaveLength(50);
      expect(defaultPage.body.messages[0]?.sequence).toBe(105);
      expect(defaultPage.body.messages[49]?.sequence).toBe(56);
      expect(defaultPage.body.nextCursor).toBe("56");
      const secondDefault = await listMessages(
        admin.client,
        room.channel.id,
        `?before=${defaultPage.body.nextCursor}`,
      );
      expect(secondDefault.body.messages).toHaveLength(50);
      expect(secondDefault.body.messages[0]?.sequence).toBe(55);
      expect(secondDefault.body.messages[49]?.sequence).toBe(6);
      expect(secondDefault.body.nextCursor).toBe("6");
      const thirdDefault = await listMessages(
        admin.client,
        room.channel.id,
        `?before=${secondDefault.body.nextCursor}`,
      );
      expect(thirdDefault.body.messages.map((entry) => entry.sequence)).toEqual([5, 4, 3, 2, 1]);
      expect(thirdDefault.body.nextCursor).toBeNull();
      const fullTraversal = [
        ...defaultPage.body.messages,
        ...secondDefault.body.messages,
        ...thirdDefault.body.messages,
      ].map((entry) => entry.sequence);
      expect(fullTraversal).toEqual(Array.from({ length: 105 }, (_value, index) => 105 - index));
      expect(new Set(fullTraversal).size).toBe(105);

      // limit=100 returns the maximum page; limit=101 is capped to the same page.
      const capped = await listMessages(admin.client, room.channel.id, "?limit=101");
      const maxPage = await listMessages(admin.client, room.channel.id, "?limit=100");
      expect(capped.body).toEqual(maxPage.body);
      expect(maxPage.body.messages).toHaveLength(100);
      expect(maxPage.body.messages[0]?.sequence).toBe(105);
      expect(maxPage.body.messages[99]?.sequence).toBe(6);
      expect(maxPage.body.nextCursor).toBe("6");
      const remaining = await listMessages(
        admin.client,
        room.channel.id,
        `?limit=100&before=${maxPage.body.nextCursor}`,
      );
      expect(remaining.body.messages.map((entry) => entry.sequence)).toEqual([5, 4, 3, 2, 1]);
      expect(remaining.body.nextCursor).toBeNull();
    });
  });
});

describe("Sidebar Conversation last-activity metadata", () => {
  it("fills lastActivityAt from newest root Messages while preserving summary shape, ordering, and privacy", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await joinViaInvite(app, admin.client, {
        email: "alice-activity@example.test",
        handle: "alice-activity",
        displayName: "Alice Activity",
      });
      const zebra = await createChannel(admin.client, { slug: "zebra-room", visibility: "public" });
      const alpha = await createChannel(admin.client, { slug: "alpha-room", visibility: "public" });
      expect((await alice.client.post(`/api/channels/${zebra.channel.id}/join`)).status).toBe(200);

      const readSummaries = async (client: HttpClient): Promise<ConversationListResponse> => {
        const response = await client.get("/api/conversations");
        expect(response.status).toBe(200);
        return response.json<ConversationListResponse>();
      };

      const adminBefore = await readSummaries(admin.client);
      expect(adminBefore.conversations.map((entry) => entry.channel?.slug)).toEqual([
        "general",
        "alpha-room",
        "zebra-room",
      ]);
      expect(adminBefore.conversations.every((entry) => entry.lastActivityAt === null)).toBe(true);

      const aliceMessage = await sendMessage(alice.client, zebra.channel.id, {
        body: "ACTIVITY_BODY_SECRET_ZEBRA",
      });
      const adminAfterZebra = await readSummaries(admin.client);
      expect(adminAfterZebra.conversations.map((entry) => entry.channel?.slug)).toEqual([
        "general",
        "alpha-room",
        "zebra-room",
      ]);
      expect(adminAfterZebra.conversations.map((entry) => entry.lastActivityAt)).toEqual([
        null,
        null,
        aliceMessage.message.createdAt,
      ]);
      expect(Object.keys(adminAfterZebra.conversations[0] ?? {}).sort()).toEqual([
        "channel",
        "dm",
        "favoritedAt",
        "id",
        "kind",
        "lastActivityAt",
        "notificationPreference",
        "unreadCount",
        "unreadMentionCount",
        "unreadThreadReplyCount",
        "unreadThreads",
      ]);
      // Alice's root in zebra-room is Unread for the Admin; the other Channels have no
      // other Members' Messages after the Admin's read positions.
      expect(adminAfterZebra.conversations.map((entry) => entry.unreadCount)).toEqual([0, 0, 1]);
      expect(adminAfterZebra.conversations.every((entry) => entry.unreadMentionCount === 0)).toBe(
        true,
      );

      const aliceSummaries = await readSummaries(alice.client);
      expect(aliceSummaries.conversations.map((entry) => entry.channel?.slug)).toEqual([
        "general",
        "zebra-room",
      ]);
      expect(aliceSummaries.conversations.map((entry) => entry.lastActivityAt)).toEqual([
        null,
        aliceMessage.message.createdAt,
      ]);
      expect(aliceSummaries.conversations[1]?.id).toBe(zebra.channel.id);
      expect(aliceSummaries.conversations[1]?.channel).toEqual(zebra.channel);

      const adminMessage = await sendMessage(admin.client, alpha.channel.id, {
        body: "ACTIVITY_BODY_SECRET_ALPHA",
      });
      const adminAfterAlpha = await readSummaries(admin.client);
      expect(adminAfterAlpha.conversations.map((entry) => entry.channel?.slug)).toEqual([
        "general",
        "alpha-room",
        "zebra-room",
      ]);
      expect(adminAfterAlpha.conversations.map((entry) => entry.lastActivityAt)).toEqual([
        null,
        adminMessage.message.createdAt,
        aliceMessage.message.createdAt,
      ]);

      // Summary responses never include Message bodies, author emails, or private Channels.
      const responses = [
        JSON.stringify(adminBefore),
        JSON.stringify(adminAfterZebra),
        JSON.stringify(aliceSummaries),
        JSON.stringify(adminAfterAlpha),
      ].join("\n");
      expect(responses).not.toContain("ACTIVITY_BODY_SECRET");
      expect(responses).not.toContain("@example.test");

      // Leaving a Channel drops its summary entry; other summaries stay intact.
      expect((await alice.client.post(`/api/channels/${zebra.channel.id}/leave`)).status).toBe(200);
      const aliceAfterLeave = await readSummaries(alice.client);
      expect(aliceAfterLeave.conversations.map((entry) => entry.channel?.slug)).toEqual(["general"]);
      expect(aliceAfterLeave.conversations[0]?.lastActivityAt).toBeNull();
    });
  });
});

describe("Message preservation and attribution", () => {
  it("keeps Messages readable after leave, removal, Admin removal, and author deactivation", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await joinViaInvite(app, admin.client, {
        email: "alice-preserve@example.test",
        handle: "alice-preserve",
        displayName: "Alice Preserve",
      });
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-preserve@example.test",
        handle: "bob-preserve",
        displayName: "Bob Preserve",
      });
      const aliceSession = alice.response.json<AuthSessionResponse>();
      const bobSession = bob.response.json<AuthSessionResponse>();
      const adminSession = admin.session;
      const generalId = adminSession.generalChannel.id;
      const unknownId = "cnv_unknown_preserve";

      // Public Channel: a leaving Member's Messages remain for the Members who stay.
      const teamRoom = await createChannel(alice.client, { slug: "team-preserve", visibility: "public" });
      expect((await admin.client.post(`/api/channels/${teamRoom.channel.id}/join`)).status).toBe(200);
      const alicePublic = await sendMessage(alice.client, teamRoom.channel.id, {
        body: "alice public before leave",
      });
      const adminPublic = await sendMessage(admin.client, teamRoom.channel.id, {
        body: "admin public stays",
      });
      const publicBefore = await listMessages(admin.client, teamRoom.channel.id);
      expect(publicBefore.body.messages.map((entry) => entry.sequence)).toEqual([2, 1]);

      expect((await alice.client.post(`/api/channels/${teamRoom.channel.id}/leave`)).status).toBe(200);
      const aliceAfterLeaveRead = await alice.client.get(messagePath(teamRoom.channel.id));
      expect(aliceAfterLeaveRead.status).toBe(403);
      expect(aliceAfterLeaveRead.json<ApiErrorBody>().error.code).toBe("channel_member_required");
      const aliceAfterLeaveSend = await postMessage(alice.client, teamRoom.channel.id, {
        body: "alice cannot post after leave",
      });
      expect(aliceAfterLeaveSend.status).toBe(403);
      const adminAfterLeave = await listMessages(admin.client, teamRoom.channel.id);
      expect(adminAfterLeave.body.messages).toEqual(publicBefore.body.messages);
      const adminVisibleAlice = adminAfterLeave.body.messages.find(
        (entry) => entry.id === alicePublic.message.id,
      );
      expect(adminVisibleAlice).toBeDefined();
      expectMessageAuthor(adminVisibleAlice!, aliceSession.user);
      expect(adminVisibleAlice?.body).toBe("alice public before leave");

      // Rejoining restores full retained history, including the Member's earlier Messages.
      expect((await alice.client.post(`/api/channels/${teamRoom.channel.id}/join`)).status).toBe(200);
      const aliceRejoined = await listMessages(alice.client, teamRoom.channel.id);
      expect(aliceRejoined.body.messages).toEqual(
        messagesAsViewedBy(publicBefore.body.messages, aliceSession.user.id),
      );
      const aliceAfterRejoin = await sendMessage(alice.client, teamRoom.channel.id, {
        body: "alice public after rejoin",
      });
      expect(aliceAfterRejoin.message.sequence).toBe(3);

      // Private Channel: removing an Admin and a Member drops their access but preserves their Messages.
      const secretRoom = await createChannel(alice.client, { slug: "secret-preserve", visibility: "private" });
      expect(
        (
          await alice.client.post(`/api/channels/${secretRoom.channel.id}/members`, {
            json: { userId: bobSession.user.id },
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await alice.client.post(`/api/channels/${secretRoom.channel.id}/members`, {
            json: { userId: adminSession.user.id },
          })
        ).status,
      ).toBe(200);
      const secretAlice = await sendMessage(alice.client, secretRoom.channel.id, { body: "alice secret" });
      const secretBob = await sendMessage(bob.client, secretRoom.channel.id, { body: "bob secret" });
      const secretAdmin = await sendMessage(admin.client, secretRoom.channel.id, {
        body: "admin secret",
      });
      expect([secretAlice.message.sequence, secretBob.message.sequence, secretAdmin.message.sequence]).toEqual([
        1, 2, 3,
      ]);

      const unknownRead = await admin.client.get(messagePath(unknownId));
      expect(unknownRead.status).toBe(404);
      const unknownSend = await postMessage(admin.client, unknownId, { body: "unknown private" });
      expect(unknownSend.status).toBe(404);

      expect(
        (
          await alice.client.delete(
            `/api/channels/${secretRoom.channel.id}/members/${adminSession.user.id}`,
          )
        ).status,
      ).toBe(200);
      const adminRemovedRead = await admin.client.get(messagePath(secretRoom.channel.id));
      expect(adminRemovedRead.status).toBe(404);
      expect(adminRemovedRead.bodyText).toBe(unknownRead.bodyText);
      const adminRemovedSend = await postMessage(admin.client, secretRoom.channel.id, {
        body: "admin removed send",
      });
      expect(adminRemovedSend.status).toBe(404);
      expect(adminRemovedSend.bodyText).toBe(unknownSend.bodyText);
      const bobStillReads = await listMessages(bob.client, secretRoom.channel.id);
      expect(bobStillReads.body.messages.map((entry) => entry.body)).toEqual([
        "admin secret",
        "bob secret",
        "alice secret",
      ]);
      expectMessageAuthor(
        bobStillReads.body.messages.find((entry) => entry.id === secretAdmin.message.id)!,
        adminSession.user,
      );

      expect(
        (
          await alice.client.delete(
            `/api/channels/${secretRoom.channel.id}/members/${bobSession.user.id}`,
          )
        ).status,
      ).toBe(200);
      const bobRemovedRead = await bob.client.get(messagePath(secretRoom.channel.id));
      expect(bobRemovedRead.status).toBe(404);
      expect(bobRemovedRead.bodyText).toBe(unknownRead.bodyText);
      const bobRemovedSend = await postMessage(bob.client, secretRoom.channel.id, {
        body: "bob removed send",
      });
      expect(bobRemovedSend.status).toBe(404);
      expect(bobRemovedSend.bodyText).toBe(unknownSend.bodyText);
      const aliceStillReadsSecret = await listMessages(alice.client, secretRoom.channel.id);
      expect(aliceStillReadsSecret.body.messages.map((entry) => entry.body)).toEqual([
        "admin secret",
        "bob secret",
        "alice secret",
      ]);
      expectMessageAuthor(
        aliceStillReadsSecret.body.messages.find((entry) => entry.id === secretBob.message.id)!,
        bobSession.user,
      );

      // #general is available to every active Member; deactivating an author keeps their Messages and attribution.
      const generalAlice = await sendMessage(alice.client, generalId, { body: "alice general" });
      const generalAdmin = await sendMessage(admin.client, generalId, { body: "admin general" });
      const generalBob = await sendMessage(bob.client, generalId, { body: "bob general" });
      const generalBefore = await listMessages(admin.client, generalId);
      expect(generalBefore.body.messages.map((entry) => entry.sequence)).toEqual([3, 2, 1]);
      expect((await listMessages(alice.client, generalId)).body.messages).toEqual(
        messagesAsViewedBy(generalBefore.body.messages, aliceSession.user.id),
      );
      expect((await listMessages(bob.client, generalId)).body.messages).toEqual(
        messagesAsViewedBy(generalBefore.body.messages, bobSession.user.id),
      );

      expect(
        (
          await admin.client.patch(`/api/admin/members/${aliceSession.user.id}`, {
            json: { status: "deactivated" },
          })
        ).status,
      ).toBe(200);
      expect((await alice.client.get(messagePath(generalId))).status).toBe(401);
      expect((await postMessage(alice.client, generalId, { body: "alice deactivated send" })).status).toBe(
        401,
      );
      const generalAsAdmin = await listMessages(admin.client, generalId);
      expect(generalAsAdmin.body.messages).toEqual(generalBefore.body.messages);
      const generalAsBob = await listMessages(bob.client, generalId);
      expect(generalAsBob.body.messages).toEqual(
        messagesAsViewedBy(generalBefore.body.messages, bobSession.user.id),
      );
      const deactivatedAuthorMessage = generalAsBob.body.messages.find(
        (entry) => entry.id === generalAlice.message.id,
      );
      expect(deactivatedAuthorMessage?.body).toBe("alice general");
      expectMessageAuthor(deactivatedAuthorMessage!, aliceSession.user);
      expectEmailFree(generalAsBob.bodyText, [alice.email, bob.email, ADMIN_INPUT.email]);
      // Alice's Messages in the public Channel also stay readable with attribution after deactivation.
      const teamAfterDeactivation = await listMessages(admin.client, teamRoom.channel.id);
      expect(teamAfterDeactivation.body.messages.map((entry) => entry.sequence)).toEqual([3, 2, 1]);
      expectMessageAuthor(
        teamAfterDeactivation.body.messages.find((entry) => entry.id === alicePublic.message.id)!,
        aliceSession.user,
      );
      expect(teamAfterDeactivation.body.messages.find((entry) => entry.id === adminPublic.message.id)).toBeDefined();
      expect(generalAdmin.message.sequence).toBe(2);
      expect(generalBob.message.sequence).toBe(3);

      // Reactivation restores access and posting; the retained history is still there.
      expect(
        (
          await admin.client.patch(`/api/admin/members/${aliceSession.user.id}`, {
            json: { status: "active" },
          })
        ).status,
      ).toBe(200);
      const aliceReturn = app.client();
      const login = await aliceReturn.post("/api/auth/login", {
        json: { email: alice.email, password: alice.password },
      });
      expect(login.status).toBe(200);
      const generalAfterReactivation = await listMessages(aliceReturn, generalId);
      expect(generalAfterReactivation.body.messages).toEqual(
        messagesAsViewedBy(generalBefore.body.messages, aliceSession.user.id),
      );
      const aliceBack = await sendMessage(aliceReturn, generalId, { body: "alice back" });
      expect(aliceBack.message.sequence).toBe(4);
      expect((await listMessages(bob.client, generalId)).body.messages[0]?.body).toBe("alice back");
      expectMessageAuthor(aliceBack.message, aliceSession.user);
    });
  });
});

describe("Message persistence and logging", () => {
  it("persists Messages, sequences, lastActivityAt, and idempotency keys across restarts", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "confab-messages-"));
    try {
      let channelId = "";
      let messagesBefore: Message[] = [];
      let lastActivityBefore: string | null = null;
      let firstKey = "";
      let firstBody = "";
      let firstMessage: Message | undefined;
      const first = await startApp({ dataDir });
      try {
        const admin = await setupAdmin(first);
        const room = await createChannel(admin.client, { slug: "persist-room", visibility: "public" });
        channelId = room.channel.id;
        firstKey = uniqueClientMessageId();
        firstBody = "Persisted Message one";
        firstMessage = (
          await sendMessage(admin.client, channelId, { body: firstBody, clientMessageId: firstKey })
        ).message;
        await sendMessage(admin.client, channelId, { body: "Persisted Message two" });
        messagesBefore = (await listMessages(admin.client, channelId)).body.messages;
        const summaries = (await admin.client.get("/api/conversations")).json<ConversationListResponse>();
        lastActivityBefore =
          summaries.conversations.find((entry) => entry.id === channelId)?.lastActivityAt ?? null;
        expect(lastActivityBefore).toBe(messagesBefore[0]?.createdAt ?? null);
      } finally {
        await first.stop();
      }

      const second = await startApp({ dataDir });
      try {
        const adminClient = second.client();
        expect(
          (
            await adminClient.post("/api/auth/login", {
              json: { email: ADMIN_INPUT.email, password: ADMIN_INPUT.password },
            })
          ).status,
        ).toBe(200);
        const afterRestart = await listMessages(adminClient, channelId);
        expect(afterRestart.body.messages).toEqual(messagesBefore);
        const summaries = (await adminClient.get("/api/conversations")).json<ConversationListResponse>();
        expect(summaries.conversations.find((entry) => entry.id === channelId)?.lastActivityAt).toBe(
          lastActivityBefore,
        );

        // The idempotency key persisted: a matching retry returns the original Message without a sequence.
        const retry = await postMessage(adminClient, channelId, {
          body: firstBody,
          clientMessageId: firstKey,
        });
        expect(retry.status).toBe(200);
        expect(retry.json<SendMessageResponse>().message).toEqual(firstMessage);
        const next = await sendMessage(adminClient, channelId, { body: "After restart" });
        expect(next.message.sequence).toBe(3);
        const finalTimeline = await listMessages(adminClient, channelId);
        expect(finalTimeline.body.messages.map((entry) => entry.sequence)).toEqual([3, 2, 1]);
      } finally {
        await second.stop();
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("logs request completion without ever logging Message bodies or client keys", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const room = await createChannel(admin.client, { slug: "log-room", visibility: "public" });
      const bodyCanary = "MESSAGE_BODY_CANARY_6f1e";
      const keyCanary = "CLIENT_KEY_CANARY_2b9c";
      const sent = await sendMessage(admin.client, room.channel.id, {
        body: bodyCanary,
        clientMessageId: keyCanary,
      });
      expect(sent.message.sequence).toBe(1);

      const parseEvents = () =>
        app.logs.stdout.text
          .split(/\r?\n/)
          .filter((line) => line.length > 0)
          .map((line) => JSON.parse(line) as { event?: string; method?: string; path?: string; status?: number });
      const loggedSend = await pollUntil(
        () =>
          parseEvents().find(
            (event) =>
              event.event === "request" &&
              event.method === "POST" &&
              event.path === messagePath(room.channel.id) &&
              event.status === 201,
          ),
        { timeoutMs: 5_000, intervalMs: 25, description: "the 201 Message send request log" },
      );
      expect(loggedSend.status).toBe(201);

      // A rejected overlong body is logged only as a status; neither body nor client key appears in logs.
      const rejectedCanary = "OVERSIZE_BODY_CANARY_9a7d";
      const rejected = await postMessage(admin.client, room.channel.id, {
        body: `${rejectedCanary}${"x".repeat(10_000)}`,
        clientMessageId: "CLIENT_KEY_CANARY_REJECTED",
      });
      expect(rejected.status).toBe(422);
      expect(rejected.bodyText).not.toContain(rejectedCanary);
      await pollUntil(
        () =>
          parseEvents().find(
            (event) =>
              event.event === "request" &&
              event.method === "POST" &&
              event.path === messagePath(room.channel.id) &&
              event.status === 422,
          ),
        { timeoutMs: 5_000, intervalMs: 25, description: "the 422 Message validation request log" },
      );

      for (const canary of [bodyCanary, keyCanary, rejectedCanary, "CLIENT_KEY_CANARY_REJECTED"]) {
        expect(app.logs.stdout.text, `stdout leaked ${canary}`).not.toContain(canary);
        expect(app.logs.stderr.text, `stderr leaked ${canary}`).not.toContain(canary);
        expect(app.logs.combined.text, `combined logs leaked ${canary}`).not.toContain(canary);
      }
    });
  });
});

describe("Batched hydration, unified ingestion, and linear-time server Mention scanning", () => {
  it("hydrates >50-Message pages with Attachments, Thread summaries, Mentions, Reactions, and DM/Thread consistency across SQLite IN batches", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-hydrate@example.test",
        handle: "bob-hydrate",
        displayName: "Bob Hydrate",
      });
      const bobId = bob.response.json<AuthSessionResponse>().user.id;
      const room = await createChannel(admin.client, { slug: "hydrate-room", visibility: "public" });
      expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);

      // Upload Attachments for messages that will land in both 50-item SQLite IN batches.
      const earlyFileA = await uploadPendingAttachment(admin.client, {
        filename: "early-a.txt",
        contentType: "text/plain",
        bytes: new TextEncoder().encode("early-a"),
      });
      const earlyFileB = await uploadPendingAttachment(admin.client, {
        filename: "early-b.txt",
        contentType: "text/plain",
        bytes: new TextEncoder().encode("early-b"),
      });
      const lateFile = await uploadPendingAttachment(bob.client, {
        filename: "late.txt",
        contentType: "text/plain",
        bytes: new TextEncoder().encode("late"),
      });

      const roots: Message[] = [];
      const root1 = await sendMessage(admin.client, room.channel.id, {
        body: "Root 1 for @bob-hydrate",
        attachmentIds: [earlyFileA.attachment.id, earlyFileB.attachment.id],
      });
      roots.push(root1.message);

      // Fill past the 50-item SQLite IN-clause chunk boundary (60 roots total).
      for (let index = 2; index <= 59; index += 1) {
        const sent = await sendMessage(admin.client, room.channel.id, {
          body: `Root ${index}`,
        });
        roots.push(sent.message);
      }

      const root60 = await sendMessage(bob.client, room.channel.id, {
        body: "Root 60 for @admin-messages",
        attachmentIds: [lateFile.attachment.id],
      });
      roots.push(root60.message);

      // Add Replies to roots in both batches, then Tombstone the newest Reply on root1
      // to verify batched Thread summaries exclude Tombstones while keeping monotonic version.
      const reply1a = await sendReply(bob.client, room.channel.id, root1.message.id, {
        body: "Live reply from Bob",
      });
      const reply1b = await sendReply(admin.client, room.channel.id, root1.message.id, {
        body: "Soon deleted reply",
      });
      expect((await admin.client.delete(`/api/messages/${reply1b.message.id}`)).status).toBe(200);

      const reply60 = await sendReply(admin.client, room.channel.id, root60.message.id, {
        body: "Reply on root 60",
      });

      await addReaction(bob.client, root1.message.id, "👍");
      await addReaction(admin.client, root60.message.id, "🔥");

      // Hydrate all 60 roots in one 100-Message page (spans 2 SQLite IN batches of 50).
      const bobPage = await listMessages(bob.client, room.channel.id, "?limit=100");
      expect(bobPage.status).toBe(200);
      expect(bobPage.body.messages).toHaveLength(60);
      expect(bobPage.body.nextCursor).toBeNull();

      const byId = new Map(bobPage.body.messages.map((message) => [message.id, message]));
      const hydrated1 = byId.get(root1.message.id)!;
      expect(hydrated1.attachments).toEqual([earlyFileA.attachment, earlyFileB.attachment]);
      expect(hydrated1.mentions.map((mention) => mention.handle)).toEqual(["bob-hydrate"]);
      expect(hydrated1.reactions).toEqual([
        expect.objectContaining({ emoji: "👍", count: 1, reactedByMe: true }),
      ]);
      expect(hydrated1.thread).toEqual({
        replyCount: 1,
        lastReplyAt: reply1a.message.createdAt,
        lastReplyAuthor: expect.objectContaining({ handle: "bob-hydrate" }),
        version: 3,
      });
      expect(hydrated1.threadParticipant).toBe(true);

      const hydrated60 = byId.get(root60.message.id)!;
      expect(hydrated60.attachments).toEqual([lateFile.attachment]);
      expect(hydrated60.mentions.map((mention) => mention.handle)).toEqual(["admin-messages"]);
      expect(hydrated60.reactions).toEqual([
        expect.objectContaining({ emoji: "🔥", count: 1, reactedByMe: false }),
      ]);
      expect(hydrated60.thread).toEqual({
        replyCount: 1,
        lastReplyAt: reply60.message.createdAt,
        lastReplyAuthor: expect.objectContaining({ handle: "admin-messages" }),
        version: 1,
      });
      expect(hydrated60.threadParticipant).toBe(true);
      expect(hydrated60.unreadReplyCount).toBe(1);

      // Thread view hydrates the same root summary and Replies accurately.
      const thread1 = await fetchThread(bob.client, room.channel.id, root1.message.id);
      expect(thread1.replyCount).toBe(1);
      expect(thread1.root.attachments).toEqual([earlyFileA.attachment, earlyFileB.attachment]);
      expect(thread1.replies).toHaveLength(2);

      // Unified first-DM creation + idempotent replay + conflict rejection without empty DM leak.
      const conflictingFirstDm = await postDirectMessage(admin.client, bobId, {
        body: "Conflicting key before DM exists",
        clientMessageId: root1.message.clientMessageId,
      });
      expect(conflictingFirstDm.status).toBe(409);
      const conversationsBeforeDm = await admin.client.get("/api/conversations");
      expect(
        conversationsBeforeDm
          .json<ConversationListResponse>()
          .conversations.some((entry) => entry.kind === "dm"),
      ).toBe(false);

      const dmKey = uniqueClientMessageId();
      const dmFile = await uploadPendingAttachment(admin.client, {
        filename: "dm.txt",
        contentType: "text/plain",
        bytes: new TextEncoder().encode("dm-file"),
      });
      const dmFirst = await sendDirectMessage(admin.client, bobId, {
        body: "Hello @bob-hydrate",
        clientMessageId: dmKey,
        attachmentIds: [dmFile.attachment.id],
      });
      expect(dmFirst.message.attachments).toEqual([dmFile.attachment]);
      expect(dmFirst.message.mentions.map((mention) => mention.handle)).toEqual(["bob-hydrate"]);
      const dmReplay = await postDirectMessage(admin.client, bobId, {
        body: "Hello @bob-hydrate",
        clientMessageId: dmKey,
        attachmentIds: [dmFile.attachment.id],
      });
      expect(dmReplay.status).toBe(200);
      expect(dmReplay.json<SendMessageResponse>().message).toEqual(dmFirst.message);
    });
  }, 20_000);

  it("handles 10,000-code-point adversarial unclosed-delimiter Messages promptly on the server", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-md@example.test",
        handle: "bob-md",
        displayName: "Bob Md",
      });
      const room = await createChannel(admin.client, { slug: "md-room", visibility: "public" });
      expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);

      const payloads = [
        `${"<!--".repeat(2_490)} @bob-md`,
        `${"*a ".repeat(3_320)} @bob-md`,
        `${"[a](".repeat(2_490)} @bob-md`,
      ];

      for (const body of payloads) {
        const start = performance.now();
        const sent = await sendMessage(admin.client, room.channel.id, { body });
        const elapsedMs = performance.now() - start;

        expect(elapsedMs).toBeLessThan(2_000);
        expect(sent.message.body).toBe(body);
        expect(sent.message.mentions.map((mention) => mention.handle)).toEqual(["bob-md"]);
      }
    });
  });

  it("rate-limits Message sends per Member with 429 and Retry-After without blocking other Members", async () => {
    await withApp(
      async (app) => {
        const admin = await setupAdmin(app);
        const bob = await joinViaInvite(app, admin.client, {
          email: "bob-msg-rate@example.test",
          handle: "bob-msg-rate",
          displayName: "Bob Rate",
        });
        const room = await createChannel(admin.client, {
          slug: "rate-limit-room",
          visibility: "public",
        });
        expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);

        // Two sends exhaust Admin's configured messageSend window.
        expect(
          (await postMessage(admin.client, room.channel.id, { body: "One" })).status,
        ).toBe(201);
        expect(
          (await postMessage(admin.client, room.channel.id, { body: "Two" })).status,
        ).toBe(201);

        const limited = await postMessage(admin.client, room.channel.id, { body: "Three" });
        expect(limited.status).toBe(429);
        expect(limited.headers.get("cache-control")).toBe("no-store");
        expect(limited.json<ApiErrorBody>().error.code).toBe("rate_limited");
        const retryAfter = Number(limited.headers.get("retry-after"));
        expect(Number.isInteger(retryAfter)).toBe(true);
        expect(retryAfter).toBeGreaterThan(0);

        // Bob has his own per-Member bucket and can still send.
        expect(
          (await postMessage(bob.client, room.channel.id, { body: "Bob sends" })).status,
        ).toBe(201);

        // Once the 1-second window elapses, Admin can send again.
        const recovered = await pollUntil(
          async () => {
            const response = await postMessage(admin.client, room.channel.id, {
              body: "After window",
            });
            return response.status === 201 ? response : null;
          },
          { timeoutMs: 5_000, intervalMs: 100, description: "Admin messageSend window recovery" },
        );
        expect(recovered.status).toBe(201);
      },
      {
        env: {
          MESSAGE_SEND_RATE_LIMIT_MAX: "2",
          MESSAGE_SEND_RATE_LIMIT_WINDOW_SECONDS: "1",
        },
      },
    );
  });
});

describe("Anchored message windowing (around= and after=)", () => {
  it("returns balanced around= windows, pages forward with after= across Replies, and rejects conflicting or malformed cursors", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const room = await createChannel(admin.client, { slug: "anchored-room", visibility: "public" });

      // Send 12 root Messages with two Replies interleaved after root 3 so root
      // sequences have a realistic gap (1, 2, 3, [reply 4, reply 5], 6..14).
      const roots: Message[] = [];
      for (let i = 1; i <= 3; i += 1) {
        const sent = await sendMessage(admin.client, room.channel.id, { body: `root-${i}` });
        roots.push(sent.message);
      }
      await sendReply(admin.client, room.channel.id, roots[2]!.id, { body: "reply-a" });
      await sendReply(admin.client, room.channel.id, roots[2]!.id, { body: "reply-b" });
      for (let i = 4; i <= 12; i += 1) {
        const sent = await sendMessage(admin.client, room.channel.id, { body: `root-${i}` });
        roots.push(sent.message);
      }
      // Root sequences are: [1, 2, 3, 6, 7, 8, 9, 10, 11, 12, 13, 14]
      expect(roots.map((m) => m.sequence)).toEqual([1, 2, 3, 6, 7, 8, 9, 10, 11, 12, 13, 14]);

      // Balanced window around sequence 8 (limit 5): 2 older + anchor + 2 newer -> [10, 9, 8, 7, 6]
      const aroundMid = await listMessages(admin.client, room.channel.id, "?around=8&limit=5");
      expect(aroundMid.status).toBe(200);
      expect(aroundMid.body.messages.map((m) => m.sequence)).toEqual([10, 9, 8, 7, 6]);
      expect(aroundMid.body.hasOlder).toBe(true);
      expect(aroundMid.body.hasNewer).toBe(true);
      expect(aroundMid.body.nextBeforeCursor).toBe("6");
      expect(aroundMid.body.nextCursor).toBe("6");
      expect(aroundMid.body.nextAfterCursor).toBe("10");
      expect(aroundMid.body.latestSequence).toBe(14);

      // Page older from nextBeforeCursor -> [3, 2, 1] (skipping replies 4 & 5)
      const olderPage = await listMessages(
        admin.client,
        room.channel.id,
        `?before=${aroundMid.body.nextBeforeCursor}&limit=5`,
      );
      expect(olderPage.status).toBe(200);
      expect(olderPage.body.messages.map((m) => m.sequence)).toEqual([3, 2, 1]);
      expect(olderPage.body.hasOlder).toBe(false);
      expect(olderPage.body.nextBeforeCursor).toBeNull();
      expect(olderPage.body.hasNewer).toBe(true);
      expect(olderPage.body.nextAfterCursor).toBe("3");

      // Page newer from nextAfterCursor in steps of 2 until live tail
      const newer1 = await listMessages(
        admin.client,
        room.channel.id,
        `?after=${aroundMid.body.nextAfterCursor}&limit=2`,
      );
      expect(newer1.status).toBe(200);
      expect(newer1.body.messages.map((m) => m.sequence)).toEqual([12, 11]);
      expect(newer1.body.hasOlder).toBe(true);
      expect(newer1.body.nextBeforeCursor).toBe("11");
      expect(newer1.body.hasNewer).toBe(true);
      expect(newer1.body.nextAfterCursor).toBe("12");

      const newer2 = await listMessages(
        admin.client,
        room.channel.id,
        `?after=${newer1.body.nextAfterCursor}&limit=2`,
      );
      expect(newer2.status).toBe(200);
      expect(newer2.body.messages.map((m) => m.sequence)).toEqual([14, 13]);
      expect(newer2.body.hasOlder).toBe(true);
      expect(newer2.body.hasNewer).toBe(false);
      expect(newer2.body.nextAfterCursor).toBeNull();

      // Conflicting and malformed cursor combinations return 422 validation_failed.
      for (const badQuery of [
        "?before=10&after=5",
        "?before=10&around=5",
        "?after=5&around=10",
        "?before=10&after=5&around=7",
        "?after=0",
        "?after=abc",
        "?around=0",
        "?around=-5",
        "?around=abc",
      ]) {
        const rejected = await admin.client.get(`${messagePath(room.channel.id)}${badQuery}`);
        expect(rejected.status, badQuery).toBe(422);
        expect(rejected.json<ApiErrorBody>().error.code, badQuery).toBe("validation_failed");
      }
    });
  });

  it("enforces ADR-0003 access rules identically on around= and after= for private Channels, unjoined public Channels, and DMs", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await joinViaInvite(app, admin.client, {
        email: "alice-anchored-acl@example.test",
        handle: "alice-anchored",
        displayName: "Alice Anchored",
      });
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-anchored-acl@example.test",
        handle: "bob-anchored",
        displayName: "Bob Anchored",
      });
      const bobUserId = bob.response.json<AuthSessionResponse>().user.id;

      const publicRoom = await createChannel(alice.client, {
        slug: "anchored-public",
        visibility: "public",
      });
      const privateRoom = await createChannel(alice.client, {
        slug: "anchored-private",
        visibility: "private",
      });
      await sendMessage(alice.client, publicRoom.channel.id, { body: "Public secret" });
      await sendMessage(alice.client, privateRoom.channel.id, { body: "Private secret" });
      const dm = await sendDirectMessage(alice.client, bobUserId, { body: "DM secret" });
      await sendMessage(bob.client, dm.conversation.id, { body: "DM reply root" });

      // Unknown conversation baseline for byte-identical 404 checks.
      const unknownAround = await admin.client.get(`${messagePath("cnv_missing")}?around=1`);
      const unknownAfter = await admin.client.get(`${messagePath("cnv_missing")}?after=1`);
      expect(unknownAround.status).toBe(404);
      expect(unknownAfter.status).toBe(404);

      // Non-member Admin gets 403 channel_member_required on unjoined public Channel.
      for (const query of ["?around=1", "?after=1"]) {
        const res = await admin.client.get(`${messagePath(publicRoom.channel.id)}${query}`);
        expect(res.status, query).toBe(403);
        expect(res.json<ApiErrorBody>().error.code).toBe("channel_member_required");
        expect(res.bodyText).not.toContain("Public secret");
      }

      // Non-member Admin gets byte-identical 404 on private Channel and non-participant DM.
      for (const convId of [privateRoom.channel.id, dm.conversation.id]) {
        const aroundRes = await admin.client.get(`${messagePath(convId)}?around=1`);
        expect(aroundRes.status).toBe(404);
        expect(aroundRes.bodyText).toBe(unknownAround.bodyText);

        const afterRes = await admin.client.get(`${messagePath(convId)}?after=1`);
        expect(afterRes.status).toBe(404);
        expect(afterRes.bodyText).toBe(unknownAfter.bodyText);
      }

      // Authorized DM participant can read around=1 and after=1 cleanly.
      const dmAround = await listMessages(bob.client, dm.conversation.id, "?around=1&limit=1");
      expect(dmAround.status).toBe(200);
      expect(dmAround.body.messages.map((m) => m.body)).toEqual(["DM secret"]);
      expect(dmAround.body.hasOlder).toBe(false);
      expect(dmAround.body.hasNewer).toBe(true);
      expect(dmAround.body.nextAfterCursor).toBe("1");

      const dmAfter = await listMessages(bob.client, dm.conversation.id, "?after=1&limit=10");
      expect(dmAfter.status).toBe(200);
      expect(dmAfter.body.messages.map((m) => m.body)).toEqual(["DM reply root"]);
      expect(dmAfter.body.hasOlder).toBe(true);
      expect(dmAfter.body.hasNewer).toBe(false);
    });
  });
});
