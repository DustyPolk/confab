/**
 * An archived Channel is read-only, for every kind of change there is. The first test
 * goes through the list of every write route, so a new one has to be sorted into what an
 * archived Channel refuses or what it still allows.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type {
  ApiErrorBody,
  ArchiveChannelResponse,
  AuthSessionResponse,
  ChannelDirectoryResponse,
  ChannelVisibility,
  ConversationListResponse,
  RenameChannelResponse,
  SearchResponse,
  SendMessageResponse,
} from "../../src/shared/api";
import {
  completeFirstRunSetup,
  createChannel,
  joinViaInvite,
  startApp,
  type HttpClient,
  type HttpResponse,
  type RunningApp,
} from "../harness";
import { WRITE_ROUTES } from "../harness/write-routes";

/** What people can still do in an archived Channel. Everything else must be refused. */
const STILL_ALLOWED = [
  // Who is in it, and each Member's own state.
  "POST /api/channels/:channelId/join",
  "POST /api/channels/:channelId/leave",
  "POST /api/channels/:channelId/members",
  "DELETE /api/channels/:channelId/members/:userId",
  "PUT /api/conversations/:conversationId/notifications",
  "PUT /api/conversations/:conversationId/favorite",
  "POST /api/conversations/:conversationId/read",
  "POST /api/conversations/:conversationId/threads/:rootMessageId/read",
  "POST /api/conversations/:conversationId/unread",
  "POST /api/conversations/:conversationId/threads/:rootMessageId/unread",
  "PUT /api/later/:messageId",
  "DELETE /api/later/:messageId",
  // Taking back what one wrote.
  "DELETE /api/messages/:messageId",
  "POST /api/channels/:channelId/archive",
  "POST /api/channels/:channelId/restore",
];

const IN_A_CHANNEL =
  /:(channelId|conversationId|messageId|projectId|taskId|whiteboardId|noteId|webhookId)\b/;

// The routes of bots' programs take a key, not a session: test/integration/bots.test.ts has them.
const refusedRoutes = Object.keys(WRITE_ROUTES).filter(
  (route) =>
    IN_A_CHANNEL.test(route) && !STILL_ALLOWED.includes(route) && !route.includes(" /api/bot/"),
);

type Ids = Readonly<Record<string, string>>;

function send(client: HttpClient, route: string, ids: Ids): Promise<HttpResponse> {
  const spec = WRITE_ROUTES[route];
  if (spec === undefined || "noLimitBecause" in spec) throw new Error(`No request for ${route}`);
  const [method = "", pattern = ""] = route.split(" ");
  const path = pattern.replace(/:(\w+)/g, (_, name: string) => encodeURIComponent(ids[name]!));
  const json =
    typeof spec.json === "object" && spec.json !== null
      ? {
          ...spec.json,
          // Its own ID, so that no answer is a replay of an earlier Message.
          ...("clientMessageId" in spec.json && { clientMessageId: crypto.randomUUID() }),
          ...("userId" in spec.json && { userId: ids.userId }),
        }
      : spec.json;
  return client.request(method, path, { json });
}

const code = (response: HttpResponse): string | undefined =>
  response.status < 400 ? undefined : response.json<ApiErrorBody>().error.code;

describe("an archived Channel", () => {
  let app: RunningApp;
  let admin: HttpClient;
  let alice: HttpClient;
  let bob: HttpClient;
  let bobId: string;

  beforeAll(async () => {
    app = await startApp({ env: { CHANNEL_CREATE_RATE_LIMIT_MAX: "200" } });
    admin = (await completeFirstRunSetup(app)).client;
    alice = (await joinViaInvite(app, admin)).client;
    const joined = await joinViaInvite(app, admin);
    bob = joined.client;
    bobId = joined.response.json<AuthSessionResponse>().user.id;
  }, 60_000);

  afterAll(async () => {
    await app?.stop();
  });

  async function created<T>(response: Promise<HttpResponse>): Promise<T> {
    const answer = await response;
    expect([200, 201], answer.bodyText).toContain(answer.status);
    return answer.json<T>();
  }

  /** A Channel by Alice with one of everything in it. */
  async function fullChannel(visibility: ChannelVisibility): Promise<Ids & { channelId: string }> {
    const { channel } = await createChannel(alice, { visibility });
    const base = `/api/channels/${channel.id}`;
    const say = async (path: string, body: string) =>
      (
        await created<SendMessageResponse>(
          alice.post(`/api/conversations/${channel.id}/${path}`, {
            json: { body, clientMessageId: crypto.randomUUID() },
          }),
        )
      ).message.id;
    const messageId = await say("messages", "Kept for later");
    await say(`threads/${messageId}/replies`, "A reply");
    await created(
      alice.post(`/api/conversations/${channel.id}/pins`, { json: { messageId } }),
    );
    await created(alice.post(`/api/messages/${messageId}/reactions`, { json: { emoji: "👍" } }));
    const item = async (path: string, key: string, json: unknown) =>
      (await created<Record<string, { id: string }>>(alice.post(path, { json })))[key]!.id;
    const projectId = await item(`${base}/projects`, "project", { name: "Plan" });
    const { project } = await created<{ project: { charts: { id: string }[] } }>(
      alice.post(`/api/projects/${projectId}/charts`, {
        json: { type: "column", groupBy: "due", splitBy: "priority" },
      }),
    );
    return {
      channelId: channel.id,
      conversationId: channel.id,
      messageId,
      rootMessageId: messageId,
      emoji: "👍",
      userId: bobId,
      projectId,
      chartId: project.charts.at(-1)!.id,
      taskId: await item(`/api/projects/${projectId}/tasks`, "task", { title: "Task" }),
      whiteboardId: await item(`${base}/whiteboards`, "whiteboard", { name: "Sketch" }),
      noteId: await item(`${base}/notes`, "note", { name: "Notes" }),
      webhookId: await item(`${base}/webhooks`, "webhook", { name: "Backups" }),
    };
  }

  /** Everything a member can read in it. */
  async function readAll(ids: Ids): Promise<string[]> {
    const paths = [
      `/api/conversations/${ids.channelId}/messages`,
      `/api/conversations/${ids.channelId}/pins`,
      `/api/conversations/${ids.channelId}/threads/${ids.messageId}`,
      `/api/channels/${ids.channelId}/members`,
      `/api/channels/${ids.channelId}/projects`,
      `/api/channels/${ids.channelId}/whiteboards`,
      `/api/channels/${ids.channelId}/notes`,
      `/api/channels/${ids.channelId}/webhooks`,
      `/api/projects/${ids.projectId}`,
      `/api/whiteboards/${ids.whiteboardId}`,
      `/api/notes/${ids.noteId}`,
    ];
    return Promise.all(
      paths.map(async (path) => {
        const response = await alice.get(path);
        expect(response.status, path).toBe(200);
        return response.bodyText;
      }),
    );
  }

  it("refuses every change, keeps everything readable, and comes back as it was", async () => {
    const ids = await fullChannel("private");
    const before = await readAll(ids);
    const archived = await created<ArchiveChannelResponse>(
      alice.post(`/api/channels/${ids.channelId}/archive`),
    );
    expect(archived.channel.archivedAt).not.toBeNull();

    for (const route of refusedRoutes) {
      const response = await send(alice, route, ids);
      expect(
        [route, response.status, code(response)],
        `${route} answered ${response.status} in an archived Channel. Use checkConversationChangeAccess (or admitToChannel or admitToContent for Channel content), or add it to STILL_ALLOWED if people should still be able to do it.`,
      ).toEqual([route, 409, "channel_archived"]);
    }
    expect(await readAll(ids)).toEqual(before);
    const found = await created<SearchResponse>(alice.get("/api/search?q=later"));
    expect(found.results.map(({ message }) => message.id)).toContain(ids.messageId);

    const restored = await created<ArchiveChannelResponse>(
      alice.post(`/api/channels/${ids.channelId}/restore`),
    );
    expect(restored.channel.archivedAt).toBeNull();
    expect(await readAll(ids)).toEqual(before);
    expect((await send(alice, "PATCH /api/messages/:messageId", ids)).status).toBe(200);
  });

  // Marking unread takes somebody else's Message: test/integration/mark-unread.test.ts has it.
  it("still allows leaving, reading, muting, and deleting one's own Message", async () => {
    const ids = await fullChannel("public");
    await created(alice.post(`/api/channels/${ids.channelId}/archive`));
    for (const route of STILL_ALLOWED.filter((route) => !/\/(leave|restore|unread)$/.test(route))) {
      const response = await send(alice, route, ids);
      expect([route, response.status], response.bodyText).toEqual([route, 200]);
    }
    // An Admin moderates public Channels, archived ones too.
    const other = await fullChannel("public");
    await created(alice.post(`/api/channels/${other.channelId}/archive`));
    expect((await send(admin, "DELETE /api/messages/:messageId", other)).status).toBe(200);
    expect((await send(alice, "POST /api/channels/:channelId/leave", ids)).status).toBe(200);
  });

  it("gives people outside it the same answers as before it was archived", async () => {
    const secret = await fullChannel("private");
    const open = await fullChannel("public");
    const routes = [...refusedRoutes, "POST /api/channels/:channelId/restore"];
    const answers = async () => {
      const all: string[] = [];
      for (const [who, ids] of [
        [admin, secret],
        [bob, secret],
        [bob, open],
      ] as const) {
        for (const route of routes) {
          const { status, bodyText } = await send(who, route, ids);
          expect([403, 404], `${route} ${bodyText}`).toContain(status);
          all.push(`${route} ${status} ${bodyText}`);
        }
      }
      return all;
    };
    const before = await answers();
    for (const { channelId } of [secret, open]) {
      await created(alice.post(`/api/channels/${channelId}/archive`));
    }
    expect(await answers()).toEqual(before);

    // The list of Channels has the archived public one for everyone, and the private one only for members.
    const directory = await created<ChannelDirectoryResponse>(bob.get("/api/channels"));
    expect(directory.channels.find(({ id }) => id === open.channelId)?.archivedAt).toEqual(
      expect.any(String),
    );
    expect(JSON.stringify(directory)).not.toContain(secret.channelId);
    const joined = await created<ConversationListResponse>(alice.get("/api/conversations"));
    expect(
      joined.conversations.find(({ id }) => id === secret.channelId)?.channel?.archivedAt,
    ).toEqual(expect.any(String));
  });

  it("still finds Messages by a Channel's old name, for its members only", async () => {
    const { channel } = await createChannel(alice, { visibility: "private" });
    await created(
      alice.post(`/api/conversations/${channel.id}/messages`, {
        json: { body: "Zebra crossing", clientMessageId: crypto.randomUUID(), attachmentIds: [] },
      }),
    );
    await created(
      alice.patch(`/api/channels/${channel.id}/name`, { json: { slug: `${channel.slug}-new` } }),
    );
    const search = async (client: HttpClient) =>
      (
        await created<SearchResponse>(
          client.get(`/api/search?q=${encodeURIComponent(`zebra in:#${channel.slug}`)}`),
        )
      ).results.length;
    expect(await search(alice)).toBe(1);
    expect(await search(admin)).toBe(0);
  });

  it("renames through the API, and answers a name in use or a bad one", async () => {
    const { channel } = await createChannel(alice);
    const taken = await createChannel(bob);
    const path = `/api/channels/${channel.id}/name`;
    const slug = `${channel.slug}-new`;
    const renamed = await created<RenameChannelResponse>(
      alice.patch(path, { json: { slug: ` ${slug.toUpperCase()} ` } }),
    );
    expect(renamed.channel).toMatchObject({
      id: channel.id,
      slug,
      previousSlugs: [{ slug: channel.slug, until: expect.any(String) }],
    });
    const inUse = await alice.patch(path, { json: { slug: taken.channel.slug } });
    expect([inUse.status, code(inUse)]).toEqual([409, "slug_taken"]);
    for (const json of [{}, { slug: "" }, { slug: "no spaces" }, { slug: "general" }, { slug, extra: 1 }]) {
      expect((await alice.patch(path, { json })).status, JSON.stringify(json)).toBe(422);
    }
    const general = (await created<ChannelDirectoryResponse>(admin.get("/api/channels"))).channels.find(
      ({ isGeneral }) => isGeneral,
    )!;
    for (const response of [
      await admin.patch(`/api/channels/${general.id}/name`, { json: { slug: "lobby" } }),
      await admin.post(`/api/channels/${general.id}/archive`),
    ]) {
      expect([response.status, code(response)]).toEqual([403, "general_channel_fixed"]);
    }
  });
});
