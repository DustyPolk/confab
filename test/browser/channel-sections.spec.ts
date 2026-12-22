import { expect, test } from "@playwright/test";

import { completeFirstRunSetup, uniquePassword } from "../harness";
import { signInThroughUi, waitForRealtimeConnected, withApp } from "./support";

test("switching between Notes, Projects, and Whiteboards never waits for a list again", async ({
  page,
  context,
}) => {
  await withApp(async (app) => {
    const password = uniquePassword("sections-admin");
    await completeFirstRunSetup(app, {
      workspaceName: "Sections Browser",
      email: "sections-admin@example.test",
      handle: "dana",
      displayName: "Dana Admin",
      password,
    });
    // Slow enough that a list loaded again would show it.
    let listRequests = 0;
    await page.route(/\/api\/channels\/[^/]+\/(notes|projects|whiteboards)$/, async (route) => {
      listRequests += 1;
      await new Promise((resolve) => setTimeout(resolve, 600));
      await route.continue();
    });
    await signInThroughUi(page, app, "sections-admin@example.test", password);
    await waitForRealtimeConnected(page);
    const open = (name: string) => page.getByRole("link", { name, exact: true }).click();

    // The first visit loads all three. A slow load says so.
    await open("Notes");
    await expect(page.getByText("Loading notes…")).toBeVisible();
    await expect(page.getByText("No notes in #general yet")).toBeVisible();
    await expect.poll(() => listRequests).toBe(3);
    await open("Projects");
    await expect(page.getByText("No projects in #general yet")).toBeVisible();

    // Another tab adds a note while this one shows something else.
    const other = await context.newPage();
    await other.goto(page.url());
    await other.getByRole("link", { name: "Notes", exact: true }).click();
    await other.getByRole("textbox", { name: "New note name" }).fill("Launch plan");
    await other.keyboard.press("Enter");
    await expect(other.getByRole("textbox", { name: "Note text" })).toBeFocused();

    await page.evaluate(() => {
      const seen: string[] = [];
      Object.assign(window, { loadingSeen: seen });
      new MutationObserver(() => {
        for (const status of document.querySelectorAll('[role="status"]')) {
          if (/^Loading (notes|projects|whiteboards)/.test(status.textContent)) {
            seen.push(status.textContent);
          }
        }
      }).observe(document.body, { childList: true, subtree: true });
    });
    await open("Whiteboards");
    await expect(page.getByText("No whiteboards in #general yet")).toBeVisible();
    await open("Notes");
    await expect(page.getByRole("link", { name: "Launch plan" })).toBeVisible();
    await open("Messages");
    await expect(page.getByPlaceholder("Message #general")).toBeVisible();
    await open("Projects");
    await expect(page.getByText("No projects in #general yet")).toBeVisible();
    expect(
      await page.evaluate(() => (window as unknown as { loadingSeen: string[] }).loadingSeen),
    ).toEqual([]);
    expect(listRequests).toBe(3);
  });
});
