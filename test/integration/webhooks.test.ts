import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type {
  ApiErrorBody,
  AuthSessionResponse,
  ChannelVisibility,
  ConversationListResponse,
  Message,
  MessageListResponse,
} from "../../src/shared/api";
import type { WebhookAddressResponse, WebhookListResponse } from "../../src/shared/webhooks";
import {
  completeFirstRunSetup,
  createChannel,
  joinViaInvite,
  pollUntil,
  postDirectMessage,
  retryEarlyClose,
  startApp,
  uniquePassword,
  type HttpClient,
  type HttpResponse,
  type RunningApp,
} from "../harness";
import { startFakePushService, type FakePushService } from "../harness/push-service";

interface Person {
  client: HttpClient;
  id: string;
}

describe("incoming webhooks", () => {
  let push: FakePushService;
  let app: RunningApp;
  let admin: Person;
  let alice: Person;
  let bob: Person;

  beforeAll(async () => {
    push = await startFakePushService();
    app = await startApp({
      ...push.app,
      env: {
        ...push.app.env,
        WEBHOOK_WRITE_RATE_LIMIT_MAX: "500",
        WEBHOOK_UNKNOWN_RATE_LIMIT_MAX: "500",
        CHANNEL_CREATE_RATE_LIMIT_MAX: "500",
      },
    });
    const setup = await completeFirstRunSetup(app);
    admin = { client: setup.client, id: setup.response.json<AuthSessionResponse>().user.id };
    alice = await member("alice");
    bob = await member("bob");
  }, 60_000);

  afterAll(async () => {
    await app?.stop();
    await push?.stop();
  });

  async function member(name: string): Promise<Person> {
    const { client, response } = await joinViaInvite(app, admin.client, {
      email: `${name}-hooks@example.test`,
      handle: `${name}-hooks`,
      displayName: name,
      password: uniquePassword(name),
    });
    return { client, id: response.json<AuthSessionResponse>().user.id };
  }

  async function channelOf(people: Person[], visibility: ChannelVisibility = "private") {
    const { channel } = await createChannel(alice.client, { visibility });
    for (const { id } of people) {
      const added = await alice.client.post(`/api/channels/${channel.id}/members`, {
        json: { userId: id },
      });
      expect(added.status, added.bodyText).toBeLessThan(300);
    }
    return channel.id;
  }

  async function addWebhook(by: Person, channelId: string, name = "Backups") {
    const response = await by.client.post(`/api/channels/${channelId}/webhooks`, {
      json: { name },
    });
    expect(response.status, response.bodyText).toBe(201);
    return response.json<WebhookAddressResponse>();
  }

  /** What a tool does: no cookie, no Origin, no content type. */
  function post(
    address: string,
    body: string | URLSearchParams = JSON.stringify({ text: "Backup finished" }),
    headers: Record<string, string> = {},
  ) {
    return fetch(app.baseUrl + new URL(address).pathname, { method: "POST", body, headers });
  }

  const newAddress = async (by: Person, id: string) =>
    (await by.client.post(`/api/webhooks/${id}/address`)).json<WebhookAddressResponse>();

  const listed = async (by: Person, channelId: string) =>
    (await by.client.get(`/api/channels/${channelId}/webhooks`)).json<WebhookListResponse>()
      .webhooks;

  const messages = async (by: Person, channelId: string): Promise<Message[]> =>
    (
      await by.client.get(`/api/conversations/${channelId}/messages`)
    ).json<MessageListResponse>().messages;

  const refusal = (response: HttpResponse) => [
    response.status,
    response.json<ApiErrorBody>().error?.code,
  ];

  it("posts what a tool sends, as the webhook, and answers a plain ok", async () => {
    const channelId = await channelOf([bob]);
    const { webhook, address } = await addWebhook(alice, channelId, "  Nightly   backups ");
    expect(webhook).toMatchObject({
      conversationId: channelId,
      name: "Nightly backups",
      createdBy: { id: alice.id },
      stopped: false,
    });
    expect(address).toMatch(/^http.+\/api\/hooks\/hook_[\w-]{43}$/);

    const response = await post(address);
    expect([response.status, await response.text()]).toEqual([200, "ok"]);
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("set-cookie")).toBeNull();

    expect(await messages(bob, channelId)).toMatchObject([
      { body: "Backup finished", author: { id: webhook.id, displayName: "Nightly backups" } },
    ]);
    // Unread for everyone, also for the Member who added the webhook.
    for (const { client } of [alice, bob]) {
      const { conversations } = (
        await client.get("/api/conversations")
      ).json<ConversationListResponse>();
      expect(conversations.find(({ id }) => id === channelId)?.unreadCount).toBe(1);
    }
  });

  it("alerts the Channel's members, also the one who added it", async () => {
    const channelId = await channelOf([]);
    const { address } = await addWebhook(alice, channelId);
    const device = push.createDevice();
    await alice.client.get("/api/push");
    expect(
      (await alice.client.put("/api/push/subscription", { json: device.subscription })).status,
    ).toBe(200);
    const level = await alice.client.put(`/api/conversations/${channelId}/notifications`, {
      json: { level: "all" },
    });
    expect(level.status, level.bodyText).toBe(200);
    await post(address);
    await pollUntil(() => device.received.length > 0, { timeoutMs: 10_000 });
    expect(JSON.stringify(device.received)).toContain("Backup finished");
  });

  it("mentions nobody", async () => {
    const channelId = await channelOf([bob]);
    const { address } = await addWebhook(alice, channelId);
    await post(address, JSON.stringify({ text: "@bob-hooks @channel @here look" }));
    const { conversations } = (
      await bob.client.get("/api/conversations")
    ).json<ConversationListResponse>();
    expect(conversations.find(({ id }) => id === channelId)?.unreadMentionCount).toBe(0);
    expect((await messages(bob, channelId))[0]?.mentions ?? []).toEqual([]);
  });

  it("cuts long text, and refuses a request without text or over 1 MB", async () => {
    const channelId = await channelOf([]);
    const { address } = await addWebhook(alice, channelId);
    expect((await post(address, JSON.stringify({ text: "é".repeat(10_001) }))).status).toBe(200);
    const [message] = await messages(alice, channelId);
    expect(message!.body).toBe(`${"é".repeat(9_999)}…`);

    for (const [body, status] of [
      ["{}", 422],
      ['{"text":"  "}', 422],
      ['{"text":5}', 422],
      ["not json", 400],
      ["", 400],
      [JSON.stringify({ text: "x".repeat(1024 * 1024) }), 413],
    ] as const) {
      expect((await retryEarlyClose(() => post(address, body))).status, body.slice(0, 20)).toBe(status);
    }
    expect(await messages(alice, channelId)).toHaveLength(1);
  });

  it("understands GitHub, and posts a delivery only once", async () => {
    const channelId = await channelOf([]);
    const { address } = await addWebhook(alice, channelId, "GitHub");
    const send = async (event: string, delivery: string, payload: unknown) => {
      // GitHub's default content type is a form.
      const response = await post(
        address,
        new URLSearchParams({ payload: JSON.stringify(payload) }),
        { "x-github-event": event, "x-github-delivery": delivery },
      );
      expect([response.status, await response.text()], event).toEqual([200, "ok"]);
    };
    const opened = {
      action: "opened",
      issue: { number: 7, title: "It broke", html_url: "https://github.com/acme/app/issues/7" },
      sender: { login: "octocat" },
    };
    await send("ping", "d-0", { zen: "Keep it logically awesome." });
    await send("issues", "d-1", { ...opened, action: "labeled" });
    expect(await messages(alice, channelId)).toEqual([]);
    await send("issues", "d-2", opened);
    await send("issues", "d-2", opened);
    const [message, ...others] = await messages(alice, channelId);
    expect(others).toEqual([]);
    expect(message!.body).toBe(
      "**octocat** opened issue [#7 It broke](https://github.com/acme/app/issues/7)",
    );
    // Not even after somebody deleted it.
    await alice.client.delete(`/api/messages/${message!.id}`);
    await send("issues", "d-2", opened);
    expect((await messages(alice, channelId)).filter(({ deletedAt }) => deletedAt === null)).toEqual(
      [],
    );
    await send("issues", "d-3", opened);
    expect(await messages(alice, channelId)).toHaveLength(2);
  });

  it("understands what is meant for Slack", async () => {
    const channelId = await channelOf([]);
    const { address } = await addWebhook(alice, channelId);
    const payload = JSON.stringify({ attachments: [{ title: "Disk full", text: "*db1*" }] });
    expect((await post(address, payload)).status).toBe(200);
    expect((await post(address, new URLSearchParams({ payload }))).status).toBe(200);
    expect((await messages(alice, channelId)).map(({ body }) => body)).toEqual(
      Array(2).fill("**Disk full**\n**db1**"),
    );
    expect((await post(address, '{"attachments":[{"image_url":"https://x.example/a.png"}]}')).status).toBe(422);
  });

  it("shows its address once, and keeps only a hash of it", async () => {
    const channelId = await channelOf([bob]);
    const { webhook, address } = await addWebhook(alice, channelId);
    const secret = address.split("/").at(-1)!;
    const list = await bob.client.get(`/api/channels/${channelId}/webhooks`);
    expect(list.json<WebhookListResponse>().webhooks).toEqual([webhook]);
    expect(list.bodyText).not.toContain("hook_");
    await post(address);
    await post(`${address}x`);
    await post(`http://x/api/hooks/${secret}/slack`);
    await post(`http://x/api/hook/${secret}`);
    await app.waitForLog(/"path":"\/api\/hook\/hook_\*\*\*"/);
    expect(app.logs.combined.text).toContain('"path":"/api/hooks/***"');
    expect(app.logs.combined.text).not.toContain(secret);
  });

  it("gets a new address from any member, which ends the old one", async () => {
    const channelId = await channelOf([bob]);
    const { webhook, address } = await addWebhook(alice, channelId);
    const next = await newAddress(bob, webhook.id);
    expect(next.webhook).toMatchObject({ id: webhook.id, createdBy: { id: bob.id } });
    expect(next.address).not.toBe(address);
    expect((await post(address)).status).toBe(404);
    expect((await post(next.address)).status).toBe(200);
  });

  it("stops when its maker leaves, until someone else makes a new address", async () => {
    const channelId = await channelOf([bob]);
    const { webhook, address } = await addWebhook(bob, channelId);
    const unknown = await post("http://x/api/hooks/hook_nothing");
    expect((await bob.client.post(`/api/channels/${channelId}/leave`)).status).toBe(200);

    const stopped = await post(address);
    expect([stopped.status, await stopped.text()]).toEqual([404, await unknown.text()]);
    expect(await listed(alice, channelId)).toMatchObject([{ id: webhook.id, stopped: true }]);
    expect(await messages(alice, channelId)).toEqual([]);

    const next = await newAddress(alice, webhook.id);
    expect(next.webhook.stopped).toBe(false);
    expect((await post(next.address)).status).toBe(200);
    expect((await post(address)).status).toBe(404);
  });

  it("stops when its maker is deactivated", async () => {
    const eve = await member("eve");
    const channelId = await channelOf([], "public");
    expect((await eve.client.post(`/api/channels/${channelId}/join`)).status).toBe(200);
    const { address } = await addWebhook(eve, channelId);
    expect((await post(address)).status).toBe(200);
    const gone = await admin.client.patch(`/api/admin/members/${eve.id}`, {
      json: { status: "deactivated" },
    });
    expect(gone.status, gone.bodyText).toBe(200);
    expect((await post(address)).status).toBe(404);
    expect(await listed(alice, channelId)).toMatchObject([{ stopped: true }]);
  });

  it("refuses posts while its Channel is archived", async () => {
    const channelId = await channelOf([]);
    const { address } = await addWebhook(alice, channelId);
    await alice.client.post(`/api/channels/${channelId}/archive`);
    const refused = await post(address);
    expect([refused.status, ((await refused.json()) as ApiErrorBody).error.code]).toEqual([
      409,
      "channel_archived",
    ]);
    await alice.client.post(`/api/channels/${channelId}/restore`);
    expect((await post(address)).status).toBe(200);
  });

  it("ends when a member deletes it, and leaves its Messages with their name", async () => {
    const channelId = await channelOf([bob]);
    const { webhook, address } = await addWebhook(alice, channelId);
    await post(address);
    expect((await bob.client.delete(`/api/webhooks/${webhook.id}`)).status).toBe(200);
    expect((await post(address)).status).toBe(404);
    expect(await listed(alice, channelId)).toEqual([]);
    expect(refusal(await bob.client.delete(`/api/webhooks/${webhook.id}`))).toEqual([
      404,
      "webhook_not_found",
    ]);
    expect(await messages(alice, channelId)).toMatchObject([
      { author: { displayName: "Backups" } },
    ]);
  });

  it("lets any member of the Channel delete its Messages, but not edit them", async () => {
    const channelId = await channelOf([bob]);
    const { address } = await addWebhook(alice, channelId);
    await post(address);
    const [{ id } = { id: "" }] = await messages(bob, channelId);
    expect((await admin.client.delete(`/api/messages/${id}`)).status).toBe(404);
    const edit = await bob.client.patch(`/api/messages/${id}`, { json: { body: "Changed" } });
    expect(edit.status).toBe(403);
    expect((await bob.client.delete(`/api/messages/${id}`)).status).toBe(200);

    // Only a webhook's: Bob still can't delete what Alice wrote.
    const own = await alice.client.post(`/api/conversations/${channelId}/messages`, {
      json: { body: "Mine", clientMessageId: crypto.randomUUID(), attachmentIds: [] },
    });
    const { message } = own.json<{ message: Message }>();
    expect((await bob.client.delete(`/api/messages/${message.id}`)).status).toBe(403);
  });

  it("takes replies, reactions, and pins like any other Message", async () => {
    const channelId = await channelOf([bob]);
    const { webhook, address } = await addWebhook(alice, channelId);
    await post(address);
    const [{ id } = { id: "" }] = await messages(bob, channelId);
    const answers = await Promise.all([
      bob.client.post(`/api/conversations/${channelId}/threads/${id}/replies`, {
        json: { body: "On it", clientMessageId: crypto.randomUUID(), attachmentIds: [] },
      }),
      bob.client.post(`/api/messages/${id}/reactions`, { json: { emoji: "👍" } }),
      bob.client.post(`/api/conversations/${channelId}/pins`, { json: { messageId: id } }),
    ]);
    expect(answers.map(({ status }) => status < 300)).toEqual([true, true, true]);
    const thread = await alice.client.get(`/api/conversations/${channelId}/threads/${id}`);
    expect(thread.bodyText).toContain(webhook.id);
    expect(thread.bodyText).toContain("On it");
  });

  it("tells nobody outside a private Channel that it has webhooks", async () => {
    const channelId = await channelOf([]);
    const { webhook } = await addWebhook(alice, channelId);
    for (const { client } of [admin, bob]) {
      const answers = (id: string, hook: string) =>
        Promise.all([
          client.get(`/api/channels/${id}/webhooks`),
          client.post(`/api/channels/${id}/webhooks`, { json: { name: "Mine" } }),
          client.post(`/api/webhooks/${hook}/address`),
          client.delete(`/api/webhooks/${hook}`),
        ]).then((all) => all.map(({ status, bodyText }) => [status, bodyText]));
      const real = await answers(channelId, webhook.id);
      expect(real).toEqual(await answers("cnv_unknown", "whk_unknown"));
      expect(real.map(([status]) => status)).toEqual([404, 404, 404, 404]);
    }
    const open = await channelOf([], "public");
    expect(
      refusal(await bob.client.post(`/api/channels/${open}/webhooks`, { json: { name: "Mine" } })),
    ).toEqual([403, "channel_member_required"]);
    expect((await app.client().get(`/api/channels/${open}/webhooks`)).status).toBe(401);
  });

  it("gives its address no other access, and a session no access to the address", async () => {
    const channelId = await channelOf([]);
    const { address } = await addWebhook(alice, channelId);
    const path = new URL(address).pathname;
    const secret = path.split("/").at(-1)!;
    expect((await fetch(app.baseUrl + path)).status).toBe(405);
    for (const headers of [
      { authorization: `Bearer ${secret}` },
      { cookie: `confab_session=${secret}` },
    ]) {
      const read = await fetch(`${app.baseUrl}/api/conversations/${channelId}/messages`, {
        headers,
      });
      expect(read.status).toBe(401);
    }
    const asAlice = await alice.client.post("/api/hooks/hook_nothing", { json: { text: "Hi" } });
    expect(asAlice.status).toBe(404);
  });

  it("is never listed or treated as a person", async () => {
    const channelId = await channelOf([bob]);
    const { webhook } = await addWebhook(alice, channelId, "Impostor");
    const lists = await Promise.all(
      [
        `/api/channels/${channelId}/members`,
        "/api/members",
        "/api/admin/members",
      ].map((path) => admin.client.get(path)),
    );
    lists.push(await alice.client.get(`/api/channels/${channelId}/members`));
    for (const { bodyText } of lists) {
      expect(bodyText).not.toContain(webhook.id);
    }
    expect(lists.at(-1)!.status).toBe(200);

    const dm = await postDirectMessage(alice.client, webhook.id, { body: "Hi" });
    expect(dm.status, dm.bodyText).toBeGreaterThanOrEqual(400);
    const add = await alice.client.post(`/api/channels/${channelId}/members`, {
      json: { userId: webhook.id },
    });
    expect(add.status).toBeGreaterThanOrEqual(400);

    const email = `${webhook.id.toLowerCase()}@webhook.invalid`;
    for (const password of ["!", "correct-horse-battery"]) {
      const signIn = (as: string) =>
        app.client().post("/api/auth/login", { json: { email: as, password } });
      const [webhookAnswer, nobodyAnswer] = [await signIn(email), await signIn("no@webhook.invalid")];
      expect([webhookAnswer.status, webhookAnswer.bodyText]).toEqual([
        nobodyAnswer.status,
        nobodyAnswer.bodyText,
      ]);
      expect(webhookAnswer.status).not.toBe(200);
    }
    const reset = await admin.client.post(`/api/admin/members/${webhook.id}/password-resets`);
    expect(reset.status).toBeGreaterThanOrEqual(400);
  });

  it("allows 10 in a Channel, and checks the name", async () => {
    const channelId = await channelOf([]);
    const create = (json: unknown) =>
      alice.client.post(`/api/channels/${channelId}/webhooks`, { json });
    for (const json of [{}, { name: " " }, { name: "x".repeat(81) }, { name: "a\u0007" }, { name: "A", text: "b" }]) {
      expect((await create(json)).status, JSON.stringify(json)).toBe(422);
    }
    for (let index = 0; index < 10; index += 1) {
      await addWebhook(alice, channelId, `Hook ${index}`);
    }
    expect(refusal(await create({ name: "One more" }))).toEqual([422, "webhook_limit_reached"]);
    const [first] = await listed(alice, channelId);
    await alice.client.delete(`/api/webhooks/${first!.id}`);
    await addWebhook(alice, channelId, "One more");
  });

  it("limits each webhook on its own", async () => {
    const channelId = await channelOf([]);
    const { address } = await addWebhook(alice, channelId);
    const other = await addWebhook(alice, channelId);
    const statuses = await Promise.all(
      Array.from({ length: 61 }, async () => {
        const response = await post(address);
        await response.arrayBuffer();
        return response.status;
      }),
    );
    expect(statuses.filter((status) => status === 200)).toHaveLength(60);
    expect(statuses.filter((status) => status === 429)).toHaveLength(1);
    expect((await post(other.address)).status).toBe(200);
    await alice.client.post(`/api/channels/${channelId}/archive`);
    expect((await post(address)).status).toBe(429);
    expect((await post(other.address)).status).toBe(409);
  });
});
