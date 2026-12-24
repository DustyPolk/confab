/**
 * Scheduled messages when things happen at the same moment: twice at once, edited while they come due, access
 * that ends, a killed server. Each is sent once or not at all, and nobody else learns of it before.
 */
import { randomUUID } from "node:crypto";

import { expect, test, type Locator, type Page } from "@playwright/test";

import type { ScheduledMessage } from "../../src/shared/api";
import { connectRealtime, pollUntil, realtimeEventsOfType, sendDirectMessage, startApp, type HttpClient, type HttpResponse } from "../harness";
import { monitorPage, signInThroughUi, waitForRealtimeConnected, withApp } from "../browser/support";
import { allMessages, buildWorld, checkDatabase, evidence, NO_RATE_LIMITS, ok } from "./lib";

const PATH = "/api/scheduled-messages";
const at = (ms: number): string => new Date(Date.now() + ms).toISOString();
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const ask = (client: HttpClient, conversationId: string, body: string, sendAt: string, clientMessageId = randomUUID()): Promise<HttpResponse> =>
  client.post(PATH, { json: { conversationId, body, sendAt, clientMessageId } });
const schedule = async (...args: Parameters<typeof ask>): Promise<ScheduledMessage> =>
  ok(await ask(...args), 201).json<{ scheduledMessage: ScheduledMessage }>().scheduledMessage;
const list = async (client: HttpClient): Promise<ScheduledMessage[]> =>
  ok(await client.get(PATH)).json<{ scheduledMessages: ScheduledMessage[] }>().scheduledMessages;
const counts = async (client: HttpClient): Promise<{ waiting: number; failed: number }> => ok(await client.get(`${PATH}/counts`)).json();
const bodies = async (client: HttpClient, id: string): Promise<string[]> => (await allMessages(client, id)).map(({ body }) => body);
/** buildWorld leaves Alice one that waits for a day. */
const onlyTheWorldsOwnWaits = (alice: HttpClient): Promise<unknown> =>
  pollUntil(async () => (await counts(alice)).waiting === 1, { timeoutMs: 30_000 });

const composer = (page: Page) => page.locator("#message-composer-input");
const clock = (page: Page) => page.getByRole("button", { name: "Schedule message" });
const inOneHour = (page: Page) => page.getByRole("menuitem", { name: "In 1 hour" });
const items = (page: Page) => page.getByTestId("scheduled-item");

test("asked for, or sent early, ten times at once, it is sent once", async () => {
  await withApp(async (app) => {
    const { alice, mallory, generalId } = await buildWorld(app, "mark");
    const sendAt = at(3_600_000);
    const key = randomUUID();
    const asked = await Promise.all(Array.from({ length: 10 }, () => ask(alice.client, generalId, "Once", sendAt, key)));
    expect(asked.map(({ status }) => status).sort()).toEqual([...Array<number>(9).fill(200), 201]);
    const { id } = asked[0]!.json<{ scheduledMessage: ScheduledMessage }>().scheduledMessage;
    const sent = await Promise.all(Array.from({ length: 10 }, () => alice.client.post(`${PATH}/${id}/send`)));
    expect(sent.map(({ status }) => status).sort()).toEqual([200, ...Array<number>(9).fill(404)]);
    // The answer was lost, it was sent meanwhile, and the app asks again.
    await ask(alice.client, generalId, "Once", sendAt, key);
    expect((await list(alice.client)).filter(({ body }) => body === "Once")).toEqual([]);
    expect((await bodies(mallory.client, generalId)).filter((body) => body === "Once")).toHaveLength(1);
  }, { env: NO_RATE_LIMITS });
});

test("changed, deleted, or sent early at the moment it comes due, the answer is what happened", async () => {
  await withApp(async (app) => {
    const { alice, mallory, generalId } = await buildWorld(app, "mark");
    const due = at(4_000);
    const rows: ScheduledMessage[] = [];
    for (let i = 0; i < 21; i += 1) rows.push(await schedule(alice.client, generalId, `race ${i}`, due));
    // Spread over the moment that the alarm fires, so that some come before it and some after.
    const answers = await Promise.all(
      rows.map(async ({ id }, i) => {
        await wait(Date.parse(due) - Date.now() - 30 + i * 4);
        if (i % 3 === 0) return alice.client.patch(`${PATH}/${id}`, { json: { body: `edited ${i}` } });
        return i % 3 === 1 ? alice.client.delete(`${PATH}/${id}`) : alice.client.post(`${PATH}/${id}/send`);
      }),
    );
    await onlyTheWorldsOwnWaits(alice.client);
    const all = await bodies(mallory.client, generalId);
    for (const [i, { status }] of answers.entries()) {
      expect([200, 404]).toContain(status);
      const wanted = i % 3 === 1 && status === 200 ? [] : [i % 3 === 0 && status === 200 ? `edited ${i}` : `race ${i}`];
      expect(all.filter((body) => body === `race ${i}` || body === `edited ${i}`), `${["edit", "delete", "send"][i % 3]} answered ${status}`).toEqual(wanted);
    }
    console.log(`answers: ${answers.map(({ status }) => status).join(" ")}`);
  }, { env: NO_RATE_LIMITS });
});

test("one whose author or recipient is gone is not sent, and nobody else learns of it", async () => {
  await withApp(async (app) => {
    const { admin, alice, mallory, generalId, secret } = await buildWorld(app, "mark");
    const room = secret.conversationId!;
    ok(await alice.client.post(`/api/channels/${room}/members`, { json: { userId: mallory.id } }));
    const { message } = await sendDirectMessage(alice.client, mallory.id, { body: "hi" });
    const watcher = await connectRealtime(app, admin.client);
    const due = at(4_000);
    await schedule(mallory.client, room, "leak in room", due);
    await schedule(mallory.client, generalId, "leak in general", due);
    await schedule(alice.client, message.conversationId, "leak in dm", due);
    ok(await alice.client.delete(`/api/channels/${room}/members/${mallory.id}`));
    ok(await admin.client.patch(`/api/admin/members/${mallory.id}`, { json: { status: "deactivated" } }));
    await pollUntil(async () => (await counts(alice.client)).failed === 1, { timeoutMs: 30_000 });
    expect((await list(alice.client)).find(({ failure }) => failure !== null)).toMatchObject({ body: "leak in dm", failure: "no_recipient" });
    // All three were due at once. This one comes after them.
    await schedule(alice.client, generalId, "fence", at(1_000));
    await pollUntil(async () => (await bodies(admin.client, generalId)).includes("fence"), { timeoutMs: 30_000 });
    expect((await bodies(alice.client, room)).join()).not.toContain("leak");
    expect((await bodies(admin.client, generalId)).join()).not.toContain("leak");
    expect((await admin.client.get("/api/search?q=leak")).bodyText).not.toContain("leak in");
    expect(realtimeEventsOfType(watcher, "scheduled-messages.updated")).toEqual([]);
    expect(app.logs.combined.text).not.toContain("leak in");
    watcher.terminate();
  }, { env: NO_RATE_LIMITS });
});

test("a server killed five times while 90 come due sends each of them once", async () => {
  let app = await startApp({ keepDataDir: true, env: NO_RATE_LIMITS });
  try {
    const { alice, mallory, generalId } = await buildWorld(app, "mark");
    const { dataDir, port } = app;
    // Enough time to schedule all of them on a busy machine.
    const base = Date.now() + 12_000;
    for (let i = 0; i < 90; i += 1) {
      await schedule(i % 2 === 0 ? alice.client : mallory.client, generalId, `due ${i}`, new Date(base + (i % 30) * 100).toISOString());
    }
    await wait(base - Date.now() + 40);
    let killedWithSomeWaiting = 0;
    for (let round = 0; round < 5; round += 1) {
      app.process.kill("SIGKILL");
      await app.exited;
      await app.stop();
      app = await startApp({ dataDir, port, keepDataDir: true, env: NO_RATE_LIMITS });
      if ((await counts(alice.client)).waiting + (await counts(mallory.client)).waiting > 1) killedWithSomeWaiting += 1;
      await wait(15 + round * 10);
    }
    expect(killedWithSomeWaiting, "kills that came while some still waited; with none, this proves nothing").toBeGreaterThan(0);
    await onlyTheWorldsOwnWaits(alice.client);
    await pollUntil(async () => (await counts(mallory.client)).waiting === 0, { timeoutMs: 30_000 });
    const sent = (await bodies(alice.client, generalId)).filter((body) => body.startsWith("due ")).sort();
    await app.stop();
    expect(sent).toEqual(Array.from({ length: 90 }, (_, i) => `due ${i}`).sort());
    expect((await checkDatabase(dataDir)).problems).toEqual([]);
  } finally {
    await app.stop();
  }
});

test("a bot that waits for updates gets one that the alarm sends", async () => {
  await withApp(async (app) => {
    const { alice, secret } = await buildWorld(app, "mark");
    const made = ok(await alice.client.post("/api/bots", { json: { displayName: "Bot", handle: "helperbot", password: alice.password } }), 201).json<{
      key: string;
      bot: { id: string; handle: string };
    }>();
    ok(await alice.client.post(`/api/channels/${secret.channelId}/members`, { json: { userId: made.bot.id } }));
    const updates = async (json: object): Promise<string> => {
      const headers = { authorization: `Bearer ${made.key}`, "content-type": "application/json" };
      return (await fetch(app.url("/api/bot/updates"), { method: "POST", headers, body: JSON.stringify(json) })).text();
    };
    await updates({});
    const due = at(3_000);
    await schedule(alice.client, secret.conversationId!, `for you @${made.bot.handle}`, due);
    expect(await updates({ wait: 10 })).toContain("for you");
    expect(Date.now() - Date.parse(due), "ms after the chosen time; the wait ends 7 seconds after it").toBeLessThan(5_000);
  }, { env: NO_RATE_LIMITS });
});

test("the open list keeps up with 99 that come due at once, within the default limits", async ({ page }) => {
  await withApp(async (app) => {
    const { alice, mallory, generalId } = await buildWorld(app, "mark");
    const problems = monitorPage(page, app, [401]);
    await signInThroughUi(page, app, alice.email, alice.password);
    await waitForRealtimeConnected(page);
    const due = at(12_000);
    for (let i = 0; i < 99; i += 1) await schedule(alice.client, generalId, `bulk ${i}`, due);
    const refused: number[] = [];
    page.on("response", (response) => {
      if (response.url().includes(PATH) && response.status() !== 200) refused.push(response.status());
    });
    await page.goto(app.url("/scheduled"));
    await expect(items(page)).toHaveCount(100);
    await page.screenshot({ path: evidence("scheduled/list-100.png") });
    await expect(items(page)).toHaveCount(1, { timeout: 40_000 });
    expect(refused).toEqual([]);
    expect((await bodies(mallory.client, generalId)).filter((body) => body.startsWith("bulk"))).toHaveLength(99);
    expect(problems.consoleErrors).toEqual([]);
  });
});

test("two tabs schedule a draft once, a late edit changes nothing, and text survives a lost connection", async ({ page }) => {
  await withApp(async (app) => {
    const { alice, mallory, generalId } = await buildWorld(app, "mark");
    const second = await page.context().newPage();
    await signInThroughUi(page, app, alice.email, alice.password);
    await second.goto(app.url("/"));
    for (const tab of [page, second]) await waitForRealtimeConnected(tab);
    await composer(page).fill("From two tabs");
    await expect(composer(second)).toHaveValue("From two tabs");
    await clock(page).click();
    // The menu may be gone before the second click.
    await inOneHour(page).dblclick({ timeout: 5_000 }).catch(() => undefined);
    for (const tab of [page, second]) await expect(composer(tab)).toHaveValue("");
    expect((await list(alice.client)).filter(({ body }) => body === "From two tabs")).toHaveLength(1);

    await page.context().setOffline(true);
    await composer(page).fill("Written offline");
    if (await clock(page).isEnabled()) {
      await clock(page).click();
      await inOneHour(page).click();
      await expect(page.getByText("Could not reach the server")).toBeVisible();
    }
    await expect(composer(page)).toHaveValue("Written offline");
    await page.context().setOffline(false);
    await expect(clock(page)).toBeEnabled({ timeout: 40_000 });
    await clock(page).click();
    await inOneHour(page).click();
    await expect(composer(page)).toHaveValue("");
    expect((await list(alice.client)).filter(({ body }) => body === "Written offline")).toHaveLength(1);

    await schedule(alice.client, generalId, "Too late to edit", at(5_000));
    await page.goto(app.url("/scheduled"));
    await items(page).filter({ hasText: "Too late to edit" }).getByRole("button", { name: /^Edit/ }).click();
    const dialog = page.getByTestId("scheduled-edit-dialog");
    await dialog.getByLabel("Message").fill("My careful rewrite");
    await pollUntil(async () => (await bodies(mallory.client, generalId)).includes("Too late to edit"), { timeoutMs: 30_000 });
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(page.getByTestId("later-notice")).toBeVisible();
    await page.screenshot({ path: evidence("scheduled/late-edit.png") });
    expect((await bodies(mallory.client, generalId)).join()).not.toContain("rewrite");
  }, { env: NO_RATE_LIMITS });
});

/** The server stores it, and its answer never arrives. */
async function loseTheAnswer(page: Page, form: Locator): Promise<void> {
  await page.route(`**${PATH}`, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    await route.fetch();
    await route.abort();
  });
  const failed = page.waitForEvent("requestfailed", (request) => request.url().endsWith(PATH));
  await inAnHour(page, form);
  await failed;
  await expect(form.locator("textarea")).toBeEnabled();
  await page.unroute(`**${PATH}`);
}
async function inAnHour(page: Page, form: Locator): Promise<void> {
  await form.getByRole("button", { name: "Schedule message" }).click();
  await inOneHour(page).click();
}

test("tried again after a lost answer it is stored once, and written again later it is a new one", async ({ page }) => {
  await withApp(async (app) => {
    const { alice, secret } = await buildWorld(app, "mark");
    const named = async (body: string) => (await list(alice.client)).filter((row) => row.body === body);
    const again = page.getByText("has been sent or changed since");
    const draftMark = page.getByRole("img", { name: "Draft" });
    const go = (slug: string) => page.getByRole("link", { name: `#${slug}` }).click();
    await signInThroughUi(page, app, alice.email, alice.password);
    await page.goto(app.url(`/channels/mark-room?thread=${secret.rootMessageId}`));
    await waitForRealtimeConnected(page);
    const inChannel = page.locator("form", { has: composer(page) });
    const inThread = page.locator("form.thread-composer");
    const reply = inThread.locator("textarea");

    // A Thread and its Channel keep a try each, also with the same text.
    await reply.fill("Same words");
    await composer(page).fill("Same words");
    await loseTheAnswer(page, inThread);
    await loseTheAnswer(page, inChannel);
    await inAnHour(page, inThread);
    await expect(reply).toHaveValue("");
    await expect(composer(page)).toHaveValue("Same words");
    await inAnHour(page, inChannel);
    await expect(composer(page)).toHaveValue("");
    expect((await named("Same words")).map(({ thread }) => thread === null).sort()).toEqual([false, true]);

    // Changed since on the list: said once, and then a second one on purpose.
    await composer(page).fill("Edited since");
    await loseTheAnswer(page, inChannel);
    ok(await alice.client.patch(`${PATH}/${(await named("Edited since"))[0]!.id}`, { json: { body: "Edited to this" } }));
    await inAnHour(page, inChannel);
    await expect(again).toBeVisible();
    expect(await named("Edited since")).toHaveLength(0);
    await inAnHour(page, inChannel);
    await expect(composer(page)).toHaveValue("");
    expect([(await named("Edited since")).length, (await named("Edited to this")).length]).toEqual([1, 1]);

    // Emptied by another tab, with this one in the Channel and then elsewhere: the same words are new ones.
    const second = await page.context().newPage();
    await second.goto(app.url("/channels/mark-room"));
    await waitForRealtimeConnected(second);
    for (const [index, elsewhere] of [false, true].entries()) {
      await composer(page).fill("Every week");
      await loseTheAnswer(page, inChannel);
      await expect(composer(second)).toHaveValue("Every week");
      if (elsewhere) {
        await go("general");
        await expect(draftMark).toHaveCount(1);
      }
      await composer(second).fill("");
      if (elsewhere) {
        await expect(draftMark).toHaveCount(0);
        await go("mark-room");
      }
      await expect(composer(page)).toHaveValue("");
      await composer(page).fill("Every week");
      await inAnHour(page, inChannel);
      await expect(composer(page)).toHaveValue("");
      expect(await named("Every week")).toHaveLength(2 * (index + 1));
    }
  }, { env: NO_RATE_LIMITS });
});
