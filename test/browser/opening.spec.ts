import { expect, test, type Page } from "@playwright/test";

import {
  completeFirstRunSetup,
  createChannel,
  joinViaInvite,
  markConversationRead,
  markThreadRead,
  sendDirectMessage,
  sendMessage,
  sendReply,
  uniquePassword,
} from "../harness";
import type { AuthSessionResponse } from "../../src/shared/api";
import { holdRealtime, signInThroughUi, waitForRealtimeConnected, withApp } from "./support";

/** Opening Confab: one request, whatever the address, and nothing missed after its answer. */

const ADMIN = {
  workspaceName: "Opening",
  email: "ada-opening@example.test",
  handle: "ada-opening",
  displayName: "Ada Opening",
  password: uniquePassword("ada-opening"),
} as const;

/** The GET requests to the API from now on, without their query strings. */
function recordReads(page: Page): string[] {
  const reads: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (request.method() === "GET" && pathname.startsWith("/api/")) {
      reads.push(pathname);
    }
  });
  return reads;
}

test("every address of a Conversation opens with one request, and misses nothing after it", async ({ page }) => {
  await withApp(async (app) => {
    const { client: admin, response } = await completeFirstRunSetup(app, ADMIN);
    const generalId = response.json<AuthSessionResponse>().generalChannel.id;
    const bob = await joinViaInvite(app, admin, { handle: "bob-opening", displayName: "Bob Opening" });
    const { channel } = await createChannel(admin, { slug: "plans", visibility: "private" });
    const { message: root } = await sendMessage(admin, channel.id, { body: "the plan" });
    await sendReply(admin, channel.id, root.id, { body: "a reply to the plan" });
    const dm = await sendDirectMessage(admin, bob.response.json<AuthSessionResponse>().user.id, { body: "hello Bob" });
    await sendMessage(admin, generalId, { body: "hello everyone" });
    // All of it is read. Otherwise each page saves a read mark, and one that arrives while the next page
    // opens is a change since its opening answer, so that page is right to load everything again.
    for (const id of [generalId, channel.id, dm.conversation.id]) {
      await markConversationRead(admin, id);
    }
    await markThreadRead(admin, channel.id, root.id);

    const reads = recordReads(page);
    await signInThroughUi(page, app, ADMIN.email, ADMIN.password);
    await expect(page.getByText("hello everyone")).toBeVisible();
    await waitForRealtimeConnected(page);
    // One for the sign-in page, one for the first screen.
    expect(reads).toEqual(["/api/opening", "/api/opening"]);

    for (const [address, texts] of [
      ["/", ["hello everyone"]],
      ["/channels/plans", ["the plan"]],
      [`/channels/plans?message=${root.sequence}&thread=${root.id}`, ["the plan", "a reply to the plan"]],
      [`/dm/${dm.conversation.id}`, ["hello Bob"]],
    ] as const) {
      reads.length = 0;
      await page.goto(`${app.baseUrl}${address}`);
      for (const text of texts) {
        await expect(page.getByText(text, { exact: true }).last()).toBeVisible();
      }
      await waitForRealtimeConnected(page);
      expect(reads, address).toEqual(["/api/opening"]);
    }

    const connection = await holdRealtime(page);
    await page.goto(`${app.baseUrl}/channels/plans`);
    await connection.requested;
    await expect(page.getByText("the plan", { exact: true })).toBeVisible();
    await sendMessage(admin, channel.id, { body: "sent before the page was connected" });
    connection.release();
    await expect(page.getByText("sent before the page was connected")).toBeVisible();
  });
});

test("an address that can't be opened looks the same whether or not it exists", async ({ page }) => {
  await withApp(async (app) => {
    const { client: admin } = await completeFirstRunSetup(app, ADMIN);
    const bob = await joinViaInvite(app, admin, { handle: "bob-opening" });
    const { channel } = await createChannel(admin, { slug: "plans", visibility: "private" });
    await sendMessage(admin, channel.id, { body: "the plan" });
    await page.goto(`${app.baseUrl}/channels/plans`);
    await expect(page).toHaveURL(`${app.baseUrl}/signin`);
    await signInThroughUi(page, app, bob.email, bob.password);

    const shown: string[] = [];
    for (const slug of ["plans", "nosuch"]) {
      await page.goto(`${app.baseUrl}/channels/${slug}`);
      await expect(page.getByRole("heading", { level: 1, name: ADMIN.workspaceName })).toBeVisible();
      await waitForRealtimeConnected(page);
      const main = page.locator("main.shell-main");
      await expect(main).toContainText(/not|unavailable/i);
      shown.push((await main.innerText()).replaceAll(slug, "SLUG"));
    }
    expect(shown[0]).toBe(shown[1]);
  });
});
