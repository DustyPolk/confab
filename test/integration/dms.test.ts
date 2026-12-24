import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  completeFirstRunSetup,
  createChannel,
  dmMessagePath,
  fetchThread,
  joinViaInvite,
  markConversationRead,
  markThreadRead,
  pollUntil,
  postDirectMessage,
  postMessage,
  postReply,
  sendDirectMessage,
  sendMessage,
  sendReply,
  startApp,
  uniqueClientMessageId,
  type HttpClient,
  type RunningApp,
  type StartAppOptions,
} from "../harness";
import type {
  ApiErrorBody,
  AuthSessionResponse,
  ConversationSummary,
  Message,
  MessageListResponse,
  SendDirectMessageResponse,
} from "../../src/shared/api";

const ADMIN_INPUT = {
  workspaceName: "DM Workspace",
  email: "admin-dms@example.test",
  handle: "admin-dms",
  displayName: "Admin DMs",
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

const AUTHOR_KEYS = ["avatar", "displayName", "handle", "id"];
const AVATAR_KEYS = ["color", "imageUrl", "initials"];

const CONVERSATION_SUMMARY_KEYS = [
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
];

const DM_SUMMARY_KEYS = ["counterpart"];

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

/** Email-free public display data for a Member, as expected in DTOs. */
function publicMember(user: AuthSessionResponse["user"]): {
  id: string;
  handle: string;
  displayName: string;
  avatar: { initials: string; color: string; imageUrl: string | null };
} {
  return {
    id: user.id,
    handle: user.handle,
    displayName: user.displayName,
    avatar: user.avatar,
  };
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

function expectMessageAuthor(message: Message, user: AuthSessionResponse["user"]): void {
  expect(Object.keys(message.author).sort()).toEqual(AUTHOR_KEYS);
  expect(Object.keys(message.author.avatar).sort()).toEqual(AVATAR_KEYS);
  expect(message.author).toEqual(publicMember(user));
}

function assertDmSummaryShape(summary: ConversationSummary): void {
  expect(Object.keys(summary).sort()).toEqual(CONVERSATION_SUMMARY_KEYS);
  expect(summary.kind).toBe("dm");
  expect(summary.channel).toBeNull();
  expect(summary.dm).not.toBeNull();
  expect(Object.keys(summary.dm ?? {}).sort()).toEqual(DM_SUMMARY_KEYS);
  expect(Object.keys(summary.dm?.counterpart ?? {}).sort()).toEqual(AUTHOR_KEYS);
  expect(Object.keys(summary.dm?.counterpart?.avatar ?? {}).sort()).toEqual(AVATAR_KEYS);
}

function findDm(
  conversations: readonly ConversationSummary[],
  counterpartId: string,
): ConversationSummary | undefined {
  return conversations.find(
    (conversation) =>
      conversation.kind === "dm" && conversation.dm?.counterpart?.id === counterpartId,
  );
}

async function listConversations(client: HttpClient): Promise<{
  conversations: ConversationSummary[];
  bodyText: string;
}> {
  const response = await client.get("/api/conversations");
  expect(response.status).toBe(200);
  return {
    conversations: response.json<{ conversations: ConversationSummary[] }>().conversations,
    bodyText: response.bodyText,
  };
}

async function dmEntries(client: HttpClient): Promise<ConversationSummary[]> {
  return (await listConversations(client)).conversations.filter(
    (conversation) => conversation.kind === "dm",
  );
}

/** Waits until the wall clock is strictly past an ISO timestamp, avoiding fixed sleeps. */
async function waitForTimestampAfter(iso: string): Promise<void> {
  const threshold = Date.parse(iso);
  await pollUntil(() => Date.now() > threshold, {
    timeoutMs: 5_000,
    intervalMs: 1,
    description: `the clock to pass ${iso}`,
  });
}

describe("1:1 DM creation with the first Message", () => {
  it("creates the DM atomically with its first Message and lists it for both participants only", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await joinViaInvite(app, admin.client, {
        email: "alice-dm@example.test",
        handle: "alice-dm",
        displayName: "Alice DM",
      });
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-dm@example.test",
        handle: "bob-dm",
        displayName: "Bob DM",
      });
      const carol = await joinViaInvite(app, admin.client, {
        email: "carol-dm@example.test",
        handle: "carol-dm",
        displayName: "Carol DM",
      });
      const aliceSession = alice.response.json<AuthSessionResponse>();
      const bobSession = bob.response.json<AuthSessionResponse>();
      const carolSession = carol.response.json<AuthSessionResponse>();

      // Opening the picker or an empty compose pane creates nothing: no DM exists for anyone yet.
      for (const client of [alice.client, bob.client, carol.client, admin.client]) {
        const before = await listConversations(client);
        expect(before.conversations.filter((entry) => entry.kind === "dm")).toEqual([]);
        expect(before.conversations.every((entry) => entry.dm === null)).toBe(true);
        for (const summary of before.conversations) {
          expect(Object.keys(summary).sort()).toEqual(CONVERSATION_SUMMARY_KEYS);
          expect(summary.channel).not.toBeNull();
        }
      }

      const clientMessageId = uniqueClientMessageId();
      const body = "Hello Bob! 👋\nSecond line";
      const sent = await sendDirectMessage(alice.client, bobSession.user.id, {
        body,
        clientMessageId,
      });
      const conversation = sent.conversation;
      const message = sent.message;

      expect(sent.response.status).toBe(201);
      expect(sent.response.headers.get("content-type")).toContain("application/json");
      expect(sent.response.headers.get("cache-control")).toBe("no-store");
      const responseBody = sent.response.json<SendDirectMessageResponse>();
      expect(Object.keys(responseBody).sort()).toEqual(["conversation", "message"]);
      expect(Object.keys(responseBody.conversation).sort()).toEqual(CONVERSATION_SUMMARY_KEYS);

      assertDmSummaryShape(conversation);
      expect(conversation.id).toMatch(/^cnv_[A-Za-z0-9_-]{16}$/);
      expect(conversation.id).not.toBe(aliceSession.generalChannel.id);
      expect(conversation.dm?.counterpart).toEqual(publicMember(bobSession.user));
      expect(conversation.lastActivityAt).toBe(message.createdAt);
      expect(conversation.unreadCount).toBe(0);
      expect(conversation.unreadMentionCount).toBe(0);

      assertCanonicalMessageShape(message);
      expect(Object.keys(message).sort()).toEqual(MESSAGE_KEYS);
      expect(message).toEqual({
        id: message.id,
        conversationId: conversation.id,
        sequence: 1,
        author: publicMember(aliceSession.user),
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
      expectEmailFree(sent.response.bodyText, [
        ADMIN_INPUT.email,
        alice.email,
        bob.email,
        carol.email,
      ]);

      // Both participants see the DM in their sidebars immediately, after their joined Channels.
      const aliceAfter = await listConversations(alice.client);
      expect(aliceAfter.conversations).toEqual([
        {
          id: aliceSession.generalChannel.id,
          kind: "channel",
          channel: aliceSession.generalChannel,
          dm: null,
          lastActivityAt: null,
          unreadCount: 0,
          unreadMentionCount: 0,
          unreadThreadReplyCount: 0,
          unreadThreads: [],
          notificationPreference: "mentions",
          favoritedAt: null,
        },
        conversation,
      ]);
      const bobAfter = await listConversations(bob.client);
      expect(bobAfter.conversations).toHaveLength(2);
      expect(bobAfter.conversations[0]).toEqual({
        id: bobSession.generalChannel.id,
        kind: "channel",
        channel: bobSession.generalChannel,
        dm: null,
        lastActivityAt: null,
        unreadCount: 0,
        unreadMentionCount: 0,
        unreadThreadReplyCount: 0,
        unreadThreads: [],
        notificationPreference: "mentions",
        favoritedAt: null,
      });
      // A newly created DM starts with the creator at the first Message and the
      // recipient Unread, so Bob's summary reports one unread root Message.
      expect(bobAfter.conversations[1]).toEqual({
        id: conversation.id,
        kind: "dm",
        channel: null,
        dm: { counterpart: publicMember(aliceSession.user) },
        lastActivityAt: message.createdAt,
        unreadCount: 1,
        unreadMentionCount: 0,
        unreadThreadReplyCount: 0,
        unreadThreads: [],
        notificationPreference: "all",
        favoritedAt: null,
      });
      assertDmSummaryShape(bobAfter.conversations[1]!);
      expectEmailFree(aliceAfter.bodyText, [
        ADMIN_INPUT.email,
        alice.email,
        bob.email,
        carol.email,
      ]);
      expectEmailFree(bobAfter.bodyText, [
        ADMIN_INPUT.email,
        alice.email,
        bob.email,
        carol.email,
      ]);
      expect(aliceAfter.bodyText).not.toContain(body);
      expect(bobAfter.bodyText).not.toContain(body);

      // Non-participants do not see the DM.
      expect((await listConversations(carol.client)).conversations.some((entry) => entry.kind === "dm")).toBe(
        false,
      );
      expect((await listConversations(admin.client)).conversations.some((entry) => entry.kind === "dm")).toBe(
        false,
      );

      // Both participants can read the canonical first Message; no emails anywhere.
      const aliceRead = await listMessages(alice.client, conversation.id);
      expect(aliceRead.status).toBe(200);
      expect(aliceRead.body).toEqual({
        messages: [message],
        nextCursor: null,
        hasOlder: false,
        hasNewer: false,
        nextBeforeCursor: null,
        nextAfterCursor: null,
        latestSequence: 1,
      });
      expectEmailFree(aliceRead.bodyText, [
        ADMIN_INPUT.email,
        alice.email,
        bob.email,
        carol.email,
      ]);
      const bobRead = await listMessages(bob.client, conversation.id);
      expect(bobRead.status).toBe(200);
      // Bob is the recipient, not the root author, so Alice's root is not his Thread participation.
      expect(bobRead.body).toEqual({
        messages: [{ ...message, threadParticipant: false }],
        nextCursor: null,
        hasOlder: false,
        hasNewer: false,
        nextBeforeCursor: null,
        nextAfterCursor: null,
        latestSequence: 1,
      });
      expectEmailFree(bobRead.bodyText, [
        ADMIN_INPUT.email,
        alice.email,
        bob.email,
        carol.email,
      ]);

      // A second Message from either participant joins the same Conversation with the next sequence.
      const bobReply = await sendMessage(bob.client, conversation.id, { body: "Hi Alice!" });
      expect(bobReply.message.sequence).toBe(2);
      expect(bobReply.message.conversationId).toBe(conversation.id);
      expectMessageAuthor(bobReply.message, bobSession.user);
      const aliceSecond = await sendMessage(alice.client, conversation.id, { body: "Third" });
      expect(aliceSecond.message.sequence).toBe(3);
      const timeline = await listMessages(alice.client, conversation.id);
      expect(timeline.body.messages.map((entry) => entry.sequence)).toEqual([3, 2, 1]);
      expect(timeline.body.messages.map((entry) => entry.body)).toEqual(["Third", "Hi Alice!", body]);

      // The DM summary's lastActivityAt tracks the newest root Message and no duplicate DM appears.
      const aliceFinal = await listConversations(alice.client);
      expect(aliceFinal.conversations.filter((entry) => entry.kind === "dm")).toHaveLength(1);
      expect(findDm(aliceFinal.conversations, bobSession.user.id)?.lastActivityAt).toBe(
        aliceSecond.message.createdAt,
      );
      const bobFinal = await listConversations(bob.client);
      expect(bobFinal.conversations.filter((entry) => entry.kind === "dm")).toHaveLength(1);
      expect(findDm(bobFinal.conversations, aliceSession.user.id)?.lastActivityAt).toBe(
        aliceSecond.message.createdAt,
      );
      expect((await listConversations(carol.client)).conversations.filter((entry) => entry.kind === "dm")).toEqual(
        [],
      );
    });
  });
});

describe("DM send validation and rejections", () => {
  it("rejects self-DMs, unknown and deactivated recipients, group DMs, and invalid Message input without creating a DM", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await joinViaInvite(app, admin.client, {
        email: "alice-dm-reject@example.test",
        handle: "alice-dm-reject",
        displayName: "Alice Reject",
      });
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-dm-reject@example.test",
        handle: "bob-dm-reject",
        displayName: "Bob Reject",
      });
      const aliceSession = alice.response.json<AuthSessionResponse>();
      const bobSession = bob.response.json<AuthSessionResponse>();
      const bobId = bobSession.user.id;

      // Message body and client-key rules are exactly the ticket 08 rules.
      for (const body of ["", "   ", " \n\t ", "\u00a0\u00a0"]) {
        const rejected = await postDirectMessage(alice.client, bobId, { body });
        expect(rejected.status, JSON.stringify(body)).toBe(422);
        expect(rejected.json<ApiErrorBody>().error.code).toBe("validation_failed");
        expect(Object.keys(rejected.json<ApiErrorBody>().error.fields ?? {})).toEqual(["body"]);
        expect(rejected.json<ApiErrorBody>().error.fields?.body).toMatch(/enter a message/i);
      }
      const overCanary = "DM_OVER_LIMIT_CANARY_" + "b".repeat(10_000);
      const overLimit = await postDirectMessage(alice.client, bobId, { body: overCanary });
      expect(overLimit.status).toBe(422);
      expect(overLimit.json<ApiErrorBody>().error.fields?.body).toMatch(/10,000/);
      expect(overLimit.bodyText).not.toContain("DM_OVER_LIMIT_CANARY_");
      const overEmoji = await postDirectMessage(alice.client, bobId, {
        body: "🙂".repeat(10_001),
      });
      expect(overEmoji.status).toBe(422);
      expect(overEmoji.json<ApiErrorBody>().error.fields?.body).toMatch(/10,000/);

      const missing = await alice.client.post(dmMessagePath(bobId), { json: {} });
      expect(missing.status).toBe(422);
      expect(Object.keys(missing.json<ApiErrorBody>().error.fields ?? {}).sort()).toEqual([
        "body",
        "clientMessageId",
      ]);
      for (const clientMessageId of ["", "   ", "bad key", "bad/slash", "x".repeat(129)]) {
        const rejected = await alice.client.post(dmMessagePath(bobId), {
          json: { body: "Hello", clientMessageId },
        });
        expect(rejected.status, JSON.stringify(clientMessageId)).toBe(422);
        expect(Object.keys(rejected.json<ApiErrorBody>().error.fields ?? {})).toEqual([
          "clientMessageId",
        ]);
        expect(rejected.bodyText).not.toContain("Hello");
      }
      const nonStringBody = await alice.client.post(dmMessagePath(bobId), {
        json: { body: 42, clientMessageId: uniqueClientMessageId() },
      });
      expect(nonStringBody.status).toBe(422);
      expect(Object.keys(nonStringBody.json<ApiErrorBody>().error.fields ?? {})).toEqual(["body"]);

      // A root reference in the body is rejected explicitly, exactly like root
      // sends; Attachment IDs are validated and claimed separately.
      const unsupported = await postDirectMessage(alice.client, bobId, {
        body: "DM_UNSUPPORTED_SECRET",
        extraFields: { rootMessageId: "msg_parent", attachmentIds: ["att_1"] },
      });
      expect(unsupported.status).toBe(422);
      expect(Object.keys(unsupported.json<ApiErrorBody>().error.fields ?? {})).toEqual([
        "rootMessageId",
      ]);
      expect(unsupported.bodyText).not.toContain("DM_UNSUPPORTED_SECRET");

      // The recipient is addressed by the route; a body override is rejected explicitly.
      const bodyRecipient = await postDirectMessage(alice.client, bobId, {
        body: "DM_BODY_RECIPIENT_SECRET",
        extraFields: { recipientUserId: aliceSession.user.id },
      });
      expect(bodyRecipient.status).toBe(422);
      expect(Object.keys(bodyRecipient.json<ApiErrorBody>().error.fields ?? {})).toEqual([
        "recipientUserId",
      ]);
      expect(bodyRecipient.json<ApiErrorBody>().error.fields?.recipientUserId).toMatch(/route/i);
      expect(bodyRecipient.bodyText).not.toContain("DM_BODY_RECIPIENT_SECRET");

      // Group-DM request fields are rejected explicitly; the route itself takes one recipient.
      for (const [field, value] of [
        ["recipientUserIds", [bobId, aliceSession.user.id]],
        ["participantIds", [bobId]],
        ["participantUserIds", [bobId]],
        ["participants", [bobId]],
        ["isGroup", true],
        ["group", "team"],
        ["groupDm", true],
      ] as const) {
        const group = await postDirectMessage(alice.client, bobId, {
          body: "GROUP_DM_SECRET",
          extraFields: { [field]: value },
        });
        expect(group.status, field).toBe(422);
        expect(Object.keys(group.json<ApiErrorBody>().error.fields ?? {}), field).toEqual([field]);
        expect(group.json<ApiErrorBody>().error.fields?.[field], field).toMatch(
          /one person/i,
        );
        expect(group.bodyText, field).not.toContain("GROUP_DM_SECRET");
      }

      // Self-DM is rejected with a field error and no Conversation.
      const self = await postDirectMessage(alice.client, aliceSession.user.id, {
        body: "SELF_DM_SECRET",
      });
      expect(self.status).toBe(422);
      expect(self.json<ApiErrorBody>().error.code).toBe("validation_failed");
      expect(Object.keys(self.json<ApiErrorBody>().error.fields ?? {})).toEqual([
        "recipientUserId",
      ]);
      expect(self.json<ApiErrorBody>().error.fields?.recipientUserId).toMatch(/yourself/i);
      expect(self.bodyText).not.toContain("SELF_DM_SECRET");

      // Unknown recipients are not found; nothing is created.
      const unknown = await postDirectMessage(alice.client, "usr_unknown_dm_recipient", {
        body: "UNKNOWN_RECIPIENT_SECRET",
      });
      expect(unknown.status).toBe(404);
      expect(unknown.json<ApiErrorBody>().error.code).toBe("member_not_found");
      expect(unknown.bodyText).not.toContain("UNKNOWN_RECIPIENT_SECRET");
      expect(unknown.bodyText).not.toContain(bobId);

      for (const client of [alice.client, bob.client, admin.client]) {
        expect(await dmEntries(client)).toEqual([]);
      }

      // A deactivated recipient cannot be messaged; an existing DM does not bypass this.
      expect(
        (
          await admin.client.patch(`/api/admin/members/${bobId}`, {
            json: { status: "deactivated" },
          })
        ).status,
      ).toBe(200);
      const inactive = await postDirectMessage(alice.client, bobId, {
        body: "INACTIVE_RECIPIENT_SECRET",
      });
      expect(inactive.status).toBe(409);
      expect(inactive.json<ApiErrorBody>().error.code).toBe("member_not_active");
      expect(inactive.json<ApiErrorBody>().error.message).toMatch(/deactivated/i);
      expect(inactive.bodyText).not.toContain("INACTIVE_RECIPIENT_SECRET");

      // The deactivated Member's old cookie cannot act either and cannot sign in.
      const deactivatedActor = await postDirectMessage(bob.client, aliceSession.user.id, {
        body: "DEACTIVATED_ACTOR_SECRET",
      });
      expect(deactivatedActor.status).toBe(401);
      expect(deactivatedActor.json<ApiErrorBody>().error.code).toBe("unauthenticated");
      const deactivatedLogin = await app.client().post("/api/auth/login", {
        json: { email: bob.email, password: bob.password },
      });
      expect(deactivatedLogin.status).toBe(401);
      expect(deactivatedLogin.json<ApiErrorBody>().error.code).toBe("invalid_credentials");

      for (const client of [alice.client, admin.client]) {
        expect(await dmEntries(client)).toEqual([]);
      }
    });
  });

  it("requires Origin and an active session, bounds paths/methods/JSON, and never logs Message bodies, keys, or emails", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await joinViaInvite(app, admin.client, {
        email: "alice-dm-http@example.test",
        handle: "alice-dm-http",
        displayName: "Alice HTTP",
      });
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-dm-http@example.test",
        handle: "bob-dm-http",
        displayName: "Bob HTTP",
      });
      const bobId = bob.response.json<AuthSessionResponse>().user.id;
      const anonymous = app.client();

      // Origin is required and checked before authentication; no CORS headers.
      const anonymousNoOrigin = await anonymous.post(dmMessagePath(bobId), {
        json: { body: "NO_ORIGIN_SECRET", clientMessageId: uniqueClientMessageId() },
        origin: null,
      });
      expect(anonymousNoOrigin.status).toBe(403);
      expect(anonymousNoOrigin.json<ApiErrorBody>().error.code).toBe("origin_not_allowed");
      expect(anonymousNoOrigin.headers.get("access-control-allow-origin")).toBeNull();
      expect(anonymousNoOrigin.bodyText).not.toContain("NO_ORIGIN_SECRET");
      for (const origin of ["http://evil.example", "null", `${app.baseUrl}:1`]) {
        const rejected = await alice.client.post(dmMessagePath(bobId), {
          json: { body: "ORIGIN_SECRET", clientMessageId: uniqueClientMessageId() },
          origin,
        });
        expect(rejected.status, String(origin)).toBe(403);
        expect(rejected.json<ApiErrorBody>().error.code, String(origin)).toBe("origin_not_allowed");
        expect(rejected.headers.get("access-control-allow-origin")).toBeNull();
        expect(rejected.bodyText).not.toContain("ORIGIN_SECRET");
      }
      const anonymousWithOrigin = await anonymous.post(dmMessagePath(bobId), {
        json: { body: "ANON_SECRET", clientMessageId: uniqueClientMessageId() },
      });
      expect(anonymousWithOrigin.status).toBe(401);
      expect(anonymousWithOrigin.json<ApiErrorBody>().error.code).toBe("unauthenticated");
      expect(anonymousWithOrigin.bodyText).not.toContain("ANON_SECRET");

      // Only POST exists on the DM send route.
      for (const method of ["GET", "PUT", "PATCH", "DELETE"] as const) {
        const wrong = await alice.client.request(
          method,
          dmMessagePath(bobId),
          method === "GET" ? {} : { json: {} },
        );
        expect(wrong.status, method).toBe(405);
        expect(wrong.headers.get("allow"), method).toBe("POST");
        expect(wrong.json<ApiErrorBody>().error.code, method).toBe("method_not_allowed");
      }

      // Malformed recipient paths never reach the send handler.
      for (const badPath of [
        "/api/dm//messages",
        "/api/dm/%2F/messages",
        "/api/dm/%E0%A4%A/messages",
        `/api/dm/${bobId}/messages/extra`,
        `/api/dm/${bobId}/messages/`,
        `/api/dm/${bobId}`,
        "/api/dm",
      ]) {
        const bad = await alice.client.get(badPath);
        expect(bad.status, badPath).toBe(404);
        expect(bad.json<ApiErrorBody>().error.code, badPath).toBe("not_found");
      }

      // Malformed, non-object, and oversized JSON get structured errors without echo.
      const malformed = await alice.client.post(dmMessagePath(bobId), {
        body: "{not json",
        headers: { "content-type": "application/json" },
      });
      expect(malformed.status).toBe(400);
      expect(malformed.json<ApiErrorBody>().error.code).toBe("invalid_json");
      const arrayBody = await alice.client.post(dmMessagePath(bobId), {
        json: ["not", "an", "object"],
      });
      expect(arrayBody.status).toBe(400);
      expect(arrayBody.json<ApiErrorBody>().error.code).toBe("invalid_json");
      const oversized = await alice.client.post(dmMessagePath(bobId), {
        body: JSON.stringify({
          body: "x".repeat(200_000),
          clientMessageId: uniqueClientMessageId(),
        }),
        headers: { "content-type": "application/json" },
      });
      expect(oversized.status).toBe(413);
      expect(oversized.json<ApiErrorBody>().error.code).toBe("payload_too_large");

      expect(await dmEntries(alice.client)).toEqual([]);

      // A valid DM send is logged by method/path/status only: never body, key, or emails.
      const bodyCanary = "DM_BODY_CANARY_7c2d";
      const keyCanary = "DM_KEY_CANARY_9f4a";
      const sent = await sendDirectMessage(alice.client, bobId, {
        body: bodyCanary,
        clientMessageId: keyCanary,
      });
      expect(sent.message.sequence).toBe(1);
      expect(sent.message.body).toBe(bodyCanary);
      expect(sent.message.clientMessageId).toBe(keyCanary);
      expectEmailFree(sent.response.bodyText, [
        ADMIN_INPUT.email,
        alice.email,
        bob.email,
      ]);

      const parseRequestEvents = () =>
        app.logs.stdout.text
          .split(/\r?\n/)
          .filter((line) => line.length > 0)
          .map(
            (line) =>
              JSON.parse(line) as {
                event?: string;
                method?: string;
                path?: string;
                status?: number;
              },
          );
      await pollUntil(
        () =>
          parseRequestEvents().find(
            (event) =>
              event.event === "request" &&
              event.method === "POST" &&
              event.path === dmMessagePath(bobId) &&
              event.status === 201,
          ),
        { timeoutMs: 5_000, intervalMs: 25, description: "the 201 DM send request log" },
      );

      const rejectedCanary = "DM_REJECTED_BODY_CANARY_4e8b";
      const rejected = await postDirectMessage(alice.client, bobId, {
        body: `${rejectedCanary}${"x".repeat(10_000)}`,
        clientMessageId: "DM_REJECTED_KEY_CANARY",
      });
      expect(rejected.status).toBe(422);
      expect(rejected.bodyText).not.toContain(rejectedCanary);
      await pollUntil(
        () =>
          parseRequestEvents().find(
            (event) =>
              event.event === "request" &&
              event.method === "POST" &&
              event.path === dmMessagePath(bobId) &&
              event.status === 422,
          ),
        { timeoutMs: 5_000, intervalMs: 25, description: "the 422 DM validation request log" },
      );

      for (const canary of [
        bodyCanary,
        keyCanary,
        rejectedCanary,
        "DM_REJECTED_KEY_CANARY",
        ADMIN_INPUT.email,
        alice.email,
        bob.email,
      ]) {
        expect(app.logs.stdout.text, `stdout leaked ${canary}`).not.toContain(canary);
        expect(app.logs.stderr.text, `stderr leaked ${canary}`).not.toContain(canary);
        expect(app.logs.combined.text, `combined logs leaked ${canary}`).not.toContain(canary);
      }
    });
  });
});

describe("DM idempotency, existing-DM sends, and concurrent first Messages", () => {
  it("replays matching retries, rejects key reuse across targets/content, and sends to existing DMs through both routes", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await joinViaInvite(app, admin.client, {
        email: "alice-dm-idem@example.test",
        handle: "alice-dm-idem",
        displayName: "Alice Idem",
      });
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-dm-idem@example.test",
        handle: "bob-dm-idem",
        displayName: "Bob Idem",
      });
      const carol = await joinViaInvite(app, admin.client, {
        email: "carol-dm-idem@example.test",
        handle: "carol-dm-idem",
        displayName: "Carol Idem",
      });
      const bobSession = bob.response.json<AuthSessionResponse>();
      const carolSession = carol.response.json<AuthSessionResponse>();
      const bobId = bobSession.user.id;
      const carolId = carolSession.user.id;

      const key = uniqueClientMessageId();
      const body = "Hello idempotent DM";
      const first = await sendDirectMessage(alice.client, bobId, { body, clientMessageId: key });
      const dmId = first.conversation.id;
      expect(first.message.sequence).toBe(1);

      // Same author/key/target/body returns the original Message and Conversation with 200.
      const retry = await postDirectMessage(alice.client, bobId, { body, clientMessageId: key });
      expect(retry.status).toBe(200);
      expect(retry.headers.get("cache-control")).toBe("no-store");
      expect(Object.keys(retry.json<SendDirectMessageResponse>()).sort()).toEqual([
        "conversation",
        "message",
      ]);
      const retryBody = retry.json<SendDirectMessageResponse>();
      expect(retryBody.message).toEqual(first.message);
      expect(retryBody.conversation.id).toBe(dmId);
      expect(retryBody.conversation.dm?.counterpart).toEqual(
        first.conversation.dm?.counterpart,
      );
      expect(retryBody.conversation.lastActivityAt).toBe(first.message.createdAt);
      expect((await listMessages(alice.client, dmId)).body.messages).toHaveLength(1);

      // A later Message does not change what the retry returns or consume a sequence.
      const second = await sendMessage(alice.client, dmId, { body: "Second DM message" });
      expect(second.message.sequence).toBe(2);
      const retryAfterLater = await postDirectMessage(alice.client, bobId, {
        body,
        clientMessageId: key,
      });
      expect(retryAfterLater.status).toBe(200);
      expect(retryAfterLater.json<SendDirectMessageResponse>().message).toEqual(first.message);
      expect((await listMessages(alice.client, dmId)).body.messages).toHaveLength(2);

      // Reusing the key for different content in the same DM is a conflict, not a replay.
      const conflictBody = await postDirectMessage(alice.client, bobId, {
        body: "Different content",
        clientMessageId: key,
      });
      expect(conflictBody.status).toBe(409);
      expect(conflictBody.json<ApiErrorBody>().error.code).toBe("client_message_id_conflict");
      expect(conflictBody.bodyText).not.toContain("Different content");
      expect(conflictBody.bodyText).not.toContain(body);
      const whitespaceConflict = await postDirectMessage(alice.client, bobId, {
        body: `${body} `,
        clientMessageId: key,
      });
      expect(whitespaceConflict.status).toBe(409);

      // Reusing the key for a DM with another recipient is a conflict and creates nothing.
      const wrongDm = await postDirectMessage(alice.client, carolId, { body, clientMessageId: key });
      expect(wrongDm.status).toBe(409);
      expect(wrongDm.json<ApiErrorBody>().error.code).toBe("client_message_id_conflict");
      expect(await dmEntries(carol.client)).toEqual([]);
      expect(await dmEntries(alice.client)).toHaveLength(1);

      // Reusing the key for a Channel Message is also a conflict, and creates no Channel Message.
      const channel = await createChannel(alice.client, { slug: "dm-key-conflict", visibility: "public" });
      const channelConflict = await postMessage(alice.client, channel.channel.id, {
        body,
        clientMessageId: key,
      });
      expect(channelConflict.status).toBe(409);
      expect(channelConflict.json<ApiErrorBody>().error.code).toBe("client_message_id_conflict");
      expect((await listMessages(alice.client, channel.channel.id)).body.messages).toEqual([]);

      // Keys are per author: Bob can use the same key independently.
      const bobSameKey = await sendDirectMessage(bob.client, alice.response.json<AuthSessionResponse>().user.id, {
        body: "Bob same key",
        clientMessageId: key,
      });
      expect(bobSameKey.conversation.id).toBe(dmId);
      expect(bobSameKey.message.sequence).toBe(3);
      expect(bobSameKey.message.author.id).toBe(bobSession.user.id);
      const bobRetry = await postDirectMessage(
        bob.client,
        alice.response.json<AuthSessionResponse>().user.id,
        { body: "Bob same key", clientMessageId: key },
      );
      expect(bobRetry.status).toBe(200);
      expect(bobRetry.json<SendDirectMessageResponse>().message).toEqual(bobSameKey.message);
      const timeline = await listMessages(bob.client, dmId);
      expect(timeline.body.messages.map((entry) => entry.sequence)).toEqual([3, 2, 1]);
      expect(timeline.body.messages.map((entry) => entry.body)).toEqual([
        "Bob same key",
        "Second DM message",
        body,
      ]);

      // Reusing a key from the Conversation route through the DM route replays the original Message.
      const channelGuardKey = uniqueClientMessageId();
      const channelMessage = await sendMessage(alice.client, channel.channel.id, {
        body: "Channel message",
        clientMessageId: channelGuardKey,
      });
      const crossTargetConflict = await postDirectMessage(alice.client, carolId, {
        body: "Channel message",
        clientMessageId: channelGuardKey,
      });
      expect(crossTargetConflict.status).toBe(409);
      expect(crossTargetConflict.json<ApiErrorBody>().error.code).toBe(
        "client_message_id_conflict",
      );
      expect((await dmEntries(carol.client)).length).toBe(0);
      expect(channelMessage.message.sequence).toBe(1);

      // A DM Message sent through the Conversation route replays identically through the DM route.
      const routeKey = uniqueClientMessageId();
      const viaConversation = await sendMessage(bob.client, dmId, {
        body: "Sent via conversation route",
        clientMessageId: routeKey,
      });
      expect(viaConversation.message.sequence).toBe(4);
      const dmRouteReplay = await postDirectMessage(
        bob.client,
        alice.response.json<AuthSessionResponse>().user.id,
        { body: "Sent via conversation route", clientMessageId: routeKey },
      );
      expect(dmRouteReplay.status).toBe(200);
      expect(dmRouteReplay.json<SendDirectMessageResponse>().message).toEqual(viaConversation.message);
      expect((await listMessages(alice.client, dmId)).body.messages.map((entry) => entry.sequence)).toEqual([
        4, 3, 2, 1,
      ]);

      // Sending again through the DM route on an existing DM appends the next sequence.
      const existingDmSend = await sendDirectMessage(alice.client, bobId, {
        body: "Another DM message",
        clientMessageId: uniqueClientMessageId(),
      });
      expect(existingDmSend.response.status).toBe(201);
      expect(existingDmSend.conversation.id).toBe(dmId);
      expect(existingDmSend.message.sequence).toBe(5);
      expect(existingDmSend.conversation.lastActivityAt).toBe(existingDmSend.message.createdAt);
      expect(await dmEntries(alice.client)).toHaveLength(1);
      expect(await dmEntries(bob.client)).toHaveLength(1);
    });
  });

  it("resolves concurrent first Messages between the same two Members to one unique DM pair and serializes sequences", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await joinViaInvite(app, admin.client, {
        email: "alice-dm-race@example.test",
        handle: "alice-dm-race",
        displayName: "Alice Race",
      });
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-dm-race@example.test",
        handle: "bob-dm-race",
        displayName: "Bob Race",
      });
      const carol = await joinViaInvite(app, admin.client, {
        email: "carol-dm-race@example.test",
        handle: "carol-dm-race",
        displayName: "Carol Race",
      });
      const aliceSession = alice.response.json<AuthSessionResponse>();
      const bobSession = bob.response.json<AuthSessionResponse>();
      const carolSession = carol.response.json<AuthSessionResponse>();

      // Alice and Bob race a first Message to each other: one DM, two sequences, both 201.
      const [aliceFirst, bobFirst] = await Promise.all([
        sendDirectMessage(alice.client, bobSession.user.id, { body: "Alice first" }),
        sendDirectMessage(bob.client, aliceSession.user.id, { body: "Bob first" }),
      ]);
      expect(aliceFirst.response.status).toBe(201);
      expect(bobFirst.response.status).toBe(201);
      const dmId = aliceFirst.conversation.id;
      expect(bobFirst.conversation.id).toBe(dmId);
      expect(aliceFirst.conversation.dm?.counterpart?.id).toBe(bobSession.user.id);
      expect(bobFirst.conversation.dm?.counterpart?.id).toBe(aliceSession.user.id);
      expect([aliceFirst.message.sequence, bobFirst.message.sequence].sort((a, b) => a - b)).toEqual([
        1, 2,
      ]);
      expect(aliceFirst.message.id).not.toBe(bobFirst.message.id);
      for (const client of [alice.client, bob.client]) {
        const entries = await dmEntries(client);
        expect(entries).toHaveLength(1);
        expect(entries[0]?.id).toBe(dmId);
      }
      const raceTimeline = await listMessages(alice.client, dmId);
      expect(raceTimeline.body.messages.map((entry) => entry.sequence)).toEqual([2, 1]);
      expect(new Set(raceTimeline.body.messages.map((entry) => entry.body))).toEqual(
        new Set(["Alice first", "Bob first"]),
      );

      // Racing identical retries from one author create exactly one Message and one DM.
      const sameKey = uniqueClientMessageId();
      const sameBody = "Race same key DM";
      const sameKeyResponses = await Promise.all(
        Array.from({ length: 4 }, () =>
          postDirectMessage(alice.client, carolSession.user.id, {
            body: sameBody,
            clientMessageId: sameKey,
          }),
        ),
      );
      expect(sameKeyResponses.map((response) => response.status).sort()).toEqual([
        200, 200, 200, 201,
      ]);
      const sameKeyBodies = sameKeyResponses.map(
        (response) => response.json<SendDirectMessageResponse>(),
      );
      const sameConversationId = sameKeyBodies[0]?.conversation.id;
      expect(sameConversationId).toBeTruthy();
      for (const entry of sameKeyBodies) {
        expect(entry.conversation.id).toBe(sameConversationId);
        expect(entry.message).toEqual(sameKeyBodies[0]?.message);
      }
      expect(sameKeyBodies[0]?.message.sequence).toBe(1);
      const carolEntries = await dmEntries(carol.client);
      expect(carolEntries).toHaveLength(1);
      expect(carolEntries[0]?.id).toBe(sameConversationId);
      expect(carolEntries[0]?.dm?.counterpart?.id).toBe(aliceSession.user.id);

      // Racing conflicting payloads for one key on a fresh pair yield one 201 and one 409.
      const conflictKey = uniqueClientMessageId();
      const conflictResponses = await Promise.all([
        postDirectMessage(bob.client, carolSession.user.id, {
          body: "Conflict alpha",
          clientMessageId: conflictKey,
        }),
        postDirectMessage(bob.client, carolSession.user.id, {
          body: "Conflict beta",
          clientMessageId: conflictKey,
        }),
      ]);
      expect(conflictResponses.map((response) => response.status).sort()).toEqual([201, 409]);
      const winner = conflictResponses.find((response) => response.status === 201)!;
      const loser = conflictResponses.find((response) => response.status === 409)!;
      expect(winner.json<SendDirectMessageResponse>().message.sequence).toBe(1);
      expect(loser.json<ApiErrorBody>().error.code).toBe("client_message_id_conflict");
      const bobCarol = await dmEntries(bob.client);
      expect(bobCarol.filter((entry) => entry.dm?.counterpart?.id === carolSession.user.id)).toHaveLength(1);
      const carolDm = bobCarol.find((entry) => entry.dm?.counterpart?.id === carolSession.user.id)!;
      const bobCarolTimeline = await listMessages(bob.client, carolDm.id);
      expect(bobCarolTimeline.body.messages).toHaveLength(1);
      expect(bobCarolTimeline.body.messages[0]?.body).toBe(
        conflictResponses.find((response) => response.status === 201)!.json<SendDirectMessageResponse>()
          .message.body,
      );

      // The fixed pair continues with one sequence space: next sends are 3 in Alice/Bob and 2 in Bob/Carol.
      const aliceNext = await sendDirectMessage(alice.client, bobSession.user.id, {
        body: "Alice next",
      });
      expect(aliceNext.conversation.id).toBe(dmId);
      expect(aliceNext.message.sequence).toBe(3);
      const bobCarolNext = await sendDirectMessage(carol.client, bobSession.user.id, {
        body: "Carol next",
      });
      expect(bobCarolNext.conversation.id).toBe(carolDm.id);
      expect(bobCarolNext.message.sequence).toBe(2);
      expect(await dmEntries(bob.client)).toHaveLength(2);
      // The Admin has no implicit DM with anyone and sees no DM it does not participate in.
      expect(await dmEntries(admin.client)).toEqual([]);
    });
  });
});

describe("DM participant-only access and deactivation", () => {
  it("restricts DM history and sends to the fixed participants and returns byte-identical not-found responses to non-participants including Admins", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await joinViaInvite(app, admin.client, {
        email: "alice-dm-access@example.test",
        handle: "alice-dm-access",
        displayName: "Alice Access",
      });
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-dm-access@example.test",
        handle: "bob-dm-access",
        displayName: "Bob Access",
      });
      const carol = await joinViaInvite(app, admin.client, {
        email: "carol-dm-access@example.test",
        handle: "carol-dm-access",
        displayName: "Carol Access",
      });
      const aliceSession = alice.response.json<AuthSessionResponse>();
      const bobSession = bob.response.json<AuthSessionResponse>();
      const carolSession = carol.response.json<AuthSessionResponse>();

      const dm = await sendDirectMessage(alice.client, bobSession.user.id, {
        body: "DM_PRIVATE_BODY_ONE",
      });
      const dmId = dm.conversation.id;
      const bobReply = await sendMessage(bob.client, dmId, { body: "DM_PRIVATE_BODY_TWO" });
      const timelineBefore = await listMessages(alice.client, dmId);
      expect(timelineBefore.body.messages.map((entry) => entry.sequence)).toEqual([2, 1]);

      // Both non-participant Members and non-participant Admins see the established generic not-found.
      const unknownId = "cnv_unknown_dm_access";
      const unknownRead = await carol.client.get(messagePath(unknownId));
      expect(unknownRead.status).toBe(404);
      expect(unknownRead.json<ApiErrorBody>().error.code).toBe("channel_not_found");
      const unknownSend = await postMessage(carol.client, unknownId, { body: "UNKNOWN_DM_SEND" });
      expect(unknownSend.status).toBe(404);
      expect(unknownSend.json<ApiErrorBody>().error.code).toBe("channel_not_found");

      for (const [client, label] of [
        [carol.client, "member"],
        [admin.client, "admin"],
      ] as const) {
        const read = await client.get(messagePath(dmId));
        expect(read.status, `${label} read`).toBe(404);
        expect(read.bodyText, `${label} read`).toBe(unknownRead.bodyText);
        expect(read.bodyText, `${label} read`).not.toContain("DM_PRIVATE_BODY_ONE");
        expect(read.bodyText, `${label} read`).not.toContain(bobSession.user.handle);
        const send = await postMessage(client, dmId, {
          body: "INTRUDER_DM_BODY_SHOULD_NOT_POST",
        });
        expect(send.status, `${label} send`).toBe(404);
        expect(send.bodyText, `${label} send`).toBe(unknownSend.bodyText);
        expect(send.bodyText, `${label} send`).not.toContain("INTRUDER_DM_BODY");
        expect(
          (await listConversations(client)).conversations.some((entry) => entry.id === dmId),
          `${label} sidebar`,
        ).toBe(false);
      }

      // Rejected attempts created nothing, consumed no sequence, and left both participants' history intact.
      const timelineAfter = await listMessages(alice.client, dmId);
      expect(timelineAfter.body.messages).toEqual(timelineBefore.body.messages);
      expect(timelineAfter.body.messages[1]).toEqual(dm.message);
      // Alice views Bob's root as a non-participant; Bob views it as its root author.
      expect(timelineAfter.body.messages[0]).toEqual({
        ...bobReply.message,
        threadParticipant: false,
      });
      const expectedBobView = timelineBefore.body.messages.map((entry) => ({
        ...entry,
        threadParticipant: entry.author.id === bobSession.user.id,
      }));
      expect((await listMessages(bob.client, dmId)).body.messages).toEqual(expectedBobView);

      // A non-participant can start a separate DM with a participant, but never joins the existing pair.
      const carolToAlice = await sendDirectMessage(carol.client, aliceSession.user.id, {
        body: "Carol to Alice",
      });
      expect(carolToAlice.conversation.id).not.toBe(dmId);
      expect(carolToAlice.conversation.dm?.counterpart).toEqual(publicMember(aliceSession.user));
      expect((await carol.client.get(messagePath(dmId))).status).toBe(404);
      expect((await carol.client.get(messagePath(carolToAlice.conversation.id))).status).toBe(200);
      const aliceEntries = await dmEntries(alice.client);
      expect(aliceEntries.map((entry) => entry.id).sort()).toEqual(
        [dmId, carolToAlice.conversation.id].sort(),
      );
      expect(await dmEntries(bob.client)).toHaveLength(1);
      expect((await listMessages(bob.client, dmId)).body.messages).toEqual(expectedBobView);
      expect(await dmEntries(admin.client)).toEqual([]);
    });
  });

  it("keeps DM history, Thread reads, and Read positions working when the other participant is deactivated, blocks new posts across every DM posting route with 409, and restores posting on reactivation", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await joinViaInvite(app, admin.client, {
        email: "alice-dm-deactivate@example.test",
        handle: "alice-dm-deactivate",
        displayName: "Alice Deactivate",
      });
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-dm-deactivate@example.test",
        handle: "bob-dm-deactivate",
        displayName: "Bob Deactivate",
      });
      const carol = await joinViaInvite(app, admin.client, {
        email: "carol-dm-deactivate@example.test",
        handle: "carol-dm-deactivate",
        displayName: "Carol Deactivate",
      });
      const aliceSession = alice.response.json<AuthSessionResponse>();
      const bobSession = bob.response.json<AuthSessionResponse>();
      const bobUserId = bobSession.user.id;

      const dm = await sendDirectMessage(alice.client, bobUserId, {
        body: "Alice before deactivation",
      });
      const dmId = dm.conversation.id;
      const rootMessageId = dm.message.id;
      const bobRoot = await sendMessage(bob.client, dmId, {
        body: "Bob before deactivation",
      });
      const bobThreadReply = await sendReply(bob.client, dmId, rootMessageId, {
        body: "Bob thread reply before deactivation",
      });
      expect(bobThreadReply.message.sequence).toBe(3);

      const before = await listMessages(alice.client, dmId);
      expect(before.body.messages.map((entry) => entry.sequence)).toEqual([2, 1]);
      // Alice views Bob's root as a non-participant; Alice's own root reflects Bob's unread Reply.
      expect(before.body.messages[0]).toEqual({
        ...bobRoot.message,
        threadParticipant: false,
      });
      expect(before.body.messages[1]?.id).toBe(rootMessageId);
      expect(before.body.messages[1]?.thread?.replyCount).toBe(1);
      expect(before.body.messages[1]?.unreadReplyCount).toBe(1);

      // Deactivate Bob: his session and sign-in stop working immediately.
      expect(
        (
          await admin.client.patch(`/api/admin/members/${bobUserId}`, {
            json: { status: "deactivated" },
          })
        ).status,
      ).toBe(200);
      const bobRead = await bob.client.get(messagePath(dmId));
      expect(bobRead.status).toBe(401);
      expect(bobRead.json<ApiErrorBody>().error.code).toBe("unauthenticated");
      expect(bobRead.bodyText).not.toContain("Alice before deactivation");
      const bobSend = await postMessage(bob.client, dmId, { body: "Bob after deactivation" });
      expect(bobSend.status).toBe(401);
      expect((await bob.client.get("/api/conversations")).status).toBe(401);
      const bobLogin = await app.client().post("/api/auth/login", {
        json: { email: bob.email, password: bob.password },
      });
      expect(bobLogin.status).toBe(401);
      expect(bobLogin.json<ApiErrorBody>().error.code).toBe("invalid_credentials");

      // Alice keeps full Message/Thread readability, sidebar history, and Read position updates.
      const aliceRead = await listMessages(alice.client, dmId);
      expect(aliceRead.status).toBe(200);
      expect(aliceRead.body.messages).toEqual(before.body.messages);
      expect(aliceRead.body.messages[0]?.author.id).toBe(bobUserId);
      expect(aliceRead.body.messages[1]?.author.id).toBe(aliceSession.user.id);

      const aliceThreadBeforeRead = await fetchThread(alice.client, dmId, rootMessageId);
      expect(aliceThreadBeforeRead.root.id).toBe(rootMessageId);
      expect(aliceThreadBeforeRead.replies.map((reply) => reply.body)).toEqual([
        "Bob thread reply before deactivation",
      ]);
      expect(aliceThreadBeforeRead.threadState.unreadReplyCount).toBe(1);

      const aliceConversationsBeforeRead = await listConversations(alice.client);
      const aliceDmBeforeRead = findDm(aliceConversationsBeforeRead.conversations, bobUserId);
      expect(aliceDmBeforeRead).toBeDefined();
      expect(aliceDmBeforeRead?.id).toBe(dmId);
      expect(aliceDmBeforeRead?.dm?.counterpart).toEqual(publicMember(bobSession.user));
      expect(aliceDmBeforeRead?.lastActivityAt).toBe(bobRoot.message.createdAt);
      expect(aliceDmBeforeRead?.unreadCount).toBe(1);
      expectEmailFree(aliceConversationsBeforeRead.bodyText, [
        ADMIN_INPUT.email,
        alice.email,
        bob.email,
        carol.email,
      ]);

      // Clearing Unread state via Conversation and Thread Read positions remains permitted.
      const conversationRead = await markConversationRead(alice.client, dmId);
      expect(conversationRead.readState.unreadCount).toBe(0);
      expect(conversationRead.readState.readSequence).toBe(3);

      const threadRead = await markThreadRead(alice.client, dmId, rootMessageId);
      expect(threadRead.threadState.unreadReplyCount).toBe(0);
      expect(threadRead.threadState.readSequence).toBe(3);

      const aliceConversationsAfterRead = await listConversations(alice.client);
      expect(findDm(aliceConversationsAfterRead.conversations, bobUserId)?.unreadCount).toBe(0);

      // The deactivated Member disappears from pickers and cannot be messaged via any DM posting route.
      const members = (await alice.client.get("/api/members")).json<{
        members: Array<{ id: string }>;
      }>();
      expect(members.members.some((member) => member.id === bobUserId)).toBe(false);

      const startToInactive = await postDirectMessage(alice.client, bobUserId, {
        body: "DM to deactivated recipient",
      });
      const expectedError = startToInactive.json<ApiErrorBody>();
      expect(startToInactive.status).toBe(409);
      expect(expectedError.error.code).toBe("member_not_active");
      expect(expectedError.error.message).toBe("Deactivated Members cannot be messaged.");

      const conversationPostToInactive = await postMessage(alice.client, dmId, {
        body: "Alice via conversation route after Bob deactivated",
      });
      expect(conversationPostToInactive.status).toBe(409);
      expect(conversationPostToInactive.json<ApiErrorBody>()).toEqual(expectedError);

      const replyPostToInactive = await postReply(alice.client, dmId, rootMessageId, {
        body: "Alice thread reply after Bob deactivated",
      });
      expect(replyPostToInactive.status).toBe(409);
      expect(replyPostToInactive.json<ApiErrorBody>()).toEqual(expectedError);

      // None of the rejected posts altered DM Messages or Thread Replies.
      const afterRejected = await listMessages(alice.client, dmId);
      expect(afterRejected.body.messages.map((entry) => entry.sequence)).toEqual([2, 1]);
      expect(afterRejected.body.messages.map((entry) => entry.body)).toEqual([
        "Bob before deactivation",
        "Alice before deactivation",
      ]);
      const threadAfterRejected = await fetchThread(alice.client, dmId, rootMessageId);
      expect(threadAfterRejected.replies.map((reply) => reply.body)).toEqual([
        "Bob thread reply before deactivation",
      ]);
      expectMessageAuthor(afterRejected.body.messages[0]!, bobSession.user);

      // Non-participants remain denied with 404 (never leaking deactivation); existing DM history is not deleted.
      expect((await admin.client.get(messagePath(dmId))).status).toBe(404);
      expect((await carol.client.get(messagePath(dmId))).status).toBe(404);
      expect((await postMessage(admin.client, dmId, { body: "Admin probe" })).status).toBe(404);
      expect((await postReply(carol.client, dmId, rootMessageId, { body: "Carol probe" })).status).toBe(
        404,
      );
      expect(await dmEntries(admin.client)).toEqual([]);
      expect(await dmEntries(carol.client)).toEqual([]);

      // Reactivation restores Bob's access and re-enables posting and replying for both participants.
      expect(
        (
          await admin.client.patch(`/api/admin/members/${bobUserId}`, {
            json: { status: "active" },
          })
        ).status,
      ).toBe(200);
      const bobReturn = app.client();
      const bobReturnLogin = await bobReturn.post("/api/auth/login", {
        json: { email: bob.email, password: bob.password },
      });
      expect(bobReturnLogin.status).toBe(200);
      const bobReturnConversations = await listConversations(bobReturn);
      const bobDm = findDm(bobReturnConversations.conversations, aliceSession.user.id);
      expect(bobDm?.id).toBe(dmId);
      expect(bobDm?.dm?.counterpart).toEqual(publicMember(aliceSession.user));
      expect(bobDm?.lastActivityAt).toBe(bobRoot.message.createdAt);

      const aliceAfterReactivation = await sendMessage(alice.client, dmId, {
        body: "Alice after Bob reactivated",
      });
      expect(aliceAfterReactivation.message.sequence).toBe(4);
      const aliceReplyAfterReactivation = await sendReply(alice.client, dmId, rootMessageId, {
        body: "Alice reply after Bob reactivated",
      });
      expect(aliceReplyAfterReactivation.message.sequence).toBe(5);
      const bobBack = await sendMessage(bobReturn, dmId, { body: "Bob back" });
      expect(bobBack.message.sequence).toBe(6);

      const aliceFinal = await listMessages(alice.client, dmId);
      expect(aliceFinal.body.messages.map((entry) => entry.body)).toEqual([
        "Bob back",
        "Alice after Bob reactivated",
        "Bob before deactivation",
        "Alice before deactivation",
      ]);
      const finalThread = await fetchThread(bobReturn, dmId, rootMessageId);
      expect(finalThread.replies.map((reply) => reply.body)).toEqual([
        "Alice reply after Bob reactivated",
        "Bob thread reply before deactivation",
      ]);
      expect(await dmEntries(alice.client)).toHaveLength(1);
      expect(await dmEntries(bobReturn)).toHaveLength(1);
      expect(aliceFinal.body.messages[0]?.author.id).toBe(bobUserId);
    });
  });
});

describe("DM Message history, bounds, and Conversation sidebar order", () => {
  it("enforces the same empty-body and 10,000-code-point rules on DM Messages through both send routes", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await joinViaInvite(app, admin.client, {
        email: "alice-dm-bounds@example.test",
        handle: "alice-dm-bounds",
        displayName: "Alice Bounds",
      });
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-dm-bounds@example.test",
        handle: "bob-dm-bounds",
        displayName: "Bob Bounds",
      });
      const bobId = bob.response.json<AuthSessionResponse>().user.id;

      const asciiLimit = "a".repeat(10_000);
      const first = await sendDirectMessage(alice.client, bobId, { body: asciiLimit });
      const dmId = first.conversation.id;
      expect(first.message.sequence).toBe(1);
      expect(first.message.body).toBe(asciiLimit);

      const emojiLimit = "🙂".repeat(10_000);
      const second = await sendMessage(bob.client, dmId, { body: emojiLimit });
      expect(second.message.sequence).toBe(2);
      expect(second.message.body).toBe(emojiLimit);
      expect(Array.from(second.message.body)).toHaveLength(10_000);

      for (const body of ["", "   ", " \n\t ", "\u00a0\u00a0"]) {
        const rejectedViaConversation = await postMessage(alice.client, dmId, { body });
        expect(rejectedViaConversation.status, JSON.stringify(body)).toBe(422);
        expect(rejectedViaConversation.json<ApiErrorBody>().error.code).toBe("validation_failed");
        expect(Object.keys(rejectedViaConversation.json<ApiErrorBody>().error.fields ?? {})).toEqual([
          "body",
        ]);
        const rejectedViaDmRoute = await postDirectMessage(alice.client, bobId, { body });
        expect(rejectedViaDmRoute.status, JSON.stringify(body)).toBe(422);
        expect(Object.keys(rejectedViaDmRoute.json<ApiErrorBody>().error.fields ?? {})).toEqual([
          "body",
        ]);
      }

      const overCanary = "DM_BOUNDS_OVER_CANARY_" + "b".repeat(10_000);
      const overViaConversation = await postMessage(alice.client, dmId, { body: overCanary });
      expect(overViaConversation.status).toBe(422);
      expect(overViaConversation.json<ApiErrorBody>().error.fields?.body).toMatch(/10,000/);
      expect(overViaConversation.bodyText).not.toContain("DM_BOUNDS_OVER_CANARY_");
      const overViaDmRoute = await postDirectMessage(alice.client, bobId, { body: overCanary });
      expect(overViaDmRoute.status).toBe(422);
      expect(overViaDmRoute.json<ApiErrorBody>().error.fields?.body).toMatch(/10,000/);
      expect(overViaDmRoute.bodyText).not.toContain("DM_BOUNDS_OVER_CANARY_");
      const overEmoji = await postMessage(bob.client, dmId, { body: "🙂".repeat(10_001) });
      expect(overEmoji.status).toBe(422);

      // Rejected payloads consumed no sequence; the next valid Message is sequence 3.
      const timeline = await listMessages(alice.client, dmId);
      expect(timeline.body.messages.map((entry) => entry.sequence)).toEqual([2, 1]);
      const next = await sendMessage(alice.client, dmId, { body: "  padded\nline  " });
      expect(next.message.sequence).toBe(3);
      expect(next.message.body).toBe("  padded\nline  ");
    });
  });

  it("pages DM history by stable sequence cursor without gaps or duplicates under concurrent sends", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await joinViaInvite(app, admin.client, {
        email: "alice-dm-pages@example.test",
        handle: "alice-dm-pages",
        displayName: "Alice Pages",
      });
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-dm-pages@example.test",
        handle: "bob-dm-pages",
        displayName: "Bob Pages",
      });
      const bobId = bob.response.json<AuthSessionResponse>().user.id;
      const first = await sendDirectMessage(alice.client, bobId, { body: "seed" });
      const dmId = first.conversation.id;

      // 104 concurrent Messages from both participants fill the single sequence space to 105.
      const bodies = Array.from({ length: 104 }, (_value, index) => `dm-${index + 2}`);
      const created = await Promise.all(
        bodies.map((body, index) =>
          sendMessage(index % 2 === 0 ? alice.client : bob.client, dmId, { body }),
        ),
      );
      expect(created.map((entry) => entry.message.sequence).sort((a, b) => a - b)).toEqual(
        Array.from({ length: 104 }, (_value, index) => index + 2),
      );
      expect(new Set(created.map((entry) => entry.message.id)).size).toBe(104);

      // Default page size 50, capped at 100, traverses all 105 Messages with no gaps or duplicates.
      const defaultPage = await listMessages(alice.client, dmId);
      expect(defaultPage.body.messages).toHaveLength(50);
      expect(defaultPage.body.messages[0]?.sequence).toBe(105);
      expect(defaultPage.body.messages[49]?.sequence).toBe(56);
      expect(defaultPage.body.nextCursor).toBe("56");
      const secondDefault = await listMessages(
        bob.client,
        dmId,
        `?before=${defaultPage.body.nextCursor}`,
      );
      expect(secondDefault.body.messages[0]?.sequence).toBe(55);
      expect(secondDefault.body.messages[49]?.sequence).toBe(6);
      expect(secondDefault.body.nextCursor).toBe("6");
      const thirdDefault = await listMessages(
        alice.client,
        dmId,
        `?before=${secondDefault.body.nextCursor}`,
      );
      expect(thirdDefault.body.messages.map((entry) => entry.sequence)).toEqual([5, 4, 3, 2, 1]);
      expect(thirdDefault.body.nextCursor).toBeNull();
      const traversed = [
        ...defaultPage.body.messages,
        ...secondDefault.body.messages,
        ...thirdDefault.body.messages,
      ].map((entry) => entry.sequence);
      expect(traversed).toEqual(Array.from({ length: 105 }, (_value, index) => 105 - index));
      expect(new Set(traversed).size).toBe(105);

      const capped = await listMessages(alice.client, dmId, "?limit=101");
      const maxPage = await listMessages(alice.client, dmId, "?limit=100");
      expect(capped.body).toEqual(maxPage.body);
      expect(maxPage.body.messages).toHaveLength(100);
      expect(maxPage.body.messages[0]?.sequence).toBe(105);
      expect(maxPage.body.messages[99]?.sequence).toBe(6);
      expect(maxPage.body.nextCursor).toBe("6");
      const remaining = await listMessages(
        bob.client,
        dmId,
        `?limit=100&before=${maxPage.body.nextCursor}`,
      );
      expect(remaining.body.messages.map((entry) => entry.sequence)).toEqual([5, 4, 3, 2, 1]);
      expect(remaining.body.nextCursor).toBeNull();

      // A cursor stays stable when a newer Message arrives between page requests.
      const firstPageBeforeNew = await listMessages(alice.client, dmId, "?limit=2");
      expect(firstPageBeforeNew.body.messages.map((entry) => entry.sequence)).toEqual([105, 104]);
      expect(firstPageBeforeNew.body.nextCursor).toBe("104");
      const newest = await sendMessage(alice.client, dmId, { body: "dm-106" });
      expect(newest.message.sequence).toBe(106);
      const olderAfterNew = await listMessages(
        alice.client,
        dmId,
        `?limit=2&before=${firstPageBeforeNew.body.nextCursor}`,
      );
      expect(olderAfterNew.body.messages.map((entry) => entry.sequence)).toEqual([103, 102]);
      expect(olderAfterNew.body.nextCursor).toBe("102");
      const newestPage = await listMessages(alice.client, dmId, "?limit=2");
      expect(newestPage.body.messages.map((entry) => entry.sequence)).toEqual([106, 105]);
      expect(newestPage.body.nextCursor).toBe("105");

      // Cursor below the oldest returns nothing; invalid pagination parameters are rejected.
      expect((await listMessages(alice.client, dmId, "?before=1")).body).toEqual({
        messages: [],
        nextCursor: null,
        hasOlder: false,
        hasNewer: false,
        nextBeforeCursor: null,
        nextAfterCursor: null,
        latestSequence: 106,
      });
      expect(
        (await listMessages(alice.client, dmId, "?limit=1")).body.messages.map(
          (entry) => entry.sequence,
        ),
      ).toEqual([106]);
      for (const query of ["?before=abc", "?before=0", "?limit=0", "?limit=abc"]) {
        const rejected = await alice.client.get(`${messagePath(dmId)}${query}`);
        expect(rejected.status, query).toBe(422);
        expect(rejected.json<ApiErrorBody>().error.code, query).toBe("validation_failed");
      }
    });
  });

  it("lists existing DMs newest-activity-first after joined Channels without changing Channel order or leaking emails", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await joinViaInvite(app, admin.client, {
        email: "alice-dm-order@example.test",
        handle: "alice-dm-order",
        displayName: "Alice Order",
      });
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-dm-order@example.test",
        handle: "bob-dm-order",
        displayName: "Bob Order",
      });
      const carol = await joinViaInvite(app, admin.client, {
        email: "carol-dm-order@example.test",
        handle: "carol-dm-order",
        displayName: "Carol Order",
      });
      const aliceSession = alice.response.json<AuthSessionResponse>();
      const bobSession = bob.response.json<AuthSessionResponse>();
      const carolSession = carol.response.json<AuthSessionResponse>();

      const zebra = await createChannel(admin.client, {
        slug: "zebra-dm-order",
        visibility: "public",
      });
      const alpha = await createChannel(admin.client, {
        slug: "alpha-dm-order",
        visibility: "public",
      });
      expect((await alice.client.post(`/api/channels/${zebra.channel.id}/join`)).status).toBe(200);
      expect((await alice.client.post(`/api/channels/${alpha.channel.id}/join`)).status).toBe(200);

      // Create the Bob DM, then the Carol DM, using distinct millisecond timestamps.
      const bobDm = await sendDirectMessage(alice.client, bobSession.user.id, {
        body: "Bob DM first",
      });
      await waitForTimestampAfter(bobDm.message.createdAt);
      const carolDm = await sendDirectMessage(alice.client, carolSession.user.id, {
        body: "Carol DM first",
      });
      expect(carolDm.message.createdAt > bobDm.message.createdAt).toBe(true);

      const expectedChannels = ["general", "alpha-dm-order", "zebra-dm-order"];
      const readState = async (): Promise<{
        channels: string[];
        dmIds: string[];
        entries: ConversationSummary[];
        bodyText: string;
      }> => {
        const { conversations, bodyText } = await listConversations(alice.client);
        return {
          channels: conversations
            .filter((entry) => entry.kind === "channel")
            .map((entry) => entry.channel?.slug ?? "?"),
          dmIds: conversations
            .filter((entry) => entry.kind === "dm")
            .map((entry) => entry.id),
          entries: conversations,
          bodyText,
        };
      };

      await waitForTimestampAfter(carolDm.message.createdAt);
      const bobSecond = await sendMessage(alice.client, bobDm.conversation.id, {
        body: "Bob DM second",
      });
      const stateAfterBob = await readState();
      expect(stateAfterBob.channels).toEqual(expectedChannels);
      expect(stateAfterBob.entries.slice(3).every((entry) => entry.kind === "dm")).toBe(true);
      expect(stateAfterBob.dmIds).toEqual([bobDm.conversation.id, carolDm.conversation.id]);
      const bobEntry = findDm(stateAfterBob.entries, bobSession.user.id);
      expect(bobEntry).toEqual({
        id: bobDm.conversation.id,
        kind: "dm",
        channel: null,
        dm: { counterpart: publicMember(bobSession.user) },
        lastActivityAt: bobSecond.message.createdAt,
        unreadCount: 0,
        unreadMentionCount: 0,
        unreadThreadReplyCount: 0,
        unreadThreads: [],
        notificationPreference: "all",
        favoritedAt: null,
      });
      assertDmSummaryShape(bobEntry!);
      expect(findDm(stateAfterBob.entries, carolSession.user.id)).toEqual({
        id: carolDm.conversation.id,
        kind: "dm",
        channel: null,
        dm: { counterpart: publicMember(carolSession.user) },
        lastActivityAt: carolDm.message.createdAt,
        unreadCount: 0,
        unreadMentionCount: 0,
        unreadThreadReplyCount: 0,
        unreadThreads: [],
        notificationPreference: "all",
        favoritedAt: null,
      });
      expectEmailFree(stateAfterBob.bodyText, [
        ADMIN_INPUT.email,
        alice.email,
        bob.email,
        carol.email,
      ]);
      expect(stateAfterBob.bodyText).not.toContain("Bob DM first");
      expect(stateAfterBob.bodyText).not.toContain("Carol DM first");

      // Newer activity in the older DM moves it to the front without changing Channel order.
      await waitForTimestampAfter(bobSecond.message.createdAt);
      const carolSecond = await sendMessage(alice.client, carolDm.conversation.id, {
        body: "Carol DM second",
      });
      expect(carolSecond.message.sequence).toBe(2);
      const stateAfterCarol = await readState();
      expect(stateAfterCarol.channels).toEqual(expectedChannels);
      expect(stateAfterCarol.dmIds).toEqual([carolDm.conversation.id, bobDm.conversation.id]);
      expect(findDm(stateAfterCarol.entries, carolSession.user.id)?.lastActivityAt).toBe(
        carolSecond.message.createdAt,
      );

      // Sorting invariant: DMs are ordered by lastActivityAt descending, then counterpart Handle.
      const dms = stateAfterCarol.entries.filter((entry) => entry.kind === "dm");
      for (let index = 0; index < dms.length - 1; index += 1) {
        const left = dms[index]!;
        const right = dms[index + 1]!;
        const leftAt = left.lastActivityAt ?? "";
        const rightAt = right.lastActivityAt ?? "";
        expect(leftAt > rightAt).toBe(true);
      }

      // Each participant sees only their own DM and counterpart; the Admin sees none.
      const bobConversations = await listConversations(bob.client);
      expect(bobConversations.conversations.filter((entry) => entry.kind === "channel").map((entry) => entry.channel?.slug)).toEqual(["general"]);
      const bobDms = bobConversations.conversations.filter((entry) => entry.kind === "dm");
      expect(bobDms).toHaveLength(1);
      expect(bobDms[0]?.id).toBe(bobDm.conversation.id);
      expect(bobDms[0]?.dm?.counterpart).toEqual(publicMember(aliceSession.user));
      const carolConversations = await listConversations(carol.client);
      const carolDms = carolConversations.conversations.filter((entry) => entry.kind === "dm");
      expect(carolDms).toHaveLength(1);
      expect(carolDms[0]?.id).toBe(carolDm.conversation.id);
      expect(carolDms[0]?.dm?.counterpart).toEqual(publicMember(aliceSession.user));
      expect((await listConversations(admin.client)).conversations.filter((entry) => entry.kind === "dm")).toEqual([]);
      expect(
        (await listConversations(admin.client)).conversations.filter((entry) => entry.kind === "channel").map((entry) => entry.channel?.slug),
      ).toEqual(expectedChannels);
    });
  });
});

describe("DM persistence", () => {
  it("persists DM Conversations, participant pair, history, sidebar metadata, and idempotency across restarts", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "confab-dms-"));
    try {
      let dmId = "";
      let bobUserId = "";
      let aliceEmail = "";
      let alicePassword = "";
      let bobEmail = "";
      let bobPassword = "";
      let firstKey = "";
      let firstBody = "";
      let firstMessage: Message | undefined;
      let messagesBefore: Message[] = [];
      let lastActivityBefore: string | null = null;

      const first = await startApp({ dataDir });
      try {
        const admin = await setupAdmin(first);
        const alice = await joinViaInvite(first, admin.client, {
          email: "alice-dm-persist@example.test",
          handle: "alice-dm-persist",
          displayName: "Alice Persist",
        });
        const bob = await joinViaInvite(first, admin.client, {
          email: "bob-dm-persist@example.test",
          handle: "bob-dm-persist",
          displayName: "Bob Persist",
        });
        const bobSession = bob.response.json<AuthSessionResponse>();
        bobUserId = bobSession.user.id;
        aliceEmail = alice.email;
        alicePassword = alice.password;
        bobEmail = bob.email;
        bobPassword = bob.password;
        firstKey = uniqueClientMessageId();
        firstBody = "Persisted DM one";
        const created = await sendDirectMessage(alice.client, bobUserId, {
          body: firstBody,
          clientMessageId: firstKey,
        });
        dmId = created.conversation.id;
        firstMessage = created.message;
        await sendMessage(bob.client, dmId, { body: "Persisted DM two" });
        messagesBefore = (await listMessages(alice.client, dmId)).body.messages;
        const aliceConversations = await listConversations(alice.client);
        lastActivityBefore =
          findDm(aliceConversations.conversations, bobUserId)?.lastActivityAt ?? null;
        expect(lastActivityBefore).toBe(messagesBefore[0]?.createdAt ?? null);
      } finally {
        await first.stop();
      }

      const second = await startApp({ dataDir });
      try {
        const aliceClient = second.client();
        const aliceLogin = await aliceClient.post("/api/auth/login", {
          json: { email: aliceEmail, password: alicePassword },
        });
        expect(aliceLogin.status).toBe(200);
        const conversations = await listConversations(aliceClient);
        const persistedDm = findDm(conversations.conversations, bobUserId);
        expect(persistedDm?.id).toBe(dmId);
        expect(persistedDm?.dm?.counterpart?.id).toBe(bobUserId);
        expect(persistedDm?.lastActivityAt).toBe(lastActivityBefore);
        const afterRestart = await listMessages(aliceClient, dmId);
        expect(afterRestart.body.messages).toEqual(messagesBefore);

        // The idempotency key and fixed pair persisted: retrying the first Message returns it.
        const retry = await postDirectMessage(aliceClient, bobUserId, {
          body: firstBody,
          clientMessageId: firstKey,
        });
        expect(retry.status).toBe(200);
        const retryBody = retry.json<SendDirectMessageResponse>();
        expect(retryBody.message).toEqual(firstMessage);
        expect(retryBody.conversation.id).toBe(dmId);
        expect(retryBody.conversation.dm?.counterpart?.id).toBe(bobUserId);

        // The next Message joins the same DM and sequence space.
        const next = await sendMessage(aliceClient, dmId, { body: "After restart" });
        expect(next.message.sequence).toBe(3);
        expect((await dmEntries(aliceClient)).map((entry) => entry.id)).toEqual([dmId]);

        const bobClient = second.client();
        const bobLogin = await bobClient.post("/api/auth/login", {
          json: { email: bobEmail, password: bobPassword },
        });
        expect(bobLogin.status).toBe(200);
        const bobTimeline = await listMessages(bobClient, dmId);
        expect(bobTimeline.body.messages.map((entry) => entry.sequence)).toEqual([3, 2, 1]);
        expect(bobTimeline.body.messages.map((entry) => entry.body)).toEqual([
          "After restart",
          "Persisted DM two",
          "Persisted DM one",
        ]);
        expect((await dmEntries(bobClient)).map((entry) => entry.id)).toEqual([dmId]);
      } finally {
        await second.stop();
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});

describe("DM messageSend rate limiting", () => {
  it("enforces the shared per-Member messageSend rate limit on DM sends with 429 and Retry-After", async () => {
    await withApp(
      async (app) => {
        const admin = await setupAdmin(app);
        const alice = await joinViaInvite(app, admin.client, {
          email: "alice-dm-rate@example.test",
          handle: "alice-dm-rate",
          displayName: "Alice DM Rate",
        });
        const bob = await joinViaInvite(app, admin.client, {
          email: "bob-dm-rate@example.test",
          handle: "bob-dm-rate",
          displayName: "Bob DM Rate",
        });
        const aliceSession = alice.response.json<AuthSessionResponse>();
        const bobSession = bob.response.json<AuthSessionResponse>();

        // 1st attempt: Channel Message in #general; 2nd attempt: first DM to Bob.
        expect(
          (
            await postMessage(alice.client, aliceSession.generalChannel.id, {
              body: "Channel one",
            })
          ).status,
        ).toBe(201);
        expect(
          (await postDirectMessage(alice.client, bobSession.user.id, { body: "DM two" })).status,
        ).toBe(201);

        // 3rd attempt via DM route is throttled with 429 rate_limited + Retry-After.
        const limited = await postDirectMessage(alice.client, bobSession.user.id, {
          body: "DM three throttled",
        });
        expect(limited.status).toBe(429);
        expect(limited.headers.get("cache-control")).toBe("no-store");
        expect(limited.json<ApiErrorBody>().error.code).toBe("rate_limited");
        const retryAfter = Number(limited.headers.get("retry-after"));
        expect(Number.isInteger(retryAfter)).toBe(true);
        expect(retryAfter).toBeGreaterThan(0);

        // Bob is unaffected and can DM Alice back immediately.
        expect(
          (await postDirectMessage(bob.client, aliceSession.user.id, { body: "Bob replies" }))
            .status,
        ).toBe(201);

        // After the 1-second window expires, Alice can DM again.
        const recovered = await pollUntil(
          async () => {
            const response = await postDirectMessage(alice.client, bobSession.user.id, {
              body: "DM recovered",
            });
            return response.status === 201 ? response : null;
          },
          { timeoutMs: 5_000, intervalMs: 100, description: "Alice DM messageSend window recovery" },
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
