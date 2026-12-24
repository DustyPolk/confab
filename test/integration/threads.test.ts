import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  completeFirstRunSetup,
  createChannel,
  deleteMessage,
  fetchThread,
  joinViaInvite,
  patchMessage,
  pollUntil,
  postMessage,
  postReply,
  repliesPath,
  requestDeleteMessage,
  sendDirectMessage,
  sendMessage,
  sendReply,
  startApp,
  threadPath,
  uniqueClientMessageId,
  uniquePassword,
  type HttpClient,
  type RunningApp,
  type StartAppOptions,
  type ThreadResult,
} from "../harness";
import type {
  ApiErrorBody,
  AuthSessionResponse,
  ConversationListResponse,
  Message,
  MessageListResponse,
  SendMessageResponse,
  SendReplyResponse,
} from "../../src/shared/api";

const ADMIN_INPUT = {
  workspaceName: "Threads Workspace",
  email: "admin-threads@example.test",
  handle: "admin-threads",
  displayName: "Admin Threads",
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

function expectEmailFree(bodyText: string, emails: readonly string[]): void {
  expect(bodyText).not.toContain("@example.test");
  for (const email of emails) {
    expect(bodyText).not.toContain(email);
  }
}

function assertCanonicalRootMessage(message: Message): void {
  expect(Object.keys(message).sort()).toEqual(MESSAGE_KEYS);
  expect(message.id).toMatch(/^msg_[A-Za-z0-9_-]{16}$/);
  expect(message.rootMessageId).toBeNull();
  expect(message.thread).not.toBeNull();
  expect(message.editedAt).toBeNull();
  expect(message.deletedAt).toBeNull();
  // A root author is a Thread participant from the root sequence.
  expect(message.threadParticipant).toBe(true);
  expect(message.unreadReplyCount).toBe(0);
}

function assertCanonicalReplyMessage(message: Message, rootMessageId: string): void {
  expect(Object.keys(message).sort()).toEqual(MESSAGE_KEYS);
  expect(message.id).toMatch(/^msg_[A-Za-z0-9_-]{16}$/);
  expect(message.rootMessageId).toBe(rootMessageId);
  expect(message.thread).toBeNull();
  expect(message.editedAt).toBeNull();
  expect(message.deletedAt).toBeNull();
  // Replies carry viewer-neutral Thread fields; parent Thread state is threadState.
  expect(message.threadParticipant).toBe(false);
  expect(message.unreadReplyCount).toBe(0);
}

describe("Threads and Replies", () => {
  it("lets a member open a Thread, send Replies, and returns root metadata with Replies excluded from the main timeline", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-threads@example.test",
        handle: "bob-threads",
        displayName: "Bob Threads",
      });
      const bobSession = bob.response.json<AuthSessionResponse>();
      const room = await createChannel(admin.client, { slug: "thread-room", visibility: "public" });
      const myId = admin.session.user.id;
      expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);

      // A new root Message has empty Thread metadata and is not a Reply.
      const root = await sendMessage(admin.client, room.channel.id, { body: "Root message" });
      expect(root.response.status).toBe(201);
      assertCanonicalRootMessage(root.message);
      expect(root.message.sequence).toBe(1);
      expect(root.message.thread).toEqual(EMPTY_THREAD);

      // First Reply: canonical Reply plus the root's updated Thread summary.
      const firstReply = await sendReply(admin.client, room.channel.id, root.message.id, {
        body: "First reply",
      });
      expect(firstReply.response.status).toBe(201);
      expect(firstReply.response.headers.get("content-type")).toContain("application/json");
      expect(firstReply.response.headers.get("cache-control")).toBe("no-store");
      expect(Object.keys(firstReply.response.json<object>()).sort()).toEqual(["message", "thread"]);
      const reply = firstReply.message;
      assertCanonicalReplyMessage(reply, root.message.id);
      expect(reply.sequence).toBe(2);
      expect(reply.author).toEqual({
        id: myId,
        handle: admin.session.user.handle,
        displayName: admin.session.user.displayName,
        avatar: admin.session.user.avatar,
      });
      expect(reply.body).toBe("First reply");
      expect(firstReply.thread).toEqual({
        replyCount: 1,
        lastReplyAt: reply.createdAt,
        lastReplyAuthor: reply.author,
        version: 1,
      });

      // Second Reply from another member: next Conversation sequence, thread metadata tracks the newest Reply.
      const secondReply = await sendReply(bob.client, room.channel.id, root.message.id, {
        body: "Second reply",
      });
      expect(secondReply.response.status).toBe(201);
      const replyTwo = secondReply.message;
      assertCanonicalReplyMessage(replyTwo, root.message.id);
      expect(replyTwo.sequence).toBe(3);
      expect(replyTwo.author).toEqual({
        id: bobSession.user.id,
        handle: bobSession.user.handle,
        displayName: bobSession.user.displayName,
        avatar: bobSession.user.avatar,
      });
      expect(secondReply.thread).toEqual({
        replyCount: 2,
        lastReplyAt: replyTwo.createdAt,
        lastReplyAuthor: replyTwo.author,
        version: 2,
      });
      expectEmailFree(firstReply.response.bodyText, [ADMIN_INPUT.email, bob.email]);
      expectEmailFree(secondReply.response.bodyText, [ADMIN_INPUT.email, bob.email]);

      // Opening the Thread returns the root with current metadata and Replies newest-first by sequence.
      const thread = await fetchThread(admin.client, room.channel.id, root.message.id);
      expect(thread.response.headers.get("cache-control")).toBe("no-store");
      // Admin rooted the Thread and is a participant; Bob's Reply (sequence 3) is
      // Unread for Admin, while Admin's own Reply is excluded.
      expect(thread.root).toEqual({
        ...root.message,
        thread: {
          replyCount: 2,
          lastReplyAt: replyTwo.createdAt,
          lastReplyAuthor: replyTwo.author,
          version: 2,
        },
        unreadReplyCount: 1,
      });
      expect(thread.root.threadParticipant).toBe(true);
      expect(thread.threadState).toEqual({
        conversationId: room.channel.id,
        rootMessageId: root.message.id,
        participant: true,
        readSequence: 1,
        readRevision: expect.any(Number),
        markedUnread: false,
        latestSequence: 3,
        unreadReplyCount: 1,
        unreadMentionCount: 0,
      });
      expect(thread.replies).toEqual([replyTwo, reply]);
      expect(thread.nextCursor).toBeNull();
      expect(thread.replyCount).toBe(2);
      expect(thread.latestSequence).toBe(3);
      expectEmailFree(thread.response.bodyText, [ADMIN_INPUT.email, bob.email]);

      // Main timeline still lists only roots, ordered by root sequence, with live Thread metadata.
      const timeline = await admin.client.get(
        `/api/conversations/${room.channel.id}/messages`,
      );
      expect(timeline.status).toBe(200);
      const timelineBody = timeline.json<MessageListResponse>();
      expect(Object.keys(timelineBody).sort()).toEqual([
        "hasNewer",
        "hasOlder",
        "latestSequence",
        "messages",
        "nextAfterCursor",
        "nextBeforeCursor",
        "nextCursor",
      ]);
      expect(timelineBody.messages).toEqual([thread.root]);
      expect(timelineBody.nextCursor).toBeNull();
      expect(timelineBody.latestSequence).toBe(3);

      // Replies consume Conversation sequences without affecting root ordering.
      const rootTwo = await sendMessage(bob.client, room.channel.id, { body: "Second root" });
      expect(rootTwo.message.sequence).toBe(4);
      expect(rootTwo.message.thread).toEqual(EMPTY_THREAD);
      const both = await admin.client.get(`/api/conversations/${room.channel.id}/messages`);
      expect(both.json<MessageListResponse>().messages.map((entry) => entry.sequence)).toEqual([4, 1]);
      expect(both.json<MessageListResponse>().messages.map((entry) => entry.body)).toEqual([
        "Second root",
        "Root message",
      ]);
      expect(both.json<MessageListResponse>().messages[1]?.thread?.replyCount).toBe(2);
      expect(both.json<MessageListResponse>().messages[0]?.thread?.replyCount).toBe(0);
    });
  });
});

describe("Thread authorization and root validation", () => {
  it("enforces Conversation access and rejects Replies, foreign roots, and unknown roots consistently", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await joinViaInvite(app, admin.client, {
        email: "alice-thread-authz@example.test",
        handle: "alice-thread-authz",
        displayName: "Alice Thread Authz",
      });
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-thread-authz@example.test",
        handle: "bob-thread-authz",
        displayName: "Bob Thread Authz",
      });
      const bobSession = bob.response.json<AuthSessionResponse>();

      const publicRoom = await createChannel(alice.client, {
        slug: "thread-public",
        visibility: "public",
      });
      const privateRoom = await createChannel(alice.client, {
        slug: "thread-private",
        visibility: "private",
      });
      const publicRoot = await sendMessage(alice.client, publicRoom.channel.id, {
        body: "PUBLIC_ROOT_TEXT",
      });
      const privateRoot = await sendMessage(alice.client, privateRoom.channel.id, {
        body: "PRIVATE_ROOT_TEXT",
      });
      const publicReply = await sendReply(alice.client, publicRoom.channel.id, publicRoot.message.id, {
        body: "PUBLIC_REPLY_TEXT",
      });
      const unknownConversationId = "cnv_unknown_threads";
      const unknownRootId = "msg_unknown_thread_root";
      const unknownGet = await bob.client.get(
        threadPath(unknownConversationId, unknownRootId),
      );
      expect(unknownGet.status).toBe(404);
      expect(unknownGet.json<ApiErrorBody>().error.code).toBe("channel_not_found");
      const unknownMessages = await bob.client.get(
        `/api/conversations/${unknownConversationId}/messages`,
      );
      expect(unknownMessages.status).toBe(404);

      // Unauthenticated callers are rejected before any Thread read or write.
      const anonymous = app.client();
      for (const path of [
        threadPath(publicRoom.channel.id, publicRoot.message.id),
        threadPath(privateRoom.channel.id, privateRoot.message.id),
        threadPath(unknownConversationId, unknownRootId),
      ]) {
        const get = await anonymous.get(path);
        expect(get.status, `anonymous GET ${path}`).toBe(401);
        expect(get.json<ApiErrorBody>().error.code).toBe("unauthenticated");
        expect(get.bodyText).not.toMatch(/PUBLIC_|PRIVATE_/);
      }
      const anonymousNoOrigin = await anonymous.post(
        repliesPath(publicRoom.channel.id, publicRoot.message.id),
        {
          json: { body: "SHOULD_NOT_EXIST", clientMessageId: uniqueClientMessageId() },
          origin: null,
        },
      );
      expect(anonymousNoOrigin.status).toBe(403);
      expect(anonymousNoOrigin.json<ApiErrorBody>().error.code).toBe("origin_not_allowed");
      expect(anonymousNoOrigin.headers.get("access-control-allow-origin")).toBeNull();
      const anonymousWithOrigin = await postReply(
        anonymous,
        publicRoom.channel.id,
        publicRoot.message.id,
        { body: "SHOULD_NOT_EXIST" },
      );
      expect(anonymousWithOrigin.status).toBe(401);
      expect(anonymousWithOrigin.json<ApiErrorBody>().error.code).toBe("unauthenticated");
      expect(anonymousWithOrigin.bodyText).not.toContain("SHOULD_NOT_EXIST");

      // A public Channel non-member gets the established 403 member-required response.
      for (const [label, response] of [
        [
          "GET",
          await bob.client.get(threadPath(publicRoom.channel.id, publicRoot.message.id)),
        ],
        [
          "POST",
          await postReply(bob.client, publicRoom.channel.id, publicRoot.message.id, {
            body: "BOB_SHOULD_NOT_REPLY",
          }),
        ],
      ] as const) {
        expect(response.status, `bob public ${label}`).toBe(403);
        expect(response.json<ApiErrorBody>().error.code, `bob public ${label}`).toBe(
          "channel_member_required",
        );
        expect(response.bodyText).not.toMatch(/PUBLIC_ROOT_TEXT|PUBLIC_REPLY_TEXT|BOB_SHOULD_NOT_REPLY/);
      }

      // Unknown Conversations and private Channels to non-members are byte-identical not-found,
      // including for Admins: an Admin gains no private-Channel override.
      for (const [client, label] of [
        [bob.client, "member"],
        [admin.client, "admin"],
      ] as const) {
        const privateGet = await client.get(
          threadPath(privateRoom.channel.id, privateRoot.message.id),
        );
        expect(privateGet.status, `${label} private GET`).toBe(404);
        expect(privateGet.bodyText, `${label} private GET`).toBe(unknownGet.bodyText);
        expect(privateGet.bodyText).toBe(unknownMessages.bodyText);
        expect(privateGet.bodyText).not.toMatch(/PRIVATE_ROOT_TEXT/);
        const privatePost = await postReply(
          client,
          privateRoom.channel.id,
          privateRoot.message.id,
          { body: "PRIVATE_SHOULD_NOT_REPLY" },
        );
        expect(privatePost.status, `${label} private POST`).toBe(404);
        expect(privatePost.bodyText, `${label} private POST`).toBe(unknownGet.bodyText);
        expect(privatePost.bodyText).not.toMatch(/PRIVATE_ROOT_TEXT|PRIVATE_SHOULD_NOT_REPLY/);
      }

      // Bob joins the public Channel; now root validation applies to his Thread reads and sends.
      expect((await bob.client.post(`/api/channels/${publicRoom.channel.id}/join`)).status).toBe(200);
      const bobThread = await fetchThread(
        bob.client,
        publicRoom.channel.id,
        publicRoot.message.id,
      );
      expect(bobThread.replies.map((reply) => reply.body)).toEqual(["PUBLIC_REPLY_TEXT"]);

      // Unknown root, a Reply ID, and a root from another Conversation are all the same 404 thread_not_found.
      const secondRoom = await createChannel(bob.client, {
        slug: "thread-second-room",
        visibility: "public",
      });
      const secondRoot = await sendMessage(bob.client, secondRoom.channel.id, {
        body: "SECOND_ROOM_ROOT_TEXT",
      });
      const foreignRoot = await sendMessage(alice.client, privateRoom.channel.id, {
        body: "ALICE_PRIVATE_ROOT_TEXT",
      });
      const invalidRootTargets = [
        { label: "unknown root", rootId: unknownRootId },
        { label: "Reply as root", rootId: publicReply.message.id },
        { label: "root from another Conversation", rootId: secondRoot.message.id },
        { label: "private root from another Conversation", rootId: foreignRoot.message.id },
      ] as const;
      const unknownRootGet = await bob.client.get(
        threadPath(publicRoom.channel.id, unknownRootId),
      );
      expect(unknownRootGet.status).toBe(404);
      expect(unknownRootGet.json<ApiErrorBody>().error.code).toBe("thread_not_found");
      const unknownRootPost = await postReply(
        bob.client,
        publicRoom.channel.id,
        unknownRootId,
        { body: "INVALID_ROOT_REPLY" },
      );
      expect(unknownRootPost.status).toBe(404);
      expect(unknownRootPost.json<ApiErrorBody>().error.code).toBe("thread_not_found");
      expect(unknownRootPost.bodyText).not.toContain("INVALID_ROOT_REPLY");
      for (const { label, rootId } of invalidRootTargets) {
        const get = await bob.client.get(threadPath(publicRoom.channel.id, rootId));
        expect(get.status, `${label} GET`).toBe(404);
        expect(get.bodyText, `${label} GET`).toBe(unknownRootGet.bodyText);
        expect(get.bodyText, `${label} GET`).not.toContain("SECOND_ROOM_ROOT_TEXT");
        const post = await postReply(bob.client, publicRoom.channel.id, rootId, {
          body: "INVALID_ROOT_REPLY",
        });
        expect(post.status, `${label} POST`).toBe(404);
        expect(post.bodyText, `${label} POST`).toBe(unknownRootPost.bodyText);
        expect(post.bodyText, `${label} POST`).not.toContain("INVALID_ROOT_REPLY");
      }

      // The cross-Conversation attempt created nothing anywhere.
      expect(
        (await fetchThread(bob.client, secondRoom.channel.id, secondRoot.message.id)).replies,
      ).toEqual([]);
      const publicAfterRejections = await fetchThread(
        bob.client,
        publicRoom.channel.id,
        publicRoot.message.id,
      );
      expect(publicAfterRejections.replyCount).toBe(1);
      expect(publicAfterRejections.latestSequence).toBe(2);

      // Admins can only participate in a public Channel after joining like any Member.
      const adminBeforeJoin = await admin.client.get(
        threadPath(publicRoom.channel.id, publicRoot.message.id),
      );
      expect(adminBeforeJoin.status).toBe(403);
      expect(adminBeforeJoin.json<ApiErrorBody>().error.code).toBe("channel_member_required");
      expect((await admin.client.post(`/api/channels/${publicRoom.channel.id}/join`)).status).toBe(200);
      expect(
        (await admin.client.get(threadPath(publicRoom.channel.id, publicRoot.message.id))).status,
      ).toBe(200);
      const adminReply = await sendReply(
        admin.client,
        publicRoom.channel.id,
        publicRoot.message.id,
        { body: "Admin joined reply" },
      );
      expect(adminReply.message.sequence).toBe(3);
      expect(adminReply.thread.replyCount).toBe(2);
      // Private Channel access remains denied to the Admin.
      expect(
        (await admin.client.get(threadPath(privateRoom.channel.id, privateRoot.message.id))).status,
      ).toBe(404);

      // Deactivated Members lose Thread access immediately, even with a previously valid cookie.
      expect(
        (
          await admin.client.patch(`/api/admin/members/${bobSession.user.id}`, {
            json: { status: "deactivated" },
          })
        ).status,
      ).toBe(200);
      expect(
        (await bob.client.get(threadPath(publicRoom.channel.id, publicRoot.message.id))).status,
      ).toBe(401);
      expect(
        (
          await postReply(bob.client, publicRoom.channel.id, publicRoot.message.id, {
            body: "DEACTIVATED_REPLY",
          })
        ).status,
      ).toBe(401);
    });
  });

  it("bounds Thread methods, paths, and JSON bodies", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const room = await createChannel(admin.client, { slug: "thread-paths", visibility: "public" });
      const root = await sendMessage(admin.client, room.channel.id, { body: "Root for path tests" });
      const thread = threadPath(room.channel.id, root.message.id);
      const replies = repliesPath(room.channel.id, root.message.id);

      for (const method of ["PUT", "PATCH", "DELETE"] as const) {
        const wrongThread = await admin.client.request(method, thread, { json: {} });
        expect(wrongThread.status, `thread ${method}`).toBe(405);
        expect(wrongThread.headers.get("allow"), `thread ${method}`).toBe("GET");
        expect(wrongThread.json<ApiErrorBody>().error.code).toBe("method_not_allowed");
      }
      const postThread = await admin.client.post(thread, { json: { body: "No" } });
      expect(postThread.status).toBe(405);
      expect(postThread.headers.get("allow")).toBe("GET");
      for (const method of ["GET", "PUT", "PATCH", "DELETE"] as const) {
        const wrongReplies =
          method === "GET"
            ? await admin.client.get(replies)
            : await admin.client.request(method, replies, { json: {} });
        expect(wrongReplies.status, `replies ${method}`).toBe(405);
        expect(wrongReplies.headers.get("allow"), `replies ${method}`).toBe("POST");
        expect(wrongReplies.json<ApiErrorBody>().error.code).toBe("method_not_allowed");
      }

      for (const badPath of [
        `/api/conversations/${room.channel.id}/threads`,
        `/api/conversations/${room.channel.id}/threads/${root.message.id}/extra`,
        `/api/conversations/${room.channel.id}/threads/${root.message.id}/replies/extra`,
        `/api/conversations/${room.channel.id}/threads//replies`,
        `/api/conversations/%2F/threads/${root.message.id}`,
        `/api/conversations/%E0%A4%A/threads/${root.message.id}`,
        `/api/conversations/${room.channel.id}/threads/%E0%A4%A`,
        `/api/conversations/${room.channel.id}/threads/${root.message.id}/replies/`,
      ]) {
        const bad = await admin.client.get(badPath);
        expect(bad.status, badPath).toBe(404);
        expect(bad.json<ApiErrorBody>().error.code, badPath).toBe("not_found");
      }

      // Invalid pagination parameters and bodies produce structured errors without echoing values.
      for (const query of [
        `?before=abc`,
        `?before=0`,
        `?limit=0`,
        `?limit=abc`,
        `?before=abc&limit=0`,
      ]) {
        const rejected = await admin.client.get(`${thread}${query}`);
        expect(rejected.status, query).toBe(422);
        expect(rejected.json<ApiErrorBody>().error.code, query).toBe("validation_failed");
      }
      const malformed = await admin.client.post(replies, {
        body: "{not json",
        headers: { "content-type": "application/json" },
      });
      expect(malformed.status).toBe(400);
      expect(malformed.json<ApiErrorBody>().error.code).toBe("invalid_json");
      const arrayBody = await admin.client.post(replies, { json: ["not", "an", "object"] });
      expect(arrayBody.status).toBe(400);
      const oversized = await admin.client.post(replies, {
        body: JSON.stringify({
          body: "x".repeat(200_000),
          clientMessageId: uniqueClientMessageId(),
        }),
        headers: { "content-type": "application/json" },
      });
      expect(oversized.status).toBe(413);
      expect(oversized.json<ApiErrorBody>().error.code).toBe("payload_too_large");
    });
  });

  it("keeps a Tombstoned root's Thread readable with its Replies while rejecting new Replies, edits, and deletes", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await joinViaInvite(app, admin.client, {
        email: "alice-tombstone-thread@example.test",
        handle: "alice-tombstone-thread",
        displayName: "Alice Tombstone Thread",
      });
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-tombstone-thread@example.test",
        handle: "bob-tombstone-thread",
        displayName: "Bob Tombstone Thread",
      });
      const room = await createChannel(alice.client, {
        slug: "tombstoned-thread-root",
        visibility: "public",
      });
      expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);

      const root = await sendMessage(alice.client, room.channel.id, {
        body: "Root that will be tombstoned",
      });
      const first = await sendReply(bob.client, room.channel.id, root.message.id, {
        body: "First reply that survives",
      });
      const second = await sendReply(alice.client, room.channel.id, root.message.id, {
        body: "Second reply that survives",
      });

      // Deleting the root keeps its Replies and current Thread metadata on the Tombstone.
      const deletedRoot = await deleteMessage(alice.client, root.message.id);
      expect(deletedRoot.message.body).toBe("");
      expect(deletedRoot.message.deletedAt).not.toBeNull();
      expect(deletedRoot.message.thread).toEqual({
        replyCount: 2,
        lastReplyAt: second.message.createdAt,
        lastReplyAuthor: second.message.author,
        version: 2,
      });

      // The Thread stays readable: root Tombstone first, then Replies newest-first from the API.
      const thread = await fetchThread(bob.client, room.channel.id, root.message.id);
      expect(thread.response.status).toBe(200);
      expect(thread.root).toEqual(deletedRoot.message);
      expect(thread.replies).toEqual([second.message, first.message]);
      expect(thread.replyCount).toBe(2);
      expect(thread.latestSequence).toBe(3);
      expect(thread.response.bodyText).not.toContain("Root that will be tombstoned");

      // A Tombstoned root rejects new Replies, edits, and a second delete without consuming a sequence.
      const rejectedReply = await postReply(bob.client, room.channel.id, root.message.id, {
        body: "REPLY_TO_TOMBSTONED_ROOT",
      });
      expect(rejectedReply.status).toBe(409);
      expect(rejectedReply.json<ApiErrorBody>().error.code).toBe("message_deleted");
      expect(rejectedReply.bodyText).not.toContain("REPLY_TO_TOMBSTONED_ROOT");
      // A compatible replay of a Reply that already exists is not a new Reply: it still
      // returns the original Reply (and current root metadata) without consuming a sequence.
      const replayFirst = await postReply(bob.client, room.channel.id, root.message.id, {
        body: "First reply that survives",
        clientMessageId: first.message.clientMessageId,
      });
      expect(replayFirst.status).toBe(200);
      expect(replayFirst.json<SendReplyResponse>().message).toEqual(first.message);
      expect(replayFirst.json<SendReplyResponse>().thread.replyCount).toBe(2);
      const rejectedEdit = await patchMessage(alice.client, root.message.id, {
        body: "RESURRECT_ROOT",
      });
      expect(rejectedEdit.status).toBe(409);
      expect(rejectedEdit.json<ApiErrorBody>().error.code).toBe("message_deleted");
      const rejectedDelete = await requestDeleteMessage(alice.client, root.message.id);
      expect(rejectedDelete.status).toBe(409);
      expect(rejectedDelete.json<ApiErrorBody>().error.code).toBe("message_deleted");

      const afterRejections = await fetchThread(bob.client, room.channel.id, root.message.id);
      expect(afterRejections.root).toEqual(deletedRoot.message);
      expect(afterRejections.replies).toEqual([second.message, first.message]);
      expect(afterRejections.latestSequence).toBe(3);

      // Deleting Replies within a Tombstoned root's Thread still updates Thread metadata.
      const deletedSecond = await deleteMessage(alice.client, second.message.id);
      expect(deletedSecond.message.body).toBe("");
      const afterSecond = await fetchThread(bob.client, room.channel.id, root.message.id);
      expect(afterSecond.root.thread).toEqual({
        replyCount: 1,
        lastReplyAt: first.message.createdAt,
        lastReplyAuthor: first.message.author,
        version: 3,
      });
      expect(afterSecond.replies).toEqual([deletedSecond.message, first.message]);
      expect(afterSecond.replyCount).toBe(1);
      // A Tombstoned Reply rejects edits and a second delete but remains readable in place.
      const editDeletedReply = await patchMessage(alice.client, second.message.id, {
        body: "EDIT_DELETED_REPLY",
      });
      expect(editDeletedReply.status).toBe(409);
      expect(editDeletedReply.json<ApiErrorBody>().error.code).toBe("message_deleted");
      const deleteDeletedReply = await requestDeleteMessage(alice.client, second.message.id);
      expect(deleteDeletedReply.status).toBe(409);
      expect(deleteDeletedReply.json<ApiErrorBody>().error.code).toBe("message_deleted");

      // The root author still cannot delete another author's Reply in the Thread.
      const aliceDeleteFirst = await requestDeleteMessage(alice.client, first.message.id);
      expect(aliceDeleteFirst.status).toBe(403);
      expect(aliceDeleteFirst.json<ApiErrorBody>().error.code).toBe("not_message_author");

      const deletedFirst = await deleteMessage(bob.client, first.message.id);
      const afterFirst = await fetchThread(alice.client, room.channel.id, root.message.id);
      expect(afterFirst.root.thread).toEqual({
        replyCount: 0,
        lastReplyAt: null,
        lastReplyAuthor: null,
        version: 4,
      });
      expect(afterFirst.replies).toEqual([deletedSecond.message, deletedFirst.message]);
      expect(afterFirst.replyCount).toBe(0);
    });
  });
});

describe("Reply validation and bounds", () => {
  it("enforces body and client-key rules, the 10,000-code-point boundary, Origin, and JSON bounds", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const room = await createChannel(admin.client, { slug: "thread-validation", visibility: "public" });
      const channelId = room.channel.id;
      const root = await sendMessage(admin.client, channelId, { body: "Validation root" });
      const replies = repliesPath(channelId, root.message.id);

      // Empty and whitespace-only Reply text is rejected until Attachments exist.
      for (const body of ["", "   ", " \n\t ", "\u00a0\u00a0"]) {
        const rejected = await postReply(admin.client, channelId, root.message.id, { body });
        expect(rejected.status, JSON.stringify(body)).toBe(422);
        expect(rejected.json<ApiErrorBody>().error.code).toBe("validation_failed");
        expect(Object.keys(rejected.json<ApiErrorBody>().error.fields ?? {})).toEqual(["body"]);
        expect(rejected.json<ApiErrorBody>().error.fields?.body).toMatch(/enter a message/i);
      }

      // Missing and malformed fields report per-field errors without echoing values.
      const missing = await admin.client.post(replies, { json: {} });
      expect(missing.status).toBe(422);
      expect(Object.keys(missing.json<ApiErrorBody>().error.fields ?? {}).sort()).toEqual([
        "body",
        "clientMessageId",
      ]);
      for (const clientMessageId of ["", "   ", "bad key", "bad/slash", "x".repeat(129)]) {
        const rejected = await admin.client.post(replies, {
          json: { body: "Hello thread", clientMessageId },
        });
        expect(rejected.status, JSON.stringify(clientMessageId)).toBe(422);
        expect(Object.keys(rejected.json<ApiErrorBody>().error.fields ?? {})).toEqual([
          "clientMessageId",
        ]);
        expect(rejected.bodyText).not.toContain("Hello thread");
      }
      const nonStringBody = await admin.client.post(replies, {
        json: { body: 42, clientMessageId: uniqueClientMessageId() },
      });
      expect(nonStringBody.status).toBe(422);
      expect(Object.keys(nonStringBody.json<ApiErrorBody>().error.fields ?? {})).toEqual(["body"]);

      // A body root reference is rejected explicitly, never silently ignored;
      // Attachment IDs are validated and claimed separately.
      const unsupported = await postReply(admin.client, channelId, root.message.id, {
        body: "Unsupported fields",
        extraFields: { rootMessageId: "msg_other_root", attachmentIds: ["att_1"] },
      });
      expect(unsupported.status).toBe(422);
      expect(Object.keys(unsupported.json<ApiErrorBody>().error.fields ?? {})).toEqual([
        "rootMessageId",
      ]);
      expect(unsupported.bodyText).not.toContain("msg_other_root");
      expect(unsupported.bodyText).not.toContain("Unsupported fields");

      // Origin is required on Reply sends, checked before authentication, and adds no CORS headers.
      for (const origin of [null, "http://evil.example", "null", `${app.baseUrl}:1`]) {
        const rejected = await postReply(admin.client, channelId, root.message.id, {
          body: "Origin blocked reply",
          origin,
        });
        expect(rejected.status, String(origin)).toBe(403);
        expect(rejected.json<ApiErrorBody>().error.code, String(origin)).toBe("origin_not_allowed");
        expect(rejected.headers.get("access-control-allow-origin")).toBeNull();
        expect(rejected.bodyText).not.toContain("Origin blocked reply");
      }

      // The 10,000-code-point boundary: ASCII and astral emoji both count by code point.
      const asciiLimit = "a".repeat(10_000);
      const asciiReply = await sendReply(admin.client, channelId, root.message.id, { body: asciiLimit });
      expect(asciiReply.message.sequence).toBe(2);
      expect(asciiReply.message.body).toBe(asciiLimit);
      const emojiLimit = "🙂".repeat(10_000);
      const emojiReply = await sendReply(admin.client, channelId, root.message.id, { body: emojiLimit });
      expect(emojiReply.message.sequence).toBe(3);
      expect(emojiReply.message.body).toBe(emojiLimit);
      expect(Array.from(emojiReply.message.body)).toHaveLength(10_000);

      const overCanary = "CANARY_OVER_LIMIT_" + "b".repeat(10_000);
      const overAscii = await postReply(admin.client, channelId, root.message.id, { body: overCanary });
      expect(overAscii.status).toBe(422);
      expect(overAscii.json<ApiErrorBody>().error.fields?.body).toMatch(/10,000/);
      expect(overAscii.bodyText).not.toContain("CANARY_OVER_LIMIT_");
      const overEmoji = await postReply(admin.client, channelId, root.message.id, {
        body: "🙂".repeat(10_001),
      });
      expect(overEmoji.status).toBe(422);
      expect(overEmoji.json<ApiErrorBody>().error.fields?.body).toMatch(/10,000/);

      // Raw source text is preserved, including surrounding spaces and newlines.
      const padded = await sendReply(admin.client, channelId, root.message.id, {
        body: "  padded reply\nline  ",
      });
      expect(padded.message.sequence).toBe(4);
      expect(padded.message.body).toBe("  padded reply\nline  ");

      // Rejected Replies created nothing and consumed no sequence.
      const thread = await fetchThread(admin.client, channelId, root.message.id);
      expect(thread.replies.map((reply) => reply.sequence)).toEqual([4, 3, 2]);
      expect(thread.replies.map((reply) => reply.body)).toEqual([
        "  padded reply\nline  ",
        emojiLimit,
        asciiLimit,
      ]);
      expect(thread.latestSequence).toBe(4);
    });
  });
});

describe("Idempotent Replies", () => {
  it("replays matching retries with current Thread metadata and rejects key reuse across body, root, and Conversation", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-thread-idempotent@example.test",
        handle: "bob-thread-idempotent",
        displayName: "Bob Thread Idempotent",
      });
      const roomA = await createChannel(admin.client, { slug: "thread-idem-a", visibility: "public" });
      const roomB = await createChannel(admin.client, { slug: "thread-idem-b", visibility: "public" });
      expect((await bob.client.post(`/api/channels/${roomA.channel.id}/join`)).status).toBe(200);
      const rootA1 = await sendMessage(admin.client, roomA.channel.id, { body: "Root A1" });
      const rootA2 = await sendMessage(admin.client, roomA.channel.id, { body: "Root A2" });
      const rootB1 = await sendMessage(admin.client, roomB.channel.id, { body: "Root B1" });

      const key = uniqueClientMessageId();
      const body = "Idempotent reply";
      const first = await sendReply(admin.client, roomA.channel.id, rootA1.message.id, {
        body,
        clientMessageId: key,
      });
      expect(first.message.sequence).toBe(3);
      expect(first.thread.replyCount).toBe(1);

      // A later Reply advances the root metadata; retrying the original key still returns its original Reply.
      const second = await sendReply(bob.client, roomA.channel.id, rootA1.message.id, {
        body: "Second reply before retry",
      });
      expect(second.message.sequence).toBe(4);
      expect(second.thread.replyCount).toBe(2);
      const retry = await postReply(admin.client, roomA.channel.id, rootA1.message.id, {
        body,
        clientMessageId: key,
      });
      expect(retry.status).toBe(200);
      expect(retry.headers.get("cache-control")).toBe("no-store");
      expect(Object.keys(retry.json<object>()).sort()).toEqual(["message", "thread"]);
      const retryBody = retry.json<SendReplyResponse>();
      expect(retryBody.message).toEqual(first.message);
      expect(retryBody.thread).toEqual(second.thread);
      expect(retryBody.message.sequence).toBe(3);
      const threadAfterRetry = await fetchThread(admin.client, roomA.channel.id, rootA1.message.id);
      expect(threadAfterRetry.replies.map((reply) => reply.sequence)).toEqual([4, 3]);

      // Reusing the key for a different body, root, or Conversation is a conflict, not a replay.
      const conflictBody = await postReply(admin.client, roomA.channel.id, rootA1.message.id, {
        body: "Different reply body",
        clientMessageId: key,
      });
      expect(conflictBody.status).toBe(409);
      expect(conflictBody.json<ApiErrorBody>().error.code).toBe("client_message_id_conflict");
      expect(conflictBody.bodyText).not.toContain("Different reply body");
      expect(conflictBody.bodyText).not.toContain(body);
      const whitespaceConflict = await postReply(admin.client, roomA.channel.id, rootA1.message.id, {
        body: `${body} `,
        clientMessageId: key,
      });
      expect(whitespaceConflict.status).toBe(409);
      const differentRoot = await postReply(admin.client, roomA.channel.id, rootA2.message.id, {
        body,
        clientMessageId: key,
      });
      expect(differentRoot.status).toBe(409);
      expect(differentRoot.json<ApiErrorBody>().error.code).toBe("client_message_id_conflict");
      const differentConversation = await postReply(admin.client, roomB.channel.id, rootB1.message.id, {
        body,
        clientMessageId: key,
      });
      expect(differentConversation.status).toBe(409);
      expect(differentConversation.json<ApiErrorBody>().error.code).toBe(
        "client_message_id_conflict",
      );
      // A key first stored on a Reply cannot be reused for a root Message, and vice versa.
      const rootReuse = await postMessage(admin.client, roomA.channel.id, {
        body,
        clientMessageId: key,
      });
      expect(rootReuse.status).toBe(409);
      expect(rootReuse.json<ApiErrorBody>().error.code).toBe("client_message_id_conflict");
      const rootKey = uniqueClientMessageId();
      const rootWithKey = await sendMessage(admin.client, roomA.channel.id, {
        body: "Root with key",
        clientMessageId: rootKey,
      });
      expect(rootWithKey.message.sequence).toBe(5);
      const replyReusingRootKey = await postReply(admin.client, roomA.channel.id, rootA1.message.id, {
        body: "Root with key",
        clientMessageId: rootKey,
      });
      expect(replyReusingRootKey.status).toBe(409);

      // No conflicting attempt consumed a sequence or created a Reply in another Thread.
      expect((await fetchThread(admin.client, roomA.channel.id, rootA1.message.id)).replies.map(
        (reply) => reply.body,
      )).toEqual(["Second reply before retry", body]);
      expect((await fetchThread(admin.client, roomA.channel.id, rootA2.message.id)).replies).toEqual([]);
      expect((await fetchThread(admin.client, roomB.channel.id, rootB1.message.id)).replies).toEqual([]);
      expect((await fetchThread(bob.client, roomA.channel.id, rootA1.message.id)).latestSequence).toBe(5);

      // Idempotency is per author: Bob can reuse the same client key for his own Reply.
      const bobFirst = await sendReply(bob.client, roomA.channel.id, rootA1.message.id, {
        body: "Bob same key",
        clientMessageId: key,
      });
      expect(bobFirst.message.sequence).toBe(6);
      expect(bobFirst.message.id).not.toBe(first.message.id);
      const bobRetry = await postReply(bob.client, roomA.channel.id, rootA1.message.id, {
        body: "Bob same key",
        clientMessageId: key,
      });
      expect(bobRetry.status).toBe(200);
      expect(bobRetry.json<SendReplyResponse>().message).toEqual(bobFirst.message);

      // Replaying the original root send returns the root with its current Thread metadata.
      const rootRetry = await postMessage(admin.client, roomA.channel.id, {
        body: "Root A1",
        clientMessageId: rootA1.message.clientMessageId,
      });
      expect(rootRetry.status).toBe(200);
      // Admin is the root author at sequence 1; Bob's two Replies (4 and 6) are
      // Unread for Admin while Admin's own Reply (3) is excluded.
      expect(rootRetry.json<SendMessageResponse>().message).toEqual({
        ...rootA1.message,
        thread: {
          replyCount: 3,
          lastReplyAt: bobFirst.message.createdAt,
          lastReplyAuthor: bobFirst.message.author,
          version: 3,
        },
        unreadReplyCount: 2,
      });
    });
  });

  it("serializes concurrent Replies and racing retries in one sequence space", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-thread-race@example.test",
        handle: "bob-thread-race",
        displayName: "Bob Thread Race",
      });
      const room = await createChannel(admin.client, { slug: "thread-race", visibility: "public" });
      expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);
      const root = await sendMessage(admin.client, room.channel.id, { body: "Race root" });

      // Concurrent Replies from two Members get distinct monotonic sequences.
      const adminBodies = ["ar1", "ar2", "ar3"];
      const bobBodies = ["br1", "br2"];
      const created = await Promise.all([
        ...adminBodies.map((body) =>
          sendReply(admin.client, room.channel.id, root.message.id, { body }),
        ),
        ...bobBodies.map((body) =>
          sendReply(bob.client, room.channel.id, root.message.id, { body }),
        ),
      ]);
      expect(created).toHaveLength(5);
      expect(created.map((entry) => entry.message.sequence).sort((a, b) => a - b)).toEqual([
        2, 3, 4, 5, 6,
      ]);
      expect(new Set(created.map((entry) => entry.message.id)).size).toBe(5);
      const threadAfterConcurrent = await fetchThread(admin.client, room.channel.id, root.message.id);
      expect(threadAfterConcurrent.replyCount).toBe(5);
      expect(threadAfterConcurrent.latestSequence).toBe(6);
      expect(threadAfterConcurrent.root.thread?.replyCount).toBe(5);

      // Racing identical retries create one Reply (one 201, the rest 200) and consume one sequence.
      const sameKey = uniqueClientMessageId();
      const sameBody = "Race reply same key";
      const sameKeyResponses = await Promise.all(
        Array.from({ length: 4 }, () =>
          postReply(admin.client, room.channel.id, root.message.id, {
            body: sameBody,
            clientMessageId: sameKey,
          }),
        ),
      );
      expect(sameKeyResponses.map((response) => response.status).sort()).toEqual([200, 200, 200, 201]);
      const sameKeyBodies = sameKeyResponses.map(
        (response) => response.json<SendReplyResponse>().message,
      );
      for (const message of sameKeyBodies) {
        expect(message).toEqual(sameKeyBodies[0]);
      }
      expect(sameKeyBodies[0]?.sequence).toBe(7);

      // Racing conflicting payloads for one key: one winner with 201, one 409.
      const conflictKey = uniqueClientMessageId();
      const conflictResponses = await Promise.all([
        postReply(admin.client, room.channel.id, root.message.id, {
          body: "Conflict alpha",
          clientMessageId: conflictKey,
        }),
        postReply(admin.client, room.channel.id, root.message.id, {
          body: "Conflict beta",
          clientMessageId: conflictKey,
        }),
      ]);
      expect(conflictResponses.map((response) => response.status).sort()).toEqual([201, 409]);
      const winner = conflictResponses.find((response) => response.status === 201)!;
      const loser = conflictResponses.find((response) => response.status === 409)!;
      expect(winner.json<SendReplyResponse>().message.sequence).toBe(8);
      expect(loser.json<ApiErrorBody>().error.code).toBe("client_message_id_conflict");

      const finalThread = await fetchThread(admin.client, room.channel.id, root.message.id);
      expect(finalThread.replies.map((reply) => reply.sequence)).toEqual([8, 7, 6, 5, 4, 3, 2]);
      expect(finalThread.replies.filter((reply) => reply.body === sameBody)).toHaveLength(1);
      expect(finalThread.replyCount).toBe(7);
      expect(finalThread.latestSequence).toBe(8);
      expect(finalThread.root.thread).toEqual({
        replyCount: 7,
        lastReplyAt: winner.json<SendReplyResponse>().message.createdAt,
        lastReplyAuthor: winner.json<SendReplyResponse>().message.author,
        version: 7,
      });
    });
  });
});

describe("Thread pagination and ordering", () => {
  it("pages older Replies by stable sequence cursor without gaps or duplicates while root pagination stays root-only", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const room = await createChannel(admin.client, { slug: "thread-paged", visibility: "public" });
      const channelId = room.channel.id;

      // Interleave roots and Replies so root and Reply sequences are non-contiguous.
      const root1 = await sendMessage(admin.client, channelId, { body: "root-1" });
      const r1 = await sendReply(admin.client, channelId, root1.message.id, { body: "r1" });
      const root2 = await sendMessage(admin.client, channelId, { body: "root-2" });
      const r2 = await sendReply(admin.client, channelId, root1.message.id, { body: "r2" });
      const root3 = await sendMessage(admin.client, channelId, { body: "root-3" });
      const r3 = await sendReply(admin.client, channelId, root1.message.id, { body: "r3" });
      const r4 = await sendReply(admin.client, channelId, root1.message.id, { body: "r4" });
      const r5 = await sendReply(admin.client, channelId, root1.message.id, { body: "r5" });
      expect(
        [root1, r1, root2, r2, root3, r3, r4, r5].map((entry) => entry.message.sequence),
      ).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

      const all = await fetchThread(admin.client, channelId, root1.message.id);
      expect(all.replies.map((reply) => reply.body)).toEqual(["r5", "r4", "r3", "r2", "r1"]);
      expect(all.replies.map((reply) => reply.sequence)).toEqual([8, 7, 6, 4, 2]);
      expect(all.nextCursor).toBeNull();
      expect(all.replyCount).toBe(5);
      expect(all.latestSequence).toBe(8);
      expect(all.replies.every((reply) => reply.rootMessageId === root1.message.id)).toBe(true);
      expect(all.replies.every((reply) => reply.thread === null)).toBe(true);

      // Newest-first cursor pagination across non-contiguous Reply sequences.
      const pageOne = await fetchThread(admin.client, channelId, root1.message.id, { limit: 2 });
      expect(pageOne.replies.map((reply) => reply.body)).toEqual(["r5", "r4"]);
      expect(pageOne.nextCursor).toBe("7");
      const pageTwo = await fetchThread(admin.client, channelId, root1.message.id, {
        limit: 2,
        before: pageOne.nextCursor,
      });
      expect(pageTwo.replies.map((reply) => reply.body)).toEqual(["r3", "r2"]);
      expect(pageTwo.nextCursor).toBe("4");
      const pageThree = await fetchThread(admin.client, channelId, root1.message.id, {
        limit: 2,
        before: pageTwo.nextCursor,
      });
      expect(pageThree.replies.map((reply) => reply.body)).toEqual(["r1"]);
      expect(pageThree.nextCursor).toBeNull();
      const pagedSequences = [
        ...pageOne.replies,
        ...pageTwo.replies,
        ...pageThree.replies,
      ].map((reply) => reply.sequence);
      expect(pagedSequences).toEqual([8, 7, 6, 4, 2]);
      expect(new Set(pagedSequences).size).toBe(5);

      // A cursor stays stable when a newer Reply arrives between page requests.
      const firstBeforeNew = await fetchThread(admin.client, channelId, root1.message.id, {
        limit: 2,
      });
      expect(firstBeforeNew.nextCursor).toBe("7");
      const r6 = await sendReply(admin.client, channelId, root1.message.id, { body: "r6" });
      expect(r6.message.sequence).toBe(9);
      const olderAfterNew = await fetchThread(admin.client, channelId, root1.message.id, {
        limit: 2,
        before: firstBeforeNew.nextCursor,
      });
      expect(olderAfterNew.replies.map((reply) => reply.body)).toEqual(["r3", "r2"]);
      expect(olderAfterNew.nextCursor).toBe("4");
      const newestPage = await fetchThread(admin.client, channelId, root1.message.id, {
        limit: 2,
      });
      expect(newestPage.replies.map((reply) => reply.body)).toEqual(["r6", "r5"]);
      expect(newestPage.nextCursor).toBe("8");

      // Boundary cursors behave like the main timeline.
      const beforeOldest = await fetchThread(admin.client, channelId, root1.message.id, {
        before: 1,
      });
      expect(beforeOldest.replies).toEqual([]);
      expect(beforeOldest.nextCursor).toBeNull();
      const aboveNewest = await fetchThread(admin.client, channelId, root1.message.id, {
        before: 999,
      });
      expect(aboveNewest.replies.map((reply) => reply.body)).toEqual([
        "r6",
        "r5",
        "r4",
        "r3",
        "r2",
        "r1",
      ]);
      expect(aboveNewest.nextCursor).toBeNull();
      const limitOne = await fetchThread(admin.client, channelId, root1.message.id, { limit: 1 });
      expect(limitOne.replies.map((reply) => reply.body)).toEqual(["r6"]);

      // Replies in another Thread never leak into this Thread page.
      const otherReply = await sendReply(admin.client, channelId, root2.message.id, {
        body: "r-other",
      });
      expect(otherReply.message.sequence).toBe(10);
      const root1AfterOther = await fetchThread(admin.client, channelId, root1.message.id);
      expect(root1AfterOther.replies.map((reply) => reply.body)).toEqual([
        "r6",
        "r5",
        "r4",
        "r3",
        "r2",
        "r1",
      ]);
      expect(root1AfterOther.replyCount).toBe(6);
      const root2Thread = await fetchThread(admin.client, channelId, root2.message.id);
      expect(root2Thread.root.thread?.replyCount).toBe(1);
      expect(root2Thread.replies.map((reply) => reply.body)).toEqual(["r-other"]);

      // Main timeline pagination returns only roots, ordered by root sequence, with current Thread metadata.
      const rootsPage = await admin.client.get(`/api/conversations/${channelId}/messages?limit=2`);
      expect(rootsPage.status).toBe(200);
      const rootsBody = rootsPage.json<MessageListResponse>();
      expect(rootsBody.messages.map((message) => message.body)).toEqual(["root-3", "root-2"]);
      expect(rootsBody.messages.map((message) => message.sequence)).toEqual([5, 3]);
      expect(rootsBody.nextCursor).toBe("3");
      expect(rootsBody.latestSequence).toBe(10);
      expect(rootsBody.messages[0]?.thread).toEqual(EMPTY_THREAD);
      expect(rootsBody.messages[1]?.thread).toEqual({
        replyCount: 1,
        lastReplyAt: otherReply.message.createdAt,
        lastReplyAuthor: otherReply.message.author,
        version: 1,
      });
      const oldestRootPage = await admin.client.get(
        `/api/conversations/${channelId}/messages?limit=2&before=${rootsBody.nextCursor}`,
      );
      const oldestRoots = oldestRootPage.json<MessageListResponse>();
      expect(oldestRoots.messages.map((message) => message.body)).toEqual(["root-1"]);
      expect(oldestRoots.nextCursor).toBeNull();
      expect(oldestRoots.messages[0]?.thread).toEqual({
        replyCount: 6,
        lastReplyAt: r6.message.createdAt,
        lastReplyAuthor: r6.message.author,
        version: 6,
      });
    });
  });

  it("defaults to 50 per page, caps at 100, and traverses 105 Replies with no gaps or duplicates", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const room = await createChannel(admin.client, { slug: "thread-bulk", visibility: "public" });
      const root = await sendMessage(admin.client, room.channel.id, { body: "Bulk root" });
      const bodies = Array.from({ length: 105 }, (_value, index) => `reply-${index + 1}`);
      // Sequential sends keep the body-to-sequence mapping deterministic for page assertions.
      const sent = [];
      for (const body of bodies) {
        sent.push(await sendReply(admin.client, room.channel.id, root.message.id, { body }));
      }
      expect(sent.map((entry) => entry.message.sequence).sort((a, b) => a - b)).toEqual(
        Array.from({ length: 105 }, (_value, index) => index + 2),
      );

      // Default page size is 50, newest-first.
      const defaultPage = await fetchThread(admin.client, room.channel.id, root.message.id);
      expect(defaultPage.replies).toHaveLength(50);
      expect(defaultPage.replies[0]?.sequence).toBe(106);
      expect(defaultPage.replies[0]?.body).toBe("reply-105");
      expect(defaultPage.replies[49]?.sequence).toBe(57);
      expect(defaultPage.replies[49]?.body).toBe("reply-56");
      expect(defaultPage.nextCursor).toBe("57");
      const secondDefault = await fetchThread(admin.client, room.channel.id, root.message.id, {
        before: defaultPage.nextCursor,
      });
      expect(secondDefault.replies).toHaveLength(50);
      expect(secondDefault.replies[0]?.sequence).toBe(56);
      expect(secondDefault.replies[49]?.sequence).toBe(7);
      expect(secondDefault.nextCursor).toBe("7");
      const thirdDefault = await fetchThread(admin.client, room.channel.id, root.message.id, {
        before: secondDefault.nextCursor,
      });
      expect(thirdDefault.replies.map((reply) => reply.sequence)).toEqual([6, 5, 4, 3, 2]);
      expect(thirdDefault.nextCursor).toBeNull();
      const fullTraversal = [
        ...defaultPage.replies,
        ...secondDefault.replies,
        ...thirdDefault.replies,
      ].map((reply) => reply.sequence);
      expect(fullTraversal).toEqual(Array.from({ length: 105 }, (_value, index) => 106 - index));
      expect(new Set(fullTraversal).size).toBe(105);
      expect(defaultPage.replyCount).toBe(105);
      expect(defaultPage.root.thread?.replyCount).toBe(105);

      // limit=100 returns the maximum page; limit=101 is capped to the same page.
      const capped = await fetchThread(admin.client, room.channel.id, root.message.id, {
        limit: 101,
      });
      const maxPage = await fetchThread(admin.client, room.channel.id, root.message.id, {
        limit: 100,
      });
      expect(capped.replies.map((reply) => reply.sequence)).toEqual(
        maxPage.replies.map((reply) => reply.sequence),
      );
      expect(maxPage.replies).toHaveLength(100);
      expect(maxPage.replies[0]?.sequence).toBe(106);
      expect(maxPage.replies[99]?.sequence).toBe(7);
      expect(maxPage.nextCursor).toBe("7");
      const remaining = await fetchThread(admin.client, room.channel.id, root.message.id, {
        limit: 100,
        before: maxPage.nextCursor,
      });
      expect(remaining.replies.map((reply) => reply.sequence)).toEqual([6, 5, 4, 3, 2]);
      expect(remaining.nextCursor).toBeNull();
    });
  });
});

describe("Threads in DMs and Conversation activity", () => {
  it("supports Threads and Replies in DMs with participant-only access and Replies excluded from lastActivityAt", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-thread-dm@example.test",
        handle: "bob-thread-dm",
        displayName: "Bob Thread DM",
      });
      const carol = await joinViaInvite(app, admin.client, {
        email: "carol-thread-dm@example.test",
        handle: "carol-thread-dm",
        displayName: "Carol Thread DM",
      });
      const bobSession = bob.response.json<AuthSessionResponse>();
      const carolSession = carol.response.json<AuthSessionResponse>();
      expect(
        (
          await admin.client.patch(`/api/admin/members/${carolSession.user.id}`, {
            json: { role: "admin" },
          })
        ).status,
      ).toBe(200);

      const dmRoot = await sendDirectMessage(admin.client, bobSession.user.id, {
        body: "DM thread root",
      });
      const dmId = dmRoot.conversation.id;
      const rootId = dmRoot.message.id;
      expect(dmRoot.message.sequence).toBe(1);
      expect(dmRoot.message.thread).toEqual(EMPTY_THREAD);

      const readDmSummary = async (client: HttpClient) => {
        const response = await client.get("/api/conversations");
        expect(response.status).toBe(200);
        return response
          .json<ConversationListResponse>()
          .conversations.find((entry) => entry.id === dmId);
      };
      const beforeRepliesAdmin = await readDmSummary(admin.client);
      const beforeRepliesBob = await readDmSummary(bob.client);
      expect(beforeRepliesAdmin?.lastActivityAt).toBe(dmRoot.message.createdAt);
      expect(beforeRepliesBob?.lastActivityAt).toBe(dmRoot.message.createdAt);

      const bobReply = await sendReply(bob.client, dmId, rootId, { body: "Bob DM reply" });
      expect(bobReply.message.sequence).toBe(2);
      expect(bobReply.thread).toEqual({
        replyCount: 1,
        lastReplyAt: bobReply.message.createdAt,
        lastReplyAuthor: bobReply.message.author,
        version: 1,
      });
      const adminReply = await sendReply(admin.client, dmId, rootId, { body: "Admin DM reply" });
      expect(adminReply.message.sequence).toBe(3);
      expect(adminReply.thread.replyCount).toBe(2);

      // Both participants read the Thread; Replies stay out of the main timeline.
      const thread = await fetchThread(admin.client, dmId, rootId);
      expect(thread.root.thread).toEqual(adminReply.thread);
      expect(thread.replies.map((reply) => reply.body)).toEqual(["Admin DM reply", "Bob DM reply"]);
      expect(thread.replyCount).toBe(2);
      expect(thread.latestSequence).toBe(3);
      expect((await fetchThread(bob.client, dmId, rootId)).replies).toEqual(thread.replies);
      const dmTimeline = await bob.client.get(`/api/conversations/${dmId}/messages`);
      expect(dmTimeline.status).toBe(200);
      expect(dmTimeline.json<MessageListResponse>().messages).toEqual([thread.root]);
      expect(dmTimeline.json<MessageListResponse>().messages[0]?.thread?.replyCount).toBe(2);
      expect(dmTimeline.json<MessageListResponse>().latestSequence).toBe(3);

      // A non-participant Admin gets byte-identical not-found responses for DM Threads.
      const unknownConversation = "cnv_unknown_dm_thread";
      const unknownRoot = "msg_unknown_dm_thread_root";
      const unknownGet = await carol.client.get(threadPath(unknownConversation, unknownRoot));
      expect(unknownGet.status).toBe(404);
      expect(unknownGet.json<ApiErrorBody>().error.code).toBe("channel_not_found");
      const nonParticipantGet = await carol.client.get(threadPath(dmId, rootId));
      expect(nonParticipantGet.status).toBe(404);
      expect(nonParticipantGet.bodyText).toBe(unknownGet.bodyText);
      expect(nonParticipantGet.bodyText).not.toContain("DM thread root");
      expect(nonParticipantGet.bodyText).not.toContain("Bob DM reply");
      const nonParticipantPost = await postReply(carol.client, dmId, rootId, {
        body: "CAROL_SHOULD_NOT_REPLY",
      });
      expect(nonParticipantPost.status).toBe(404);
      expect(nonParticipantPost.bodyText).toBe(unknownGet.bodyText);
      expect(nonParticipantPost.bodyText).not.toContain("CAROL_SHOULD_NOT_REPLY");
      expect(await readDmSummary(carol.client)).toBeUndefined();

      // Replies never change Conversation lastActivityAt or DM ordering; new roots do.
      const afterRepliesAdmin = await readDmSummary(admin.client);
      const afterRepliesBob = await readDmSummary(bob.client);
      expect(afterRepliesAdmin?.lastActivityAt).toBe(dmRoot.message.createdAt);
      expect(afterRepliesBob?.lastActivityAt).toBe(dmRoot.message.createdAt);
      expect(afterRepliesAdmin?.unreadCount).toBe(0);
      expect(afterRepliesAdmin?.unreadMentionCount).toBe(0);
      expect(Object.keys(afterRepliesAdmin ?? {}).sort()).toEqual([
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

      // Create a second DM after the first DM's activity so ordering is unambiguous.
      await pollUntil(() => Date.now() > Date.parse(dmRoot.message.createdAt) + 1, {
        timeoutMs: 2_000,
        intervalMs: 5,
        description: "a later timestamp for the second DM",
      });
      const carolDm = await sendDirectMessage(admin.client, carolSession.user.id, {
        body: "Carol DM root",
      });
      const adminDms = async (): Promise<string[]> => {
        const response = await admin.client.get("/api/conversations");
        return response
          .json<ConversationListResponse>()
          .conversations.filter((entry) => entry.kind === "dm")
          .map((entry) => entry.id);
      };
      expect(await adminDms()).toEqual([carolDm.conversation.id, dmId]);

      // A Reply in the older DM leaves its lastActivityAt and DM order untouched.
      await pollUntil(() => Date.now() > Date.parse(carolDm.message.createdAt) + 1, {
        timeoutMs: 2_000,
        intervalMs: 5,
        description: "a later timestamp for the old DM reply",
      });
      const lateReply = await sendReply(bob.client, dmId, rootId, { body: "Late DM reply" });
      expect(lateReply.message.sequence).toBe(4);
      expect((await readDmSummary(admin.client))?.lastActivityAt).toBe(dmRoot.message.createdAt);
      expect((await readDmSummary(bob.client))?.lastActivityAt).toBe(dmRoot.message.createdAt);
      expect(await adminDms()).toEqual([carolDm.conversation.id, dmId]);

      // A new root Message in the older DM does advance lastActivityAt and reorders it.
      await pollUntil(() => Date.now() > Date.parse(lateReply.message.createdAt) + 1, {
        timeoutMs: 2_000,
        intervalMs: 5,
        description: "a later timestamp for the new DM root",
      });
      const secondDmRoot = await sendMessage(bob.client, dmId, { body: "DM second root" });
      expect(secondDmRoot.message.sequence).toBe(5);
      expect(secondDmRoot.message.thread).toEqual(EMPTY_THREAD);
      expect((await readDmSummary(admin.client))?.lastActivityAt).toBe(secondDmRoot.message.createdAt);
      expect(await adminDms()).toEqual([dmId, carolDm.conversation.id]);
      const finalTimeline = await admin.client.get(`/api/conversations/${dmId}/messages`);
      expect(finalTimeline.json<MessageListResponse>().messages.map((message) => message.sequence)).toEqual(
        [5, 1],
      );
      expect(finalTimeline.json<MessageListResponse>().messages[1]?.thread?.replyCount).toBe(3);
    });
  });
});

describe("Thread persistence and logging", () => {
  it("persists Threads, Replies, metadata, and idempotency across restarts", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "confab-threads-"));
    try {
      let channelId = "";
      let rootId = "";
      let threadBefore: ThreadResult | undefined;
      let firstReply: Message | undefined;
      let replyKey = "";
      let replyBody = "";
      const first = await startApp({ dataDir });
      try {
        const admin = await setupAdmin(first);
        const room = await createChannel(admin.client, {
          slug: "thread-persist",
          visibility: "public",
        });
        channelId = room.channel.id;
        const root = await sendMessage(admin.client, channelId, {
          body: "Persisted thread root",
        });
        rootId = root.message.id;
        replyKey = uniqueClientMessageId();
        replyBody = "Persisted reply";
        const sentReply = await sendReply(admin.client, channelId, rootId, {
          body: replyBody,
          clientMessageId: replyKey,
        });
        firstReply = sentReply.message;
        await sendReply(admin.client, channelId, rootId, { body: "Second persisted reply" });
        threadBefore = await fetchThread(admin.client, channelId, rootId);
        expect(threadBefore.replyCount).toBe(2);
        expect(threadBefore.latestSequence).toBe(3);
        expect(threadBefore.root.thread?.replyCount).toBe(2);
      } finally {
        await first.stop();
      }
      if (threadBefore === undefined || firstReply === undefined) {
        throw new Error("First app run did not record Thread state.");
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
        const threadAfter = await fetchThread(adminClient, channelId, rootId);
        expect(threadAfter.root).toEqual(threadBefore.root);
        expect(threadAfter.replies).toEqual(threadBefore.replies);
        expect(threadAfter.nextCursor).toBe(threadBefore.nextCursor);
        expect(threadAfter.replyCount).toBe(threadBefore.replyCount);
        expect(threadAfter.latestSequence).toBe(threadBefore.latestSequence);

        // The idempotency key persisted: a matching retry replays the original Reply with current metadata.
        const retry = await postReply(adminClient, channelId, rootId, {
          body: replyBody,
          clientMessageId: replyKey,
        });
        expect(retry.status).toBe(200);
        const retryBody = retry.json<SendReplyResponse>();
        expect(retryBody.message).toEqual(firstReply);
        expect(retryBody.thread.replyCount).toBe(2);
        expect(retryBody.thread.lastReplyAt).toBe(threadBefore.root.thread?.lastReplyAt);

        // Sequences continue across restarts and root Thread metadata updates.
        const next = await sendReply(adminClient, channelId, rootId, {
          body: "After restart reply",
        });
        expect(next.message.sequence).toBe(4);
        expect(next.thread.replyCount).toBe(3);
        const timeline = await adminClient.get(`/api/conversations/${channelId}/messages`);
        expect(timeline.status).toBe(200);
        const timelineBody = timeline.json<MessageListResponse>();
        expect(timelineBody.messages).toHaveLength(1);
        expect(timelineBody.messages[0]?.thread?.replyCount).toBe(3);
        expect(timelineBody.latestSequence).toBe(4);
      } finally {
        await second.stop();
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("logs Thread and Reply requests without Message bodies, client keys, session tokens, or emails", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const room = await createChannel(admin.client, { slug: "thread-logs", visibility: "public" });
      const rootBodyCanary = "THREAD_ROOT_BODY_CANARY_5d1e";
      const root = await sendMessage(admin.client, room.channel.id, { body: rootBodyCanary });
      const bodyCanary = "REPLY_BODY_CANARY_7c2a";
      const keyCanary = "REPLY_KEY_CANARY_3f9b";
      const sent = await sendReply(admin.client, room.channel.id, root.message.id, {
        body: bodyCanary,
        clientMessageId: keyCanary,
      });
      expect(sent.message.sequence).toBe(2);
      const sessionToken = admin.client.jar.get("confab_session");
      expect(sessionToken).toBeTruthy();

      type RequestLogEvent = { event?: string; method?: string; path?: string; status?: number };
      const parseEvents = (): RequestLogEvent[] =>
        app.logs.stdout.text
          .split(/\r?\n/)
          .filter((line) => line.length > 0)
          .map((line) => JSON.parse(line) as RequestLogEvent);
      const repliesPathname = repliesPath(room.channel.id, root.message.id);
      const threadPathname = threadPath(room.channel.id, root.message.id);
      await pollUntil(
        () =>
          parseEvents().find(
            (event) =>
              event.event === "request" &&
              event.method === "POST" &&
              event.path === repliesPathname &&
              event.status === 201,
          ),
        { timeoutMs: 5_000, intervalMs: 25, description: "the 201 Reply send request log" },
      );

      // A rejected overlong Reply is logged only as a status; neither body nor client key appears in logs.
      const rejectedCanary = "OVERSIZE_REPLY_CANARY_1a2b";
      const rejected = await postReply(admin.client, room.channel.id, root.message.id, {
        body: `${rejectedCanary}${"x".repeat(10_000)}`,
        clientMessageId: "REPLY_KEY_CANARY_REJECTED",
      });
      expect(rejected.status).toBe(422);
      expect(rejected.bodyText).not.toContain(rejectedCanary);
      await pollUntil(
        () =>
          parseEvents().find(
            (event) =>
              event.event === "request" &&
              event.method === "POST" &&
              event.path === repliesPathname &&
              event.status === 422,
          ),
        { timeoutMs: 5_000, intervalMs: 25, description: "the 422 Reply validation request log" },
      );

      const thread = await fetchThread(admin.client, room.channel.id, root.message.id);
      expect(thread.replyCount).toBe(1);
      await pollUntil(
        () =>
          parseEvents().find(
            (event) =>
              event.event === "request" &&
              event.method === "GET" &&
              event.path === threadPathname &&
              event.status === 200,
          ),
        { timeoutMs: 5_000, intervalMs: 25, description: "the 200 Thread read request log" },
      );

      for (const canary of [
        bodyCanary,
        keyCanary,
        rootBodyCanary,
        rejectedCanary,
        "REPLY_KEY_CANARY_REJECTED",
        ADMIN_INPUT.email,
        "admin-threads@example.test",
        sessionToken as string,
      ]) {
        expect(app.logs.stdout.text, `stdout leaked ${canary}`).not.toContain(canary);
        expect(app.logs.stderr.text, `stderr leaked ${canary}`).not.toContain(canary);
        expect(app.logs.combined.text, `combined logs leaked ${canary}`).not.toContain(canary);
      }
    });
  });

  it("enforces the shared per-Member messageSend rate limit on Thread Replies with 429 and Retry-After", async () => {
    await withApp(
      async (app) => {
        const admin = await setupAdmin(app);
        const bob = await joinViaInvite(app, admin.client, {
          email: "bob-thread-rate@example.test",
          handle: "bob-thread-rate",
          displayName: "Bob Thread Rate",
        });
        const room = await createChannel(admin.client, {
          slug: "thread-rate-room",
          visibility: "public",
        });
        expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);

        // 1st attempt: root Message; 2nd attempt: first Reply in that Thread.
        const root = await sendMessage(admin.client, room.channel.id, { body: "Thread root" });
        expect(
          (
            await postReply(admin.client, room.channel.id, root.message.id, {
              body: "Reply one",
            })
          ).status,
        ).toBe(201);

        // 3rd attempt in the same window is throttled with 429 rate_limited + Retry-After.
        const limited = await postReply(admin.client, room.channel.id, root.message.id, {
          body: "Reply two throttled",
        });
        expect(limited.status).toBe(429);
        expect(limited.headers.get("cache-control")).toBe("no-store");
        expect(limited.json<ApiErrorBody>().error.code).toBe("rate_limited");
        const retryAfter = Number(limited.headers.get("retry-after"));
        expect(Number.isInteger(retryAfter)).toBe(true);
        expect(retryAfter).toBeGreaterThan(0);

        // Bob is unaffected and can reply immediately.
        expect(
          (
            await postReply(bob.client, room.channel.id, root.message.id, {
              body: "Bob reply",
            })
          ).status,
        ).toBe(201);

        // After the 1-second window expires, Admin can reply again.
        const recovered = await pollUntil(
          async () => {
            const response = await postReply(admin.client, room.channel.id, root.message.id, {
              body: "Reply recovered",
            });
            return response.status === 201 ? response : null;
          },
          { timeoutMs: 5_000, intervalMs: 100, description: "Admin Reply messageSend window recovery" },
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
