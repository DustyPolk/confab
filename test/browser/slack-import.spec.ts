import { expect, test, type Page } from "@playwright/test";

import { completeFirstRunSetup, uniquePassword } from "../harness";
import { makeZip } from "../harness/zip";
import { signInThroughUi, withApp } from "./support";

const shots = process.env.CONFAB_SLACK_SHOTS;
const BASE = "/api/admin/slack-imports";

test("what comes from Slack says so, wherever it shows", async ({ page }) => {
  await withApp(async (app) => {
    const password = uniquePassword("ada-slack");
    const { client: admin } = await completeFirstRunSetup(app, { email: "ada@example.test", displayName: "Ada", password });
    const post = async (path: string, json: object = {}) => {
      const response = await admin.post(`${BASE}${path}`, { json });
      expect(response.status, response.bodyText).toBe(200);
      return response.json<{ import: { id: string } }>();
    };
    const at = `/${(await post("", { source: "ab".repeat(32) })).import.id}`;
    await post(`${at}/people`, {
      people: [
        { key: "UADA", name: "Ada", email: "ada@example.test" },
        { key: "UGRACE", name: "Grace", email: null },
      ],
    });
    await post(`${at}/channels`, {
      channels: [{ key: "C1", name: "team", topic: null, created: 1_500_000_000, archived: false, members: ["UADA"] }],
    });
    const message = { threadTs: null, editedTs: null, reactions: [{ emoji: "👍", people: ["UGRACE"] }] };
    await post(`${at}/messages`, {
      channel: "C1",
      messages: [
        { ...message, ts: "1600000000.000000", author: "UADA", text: "Launch plan by Ada" },
        { ...message, ts: "1600000500.000000", author: "UGRACE", text: "Launch plan by Grace" },
        { ...message, ts: "1600000600.000000", author: "UGRACE", text: "Launch reply", threadTs: "1600000000.000000" },
      ],
    });
    await post(`${at}/publish`);

    await signInThroughUi(page, app, "ada@example.test", password);
    await page.goto(app.url("/channels/team"));
    const row = (text: string) => page.locator("li[data-message-id]").filter({ hasText: text });
    for (const name of ["Ada", "Grace"]) {
      await expect(row(`Launch plan by ${name}`).getByText("From Slack")).toBeVisible();
    }
    await expect(page.getByTestId("thread-last-reply")).not.toContainText("@");
    await expect(row("plan by Grace").getByRole("button", { name: /reaction, 1 person: Grace\./ })).toBeVisible();

    await page.locator("#message-composer-input").fill("Launch today");
    await page.keyboard.press("Enter");
    await expect(row("Launch today")).toBeVisible();
    await expect(row("Launch today").getByText("From Slack")).toHaveCount(0);
    if (shots !== undefined) await page.screenshot({ path: `${shots}/slack-channel.png`, animations: "disabled" });

    // Grace is nobody here, so there is nothing to open for them.
    await row("plan by Grace").getByText("Grace", { exact: true }).click({ button: "right" });
    await expect(page.getByRole("menuitem", { name: "Copy text" })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: /^(Message|Copy handle)/ })).toHaveCount(0);
    await page.keyboard.press("Escape");

    await page.goto(app.url("/search?q=launch"));
    const results = page.getByTestId("search-result-item");
    await expect(results).toHaveCount(4);
    await expect(results.getByText("From Slack", { exact: true })).toHaveCount(3);
    await expect(results.filter({ hasText: "by Grace" })).not.toContainText("@imp");
    await expect(results.filter({ hasText: "by Grace" })).toContainText("2020");
    await expect(results.filter({ hasText: "Launch reply" })).toContainText("Ada (From Slack): Launch plan");
    if (shots !== undefined) await page.screenshot({ path: `${shots}/slack-search.png`, animations: "disabled" });
  });
});

const section = (page: Page) => page.getByRole("region", { name: "Import from Slack" });
const choose = (page: Page, buffer: Buffer, name = "export.zip") =>
  page.getByLabel("Slack export file").setInputFiles({ name, mimeType: "application/zip", buffer });

/** 450 Messages in #general, which take three requests, and one in an archived Channel. */
const exportFile = makeZip({
  "users.json": [
    { id: "U1", name: "ada", profile: { real_name: "Ada", email: "ada@example.test" } },
    { id: "U2", name: "grace", profile: { real_name: "Grace" } },
  ],
  "channels.json": [
    { id: "C1", name: "general", created: 1500000000, members: ["U1", "U2"], topic: { value: "Everything" } },
    { id: "C2", name: "old-plans", created: 1500000000, is_archived: true, members: ["U2"] },
  ],
  "dms.json": [{ id: "D1", members: ["U1", "U2"] }],
  "general/2020-09-13.json": Array.from({ length: 450 }, (_, index) => ({
    type: "message",
    user: index % 2 === 0 ? "U1" : "U2",
    text: `*Old* note ${index} :tada:`,
    ts: `${1_600_000_000 + index}.000100`,
    ...(index === 449 && { reactions: [{ name: "+1", users: ["U2"] }] }),
  })),
  "old-plans/2020-09-13.json": [
    { type: "message", subtype: "channel_join", user: "U2", text: "joined", ts: "1600000000.000100" },
    { type: "message", user: "U2", text: "The plan", ts: "1600000001.000100" },
  ],
});

test("an Admin imports an export, goes on after an interruption, publishes it, and removes it", async ({ page }) => {
  await withApp(async (app) => {
    const password = uniquePassword("ada-slack");
    const { client: admin } = await completeFirstRunSetup(app, { email: "ada@example.test", displayName: "Ada", password });
    await signInThroughUi(page, app, "ada@example.test", password);
    await page.goto(app.url("/admin/workspace"));

    await choose(page, Buffer.from("hello"));
    await expect(section(page).getByRole("alert")).toHaveText("This is not a ZIP file, or it is incomplete.");
    await choose(page, exportFile);
    await expect(section(page)).toContainText("2 public channels, 451 messages, and 2 people");
    await expect(section(page)).toContainText("1 private channel or direct message in it won't be imported");
    await expect(section(page)).toContainText("1 notice such as");
    await expect(section(page).getByRole("alert")).toHaveCount(0);
    await section(page).scrollIntoViewIfNeeded();
    if (shots !== undefined) await section(page).screenshot({ path: `${shots}/slack-file.png`, animations: "disabled" });

    // The second part of the Messages never arrives, and the Admin stops.
    let parts = 0;
    await page.route("**/api/admin/slack-imports/*/messages", (route) => {
      parts += 1;
      return parts === 2 ? undefined : route.continue();
    });
    await section(page).getByRole("button", { name: "Import", exact: true }).click();
    await expect(section(page)).toContainText("200 of 451 messages. Keep this page open.");
    if (shots !== undefined) await section(page).screenshot({ path: `${shots}/slack-sending.png`, animations: "disabled" });
    await section(page).getByRole("button", { name: "Stop" }).click();
    const row = section(page).getByTestId("slack-import");
    await expect(row).toContainText("Not finished. Choose the same file again to go on.");
    await expect(row.getByRole("button", { name: "Publish" })).toHaveCount(0);
    await page.unrouteAll();

    // One answer is lost now, and nothing arrives twice.
    await page.reload();
    await expect(row).toContainText("200 messages");
    let lost = false;
    await page.route("**/api/admin/slack-imports/*/messages", async (route) => {
      if (lost) return route.continue();
      lost = true;
      await route.fetch();
      await route.abort();
    });
    await choose(page, exportFile);
    await section(page).getByRole("button", { name: "Import", exact: true }).click();
    await expect(row).toContainText("Ready to publish", { timeout: 15_000 });
    await expect(row).toContainText("2 channels, 451 messages. 1 of 2 people matched to members.");
    await row.getByText("Show channels").click();
    await expect(row).toContainText("#general-slack");
    if (shots !== undefined) await section(page).screenshot({ path: `${shots}/slack-ready.png`, animations: "disabled" });
    expect((await admin.get("/api/channels")).bodyText).not.toContain("general-slack");

    await row.getByRole("button", { name: "Publish" }).click();
    await expect(section(page).getByRole("status")).toHaveText("Published. Everyone can find the channels now.");
    await page.getByRole("link", { name: "general-slack" }).click();
    const last = page.locator("li[data-message-id]").last();
    await expect(last).toContainText("Old note 449 🎉");
    await expect(last.locator("strong", { hasText: "Old" })).toBeVisible();
    await expect(last.getByTestId("reaction-chip")).toContainText("👍");

    await page.goto(app.url("/admin/workspace"));
    await row.getByRole("button", { name: "Remove" }).click();
    await expect(row).toContainText("This is final.");
    await row.getByRole("button", { name: "Cancel" }).press("Enter");
    await row.getByRole("button", { name: "Remove" }).click();
    await row.getByRole("button", { name: "Remove import" }).click();
    await expect(section(page).getByRole("status")).toHaveText("The import is removed.");
    await expect(row).toHaveCount(0);
    await expect(page.getByRole("link", { name: "general-slack" })).toHaveCount(0);
  });
});
