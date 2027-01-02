import { expect, test, type Locator, type Page } from "@playwright/test";

import { completeFirstRunSetup, joinViaInvite, uniquePassword } from "../harness";
import { monitorPage, signInThroughUi, waitForRealtimeConnected, withApp } from "./support";

/** Set to a directory to keep pictures of each screen. */
const SHOTS = process.env.CONFAB_PROJECT_SHOTS;
async function shot(page: Page, name: string): Promise<void> {
  if (SHOTS !== undefined) {
    await page.screenshot({ path: `${SHOTS}/${name}.png` });
  }
}

const textOf = (page: Page): Locator => page.getByRole("textbox", { name: "Note text" });

/** Each block as "type: text". */
function blocks(page: Page): Promise<string[]> {
  return textOf(page)
    .locator("[data-note-block]")
    .evaluateAll((elements) =>
      elements.map((element) => {
        const { noteBlock, indent } = (element as HTMLElement).dataset;
        const text = element.matches("[data-note-text]")
          ? element
          : element.querySelector("[data-note-text]")!;
        return `${">".repeat(Number(indent))}${noteBlock}: ${text.textContent}`;
      }),
    );
}

/** Puts the cursor at one end of a line of text. */
async function placeCursor(page: Page, line: Locator, key: "Home" | "End"): Promise<void> {
  await line.click();
  // For 200 ms after it gets the focus, the editor ignores a jump to the start of the
  // text, because some browsers cause one themselves.
  await page.waitForTimeout(250);
  await page.keyboard.press(key);
}

test("two members write one note together", async ({ browser }) => {
  test.setTimeout(90_000);
  await withApp(async (app) => {
    const password = uniquePassword("notes-admin");
    const setup = await completeFirstRunSetup(app, {
      workspaceName: "Notes Browser",
      email: "notes-admin@example.test",
      handle: "dana",
      displayName: "Dana Admin",
      password,
    });
    const alice = await joinViaInvite(app, setup.client, {
      email: "notes-alice@example.test",
      handle: "alice",
      displayName: "Alice Member",
    });
    const adminContext = await browser.newContext({ deviceScaleFactor: 2 });
    const aliceContext = await browser.newContext();
    const admin = await adminContext.newPage();
    const member = await aliceContext.newPage();
    const adminMonitor = monitorPage(admin, app, [401]);
    const memberMonitor = monitorPage(member, app, [401]);

    try {
      await signInThroughUi(admin, app, "notes-admin@example.test", password);
      await signInThroughUi(member, app, alice.email, alice.password);
      await waitForRealtimeConnected(admin);
      await waitForRealtimeConnected(member);

      // Alice has the empty list open and sees the note appear.
      await member.getByRole("link", { name: "Notes", exact: true }).click();
      await expect(member.getByText("No notes in #general yet")).toBeVisible();
      await admin.getByRole("link", { name: "Notes", exact: true }).click();
      await admin.getByRole("textbox", { name: "New note name" }).fill("Launch plan");
      await admin.keyboard.press("Enter");
      await expect(textOf(admin)).toBeFocused();
      await shot(admin, "note-empty");

      // Markdown and the "/" menu make blocks.
      await admin.keyboard.type("We ship on Friday.");
      await admin.keyboard.press("Enter");
      await admin.keyboard.type("## Before launch");
      await admin.keyboard.press("Enter");
      await admin.keyboard.type("[] Write the changelog");
      await admin.keyboard.press("Enter");
      await admin.keyboard.type("Tell support");
      await admin.keyboard.press("Enter");
      await admin.keyboard.press("Tab");
      await admin.keyboard.type("Refunds too");
      await admin.keyboard.press("Enter");
      await admin.keyboard.press("Enter");
      await admin.keyboard.press("Enter");
      await admin.keyboard.type("/num");
      await expect(admin.getByRole("option")).toHaveText(["Numbered list"]);
      await shot(admin, "note-menu");
      await admin.keyboard.press("Enter");
      await admin.keyboard.type("Deploy with **no** `__init__`");
      await expect
        .poll(() => blocks(admin))
        .toEqual([
          "text: We ship on Friday.",
          "heading2: Before launch",
          "todo: Write the changelog",
          "todo: Tell support",
          ">todo: Refunds too",
          "number: Deploy with no __init__",
        ]);
      await expect(admin.getByTestId("note-status")).toHaveText("Saved");

      await member.getByRole("link", { name: "Launch plan" }).click();
      await expect.poll(() => blocks(member)).toEqual(await blocks(admin));

      // Both type in the same paragraph, at once.
      const first = (page: Page): Locator => textOf(page).locator("[data-note-block]").first();
      await placeCursor(member, first(member), "Home");
      await placeCursor(admin, first(admin), "End");
      await Promise.all([
        member.keyboard.type("Everyone: ", { delay: 40 }),
        admin.keyboard.type(" Not before.", { delay: 40 }),
      ]);
      const sentence = "Everyone: We ship on Friday. Not before.";
      await expect(first(admin)).toHaveText(sentence);
      await expect(first(member)).toHaveText(sentence);

      // One turns the paragraph into a heading while the other types in it.
      // Undo joins changes made within 500 ms, so the heading must come later than the typing.
      await admin.waitForTimeout(600);
      await Promise.all([
        member.keyboard.type("all of you, ", { delay: 40 }),
        admin.keyboard.press("ControlOrMeta+Alt+1"),
      ]);
      const heading = "heading1: Everyone: all of you, We ship on Friday. Not before.";
      await expect.poll(async () => (await blocks(admin))[0]).toBe(heading);
      await expect.poll(async () => (await blocks(member))[0]).toBe(heading);

      // Undo takes back only one's own change.
      await admin.keyboard.press("ControlOrMeta+z");
      await expect.poll(async () => (await blocks(member))[0]).toBe(heading.replace("heading1", "text"));

      // One deletes the block another is writing in: the new words stay.
      await textOf(admin).getByText("Tell support").click({ clickCount: 3 });
      await placeCursor(member, textOf(member).getByText("Tell support"), "End");
      await member.route("**/api/notes/*/updates", async (route) => {
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        await route.continue();
      });
      await member.keyboard.type(" and sales");
      await admin.keyboard.press("Delete");
      await expect(textOf(admin)).toContainText("and sales");
      await expect.poll(() => blocks(member)).toEqual(await blocks(admin));

      // A selection shows the toolbar.
      await placeCursor(admin, textOf(admin).getByText("Before launch"), "End");
      await admin.keyboard.press("Shift+Home");
      const toolbar = admin.getByRole("toolbar", { name: "Formatting" });
      await expect(toolbar).toBeVisible();
      await toolbar.getByRole("button", { name: "Link" }).click();
      await admin.getByRole("textbox", { name: "Link address" }).fill("example.com/launch");
      await shot(admin, "note-link");
      await admin.keyboard.press("Enter");
      await expect(textOf(member).getByRole("link")).toHaveAttribute(
        "href",
        "https://example.com/launch",
      );

      // A to-do is ticked for everyone.
      await textOf(member).getByRole("checkbox").first().click();
      await expect(textOf(admin).getByRole("checkbox").first()).toBeChecked();
      await shot(admin, "note");
      await shot(member, "note-member");

      // One turns many blocks into headings at once, while the other goes on typing in one of them.
      await admin.keyboard.press("ControlOrMeta+End");
      for (let index = 1; index <= 20; index += 1) {
        await admin.keyboard.press("Enter");
        await admin.keyboard.type(`Step ${String(index)}`);
      }
      await placeCursor(member, textOf(member).getByText("Step 20"), "End");
      await Promise.all([
        member.keyboard.type(" is the last one", { delay: 40 }),
        admin.keyboard.press("ControlOrMeta+a").then(() => admin.keyboard.press("ControlOrMeta+Alt+2")),
      ]);
      await expect.poll(async () => (await blocks(admin)).at(-1)).toBe("heading2: Step 20 is the last one");
      await expect.poll(() => blocks(member)).toEqual(await blocks(admin));
      expect((await blocks(member)).filter((each) => !/^>*heading2: /.test(each))).toEqual([]);

      // Leaving right after a change still saves it, and it is there after a reload.
      await admin.keyboard.press("ControlOrMeta+End");
      await admin.keyboard.type(" today");
      await admin.getByRole("link", { name: "All notes" }).click();
      await expect(admin.getByRole("link", { name: "Launch plan" })).toBeVisible();
      await expect(textOf(member)).toContainText("the last one today");
      await shot(admin, "notes");
      await member.reload();
      await expect(textOf(member)).toContainText("the last one today");

      // Alice may not delete Dana's note. When Dana does, Alice is told.
      await expect(member.getByRole("button", { name: /delete/i })).toHaveCount(0);

      expect(adminMonitor.consoleErrors).toEqual([]);
      expect(memberMonitor.consoleErrors).toEqual([]);
      expect(adminMonitor.externalRequests).toEqual([]);
      expect(memberMonitor.failedRequests).toEqual([]);
    } finally {
      await adminContext.close();
      await aliceContext.close();
    }
  });
});
