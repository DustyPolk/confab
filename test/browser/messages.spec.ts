import { expect, test, type Page } from "@playwright/test";

import {
  completeFirstRunSetup,
  createChannel,
  joinViaInvite,
  sendMessage,
  uniquePassword,
} from "../harness";
import { monitorPage, signInThroughUi, withApp } from "./support";

function channelsNav(page: Page) {
  return page.getByRole("navigation", { name: "Channels" });
}

function timeline(page: Page, slug: string) {
  return page.getByRole("region", { name: `#${slug} Messages` });
}

function messageItems(page: Page, slug: string) {
  return timeline(page, slug).getByRole("list", { name: "Messages" }).getByRole("listitem");
}

test("composes a Channel Message optimistically, recovers from a failed send with the same key, and persists across reload", async ({
  page,
}) => {
  await withApp(async (app) => {
    const workspaceName = "Messages Browser Workspace";
    const adminEmail = "messages-browser-admin@example.test";
    const adminPassword = uniquePassword("messages-browser-admin");
    const setup = await completeFirstRunSetup(app, {
      workspaceName,
      email: adminEmail,
      handle: "admin-browser",
      displayName: "Admin Browser",
      password: adminPassword,
    });
    expect(setup.response.status).toBe(201);
    await createChannel(setup.client, { slug: "browser-messaging", visibility: "public" });

    // The initial session probe (401) and the deliberately controlled send failure (500) are expected.
    const monitor = monitorPage(page, app, [401, 500]);

    let releasePending!: () => void;
    const pendingGate = new Promise<void>((resolve) => {
      releasePending = resolve;
    });
    const postPayloads: Array<{ body: string; clientMessageId: string }> = [];
    let postCount = 0;
    await page.route(/\/api\/conversations\/[^/]+\/messages(?:\?.*)?$/, async (route) => {
      const request = route.request();
      if (request.method() !== "POST") {
        await route.continue();
        return;
      }
      postCount += 1;
      postPayloads.push(request.postDataJSON() as { body: string; clientMessageId: string });
      if (postCount === 1) {
        await pendingGate;
        await route.continue();
        return;
      }
      if (postCount === 2) {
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

    await signInThroughUi(page, app, adminEmail, adminPassword);
    await channelsNav(page).getByRole("link", { name: "#browser-messaging" }).click();
    await expect(page).toHaveURL(`${app.baseUrl}/channels/browser-messaging`);
    await expect(
      page.getByRole("main").getByRole("heading", { level: 2, name: "#browser-messaging" }),
    ).toBeVisible();
    await expect(page.getByRole("main").getByText("No messages yet")).toBeVisible();

    const textarea = page.getByLabel("Message text");
    const sendButton = page.getByRole("button", { name: "Send" });
    await expect(textarea).toBeVisible();
    await expect(sendButton).toBeEnabled();

    // Client validation: empty and over-10,000-code-point Messages never reach the API.
    await sendButton.click();
    await expect(page.getByText("Enter a message.")).toBeVisible();
    expect(postPayloads).toHaveLength(0);
    await textarea.fill("x".repeat(10_001));
    await sendButton.click();
    await expect(page.getByText("Message must be 10,000 characters or fewer.")).toBeVisible();
    expect(postPayloads).toHaveLength(0);
    await textarea.fill("");
    await expect(page.getByText("Message must be 10,000 characters or fewer.")).toHaveCount(0);

    // Optimistic pending Message appears immediately, disables the composer, then reconciles to sent.
    await textarea.fill("Hello from the browser");
    await sendButton.click();
    const helloItem = messageItems(page, "browser-messaging").filter({
      hasText: "Hello from the browser",
    });
    await expect(helloItem).toBeVisible();
    await expect(helloItem).toHaveAttribute("data-message-state", "pending");
    await expect(helloItem).toContainText("Sending…");
    await expect(helloItem.getByText("Admin Browser", { exact: true })).toBeVisible();
    await expect(helloItem.getByText("Admin Browser", { exact: true })).toHaveAttribute(
      "title",
      "@admin-browser",
    );
    await expect(helloItem.getByTestId("message-author-avatar")).toBeVisible();
    await expect(helloItem.locator("time")).toHaveAttribute("datetime", /.+/);
    await expect(textarea).toBeDisabled();
    await expect(page.getByRole("button", { name: "Sending…" })).toBeDisabled();
    await expect.poll(() => postPayloads.length).toBe(1);
    expect(postPayloads[0]?.body).toBe("Hello from the browser");
    expect(postPayloads[0]?.clientMessageId).toMatch(/^[A-Za-z0-9._:-]{1,128}$/);

    releasePending();
    await expect(helloItem).toHaveAttribute("data-message-state", "sent");
    await expect(helloItem).toHaveCount(1);
    await expect(textarea).toBeEnabled();
    await expect(sendButton).toBeEnabled();
    await expect(textarea).toHaveValue("");

    // Sidebar Conversation summaries refresh after the send so lastActivityAt appears in the tooltip.
    const messageTime = await helloItem.locator("time").getAttribute("datetime");
    expect(messageTime).toBeTruthy();
    const channelNavItem = channelsNav(page)
      .getByRole("link", { name: "#browser-messaging", exact: true });
    await expect(channelNavItem).toHaveAttribute("title", /Last activity:/);

    // A failed send is visible and retryable with the same idempotency key and no duplicate.
    await textarea.fill("Retry this message");
    await sendButton.click();
    const retryItem = messageItems(page, "browser-messaging").filter({
      hasText: "Retry this message",
    });
    await expect(retryItem).toBeVisible();
    await expect(retryItem).toHaveAttribute("data-message-state", "failed");
    await expect(retryItem).toContainText("Failed to send");
    await expect(retryItem.getByRole("alert")).toContainText("Internal server error");
    await expect(textarea).toBeEnabled();
    await expect(textarea).toHaveValue("");
    await expect(messageItems(page, "browser-messaging")).toHaveCount(2);
    await expect.poll(() => postPayloads.length).toBe(2);

    await retryItem.getByRole("button", { name: "Retry" }).click();
    await expect(retryItem).toHaveAttribute("data-message-state", "sent");
    await expect(retryItem.getByRole("button", { name: "Retry" })).toHaveCount(0);
    await expect(messageItems(page, "browser-messaging")).toHaveCount(2);
    await expect(
      messageItems(page, "browser-messaging").filter({ hasText: "Retry this message" }),
    ).toHaveCount(1);
    await expect.poll(() => postPayloads.length).toBe(3);
    expect(postPayloads[1]?.clientMessageId).toBe(postPayloads[2]?.clientMessageId);
    expect(postPayloads[1]?.body).toBe("Retry this message");
    expect(postPayloads[2]?.body).toBe("Retry this message");
    expect(postPayloads[0]?.clientMessageId).not.toBe(postPayloads[1]?.clientMessageId);

    // Display order is chronological ascending by sequence.
    await expect(messageItems(page, "browser-messaging").nth(0)).toContainText(
      "Hello from the browser",
    );
    await expect(messageItems(page, "browser-messaging").nth(1)).toContainText(
      "Retry this message",
    );

    // Reload persists Messages, states, and sidebar last activity.
    await page.reload();
    await expect(
      page.getByRole("main").getByRole("heading", { level: 2, name: "#browser-messaging" }),
    ).toBeVisible();
    const reloadedItems = messageItems(page, "browser-messaging");
    await expect(reloadedItems).toHaveCount(2);
    await expect(reloadedItems.nth(0)).toContainText("Hello from the browser");
    await expect(reloadedItems.nth(1)).toContainText("Retry this message");
    await expect(reloadedItems.nth(0)).toHaveAttribute("data-message-state", "sent");
    await expect(reloadedItems.nth(1)).toHaveAttribute("data-message-state", "sent");
    await expect(textarea).toHaveValue("");
    await expect(
      channelsNav(page).getByRole("link", { name: "#browser-messaging", exact: true }),
    ).toHaveAttribute("title", /Last activity:/);

    expect(monitor.externalRequests, "SPA must make no third-party requests").toEqual([]);
    expect(monitor.failedRequests, "no requests should fail during Message flows").toEqual([]);
    expect(monitor.consoleErrors, "no unexpected console errors during Message flows").toEqual([]);
  });
});

test("reads Channel history, pages older Messages with loading and error recovery, and keeps non-member access closed", async ({
  page,
}) => {
  await withApp(async (app) => {
    const workspaceName = "History Browser Workspace";
    const adminEmail = "history-browser-admin@example.test";
    const adminPassword = uniquePassword("history-browser-admin");
    const setup = await completeFirstRunSetup(app, {
      workspaceName,
      email: adminEmail,
      handle: "history-admin",
      displayName: "History Admin",
      password: adminPassword,
    });
    expect(setup.response.status).toBe(201);
    const bob = await joinViaInvite(app, setup.client, {
      email: "bob-history@example.test",
      handle: "bob-history",
      displayName: "Bob History",
      password: uniquePassword("bob-history"),
    });
    const emptyRoom = await createChannel(setup.client, { slug: "empty-room", visibility: "public" });
    const historyRoom = await createChannel(setup.client, {
      slug: "history-room",
      visibility: "public",
    });
    for (let index = 1; index <= 52; index += 1) {
      await sendMessage(setup.client, historyRoom.channel.id, {
        body: `History message ${index}`,
      });
    }

    // The initial session probe (401) and the controlled first timeline load failure (500) are expected.
    const monitor = monitorPage(page, app, [401, 500]);

    // Initial timeline load error, Retry, and the empty state on an empty Channel Bob joins from the join affordance.
    let emptyLoads = 0;
    await page.route(
      new RegExp(`/api/conversations/${emptyRoom.channel.id}/messages(?:\\?.*)?$`),
      async (route) => {
        if (route.request().method() === "GET" && emptyLoads === 0) {
          emptyLoads += 1;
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

    await signInThroughUi(page, app, bob.email, bob.password);
    await page.goto(`${app.baseUrl}/channels/empty-room`);
    await expect(
      page.getByRole("main").getByRole("heading", { name: "You are not a member of #empty-room" }),
    ).toBeVisible();
    await expect(page.getByRole("main").getByText("No messages yet")).toHaveCount(0);
    await page.getByRole("button", { name: "Join #empty-room" }).click();
    await expect(page.getByTestId("channel-members-toggle")).toBeVisible();
    const emptyTimeline = timeline(page, "empty-room");
    await expect(emptyTimeline.getByRole("alert")).toContainText("Internal server error");
    await expect(emptyTimeline.getByRole("button", { name: "Try again" })).toBeVisible();
    await expect(emptyTimeline.getByLabel("Message text")).toBeDisabled();
    await emptyTimeline.getByRole("button", { name: "Try again" }).click();
    await expect(emptyTimeline.getByText("No messages yet")).toBeVisible();
    await expect(emptyTimeline.getByLabel("Message text")).toBeEnabled();

    // Bob (non-member) cannot see history-room contents until joining.
    await page.goto(`${app.baseUrl}/channels/history-room`);
    await expect(
      page.getByRole("main").getByRole("heading", { name: "You are not a member of #history-room" }),
    ).toBeVisible();
    await expect(page.getByRole("main")).not.toContainText("History message 52");
    await page.getByRole("button", { name: "Join #history-room" }).click();

    const historyTimeline = timeline(page, "history-room");
    const historyItems = messageItems(page, "history-room");
    await expect(historyItems).toHaveCount(50);
    await expect(historyTimeline.getByText("History message 52", { exact: true })).toBeVisible();
    await expect(historyTimeline.getByText("History message 3", { exact: true })).toBeVisible();
    await expect(historyTimeline.getByText("History message 2", { exact: true })).toHaveCount(0);
    await expect(historyTimeline.getByText("History message 1", { exact: true })).toHaveCount(0);
    await expect(historyItems.first()).toContainText("History message 3");
    await expect(historyItems.last()).toContainText("History message 52");
    const firstVisibleItem = historyItems.first();
    await expect(firstVisibleItem.getByText("History Admin", { exact: true })).toBeVisible();
    await expect(firstVisibleItem.getByText("History Admin", { exact: true })).toHaveAttribute(
      "title",
      "@history-admin",
    );
    await expect(firstVisibleItem.getByTestId("message-author-avatar")).toBeVisible();
    const newestItem = historyItems.last();
    await expect(newestItem).toHaveAttribute("data-compact", "true");
    await expect(newestItem.locator("time")).toHaveAttribute("datetime", /.+/);

    // Older Messages load with a visible loading state, prepend in order, and never duplicate.
    let releaseOlder!: () => void;
    const olderGate = new Promise<void>((resolve) => {
      releaseOlder = resolve;
    });
    let olderRequests = 0;
    await page.route(
      new RegExp(`/api/conversations/${historyRoom.channel.id}/messages\\?before=`),
      async (route) => {
        olderRequests += 1;
        await olderGate;
        await route.continue();
      },
    );
    const loadOlderButton = historyTimeline.getByRole("button", { name: "Load older messages" });
    await expect(loadOlderButton).toBeVisible();
    await loadOlderButton.click();
    await expect(historyTimeline.getByRole("status")).toContainText("Loading older messages…");
    await expect.poll(() => olderRequests).toBe(1);
    releaseOlder();
    await expect(historyItems).toHaveCount(52);
    await expect(historyTimeline.getByText("History message 1", { exact: true })).toBeVisible();
    await expect(historyTimeline.getByText("History message 2", { exact: true })).toBeVisible();
    await expect(historyTimeline.getByRole("button", { name: "Load older messages" })).toHaveCount(0);
    await expect(historyItems.first()).toContainText("History message 1");
    await expect(historyItems.last()).toContainText("History message 52");
    await expect(historyTimeline.getByText("History message 3", { exact: true })).toHaveCount(1);

    // Sidebar summaries show last activity tooltip only for Channels that have Messages.
    const historyNavLink = channelsNav(page).getByRole("link", { name: "#history-room", exact: true });
    await expect(historyNavLink).toHaveAttribute("title", /Last activity:/);
    const emptyNavLink = channelsNav(page).getByRole("link", { name: "#empty-room", exact: true });
    await expect(emptyNavLink).not.toHaveAttribute("title", /Last activity:/);

    expect(monitor.externalRequests, "SPA must make no third-party requests").toEqual([]);
    expect(monitor.failedRequests, "no requests should fail during history flows").toEqual([]);
    expect(monitor.consoleErrors, "no unexpected console errors during history flows").toEqual([]);
  });
});

test("refreshes the view and sidebar when a removed Member's send is denied", async ({ page }) => {
  await withApp(async (app) => {
    const adminEmail = "access-browser-admin@example.test";
    const adminPassword = uniquePassword("access-browser-admin");
    const setup = await completeFirstRunSetup(app, {
      email: adminEmail,
      handle: "access-admin",
      displayName: "Access Admin",
      password: adminPassword,
    });
    expect(setup.response.status).toBe(201);
    const bob = await joinViaInvite(app, setup.client, {
      email: "bob-access@example.test",
      handle: "bob-access",
      displayName: "Bob Access",
      password: uniquePassword("bob-access"),
    });
    const bobUserId = bob.response.json<{ user: { id: string } }>().user.id;
    const room = await createChannel(setup.client, { slug: "access-room", visibility: "public" });
    expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);

    // Keep the realtime stream silent so this test exercises the denied-send
    // fallback; the live removal path is covered in realtime.spec.ts.
    await page.routeWebSocket(/\/ws(\?|$)/, () => {
      // Mocked socket with no server connection: no live events arrive.
    });

    // The session probe (401) and the denied send (403) are expected.
    const monitor = monitorPage(page, app, [401, 403]);
    await signInThroughUi(page, app, bob.email, bob.password);
    await channelsNav(page).getByRole("link", { name: "#access-room" }).click();
    await expect(timeline(page, "access-room").getByText("No messages yet")).toBeVisible();

    // Another Member removes Bob while his Channel view is open.
    const removed = await setup.client.delete(
      `/api/channels/${room.channel.id}/members/${bobUserId}`,
    );
    expect(removed.status).toBe(200);

    await page.getByLabel("Message text").fill("I lost access");
    await page.getByRole("button", { name: "Send" }).click();
    await expect(
      page.getByRole("main").getByRole("heading", { level: 3, name: "You are not a member of #access-room" }),
    ).toBeVisible();
    await expect(channelsNav(page).getByRole("link", { name: "#access-room" })).toHaveCount(0);
    await expect(page.getByRole("main")).not.toContainText("I lost access");
    await expect(page.getByRole("main").getByRole("heading", { name: "Members" })).toHaveCount(0);

    expect(monitor.externalRequests, "SPA must make no third-party requests").toEqual([]);
    expect(monitor.failedRequests, "no requests should fail during access-loss flow").toEqual([]);
    expect(monitor.consoleErrors, "no unexpected console errors during access-loss flow").toEqual([]);
  });
});

test("returns to sign-in live when the session is revoked out of band", async ({ page }) => {
  await withApp(async (app) => {
    const adminEmail = "session-browser-admin@example.test";
    const adminPassword = uniquePassword("session-browser-admin");
    const setup = await completeFirstRunSetup(app, {
      email: adminEmail,
      handle: "session-admin",
      displayName: "Session Admin",
      password: adminPassword,
    });
    expect(setup.response.status).toBe(201);
    await createChannel(setup.client, { slug: "session-room", visibility: "public" });

    // The initial session probe (401) and the post-revocation auth re-check (401) are expected.
    const monitor = monitorPage(page, app, [401]);
    await signInThroughUi(page, app, adminEmail, adminPassword);
    await channelsNav(page).getByRole("link", { name: "#session-room" }).click();
    await expect(timeline(page, "session-room").getByText("No messages yet")).toBeVisible();
    await expect(page.locator(".shell")).toHaveAttribute("data-realtime-status", "open");

    // Revoke the browser session out of band. The realtime connection is closed
    // and the tab returns to sign-in without a send or a reload.
    const logout = await page.request.post(`${app.baseUrl}/api/auth/logout`, {
      headers: { origin: app.baseUrl },
    });
    expect(logout.status()).toBe(200);

    await expect(page).toHaveURL(`${app.baseUrl}/signin`);
    await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
    await expect(page.getByRole("main")).not.toContainText("After logout");

    expect(monitor.externalRequests, "SPA must make no third-party requests").toEqual([]);
    expect(monitor.failedRequests, "no requests should fail during revoked-session flow").toEqual([]);
    expect(monitor.consoleErrors, "no unexpected console errors during revoked-session flow").toEqual([]);
  });
});

test("gives focus back to the message box after sending, unless the Member moved on", async ({ page }) => {
  await withApp(async (app) => {
    const adminEmail = "composer-focus-admin@example.test";
    const adminPassword = uniquePassword("composer-focus-admin");
    const setup = await completeFirstRunSetup(app, {
      workspaceName: "Composer Focus Workspace",
      email: adminEmail,
      handle: "focus-admin",
      displayName: "Focus Admin",
      password: adminPassword,
    });
    expect(setup.response.status).toBe(201);
    await createChannel(setup.client, { slug: "focus", visibility: "public" });
    const monitor = monitorPage(page, app, [401]);

    await signInThroughUi(page, app, adminEmail, adminPassword);
    await channelsNav(page).getByRole("link", { name: "#focus" }).click();
    const messageBox = page.getByLabel("Message text");

    // With Enter, the next Message can be typed at once.
    await messageBox.fill("First");
    await messageBox.press("Enter");
    const first = messageItems(page, "focus").filter({ hasText: "First" });
    await expect(first).toHaveAttribute("data-message-state", "sent");
    await expect(messageBox).toBeFocused();

    await page.keyboard.type("Second");
    await page.getByRole("button", { name: "Send" }).click();
    await expect(messageItems(page, "focus").filter({ hasText: "Second" })).toHaveAttribute(
      "data-message-state",
      "sent",
    );
    await expect(messageBox).toBeFocused();

    // A Member who went on to something else while it was sending is left there.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(/\/api\/conversations\/[^/]+\/messages(?:\?.*)?$/, async (route) => {
      if (route.request().method() === "POST") {
        await gate;
      }
      await route.continue();
    });
    await messageBox.fill("Third");
    await messageBox.press("Enter");
    await expect(messageBox).toBeDisabled();
    const elsewhere = channelsNav(page).getByRole("link", { name: "#focus" });
    await elsewhere.focus();
    release();
    await expect(messageItems(page, "focus").filter({ hasText: "Third" })).toHaveAttribute(
      "data-message-state",
      "sent",
    );
    await expect(messageBox).toBeEnabled();
    await expect(elsewhere).toBeFocused();

    // Threads share the composer.
    await first.hover();
    await first.getByRole("button", { name: "Reply" }).click();
    const replyBox = page.getByLabel("Reply text");
    await replyBox.fill("A Reply");
    await replyBox.press("Enter");
    await expect(page.getByRole("list", { name: "Replies" })).toContainText("A Reply");
    await expect(replyBox).toBeEnabled();
    await expect(replyBox).toBeFocused();

    expect(monitor.failedRequests, "no requests should fail while sending").toEqual([]);
    expect(monitor.consoleErrors, "no unexpected console errors while sending").toEqual([]);
  });
});
