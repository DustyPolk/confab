import { expect, test, type Locator, type Page } from "@playwright/test";

import type { AuthSessionResponse } from "../../src/shared/api";
import { NOTE_FORMAT, encodeUpdate } from "../../src/shared/notes";
import { completeFirstRunSetup, createChannel, joinViaInvite, sendMessage, uniquePassword } from "../harness";
import { htmlPage, solidPng, startFakeSite } from "../harness/fake-site";
import { at as idOf, nestedValues, piece, updateOf } from "../harness/note-writers";
import { horizontalOverflow, openProfileDialog, signInThroughUi, waitForRealtimeConnected, withApp } from "./support";

/**
 * What a person does on a phone, by touch, in Safari's engine. Runs in the
 * `phone` project only (see playwright.config.ts).
 *
 * An on-screen keyboard cannot be opened here. Safari 27.3 and later shrink the
 * page for it (`interactive-widget` in index.html), so a shorter page stands in.
 */

/** Taps where a finger would, so anything covering the target takes the tap instead. */
async function tap(page: Page, target: Locator): Promise<void> {
  await expect(target).toBeInViewport();
  const box = (await target.boundingBox())!;
  await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
}

async function expectFullWidth(page: Page): Promise<void> {
  expect(await horizontalOverflow(page)).toBe(0);
}

test("uses the whole app by touch on a phone", async ({ page }) => {
  test.setTimeout(90_000);
  await withApp(async (app) => {
    const password = uniquePassword("phone-admin");
    const setup = await completeFirstRunSetup(app, {
      workspaceName: "Phone",
      email: "phone-admin@example.test",
      handle: "dana",
      displayName: "Dana Admin",
      password,
    });
    const alice = await joinViaInvite(app, setup.client, {
      email: "phone-alice@example.test",
      handle: "alice",
      displayName: "Alice Member",
    });
    const general = setup.response.json<AuthSessionResponse>().generalChannel;
    for (let index = 1; index <= 20; index += 1) {
      await sendMessage(alice.client, general.id, { body: `Update ${index}` });
    }
    await signInThroughUi(page, app, "phone-admin@example.test", password);
    await waitForRealtimeConnected(page);
    const tabs = page.getByRole("navigation", { name: "Main" });
    const back = page.getByRole("link", { name: "Back" });
    const full = page.viewportSize()!;

    // Opening the keyboard moves one thing: the bottom edge.
    const composer = page.getByLabel("Message text");
    const last = page.getByRole("listitem").filter({ hasText: "Update 20" });
    const header = page.locator(".conversation-header");
    await expect(last).toBeInViewport({ ratio: 1 });
    const composerBox = page.locator(".slack-composer-box");
    const composerHeight = (await composerBox.boundingBox())!.height;
    const headerBox = await header.boundingBox();
    await tap(page, composer);
    await expect(composer).toBeFocused();
    await page.setViewportSize({ width: full.width, height: full.height - 300 });
    await expect(last).toBeInViewport({ ratio: 1 });
    expect(await header.boundingBox()).toEqual(headerBox);
    const typing = (await composerBox.boundingBox())!;
    expect(typing.height).toBe(composerHeight);
    expect(typing.y + typing.height).toBeLessThanOrEqual(full.height - 300);
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
    await composer.fill("From a phone");
    await tap(page, page.getByRole("button", { name: "Send" }));
    await expect(page.getByRole("listitem").filter({ hasText: "From a phone" })).toBeVisible();
    // The new line key goes on with a list.
    await tap(page, page.getByRole("button", { name: "Formatting" }));
    const bullets = page.getByRole("button", { name: "Bullet list" });
    await bullets.scrollIntoViewIfNeeded();
    await tap(page, bullets);
    await expect(composer).toBeFocused();
    await page.keyboard.type("milk");
    await page.keyboard.press("Enter");
    await page.keyboard.type("eggs");
    await expect(composer).toHaveValue("- milk\n- eggs");
    await tap(page, page.getByRole("button", { name: "Send" }));
    await expect(page.locator(".message-list ul > li")).toHaveText(["milk", "eggs"]);
    await tap(page, page.getByRole("button", { name: "Formatting" }));
    // The keyboard closes when a menu takes the focus, and the menu must stay.
    await tap(page, last.getByRole("button", { name: "Message actions" }));
    await page.setViewportSize(full);
    await expect(page.getByRole("menuitem", { name: "Reply in thread" })).toBeVisible();
    await tap(page, page.getByRole("menuitem", { name: "Reply in thread" }));
    await tap(page, page.getByTestId("thread-panel").getByRole("button", { name: /Close/ }));

    // Home, the tabs, and the way back.
    await tap(page, back);
    await expect(page).toHaveURL(`${app.baseUrl}/home`);
    await tap(page, tabs.getByRole("link", { name: "Mentions" }));
    await expect(page.getByRole("heading", { name: "Mentions" })).toBeVisible();
    await tap(page, tabs.getByRole("link", { name: "Search" }));
    await expect(page.getByTestId("search-query-input")).toBeVisible();
    await tap(page, tabs.getByRole("button", { name: "You" }));
    // The menu is taller than a small phone, so it scrolls.
    const notifications = page.getByRole("menuitem", { name: "Notifications", exact: true });
    await notifications.scrollIntoViewIfNeeded();
    await tap(page, notifications);
    await expect(page.getByTestId("push-setting")).toBeInViewport();
    // Where else this Member is signed in, and ending it.
    const lost = app.client({
      defaultHeaders: {
        "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0",
      },
    });
    const lostSignIn = await lost.post("/api/auth/login", {
      json: { email: "phone-admin@example.test", password },
    });
    expect(lostSignIn.status).toBe(200);
    await tap(page, page.getByRole("tab", { name: "Devices" }));
    const devices = page.getByRole("list", { name: "Signed-in devices" }).getByRole("listitem");
    await expect(devices).toHaveCount(3);
    await expect(devices.first()).toContainText("Safari on iPhone");
    await expect(devices.first()).toContainText("This device");
    await expectFullWidth(page);
    for (const tab of await page.getByRole("tab").all()) {
      await expect(tab).toBeInViewport({ ratio: 1 });
    }
    await tap(page, page.getByRole("button", { name: "Sign out Firefox on Windows" }));
    await expect(devices).toHaveCount(2);
    expect((await lost.get("/api/auth/me")).status).toBe(401);
    await tap(page, page.getByRole("button", { name: "Close" }));
    await tap(page, tabs.getByRole("button", { name: "You" }));
    await page.getByRole("menuitem", { name: "Members" }).scrollIntoViewIfNeeded();
    await tap(page, page.getByRole("menuitem", { name: "Members" }));
    await expect(page.getByRole("heading", { name: "Members", exact: true })).toBeVisible();
    await tap(page, back);
    await expect(page).toHaveURL(`${app.baseUrl}/search`);
    await tap(page, tabs.getByRole("link", { name: "Home" }));
    await tap(page, page.getByRole("link", { name: "#general" }));
    await expect(last).toBeVisible();

    // A Project, from the tab to a changed Task.
    await tap(page, page.getByRole("link", { name: "Projects", exact: true }));
    await tap(page, page.getByRole("button", { name: "New project" }));
    await expect(page.getByRole("textbox", { name: "New project name" })).toBeFocused();
    await page.getByRole("textbox", { name: "New project name" }).fill("Relaunch");
    await tap(page, page.getByRole("button", { name: "Create" }));
    const project = page.getByTestId("project-view");
    await expect(project.getByRole("heading", { name: "Relaunch" })).toBeVisible();
    const newTask = page.getByRole("textbox", { name: "Add a task to To do" });
    for (const title of ["Write copy", "Pick a font"]) {
      await newTask.fill(title);
      await tap(page, page.getByRole("button", { name: "Add", exact: true }));
      await expect(page.getByTestId("task-row").filter({ hasText: title })).toBeVisible();
    }
    await expectFullWidth(page);
    for (const row of await page.getByTestId("task-row").all()) {
      const box = (await row.boundingBox())!;
      expect(box.x + box.width).toBeLessThanOrEqual(full.width);
    }
    await tap(page, page.getByRole("button", { name: "Status of Write copy: To do" }));
    const popup = page.locator(".property-popup");
    // It slides up from the bottom edge.
    await expect
      .poll(async () => {
        const { x, y, width, height } = (await popup.boundingBox())!;
        return [x, width, Math.round(y + height)];
      })
      .toEqual([0, full.width, full.height]);
    await tap(page, page.getByRole("option", { name: "Blocked" }));
    await expect(page.getByRole("button", { name: "Status of Write copy: Blocked" })).toBeVisible();

    await tap(page, page.getByRole("button", { name: "Pick a font", exact: true }));
    const task = page.getByRole("dialog", { name: "Pick a font" });
    await tap(page, task.getByRole("button", { name: "Due: None" }));
    await tap(page, page.locator(".calendar-day[data-today]"));
    await expect(task.getByRole("button", { name: /^Due: (?!None)/ })).toBeVisible();
    await tap(page, task.getByRole("button", { name: "Close" }));

    // Playwright can only tap in WebKit, so these touches go straight to the page.
    await tap(page, page.getByRole("button", { name: "Board" }));
    const board = page.locator(".task-board");
    await tap(page, page.getByRole("button", { name: "Move Pick a font: To do" }));
    await expect(popup).toBeInViewport({ ratio: 1 });
    await tap(page, page.getByRole("option", { name: "Done" }));
    const done = page.getByRole("region", { name: "Done" });
    await expect(done.getByTestId("task-card")).toHaveText([/Pick a font/]);
    await expect(page.getByTestId("task-page")).toHaveCount(0);
    // The round button adds to the column on the screen.
    await board.evaluate((element) => element.scrollTo(element.scrollWidth, 0));
    await expect(done).toBeInViewport({ ratio: 0.9 });
    await tap(page, page.getByRole("button", { name: "New task" }));
    await expect(done.getByRole("textbox")).toBeFocused();
    await done.getByRole("textbox").blur();
    await tap(page, page.getByRole("button", { name: "Move Pick a font: Done" }));
    await tap(page, page.getByRole("option", { name: "To do" }));
    await board.evaluate((element) => element.scrollTo(0, 0));
    await expect(page.getByRole("region", { name: "To do" })).toBeInViewport({ ratio: 0.9 });

    const card = page.getByTestId("task-card").filter({ hasText: "Pick a font" });
    const from = (await card.boundingBox())!;
    const touch = (type: string, x: number, y: number): Promise<void> =>
      card.evaluate(
        (element, at) => {
          const point = { identifier: 1, target: element, clientX: at.x, clientY: at.y };
          const touches = at.type === "touchend" ? [] : [point];
          element.dispatchEvent(
            Object.assign(new Event(at.type, { bubbles: true, cancelable: true }), {
              touches,
              targetTouches: touches,
              changedTouches: [point],
            }),
          );
        },
        { type, x, y },
      );
    await touch("touchstart", from.x + 40, from.y + 15);
    await expect(page.locator(".task-card--held")).toBeVisible();
    const inProgress = page.getByRole("region", { name: "In progress" });
    await touch("touchmove", full.width - 5, from.y + 15);
    await expect
      .poll(async () => (await inProgress.boundingBox())!.x, { intervals: [20] })
      .toBeLessThan(150);
    await touch("touchmove", full.width / 2, from.y + 15);
    await touch("touchend", full.width / 2, from.y + 15);
    await expect(inProgress.getByTestId("task-card")).toHaveText([/Pick a font/]);

    await tap(page, page.getByRole("button", { name: "Charts" }));
    await tap(page, page.getByRole("button", { name: "New chart" }));
    await expect(popup).toBeInViewport({ ratio: 1 });
    await expectFullWidth(page);
    await page.keyboard.press("Escape");

    // A whiteboard, from the tab to a saved shape and back in.
    await tap(page, page.getByRole("link", { name: "All projects" }));
    await tap(page, page.getByRole("link", { name: "Whiteboards", exact: true }));
    await page.getByRole("textbox", { name: "New whiteboard name" }).fill("Sketch");
    await tap(page, page.getByRole("button", { name: "Create" }));
    const canvas = page.locator("canvas.interactive");
    await expect(canvas).toBeVisible();
    await tap(page, page.locator("label:has([data-testid='toolbar-rectangle'])"));
    const drawing = (await canvas.boundingBox())!;
    expect(drawing).toEqual({ x: 0, y: 0, ...full });
    const at = { x: drawing.x + 120, y: drawing.y + 200 };
    await page.mouse.move(at.x, at.y);
    await page.mouse.down();
    await page.mouse.move(at.x + 90, at.y + 60, { steps: 5 });
    await page.mouse.up();
    const whiteboardId = new URL(page.url()).pathname.split("/").at(-1)!;
    await expect
      .poll(async () => {
        const saved = await setup.client.get(`/api/whiteboards/${whiteboardId}`);
        return saved.json<{ elements: { type: string }[] }>().elements.map(({ type }) => type);
      })
      .toEqual(["rectangle"]);
    await expectFullWidth(page);
    await tap(page, page.getByRole("link", { name: "All whiteboards" }));
    await tap(page, page.getByRole("link", { name: "Sketch" }));
    await expect(canvas).toBeVisible();

    // A note, written with the toolbar that sits on the keyboard.
    await tap(page, page.getByRole("link", { name: "All whiteboards" }));
    await tap(page, page.getByRole("link", { name: "Notes", exact: true }));
    await page.getByRole("textbox", { name: "New note name" }).fill("Packing");
    await tap(page, page.getByRole("button", { name: "Create" }));
    const text = page.getByRole("textbox", { name: "Note text" });
    const formatting = page.getByRole("toolbar", { name: "Formatting" });
    await expect(text).toBeVisible();
    await expect(formatting).toBeHidden();
    await tap(page, text.locator("[data-note-block]"));
    await expect(text).toBeFocused();
    await page.setViewportSize({ width: full.width, height: full.height - 300 });
    await expect(tabs).toBeHidden();
    await tap(page, formatting.getByRole("button", { name: "To-do list" }));
    await expect(text).toBeFocused();
    for (let index = 1; index <= 15; index += 1) {
      await page.keyboard.type(`Thing ${index}`);
      await page.keyboard.press("Enter");
    }
    await page.keyboard.type("Charger");
    const charger = text.locator("[data-note-block]").filter({ hasText: "Charger" });
    await expect(charger).toBeInViewport({ ratio: 1 });
    const bar = (await formatting.boundingBox())!;
    expect(bar.y + bar.height).toBeLessThanOrEqual(full.height - 300);
    const line = (await charger.boundingBox())!;
    expect(line.y + line.height).toBeLessThanOrEqual(bar.y);
    await tap(page, charger.getByRole("checkbox"));
    await expect(charger.getByRole("checkbox")).toBeChecked();
    await expect(text).toBeFocused();
    await expectFullWidth(page);
    await expect(page.getByTestId("note-status")).toHaveText("Saved");
    await page.setViewportSize(full);
    // Alice's program saves values that are 50,000 levels deep. The note still opens.
    const noteId = new URL(page.url()).pathname.split("/").at(-1)!;
    const deep = nestedValues(50_000).map((content, index) =>
      piece(idOf(1, index), content, index === 0 ? { parent: "text" } : { left: idOf(1, index - 1) }),
    );
    const saved = await alice.client.post(`/api/notes/${noteId}/updates`, {
      json: { format: NOTE_FORMAT, update: encodeUpdate(updateOf(deep)) },
    });
    expect(saved.status).toBe(200);
    await tap(page, page.getByRole("link", { name: "All notes" }));
    await tap(page, page.getByRole("link", { name: "Packing" }));
    await expect(charger.getByRole("checkbox")).toBeChecked();
    await tap(page, page.getByRole("button", { name: "Packing" }));
    await tap(page, page.getByRole("menuitem", { name: "Delete note" }));
    await tap(page, page.getByRole("button", { name: "Delete note" }));
    await expect(page.getByText("No notes in #general yet")).toBeVisible();
  });
});

test("alerts a whole Channel from a phone after asking", async ({ page }) => {
  await withApp(async (app) => {
    const password = uniquePassword("phone-admin");
    const setup = await completeFirstRunSetup(app, {
      workspaceName: "Phone",
      email: "phone-admin@example.test",
      handle: "dana",
      displayName: "Dana Admin",
      password,
    });
    await Promise.all(
      ["alice", "bob", "carol", "emil", "finn"].map((handle) =>
        joinViaInvite(app, setup.client, {
          email: `${handle}@example.test`,
          handle,
          displayName: handle,
        }),
      ),
    );
    await signInThroughUi(page, app, "phone-admin@example.test", password);
    await waitForRealtimeConnected(page);
    const composer = page.getByLabel("Message text");
    await tap(page, composer);
    await page.keyboard.type("@");
    const option = page.getByRole("option", { name: /@channel/ });
    expect((await option.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await tap(page, option);
    await expect(composer).toHaveValue("@channel ");
    await page.keyboard.type("lunch?");
    await tap(page, page.getByRole("button", { name: "Send" }));
    const dialog = page.getByRole("alertdialog", { name: "Send with @channel?" });
    await expect(dialog).toContainText("This alerts 5 people.");
    await expectFullWidth(page);
    await tap(page, dialog.getByRole("button", { name: "Send" }));
    const sent = page.getByRole("listitem").filter({ hasText: "lunch?" });
    await expect(sent.getByTestId("channel-mention-chip")).toHaveText("@channel");
    await expect(dialog).toHaveCount(0);
  });
});

test("renames, archives, and restores a Channel by touch", async ({ page }) => {
  await withApp(async (app) => {
    const password = uniquePassword("phone-admin");
    const setup = await completeFirstRunSetup(app, {
      workspaceName: "Phone",
      email: "phone-admin@example.test",
      handle: "dana",
      displayName: "Dana Admin",
      password,
    });
    const { channel } = await createChannel(setup.client, { slug: "plans" });
    await signInThroughUi(page, app, "phone-admin@example.test", password);
    await page.goto(`${app.baseUrl}/channels/plans`);
    await waitForRealtimeConnected(page);
    const composer = page.getByLabel("Message text");
    await composer.fill("Half a thought");

    // Someone else renames it while Dana types.
    await tap(page, composer);
    await setup.client.patch(`/api/channels/${channel.id}/name`, { json: { slug: "ideas" } });
    await expect(page).toHaveURL(/\/channels\/ideas$/);
    await expect(composer).toBeFocused();
    await expect(composer).toHaveValue("Half a thought");

    const members = page.getByTestId("channel-members-toggle");
    await tap(page, members);
    await tap(page, page.getByRole("button", { name: "Rename channel" }));
    const rename = page.getByRole("dialog", { name: "Rename #ideas" });
    await rename.getByRole("textbox").fill("dreams");
    await expectFullWidth(page);
    await tap(page, rename.getByRole("button", { name: "Rename" }));
    await expect(rename).toHaveCount(0);
    await expect(page).toHaveURL(/\/channels\/dreams$/);

    await tap(page, page.getByRole("button", { name: "Archive channel" }));
    const archive = page.getByRole("dialog", { name: "Archive #dreams?" });
    await expectFullWidth(page);
    await tap(page, archive.getByRole("button", { name: "Archive" }));
    await expect(archive).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Restore channel" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Rename channel" })).toHaveCount(0);
    await tap(page, page.getByRole("button", { name: "Close members" }));

    const notice = page.getByTestId("archived-notice");
    const restore = notice.getByRole("button", { name: "Restore" });
    expect((await restore.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await expectFullWidth(page);
    await tap(page, page.getByRole("link", { name: "Back" }));
    await expect(page.getByRole("link", { name: /general/ })).toBeVisible();
    await expect(page.getByRole("link", { name: /dreams/ })).toHaveCount(0);
    // The browser needs a moment to save the Draft. A person can't reload that fast.
    await page.waitForTimeout(300);
    await page.goto(`${app.baseUrl}/channels`);
    const archived = page.getByRole("region", { name: "Archived" });
    await archived.scrollIntoViewIfNeeded();
    await expectFullWidth(page);
    await tap(page, archived.getByRole("link", { name: "Open #dreams" }));
    await tap(page, restore);
    await expect(composer).toHaveValue("Half a thought");
  });
});

test("adds a webhook by touch, and copies its address", async ({ page }) => {
  await withApp(async (app) => {
    const password = uniquePassword("phone-admin");
    const setup = await completeFirstRunSetup(app, {
      workspaceName: "Phone",
      email: "phone-admin@example.test",
      handle: "dana",
      displayName: "Dana Admin",
      password,
    });
    const { channel } = await createChannel(setup.client, { slug: "plans" });
    const long = "Nightly-backups-of-the-main-database-".repeat(2);
    await setup.client.post(`/api/channels/${channel.id}/webhooks`, { json: { name: long } });
    await signInThroughUi(page, app, "phone-admin@example.test", password);
    await page.goto(`${app.baseUrl}/channels/plans`);
    await waitForRealtimeConnected(page);

    await tap(page, page.getByTestId("channel-members-toggle"));
    await tap(page, page.getByRole("button", { name: "Webhooks" }));
    const dialog = page.getByRole("dialog", { name: "Webhooks in #plans" });
    await expect(dialog.getByRole("listitem")).toContainText(long);
    await dialog.getByLabel("Name of a new webhook").fill("Monitoring");
    await tap(page, dialog.getByRole("button", { name: "Add webhook" }));
    const address = await dialog
      .getByRole("textbox", { name: "Address of Monitoring" })
      .inputValue();
    await expectFullWidth(page);
    const copy = dialog.getByRole("button", { name: "Copy address" });
    expect((await copy.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await tap(page, copy);
    await expect(dialog.getByText("Copied to clipboard.")).toBeVisible();

    await tap(page, dialog.getByRole("button", { name: `Delete ${long}` }));
    await tap(page, dialog.getByRole("button", { name: "Delete webhook" }));
    await expect(dialog.getByRole("listitem")).toHaveCount(1);
    await expectFullWidth(page);
    await tap(page, dialog.getByRole("button", { name: "Close" }));
    await tap(page, page.getByRole("button", { name: "Close members" }));

    await fetch(app.baseUrl + new URL(address).pathname, {
      method: "POST",
      body: JSON.stringify({ text: "Disk almost full" }),
    });
    const row = page.locator("li.message-item").filter({ hasText: "Disk almost full" });
    await expect(row.locator(".message-head")).toContainText("MonitoringWebhook");
    await expectFullWidth(page);
  });
});

test("makes a bot by touch, and stops it", async ({ page }) => {
  await withApp(async (app) => {
    const password = uniquePassword("phone-admin");
    await completeFirstRunSetup(app, {
      workspaceName: "Phone",
      email: "phone-admin@example.test",
      handle: "dana",
      displayName: "Dana Admin",
      password,
    });
    await signInThroughUi(page, app, "phone-admin@example.test", password);
    await waitForRealtimeConnected(page);

    const dialog = await openProfileDialog(page);
    const tab = dialog.getByRole("tab", { name: "Bots" });
    await tab.scrollIntoViewIfNeeded();
    await tap(page, tab);
    await expectFullWidth(page);
    const long = "Nightly-backups-of-the-main-database-".repeat(2);
    await dialog.getByLabel("Name", { exact: true }).fill(long);
    await dialog.getByLabel("Handle").fill("backups");
    await dialog.getByLabel("Your password").fill(password);
    const make = dialog.getByRole("button", { name: "Make bot" });
    await make.scrollIntoViewIfNeeded();
    expect((await make.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await tap(page, make);
    const copy = dialog.getByRole("button", { name: "Copy key" });
    await copy.scrollIntoViewIfNeeded();
    expect((await copy.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await tap(page, copy);
    await expect(dialog.getByText("Copied to clipboard.")).toBeVisible();
    await expectFullWidth(page);
    const body = dialog.locator(".profile-dialog-body");
    expect(await body.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);

    const reads = dialog.locator(".bot-reads");
    await reads.scrollIntoViewIfNeeded();
    expect((await reads.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await tap(page, reads);
    await expect(reads.getByRole("checkbox")).toBeChecked();
    await expect(reads).toContainText("receives everything posted there");

    const stop = dialog.getByRole("button", { name: `Stop ${long}` });
    await stop.scrollIntoViewIfNeeded();
    await tap(page, stop);
    const confirm = dialog.getByRole("button", { name: "Stop bot" });
    await confirm.scrollIntoViewIfNeeded();
    expect((await confirm.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await tap(page, confirm);
    await expect(dialog).toContainText("You have no bots.");
    await expectFullWidth(page);
  });
});

test("starts a group DM by touch", async ({ page }) => {
  await withApp(async (app) => {
    const password = uniquePassword("phone-admin");
    const setup = await completeFirstRunSetup(app, {
      workspaceName: "Phone",
      email: "phone-admin@example.test",
      handle: "dana",
      displayName: "Dana Admin",
      password,
    });
    const names = Array.from({ length: 9 }, (_, index) => `Person Number ${index + 1}`);
    for (const [index, displayName] of names.entries()) {
      await joinViaInvite(app, setup.client, {
        email: `person${index + 1}@example.test`,
        handle: `person${index + 1}`,
        displayName,
      });
    }
    await signInThroughUi(page, app, "phone-admin@example.test", password);
    await page.goto(`${app.baseUrl}/dm/new`);
    await waitForRealtimeConnected(page);
    const picker = page.getByRole("region", { name: "Choose people" }).getByRole("combobox");
    const chosen = page.getByTestId("new-dm-member-selected");
    for (const [index, displayName] of names.slice(0, 8).entries()) {
      await tap(page, picker);
      const option = page.getByRole("option", { name: new RegExp(displayName) });
      expect((await option.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await tap(page, option);
      await expect(chosen).toHaveCount(index + 1);
    }

    // Eight others are the most; the Message box still fits on the screen.
    await expect(picker).toHaveCount(0);
    await expectFullWidth(page);
    const send = page.getByRole("button", { name: "Send" });
    await expect(send).toBeInViewport({ ratio: 1 });
    const remove = page.getByRole("button", { name: "Remove Person Number 8" });
    const removeBox = (await remove.boundingBox())!;
    expect(removeBox.height).toBeGreaterThanOrEqual(44);
    expect(removeBox.width).toBeGreaterThanOrEqual(44);
    await tap(page, remove);
    await expect(chosen).toHaveCount(7);
    await expect(picker).toBeVisible();

    await tap(page, page.getByLabel("Message text"));
    await page.keyboard.type("Hello all");
    await tap(page, send);
    await expect(page).toHaveURL(/\/dm\/cnv_/);
    await expect(page.getByRole("main").getByText("Hello all")).toBeVisible();
    await expectFullWidth(page);

    const people = page.getByRole("button", { name: "People (8)" });
    await expect(people).toBeInViewport({ ratio: 1 });
    expect((await people.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await tap(page, people);
    const panel = page.getByTestId("group-people-panel");
    await expect(panel.getByRole("listitem")).toHaveCount(8);
    await expectFullWidth(page);
    const message = panel.getByRole("button", { name: "Message Person Number 1" });
    expect((await message.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await tap(page, panel.getByRole("button", { name: "Close people" }));

    await tap(page, page.getByRole("link", { name: "Back" }));
    await expect(page.getByRole("link", { name: /Person Number 1, Person Number 2/ })).toBeVisible();
    await expectFullWidth(page);
  });
});

test("keeps clear of the rounded corners in the Home Screen app", async ({ page }) => {
  test.setTimeout(60_000);
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "standalone", { value: true });
  });
  await withApp(async (app) => {
    const password = uniquePassword("home-screen");
    const setup = await completeFirstRunSetup(app, {
      workspaceName: "Home Screen",
      email: "home-screen@example.test",
      handle: "dana",
      displayName: "Dana Admin",
      password,
    });
    const general = setup.response.json<AuthSessionResponse>().generalChannel;
    await sendMessage(setup.client, general.id, { body: "Hello" });
    await signInThroughUi(page, app, "home-screen@example.test", password);
    await waitForRealtimeConnected(page);
    const full = page.viewportSize()!;
    const gapBelow = async (target: Locator, height = full.height): Promise<number> => {
      const box = (await target.boundingBox())!;
      return height - box.y - box.height;
    };

    const composerBox = page.locator(".slack-composer-box").first();
    expect(await gapBelow(composerBox)).toBeGreaterThanOrEqual(34);

    // The keyboard covers the corners, so the message box sits right above it.
    await tap(page, page.getByLabel("Message text"));
    await page.setViewportSize({ width: full.width, height: full.height - 300 });
    await expect.poll(() => gapBelow(composerBox, full.height - 300)).toBeLessThan(12);
    await page.getByLabel("Message text").blur();
    await page.setViewportSize(full);
    await expect.poll(() => gapBelow(composerBox)).toBeGreaterThanOrEqual(34);

    const actions = page.getByRole("listitem").filter({ hasText: "Hello" }).getByRole("button", { name: "Message actions" });
    await tap(page, actions);
    await expect(page.getByRole("menuitem").last()).toBeVisible();
    await expect.poll(() => gapBelow(page.getByRole("menuitem").last())).toBeGreaterThanOrEqual(34);
    await tap(page, page.getByRole("menuitem", { name: "Reply in thread" }));
    const thread = page.getByTestId("thread-panel");
    await expect(thread).toBeVisible();
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await expect.poll(() => gapBelow(thread.locator(".slack-composer-box"))).toBeGreaterThanOrEqual(34);
    await tap(page, thread.getByRole("button", { name: /Close/ }));

    await tap(page, page.getByRole("link", { name: "Back" }));
    await expect
      .poll(() => gapBelow(page.getByRole("navigation", { name: "Main" })))
      .toBeGreaterThanOrEqual(34);
  });
});

test("shows a link's card within the screen, and takes it off with a tap", async ({ page }) => {
  const site = await startFakeSite();
  site.pages.set("/picture", { headers: { "content-type": "image/png" }, body: solidPng(1200, 630) });
  site.pages.set(
    "/page",
    htmlPage(`<title>${"Unbroken".repeat(20)}</title><meta property="og:image" content="/picture">`),
  );
  try {
    await withApp(
      async (app) => {
        const password = uniquePassword("phone-links");
        const email = "phone-links@example.test";
        const setup = await completeFirstRunSetup(app, { email, password });
        const general = setup.response.json<AuthSessionResponse>().generalChannel;
        await sendMessage(setup.client, general.id, { body: `${site.origin}/page` });
        await signInThroughUi(page, app, email, password);
        const card = page.getByTestId("link-preview");
        const picture = card.locator("img");
        await expect.poll(() => picture.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1200);
        const box = (await picture.boundingBox())!;
        expect(box.width / box.height).toBeCloseTo(1200 / 630, 1);
        await expect(card).toBeInViewport({ ratio: 1 });
        await expectFullWidth(page);
        if (process.env.CONFAB_LINK_PREVIEW_SHOTS !== undefined) {
          await page.screenshot({ path: `${process.env.CONFAB_LINK_PREVIEW_SHOTS}/phone.png` });
        }
        const remove = card.getByRole("button", { name: /^Remove preview/ });
        expect((await remove.boundingBox())!.width).toBeGreaterThanOrEqual(40);
        await tap(page, remove);
        await expect(card).toHaveCount(0);
      },
      { env: { LINK_PREVIEWS: "true", LINK_PREVIEW_EXTRA_HOSTS: site.host }, mail: {} },
    );
  } finally {
    await site.stop();
  }
});
