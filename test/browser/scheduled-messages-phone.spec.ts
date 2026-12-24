import { expect, test } from "@playwright/test";

import { completeFirstRunSetup, uniquePassword } from "../harness";
import type { ScheduledMessageListResponse } from "../../src/shared/api";
import { horizontalOverflow, signInThroughUi, waitForRealtimeConnected, withApp } from "./support";

/** Scheduled messages on a phone, in Safari's engine. */

test("the clock is with the formatting buttons, and the list fits", async ({ page }) => {
  await withApp(async (app) => {
    const email = "phone-schedules@example.test";
    const password = uniquePassword("phone-schedules");
    const { client } = await completeFirstRunSetup(app, { email, password });
    const list = async () =>
      (await client.get("/api/scheduled-messages")).json<ScheduledMessageListResponse>().scheduledMessages;
    await signInThroughUi(page, app, email, password);
    await page.goto(app.url("/channels/general"));
    await waitForRealtimeConnected(page);
    const clock = page.getByRole("button", { name: "Schedule message" });
    const composer = page.locator("#message-composer-input");
    const items = page.getByTestId("scheduled-item");
    const notice = page.getByTestId("later-notice");

    await composer.fill("From the train");
    await expect(clock).toBeHidden();
    await page.getByRole("button", { name: "Formatting" }).tap();
    await clock.tap();
    await page.getByRole("menuitem", { name: "In 3 hours" }).tap();
    await expect(notice).toContainText("Scheduled for");
    expect(await list()).toHaveLength(1);

    // For a time of choice. Formatting stays open.
    await composer.fill("From the bus");
    await clock.tap();
    await page.getByRole("menuitem", { name: "Choose a date and time…" }).tap();
    const picker = page.getByRole("dialog", { name: "Schedule message" });
    expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);
    await picker.getByRole("button", { name: "Schedule" }).tap();
    await expect(picker).toHaveCount(0);
    await expect.poll(async () => (await list()).length).toBe(2);
    await expect(page.locator("[data-message-id]")).toHaveCount(0);

    await notice.getByRole("link", { name: "Open" }).tap();
    await expect(items).toHaveCount(2);
    expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);
    await items.first().getByRole("button", { name: /^Edit/ }).tap();
    await expect(page.getByTestId("scheduled-edit-dialog")).toBeVisible();
    expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);
  });
});
