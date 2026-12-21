import { expect, test, type Locator, type Page } from "@playwright/test";

import {
  completeFirstRunSetup,
  createChannel,
  joinViaInvite,
  sendMessage,
  uniquePassword,
  uploadPendingAttachment,
  type HttpClient,
  type RunningApp,
} from "../harness";
import {
  ensureMobileNavOpen,
  horizontalOverflow,
  monitorPage,
  signInThroughUi,
  waitForRealtimeConnected,
  withApp,
} from "./support";

const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

interface Workspace {
  admin: { client: HttpClient; email: string; password: string };
  alice: { client: HttpClient; email: string; password: string; userId: string };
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
    alice: {
      client: alice.client,
      email: alice.email,
      password: alice.password,
      userId: alice.response.json<{ user: { id: string } }>().user.id,
    },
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

async function rightClick(target: Locator): Promise<void> {
  await target.scrollIntoViewIfNeeded();
  await target.click({ button: "right" });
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

test("opens link, mention chip, author, and attachment menus instead of the message menu", async ({
  page,
  context,
}) => {
  await withApp(async (app) => {
    const workspace = await seedWorkspace(app);
    const png = await uploadPendingAttachment(workspace.admin.client, {
      filename: "menu-pixel.png",
      contentType: "image/png",
      bytes: PNG_BYTES,
    });
    const doc = await uploadPendingAttachment(workspace.admin.client, {
      filename: "notes.txt",
      contentType: "text/plain",
      bytes: Buffer.from("plain notes"),
    });
    const withLink = await sendMessage(workspace.admin.client, workspace.roomId, {
      body: "Read [the docs](https://example.test/docs) and ping @ctx-alice",
    });
    const withFiles = await sendMessage(workspace.admin.client, workspace.roomId, {
      body: "Files attached",
      attachmentIds: [png.attachment.id, doc.attachment.id],
    });
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await context.route("https://example.test/**", (route) =>
      route.fulfill({ contentType: "text/html", body: "<p>docs</p>" }),
    );
    const monitor = monitorPage(page, app, [401]);
    await signInAndOpenRoom(page, app, workspace.admin.email, workspace.admin.password);

    // A link gets the link menu, not the message menu.
    const linkRow = messageRow(page, withLink.message.id);
    await linkRow.getByTestId("message-link").click({ button: "right" });
    await expect(menuItem(page, "Open link in new tab")).toBeVisible();
    await expect(menuItem(page, "Reply in thread")).toHaveCount(0);
    await menuItem(page, "Copy link address").click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("https://example.test/docs");
    await linkRow.getByTestId("message-link").click({ button: "right" });
    const popupPromise = context.waitForEvent("page");
    await menuItem(page, "Open link in new tab").click();
    const popup = await popupPromise;
    expect(popup.url()).toContain("example.test");
    await popup.close();

    // A mention chip offers Message and Copy handle.
    await linkRow.getByTestId("mention-chip").click({ button: "right" });
    await expect(menuItem(page, "Message")).toBeVisible();
    await menuItem(page, "Copy handle").click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("@ctx-alice");

    // The message author's name opens the member menu; Message goes to the DM composer for them.
    await linkRow.getByText("Ctx Admin").first().click({ button: "right" });
    await expect(menuItem(page, "Copy handle")).toBeVisible();
    await expect(menuItem(page, "Message")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await linkRow.getByTestId("mention-chip").click({ button: "right" });
    await menuItem(page, "Message").click();
    await expect(page).toHaveURL(/\/dm\/new\?to=/);
    await expect(page.getByPlaceholder("Message @ctx-alice")).toBeVisible();

    await openRoom(page);
    // An image opens the lightbox from the menu; a file offers Download and Copy link only.
    const fileRow = messageRow(page, withFiles.message.id);
    const image = fileRow.getByTestId("attachment-image-element");
    await expect(fileRow.getByTestId("attachment-image")).toHaveAttribute("data-preview-state", "loaded");
    await image.click({ button: "right" });
    await expect(menuItem(page, "Download")).toBeVisible();
    await menuItem(page, "Copy link").click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      `${app.baseUrl}/api/attachments/${png.attachment.id}`,
    );
    await image.click({ button: "right" });
    await menuItem(page, "Open image").click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await fileRow.getByTestId("attachment-download-card").click({ button: "right" });
    await expect(menuItem(page, "Open image")).toHaveCount(0);
    const downloadPromise = page.waitForEvent("download");
    await menuItem(page, "Download").click();
    expect((await downloadPromise).suggestedFilename()).toBe("notes.txt");

    expect(monitor.consoleErrors).toEqual([]);
  });
});

test("offers Unpin from the Pins panel and Jump from Search results", async ({ page, context }) => {
  await withApp(async (app) => {
    const workspace = await seedWorkspace(app);
    const note = await sendMessage(workspace.admin.client, workspace.roomId, {
      body: "Pinned searchable zebra note",
    });
    expect(
      (
        await workspace.admin.client.post(`/api/conversations/${workspace.roomId}/pins`, {
          json: { messageId: note.message.id },
        })
      ).status,
    ).toBe(201);
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const monitor = monitorPage(page, app, [401]);
    await signInAndOpenRoom(page, app, workspace.admin.email, workspace.admin.password);

    await page.getByTestId("conversation-pins-toggle").click();
    const pin = page.getByTestId("pin-item").first();
    await pin.click({ button: "right" });
    await expect(menuItem(page, "Jump to message")).toBeVisible();
    await expect(menuItem(page, "Edit message")).toHaveCount(0);
    await expect(menuItem(page, "Reply in thread")).toHaveCount(0);
    await menuItem(page, "Unpin message").click();
    await expect(page.getByTestId("pin-item")).toHaveCount(0);

    await page.goto(`${app.baseUrl}/search?q=zebra`);
    const result = page.getByTestId("search-result-item").first();
    await result.getByTestId("search-result-body").click({ button: "right" });
    await expect(menuItem(page, "Copy text")).toBeVisible();
    await menuItem(page, "Copy link to message").click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      `${app.baseUrl}/channels/menus-room?message=${note.message.sequence}`,
    );
    await result.getByTestId("search-result-body").click({ button: "right" });
    await menuItem(page, "Jump to message").click();
    await expect(page).toHaveURL(new RegExp(`/channels/menus-room\\?message=${note.message.sequence}`));
    expect(monitor.consoleErrors).toEqual([]);
  });
});

test("gives an Admin member actions on the Members page and withholds them for the last Admin", async ({
  page,
}) => {
  await withApp(async (app) => {
    const workspace = await seedWorkspace(app);
    const monitor = monitorPage(page, app, [401]);
    await signInThroughUi(page, app, workspace.admin.email, workspace.admin.password);
    await page.goto(`${app.baseUrl}/admin/members`);
    const aliceCard = page.locator("li.member-card", { hasText: "@ctx-alice" });
    const adminCard = page.locator("li.member-card", { hasText: "@ctx-admin" });
    await expect(aliceCard).toBeVisible();

    await rightClick(adminCard);
    await expect(menuItem(page, "Copy handle")).toBeVisible();
    await expect(menuItem(page, "Demote to Member")).toHaveCount(0);
    await expect(menuItem(page, "Deactivate")).toHaveCount(0);
    await page.keyboard.press("Escape");

    await rightClick(aliceCard);
    await expect(menuItem(page, "Deactivate")).toBeVisible();
    await menuItem(page, "Promote to Admin").click();
    await expect(aliceCard.locator(".role-badge")).toHaveText("Admin");
    await rightClick(aliceCard);
    await expect(menuItem(page, "Demote to Member")).toBeVisible();
    await menuItem(page, "Deactivate").click();
    const deactivateDialog = page.getByRole("alertdialog", { name: /^Deactivate .*\?$/ });
    await expect(deactivateDialog).toContainText("removed from every private Channel");
    await deactivateDialog.getByRole("button", { name: "Cancel" }).click();
    await expect(aliceCard).not.toContainText("Deactivated");
    await rightClick(aliceCard);
    await menuItem(page, "Deactivate").click();
    await deactivateDialog.getByRole("button", { name: "Deactivate", exact: true }).click();
    await expect(aliceCard).toContainText("Deactivated");
    await rightClick(aliceCard);
    await expect(menuItem(page, "Reactivate")).toBeVisible();
    await expect(menuItem(page, "Message")).toHaveCount(0);
    expect(monitor.consoleErrors).toEqual([]);
  });
});

test("runs a keyboard-only flow with Shift+F10, arrows, typeahead, Enter, Escape, and focus restoration", async ({
  page,
}) => {
  await withApp(async (app) => {
    const workspace = await seedWorkspace(app);
    const own = await sendMessage(workspace.admin.client, workspace.roomId, { body: "Keyboard target" });
    const monitor = monitorPage(page, app, [401]);
    await signInAndOpenRoom(page, app, workspace.admin.email, workspace.admin.password);
    const row = messageRow(page, own.message.id);
    const trigger = row.getByRole("button", { name: "Reply", exact: true });

    await trigger.focus();
    await page.keyboard.press("Shift+F10");
    await expect(menu(page)).toBeVisible();
    // The keyboard-opened menu lands on its first item and sits at the focused element.
    await expect(menuItem(page, "Reply in thread")).toBeFocused();
    const triggerBox = (await trigger.boundingBox())!;
    const menuBox = (await menu(page).boundingBox())!;
    // Anchored at the trigger's lower-left corner; with no room it flips to end at the trigger instead.
    expect(menuBox.x).toBeLessThanOrEqual(triggerBox.x + 24);
    expect(menuBox.x + menuBox.width).toBeGreaterThanOrEqual(triggerBox.x - 24);
    expect(menuBox.y).toBeLessThanOrEqual(triggerBox.y + triggerBox.height + 4);
    expect(menuBox.y + menuBox.height).toBeGreaterThanOrEqual(triggerBox.y - 4);

    await page.keyboard.press("ArrowDown");
    await expect(menuItem(page, "Add reaction")).toBeFocused();
    await expect(menuItem(page, "Add reaction")).toHaveAttribute("aria-haspopup", "menu");
    await expect(menuItem(page, "Add reaction")).toHaveAttribute("aria-expanded", "false");
    await page.keyboard.press("ArrowRight");
    await expect(menuItem(page, "Add reaction")).toHaveAttribute("aria-expanded", "true");
    const submenu = page.getByTestId("context-submenu");
    await expect(submenu.getByRole("menuitem").first()).toBeFocused();
    await page.keyboard.press("End");
    await expect(submenu.getByRole("menuitem", { name: "More…" })).toBeFocused();
    await page.keyboard.press("ArrowLeft");
    await expect(submenu).toHaveCount(0);
    await expect(menuItem(page, "Add reaction")).toBeFocused();

    await page.keyboard.press("End");
    await expect(menuItem(page, "Delete message")).toBeFocused();
    await page.keyboard.press("Home");
    await expect(menuItem(page, "Reply in thread")).toBeFocused();
    await page.keyboard.press("c");
    await expect(menuItem(page, "Copy text")).toBeFocused();
    await page.keyboard.press("c");
    await expect(menuItem(page, "Copy link to message")).toBeFocused();
    await page.keyboard.press("p");
    await expect(menuItem(page, "Pin message")).toBeFocused();
    await expect(page.getByRole("separator").first()).toBeVisible();

    // Escape closes the menu and returns focus to the element that opened it.
    await page.keyboard.press("Escape");
    await expect(menu(page)).toHaveCount(0);
    await expect(trigger).toBeFocused();

    // The ContextMenu key opens the same menu; Enter activates and focus returns afterwards.
    await page.keyboard.press("ContextMenu");
    await expect(menu(page)).toBeVisible();
    await page.keyboard.press("p");
    await page.keyboard.press("Enter");
    await expect(menu(page)).toHaveCount(0);
    await expect(row.getByTestId("message-pinned-badge")).toBeVisible();
    await expect(trigger).toBeFocused();

    // Space activates too, and Tab dismisses.
    await page.keyboard.press("Shift+F10");
    await page.keyboard.press("p");
    await page.keyboard.press("Tab");
    await expect(menu(page)).toHaveCount(0);

    // Sidebar rows open their menu from the focused link and skip disabled items.
    const generalLink = page
      .getByRole("navigation", { name: "Channels" })
      .getByRole("link", { name: "#general", exact: true });
    await generalLink.focus();
    await page.keyboard.press("Shift+F10");
    await expect(menuItem(page, "Open channel")).toBeFocused();
    await expect(menuItem(page, "Mark as read")).toHaveAttribute("aria-disabled", "true");
    await page.keyboard.press("ArrowDown");
    await expect(menuItem(page, "Notifications")).toBeFocused();
    await page.keyboard.press("Space");
    await expect(page.getByTestId("context-submenu")).toBeVisible();
    // Escape in a submenu closes only that submenu and focuses its parent item; a second Escape closes the menu.
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("context-submenu")).toHaveCount(0);
    await expect(menu(page)).toBeVisible();
    await expect(menuItem(page, "Notifications")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(menu(page)).toHaveCount(0);
    await expect(generalLink).toBeFocused();
    expect(monitor.consoleErrors).toEqual([]);
  });
});

test("keeps the browser menu in the composer, over selected text, and with Shift held", async ({ page }) => {
  await withApp(async (app) => {
    const workspace = await seedWorkspace(app);
    const own = await sendMessage(workspace.admin.client, workspace.roomId, {
      body: "Selectable body text here",
    });
    const monitor = monitorPage(page, app, [401]);
    await signInAndOpenRoom(page, app, workspace.admin.email, workspace.admin.password);
    await page.evaluate(() => {
      const recorded: boolean[] = [];
      (window as unknown as { __contextMenuPrevented: boolean[] }).__contextMenuPrevented = recorded;
      window.addEventListener("contextmenu", (event) => recorded.push(event.defaultPrevented));
    });
    const prevented = (): Promise<boolean[]> =>
      page.evaluate(
        () => (window as unknown as { __contextMenuPrevented: boolean[] }).__contextMenuPrevented,
      );

    // The composer textarea keeps the native menu (spellcheck, paste).
    await page.getByRole("combobox", { name: "Message text" }).click({ button: "right" });
    await expect(menu(page)).toHaveCount(0);
    expect(await prevented()).toEqual([false]);

    // A text selection inside the target keeps the native menu.
    const body = messageRow(page, own.message.id).getByTestId("message-body");
    await body.getByText("Selectable body text here").selectText();
    await body.getByText("Selectable body text here").click({ button: "right" });
    await expect(menu(page)).toHaveCount(0);
    expect(await prevented()).toEqual([false, false]);

    // Shift + right-click is the browser's escape hatch.
    await page.evaluate(() => window.getSelection()?.removeAllRanges());
    await messageRow(page, own.message.id).click({ button: "right", modifiers: ["Shift"] });
    await expect(menu(page)).toHaveCount(0);
    expect(await prevented()).toEqual([false, false, false]);

    // Without those conditions our menu replaces the native one.
    await messageRow(page, own.message.id).click({ button: "right" });
    await expect(menu(page)).toBeVisible();
    expect((await prevented()).at(-1)).toBe(true);
    expect(monitor.consoleErrors).toEqual([]);
  });
});

test("opens our menu when the browser selects the word under the pointer between button-down and contextmenu (Safari order)", async ({
  page,
}) => {
  await withApp(async (app) => {
    const workspace = await seedWorkspace(app);
    const own = await sendMessage(workspace.admin.client, workspace.roomId, {
      body: "Selectable body text here",
    });
    const monitor = monitorPage(page, app, [401]);
    await signInAndOpenRoom(page, app, workspace.admin.email, workspace.admin.password);
    const text = messageRow(page, own.message.id).getByText("Selectable body text here");

    // Safari order: secondary button down, then the browser selects the word, then contextmenu.
    const safariOrder = (preselect: boolean): Promise<boolean> =>
      text.evaluate((element, preselected) => {
        const selectAll = (): void => {
          const range = document.createRange();
          range.selectNodeContents(element);
          const selection = window.getSelection()!;
          selection.removeAllRanges();
          selection.addRange(range);
        };
        if (preselected) {
          selectAll();
        } else {
          window.getSelection()?.removeAllRanges();
        }
        const init = { bubbles: true, cancelable: true, button: 2, buttons: 2, clientX: 40, clientY: 40 };
        element.dispatchEvent(new PointerEvent("pointerdown", init));
        element.dispatchEvent(new MouseEvent("mousedown", init));
        selectAll();
        const event = new MouseEvent("contextmenu", init);
        element.dispatchEvent(event);
        return event.defaultPrevented;
      }, preselect);

    expect(await safariOrder(false)).toBe(true);
    await expect(menu(page)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(menu(page)).toHaveCount(0);

    // A selection that existed before the press still keeps the native menu.
    expect(await safariOrder(true)).toBe(false);
    await expect(menu(page)).toHaveCount(0);
    expect(monitor.consoleErrors).toEqual([]);
  });
});

test("keeps menus inside a 390px viewport, opens on long press, and respects reduced motion", async ({
  browser,
}) => {
  await withApp(async (app) => {
    const workspace = await seedWorkspace(app);
    const own = await sendMessage(workspace.admin.client, workspace.roomId, { body: "Mobile target" });
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      reducedMotion: "reduce",
    });
    const page = await context.newPage();
    const monitor = monitorPage(page, app, [401]);
    try {
      await signInThroughUi(page, app, workspace.admin.email, workspace.admin.password);
      await waitForRealtimeConnected(page);
      await ensureMobileNavOpen(page);
      const roomLink = page
        .getByRole("navigation", { name: "Channels" })
        .getByRole("link", { name: "#menus-room", exact: true });

      // Sidebar menu inside the drawer stays on screen even when opened at the far edge.
      const roomBox = (await roomLink.boundingBox())!;
      await roomLink.click({
        button: "right",
        position: { x: Math.max(roomBox.width - 4, 1), y: roomBox.height / 2 },
      });
      await expect(menu(page)).toBeVisible();
      const sidebarBox = (await menu(page).boundingBox())!;
      expect(sidebarBox.x).toBeGreaterThanOrEqual(0);
      expect(sidebarBox.x + sidebarBox.width).toBeLessThanOrEqual(390);
      await menuItem(page, "Notifications").hover();
      const sideSubmenuBox = (await page.getByTestId("context-submenu").boundingBox())!;
      expect(sideSubmenuBox.x).toBeGreaterThanOrEqual(0);
      expect(sideSubmenuBox.x + sideSubmenuBox.width).toBeLessThanOrEqual(390);
      // With no room beside the parent, the submenu stacks so the parent item stays visible.
      const parentItemBox = (await menuItem(page, "Notifications").boundingBox())!;
      expect(
        sideSubmenuBox.y >= parentItemBox.y + parentItemBox.height - 1 ||
          sideSubmenuBox.y + sideSubmenuBox.height <= parentItemBox.y + 1,
      ).toBe(true);
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");
      await expect(menu(page)).toHaveCount(0);
      await roomLink.click();
      await expect(page.getByRole("main").getByRole("heading", { level: 2, name: "#menus-room" })).toBeVisible();

      const row = messageRow(page, own.message.id);
      await expect(row).toContainText("Mobile target");
      const rowBox = (await row.boundingBox())!;
      await row.click({
        button: "right",
        position: { x: rowBox.width - 3, y: Math.min(rowBox.height - 3, 20) },
      });
      await expect(menu(page)).toBeVisible();
      const box = (await menu(page).boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(390);
      expect(box.y + box.height).toBeLessThanOrEqual(844);
      await menuItem(page, "Add reaction").hover();
      const subBox = (await page.getByTestId("context-submenu").boundingBox())!;
      expect(subBox.x).toBeGreaterThanOrEqual(0);
      expect(subBox.x + subBox.width).toBeLessThanOrEqual(390);
      expect(
        await menu(page).evaluate((element) => getComputedStyle(element).animationName),
      ).toBe("none");
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");
      await expect(menu(page)).toHaveCount(0);
      expect(await horizontalOverflow(page)).toBe(0);

      // A long press opens the menu; a press that moves (a scroll) does not.
      const cdp = await context.newCDPSession(page);
      const center = {
        x: Math.round(rowBox.x + rowBox.width / 2),
        y: Math.round(rowBox.y + Math.min(rowBox.height / 2, 24)),
      };
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [center] });
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [{ x: center.x, y: center.y + 40 }],
      });
      await page.waitForTimeout(650);
      await expect(menu(page)).toHaveCount(0);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });

      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [center] });
      await page.waitForTimeout(250);
      await expect(menu(page)).toHaveCount(0);
      // The menu appears only once the press passes 500 ms.
      await expect(menu(page)).toBeVisible();
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await expect(menuItem(page, "Reply in thread")).toBeVisible();
      expect(monitor.consoleErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });
});

test("closes on outside press, wheel scroll, resize, and route change", async ({ page }) => {
  await withApp(async (app) => {
    const workspace = await seedWorkspace(app);
    for (let index = 0; index < 25; index += 1) {
      await sendMessage(workspace.admin.client, workspace.roomId, { body: `Filler message ${index}` });
    }
    const monitor = monitorPage(page, app, [401]);
    await signInAndOpenRoom(page, app, workspace.admin.email, workspace.admin.password);
    const rows = page.getByRole("list", { name: "Messages" }).getByRole("listitem");
    await expect(rows.last()).toContainText("Filler message 24");

    await rows.last().getByTestId("message-body").click({ button: "right" });
    await expect(menu(page)).toBeVisible();
    await page.getByRole("heading", { level: 2, name: "#menus-room" }).click();
    await expect(menu(page)).toHaveCount(0);

    await rows.last().getByTestId("message-body").click({ button: "right" });
    await expect(menu(page)).toBeVisible();
    const scroller = (await page.locator(".timeline-scroll").boundingBox())!;
    await page.mouse.move(scroller.x + 8, scroller.y + 8);
    await page.mouse.wheel(0, -200);
    await expect(menu(page)).toHaveCount(0);

    await rows.last().getByTestId("message-body").click({ button: "right" });
    await expect(menu(page)).toBeVisible();
    await page.setViewportSize({ width: 1100, height: 700 });
    await expect(menu(page)).toHaveCount(0);

    await rows.last().getByTestId("message-body").click({ button: "right" });
    await expect(menu(page)).toBeVisible();
    await page.goBack();
    await expect(menu(page)).toHaveCount(0);
    expect(monitor.consoleErrors).toEqual([]);
  });
});

test("keeps a menu open when another member's message auto-scrolls the timeline, and closes it on wheel", async ({
  page,
}) => {
  await withApp(async (app) => {
    const workspace = await seedWorkspace(app);
    for (let index = 0; index < 25; index += 1) {
      await sendMessage(workspace.admin.client, workspace.roomId, { body: `Filler message ${index}` });
    }
    const monitor = monitorPage(page, app, [401]);
    await signInAndOpenRoom(page, app, workspace.admin.email, workspace.admin.password);
    const rows = page.getByRole("list", { name: "Messages" }).getByRole("listitem");
    await expect(rows.last()).toContainText("Filler message 24");
    const scroller = page.locator(".timeline-scroll");
    await expect
      .poll(() => scroller.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight))
      .toBeLessThan(2);

    await rows.last().getByTestId("message-body").click({ button: "right" });
    await expect(menu(page)).toBeVisible();
    const before = await scroller.evaluate((el) => el.scrollTop);

    await sendMessage(workspace.alice.client, workspace.roomId, { body: "Arrived while the menu was open" });
    await expect(page.getByText("Arrived while the menu was open")).toBeVisible();
    expect(await scroller.evaluate((el) => el.scrollTop)).toBeGreaterThan(before);
    await expect(menu(page)).toBeVisible();

    const box = (await scroller.boundingBox())!;
    await page.mouse.move(box.x + 8, box.y + 8);
    await page.mouse.wheel(0, -120);
    await expect(menu(page)).toHaveCount(0);
    expect(monitor.consoleErrors).toEqual([]);
  });
});

test("closes the menu when focus moves to the Quick Switcher and lets Escape close the dialog", async ({
  page,
}) => {
  await withApp(async (app) => {
    const workspace = await seedWorkspace(app);
    const own = await sendMessage(workspace.admin.client, workspace.roomId, { body: "Focus target" });
    const monitor = monitorPage(page, app, [401]);
    await signInAndOpenRoom(page, app, workspace.admin.email, workspace.admin.password);

    await messageRow(page, own.message.id).click({ button: "right" });
    await expect(menu(page)).toBeVisible();
    await page.keyboard.press("Control+k");
    const quickSwitcher = page.getByTestId("quick-switcher");
    await expect(quickSwitcher).toBeVisible();
    await expect(menu(page)).toHaveCount(0);
    // Closing the menu must not pull focus back out of the dialog.
    await expect(quickSwitcher.locator("input")).toBeFocused();

    await page.keyboard.press("Escape");
    await expect(quickSwitcher).toHaveCount(0);
    expect(monitor.consoleErrors).toEqual([]);
  });
});

test("keeps a hand-picked recipient over ?to= and explains a ?to= that matches no active member", async ({
  page,
}) => {
  await withApp(async (app) => {
    const workspace = await seedWorkspace(app);
    const bob = await joinViaInvite(app, workspace.admin.client, {
      email: "ctx-bob@example.test",
      handle: "ctx-bob",
      displayName: "Ctx Bob",
    });
    const monitor = monitorPage(page, app, [401]);
    await signInThroughUi(page, app, workspace.admin.email, workspace.admin.password);
    await waitForRealtimeConnected(page);

    // The picker loads first; the page's own preselect lookup is held until after the manual pick.
    let membersRequests = 0;
    let release: () => void = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/api/members", async (route) => {
      membersRequests += 1;
      if (membersRequests === 2) {
        await released;
      }
      await route.fallback();
    });
    await page.goto(`${app.baseUrl}/dm/new?to=${workspace.alice.userId}`);
    await page.getByRole("combobox", { name: "To" }).focus();
    await page.getByRole("option", { name: new RegExp(bob.displayName) }).click();
    await expect(page.getByTestId("new-dm-member-selected")).toContainText("Ctx Bob");
    release();
    await expect.poll(() => membersRequests).toBeGreaterThanOrEqual(2);
    await page.waitForTimeout(300);
    await expect(page.getByTestId("new-dm-member-selected")).toContainText("Ctx Bob");
    await expect(page.getByTestId("new-dm-member-selected")).not.toContainText("Ctx Alice");
    await expect(page.getByTestId("new-dm-preselect-missing")).toHaveCount(0);
    await page.unroute("**/api/members");

    // An id that is not an active member leaves the picker empty and says why.
    await page.goto(`${app.baseUrl}/dm/new?to=usr_doesnotexist0000`);
    await expect(page.getByTestId("new-dm-preselect-missing")).toBeVisible();
    await expect(page.getByTestId("new-dm-member-selected")).toHaveCount(0);

    // A valid id still preselects.
    await page.goto(`${app.baseUrl}/dm/new?to=${workspace.alice.userId}`);
    await expect(page.getByTestId("new-dm-member-selected")).toContainText("Ctx Alice");
    await expect(page.getByTestId("new-dm-preselect-missing")).toHaveCount(0);
    expect(monitor.consoleErrors).toEqual([]);
  });
});

test("sends no second member update from a menu opened before the first one started", async ({ page }) => {
  await withApp(async (app) => {
    const workspace = await seedWorkspace(app);
    const monitor = monitorPage(page, app, [401]);
    await signInThroughUi(page, app, workspace.admin.email, workspace.admin.password);
    await page.goto(`${app.baseUrl}/admin/members`);
    const aliceCard = page.locator("li.member-card", { hasText: "@ctx-alice" });
    await expect(aliceCard).toBeVisible();

    const patches: string[] = [];
    let release: () => void = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/api/admin/members/**", async (route) => {
      if (route.request().method() === "PATCH") {
        patches.push(route.request().postData() ?? "");
        await released;
      }
      await route.fallback();
    });

    // The menu captures its actions when it opens. Start an update from the card without a
    // pointer press (which would dismiss the menu), then choose from the still-open menu.
    await rightClick(aliceCard);
    await expect(menuItem(page, "Promote to Admin")).toBeVisible();
    await aliceCard.locator(".member-card-actions button").first().evaluate((button) => {
      (button as HTMLButtonElement).click();
    });
    await expect.poll(() => patches.length).toBe(1);
    await menuItem(page, "Deactivate").click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Deactivate", exact: true }).click();
    await page.waitForTimeout(300);
    expect(patches).toHaveLength(1);
    release();
    await expect(aliceCard.locator(".role-badge")).toHaveText("Admin");
    expect(monitor.consoleErrors).toEqual([]);
  });
});

test("asks before leaving a private Channel from the sidebar menu and the header, and leaves public ones at once", async ({
  page,
}) => {
  await withApp(async (app) => {
    const workspace = await seedWorkspace(app);
    const secret = await createChannel(workspace.admin.client, {
      slug: "secret-room",
      visibility: "private",
    });
    expect(
      (await workspace.admin.client.post(`/api/channels/${secret.channel.id}/members`, {
        json: { userId: workspace.alice.userId },
      })).status,
    ).toBeLessThan(300);
    const monitor = monitorPage(page, app, [401]);
    await signInAndOpenRoom(page, app, workspace.alice.email, workspace.alice.password);
    const leaves: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST" && request.url().endsWith("/leave")) {
        leaves.push(request.url());
      }
    });

    const channels = page.getByRole("navigation", { name: "Channels" });
    const secretRow = channels.locator(`li[data-conversation-id="${secret.channel.id}"]`);
    const confirm = page.getByRole("group", { name: "Confirm leave channel" });

    // Sidebar menu: the item only asks; Cancel keeps the Member in the Channel.
    await secretRow.getByRole("link").click({ button: "right" });
    await menuItem(page, "Leave channel").click();
    await expect(confirm).toBeVisible();
    await expect(confirm).toContainText("Someone will need to add you back");
    expect(leaves).toEqual([]);
    await confirm.getByRole("button", { name: "Cancel" }).click();
    await expect(confirm).toHaveCount(0);
    await expect(secretRow).toHaveCount(1);
    expect(leaves).toEqual([]);

    // Header button asks too.
    await secretRow.getByRole("link").click();
    await expect(page.getByRole("main").getByRole("heading", { level: 2, name: "#secret-room" })).toBeVisible();
    await page.getByRole("button", { name: "Leave Channel" }).click();
    await expect(confirm).toBeVisible();
    expect(leaves).toEqual([]);
    await confirm.getByRole("button", { name: "Cancel" }).click();
    await expect(confirm).toHaveCount(0);
    await page.getByRole("button", { name: "Leave Channel" }).click();
    await confirm.getByRole("button", { name: "Confirm leave" }).click();
    await expect(page).toHaveURL(`${app.baseUrl}/channels`);
    await expect(secretRow).toHaveCount(0);
    expect(leaves).toHaveLength(1);

    // Public Channels keep the one-click leave from the menu.
    const roomRow = channels.locator("li.channel-item", { hasText: "menus-room" }).first();
    await roomRow.getByRole("link").click({ button: "right" });
    await menuItem(page, "Leave channel").click();
    await expect(roomRow).toHaveCount(0);
    expect(leaves).toHaveLength(2);
    await expect(confirm).toHaveCount(0);
    expect(monitor.consoleErrors).toEqual([]);
  });
});

test("refreshes conversations after a 404 from the menu's leave and clears the error on navigation or after a few seconds", async ({
  page,
}) => {
  await withApp(async (app) => {
    const workspace = await seedWorkspace(app);
    const monitor = monitorPage(page, app, [401, 404]);
    await signInAndOpenRoom(page, app, workspace.alice.email, workspace.alice.password);
    const refreshes: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "GET" && new URL(request.url()).pathname === "/api/conversations") {
        refreshes.push(request.url());
      }
    });
    await page.route("**/api/channels/*/leave", (route) =>
      route.fulfill({
        status: 404,
        contentType: "application/json",
        body: JSON.stringify({ error: { code: "not_found", message: "That Channel is gone." } }),
      }),
    );
    const channels = page.getByRole("navigation", { name: "Channels" });
    const roomRow = channels.locator("li.channel-item", { hasText: "menus-room" }).first();
    const error = page.getByTestId("sidebar-menu-error");

    await roomRow.getByRole("link").click({ button: "right" });
    const before = refreshes.length;
    await menuItem(page, "Leave channel").click();
    await expect(error).toContainText("That Channel is gone.");
    await expect.poll(() => refreshes.length).toBeGreaterThan(before);

    // Navigating clears it.
    await channels.getByRole("link", { name: "#general", exact: true }).click();
    await expect(error).toHaveCount(0);

    // Otherwise it clears itself.
    await roomRow.getByRole("link").click({ button: "right" });
    await menuItem(page, "Leave channel").click();
    await expect(error).toBeVisible();
    await expect(error).toHaveCount(0, { timeout: 9_000 });
    expect(monitor.consoleErrors).toEqual([]);
  });
});
