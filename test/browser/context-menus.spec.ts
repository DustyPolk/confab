import { expect, test, type Locator, type Page } from "@playwright/test";

import {
  completeFirstRunSetup,
  createChannel,
  joinViaInvite,
  sendMessage,
  uniquePassword,
  type HttpClient,
  type RunningApp,
} from "../harness";
import { monitorPage, signInThroughUi, waitForRealtimeConnected, withApp } from "./support";

interface Workspace {
  admin: { client: HttpClient; email: string; password: string };
  alice: { client: HttpClient; email: string; password: string };
  roomId: string;
}

async function seedWorkspace(app: RunningApp): Promise<Workspace> {
  const adminPassword = uniquePassword("ctx-admin");
  const setup = await completeFirstRunSetup(app, {
    workspaceName: "Menus Workspace",
    email: "ctx-admin@example.test",
    handle: "ctx-admin",
    displayName: "Ctx Admin",
    password: adminPassword,
  });
  expect(setup.response.status).toBe(201);
  const alice = await joinViaInvite(app, setup.client, {
    email: "ctx-alice@example.test",
    handle: "ctx-alice",
    displayName: "Ctx Alice",
  });
  const room = await createChannel(setup.client, { slug: "menus-room", visibility: "public" });
  expect((await alice.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);
  return {
    admin: { client: setup.client, email: "ctx-admin@example.test", password: adminPassword },
    alice: { client: alice.client, email: alice.email, password: alice.password },
    roomId: room.channel.id,
  };
}

function menu(page: Page): Locator {
  return page.getByTestId("context-menu");
}

function menuItem(page: Page, name: string | RegExp): Locator {
  return page.getByRole("menuitem", { name });
}

function messageRow(page: Page, messageId: string): Locator {
  return page.locator(`li[data-message-id="${messageId}"]`).first();
}

async function openRoom(page: Page): Promise<void> {
  await page
    .getByRole("navigation", { name: "Channels" })
    .getByRole("link", { name: "#menus-room", exact: true })
    .click();
  await expect(page.getByRole("main").getByRole("heading", { level: 2, name: "#menus-room" })).toBeVisible();
}

async function signInAndOpenRoom(page: Page, app: RunningApp, email: string, password: string) {
  await signInThroughUi(page, app, email, password);
  await waitForRealtimeConnected(page);
  await openRoom(page);
}

test("runs Copy link, Pin, Reply in thread, Edit, and Delete from the message right-click menu", async ({
  page,
  context,
}) => {
  await withApp(async (app) => {
    const workspace = await seedWorkspace(app);
    const own = await sendMessage(workspace.admin.client, workspace.roomId, {
      body: "Menu target message",
    });
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const monitor = monitorPage(page, app, [401]);
    await signInAndOpenRoom(page, app, workspace.admin.email, workspace.admin.password);
    const row = messageRow(page, own.message.id);
    await expect(row).toContainText("Menu target message");

    // Copy link writes an absolute deep link for the root Message.
    await row.click({ button: "right" });
    await expect(menu(page)).toBeVisible();
    await expect(menu(page)).toHaveAttribute("role", "menu");
    await menuItem(page, "Copy link to message").click();
    await expect(menu(page)).toHaveCount(0);
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    expect(copied).toBe(`${app.baseUrl}/channels/menus-room?message=${own.message.sequence}`);

    // Pin through the menu toggles to Unpin and marks the row pinned.
    await row.click({ button: "right" });
    await menuItem(page, "Pin message").click();
    await expect(row.getByTestId("message-pinned-badge")).toBeVisible();
    await row.click({ button: "right" });
    await expect(menuItem(page, "Unpin message")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(menu(page)).toHaveCount(0);

    // Add reaction submenu applies a quick reaction.
    await row.click({ button: "right" });
    await menuItem(page, "Add reaction").hover();
    await page.getByTestId("context-submenu").getByRole("menuitem", { name: /Thumbs up/ }).click();
    await expect(row.getByTestId("reaction-chip")).toContainText("👍");

    // Reply in thread opens the Thread panel.
    await row.click({ button: "right" });
    await menuItem(page, "Reply in thread").click();
    await expect(page.getByRole("region", { name: "Thread", exact: true })).toBeVisible();

    // Edit starts the inline editor and saves.
    await row.click({ button: "right" });
    await menuItem(page, "Edit message").click();
    const editor = row.getByLabel("Edit message text");
    await expect(editor).toBeFocused();
    await editor.fill("Edited from the menu");
    await row.getByRole("button", { name: "Save", exact: true }).click();
    await expect(row).toContainText("Edited from the menu");

    // Delete asks for the same inline confirmation as the hover bar, then leaves a Tombstone.
    await row.click({ button: "right" });
    await menuItem(page, "Delete message").click();
    await expect(row.getByRole("group", { name: "Confirm delete" })).toBeVisible();
    await row.getByRole("button", { name: "Confirm delete" }).click();
    await expect(row.getByTestId("message-tombstone")).toBeVisible();

    // Tombstones get no message menu; the browser's own menu stays.
    const prevented = await page.evaluate(
      (selector) =>
        new Promise<boolean>((resolve) => {
          const element = document.querySelector(selector)!;
          const listener = (event: Event): void => {
            window.removeEventListener("contextmenu", listener);
            resolve(event.defaultPrevented);
          };
          window.addEventListener("contextmenu", listener);
          element.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
        }),
      `li[data-message-id="${own.message.id}"]`,
    );
    expect(prevented).toBe(false);
    await expect(menu(page)).toHaveCount(0);
    expect(monitor.consoleErrors).toEqual([]);
    expect(monitor.failedRequests).toEqual([]);
  });
});

test("shows a non-author no Edit or Delete and gives an Admin Delete only on others' messages", async ({
  browser,
}) => {
  await withApp(async (app) => {
    const workspace = await seedWorkspace(app);
    const adminMessage = await sendMessage(workspace.admin.client, workspace.roomId, {
      body: "Admin wrote this",
    });
    const aliceMessage = await sendMessage(workspace.alice.client, workspace.roomId, {
      body: "Alice wrote this",
    });

    const aliceContext = await browser.newContext();
    const alicePage = await aliceContext.newPage();
    const adminContext = await browser.newContext();
    const adminPage = await adminContext.newPage();
    try {
      await signInAndOpenRoom(alicePage, app, workspace.alice.email, workspace.alice.password);
      await messageRow(alicePage, adminMessage.message.id).click({ button: "right" });
      await expect(menuItem(alicePage, "Reply in thread")).toBeVisible();
      await expect(menuItem(alicePage, "Edit message")).toHaveCount(0);
      await expect(menuItem(alicePage, "Delete message")).toHaveCount(0);
      await alicePage.keyboard.press("Escape");
      await messageRow(alicePage, aliceMessage.message.id).click({ button: "right" });
      await expect(menuItem(alicePage, "Edit message")).toBeVisible();
      await expect(menuItem(alicePage, "Delete message")).toBeVisible();

      await signInAndOpenRoom(adminPage, app, workspace.admin.email, workspace.admin.password);
      await messageRow(adminPage, aliceMessage.message.id).click({ button: "right" });
      await expect(menuItem(adminPage, "Delete message")).toBeVisible();
      await expect(menuItem(adminPage, "Edit message")).toHaveCount(0);
    } finally {
      await aliceContext.close();
      await adminContext.close();
    }
  });
});

test("changes Notification preference, marks read, copies a link, and hides Leave for #general from the sidebar menu", async ({
  page,
  context,
}) => {
  await withApp(async (app) => {
    const workspace = await seedWorkspace(app);
    const quiet = await createChannel(workspace.admin.client, {
      slug: "quiet-room",
      visibility: "public",
    });
    expect((await workspace.alice.client.post(`/api/channels/${quiet.channel.id}/join`)).status).toBe(
      200,
    );
    await sendMessage(workspace.alice.client, quiet.channel.id, { body: "Unread one" });
    await sendMessage(workspace.alice.client, quiet.channel.id, { body: "Unread two" });
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const monitor = monitorPage(page, app, [401]);
    await signInThroughUi(page, app, workspace.admin.email, workspace.admin.password);
    await waitForRealtimeConnected(page);

    const channels = page.getByRole("navigation", { name: "Channels" });
    const quietRow = channels.locator(`li[data-conversation-id="${quiet.channel.id}"]`);
    await expect(quietRow.getByTestId("conversation-unread-badge")).toBeVisible();

    await quietRow.getByRole("link").click({ button: "right" });
    await expect(menu(page)).toBeVisible();
    await expect(menuItem(page, "Leave channel")).toBeVisible();
    await menuItem(page, "Notifications").hover();
    const submenu = page.getByTestId("context-submenu");
    await expect(submenu.getByRole("menuitemradio", { name: "Mentions only" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    await submenu.getByRole("menuitemradio", { name: "Muted" }).click();
    await expect(quietRow).toHaveAttribute("data-notification-preference", "muted");

    await quietRow.getByRole("link").click({ button: "right" });
    await menuItem(page, "Notifications").hover();
    await expect(
      page.getByTestId("context-submenu").getByRole("menuitemradio", { name: "Muted" }),
    ).toHaveAttribute("aria-checked", "true");
    await page.keyboard.press("Escape");

    // Muted rows hide their unread badge, so switch back to count unread, then mark it read.
    await quietRow.getByRole("link").click({ button: "right" });
    await menuItem(page, "Notifications").hover();
    await page.getByTestId("context-submenu").getByRole("menuitemradio", { name: "All messages" }).click();
    await expect(quietRow).toHaveAttribute("data-notification-preference", "all");
    await expect(quietRow.getByTestId("conversation-unread-badge")).toBeVisible();
    await quietRow.getByRole("link").click({ button: "right" });
    await menuItem(page, "Mark as read").click();
    await expect(quietRow.getByTestId("conversation-unread-badge")).toHaveCount(0);

    await quietRow.getByRole("link").click({ button: "right" });
    await menuItem(page, "Copy link").click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      `${app.baseUrl}/channels/quiet-room`,
    );

    // #general can be opened and muted but never left.
    const generalRow = channels.locator("li.channel-item", { hasText: "general" }).first();
    await generalRow.getByRole("link").click({ button: "right" });
    await expect(menuItem(page, "Open channel")).toBeVisible();
    await expect(menuItem(page, "Leave channel")).toHaveCount(0);
    await page.keyboard.press("Escape");

    // Leaving a Channel removes its row and sends the Member to the directory.
    await quietRow.getByRole("link").click({ button: "right" });
    await menuItem(page, "Leave channel").click();
    await expect(quietRow).toHaveCount(0);
    expect(monitor.consoleErrors).toEqual([]);
    expect(monitor.failedRequests).toEqual([]);
  });
});
