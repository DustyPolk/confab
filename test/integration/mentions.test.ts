import { describe, expect, it } from "vitest";

import {
  addReaction,
  completeFirstRunSetup,
  connectRealtime,
  createChannel,
  deleteMessage,
  editMessage,
  fetchMentions,
  fetchThread,
  joinViaInvite,
  postMessage,
  realtimeEvents,
  sendDirectMessage,
  sendMessage,
  sendReply,
  startApp,
  uploadPendingAttachment,
  waitForRealtimeEvent,
  type AppWebSocket,
  type HttpClient,
  type RunningApp,
} from "../harness";
import type {
  AuthSessionResponse,
  Message,
  MessageAuthor,
  MessageListResponse,
} from "../../src/shared/api";

const ADMIN_INPUT = {
  workspaceName: "Mentions Workspace",
  email: "admin-mentions@example.test",
  handle: "admin-mentions",
  displayName: "Admin Mentions",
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

const MENTION_KEYS = ["avatar", "displayName", "handle", "id"];

const MESSAGE_EVENT_PAYLOAD_KEYS = [
  "conversationId",
  "message",
  "rootMessageId",
  "rootThread",
  "sequence",
];

async function withApp<T>(fn: (app: RunningApp) => Promise<T>): Promise<T> {
  const app = await startApp();
  try {
    return await fn(app);
  } finally {
    await app.stop();
  }
}

interface MemberFixture {
  client: HttpClient;
  user: AuthSessionResponse["user"];
  author: MessageAuthor;
  email: string;
  handle: string;
}

async function setupAdmin(app: RunningApp): Promise<{ client: HttpClient; session: AuthSessionResponse }> {
  const setup = await completeFirstRunSetup(app, ADMIN_INPUT);
  expect(setup.response.status).toBe(201);
  return { client: setup.client, session: setup.response.json<AuthSessionResponse>() };
}

async function inviteMember(
  app: RunningApp,
  admin: HttpClient,
  label: string,
  overrides: { handle?: string; displayName?: string; email?: string } = {},
): Promise<MemberFixture> {
  const handle = overrides.handle ?? `${label}-mentions`;
  const email = overrides.email ?? `${label}@example.test`;
  const joined = await joinViaInvite(app, admin, {
    email,
    handle,
    displayName: overrides.displayName ?? `Member ${label}`,
  });
  const user = joined.response.json<AuthSessionResponse>().user;
  return {
    client: joined.client,
    user,
    author: publicMember(user),
    email: joined.email,
    handle,
  };
}

function publicMember(user: AuthSessionResponse["user"]): MessageAuthor {
  return {
    id: user.id,
    handle: user.handle,
    displayName: user.displayName,
    avatar: user.avatar,
  };
}

function messagePath(conversationId: string): string {
  return `/api/conversations/${encodeURIComponent(conversationId)}/messages`;
}

async function listMessages(
  client: HttpClient,
  conversationId: string,
): Promise<{ status: number; body: MessageListResponse; bodyText: string }> {
  const response = await client.get(messagePath(conversationId));
  return {
    status: response.status,
    body: response.json<MessageListResponse>(),
    bodyText: response.bodyText,
  };
}

async function addToChannel(
  client: HttpClient,
  channelId: string,
  userId: string,
): Promise<void> {
  const response = await client.post(`/api/channels/${encodeURIComponent(channelId)}/members`, {
    json: { userId },
  });
  expect(response.status).toBe(200);
}

async function removeFromChannel(
  client: HttpClient,
  channelId: string,
  userId: string,
): Promise<void> {
  const response = await client.delete(
    `/api/channels/${encodeURIComponent(channelId)}/members/${encodeURIComponent(userId)}`,
  );
  expect(response.status).toBe(200);
}

async function deactivateMember(client: HttpClient, userId: string): Promise<void> {
  const response = await client.patch(`/api/admin/members/${encodeURIComponent(userId)}`, {
    json: { status: "deactivated" },
  });
  expect(response.status).toBe(200);
}

function expectMentionShape(mention: MessageAuthor, responseText: string): void {
  expect(Object.keys(mention).sort()).toEqual(MENTION_KEYS);
  expect(mention.id).toMatch(/^usr_[A-Za-z0-9_-]{16}$/);
  expect(mention.handle).toMatch(/^[a-z0-9_-]{2,32}$/);
  expect(typeof mention.displayName).toBe("string");
  expect(mention.displayName.length).toBeGreaterThan(0);
  expect(typeof mention.avatar.initials).toBe("string");
  expect(typeof mention.avatar.color).toBe("string");
  expect(JSON.stringify(mention)).not.toContain("@");
  expect(responseText).not.toContain("@example.test");
}

function mentionHandles(message: { mentions: Array<{ handle: string }> }): string[] {
  return message.mentions.map((mention) => mention.handle);
}

function expectMessageKeys(message: Message): void {
  expect(Object.keys(message).sort()).toEqual(MESSAGE_KEYS);
}

function expectNoEmail(bodyText: string, emails: readonly string[]): void {
  expect(bodyText).not.toContain("@example.test");
  for (const email of emails) {
    expect(bodyText).not.toContain(email);
  }
}

describe("direct mention resolution", () => {
  it("resolves active Channel members only, and applies token boundaries", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const bob = await inviteMember(app, admin.client, "bob");
      const carol = await inviteMember(app, admin.client, "carol");
      const dave = await inviteMember(app, admin.client, "dave");
      const emails = [
        ADMIN_INPUT.email,
        bob.email,
        carol.email,
        dave.email,
      ];

      const room = await createChannel(admin.client, {
        slug: "mentions-room",
        visibility: "public",
      });
      await addToChannel(admin.client, room.channel.id, bob.user.id);

      // Active Member (bob) resolves; duplicates collapse; case-insensitive
      // matching resolves to the canonical lowercase Handle; non-member carol,
      // unknown Handles, and emails stay plain, and reserved words mention nobody by Handle.
      const sent = await sendMessage(admin.client, room.channel.id, {
        body: [
          "Hi @bob-mentions, @Bob-Mentions and @bob-mentions!",
          "cc @carol-mentions @dave-mentions @unknown-user @channel @here @everyone",
          "mail bob-mentions@elsewhere.test and user@bob-mentions and @bob-mentions@elsewhere.test",
          "overlong @" + "a".repeat(33),
        ].join("\n"),
      });
      expectMessageKeys(sent.message);
      expect(mentionHandles(sent.message)).toEqual(["bob-mentions"]);
      expect(sent.message.mentions).toEqual([bob.author]);
      expect(sent.message.channelMention).toBe("channel");
      expect(sent.message.body).toContain("@Bob-Mentions");
      for (const mention of sent.message.mentions) {
        expectMentionShape(mention, sent.response.bodyText);
      }
      expectNoEmail(sent.response.bodyText, emails);

      // Mentioning yourself resolves: the author is an active Member with access.
      const self = await sendMessage(admin.client, room.channel.id, {
        body: "Note to @admin-mentions",
      });
      expect(self.message.mentions).toEqual([publicMember(admin.session.user)]);

      // `#general` auto-joins every active Member, so bob resolves there too.
      const general = await sendMessage(admin.client, admin.session.generalChannel.id, {
        body: "@channel @here @everyone and @bob-mentions",
      });
      expect(mentionHandles(general.message)).toEqual(["bob-mentions"]);
      expect(general.message.mentions).toEqual([bob.author]);

      // Mentions do not resolve inside code spans, fenced code, link labels or
      // URLs, backslash escapes, or email-shaped text.
      const inert = await sendMessage(admin.client, room.channel.id, {
        body: [
          "`@bob-mentions`, [@bob-mentions](https://example.com/@bob-mentions), and \\@bob-mentions",
          "plus bob-mentions@elsewhere.test and @bob-mentions@elsewhere.test",
        ].join("\n"),
      });
      expect(inert.message.mentions).toEqual([]);
      const fenced = await sendMessage(admin.client, room.channel.id, {
        body: "```\n@bob-mentions\n```",
      });
      expect(fenced.message.mentions).toEqual([]);
      const bold = await sendMessage(admin.client, room.channel.id, {
        body: "**@bob-mentions** wins, and `@bob-mentions` does not",
      });
      expect(bold.message.mentions).toEqual([bob.author]);

      // Non-member mention text is ordinary body content and creates no record.
      const carolMessage = await sendMessage(admin.client, room.channel.id, {
        body: "Please ask @carol-mentions",
      });
      expect(carolMessage.message.mentions).toEqual([]);

      // Reply in a Thread carries its own Mentions independently of the root.
      const reply = await sendReply(bob.client, room.channel.id, sent.message.id, {
        body: "Replying to @admin-mentions",
      });
      expect(reply.message.mentions).toEqual([publicMember(admin.session.user)]);

      // Adding carol lets her be mentioned; removing her stops future Mentions.
      await addToChannel(admin.client, room.channel.id, carol.user.id);
      const carolJoined = await sendMessage(admin.client, room.channel.id, {
        body: "@carol-mentions welcome!",
      });
      expect(carolJoined.message.mentions).toEqual([carol.author]);
      await removeFromChannel(admin.client, room.channel.id, carol.user.id);
      const carolRemoved = await sendMessage(admin.client, room.channel.id, {
        body: "@bob-mentions and @carol-mentions",
      });
      expect(carolRemoved.message.mentions).toEqual([bob.author]);

      // An edit resolves against current access: carol is re-added, then bob is
      // deactivated, so a later edit keeps only the accessible active Member.
      await addToChannel(admin.client, room.channel.id, carol.user.id);
      const beforeDeactivation = await editMessage(admin.client, carolJoined.message.id, {
        body: "@carol-mentions and @bob-mentions",
      });
      expect(beforeDeactivation.message.mentions).toEqual([bob.author, carol.author]);
      await deactivateMember(admin.client, bob.user.id);
      const afterDeactivation = await sendMessage(admin.client, room.channel.id, {
        body: "@bob-mentions @admin-mentions",
      });
      expect(afterDeactivation.message.mentions).toEqual([publicMember(admin.session.user)]);
      const reconciled = await editMessage(admin.client, carolJoined.message.id, {
        body: "@bob-mentions and @carol-mentions",
      });
      // bob is deactivated: only carol remains in the reconciled Mention list.
      expect(reconciled.message.mentions).toEqual([carol.author]);

      // Canonical reads and Thread views carry the same structured Mentions, and
      // every response stays email-free.
      const root = sent.message;
      const listed = await listMessages(admin.client, room.channel.id);
      expect(listed.status).toBe(200);
      const listedRoot = listed.body.messages.find((message) => message.id === root.id);
      expect(listedRoot?.mentions).toEqual([bob.author]);
      expectNoEmail(listed.bodyText, emails);
      const thread = await fetchThread(admin.client, room.channel.id, root.id);
      expect(thread.root.mentions).toEqual([bob.author]);
      expect(thread.replies.find((entry) => entry.id === reply.message.id)?.mentions).toEqual([
        publicMember(admin.session.user),
      ]);
      expectNoEmail(thread.response.bodyText, emails);

      // Attachment-only Messages have an empty body and no Mentions.
      const upload = await uploadPendingAttachment(admin.client, {
        filename: "note.txt",
        contentType: "text/plain",
        bytes: new Uint8Array([1, 2, 3, 4]),
      });
      const attachmentOnly = await sendMessage(admin.client, room.channel.id, {
        body: "",
        attachmentIds: [upload.attachment.id],
      });
      expect(attachmentOnly.message.body).toBe("");
      expect(attachmentOnly.message.mentions).toEqual([]);
      expect(attachmentOnly.message.attachments).toHaveLength(1);

      // Message bodies and mentions are never written to logs, and no email leaks.
      const logs = app.logs.combined.text;
      expect(logs).not.toContain("Hi @bob-mentions");
      expect(logs).not.toContain("Replying to @admin-mentions");
      for (const email of emails) {
        expect(logs).not.toContain(email);
      }
    });
  }, 30_000);

  it("resolves DM mentions only to active DM participants", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const bob = await inviteMember(app, admin.client, "bob");
      const carol = await inviteMember(app, admin.client, "carol");

      const dm = await sendDirectMessage(admin.client, bob.user.id, {
        body: "@bob-mentions hi @carol-mentions and @admin-mentions",
      });
      expectMessageKeys(dm.message);
      // Both active participants resolve (self-mentions included); carol is an
      // active Member but not a DM participant, so her Handle stays plain.
      expect(mentionHandles(dm.message)).toEqual(["admin-mentions", "bob-mentions"]);
      expect(dm.message.mentions).toEqual([publicMember(admin.session.user), bob.author]);

      const listed = await listMessages(admin.client, dm.conversation.id);
      expect(
        listed.body.messages.find((message) => message.id === dm.message.id)?.mentions,
      ).toEqual([publicMember(admin.session.user), bob.author]);

      // Replies in a DM Thread follow the same participant rule.
      const reply = await sendReply(admin.client, dm.conversation.id, dm.message.id, {
        body: "Reply for @bob-mentions and @carol-mentions",
      });
      expect(reply.message.mentions).toEqual([bob.author]);
      const thread = await fetchThread(bob.client, dm.conversation.id, dm.message.id);
      expect(thread.root.mentions).toEqual([publicMember(admin.session.user), bob.author]);
      expect(thread.replies.map((entry) => entry.id)).toEqual([reply.message.id]);
      expect(thread.replies[0]?.mentions).toEqual([bob.author]);

      // Once bob is deactivated, sending new DM Messages is rejected, history
      // stays readable with its original Mentions, and editing an existing DM
      // Message resolves only the still-active DM participant's Handle.
      await deactivateMember(admin.client, bob.user.id);
      const blockedSend = await postMessage(admin.client, dm.conversation.id, {
        body: "@bob-mentions are you there? @admin-mentions here",
      });
      expect(blockedSend.status).toBe(409);
      expect(blockedSend.json()).toEqual({
        error: {
          code: "member_not_active",
          message: "Deactivated Members cannot be messaged.",
        },
      });
      const history = await listMessages(admin.client, dm.conversation.id);
      expect(
        history.body.messages.find((message) => message.id === dm.message.id)?.mentions,
      ).toEqual([publicMember(admin.session.user), bob.author]);
      const replyRead = await fetchThread(admin.client, dm.conversation.id, dm.message.id);
      expect(replyRead.root.mentions).toEqual([publicMember(admin.session.user), bob.author]);
      expect(replyRead.replies[0]?.mentions).toEqual([bob.author]);
      const editedAfterDeactivation = await editMessage(admin.client, reply.message.id, {
        body: "@bob-mentions are you there? @admin-mentions here",
      });
      expect(editedAfterDeactivation.message.mentions).toEqual([publicMember(admin.session.user)]);
    });
  }, 30_000);
});

describe("mentioning a whole Channel", () => {
  it("alerts who is online with @here and everyone with @channel, live and in the Mentions view", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const bob = await inviteMember(app, admin.client, "bob");
      const carol = await inviteMember(app, admin.client, "carol");
      const general = admin.session.generalChannel.id;
      const socket = await connectRealtime(app, bob.client);

      const here = await sendMessage(admin.client, general, { body: "@here lunch?" });
      expect(here.message).toMatchObject({ channelMention: "here", mentions: [] });
      const readState = await waitForRealtimeEvent(socket, "read-state.updated");
      expect(readState.payload.conversationReadState).toMatchObject({ unreadMentionCount: 1 });
      const everyone = await sendMessage(admin.client, general, { body: "@channel dinner?" });

      const seenBy = async (client: HttpClient) =>
        (await fetchMentions(client)).mentions.map((item) => item.messageId);
      expect(await seenBy(bob.client)).toEqual([everyone.message.id, here.message.id]);
      expect(await seenBy(carol.client)).toEqual([everyone.message.id]);
      expect(await seenBy(admin.client)).toEqual([]);
      await socket.close();
    });
  });

  it("refuses the words as Handles for new Members", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      for (const handle of ["channel", "here", "everyone"]) {
        await expect(inviteMember(app, admin.client, `reserved-${handle}`, { handle })).rejects.toThrow(
          /mentions a whole channel/,
        );
      }
    });
  });
});

describe("mention reconciliation on edit and deletion", () => {
  it("atomically adds, removes, and replaces Mentions on edit and clears them on deletion", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const bob = await inviteMember(app, admin.client, "bob");
      const carol = await inviteMember(app, admin.client, "carol");
      const room = await createChannel(admin.client, {
        slug: "mention-edits",
        visibility: "public",
      });
      await addToChannel(admin.client, room.channel.id, bob.user.id);
      await addToChannel(admin.client, room.channel.id, carol.user.id);

      const root = await sendMessage(admin.client, room.channel.id, {
        body: "Initial @bob-mentions",
      });
      expect(root.message.mentions).toEqual([bob.author]);
      const seq = root.message.sequence;
      const createdAt = root.message.createdAt;

      // Edit replaces the Mention with another Member's, preserving identity and order.
      const replaced = await editMessage(admin.client, root.message.id, {
        body: "Now @carol-mentions instead",
      });
      expect(replaced.message.mentions).toEqual([carol.author]);
      expect(replaced.message.sequence).toBe(seq);
      expect(replaced.message.createdAt).toBe(createdAt);
      expect(replaced.message.editedAt).not.toBeNull();
      expect(replaced.message.body).toBe("Now @carol-mentions instead");

      // Adding a second Mention records both in Handle order.
      const both = await editMessage(admin.client, root.message.id, {
        body: "@carol-mentions and @bob-mentions and @carol-mentions again",
      });
      expect(both.message.mentions).toEqual([bob.author, carol.author]);

      // Removing all Handles clears the records (still a live Message).
      const cleared = await editMessage(admin.client, root.message.id, {
        body: "No mentions now",
      });
      expect(cleared.message.mentions).toEqual([]);

      // Re-adding works, and removing carol from the Channel drops her on the
      // next edit while keeping bob's Mention.
      const readded = await editMessage(admin.client, root.message.id, {
        body: "@carol-mentions and @bob-mentions",
      });
      expect(mentionHandles(readded.message)).toEqual(["bob-mentions", "carol-mentions"]);
      await removeFromChannel(admin.client, room.channel.id, carol.user.id);
      const afterRemoval = await editMessage(admin.client, root.message.id, {
        body: "@carol-mentions and @bob-mentions",
      });
      expect(afterRemoval.message.mentions).toEqual([bob.author]);

      // Replies reconcile independently of their root.
      const reply = await sendReply(bob.client, room.channel.id, root.message.id, {
        body: "Reply for @admin-mentions",
      });
      expect(reply.message.mentions).toEqual([publicMember(admin.session.user)]);
      const editedReply = await editMessage(bob.client, reply.message.id, {
        body: "Reply for @carol-mentions",
      });
      expect(editedReply.message.mentions).toEqual([]);
      const editedReplyTwo = await editMessage(bob.client, reply.message.id, {
        body: "Reply for @admin-mentions and @bob-mentions",
      });
      expect(mentionHandles(editedReplyTwo.message)).toEqual(["admin-mentions", "bob-mentions"]);

      // Deleting clears Mentions from the Tombstone response, reads, and Thread.
      const deleted = await deleteMessage(admin.client, root.message.id);
      expect(deleted.message.deletedAt).not.toBeNull();
      expect(deleted.message.body).toBe("");
      expect(deleted.message.mentions).toEqual([]);
      expectMessageKeys(deleted.message);
      const readAfterDelete = await listMessages(admin.client, room.channel.id);
      const tombstone = readAfterDelete.body.messages.find(
        (message) => message.id === root.message.id,
      );
      expect(tombstone?.mentions).toEqual([]);
      expect(tombstone?.body).toBe("");
      const threadAfterRootDelete = await fetchThread(admin.client, room.channel.id, root.message.id);
      expect(threadAfterRootDelete.root.deletedAt).not.toBeNull();
      expect(threadAfterRootDelete.root.mentions).toEqual([]);
      expect(threadAfterRootDelete.replies[0]?.mentions).toEqual([
        publicMember(admin.session.user),
        bob.author,
      ]);

      // Deleting a Reply clears its Mentions and keeps the Tombstone in the Thread.
      const deletedReply = await deleteMessage(admin.client, reply.message.id);
      expect(deletedReply.message.mentions).toEqual([]);
      expect(deletedReply.message.deletedAt).not.toBeNull();
      const threadAfterReplyDelete = await fetchThread(
        admin.client,
        room.channel.id,
        root.message.id,
      );
      expect(threadAfterReplyDelete.replies[0]?.deletedAt).not.toBeNull();
      expect(threadAfterReplyDelete.replies[0]?.mentions).toEqual([]);

      // A Tombstoned Message rejects edits and new Mentions.
      const editAfterDelete = await editMessage(admin.client, root.message.id, {
        body: "@bob-mentions",
      }).catch((error: unknown) => error);
      expect(editAfterDelete).toBeInstanceOf(Error);
      expect(String(editAfterDelete)).toContain("409");
      expect((await postMessage(admin.client, room.channel.id, { body: "after delete" })).status).toBe(201);
    });
  }, 30_000);
});

describe("mention realtime delivery and reconnect", () => {
  it("carries structured Mentions on create, edit, reaction, Reply, and delete events and recovers on reconnect", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const bob = await inviteMember(app, admin.client, "bob");
      const carol = await inviteMember(app, admin.client, "carol");
      const room = await createChannel(admin.client, {
        slug: "mention-realtime",
        visibility: "public",
      });
      await addToChannel(admin.client, room.channel.id, bob.user.id);

      const adminSocket = await connectRealtime(app, admin.client);
      const bobSocket = await connectRealtime(app, bob.client);
      const carolSocket = await connectRealtime(app, carol.client);
      const sockets: AppWebSocket[] = [adminSocket, bobSocket, carolSocket];
      try {
        // message.created carries resolved Mentions; non-members receive nothing.
        const root = await sendMessage(admin.client, room.channel.id, {
          body: "Live mention @bob-mentions",
        });
        for (const socket of [adminSocket, bobSocket]) {
          const event = await waitForRealtimeEvent(
            socket,
            "message.created",
            (candidate) => candidate.payload.message.id === root.message.id,
          );
          expect(Object.keys(event.payload).sort()).toEqual([
            "clientMessageId",
            "conversationId",
            "message",
            "rootMessageId",
            "rootThread",
            "sequence",
          ]);
          expectMessageKeys(event.payload.message);
          expect(event.payload.message.mentions).toEqual([bob.author]);
          expect(event.payload.rootThread).toBeNull();
        }

        // Edits reconcile Mentions in message.updated for every authorized socket.
        const edited = await editMessage(admin.client, root.message.id, {
          body: "Edited mention @admin-mentions",
        });
        expect(edited.message.mentions).toEqual([publicMember(admin.session.user)]);
        for (const socket of [adminSocket, bobSocket]) {
          const event = await waitForRealtimeEvent(
            socket,
            "message.updated",
            (candidate) => candidate.payload.message.id === root.message.id,
          );
          expect(Object.keys(event.payload).sort()).toEqual(MESSAGE_EVENT_PAYLOAD_KEYS);
          expect(event.payload.message.mentions).toEqual([publicMember(admin.session.user)]);
          expect(event.payload.message.editedAt).not.toBeNull();
        }

        // reaction.updated is viewer-specific and preserves the Message's Mentions.
        const reacted = await addReaction(bob.client, root.message.id, "👍");
        expect(reacted.message.mentions).toEqual([publicMember(admin.session.user)]);
        const adminReactionEvent = await waitForRealtimeEvent(
          adminSocket,
          "reaction.updated",
          (candidate) => candidate.payload.message.id === root.message.id,
        );
        expect(adminReactionEvent.payload.message.mentions).toEqual([
          publicMember(admin.session.user),
        ]);
        expect(adminReactionEvent.payload.message.reactions[0]?.reactedByMe).toBe(false);
        const bobReactionEvent = await waitForRealtimeEvent(
          bobSocket,
          "reaction.updated",
          (candidate) => candidate.payload.message.id === root.message.id,
        );
        expect(bobReactionEvent.payload.message.mentions).toEqual([
          publicMember(admin.session.user),
        ]);
        expect(bobReactionEvent.payload.message.reactions[0]?.reactedByMe).toBe(true);

        // Replies carry their own Mentions in message.created plus rootThread.
        const reply = await sendReply(bob.client, room.channel.id, root.message.id, {
          body: "Reply ping @admin-mentions",
        });
        for (const socket of [adminSocket, bobSocket]) {
          const event = await waitForRealtimeEvent(
            socket,
            "message.created",
            (candidate) => candidate.payload.message.id === reply.message.id,
          );
          expect(event.payload.message.rootMessageId).toBe(root.message.id);
          expect(event.payload.message.mentions).toEqual([publicMember(admin.session.user)]);
          expect(event.payload.rootThread?.replyCount).toBe(1);
        }

        // Deletion clears Mentions in the Tombstone event while preserving Replies.
        const deleted = await deleteMessage(admin.client, root.message.id);
        expect(deleted.message.mentions).toEqual([]);
        for (const socket of [adminSocket, bobSocket]) {
          const event = await waitForRealtimeEvent(
            socket,
            "message.deleted",
            (candidate) => candidate.payload.message.id === root.message.id,
          );
          expect(Object.keys(event.payload).sort()).toEqual(MESSAGE_EVENT_PAYLOAD_KEYS);
          expect(event.payload.rootMessageId).toBeNull();
          expect(event.payload.rootThread).toBeNull();
          expect(event.payload.message.deletedAt).not.toBeNull();
          expect(event.payload.message.mentions).toEqual([]);
          expect(event.payload.message.body).toBe("");
        }

        // A Member who never had Channel access received no Conversation events,
        // and no event payload leaked an email address.
        expect(
          realtimeEvents(carolSocket).filter(
            (event) => event.type !== "presence.snapshot" && event.type !== "presence.updated",
          ),
        ).toEqual([]);
        for (const event of realtimeEvents(adminSocket)) {
          expect(JSON.stringify(event)).not.toContain("@example.test");
        }

        // Reconnect: a fresh socket does not replay old events; the HTTP re-fetch
        // returns the Mentions missed while disconnected.
        await bobSocket.close();
        const offlineRoot = await sendMessage(admin.client, room.channel.id, {
          body: "Missed while offline @bob-mentions",
        });
        const reconnectSocket = await connectRealtime(app, bob.client);
        sockets.push(reconnectSocket);
        expect(
          realtimeEvents(reconnectSocket).filter(
            (event) => event.type !== "presence.snapshot" && event.type !== "presence.updated",
          ),
        ).toEqual([]);
        const history = await listMessages(bob.client, room.channel.id);
        const recovered = history.body.messages.find(
          (message) => message.id === offlineRoot.message.id,
        );
        expect(recovered?.mentions).toEqual([bob.author]);
        const thread = await fetchThread(bob.client, room.channel.id, root.message.id);
        expect(thread.root.mentions).toEqual([]);
        expect(thread.replies[0]?.mentions).toEqual([publicMember(admin.session.user)]);
      } finally {
        await Promise.all(
          sockets.map((socket) => socket.close().catch(() => undefined)),
        );
      }
    });
  }, 30_000);
});

describe("formatting source and raw-HTML safety inputs", () => {
  it("stores and returns Markdown, raw HTML, embeds, and unsafe-link source verbatim while resolving only visible Mentions", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const bob = await inviteMember(app, admin.client, "bob");
      const room = await createChannel(admin.client, {
        slug: "format-source",
        visibility: "public",
      });
      await addToChannel(admin.client, room.channel.id, bob.user.id);

      // Rendering safety itself is verified in the Chromium suite (no injected
      // script/img/iframe, no unsafe hrefs). This running-app test proves the
      // server treats Message bodies as inert canonical source: Markdown, raw
      // HTML, embeds, and unsafe link schemes round-trip byte-for-byte through
      // sends, timeline reads, Thread reads, and realtime events, and only the
      // visible blockquote token becomes a structured Mention. The same Handle
      // inside inline code, fenced code, a link label/URL, or a raw HTML
      // attribute is never parsed as a Mention and creates no duplicate row.
      const body = [
        "Hello **bold** and *italic* and ~~strike~~ and `@bob-mentions`.",
        "",
        "```ts",
        'const html = "<script>alert(1)</script>"; // @bob-mentions',
        "```",
        "",
        "> quoted **line** for @bob-mentions",
        "",
        '<script>window.__pwned = true</script> <img src="https://evil.example/p.png" onerror="window.__pwned = true"> <iframe src="https://evil.example/e"></iframe>',
        '<a href="@bob-mentions">not a mention</a> and [@bob-mentions](https://example.com/@bob-mentions)',
        "Unsafe [click](javascript:alert(1)) and [data](data:text/html,<script>alert(1)</script>) and safe [docs](https://example.com/docs).",
      ].join("\n");
      expect(body.length).toBeLessThan(10_000);

      const bobSocket = await connectRealtime(app, bob.client);
      try {
        const sent = await sendMessage(admin.client, room.channel.id, { body });
        expect(sent.response.status).toBe(201);
        expect(sent.message.body).toBe(body);
        expect(sent.message.mentions).toEqual([bob.author]);
        expectNoEmail(sent.response.bodyText, [ADMIN_INPUT.email, bob.email]);

        const listed = await listMessages(admin.client, room.channel.id);
        expect(listed.status).toBe(200);
        expect(listed.body.messages.find((message) => message.id === sent.message.id)?.body).toBe(
          body,
        );
        expect(
          listed.body.messages.find((message) => message.id === sent.message.id)?.mentions,
        ).toEqual([bob.author]);

        const thread = await fetchThread(admin.client, room.channel.id, sent.message.id);
        expect(thread.root.body).toBe(body);
        expect(thread.root.mentions).toEqual([bob.author]);

        // Every authorized tab receives the same uninterpreted source and
        // structured Mention data; the client renderer is the only place the
        // Markdown subset is applied.
        const event = await waitForRealtimeEvent(
          bobSocket,
          "message.created",
          (candidate) => candidate.payload.message.id === sent.message.id,
        );
        expect(event.payload.message.body).toBe(body);
        expect(event.payload.message.mentions).toEqual([bob.author]);
        const serialized = JSON.stringify(event);
        expect(serialized).toContain("window.__pwned");
        expect(serialized).toContain("javascript:alert(1)");

        // The authored source is plain text to the server: editing to Markdown
        // without Mentions keeps the raw markup and clears the structured list.
        const edited = await editMessage(admin.client, sent.message.id, {
          body: "Edited **bold** and <script>window.__pwned = true</script>",
        });
        expect(edited.message.body).toBe(
          "Edited **bold** and <script>window.__pwned = true</script>",
        );
        expect(edited.message.mentions).toEqual([]);
      } finally {
        await bobSocket.close().catch(() => undefined);
      }
    });
  }, 30_000);
});
