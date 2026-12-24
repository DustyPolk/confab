import { expect, test } from "@playwright/test";

import type { AuthSessionResponse } from "../../src/shared/api";
import { completeFirstRunSetup, joinViaInvite, sendDirectMessage, uniquePassword } from "../harness";
import { horizontalOverflow, signInThroughUi, waitForRealtimeConnected, withApp } from "./support";

/** Favorites on a phone, in Safari's engine. */

test("a DM and a Channel become Favorites from their own screens, and are on top of Home", async ({ page }) => {
  await withApp(async (app) => {
    const email = "phone-favorites@example.test";
    const password = uniquePassword("phone-favorites");
    const { client } = await completeFirstRunSetup(app, { email, password });
    const bob = await joinViaInvite(app, client, { handle: "bob", email: "bob@example.test", displayName: "Bartholomew Longname" });
    const { conversation: dm } = await sendDirectMessage(client, bob.response.json<AuthSessionResponse>().user.id, { body: "Hi" });
    await signInThroughUi(page, app, email, password);
    await page.goto(app.url(`/dm/${dm.id}`));
    await waitForRealtimeConnected(page);
    await page.getByRole("button", { name: "Add to favorites" }).tap();
    await expect(page.getByRole("button", { name: "Remove from favorites" })).toBeVisible();
    expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);
    const shots = process.env.CONFAB_FAVORITE_SHOTS;
    if (shots !== undefined) await page.screenshot({ path: `${shots}/fav-phone-dm.png` });

    await page.goto(app.url("/channels/general"));
    await page.getByRole("button", { name: /^Members/ }).tap();
    await page.locator(".channel-details").getByRole("button", { name: "Add to favorites" }).tap();
    await expect(page.locator(".channel-details").getByRole("button", { name: "Remove from favorites" })).toBeVisible();
    if (shots !== undefined) await page.screenshot({ path: `${shots}/fav-phone-channel.png` });

    await page.goto(app.url("/home"));
    const favorites = page.getByRole("navigation", { name: "Favorites" }).locator("li[data-conversation-id] .channel-link-label");
    await expect(favorites).toHaveText(["Bartholomew Longname", "general"]);
    if (shots !== undefined) await page.screenshot({ path: `${shots}/fav-phone-home.png` });
  });
});
