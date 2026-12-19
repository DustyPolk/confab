import { mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { expect, test, type Page } from "@playwright/test";

import {
  completeFirstRunSetup,
  createChannel,
  joinViaInvite,
  sendMessage,
  sendReply,
  uniquePassword,
} from "../../test/harness";
import { ensureMobileNavOpen, openProfileDialog, withApp } from "../../test/browser/support";

const OUT = fileURLToPath(new URL("../../test-results/ui-polish", import.meta.url));
const THEMES = ["light", "dark"] as const;
const VIEWPORTS = [
  { name: "1280", width: 1280, height: 800 },
  { name: "390", width: 390, height: 844 },
] as const;

async function shot(page: Page, theme: string, vp: string, name: string): Promise<void> {
  await page.screenshot({ path: path.join(OUT, `${name}-${theme}-${vp}.png`) });
}

for (const theme of THEMES) {
  for (const vp of VIEWPORTS) {
    test(`ui shots ${theme} ${vp.name}`, async ({ page }) => {
      await mkdir(OUT, { recursive: true });
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.addInitScript((t) => window.localStorage.setItem("confab-theme", t), theme);
      await withApp(async (app) => {
        const password = uniquePassword("shots-admin");
        const setup = await completeFirstRunSetup(app, {
          workspaceName: "Northwind",
          email: "shots-admin@example.test",
          handle: "avery",
          displayName: "Avery Stone",
          password,
        });
        const bob = await joinViaInvite(app, setup.client, {
          email: "bob-shots@example.test",
          handle: "bob",
          displayName: "Bob Rivera",
        });
        const room = await createChannel(setup.client, { slug: "launch-plan", visibility: "public" });
        await bob.client.post(`/api/channels/${room.channel.id}/join`);
        const root = await sendMessage(bob.client, room.channel.id, {
          body: "Kickoff notes are up. **Please review** the rollout plan before Thursday, @avery.",
        });
        await sendMessage(setup.client, room.channel.id, {
          body: "Thanks, reading now. The `deploy` step needs a rollback note.",
        });
        await sendMessage(bob.client, room.channel.id, { body: "Added. Search for rollout to find it." });
        await sendReply(setup.client, room.channel.id, root.message.id, { body: "Looks good to me." });

        await page.goto(`${app.baseUrl}/signin`);
        await page.getByLabel("Email").waitFor();
        await shot(page, theme, vp.name, "01-sign-in");
        await page.getByLabel("Email").fill("shots-admin@example.test");
        await page.getByLabel("Password").fill(password);
        await page.getByRole("button", { name: "Sign in" }).click();
        await expect(page).toHaveURL(`${app.baseUrl}/`);

        await ensureMobileNavOpen(page);
        await page.getByRole("navigation", { name: "Channels" }).getByRole("link", { name: "#launch-plan" }).click();
        await expect(page.getByText("Kickoff notes are up.")).toBeVisible();
        await page.waitForTimeout(300);
        await shot(page, theme, vp.name, "02-channel");

        // Right-click menus: an own message (Edit and Delete offered) with the reaction submenu open,
        // then a sidebar Channel row with the Notifications submenu open.
        const ownMessage = page
          .getByRole("list", { name: "Messages" })
          .getByRole("listitem")
          .filter({ hasText: "Thanks, reading now" });
        // An open menu closes on scroll, so let any scroll-into-view settle before the click.
        await ownMessage.scrollIntoViewIfNeeded();
        await page.waitForTimeout(300);
        await ownMessage.getByTestId("message-body").click({ button: "right", position: { x: 20, y: 8 } });
        await page.getByRole("menuitem", { name: "Add reaction" }).hover();
        await expect(page.getByTestId("context-submenu")).toBeVisible();
        await page.waitForTimeout(250);
        await shot(page, theme, vp.name, "07-context-menu-message");
        await page.keyboard.press("Escape");
        await ensureMobileNavOpen(page);
        const channelRow = page
          .getByRole("navigation", { name: "Channels" })
          .getByRole("link", { name: "#launch-plan" });
        await channelRow.click({ button: "right" });
        await page.getByRole("menuitem", { name: "Notifications" }).hover();
        await expect(page.getByTestId("context-submenu")).toBeVisible();
        await page.waitForTimeout(250);
        await shot(page, theme, vp.name, "08-context-menu-sidebar");
        await page.keyboard.press("Escape");
        await page.getByRole("navigation", { name: "Channels" }).getByRole("link", { name: "#launch-plan" }).click();

        const item = page.getByRole("list", { name: "Messages" }).getByRole("listitem").filter({ hasText: "Kickoff notes" });
        await item.hover();
        await item.getByRole("button", { name: /Reply|thread/i }).first().click();
        await expect(page.getByRole("region", { name: "Thread", exact: true })).toBeVisible();
        await page.waitForTimeout(300);
        await shot(page, theme, vp.name, "03-thread");

        await page.goto(`${app.baseUrl}/search?q=rollout`);
        await expect(page.getByText(/rollout/i).first()).toBeVisible();
        await page.waitForTimeout(500);
        await shot(page, theme, vp.name, "04-search");
        await page.goto(`${app.baseUrl}/search?q=zzzznothing`);
        await page.waitForTimeout(600);
        await shot(page, theme, vp.name, "04b-search-empty");

        await page.goto(`${app.baseUrl}/`);
        await page.waitForTimeout(400);
        await openProfileDialog(page);
        await page.waitForTimeout(300);
        await shot(page, theme, vp.name, "05-profile");
        await page.keyboard.press("Escape");

        await page.keyboard.press("Control+k");
        await page.waitForTimeout(300);
        await shot(page, theme, vp.name, "06-quick-switcher");
      });
    });
  }
}
