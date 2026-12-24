import { expect, test } from "@playwright/test";

import { completeFirstRunSetup, uniquePassword } from "../harness";
import { horizontalOverflow, signInThroughUi, waitForRealtimeConnected, withApp } from "./support";

/** Polls on a phone, in Safari's engine. */

test("a Poll is made and answered on a phone", async ({ page }) => {
  await withApp(async (app) => {
    const email = "phone-poll@example.test";
    const password = uniquePassword("phone-poll");
    await completeFirstRunSetup(app, { email, password });
    await signInThroughUi(page, app, email, password);
    await waitForRealtimeConnected(page);

    const create = page.getByRole("button", { name: "Create poll" });
    await expect(create).toBeHidden();
    await page.getByRole("button", { name: /formatting/i }).tap();
    await create.tap();
    const dialog = page.getByTestId("poll-dialog");
    await dialog.getByLabel("Question").fill("Where do we meet?");
    await dialog.getByLabel("Choice 1").fill("At the long bridge by the old mill, behind the second car park");
    await dialog.getByLabel("Choice 2").fill("a".repeat(100));
    // Safari zooms in on a field with smaller text.
    for (const label of ["Question", "Choice 1"]) {
      const size = await dialog.getByLabel(label).evaluate((field) => parseFloat(getComputedStyle(field).fontSize));
      expect(size).toBeGreaterThanOrEqual(16);
    }
    expect(await horizontalOverflow(page)).toBe(0);
    if (process.env.CONFAB_POLL_SHOTS) await page.screenshot({ path: `${process.env.CONFAB_POLL_SHOTS}/phone-dialog.png`, animations: "disabled" });
    await dialog.getByRole("button", { name: "Send poll" }).tap();

    const poll = page.getByTestId("poll");
    const bridge = poll.getByRole("button", { name: /At the long bridge/ });
    await bridge.tap();
    await expect(bridge).toHaveAttribute("aria-pressed", "true");
    await expect(poll).toContainText("1 person voted");
    for (const button of [bridge, poll.getByRole("button", { name: "Show voters" })]) {
      expect((await button.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    }
    expect(await horizontalOverflow(page)).toBe(0);
    if (process.env.CONFAB_POLL_SHOTS) await page.screenshot({ path: `${process.env.CONFAB_POLL_SHOTS}/phone-poll.png`, animations: "disabled" });
  });
});
