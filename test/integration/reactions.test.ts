import { describe, expect, it } from "vitest";

import {
  addReaction,
  completeFirstRunSetup,
  connectRealtime,
  createChannel,
  deleteMessage,
  editMessage,
  fetchThread,
  joinViaInvite,
  messageReactionPath,
  messageReactionsPath,
  patchMessage,
  pollUntil,
  postMessage,
  postReaction,
  postReply,
  realtimeEventsOfType,
  removeReaction,
  requestDeleteMessage,
  requestDeleteReaction,
  sendDirectMessage,
  sendMessage,
  sendReply,
  startApp,
  uniqueClientMessageId,
  waitForRealtimeEvent,
  type AppWebSocket,
  type HttpClient,
  type HttpResponse,
  type RunningApp,
  type StartAppOptions,
} from "../harness";
import {
  MAX_DISTINCT_REACTIONS_PER_MESSAGE,
  REACTION_PICKER_EMOJIS,
} from "../../src/shared/reactions";
import type {
  ApiErrorBody,
  AuthSessionResponse,
  Message,
  MessageAuthor,
  MessageListResponse,
  ReactionMutationResponse,
  ReactionSummary,
} from "../../src/shared/api";

const ADMIN_INPUT = {
  workspaceName: "Reactions Workspace",
  email: "admin-reactions@example.test",
  handle: "admin-reactions",
  displayName: "Admin Reactions",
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

const REACTION_SUMMARY_KEYS = ["count", "emoji", "reactedByMe", "reactors"];
const REACTOR_KEYS = ["avatar", "displayName", "handle", "id"];

const EMOJI_CASES = {
  grin: "😀",
  heart: "❤️",
  fire: "🔥",
  thumbsUp: "👍",
  thumbsUpMedium: "👍🏽",
  technologist: "👩‍💻",
  family: "👨‍👩‍👧‍👦",
  rainbowFlag: "🏳️‍🌈",
  usFlag: "🇺🇸",
  keycapOne: "1️⃣",
  englandFlag: "🏴󠁧󠁢󠁥󠁮󠁧󠁿",
  shrugMediumWoman: "🤷🏽‍♀️",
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

async function setupAdmin(app: RunningApp): Promise<AdminSession> {
  const setup = await completeFirstRunSetup(app, ADMIN_INPUT);
  expect(setup.response.status).toBe(201);
  return { client: setup.client, session: setup.response.json<AuthSessionResponse>() };
}

interface MemberFixture {
  client: HttpClient;
  user: AuthSessionResponse["user"];
  /** Email-free author reference, matching how reactors are exposed on Messages. */
  author: MessageAuthor;
  email: string;
}

async function inviteMember(
  app: RunningApp,
  admin: HttpClient,
  label: string,
): Promise<MemberFixture> {
  const joined = await joinViaInvite(app, admin, {
    email: `${label}@example.test`,
    handle: label,
    displayName: `Member ${label}`,
  });
  const user = joined.response.json<AuthSessionResponse>().user;
  return {
    client: joined.client,
    user,
    author: {
      id: user.id,
      handle: user.handle,
      displayName: user.displayName,
      avatar: user.avatar,
    },
    email: joined.email,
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

function expectStructuredError(response: HttpResponse, status: number, code: string): void {
  expect(response.status).toBe(status);
  expect(response.headers.get("content-type")).toContain("application/json");
  expect(response.headers.get("cache-control")).toBe("no-store");
  const error = response.json<ApiErrorBody>().error;
  expect(error.code).toBe(code);
  expect(typeof error.message).toBe("string");
  expect(error.message.length).toBeGreaterThan(0);
}

function expectCanonicalMessageShape(message: Message): void {
  expect(Object.keys(message).sort()).toEqual(MESSAGE_KEYS);
  expect(message.id).toMatch(/^msg_[A-Za-z0-9_-]{16}$/);
  expect(Number.isInteger(message.sequence)).toBe(true);
  expect(message.sequence).toBeGreaterThanOrEqual(1);
  expect(Number.isNaN(Date.parse(message.createdAt))).toBe(false);
  expect(Number.isInteger(message.reactionsVersion)).toBe(true);
  expect(message.reactionsVersion).toBeGreaterThanOrEqual(0);
  expect(Array.isArray(message.reactions)).toBe(true);
  for (const summary of message.reactions) {
    expectReactionSummaryShape(summary);
  }
}

function expectReactionSummaryShape(summary: ReactionSummary): void {
  expect(Object.keys(summary).sort()).toEqual(REACTION_SUMMARY_KEYS);
  expect(typeof summary.emoji).toBe("string");
  expect(Number.isInteger(summary.count)).toBe(true);
  expect(summary.count).toBeGreaterThanOrEqual(1);
  expect(summary.count).toBe(summary.reactors.length);
  expect(typeof summary.reactedByMe).toBe("boolean");
  for (const reactor of summary.reactors) {
    expect(Object.keys(reactor).sort()).toEqual(REACTOR_KEYS);
    expect(typeof reactor.id).toBe("string");
    expect(typeof reactor.handle).toBe("string");
    expect(typeof reactor.displayName).toBe("string");
    expect(typeof reactor.avatar.initials).toBe("string");
    expect(typeof reactor.avatar.color).toBe("string");
    expect(JSON.stringify(reactor)).not.toContain("@");
  }
}

/** Finds one emoji group on a Message summary, failing with a useful message. */
function reactionOf(
  message: { reactions: ReactionSummary[] },
  emoji: string,
): ReactionSummary | undefined {
  return message.reactions.find((summary) => summary.emoji === emoji);
}

function expectReaction(
  message: { reactions: ReactionSummary[] },
  emoji: string,
): ReactionSummary {
  const summary = reactionOf(message, emoji);
  if (summary === undefined) {
    throw new Error(
      `Expected a ${JSON.stringify(emoji)} Reaction; found ${JSON.stringify(
        message.reactions.map((entry) => entry.emoji),
      )}`,
    );
  }
  expectReactionSummaryShape(summary);
  return summary;
}

/** Asserts the exact set of reactors (order can depend on reaction timestamps). */
function expectReactors(summary: ReactionSummary, expected: readonly string[]): void {
  expect([...summary.reactors.map((reactor) => reactor.id)].sort()).toEqual([...expected].sort());
  expect(summary.count).toBe(expected.length);
}

function expectNoEmailLeak(text: string): void {
  expect(text).not.toContain("@example.test");
  expect(text).not.toContain("example.test");
}

function waitForReactionUpdated(
  socket: AppWebSocket,
  messageId: string,
  version: number,
) {
  return waitForRealtimeEvent(
    socket,
    "reaction.updated",
    (event) =>
      event.payload.messageId === messageId &&
      event.payload.message.reactionsVersion === version,
    { description: `reaction.updated for ${messageId} at version ${version}` },
  );
}

/**
 * Sends a fence Message and waits until each socket has observed it, proving
 * that earlier fanout work has been delivered (or was never sent) before a
 * negative assertion about buffered events.
 */
async function fenceConversation(
  sender: HttpClient,
  conversationId: string,
  sockets: readonly AppWebSocket[],
  label: string,
): Promise<void> {
  const fence = await sendMessage(sender, conversationId, { body: `fence:${label}` });
  await Promise.all(
    sockets.map((socket) =>
      waitForRealtimeEvent(
        socket,
        "message.created",
        (event) => event.payload.message.id === fence.message.id,
        { description: `fence ${label}` },
      ),
    ),
  );
}

async function timelineMessage(
  client: HttpClient,
  conversationId: string,
  messageId: string,
): Promise<Message> {
  const timeline = await listMessages(client, conversationId);
  const message = timeline.body.messages.find((entry) => entry.id === messageId);
  if (message === undefined) {
    throw new Error(`Message ${messageId} was not in the timeline for ${conversationId}.`);
  }
  return message;
}

interface ReactionFixture {
  app: RunningApp;
  admin: AdminSession;
  alice: MemberFixture;
  bob: MemberFixture;
  room: { id: string; slug: string };
  root: Message;
}

async function setupReactionRoom(app: RunningApp): Promise<ReactionFixture> {
  const admin = await setupAdmin(app);
  const alice = await inviteMember(app, admin.client, "alice-reactions");
  const bob = await inviteMember(app, admin.client, "bob-reactions");
  const created = await createChannel(alice.client, {
    slug: "reaction-room",
    visibility: "public",
  });
  expect((await bob.client.post(`/api/channels/${created.channel.id}/join`)).status).toBe(200);
  const root = await sendMessage(alice.client, created.channel.id, {
    body: "Reaction root message",
  });
  return { app, admin, alice, bob, room: created.channel, root: root.message };
}

describe("adding and removing Reactions", () => {
  it("adds, deduplicates, multiplies, and removes a Member's own Reactions with viewer-aware deterministic summaries", async () => {
    await withApp(async (app) => {
      const fixture = await setupReactionRoom(app);
      const { alice, bob, room, root } = fixture;

      // A new Message carries an empty Reaction summary and revision 0.
      expectCanonicalMessageShape(root);
      expect(root.reactions).toEqual([]);
      expect(root.reactionsVersion).toBe(0);

      // Bob adds 😀: the response is the canonical Message with the updated summary.
      const bobFirst = await addReaction(bob.client, root.id, EMOJI_CASES.grin);
      expect(bobFirst.response.status).toBe(200);
      expect(bobFirst.response.headers.get("cache-control")).toBe("no-store");
      const mutationBody = bobFirst.response.json<ReactionMutationResponse>();
      expect(Object.keys(mutationBody)).toEqual(["message"]);
      expectCanonicalMessageShape(bobFirst.message);
      // Bob is not a participant in the root's Thread, so his viewer-specific
      // `threadParticipant` is false while Alice (the root author) sees true.
      expect(bobFirst.message).toEqual({
        ...root,
        threadParticipant: false,
        reactions: [
          {
            emoji: EMOJI_CASES.grin,
            count: 1,
            reactors: [bob.author],
            reactedByMe: true,
          },
        ],
        reactionsVersion: 1,
      });
      expect(bobFirst.message.author.id).toBe(alice.user.id);
      expect(bobFirst.message.body).toBe("Reaction root message");
      expect(bobFirst.message.sequence).toBe(root.sequence);

      // Alice sees the same Reaction from her own perspective (reactedByMe false).
      const aliceTimeline = await listMessages(alice.client, room.id);
      expect(aliceTimeline.status).toBe(200);
      expectCanonicalMessageShape(aliceTimeline.body.messages[0]!);
      const aliceView = aliceTimeline.body.messages[0]!;
      expect(aliceView.reactionsVersion).toBe(1);
      const aliceGrin = expectReaction(aliceView, EMOJI_CASES.grin);
      expect(aliceGrin.count).toBe(1);
      expectReactors(aliceGrin, [bob.user.id]);
      expect(aliceGrin.reactedByMe).toBe(false);
      expectNoEmailLeak(aliceTimeline.bodyText);
      expectNoEmailLeak(bobFirst.response.bodyText);

      // Adding the same (Message, Member, emoji) again is idempotent: no change, no version bump.
      const bobRepeat = await addReaction(bob.client, root.id, EMOJI_CASES.grin);
      expect(bobRepeat.message.reactionsVersion).toBe(1);
      expect(bobRepeat.message.reactions).toEqual(bobFirst.message.reactions);

      // Alice reacts with the same emoji: count 2, both reactors, viewer-aware flags.
      const aliceGrinAdd = await addReaction(alice.client, root.id, EMOJI_CASES.grin);
      expect(aliceGrinAdd.message.reactionsVersion).toBe(2);
      const aliceGrinSummary = expectReaction(aliceGrinAdd.message, EMOJI_CASES.grin);
      expect(aliceGrinSummary.count).toBe(2);
      expectReactors(aliceGrinSummary, [alice.user.id, bob.user.id]);
      expect(aliceGrinSummary.reactedByMe).toBe(true);
      const bobViewAfterAlice = await listMessages(bob.client, room.id);
      const bobGrinView = expectReaction(bobViewAfterAlice.body.messages[0]!, EMOJI_CASES.grin);
      expectReactors(bobGrinView, [alice.user.id, bob.user.id]);
      expect(bobGrinView.reactedByMe).toBe(true);

      // Multiple distinct emoji by the same Member are allowed; groups order by count then code point.
      const bobFire = await addReaction(bob.client, root.id, EMOJI_CASES.fire);
      expect(bobFire.message.reactionsVersion).toBe(3);
      expect(bobFire.message.reactions.map((entry) => entry.emoji)).toEqual([
        EMOJI_CASES.grin,
        EMOJI_CASES.fire,
      ]);
      expect(expectReaction(bobFire.message, EMOJI_CASES.fire).reactedByMe).toBe(true);

      const aliceHeart = await addReaction(alice.client, root.id, EMOJI_CASES.heart);
      expect(aliceHeart.message.reactionsVersion).toBe(4);
      // Counts: 😀 2; ❤️, 🔥 1 each. ❤️ (U+2764) sorts before 🔥 (U+1F525).
      expect(aliceHeart.message.reactions.map((entry) => entry.emoji)).toEqual([
        EMOJI_CASES.grin,
        EMOJI_CASES.heart,
        EMOJI_CASES.fire,
      ]);
      const aliceHeartSummary = expectReaction(aliceHeart.message, EMOJI_CASES.heart);
      expectReactors(aliceHeartSummary, [alice.user.id]);
      expect(aliceHeartSummary.reactedByMe).toBe(true);

      // Removing one's own Reaction removes only that tuple and bumps the revision.
      const aliceRemoveHeart = await removeReaction(alice.client, root.id, EMOJI_CASES.heart);
      expect(aliceRemoveHeart.response.status).toBe(200);
      expect(aliceRemoveHeart.message.reactionsVersion).toBe(5);
      expect(reactionOf(aliceRemoveHeart.message, EMOJI_CASES.heart)).toBeUndefined();
      expect(aliceRemoveHeart.message.reactions.map((entry) => entry.emoji)).toEqual([
        EMOJI_CASES.grin,
        EMOJI_CASES.fire,
      ]);

      // Bob removing his 😀 leaves Alice's 😀 in place.
      const bobRemoveGrin = await removeReaction(bob.client, root.id, EMOJI_CASES.grin);
      expect(bobRemoveGrin.message.reactionsVersion).toBe(6);
      const remainingGrin = expectReaction(bobRemoveGrin.message, EMOJI_CASES.grin);
      expect(remainingGrin.count).toBe(1);
      expectReactors(remainingGrin, [alice.user.id]);
      expect(remainingGrin.reactedByMe).toBe(false);
      expect(expectReaction(bobRemoveGrin.message, EMOJI_CASES.fire).reactedByMe).toBe(true);
      // Counts tie at 1: 🔥 (U+1F525) sorts before 😀 (U+1F600).
      expect(bobRemoveGrin.message.reactions.map((entry) => entry.emoji)).toEqual([
        EMOJI_CASES.fire,
        EMOJI_CASES.grin,
      ]);

      // Removing an absent own Reaction is an idempotent no-op: Alice's 😀 is untouched.
      const bobRemoveGrinAgain = await removeReaction(bob.client, root.id, EMOJI_CASES.grin);
      expect(bobRemoveGrinAgain.response.status).toBe(200);
      expect(bobRemoveGrinAgain.message.reactionsVersion).toBe(6);
      expect(bobRemoveGrinAgain.message.reactions).toEqual(bobRemoveGrin.message.reactions);

      // Alice's own removal succeeds; only Bob's 🔥 remains.
      const aliceRemoveGrin = await removeReaction(alice.client, root.id, EMOJI_CASES.grin);
      expect(aliceRemoveGrin.message.reactionsVersion).toBe(7);
      expect(aliceRemoveGrin.message.reactions.map((entry) => entry.emoji)).toEqual([
        EMOJI_CASES.fire,
      ]);
      expect(expectReaction(aliceRemoveGrin.message, EMOJI_CASES.fire).reactedByMe).toBe(false);

      // Thread reads, edits, and repeated timeline fetches agree with the same summary.
      const thread = await fetchThread(alice.client, room.id, root.id);
      expect(thread.root.reactions).toEqual(aliceRemoveGrin.message.reactions);
      expect(thread.root.reactionsVersion).toBe(7);
      const edited = await editMessage(alice.client, root.id, { body: "Edited reaction root" });
      expect(edited.message.reactions).toEqual(aliceRemoveGrin.message.reactions);
      expect(edited.message.reactionsVersion).toBe(7);
      expect(edited.message.body).toBe("Edited reaction root");
      const reFetched = await listMessages(bob.client, room.id);
      expect(reFetched.body.messages[0]!.reactionsVersion).toBe(7);
      // Bob's own view marks his remaining 🔥 as reactedByMe while Alice's does not.
      const bobFireView = expectReaction(reFetched.body.messages[0]!, EMOJI_CASES.fire);
      expect(bobFireView.reactedByMe).toBe(true);
      expectReactors(bobFireView, [bob.user.id]);
      expect(reFetched.body.messages[0]!.reactions.map((entry) => entry.emoji)).toEqual([
        EMOJI_CASES.fire,
      ]);

      // The timeline still lists only the root and keeps Message ordering fields stable.
      expect(reFetched.body.messages.map((entry) => entry.id)).toEqual([root.id]);
      expect(reFetched.body.latestSequence).toBe(root.sequence);
    });
  });

  it("accepts every Unicode emoji shape the validation rule allows, including astral and multi-codepoint emoji", async () => {
    await withApp(async (app) => {
      const fixture = await setupReactionRoom(app);
      const { alice, room, root } = fixture;

      let expectedVersion = 0;
      for (const emoji of Object.values(EMOJI_CASES)) {
        const added = await addReaction(alice.client, root.id, emoji);
        expectedVersion += 1;
        expect(added.message.reactionsVersion, emoji).toBe(expectedVersion);
        const summary = expectReaction(added.message, emoji);
        expect(summary.reactedByMe).toBe(true);
        expect(summary.count).toBe(1);
      }
      const timeline = await listMessages(alice.client, room.id);
      const stored = timeline.body.messages[0]!;
      expect(stored.reactionsVersion).toBe(Object.keys(EMOJI_CASES).length);
      expect([...stored.reactions.map((entry) => entry.emoji)].sort()).toEqual(
        Object.values(EMOJI_CASES).sort(),
      );
      for (const summary of stored.reactions) {
        expect(summary.reactedByMe).toBe(true);
      }
    });
  });

  it("supports Reactions on Replies and keeps root and Reply summaries on their own Messages", async () => {
    await withApp(async (app) => {
      const fixture = await setupReactionRoom(app);
      const { alice, bob, room, root } = fixture;
      const reply = await sendReply(bob.client, room.id, root.id, {
        body: "Reaction reply",
      });
      expect(reply.message.reactions).toEqual([]);
      expect(reply.message.reactionsVersion).toBe(0);
      expect(reply.thread.version).toBe(1);

      // Reactions on the root and on the Reply are independent.
      const rootReacted = await addReaction(alice.client, root.id, EMOJI_CASES.thumbsUp);
      expect(rootReacted.message.reactionsVersion).toBe(1);
      const replyReacted = await addReaction(bob.client, reply.message.id, EMOJI_CASES.grin);
      expect(replyReacted.message.reactionsVersion).toBe(1);
      expect(replyReacted.message.rootMessageId).toBe(root.id);
      expect(replyReacted.message.thread).toBeNull();
      const replyBoth = await addReaction(alice.client, reply.message.id, EMOJI_CASES.grin);
      expect(replyBoth.message.rootMessageId).toBe(root.id);
      expect(replyBoth.message.reactionsVersion).toBe(2);
      expect(expectReaction(replyBoth.message, EMOJI_CASES.grin).count).toBe(2);

      // Root Thread metadata is unaffected by Reactions.
      expect(rootReacted.message.thread).toEqual(reply.thread);
      expect(replyBoth.message.thread).toBeNull();

      // Thread read shows root and Reply summaries from the caller's perspective.
      const thread = await fetchThread(bob.client, room.id, root.id);
      expect(thread.root.reactionsVersion).toBe(1);
      const rootThumbs = expectReaction(thread.root, EMOJI_CASES.thumbsUp);
      expect(rootThumbs.reactedByMe).toBe(false);
      expectReactors(rootThumbs, [alice.user.id]);
      expect(thread.replies).toHaveLength(1);
      const replyView = thread.replies[0]!;
      expect(replyView.reactionsVersion).toBe(2);
      const replyGrin = expectReaction(replyView, EMOJI_CASES.grin);
      expect(replyGrin.reactedByMe).toBe(true);
      expectReactors(replyGrin, [alice.user.id, bob.user.id]);
      expect(thread.root.thread).toEqual({
        replyCount: 1,
        lastReplyAt: reply.message.createdAt,
        lastReplyAuthor: reply.message.author,
        version: 1,
      });

      // The main timeline lists only the root, with the root's own Reactions.
      const timeline = await listMessages(alice.client, room.id);
      expect(timeline.body.messages.map((entry) => entry.id)).toEqual([root.id]);
      expect(timeline.body.messages[0]!.reactionsVersion).toBe(1);
      expect(expectReaction(timeline.body.messages[0]!, EMOJI_CASES.thumbsUp).reactedByMe).toBe(
        true,
      );

      // Editing a Reply keeps its Reactions.
      const editedReply = await editMessage(bob.client, reply.message.id, {
        body: "Edited reaction reply",
      });
      expect(editedReply.message.reactionsVersion).toBe(2);
      expect(expectReaction(editedReply.message, EMOJI_CASES.grin).count).toBe(2);
      expect(editedReply.rootThread?.replyCount).toBe(1);

      // A Reply's Reaction removal affects only that Reply.
      const bobRemoved = await removeReaction(bob.client, reply.message.id, EMOJI_CASES.grin);
      expect(bobRemoved.message.reactionsVersion).toBe(3);
      expectReactors(expectReaction(bobRemoved.message, EMOJI_CASES.grin), [alice.user.id]);
      const rootAfter = await fetchThread(alice.client, room.id, root.id);
      expect(rootAfter.root.reactionsVersion).toBe(1);
      expect(rootAfter.root.reactions).toEqual(rootReacted.message.reactions);
    });
  });

  it("works in DMs and keeps Reactions participant-only with no Admin override", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await inviteMember(app, admin.client, "alice-dm-reactions");
      const bob = await inviteMember(app, admin.client, "bob-dm-reactions");

      // Alice starts a DM with Bob; only the two participants may see or react.
      const dm = await sendDirectMessage(alice.client, bob.user.id, {
        body: "DM reaction root",
      });
      const dmMessage = dm.message;
      expect(dmMessage.reactions).toEqual([]);
      expect(dmMessage.reactionsVersion).toBe(0);

      const bobReacted = await addReaction(bob.client, dmMessage.id, EMOJI_CASES.grin);
      expect(bobReacted.message.reactionsVersion).toBe(1);
      expect(expectReaction(bobReacted.message, EMOJI_CASES.grin).reactedByMe).toBe(true);
      const aliceReacted = await addReaction(alice.client, dmMessage.id, EMOJI_CASES.heart);
      expect(aliceReacted.message.reactionsVersion).toBe(2);
      expect(aliceReacted.message.reactions.map((entry) => entry.emoji)).toEqual([
        EMOJI_CASES.heart,
        EMOJI_CASES.grin,
      ]);

      // Both participants see the same counts with their own reactedByMe flag.
      const bobTimeline = await listMessages(bob.client, dm.conversation.id);
      expect(bobTimeline.status).toBe(200);
      const bobView = bobTimeline.body.messages[0]!;
      expect(expectReaction(bobView, EMOJI_CASES.grin).reactedByMe).toBe(true);
      expect(expectReaction(bobView, EMOJI_CASES.heart).reactedByMe).toBe(false);
      expectReactors(expectReaction(bobView, EMOJI_CASES.heart), [alice.user.id]);

      // A Reply in the DM carries its own Reactions in the Thread read.
      const dmReply = await sendReply(bob.client, dm.conversation.id, dmMessage.id, {
        body: "DM reply",
      });
      const dmReplyReacted = await addReaction(alice.client, dmReply.message.id, EMOJI_CASES.fire);
      expect(dmReplyReacted.message.reactionsVersion).toBe(1);
      const dmThread = await fetchThread(bob.client, dm.conversation.id, dmMessage.id);
      expect(dmThread.replies[0]!.reactionsVersion).toBe(1);
      expect(expectReaction(dmThread.replies[0]!, EMOJI_CASES.fire).reactedByMe).toBe(false);
      expectReactors(expectReaction(dmThread.replies[0]!, EMOJI_CASES.fire), [alice.user.id]);

      // Admin does not participate in the DM: Conversation reads are channel_not_found
      // while Message-scoped Reactions are byte-identical message_not_found.
      const outsiderGet = await admin.client.get(messagePath(dm.conversation.id));
      expectStructuredError(outsiderGet, 404, "channel_not_found");
      const outsiderPost = await postReaction(admin.client, dmMessage.id, {
        emoji: EMOJI_CASES.grin,
      });
      expectStructuredError(outsiderPost, 404, "message_not_found");
      const outsiderDelete = await requestDeleteReaction(
        admin.client,
        dmMessage.id,
        EMOJI_CASES.grin,
      );
      expectStructuredError(outsiderDelete, 404, "message_not_found");
      expect(outsiderDelete.bodyText).toBe(outsiderPost.bodyText);
      const outsiderThread = await admin.client.get(
        `/api/conversations/${dm.conversation.id}/threads/${dmMessage.id}`,
      );
      expectStructuredError(outsiderThread, 404, "channel_not_found");
      expect(outsiderThread.bodyText).toBe(outsiderGet.bodyText);

      // Another DM between Admin and Alice: Bob is not a participant either, and
      // a non-participant Admin gets no override in a DM they are not part of.
      const adminAliceDm = await sendDirectMessage(admin.client, alice.user.id, {
        body: "Admin-Alice DM",
      });
      const bobOutsider = await postReaction(bob.client, adminAliceDm.message.id, {
        emoji: EMOJI_CASES.grin,
      });
      expectStructuredError(bobOutsider, 404, "message_not_found");
      expect(bobOutsider.bodyText).toBe(outsiderPost.bodyText);
      const aliceInAdminDm = await addReaction(
        alice.client,
        adminAliceDm.message.id,
        EMOJI_CASES.thumbsUp,
      );
      expect(aliceInAdminDm.message.reactionsVersion).toBe(1);
      expect(expectReaction(aliceInAdminDm.message, EMOJI_CASES.thumbsUp).reactedByMe).toBe(true);
    });
  });
});

describe("Reaction authorization", () => {
  it("enforces Conversation access and own-only removal across public Channels, private Channels, DMs, and Admins", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await inviteMember(app, admin.client, "alice-authz");
      const bob = await inviteMember(app, admin.client, "bob-authz");
      const carol = await inviteMember(app, admin.client, "carol-authz");
      const publicRoom = await createChannel(alice.client, {
        slug: "authz-public",
        visibility: "public",
      });
      expect((await bob.client.post(`/api/channels/${publicRoom.channel.id}/join`)).status).toBe(
        200,
      );
      const publicRoot = await sendMessage(alice.client, publicRoom.channel.id, {
        body: "Public authz root",
      });

      // Public Channel non-members (Carol and Admin) get the established 403.
      for (const outsider of [carol.client, admin.client]) {
        const read = await outsider.get(messagePath(publicRoom.channel.id));
        expectStructuredError(read, 403, "channel_member_required");
        const post = await postReaction(outsider, publicRoot.message.id, {
          emoji: EMOJI_CASES.grin,
        });
        expectStructuredError(post, 403, "channel_member_required");
        expect(post.bodyText).toBe(read.bodyText);
        const del = await requestDeleteReaction(outsider, publicRoot.message.id, EMOJI_CASES.grin);
        expectStructuredError(del, 403, "channel_member_required");
        expect(del.bodyText).toBe(read.bodyText);
      }

      // Unknown Message IDs and inaccessible private Channel / DM Messages all
      // return byte-identical 404 message_not_found (ADR-0003 opacity).
      const unknownMessageId = "msg_0000000000000000";
      const unknownPost = await postReaction(bob.client, unknownMessageId, {
        emoji: EMOJI_CASES.grin,
      });
      expectStructuredError(unknownPost, 404, "message_not_found");
      const unknownDelete = await requestDeleteReaction(
        bob.client,
        unknownMessageId,
        EMOJI_CASES.grin,
      );
      expectStructuredError(unknownDelete, 404, "message_not_found");
      expect(unknownDelete.bodyText).toBe(unknownPost.bodyText);

      // Private Channel non-members (Bob and Admin) get byte-identical message_not_found.
      const privateRoom = await createChannel(alice.client, {
        slug: "authz-private",
        visibility: "private",
      });
      const privateRoot = await sendMessage(alice.client, privateRoom.channel.id, {
        body: "Private authz root",
      });
      const privateRead = await bob.client.get(messagePath(privateRoom.channel.id));
      expectStructuredError(privateRead, 404, "channel_not_found");
      const privatePost = await postReaction(bob.client, privateRoot.message.id, {
        emoji: EMOJI_CASES.grin,
      });
      expectStructuredError(privatePost, 404, "message_not_found");
      expect(privatePost.bodyText).toBe(unknownPost.bodyText);
      const privateDelete = await requestDeleteReaction(
        bob.client,
        privateRoot.message.id,
        EMOJI_CASES.grin,
      );
      expectStructuredError(privateDelete, 404, "message_not_found");
      expect(privateDelete.bodyText).toBe(unknownPost.bodyText);
      const adminPrivatePost = await postReaction(admin.client, privateRoot.message.id, {
        emoji: EMOJI_CASES.grin,
      });
      expectStructuredError(adminPrivatePost, 404, "message_not_found");
      expect(adminPrivatePost.bodyText).toBe(unknownPost.bodyText);
      const adminPrivateDelete = await requestDeleteReaction(
        admin.client,
        privateRoot.message.id,
        EMOJI_CASES.grin,
      );
      expectStructuredError(adminPrivateDelete, 404, "message_not_found");
      expect(adminPrivateDelete.bodyText).toBe(unknownPost.bodyText);

      // DM non-participants (Carol and Admin) get the same byte-identical message_not_found.
      const dm = await sendDirectMessage(alice.client, bob.user.id, { body: "DM authz root" });
      const dmRead = await carol.client.get(messagePath(dm.conversation.id));
      expectStructuredError(dmRead, 404, "channel_not_found");
      expect(dmRead.bodyText).toBe(privateRead.bodyText);
      const dmPost = await postReaction(carol.client, dm.message.id, {
        emoji: EMOJI_CASES.grin,
      });
      expectStructuredError(dmPost, 404, "message_not_found");
      expect(dmPost.bodyText).toBe(unknownPost.bodyText);
      const dmDelete = await requestDeleteReaction(carol.client, dm.message.id, EMOJI_CASES.grin);
      expectStructuredError(dmDelete, 404, "message_not_found");
      expect(dmDelete.bodyText).toBe(unknownPost.bodyText);
      const adminDmPost = await postReaction(admin.client, dm.message.id, {
        emoji: EMOJI_CASES.grin,
      });
      expectStructuredError(adminDmPost, 404, "message_not_found");
      expect(adminDmPost.bodyText).toBe(unknownPost.bodyText);
      const adminDmDelete = await requestDeleteReaction(
        admin.client,
        dm.message.id,
        EMOJI_CASES.grin,
      );
      expectStructuredError(adminDmDelete, 404, "message_not_found");
      expect(adminDmDelete.bodyText).toBe(unknownPost.bodyText);

      // Members can only remove their own tuple: Bob cannot remove Alice's 😀.
      const aliceAdds = await addReaction(alice.client, publicRoot.message.id, EMOJI_CASES.grin);
      expect(aliceAdds.message.reactionsVersion).toBe(1);
      const bobRemoveAlice = await removeReaction(
        bob.client,
        publicRoot.message.id,
        EMOJI_CASES.grin,
      );
      expect(bobRemoveAlice.message.reactionsVersion).toBe(1);
      expectReactors(expectReaction(bobRemoveAlice.message, EMOJI_CASES.grin), [alice.user.id]);

      // Bob adds the same emoji and removes only his own; Alice's remains.
      const bobAdds = await addReaction(bob.client, publicRoot.message.id, EMOJI_CASES.grin);
      expect(bobAdds.message.reactionsVersion).toBe(2);
      expectReactors(expectReaction(bobAdds.message, EMOJI_CASES.grin), [
        alice.user.id,
        bob.user.id,
      ]);
      const bobRemoveOwn = await removeReaction(bob.client, publicRoot.message.id, EMOJI_CASES.grin);
      expect(bobRemoveOwn.message.reactionsVersion).toBe(3);
      expectReactors(expectReaction(bobRemoveOwn.message, EMOJI_CASES.grin), [alice.user.id]);

      // Admin joins the public Channel: reacts like any Member, never removes others.
      expect((await admin.client.post(`/api/channels/${publicRoom.channel.id}/join`)).status).toBe(
        200,
      );
      const adminAdds = await addReaction(admin.client, publicRoot.message.id, EMOJI_CASES.grin);
      expect(adminAdds.message.reactionsVersion).toBe(4);
      expectReactors(expectReaction(adminAdds.message, EMOJI_CASES.grin), [
        alice.user.id,
        admin.session.user.id,
      ]);
      const adminRemoves = await removeReaction(
        admin.client,
        publicRoot.message.id,
        EMOJI_CASES.grin,
      );
      expect(adminRemoves.message.reactionsVersion).toBe(5);
      expectReactors(expectReaction(adminRemoves.message, EMOJI_CASES.grin), [alice.user.id]);

      // Admin cannot remove Alice's distinct reaction either (it removes only its own absent tuple).
      const aliceClap = await addReaction(alice.client, publicRoot.message.id, "👏");
      expect(aliceClap.message.reactionsVersion).toBe(6);
      const adminRemoveClap = await removeReaction(admin.client, publicRoot.message.id, "👏");
      expect(adminRemoveClap.message.reactionsVersion).toBe(6);
      expect(expectReaction(adminRemoveClap.message, "👏").count).toBe(1);
      expectReactors(expectReaction(adminRemoveClap.message, "👏"), [alice.user.id]);

      // Removing a Member from a Channel drops access immediately; their Reactions persist.
      const bobThumb = await addReaction(bob.client, publicRoot.message.id, EMOJI_CASES.thumbsUp);
      expect(bobThumb.message.reactionsVersion).toBe(7);
      const removed = await alice.client.delete(
        `/api/channels/${publicRoom.channel.id}/members/${bob.user.id}`,
      );
      expect(removed.status).toBe(200);
      expectStructuredError(
        await postReaction(bob.client, publicRoot.message.id, { emoji: EMOJI_CASES.fire }),
        403,
        "channel_member_required",
      );
      expectStructuredError(
        await requestDeleteReaction(bob.client, publicRoot.message.id, EMOJI_CASES.thumbsUp),
        403,
        "channel_member_required",
      );
      const aliceAfterRemoval = await listMessages(alice.client, publicRoom.channel.id);
      const rootAfterRemoval = aliceAfterRemoval.body.messages[0]!;
      expect(rootAfterRemoval.reactionsVersion).toBe(7);
      expectReactors(expectReaction(rootAfterRemoval, EMOJI_CASES.thumbsUp), [bob.user.id]);
      expectReactors(expectReaction(rootAfterRemoval, "👏"), [alice.user.id]);

      // Deactivation revokes the session: a deactivated Member cannot react (401).
      const deactivated = await admin.client.patch(`/api/admin/members/${bob.user.id}`, {
        json: { status: "deactivated" },
      });
      expect(deactivated.status).toBe(200);
      const deactivatedReact = await postReaction(bob.client, publicRoot.message.id, {
        emoji: EMOJI_CASES.fire,
      });
      expectStructuredError(deactivatedReact, 401, "unauthenticated");
      expectStructuredError(
        await requestDeleteReaction(bob.client, publicRoot.message.id, EMOJI_CASES.thumbsUp),
        401,
        "unauthenticated",
      );

      // Unauthenticated and cross-origin requests are rejected before any state change.
      expectStructuredError(
        await postReaction(app.client(), publicRoot.message.id, { emoji: EMOJI_CASES.fire }),
        401,
        "unauthenticated",
      );
      expectStructuredError(
        await postReaction(app.client(), publicRoot.message.id, {
          emoji: EMOJI_CASES.fire,
          origin: null,
        }),
        403,
        "origin_not_allowed",
      );
      for (const options of [{ origin: null }, { origin: "https://evil.example.test" }]) {
        expectStructuredError(
          await postReaction(alice.client, publicRoot.message.id, {
            emoji: EMOJI_CASES.fire,
            ...options,
          }),
          403,
          "origin_not_allowed",
        );
        expectStructuredError(
          await requestDeleteReaction(alice.client, publicRoot.message.id, "👏", options),
          403,
          "origin_not_allowed",
        );
      }
      const unchanged = await listMessages(alice.client, publicRoom.channel.id);
      expect(unchanged.body.messages[0]!.reactionsVersion).toBe(7);
      expect(reactionOf(unchanged.body.messages[0]!, EMOJI_CASES.fire)).toBeUndefined();
      expect(unchanged.body.messages[0]!.reactions.map((entry) => entry.emoji)).toEqual(
        expect.arrayContaining(["👏", EMOJI_CASES.thumbsUp]),
      );
    });
  });

  it("rejects unsupported methods and malformed Reaction paths with structured errors", async () => {
    await withApp(async (app) => {
      const fixture = await setupReactionRoom(app);
      const { alice, room, root } = fixture;

      const getCollection = await alice.client.get(messageReactionsPath(root.id));
      expectStructuredError(getCollection, 405, "method_not_allowed");
      expect(getCollection.headers.get("allow")).toBe("POST");

      const putCollection = await alice.client.put(messageReactionsPath(root.id), {
        json: { emoji: EMOJI_CASES.grin },
      });
      expectStructuredError(putCollection, 405, "method_not_allowed");
      expect(putCollection.headers.get("allow")).toBe("POST");

      const postItem = await alice.client.post(
        messageReactionPath(root.id, EMOJI_CASES.grin),
        { json: {} },
      );
      expectStructuredError(postItem, 405, "method_not_allowed");
      expect(postItem.headers.get("allow")).toBe("DELETE");

      const patchItem = await alice.client.patch(
        messageReactionPath(root.id, EMOJI_CASES.grin),
        { json: {} },
      );
      expectStructuredError(patchItem, 405, "method_not_allowed");
      expect(patchItem.headers.get("allow")).toBe("DELETE");

      // Missing/extra segments and malformed percent-encoding are plain 404s from the router.
      for (const rawPath of [
        `/api/messages/${root.id}/reactions/`,
        `/api/messages/${root.id}/reactions/${encodeURIComponent(EMOJI_CASES.grin)}/extra`,
        `/api/messages/${root.id}/reactions/%E0%A4%A`,
        `/api/messages/${root.id}/reactions/%2F`,
        `/api/messages/${root.id}/reactions/%F0%9F`,
      ]) {
        const response = await alice.client.delete(rawPath);
        expectStructuredError(response, 404, "not_found");
      }
      expectStructuredError(
        await alice.client.delete(`/api/messages/${root.id}/reactions/%2F`),
        404,
        "not_found",
      );

      // Extra segments and malformed paths never fall through to Message edits.
      expectStructuredError(
        await alice.client.post(`/api/messages/${root.id}/reactions/extra/more`, {
          json: { emoji: EMOJI_CASES.grin },
        }),
        404,
        "not_found",
      );

      // Nothing changed the Message.
      const timeline = await listMessages(alice.client, room.id);
      expect(timeline.body.messages[0]!.reactions).toEqual([]);
      expect(timeline.body.messages[0]!.reactionsVersion).toBe(0);
    });
  });

  it("validates emoji, body shape, and JSON bounds without side effects", async () => {
    await withApp(async (app) => {
      const fixture = await setupReactionRoom(app);
      const { alice, room, root } = fixture;

      const overlongEmoji = Array.from({ length: 9 }, () => EMOJI_CASES.grin).join("\u200D");
      const invalidValues: Array<[string, unknown]> = [
        ["missing", undefined],
        ["empty", ""],
        ["space", " "],
        ["tab", "\t"],
        ["text", "hello"],
        ["shortcode", ":smile:"],
        ["ascii digit", "1"],
        ["two emoji", `${EMOJI_CASES.grin}${EMOJI_CASES.grin}`],
        ["mixed text", `${EMOJI_CASES.grin}abc`],
        ["trailing space", `${EMOJI_CASES.grin} `],
        ["leading space", ` ${EMOJI_CASES.grin}`],
        ["newline", `${EMOJI_CASES.grin}\n`],
        ["text presentation selector", "❤\uFE0E"],
        ["zero-width space", "\u200B"],
        ["lone ZWJ", "\u200D"],
        ["lone modifier", "🏻"],
        ["lone regional indicator", "🇺"],
        ["control character", `${EMOJI_CASES.grin}\u0000`],
        ["overlong ZWJ chain", overlongEmoji],
        ["number", 42],
        ["null", null],
        ["array", [EMOJI_CASES.grin]],
        ["object", { emoji: EMOJI_CASES.grin }],
      ];
      for (const [label, value] of invalidValues) {
        const response = await postReaction(alice.client, root.id, { emoji: value });
        expectStructuredError(response, 422, "validation_failed");
        const error = response.json<ApiErrorBody>().error;
        expect(error.fields?.emoji, label).toBeTruthy();
        expect(response.bodyText, label).not.toContain("SECRET");
        expect(response.bodyText, label).not.toContain("hello");
      }

      // Explicit unknown body fields are rejected and never stored.
      const extraField = await postReaction(alice.client, root.id, {
        emoji: EMOJI_CASES.grin,
        extraFields: { text: "SECRET_EXTRA_FIELD", messageId: "msg_other" },
      });
      expectStructuredError(extraField, 422, "validation_failed");
      expect(extraField.json<ApiErrorBody>().error.fields).toEqual({
        messageId: "Only the Reaction emoji can be set.",
        text: "Only the Reaction emoji can be set.",
      });
      expect(extraField.bodyText).not.toContain("SECRET_EXTRA_FIELD");

      // Malformed and oversized JSON are rejected by the shared body reader.
      const invalidJson = await alice.client.post(messageReactionsPath(root.id), {
        body: "{not json",
        headers: { "content-type": "application/json" },
      });
      expectStructuredError(invalidJson, 400, "invalid_json");
      const arrayJson = await alice.client.post(messageReactionsPath(root.id), {
        body: JSON.stringify([{ emoji: EMOJI_CASES.grin }]),
        headers: { "content-type": "application/json" },
      });
      expectStructuredError(arrayJson, 400, "invalid_json");
      const oversized = await alice.client.post(messageReactionsPath(root.id), {
        body: JSON.stringify({ emoji: EMOJI_CASES.grin, pad: "x".repeat(17 * 1024) }),
        headers: { "content-type": "application/json" },
      });
      expectStructuredError(oversized, 413, "payload_too_large");

      // A valid Reaction still works after all rejected attempts, then invalid DELETE paths fail.
      const added = await addReaction(alice.client, root.id, "❤️");
      expect(added.message.reactionsVersion).toBe(1);
      for (const invalidEmoji of ["not-an-emoji", `${EMOJI_CASES.grin}${EMOJI_CASES.grin}`, " "]) {
        const response = await requestDeleteReaction(alice.client, root.id, invalidEmoji);
        expectStructuredError(response, 422, "validation_failed");
        expect(response.json<ApiErrorBody>().error.fields?.emoji).toBeTruthy();
        expect(response.bodyText).not.toContain("not-an-emoji");
      }
      const afterInvalidDeletes = await listMessages(alice.client, room.id);
      expect(afterInvalidDeletes.body.messages[0]!.reactionsVersion).toBe(1);
      expect(expectReaction(afterInvalidDeletes.body.messages[0]!, "❤️").count).toBe(1);

      // Multi-codepoint emoji are removed through the URL-encoded path segment.
      const family = "👨‍👩‍👧‍👦";
      const familyAdded = await addReaction(alice.client, root.id, family);
      expect(familyAdded.message.reactionsVersion).toBe(2);
      const familyRemoved = await removeReaction(alice.client, root.id, family);
      expect(familyRemoved.message.reactionsVersion).toBe(3);
      expect(reactionOf(familyRemoved.message, family)).toBeUndefined();
      expect(expectReaction(familyRemoved.message, "❤️").count).toBe(1);
    });
  });
});

describe("Reactions on deletion and Tombstones", () => {
  it("rejects Reactions on Tombstones and clears Reactions when a Message is deleted", async () => {
    await withApp(async (app) => {
      const fixture = await setupReactionRoom(app);
      const { alice, bob, room, root } = fixture;

      await addReaction(bob.client, root.id, EMOJI_CASES.grin);
      await addReaction(alice.client, root.id, EMOJI_CASES.fire);
      const reply = await sendReply(bob.client, room.id, root.id, {
        body: "Reply with its own Reactions",
      });
      await addReaction(alice.client, reply.message.id, EMOJI_CASES.heart);
      await addReaction(bob.client, reply.message.id, EMOJI_CASES.thumbsUp);

      // Deleting the root clears its Reactions, keeps its revision, and preserves Replies.
      const deletedRoot = await deleteMessage(alice.client, root.id);
      expect(deletedRoot.response.status).toBe(200);
      expectCanonicalMessageShape(deletedRoot.message);
      expect(deletedRoot.message.body).toBe("");
      expect(deletedRoot.message.deletedAt).not.toBeNull();
      expect(deletedRoot.message.reactions).toEqual([]);
      expect(deletedRoot.message.reactionsVersion).toBe(2);
      expect(deletedRoot.message.thread).toEqual(reply.thread);
      expect(deletedRoot.response.bodyText).not.toContain("Reaction root message");
      expect(deletedRoot.response.bodyText).not.toContain("reactors");

      // Every read surface shows the content-free Tombstone with no Reactions.
      const bobTimeline = await listMessages(bob.client, room.id);
      expect(bobTimeline.body.messages[0]!.reactions).toEqual([]);
      expect(bobTimeline.body.messages[0]!.reactionsVersion).toBe(2);
      const thread = await fetchThread(bob.client, room.id, root.id);
      expect(thread.root.deletedAt).not.toBeNull();
      expect(thread.root.reactions).toEqual([]);
      expect(thread.root.reactionsVersion).toBe(2);
      // The Reply keeps its own Reactions under the Tombstoned root.
      const replyView = thread.replies[0]!;
      expect(replyView.reactionsVersion).toBe(2);
      expectReactors(expectReaction(replyView, EMOJI_CASES.heart), [alice.user.id]);
      expectReactors(expectReaction(replyView, EMOJI_CASES.thumbsUp), [bob.user.id]);

      // A Tombstoned Message rejects both adding and removing Reactions for every Member.
      for (const client of [alice.client, bob.client]) {
        expectStructuredError(
          await postReaction(client, root.id, { emoji: "🎉" }),
          409,
          "message_deleted",
        );
        expectStructuredError(
          await requestDeleteReaction(client, root.id, EMOJI_CASES.grin),
          409,
          "message_deleted",
        );
      }
      const afterRejections = await listMessages(alice.client, room.id);
      expect(afterRejections.body.messages[0]!.reactions).toEqual([]);
      expect(afterRejections.body.messages[0]!.reactionsVersion).toBe(2);

      // A live Reply under a Tombstoned root still accepts Reactions.
      const replyMore = await addReaction(alice.client, reply.message.id, "🎉");
      expect(replyMore.message.reactionsVersion).toBe(3);
      expect(expectReaction(replyMore.message, "🎉").reactedByMe).toBe(true);

      // Deleting the Reply clears its Reactions, preserves its revision, and updates Thread metadata.
      const deletedReply = await deleteMessage(bob.client, reply.message.id);
      expect(deletedReply.message.body).toBe("");
      expect(deletedReply.message.deletedAt).not.toBeNull();
      expect(deletedReply.message.reactions).toEqual([]);
      expect(deletedReply.message.reactionsVersion).toBe(3);
      expect(deletedReply.rootThread).toEqual({
        replyCount: 0,
        lastReplyAt: null,
        lastReplyAuthor: null,
        version: 2,
      });
      const afterReplyDelete = await fetchThread(alice.client, room.id, root.id);
      expect(afterReplyDelete.root.reactions).toEqual([]);
      expect(afterReplyDelete.replies[0]!.reactions).toEqual([]);
      expect(afterReplyDelete.replies[0]!.reactionsVersion).toBe(3);
      expectStructuredError(
        await postReaction(alice.client, reply.message.id, { emoji: EMOJI_CASES.fire }),
        409,
        "message_deleted",
      );
      expectStructuredError(
        await requestDeleteReaction(alice.client, reply.message.id, "🎉"),
        409,
        "message_deleted",
      );
    });
  });

  it("clears Reactions when an Admin moderates a public-Channel Message while leaving other Messages alone", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await inviteMember(app, admin.client, "alice-mod");
      const bob = await inviteMember(app, admin.client, "bob-mod");
      const room = await createChannel(alice.client, {
        slug: "moderated-reactions",
        visibility: "public",
      });
      expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);
      // Admin is not a member of this public Channel.
      const first = await sendMessage(bob.client, room.channel.id, { body: "Moderated message" });
      const second = await sendMessage(bob.client, room.channel.id, { body: "Untouched message" });
      await addReaction(alice.client, first.message.id, EMOJI_CASES.grin);
      await addReaction(bob.client, first.message.id, EMOJI_CASES.grin);
      await addReaction(alice.client, second.message.id, EMOJI_CASES.fire);

      // Admin has no Reaction override in a public Channel they have not joined...
      expectStructuredError(
        await postReaction(admin.client, first.message.id, { emoji: EMOJI_CASES.grin }),
        403,
        "channel_member_required",
      );
      expectStructuredError(
        await requestDeleteReaction(admin.client, first.message.id, EMOJI_CASES.grin),
        403,
        "channel_member_required",
      );
      // ...but still may moderate (delete) any public-Channel Message; its Reactions are cleared.
      const moderated = await deleteMessage(admin.client, first.message.id);
      expect(moderated.message.body).toBe("");
      expect(moderated.message.deletedAt).not.toBeNull();
      expect(moderated.message.reactions).toEqual([]);
      expect(moderated.message.reactionsVersion).toBe(2);

      const bobTimeline = await listMessages(bob.client, room.channel.id);
      expect(bobTimeline.body.messages.map((entry) => entry.id)).toEqual([
        second.message.id,
        first.message.id,
      ]);
      const tombstoneView = bobTimeline.body.messages[1]!;
      expect(tombstoneView.deletedAt).not.toBeNull();
      expect(tombstoneView.reactions).toEqual([]);
      expectStructuredError(
        await postReaction(bob.client, first.message.id, { emoji: EMOJI_CASES.grin }),
        409,
        "message_deleted",
      );
      expectStructuredError(
        await requestDeleteReaction(alice.client, first.message.id, EMOJI_CASES.grin),
        409,
        "message_deleted",
      );
      // The other Message keeps its Reaction and revision untouched.
      const untouchedView = bobTimeline.body.messages[0]!;
      expect(untouchedView.reactionsVersion).toBe(1);
      expectReactors(expectReaction(untouchedView, EMOJI_CASES.fire), [alice.user.id]);
    });
  });
});

describe("Reaction logging privacy", () => {
  it("never logs Message bodies, emails, or invalid Reaction values", async () => {
    await withApp(async (app) => {
      const fixture = await setupReactionRoom(app);
      const { alice, bob, room } = fixture;
      const bodyCanary = "BODY_CANARY_reactions_7f3a";
      const invalidEmojiCanary = "SECRET_REACTION_CANARY_42";

      const root = await sendMessage(alice.client, room.id, { body: bodyCanary });
      await addReaction(bob.client, root.message.id, EMOJI_CASES.grin);
      await addReaction(alice.client, root.message.id, EMOJI_CASES.fire);
      const invalid = await postReaction(alice.client, root.message.id, {
        emoji: invalidEmojiCanary,
      });
      expectStructuredError(invalid, 422, "validation_failed");
      expect(invalid.bodyText).not.toContain(invalidEmojiCanary);
      await removeReaction(bob.client, root.message.id, EMOJI_CASES.grin);
      await editMessage(alice.client, root.message.id, { body: `${bodyCanary} edited` });
      await deleteMessage(alice.client, root.message.id);

      // Flush request logs with a known health request, then inspect every stream.
      expect((await app.client().get("/api/health")).status).toBe(200);
      await app.waitForLog('"path":"/api/health"', { stream: "stdout", timeoutMs: 5_000 });
      for (const canary of [
        bodyCanary,
        invalidEmojiCanary,
        "alice-reactions@example.test",
        "bob-reactions@example.test",
        "admin-reactions@example.test",
      ]) {
        expect(app.logs.stdout.text, `stdout leaked ${canary}`).not.toContain(canary);
        expect(app.logs.stderr.text, `stderr leaked ${canary}`).not.toContain(canary);
        expect(app.logs.combined.text, `combined logs leaked ${canary}`).not.toContain(canary);
      }
    });
  });
});

describe("Reaction realtime delivery", () => {
  it("fans reaction.updated out to authorized members with viewer-specific summaries, including Replies, and emits no event for no-ops", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await inviteMember(app, admin.client, "alice-rt");
      const bob = await inviteMember(app, admin.client, "bob-rt");
      const carol = await inviteMember(app, admin.client, "carol-rt");
      const room = await createChannel(alice.client, {
        slug: "reactions-rt",
        visibility: "public",
      });
      expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);

      const aliceSocket = await connectRealtime(app, alice.client);
      const aliceTabTwo = await connectRealtime(app, alice.client);
      const bobSocket = await connectRealtime(app, bob.client);
      const carolSocket = await connectRealtime(app, carol.client);
      const adminSocket = await connectRealtime(app, admin.client);
      const sockets = [aliceSocket, aliceTabTwo, bobSocket, carolSocket, adminSocket];
      try {
        const root = await sendMessage(alice.client, room.channel.id, {
          body: "Realtime reaction root",
        });
        for (const socket of [aliceSocket, aliceTabTwo, bobSocket]) {
          await waitForRealtimeEvent(
            socket,
            "message.created",
            (event) => event.payload.message.id === root.message.id,
          );
        }

        // Bob adds 😀: every authorized socket receives its own viewer-specific payload.
        const bobAdd = await addReaction(bob.client, root.message.id, EMOJI_CASES.grin);
        const aliceEvent = await waitForReactionUpdated(aliceSocket, root.message.id, 1);
        const aliceTabEvent = await waitForReactionUpdated(aliceTabTwo, root.message.id, 1);
        const bobEvent = await waitForReactionUpdated(bobSocket, root.message.id, 1);
        expect(Object.keys(aliceEvent.payload).sort()).toEqual([
          "conversationId",
          "message",
          "messageId",
          "rootMessageId",
          "sequence",
        ]);
        expect(aliceEvent.payload.conversationId).toBe(room.channel.id);
        expect(aliceEvent.payload.messageId).toBe(root.message.id);
        expect(aliceEvent.payload.sequence).toBe(root.message.sequence);
        expect(aliceEvent.payload.rootMessageId).toBeNull();
        expect(aliceEvent.payload.message.reactionsVersion).toBe(1);
        expect(aliceEvent.payload.message.reactions).toEqual([
          {
            emoji: EMOJI_CASES.grin,
            count: 1,
            reactors: [bob.author],
            reactedByMe: false,
          },
        ]);
        // Both of Alice's tabs receive the same per-User payload; Bob sees reactedByMe true.
        expect(aliceTabEvent).toEqual(aliceEvent);
        expect(bobEvent.payload.message).toEqual(bobAdd.message);
        expect(JSON.stringify(aliceEvent)).not.toContain("@example.test");
        // The event's Message matches Alice's authoritative read snapshot.
        expect(aliceEvent.payload.message).toEqual(
          await timelineMessage(alice.client, room.channel.id, root.message.id),
        );

        // Non-members (Carol) and Admins without Channel membership receive nothing.
        await fenceConversation(alice.client, room.channel.id, [aliceSocket, aliceTabTwo, bobSocket], "members");
        await fenceConversation(
          admin.client,
          admin.session.generalChannel.id,
          [carolSocket, adminSocket],
          "outsiders",
        );
        expect(realtimeEventsOfType(carolSocket, "reaction.updated")).toEqual([]);
        expect(realtimeEventsOfType(adminSocket, "reaction.updated")).toEqual([]);

        // Idempotent re-add and removing an absent own Reaction emit no event.
        await addReaction(bob.client, root.message.id, EMOJI_CASES.grin);
        await removeReaction(bob.client, root.message.id, "🎉");
        await fenceConversation(alice.client, room.channel.id, [aliceSocket, aliceTabTwo, bobSocket], "noops");
        const aliceRootEvents = realtimeEventsOfType(aliceSocket, "reaction.updated").filter(
          (event) => event.payload.messageId === root.message.id,
        );
        expect(aliceRootEvents).toHaveLength(1);
        const bobRootEvents = realtimeEventsOfType(bobSocket, "reaction.updated").filter(
          (event) => event.payload.messageId === root.message.id,
        );
        expect(bobRootEvents).toHaveLength(1);

        // Multiple reactors and emoji: each update carries the full viewer-specific summary.
        await addReaction(alice.client, root.message.id, EMOJI_CASES.grin); // v2
        const aliceV2 = await waitForReactionUpdated(aliceSocket, root.message.id, 2);
        const bobV2 = await waitForReactionUpdated(bobSocket, root.message.id, 2);
        expect(expectReaction(aliceV2.payload.message, EMOJI_CASES.grin).reactedByMe).toBe(true);
        expect(expectReaction(aliceV2.payload.message, EMOJI_CASES.grin).count).toBe(2);
        expect(expectReaction(bobV2.payload.message, EMOJI_CASES.grin).reactedByMe).toBe(true);

        await addReaction(bob.client, root.message.id, EMOJI_CASES.fire); // v3
        const aliceV3 = await waitForReactionUpdated(aliceSocket, root.message.id, 3);
        expect(aliceV3.payload.message.reactions.map((entry) => entry.emoji)).toEqual([
          EMOJI_CASES.grin,
          EMOJI_CASES.fire,
        ]);
        expect(expectReaction(aliceV3.payload.message, EMOJI_CASES.fire).reactedByMe).toBe(false);

        // Bob removes his 😀 (v4): Alice's 😀 stays, and each viewer sees their own flag.
        await removeReaction(bob.client, root.message.id, EMOJI_CASES.grin);
        const aliceV4 = await waitForReactionUpdated(aliceSocket, root.message.id, 4);
        const bobV4 = await waitForReactionUpdated(bobSocket, root.message.id, 4);
        expect(aliceV4.payload.message.reactions.map((entry) => entry.emoji)).toEqual([
          EMOJI_CASES.fire,
          EMOJI_CASES.grin,
        ]);
        expect(expectReaction(aliceV4.payload.message, EMOJI_CASES.fire).reactedByMe).toBe(false);
        expect(expectReaction(aliceV4.payload.message, EMOJI_CASES.grin).reactedByMe).toBe(true);
        expect(expectReaction(bobV4.payload.message, EMOJI_CASES.fire).reactedByMe).toBe(true);
        expect(expectReaction(bobV4.payload.message, EMOJI_CASES.grin).reactedByMe).toBe(false);
        expect(aliceV4.payload.message).toEqual(
          await timelineMessage(alice.client, room.channel.id, root.message.id),
        );
        expect(bobV4.payload.message).toEqual(
          await timelineMessage(bob.client, room.channel.id, root.message.id),
        );

        // Alice removes her own 😀 (v5); both of her tabs receive the same event.
        await removeReaction(alice.client, root.message.id, EMOJI_CASES.grin);
        const aliceV5 = await waitForReactionUpdated(aliceSocket, root.message.id, 5);
        const aliceTabV5 = await waitForReactionUpdated(aliceTabTwo, root.message.id, 5);
        const bobV5 = await waitForReactionUpdated(bobSocket, root.message.id, 5);
        expect(aliceTabV5).toEqual(aliceV5);
        expect(aliceV5.payload.message.reactions.map((entry) => entry.emoji)).toEqual([
          EMOJI_CASES.fire,
        ]);
        expect(expectReaction(aliceV5.payload.message, EMOJI_CASES.fire).reactedByMe).toBe(false);
        expect(expectReaction(bobV5.payload.message, EMOJI_CASES.fire).reactedByMe).toBe(true);

        // A Reply's Reaction update carries its root context and never enters the main timeline.
        const reply = await sendReply(bob.client, room.channel.id, root.message.id, {
          body: "Realtime reaction reply",
        });
        for (const socket of [aliceSocket, bobSocket]) {
          await waitForRealtimeEvent(
            socket,
            "message.created",
            (event) => event.payload.message.id === reply.message.id,
          );
        }
        await addReaction(alice.client, reply.message.id, EMOJI_CASES.heart);
        const aliceReplyEvent = await waitForReactionUpdated(aliceSocket, reply.message.id, 1);
        const bobReplyEvent = await waitForReactionUpdated(bobSocket, reply.message.id, 1);
        expect(aliceReplyEvent.payload.conversationId).toBe(room.channel.id);
        expect(aliceReplyEvent.payload.messageId).toBe(reply.message.id);
        expect(aliceReplyEvent.payload.rootMessageId).toBe(root.message.id);
        expect(aliceReplyEvent.payload.sequence).toBe(reply.message.sequence);
        expect(aliceReplyEvent.payload.message.rootMessageId).toBe(root.message.id);
        expect(aliceReplyEvent.payload.message.thread).toBeNull();
        expect(expectReaction(aliceReplyEvent.payload.message, EMOJI_CASES.heart).reactedByMe).toBe(
          true,
        );
        expect(expectReaction(bobReplyEvent.payload.message, EMOJI_CASES.heart).reactedByMe).toBe(
          false,
        );
        // The root Message's summary and Thread metadata are unchanged by Reply Reactions.
        const rootAfterReplyReaction = await timelineMessage(alice.client, room.channel.id, root.message.id);
        expect(rootAfterReplyReaction.reactionsVersion).toBe(5);
        expect(rootAfterReplyReaction.thread).toEqual({
          replyCount: 1,
          lastReplyAt: reply.message.createdAt,
          lastReplyAuthor: reply.message.author,
          version: 1,
        });

        // Removing an absent own Reaction on a Reply emits nothing.
        await removeReaction(bob.client, reply.message.id, EMOJI_CASES.heart);
        await fenceConversation(alice.client, room.channel.id, [aliceSocket, aliceTabTwo, bobSocket], "reply-noop");
        expect(
          realtimeEventsOfType(bobSocket, "reaction.updated").filter(
            (event) => event.payload.messageId === reply.message.id,
          ),
        ).toHaveLength(1);

        // Outsider sockets remain unaffected throughout and never see any Reaction event.
        await fenceConversation(
          admin.client,
          admin.session.generalChannel.id,
          [carolSocket, adminSocket],
          "outsiders-final",
        );
        expect(realtimeEventsOfType(carolSocket, "reaction.updated")).toEqual([]);
        expect(realtimeEventsOfType(adminSocket, "reaction.updated")).toEqual([]);
      } finally {
        await Promise.all(sockets.map((socket) => socket.close()));
      }
    });
  });

  it("delivers Reaction updates in DMs to participants only, clears stale Reactions with message.deleted, and recovers missed updates on reconnect", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await inviteMember(app, admin.client, "alice-dm-rt");
      const bob = await inviteMember(app, admin.client, "bob-dm-rt");
      const carol = await inviteMember(app, admin.client, "carol-dm-rt");
      const aliceSocket = await connectRealtime(app, alice.client);
      const bobSocket = await connectRealtime(app, bob.client);
      const carolSocket = await connectRealtime(app, carol.client);
      const adminSocket = await connectRealtime(app, admin.client);
      let aliceReconnected: AppWebSocket | null = null;
      try {
        const dm = await sendDirectMessage(alice.client, bob.user.id, {
          body: "DM reaction live",
        });
        const dmMessage = dm.message;

        // Bob reacts: both DM participants receive viewer-specific events.
        const bobAdd = await addReaction(bob.client, dmMessage.id, EMOJI_CASES.grin);
        const aliceEvent = await waitForReactionUpdated(aliceSocket, dmMessage.id, 1);
        const bobEvent = await waitForReactionUpdated(bobSocket, dmMessage.id, 1);
        expect(aliceEvent.payload.conversationId).toBe(dm.conversation.id);
        expect(aliceEvent.payload.message.reactions).toEqual([
          {
            emoji: EMOJI_CASES.grin,
            count: 1,
            reactors: [bob.author],
            reactedByMe: false,
          },
        ]);
        expect(bobEvent.payload.message).toEqual(bobAdd.message);

        // Non-participants (Carol and Admin) receive nothing for the DM.
        await fenceConversation(
          admin.client,
          admin.session.generalChannel.id,
          [carolSocket, adminSocket],
          "dm-outsiders",
        );
        expect(realtimeEventsOfType(carolSocket, "reaction.updated")).toEqual([]);
        expect(realtimeEventsOfType(adminSocket, "reaction.updated")).toEqual([]);

        // Alice reacts ❤️ (v2): both participants see per-viewer flags.
        await addReaction(alice.client, dmMessage.id, EMOJI_CASES.heart);
        const aliceV2 = await waitForReactionUpdated(aliceSocket, dmMessage.id, 2);
        const bobV2 = await waitForReactionUpdated(bobSocket, dmMessage.id, 2);
        expect(expectReaction(aliceV2.payload.message, EMOJI_CASES.heart).reactedByMe).toBe(true);
        expect(expectReaction(bobV2.payload.message, EMOJI_CASES.heart).reactedByMe).toBe(false);
        expect(bobV2.payload.message.reactions.map((entry) => entry.emoji)).toEqual([
          EMOJI_CASES.heart,
          EMOJI_CASES.grin,
        ]);

        // Alice disconnects; Bob reacts 🔥 (v3) while she is offline.
        await aliceSocket.close();
        const bobFire = await addReaction(bob.client, dmMessage.id, EMOJI_CASES.fire);
        expect(bobFire.message.reactionsVersion).toBe(3);

        // On reconnect there is no replay, but the HTTP re-fetch recovers missed Reactions.
        aliceReconnected = await connectRealtime(app, alice.client);
        await fenceConversation(
          admin.client,
          admin.session.generalChannel.id,
          [aliceReconnected],
          "no-replay",
        );
        expect(realtimeEventsOfType(aliceReconnected, "reaction.updated")).toEqual([]);
        const recovered = await timelineMessage(alice.client, dm.conversation.id, dmMessage.id);
        expect(recovered.reactionsVersion).toBe(3);
        expect(recovered.reactions.map((entry) => entry.emoji)).toEqual([
          EMOJI_CASES.heart,
          EMOJI_CASES.fire,
          EMOJI_CASES.grin,
        ]);
        expect(expectReaction(recovered, EMOJI_CASES.heart).reactedByMe).toBe(true);
        expect(expectReaction(recovered, EMOJI_CASES.fire).reactedByMe).toBe(false);

        // Events after reconnect arrive with the correct perspective.
        await addReaction(bob.client, dmMessage.id, EMOJI_CASES.thumbsUp); // v4
        const aliceV4 = await waitForReactionUpdated(aliceReconnected, dmMessage.id, 4);
        expect(expectReaction(aliceV4.payload.message, EMOJI_CASES.thumbsUp).reactedByMe).toBe(false);
        expect(aliceV4.payload.message).toEqual(
          await timelineMessage(alice.client, dm.conversation.id, dmMessage.id),
        );
        const bobV4 = await waitForReactionUpdated(bobSocket, dmMessage.id, 4);
        expect(expectReaction(bobV4.payload.message, EMOJI_CASES.thumbsUp).reactedByMe).toBe(true);

        // Deleting the Message clears its Reactions: message.deleted carries the empty
        // summary, preserves the revision, and no stale reaction.updated follows.
        const deleted = await deleteMessage(alice.client, dmMessage.id);
        expect(deleted.message.deletedAt).not.toBeNull();
        expect(deleted.message.reactions).toEqual([]);
        expect(deleted.message.reactionsVersion).toBe(4);
        for (const socket of [aliceReconnected, bobSocket]) {
          const deletedEvent = await waitForRealtimeEvent(
            socket,
            "message.deleted",
            (event) => event.payload.message.id === dmMessage.id,
          );
          expect(deletedEvent.payload.conversationId).toBe(dm.conversation.id);
          expect(deletedEvent.payload.rootMessageId).toBeNull();
          expect(deletedEvent.payload.rootThread).toBeNull();
          expect(deletedEvent.payload.message.deletedAt).not.toBeNull();
          expect(deletedEvent.payload.message.reactions).toEqual([]);
          expect(deletedEvent.payload.message.reactionsVersion).toBe(4);
        }
        const eventsBeforeFence = realtimeEventsOfType(aliceReconnected, "reaction.updated").length;
        await fenceConversation(
          admin.client,
          admin.session.generalChannel.id,
          [aliceReconnected, bobSocket],
          "post-delete",
        );
        expect(realtimeEventsOfType(aliceReconnected, "reaction.updated")).toHaveLength(
          eventsBeforeFence,
        );
        // Rejecting Reactions on the Tombstone emits nothing.
        expectStructuredError(
          await postReaction(alice.client, dmMessage.id, { emoji: "🎉" }),
          409,
          "message_deleted",
        );
        expectStructuredError(
          await requestDeleteReaction(alice.client, dmMessage.id, EMOJI_CASES.fire),
          409,
          "message_deleted",
        );
        await fenceConversation(
          admin.client,
          admin.session.generalChannel.id,
          [aliceReconnected, bobSocket],
          "post-reject",
        );
        expect(realtimeEventsOfType(aliceReconnected, "reaction.updated")).toHaveLength(
          eventsBeforeFence,
        );
        expect(realtimeEventsOfType(bobSocket, "reaction.updated").filter(
          (event) => event.payload.messageId === dmMessage.id,
        )).toHaveLength(4);
        // Outsiders still received none of the DM or delete traffic.
        await fenceConversation(
          admin.client,
          admin.session.generalChannel.id,
          [carolSocket, adminSocket],
          "outsiders-final",
        );
        expect(realtimeEventsOfType(carolSocket, "reaction.updated")).toEqual([]);
        expect(realtimeEventsOfType(adminSocket, "reaction.updated")).toEqual([]);
      } finally {
        await aliceReconnected?.close();
        await Promise.all([aliceSocket, bobSocket, carolSocket, adminSocket].map((socket) => socket.close()));
      }
    });
  });

  it("carries viewer-specific Reaction summaries on message.updated events and clears them on message.deleted", async () => {
    await withApp(async (app) => {
      const fixture = await setupReactionRoom(app);
      const { alice, bob, room, root } = fixture;
      const aliceSocket = await connectRealtime(app, alice.client);
      const bobSocket = await connectRealtime(app, bob.client);
      try {
        // Bob reacts before Alice edits the root: each recipient's message.updated
        // carries its own reactedByMe flag for the same Reaction state.
        await addReaction(bob.client, root.id, EMOJI_CASES.grin);
        await waitForReactionUpdated(aliceSocket, root.id, 1);
        await waitForReactionUpdated(bobSocket, root.id, 1);

        const edited = await editMessage(alice.client, root.id, { body: "Edited with reactions" });
        expect(edited.message.reactionsVersion).toBe(1);
        expect(expectReaction(edited.message, EMOJI_CASES.grin).reactedByMe).toBe(false);
        const aliceEditEvent = await waitForRealtimeEvent(
          aliceSocket,
          "message.updated",
          (event) => event.payload.message.id === root.id,
        );
        const bobEditEvent = await waitForRealtimeEvent(
          bobSocket,
          "message.updated",
          (event) => event.payload.message.id === root.id,
        );
        expect(aliceEditEvent.payload.message.body).toBe("Edited with reactions");
        expect(aliceEditEvent.payload.message).toEqual(
          await timelineMessage(alice.client, room.id, root.id),
        );
        expect(bobEditEvent.payload.message).toEqual(
          await timelineMessage(bob.client, room.id, root.id),
        );
        expect(expectReaction(aliceEditEvent.payload.message, EMOJI_CASES.grin).reactedByMe).toBe(
          false,
        );
        expect(expectReaction(bobEditEvent.payload.message, EMOJI_CASES.grin).reactedByMe).toBe(
          true,
        );

        // Deleting the Message broadcasts the cleared summary in message.deleted.
        await removeReaction(bob.client, root.id, EMOJI_CASES.grin);
        await waitForReactionUpdated(aliceSocket, root.id, 2);
        await waitForReactionUpdated(bobSocket, root.id, 2);
        const deleted = await deleteMessage(alice.client, root.id);
        expect(deleted.message.reactions).toEqual([]);
        expect(deleted.message.reactionsVersion).toBe(2);
        for (const socket of [aliceSocket, bobSocket]) {
          const deletedEvent = await waitForRealtimeEvent(
            socket,
            "message.deleted",
            (event) => event.payload.message.id === root.id,
          );
          expect(deletedEvent.payload.message.deletedAt).not.toBeNull();
          expect(deletedEvent.payload.message.reactions).toEqual([]);
          expect(deletedEvent.payload.message.reactionsVersion).toBe(2);
          expect(deletedEvent.payload.rootThread).toBeNull();
        }
      } finally {
        await Promise.all([aliceSocket.close(), bobSocket.close()]);
      }
    });
  });
});

describe("Reaction distinct-emoji cap and per-Member toggle rate limiting", () => {
  it("enforces the 50-distinct-emoji per-Message cap with 422 reaction_limit_reached while allowing shared emoji and removal", async () => {
    await withApp(async (app) => {
      const fixture = await setupReactionRoom(app);
      const { alice, bob, root } = fixture;

      const firstFifty = REACTION_PICKER_EMOJIS.slice(0, MAX_DISTINCT_REACTIONS_PER_MESSAGE);
      const fiftyFirst = REACTION_PICKER_EMOJIS[MAX_DISTINCT_REACTIONS_PER_MESSAGE]!;
      const fiftySecond = REACTION_PICKER_EMOJIS[MAX_DISTINCT_REACTIONS_PER_MESSAGE + 1]!;

      for (const emoji of firstFifty) {
        const added = await addReaction(alice.client, root.id, emoji);
        expect(added.response.status).toBe(200);
      }

      // Adding a 51st distinct emoji fails with 422 reaction_limit_reached.
      const rejected = await postReaction(alice.client, root.id, { emoji: fiftyFirst });
      expectStructuredError(rejected, 422, "reaction_limit_reached");

      // Another Member reacting with an already-present emoji still succeeds at 50 distinct emoji.
      const shared = await addReaction(bob.client, root.id, firstFifty[0]!);
      expect(shared.response.status).toBe(200);
      expect(shared.message.reactions).toHaveLength(MAX_DISTINCT_REACTIONS_PER_MESSAGE);
      expect(expectReaction(shared.message, firstFifty[0]!).count).toBe(2);

      // Removing an existing Reaction (sole reactor) remains permitted and frees a slot.
      const removed = await removeReaction(alice.client, root.id, firstFifty[1]!);
      expect(removed.response.status).toBe(200);
      expect(removed.message.reactions).toHaveLength(MAX_DISTINCT_REACTIONS_PER_MESSAGE - 1);

      const replacement = await addReaction(bob.client, root.id, fiftySecond);
      expect(replacement.response.status).toBe(200);
      expect(replacement.message.reactions).toHaveLength(MAX_DISTINCT_REACTIONS_PER_MESSAGE);
      expect(expectReaction(replacement.message, fiftySecond).count).toBe(1);
    });
  });

  it("rate-limits Reaction adds and removes per Member with 429 and Retry-After", async () => {
    await withApp(
      async (app) => {
        const fixture = await setupReactionRoom(app);
        const { alice, bob, root } = fixture;

        // 2 toggles (add + remove) exhaust Alice's shared per-Member window.
        expect((await postReaction(alice.client, root.id, { emoji: EMOJI_CASES.grin })).status).toBe(200);
        expect(
          (await requestDeleteReaction(alice.client, root.id, EMOJI_CASES.grin)).status,
        ).toBe(200);

        const limitedAdd = await postReaction(alice.client, root.id, { emoji: EMOJI_CASES.fire });
        expectStructuredError(limitedAdd, 429, "rate_limited");
        const retryAfter = Number(limitedAdd.headers.get("retry-after"));
        expect(Number.isInteger(retryAfter)).toBe(true);
        expect(retryAfter).toBeGreaterThan(0);

        const limitedRemove = await requestDeleteReaction(alice.client, root.id, EMOJI_CASES.fire);
        expectStructuredError(limitedRemove, 429, "rate_limited");

        // Bob's independent bucket is unaffected.
        expect((await postReaction(bob.client, root.id, { emoji: EMOJI_CASES.fire })).status).toBe(200);

        // Once the 1-second window expires, Alice can react again.
        const recovered = await pollUntil(
          async () => {
            const response = await postReaction(alice.client, root.id, { emoji: EMOJI_CASES.heart });
            return response.status === 200 ? response : null;
          },
          { timeoutMs: 5_000, intervalMs: 100, description: "Alice reactionToggle window recovery" },
        );
        expect(recovered.status).toBe(200);
      },
      {
        env: {
          REACTION_TOGGLE_RATE_LIMIT_MAX: "2",
          REACTION_TOGGLE_RATE_LIMIT_WINDOW_SECONDS: "1",
        },
      },
    );
  });
});
