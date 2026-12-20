import { expect, test, type Page } from "@playwright/test";

import {
  completeFirstRunSetup,
  createChannel,
  joinViaInvite,
  sendDirectMessage,
  sendMessage,
  sendReply,
  uniquePassword,
} from "../harness";
import {
  monitorPage,
  signInThroughUi,
  waitForRealtimeConnected,
  withApp,
} from "./support";

function channelsNav(page: Page) {
  return page.getByRole("navigation", { name: "Channels" });
}

function timeline(page: Page, slug: string) {
  return page.getByRole("region", { name: `#${slug} Messages` });
}

function messageItems(page: Page, slug: string) {
  return timeline(page, slug).getByRole("list", { name: "Messages" }).getByRole("listitem");
}

function sidebarEntry(page: Page, conversationId: string) {
  return page.locator(`li[data-conversation-id="${conversationId}"]`);
}

function unreadBadge(page: Page, conversationId: string) {
  return sidebarEntry(page, conversationId).getByTestId("conversation-unread-badge");
}

function rootItem(page: Page, slug: string, body: string) {
  return messageItems(page, slug).filter({ hasText: body });
}

function threadRegion(page: Page) {
  return page.getByRole("region", { name: "Thread", exact: true });
}

function threadReplyItems(page: Page) {
  return threadRegion(page).getByRole("list", { name: "Replies" }).getByRole("listitem");
}

test("shows sidebar unread badges, clears them when the Conversation opens, and syncs reads across tabs", async ({
  browser,
}) => {
  await withApp(async (app) => {
    const adminEmail = "read-browser-admin@example.test";
    const adminPassword = uniquePassword("read-browser-admin");
    const setup = await completeFirstRunSetup(app, {
      workspaceName: "Read Browser Workspace",
      email: adminEmail,
      handle: "read-browser-admin",
      displayName: "Read Browser Admin",
      password: adminPassword,
    });
    expect(setup.response.status).toBe(201);
    const bob = await joinViaInvite(app, setup.client, {
      email: "bob-read-browser@example.test",
      handle: "bob-read-browser",
      displayName: "Bob Read Browser",
      password: uniquePassword("bob-read-browser"),
    });
    const room = await createChannel(setup.client, {
      slug: "read-browser-room",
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

      // No badge before another Member posts.
      await expect(unreadBadge(tabOne, room.channel.id)).toHaveCount(0);

      // The Admin posts a root via the API: both of Bob's tabs show Bob's unread
      // badge live (all tabs of the affected User receive read-state updates).
      await sendMessage(setup.client, room.channel.id, { body: "First unread root" });
      for (const tab of [tabOne, tabTwo]) {
        const badge = unreadBadge(tab, room.channel.id);
        await expect(badge).toBeVisible();
        await expect(badge).toHaveText("1");
        await expect(badge).toHaveAttribute("data-unread-count", "1");
        await expect(badge).toHaveAttribute("aria-label", "1 unread message");
      }

      // Opening the Channel in tab one advances the read position and clears the
      // badge in both tabs (the second tab receives the read-state update).
      await channelsNav(tabOne).getByRole("link", { name: "#read-browser-room" }).click();
      await expect(timeline(tabOne, "read-browser-room").getByText("First unread root")).toBeVisible();
      for (const tab of [tabOne, tabTwo]) {
        await expect(unreadBadge(tab, room.channel.id)).toHaveCount(0);
      }

      // Return both tabs to #general, then post again: neither tab is viewing the
      // Channel, so the badge stays until a tab opens it.
      await channelsNav(tabOne).getByRole("link", { name: "#general" }).click();
      await expect(tabOne.getByRole("main").getByRole("heading", { level: 2, name: "#general" })).toBeVisible();
      await sendMessage(setup.client, room.channel.id, { body: "Second unread root" });
      for (const tab of [tabOne, tabTwo]) {
        const badge = unreadBadge(tab, room.channel.id);
        await expect(badge).toBeVisible();
        await expect(badge).toHaveText("1");
      }

      // Opening the Channel in tab two clears the badge in both tabs.
      await channelsNav(tabTwo).getByRole("link", { name: "#read-browser-room" }).click();
      await expect(timeline(tabTwo, "read-browser-room").getByText("Second unread root")).toBeVisible();
      for (const tab of [tabOne, tabTwo]) {
        await expect(unreadBadge(tab, room.channel.id)).toHaveCount(0);
      }

      // With tab two viewing the Channel, a new root arrives live and is marked
      // read automatically while the page is visible; tab one syncs to read.
      await sendMessage(setup.client, room.channel.id, { body: "Live root while open" });
      await expect(
        messageItems(tabTwo, "read-browser-room").filter({ hasText: "Live root while open" }),
      ).toHaveCount(1);
      await expect(unreadBadge(tabTwo, room.channel.id)).toHaveCount(0);
      await expect(unreadBadge(tabOne, room.channel.id)).toHaveCount(0);
      // The active tab's Message list contains all three roots in order.
      await expect(messageItems(tabTwo, "read-browser-room")).toHaveCount(3);

      expect(monitorOne.externalRequests, "SPA must make no third-party requests").toEqual([]);
      expect(monitorOne.failedRequests, "no requests should fail during read-state flow").toEqual([]);
      expect(monitorOne.consoleErrors, "no unexpected console errors during read-state flow").toEqual([]);
      expect(monitorTwo.externalRequests, "SPA must make no third-party requests").toEqual([]);
      expect(monitorTwo.failedRequests, "no requests should fail during read-state flow").toEqual([]);
      expect(monitorTwo.consoleErrors, "no unexpected console errors during read-state flow").toEqual([]);
    } finally {
      await bobContext.close();
    }
  });
});

test("shows Thread root unread Reply indicators for participants, clears them when the Thread opens, and updates live without inflating Conversation unread", async ({
  browser,
}) => {
  await withApp(async (app) => {
    const adminEmail = "thread-read-browser-admin@example.test";
    const adminPassword = uniquePassword("thread-read-browser-admin");
    const setup = await completeFirstRunSetup(app, {
      workspaceName: "Thread Read Browser Workspace",
      email: adminEmail,
      handle: "thread-read-browser-admin",
      displayName: "Thread Read Admin",
      password: adminPassword,
    });
    expect(setup.response.status).toBe(201);
    const bob = await joinViaInvite(app, setup.client, {
      email: "bob-thread-read-browser@example.test",
      handle: "bob-thread-read-browser",
      displayName: "Bob Thread Read",
      password: uniquePassword("bob-thread-read-browser"),
    });
    const carol = await joinViaInvite(app, setup.client, {
      email: "carol-thread-read-browser@example.test",
      handle: "carol-thread-read-browser",
      displayName: "Carol Thread Read",
      password: uniquePassword("carol-thread-read-browser"),
    });
    const room = await createChannel(setup.client, {
      slug: "thread-read-browser-room",
      visibility: "public",
    });
    expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);
    expect((await carol.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);

    // Admin roots (1); Bob replies (2) and becomes a participant read at 2; Admin
    // replies again (3), which is Unread for Bob's Thread indicator.
    const root = await sendMessage(setup.client, room.channel.id, {
      body: "Thread root in browser",
    });
    await sendReply(bob.client, room.channel.id, root.message.id, { body: "Bob first reply" });
    await sendReply(setup.client, room.channel.id, root.message.id, { body: "Admin first reply" });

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

      // The Admin's root is Unread for Bob's Conversation sidebar before he opens it.
      for (const tab of [tabOne, tabTwo]) {
        await expect(unreadBadge(tab, room.channel.id)).toHaveText("1");
      }

      // Opening the Channel clears Conversation unread but not the Thread's unread
      // Replies: Bob's root indicator shows one unread Reply.
      await channelsNav(tabOne).getByRole("link", { name: "#thread-read-browser-room" }).click();
      const tabOneRoot = rootItem(tabOne, "thread-read-browser-room", "Thread root in browser");
      await expect(tabOneRoot.getByTestId("thread-reply-count")).toHaveText("2 replies");
      const tabOneIndicator = tabOneRoot.getByTestId("thread-unread-indicator");
      await expect(tabOneIndicator).toBeVisible();
      await expect(tabOneIndicator).toHaveText("1 unread reply");
      for (const tab of [tabOne, tabTwo]) {
        await expect(unreadBadge(tab, room.channel.id)).toHaveCount(0);
      }

      // The second tab also opens the Channel: the viewer-specific indicator is
      // populated from the main-timeline root snapshot for Bob.
      await channelsNav(tabTwo).getByRole("link", { name: "#thread-read-browser-room" }).click();
      const tabTwoRoot = rootItem(tabTwo, "thread-read-browser-room", "Thread root in browser");
      await expect(tabTwoRoot.getByTestId("thread-unread-indicator")).toHaveText("1 unread reply");

      // Opening the Thread in tab one advances Bob's Thread read position; the
      // indicator clears in both tabs through the read-state event.
      await tabOneIndicator.click();
      await expect(threadRegion(tabOne)).toBeVisible();
      await expect(threadReplyItems(tabOne)).toHaveCount(2);
      await expect(tabOneRoot.getByTestId("thread-unread-indicator")).toHaveCount(0);
      await expect(tabTwoRoot.getByTestId("thread-unread-indicator")).toHaveCount(0);
      await threadRegion(tabOne).getByRole("button", { name: "Close thread" }).click();

      // A new Reply from the Admin while both tabs view the Channel (no Thread
      // panel open) makes the root indicator appear again without inflating
      // Conversation unread or the sidebar badge.
      await sendReply(setup.client, room.channel.id, root.message.id, {
        body: "Admin second reply",
      });
      for (const [tab, locator] of [
        [tabOne, tabOneRoot],
        [tabTwo, tabTwoRoot],
      ] as const) {
        await expect(locator.getByTestId("thread-reply-count")).toHaveText("3 replies");
        const indicator = locator.getByTestId("thread-unread-indicator");
        await expect(indicator).toBeVisible();
        await expect(indicator).toHaveText("1 unread reply");
        await expect(unreadBadge(tab, room.channel.id)).toHaveCount(0);
      }

      // Opening the Thread again clears the indicator in both tabs.
      await tabOneRoot.getByTestId("thread-unread-indicator").click();
      await expect(threadRegion(tabOne)).toBeVisible();
      await expect(tabOneRoot.getByTestId("thread-unread-indicator")).toHaveCount(0);
      await expect(tabTwoRoot.getByTestId("thread-unread-indicator")).toHaveCount(0);

      // A non-participant Member sees the reply count but never a Thread unread indicator.
      const carolContext = await browser.newContext();
      const carolPage = await carolContext.newPage();
      const carolMonitor = monitorPage(carolPage, app, [401]);
      try {
        await signInThroughUi(carolPage, app, carol.email, carol.password);
        await channelsNav(carolPage).getByRole("link", { name: "#thread-read-browser-room" }).click();
        const carolRoot = rootItem(carolPage, "thread-read-browser-room", "Thread root in browser");
        await expect(carolRoot.getByTestId("thread-reply-count")).toHaveText("3 replies");
        await expect(carolRoot.getByTestId("thread-unread-indicator")).toHaveCount(0);
        expect(carolMonitor.failedRequests, "no requests should fail for a non-participant").toEqual([]);
        expect(carolMonitor.consoleErrors, "no unexpected console errors for a non-participant").toEqual([]);
      } finally {
        await carolContext.close();
      }

      expect(monitorOne.failedRequests, "no requests should fail during Thread read-state flow").toEqual([]);
      expect(monitorOne.consoleErrors, "no unexpected console errors during Thread read-state flow").toEqual([]);
      expect(monitorTwo.failedRequests, "no requests should fail during Thread read-state flow").toEqual([]);
      expect(monitorTwo.consoleErrors, "no unexpected console errors during Thread read-state flow").toEqual([]);
    } finally {
      await bobContext.close();
    }
  });
});

test("does not mark a Conversation read while the page is hidden, then marks on visibility return", async ({
  page,
}) => {
  await withApp(async (app) => {
    const adminEmail = "hidden-read-admin@example.test";
    const adminPassword = uniquePassword("hidden-read-admin");
    const setup = await completeFirstRunSetup(app, {
      workspaceName: "Hidden Read Workspace",
      email: adminEmail,
      handle: "hidden-read-admin",
      displayName: "Hidden Read Admin",
      password: adminPassword,
    });
    expect(setup.response.status).toBe(201);
    const bob = await joinViaInvite(app, setup.client, {
      email: "bob-hidden-read@example.test",
      handle: "bob-hidden-read",
      displayName: "Bob Hidden Read",
      password: uniquePassword("bob-hidden-read"),
    });
    const room = await createChannel(setup.client, {
      slug: "hidden-read-room",
      visibility: "public",
    });
    expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);

    const monitor = monitorPage(page, app, [401]);
    const readRequests: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST" && request.url().endsWith(`/${room.channel.id}/read`)) {
        readRequests.push(request.url());
      }
    });

    await signInThroughUi(page, app, bob.email, bob.password);
    await waitForRealtimeConnected(page);
    await sendMessage(setup.client, room.channel.id, { body: "Hidden unread root" });
    await expect(unreadBadge(page, room.channel.id)).toHaveText("1");

    // Simulate the tab becoming hidden before Bob opens the Channel.
    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => "hidden",
      });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await channelsNav(page).getByRole("link", { name: "#hidden-read-room" }).click();
    await expect(timeline(page, "hidden-read-room").getByText("Hidden unread root")).toBeVisible();
    // Give the debounce window time to pass: nothing is marked while hidden.
    await page.waitForTimeout(350);
    expect(readRequests, "hidden tabs must not mark read").toEqual([]);
    await expect(unreadBadge(page, room.channel.id)).toHaveText("1");

    // Returning to visible marks the loaded Message read and clears the badge.
    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => "visible",
      });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await expect(unreadBadge(page, room.channel.id)).toHaveCount(0);
    expect(readRequests.length).toBeGreaterThan(0);
    await expect(timeline(page, "hidden-read-room").getByText("Hidden unread root")).toBeVisible();

    expect(monitor.externalRequests, "SPA must make no third-party requests").toEqual([]);
    expect(monitor.failedRequests, "no requests should fail during visibility flow").toEqual([]);
    expect(monitor.consoleErrors, "no unexpected console errors during visibility flow").toEqual([]);
  });
});

test("treats prior Channel history as read for a Member who joins later and marks only newer Messages unread", async ({
  page,
}) => {
  await withApp(async (app) => {
    const adminEmail = "join-read-admin@example.test";
    const adminPassword = uniquePassword("join-read-admin");
    const setup = await completeFirstRunSetup(app, {
      workspaceName: "Join Read Workspace",
      email: adminEmail,
      handle: "join-read-admin",
      displayName: "Join Read Admin",
      password: adminPassword,
    });
    expect(setup.response.status).toBe(201);
    const bob = await joinViaInvite(app, setup.client, {
      email: "bob-join-read@example.test",
      handle: "bob-join-read",
      displayName: "Bob Join Read",
      password: uniquePassword("bob-join-read"),
    });
    const room = await createChannel(setup.client, {
      slug: "join-read-room",
      visibility: "public",
    });
    // Prior history exists before Bob joins.
    await sendMessage(setup.client, room.channel.id, { body: "History one" });
    await sendMessage(setup.client, room.channel.id, { body: "History two" });
    expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);

    const monitor = monitorPage(page, app, [401]);
    await signInThroughUi(page, app, bob.email, bob.password);
    await waitForRealtimeConnected(page);
    // Joining initialized Bob's read position at the newest sequence.
    await expect(unreadBadge(page, room.channel.id)).toHaveCount(0);

    // A new Message after joining is Unread.
    await sendMessage(setup.client, room.channel.id, { body: "New after join" });
    await expect(unreadBadge(page, room.channel.id)).toHaveText("1");

    // Opening the Channel shows all retained history and clears the badge.
    await channelsNav(page).getByRole("link", { name: "#join-read-room" }).click();
    await expect(timeline(page, "join-read-room").getByText("History one")).toBeVisible();
    await expect(timeline(page, "join-read-room").getByText("History two")).toBeVisible();
    await expect(timeline(page, "join-read-room").getByText("New after join")).toBeVisible();
    await expect(messageItems(page, "join-read-room")).toHaveCount(3);
    await expect(unreadBadge(page, room.channel.id)).toHaveCount(0);

    expect(monitor.externalRequests, "SPA must make no third-party requests").toEqual([]);
    expect(monitor.failedRequests, "no requests should fail during join-init flow").toEqual([]);
    expect(monitor.consoleErrors, "no unexpected console errors during join-init flow").toEqual([]);
  });
});

test("shows 99+ in the sidebar badge, its label, and the tab title once the unread count reaches the cap", async ({
  page,
}) => {
  await withApp(
    async (app) => {
      const setup = await completeFirstRunSetup(app, {
        workspaceName: "Cap Read Workspace",
        email: "cap-read-admin@example.test",
        handle: "cap-read-admin",
        displayName: "Cap Read Admin",
        password: uniquePassword("cap-read-admin"),
      });
      expect(setup.response.status).toBe(201);
      const bob = await joinViaInvite(app, setup.client, {
        email: "bob-cap-read@example.test",
        handle: "bob-cap-read",
        displayName: "Bob Cap Read",
        password: uniquePassword("bob-cap-read"),
      });
      const room = await createChannel(setup.client, { slug: "cap-read-room", visibility: "public" });
      expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);
      const preferences = await bob.client.put(`/api/conversations/${room.channel.id}/notifications`, {
        json: { level: "all" },
      });
      expect(preferences.status).toBe(200);

      const monitor = monitorPage(page, app, [401]);
      await signInThroughUi(page, app, bob.email, bob.password);
      await waitForRealtimeConnected(page);

      for (let index = 1; index <= 99; index += 1) {
        await sendMessage(setup.client, room.channel.id, { body: `Cap root ${index}` });
      }
      const badge = unreadBadge(page, room.channel.id);
      await expect(badge).toHaveText("99");
      await expect(badge).toHaveAttribute("aria-label", "99 unread messages");

      await sendMessage(setup.client, room.channel.id, { body: "Cap root 100" });
      await sendMessage(setup.client, room.channel.id, { body: "Cap root 101" });
      await expect(badge).toHaveText("99+");
      await expect(badge).toHaveAttribute("aria-label", "99+ unread messages");
      await expect(page).toHaveTitle(/^\(99\+\) /);

      // The wider badge stays inside its sidebar row.
      const entryBox = await sidebarEntry(page, room.channel.id).boundingBox();
      const badgeBox = await badge.boundingBox();
      expect(entryBox).not.toBeNull();
      expect(badgeBox).not.toBeNull();
      expect(badgeBox!.x + badgeBox!.width).toBeLessThanOrEqual(entryBox!.x + entryBox!.width);
      expect(badgeBox!.y).toBeGreaterThanOrEqual(entryBox!.y);
      expect(badgeBox!.y + badgeBox!.height).toBeLessThanOrEqual(entryBox!.y + entryBox!.height);
      if (process.env.CONFAB_SHOT_DIR !== undefined) {
        await page.getByRole("navigation", { name: "Channels" }).screenshot({
          path: `${process.env.CONFAB_SHOT_DIR}/sidebar-99-plus.png`,
        });
      }

      expect(monitor.externalRequests, "SPA must make no third-party requests").toEqual([]);
      expect(monitor.failedRequests, "no requests should fail during the cap flow").toEqual([]);
      expect(monitor.consoleErrors, "no unexpected console errors during the cap flow").toEqual([]);
    },
    { env: { MESSAGE_SEND_RATE_LIMIT_MAX: "500" } },
  );
});

test("starts a new DM with the creator read and the recipient unread, and clears the recipient badge when the DM opens", async ({
  browser,
}) => {
  await withApp(async (app) => {
    const adminEmail = "dm-read-browser-admin@example.test";
    const adminPassword = uniquePassword("dm-read-browser-admin");
    const setup = await completeFirstRunSetup(app, {
      workspaceName: "DM Read Browser Workspace",
      email: adminEmail,
      handle: "dm-read-browser-admin",
      displayName: "DM Read Admin",
      password: adminPassword,
    });
    expect(setup.response.status).toBe(201);
    const bob = await joinViaInvite(app, setup.client, {
      email: "bob-dm-read-browser@example.test",
      handle: "bob-dm-read-browser",
      displayName: "Bob DM Read",
      password: uniquePassword("bob-dm-read-browser"),
    });
    const bobId = bob.response.json<{ user: { id: string } }>().user.id;

    const dm = await sendDirectMessage(setup.client, bobId, { body: "First DM in browser" });
    const dmId = dm.conversation.id;

    const adminContext = await browser.newContext();
    const adminPage = await adminContext.newPage();
    const bobContext = await browser.newContext();
    const bobPage = await bobContext.newPage();
    const adminMonitor = monitorPage(adminPage, app, [401]);
    const bobMonitor = monitorPage(bobPage, app, [401]);
    try {
      await signInThroughUi(adminPage, app, adminEmail, adminPassword);
      await signInThroughUi(bobPage, app, bob.email, bob.password);
      await waitForRealtimeConnected(adminPage);
      await waitForRealtimeConnected(bobPage);

      // The creator starts at the first Message: no unread badge for Admin.
      await expect(unreadBadge(adminPage, dmId)).toHaveCount(0);
      // The recipient sees the DM with one unread Message.
      const bobBadge = unreadBadge(bobPage, dmId);
      await expect(bobBadge).toBeVisible();
      await expect(bobBadge).toHaveText("1");
      await expect(bobBadge).toHaveAttribute("aria-label", "1 unread message");

      // Bob opens the DM from the sidebar: the Message loads and the badge clears.
      await sidebarEntry(bobPage, dmId).getByRole("link").click();
      await expect(
        bobPage.getByRole("region", { name: "Messages with DM Read Admin" }).getByText("First DM in browser"),
      ).toBeVisible();
      await expect(unreadBadge(bobPage, dmId)).toHaveCount(0);
      await expect(unreadBadge(adminPage, dmId)).toHaveCount(0);

      // Bob leaves the DM view. A new DM Message from Admin while Bob is on
      // #general makes the DM badge appear live; opening the DM clears it.
      await channelsNav(bobPage).getByRole("link", { name: "#general" }).click();
      await expect(
        bobPage.getByRole("main").getByRole("heading", { level: 2, name: "#general" }),
      ).toBeVisible();
      await sendMessage(setup.client, dmId, { body: "Second DM while Bob away" });
      await expect(unreadBadge(bobPage, dmId)).toHaveText("1");
      // Admin authored both Messages and is the DM creator at the first Message;
      // an own Message never makes Admin unread.
      await expect(unreadBadge(adminPage, dmId)).toHaveCount(0);

      await sidebarEntry(bobPage, dmId).getByRole("link").click();
      await expect(
        bobPage.getByRole("region", { name: "Messages with DM Read Admin" }).getByText("Second DM while Bob away"),
      ).toBeVisible();
      await expect(unreadBadge(bobPage, dmId)).toHaveCount(0);

      expect(adminMonitor.failedRequests, "no requests should fail during DM read-state flow").toEqual([]);
      expect(adminMonitor.consoleErrors, "no unexpected console errors during DM read-state flow").toEqual([]);
      expect(bobMonitor.failedRequests, "no requests should fail during DM read-state flow").toEqual([]);
      expect(bobMonitor.consoleErrors, "no unexpected console errors during DM read-state flow").toEqual([]);
    } finally {
      await adminContext.close();
      await bobContext.close();
    }
  });
});
