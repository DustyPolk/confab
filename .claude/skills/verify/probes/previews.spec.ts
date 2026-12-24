/**
 * Link previews of pages that behave badly: slow for ever, huge when unpacked, or written to run as code or
 * break the layout. Rule S11 of docs/security-model.md has the addresses; test/integration/link-previews.test.ts tries them.
 */
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";

import { expect, test } from "@playwright/test";

import type { Message } from "../../src/shared/api";
import { deleteMessage, editMessage, pollUntil, sendMessage, startApp, type HttpClient, type RunningApp } from "../harness";
import { htmlPage, solidPng, startFakeSite } from "../harness/fake-site";
import { horizontalOverflow, signInThroughUi, waitForRealtimeConnected, withApp } from "../browser/support";
import { allMessages, buildWorld, evidence, NO_RATE_LIMITS } from "./lib";

const PICTURE = { headers: { "content-type": "image/png" }, body: solidPng(1200, 630) };
const allowing = (host: string) => ({ env: { ...NO_RATE_LIMITS, LINK_PREVIEWS: "true", LINK_PREVIEW_EXTRA_HOSTS: host }, mail: {} });

/** How each fetch ended, from the log. */
const outcomes = (app: RunningApp): string[] =>
  [...app.logs.stdout.text.matchAll(/"event":"link_preview".*?"outcome":"(\w+)"/g)].map((match) => match[1]!);
const ended = (app: RunningApp, count: number): Promise<unknown> => pollUntil(() => outcomes(app).length === count, { timeoutMs: 30_000 });
const read = async (client: HttpClient, conversationId: string, id: string): Promise<Message> =>
  (await allMessages(client, conversationId)).find((message) => message.id === id)!;

test("a site that drips or explodes ends in time and frees its place", async () => {
  const bomb = gzipSync(Buffer.alloc(300 * 1024 * 1024, 0x20), { level: 1 });
  let open = 0;
  const server = createServer((request, response) => {
    if (request.url === "/ok") return void response.writeHead(200, { "content-type": "text/html" }).end("<title>Fine</title>");
    if (request.url === "/bomb") return void response.writeHead(200, { "content-type": "text/html", "content-encoding": "gzip" }).end(bomb);
    open += 1;
    response.writeHead(200, { "content-type": "text/html" });
    response.write("<title>Drip");
    const drip = setInterval(() => response.write("x"), 200);
    response.on("close", () => {
      clearInterval(drip);
      open -= 1;
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "localhost", resolve));
  const host = `localhost:${(server.address() as AddressInfo).port}`;
  try {
    await withApp(async (app) => {
      const { admin, generalId } = await buildWorld(app, "mark");
      const started = Date.now();
      for (let i = 0; i < 10; i += 1) await sendMessage(admin.client, generalId, { body: `http://${host}/drip${i}` });
      await ended(app, 10);
      console.log(`${outcomes(app).join(" ")} after ${Date.now() - started} ms`);
      // Eight at a time; the others are turned away and not queued.
      expect(outcomes(app).sort()).toEqual([...Array<string>(2).fill("busy"), ...Array<string>(8).fill("unreachable")]);
      expect(Date.now() - started).toBeLessThan(15_000);
      await pollUntil(() => open === 0, { timeoutMs: 10_000 });

      const bombed = await sendMessage(admin.client, generalId, { body: `http://${host}/bomb` });
      await ended(app, 11);
      const { message } = await sendMessage(admin.client, generalId, { body: `http://${host}/ok` });
      await ended(app, 12);
      expect((await read(admin.client, generalId, message.id)).linkPreview?.title).toBe("Fine");
      expect((await read(admin.client, generalId, bombed.message.id)).linkPreview).toBeNull();
    }, allowing(host));
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("edits there and back while a page is slow leave one preview, which survives a restart", async () => {
  const site = await startFakeSite();
  let answer = (): void => {};
  const after = new Promise<void>((resolve) => (answer = resolve));
  site.pages.set("/picture", PICTURE);
  site.pages.set("/a", { ...htmlPage(`<title>Page A</title><meta property="og:image" content="/picture">`), after });
  site.pages.set("/b", htmlPage("<title>Page B</title>"));
  const options = { ...allowing(site.host), dataDir: await mkdtemp(path.join(tmpdir(), "previews-")) };
  let app = await startApp(options);
  try {
    const { admin, alice, generalId } = await buildWorld(app, "mark");
    const { message } = await sendMessage(admin.client, generalId, { body: `${site.origin}/a` });
    await editMessage(admin.client, message.id, { body: `x ${site.origin}/b` });
    await pollUntil(async () => (await read(admin.client, generalId, message.id)).linkPreview?.title === "Page B");
    await editMessage(admin.client, message.id, { body: `y ${site.origin}/a` });
    await pollUntil(() => site.requests.filter((request) => request.path === "/a").length === 2);
    answer();
    await ended(app, 3);
    expect(outcomes(app).sort()).toEqual(["added", "added", "not_wanted"]);
    const preview = (await read(alice.client, generalId, message.id)).linkPreview!;
    expect(preview.title).toBe("Page A");

    const { port } = app;
    await app.stop();
    app = await startApp({ ...options, port });
    expect((await read(alice.client, generalId, message.id)).linkPreview).toEqual(preview);
    const picture = await alice.client.get(`/api/link-previews/${preview.id}`);
    expect(Buffer.from(picture.body).equals(Buffer.from(PICTURE.body))).toBe(true);
    await deleteMessage(admin.client, message.id);
    expect((await alice.client.get(`/api/link-previews/${preview.id}`)).status).toBe(404);
  } finally {
    await app.stop();
    await site.stop();
  }
});

test("a hostile card runs nothing and fits a phone, and leaves everyone's screen when it is taken off", async ({ page, browser }) => {
  const site = await startFakeSite();
  const title = `&lt;img src=x onerror=&quot;window.pwned=1&quot;&gt;${"W".repeat(170)}`;
  const description = `مرحبا &#x202e;abc ${"שלום ".repeat(40)}`;
  const meta = (name: string, content: string): string => `<meta property="og:${name}" content="${content}">`;
  site.pages.set("/picture", PICTURE);
  site.pages.set("/evil", htmlPage(meta("title", title) + meta("description", description) + meta("image", "/picture")));
  site.pages.set("/tall", { headers: { "content-type": "image/png" }, body: solidPng(20, 3000) });
  site.pages.set("/broken", htmlPage(`<title>No picture</title>${meta("image", "/404")}`));
  try {
    await withApp(async (app) => {
      const { admin, alice, generalId } = await buildWorld(app, "mark");
      const context = await browser.newContext({ viewport: { width: 320, height: 640 }, hasTouch: true, isMobile: true });
      const phone = await context.newPage();
      const screens = { desktop: page, phone };
      await signInThroughUi(page, app, admin.email, admin.password);
      await signInThroughUi(phone, app, alice.email, alice.password);
      for (const screen of Object.values(screens)) await waitForRealtimeConnected(screen);
      const ids: string[] = [];
      for (const name of ["evil", "tall", "broken"]) {
        ids.push((await sendMessage(admin.client, generalId, { body: `${name} ${site.origin}/${name}` })).message.id);
      }
      const evilCard = (screen: typeof page) => screen.locator(`[data-message-id="${ids[0]}"]`).getByTestId("link-preview");
      for (const [name, screen] of Object.entries(screens)) {
        await expect(screen.getByTestId("link-preview")).toHaveCount(3);
        await expect(evilCard(screen).locator(".link-preview-title")).toContainText("<img src=x onerror=");
        await evilCard(screen).scrollIntoViewIfNeeded();
        await expect.poll(() => evilCard(screen).locator("img").evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(1200);
        expect(await screen.evaluate(() => "pwned" in window)).toBe(false);
        expect(await horizontalOverflow(screen)).toBeLessThanOrEqual(0);
        for (const card of await screen.getByTestId("link-preview").all()) {
          const box = (await card.boundingBox())!;
          expect(box.x + box.width, name).toBeLessThanOrEqual(screen.viewportSize()!.width);
        }
        await screen.screenshot({ path: evidence(`previews/${name}.png`) });
      }
      // Only the author can take it off, and a phone that was away meanwhile learns of it.
      await expect(phone.getByRole("button", { name: /Remove preview/ })).toHaveCount(0);
      await context.setOffline(true);
      const message = page.locator(`[data-message-id="${ids[0]}"]`);
      await message.scrollIntoViewIfNeeded();
      await message.getByRole("button", { name: /Remove preview/ }).click();
      await expect(evilCard(page)).toHaveCount(0);
      await context.setOffline(false);
      await expect(evilCard(phone)).toHaveCount(0, { timeout: 40_000 });
      await context.close();
    }, allowing(site.host));
  } finally {
    await site.stop();
  }
});
