import { describe, expect, it, vi } from "vitest";

import type { MemberDirectoryEntry, Message, ThreadSummary } from "../../src/shared/api";
import { addChannelMember, createChannel } from "../../src/worker/domain/channels";
import { sendDirectMessage } from "../../src/worker/domain/dms";
import { editMessage, deleteMessage, sendMessage } from "../../src/worker/domain/messages";
import { updateMember } from "../../src/worker/domain/members";
import { addReaction } from "../../src/worker/domain/reactions";
import { readConversationReadState } from "../../src/worker/domain/read-state";
import { sendReply } from "../../src/worker/domain/threads";
import {
  BIG_LIMIT,
  T0,
  connect,
  createGeneral,
  createHarness,
  drainAndCheck,
  hub,
  socketIdentity,
  tx,
  type FakeSocket,
  type Frame,
  type Harness,
} from "./fanout-harness";

/**
 * Pins the audience of every realtime publish function (the table in
 * docs/capacity.md): which Members' sockets receive each frame type, that
 * stale sockets inside the audience are revoked and closed, and that their
 * offline Presence still reaches the whole Workspace.
 *
 * One fixed population covers each way a socket can lose its right to a frame:
 *
 * | User   | Role / state                                  | #general | #secret (private) | DM with bob |
 * | ------ | --------------------------------------------- | -------- | ----------------- | ----------- |
 * | admin  | active Admin                                  | yes      | no                | no          |
 * | alice  | active Member, created #secret                | yes      | yes               | yes         |
 * | bob    | active Member, two tabs                       | yes      | yes               | yes         |
 * | rex    | Member whose session was revoked, socket open | yes      | yes               | no          |
 * | eve    | Member whose session expired, socket open     | yes      | yes               | no          |
 * | dan    | deactivated Member, socket open               | yes      | yes               | no          |
 * | pat    | active Member                                 | yes      | no                | no          |
 * | dee    | Admin demoted to Member                       | yes      | no                | no          |
 */

/**
 * While `on`, every publish treats the whole Workspace as its audience, so the
 * payload builders' own access rules are the only thing between a socket and
 * Conversation content.
 */
const forceWorkspaceAudience = vi.hoisted(() => ({ on: false }));
vi.mock("../../src/worker/realtime/delivery", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/worker/realtime/delivery")>();
  return {
    ...actual,
    audienceUserIds: (...args: Parameters<typeof actual.audienceUserIds>) =>
      forceWorkspaceAudience.on ? null : actual.audienceUserIds(...args),
  };
});

const NAMES = ["admin", "alice", "bob", "rex", "eve", "dan", "pat", "dee"] as const;
type Name = (typeof NAMES)[number];
const SECRET = "cnv_secret";
const STALE: readonly Name[] = ["rex", "eve", "dan"];
const USABLE: readonly Name[] = ["admin", "alice", "bob", "pat", "dee"];

interface Population {
  harness: Harness;
  id: Record<Name, string>;
  general: string;
  dm: string;
  /** A root Message by alice in #secret, one in #general, and one in the DM. */
  secretRoot: Message;
  generalRoot: Message;
  dmRoot: Message;
}

function setup(): Population {
  const harness = createHarness(NAMES.length);
  const id = Object.fromEntries(NAMES.map((name, index) => [name, harness.users[index]!])) as Record<Name, string>;
  const general = createGeneral(harness);
  let clock = T0 + 1_000;
  const tick = () => (clock += 1_000);
  const send = (author: string, conversationId: string, body: string): Message => {
    const result = tx(harness, (sql) =>
      sendMessage(sql, { actingUserId: author, conversationId, messageId: `msg_${body}`, body, attachmentIds: [], clientMessageId: `cm_${body}` }, BIG_LIMIT, tick()),
    );
    if (result.status !== "created") throw new Error(result.status);
    return result.message;
  };
  tx(harness, (sql) => {
    createChannel(sql, { actingUserId: id.alice, channelId: SECRET, slug: "secret", visibility: "private", ...BIG_LIMIT }, tick());
    for (const name of ["bob", "rex", "eve", "dan"] as const) {
      addChannelMember(sql, { actingUserId: id.alice, channelId: SECRET, targetUserId: id[name] }, tick());
    }
    updateMember(sql, { actingUserId: id.admin, targetUserId: id.dee, role: "admin", status: null, ...BIG_LIMIT }, tick());
  });
  const dmResult = tx(harness, (sql) =>
    sendDirectMessage(sql, { actingUserId: id.alice, recipientUserIds: [id.bob], conversationId: "cnv_dm", messageId: "msg_dm", body: "dm", attachmentIds: [], clientMessageId: "cm_dm" }, BIG_LIMIT, tick()),
  );
  if (dmResult.status !== "created") throw new Error(dmResult.status);
  const secretRoot = send(id.alice, SECRET, "secret");
  const generalRoot = send(id.alice, general, "general");

  // Stale states land after setup and nobody closes their sockets, so only the
  // fanout re-check stands between those sockets and the next frame.
  tx(harness, (sql) => {
    sql.exec("UPDATE sessions SET revoked_at = ? WHERE user_id = ?", new Date(tick()).toISOString(), id.rex);
    sql.exec("UPDATE sessions SET expires_at = ? WHERE user_id = ?", new Date(Date.now() - 1_000).toISOString(), id.eve);
    updateMember(sql, { actingUserId: id.admin, targetUserId: id.dan, role: null, status: "deactivated", ...BIG_LIMIT }, tick());
    updateMember(sql, { actingUserId: id.admin, targetUserId: id.dee, role: "member", status: null, ...BIG_LIMIT }, tick());
  });
  for (const name of NAMES) {
    connect(harness, id[name]);
  }
  connect(harness, id.bob);
  harness.enforceTransactions();
  return { harness, id, general, dm: dmResult.message.conversationId, secretRoot, generalRoot, dmRoot: dmResult.message };
}

interface Delivery {
  /** Frame types each Name's open sockets received, one list per socket. */
  readonly byName: Map<Name, Frame[][]>;
  readonly closed: Set<Name>;
}

function collect(population: Population): Delivery {
  const { harness, id } = population;
  const nameOf = new Map(NAMES.map((name) => [id[name], name]));
  const frames = tx(harness, () => drainAndCheck(harness));
  const byName = new Map<Name, Frame[][]>();
  const closed = new Set<Name>();
  for (const [socket, socketFrames] of frames) {
    const name = nameOf.get(socketIdentity(harness, socket).userId)!;
    byName.set(name, [...(byName.get(name) ?? []), socketFrames]);
    if ((socket as FakeSocket).closeCode !== null) {
      closed.add(name);
    }
  }
  return { byName, closed };
}

/** Names whose every socket received exactly one `type` frame; asserts nobody else got one. */
function recipientsOf(delivery: Delivery, type: string): Name[] {
  const names: Name[] = [];
  for (const [name, sockets] of delivery.byName) {
    const counts = sockets.map((socketFrames) => socketFrames.filter((frame) => frame.type === type).length);
    if (counts.every((count) => count === 1)) {
      names.push(name);
    } else {
      expect(counts.every((count) => count === 0), `${name} got ${type} on only some sockets: ${counts}`).toBe(true);
    }
  }
  return names.sort();
}

const sorted = (names: readonly Name[]) => [...names].sort();

interface AudienceCase {
  readonly name: string;
  readonly publish: (population: Population) => void;
  /** The frame types this publish sends, each with the Names that must receive it. */
  readonly audience: Partial<Record<string, readonly Name[]>>;
  /** Stale Members inside the audience: their sockets must be revoked and closed. */
  readonly staleCandidates: readonly Name[];
}

const directoryEntry = (userId: string) =>
  ({ id: userId, handle: "renamed", displayName: "Renamed", avatar: { initials: "R", color: "blue", imageUrl: null } }) as unknown as MemberDirectoryEntry;

const CASES: readonly AudienceCase[] = [
  {
    name: "publishMessageCreated in a private Channel",
    publish: ({ harness, secretRoot }) => hub.publishMessageCreated(harness.state, { message: secretRoot }),
    audience: { "message.created": ["alice", "bob"], "read-state.updated": ["bob"] },
    staleCandidates: STALE,
  },
  {
    name: "publishMessageCreated in #general",
    publish: ({ harness, generalRoot }) => hub.publishMessageCreated(harness.state, { message: generalRoot }),
    audience: { "message.created": USABLE, "read-state.updated": ["admin", "bob", "dee", "pat"] },
    staleCandidates: STALE,
  },
  {
    name: "publishMessageCreated for a new DM",
    publish: ({ harness, dmRoot, id }) =>
      hub.publishMessageCreated(harness.state, { message: dmRoot, createdConversationUserIds: [id.alice, id.bob] }),
    audience: { "conversation.updated": ["alice", "bob"], "message.created": ["alice", "bob"], "read-state.updated": ["bob"] },
    staleCandidates: [],
  },
  {
    name: "publishMessageCreated for a new group DM",
    publish: ({ harness, id }) => {
      const recipients = [id.bob, id.pat, id.rex, id.eve];
      const result = tx(harness, (sql) =>
        sendDirectMessage(sql, { actingUserId: id.alice, recipientUserIds: recipients, conversationId: "cnv_group", messageId: "msg_group", body: "group", attachmentIds: [], clientMessageId: "cm_group" }, BIG_LIMIT, Date.now()),
      );
      if (result.status !== "created") throw new Error(result.status);
      hub.publishMessageCreated(harness.state, { message: result.message, createdConversationUserIds: [id.alice, ...recipients] });
    },
    audience: { "conversation.updated": ["alice", "bob", "pat"], "message.created": ["alice", "bob", "pat"], "read-state.updated": ["bob", "pat"] },
    staleCandidates: ["rex", "eve"],
  },
  {
    name: "publishReplyCreated in a private Channel",
    publish: ({ harness, secretRoot, id }) => {
      const result = tx(harness, (sql) =>
        sendReply(sql, { actingUserId: id.bob, conversationId: SECRET, rootMessageId: secretRoot.id, messageId: "msg_reply", body: "reply", attachmentIds: [], clientMessageId: "cm_reply" }, BIG_LIMIT, Date.now()),
      );
      if (result.status !== "created") throw new Error(result.status);
      hub.publishReplyCreated(harness.state, { message: result.message, rootThread: result.thread as ThreadSummary });
    },
    audience: { "message.created": ["alice", "bob"], "read-state.updated": ["alice"] },
    staleCandidates: STALE,
  },
  {
    name: "publishMessageEdited in a private Channel",
    publish: ({ harness, secretRoot, id }) => {
      const result = tx(harness, (sql) => editMessage(sql, { actingUserId: id.alice, messageId: secretRoot.id, body: "edited" }, BIG_LIMIT, Date.now()));
      if (result.status !== "edited") throw new Error(result.status);
      hub.publishMessageEdited(harness.state, { message: result.message, rootThread: result.rootThread, mentionChanges: result.mentionChanges });
    },
    audience: { "message.updated": ["alice", "bob"] },
    staleCandidates: STALE,
  },
  {
    name: "publishMessageDeleted in a DM",
    publish: ({ harness, dmRoot, id }) => {
      const result = tx(harness, (sql) => deleteMessage(sql, { actingUserId: id.alice, messageId: dmRoot.id }, Date.now()));
      if (result.status !== "deleted") throw new Error(result.status);
      hub.publishMessageDeleted(harness.state, {
        message: result.message,
        rootThread: result.rootThread,
        removedMentionUserIds: result.removedMentionUserIds,
        unpinnedPinCount: result.unpinnedPinCount,
      });
    },
    audience: { "message.deleted": ["alice", "bob"], "read-state.updated": ["bob"] },
    staleCandidates: [],
  },
  {
    name: "publishMessageDeleted of a Reply in a private Channel",
    publish: ({ harness, secretRoot, id }) => {
      const reply = tx(harness, (sql) =>
        sendReply(sql, { actingUserId: id.bob, conversationId: SECRET, rootMessageId: secretRoot.id, messageId: "msg_reply", body: "reply", attachmentIds: [], clientMessageId: "cm_reply" }, BIG_LIMIT, Date.now()),
      );
      if (reply.status !== "created") throw new Error(reply.status);
      const result = tx(harness, (sql) => deleteMessage(sql, { actingUserId: id.bob, messageId: reply.message.id }, Date.now()));
      if (result.status !== "deleted") throw new Error(result.status);
      hub.publishMessageDeleted(harness.state, {
        message: result.message,
        rootThread: result.rootThread,
        removedMentionUserIds: result.removedMentionUserIds,
        unpinnedPinCount: result.unpinnedPinCount,
      });
    },
    audience: { "message.deleted": ["alice", "bob"], "read-state.updated": ["alice"] },
    staleCandidates: STALE,
  },
  {
    name: "publishMessageRefreshed in a private Channel",
    publish: ({ harness, secretRoot, id }) => {
      const result = tx(harness, (sql) => addReaction(sql, { actingUserId: id.bob, messageId: secretRoot.id, emoji: "👍" }, BIG_LIMIT, Date.now()));
      if (result.status !== "ok") throw new Error(result.status);
      hub.publishMessageRefreshed(harness.state, "reaction.updated", SECRET, secretRoot.id);
    },
    audience: { "reaction.updated": ["alice", "bob"] },
    staleCandidates: STALE,
  },
  {
    name: "publishPinUpdated in a private Channel",
    publish: ({ harness, secretRoot }) =>
      hub.publishPinUpdated(harness.state, { conversationId: SECRET, action: "pinned", messageId: secretRoot.id, pinCount: 1 }),
    audience: { "pin.updated": ["alice", "bob"] },
    staleCandidates: STALE,
  },
  {
    name: "publishChannelMembersUpdated in a private Channel",
    publish: ({ harness }) => hub.publishChannelMembersUpdated(harness.state, SECRET),
    audience: { "channel-members.updated": ["alice", "bob"] },
    staleCandidates: STALE,
  },
  {
    name: "publishChannelContentEvent in a private Channel",
    publish: ({ harness }) =>
      hub.publishChannelContentEvent(harness.state, {
        type: "project.updated",
        payload: { conversationId: SECRET, projectId: "prj_1", project: null },
      }),
    audience: { "project.updated": ["alice", "bob"] },
    staleCandidates: STALE,
  },
  {
    name: "publishChannelContentEvent for a Whiteboard in a private Channel",
    publish: ({ harness }) =>
      hub.publishChannelContentEvent(harness.state, {
        type: "whiteboard.updated",
        payload: { conversationId: SECRET, whiteboardId: "wbd_1", whiteboard: null },
      }),
    audience: { "whiteboard.updated": ["alice", "bob"] },
    staleCandidates: STALE,
  },
  {
    name: "publishChannelContentEvent for a Note in a private Channel",
    publish: ({ harness }) =>
      hub.publishChannelContentEvent(harness.state, {
        type: "note.updated",
        payload: { conversationId: SECRET, noteId: "not_1", note: null },
      }),
    audience: { "note.updated": ["alice", "bob"] },
    staleCandidates: STALE,
  },
  {
    name: "publishConversationUpdated for every member of a private Channel",
    publish: ({ harness }) => hub.publishConversationUpdated(harness.state, SECRET),
    audience: { "conversation.updated": ["alice", "bob"] },
    staleCandidates: STALE,
  },
  {
    name: "publishConversationUpdated for named affected Members",
    publish: ({ harness, id }) => hub.publishConversationUpdated(harness.state, SECRET, [id.pat, id.rex]),
    audience: { "conversation.updated": ["pat"] },
    staleCandidates: ["rex"],
  },
  {
    name: "publishReadStateUpdated",
    publish: ({ harness, id }) => {
      const readState = tx(harness, (sql) => readConversationReadState(sql, SECRET, id.bob));
      hub.publishReadStateUpdated(harness.state, id.bob, { conversationReadState: readState, threadReadState: null });
    },
    audience: { "read-state.updated": ["bob"] },
    staleCandidates: [],
  },
  {
    name: "publishReadStateUpdated for a Member whose session was revoked",
    publish: ({ harness, id }) => {
      const readState = tx(harness, (sql) => readConversationReadState(sql, SECRET, id.alice));
      hub.publishReadStateUpdated(harness.state, id.rex, { conversationReadState: { ...readState }, threadReadState: null });
    },
    audience: { "read-state.updated": [] },
    staleCandidates: ["rex"],
  },
  {
    name: "publishFavoriteUpdated",
    publish: ({ harness, id }) => hub.publishFavoriteUpdated(harness.state, id.bob, { conversationId: SECRET, favoritedAt: null }),
    audience: { "favorite.updated": ["bob"] },
    staleCandidates: [],
  },
  {
    name: "publishNotificationPreferenceUpdated",
    publish: ({ harness, id }) => hub.publishNotificationPreferenceUpdated(harness.state, id.bob, SECRET, "muted"),
    audience: { "notification-preference.updated": ["bob"] },
    staleCandidates: [],
  },
  {
    // Alice wrote the Message, and the Admin gets nothing either.
    name: "publishLaterUpdated",
    publish: ({ harness, id, secretRoot }) => hub.publishLaterUpdated(harness.state, id.bob, {
        messageId: secretRoot.id,
        saved: true,
        reminder: { at: "2026-12-24T09:00:00.000Z", due: true },
        alert: { title: "Reminder", body: "Secret", tag: "t", path: "/" },
      }),
    audience: { "later.updated": ["bob"] },
    staleCandidates: [],
  },
  {
    name: "publishScheduledMessagesUpdated",
    publish: ({ harness, id }) =>
      hub.publishScheduledMessagesUpdated(harness.state, id.bob, { waiting: 2, failed: 1 }),
    audience: { "scheduled-messages.updated": ["bob"] },
    staleCandidates: [],
  },
  {
    name: "publishAlertSettingsUpdated",
    publish: ({ harness, id }) =>
      hub.publishAlertSettingsUpdated(harness.state, id.bob, {
        quietHours: { start: "22:00", end: "07:00", days: [1], timeZone: "Europe/Paris" },
        pausedUntil: null,
        alertsOnUntil: null,
      }),
    audience: { "alert-settings.updated": ["bob"] },
    staleCandidates: [],
  },
  {
    name: "publishAdminResetUpdated",
    publish: ({ harness, id }) => hub.publishAdminResetUpdated(harness.state, id.bob, null),
    audience: { "admin-reset.updated": ["bob"] },
    staleCandidates: [],
  },
  {
    name: "publishTwoFactorUpdated",
    publish: ({ harness, id }) => hub.publishTwoFactorUpdated(harness.state, id.bob),
    audience: { "two-factor.updated": ["bob"] },
    staleCandidates: [],
  },
  {
    name: "publishUserUpdated",
    publish: ({ harness, id }) => hub.publishUserUpdated(harness.state, directoryEntry(id.pat)),
    audience: { "user.updated": USABLE },
    staleCandidates: STALE,
  },
  {
    name: "publishCustomEmojiEvent",
    publish: ({ harness }) =>
      hub.publishCustomEmojiEvent(harness.state, {
        type: "custom-emoji.removed",
        payload: { id: "emj_1" },
      }),
    audience: { "custom-emoji.removed": USABLE },
    staleCandidates: STALE,
  },
];

describe("security audit: the audience of each realtime publish function", () => {
  for (const testCase of CASES) {
    it(`${testCase.name} reaches exactly its audience and revokes stale sockets in it`, () => {
      const population = setup();
      testCase.publish(population);
      const delivery = collect(population);
      for (const [type, names] of Object.entries(testCase.audience)) {
        expect(recipientsOf(delivery, type), type).toEqual(sorted(names!));
      }
      // No frame type outside the case's own list, apart from revocation and
      // the offline Presence that revocation triggers.
      const allowedTypes = new Set([...Object.keys(testCase.audience), "session.revoked", "presence.updated"]);
      for (const [name, sockets] of delivery.byName) {
        for (const frame of sockets.flat()) {
          expect(allowedTypes.has(frame.type), `${name} got unexpected ${frame.type}`).toBe(true);
        }
      }
      for (const stale of testCase.staleCandidates) {
        expect(delivery.closed.has(stale), `${stale} socket closed`).toBe(true);
        expect(delivery.byName.get(stale)!.flat().map((frame) => frame.type)).toEqual(["session.revoked"]);
        // The revoked Member had no other socket, so the whole Workspace
        // learns they went offline.
        for (const name of USABLE) {
          for (const socketFrames of delivery.byName.get(name)!) {
            const offline = socketFrames.filter(
              (frame) => frame.type === "presence.updated" && frame.payload.userId === population.id[stale] && frame.payload.status === "offline",
            );
            expect(offline, `${name} told ${stale} is offline`).toHaveLength(1);
          }
        }
      }
    });
  }

  it("closes stale sockets outside every audience at the maintenance sweep and announces them offline", () => {
    const population = setup();
    hub.closeUnauthorizedSockets(population.harness.state);
    const delivery = collect(population);
    for (const stale of STALE) {
      expect(delivery.closed.has(stale), `${stale} socket closed`).toBe(true);
      expect(delivery.byName.get(stale)!.flat().map((frame) => frame.type)).toEqual(["session.revoked"]);
      for (const name of USABLE) {
        for (const socketFrames of delivery.byName.get(name)!) {
          expect(
            socketFrames.filter((frame) => frame.type === "presence.updated" && frame.payload.userId === population.id[stale]),
            `${name} told ${stale} is offline`,
          ).toEqual([{ type: "presence.updated", payload: { userId: population.id[stale], status: "offline" } }]);
        }
      }
    }
    for (const name of USABLE) {
      expect(delivery.closed.has(name), `${name} stays open`).toBe(false);
    }
  });

  it("never sends private Channel or DM content to a non-member Admin or a demoted Admin", () => {
    for (const testCase of CASES) {
      const population = setup();
      testCase.publish(population);
      const delivery = collect(population);
      for (const name of ["admin", "dee", "pat"] as const) {
        for (const frame of delivery.byName.get(name)!.flat()) {
          if (frame.type === "conversation.updated" && frame.payload.removed === true) {
            // A removal notice carries no Conversation content.
            expect(frame.payload.conversation).toBeNull();
            continue;
          }
          expect([SECRET, population.dm], `${testCase.name}: ${name} got ${frame.type}`).not.toContain(frame.payload.conversationId);
        }
      }
    }
  });
});

describe("security audit: payload builders with the whole Workspace as audience", () => {
  it("every publish still reaches exactly its audience, so each builder's access rule holds on its own", () => {
    forceWorkspaceAudience.on = true;
    try {
      for (const testCase of CASES) {
        const population = setup();
        testCase.publish(population);
        const delivery = collect(population);
        for (const [type, names] of Object.entries(testCase.audience)) {
          expect(recipientsOf(delivery, type), `${testCase.name}: ${type}`).toEqual(sorted(names!));
        }
      }
    } finally {
      forceWorkspaceAudience.on = false;
    }
  });
});
