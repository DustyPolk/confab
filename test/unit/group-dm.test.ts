import { describe, expect, it } from "vitest";

import { directMessagePeople } from "../../src/shared/dm";
import { validateSendGroupMessageInput } from "../../src/shared/validation";
import { checkConversationPostAccess } from "../../src/worker/domain/conversation-access";
import { listConversations } from "../../src/worker/domain/conversations";
import { sendDirectMessage } from "../../src/worker/domain/dms";
import { listMentions } from "../../src/worker/domain/mention-view";
import { sendMessage } from "../../src/worker/domain/messages";
import {
  planMessagePush,
  savePushSubscription,
  storeVapidKeys,
} from "../../src/worker/domain/push";
import { MIGRATIONS } from "../../src/worker/migrations";
import { BIG_LIMIT, createHarness, tx } from "./fanout-harness";

/** `alice`, `bob`, and `carol` share groups here. The Admin and `eve` are never in one. */
function setup() {
  const harness = createHarness(5);
  const [admin, alice, bob, carol, eve] = harness.users as [string, string, string, string, string];
  let sent = 0;
  const start = (author: string, recipientUserIds: string[], body = "hello") => {
    sent += 1;
    return tx(harness, (sql) =>
      sendDirectMessage(
        sql,
        { actingUserId: author, recipientUserIds, conversationId: `cnv_${sent}`, messageId: `msg_${sent}`, body, attachmentIds: [], clientMessageId: `cm_${sent}` },
        BIG_LIMIT,
      ),
    );
  };
  const created = (...args: Parameters<typeof start>) => {
    const result = start(...args);
    if (result.status !== "created") throw new Error(result.status);
    return result;
  };
  const deactivate = (userId: string) =>
    harness.sql.exec("UPDATE memberships SET status = 'deactivated' WHERE user_id = ?", userId);
  return { harness, admin, alice, bob, carol, eve, start, created, deactivate };
}

describe("group DMs", () => {
  it("gives the same people the same group, whoever writes and in whatever order", () => {
    const { harness, alice, bob, carol, eve, created } = setup();
    const first = created(alice, [carol, bob]);
    expect(first.createdConversation).toBe(true);
    const again = created(bob, [alice, carol]);
    expect(again.createdConversation).toBe(false);
    expect(again.conversation.id).toBe(first.conversation.id);
    expect(again.message.sequence).toBe(2);

    // Neither a DM with one of them nor a group with someone else is the same.
    const others = [created(alice, [bob]), created(alice, [bob, carol, eve]), created(alice, [bob, eve])];
    expect(new Set([first, ...others].map(({ conversation }) => conversation.id)).size).toBe(4);
    expect(harness.sql.exec("SELECT 1 FROM dm_conversations").toArray()).toHaveLength(1);
  });

  it("shows each person the others, and nobody else anything", () => {
    const { harness, admin, alice, bob, carol, eve, created } = setup();
    const { conversation } = created(alice, [bob, carol]);
    const listed = (userId: string) => {
      const result = listConversations(harness.sql, { actingUserId: userId });
      if (result.status !== "ok") throw new Error(result.status);
      return result.conversations;
    };
    for (const [userId, others, unreadCount] of [
      [alice, [bob, carol], 0],
      [bob, [alice, carol], 1],
      [carol, [alice, bob], 1],
    ] as const) {
      const [entry, ...rest] = listed(userId);
      expect(rest).toEqual([]);
      expect(entry).toMatchObject({ id: conversation.id, kind: "dm", unreadCount, notificationPreference: "all" });
      expect(entry!.dm!.counterpart).toBeNull();
      expect(directMessagePeople(entry!.dm!).map(({ id }) => id)).toEqual(others);
    }
    expect(listed(admin)).toEqual([]);
    expect(listed(eve)).toEqual([]);
  });

  it("never changes who is in a group, in the database itself", () => {
    const { harness, alice, bob, carol, eve, created } = setup();
    const { id } = created(alice, [bob, carol]).conversation;
    for (const statement of [
      `INSERT INTO group_dm_participants (conversation_id, user_id) VALUES ('${id}', '${eve}')`,
      `UPDATE group_dm_participants SET user_id = '${eve}' WHERE user_id = '${bob}'`,
      `DELETE FROM group_dm_participants WHERE user_id = '${bob}'`,
      "UPDATE group_dms SET participants_key = 'x'",
      "DELETE FROM group_dms",
      `INSERT INTO dm_conversations (conversation_id, user_low_id, user_high_id, created_at) VALUES ('${id}', '${alice}', '${bob}', 'now')`,
    ]) {
      expect(() => harness.db.exec(statement), statement).toThrow();
    }
    // A group of two would be a second DM of the same people.
    harness.db.exec(`
      INSERT INTO conversations (id, kind, last_sequence, created_at) VALUES ('cnv_two', 'dm', 0, 'now');
      INSERT INTO group_dms (conversation_id, participants_key, created_at) VALUES ('cnv_two', 'two', 'now');
      INSERT INTO group_dm_participants (conversation_id, user_id) VALUES ('cnv_two', '${alice}'), ('cnv_two', '${bob}');
    `);
    expect(() =>
      harness.db.exec(
        `INSERT INTO messages (id, conversation_id, author_id, sequence, body, client_message_id, created_at) VALUES ('m', 'cnv_two', '${alice}', 1, 'x', 'c', 'now')`,
      ),
    ).toThrow(/require DM participants/);
  });

  it("lets the others carry on when someone is deactivated, until nobody else is left", () => {
    const { harness, alice, bob, carol, start, created, deactivate } = setup();
    const { id } = created(alice, [bob, carol]).conversation;
    deactivate(bob);
    expect(checkConversationPostAccess(harness.sql, id, alice).status).toBe("allowed");
    expect(checkConversationPostAccess(harness.sql, id, bob).status).toBe("forbidden");
    // Starting from the list of people needs everyone to be active, as in a DM.
    expect(start(alice, [bob, carol]).status).toBe("recipient_not_active");
    deactivate(carol);
    expect(checkConversationPostAccess(harness.sql, id, alice).status).toBe("dm_participant_not_active");
  });

  it("refuses unknown people and the sender as a recipient, and creates nothing", () => {
    const { harness, alice, bob, start } = setup();
    expect(start(alice, [bob, "usr_nobody"]).status).toBe("recipient_not_found");
    expect(start(alice, [bob, alice]).status).toBe("self_dm");
    expect(harness.sql.exec("SELECT 1 FROM conversations").toArray()).toEqual([]);
  });

  it("alerts and mentions only the people in the group", () => {
    const { harness, admin, alice, bob, carol, eve, created } = setup();
    for (const userId of harness.users) {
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
    const handles = [admin, bob, eve].map((userId) => `@h${userId.slice(4)}`).join(" ");
    const { conversation, message } = created(alice, [bob, carol], `lunch ${handles} @channel`);
    expect(message.mentions.map(({ id }) => id)).toEqual([bob]);
    expect(message.channelMention).toBeNull();

    const plan = () => planMessagePush(harness.sql, message.id, Date.now());
    const pushed = () => (plan()?.targets ?? []).map(({ endpoint }) => endpoint.split("/").at(-1));
    expect(pushed()).toEqual([bob, carol]);
    expect(plan()?.payload).toMatchObject({ title: "User 1 (group)", path: `/dm/${conversation.id}` });
    harness.sql.exec(
      "INSERT INTO conversation_notification_preferences (user_id, conversation_id, level, updated_at) VALUES (?, ?, 'muted', 'now')",
      carol,
      conversation.id,
    );
    expect(pushed()).toEqual([bob]);

    const mentions = (userId: string) => {
      const result = listMentions(harness.sql, { actingUserId: userId, before: null, limit: 10 });
      if (result.status !== "ok") throw new Error(result.status);
      return result.mentions;
    };
    expect(mentions(bob)).toMatchObject([
      { conversation: { id: conversation.id, dm: { counterpart: null, group: [{ id: alice }, { id: carol }] } } },
    ]);
    expect([admin, carol, eve].map(mentions)).toEqual([[], [], []]);
  });

  it("keeps the DMs and Messages from before (Migration 35)", () => {
    const migration = MIGRATIONS.find(({ name }) => name === "group_direct_messages")!;
    expect(migration.statements.some((statement) => /^(DROP TABLE|ALTER|DELETE|UPDATE)/.test(statement))).toBe(false);
    const { harness, alice, bob, created } = setup();
    const { id } = created(alice, [bob]).conversation;
    const next = tx(harness, (sql) =>
      sendMessage(sql, { actingUserId: bob, conversationId: id, messageId: "msg_next", body: "hi", attachmentIds: [], clientMessageId: "cm_next" }, BIG_LIMIT),
    );
    expect(next).toMatchObject({ status: "created", message: { sequence: 2 } });
  });
});

describe("validateSendGroupMessageInput", () => {
  const input = (recipientUserIds: unknown) => ({ recipientUserIds, body: "hi", clientMessageId: "cm_1", attachmentIds: [] });
  const people = (count: number) => Array.from({ length: count }, (_, index) => `usr_${index}`);

  it("takes 2 to 8 different people", () => {
    for (const count of [2, 8]) {
      expect(validateSendGroupMessageInput(input(people(count)))).toMatchObject({
        ok: true,
        values: { recipientUserIds: people(count), body: "hi" },
      });
    }
    for (const refused of [undefined, "usr_1", [], people(1), people(9), ["usr_1", "usr_1"], ["usr_1", 2], ["usr_1", ""]]) {
      expect(validateSendGroupMessageInput(input(refused)), JSON.stringify(refused)).toMatchObject({
        ok: false,
        fields: { recipientUserIds: expect.any(String) },
      });
    }
  });

  it("checks the Message like any other", () => {
    expect(validateSendGroupMessageInput({ ...input(people(2)), body: "" })).toMatchObject({ ok: false, fields: { body: expect.any(String) } });
  });
});
