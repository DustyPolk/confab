import { expect, test } from "@playwright/test";

import { completeFirstRunSetup, uniquePassword } from "../harness";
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
