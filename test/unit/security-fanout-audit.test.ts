import { describe, expect, it } from "vitest";

import type { MemberDirectoryEntry } from "../../src/shared/api";
import { checkConversationAccess } from "../../src/worker/domain/conversation-access";
import { addChannelMember, createChannel, removeChannelMember, updateChannelTopic } from "../../src/worker/domain/channels";
import { setConversationNotificationPreference } from "../../src/worker/domain/conversations";
import { sendDirectMessage } from "../../src/worker/domain/dms";
import { deleteMessage, editMessage, sendMessage } from "../../src/worker/domain/messages";
import { updateMember } from "../../src/worker/domain/members";
import { pinMessage, unpinMessage } from "../../src/worker/domain/pins";
import { addReaction, removeReaction } from "../../src/worker/domain/reactions";
import { markConversationRead } from "../../src/worker/domain/read-state";
import { sendReply } from "../../src/worker/domain/threads";
import {
  BIG_LIMIT,
  FakeSocket,
  T0,
  connect,
  createGeneral,
  createHarness,
  drainAndCheck,
  hub,
  mulberry32,
  socketIdentity,
  socketUsable,
  tx,
  type Frame,
  type Harness,
} from "./fanout-harness";

const {
  closeSocketsForSession,
  closeSocketsForUser,
  handleSocketDisconnected,
  publishChannelMembersUpdated,
  publishConversationUpdated,
  publishMessageCreated,
  publishMessageDeleted,
  publishMessageEdited,
  publishNotificationPreferenceUpdated,
  publishPinUpdated,
  publishMessageRefreshed,
  publishReadStateUpdated,
  publishReplyCreated,
  publishUserUpdated,
} = hub;

/**
 * Security audit regression: realtime fanout in `realtime/hub.ts` and
 * `realtime/delivery.ts` must never deliver a frame to a socket whose session
 * is revoked or expired or whose Membership is deactivated, nor a
 * Conversation-scoped frame to a User without current access, including when
 * access changes between publishes and when the population spans several
 * 50-User read batches. It must also deliver every frame to every socket of
 * its whole audience, so a narrower candidate lookup cannot drop anyone.
 *
 * The hub publishers run unmodified against a fake `DurableObjectState`
 * backed by `node:sqlite`. Every delivered frame is checked against the
 * per-User reference rules in `fanout-harness.ts`.
 */

const USER_COUNT = 300;

/** Which open sockets must receive exactly one frame of `type` for one publish. */
interface ExpectedRecipients {
  readonly type: string;
  readonly conversationId?: string;
  readonly messageId?: string;
  /** Reference audience by User, evaluated after the publish. */
  readonly audience: (userId: string) => boolean;
}

function countFrames(frames: readonly Frame[], expected: ExpectedRecipients): number {
  return frames.filter(
    (frame) =>
      frame.type === expected.type &&
      (expected.conversationId === undefined || frame.payload.conversationId === expected.conversationId) &&
      (expected.messageId === undefined ||
        (frame.payload.message as { id?: string } | undefined)?.id === expected.messageId),
  ).length;
}

/**
 * Completeness and exactness: every open socket whose session is usable and
 * whose User is in the reference audience receives the frame exactly once,
 * and every other socket receives none. Run inside `tx`.
 */
function expectExactRecipients(harness: Harness, delivered: Map<FakeSocket, Frame[]>, expected: ExpectedRecipients): void {
  for (const [socket, frames] of delivered) {
    if (socket.readyState !== WebSocket.OPEN) {
      expect(countFrames(frames, expected), `${socket.label} closed but received ${expected.type}`).toBe(0);
      continue;
    }
    const { userId } = socketIdentity(harness, socket);
    const allowed = socketUsable(harness, socket) && expected.audience(userId);
    expect(countFrames(frames, expected), `${socket.label} ${expected.type}`).toBe(allowed ? 1 : 0);
  }
}

describe("security audit: realtime fanout authorization", () => {
  it("delivers each frame to exactly its authorized audience across a randomized 300-User run", { timeout: 120_000 }, () => {
    const harness = createHarness(USER_COUNT);
    const { users } = harness;
    const random = mulberry32(20261219);
    const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)]!;
    let idCounter = 0;
    const nextId = (prefix: string) => `${prefix}_${String((idCounter += 1)).padStart(6, "0")}`;
    let clock = T0 + 1_000;
    const tick = () => (clock += 1_000);

    // #general holds everyone; the private Channel and public Channel take
    // scattered members so every 50-User read batch mixes allowed and denied Users.
    const general = createGeneral(harness);
    const privateChannel = "cnv_private";
    const publicChannel = "cnv_public";
    tx(harness, (sql) => {
      createChannel(sql, { actingUserId: users[7]!, channelId: privateChannel, slug: "secret", visibility: "private", ...BIG_LIMIT }, tick());
      createChannel(sql, { actingUserId: users[9]!, channelId: publicChannel, slug: "open", visibility: "public", ...BIG_LIMIT }, tick());
      for (const userId of users) {
        if (userId !== users[7] && userId !== users[0] && random() < 0.4) {
          addChannelMember(sql, { actingUserId: users[7]!, channelId: privateChannel, targetUserId: userId }, tick());
        }
        if (userId !== users[9] && random() < 0.5) {
          addChannelMember(sql, { actingUserId: users[9]!, channelId: publicChannel, targetUserId: userId }, tick());
        }
      }
    });

    // Every User connects one socket; some connect two. One socket carries a
    // revoked session and one carries malformed tags.
    for (const userId of users) {
      connect(harness, userId);
      if (random() < 0.1) {
        connect(harness, userId);
      }
    }
    const malformed = new FakeSocket("malformed");
    harness.sockets.set(malformed, ["user:usr_001"]);
    tx(harness, (sql) => {
      sql.exec(
        "INSERT INTO sessions (id, user_id, token_hash, created_at, last_used_at, expires_at, revoked_at) VALUES ('ses_revoked', ?, 'hash_revoked', ?, ?, ?, ?)",
        users[3]!,
        new Date(T0).toISOString(),
        new Date(T0).toISOString(),
        new Date(Date.now() + 86_400_000 * 30).toISOString(),
        new Date(T0).toISOString(),
      );
    });
    const revokedSocket = connect(harness, users[3]!, "ses_revoked");

    harness.enforceTransactions();
    const conversations = [general, privateChannel, publicChannel];
    const liveRoots = new Map<string, string[]>(conversations.map((id) => [id, []]));
    const liveMessages: Array<{ id: string; conversationId: string; authorId: string }> = [];
    const dms: string[] = [];
    let checkedFrames = 0;
    let deniedChecks = 0;
    let exactChecks = 0;
    let sessionCounter = 0;

    const hasAccess = (conversationId: string) => (userId: string) =>
      checkConversationAccess(harness.sql, conversationId, userId).status === "allowed";
    const memberOf = (conversationId: string): string[] => users.filter(hasAccess(conversationId));
    const mentionBody = (conversationId: string) => {
      // Mention two random Users: one may lack access and must not resolve.
      return `hello @h${pick(users).slice(4)} and @h${pick(users).slice(4)} in ${conversationId}`;
    };

    for (let step = 0; step < 900; step += 1) {
      const roll = random();
      const conversationId = pick(conversations);
      const members = tx(harness, () => memberOf(conversationId));
      if (members.length === 0) {
        continue;
      }
      const expectations: ExpectedRecipients[] = [];
      if (roll < 0.2) {
        const author = pick(members);
        const result = tx(harness, (sql) =>
          sendMessage(sql, {
            actingUserId: author,
            conversationId,
            messageId: nextId("msg"),
            body: mentionBody(conversationId),
            attachmentIds: [],
            clientMessageId: nextId("cm"),
          }, BIG_LIMIT, tick()),
        );
        if (result.status === "created") {
          publishMessageCreated(harness.state, { message: result.message });
          liveRoots.get(conversationId)!.push(result.message.id);
          liveMessages.push({ id: result.message.id, conversationId, authorId: author });
          expectations.push({ type: "message.created", messageId: result.message.id, audience: hasAccess(conversationId) });
        }
      } else if (roll < 0.3 && liveRoots.get(conversationId)!.length > 0) {
        const author = pick(members);
        const result = tx(harness, (sql) =>
          sendReply(sql, {
            actingUserId: author,
            conversationId,
            rootMessageId: pick(liveRoots.get(conversationId)!),
            messageId: nextId("msg"),
            body: mentionBody(conversationId),
            attachmentIds: [],
            clientMessageId: nextId("cm"),
          }, BIG_LIMIT, tick()),
        );
        if (result.status === "created") {
          publishReplyCreated(harness.state, { message: result.message, rootThread: result.thread });
          liveMessages.push({ id: result.message.id, conversationId, authorId: author });
          expectations.push({ type: "message.created", messageId: result.message.id, audience: hasAccess(conversationId) });
        }
      } else if (roll < 0.37 && liveMessages.length > 0) {
        const target = pick(liveMessages);
        const result = tx(harness, (sql) =>
          editMessage(sql, { actingUserId: target.authorId, messageId: target.id, body: mentionBody(target.conversationId) }, BIG_LIMIT, tick()),
        );
        if (result.status === "edited") {
          publishMessageEdited(harness.state, {
            message: result.message,
            rootThread: result.rootThread,
            mentionChanges: result.mentionChanges,
          });
          expectations.push({ type: "message.updated", messageId: target.id, audience: hasAccess(target.conversationId) });
        }
      } else if (roll < 0.42 && liveMessages.length > 0) {
        const index = Math.floor(random() * liveMessages.length);
        const target = liveMessages[index]!;
        const actor = random() < 0.3 ? users[0]! : target.authorId;
        const result = tx(harness, (sql) => deleteMessage(sql, { actingUserId: actor, messageId: target.id }, tick()));
        if (result.status === "deleted") {
          publishMessageDeleted(harness.state, {
            message: result.message,
            rootThread: result.rootThread,
            removedMentionUserIds: result.removedMentionUserIds,
            unpinnedPinCount: result.unpinnedPinCount,
          });
          liveMessages.splice(index, 1);
          const roots = liveRoots.get(target.conversationId)!;
          if (roots.includes(target.id)) {
            roots.splice(roots.indexOf(target.id), 1);
          }
          expectations.push({ type: "message.deleted", messageId: target.id, audience: hasAccess(target.conversationId) });
        } else {
          deniedChecks += 1;
        }
      } else if (roll < 0.5 && liveMessages.length > 0) {
        const target = pick(liveMessages);
        const actor = pick(users);
        const add = random() < 0.7;
        const result = tx(harness, (sql) =>
          add
            ? addReaction(sql, { actingUserId: actor, messageId: target.id, emoji: pick(["👍", "🎉"]) }, BIG_LIMIT, tick())
            : removeReaction(sql, { actingUserId: actor, messageId: target.id, emoji: "👍" }, BIG_LIMIT, tick()),
        );
        if (result.status === "ok" && result.changed) {
          publishMessageRefreshed(harness.state, "reaction.updated", result.message.conversationId, result.message.id);
          expectations.push({ type: "reaction.updated", messageId: target.id, audience: hasAccess(target.conversationId) });
        } else if (result.status !== "ok") {
          deniedChecks += 1;
        }
      } else if (roll < 0.55 && liveMessages.length > 0) {
        const target = pick(liveMessages);
        const actor = pick(users);
        const pin = random() < 0.7;
        const result = tx(harness, (sql) =>
          pin
            ? pinMessage(sql, { actingUserId: actor, conversationId: target.conversationId, messageId: target.id }, BIG_LIMIT, tick())
            : unpinMessage(sql, { actingUserId: actor, conversationId: target.conversationId, messageId: target.id }, BIG_LIMIT, tick()),
        );
        const pinExpectation = { type: "pin.updated", conversationId: target.conversationId, audience: hasAccess(target.conversationId) };
        if (result.status === "pinned") {
          publishPinUpdated(harness.state, { conversationId: target.conversationId, action: "pinned", messageId: target.id, pinCount: result.pinCount });
          expectations.push(pinExpectation);
        } else if (result.status === "ok" && result.removed) {
          publishPinUpdated(harness.state, { conversationId: target.conversationId, action: "unpinned", messageId: target.id, pinCount: result.pinCount });
          expectations.push(pinExpectation);
        } else if (result.status === "forbidden" || result.status === "not_found" || result.status === "member_required") {
          deniedChecks += 1;
        }
      } else if (roll < 0.61 && conversationId !== general) {
        // Membership churn between publishes: remove or add someone.
        const actor = pick(members);
        const target = pick(users);
        const affected = { type: "conversation.updated", conversationId, audience: (userId: string) => userId === target };
        if (random() < 0.5) {
          const result = tx(harness, (sql) => removeChannelMember(sql, { actingUserId: actor, channelId: conversationId, targetUserId: target }));
          if (result.status === "removed" && result.removed) {
            publishConversationUpdated(harness.state, conversationId, [target]);
            publishChannelMembersUpdated(harness.state, conversationId);
            expectations.push(affected, { type: "channel-members.updated", conversationId, audience: hasAccess(conversationId) });
          }
        } else {
          const result = tx(harness, (sql) => addChannelMember(sql, { actingUserId: actor, channelId: conversationId, targetUserId: target }, tick()));
          if (result.status === "added" && result.changed) {
            publishConversationUpdated(harness.state, conversationId, [target]);
            publishChannelMembersUpdated(harness.state, conversationId);
            expectations.push(affected, { type: "channel-members.updated", conversationId, audience: hasAccess(conversationId) });
          }
        }
      } else if (roll < 0.64) {
        const result = tx(harness, (sql) =>
          updateChannelTopic(sql, { actingUserId: pick(members), channelId: conversationId, topic: `topic ${step}` }, BIG_LIMIT, tick()),
        );
        if (result.status === "updated" && result.changed) {
          publishConversationUpdated(harness.state, conversationId);
          expectations.push({ type: "conversation.updated", conversationId, audience: hasAccess(conversationId) });
        }
      } else if (roll < 0.72) {
        // A read marker: the most frequent write. Only the reader's sockets.
        const reader = pick(users);
        const result = tx(harness, (sql) =>
          markConversationRead(sql, { actingUserId: reader, conversationId, requestedSequence: null }, tick()),
        );
        if (result.status === "ok") {
          publishReadStateUpdated(harness.state, reader, { conversationReadState: result.readState, threadReadState: null });
          expectations.push({ type: "read-state.updated", conversationId, audience: (userId) => userId === reader });
        } else {
          deniedChecks += 1;
        }
      } else if (roll < 0.75) {
        const actor = pick(users);
        const level = pick(["all", "mentions", "muted"] as const);
        const result = tx(harness, (sql) =>
          setConversationNotificationPreference(sql, { actingUserId: actor, conversationId, level }, tick()),
        );
        if (result.status === "ok") {
          publishNotificationPreferenceUpdated(harness.state, actor, conversationId, level);
          expectations.push({ type: "notification-preference.updated", conversationId, audience: (userId) => userId === actor });
        } else {
          deniedChecks += 1;
        }
      } else if (roll < 0.77) {
        const subject = pick(users);
        const entry = { id: subject, handle: `h${subject.slice(4)}`, displayName: `Renamed ${step}`, avatar: { initials: "R", color: "blue", imageUrl: null } } as unknown as MemberDirectoryEntry;
        publishUserUpdated(harness.state, entry);
        expectations.push({ type: "user.updated", audience: () => true });
      } else if (roll < 0.8) {
        // Deactivate a User without closing their sockets first, so only the
        // fanout re-check stands between them and the next frame.
        const target = pick(users.slice(1));
        tx(harness, (sql) =>
          updateMember(sql, { actingUserId: users[0]!, targetUserId: target, role: null, status: "deactivated", ...BIG_LIMIT }, tick()),
        );
        if (random() < 0.5) {
          closeSocketsForUser(harness.state, target, { reason: "membership_deactivated" });
        }
      } else if (roll < 0.82) {
        const target = pick(users.slice(1));
        tx(harness, (sql) =>
          updateMember(sql, { actingUserId: users[0]!, targetUserId: target, role: null, status: "active", ...BIG_LIMIT }, tick()),
        );
      } else if (roll < 0.84) {
        // Promote or demote someone. Roles grant no Conversation access.
        const target = pick(users.slice(1));
        tx(harness, (sql) =>
          updateMember(sql, { actingUserId: users[0]!, targetUserId: target, role: random() < 0.5 ? "admin" : "member", status: null, ...BIG_LIMIT }, tick()),
        );
      } else if (roll < 0.89) {
        const sender = pick(users);
        const recipient = pick(users);
        const result = tx(harness, (sql) =>
          sendDirectMessage(sql, {
            actingUserId: sender,
            recipientUserIds: [recipient],
            conversationId: nextId("cnv"),
            messageId: nextId("msg"),
            body: mentionBody("dm"),
            attachmentIds: [],
            clientMessageId: nextId("cm"),
          }, BIG_LIMIT, tick()),
        );
        if (result.status === "created") {
          publishMessageCreated(harness.state, {
            message: result.message,
            createdConversationUserIds: result.createdConversation ? [sender, recipient] : undefined,
          });
          const dmId = result.message.conversationId;
          if (!dms.includes(dmId)) {
            dms.push(dmId);
            conversations.push(dmId);
            liveRoots.set(dmId, []);
          }
          liveRoots.get(dmId)!.push(result.message.id);
          liveMessages.push({ id: result.message.id, conversationId: dmId, authorId: sender });
          expectations.push({ type: "message.created", messageId: result.message.id, audience: hasAccess(dmId) });
        }
      } else if (roll < 0.92) {
        // A session revoked without closing its sockets.
        const target = pick(users);
        tx(harness, (sql) => sql.exec("UPDATE sessions SET revoked_at = ? WHERE id = ?", new Date(tick()).toISOString(), `ses_${target}`));
      } else if (roll < 0.94) {
        // A session that expires without anyone closing its sockets.
        const target = pick(users);
        tx(harness, (sql) => sql.exec("UPDATE sessions SET expires_at = ? WHERE id = ?", new Date(Date.now() - 1_000).toISOString(), `ses_${target}`));
      } else if (roll < 0.96) {
        // Sign out: revoke the session and close its sockets, as logout does.
        const target = pick(users);
        tx(harness, (sql) => sql.exec("UPDATE sessions SET revoked_at = ? WHERE id = ?", new Date(tick()).toISOString(), `ses_${target}`));
        closeSocketsForSession(harness.state, `ses_${target}`);
      } else if (roll < 0.98) {
        // A new tab with a fresh session.
        const target = pick(users);
        sessionCounter += 1;
        const sessionId = `ses_extra_${sessionCounter}`;
        tx(harness, (sql) =>
          sql.exec(
            "INSERT INTO sessions (id, user_id, token_hash, created_at, last_used_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
            sessionId,
            target,
            `hash_${sessionId}`,
            new Date(T0).toISOString(),
            new Date(T0).toISOString(),
            new Date(Date.now() + 86_400_000).toISOString(),
          ),
        );
        connect(harness, target, sessionId);
      } else {
        // A tab closes.
        const open = [...harness.sockets.keys()].filter((socket) => socket.readyState === WebSocket.OPEN && socket !== malformed);
        const closing = pick(open);
        closing.readyState = WebSocket.CLOSED;
        handleSocketDisconnected(harness.state, closing);
      }
      const delivered = tx(harness, () => drainAndCheck(harness));
      for (const frames of delivered.values()) {
        checkedFrames += frames.length;
      }
      tx(harness, () => {
        for (const expected of expectations) {
          expectExactRecipients(harness, delivered, expected);
          exactChecks += 1;
        }
      });
    }

    expect(malformed.closeCode).not.toBeNull();
    expect(revokedSocket.closeCode).not.toBeNull();
    expect(checkedFrames).toBeGreaterThan(20_000);
    expect(exactChecks).toBeGreaterThan(400);
    expect(deniedChecks).toBeGreaterThan(0);
    console.log(`[security-fanout-audit] checked ${checkedFrames} frames, ${exactChecks} exact-audience checks, ${deniedChecks} denied mutations`);

    // Planted-leak controls: the checks above must fail on a leak and on a drop.
    const outsiderSocket = [...harness.sockets.keys()].find((socket) => {
      const { userId } = socketIdentity(harness, socket);
      return socket.readyState === WebSocket.OPEN && tx(harness, () => socketUsable(harness, socket) && !hasAccess(privateChannel)(userId));
    })!;
    const insiderSocket = [...harness.sockets.keys()].find((socket) => {
      const { userId } = socketIdentity(harness, socket);
      return socket.readyState === WebSocket.OPEN && tx(harness, () => socketUsable(harness, socket) && hasAccess(privateChannel)(userId));
    })!;
    const planted = { type: "pin.updated", payload: { conversationId: privateChannel, action: "pinned", messageId: "msg_x", pinCount: 1 } };
    outsiderSocket.frames.push(JSON.stringify(planted));
    expect(() => tx(harness, () => drainAndCheck(harness)), "planted leak").toThrow();
    expect(insiderSocket).toBeDefined();
    const dropped = new Map([...harness.sockets.keys()].map((socket) => [socket, [] as Frame[]]));
    expect(
      () => tx(harness, () => expectExactRecipients(harness, dropped, { type: "pin.updated", conversationId: privateChannel, audience: hasAccess(privateChannel) })),
      "planted drop",
    ).toThrow();
  });

  it("stops delivering to a removed member and to a deactivated member whose socket was never closed", () => {
    const harness = createHarness(3);
    const [owner, insider, outsider] = harness.users as [string, string, string];
    tx(harness, (sql) => {
      createChannel(sql, { actingUserId: owner, channelId: "cnv_p", slug: "p", visibility: "private", ...BIG_LIMIT }, T0 + 1);
      addChannelMember(sql, { actingUserId: owner, channelId: "cnv_p", targetUserId: insider }, T0 + 2);
      createChannel(sql, { actingUserId: owner, channelId: "cnv_o", slug: "o", visibility: "public", ...BIG_LIMIT }, T0 + 3);
      addChannelMember(sql, { actingUserId: owner, channelId: "cnv_o", targetUserId: insider }, T0 + 4);
    });
    const insiderSocket = connect(harness, insider);
    const outsiderSocket = connect(harness, outsider);
    harness.enforceTransactions();

    const send = (body: string, transactions = 1, conversationId = "cnv_p") => {
      const result = tx(harness, (sql) =>
        sendMessage(sql, { actingUserId: owner, conversationId, messageId: `msg_${body}`, body, attachmentIds: [], clientMessageId: `cm_${body}` }, BIG_LIMIT, Date.now()),
      );
      if (result.status !== "created") throw new Error(result.status);
      // The whole plan (session, access, and read-state batches) runs in one
      // synchronous transactionSync, and the strict adapter throws on any SQL
      // outside it, so no other request can change access between batches.
      // A revocation adds one more for the Workspace-wide offline Presence.
      const before = harness.transactions();
      const returned: unknown = publishMessageCreated(harness.state, { message: result.message });
      expect(returned).toBeUndefined();
      expect(harness.transactions() - before).toBe(transactions);
    };

    send("one");
    expect(insiderSocket.frames.some((raw) => raw.includes("msg_one"))).toBe(true);
    expect(outsiderSocket.frames.some((raw) => raw.includes("msg_one"))).toBe(false);

    tx(harness, (sql) => removeChannelMember(sql, { actingUserId: owner, channelId: "cnv_p", targetUserId: insider }));
    publishConversationUpdated(harness.state, "cnv_p", [insider]);
    insiderSocket.frames.length = 0;
    send("two");
    expect(insiderSocket.frames.some((raw) => raw.includes("msg_two"))).toBe(false);

    tx(harness, (sql) => addChannelMember(sql, { actingUserId: owner, channelId: "cnv_p", targetUserId: insider }, Date.now()));
    tx(harness, (sql) =>
      updateMember(sql, { actingUserId: owner, targetUserId: insider, role: null, status: "deactivated", ...BIG_LIMIT }, Date.now()),
    );
    // Deactivation removed the private seat, so a private send no longer
    // reaches the insider's socket at all.
    insiderSocket.frames.length = 0;
    send("three");
    expect(insiderSocket.frames).toEqual([]);
    // The public seat stays. No closeSocketsForUser here: the fanout re-check
    // alone must revoke.
    send("four", 2, "cnv_o");
    expect(insiderSocket.frames.some((raw) => raw.includes("msg_four"))).toBe(false);
    expect(insiderSocket.frames.map((raw) => JSON.parse(raw).type)).toEqual(["session.revoked"]);
    expect(insiderSocket.closeCode).not.toBeNull();
  });
});
