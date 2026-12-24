/** Favorites: a Member's own list that ends where the server is, whatever order the answers come in. */
import { expect, test, type Page } from "@playwright/test";

import type { ConversationListResponse } from "../../src/shared/api";
import { controlRealtime, signInThroughUi, waitForRealtimeConnected, withApp } from "../browser/support";
import { connectRealtime, sendMessage, waitForRealtimeEvent, type HttpClient } from "../harness";
import { buildWorld, evidence, NO_RATE_LIMITS, ok } from "./lib";

const set = (client: HttpClient, id: string, favorite: boolean) =>
  client.put(`/api/conversations/${id}/favorite`, { json: { favorite } });
const favorites = async (client: HttpClient): Promise<string[]> =>
  ok(await client.get("/api/conversations"))
    .json<ConversationListResponse>()
    .conversations.filter(({ favoritedAt }) => favoritedAt !== null)
    .map(({ id }) => id);
const rows = (page: Page, name: string) =>
  page.getByRole("navigation", { name, exact: true }).locator("li[data-conversation-id] .channel-link-label");

test("an answer that comes late doesn't undo what another tab did since", async ({ page, context }) => {
  await withApp(async (app) => {
    const { alice } = await buildWorld(app, "mark");
    await signInThroughUi(page, app, alice.email, alice.password);
    const second = await context.newPage();
    for (const tab of [page, second]) {
      await tab.goto(app.url("/home"));
      await waitForRealtimeConnected(tab);
    }
    let answer = (): void => {};
    const held = new Promise<void>((resolve) => (answer = resolve));
    await page.route("**/favorite", async (route) => {
      const response = await route.fetch();
      await held;
      await route.fulfill({ response });
    });
    const shown = async (isFavorite: boolean) => {
      for (const tab of [page, second]) {
        await expect(tab.getByRole("button", { name: isFavorite ? "Remove from favorites" : "Add to favorites", exact: true })).toBeVisible();
        await expect(tab.getByRole("navigation", { name: "Favorites" })).toHaveCount(isFavorite ? 1 : 0);
      }
    };

    await page.getByRole("button", { name: "Add to favorites", exact: true }).click();
    await shown(true);
    await page.screenshot({ path: evidence("favorites/added.png") });
    await second.getByRole("button", { name: "Remove from favorites", exact: true }).click();
    await shown(false);
    const late = page.waitForResponse("**/favorite");
    answer();
    await (await late).finished();
    // Nothing says that the page has read the answer, so this gives it a moment.
    await page.waitForTimeout(300);
    await shown(false);
    expect(await favorites(alice.client)).toEqual([]);
  }, { env: NO_RATE_LIMITS });
});

test("nobody else learns of one, and it follows the access to its Conversation", async () => {
  await withApp(async (app) => {
    const { alice, mallory, admin, generalId, secret } = await buildWorld(app, "mark");
    const channelId = secret.channelId!;
    const others = [await connectRealtime(app, mallory.client), await connectRealtime(app, admin.client)];

    const atOnce = await Promise.all(Array.from({ length: 20 }, () => set(alice.client, generalId, true)));
    expect(new Set(atOnce.map((answer) => ok(answer).bodyText)).size).toBe(1);
    ok(await set(alice.client, channelId, true));
    const fence = await sendMessage(alice.client, generalId, { body: "fence" });
    for (const socket of others) {
      await waitForRealtimeEvent(socket, "message.created", (event) => JSON.stringify(event).includes(fence.message.id));
      expect(JSON.stringify(socket.messages)).not.toContain("favorite");
      socket.terminate();
    }
    for (const { client } of [mallory, admin]) expect(await favorites(client)).toEqual([]);

    const members = `/api/channels/${channelId}/members`;
    ok(await alice.client.post(members, { json: { userId: mallory.id } }));
    ok(await set(mallory.client, channelId, true));
    ok(await alice.client.delete(`${members}/${mallory.id}`));
    expect(await favorites(mallory.client)).toEqual([]);
    for (const favorite of [true, false]) ok(await set(mallory.client, channelId, favorite), 404);
    expect((await favorites(alice.client)).sort()).toEqual([generalId, channelId].sort());
  }, { env: NO_RATE_LIMITS });
});

test("a list that was asked for before the change doesn't undo it", async ({ page }) => {
  await withApp(async (app) => {
    const { alice, secret } = await buildWorld(app, "mark");
    const realtime = await controlRealtime(page);
    await signInThroughUi(page, app, alice.email, alice.password);
    await page.goto(app.url("/channels/mark-room"));
    await waitForRealtimeConnected(page);
    let answer = (): void => {};
    const held = new Promise<void>((resolve) => (answer = resolve));
    let asked = false;
    await page.route(/\/api\/conversations$/, async (route) => {
      const response = await route.fetch();
      asked = true;
      await held;
      await route.fulfill({ response });
    });
    await realtime.reconnect();
    await expect.poll(() => asked).toBe(true);
    await page.getByRole("button", { name: "Add to favorites", exact: true }).click();
    await expect(rows(page, "Favorites")).toHaveText(["mark-room"]);
    const late = page.waitForResponse(/\/api\/conversations$/);
    answer();
    await (await late).finished();
    // Nothing says that the page has read the answer, so this gives it a moment.
    await page.waitForTimeout(300);
    await expect(rows(page, "Favorites")).toHaveText(["mark-room"]);
    expect(await favorites(alice.client)).toEqual([secret.channelId]);
  }, { env: NO_RATE_LIMITS });
});

test("it leaves the sidebar live when access or the Channel ends, and comes back", async ({ page }) => {
  await withApp(async (app) => {
    const { alice, mallory, secret } = await buildWorld(app, "mark");
    const channel = `/api/channels/${secret.channelId}`;
    const add = async () => ok(await alice.client.post(`${channel}/members`, { json: { userId: mallory.id } }));
    await add();
    ok(await set(mallory.client, secret.channelId!, true));
    await signInThroughUi(page, app, mallory.email, mallory.password);
    await waitForRealtimeConnected(page);
    const shown = async (isShown: boolean) => {
      await expect(rows(page, "Favorites")).toHaveText(isShown ? ["mark-room"] : []);
      await expect(rows(page, "Channels")).toHaveText(["general"]);
    };
    await shown(true);
    ok(await alice.client.delete(`${channel}/members/${mallory.id}`));
    await shown(false);
    await add();
    await shown(true);
    ok(await alice.client.post(`${channel}/archive`, { json: {} }));
    await shown(false);
    ok(await alice.client.post(`${channel}/restore`, { json: {} }));
    await shown(true);
  }, { env: NO_RATE_LIMITS });
});
