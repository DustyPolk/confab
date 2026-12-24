/**
 * Someone without access tries every route there is, with the real IDs of a private Channel's content.
 * The routes come from the route table, so a new one is tried too.
 * Rules S1 to S5 and S8 of docs/security-model.md.
 */
import { expect, test } from "@playwright/test";

import { connectRealtime, sendMessage, sendReply, waitForRealtimeEvent, type HttpClient, type HttpResponse } from "../harness";
import { withApp } from "../browser/support";
import { htmlPage, solidPng, startFakeSite, type FakeSite } from "../harness/fake-site";
import { WRITE_ROUTES } from "../harness/write-routes";
import { allMessages, buildWorld, evidence, NO_RATE_LIMITS, routes, type Route, type World } from "./lib";

const MARK = "zebraquokka";

/** The page behind the Link preview in the private Channel. */
let site: FakeSite;
test.beforeAll(async () => {
  site = await startFakeSite();
  site.pages.set("/picture", { headers: { "content-type": "image/png" }, body: solidPng(4, 4) });
  site.pages.set("/page", htmlPage(`<title>${MARK} page</title><meta property="og:image" content="/picture">`));
});
test.afterAll(async () => {
  await site.stop();
});
const options = () => ({
  env: { ...NO_RATE_LIMITS, LINK_PREVIEWS: "true", LINK_PREVIEW_EXTRA_HOSTS: site.host },
  mail: {},
});

/** Parameters that name no Conversation content, so `secret` has no value for them. Say why when you add one. */
const NOT_CONTENT: Record<string, string> = {
  userId: "a person; everyone can see who is in the Workspace",
  recipientUserId: "a person",
  sessionId: "only the Member's own; test/integration/sessions.test.ts",
  resetId: "Admin routes and the Member's own; test/integration/admin-reset-links.test.ts",
  inviteId: "Admin only",
  importId: "Admin only; its Channels are hidden until it is published; test/integration/slack-import.test.ts",
  avatarId: "everyone in the Workspace may see it",
  emojiId: "everyone in the Workspace may see it",
  botId: "only the maker's own and the Admin's; test/integration/bots.test.ts",
  token: "is itself the permission",
  emoji: "not an ID",
};

const params = (route: Route): string[] => [...route.path.matchAll(/:(\w+)/g)].map((match) => match[1]!);

/** Sends a valid request, with the values given for its path parameters. */
function send(client: HttpClient, route: Route, values: Record<string, string>, options: { origin?: string | null } = {}): Promise<HttpResponse> {
  const spec = WRITE_ROUTES[`${route.method} ${route.path}`];
  const path = route.path.replace(/:(\w+)/g, (_, name: string) => encodeURIComponent(name === "emoji" ? "👍" : (values[name] ?? "unknown")));
  if (spec === undefined || "noLimitBecause" in spec) {
    return client.request(route.method, path, options);
  }
  const { json, file, headers, query = "" } = spec;
  // An ID in the body has to be the real one too.
  const body = json === undefined ? undefined : JSON.parse(JSON.stringify(json).replaceAll("msg_unknown", values.messageId ?? "msg_unknown"));
  return client.request(route.method, path + query, file === undefined ? { json: body, headers, ...options } : { body: file.bytes, headers: file.headers, ...options });
}

/** An answer without the IDs that were asked for, so that two answers can be compared. */
const answer = (response: HttpResponse, values: Record<string, string>): string =>
  `${response.status} ${Object.values(values).reduce((text, id) => text.replaceAll(id, "<id>"), response.bodyText)}`;

const contentRoutes = (world: World): Route[] =>
  routes().filter((route) => route.auth === "member" && params(route).some((name) => name in world.secret));

test("every path parameter is known to this probe", async () => {
  await withApp(async (app) => {
    const { secret } = await buildWorld(app, MARK, `${site.origin}/page`);
    const unknown = [...new Set(routes().flatMap(params))].filter((name) => !(name in secret) && !(name in NOT_CONTENT));
    expect(unknown, "Add a real value to buildWorld in lib.ts, or a reason to NOT_CONTENT").toEqual([]);
  }, options());
});

test("private content answers someone without access exactly like content that does not exist", async () => {
  await withApp(async (app) => {
    const world = await buildWorld(app, MARK, `${site.origin}/page`);
    const { alice, mallory, admin, secret } = world;
    const absent = Object.fromEntries(Object.entries(secret).map(([name, id]) => [name, id.slice(0, -6) + "zzzzzz"]));
    const targets = contentRoutes(world);

    // Without this, a wrong ID in `secret` would make everything below pass.
    for (const route of targets.filter(({ method }) => method === "GET")) {
      expect((await send(alice.client, route, secret)).status, `Alice, who has access: GET ${route.path}`).toBe(200);
    }

    const before = await contentOf(world);
    const differences: string[] = [];
    const log: string[] = [];
    for (const [who, { client }] of Object.entries({ mallory, admin })) {
      for (const route of targets) {
        const real = answer(await send(client, route, secret), secret);
        const none = answer(await send(client, route, absent), absent);
        log.push(`${who} ${route.method} ${route.path}: ${real.slice(0, 120)}`);
        const refused = /^40[34] /.test(real);
        // Removing what is not there may say that it is gone; it must say so for both.
        if (real !== none || (!refused && real.includes(MARK))) {
          differences.push(`${who} ${route.method} ${route.path}\n    real:   ${real.slice(0, 300)}\n    absent: ${none.slice(0, 300)}`);
        }
      }
    }
    evidence("access/answers.txt", log.join("\n"));
    expect(differences.join("\n"), "answers that tell real content from none").toBe("");
    expect(await contentOf(world), "content after the attempts").toEqual(before);
    console.log(`${targets.length} routes, 2 people without access`);
  }, options());
});

test("no list, search, or realtime event shows private content", async () => {
  await withApp(async (app) => {
    const world = await buildWorld(app, MARK, `${site.origin}/page`);
    const { alice, mallory, admin, generalId, secret } = world;
    const lists = routes().filter((route) => ["member", "admin"].includes(route.auth) && route.method === "GET" && params(route).length === 0);
    const pages = (route: Route): string => (route.path === "/api/search" ? `${route.path}?q=${MARK}` : route.path);
    const sockets = { mallory: await connectRealtime(app, mallory.client), admin: await connectRealtime(app, admin.client) };

    // Search repeats what was asked for.
    const shows = async (client: HttpClient, url: string): Promise<boolean> =>
      (await client.get(url)).bodyText.replace(`"query":"${MARK}"`, "").includes(MARK);

    const seenByAlice: string[] = [];
    for (const route of lists) {
      if (await shows(alice.client, pages(route))) seenByAlice.push(route.path);
    }
    // The mark has to be findable where it may be found.
    expect(seenByAlice).toEqual(expect.arrayContaining(["/api/search", "/api/conversations"]));

    const opening = `/api/opening?at=${encodeURIComponent(`/channels/${MARK}-room`)}`;
    // It opens that Channel, and does not only list it.
    expect((await alice.client.get(opening)).bodyText).toContain(`${MARK} root`);

    const leaks: string[] = [];
    for (const [who, { client }] of Object.entries({ mallory, admin })) {
      for (const url of [...lists.map(pages), opening]) {
        if (await shows(client, url)) leaks.push(`${who} GET ${url}`);
      }
    }
    await sendMessage(alice.client, secret.channelId!, { body: `${MARK} live @mallory @vera` });
    await sendReply(alice.client, secret.channelId!, secret.rootMessageId!, { body: `${MARK} live reply @mallory` });
    // Events arrive in order, so once this one is here the others would be too.
    const last = await sendMessage(alice.client, generalId, { body: "fence" });
    for (const [who, socket] of Object.entries(sockets)) {
      await waitForRealtimeEvent(socket, "message.created", (event) => JSON.stringify(event).includes(last.message.id));
      const frames = JSON.stringify(socket.messages);
      if (frames.includes(MARK) || frames.includes(secret.channelId!)) leaks.push(`${who} realtime`);
      socket.terminate();
    }
    expect(leaks).toEqual([]);
    console.log(`${lists.length} lists; the mark shows to Alice in ${seenByAlice.join(", ")}`);
  }, options());
});

test("no session means 401, a Member is refused Admin routes, and another site is refused every change", async () => {
  await withApp(async (app) => {
    const world = await buildWorld(app, MARK, `${site.origin}/page`);
    const wrong: string[] = [];
    const check = async (label: string, wanted: number, response: Promise<HttpResponse>): Promise<void> => {
      const { status } = await response;
      if (status !== wanted) wrong.push(`${label}: ${status}, not ${wanted}`);
    };
    for (const route of routes()) {
      const name = `${route.method} ${route.path}`;
      if (["member", "admin", "bot"].includes(route.auth)) await check(`no session: ${name}`, 401, send(app.client(), route, world.secret));
      if (route.auth === "admin") await check(`a Member: ${name}`, 403, send(world.mallory.client, route, world.secret));
      if (route.method !== "GET" && !["webhook", "bot"].includes(route.auth)) {
        await check(`another site: ${name}`, 403, send(world.alice.client, route, world.secret, { origin: "https://evil.example" }));
        await check(`no Origin: ${name}`, 403, send(world.alice.client, route, world.secret, { origin: null }));
      }
    }
    expect(wrong).toEqual([]);
    console.log(`${routes().length} routes`);
  }, options());
});

/** What Alice sees of the private Channel. */
async function contentOf({ alice, secret }: World): Promise<unknown> {
  const get = async (url: string): Promise<unknown> => (await alice.client.get(url)).json();
  return {
    messages: await allMessages(alice.client, secret.channelId!),
    others: await Promise.all(
      ["members", "projects", "notes", "whiteboards", "webhooks"].map((kind) => get(`/api/channels/${secret.channelId}/${kind}`)),
    ),
    project: await get(`/api/projects/${secret.projectId}`),
    note: await get(`/api/notes/${secret.noteId}`),
    whiteboard: await get(`/api/whiteboards/${secret.whiteboardId}`),
  };
}
