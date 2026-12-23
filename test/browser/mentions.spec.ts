import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { expect, test, type BrowserContext, type Page } from "@playwright/test";

import {
  completeFirstRunSetup,
  createChannel,
  deleteMessage,
  editMessage,
  joinViaInvite,
  sendDirectMessage,
  sendMessage,
  sendReply,
  startApp,
  uniquePassword,
  type HttpClient,
  type RunningApp,
} from "../harness";
import {
  horizontalOverflow,
  monitorPage,
  signInThroughUi,
  waitForRealtimeConnected,
  withApp,
} from "./support";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function mentionsNav(page: Page) {
  return page.getByRole("navigation", { name: "Mentions" });
}

function mentionsLink(page: Page) {
  return mentionsNav(page).getByRole("link", { name: "Mentions", exact: true });
}

function channelsNav(page: Page) {
  return page.getByRole("navigation", { name: "Channels" });
}

function mentionItems(page: Page) {
  return page.getByTestId("mention-item");
}

function sidebarEntry(page: Page, conversationId: string) {
  return page.locator(`li[data-conversation-id="${conversationId}"]`);
}

function conversationMentionBadge(page: Page, conversationId: string) {
  return sidebarEntry(page, conversationId).getByTestId("conversation-mention-badge");
}

function mentionsNavBadge(page: Page) {
  return page.getByTestId("mentions-nav-badge");
}

function threadRegion(page: Page) {
  return page.getByRole("region", { name: "Thread", exact: true });
}

function threadReplyItems(page: Page) {
  return threadRegion(page).getByRole("list", { name: "Replies" }).getByRole("listitem");
}

function timeline(page: Page, slug: string) {
  return page.getByRole("region", { name: `#${slug} Messages` });
}

function messageItems(page: Page, slug: string) {
  return timeline(page, slug).getByRole("list", { name: "Messages" }).getByRole("listitem");
}

async function joinChannelThroughApi(client: HttpClient, channelId: string) {
  const response = await client.post(`/api/channels/${encodeURIComponent(channelId)}/join`);
  expect(response.status).toBe(200);
}

test("shows loading, error, and empty Mentions states, then live root and Reply Mentions with links and read/unread styling", async ({
  page,
}) => {
  await withApp(async (app) => {
    const adminEmail = "mentions-browser-admin@example.test";
    const adminPassword = uniquePassword("mentions-browser-admin");
    const setup = await completeFirstRunSetup(app, {
      workspaceName: "Mentions Browser Workspace",
      email: adminEmail,
      handle: "mentions-admin",
      displayName: "Mentions Admin",
      password: adminPassword,
    });
    expect(setup.response.status).toBe(201);
    const bob = await joinViaInvite(app, setup.client, {
      email: "bob-mentions-browser@example.test",
      handle: "bob-mentions",
      displayName: "Bob Mentions",
      password: uniquePassword("bob-mentions"),
    });
    const room = await createChannel(setup.client, {
      slug: "mentions-browser-room",
      visibility: "public",
    });
    await joinChannelThroughApi(bob.client, room.channel.id);

    // The initial session probe (401) and the controlled first Mentions load
    // failure (500) are expected.
    const monitor = monitorPage(page, app, [401, 500]);
    let releaseMentions!: () => void;
    const mentionsGate = new Promise<void>((resolve) => {
      releaseMentions = resolve;
    });
    let mentionLoads = 0;
    await page.route(/\/api\/mentions(?:\?.*)?$/, async (route) => {
      if (route.request().method() !== "GET") {
        await route.continue();
        return;
      }
      mentionLoads += 1;
      if (mentionLoads === 1) {
        await mentionsGate;
        await route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({
            error: { code: "internal_error", message: "Internal server error" },
          }),
        });
        return;
      }
      await route.continue();
    });

    await signInThroughUi(page, app, bob.email, bob.password);
    await waitForRealtimeConnected(page);
    await expect(conversationMentionBadge(page, room.channel.id)).toHaveCount(0);

    // Loading state while the Mentions request is in flight, then the error state.
    await mentionsLink(page).click();
    await expect(page).toHaveURL(`${app.baseUrl}/mentions`);
    await expect(page.getByRole("main").getByRole("heading", { level: 2, name: "Mentions" })).toBeVisible();
    await expect(page.getByRole("main").getByRole("status")).toContainText("Loading mentions…");
    releaseMentions();
    await expect(page.getByRole("alert")).toContainText("Internal server error");
    // Retry succeeds and shows the empty state before any Mention exists.
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(page.getByText("No mentions yet")).toBeVisible();
    await expect(mentionItems(page)).toHaveCount(0);
    await expect(mentionsNavBadge(page)).toHaveCount(0);

    // A root Mention arrives live on the open Mentions view and updates the
    // sidebar and Mentions navigation mention badges.
    const rootMention = await sendMessage(setup.client, room.channel.id, {
      body: "Root ping @bob-mentions",
    });
    await expect(mentionItems(page)).toHaveCount(1);
    const rootItem = mentionItems(page).filter({ hasText: "Root ping @bob-mentions" });
    await expect(rootItem).toHaveAttribute("data-unread", "true");
    await expect(rootItem).toHaveAttribute("data-message-id", rootMention.message.id);
    await expect(rootItem.getByTestId("mention-read-state")).toHaveText("Unread");
    await expect(rootItem.getByTestId("mention-conversation-link")).toHaveText(
      "#mentions-browser-room",
    );
    await expect(rootItem.getByTestId("mention-body").getByTestId("mention-chip")).toHaveAttribute(
      "data-mention-handle",
      "bob-mentions",
    );
    await expect(rootItem.getByTestId("mention-thread-context")).toHaveCount(0);
    await expect(rootItem.getByTestId("mention-open-link")).toHaveText(
      "Open in #mentions-browser-room",
    );
    const roomBadge = conversationMentionBadge(page, room.channel.id);
    await expect(roomBadge).toBeVisible();
    await expect(roomBadge).toHaveAttribute("data-unread-mention-count", "1");
    await expect(roomBadge).toHaveText("@ 1");
    await expect(roomBadge).toHaveAttribute("aria-label", "1 unread mention");
    const navBadge = mentionsNavBadge(page);
    await expect(navBadge).toHaveAttribute("data-unread-mention-count", "1");
    await expect(navBadge).toHaveText("@ 1");

    // A Reply Mention in another Thread arrives live and is ordered newest-first
    // with Thread context and a direct Thread link.
    await sleep(15);
    const plainRoot = await sendMessage(setup.client, room.channel.id, { body: "Plain root" });
    await sleep(15);
    const replyMention = await sendReply(setup.client, room.channel.id, plainRoot.message.id, {
      body: "Reply ping @bob-mentions",
    });
    await expect(mentionItems(page)).toHaveCount(2);
    const newestItem = mentionItems(page).first();
    await expect(newestItem).toHaveAttribute("data-message-id", replyMention.message.id);
    await expect(newestItem).toHaveAttribute("data-unread", "true");
    await expect(newestItem.getByTestId("mention-conversation-link")).toHaveText(
      "#mentions-browser-room",
    );
    await expect(newestItem.getByTestId("mention-thread-context")).toContainText("Replying in Thread");
    await expect(newestItem.getByTestId("mention-thread-context")).toContainText("Plain root");
    await expect(newestItem.getByTestId("mention-open-link")).toHaveText(
      "Open thread in #mentions-browser-room",
    );
    const oldestItem = mentionItems(page).last();
    await expect(oldestItem).toHaveAttribute("data-message-id", rootMention.message.id);
    await expect(roomBadge).toHaveAttribute("data-unread-mention-count", "2");
    await expect(roomBadge).toHaveText("@ 2");
    await expect(navBadge).toHaveAttribute("data-unread-mention-count", "2");
    await expect(navBadge).toHaveText("@ 2");

    // A root Mention links to the Conversation anchored at that Message: opening
    // it clears the root Mention's unread status and the Conversation unread badge,
    // while the Reply Mention stays unread because its Thread was not read.
    await oldestItem.getByTestId("mention-open-link").click();
    await expect(page).toHaveURL(
      `${app.baseUrl}/channels/mentions-browser-room?message=${rootMention.message.sequence}`,
    );
    await expect(page.getByRole("main").getByRole("heading", { level: 2, name: "#mentions-browser-room" })).toBeVisible();
    await expect(timeline(page, "mentions-browser-room").getByText("Root ping @bob-mentions", { exact: true })).toBeVisible();
    await expect(
      sidebarEntry(page, room.channel.id).getByTestId("conversation-unread-badge"),
    ).toHaveCount(0);
    await expect(roomBadge).toHaveAttribute("data-unread-mention-count", "1");
    await expect(navBadge).toHaveAttribute("data-unread-mention-count", "1");
    await mentionsLink(page).click();
    await expect(page).toHaveURL(`${app.baseUrl}/mentions`);
    await expect(mentionItems(page)).toHaveCount(2);
    const readRootItem = mentionItems(page).filter({ hasText: "Root ping @bob-mentions" });
    await expect(readRootItem).toHaveAttribute("data-unread", "false");
    await expect(readRootItem.getByTestId("mention-read-state")).toHaveText("Read");
    await expect(mentionItems(page).first()).toHaveAttribute("data-unread", "true");

    // A Reply Mention links directly to its Thread and Reply: the Thread opens
    // with the root and Reply, and opening it clears the Reply Mention and its badges.
    await mentionItems(page).first().getByTestId("mention-open-link").click();
    await expect(page).toHaveURL(
      `${app.baseUrl}/channels/mentions-browser-room?thread=${plainRoot.message.id}&reply=${replyMention.message.id}`,
    );
    await expect(threadRegion(page)).toBeVisible();
    await expect(threadRegion(page).getByText("Plain root", { exact: true })).toBeVisible();
    await expect(threadReplyItems(page)).toHaveCount(1);
    await expect(
      threadReplyItems(page).getByText("Reply ping @bob-mentions", { exact: true }),
    ).toBeVisible();
    await expect(roomBadge).toHaveCount(0);
    await expect(navBadge).toHaveCount(0);
    await mentionsLink(page).click();
    await expect(page).toHaveURL(`${app.baseUrl}/mentions`);
    await expect(mentionItems(page)).toHaveCount(2);
    for (const item of [mentionItems(page).first(), mentionItems(page).last()]) {
      await expect(item).toHaveAttribute("data-unread", "false");
      await expect(item.getByTestId("mention-read-state")).toHaveText("Read");
    }
    await expect(navBadge).toHaveCount(0);

    expect(monitor.externalRequests, "SPA must make no third-party requests").toEqual([]);
    expect(monitor.failedRequests, "no requests should fail except the controlled 500").toEqual([]);
    expect(monitor.consoleErrors, "no unexpected console errors during Mentions flows").toEqual([]);
  });
});

test("pages 51 Mentions with Load older mentions and stays usable at a mobile viewport", async ({
  page,
}) => {
  await withApp(async (app) => {
    const adminEmail = "mentions-paging-admin@example.test";
    const adminPassword = uniquePassword("mentions-paging-admin");
    const setup = await completeFirstRunSetup(app, {
      workspaceName: "Mentions Paging Browser",
      email: adminEmail,
      handle: "paging-admin",
      displayName: "Paging Admin",
      password: adminPassword,
    });
    expect(setup.response.status).toBe(201);
    const bob = await joinViaInvite(app, setup.client, {
      email: "bob-paging-browser@example.test",
      handle: "bob-paging",
      displayName: "Bob Paging",
      password: uniquePassword("bob-paging"),
    });
    const room = await createChannel(setup.client, {
      slug: "mentions-paging-room",
      visibility: "public",
    });
    await joinChannelThroughApi(bob.client, room.channel.id);
    for (let index = 1; index <= 51; index += 1) {
      await sendMessage(setup.client, room.channel.id, {
        body: `Mention ${index} @bob-paging`,
      });
      await sleep(5);
    }

    const monitor = monitorPage(page, app, [401]);
    await signInThroughUi(page, app, bob.email, bob.password);
    await waitForRealtimeConnected(page);
    await mentionsLink(page).click();
    await expect(page).toHaveURL(`${app.baseUrl}/mentions`);
    await expect(mentionItems(page)).toHaveCount(50);
    await expect(mentionItems(page).first()).toContainText("Mention 51 @bob-paging");
    await expect(mentionItems(page).last()).toContainText("Mention 2 @bob-paging");
    await expect(mentionsNavBadge(page)).toHaveAttribute("data-unread-mention-count", "51");
    await expect(mentionsNavBadge(page)).toHaveText("@ 51");
    await expect(conversationMentionBadge(page, room.channel.id)).toHaveAttribute(
      "data-unread-mention-count",
      "51",
    );

    // Older mentions load with a visible loading state and append in order.
    let releaseOlder!: () => void;
    const olderGate = new Promise<void>((resolve) => {
      releaseOlder = resolve;
    });
    let olderRequests = 0;
    await page.route(/\/api\/mentions\?before=/, async (route) => {
      olderRequests += 1;
      await olderGate;
      await route.continue();
    });
    await page.getByRole("button", { name: "Load older mentions" }).click();
    await expect(page.getByRole("main").getByRole("status")).toContainText("Loading older mentions…");
    await expect.poll(() => olderRequests).toBe(1);
    releaseOlder();
    await expect(mentionItems(page)).toHaveCount(51);
    await expect(mentionItems(page).last()).toContainText("Mention 1 @bob-paging");
    await expect(page.getByRole("button", { name: "Load older mentions" })).toHaveCount(0);

    // Mobile viewport: the Mentions view stays usable without horizontal overflow.
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(
      page.getByRole("main").getByRole("heading", { level: 2, name: "Mentions" }),
    ).toBeVisible();
    await expect(mentionItems(page)).toHaveCount(51);
    expect(await horizontalOverflow(page), "Mentions view should not overflow horizontally").toBeLessThanOrEqual(1);

    expect(monitor.externalRequests, "SPA must make no third-party requests").toEqual([]);
    expect(monitor.failedRequests, "no requests should fail during Mentions paging").toEqual([]);
    expect(monitor.consoleErrors, "no unexpected console errors during Mentions paging").toEqual([]);
  });
});

test("syncs mention badges, live Mention edits/deletes, DM mentions, and mention-created Thread indicators across tabs", async ({
  browser,
}) => {
  await withApp(async (app) => {
    const adminEmail = "mentions-live-admin@example.test";
    const adminPassword = uniquePassword("mentions-live-admin");
    const setup = await completeFirstRunSetup(app, {
      workspaceName: "Mentions Live Browser",
      email: adminEmail,
      handle: "live-admin",
      displayName: "Live Admin",
      password: adminPassword,
    });
    expect(setup.response.status).toBe(201);
    const bob = await joinViaInvite(app, setup.client, {
      email: "bob-live-browser@example.test",
      handle: "bob-live",
      displayName: "Bob Live",
      password: uniquePassword("bob-live"),
    });
    const carol = await joinViaInvite(app, setup.client, {
      email: "carol-live-browser@example.test",
      handle: "carol-live",
      displayName: "Carol Live",
      password: uniquePassword("carol-live"),
    });
    const room = await createChannel(setup.client, {
      slug: "mentions-live-room",
      visibility: "public",
    });
    await joinChannelThroughApi(bob.client, room.channel.id);
    await joinChannelThroughApi(carol.client, room.channel.id);
    const bobUserId = bob.response.json<{ user: { id: string } }>().user.id;

    const bobContext = await browser.newContext();
    const tabOne = await bobContext.newPage();
    const tabTwo = await bobContext.newPage();
    const monitorOne = monitorPage(tabOne, app, [401]);
    const monitorTwo = monitorPage(tabTwo, app, [401]);
    try {
      await signInThroughUi(tabOne, app, bob.email, bob.password);
      await waitForRealtimeConnected(tabOne);
      await tabTwo.goto(`${app.baseUrl}/`);
      await expect(tabTwo.getByRole("navigation", { name: "Channels" })).toBeVisible();
      await waitForRealtimeConnected(tabTwo);
      await mentionsLink(tabOne).click();
      await mentionsLink(tabTwo).click();
      for (const tab of [tabOne, tabTwo]) {
        await expect(tab).toHaveURL(`${app.baseUrl}/mentions`);
        await expect(tab.getByText("No mentions yet")).toBeVisible();
      }

      // Live root Mention arrival on both tabs, then edit-remove and edit-add.
      const liveRoot = await sendMessage(setup.client, room.channel.id, {
        body: "Live ping @bob-live",
      });
      for (const tab of [tabOne, tabTwo]) {
        await expect(mentionItems(tab)).toHaveCount(1);
        const item = mentionItems(tab).filter({ hasText: "Live ping @bob-live" });
        await expect(item).toHaveAttribute("data-unread", "true");
        await expect(conversationMentionBadge(tab, room.channel.id)).toHaveAttribute(
          "data-unread-mention-count",
          "1",
        );
        await expect(mentionsNavBadge(tab)).toHaveAttribute("data-unread-mention-count", "1");
      }

      await editMessage(setup.client, liveRoot.message.id, { body: "Live ping without mention" });
      for (const tab of [tabOne, tabTwo]) {
        await expect(mentionItems(tab)).toHaveCount(0);
        await expect(conversationMentionBadge(tab, room.channel.id)).toHaveCount(0);
        await expect(mentionsNavBadge(tab)).toHaveCount(0);
      }

      await editMessage(setup.client, liveRoot.message.id, { body: "Live ping @bob-live again" });
      for (const tab of [tabOne, tabTwo]) {
        await expect(mentionItems(tab)).toHaveCount(1);
        await expect(mentionItems(tab).filter({ hasText: "Live ping @bob-live again" })).toHaveAttribute(
          "data-unread",
          "true",
        );
        await expect(conversationMentionBadge(tab, room.channel.id)).toHaveAttribute(
          "data-unread-mention-count",
          "1",
        );
      }

      await deleteMessage(setup.client, liveRoot.message.id);
      for (const tab of [tabOne, tabTwo]) {
        await expect(mentionItems(tab)).toHaveCount(0);
        await expect(conversationMentionBadge(tab, room.channel.id)).toHaveCount(0);
        await expect(mentionsNavBadge(tab)).toHaveCount(0);
      }

      // A Reply Mention creates Thread participation: the earlier Reply is not
      // newly unread, the mentioning Reply is, and opening the Thread clears the
      // Mention and badges live on the other tab still showing Mentions.
      const threadRoot = await sendMessage(carol.client, room.channel.id, {
        body: "Thread root for indicators",
      });
      await sendReply(setup.client, room.channel.id, threadRoot.message.id, {
        body: "First reply",
      });
      await sleep(15);
      const replyMention = await sendReply(setup.client, room.channel.id, threadRoot.message.id, {
        body: "Ping @bob-live in thread",
      });
      for (const tab of [tabOne, tabTwo]) {
        await expect(mentionItems(tab)).toHaveCount(1);
        await expect(mentionItems(tab).first()).toHaveAttribute("data-message-id", replyMention.message.id);
        await expect(mentionItems(tab).first()).toHaveAttribute("data-unread", "true");
        await expect(conversationMentionBadge(tab, room.channel.id)).toHaveAttribute(
          "data-unread-mention-count",
          "1",
        );
      }

      await channelsNav(tabOne).getByRole("link", { name: "#mentions-live-room" }).click();
      await expect(tabOne).toHaveURL(`${app.baseUrl}/channels/mentions-live-room`);
      const rootItem = messageItems(tabOne, "mentions-live-room").filter({
        hasText: "Thread root for indicators",
      });
      await expect(rootItem.getByTestId("thread-reply-count")).toHaveText("2 replies");
      const indicator = rootItem.getByTestId("thread-unread-indicator");
      await expect(indicator).toBeVisible();
      await expect(indicator).toHaveText("1 unread reply");
      await expect(conversationMentionBadge(tabOne, room.channel.id)).toHaveAttribute(
        "data-unread-mention-count",
        "1",
      );

      await indicator.click();
      await expect(threadRegion(tabOne)).toBeVisible();
      await expect(threadReplyItems(tabOne)).toHaveCount(2);
      await expect(rootItem.getByTestId("thread-unread-indicator")).toHaveCount(0);
      for (const tab of [tabOne, tabTwo]) {
        await expect(conversationMentionBadge(tab, room.channel.id)).toHaveCount(0);
        await expect(mentionsNavBadge(tab)).toHaveCount(0);
      }
      // Tab two stayed on Mentions: the Reply Mention becomes read live.
      await expect(tabTwo).toHaveURL(`${app.baseUrl}/mentions`);
      await expect(mentionItems(tabTwo)).toHaveCount(1);
      await expect(mentionItems(tabTwo).first()).toHaveAttribute("data-unread", "false");
      await expect(mentionItems(tabTwo).first().getByTestId("mention-read-state")).toHaveText("Read");

      // A DM Mention appears live with a DM badge and context, and opening it
      // clears the DM Mention across tabs.
      await sleep(15);
      const dmMention = await sendDirectMessage(setup.client, bobUserId, {
        body: "DM ping @bob-live",
      });
      const dmId = dmMention.conversation.id;
      await expect(mentionItems(tabTwo)).toHaveCount(2);
      const dmItem = mentionItems(tabTwo).first();
      await expect(dmItem).toHaveAttribute("data-message-id", dmMention.message.id);
      await expect(dmItem.getByTestId("mention-conversation-link")).toHaveText(
        "Direct message with Live Admin",
      );
      await expect(dmItem.getByTestId("mention-thread-context")).toHaveCount(0);
      await expect(dmItem.getByTestId("mention-open-link")).toHaveText(
        "Open in direct message with Live Admin",
      );
      for (const tab of [tabOne, tabTwo]) {
        await expect(conversationMentionBadge(tab, dmId)).toHaveAttribute(
          "data-unread-mention-count",
          "1",
        );
        await expect(mentionsNavBadge(tab)).toHaveAttribute("data-unread-mention-count", "1");
      }
      await dmItem.getByTestId("mention-open-link").click();
      await expect(tabTwo).toHaveURL(
        `${app.baseUrl}/dm/${dmId}?message=${dmMention.message.sequence}`,
      );
      await expect(
        tabTwo.getByRole("region", { name: "Messages with Live Admin" }).getByText("DM ping @bob-live"),
      ).toBeVisible();
      for (const tab of [tabOne, tabTwo]) {
        await expect(conversationMentionBadge(tab, dmId)).toHaveCount(0);
        await expect(mentionsNavBadge(tab)).toHaveCount(0);
      }

      // Reading a root Mention's Conversation in one tab clears the Mention and
      // badges live on the other tab that is still showing the Mentions view.
      await mentionsLink(tabOne).click();
      await mentionsLink(tabTwo).click();
      for (const tab of [tabOne, tabTwo]) {
        await expect(tab).toHaveURL(`${app.baseUrl}/mentions`);
        // The earlier Thread Reply and DM Mentions are now read but still listed.
        await expect(mentionItems(tab)).toHaveCount(2);
      }
      const syncRoot = await sendMessage(setup.client, room.channel.id, {
        body: "Sync ping @bob-live",
      });
      for (const tab of [tabOne, tabTwo]) {
        const syncItem = mentionItems(tab).filter({ hasText: "Sync ping @bob-live" });
        await expect(syncItem).toHaveCount(1);
        await expect(syncItem).toHaveAttribute("data-unread", "true");
        await expect(syncItem).toHaveAttribute("data-message-id", syncRoot.message.id);
        await expect(conversationMentionBadge(tab, room.channel.id)).toHaveAttribute(
          "data-unread-mention-count",
          "1",
        );
        await expect(mentionsNavBadge(tab)).toHaveAttribute("data-unread-mention-count", "1");
      }
      await channelsNav(tabOne).getByRole("link", { name: "#mentions-live-room" }).click();
      await expect(tabOne).toHaveURL(`${app.baseUrl}/channels/mentions-live-room`);
      await expect(
        timeline(tabOne, "mentions-live-room").getByText("Sync ping @bob-live", { exact: true }),
      ).toBeVisible();
      const syncItemOnOtherTab = mentionItems(tabTwo).filter({ hasText: "Sync ping @bob-live" });
      await expect(syncItemOnOtherTab).toHaveAttribute("data-unread", "false");
      await expect(syncItemOnOtherTab.getByTestId("mention-read-state")).toHaveText("Read");
      for (const tab of [tabOne, tabTwo]) {
        await expect(conversationMentionBadge(tab, room.channel.id)).toHaveCount(0);
        await expect(mentionsNavBadge(tab)).toHaveCount(0);
      }

      expect(monitorOne.externalRequests, "SPA must make no third-party requests").toEqual([]);
      expect(monitorOne.failedRequests, "no requests should fail during live Mentions flows").toEqual([]);
      expect(monitorOne.consoleErrors, "no unexpected console errors during live Mentions flows").toEqual([]);
      expect(monitorTwo.externalRequests, "SPA must make no third-party requests").toEqual([]);
      expect(monitorTwo.failedRequests, "no requests should fail during live Mentions flows").toEqual([]);
      expect(monitorTwo.consoleErrors, "no unexpected console errors during live Mentions flows").toEqual([]);
    } finally {
      await bobContext.close();
    }
  });
});

test("reconnect re-fetches Mentions, and a fresh Thread deep link opens the Thread and clears its Mention", async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const dataDir = await mkdtemp(path.join(tmpdir(), "confab-mentions-reconnect-"));
  let app: RunningApp | undefined;
  let bobContext: BrowserContext | undefined;
  try {
    app = await startApp({ dataDir });
    const port = app.port;
    const adminEmail = "mentions-reconnect-admin@example.test";
    const adminPassword = uniquePassword("mentions-reconnect-admin");
    const setup = await completeFirstRunSetup(app, {
      workspaceName: "Mentions Reconnect Browser",
      email: adminEmail,
      handle: "reconnect-admin",
      displayName: "Reconnect Admin",
      password: adminPassword,
    });
    expect(setup.response.status).toBe(201);
    const bob = await joinViaInvite(app, setup.client, {
      email: "bob-mentions-reconnect@example.test",
      handle: "bob-reconnect",
      displayName: "Bob Reconnect",
      password: uniquePassword("bob-reconnect"),
    });
    const room = await createChannel(setup.client, {
      slug: "mentions-reconnect-room",
      visibility: "public",
    });
    await joinChannelThroughApi(bob.client, room.channel.id);
    const bobUserId = bob.response.json<{ user: { id: string } }>().user.id;

    bobContext = await browser.newContext();
    const page = await bobContext.newPage();
    const monitor = monitorPage(page, app, [401]);
    await signInThroughUi(page, app, bob.email, bob.password);
    await waitForRealtimeConnected(page);
    await mentionsLink(page).click();
    await expect(page).toHaveURL(`${app.baseUrl}/mentions`);
    await expect(page.getByText("No mentions yet")).toBeVisible();

    // Force a realistic drop: stop workerd and keep the browser offline so
    // reconnect attempts cannot succeed until the stack is back.
    await app.stop();
    await bobContext.setOffline(true);
    await expect(page.locator(".shell")).toHaveAttribute("data-realtime-status", "reconnecting", {
      timeout: 15_000,
    });

    app = await startApp({ dataDir, port });
    const adminClient = app.client({ jar: setup.client.jar });
    const threadRoot = await sendMessage(adminClient, room.channel.id, {
      body: "Thread root for deep link",
    });
    await sleep(15);
    const threadReply = await sendReply(adminClient, room.channel.id, threadRoot.message.id, {
      body: "Deep reply ping @bob-reconnect",
    });
    await sleep(15);
    const dmMention = await sendDirectMessage(adminClient, bobUserId, {
      body: "DM ping @bob-reconnect",
    });
    const dmId = dmMention.conversation.id;

    await bobContext.setOffline(false);
    await expect(page.locator(".shell")).toHaveAttribute("data-realtime-status", "open", {
      timeout: 20_000,
    });
    // Network noise while the stack was down is expected; only post-reconnect
    // behavior is asserted below.
    monitor.failedRequests.length = 0;
    monitor.consoleErrors.length = 0;

    await expect(mentionItems(page)).toHaveCount(2);
    const replyItem = mentionItems(page).filter({ hasText: "Deep reply ping @bob-reconnect" });
    const dmItem = mentionItems(page).filter({ hasText: "DM ping @bob-reconnect" });
    await expect(replyItem).toHaveCount(1);
    await expect(replyItem).toHaveAttribute("data-unread", "true");
    await expect(dmItem).toHaveCount(1);
    await expect(dmItem).toHaveAttribute("data-unread", "true");
    await expect(dmItem.getByTestId("mention-conversation-link")).toHaveText(
      "Direct message with Reconnect Admin",
    );
    await expect(conversationMentionBadge(page, room.channel.id)).toHaveAttribute(
      "data-unread-mention-count",
      "1",
    );
    await expect(conversationMentionBadge(page, dmId)).toHaveAttribute(
      "data-unread-mention-count",
      "1",
    );
    await expect(mentionsNavBadge(page)).toHaveAttribute("data-unread-mention-count", "2");

    // Fresh direct load of `/channels/:slug?thread=<rootId>&reply=<replyId>` opens
    // the Thread panel with the Reply highlighted, advances read state, and clears
    // the Thread mention.
    const deepLinkHref = await replyItem.getByTestId("mention-open-link").getAttribute("href");
    expect(deepLinkHref).toBe(
      `/channels/mentions-reconnect-room?thread=${encodeURIComponent(threadRoot.message.id)}&reply=${encodeURIComponent(threadReply.message.id)}`,
    );
    await page.goto(`${app.baseUrl}${deepLinkHref}`);
    await expect(page).toHaveURL(
      `${app.baseUrl}/channels/mentions-reconnect-room?thread=${threadRoot.message.id}&reply=${threadReply.message.id}`,
    );
    await expect(threadRegion(page)).toBeVisible();
    await expect(threadRegion(page).getByText("Thread root for deep link", { exact: true })).toBeVisible();
    await expect(threadReplyItems(page)).toHaveCount(1);
    await expect(
      threadReplyItems(page).getByText("Deep reply ping @bob-reconnect", { exact: true }),
    ).toBeVisible();
    await expect(conversationMentionBadge(page, room.channel.id)).toHaveCount(0);
    await expect(conversationMentionBadge(page, dmId)).toHaveAttribute(
      "data-unread-mention-count",
      "1",
    );
    await expect(mentionsNavBadge(page)).toHaveAttribute("data-unread-mention-count", "1");
    expect(threadReply.message.id).not.toBe(threadRoot.message.id);

    // The Mentions view now shows the Thread Mention read and the DM Mention
    // unread; opening the DM Mention clears the last badge.
    await mentionsLink(page).click();
    await expect(page).toHaveURL(`${app.baseUrl}/mentions`);
    await expect(mentionItems(page)).toHaveCount(2);
    const replyAfterRead = mentionItems(page).filter({ hasText: "Deep reply ping @bob-reconnect" });
    await expect(replyAfterRead).toHaveAttribute("data-unread", "false");
    await expect(replyAfterRead.getByTestId("mention-read-state")).toHaveText("Read");
    const dmAfterRead = mentionItems(page).filter({ hasText: "DM ping @bob-reconnect" });
    await expect(dmAfterRead).toHaveAttribute("data-unread", "true");
    await dmAfterRead.getByTestId("mention-open-link").click();
    await expect(page).toHaveURL(
      `${app.baseUrl}/dm/${dmId}?message=${dmMention.message.sequence}`,
    );
    await expect(
      page.getByRole("region", { name: "Messages with Reconnect Admin" }).getByText("DM ping @bob-reconnect"),
    ).toBeVisible();
    await expect(conversationMentionBadge(page, dmId)).toHaveCount(0);
    await expect(mentionsNavBadge(page)).toHaveCount(0);
    await mentionsLink(page).click();
    await expect(mentionItems(page)).toHaveCount(2);
    for (const item of [mentionItems(page).first(), mentionItems(page).last()]) {
      await expect(item).toHaveAttribute("data-unread", "false");
    }

    expect(monitor.externalRequests, "SPA must make no third-party requests").toEqual([]);
    expect(monitor.failedRequests, "no requests should fail after reconnect").toEqual([]);
    expect(monitor.consoleErrors, "no unexpected console errors after reconnect").toEqual([]);
  } finally {
    await bobContext?.close();
    await app?.stop();
    await rm(dataDir, { recursive: true, force: true });
  }
});
