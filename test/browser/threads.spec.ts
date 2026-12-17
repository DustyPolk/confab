import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { expect, test, type BrowserContext, type Page } from "@playwright/test";

import {
  completeFirstRunSetup,
  createChannel,
  joinViaInvite,
  sendDirectMessage,
  sendMessage,
  sendReply,
  startApp,
  uniquePassword,
  type RunningApp,
} from "../harness";
import { monitorPage, signInThroughUi, waitForRealtimeConnected, withApp } from "./support";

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

function rootItem(page: Page, slug: string, body: string) {
  return messageItems(page, slug).filter({ hasText: body });
}

function threadRegion(page: Page) {
  return page.getByRole("region", { name: "Thread", exact: true });
}

function threadRootList(page: Page) {
  return threadRegion(page).getByRole("list", { name: "Thread root" });
}

function threadReplies(page: Page) {
  return threadRegion(page).getByRole("list", { name: "Replies" });
}

function threadReplyItems(page: Page) {
  return threadReplies(page).getByRole("listitem");
}

test("opens a Channel Thread, sends an optimistic Reply with same-key retry, updates root metadata, and closes back to the Conversation", async ({
  page,
}) => {
  await withApp(async (app) => {
    const adminEmail = "thread-browser-admin@example.test";
    const adminPassword = uniquePassword("thread-browser-admin");
    const setup = await completeFirstRunSetup(app, {
      workspaceName: "Thread Browser Workspace",
      email: adminEmail,
      handle: "thread-browser-admin",
      displayName: "Admin Threads Browser",
      password: adminPassword,
    });
    expect(setup.response.status).toBe(201);
    const bob = await joinViaInvite(app, setup.client, {
      email: "bob-thread-browser@example.test",
      handle: "bob-seeded",
      displayName: "Bob Seeded",
    });
    const room = await createChannel(setup.client, {
      slug: "thread-browser-room",
      visibility: "public",
    });
    expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);
    const root = await sendMessage(setup.client, room.channel.id, {
      body: "Root message in channel",
    });
    const seededReply = await sendReply(bob.client, room.channel.id, root.message.id, {
      body: "Seeded reply from Bob",
    });
    expect(seededReply.thread.replyCount).toBe(1);

    // The initial session probe (401) and the controlled Reply failure (500) are expected.
    const monitor = monitorPage(page, app, [401, 500]);

    // Hold the first Thread GET so the loading state is observable.
    let threadLoads = 0;
    let releaseThreadLoad!: () => void;
    const threadGate = new Promise<void>((resolve) => {
      releaseThreadLoad = resolve;
    });
    await page.route(
      new RegExp(`/api/conversations/${room.channel.id}/threads/${root.message.id}(?:\\?.*)?$`),
      async (route) => {
        if (route.request().method() === "GET" && threadLoads === 0) {
          threadLoads += 1;
          await threadGate;
          await route.continue();
          return;
        }
        await route.continue();
      },
    );

    // Fail the first Reply POST once so Retry with the same idempotency key is exercised.
    let replyPosts = 0;
    let releaseFirstReply!: () => void;
    const firstReplyGate = new Promise<void>((resolve) => {
      releaseFirstReply = resolve;
    });
    const replyPayloads: Array<{ body: string; clientMessageId: string }> = [];
    await page.route(
      new RegExp(`/api/conversations/${room.channel.id}/threads/${root.message.id}/replies$`),
      async (route) => {
        if (route.request().method() !== "POST") {
          await route.continue();
          return;
        }
        replyPosts += 1;
        replyPayloads.push(route.request().postDataJSON() as { body: string; clientMessageId: string });
        if (replyPosts === 1) {
          await firstReplyGate;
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
      },
    );

    await signInThroughUi(page, app, adminEmail, adminPassword);
    await channelsNav(page).getByRole("link", { name: "#thread-browser-room" }).click();
    await expect(
      page.getByRole("main").getByRole("heading", { level: 2, name: "#thread-browser-room" }),
    ).toBeVisible();

    // The main timeline root shows Reply affordance, reply count, and last-reply metadata.
    const mainRoot = rootItem(page, "thread-browser-room", "Root message in channel");
    await expect(mainRoot).toHaveCount(1);
    await expect(mainRoot.getByRole("button", { name: "Reply", exact: true })).toBeVisible();
    await expect(mainRoot.getByTestId("thread-reply-count")).toHaveText("1 reply");
    const seededMeta = mainRoot.getByTestId("thread-last-reply");
    await expect(seededMeta).toContainText("Last reply by Bob Seeded");
    await expect(seededMeta).toContainText("@bob-seeded");
    await expect(seededMeta.locator("time")).toHaveAttribute("datetime", /.+/);

    // Opening the root shows the Thread panel with a loading state, then the root and Replies in order.
    await mainRoot.hover();
    await mainRoot.getByRole("button", { name: "Reply", exact: true }).click();
    const panel = threadRegion(page);
    await expect(panel).toBeVisible();
    await expect(panel.getByRole("heading", { name: "Thread" })).toBeVisible();
    await expect(panel.getByRole("status")).toContainText("Loading thread…");
    releaseThreadLoad();
    await expect(panel.getByTestId("thread-reply-count")).toHaveText("1 reply");
    await expect(threadRootList(page).getByRole("listitem")).toHaveCount(1);
    await expect(threadRootList(page)).toContainText("Root message in channel");
    await expect(threadRootList(page).getByTestId("message-author-avatar")).toBeVisible();
    await expect(threadReplies(page).getByRole("listitem")).toHaveCount(1);
    const seededItem = threadReplyItems(page).filter({ hasText: "Seeded reply from Bob" });
    await expect(seededItem).toBeVisible();
    await expect(seededItem).toHaveAttribute("data-message-state", "sent");
    await expect(seededItem.getByText("Bob Seeded", { exact: true })).toBeVisible();
    await expect(seededItem.getByText("Bob Seeded", { exact: true })).toHaveAttribute(
      "title",
      "@bob-seeded",
    );
    await expect(seededItem.getByTestId("message-author-avatar")).toBeVisible();
    await expect(seededItem.locator("time")).toHaveAttribute("datetime", /.+/);
    // Neither the root shown in the panel nor Replies offer a Reply action.
    await expect(panel.getByRole("button", { name: "Reply", exact: true })).toHaveCount(0);
    await expect(seededItem.getByRole("button", { name: "Retry" })).toHaveCount(0);

    // Reply composer validation: empty and over-limit text never reach the API.
    const replyInput = panel.getByLabel("Reply text");
    const sendReplyButton = panel.getByRole("button", { name: "Send reply" });
    await expect(replyInput).toBeEnabled();
    await sendReplyButton.click();
    await expect(panel.getByText("Enter a message.")).toBeVisible();
    expect(replyPayloads).toHaveLength(0);
    await replyInput.fill("x".repeat(10_001));
    await sendReplyButton.click();
    await expect(panel.getByText("Message must be 10,000 characters or fewer.")).toBeVisible();
    expect(replyPayloads).toHaveLength(0);
    await replyInput.fill("");
    await expect(panel.getByText("Message must be 10,000 characters or fewer.")).toHaveCount(0);

    // Optimistic Reply appears pending immediately, fails with a visible error, and Retry reuses the same key.
    await replyInput.fill("Browser reply");
    await sendReplyButton.click();
    const pendingItem = threadReplyItems(page).filter({ hasText: "Browser reply" });
    await expect(pendingItem).toHaveCount(1);
    await expect(pendingItem).toHaveAttribute("data-message-state", "pending");
    await expect(pendingItem).toContainText("Sending…");
    await expect(replyInput).toBeDisabled();
    await expect(panel.getByRole("button", { name: "Sending…" })).toBeDisabled();
    await expect.poll(() => replyPayloads.length).toBe(1);
    expect(replyPayloads[0]?.body).toBe("Browser reply");
    expect(replyPayloads[0]?.clientMessageId).toMatch(/^[A-Za-z0-9._:-]{1,128}$/);

    releaseFirstReply();
    await expect(pendingItem).toHaveAttribute("data-message-state", "failed");
    await expect(pendingItem).toContainText("Failed to send");
    await expect(pendingItem.getByRole("alert")).toContainText("Internal server error");
    await expect(replyInput).toBeEnabled();
    await expect(panel.getByTestId("thread-reply-count")).toHaveText("1 reply");

    await pendingItem.getByRole("button", { name: "Retry" }).click();
    await expect(pendingItem).toHaveAttribute("data-message-state", "sent");
    await expect(pendingItem.getByRole("button", { name: "Retry" })).toHaveCount(0);
    await expect.poll(() => replyPayloads.length).toBe(2);
    expect(replyPayloads[1]?.clientMessageId).toBe(replyPayloads[0]?.clientMessageId);
    expect(replyPayloads[1]?.body).toBe("Browser reply");
    await expect(threadReplyItems(page)).toHaveCount(2);
    await expect(threadReplyItems(page).filter({ hasText: "Browser reply" })).toHaveCount(1);
    // Reply order is chronological by Conversation sequence.
    await expect(threadReplyItems(page).nth(0)).toContainText("Seeded reply from Bob");
    await expect(threadReplyItems(page).nth(1)).toContainText("Browser reply");
    await expect(panel.getByTestId("thread-reply-count")).toHaveText("2 replies");

    // The main timeline root count and last-reply metadata update from the Reply send.
    await expect(mainRoot.getByTestId("thread-reply-count")).toHaveText("2 replies");
    await expect(mainRoot.getByTestId("thread-last-reply")).toContainText(
      "Last reply by Admin Threads Browser",
    );
    await expect(mainRoot.getByTestId("thread-last-reply")).toContainText(
      "@thread-browser-admin",
    );
    await expect(messageItems(page, "thread-browser-room")).toHaveCount(1);

    // Closing the Thread returns to the Conversation and leaves the root metadata in place.
    await panel.getByRole("button", { name: "Close thread" }).click();
    await expect(threadRegion(page)).toHaveCount(0);
    await expect(mainRoot).toBeVisible();
    await expect(mainRoot.getByRole("button", { name: "Reply", exact: true })).toBeVisible();
    await expect(mainRoot.getByTestId("thread-reply-count")).toHaveText("2 replies");

    // The reply-count button on the root is also an affordance for opening the same Thread.
    await mainRoot.getByTestId("thread-reply-count").click();
    await expect(threadRegion(page)).toBeVisible();
    await expect(threadRegion(page).getByTestId("thread-reply-count")).toHaveText("2 replies");
    await expect(threadReplyItems(page)).toHaveCount(2);
    await threadRegion(page).getByRole("button", { name: "Close thread" }).click();
    await expect(threadRegion(page)).toHaveCount(0);

    expect(monitor.externalRequests, "SPA must make no third-party requests").toEqual([]);
    expect(monitor.failedRequests, "no requests should fail during Thread flows").toEqual([]);
    expect(monitor.consoleErrors, "no unexpected console errors during Thread flows").toEqual([]);
  });
});

test("delivers live Replies between two browser contexts without reload and offers no Reply action on Replies", async ({
  page,
  browser,
}) => {
  await withApp(async (app) => {
    const adminEmail = "live-thread-admin@example.test";
    const adminPassword = uniquePassword("live-thread-admin");
    const setup = await completeFirstRunSetup(app, {
      workspaceName: "Live Thread Workspace",
      email: adminEmail,
      handle: "live-thread-admin",
      displayName: "Admin Live Thread",
      password: adminPassword,
    });
    expect(setup.response.status).toBe(201);
    const bob = await joinViaInvite(app, setup.client, {
      email: "bob-live-thread@example.test",
      handle: "bob-live-thread",
      displayName: "Bob Live Thread",
    });
    const room = await createChannel(setup.client, {
      slug: "live-thread-room",
      visibility: "public",
    });
    expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);
    await sendMessage(setup.client, room.channel.id, { body: "Live thread root" });

    const adminMonitor = monitorPage(page, app, [401]);
    const bobContext = await browser.newContext();
    const bobPage = await bobContext.newPage();
    const bobMonitor = monitorPage(bobPage, app, [401]);
    try {
      await signInThroughUi(page, app, adminEmail, adminPassword);
      await signInThroughUi(bobPage, app, bob.email, bob.password);
      await channelsNav(page).getByRole("link", { name: "#live-thread-room" }).click();
      await channelsNav(bobPage).getByRole("link", { name: "#live-thread-room" }).click();
      await waitForRealtimeConnected(page);
      await waitForRealtimeConnected(bobPage);

      // Both contexts open the same Thread from the main timeline root.
      const adminRoot = rootItem(page, "live-thread-room", "Live thread root");
      const bobRoot = rootItem(bobPage, "live-thread-room", "Live thread root");
      await adminRoot.hover();
      await adminRoot.getByRole("button", { name: "Reply", exact: true }).click();
      await bobRoot.hover();
      await bobRoot.getByRole("button", { name: "Reply", exact: true }).click();

      const adminPanel = threadRegion(page);
      const bobPanel = threadRegion(bobPage);
      await expect(adminPanel).toBeVisible();
      await expect(bobPanel).toBeVisible();
      await expect(adminPanel.getByText("No replies yet")).toBeVisible();
      await expect(bobPanel.getByText("No replies yet")).toBeVisible();
      await expect(adminPanel.getByTestId("thread-reply-count")).toHaveText("0 replies");
      await expect(bobPanel.getByTestId("thread-reply-count")).toHaveText("0 replies");

      // Bob sends a Reply; both panels and both main timelines update live without duplication.
      await bobPanel.getByLabel("Reply text").fill("Live reply from Bob");
      await bobPanel.getByRole("button", { name: "Send reply" }).click();
      const bobSentItem = threadReplyItems(bobPage).filter({ hasText: "Live reply from Bob" });
      await expect(bobSentItem).toHaveCount(1);
      await expect(bobSentItem).toHaveAttribute("data-message-state", "sent");
      const bobLiveInAdmin = threadReplyItems(page).filter({ hasText: "Live reply from Bob" });
      await expect(bobLiveInAdmin).toHaveCount(1);
      await expect(bobLiveInAdmin).toHaveAttribute("data-message-state", "sent");
      await expect(bobLiveInAdmin.getByText("Bob Live Thread", { exact: true })).toBeVisible();
      await expect(bobLiveInAdmin.getByText("Bob Live Thread", { exact: true })).toHaveAttribute(
        "title",
        "@bob-live-thread",
      );
      await expect(bobLiveInAdmin.getByTestId("message-author-avatar")).toBeVisible();
      await expect(bobLiveInAdmin.locator("time")).toHaveAttribute("datetime", /.+/);

      for (const [targetPage, targetRoot, targetPanel] of [
        [page, adminRoot, adminPanel],
        [bobPage, bobRoot, bobPanel],
      ] as const) {
        await expect(targetRoot.getByTestId("thread-reply-count")).toHaveText("1 reply");
        await expect(targetRoot.getByTestId("thread-last-reply")).toContainText(
          "Last reply by Bob Live Thread",
        );
        await expect(targetPanel.getByTestId("thread-reply-count")).toHaveText("1 reply");
        await expect(targetPage.getByRole("region", { name: "Thread", exact: true })).toBeVisible();
      }

      // Admin replies in turn; Bob's open Thread receives it live while both roots advance to 2 replies.
      await adminPanel.getByLabel("Reply text").fill("Live reply from Admin");
      await adminPanel.getByRole("button", { name: "Send reply" }).click();
      const adminSentItem = threadReplyItems(page).filter({ hasText: "Live reply from Admin" });
      await expect(adminSentItem).toHaveCount(1);
      await expect(adminSentItem).toHaveAttribute("data-message-state", "sent");
      const adminLiveInBob = threadReplyItems(bobPage).filter({ hasText: "Live reply from Admin" });
      await expect(adminLiveInBob).toHaveCount(1);
      await expect(adminLiveInBob).toHaveAttribute("data-message-state", "sent");
      await expect(adminLiveInBob.getByText("Admin Live Thread", { exact: true })).toBeVisible();

      for (const [targetPage, targetRoot, targetPanel] of [
        [page, adminRoot, adminPanel],
        [bobPage, bobRoot, bobPanel],
      ] as const) {
        await expect(threadReplyItems(targetPage)).toHaveCount(2);
        await expect(threadReplyItems(targetPage).nth(0)).toContainText("Live reply from Bob");
        await expect(threadReplyItems(targetPage).nth(1)).toContainText("Live reply from Admin");
        await expect(targetPanel.getByTestId("thread-reply-count")).toHaveText("2 replies");
        await expect(targetRoot.getByTestId("thread-reply-count")).toHaveText("2 replies");
        await expect(targetRoot.getByTestId("thread-last-reply")).toContainText(
          "Last reply by Admin Live Thread",
        );
        await expect(messageItems(targetPage, "live-thread-room")).toHaveCount(1);
      }

      // Reply-to-Reply is absent everywhere: panel root and all Replies have no Reply action,
      // while the root in the main timeline keeps its Reply affordance.
      for (const targetPage of [page, bobPage]) {
        const panel = threadRegion(targetPage);
        await expect(panel.getByRole("button", { name: "Reply", exact: true })).toHaveCount(0);
        await expect(
          threadReplyItems(targetPage).getByRole("button", { name: "Reply", exact: true }),
        ).toHaveCount(0);
        await expect(
          rootItem(targetPage, "live-thread-room", "Live thread root").getByRole("button", {
            name: "Reply",
            exact: true,
          }),
        ).toBeVisible();
      }

      expect(adminMonitor.externalRequests, "SPA must make no third-party requests").toEqual([]);
      expect(adminMonitor.failedRequests, "no requests should fail during live Thread flow").toEqual([]);
      expect(adminMonitor.consoleErrors, "no unexpected console errors during live Thread flow").toEqual(
        [],
      );
      expect(bobMonitor.externalRequests, "SPA must make no third-party requests").toEqual([]);
      expect(bobMonitor.failedRequests, "no requests should fail during live Thread flow").toEqual([]);
      expect(bobMonitor.consoleErrors, "no unexpected console errors during live Thread flow").toEqual(
        [],
      );
    } finally {
      await bobContext.close();
    }
  });
});

test("pages older Replies with loading and error recovery and shows loading, error, and empty Thread states", async ({
  page,
}) => {
  await withApp(async (app) => {
    const adminEmail = "thread-pages-admin@example.test";
    const adminPassword = uniquePassword("thread-pages-admin");
    const setup = await completeFirstRunSetup(app, {
      workspaceName: "Thread Pages Workspace",
      email: adminEmail,
      handle: "thread-pages-admin",
      displayName: "Admin Threads Pages",
      password: adminPassword,
    });
    expect(setup.response.status).toBe(201);
    const room = await createChannel(setup.client, {
      slug: "thread-pages-room",
      visibility: "public",
    });
    const rootWithReplies = await sendMessage(setup.client, room.channel.id, {
      body: "Root with 52 replies",
    });
    for (let index = 1; index <= 52; index += 1) {
      await sendReply(setup.client, room.channel.id, rootWithReplies.message.id, {
        body: `Thread reply ${index}`,
      });
    }
    const emptyRoot = await sendMessage(setup.client, room.channel.id, {
      body: "Empty root",
    });

    // The initial session probe (401) and controlled Thread/older-page failures (500) are expected.
    const monitor = monitorPage(page, app, [401, 500]);

    // Hold the initial Thread GET so its loading state is observable.
    let rootWithRepliesInitialLoads = 0;
    let releaseInitialLoad!: () => void;
    const initialLoadGate = new Promise<void>((resolve) => {
      releaseInitialLoad = resolve;
    });
    // First older-Replies request fails; second is held to observe its loading state.
    let olderRequests = 0;
    let releaseOlderLoad!: () => void;
    const olderLoadGate = new Promise<void>((resolve) => {
      releaseOlderLoad = resolve;
    });
    await page.route(
      new RegExp(`/api/conversations/${room.channel.id}/threads/${rootWithReplies.message.id}(?:\\?.*)?$`),
      async (route) => {
        if (route.request().method() !== "GET") {
          await route.continue();
          return;
        }
        const url = new URL(route.request().url());
        if (url.searchParams.has("before")) {
          olderRequests += 1;
          if (olderRequests === 1) {
            await route.fulfill({
              status: 500,
              contentType: "application/json",
              body: JSON.stringify({
                error: { code: "internal_error", message: "Internal server error" },
              }),
            });
            return;
          }
          if (olderRequests === 2) {
            await olderLoadGate;
            await route.continue();
            return;
          }
          await route.continue();
          return;
        }
        rootWithRepliesInitialLoads += 1;
        if (rootWithRepliesInitialLoads === 1) {
          await initialLoadGate;
          await route.continue();
          return;
        }
        await route.continue();
      },
    );

    // The empty root's first Thread GET fails, then its Retry succeeds.
    let emptyInitialLoads = 0;
    await page.route(
      new RegExp(`/api/conversations/${room.channel.id}/threads/${emptyRoot.message.id}(?:\\?.*)?$`),
      async (route) => {
        if (route.request().method() !== "GET") {
          await route.continue();
          return;
        }
        emptyInitialLoads += 1;
        if (emptyInitialLoads === 1) {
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
      },
    );

    await signInThroughUi(page, app, adminEmail, adminPassword);
    await channelsNav(page).getByRole("link", { name: "#thread-pages-room" }).click();
    const rootWithRepliesItem = rootItem(page, "thread-pages-room", "Root with 52 replies");
    const emptyRootItem = rootItem(page, "thread-pages-room", "Empty root");
    await expect(rootWithRepliesItem.getByTestId("thread-reply-count")).toHaveText("52 replies");
    await expect(rootWithRepliesItem.getByTestId("thread-last-reply")).toContainText(
      "Last reply by Admin Threads Pages",
    );
    await expect(emptyRootItem.getByRole("button", { name: "Reply", exact: true })).toBeVisible();
    await expect(emptyRootItem.getByTestId("thread-reply-count")).toHaveCount(0);

    // Opening the root shows a loading state, then the newest 50 Replies in chronological order.
    await rootWithRepliesItem.hover();
    await rootWithRepliesItem.getByRole("button", { name: "Reply", exact: true }).click();
    const panel = threadRegion(page);
    await expect(panel.getByRole("status")).toContainText("Loading thread…");
    releaseInitialLoad();
    await expect(threadReplyItems(page)).toHaveCount(50);
    await expect(threadReplyItems(page).first()).toContainText("Thread reply 3");
    await expect(threadReplyItems(page).last()).toContainText("Thread reply 52");
    await expect(panel.getByTestId("thread-reply-count")).toHaveText("52 replies");
    await expect(threadRootList(page)).toContainText("Root with 52 replies");
    const loadOlderButton = panel.getByRole("button", { name: "Load older replies" });
    await expect(loadOlderButton).toBeVisible();

    // Older-page failure is visible and retryable with a loading state; no duplicate or gap appears.
    await loadOlderButton.click();
    await expect(panel.getByRole("alert")).toContainText("Internal server error");
    await expect(panel.getByRole("button", { name: "Try again" })).toBeVisible();
    await expect(threadReplyItems(page)).toHaveCount(50);
    await expect.poll(() => olderRequests).toBe(1);
    await panel.getByRole("button", { name: "Try again" }).click();
    await expect(panel.getByRole("status")).toContainText("Loading older replies…");
    await expect.poll(() => olderRequests).toBe(2);
    releaseOlderLoad();
    await expect(threadReplyItems(page)).toHaveCount(52);
    await expect(threadReplyItems(page).first()).toContainText("Thread reply 1");
    await expect(threadReplyItems(page).last()).toContainText("Thread reply 52");
    await expect(
      threadReplyItems(page).filter({ has: page.getByText("Thread reply 3", { exact: true }) }),
    ).toHaveCount(1);
    await expect(panel.getByRole("button", { name: "Load older replies" })).toHaveCount(0);

    // Closing returns to the Conversation; opening the empty root shows an error state with Retry,
    // then the empty Thread state and an enabled composer.
    await panel.getByRole("button", { name: "Close thread" }).click();
    await expect(threadRegion(page)).toHaveCount(0);
    await emptyRootItem.hover();
    await emptyRootItem.getByRole("button", { name: "Reply", exact: true }).click();
    const emptyPanel = threadRegion(page);
    await expect(emptyPanel.getByRole("alert")).toContainText("Internal server error");
    await expect(emptyPanel.getByLabel("Reply text")).toBeDisabled();
    await expect(emptyPanel.getByRole("button", { name: "Try again" })).toBeVisible();
    await expect.poll(() => emptyInitialLoads).toBe(1);
    await emptyPanel.getByRole("button", { name: "Try again" }).click();
    await expect(emptyPanel.getByTestId("thread-reply-count")).toHaveText("0 replies");
    await expect(emptyPanel.getByText("No replies yet")).toBeVisible();
    await expect(emptyPanel.getByText("Start the conversation with a Reply.")).toBeVisible();
    await expect(threadRootList(page)).toContainText("Empty root");
    await expect(emptyPanel.getByLabel("Reply text")).toBeEnabled();
    await expect(emptyPanel.getByRole("button", { name: "Send reply" })).toBeEnabled();

    // The populated root's count and metadata remain intact in the main timeline.
    await expect(rootWithRepliesItem.getByTestId("thread-reply-count")).toHaveText("52 replies");
    await expect(rootWithRepliesItem.getByTestId("thread-last-reply")).toContainText(
      "Last reply by Admin Threads Pages",
    );

    expect(monitor.externalRequests, "SPA must make no third-party requests").toEqual([]);
    expect(monitor.failedRequests, "no requests should fail during Thread pagination flow").toEqual([]);
    expect(monitor.consoleErrors, "no unexpected console errors during Thread pagination flow").toEqual(
      [],
    );
  });
});

test("opens and replies in a DM Thread and re-fetches Thread pages after a reconnect recovers a missed Reply", async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const dataDir = await mkdtemp(path.join(tmpdir(), "team-chat-thread-reconnect-"));
  let app: RunningApp | undefined;
  let bobContext: BrowserContext | undefined;
  try {
    app = await startApp({ dataDir });
    const port = app.port;
    const adminEmail = "dm-thread-admin@example.test";
    const adminPassword = uniquePassword("dm-thread-admin");
    const setup = await completeFirstRunSetup(app, {
      workspaceName: "DM Thread Workspace",
      email: adminEmail,
      handle: "dm-thread-admin",
      displayName: "Admin DM Thread",
      password: adminPassword,
    });
    expect(setup.response.status).toBe(201);
    const bob = await joinViaInvite(app, setup.client, {
      email: "bob-dm-thread@example.test",
      handle: "bob-dm-thread",
      displayName: "Bob DM Thread",
    });
    const bobId = bob.response.json<{ user: { id: string } }>().user.id;
    const dmRoot = await sendDirectMessage(setup.client, bobId, {
      body: "DM root for browser thread",
    });
    const dmId = dmRoot.conversation.id;
    const rootId = dmRoot.message.id;

    bobContext = await browser.newContext();
    const bobPage = await bobContext.newPage();
    await signInThroughUi(bobPage, app, bob.email, bob.password);
    const dmLink = directMessagesNav(bobPage).getByRole("link", { name: /Admin DM Thread/ });
    await expect(dmLink).toBeVisible();
    await dmLink.click();
    await expect(
      bobPage.getByRole("main").getByRole("heading", { level: 2, name: "Admin DM Thread" }),
    ).toBeVisible();
    const dmRegion = bobPage.getByRole("region", { name: "Messages with Admin DM Thread" });
    const dmRootItem = dmRegion
      .getByRole("list", { name: "Messages" })
      .getByRole("listitem")
      .filter({ hasText: "DM root for browser thread" });
    await expect(dmRootItem).toHaveCount(1);
    await expect(dmRootItem.getByRole("button", { name: "Reply", exact: true })).toBeVisible();
    await waitForRealtimeConnected(bobPage);

    // Open the Thread in the DM, send a Reply, and verify DM header + root metadata.
    await dmRootItem.hover();
    await dmRootItem.getByRole("button", { name: "Reply", exact: true }).click();
    const panel = threadRegion(bobPage);
    await expect(panel).toBeVisible();
    await expect(panel.getByText("No replies yet")).toBeVisible();
    await panel.getByLabel("Reply text").fill("Bob DM reply");
    await panel.getByRole("button", { name: "Send reply" }).click();
    const bobReplyItem = threadReplyItems(bobPage).filter({ hasText: "Bob DM reply" });
    await expect(bobReplyItem).toHaveCount(1);
    await expect(bobReplyItem).toHaveAttribute("data-message-state", "sent");
    await expect(panel.getByTestId("thread-reply-count")).toHaveText("1 reply");
    await expect(dmRootItem.getByTestId("thread-reply-count")).toHaveText("1 reply");
    await expect(panel.getByRole("button", { name: "Reply", exact: true })).toHaveCount(0);
    await expect(
      threadReplyItems(bobPage).getByRole("button", { name: "Reply", exact: true }),
    ).toHaveCount(0);

    // Force a realistic drop: stop workerd and keep the browser offline while an Admin posts a Reply.
    await app.stop();
    await bobContext.setOffline(true);
    await expect(bobPage.locator(".shell")).toHaveAttribute("data-realtime-status", "reconnecting", {
      timeout: 15_000,
    });
    await expect(bobPage.getByTestId("realtime-status")).toContainText("Reconnecting…");

    app = await startApp({ dataDir, port });
    const adminClient = app.client({ jar: setup.client.jar });
    const missedReply = await sendReply(adminClient, dmId, rootId, {
      body: "Missed DM reply while offline",
    });
    expect(missedReply.thread.replyCount).toBe(2);

    await bobContext.setOffline(false);
    await expect(bobPage.locator(".shell")).toHaveAttribute("data-realtime-status", "open", {
      timeout: 20_000,
    });

    // Reconnect re-fetches the open Thread page and the main timeline root metadata without duplicating Replies.
    const missedItem = threadReplyItems(bobPage).filter({ hasText: "Missed DM reply while offline" });
    await expect(missedItem).toHaveCount(1);
    await expect(missedItem).toHaveAttribute("data-message-state", "sent");
    await expect(missedItem.getByText("Admin DM Thread", { exact: true })).toBeVisible();
    await expect(panel.getByTestId("thread-reply-count")).toHaveText("2 replies");
    await expect(threadReplyItems(bobPage)).toHaveCount(2);
    await expect(threadReplyItems(bobPage).nth(0)).toContainText("Bob DM reply");
    await expect(threadReplyItems(bobPage).nth(1)).toContainText("Missed DM reply while offline");
    await expect(bobReplyItem).toHaveCount(1);
    await expect(dmRootItem.getByTestId("thread-reply-count")).toHaveText("2 replies");
    await expect(dmRootItem.getByTestId("thread-last-reply")).toContainText(
      "Last reply by Admin DM Thread",
    );
    await expect(
      bobPage.getByRole("main").getByRole("heading", { level: 2, name: "Admin DM Thread" }),
    ).toBeVisible();
    await expect(
      bobPage.getByRole("region", { name: "Messages with Admin DM Thread" }),
    ).toBeVisible();

    // Realtime keeps working after reconnect: a later live Reply appears once in the open Thread.
    const liveReply = await sendReply(adminClient, dmId, rootId, {
      body: "After reconnect DM reply",
    });
    expect(liveReply.message.sequence).toBeGreaterThan(missedReply.message.sequence);
    await expect(
      threadReplyItems(bobPage).filter({ hasText: "After reconnect DM reply" }),
    ).toHaveCount(1);
    await expect(threadReplyItems(bobPage)).toHaveCount(3);
    await expect(panel.getByTestId("thread-reply-count")).toHaveText("3 replies");
    await expect(dmRootItem.getByTestId("thread-reply-count")).toHaveText("3 replies");

    // Closing the Thread returns to the DM Conversation with its header intact.
    await panel.getByRole("button", { name: "Close thread" }).click();
    await expect(threadRegion(bobPage)).toHaveCount(0);
    await expect(
      bobPage.getByRole("main").getByRole("heading", { level: 2, name: "Admin DM Thread" }),
    ).toBeVisible();
    await expect(dmRootItem.getByRole("button", { name: "Reply", exact: true })).toBeVisible();
  } finally {
    await bobContext?.close();
    await app?.stop();
    await rm(dataDir, { recursive: true, force: true });
  }
});
