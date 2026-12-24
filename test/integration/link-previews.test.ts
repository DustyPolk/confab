/** Link previews through the real app: what it fetches, what it shows, who sees it, and when it goes. */
import { afterAll, beforeAll, expect, it } from "vitest";

import type { AuthSessionResponse, LinkPreview, Message, MessageListResponse } from "../../src/shared/api";
import { linkPreviewPicturePath } from "../../src/shared/link-preview";
import {
  completeFirstRunSetup,
  connectRealtime,
  createChannel,
  deleteMessage,
  editMessage,
  gifBytes,
  joinViaInvite,
  minimalPngBytes,
  pollUntil,
  realtimeEventsOfType,
  sendDirectMessage,
  sendMessage,
  sendReply,
  startApp,
  type HttpClient,
  type RunningApp,
} from "../harness";
import { htmlPage, startFakeSite, type FakePage, type FakeSite } from "../harness/fake-site";
import { findDataDirBytes, SHORT_DELETE_GRACE_ENV, waitForDataDirBytesGone } from "./data-dir";

let site: FakeSite;
/** On this computer too, but not named in the settings, so nothing may contact it. */
let forbidden: FakeSite;
let app: RunningApp;
let admin: HttpClient;
let bob: HttpClient;
let bobId: string;
let generalId: string;
let pageCount = 0;

beforeAll(async () => {
  site = await startFakeSite();
  forbidden = await startFakeSite();
  forbidden.pages.set("/", htmlPage("<title>Forbidden</title>"));
  app = await startApp({
    env: { ...SHORT_DELETE_GRACE_ENV, LINK_PREVIEWS: "true", LINK_PREVIEW_EXTRA_HOSTS: site.host },
    mail: {},
  });
  const setup = await completeFirstRunSetup(app);
  admin = setup.client;
  generalId = setup.response.json<AuthSessionResponse>().generalChannel.id;
  const joined = await joinViaInvite(app, admin, { displayName: "Bob" });
  bob = joined.client;
  bobId = joined.response.json<AuthSessionResponse>().user.id;
}, 60_000);

afterAll(async () => {
  await app?.stop();
  await site?.stop();
  await forbidden?.stop();
});

/** Puts a page on the site under a new address. */
function publish(page: FakePage): string {
  pageCount += 1;
  const path = `/page-${String(pageCount)}`;
  site.pages.set(path, page);
  return `${site.origin}${path}`;
}

const titled = (title: string, more = ""): string =>
  publish(htmlPage(`<meta property="og:title" content="${title}">${more}`));

const png = (comment: string): Uint8Array =>
  Buffer.concat([minimalPngBytes(), Buffer.from(comment)]);

const outcomes = (): string[] =>
  [...app.logs.stdout.text.matchAll(/"event":"link_preview".*?"outcome":"(\w+)"/g)].map(
    (match) => match[1]!,
  );

/** What the server logs for each of the addresses, sent one at a time. */
async function outcomeOf(url: string): Promise<string> {
  const before = outcomes().length;
  await sendMessage(admin, generalId, { body: url });
  return pollUntil(() => outcomes()[before], { description: `the outcome of ${url}` });
}

async function read(client: HttpClient, message: Message): Promise<Message> {
  const list = await client.get(
    `/api/conversations/${message.conversationId}/messages?around=${String(message.sequence)}`,
  );
  return list.json<MessageListResponse>().messages.find(({ id }) => id === message.id)!;
}

const previewed = (client: HttpClient, message: Message): Promise<LinkPreview> =>
  pollUntil(async () => (await read(client, message)).linkPreview, {
    description: "the preview of a Message",
  });

const remove = (client: HttpClient, message: Message) =>
  client.delete(`/api/messages/${message.id}/link-preview`);

it("shows everyone what the page says about itself, without telling the page who asks", async () => {
  const socket = await connectRealtime(app, bob);
  const picture = png("SHOWN_PICTURE");
  const pictureUrl = publish({ headers: { "content-type": "image/png" }, body: picture });
  const url = publish(
    htmlPage(`
      <title>Not this one</title>
      <meta property="og:title" content="Fish &amp; chips&#8203;
        &#x202e;for two">
      <meta name="description" content="How to make them.">
      <meta property="og:image" content="${new URL(pictureUrl).pathname}">`),
  );
  const { message } = await sendMessage(admin, generalId, { body: `Dinner? **[Recipe](${url}#top)**` });
  expect(message).toMatchObject({ linkPreview: null, linkPreviewVersion: 0 });

  const event = await pollUntil(() => realtimeEventsOfType(socket, "link-preview.updated")[0]);
  const expected = {
    id: expect.any(String),
    url: `${url}#top`,
    title: "Fish & chips for two",
    description: "How to make them.",
    picture: { width: 1, height: 1 },
  };
  expect(event.payload.message).toMatchObject({ id: message.id, linkPreview: expected, linkPreviewVersion: 1 });
  const preview = await previewed(bob, message);
  expect(preview).toEqual(expected);

  const served = await bob.get(linkPreviewPicturePath(preview.id));
  expect(Buffer.from(served.body)).toEqual(Buffer.from(picture));
  expect(served.headers.get("content-type")).toBe("image/png");
  expect(served.headers.get("cache-control")).toBe("private, no-store");
  expect(served.headers.get("content-security-policy")).toContain("sandbox");
  const asScript = { headers: { "sec-fetch-dest": "script" } };
  expect((await bob.get(linkPreviewPicturePath(preview.id), asScript)).status).toBe(404);
  expect((await app.client().get(linkPreviewPicturePath(preview.id))).status).toBe(401);

  expect(site.requests.map(({ path }) => `${site.origin}${path}`)).toEqual([url, pictureUrl]);
  for (const { headers } of site.requests) {
    expect(headers["user-agent"]).toBe("Mozilla/5.0 (compatible; ConfabLinkPreview/1.0)");
    expect(headers).not.toHaveProperty("cookie");
    expect(headers).not.toHaveProperty("referer");
    expect(JSON.stringify(headers)).not.toContain(new URL(app.baseUrl).host);
  }
  expect(app.logs.combined.text).not.toContain(url);
});

it("contacts no address that it isn't allowed to, also when a page sends it there", async () => {
  const redirect = (location: string): string => publish({ status: 302, headers: { location } });
  const requests = site.requests.length;
  for (const url of [
    forbidden.origin,
    forbidden.origin.replace("localhost", "127.0.0.1"),
    "http://127.0.0.1/",
    "http://[::1]/",
    "http://printer/",
    app.baseUrl,
  ]) {
    await sendMessage(admin, generalId, { body: url });
  }
  expect(await outcomeOf(redirect(`${forbidden.origin}/`))).toBe("no_preview");
  expect(await outcomeOf(redirect("http://127.0.0.1/"))).toBe("no_preview");
  expect(await outcomeOf(redirect("file:///etc/passwd"))).toBe("no_preview");
  expect(site.requests.length).toBe(requests + 3);

  const url = titled("Picture elsewhere", `<meta property="og:image" content="${forbidden.origin}/">`);
  const { message } = await sendMessage(admin, generalId, { body: url });
  expect((await previewed(admin, message)).picture).toBeNull();
  expect(forbidden.requests).toEqual([]);
});

it("follows a few redirects and gives up on pages with nothing to show", async () => {
  const target = titled("At the end");
  const hop = (location: string): string => publish({ status: 301, headers: { location } });
  const three = hop(hop(hop(target)));
  const { message } = await sendMessage(admin, generalId, { body: three });
  expect(await previewed(admin, message)).toMatchObject({ url: three, title: "At the end" });
  expect(await outcomeOf(hop(three))).toBe("no_preview");

  expect(await outcomeOf(publish(htmlPage("<title> </title>")))).toBe("no_preview");
  expect(await outcomeOf(publish({ status: 500, ...htmlPage("<title>Broken</title>") }))).toBe("no_preview");
  expect(await outcomeOf(publish({ headers: { "content-type": "application/pdf" }, body: "%PDF" }))).toBe("no_preview");
  expect(await outcomeOf(publish({ after: new Promise(() => {}) }))).toBe("unreachable");
});

it("keeps what it read of a page that its reader gives up on", async () => {
  const url = publish(htmlPage("<title>Odd page</title></head><select><title>x</title></select>"));
  const { message } = await sendMessage(admin, generalId, { body: url });
  expect(await previewed(admin, message)).toMatchObject({ title: "Odd page" });
});

it("reads only the start of a long page, in the page's own encoding", async () => {
  const long = titled("Early", `</head>${"x".repeat(3_000_000)}<meta name="description" content="Late">`);
  const latin = publish({
    headers: { "content-type": "text/html; charset=iso-8859-1" },
    body: Buffer.from("<title>Caf\u00e9</title>", "latin1"),
  });
  const first = await sendMessage(admin, generalId, { body: long });
  expect(await previewed(admin, first.message)).toMatchObject({ title: "Early", description: null });
  const second = await sendMessage(admin, generalId, { body: latin });
  expect(await previewed(admin, second.message)).toMatchObject({ title: "Café" });
});

it("shows a linked picture, but none that moves, is too big, or isn't a picture", async () => {
  const image = (body: Uint8Array | string): string => publish({ headers: { "content-type": "image/png" }, body });
  const { message } = await sendMessage(admin, generalId, { body: image(png("LINKED")) });
  expect(await previewed(admin, message)).toMatchObject({ title: null, picture: { width: 1, height: 1 } });

  const wide = Buffer.from(minimalPngBytes());
  wide.writeUInt32BE(5000, 16);
  expect(await outcomeOf(image(gifBytes({ frames: [[0, 0, 1, 1], [0, 0, 1, 1]] })))).toBe("no_preview");
  expect(await outcomeOf(image(wide))).toBe("no_preview");
  expect(await outcomeOf(image(png("x".repeat(2 * 1024 * 1024))))).toBe("no_preview");
  expect(await outcomeOf(image("<script>alert(1)</script>"))).toBe("no_preview");
});

it("works in Threads and direct messages, and keeps the picture to those who can read the Message", async () => {
  const picture = publish({ headers: { "content-type": "image/png" }, body: png("PRIVATE") });
  const url = titled("Private", `<meta property="og:image" content="${picture}">`);
  const root = await sendMessage(admin, generalId, { body: "Root" });
  const reply = await sendReply(admin, generalId, root.message.id, { body: url });
  const thread = () => bob.get(`/api/conversations/${generalId}/threads/${root.message.id}`);
  await pollUntil(async () => (await thread()).bodyText.includes('"title":"Private"') || undefined);
  expect(reply.message.linkPreview).toBeNull();

  const dm = await sendDirectMessage(admin, bobId, { body: url });
  expect((await previewed(bob, dm.message)).title).toBe("Private");

  const { channel } = await createChannel(admin, { visibility: "private" });
  const secret = await sendMessage(admin, channel.id, { body: url });
  const { id } = await previewed(admin, secret.message);
  const [mine, others, missing] = await Promise.all([
    admin.get(linkPreviewPicturePath(id)),
    bob.get(linkPreviewPicturePath(id)),
    bob.get(linkPreviewPicturePath("lnk_missing")),
  ]);
  expect(mine.status).toBe(200);
  expect(others.status).toBe(404);
  expect(others.bodyText).toBe(missing.bodyText);
  const refused = await remove(bob, secret.message);
  const unknown = await bob.delete("/api/messages/msg_missing/link-preview");
  expect([refused.status, refused.bodyText]).toEqual([404, unknown.bodyText]);
});

it("lets only the author take a preview off, and an edit with the same link doesn't bring it back", async () => {
  const picture = publish({ headers: { "content-type": "image/png" }, body: png("REMOVED_PICTURE") });
  const url = titled("Take me off", `<meta property="og:image" content="${picture}">`);
  const { message } = await sendMessage(bob, generalId, { body: url });
  const { id } = await previewed(bob, message);
  expect(findDataDirBytes(app.dataDir, "REMOVED_PICTURE")).toBe(true);
  expect((await remove(admin, message)).status).toBe(403);

  const socket = await connectRealtime(app, admin);
  expect((await remove(bob, message)).status).toBe(200);
  const event = await pollUntil(() => realtimeEventsOfType(socket, "link-preview.updated")[0]);
  expect(event.payload.message).toMatchObject({ id: message.id, linkPreview: null, linkPreviewVersion: 2 });
  expect((await remove(bob, message)).status).toBe(200);
  expect((await bob.get(linkPreviewPicturePath(id))).status).toBe(404);
  await waitForDataDirBytesGone(app.dataDir, ["REMOVED_PICTURE"]);

  const requests = site.requests.length;
  await editMessage(bob, message.id, { body: `Look: ${url}` });
  const next = titled("Another page");
  await editMessage(bob, message.id, { body: next });
  expect(await previewed(bob, message)).toMatchObject({ url: next, title: "Another page" });
  expect(site.requests.length).toBe(requests + 1);
});

it("adds nothing to a Message that changed while its page was fetched", async () => {
  let answer = (): void => {};
  const after = new Promise<void>((resolve) => (answer = resolve));
  const picture = publish({ headers: { "content-type": "image/png" }, body: png("TOO_LATE"), after });
  const url = titled("Too late", `<meta property="og:image" content="${picture}">`);
  const { message: edited } = await sendMessage(admin, generalId, { body: url });
  const { message: deleted } = await sendMessage(admin, generalId, { body: url });
  const asked = () => site.requests.filter(({ path }) => picture.endsWith(path)).length;
  await pollUntil(() => asked() === 2 || undefined);
  await editMessage(admin, edited.id, { body: "No link now" });
  await deleteMessage(admin, deleted.id);
  const before = outcomes().length;
  answer();
  await pollUntil(() => outcomes().length === before + 2 || undefined);
  expect(outcomes().slice(before)).toEqual(["not_wanted", "not_wanted"]);
  for (const message of [edited, deleted]) {
    expect(await read(admin, message)).toMatchObject({ linkPreview: null, linkPreviewVersion: 0 });
  }
  await waitForDataDirBytesGone(app.dataDir, ["TOO_LATE"]);
});

it("drops the preview and its picture when the link or the Message goes", async () => {
  const withPicture = (canary: string): string => {
    const picture = publish({ headers: { "content-type": "image/png" }, body: png(canary) });
    return titled("With a picture", `<meta property="og:image" content="${picture}">`);
  };
  const edited = await sendMessage(admin, generalId, { body: withPicture("EDITED_AWAY") });
  const deleted = await sendMessage(admin, generalId, { body: withPicture("DELETED_WITH") });
  await previewed(admin, edited.message);
  const { id } = await previewed(admin, deleted.message);

  const result = await editMessage(admin, edited.message.id, { body: "No link now" });
  expect(result.message).toMatchObject({ linkPreview: null, linkPreviewVersion: 2 });
  await deleteMessage(admin, deleted.message.id);
  expect((await admin.get(linkPreviewPicturePath(id))).status).toBe(404);
  await waitForDataDirBytesGone(app.dataDir, ["EDITED_AWAY", "DELETED_WITH"]);
});

it("fetches nothing while it is off, and never an address of this computer or its network", async () => {
  const url = titled("Never fetched");
  const requests = site.requests.length;
  for (const [env, logged] of [
    [{ LINK_PREVIEW_EXTRA_HOSTS: site.host }, false],
    // This one starts like a release. workerd refuses to connect, whatever the settings say.
    [{ LINK_PREVIEW_EXTRA_HOSTS: site.host, LINK_PREVIEWS: "true" }, true],
  ] as const) {
    const other = await startApp({ env });
    try {
      const { client, response } = await completeFirstRunSetup(other);
      const general = response.json<AuthSessionResponse>().generalChannel.id;
      await sendMessage(client, general, { body: url });
      if (logged) {
        await other.logs.stdout.waitFor(/"outcome":"unreachable"/);
      } else {
        expect(other.logs.stdout.text).not.toContain("link_preview");
      }
    } finally {
      await other.stop();
    }
  }
  expect(site.requests.length).toBe(requests);
}, 60_000);
