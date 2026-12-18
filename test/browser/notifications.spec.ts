import { expect, test, type Page } from "@playwright/test";

import type { AuthSessionResponse } from "../../src/shared/api";
import {
  completeFirstRunSetup,
  createChannel,
  joinViaInvite,
  sendDirectMessage,
  sendMessage,
  uniquePassword,
} from "../harness";
import {
  monitorPage,
  openProfileDialog,
  signInThroughUi,
  waitForRealtimeConnected,
  withApp,
} from "./support";

function channelsNav(page: Page) {
  return page.getByRole("navigation", { name: "Channels" });
}

function sidebarEntry(page: Page, conversationId: string) {
  return page.locator(`li[data-conversation-id="${conversationId}"]`);
}

function unreadBadge(page: Page, conversationId: string) {
  return sidebarEntry(page, conversationId).getByTestId("conversation-unread-badge");
}

function mentionBadge(page: Page, conversationId: string) {
  return sidebarEntry(page, conversationId).getByTestId("conversation-mention-badge");
}

function faviconLink(page: Page) {
  return page.locator('link[rel="icon"]');
}

async function selectConversationNotificationLevel(
  page: Page,
  level: "all" | "mentions" | "muted",
): Promise<void> {
  await page.getByTestId("notification-preference-trigger").click();
  await expect(page.getByTestId("notification-preference-menu")).toBeVisible();
  await page.getByTestId(`notification-option-${level}`).click();
  await expect(page.getByTestId("notification-preference-trigger")).toHaveAttribute(
    "data-notification-preference",
    level,
  );
}

test("switches Channel notification preferences with live cross-tab sync, dimmed muted rows, silent @ badges, and live tab title + favicon counts", async ({
  browser,
}) => {
  await withApp(async (app) => {
    const workspaceName = "Notif Browser Workspace";
    const setup = await completeFirstRunSetup(app, {
      workspaceName,
      email: "notif-browser-admin@example.test",
      handle: "notif-browser-admin",
      displayName: "Notif Admin",
      password: uniquePassword("notif-browser-admin"),
    });
    expect(setup.response.status).toBe(201);

    const bob = await joinViaInvite(app, setup.client, {
      email: "bob-notif-browser@example.test",
      handle: "bob-notif-browser",
      displayName: "Bob Notif Browser",
      password: uniquePassword("bob-notif-browser"),
    });
    const room = await createChannel(setup.client, {
      slug: "alerts-room",
      visibility: "public",
    });
    expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);

    const bobContext = await browser.newContext();
    const tabOne = await bobContext.newPage();
    const tabTwo = await bobContext.newPage();
    const monitorOne = monitorPage(tabOne, app, [401]);
    const monitorTwo = monitorPage(tabTwo, app, [401]);

    try {
      await signInThroughUi(tabOne, app, bob.email, bob.password);
      await tabTwo.goto(`${app.baseUrl}/`);
      await expect(tabTwo.getByRole("navigation", { name: "Channels" })).toBeVisible();
      await waitForRealtimeConnected(tabOne);
      await waitForRealtimeConnected(tabTwo);

      // Default for Channels is "mentions".
      await expect(sidebarEntry(tabOne, room.channel.id)).toHaveAttribute(
        "data-notification-preference",
        "mentions",
      );
      await expect(tabOne).toHaveTitle(`${workspaceName} · Team Chat`);
      await expect(faviconLink(tabOne)).toHaveAttribute("href", "/favicon.svg");
      await expect(faviconLink(tabOne)).toHaveAttribute("data-unread-indicator", "false");

      // Regular non-mention message in "mentions" Channel shows sidebar unread badge
      // but does NOT increment document.title or flip favicon unread indicator.
      await sendMessage(setup.client, room.channel.id, { body: "Quiet channel update" });
      await expect(unreadBadge(tabOne, room.channel.id)).toHaveText("1");
      await expect(tabOne).toHaveTitle(`${workspaceName} · Team Chat`);
      await expect(faviconLink(tabOne)).toHaveAttribute("data-unread-indicator", "false");

      // Direct @mention in "mentions" Channel updates document.title and favicon in both tabs.
      await sendMessage(setup.client, room.channel.id, {
        body: "Ping @bob-notif-browser please take a look",
      });
      for (const tab of [tabOne, tabTwo]) {
        await expect(mentionBadge(tab, room.channel.id)).toHaveText("@ 1");
        await expect(tab).toHaveTitle(`(1) ${workspaceName} · Team Chat`);
        await expect(faviconLink(tab)).toHaveAttribute("href", "/favicon-unread.svg");
        await expect(faviconLink(tab)).toHaveAttribute("data-unread-indicator", "true");
      }

      // Opening the Channel clears reads, tab title, and favicon across both tabs.
      await channelsNav(tabOne).getByRole("link", { name: "#alerts-room" }).click();
      await expect(tabOne).toHaveTitle(`#alerts-room · ${workspaceName} · Team Chat`);
      await expect(tabTwo).toHaveTitle(`${workspaceName} · Team Chat`);
      await expect(faviconLink(tabOne)).toHaveAttribute("href", "/favicon.svg");
      await expect(faviconLink(tabTwo)).toHaveAttribute("data-unread-indicator", "false");

      // Mute #alerts-room from the Channel header in tabOne -> syncs live to tabTwo and dims both rows.
      await selectConversationNotificationLevel(tabOne, "muted");
      for (const tab of [tabOne, tabTwo]) {
        const row = sidebarEntry(tab, room.channel.id);
        await expect(row).toHaveClass(/\bis-muted\b/);
        await expect(row).toHaveAttribute("data-notification-preference", "muted");
      }

      // Return tabOne to #general; Admin posts both a regular message and a direct @mention
      // in muted #alerts-room -> regular badge suppressed, silent @ badge kept, title/favicon clean!
      await channelsNav(tabOne).getByRole("link", { name: "#general" }).click();
      await expect(tabOne.getByRole("main").getByRole("heading", { level: 2, name: "#general" })).toBeVisible();

      await sendMessage(setup.client, room.channel.id, { body: "Muted noise" });
      await sendMessage(setup.client, room.channel.id, {
        body: "Muted mention @bob-notif-browser",
      });
      for (const tab of [tabOne, tabTwo]) {
        await expect(mentionBadge(tab, room.channel.id)).toHaveText("@ 1");
        await expect(mentionBadge(tab, room.channel.id)).toHaveClass(/\bmention-badge--muted\b/);
        await expect(unreadBadge(tab, room.channel.id)).toHaveCount(0);
        await expect(tab).toHaveTitle(`${workspaceName} · Team Chat`);
        await expect(faviconLink(tab)).toHaveAttribute("data-unread-indicator", "false");
      }

      // Open #alerts-room, switch preference to "all", return to #general, and verify
      // even non-mention messages now drive document.title and favicon unread indicator.
      await channelsNav(tabOne).getByRole("link", { name: "#alerts-room" }).click();
      await expect(mentionBadge(tabOne, room.channel.id)).toHaveCount(0);
      await selectConversationNotificationLevel(tabOne, "all");
      await expect(sidebarEntry(tabTwo, room.channel.id)).toHaveAttribute(
        "data-notification-preference",
        "all",
      );
      await expect(sidebarEntry(tabTwo, room.channel.id)).not.toHaveClass(/\bis-muted\b/);

      await channelsNav(tabOne).getByRole("link", { name: "#general" }).click();
      await expect(tabOne.getByRole("main").getByRole("heading", { level: 2, name: "#general" })).toBeVisible();
      await sendMessage(setup.client, room.channel.id, { body: "Every message counts now" });
      await expect(unreadBadge(tabOne, room.channel.id)).toHaveText("1");
      await expect(tabOne).toHaveTitle(`(1) ${workspaceName} · Team Chat`);
      await expect(faviconLink(tabOne)).toHaveAttribute("href", "/favicon-unread.svg");

      // Reloading persists the "all" preference from the server.
      await tabOne.reload();
      await waitForRealtimeConnected(tabOne);
      await expect(sidebarEntry(tabOne, room.channel.id)).toHaveAttribute(
        "data-notification-preference",
        "all",
      );
      await expect(tabOne).toHaveTitle(`(1) ${workspaceName} · Team Chat`);

      expect(monitorOne.externalRequests, "SPA must make no third-party requests").toEqual([]);
      expect(monitorOne.failedRequests, "no requests should fail").toEqual([]);
      expect(monitorOne.consoleErrors, "no unexpected console errors").toEqual([]);
      expect(monitorTwo.externalRequests, "SPA must make no third-party requests").toEqual([]);
      expect(monitorTwo.failedRequests, "no requests should fail").toEqual([]);
      expect(monitorTwo.consoleErrors, "no unexpected console errors").toEqual([]);
    } finally {
      await bobContext.close();
    }
  });
});

test("supports DM notification preference controls and persists per-device ProfileDialog notification settings", async ({
  page,
}) => {
  await withApp(async (app) => {
    const workspaceName = "DM Notif Settings Workspace";
    const setup = await completeFirstRunSetup(app, {
      workspaceName,
      email: "dm-notif-admin@example.test",
      handle: "dm-notif-admin",
      displayName: "DM Notif Admin",
      password: uniquePassword("dm-notif-admin"),
    });
    expect(setup.response.status).toBe(201);

    const bob = await joinViaInvite(app, setup.client, {
      email: "bob-dm-notif@example.test",
      handle: "bob-dm-notif",
      displayName: "Bob DM Notif",
      password: uniquePassword("bob-dm-notif"),
    });
    const bobId = bob.response.json<AuthSessionResponse>().user.id;

    const dm = await sendDirectMessage(setup.client, bobId, { body: "Ping via DM" });
    const dmId = dm.conversation.id;

    const monitor = monitorPage(page, app, [401]);
    await signInThroughUi(page, app, bob.email, bob.password);
    await waitForRealtimeConnected(page);

    // DMs default to "all", so the unread DM increments document.title and flips the favicon immediately.
    await expect(sidebarEntry(page, dmId)).toHaveAttribute("data-notification-preference", "all");
    await expect(page).toHaveTitle(`(1) ${workspaceName} · Team Chat`);
    await expect(faviconLink(page)).toHaveAttribute("data-unread-indicator", "true");

    // Open the DM -> clears tab title and favicon; switch DM header preference to "muted".
    await sidebarEntry(page, dmId).getByRole("link").click();
    await expect(page).toHaveTitle(`Direct message with DM Notif Admin · ${workspaceName} · Team Chat`);
    await expect(faviconLink(page)).toHaveAttribute("data-unread-indicator", "false");

    await selectConversationNotificationLevel(page, "muted");
    await expect(sidebarEntry(page, dmId)).toHaveClass(/\bis-muted\b/);

    // Configure per-device notification settings in ProfileDialog -> Notifications tab.
    const dialog = await openProfileDialog(page);
    await dialog.getByTestId("profile-tab-notifications").click();
    await expect(dialog.getByTestId("notification-permission-status")).toBeVisible();

    const soundToggle = dialog.getByTestId("sound-notifications-toggle");
    await expect(soundToggle).not.toBeChecked();
    await soundToggle.check();
    await expect(soundToggle).toBeChecked();

    await dialog.getByRole("button", { name: "Close" }).click();
    await expect(dialog).toHaveCount(0);

    // Reloading preserves the localStorage sound preference on this device.
    await page.reload();
    await waitForRealtimeConnected(page);
    const reopened = await openProfileDialog(page);
    await reopened.getByTestId("profile-tab-notifications").click();
    await expect(reopened.getByTestId("sound-notifications-toggle")).toBeChecked();

    expect(monitor.externalRequests, "SPA must make no third-party requests").toEqual([]);
    expect(monitor.failedRequests, "no requests should fail").toEqual([]);
    expect(monitor.consoleErrors, "no unexpected console errors").toEqual([]);
  });
});
