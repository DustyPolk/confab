import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { expect, test, type BrowserContext, type Page } from "@playwright/test";

import {
  completeFirstRunSetup,
  createChannel,
  joinViaInvite,
  sendMessage,
  startApp,
  uniquePassword,
  type RunningApp,
} from "../harness";
import {
  monitorPage,
  openChannelMembers,
  signInThroughUi,
  signOutThroughUi,
  waitForRealtimeConnected,
  withApp,
} from "./support";

function channelsNav(page: Page) {
  return page.getByRole("navigation", { name: "Channels" });
}

function directMessagesNav(page: Page) {
  return page.getByRole("navigation", { name: "Direct messages" });
}

function timeline(page: Page, slug: string) {
  return page.getByRole("region", { name: `#${slug} Messages` });
}

function messageItems(page: Page, slug: string) {
  return timeline(page, slug).getByRole("list", { name: "Messages" }).getByRole("listitem");
}

function dmRegion(page: Page, counterpartName: string) {
  return page.getByRole("region", { name: `Messages with ${counterpartName}` });
}

function dmItems(page: Page, counterpartName: string) {
  return dmRegion(page, counterpartName).getByRole("list", { name: "Messages" }).getByRole("listitem");
}

test("delivers live Channel Messages between two browser contexts without reload", async ({
  page,
  browser,
}) => {
  await withApp(async (app) => {
    const adminEmail = "live-channel-admin@example.test";
    const adminPassword = uniquePassword("live-channel-admin");
    const setup = await completeFirstRunSetup(app, {
      workspaceName: "Live Channel Workspace",
      email: adminEmail,
      handle: "live-channel-admin",
      displayName: "Live Channel Admin",
      password: adminPassword,
    });
    expect(setup.response.status).toBe(201);
    const bob = await joinViaInvite(app, setup.client, {
      email: "bob-live-channel@example.test",
      handle: "bob-live-channel",
      displayName: "Bob Live Channel",
    });
    const room = await createChannel(setup.client, { slug: "live-channel", visibility: "public" });
    expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);

    const adminMonitor = monitorPage(page, app, [401]);
    const adminWebSockets: string[] = [];
    page.on("websocket", (socket) => adminWebSockets.push(socket.url()));
    const bobContext = await browser.newContext();
    const bobPage = await bobContext.newPage();
    const bobMonitor = monitorPage(bobPage, app, [401]);
    const bobWebSockets: string[] = [];
    bobPage.on("websocket", (socket) => bobWebSockets.push(socket.url()));
    try {
      await signInThroughUi(page, app, adminEmail, adminPassword);
      await signInThroughUi(bobPage, app, bob.email, bob.password);
      await channelsNav(page).getByRole("link", { name: "#live-channel" }).click();
      await channelsNav(bobPage).getByRole("link", { name: "#live-channel" }).click();
      await expect(timeline(page, "live-channel").getByText("No messages yet")).toBeVisible();
      await expect(timeline(bobPage, "live-channel").getByText("No messages yet")).toBeVisible();
      await waitForRealtimeConnected(page);
      await waitForRealtimeConnected(bobPage);

      // Exactly one authenticated same-origin WebSocket per tab.
      const expectedWebSocketUrl = `${app.baseUrl.replace(/^http/, "ws")}/ws`;
      expect(adminWebSockets).toEqual([expectedWebSocketUrl]);
      expect(bobWebSockets).toEqual([expectedWebSocketUrl]);

      // Admin sends optimistically; the HTTP response and WS event reconcile to
      // exactly one sent Message on both sides.
      await page.getByLabel("Message text").fill("Live hello from Admin");
      await page.getByRole("button", { name: "Send" }).click();
      const adminItem = messageItems(page, "live-channel").filter({
        hasText: "Live hello from Admin",
      });
      await expect(adminItem).toHaveCount(1);
      await expect(adminItem).toHaveAttribute("data-message-state", "sent");
      const bobItem = messageItems(bobPage, "live-channel").filter({
        hasText: "Live hello from Admin",
      });
      await expect(bobItem).toHaveCount(1);
      await expect(bobItem).toHaveAttribute("data-message-state", "sent");
      await expect(bobItem.getByText("Live Channel Admin", { exact: true })).toBeVisible();
      await expect(bobItem.getByTestId("message-author-avatar")).toBeVisible();

      // Bob replies without reloading; the Admin tab receives it live and keeps
      // the earlier Message exactly once.
      await bobPage.getByLabel("Message text").fill("Live reply from Bob");
      await bobPage.getByRole("button", { name: "Send" }).click();
      const bobReply = messageItems(page, "live-channel").filter({ hasText: "Live reply from Bob" });
      await expect(bobReply).toHaveCount(1);
      await expect(bobReply).toHaveAttribute("data-message-state", "sent");
      await expect(adminItem).toHaveCount(1);
      await expect(messageItems(page, "live-channel")).toHaveCount(2);
      await expect(messageItems(bobPage, "live-channel")).toHaveCount(2);

      // Sidebar last-activity tooltip updates live in both tabs.
      await expect(
        channelsNav(page).getByRole("link", { name: "#live-channel", exact: true }),
      ).toHaveAttribute("title", /Last activity:/);
      await expect(
        channelsNav(bobPage).getByRole("link", { name: "#live-channel", exact: true }),
      ).toHaveAttribute("title", /Last activity:/);

      // Nothing is in flight: the list still has two items after the live events settle.
      await expect(messageItems(page, "live-channel").first()).toContainText("Live hello from Admin");
      await expect(messageItems(bobPage, "live-channel").last()).toContainText("Live reply from Bob");

      expect(adminMonitor.externalRequests, "SPA must make no third-party requests").toEqual([]);
      expect(adminMonitor.failedRequests, "no requests should fail during live Message flow").toEqual([]);
      expect(adminMonitor.consoleErrors, "no unexpected console errors during live Message flow").toEqual([]);
      expect(bobMonitor.externalRequests, "SPA must make no third-party requests").toEqual([]);
      expect(bobMonitor.failedRequests, "no requests should fail during live Message flow").toEqual([]);
      expect(bobMonitor.consoleErrors, "no unexpected console errors during live Message flow").toEqual([]);
    } finally {
      await bobContext.close();
    }
  });
});

test("creates a DM live so both participants see the sidebar entry and Messages without reload", async ({
  page,
  browser,
}) => {
  await withApp(async (app) => {
    const adminEmail = "live-dm-admin@example.test";
    const adminPassword = uniquePassword("live-dm-admin");
    const setup = await completeFirstRunSetup(app, {
      workspaceName: "Live DM Workspace",
      email: adminEmail,
      handle: "live-dm-admin",
      displayName: "Live DM Admin",
      password: adminPassword,
    });
    expect(setup.response.status).toBe(201);
    const bob = await joinViaInvite(app, setup.client, {
      email: "bob-live-dm@example.test",
      handle: "bob-live-dm",
      displayName: "Bob Live DM",
    });

    const adminMonitor = monitorPage(page, app, [401]);
    const bobContext = await browser.newContext();
    const bobPage = await bobContext.newPage();
    const bobMonitor = monitorPage(bobPage, app, [401]);
    try {
      await signInThroughUi(page, app, adminEmail, adminPassword);
      await signInThroughUi(bobPage, app, bob.email, bob.password);
      await waitForRealtimeConnected(page);
      await waitForRealtimeConnected(bobPage);

      const bobDmNav = directMessagesNav(bobPage);
      await expect(bobDmNav.getByText("No direct messages yet.")).toBeVisible();

      // Admin starts a DM from the picker by sending the first Message.
      await directMessagesNav(page).getByRole("link", { name: "New message" }).click();
      await page.getByRole("combobox", { name: "To" }).focus();
      await expect(page.getByRole("option", { name: /Bob Live DM/ })).toBeVisible();
      await page.getByRole("option", { name: /Bob Live DM/ }).click();
      const newDmRegion = page.getByRole("region", { name: "New message to Bob Live DM" });
      await newDmRegion.getByLabel("Message text").fill("First live DM");
      await newDmRegion.getByRole("button", { name: "Send" }).click();

      await expect(page).toHaveURL((url) => /^\/dm\/cnv_[A-Za-z0-9_-]{16}$/.test(url.pathname));
      await expect(
        page.getByRole("main").getByRole("heading", { level: 2, name: "Bob Live DM" }),
      ).toBeVisible();
      await expect(dmItems(page, "Bob Live DM")).toHaveCount(1);
      await expect(dmItems(page, "Bob Live DM").first()).toContainText("First live DM");
      await expect(dmItems(page, "Bob Live DM").first()).toHaveAttribute("data-message-state", "sent");
      await expect(directMessagesNav(page).getByRole("link", { name: /Bob Live DM/ })).toBeVisible();

      // Bob's sidebar gains the DM live, without a reload, and opens to the first Message.
      const bobDmLink = bobDmNav.getByRole("link", { name: /Live DM Admin/ });
      await expect(bobDmLink).toBeVisible();
      await expect(bobDmLink.getByText("Live DM Admin", { exact: true })).toBeVisible();
      await expect(bobDmLink).toHaveAttribute("title", /@live-dm-admin/);
      await bobDmLink.click();
      await expect(bobPage).toHaveURL((url) => /^\/dm\/cnv_/.test(url.pathname));
      await expect(
        bobPage.getByRole("main").getByRole("heading", { level: 2, name: "Live DM Admin" }),
      ).toBeVisible();
      await expect(dmItems(bobPage, "Live DM Admin")).toHaveCount(1);
      await expect(dmItems(bobPage, "Live DM Admin").first()).toContainText("First live DM");

      // The conversation continues live in both directions.
      await page.getByLabel("Message text").fill("Second live DM");
      await page.getByRole("button", { name: "Send" }).click();
      await expect(
        dmItems(bobPage, "Live DM Admin").filter({ hasText: "Second live DM" }),
      ).toHaveCount(1);
      await expect(dmItems(page, "Bob Live DM")).toHaveCount(2);
      await bobPage.getByLabel("Message text").fill("Bob live reply");
      await bobPage.getByRole("button", { name: "Send" }).click();
      await expect(
        dmItems(page, "Bob Live DM").filter({ hasText: "Bob live reply" }),
      ).toHaveCount(1);
      await expect(dmItems(page, "Bob Live DM")).toHaveCount(3);
      await expect(dmItems(bobPage, "Live DM Admin")).toHaveCount(3);
      await expect(bobDmLink).toHaveAttribute("title", /Last activity:/);

      expect(adminMonitor.externalRequests, "SPA must make no third-party requests").toEqual([]);
      expect(adminMonitor.failedRequests, "no requests should fail during live DM flow").toEqual([]);
      expect(adminMonitor.consoleErrors, "no unexpected console errors during live DM flow").toEqual([]);
      expect(bobMonitor.externalRequests, "SPA must make no third-party requests").toEqual([]);
      expect(bobMonitor.failedRequests, "no requests should fail during live DM flow").toEqual([]);
      expect(bobMonitor.consoleErrors, "no unexpected console errors during live DM flow").toEqual([]);
    } finally {
      await bobContext.close();
    }
  });
});

test("updates sidebars and open Channel views live when Channel membership is added and removed", async ({
  page,
  browser,
}) => {
  await withApp(async (app) => {
    const adminEmail = "live-membership-admin@example.test";
    const adminPassword = uniquePassword("live-membership-admin");
    const setup = await completeFirstRunSetup(app, {
      workspaceName: "Live Membership Workspace",
      email: adminEmail,
      handle: "live-membership-admin",
      displayName: "Live Membership Admin",
      password: adminPassword,
    });
    expect(setup.response.status).toBe(201);
    const bob = await joinViaInvite(app, setup.client, {
      email: "bob-live-membership@example.test",
      handle: "bob-live-membership",
      displayName: "Bob Live Membership",
    });
    const publicRoom = await createChannel(setup.client, {
      slug: "live-members",
      visibility: "public",
    });

    const adminMonitor = monitorPage(page, app, [401]);
    const bobContext = await browser.newContext();
    const bobPage = await bobContext.newPage();
    const bobMonitor = monitorPage(bobPage, app, [401]);
    try {
      await signInThroughUi(page, app, adminEmail, adminPassword);
      await signInThroughUi(bobPage, app, bob.email, bob.password);

      // Bob is not a member: the direct route shows the join affordance and his
      // sidebar has no entry for the Channel.
      await bobPage.goto(`${app.baseUrl}/channels/live-members`);
      await expect(
        bobPage.getByRole("main").getByRole("heading", { name: "You are not a member of #live-members" }),
      ).toBeVisible();
      await expect(channelsNav(bobPage).getByRole("link", { name: "#live-members" })).toHaveCount(0);
      await waitForRealtimeConnected(bobPage);

      // Admin opens the Channel and adds Bob from its Members panel.
      await channelsNav(page).getByRole("link", { name: "#live-members" }).click();
      await expect(
        page.getByRole("main").getByRole("heading", { level: 2, name: "#live-members" }),
      ).toBeVisible();
      await waitForRealtimeConnected(page);
      await openChannelMembers(page);
      const addMember = page.getByRole("combobox", { name: "Add a Member" });
      await addMember.focus();
      await expect(page.getByRole("option", { name: /Bob Live Membership/ })).toBeVisible();
      await page.getByRole("option", { name: /Bob Live Membership/ }).click();
      await page.getByRole("button", { name: "Add to Channel" }).click();
      await expect(
        page.getByRole("button", { name: "Remove Bob Live Membership from #live-members" }),
      ).toBeVisible();

      // Bob's sidebar gains the Channel and his open page flips to the joined view.
      await expect(channelsNav(bobPage).getByRole("link", { name: "#live-members" })).toBeVisible();
      await expect(
        bobPage.getByRole("main").getByRole("heading", { level: 2, name: "#live-members" }),
      ).toBeVisible();
      await expect(timeline(bobPage, "live-members").getByText("No messages yet")).toBeVisible();
      await expect(bobPage.getByTestId("channel-members-toggle")).toBeVisible();

      // Removing Bob returns his open view to the join affordance and drops the
      // Channel from his sidebar, without a reload.
      await page.getByRole("button", { name: "Remove Bob Live Membership from #live-members" }).click();
      await expect(
        page.getByRole("button", { name: "Remove Bob Live Membership from #live-members" }),
      ).toHaveCount(0);
      await expect(
        bobPage.getByRole("main").getByRole("heading", { name: "You are not a member of #live-members" }),
      ).toBeVisible();
      await expect(channelsNav(bobPage).getByRole("link", { name: "#live-members" })).toHaveCount(0);
      await expect(
        bobPage.getByRole("main").getByRole("heading", { level: 3, name: "Members", exact: true }),
      ).toHaveCount(0);

      // Private Channel: the creator's tab sees it live in the sidebar; after
      // Bob is added there and then removed, his open private Channel view moves
      // to the generic denied state and his sidebar drops it.
      await createChannel(setup.client, { slug: "live-private-members", visibility: "private" });
      const adminPrivateLink = channelsNav(page).getByRole("link", { name: "#live-private-members" });
      await expect(adminPrivateLink).toBeVisible();
      await adminPrivateLink.click();
      await expect(
        page.getByRole("main").getByRole("heading", { level: 2, name: "#live-private-members" }),
      ).toBeVisible();
      await openChannelMembers(page);
      const privatePicker = page.getByRole("combobox", { name: "Add a Member" });
      await privatePicker.focus();
      await expect(page.getByRole("option", { name: /Bob Live Membership/ })).toBeVisible();
      await page.getByRole("option", { name: /Bob Live Membership/ }).click();
      await page.getByRole("button", { name: "Add to Channel" }).click();
      await expect(
        page.getByRole("button", { name: "Remove Bob Live Membership from #live-private-members" }),
      ).toBeVisible();

      const bobPrivateLink = channelsNav(bobPage).getByRole("link", { name: "#live-private-members" });
      await expect(bobPrivateLink).toBeVisible();
      await bobPrivateLink.click();
      await expect(
        bobPage.getByRole("main").getByRole("heading", { level: 2, name: "#live-private-members" }),
      ).toBeVisible();

      await page
        .getByRole("button", { name: "Remove Bob Live Membership from #live-private-members" })
        .click();
      await expect(
        bobPage.getByRole("main").getByRole("heading", { name: "Channel unavailable" }),
      ).toBeVisible();
      await expect(bobPage.getByRole("main").getByText("You cannot open this Channel")).toBeVisible();
      await expect(channelsNav(bobPage).getByRole("link", { name: "#live-private-members" })).toHaveCount(0);

      expect(adminMonitor.externalRequests, "SPA must make no third-party requests").toEqual([]);
      expect(adminMonitor.failedRequests, "no requests should fail during live membership flow").toEqual([]);
      expect(adminMonitor.consoleErrors, "no unexpected console errors during live membership flow").toEqual([]);
      expect(bobMonitor.externalRequests, "SPA must make no third-party requests").toEqual([]);
      expect(bobMonitor.failedRequests, "no requests should fail during live membership flow").toEqual([]);
      expect(bobMonitor.consoleErrors, "no unexpected console errors during live membership flow").toEqual([]);
    } finally {
      await bobContext.close();
    }
  });
});

test("reconnects after a forced connection drop and re-fetches the Message missed while offline", async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const dataDir = await mkdtemp(path.join(tmpdir(), "team-chat-realtime-reconnect-"));
  let app: RunningApp | undefined;
  let bobContext: BrowserContext | undefined;
  try {
    app = await startApp({ dataDir });
    const port = app.port;
    const adminEmail = "reconnect-browser-admin@example.test";
    const adminPassword = uniquePassword("reconnect-browser-admin");
    const setup = await completeFirstRunSetup(app, {
      workspaceName: "Reconnect Workspace",
      email: adminEmail,
      handle: "reconnect-admin",
      displayName: "Reconnect Admin",
      password: adminPassword,
    });
    expect(setup.response.status).toBe(201);
    const bob = await joinViaInvite(app, setup.client, {
      email: "bob-reconnect-browser@example.test",
      handle: "bob-reconnect-browser",
      displayName: "Bob Reconnect",
    });
    const room = await createChannel(setup.client, { slug: "live-reconnect", visibility: "public" });
    expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);

    bobContext = await browser.newContext();
    const bobPage = await bobContext.newPage();
    await signInThroughUi(bobPage, app, bob.email, bob.password);
    await channelsNav(bobPage).getByRole("link", { name: "#live-reconnect" }).click();
    await expect(timeline(bobPage, "live-reconnect").getByText("No messages yet")).toBeVisible();
    await waitForRealtimeConnected(bobPage);

    // Force a realistic drop: stop workerd (the WebSocket closes) and keep the
    // browser offline so reconnect attempts cannot succeed yet.
    await app.stop();
    await bobContext.setOffline(true);
    await expect(bobPage.locator(".shell")).toHaveAttribute("data-realtime-status", "reconnecting", {
      timeout: 15_000,
    });
    await expect(bobPage.getByTestId("realtime-status")).toContainText("Reconnecting…");

    // Restart workerd on the same origin and data directory. A Message posted
    // while Bob is still offline can only arrive through reconnect re-fetching.
    app = await startApp({ dataDir, port });
    const adminClient = app.client({ jar: setup.client.jar });
    const missed = await sendMessage(adminClient, room.channel.id, {
      body: "Missed while offline",
    });

    await bobContext.setOffline(false);
    await expect(bobPage.locator(".shell")).toHaveAttribute("data-realtime-status", "open", {
      timeout: 20_000,
    });
    const missedItem = messageItems(bobPage, "live-reconnect").filter({
      hasText: "Missed while offline",
    });
    await expect(missedItem).toHaveCount(1);
    await expect(missedItem).toHaveAttribute("data-message-state", "sent");
    await expect(
      channelsNav(bobPage).getByRole("link", { name: "#live-reconnect", exact: true }),
    ).toHaveAttribute("title", /Last activity:/);

    // Realtime keeps working after the reconnect with no duplicate of the missed Message.
    const live = await sendMessage(adminClient, room.channel.id, { body: "After reconnect" });
    await expect(
      messageItems(bobPage, "live-reconnect").filter({ hasText: "After reconnect" }),
    ).toHaveCount(1);
    await expect(messageItems(bobPage, "live-reconnect")).toHaveCount(2);
    expect(missed.message.id).not.toBe(live.message.id);
  } finally {
    await bobContext?.close();
    await app?.stop();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("keeps multiple tabs consistent through the shared session and signs them out together", async ({
  browser,
}) => {
  await withApp(async (app) => {
    const setup = await completeFirstRunSetup(app, {
      workspaceName: "Live Tabs Workspace",
      email: "live-tabs-admin@example.test",
      handle: "live-tabs-admin",
      displayName: "Live Tabs Admin",
      password: uniquePassword("live-tabs-admin"),
    });
    expect(setup.response.status).toBe(201);
    const bob = await joinViaInvite(app, setup.client, {
      email: "bob-live-tabs@example.test",
      handle: "bob-live-tabs",
      displayName: "Bob Live Tabs",
    });
    const room = await createChannel(setup.client, { slug: "live-tabs", visibility: "public" });
    expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);

    const bobContext = await browser.newContext();
    const tabOne = await bobContext.newPage();
    const tabTwo = await bobContext.newPage();
    const monitorOne = monitorPage(tabOne, app, [401]);
    const monitorTwo = monitorPage(tabTwo, app, [401]);
    try {
      await signInThroughUi(tabOne, app, bob.email, bob.password);
      // The second tab shares the same session cookie and opens the shell directly.
      await tabTwo.goto(`${app.baseUrl}/`);
      await expect(tabTwo.locator(".shell")).toBeVisible();
      await channelsNav(tabOne).getByRole("link", { name: "#live-tabs" }).click();
      await channelsNav(tabTwo).getByRole("link", { name: "#live-tabs" }).click();
      await expect(timeline(tabOne, "live-tabs").getByText("No messages yet")).toBeVisible();
      await expect(timeline(tabTwo, "live-tabs").getByText("No messages yet")).toBeVisible();
      await waitForRealtimeConnected(tabOne);
      await waitForRealtimeConnected(tabTwo);

      // A Message from outside the browser reaches both tabs live.
      await sendMessage(setup.client, room.channel.id, { body: "Both tabs see this" });
      for (const tab of [tabOne, tabTwo]) {
        await expect(
          messageItems(tab, "live-tabs").filter({ hasText: "Both tabs see this" }),
        ).toHaveCount(1);
      }

      // Sending in one tab appears live in the other without duplication.
      await tabOne.getByLabel("Message text").fill("Sent from tab one");
      await tabOne.getByRole("button", { name: "Send" }).click();
      await expect(
        messageItems(tabOne, "live-tabs").filter({ hasText: "Sent from tab one" }),
      ).toHaveAttribute("data-message-state", "sent");
      await expect(
        messageItems(tabTwo, "live-tabs").filter({ hasText: "Sent from tab one" }),
      ).toHaveCount(1);
      await expect(messageItems(tabOne, "live-tabs")).toHaveCount(2);
      await expect(messageItems(tabTwo, "live-tabs")).toHaveCount(2);

      // Signing out in one tab revokes the shared session and returns both tabs to sign-in.
      await signOutThroughUi(tabOne);
      await expect(tabOne).toHaveURL(`${app.baseUrl}/signin`);
      await expect(tabOne.getByRole("button", { name: "Sign in" })).toBeVisible();
      await expect(tabTwo).toHaveURL(`${app.baseUrl}/signin`);
      await expect(tabTwo.getByRole("button", { name: "Sign in" })).toBeVisible();
      await expect(tabTwo.locator(".shell")).toHaveCount(0);

      expect(monitorOne.externalRequests, "SPA must make no third-party requests").toEqual([]);
      expect(monitorOne.failedRequests, "no requests should fail during multi-tab flow").toEqual([]);
      expect(monitorOne.consoleErrors, "no unexpected console errors during multi-tab flow").toEqual([]);
      expect(monitorTwo.externalRequests, "SPA must make no third-party requests").toEqual([]);
      expect(monitorTwo.failedRequests, "no requests should fail during multi-tab flow").toEqual([]);
      expect(monitorTwo.consoleErrors, "no unexpected console errors during multi-tab flow").toEqual([]);
    } finally {
      await bobContext.close();
    }
  });
});

test("returns a deactivated Member to sign-in live and blocks sign-in until reactivation", async ({
  page,
}) => {
  await withApp(async (app) => {
    const setup = await completeFirstRunSetup(app, {
      workspaceName: "Deactivation Live Workspace",
      email: "deactivate-browser-admin@example.test",
      handle: "deactivate-browser-admin",
      displayName: "Deactivate Browser Admin",
      password: uniquePassword("deactivate-browser-admin"),
    });
    expect(setup.response.status).toBe(201);
    const bob = await joinViaInvite(app, setup.client, {
      email: "bob-deactivate-browser@example.test",
      handle: "bob-deactivate-browser",
      displayName: "Bob Deactivate",
      password: uniquePassword("bob-deactivate-browser"),
    });
    const bobId = bob.response.json<{ user: { id: string } }>().user.id;

    // The initial session probe (401), the revocation auth re-check (401), and
    // the rejected sign-in (401) are expected.
    const monitor = monitorPage(page, app, [401]);
    await signInThroughUi(page, app, bob.email, bob.password);
    await expect(page.getByRole("main").getByRole("heading", { level: 2, name: "#general" })).toBeVisible();
    await waitForRealtimeConnected(page);

    // Admin deactivates Bob while his tab is open; the socket is closed and the
    // tab returns to sign-in without a reload.
    expect(
      (await setup.client.patch(`/api/admin/members/${bobId}`, { json: { status: "deactivated" } })).status,
    ).toBe(200);
    await expect(page).toHaveURL(`${app.baseUrl}/signin`);
    await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
    await expect(page.locator(".shell")).toHaveCount(0);

    // Deactivated credentials are rejected until an Admin reactivates the Member.
    await page.getByLabel("Email").fill(bob.email);
    await page.getByLabel("Password").fill(bob.password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.getByRole("alert")).toContainText("Email or password is incorrect.");

    expect(
      (await setup.client.patch(`/api/admin/members/${bobId}`, { json: { status: "active" } })).status,
    ).toBe(200);
    await page.getByLabel("Email").fill(bob.email);
    await page.getByLabel("Password").fill(bob.password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page).toHaveURL(`${app.baseUrl}/`);
    await expect(page.getByRole("main").getByRole("heading", { level: 2, name: "#general" })).toBeVisible();
    await waitForRealtimeConnected(page);

    expect(monitor.externalRequests, "SPA must make no third-party requests").toEqual([]);
    expect(monitor.failedRequests, "no requests should fail during deactivation flow").toEqual([]);
    expect(monitor.consoleErrors, "no unexpected console errors during deactivation flow").toEqual([]);
  });
});
