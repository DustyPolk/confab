import { expect, test, type Page } from "@playwright/test";

import type { AuthSessionResponse, Message } from "../../src/shared/api";
import { completeFirstRunSetup, joinViaInvite, uniquePassword } from "../harness";
import { signInThroughUi, waitForRealtimeConnected, withApp } from "./support";

/** Polls in the app: making one from the message box, voting in two browsers, and closing it. */

const shots = process.env.CONFAB_POLL_SHOTS;
const dialog = (page: Page) => page.getByTestId("poll-dialog");
const poll = (page: Page) => page.getByTestId("poll");
const choice = (page: Page, name: string) => poll(page).getByRole("button", { name });

test("a Poll is made from the message box, and everyone sees the votes until it closes", async ({ page, browser }) => {
  await withApp(async (app) => {
    const password = uniquePassword("ada-polls");
    const { client: admin, response } = await completeFirstRunSetup(app, { email: "ada@example.test", displayName: "Ada", password });
    const generalId = response.json<AuthSessionResponse>().generalChannel.id;
    const bobPassword = uniquePassword("bob-polls");
    await joinViaInvite(app, admin, { handle: "bob", email: "bob@example.test", displayName: "Bob", password: bobPassword });
    await signInThroughUi(page, app, "ada@example.test", password);
    await waitForRealtimeConnected(page);
    const bob = await (await browser.newContext()).newPage();
    await signInThroughUi(bob, app, "bob@example.test", bobPassword);
    await waitForRealtimeConnected(bob);

    const text = page.locator("#message-composer-input");
    await text.fill("Lunch on Friday?");
    await page.getByRole("button", { name: "Create poll" }).click();
    await expect(dialog(page).getByLabel("Question")).toHaveValue("Lunch on Friday?");
    await expect(dialog(page).getByRole("textbox", { name: "Choice 1" })).toBeFocused();
    await page.keyboard.type("Pizza");
    await page.keyboard.press("Enter");
    await expect(dialog(page).getByRole("alert")).toHaveText("Give 2 to 10 choices.");
    await expect(dialog(page).getByRole("textbox", { name: "Choice 2" })).toBeFocused();
    await page.keyboard.type("Soup");
    await dialog(page).getByRole("button", { name: "Add choice" }).click();
    await page.keyboard.type("Nothing");
    await dialog(page).getByRole("button", { name: "Add choice" }).click();
    await expect(dialog(page).getByRole("textbox", { name: "Choice 4" })).toBeFocused();
    await dialog(page).getByRole("button", { name: "Remove choice 3" }).click();
    await expect(dialog(page).getByRole("textbox", { name: "Choice 3" })).toHaveValue("");
    if (shots !== undefined) await page.screenshot({ path: `${shots}/poll-dialog.png`, animations: "disabled" });

    // The answer gets lost, and there is one Poll all the same.
    await page.route(`**/api/conversations/${generalId}/messages`, async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      await route.fetch();
      await route.abort();
    });
    await dialog(page).getByRole("button", { name: "Send poll" }).click();
    await expect(dialog(page)).toHaveCount(0);
    await expect(text).toHaveValue("");
    await expect(choice(bob, "Pizza")).toBeEnabled();
    await page.unroute(`**/api/conversations/${generalId}/messages`);
    await expect(poll(page)).toHaveCount(1);
    await expect(poll(bob)).toHaveCount(1);
    await expect(poll(page)).toContainText("No votes yet");

    await choice(bob, "Pizza").click();
    await expect(choice(page, "Pizza 1 vote")).toHaveAttribute("aria-pressed", "false");
    await expect(choice(bob, "Pizza 1 vote")).toHaveAttribute("aria-pressed", "true");
    await choice(bob, "Soup").click();
    // Voters show in the order they voted, so Ada waits until Bob's vote is in.
    await expect(choice(page, "Soup 1 vote")).toBeVisible();
    await choice(page, "Soup").click();
    for (const view of [page, bob]) {
      await expect(choice(view, "Pizza 0 votes")).toBeVisible();
      await expect(choice(view, "Soup 2 votes")).toHaveAttribute("aria-pressed", "true");
      await expect(poll(view)).toContainText("2 people voted");
    }
    await poll(page).getByRole("button", { name: "Show voters" }).click();
    await expect(poll(page)).toContainText("Bob, Ada");
    if (shots !== undefined) await page.screenshot({ path: `${shots}/poll-votes.png`, animations: "disabled" });

    // A refused vote is taken back.
    await bob.route("**/poll/vote", (route) => route.abort());
    await choice(bob, "Soup").click();
    await expect(poll(bob).getByRole("alert")).toBeVisible();
    await expect(choice(bob, "Soup 2 votes")).toHaveAttribute("aria-pressed", "true");
    await bob.unroute("**/poll/vote");
    // Taken back by its Member.
    await choice(bob, "Soup").click();
    await expect(choice(page, "Soup 1 vote")).toBeVisible();

    // Votes can't get another meaning.
    await page.getByText("Lunch on Friday?").hover();
    await expect(page.getByRole("button", { name: "Delete", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);
    await expect(poll(bob).getByRole("button", { name: "Close poll" })).toHaveCount(0);
    await poll(page).getByRole("button", { name: "Close poll" }).click();
    // Holding Enter on it would otherwise press this too.
    await expect(page.getByRole("button", { name: "Confirm close" })).not.toBeFocused();
    await poll(page).getByRole("button", { name: "Confirm close" }).click();
    for (const view of [page, bob]) {
      await expect(poll(view)).toContainText("Closed · 1 person voted");
      await expect(choice(view, "Soup 1 vote")).toBeDisabled();
    }
    await page.reload();
    await expect(poll(page)).toContainText("Closed · 1 person voted");
    const list = (await admin.get(`/api/conversations/${generalId}/messages`)).json<{ messages: Message[] }>();
    expect(list.messages.filter((message) => message.poll !== undefined)).toHaveLength(1);
    await bob.context().close();
  });
});

test("quick clicks in a Poll with several choices all count", async ({ page }) => {
  await withApp(async (app) => {
    const password = uniquePassword("ada-polls2");
    const { client, response } = await completeFirstRunSetup(app, { email: "ada@example.test", password });
    const generalId = response.json<AuthSessionResponse>().generalChannel.id;
    const sent = await client.post(`/api/conversations/${generalId}/messages`, {
      json: { body: "Which days?", clientMessageId: "days", poll: { options: ["Mon", "Tue", "Wed"], multiple: true } },
    });
    const { id } = sent.json<{ message: Message }>().message;
    await signInThroughUi(page, app, "ada@example.test", password);
    await waitForRealtimeConnected(page);
    await page.route("**/poll/vote", async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      await route.continue();
    });
    for (const day of ["Mon", "Tue", "Wed", "Mon"]) await choice(page, day).click();
    await expect(choice(page, "Wed 1 vote")).toHaveAttribute("aria-pressed", "true");
    await expect(poll(page)).toContainText("1 person voted");
    const votes = async () =>
      (await client.get(`/api/conversations/${generalId}/messages`))
        .json<{ messages: Message[] }>()
        .messages.find((message) => message.id === id)?.poll?.options.map(({ voters }) => voters.length);
    await expect.poll(votes).toEqual([0, 1, 1]);
    await expect(choice(page, "Mon 0 votes")).toBeVisible();
  });
});

test("a vote is the same beside its Thread without live updates, and a Poll leaves other text in the message box", async ({ page }) => {
  await withApp(async (app) => {
    const password = uniquePassword("ada-polls3");
    await completeFirstRunSetup(app, { email: "ada@example.test", password });
    await page.routeWebSocket(/\/ws(\?|$)/, (connection) => {
      const server = connection.connectToServer();
      server.onMessage((event) => {
        if (!String(event).includes("poll.updated")) connection.send(event);
      });
    });
    await signInThroughUi(page, app, "ada@example.test", password);
    await waitForRealtimeConnected(page);
    const text = page.locator("#message-composer-input");
    await text.fill("A long text that isn't finished");
    await page.getByRole("button", { name: "Create poll" }).click();
    await dialog(page).getByLabel("Question").fill("Which days?");
    await dialog(page).getByRole("textbox", { name: "Choice 1" }).fill("Mon");
    await dialog(page).getByRole("textbox", { name: "Choice 2" }).fill("Tue");
    await dialog(page).getByLabel("People can choose more than one").check();
    await dialog(page).getByRole("button", { name: "Send poll" }).click();
    await expect(choice(page, "Mon")).toBeEnabled();
    await expect(text).toHaveValue("A long text that isn't finished");

    await page.getByText("Which days?").hover();
    await page.getByRole("button", { name: "Reply", exact: true }).click();
    await expect(poll(page)).toHaveCount(2);
    await choice(page, "Mon").first().click();
    for (const place of [0, 1]) await expect(choice(page, "Mon 1 vote").nth(place)).toHaveAttribute("aria-pressed", "true");
    await choice(page, "Tue").last().click();
    for (const day of ["Mon", "Tue"]) await expect(choice(page, `${day} 1 vote`)).toHaveCount(2);
  });
});
