import { expect, test, type Page } from "@playwright/test";

import {
  completeFirstRunSetup,
  joinViaInvite,
  sendDirectMessage,
  uniquePassword,
  type ConversationSummaryEntry,
} from "../harness";
import { horizontalOverflow, monitorPage, signInThroughUi, withApp } from "./support";

function directMessagesNav(page: Page) {
  return page.getByRole("navigation", { name: "Direct messages" });
}

function dmRegion(page: Page, counterpartName: string) {
  return page.getByRole("region", { name: `Messages with ${counterpartName}` });
}

function dmItems(page: Page, counterpartName: string) {
  return dmRegion(page, counterpartName)
    .getByRole("list", { name: "Messages" })
    .getByRole("listitem");
}

async function readConversationEntries(page: Page, baseUrl: string): Promise<ConversationSummaryEntry[]> {
  const response = await page.request.get(`${baseUrl}/api/conversations`);
  expect(response.status()).toBe(200);
  const body = (await response.json()) as { conversations: ConversationSummaryEntry[] };
  return body.conversations;
}

async function dmConversationIds(page: Page, baseUrl: string): Promise<string[]> {
  return (await readConversationEntries(page, baseUrl))
    .filter((entry) => entry.kind === "dm")
    .map((entry) => entry.id);
}

test("starts a DM from the New message picker only when the first Message is sent", async ({ page }) => {
  await withApp(async (app) => {
    const workspaceName = "DMs Browser Workspace";
    const adminEmail = "dms-browser-admin@example.test";
    const adminPassword = uniquePassword("dms-browser-admin");
    const adminDisplayName = "DM Browser Admin";
    const setup = await completeFirstRunSetup(app, {
      workspaceName,
      email: adminEmail,
      handle: "dm-browser-admin",
      displayName: adminDisplayName,
      password: adminPassword,
    });
    expect(setup.response.status).toBe(201);
    const bob = await joinViaInvite(app, setup.client, {
      email: "bob-dm-browser@example.test",
      handle: "bob-dm-browser",
      displayName: "Bob Browser",
      password: uniquePassword("bob-dm-browser"),
    });
    const bobUserId = bob.response.json<{ user: { id: string } }>().user.id;

    // The initial session probe (401) and the controlled failed send (500) are expected.
    const monitor = monitorPage(page, app, [401, 500]);
    await signInThroughUi(page, app, adminEmail, adminPassword);

    const dmNav = directMessagesNav(page);
    await expect(dmNav.getByRole("heading", { level: 2, name: "Direct messages" })).toBeVisible();
    await expect(dmNav.getByText("No direct messages yet.")).toBeVisible();
    await expect(dmNav.getByRole("link", { name: "New message" })).toBeVisible();

    // New message opens the picker route; no Conversation exists yet.
    await dmNav.getByRole("link", { name: "New message" }).click();
    await expect(page).toHaveURL(`${app.baseUrl}/dm/new`);
    await expect(page).toHaveTitle(`New message · ${workspaceName} · Team Chat`);
    await expect(
      page.getByRole("main").getByRole("heading", { level: 2, name: "New direct message" }),
    ).toBeVisible();
    await expect(page.getByText("Nothing is created until you send the first Message.")).toBeVisible();
    expect(await dmConversationIds(page, app.baseUrl)).toEqual([]);

    // The reusable MemberPicker lists active Members only and excludes the acting Member.
    const picker = page.getByRole("combobox", { name: "To" });
    await expect(picker).toBeVisible();
    await picker.focus();
    await expect(page.getByRole("option", { name: /Bob Browser/ })).toBeVisible();
    await expect(page.getByRole("option", { name: /Bob Browser/ })).toContainText("@bob-dm-browser");
    await expect(page.getByRole("option", { name: /DM Browser Admin/ })).toHaveCount(0);
    await expect(page.getByRole("option", { name: /@dm-browser-admin/ })).toHaveCount(0);

    // Selecting a recipient shows an empty compose view and still creates nothing.
    await page.getByRole("option", { name: /Bob Browser/ }).click();
    await expect(page.getByTestId("new-dm-member-selected")).toContainText("Bob Browser");
    await expect(page.getByTestId("new-dm-member-selected")).toContainText("@bob-dm-browser");
    const newDmRegion = page.getByRole("region", { name: "New message to Bob Browser" });
    await expect(newDmRegion).toBeVisible();
    await expect(newDmRegion.getByText("No messages yet")).toBeVisible();
    await expect(
      newDmRegion.getByText("Send the first message to start a direct message with Bob Browser."),
    ).toBeVisible();
    const newDmTextarea = newDmRegion.getByLabel("Message text");
    await expect(newDmTextarea).toHaveAttribute("placeholder", "Message @bob-dm-browser");
    expect(await dmConversationIds(page, app.baseUrl)).toEqual([]);
    await expect(dmNav.getByRole("link", { name: /Bob Browser/ })).toHaveCount(0);

    // Client validation rejects an empty first Message without any API request or DM creation.
    const dmPostPaths: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST" && new URL(request.url()).pathname.startsWith("/api/dm/")) {
        dmPostPaths.push(new URL(request.url()).pathname);
      }
    });
    await newDmRegion.getByRole("button", { name: "Send" }).click();
    await expect(newDmRegion.getByText("Enter a message.")).toBeVisible();
    expect(dmPostPaths).toEqual([]);
    expect(await dmConversationIds(page, app.baseUrl)).toEqual([]);

    // Sending the first Message creates the DM, refreshes Conversations, and navigates to it.
    await newDmTextarea.fill("Hello from the new DM");
    await newDmRegion.getByRole("button", { name: "Send" }).click();
    await expect(page).toHaveURL((url) => /^\/dm\/cnv_[A-Za-z0-9_-]{16}$/.test(url.pathname));
    const dmId = new URL(page.url()).pathname.slice("/dm/".length);
    expect(dmPostPaths).toEqual([`/api/dm/${bobUserId}/messages`]);

    await expect(
      page.getByRole("main").getByRole("heading", { level: 2, name: "Bob Browser" }),
    ).toBeVisible();
    await expect(page.getByRole("main").getByText("@bob-dm-browser")).toBeVisible();
    await expect(page.getByTestId("dm-counterpart-avatar")).toBeVisible();
    await expect(page.getByRole("main").getByRole("heading", { name: "Members" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Leave Channel" })).toHaveCount(0);
    await expect(page).toHaveTitle(`Direct message with Bob Browser · ${workspaceName} · Team Chat`);

    const region = dmRegion(page, "Bob Browser");
    const firstItem = dmItems(page, "Bob Browser").filter({ hasText: "Hello from the new DM" });
    await expect(firstItem).toHaveCount(1);
    await expect(firstItem).toHaveAttribute("data-message-state", "sent");
    await expect(firstItem.getByText(adminDisplayName, { exact: true })).toBeVisible();
    await expect(firstItem.getByText("@dm-browser-admin", { exact: true })).toBeVisible();
    await expect(firstItem.locator("time")).toHaveAttribute("datetime", /.+/);

    // The sidebar entry shows the counterpart's Avatar, display name, Handle, and last activity.
    const dmLink = dmNav.getByRole("link", { name: /Bob Browser/ });
    await expect(dmLink).toBeVisible();
    await expect(dmLink).toHaveAttribute("aria-current", "page");
    await expect(dmLink.getByText("Bob Browser", { exact: true })).toBeVisible();
    await expect(dmLink.getByText("@bob-dm-browser", { exact: true })).toBeVisible();
    await expect(dmLink.locator(".avatar")).toHaveText("BB");
    const firstMessageTime = await firstItem.locator("time").getAttribute("datetime");
    await expect(dmLink.locator("time")).toHaveAttribute("datetime", firstMessageTime ?? "");
    expect(await dmConversationIds(page, app.baseUrl)).toEqual([dmId]);

    // Reload persists the DM view, Message, and sidebar entry.
    await page.reload();
    await expect(page).toHaveURL(`${app.baseUrl}/dm/${dmId}`);
    await expect(
      page.getByRole("main").getByRole("heading", { level: 2, name: "Bob Browser" }),
    ).toBeVisible();
    await expect(dmItems(page, "Bob Browser")).toHaveCount(1);
    await expect(dmItems(page, "Bob Browser").first()).toContainText("Hello from the new DM");
    await expect(dmNav.getByRole("link", { name: /Bob Browser/ })).toBeVisible();

    // A failed DM send is visible and retryable with the same key, without duplicating the Message.
    const sentPayloads: Array<{ body: string; clientMessageId: string }> = [];
    let sendCount = 0;
    await page.route(new RegExp(`/api/conversations/${dmId}/messages(?:\\?.*)?$`), async (route) => {
      const request = route.request();
      if (request.method() !== "POST") {
        await route.continue();
        return;
      }
      sendCount += 1;
      sentPayloads.push(request.postDataJSON() as { body: string; clientMessageId: string });
      if (sendCount === 1) {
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

    const textarea = region.getByLabel("Message text");
    await textarea.fill("Retry this DM message");
    await region.getByRole("button", { name: "Send" }).click();
    const retryItem = dmItems(page, "Bob Browser").filter({ hasText: "Retry this DM message" });
    await expect(retryItem).toHaveAttribute("data-message-state", "failed");
    await expect(retryItem).toContainText("Failed to send");
    await expect(retryItem.getByRole("alert")).toContainText("Internal server error");
    await expect(dmItems(page, "Bob Browser")).toHaveCount(2);
    await expect.poll(() => sentPayloads.length).toBe(1);

    await retryItem.getByRole("button", { name: "Retry" }).click();
    await expect(retryItem).toHaveAttribute("data-message-state", "sent");
    await expect(retryItem).toContainText("Sent");
    await expect(retryItem.getByRole("button", { name: "Retry" })).toHaveCount(0);
    await expect(dmItems(page, "Bob Browser")).toHaveCount(2);
    await expect(
      dmItems(page, "Bob Browser").filter({ hasText: "Retry this DM message" }),
    ).toHaveCount(1);
    await expect.poll(() => sentPayloads.length).toBe(2);
    expect(sentPayloads[0]?.clientMessageId).toBe(sentPayloads[1]?.clientMessageId);
    expect(sentPayloads[0]?.body).toBe("Retry this DM message");
    expect(sentPayloads[1]?.body).toBe("Retry this DM message");

    // Reload keeps both Messages; the sidebar last-activity time matches the newest one.
    await page.reload();
    await expect(dmItems(page, "Bob Browser")).toHaveCount(2);
    await expect(
      dmItems(page, "Bob Browser").filter({ hasText: "Retry this DM message" }),
    ).toHaveAttribute("data-message-state", "sent");
    const newestTime = await dmItems(page, "Bob Browser").last().locator("time").getAttribute("datetime");
    await expect(dmNav.getByRole("link", { name: /Bob Browser/ }).locator("time")).toHaveAttribute(
      "datetime",
      newestTime ?? "",
    );

    // The DM view and the new-DM route render without horizontal overflow at mobile width.
    await page.setViewportSize({ width: 375, height: 812 });
    await page.reload();
    await expect(
      page.getByRole("main").getByRole("heading", { level: 2, name: "Bob Browser" }),
    ).toBeVisible();
    await expect(dmItems(page, "Bob Browser")).toHaveCount(2);
    expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);
    await dmNav.getByRole("link", { name: "New message" }).click();
    await expect(page).toHaveURL(`${app.baseUrl}/dm/new`);
    await expect(
      page.getByRole("main").getByRole("heading", { level: 2, name: "New direct message" }),
    ).toBeVisible();
    expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);

    expect(monitor.externalRequests, "SPA must make no third-party requests").toEqual([]);
    expect(monitor.failedRequests, "no requests should fail during DM flows").toEqual([]);
    expect(monitor.consoleErrors, "no unexpected console errors during DM flows").toEqual([]);
  });
});

test("exchanges DM Messages across browser contexts and denies non-participants and unknown DM routes", async ({
  page,
  browser,
}) => {
  await withApp(async (app) => {
    const workspaceName = "DM Refresh Browser Workspace";
    const adminEmail = "dm-refresh-admin@example.test";
    const adminPassword = uniquePassword("dm-refresh-admin");
    const adminDisplayName = "Refresh Admin";
    const setup = await completeFirstRunSetup(app, {
      workspaceName,
      email: adminEmail,
      handle: "dm-refresh-admin",
      displayName: adminDisplayName,
      password: adminPassword,
    });
    expect(setup.response.status).toBe(201);
    const bob = await joinViaInvite(app, setup.client, {
      email: "bob-dm-refresh@example.test",
      handle: "bob-dm-refresh",
      displayName: "Bob Refresh",
      password: uniquePassword("bob-dm-refresh"),
    });
    const carol = await joinViaInvite(app, setup.client, {
      email: "carol-dm-refresh@example.test",
      handle: "carol-dm-refresh",
      displayName: "Carol Refresh",
      password: uniquePassword("carol-dm-refresh"),
    });
    const bobUserId = bob.response.json<{ user: { id: string } }>().user.id;
    const carolUserId = carol.response.json<{ user: { id: string } }>().user.id;

    const adminMonitor = monitorPage(page, app, [401]);
    const bobContext = await browser.newContext();
    const bobPage = await bobContext.newPage();
    const bobMonitor = monitorPage(bobPage, app, [401]);
    try {
      // Bob signs in before the DM exists: no empty Conversation appears in his sidebar.
      await signInThroughUi(bobPage, app, bob.email, bob.password);
      const bobDmNav = directMessagesNav(bobPage);
      await expect(bobDmNav.getByText("No direct messages yet.")).toBeVisible();
      await expect(bobDmNav.getByRole("link", { name: /Refresh Admin/ })).toHaveCount(0);

      // Admin creates the DM and its first Message while Bob's tab is open.
      const first = await sendDirectMessage(setup.client, bobUserId, {
        body: "DM before refresh",
      });
      const dmId = first.conversation.id;

      // The Admin sees it after a reload, opens it from the sidebar, and sends a Message.
      await signInThroughUi(page, app, adminEmail, adminPassword);
      await page.reload();
      const adminDmNav = directMessagesNav(page);
      const adminDmLink = adminDmNav.getByRole("link", { name: /Bob Refresh/ });
      await expect(adminDmLink).toBeVisible();
      await adminDmLink.click();
      await expect(page).toHaveURL(`${app.baseUrl}/dm/${dmId}`);
      await expect(
        page.getByRole("main").getByRole("heading", { level: 2, name: "Bob Refresh" }),
      ).toBeVisible();
      await expect(
        dmItems(page, "Bob Refresh").filter({ hasText: "DM before refresh" }),
      ).toHaveCount(1);

      const adminRegion = dmRegion(page, "Bob Refresh");
      await adminRegion.getByLabel("Message text").fill("Admin second message");
      await adminRegion.getByRole("button", { name: "Send" }).click();
      const adminSecond = dmItems(page, "Bob Refresh").filter({
        hasText: "Admin second message",
      });
      await expect(adminSecond).toHaveAttribute("data-message-state", "sent");
      await expect(dmItems(page, "Bob Refresh")).toHaveCount(2);

      // Bob refreshes: the DM appears in his sidebar, opens, and shows both Messages.
      await bobPage.reload();
      await expect(bobDmNav.getByText("No direct messages yet.")).toHaveCount(0);
      const bobDmLink = bobDmNav.getByRole("link", { name: /Refresh Admin/ });
      await expect(bobDmLink).toBeVisible();
      await expect(bobDmLink.getByText("Refresh Admin", { exact: true })).toBeVisible();
      await expect(bobDmLink.getByText("@dm-refresh-admin", { exact: true })).toBeVisible();
      await bobDmLink.click();
      await expect(bobPage).toHaveURL(`${app.baseUrl}/dm/${dmId}`);
      await expect(
        bobPage.getByRole("main").getByRole("heading", { level: 2, name: adminDisplayName }),
      ).toBeVisible();
      await expect(dmItems(bobPage, adminDisplayName)).toHaveCount(2);
      await expect(
        dmItems(bobPage, adminDisplayName).filter({ hasText: "DM before refresh" }),
      ).toHaveCount(1);
      await expect(
        dmItems(bobPage, adminDisplayName).filter({ hasText: "Admin second message" }),
      ).toHaveCount(1);

      // Bob replies; the Admin sees the new Message after reload and the sidebar updates.
      const bobRegion = dmRegion(bobPage, adminDisplayName);
      await bobRegion.getByLabel("Message text").fill("Bob reply from the DM");
      await bobRegion.getByRole("button", { name: "Send" }).click();
      const bobReply = dmItems(bobPage, adminDisplayName).filter({
        hasText: "Bob reply from the DM",
      });
      await expect(bobReply).toHaveAttribute("data-message-state", "sent");
      await expect(dmItems(bobPage, adminDisplayName)).toHaveCount(3);
      await bobPage.reload();
      await expect(dmItems(bobPage, adminDisplayName)).toHaveCount(3);
      await expect(
        bobDmNav.getByRole("link", { name: /Refresh Admin/ }).locator("time"),
      ).toHaveAttribute("datetime", /.+/);

      await page.reload();
      await expect(page).toHaveURL(`${app.baseUrl}/dm/${dmId}`);
      await expect(dmItems(page, "Bob Refresh")).toHaveCount(3);
      await expect(
        dmItems(page, "Bob Refresh").filter({ hasText: "Bob reply from the DM" }),
      ).toHaveAttribute("data-message-state", "sent");
      const adminDmLinkAfter = adminDmNav.getByRole("link", { name: /Bob Refresh/ });
      await expect(adminDmLinkAfter.locator("time")).toHaveAttribute("datetime", /.+/);
      await expect(dmItems(page, "Bob Refresh").last()).toContainText("Bob reply from the DM");

      // Carol is not a participant: as a Member and, after promotion, as an Admin she has no access.
      const carolContext = await browser.newContext();
      const carolPage = await carolContext.newPage();
      const carolMonitor = monitorPage(carolPage, app, [401]);
      try {
        await signInThroughUi(carolPage, app, carol.email, carol.password);
        const carolDmNav = directMessagesNav(carolPage);
        await expect(carolDmNav.getByText("No direct messages yet.")).toBeVisible();
        await expect(carolDmNav.getByRole("link", { name: /Bob Refresh|Refresh Admin/ })).toHaveCount(0);
        await expect(carolPage.getByRole("navigation", { name: "Administration" })).toHaveCount(0);

        // Direct navigation to the existing DM is denied generically with no existence or member leak.
        await carolPage.goto(`${app.baseUrl}/dm/${dmId}`);
        const deniedHeading = carolPage
          .getByRole("main")
          .getByRole("heading", { level: 2, name: "Direct message unavailable" });
        await expect(deniedHeading).toBeVisible();
        await expect(carolPage.getByRole("main").getByText("You cannot open this direct message")).toBeVisible();
        await expect(carolPage.getByRole("main")).not.toContainText("Bob Refresh");
        await expect(carolPage.getByRole("main")).not.toContainText(adminDisplayName);
        await expect(carolPage.getByRole("main")).not.toContainText("DM before refresh");
        await expect(carolPage.getByRole("main")).not.toContainText("Admin second message");
        await expect(carolPage.getByRole("main")).not.toContainText("Bob reply from the DM");
        await expect(carolPage.getByRole("main").getByRole("heading", { name: "Members" })).toHaveCount(0);
        await expect(carolPage.getByRole("button", { name: "Leave Channel" })).toHaveCount(0);
        const existingDeniedText = await carolPage.getByRole("main").innerText();

        // An unknown DM route shows the same generic denied state.
        await carolPage.goto(`${app.baseUrl}/dm/cnv_unknown_dm_route`);
        await expect(deniedHeading).toBeVisible();
        await expect(carolPage.getByRole("main").getByText("You cannot open this direct message")).toBeVisible();
        expect(await carolPage.getByRole("main").innerText()).toBe(existingDeniedText);

        // Promoting the non-participant Member to Admin grants no DM override: the denial is unchanged.
        const promote = await setup.client.patch(`/api/admin/members/${carolUserId}`, {
          json: { role: "admin" },
        });
        expect(promote.status).toBe(200);
        await carolPage.reload();
        await expect(carolPage.getByRole("navigation", { name: "Administration" })).toBeVisible();
        await expect(deniedHeading).toBeVisible();
        await carolPage.goto(`${app.baseUrl}/dm/${dmId}`);
        await expect(deniedHeading).toBeVisible();
        expect(await carolPage.getByRole("main").innerText()).toBe(existingDeniedText);
        await expect(carolPage.getByRole("main")).not.toContainText("Bob Refresh");
        await expect(carolPage.getByRole("main")).not.toContainText(adminDisplayName);
        await expect(carolDmNav.getByText("No direct messages yet.")).toBeVisible();
        await expect(carolDmNav.getByRole("link", { name: /Bob Refresh|Refresh Admin/ })).toHaveCount(0);

        expect(carolMonitor.externalRequests, "SPA must make no third-party requests").toEqual([]);
        expect(carolMonitor.failedRequests, "no requests should fail during denial flows").toEqual([]);
        expect(carolMonitor.consoleErrors, "no unexpected console errors during denial flows").toEqual([]);
      } finally {
        await carolContext.close();
      }

      expect(adminMonitor.externalRequests, "SPA must make no third-party requests").toEqual([]);
      expect(adminMonitor.failedRequests, "no requests should fail during DM flows").toEqual([]);
      expect(adminMonitor.consoleErrors, "no unexpected console errors during DM flows").toEqual([]);
      expect(bobMonitor.externalRequests, "SPA must make no third-party requests").toEqual([]);
      expect(bobMonitor.failedRequests, "no requests should fail during DM flows").toEqual([]);
      expect(bobMonitor.consoleErrors, "no unexpected console errors during DM flows").toEqual([]);
    } finally {
      await bobContext.close();
    }
  });
});
