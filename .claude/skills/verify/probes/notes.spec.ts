/** Notes: whatever several people write in one at once, everybody ends up with the same text, and with all of it. */
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { expect, test, type Locator, type Page } from "@playwright/test";
import * as Y from "yjs";

import { BLOCK_NAME, NOTE_FIELD } from "../../src/shared/note-changes";
import { signInThroughUi, waitForRealtimeConnected, withApp } from "../browser/support";
import { startApp } from "../harness";
import { dice, writeTogether } from "../harness/note-writers";
import { buildWorld, createNote, evidence, NO_RATE_LIMITS, saveUpdates } from "./lib";

const textOf = (page: Page): Locator => page.getByRole("textbox", { name: "Note text" });

/** Each block: its type, its indent, and its text with the marks. */
const blocks = (page: Page): Promise<string[]> =>
  textOf(page).locator("[data-note-block]").evaluateAll((elements) =>
    elements.map((element) => {
      const text = element.matches("[data-note-text]") ? element : element.querySelector("[data-note-text]")!;
      return `${element.getAttribute("data-note-block")} ${element.getAttribute("data-indent")}: ${text.innerHTML}`;
    }),
  );

/** Blocks as a program would write them. */
const linesOf = (...lines: string[]): Y.XmlElement[] =>
  lines.map((line) => {
    const block = new Y.XmlElement(BLOCK_NAME);
    block.insert(0, [new Y.XmlText(line)]);
    return block;
  });

async function openNote(page: Page, name: string): Promise<void> {
  await page.getByRole("link", { name: "Notes", exact: true }).click();
  await page.getByRole("link", { name, exact: true }).click();
  await expect(textOf(page)).toBeVisible();
}

test("words that someone writes offline stay when their lines are removed meanwhile", async ({ page, context }) => {
  await withApp(async (app) => {
    const { admin, alice, generalId } = await buildWorld(app, "offline");
    const doc = new Y.Doc();
    const changes: Uint8Array[] = [];
    doc.on("update", (update: Uint8Array) => changes.push(update));
    const text = doc.getXmlFragment(NOTE_FIELD);
    text.insert(0, linesOf("first", "second", "third", "fourth"));
    const noteId = await createNote(admin.client, generalId, "Plan", changes.splice(0));
    await signInThroughUi(page, app, alice.email, alice.password);
    await waitForRealtimeConnected(page);
    await openNote(page, "Plan");
    await expect(textOf(page)).toHaveText("firstsecondthirdfourth");

    await context.setOffline(true);
    for (const line of ["second", "third"]) {
      await textOf(page).getByText(line).click();
      await page.keyboard.press("End");
      await page.keyboard.type(` and ${line} by Alice`);
    }
    await expect(textOf(page)).toHaveText("firstsecond and second by Alicethird and third by Alicefourth");
    text.delete(2);
    text.delete(1);
    for (let count = 0; count < 12; count += 1) text.insert(text.length, linesOf(`later ${count}`));
    await saveUpdates(admin.client, noteId, changes);
    await context.setOffline(false);

    const later = Array.from({ length: 12 }, (_, count) => `later ${count}`);
    const expected = ["first", " and second by Alice", " and third by Alice", "fourth", ...later].map((line) => `text 0: ${line}`);
    await expect.poll(() => blocks(page), { timeout: 40_000 }).toEqual(expected);
    await expect(page.getByTestId("note-status")).toHaveText("Saved", { timeout: 40_000 });
    await page.reload();
    await expect.poll(() => blocks(page)).toEqual(expected);
  }, { env: NO_RATE_LIMITS });
});

test("two people who press keys at random end up with the same Note", async ({ browser }) => {
  await withApp(async (app) => {
    const { admin, alice, generalId } = await buildWorld(app, "random");
    const doc = new Y.Doc();
    doc.getXmlFragment(NOTE_FIELD).insert(0, linesOf("first", "second", "third"));
    await createNote(admin.client, generalId, "Random", [Y.encodeStateAsUpdate(doc)]);
    const errors: string[] = [];
    const pages = await Promise.all([admin, alice].map(async ({ email, password }) => {
      const page = await (await browser.newContext()).newPage();
      page.on("pageerror", (error) => errors.push(String(error)));
      await signInThroughUi(page, app, email, password);
      await waitForRealtimeConnected(page);
      await openNote(page, "Random");
      // Each save takes a while, so both often write at one place without knowing.
      await page.route("**/api/notes/*/updates", async (route) => {
        await new Promise((resolve) => setTimeout(resolve, 1_200));
        await route.continue().catch(() => undefined);
      });
      return page;
    }));
    const pressed = await Promise.all(pages.map(async (page, person) => {
      const roll = dice(100 + person);
      const one = (...keys: string[]): string => keys[roll(keys.length)]!;
      const keys: string[] = [];
      await textOf(page).click();
      for (let count = 0; count < 160; count += 1) {
        const key = [
          () => one("hello ", "wörld ", "😀", "**b** ", "## "),
          () => one("Enter", "Backspace"),
          () => one("ArrowUp", "ArrowDown", "ControlOrMeta+Home", "ControlOrMeta+End"),
          () => one("Tab", "Shift+Tab", "ControlOrMeta+Alt+1", "ControlOrMeta+Alt+2"),
          () => one("ControlOrMeta+z", "ControlOrMeta+Shift+z"),
          () => one("Shift+Home", "Shift+ArrowUp", "ControlOrMeta+b", "Delete"),
        ][Math.max(0, roll(9) - 3)]!();
        keys.push(key);
        await (/^[A-Z]\w/.test(key) ? page.keyboard.press(key) : page.keyboard.type(key));
        // Now and then a pause, so that the other one's changes arrive between two keys.
        if (roll(12) === 0) await page.waitForTimeout(roll(600));
      }
      return keys;
    }));
    await expect(async () => {
      for (const page of pages) await expect(page.getByTestId("note-status")).toHaveText("Saved");
      expect(await blocks(pages[0]!)).toEqual(await blocks(pages[1]!));
    }).toPass({ timeout: 40_000 });
    const live = await blocks(pages[0]!);
    evidence("notes/random-keys.json", { pressed, live });
    for (const page of pages) {
      await page.reload();
      await expect.poll(() => blocks(page), { timeout: 20_000 }).toEqual(live);
    }
    expect(errors).toEqual([]);
  }, { env: NO_RATE_LIMITS });
});

test("Notes that the newest release wrote look the same in this source", async ({ page }) => {
  const release = (await import(path.join(process.env.VERIFY_BASE!, "test/harness/index.ts"))) as { startApp: typeof startApp };
  const dataDir = await mkdtemp(path.join(tmpdir(), "notes-"));
  const old = await release.startApp({ dataDir, env: NO_RATE_LIMITS });
  const { admin, generalId } = await buildWorld(old, "old");
  const names = ["one", "two", "three", "four"];
  for (const [index, name] of names.entries()) {
    await createNote(admin.client, generalId, name, writeTogether(index + 1, 120, { undo: index % 2 === 0 }).updates);
  }
  const look = async (): Promise<string[][]> => {
    const seen: string[][] = [];
    for (const name of names) {
      await openNote(page, name);
      seen.push(await blocks(page));
    }
    return seen;
  };
  await signInThroughUi(page, old, admin.email, admin.password);
  const before = await look();
  await old.stop();

  const app = await startApp({ dataDir, env: NO_RATE_LIMITS });
  await page.context().clearCookies();
  await signInThroughUi(page, app, admin.email, admin.password);
  const after = await look();
  await app.stop();
  evidence("notes/before-and-after.json", { before, after });
  expect(before.flat().length).toBeGreaterThan(8);
  expect(after).toEqual(before);
});
