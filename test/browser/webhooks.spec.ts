import { expect, test, type Page } from "@playwright/test";

import {
  completeFirstRunSetup,
  createChannel,
  joinViaInvite,
  uniquePassword,
  type RunningApp,
} from "../harness";
import { clickMessageAction, signInThroughUi, waitForRealtimeConnected, withApp } from "./support";

const DANA = { email: "hooks-dana@example.test", password: uniquePassword("hooks-dana") };
const ALICE = { email: "hooks-alice@example.test", password: uniquePassword("hooks-alice") };

/** Dana, signed in on `page` and looking at #plans, where Alice is too. */
async function openPlans(page: Page, app: RunningApp) {
  const dana = (
    await completeFirstRunSetup(app, {
      ...DANA,
      workspaceName: "Webhooks",
      handle: "dana",
      displayName: "Dana Admin",
    })
  ).client;
  const alice = (
    await joinViaInvite(app, dana, { ...ALICE, handle: "alice", displayName: "Alice Member" })
  ).client;
  const { channel } = await createChannel(dana, { slug: "plans" });
  await alice.post(`/api/channels/${channel.id}/join`);
  await signInThroughUi(page, app, DANA.email, DANA.password);
  await page.goto(`${app.baseUrl}/channels/plans`);
  await waitForRealtimeConnected(page);
  return { dana, alice, channel };
}

async function openWebhooks(page: Page) {
  await page.getByRole("button", { name: "Channel options" }).click();
  await page.getByRole("menuitem", { name: "Webhooks" }).click();
  return page.getByRole("dialog", { name: /^Webhooks in #/ });
}

/** Posts like a script would, and returns the status. */
async function post(app: RunningApp, address: string, text: string): Promise<number> {
  const { pathname } = new URL(address);
  const response = await fetch(app.baseUrl + pathname, {
    method: "POST",
    body: JSON.stringify({ text }),
  });
  return response.status;
}

test("a Member adds a webhook, a script posts, and everyone can tell it from a person", async ({
  page,
  browser,
}) => {
  await withApp(async (app) => {
    await openPlans(page, app);
    const dialog = await openWebhooks(page);
    await dialog.getByRole("button", { name: "Add webhook" }).click();
    await expect(dialog.getByRole("alert")).toHaveText("Enter a name.");
    await dialog.getByLabel("Name of a new webhook").fill("Backups");
    await page.keyboard.press("Enter");
    const field = dialog.getByRole("textbox", { name: "Address of Backups" });
    await expect(field).toBeFocused();
    const address = await field.inputValue();
    expect(address).toContain("/api/hooks/hook_");
    await dialog.getByRole("button", { name: "Copy address" }).click();
    await expect(dialog.getByText("Copied to clipboard.")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);

    // The address is gone for good once the dialog closes.
    const again = await openWebhooks(page);
    await expect(again.getByRole("list", { name: "Webhooks" })).toContainText("Backups");
    await expect(again).not.toContainText("hook_");
    await expect(again.getByRole("textbox")).toHaveCount(1);
    await page.keyboard.press("Escape");

    expect(await post(app, address, "Backup **finished**")).toBe(200);
    const row = page.locator("li.message-item").filter({ hasText: "Backup finished" });
    await expect(row.locator(".message-head")).toContainText("BackupsWebhook");
    await expect(row.locator("strong")).toHaveText("finished");

    // The name of a webhook opens the Message's own menu, not a person's.
    await row.getByText("Backups", { exact: true }).click({ button: "right" });
    await expect(page.getByRole("menuitem", { name: "Copy text" })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Edit" })).toHaveCount(0);
    await page.getByRole("menuitem", { name: /^Pin/ }).click();
    await page.getByTestId("conversation-pins-toggle").click();
    await expect(page.getByTestId("pin-item")).toContainText("BackupsWebhook");

    await page.goto(`${app.baseUrl}/search?q=finished`);
    const found = page.getByTestId("search-result-item");
    await expect(found).toContainText("Webhook");
    await expect(found).not.toContainText("@whk");

    // Alice, who is no Admin and didn't add it, can delete what it posted.
    const other = await (await browser.newContext()).newPage();
    await signInThroughUi(other, app, ALICE.email, ALICE.password);
    await other.goto(`${app.baseUrl}/channels/plans`);
    const theirs = other.locator("li.message-item").filter({ hasText: "Backup finished" });
    await clickMessageAction(theirs, theirs.getByRole("button", { name: "Delete" }));
    await theirs.getByRole("button", { name: "Confirm delete", exact: true }).click();
    await expect(theirs).toHaveCount(0);
  });
});

test("a new address ends the old one, and a webhook stops when its maker leaves", async ({ page }) => {
  await withApp(async (app) => {
    const { alice, channel } = await openPlans(page, app);
    const added = await alice.post(`/api/channels/${channel.id}/webhooks`, {
      json: { name: "Monitoring" },
    });
    const { address } = added.json<{ address: string }>();

    let dialog = await openWebhooks(page);
    const row = dialog.getByRole("listitem").filter({ hasText: "Monitoring" });
    await expect(row).toContainText("Address made by Alice Member");
    await row.getByRole("button", { name: "New address for Monitoring" }).click();
    await expect(row.getByRole("button", { name: "Cancel" })).toBeFocused();
    expect(await post(app, address, "Still the old one")).toBe(200);
    await row.getByRole("button", { name: "Make new address" }).click();
    const field = dialog.getByRole("textbox", { name: "Address of Monitoring" });
    await expect(field).toBeFocused();
    await expect(row).toContainText("Address made by Dana Admin");
    expect(await post(app, address, "Too late")).toBe(404);
    expect(await post(app, await field.inputValue(), "The new one")).toBe(200);

    await row.getByRole("button", { name: "Delete Monitoring" }).click();
    await row.getByRole("button", { name: "Delete webhook" }).click();
    await expect(row).toHaveCount(0);
    await expect(field).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(page.getByText("The new one")).toBeVisible();

    await alice.post(`/api/channels/${channel.id}/webhooks`, { json: { name: "Alice's" } });
    await alice.post(`/api/channels/${channel.id}/leave`);
    dialog = await openWebhooks(page);
    await expect(dialog.getByRole("listitem")).toContainText(
      "Stopped, because Alice Member is no longer in this Channel.",
    );
    await dialog.getByRole("button", { name: "New address for Alice's" }).click();
    await expect(dialog.getByRole("listitem")).toContainText("Address made by Dana Admin");
  });
});

test("#general offers webhooks, and an archived Channel does not", async ({ page }) => {
  await withApp(async (app) => {
    const { dana, channel } = await openPlans(page, app);
    await dana.post(`/api/channels/${channel.id}/archive`);
    await page.getByRole("button", { name: "Channel options" }).click();
    await expect(page.getByRole("menuitem", { name: "Restore channel" })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Webhooks" })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await page.goto(app.baseUrl);
    await expect(await openWebhooks(page)).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveAccessibleName("Webhooks in #general");
  });
});
