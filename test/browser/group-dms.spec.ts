import { expect, test, type Browser, type Page } from "@playwright/test";

import {
  completeFirstRunSetup,
  joinViaInvite,
  uniquePassword,
  type RunningApp,
} from "../harness";
import { monitorPage, signInThroughUi, waitForRealtimeConnected, withApp } from "./support";

interface Person {
  email: string;
  handle: string;
  displayName: string;
  password: string;
}

function person(handle: string, displayName: string): Person {
  return {
    email: `${handle}@example.test`,
    handle,
    displayName,
    password: uniquePassword(handle),
  };
}

/** An Admin called Ada, and Members Ben, Cleo, and Dan. */
async function createPeople(app: RunningApp) {
  const ada = person("ada-group", "Ada Group");
  const ben = person("ben-group", "Ben Group");
  const cleo = person("cleo-group", "Cleo Group");
  const dan = person("dan-group", "Dan Group");
  const setup = await completeFirstRunSetup(app, { workspaceName: "Group Workspace", ...ada });
  expect(setup.response.status).toBe(201);
  for (const member of [ben, cleo, dan]) {
    await joinViaInvite(app, setup.client, member);
  }
  return { ada, ben, cleo, dan };
}

async function openAs(browser: Browser, app: RunningApp, who: Person): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await signInThroughUi(page, app, who.email, who.password);
  await waitForRealtimeConnected(page);
  return page;
}

async function choose(page: Page, displayName: string): Promise<void> {
  await page.getByRole("region", { name: "Choose people" }).getByRole("combobox").fill(displayName);
  await page.getByRole("option", { name: new RegExp(displayName) }).click();
  await expect(
    page.getByTestId("new-dm-member-selected").filter({ hasText: displayName }),
  ).toBeVisible();
}

function groupLink(page: Page, name: string) {
  return page
    .getByRole("navigation", { name: "Direct messages" })
    .getByRole("link", { name: new RegExp(name) });
}

test("starts a group DM that only the people in it can see", async ({ page, browser }) => {
  test.setTimeout(90_000);
  await withApp(async (app) => {
    const { ada, ben, cleo, dan } = await createPeople(app);
    const benPage = await openAs(browser, app, ben);
    const cleoPage = await openAs(browser, app, cleo);
    const adaPage = await openAs(browser, app, ada);

    const monitor = monitorPage(page, app, [401]);
    await signInThroughUi(page, app, dan.email, dan.password);
    await waitForRealtimeConnected(page);
    await page.goto(`${app.baseUrl}/dm/new`);
    await choose(page, "Ben Group");
    const text = page.getByLabel("Message text");
    await text.fill("Lunch at noon?");

    // Taking back the only person keeps it too.
    await page.getByRole("button", { name: "Remove Ben Group" }).click();
    await expect(page.getByText("Choose someone to message")).toBeVisible();
    await expect(text).toBeHidden();
    await choose(page, "Ben Group");
    await expect(text).toHaveValue("Lunch at noon?");

    // Adding someone keeps what is already typed, and a chosen person isn't offered again.
    await choose(page, "Cleo Group");
    await expect(text).toHaveValue("Lunch at noon?");
    await page.getByRole("combobox", { name: "Add someone" }).fill("Group");
    await expect(page.getByRole("option")).toHaveCount(1);
    await page.getByRole("option", { name: /Ada Group/ }).click();
    await page.getByRole("button", { name: "Remove Ada Group" }).click();
    await expect(page.getByTestId("new-dm-member-selected")).toHaveCount(2);

    const composer = page.getByRole("region", { name: "New message to Ben Group, Cleo Group" });
    await expect(composer.getByLabel("Message text")).toHaveAttribute(
      "placeholder",
      "Message the group",
    );
    await composer.getByRole("button", { name: "Send" }).click();
    await expect(page).toHaveURL(/\/dm\/cnv_/);
    await expect(
      page.getByRole("main").getByRole("heading", { level: 2, name: "Ben Group, Cleo Group" }),
    ).toBeVisible();
    await expect(page).toHaveTitle(/^Direct message with Ben Group, Cleo Group ·/);

    // The others get it live, each named after the people they talk with.
    await expect(groupLink(benPage, "Cleo Group, Dan Group")).toBeVisible();
    await groupLink(benPage, "Cleo Group, Dan Group").click();
    const benMessages = benPage.getByRole("region", {
      name: "Messages with Cleo Group, Dan Group",
    });
    await expect(benMessages.getByText("Lunch at noon?")).toBeVisible();
    await benMessages.getByLabel("Message text").fill("Works for me");
    await benMessages.getByRole("button", { name: "Send" }).click();
    await expect(page.getByRole("main").getByText("Works for me")).toBeVisible();
    await groupLink(cleoPage, "Ben Group, Dan Group").click();
    await expect(cleoPage.getByRole("main").getByText("Works for me")).toBeVisible();

    // The list of people has everyone, and no way to change who is in it.
    await page.getByRole("button", { name: "People (3)" }).click();
    const people = page.getByTestId("group-people-panel");
    await expect(people.getByRole("listitem")).toHaveCount(3);
    await expect(people.getByRole("listitem").first()).toContainText("You");
    await expect(people.getByRole("button", { name: /Remove|Add/ })).toHaveCount(0);

    // An Admin who isn't in the group sees no trace of it, not even by its address.
    await expect(
      adaPage.getByRole("navigation", { name: "Direct messages" }).getByText(
        "No direct messages yet.",
      ),
    ).toBeVisible();
    await adaPage.goto(page.url());
    await expect(adaPage.getByText("Direct message unavailable")).toBeVisible();
    await expect(adaPage.getByText("Lunch at noon?")).toHaveCount(0);

    // The same people get the same group, whoever starts it and in any order.
    await cleoPage.goto(`${app.baseUrl}/dm/new`);
    await choose(cleoPage, "Dan Group");
    await choose(cleoPage, "Ben Group");
    await cleoPage.getByLabel("Message text").fill("Same group");
    await cleoPage.getByRole("button", { name: "Send" }).click();
    await expect(cleoPage).toHaveURL(page.url());
    await expect(page.getByRole("main").getByText("Same group")).toBeVisible();

    // Quick switcher finds the group by any of its people.
    await page.keyboard.press("Control+k");
    await page.getByRole("combobox", { name: /^Jump to/ }).fill("cleo");
    await expect(page.getByRole("option", { name: /Ben Group, Cleo Group/ })).toBeVisible();

    expect(monitor.failedRequests).toEqual([]);
    expect(monitor.consoleErrors).toEqual([]);
  });
});
