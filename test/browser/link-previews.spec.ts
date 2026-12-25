import { expect, test, type Page } from "@playwright/test";

import type { AuthSessionResponse } from "../../src/shared/api";
import { completeFirstRunSetup, joinViaInvite, sendMessage, uniquePassword } from "../harness";
import { htmlPage, solidPng, startFakeSite, type FakeSite } from "../harness/fake-site";
import { monitorPage, signInThroughUi, waitForRealtimeConnected, withApp } from "./support";

// The tests share what beforeAll starts, so they run in one worker.
test.describe.configure({ mode: "default" });

/** Set to a directory to keep pictures of the cards. */
const SHOTS = process.env.CONFAB_LINK_PREVIEW_SHOTS;

let site: FakeSite;
test.beforeAll(async () => {
  site = await startFakeSite();
  site.pages.set("/picture", { headers: { "content-type": "image/png" }, body: solidPng(1200, 630) });
  site.pages.set(
    "/recipe",
    htmlPage(`
      <meta property="og:title" content="Fish and chips for two">
      <meta property="og:description" content="${"Everything you need, and how to make them at home. ".repeat(5)}">
      <meta property="og:image" content="/picture">`),
  );
  site.pages.set("/words", htmlPage("<title>Only words</title>"));
});
test.afterAll(async () => {
  await site.stop();
});

const card = (page: Page, id: string) =>
  page.locator(`[data-message-id="${id}"]`).getByTestId("link-preview");

test("a pasted address becomes a link with a card, which its author can take off", async ({ page }) => {
  await withApp(
    async (app) => {
      const setup = await completeFirstRunSetup(app);
      const generalId = setup.response.json<AuthSessionResponse>().generalChannel.id;
      const password = uniquePassword("bob-links");
      const email = "bob-links@example.test";
      await joinViaInvite(app, setup.client, { email, handle: "bob", displayName: "Bob", password });
      for (let index = 0; index < 20; index += 1) {
        await sendMessage(setup.client, generalId, { body: `Earlier ${String(index)}` });
      }
      const problems = monitorPage(page, app, [401]);
      await signInThroughUi(page, app, email, password);
      await waitForRealtimeConnected(page);

      const url = `${site.origin}/recipe`;
      await page.getByLabel("Message text").fill(`Dinner? ${url}`);
      await page.keyboard.press("Enter");
      const mine = page.locator(".message-item").filter({ hasText: "Dinner?" });
      await expect(mine.getByTestId("message-link")).toHaveAttribute("href", url);
      const shown = mine.getByTestId("link-preview");
      const link = shown.getByRole("link", { name: /Fish and chips for two/ });
      await expect(link).toHaveAttribute("href", url);
      await expect(link).toHaveAttribute("rel", "noopener noreferrer nofollow");
      await expect(link).toContainText(site.host);
      const picture = shown.locator("img");
      await expect.poll(() => picture.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1200);
      const box = (await picture.boundingBox())!;
      expect(box.width / box.height).toBeCloseTo(1200 / 630, 1);
      // The card arrived after the Message, and the newest one still ends in view.
      await expect(shown).toBeInViewport({ ratio: 1 });

      const other = await sendMessage(setup.client, generalId, { body: `${site.origin}/words` });
      await expect(card(page, other.message.id)).toContainText("Only words");
      await expect(card(page, other.message.id)).toBeInViewport({ ratio: 1 });
      await expect(card(page, other.message.id).getByRole("button")).toHaveCount(0);
      if (SHOTS !== undefined) {
        await page.screenshot({ path: `${SHOTS}/desktop.png` });
      }

      await shown.getByRole("button", { name: `Remove preview of ${site.host}` }).click();
      await expect(shown).toHaveCount(0);
      await expect(mine.getByTestId("message-link")).toBeVisible();
      await page.reload();
      await expect(card(page, other.message.id)).toBeVisible();
      await expect(shown).toHaveCount(0);
      expect(problems).toEqual({ externalRequests: [], failedRequests: [], consoleErrors: [] });
    },
    { env: { LINK_PREVIEWS: "true", LINK_PREVIEW_EXTRA_HOSTS: site.host }, mail: {} },
  );
});
