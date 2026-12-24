import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type {
  CustomEmojiResponse,
  ApiErrorBody,
  AuthSessionResponse,
  ChannelVisibility,
  MemberDirectoryResponse,
  Message,
  MessageListResponse,
  MentionListResponse,
  SendMessageResponse,
  ThreadResponse,
} from "../../src/shared/api";
import type {
  BotChannelsResponse,
  BotKeyResponse,
  BotListResponse,
  BotMessageResponse,
  BotResponse,
  BotUpdatesResponse,
} from "../../src/shared/bots";
import type {
  ConfirmTwoFactorResponse,
  StartTwoFactorResponse,
  TwoFactorState,
} from "../../src/shared/two-factor";
import {
  completeFirstRunSetup,
  connectRealtime,
  createChannel,
  joinViaInvite,
  postDirectMessage,
  startApp,
  uniqueHandle,
  uniquePassword,
  waitForRealtimeEvent,
  type HttpClient,
  type HttpResponse,
  type RunningApp,
  minimalPngBytes,
} from "../harness";
import { createAuthenticator } from "../harness/authenticator";

interface Person {
  client: HttpClient;
  id: string;
  email: string;
  handle: string;
  password: string;
}

describe("bots", () => {
  let app: RunningApp;
  let admin: Person;
  let alice: Person;
  let bob: Person;

  beforeAll(async () => {
    app = await startApp({
      env: {
        BOT_WRITE_RATE_LIMIT_MAX: "500",
        CHANNEL_CREATE_RATE_LIMIT_MAX: "500",
        INVITE_ACCEPT_RATE_LIMIT_MAX: "100",
        ADMIN_INVITE_RATE_LIMIT_MAX: "100",
      },
    });
    const password = uniquePassword("bots-admin");
    const setup = await completeFirstRunSetup(app, { password });
    const { user } = setup.response.json<AuthSessionResponse>();
    admin = { client: setup.client, id: user.id, email: user.email, handle: user.handle, password };
    alice = await member("alice");
    bob = await member("bob");
  }, 60_000);

  afterAll(async () => {
    await app?.stop();
  });

  async function member(name: string): Promise<Person> {
    const joined = await joinViaInvite(app, admin.client, {
      handle: uniqueHandle(name),
      displayName: name,
    });
    const { id } = joined.response.json<AuthSessionResponse>().user;
    return {
      client: joined.client,
      id,
      email: joined.email,
      handle: joined.handle,
      password: joined.password,
    };
  }

  const refusal = (response: HttpResponse) => [
    response.status,
    response.json<ApiErrorBody>().error?.code,
  ];

  const askForBot = (by: Person, fields: Record<string, unknown> = {}) =>
    by.client.post("/api/bots", {
      json: {
        displayName: "Helper",
        handle: uniqueHandle("helper"),
        password: by.password,
        ...fields,
      },
    });

  async function makeBot(by: Person, fields: Record<string, unknown> = {}) {
    const response = await askForBot(by, fields);
    expect(response.status, response.bodyText).toBe(201);
    return response.json<BotKeyResponse>();
  }

  const addTo = (channelId: string, userId: string, by: Person = alice) =>
    by.client.post(`/api/channels/${channelId}/members`, { json: { userId } });

  async function channelOf(userIds: string[], visibility: ChannelVisibility = "private") {
    const { channel } = await createChannel(alice.client, { visibility });
    for (const userId of userIds) {
      const added = await addTo(channel.id, userId);
      expect(added.status, added.bodyText).toBeLessThan(300);
    }
    return channel.id;
  }

  /** What a script does: the key, and no cookie or Origin. */
  async function asBot(key: string, method: string, path: string, json?: unknown) {
    const response = await fetch(`${app.baseUrl}/api/bot${path}`, {
      method,
      headers: {
        authorization: `Bearer ${key}`,
        ...(json !== undefined && { "content-type": "application/json" }),
      },
      body: json === undefined ? undefined : JSON.stringify(json),
    });
    expect(response.headers.get("set-cookie")).toBeNull();
    const body = (await response.json()) as BotMessageResponse &
      ApiErrorBody &
      BotChannelsResponse &
      BotUpdatesResponse;
    return { status: response.status, code: body.error?.code, body };
  }

  const say = (key: string, channelId: string, text: string, id?: string) =>
    asBot(key, "POST", `/channels/${channelId}/messages`, { text, id });

  const messages = async (by: Person, channelId: string): Promise<Message[]> =>
    (
      await by.client.get(`/api/conversations/${channelId}/messages`)
    ).json<MessageListResponse>().messages;

  const listed = async (path: string, by: Person) =>
    (await by.client.get(path)).json<BotListResponse>().bots;

  it("is made with the password, shows its key once, and takes a Handle nobody has", async () => {
    const carol = await member("carol");
    expect(refusal(await askForBot(carol, { password: "not-the-password-at-all" }))).toEqual([
      403,
      "invalid_current_password",
    ]);
    const taken = await askForBot(carol, { handle: alice.handle });
    expect(refusal(taken)).toEqual([409, "handle_taken"]);
    expect(taken.json<ApiErrorBody>().error.fields).toHaveProperty("handle");
    const invalid = await askForBot(carol, { handle: "Not A Handle", displayName: "", code: "1" });
    expect(invalid.status).toBe(422);
    expect(Object.keys(invalid.json<ApiErrorBody>().error.fields!).sort()).toEqual([
      "code",
      "displayName",
      "handle",
    ]);

    const { bot, key } = await makeBot(carol, { displayName: "Deploys" });
    expect(key).toMatch(/^bot_[\w-]{43}$/);
    expect(bot).toMatchObject({
      displayName: "Deploys",
      createdBy: { id: carol.id },
      needsKey: false,
    });
    const list = await carol.client.get("/api/bots");
    expect(list.json<BotListResponse>().bots).toEqual([bot]);
    expect(list.bodyText).not.toContain(key);
    expect(await listed("/api/bots", bob)).toEqual([]);
    const directory = (await bob.client.get("/api/members")).json<MemberDirectoryResponse>();
    expect(directory.members.map(({ id }) => id)).toContain(bot.id);
    // It is in no Channel until someone adds it.
    expect((await asBot(key, "GET", "/channels")).body.channels).toEqual([]);
  });

  it("is one of at most 10 running bots of its maker", async () => {
    const dan = await member("dan");
    const made = [];
    for (let count = 0; count < 10; count += 1) made.push(await makeBot(dan));
    expect(refusal(await askForBot(dan))).toEqual([422, "bot_limit_reached"]);
    expect((await dan.client.delete(`/api/bots/${made[0]!.bot.id}`)).status).toBe(200);
    await makeBot(dan);
  });

  it("takes a code too when two-factor sign-in is on", async () => {
    const erin = await member("erin");
    const path = "/api/auth/me/two-factor";
    const { secret } = (
      await erin.client.post(path, { json: { password: erin.password } })
    ).json<StartTwoFactorResponse>();
    const authenticator = createAuthenticator(secret);
    const confirmed = await erin.client.post(`${path}/confirm`, {
      json: { code: await authenticator.next() },
    });
    const { recoveryCodes } = confirmed.json<ConfirmTwoFactorResponse>();

    expect(refusal(await askForBot(erin))).toEqual([403, "two_factor_wrong_code"]);
    expect(refusal(await askForBot(erin, { code: "000000" }))).toEqual([
      403,
      "two_factor_wrong_code",
    ]);
    const code = await authenticator.next();
    // A refusal for another reason leaves the code unused.
    expect((await askForBot(erin, { code, handle: alice.handle })).status).toBe(409);
    const { bot } = await makeBot(erin, { code });
    expect(refusal(await askForBot(erin, { code }))).toEqual([403, "two_factor_wrong_code"]);

    const newKey = (json: object) => erin.client.post(`/api/bots/${bot.id}/key`, { json });
    expect((await newKey({ password: erin.password })).status).toBe(403);
    // A second device, which has to hear of the recovery code.
    const other = app.client();
    const signedIn = await other.post("/api/auth/login", {
      json: { email: erin.email, password: erin.password, code: await authenticator.next() },
    });
    expect(signedIn.status, signedIn.bodyText).toBe(200);
    const replaced = await newKey({ password: erin.password, code: recoveryCodes[0] });
    expect(replaced.status, replaced.bodyText).toBe(200);
    const { notices } = (await other.get(path)).json<TwoFactorState>();
    expect(notices.map(({ kind }) => kind)).toContain("recovery_code_used");
  });

  it("posts, replies, and reacts where it was added, until its maker is removed", async () => {
    const { bot, key } = await makeBot(bob);
    const channelId = await channelOf([bob.id, bot.id]);
    expect((await asBot(key, "GET", "/channels")).body.channels).toEqual([
      { id: channelId, name: expect.any(String) },
    ]);

    const posted = await say(key, channelId, "Deploy **done**");
    expect(posted.status).toBe(201);
    expect(posted.body.message).toMatchObject({ channelId, threadId: null });
    const root = posted.body.message.id;
    const reply = await asBot(key, "POST", `/messages/${root}/replies`, { text: "Details" });
    expect([reply.status, reply.body.message.threadId]).toEqual([201, root]);
    // A Reply's ID leads to the same Thread.
    const again = await asBot(key, "POST", `/messages/${reply.body.message.id}/replies`, {
      text: "More",
    });
    expect([again.status, again.body.message.threadId]).toEqual([201, root]);
    expect((await asBot(key, "POST", `/messages/${root}/reactions`, { emoji: "👍" })).status).toBe(200);

    expect(await messages(alice, channelId)).toMatchObject([
      { body: "Deploy **done**", author: { id: bot.id }, reactions: [{ emoji: "👍" }] },
    ]);
    const thread = await alice.client.get(`/api/conversations/${channelId}/threads/${root}`);
    expect(thread.json<ThreadResponse>().replyCount).toBe(2);
    const taken = await asBot(key, "DELETE", `/messages/${root}/reactions/${encodeURIComponent("👍")}`);
    expect(taken.status).toBe(200);
    expect((await messages(alice, channelId))[0]!.reactions).toEqual([]);

    // With a Custom emoji too, but adding and removing those is for people.
    const react = (emoji: string) => asBot(key, "POST", `/messages/${root}/reactions`, { emoji });
    expect((await react(":botmoji:")).body.error.fields).toEqual({ emoji: "No Custom emoji has this name." });
    const added = await bob.client.post("/api/custom-emoji?name=botmoji", {
      body: minimalPngBytes(),
      headers: { "content-type": "image/png" },
    });
    expect(added.status).toBe(201);
    expect((await react(":botmoji:")).status).toBe(200);
    expect((await messages(alice, channelId))[0]!.reactions).toMatchObject([{ emoji: ":botmoji:" }]);
    const { id: emojiId } = added.json<CustomEmojiResponse>().customEmoji;
    for (const [method, path] of [
      ["POST", "/api/custom-emoji?name=mine"],
      ["DELETE", `/api/custom-emoji/${emojiId}`],
      ["POST", "/api/bot/custom-emoji?name=mine"],
      ["DELETE", `/api/bot/custom-emoji/${emojiId}`],
    ] as const) {
      const answer = await fetch(`${app.baseUrl}${path}`, {
        method,
        headers: { authorization: `Bearer ${key}`, origin: new URL(app.baseUrl).origin, "content-type": "image/png" },
        body: method === "POST" ? Buffer.from(minimalPngBytes()) : undefined,
      });
      expect([method, path, answer.status]).toEqual([method, path, path.startsWith("/api/bot") ? 404 : 401]);
    }

    expect((await alice.client.delete(`/api/channels/${channelId}/members/${bob.id}`)).status).toBe(200);
    expect((await say(key, channelId, "Still there?")).status).toBe(404);
    expect((await asBot(key, "POST", `/messages/${root}/replies`, { text: "Hello?" })).code).toBe(
      "message_not_found",
    );
    expect((await asBot(key, "POST", `/messages/${root}/reactions`, { emoji: "👍" })).status).toBe(404);
    expect((await asBot(key, "GET", "/channels")).body.channels).toEqual([]);
  });

  it("is added only where its maker is, also to #general, and removed like a person", async () => {
    const { bot, key } = await makeBot(bob);
    const without = await channelOf([]);
    const refused = await addTo(without, bot.id);
    expect(refusal(refused)).toEqual([409, "bot_maker_not_in_channel"]);
    expect(refused.json<ApiErrorBody>().error.message).toBe("Its maker isn't in this Channel.");

    const session = await alice.client.get("/api/auth/me");
    const general = session.json<AuthSessionResponse>().generalChannel.id;
    expect((await addTo(general, bot.id)).status).toBeLessThan(300);
    expect((await say(key, general, "Hello all")).status).toBe(201);
    expect((await alice.client.delete(`/api/channels/${general}/members/${bot.id}`)).status).toBe(200);
    expect((await say(key, general, "Hello again")).code).toBe("channel_member_required");
    expect((await alice.client.delete(`/api/channels/${general}/members/${bob.id}`)).status).toBe(403);
  });

  it("posts a Message once however often the script sends it", async () => {
    const { bot, key } = await makeBot(alice);
    const channelId = await channelOf([bot.id]);
    const first = await say(key, channelId, "Backup finished", "run-1");
    const second = await say(key, channelId, "Backup finished", "run-1");
    expect([first.status, second.status]).toEqual([201, 200]);
    expect(second.body).toEqual(first.body);
    const other = await say(key, channelId, "Backup failed", "run-1");
    expect([other.status, other.code]).toEqual([409, "client_message_id_conflict"]);
    expect(await messages(alice, channelId)).toHaveLength(1);
    expect((await say(key, channelId, "x".repeat(100_000))).status).toBe(422);
    expect((await say(key, channelId, "  ")).status).toBe(422);
  });

  it("mentions people by Handle, and alerts nobody with @channel or @here", async () => {
    const { bot, key } = await makeBot(alice);
    const fay = await member("fay");
    const channelId = await channelOf([bot.id, fay.id]);
    const mentions = async () =>
      (await fay.client.get("/api/mentions")).json<MentionListResponse>().mentions;

    await say(key, channelId, "@channel @here the build broke");
    expect(await mentions()).toEqual([]);
    await say(key, channelId, `@${fay.handle} please look`);
    expect(await mentions()).toHaveLength(1);
  });

  it("is not alerted by @channel, and can be mentioned by Handle", async () => {
    const { bot } = await makeBot(alice);
    const channelId = await channelOf([bot.id]);
    const send = async (body: string) =>
      (
        await alice.client.post(`/api/conversations/${channelId}/messages`, {
          json: { body, clientMessageId: crypto.randomUUID(), attachmentIds: [] },
        })
      ).json<{ message: Message }>().message;
    expect((await send("@channel hello")).channelMention).toBeNull();
    expect((await send(`@${bot.handle} hello`)).mentions).toMatchObject([{ id: bot.id }]);
  });

  it("needs a new key after its maker's password changes", async () => {
    const gil = await member("gil");
    const { bot, key } = await makeBot(gil);
    const password = uniquePassword("changed");
    const changed = await gil.client.post("/api/auth/me/password", {
      json: { currentPassword: gil.password, newPassword: password },
    });
    expect(changed.status, changed.bodyText).toBe(200);
    expect((await asBot(key, "GET", "/channels")).code).toBe("bot_key_invalid");
    expect(await listed("/api/bots", gil)).toMatchObject([{ id: bot.id, needsKey: true }]);

    const replaced = await gil.client.post(`/api/bots/${bot.id}/key`, { json: { password } });
    expect(replaced.status, replaced.bodyText).toBe(200);
    const next = replaced.json<BotKeyResponse>();
    expect(next.bot.needsKey).toBe(false);
    expect((await asBot(next.key, "GET", "/channels")).status).toBe(200);
  });

  it("is re-keyed and stopped by its maker, and by nobody else", async () => {
    const { bot, key } = await makeBot(bob);
    for (const other of [alice, admin]) {
      const json = { password: other.password };
      expect(refusal(await other.client.post(`/api/bots/${bot.id}/key`, { json }))).toEqual([
        404,
        "bot_not_found",
      ]);
      expect(refusal(await other.client.delete(`/api/bots/${bot.id}`))).toEqual([
        404,
        "bot_not_found",
      ]);
    }
    expect((await bob.client.get("/api/admin/bots")).status).toBe(403);
    expect((await bob.client.delete(`/api/admin/bots/${bot.id}`)).status).toBe(403);
    expect((await asBot(key, "GET", "/channels")).status).toBe(200);
  });

  it("is seen and stopped by an Admin, who learns nothing about its Channels", async () => {
    const { bot, key } = await makeBot(bob);
    const channelId = await channelOf([bob.id, bot.id]);
    await say(key, channelId, "Left behind");

    const list = await admin.client.get("/api/admin/bots");
    expect(list.json<BotListResponse>().bots).toContainEqual(bot);
    expect(list.bodyText).not.toContain(channelId);

    const socket = await connectRealtime(app, alice.client);
    try {
      const stopped = await admin.client.delete(`/api/admin/bots/${bot.id}`);
      expect(stopped.status, stopped.bodyText).toBe(200);
      expect(stopped.json()).toEqual({ botId: bot.id });
      await waitForRealtimeEvent(
        socket,
        "channel-members.updated",
        (event) => event.payload.conversationId === channelId,
      );
    } finally {
      await socket.close();
    }
    expect((await asBot(key, "GET", "/channels")).status).toBe(401);
    expect((await listed("/api/bots", bob)).map(({ id }) => id)).not.toContain(bot.id);
    expect((await admin.client.delete(`/api/admin/bots/${bot.id}`)).status).toBe(404);
    expect(refusal(await addTo(channelId, bot.id))).toEqual([409, "member_not_active"]);
    expect(await messages(alice, channelId)).toMatchObject([
      { body: "Left behind", author: { id: bot.id } },
    ]);
  });

  it("leaves a private Channel, as others hear, when its maker is removed", async () => {
    const { bot } = await makeBot(bob);
    const channelId = await channelOf([bob.id, bot.id]);
    const members = async () =>
      (await alice.client.get(`/api/channels/${channelId}/members`)).bodyText;
    expect(await members()).toContain(bot.id);
    const socket = await connectRealtime(app, alice.client);
    try {
      await alice.client.delete(`/api/channels/${channelId}/members/${bob.id}`);
      await waitForRealtimeEvent(
        socket,
        "channel-members.updated",
        (event) => event.payload.conversationId === channelId,
      );
    } finally {
      await socket.close();
    }
    expect(await members()).not.toContain(bot.id);
  });

  it("is refused wherever only a person will do", async () => {
    const { bot } = await makeBot(alice);
    const channelId = await channelOf([bot.id]);
    const admins = await admin.client.get("/api/admin/members");
    expect(admins.status).toBe(200);
    expect(admins.bodyText).not.toContain(bot.id);
    expect(
      (await admin.client.patch(`/api/admin/members/${bot.id}`, { json: { role: "admin" } })).status,
    ).toBe(404);
    expect((await admin.client.post(`/api/admin/members/${bot.id}/password-resets`)).status).toBe(404);
    expect(
      refusal(await postDirectMessage(alice.client, bot.id, { body: "Hi" })),
    ).toEqual([404, "member_not_found"]);
    const group = await alice.client.post("/api/group-dms/messages", {
      json: { recipientUserIds: [bot.id, bob.id], body: "Hi", clientMessageId: crypto.randomUUID() },
    });
    expect(refusal(group)).toEqual([404, "member_not_found"]);
    const login = await app.client().post("/api/auth/login", {
      json: { email: `${bot.id.toLowerCase()}@bot.invalid`, password: "!".repeat(12) },
    });
    expect(login.status).toBe(401);

    const project = (
      await alice.client.post(`/api/channels/${channelId}/projects`, { json: { name: "Plan" } })
    ).json<{ project: { id: string } }>().project;
    const tasks = `/api/projects/${project.id}/tasks`;
    expect(
      (await alice.client.post(tasks, { json: { title: "Task", assigneeId: bot.id } })).status,
    ).toBe(422);
    const { task } = (await alice.client.post(tasks, { json: { title: "Task" } })).json<{
      task: { id: string };
    }>();
    expect(
      (await alice.client.patch(`/api/tasks/${task.id}`, { json: { assigneeId: bot.id } })).status,
    ).toBe(422);
  });

  it("takes its key only on its own routes, which take no session", async () => {
    const { key } = await makeBot(alice);
    for (const path of ["/api/conversations", "/api/members", "/api/bots"]) {
      const response = await fetch(app.baseUrl + path, {
        headers: { authorization: `Bearer ${key}` },
      });
      expect(response.status, path).toBe(401);
    }
    expect(refusal(await alice.client.get("/api/bot/channels"))).toEqual([401, "bot_key_invalid"]);
    for (const wrong of [`bot_${"A".repeat(43)}`, "bot_short", key.slice(4)]) {
      expect((await asBot(wrong, "GET", "/channels")).code).toBe("bot_key_invalid");
      expect((await say(wrong, "cnv_unknown", "Hi")).code).toBe("bot_key_invalid");
    }
  });

  it("writes Messages that any member of the Channel can delete, and nobody else can edit", async () => {
    const { bot, key } = await makeBot(alice);
    const channelId = await channelOf([bot.id, bob.id]);
    const { id } = (await say(key, channelId, "Noise")).body.message;
    expect((await admin.client.delete(`/api/messages/${id}`)).status).toBe(404);
    expect((await alice.client.patch(`/api/messages/${id}`, { json: { body: "Mine" } })).status).toBe(403);
    expect((await bob.client.delete(`/api/messages/${id}`)).status).toBe(200);
  });

  it("changes nothing in an archived Channel, which it no longer lists", async () => {
    const { bot, key } = await makeBot(alice);
    const channelId = await channelOf([bot.id]);
    const { id } = (await say(key, channelId, "Before")).body.message;
    await alice.client.post(`/api/channels/${channelId}/archive`);
    expect((await asBot(key, "GET", "/channels")).body.channels).toEqual([]);
    for (const answer of [
      await say(key, channelId, "After"),
      await asBot(key, "POST", `/messages/${id}/replies`, { text: "After" }),
      await asBot(key, "POST", `/messages/${id}/reactions`, { emoji: "👍" }),
    ]) {
      expect([answer.status, answer.code]).toEqual([409, "channel_archived"]);
    }
  });

  it("posts at most 60 Messages a minute, Replies included", async () => {
    const { bot, key } = await makeBot(alice);
    const channelId = await channelOf([bot.id]);
    const { id } = (await say(key, channelId, "1")).body.message;
    for (let count = 2; count <= 60; count += 1) {
      const answer = await asBot(key, "POST", `/messages/${id}/replies`, { text: String(count) });
      expect(answer.status).toBe(201);
    }
    expect((await say(key, channelId, "61")).status).toBe(429);
  });

  const getUpdates = (key: string, after?: string | null, wait?: number) =>
    asBot(key, "POST", "/updates", { after, wait });

  const texts = ({ body }: { body: BotUpdatesResponse }) => body.messages.map(({ text }) => text);

  const post = async (by: Person, channelId: string, body: string): Promise<Message> => {
    const sent = await by.client.post(`/api/conversations/${channelId}/messages`, {
      json: { body, clientMessageId: uniqueHandle("c") },
    });
    expect(sent.status, sent.bodyText).toBe(201);
    return sent.json<SendMessageResponse>().message;
  };

  const reply = async (by: Person, root: Message, body: string): Promise<void> => {
    const sent = await by.client.post(
      `/api/conversations/${root.conversationId}/threads/${root.id}/replies`,
      { json: { body, clientMessageId: uniqueHandle("c") } },
    );
    expect(sent.status, sent.bodyText).toBe(201);
  };

  const chooseReads = (by: Person, botId: string, reads: unknown) =>
    by.client.patch(`/api/bots/${botId}`, { json: { reads } });

  it("reads what mentions it and the Threads it takes part in, and nothing else", async () => {
    const { bot, key } = await makeBot(alice);
    const before = await channelOf([bob.id]);
    await post(alice, before, `@${bot.handle} from before it was here`);
    await addTo(before, bot.id);
    const elsewhere = await channelOf([bob.id]);
    await post(alice, elsewhere, `@${bot.handle} where it isn't`);
    const dm = await postDirectMessage(alice.client, bob.id, {
      body: `@${bot.handle} in a DM`,
    });
    expect(dm.status).toBe(201);

    const small = await post(bob, before, "Lunch?");
    await reply(alice, small, "Yes");
    await post(bob, before, "@channel meeting");
    const asked = await post(bob, before, `@${bot.handle} what broke?`);
    await reply(bob, asked, "It was fine yesterday");
    const late = await post(bob, before, "The build is red");
    await reply(alice, late, "Since when?");
    await reply(alice, late, `@${bot.handle} do you know?`);

    const first = await getUpdates(key);
    expect(first.body.messages).toEqual([
      {
        id: asked.id,
        channelId: before,
        threadId: null,
        author: { id: bob.id, handle: bob.handle, displayName: "bob", kind: "person" },
        text: `@${bot.handle} what broke?`,
        createdAt: asked.createdAt,
        mentionsBot: true,
        fromSlack: false,
      },
      expect.objectContaining({ threadId: asked.id, mentionsBot: false }),
      expect.objectContaining({ id: late.id }),
      expect.objectContaining({ text: "Since when?" }),
      expect.objectContaining({ threadId: late.id, mentionsBot: true }),
    ]);

    const thread = async (messageId: string) =>
      asBot(key, "GET", `/messages/${messageId}/thread`);
    expect(texts(await thread(late.id))).toEqual([
      "The build is red",
      "Since when?",
      `@${bot.handle} do you know?`,
    ]);
    expect((await thread(small.id)).code).toBe("message_not_found");
    expect((await thread(dm.json<SendMessageResponse>().message.id)).code).toBe("message_not_found");

    // Its own Messages don't come back to it, and a Thread it wrote in is its Thread.
    const mine = await say(key, before, "I am looking");
    const [own] = (await messages(bob, before)).filter(({ id }) => id === mine.body.message.id);
    await reply(bob, own!, "Thanks");
    expect(texts(await getUpdates(key, first.body.cursor))).toEqual(["Thanks"]);
  });

  it("reads everything in its Channels once its maker says so, and the member list tells", async () => {
    const { bot, key } = await makeBot(alice);
    expect(bot.reads).toBe("mentions");
    const channelId = await channelOf([bob.id, bot.id]);
    const elsewhere = await channelOf([bob.id]);
    const old = await post(bob, channelId, "Before the change");
    const { cursor } = (await getUpdates(key)).body;
    expect((await getUpdates(key, cursor)).body).toEqual({ messages: [], cursor: null });

    expect((await chooseReads(bob, bot.id, "all")).status).toBe(404);
    expect((await chooseReads(alice, bot.id, "some")).status).toBe(422);
    const socket = await connectRealtime(app, bob.client);
    const heard = waitForRealtimeEvent(socket, "channel-members.updated");
    const chosen = await chooseReads(alice, bot.id, "all");
    expect(chosen.json<BotResponse>().bot).toEqual({ ...bot, reads: "all" });
    await heard;
    await socket.close();
    const { members } = (
      await bob.client.get(`/api/channels/${channelId}/members`)
    ).json<MemberDirectoryResponse>();
    expect(members.filter(({ botReads }) => botReads !== undefined)).toMatchObject([
      { id: bot.id, botReads: "all" },
    ]);

    await post(bob, channelId, "After the change");
    await post(bob, elsewhere, "Where it isn't");
    const next = await getUpdates(key);
    // What it had moved past stays behind it.
    expect(texts(next)).toEqual(["After the change"]);
    expect((await asBot(key, "GET", `/messages/${old.id}/thread`)).status).toBe(200);

    expect((await chooseReads(alice, bot.id, "mentions")).status).toBe(200);
    expect(texts(await getUpdates(key))).toEqual([]);
    expect((await asBot(key, "GET", `/messages/${old.id}/thread`)).status).toBe(404);
  });

  it("receives a Message as it is posted while it waits", async () => {
    const { bot, key } = await makeBot(bob);
    const channelId = await channelOf([bob.id, bot.id]);
    const waiting = getUpdates(key, null, 10);
    const another = getUpdates(key, null, 10);
    // The request that arrived last takes over, and the other ends at once.
    expect(texts(await Promise.race([waiting, another]))).toEqual([]);
    const started = Date.now();
    await post(bob, channelId, "Not for the bot");
    await post(bob, channelId, `@${bot.handle} hello`);
    const answers = await Promise.all([waiting, another]);
    expect(answers.flatMap(texts)).toEqual([`@${bot.handle} hello`]);
    expect(Date.now() - started).toBeLessThan(5_000);

    const { cursor } = answers.find(({ body }) => body.messages.length > 0)!.body;
    const refused = getUpdates(key, cursor, 10);
    // Removed while it waits, so what follows isn't for it.
    await new Promise((resolve) => setTimeout(resolve, 200));
    await alice.client.delete(`/api/channels/${channelId}/members/${bot.id}`);
    await post(bob, channelId, `@${bot.handle} are you still here?`);
    await addTo(channelId, bot.id);
    // The key it asked with has ended by the time there is something to read.
    const newKey = await bob.client.post(`/api/bots/${bot.id}/key`, {
      json: { password: bob.password },
    });
    expect(newKey.status).toBe(200);
    await post(bob, channelId, `@${bot.handle} and now?`);
    expect((await refused).status).toBe(401);
    // Nor does it ever get what was posted while it was out.
    expect(texts(await getUpdates(newKey.json<BotKeyResponse>().key))).toEqual([
      `@${bot.handle} and now?`,
    ]);
  });

  it("skips nothing when its maker lets it read more while it waits", async () => {
    const { bot, key } = await makeBot(bob);
    const channelId = await channelOf([bob.id, bot.id]);
    await post(bob, channelId, "Not for it yet");
    const waiting = getUpdates(key, null, 2);
    await new Promise((resolve) => setTimeout(resolve, 200));
    await chooseReads(bob, bot.id, "all");
    expect(texts(await waiting)).toEqual(["Not for it yet"]);
  });

  it("gets what it didn't confirm again, in batches, and never moves back", async () => {
    const { bot, key } = await makeBot(bob);
    const channelId = await channelOf([bob.id, bot.id]);
    await chooseReads(bob, bot.id, "all");
    for (let count = 1; count <= 51; count += 1) await post(bob, channelId, `Message ${count}`);
    const first = await getUpdates(key);
    expect(first.body.messages).toHaveLength(50);
    expect(await getUpdates(key)).toEqual(first);
    const second = await getUpdates(key, first.body.cursor);
    expect(texts(second)).toEqual(["Message 51"]);
    expect(texts(await getUpdates(key, second.body.cursor))).toEqual([]);
    expect(texts(await getUpdates(key, first.body.cursor))).toEqual([]);

    // A made-up cursor can't move it past what is still to come.
    const future = Buffer.from(JSON.stringify({ [channelId]: 1_000_000 })).toString("base64url");
    expect(texts(await getUpdates(key, future))).toEqual([]);
    const removed = await post(bob, channelId, "Never mind");
    await post(bob, channelId, "Still coming");
    await bob.client.delete(`/api/messages/${removed.id}`);
    expect(texts(await getUpdates(key))).toEqual(["Still coming"]);

    for (const cursor of ["nonsense!", "bm8", Buffer.from('{"a":-1}').toString("base64url")]) {
      expect((await getUpdates(key, cursor)).status).toBe(422);
    }
    for (const wait of [-1, 11, "5"]) {
      expect((await asBot(key, "POST", "/updates", { wait })).status).toBe(422);
    }
  });

  it("misses nothing while it was off or the server restarted, and answers once", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "confab-bot-restart-"));
    let server = await startApp({ dataDir });
    try {
      const password = uniquePassword("bot-restart");
      const setup = await completeFirstRunSetup(server, { password });
      const general = setup.response.json<AuthSessionResponse>().generalChannel.id;
      const made = await setup.client.post("/api/bots", {
        json: { displayName: "Answers", handle: "answers", password },
      });
      const { bot, key } = made.json<BotKeyResponse>();
      await setup.client.post(`/api/channels/${general}/members`, { json: { userId: bot.id } });
      const people = `/api/conversations/${general}/messages`;
      const ask = (body: string) =>
        setup.client.post(people, { json: { body, clientMessageId: body.replaceAll(/\W/g, "-") } });
      const call = async <T>(route: string, json: object): Promise<T> => {
        const response = await fetch(`${server.baseUrl}/api/bot${route}`, {
          method: "POST",
          headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
          body: JSON.stringify(json),
        });
        expect(response.status).toBeLessThan(300);
        return (await response.json()) as T;
      };
      /** One round of a bot: it answers each Message under an ID made from that Message's. */
      const round = async (after: string | null) => {
        const updates = await call<BotUpdatesResponse>("/updates", { after });
        for (const { id, text } of updates.messages) {
          await call(`/messages/${id}/replies`, { text: `Re: ${text}`, id: `answer-${id}` });
        }
        return updates;
      };

      await ask("@answers one");
      // It answered, and stopped before it could confirm.
      expect((await round(null)).messages).toHaveLength(1);
      const { port } = server;
      await server.stop();
      server = await startApp({ dataDir, port });
      await ask("@answers two");
      const { cursor, messages: again } = await round(null);
      expect(again.map(({ text }) => text)).toEqual(["@answers one", "@answers two"]);
      expect((await round(cursor)).messages).toEqual([]);

      const { messages: all } = (await setup.client.get(people)).json<MessageListResponse>();
      expect(all.map(({ thread }) => thread?.replyCount)).toEqual([1, 1]);
    } finally {
      await server.stop();
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 60_000);
});
