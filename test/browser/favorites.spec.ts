import { expect, test, type Page } from "@playwright/test";

import type { AuthSessionResponse } from "../../src/shared/api";
import {
  completeFirstRunSetup,
  createChannel,
  joinViaInvite,
  sendDirectMessage,
  sendMessage,
  uniquePassword,
  type RunningApp,
} from "../harness";
import { signInThroughUi, waitForRealtimeConnected, withApp } from "./support";

/** Favorites in the sidebar: from the row's menu and from the header, on two screens at once. */

const EMAIL = "admin-favorites@example.test";
const section = (page: Page, name: string) => page.getByRole("navigation", { name, exact: true });
const rows = (page: Page, name: string) => section(page, name).locator("li[data-conversation-id] .channel-link-label");

async function setUp(app: RunningApp) {
  const password = uniquePassword("admin-favorites");
  const { client: admin } = await completeFirstRunSetup(app, { email: EMAIL, password });
  const bob = await joinViaInvite(app, admin, { handle: "bob", email: "bob@example.test", displayName: "Bob" });
  const { conversation: dm } = await sendDirectMessage(admin, bob.response.json<AuthSessionResponse>().user.id, { body: "Hi" });
  const { channel } = await createChannel(admin, { slug: "plans", visibility: "private" });
  const userId = bob.response.json<AuthSessionResponse>().user.id;
  expect((await admin.post(`/api/channels/${channel.id}/members`, { json: { userId } })).ok).toBe(true);
  return { admin, bob: bob.client, password, dmId: dm.id, plansId: channel.id };
}

test("a Channel and a DM move to Favorites and back, on every screen of the Member", async ({ page, context }) => {
  await withApp(async (app) => {
    const { bob, password, dmId, plansId } = await setUp(app);
    await signInThroughUi(page, app, EMAIL, password);
    await waitForRealtimeConnected(page);
    await expect(section(page, "Favorites")).toHaveCount(0);
    const second = await context.newPage();
    await second.goto(app.url(`/dm/${dmId}`));
    await waitForRealtimeConnected(second);

    // From the menu of the row.
    await section(page, "Channels").getByRole("link", { name: "#plans" }).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Add to favorites" }).click();
    await expect(rows(page, "Favorites")).toHaveText(["plans"]);
    await expect(rows(page, "Channels")).toHaveText(["general"]);
    await expect(rows(second, "Favorites")).toHaveText(["plans"]);

    // From the header.
    await second.getByRole("button", { name: "Add to favorites" }).click();
    await expect(second.getByRole("button", { name: "Remove from favorites" })).toBeVisible();
    await expect(rows(page, "Favorites")).toHaveText(["plans", "Bob"]);
    await expect(page.getByText("No direct messages yet.")).toHaveCount(0);
    if (process.env.CONFAB_FAVORITE_SHOTS !== undefined) {
      await second.screenshot({ path: `${process.env.CONFAB_FAVORITE_SHOTS}/fav.png` });
    }

    // Unread counts and the Channel's own menu work as before.
    await sendMessage(bob, plansId, { body: "News" });
    await expect(section(page, "Favorites").getByTestId("conversation-unread-badge")).toHaveText("1");
    await page.reload();
    await expect(rows(page, "Favorites")).toHaveText(["plans", "Bob"]);
    await page.getByRole("button", { name: "Channels", exact: true }).click();
    await section(page, "Favorites").getByRole("link", { name: "#plans" }).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Leave channel" }).click();
    // It asks also while the Channels are folded away.
    const question = page.getByRole("group", { name: "Confirm leave channel" });
    await expect(question).toBeVisible();
    await question.getByRole("button", { name: "Cancel" }).click();

    await section(page, "Favorites").getByRole("link", { name: "#plans" }).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Remove from favorites" }).click();
    await expect(rows(page, "Favorites")).toHaveText(["Bob"]);
    await expect(rows(second, "Channels")).toHaveText(["general", "plans"]);

    // By keyboard the focus stays on the row when it moves.
    const plans = page.getByRole("link", { name: "#plans" });
    await page.getByRole("button", { name: "Channels", exact: true }).click();
    await plans.focus();
    for (const [item, name] of [["Add to favorites", "Favorites"], ["Remove from favorites", "Channels"]] as const) {
      await page.keyboard.press("Shift+F10");
      await page.keyboard.press(item[0]!.toLowerCase());
      await expect(page.getByRole("menuitem", { name: item })).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(rows(page, name)).toContainText(["plans"]);
      await expect(plans).toBeFocused();
    }

    // One that doesn't work changes nothing, and says so.
    await second.route("**/favorite", (route) => route.abort());
    await second.getByRole("button", { name: "Remove from favorites" }).click();
    await expect(second.getByTestId("later-notice")).toContainText("Could not reach the server");
    await expect(rows(second, "Favorites")).toHaveText(["Bob"]);
  });
});
