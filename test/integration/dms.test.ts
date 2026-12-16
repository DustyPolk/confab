import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  completeFirstRunSetup,
  joinViaInvite,
  readConversations,
  sendDirectMessage,
  sendMessage,
  startApp,
  uniqueClientMessageId,
  type HttpClient,
  type RunningApp,
  type StartAppOptions,
} from "../harness";
import type {
  ApiErrorBody,
  ConversationSummaryBody,
  MessageBody,
  MessageListBody,
  SendDirectMessageBody,
  SessionBody,
} from "./api-types";

const ADMIN_INPUT = {
  workspaceName: "DM Workspace",
  email: "admin-dms@example.test",
  handle: "admin-dms",
  displayName: "Admin DMs",
  password: "correct-horse-battery",
} as const;

const MESSAGE_KEYS = [
  "author",
  "body",
  "clientMessageId",
  "conversationId",
  "createdAt",
  "deletedAt",
  "editedAt",
  "id",
  "rootMessageId",
  "sequence",
];

const AUTHOR_KEYS = ["avatar", "displayName", "handle", "id"];
const AVATAR_KEYS = ["color", "initials"];

const CONVERSATION_SUMMARY_KEYS = [
  "channel",
  "dm",
  "id",
  "kind",
  "lastActivityAt",
  "unreadCount",
  "unreadMentionCount",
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
  session: SessionBody;
}

async function setupAdmin(
  app: RunningApp,
  input: Partial<typeof ADMIN_INPUT> = {},
): Promise<AdminSession> {
  const setup = await completeFirstRunSetup(app, { ...ADMIN_INPUT, ...input });
  expect(setup.response.status).toBe(201);
  return { client: setup.client, session: setup.response.json<SessionBody>() };
}

function messagePath(conversationId: string): string {
  return `/api/conversations/${encodeURIComponent(conversationId)}/messages`;
}

async function listMessages(
  client: HttpClient,
  conversationId: string,
  query = "",
): Promise<{ status: number; body: MessageListBody; bodyText: string }> {
  const response = await client.get(`${messagePath(conversationId)}${query}`);
  return {
    status: response.status,
    body: response.json<MessageListBody>(),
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
function publicMember(user: SessionBody["user"]): {
  id: string;
  handle: string;
  displayName: string;
  avatar: { initials: string; color: string };
} {
  return {
    id: user.id,
    handle: user.handle,
    displayName: user.displayName,
    avatar: user.avatar,
  };
}

function assertCanonicalMessageShape(message: MessageBody): void {
  expect(Object.keys(message).sort()).toEqual(MESSAGE_KEYS);
  expect(message.id).toMatch(/^msg_[A-Za-z0-9_-]{16}$/);
  expect(Number.isInteger(message.sequence)).toBe(true);
  expect(message.sequence).toBeGreaterThanOrEqual(1);
  expect(Number.isNaN(Date.parse(message.createdAt))).toBe(false);
  expect(message.rootMessageId).toBeNull();
  expect(message.editedAt).toBeNull();
  expect(message.deletedAt).toBeNull();
}

function expectMessageAuthor(message: MessageBody, user: SessionBody["user"]): void {
  expect(Object.keys(message.author).sort()).toEqual(AUTHOR_KEYS);
  expect(Object.keys(message.author.avatar).sort()).toEqual(AVATAR_KEYS);
  expect(message.author).toEqual(publicMember(user));
}

function assertDmSummaryShape(summary: ConversationSummaryBody): void {
  expect(Object.keys(summary).sort()).toEqual(CONVERSATION_SUMMARY_KEYS);
  expect(summary.kind).toBe("dm");
  expect(summary.channel).toBeNull();
  expect(summary.dm).not.toBeNull();
  expect(Object.keys(summary.dm ?? {}).sort()).toEqual(DM_SUMMARY_KEYS);
  expect(Object.keys(summary.dm?.counterpart ?? {}).sort()).toEqual(AUTHOR_KEYS);
  expect(Object.keys(summary.dm?.counterpart.avatar ?? {}).sort()).toEqual(AVATAR_KEYS);
}

function findDm(
  conversations: readonly ConversationSummaryBody[],
  counterpartId: string,
): ConversationSummaryBody | undefined {
  return conversations.find(
    (conversation) =>
      conversation.kind === "dm" && conversation.dm?.counterpart.id === counterpartId,
  );
}

async function listConversations(client: HttpClient): Promise<{
  conversations: ConversationSummaryBody[];
  bodyText: string;
}> {
  const response = await client.get("/api/conversations");
  expect(response.status).toBe(200);
  return {
    conversations: response.json<{ conversations: ConversationSummaryBody[] }>().conversations,
    bodyText: response.bodyText,
  };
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
      const aliceSession = alice.response.json<SessionBody>();
      const bobSession = bob.response.json<SessionBody>();
      const carolSession = carol.response.json<SessionBody>();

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
      const responseBody = sent.response.json<SendDirectMessageBody>();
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
        clientMessageId,
        rootMessageId: null,
        createdAt: message.createdAt,
        editedAt: null,
        deletedAt: null,
      } satisfies MessageBody);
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
      });
      expect(bobAfter.conversations[1]).toEqual({
        id: conversation.id,
        kind: "dm",
        channel: null,
        dm: { counterpart: publicMember(aliceSession.user) },
        lastActivityAt: message.createdAt,
        unreadCount: 0,
        unreadMentionCount: 0,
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
      expect(aliceRead.body).toEqual({ messages: [message], nextCursor: null });
      expectEmailFree(aliceRead.bodyText, [
        ADMIN_INPUT.email,
        alice.email,
        bob.email,
        carol.email,
      ]);
      const bobRead = await listMessages(bob.client, conversation.id);
      expect(bobRead.status).toBe(200);
      expect(bobRead.body).toEqual({ messages: [message], nextCursor: null });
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
