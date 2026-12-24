import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import type {
  AuthSessionResponse,
  ConversationListResponse,
  MessageListResponse,
} from "../../src/shared/api";
import type { SlackImport, SlackMessage } from "../../src/shared/slack-import";
import {
  completeFirstRunSetup,
  connectRealtime,
  joinViaInvite,
  pollUntil,
  realtimeEventsOfType,
  sendMessage,
  startApp,
  type HttpClient,
  type RunningApp,
} from "../harness";
import { workspaceSqlitePath } from "./workspace-db";

let running: RunningApp | null = null;
afterEach(async () => {
  await running?.stop();
  running = null;
});

const base = "/api/admin/slack-imports";
const source = "ab".repeat(32);
const ts = (n: number): string => `1600000000.${String(n).padStart(6, "0")}`;
const message = (n: number, extra: Partial<SlackMessage> = {}): SlackMessage => ({
  ts: ts(n),
  threadTs: null,
  author: "UADA",
  text: `Old message ${n}`,
  editedTs: null,
  reactions: [],
  ...extra,
});
const channel = (key: string, name: string, extra: object = {}) => ({
  key,
  name,
  topic: null,
  created: 1_500_000_000,
  archived: false,
  members: ["UADA", "UBOB", "UGONE"],
  ...extra,
});
const people = [
  { key: "UADA", name: "Ada L", email: "ADA@example.test" },
  { key: "UBOB", name: "Bob B", email: "bob@example.test" },
  { key: "UGONE", name: "Grace", email: "grace@old.example" },
];
const post = async <T>(
  client: HttpClient,
  path: string,
  json: object = {},
  status = 200,
): Promise<T> => {
  const response = await client.post(`${base}${path}`, { json });
  expect(response.status, `${path}: ${response.bodyText}`).toBe(status);
  return response.json<T>();
};

async function setUp() {
  const app = (running = await startApp());
  const { client: ada, input } = await completeFirstRunSetup(app, {
    handle: "ada",
    email: "ada@example.test",
  });
  const { client: bob } = await joinViaInvite(app, ada, {
    handle: "bob",
    email: "bob@example.test",
  });
  const { import: started } = await post<{ import: SlackImport }>(ada, "", {
    source,
  });
  const at = `/${started.id}`;
  await post(ada, `${at}/people`, { people });
  await post(ada, `${at}/channels`, {
    channels: [
      channel("C1", "general", { topic: "Everything" }),
      channel("C2", "Größe_und.mehr"),
      channel("C3", "old", { archived: true, members: ["UBOB"] }),
    ],
  });
  return { app, ada, bob, adaPassword: input.password, at };
}

const publish = async (client: HttpClient, at: string): Promise<SlackImport> => {
  for (;;) {
    const { import: found } = await post<{ import: SlackImport }>(client, `${at}/publish`);
    if (found.status === "published") return found;
  }
};
const remove = async (client: HttpClient, at: string): Promise<void> => {
  while (!(await client.delete(`${base}${at}`)).json<{ done: boolean }>().done);
};
const conversations = async (client: HttpClient) =>
  (await client.get("/api/conversations")).json<ConversationListResponse>().conversations;
const messagesOf = async (client: HttpClient, id: string) =>
  (await client.get(`/api/conversations/${id}/messages`)).json<MessageListResponse>().messages;
const slugs = async (client: HttpClient) =>
  (await client.get("/api/channels")).json<{
    channels: Array<{ slug: string; id: string }>;
  }>().channels;

describe("Slack import", () => {
  it("brings Channels, Threads, and Reactions with their authors and dates, quietly, once published", async () => {
    const { app, ada, bob, at } = await setUp();
    const socket = await connectRealtime(app, bob);
    const list = [
      message(1, {
        reactions: [
          { emoji: "👍", people: ["UBOB", "UGONE", "UWHO"] },
          { emoji: ":party:", people: ["UBOB"] },
        ],
      }),
      message(2, { author: "UGONE", threadTs: ts(1), text: "A reply to @bob" }),
      message(3, { author: "UBOB", threadTs: ts(1), editedTs: ts(4) }),
      message(5, {
        author: "UBOB",
        threadTs: "1500000000.000000",
        text: "Its root is not in the export",
      }),
    ];
    const send = (messages: SlackMessage[], status = 200) =>
      post<{ channel: { messages: number; lastTs: string } }>(
        ada,
        `${at}/messages`,
        { channel: "C1", messages },
        status,
      );
    await send(list.slice(0, 2));
    // Sent again after a lost answer, with more.
    expect((await send(list)).channel).toMatchObject({
      messages: 4,
      lastTs: ts(5),
    });
    await send([message(9), message(8)], 422);
    await send([message(8, { author: "UWHO" })], 422);
    expect((await send(list)).channel.messages).toBe(4);

    // Hidden, also from the Admin.
    for (const client of [ada, bob]) {
      expect((await slugs(client)).map(({ slug }) => slug)).toEqual(["general"]);
      expect((await client.get("/api/search?q=reply")).bodyText).not.toContain("A reply");
    }
    const done = await publish(ada, at);
    expect(done).toMatchObject({ people: 3, matched: 2 });
    expect(done.channels.map(({ slug }) => slug)).toEqual([
      "general-slack",
      "grosse-und-mehr",
      "old",
    ]);
    await post(ada, `${at}/messages`, { channel: "C1", messages: [message(9)] }, 409);

    const general = (await conversations(bob)).find(
      (conversation) => conversation.channel?.slug === "general-slack",
    )!;
    expect(general).toMatchObject({
      unreadCount: 0,
      unreadMentionCount: 0,
      unreadThreadReplyCount: 0,
    });
    const [late, root] = [...(await messagesOf(bob, general.id))].sort(
      (a, b) => b.sequence - a.sequence,
    );
    expect(late).toMatchObject({
      body: "Its root is not in the export",
      rootMessageId: null,
      author: { handle: "bob" },
    });
    expect(root).toMatchObject({
      body: "Old message 1",
      author: { handle: "ada" },
      createdAt: "2020-09-13T12:26:40.000Z",
      thread: { replyCount: 2, lastReplyAuthor: { handle: "bob" } },
      unreadReplyCount: 0,
    });
    expect(root!.reactions).toHaveLength(1);
    expect(root!.reactions[0]).toMatchObject({ emoji: "👍", count: 2 });
    const thread = (await bob.get(`/api/conversations/${general.id}/threads/${root!.id}`)).json<{
      replies: Array<{
        body: string;
        mentions: unknown[];
        author: { id: string; displayName: string };
        editedAt: string | null;
      }>;
    }>();
    thread.replies.sort((a, b) => a.body.localeCompare(b.body));
    expect(thread.replies[0]).toMatchObject({
      body: "A reply to @bob",
      mentions: [],
      author: { displayName: "Grace" },
    });
    expect(thread.replies[1]!.editedAt).not.toBeNull();
    expect((await bob.get("/api/search?q=reply")).bodyText).toContain("A reply");
    expect((await bob.get("/api/mentions")).bodyText).not.toContain("A reply");
    // Someone who is only in the export is nobody here.
    const grace = thread.replies[0]!.author.id;
    expect((await ada.get("/api/members")).bodyText).not.toContain("Grace");
    expect(
      (
        await bob.post(`/api/dm/${grace}/messages`, {
          json: { body: "Hi", clientMessageId: "hi" },
        })
      ).status,
    ).toBe(404);

    await pollUntil(() => realtimeEventsOfType(socket, "conversation.updated").length === 3);
    expect(realtimeEventsOfType(socket, "message.created")).toHaveLength(0);
    socket.close();

    // It goes on as any Channel does.
    const { message: reply } = (
      await ada.post(`/api/conversations/${general.id}/threads/${root!.id}/replies`, {
        json: { body: "Still true?", clientMessageId: "still" },
      })
    ).json<{ message: { sequence: number } }>();
    expect(reply.sequence).toBe(5);
    const { bodyText, status } = await ada.delete(`${base}${at}`);
    expect([status, bodyText]).toEqual([409, expect.stringContaining("#general-slack")]);
  });

  it("removes everything that it brought, and nothing else", async () => {
    const { ada, bob, at } = await setUp();
    const { message: own } = await sendMessage(ada, (await conversations(ada))[0]!.id, {
      body: "Old message of ours",
    });
    const all = Array.from({ length: 700 }, (_, index) =>
      message(
        index + 1,
        index % 3 === 0 ? {} : { threadTs: ts(index - (index % 3) + 1), author: "UGONE" },
      ),
    );
    for (let from = 0; from < all.length; from += 200) {
      await post(ada, `${at}/messages`, {
        channel: "C1",
        messages: all.slice(from, from + 200),
      });
    }
    expect((await ada.post(base, { json: { source: "cd".repeat(32) } })).status).toBe(409);
    await publish(ada, at);
    const { id } = (await conversations(bob)).find(
      (conversation) => conversation.channel?.slug === "general-slack",
    )!;
    const [newest] = await messagesOf(bob, id);
    for (const [method, path, json] of [
      ["put", `/api/conversations/${id}/favorite`, { favorite: true }],
      ["post", `/api/conversations/${id}/pins`, { messageId: newest!.id }],
      ["post", `/api/messages/${newest!.id}/reactions`, { emoji: "🎉" }],
      ["put", `/api/later/${newest!.id}`, {}],
    ] as const) {
      expect((await bob[method](path, { json })).ok, path).toBe(true);
    }
    // Hidden with the first request.
    expect((await ada.delete(`${base}${at}`)).json()).toEqual({ done: false });
    expect((await bob.get(`/api/conversations/${id}/messages`)).status).toBe(404);
    expect((await ada.post(`${base}${at}/publish`)).status).toBe(409);
    await remove(ada, at);
    expect((await ada.delete(`${base}${at}`)).status).toBe(404);
    expect((await ada.get(base)).json()).toEqual({ imports: [] });
    expect((await slugs(ada)).map(({ slug }) => slug)).toEqual(["general"]);
    const found = (await ada.get("/api/search?q=message")).bodyText;
    expect(found).toContain(own.id);
    expect(found).not.toContain("msg_imp.");
    // The same file can come again, with the same names.
    const { import: again } = await post<{ import: SlackImport }>(ada, "", {
      source,
    });
    expect(again).toMatchObject({
      status: "importing",
      people: 0,
      channels: [],
    });
    await post(ada, `/${again.id}/channels`, {
      channels: [channel("C1", "general")],
    });
    await publish(ada, `/${again.id}`);
  });

  it("stays once somebody edits a Message in it, and tells bots where it came from", async () => {
    const { app, ada, bob, adaPassword, at } = await setUp();
    const edited = message(2, { editedTs: "9999999999.000000" });
    await post(ada, `${at}/messages`, { channel: "C1", messages: [message(1), edited] });
    await publish(ada, at);
    const { id } = (await conversations(bob)).find((conversation) => conversation.channel?.slug === "general-slack")!;
    const [second, first] = await messagesOf(ada, id);
    // The file can't make a Message look newer than it is.
    expect(Date.parse(second!.editedAt!)).toBeLessThanOrEqual(Date.now());

    const { bot, key } = (await ada.post("/api/bots", {
      json: { displayName: "Helper", handle: "helper", password: adaPassword },
    })).json<{ bot: { id: string }; key: string }>();
    expect((await ada.post(`/api/channels/${id}/members`, { json: { userId: bot.id } })).status).toBeLessThan(300);
    expect((await ada.patch(`/api/bots/${bot.id}`, { json: { reads: "all" } })).status).toBe(200);
    const read = await fetch(`${app.baseUrl}/api/bot/messages/${first!.id}/thread`, {
      headers: { authorization: `Bearer ${key}` },
    });
    expect(await read.json()).toMatchObject({ messages: [{ text: "Old message 1", fromSlack: true }] });

    expect((await ada.patch(`/api/messages/${first!.id}`, { json: { body: "What I know today" } })).status).toBe(200);
    expect((await ada.delete(`${base}${at}`)).json()).toMatchObject({ error: { code: "slack_import_in_use" } });
    expect((await messagesOf(bob, id)).map(({ body }) => body)).toContain("What I know today");
  });

  it("is for Admins only, and refuses what isn't a part of an export", async () => {
    const { app, ada, bob, at } = await setUp();
    const { user } = (await bob.get("/api/auth/me")).json<AuthSessionResponse>();
    expect(user.handle).toBe("bob");
    for (const response of [
      await bob.get(base),
      await bob.post(base, { json: { source } }),
      await bob.post(`${base}${at}/publish`),
      await bob.delete(`${base}${at}`),
    ]) {
      expect(response.status).toBe(403);
    }
    for (const [path, json] of [
      ["", { source: "x" }],
      [`${at}/people`, { people: [] }],
      [`${at}/people`, { people: [{ key: "U 1", name: "A", email: null }] }],
      [`${at}/people`, { people: Array.from({ length: 201 }, () => people[0]) }],
      [`${at}/channels`, { channels: [channel("C9", "a\nb")] }],
      [`${at}/channels`, { channels: [channel("C9", "a", { created: 1 })] }],
      [`${at}/messages`, { channel: "C1", messages: [message(1, { text: " " })] }],
      [`${at}/messages`, { channel: "C1", messages: [message(1, { text: "é".repeat(10_001) })] }],
      [`${at}/messages`, { channel: "C1", messages: [{ ...message(1), ts: "yesterday" }] }],
      [`${at}/messages`, { channel: "C1", messages: [message(1), message(1)] }],
    ] as const) {
      expect(
        (await ada.post(`${base}${path}`, { json })).status,
        JSON.stringify(json).slice(0, 80),
      ).toBe(422);
    }
    for (const path of ["/sli_none/publish", `${at}/messages`]) {
      expect(
        (
          await ada.post(`${base}${path}`, {
            json: { channel: "C9", messages: [message(1)] },
          })
        ).status,
      ).toBe(404);
    }
    expect(app).toBeDefined();
  });

  it("tells an Admin at most 10 names of private Channels in 15 minutes", async () => {
    const { app, ada, bob, at } = await setUp();
    const { client: cleo } = await joinViaInvite(app, ada, { handle: "cleo", email: "cleo@example.test" });
    // Bob has 8 private Channels and Cleo 4. Ada is in one of Bob's.
    const secret = Array.from({ length: 12 }, (_, i) => `secret-${i}`);
    const ids: string[] = [];
    for (const [i, slug] of secret.entries()) {
      const response = await (i < 8 ? bob : cleo).post("/api/channels", { json: { slug, visibility: "private" } });
      expect(response.status).toBe(201);
      ids.push(response.json<{ channel: { id: string } }>().channel.id);
    }
    const adaId = (await ada.get("/api/auth/me")).json<{ user: { id: string } }>().user.id;
    expect((await bob.post(`/api/channels/${ids[0]}/members`, { json: { userId: adaId } })).status).toBeLessThan(300);

    // Names that are free, or that Ada sees, cost nothing: not even many of them, or the import's own.
    const own = Array.from({ length: 30 }, (_, i) => channel(`D${i}`, i < 15 ? "same" : "secret-0"));
    await post(ada, `${at}/channels`, { channels: own });
    const channels = secret.slice(1).map((slug, i) => channel(`S${i}`, slug));
    const { error } = await post<{ error: { message: string } }>(ada, `${at}/channels`, { channels }, 429);
    expect(error.message).toBe("Too many requests. The import can go on in 15 min.");
    const [found] = (await ada.get(base)).json<{ imports: SlackImport[] }>().imports;
    expect(found!.channels.filter(({ slug }) => /^secret-[1-9]\d*-slack$/.test(slug))).toHaveLength(10);
    // It is one limit for both, and doing it over doesn't start it again.
    expect((await ada.post("/api/channels", { json: { slug: "mine", visibility: "public" } })).status).toBe(429);
    await remove(ada, at);
    const { import: next } = await post<{ import: SlackImport }>(ada, "", { source });
    await post(ada, `/${next.id}/channels`, { channels: channels.slice(-1) }, 429);
    // Refused as well, or the answer would tell which names are taken.
    await post(ada, `/${next.id}/channels`, { channels: [channel("F", "free")] }, 429);
  });

  it("dates no Channel in the future, and cuts a long name that is taken at a whole word", async () => {
    const { app, ada, at } = await setUp();
    const long = `${"b".repeat(43)}-c`;
    await post(ada, `${at}/channels`, {
      channels: [channel("C8", long, { created: 9_999_999_999 }), channel("C9", long)],
    });
    const names = (await publish(ada, at)).channels.map(({ slug }) => slug);
    expect(names).toEqual(expect.arrayContaining([long, `${"b".repeat(43)}-slack`]));
    const db = new DatabaseSync(await workspaceSqlitePath(app.dataDir), { readOnly: true });
    const { newest } = db.prepare("SELECT max(created_at) AS newest FROM conversations").get() as { newest: string };
    db.close();
    expect(Date.parse(newest)).toBeLessThanOrEqual(Date.now());
  });
});
