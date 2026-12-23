import { describe, expect, it } from "vitest";

import type { Message } from "../../src/shared/api";
import { addChannelMember, createChannel, removeChannelMember } from "../../src/worker/domain/channels";
import { sendDirectMessage } from "../../src/worker/domain/dms";
import { updateMember } from "../../src/worker/domain/members";
import { listMentions } from "../../src/worker/domain/mention-view";
import { deleteMessage, editMessage, sendMessage } from "../../src/worker/domain/messages";
import { pinMessage } from "../../src/worker/domain/pins";
import {
  planMessagePush,
  savePushSubscription,
  storeVapidKeys,
} from "../../src/worker/domain/push";
import { readConversationReadState } from "../../src/worker/domain/read-state";
import { sendReply } from "../../src/worker/domain/threads";
import { BIG_LIMIT, connect, createHarness, hub, tx, type Harness } from "./fanout-harness";

/**
 * Whom `@channel` and `@here` alert (rules S2 and S5): #secret holds alice, bob,
 * carol, and dan, who is deactivated. The Admin and eve are not in it.
 */
const SECRET = "cnv_secret";

function setup() {
  const harness = createHarness(6);
  const [admin, alice, bob, carol, dan, eve] = harness.users as [string, string, string, string, string, string];
  tx(harness, (sql) => {
    createChannel(sql, { actingUserId: alice, channelId: SECRET, slug: "secret", visibility: "private", ...BIG_LIMIT });
    for (const targetUserId of [bob, carol, dan]) {
      addChannelMember(sql, { actingUserId: alice, channelId: SECRET, targetUserId });
    }
  });
  // Only the Membership, as if he were deactivated without being taken out of the Channel.
  harness.sql.exec("UPDATE memberships SET status = 'deactivated' WHERE user_id = ?", dan);
  let sent = 0;
  const send = (author: string, body: string): Message => {
    sent += 1;
    const id = `${sent}`;
    const result = tx(harness, (sql) =>
      sendMessage(
        sql,
        { actingUserId: author, conversationId: SECRET, messageId: `msg_${id}`, body, attachmentIds: [], clientMessageId: `cm_${id}` },
        BIG_LIMIT,
        Date.now(),
        () => hub.readOnlineUserIds(harness.state, sql, Date.now()),
      ),
    );
    if (result.status !== "created") throw new Error(result.status);
    return result.message;
  };
  const edit = (author: string, messageId: string, body: string) => {
    const result = tx(harness, (sql) => editMessage(sql, { actingUserId: author, messageId, body }, BIG_LIMIT));
    if (result.status !== "edited") throw new Error(result.status);
    return result;
  };
  return { harness, admin, alice, bob, carol, dan, eve, send, edit };
}

const alerted = (harness: Harness, messageId: string): string[] =>
  harness.sql
    .exec<{ mentioned_user_id: string }>(
      "SELECT mentioned_user_id FROM message_mentions WHERE message_id = ? ORDER BY mentioned_user_id",
      messageId,
    )
    .toArray()
    .map((row) => row.mentioned_user_id);

const unreadMentions = (harness: Harness, userId: string): number =>
  readConversationReadState(harness.sql, SECRET, userId).unreadMentionCount;

const participants = (harness: Harness, rootMessageId: string): string[] =>
  harness.sql
    .exec<{ user_id: string }>(
      "SELECT user_id FROM thread_participants WHERE root_message_id = ? ORDER BY user_id",
      rootMessageId,
    )
    .toArray()
    .map((row) => row.user_id);

const mentionPage = (harness: Harness, actingUserId: string): string[] => {
  const result = listMentions(harness.sql, {
    actingUserId,
    before: null,
    limit: 50,
  });
  return result.status === "ok" ? result.mentions.map((item) => item.messageId) : [];
};

describe("@channel and @here", () => {
  it.each(["@channel", "@everyone", "@Channel"])("%s alerts every current member but the author", (word) => {
    const { harness, admin, alice, bob, carol, dan, eve, send } = setup();
    const message = send(alice, `${word} lunch`);
    expect(message.channelMention).toBe("channel");
    expect(message.mentions).toEqual([]);
    expect(alerted(harness, message.id)).toEqual([bob, carol]);
    for (const userId of [bob, carol]) {
      expect(unreadMentions(harness, userId)).toBe(1);
      expect(mentionPage(harness, userId)).toEqual([message.id]);
    }
    for (const userId of [admin, alice, dan, eve]) {
      expect(mentionPage(harness, userId)).toEqual([]);
    }
  });

  it("@here alerts only members with a usable open connection", () => {
    const { harness, admin, alice, bob, carol, dan, eve, send } = setup();
    for (const userId of [admin, alice, bob, dan, eve]) {
      connect(harness, userId);
    }
    const first = send(alice, "@here lunch");
    expect(first.channelMention).toBe("here");
    expect(alerted(harness, first.id)).toEqual([bob]);
    // Bob's session ended while his socket is still open; Carol came online.
    harness.sql.exec("UPDATE sessions SET revoked_at = created_at WHERE user_id = ?", bob);
    connect(harness, carol);
    expect(alerted(harness, send(alice, "@here again").id)).toEqual([carol]);
    // Both words at once are the wider one.
    const both = send(alice, "@here and @channel");
    expect(both.channelMention).toBe("channel");
    expect(alerted(harness, both.id)).toEqual([bob, carol]);
  });

  it("stays plain text when it alerts nobody", () => {
    const { harness, alice, send } = setup();
    connect(harness, alice);
    const message = send(alice, "@here anyone?");
    expect(message.channelMention).toBeNull();
    expect(alerted(harness, message.id)).toEqual([]);
    expect(send(alice, "`@channel` and \\@channel").channelMention).toBeNull();
  });

  it("does nothing in a Thread or a DM", () => {
    const { harness, alice, bob, send } = setup();
    connect(harness, bob);
    const root = send(alice, "root");
    const reply = tx(harness, (sql) =>
      sendReply(sql, { actingUserId: alice, conversationId: SECRET, rootMessageId: root.id, messageId: "msg_reply", body: "@channel @here", attachmentIds: [], clientMessageId: "cm_reply" }, BIG_LIMIT),
    );
    const dm = tx(harness, (sql) =>
      sendDirectMessage(sql, { actingUserId: alice, recipientUserIds: [bob], conversationId: "cnv_dm", messageId: "msg_dm", body: "@channel @here", attachmentIds: [], clientMessageId: "cm_dm" }, BIG_LIMIT),
    );
    for (const result of [reply, dm]) {
      expect(result).toMatchObject({ status: "created", message: { channelMention: null } });
    }
    const dmAgain = tx(harness, (sql) =>
      sendMessage(sql, { actingUserId: alice, conversationId: "cnv_dm", messageId: "msg_dm2", body: "@channel @here", attachmentIds: [], clientMessageId: "cm_dm2" }, BIG_LIMIT, Date.now(), () => new Set([alice, bob])),
    );
    expect(dmAgain).toMatchObject({ status: "created", message: { channelMention: null } });
    for (const id of ["msg_reply", "msg_dm", "msg_dm2"]) {
      expect(alerted(harness, id)).toEqual([]);
    }
  });

  it("shows in a pinned Message too", () => {
    const { harness, alice, bob, send } = setup();
    const message = send(alice, "@channel lunch");
    const pinned = tx(harness, (sql) =>
      pinMessage(sql, { actingUserId: bob, conversationId: SECRET, messageId: message.id }, BIG_LIMIT),
    );
    expect(pinned).toMatchObject({ status: "pinned", pin: { message: { channelMention: "channel" } } });
  });

  it("makes nobody a Thread participant, except someone also mentioned by Handle", () => {
    const { harness, alice, bob, carol, send } = setup();
    const message = send(alice, `@channel and @h${bob.slice(4)}`);
    expect(message.mentions.map(({ id }) => id)).toEqual([bob]);
    expect(alerted(harness, message.id)).toEqual([bob, carol]);
    expect(unreadMentions(harness, bob)).toBe(1);
    expect(participants(harness, message.id)).toEqual([alice, bob]);
  });

  it("an edit never alerts the Channel, and can take the Mention back", () => {
    const { harness, alice, bob, carol, send, edit } = setup();
    const plain = send(alice, "lunch");
    expect(edit(alice, plain.id, "@channel lunch").message.channelMention).toBeNull();
    expect(alerted(harness, plain.id)).toEqual([]);

    const message = send(alice, "@channel lunch");
    // Someone who joins later is not alerted by an edit.
    tx(harness, (sql) => {
      addChannelMember(sql, { actingUserId: alice, channelId: SECRET, targetUserId: harness.users[5]! });
    });
    expect(edit(alice, message.id, "@everyone lunch at 12").message.channelMention).toBe("channel");
    expect(alerted(harness, message.id)).toEqual([bob, carol]);

    const removed = edit(alice, message.id, "@here lunch at 12");
    expect(removed.message.channelMention).toBeNull();
    expect(removed.mentionChanges).toEqual({ addedUserIds: [], removedUserIds: [bob, carol] });
    expect(alerted(harness, message.id)).toEqual([]);
    expect(unreadMentions(harness, bob)).toBe(0);
    expect(edit(alice, message.id, "@channel lunch").message.channelMention).toBeNull();
    expect(alerted(harness, message.id)).toEqual([]);
  });

  it("keeps the Channel's Mention apart from one by Handle when an edit changes either", () => {
    const { harness, alice, bob, carol, send, edit } = setup();
    const handle = `@h${bob.slice(4)}`;
    const message = send(alice, "@channel lunch");
    const mentionedAt = () =>
      harness.sql
        .exec<{ created_at: string }>(
          "SELECT created_at FROM message_mentions WHERE message_id = ? AND mentioned_user_id = ?",
          message.id,
          bob,
        )
        .toArray()[0]?.created_at;
    const before = mentionedAt();

    const added = edit(alice, message.id, `@channel ${handle} lunch`);
    expect(added.message.mentions.map(({ id }) => id)).toEqual([bob]);
    expect(added.mentionChanges.addedUserIds).toEqual([bob]);
    expect(participants(harness, message.id)).toEqual([alice, bob]);
    expect(mentionedAt()).toBe(before);

    // Without the Handle he is still alerted as part of the Channel, but no participant.
    expect(edit(alice, message.id, "@channel lunch").message.mentions).toEqual([]);
    expect(alerted(harness, message.id)).toEqual([bob, carol]);
    expect(participants(harness, message.id)).toEqual([alice]);

    // Without @channel only the Handle counts.
    edit(alice, message.id, `@channel ${handle} lunch`);
    expect(edit(alice, message.id, `${handle} lunch`).mentionChanges.removedUserIds).toEqual([carol]);
    expect(alerted(harness, message.id)).toEqual([bob]);
    expect(participants(harness, message.id)).toEqual([alice, bob]);
  });

  it("can be edited after a member it also mentions by Handle was deactivated", () => {
    const { harness, alice, bob, carol, send, edit } = setup();
    const message = send(alice, `@channel @h${bob.slice(4)} lunch`);
    harness.sql.exec("UPDATE memberships SET status = 'deactivated' WHERE user_id = ?", bob);

    const edited = edit(alice, message.id, `@channel @h${bob.slice(4)} lunch at 12`);
    expect(edited.message.mentions).toEqual([]);
    expect(edited.message.channelMention).toBe("channel");
    expect(alerted(harness, message.id)).toEqual([carol]);
  });

  it("a reply's Handle stays the only reason for participation when it is removed under @channel", () => {
    const { harness, alice, bob, send, edit } = setup();
    const root = send(alice, "@channel lunch");
    const reply = tx(harness, (sql) =>
      sendReply(sql, { actingUserId: alice, conversationId: SECRET, rootMessageId: root.id, messageId: "msg_reply", body: `@h${bob.slice(4)}`, attachmentIds: [], clientMessageId: "cm_reply" }, BIG_LIMIT),
    );
    expect(reply.status).toBe("created");
    expect(participants(harness, root.id)).toEqual([alice, bob]);
    edit(alice, "msg_reply", "never mind");
    expect(participants(harness, root.id)).toEqual([alice]);
  });

  it("goes away with the Message", () => {
    const { harness, alice, bob, carol, send } = setup();
    const message = send(alice, "@channel lunch");
    const result = tx(harness, (sql) => deleteMessage(sql, { actingUserId: alice, messageId: message.id }));
    expect(result).toMatchObject({
      status: "deleted",
      message: { channelMention: null },
      removedMentionUserIds: [bob, carol],
    });
    expect(unreadMentions(harness, bob)).toBe(0);
    expect(mentionPage(harness, bob)).toEqual([]);
  });

  it("a member who left or was deactivated since no longer sees or gets it", () => {
    const { harness, admin, alice, bob, carol, send } = setup();
    for (const userId of [alice, bob, carol]) {
      savePushSubscription(
        harness.sql,
        {
          sessionId: `ses_${userId}`,
          subscription: { endpoint: `https://push.example/${userId}`, keys: { p256dh: "p", auth: "a" } },
        },
        Date.now(),
      );
    }
    storeVapidKeys(harness.sql, { publicKey: "pub", privateKey: "priv" }, Date.now());
    const pushed = (messageId: string) =>
      (planMessagePush(harness.sql, messageId, Date.now())?.targets ?? []).map(({ endpoint }) => endpoint.split("/").at(-1));
    const message = send(alice, "@channel lunch");
    expect(pushed(message.id)).toEqual([bob, carol]);

    harness.sql.exec(
      "INSERT INTO conversation_notification_preferences (user_id, conversation_id, level, updated_at) VALUES (?, ?, 'muted', ?)",
      carol,
      SECRET,
      new Date().toISOString(),
    );
    expect(pushed(message.id)).toEqual([bob]);
    tx(harness, (sql) => removeChannelMember(sql, { actingUserId: alice, channelId: SECRET, targetUserId: bob }));
    expect(pushed(message.id)).toEqual([]);
    expect(mentionPage(harness, bob)).toEqual([]);
    tx(harness, (sql) =>
      updateMember(sql, { actingUserId: admin, targetUserId: carol, role: null, status: "deactivated", ...BIG_LIMIT }),
    );
    expect(mentionPage(harness, carol)).toEqual([]);
  });

  it("means the Channel even when a member has the word as a Handle from before", () => {
    const { harness, alice, carol, send } = setup();
    harness.sql.exec(
      `INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at)
       SELECT 'usr_here', 'here@example.test', 'here', 'Here', 'hash', created_at, updated_at FROM users WHERE id = ?`,
      alice,
    );
    harness.sql.exec(
      `INSERT INTO memberships (user_id, workspace_id, role, status, created_at, updated_at)
       SELECT 'usr_here', workspace_id, 'member', 'active', created_at, updated_at FROM memberships WHERE user_id = ?`,
      alice,
    );
    tx(harness, (sql) => addChannelMember(sql, { actingUserId: alice, channelId: SECRET, targetUserId: "usr_here" }));
    connect(harness, carol);
    const message = send(alice, "@here lunch");
    expect(message.mentions).toEqual([]);
    expect(alerted(harness, message.id)).toEqual([carol]);
  });

  it("refuses a Channel-wide Mention on a Reply in the database too", () => {
    const { harness, alice, bob, send } = setup();
    const root = send(alice, "root");
    tx(harness, (sql) =>
      sendReply(sql, { actingUserId: alice, conversationId: SECRET, rootMessageId: root.id, messageId: "msg_reply", body: "hi", attachmentIds: [], clientMessageId: "cm_reply" }, BIG_LIMIT),
    );
    expect(() =>
      harness.sql.exec(
        `INSERT INTO message_mentions (message_id, conversation_id, mentioned_user_id, created_at, root_message_id, sequence, by_handle, by_channel)
         SELECT id, conversation_id, ?, created_at, root_message_id, sequence, 0, 1 FROM messages WHERE id = 'msg_reply'`,
        bob,
      ),
    ).toThrow(/CHECK/);
  });
});
