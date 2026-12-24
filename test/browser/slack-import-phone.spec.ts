import { expect, test } from "@playwright/test";

import { completeFirstRunSetup, uniquePassword } from "../harness";
import { makeZip } from "../harness/zip";
import { horizontalOverflow, signInThroughUi, withApp } from "./support";

const shots = process.env.CONFAB_SLACK_SHOTS;

/** Importing from Slack on a phone, in Safari's engine. */

test("an export is imported and published on a phone", async ({ page }) => {
  await withApp(async (app) => {
    const password = uniquePassword("ada-slack");
    await completeFirstRunSetup(app, { email: "ada@example.test", displayName: "Ada", password });
    await signInThroughUi(page, app, "ada@example.test", password);
    await page.goto(app.url("/admin/workspace"));
    const name = "a-channel-with-a-name-that-is-as-long-as-slack-allows-it-to-be-which-is-80-chars";
    await page.getByLabel("Slack export file").setInputFiles({
      name: "export.zip",
      mimeType: "application/zip",
      buffer: makeZip({
        "channels.json": [{ id: "C1", name, created: 1500000000, members: [] }],
        "users.json": [{ id: "U1", name: "grace", profile: { real_name: "Grace" } }],
        [`${name}/2020-09-13.json`]: [{ type: "message", user: "U1", text: "Hello", ts: "1600000000.000100" }],
      }),
    });
    const section = page.getByRole("region", { name: "Import from Slack" });
    await expect(section).toContainText("1 public channel, 1 message, and 1 person.");
    await section.getByText("Show channels").tap();
    expect(await horizontalOverflow(page)).toBe(0);
    for (const button of await section.locator("button").all()) {
      expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    }
    if (shots !== undefined) await page.screenshot({ path: `${shots}/slack-phone-file.png`, animations: "disabled" });
    await section.getByRole("button", { name: "Import", exact: true }).tap();
    await section.getByRole("button", { name: "Publish" }).tap();
    await expect(section.getByRole("status")).toHaveText("Published. Everyone can find the channels now.");
    expect(await horizontalOverflow(page)).toBe(0);
    if (shots !== undefined) await page.screenshot({ path: `${shots}/slack-phone-done.png`, animations: "disabled" });
  });
});
