import { expect, it } from "vitest";

import type {
  ConversationListResponse,
  MessageListResponse,
  SearchResponse,
  SendDirectMessageResponse,
} from "../../src/shared/api";
import {
  completeFirstRunSetup,
  connectRealtime,
  joinViaInvite,
  postGroupMessage,
  sendGroupMessage,
  startApp,
  waitForRealtimeEvent,
} from "../harness";

/** Who can see a group DM is checked in security-authz-audit.test.ts. */
it("starts, continues, and searches a group DM through the real server", async () => {
  const app = await startApp();
  try {
    const setup = await completeFirstRunSetup(app, {
      workspaceName: "Groups",
      email: "admin-groups@example.test",
      handle: "admin-groups",
      displayName: "Ada Admin",
      password: "correct-horse-battery",
    });
    const people = [];
    for (const handle of ["alice", "bob", "carol"]) {
      const joined = await joinViaInvite(app, setup.client, { handle, displayName: handle.toUpperCase() });
      people.push({ client: joined.client, id: joined.response.json<{ user: { id: string } }>().user.id });
    }
    const [alice, bob, carol] = people as [(typeof people)[0], (typeof people)[0], (typeof people)[0]];

    const bobSocket = await connectRealtime(app, bob.client);
    const first = await sendGroupMessage(alice.client, [bob.id, carol.id], "wombat plans");
    const groupId = first.conversation.id;
    expect(first.conversation.dm).toMatchObject({ counterpart: null, group: [{ id: bob.id }, { id: carol.id }] });
    expect(first.response.bodyText).not.toContain("@example.test");
    const update = await waitForRealtimeEvent(bobSocket, "conversation.updated", (event) => event.payload.conversationId === groupId);
    expect(update.payload.conversation?.dm).toMatchObject({ counterpart: null, group: [{ id: alice.id }, { id: carol.id }] });
    await waitForRealtimeEvent(bobSocket, "message.created", (event) => event.payload.message.id === first.message.id);
    await bobSocket.close();

    // First Messages sent at the same moment by different people end up in one group.
    const same = await Promise.all([
      sendGroupMessage(bob.client, [carol.id, alice.id], "from bob"),
      sendGroupMessage(carol.client, [alice.id, bob.id], "from carol"),
    ]);
    expect(same.map(({ conversation }) => conversation.id)).toEqual([groupId, groupId]);

    // A retry answers with the original Message.
    const retry = { body: "once", clientMessageId: "retry-key" };
    const [sent, replayed] = [
      await postGroupMessage(alice.client, [bob.id, carol.id], retry),
      await postGroupMessage(alice.client, [carol.id, bob.id], retry),
    ];
    expect([sent.status, replayed.status]).toEqual([201, 200]);
    expect(replayed.json<SendDirectMessageResponse>().message.id).toBe(sent.json<SendDirectMessageResponse>().message.id);

    for (const [recipients, status] of [
      [[bob.id], 422],
      [[bob.id, alice.id], 422],
      [[bob.id, bob.id], 422],
      [[bob.id, "usr_nobody"], 404],
    ] as const) {
      expect((await postGroupMessage(alice.client, recipients, { body: "x" })).status, recipients.join()).toBe(status);
    }
    expect((await postGroupMessage(alice.client, [bob.id, carol.id], { body: "x", origin: "https://evil.example" })).status).toBe(403);

    const search = (await carol.client.get("/api/search?q=wombat")).json<SearchResponse>();
    expect(search.results.map(({ conversation }) => conversation)).toMatchObject([
      { id: groupId, dm: { counterpart: null, group: [{ id: alice.id }, { id: bob.id }] } },
    ]);

    const listed = (await alice.client.get("/api/conversations")).json<ConversationListResponse>();
    expect(listed.conversations.filter(({ kind }) => kind === "dm").map(({ id }) => id)).toEqual([groupId]);
    const history = (await alice.client.get(`/api/conversations/${groupId}/messages`)).json<MessageListResponse>();
    expect(history.messages).toHaveLength(4);
  } finally {
    await app.stop();
  }
});
