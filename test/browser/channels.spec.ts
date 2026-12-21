import { expect, test, type Page } from "@playwright/test";

import {
  completeFirstRunSetup,
  createChannel,
  joinViaInvite,
  uniquePassword,
} from "../harness";
import {
  ensureMobileNavOpen,
  horizontalOverflow,
  monitorPage,
  openChannelMembers,
  signInThroughUi,
  withApp,
} from "./support";

function channelsNav(page: Page) {
  return page.getByRole("navigation", { name: "Channels" });
}

function channelRows(page: Page) {
  return page.getByRole("region", { name: "Public Channels" }).getByRole("listitem");
}

test("creates a public Channel in the directory, joins and leaves a public Channel, and keeps the sidebar in sync", async ({
  page,
}) => {
  await withApp(async (app) => {
    const workspaceName = "Channels Browser Workspace";
    const adminEmail = "channels-browser-admin@example.test";
    const adminPassword = uniquePassword("channels-browser-admin");
    const setup = await completeFirstRunSetup(app, {
      workspaceName,
      email: adminEmail,
      handle: "channels-browser-admin",
      displayName: "Channels Admin",
      password: adminPassword,
    });
    expect(setup.response.status).toBe(201);
    const bob = await joinViaInvite(app, setup.client, {
      email: "bob-browser-channels@example.test",
      handle: "bob-browser-channels",
      displayName: "Bob Browser",
    });
    const bobRoom = await createChannel(bob.client, { slug: "bob-room", visibility: "public" });
    expect(bobRoom.channel.slug).toBe("bob-room");

    // The initial session probe (401) and the duplicate-slug attempt (409) are expected HTTP errors.
    const monitor = monitorPage(page, app, [401, 409]);
    await signInThroughUi(page, app, adminEmail, adminPassword);

    // #general lists active Members read-only: no add/remove controls and no leave control.
    await expect(page.getByRole("main").getByRole("heading", { level: 2, name: "#general" })).toBeVisible();
    await expect(channelsNav(page).getByRole("link", { name: "#general" })).toBeVisible();
    await openChannelMembers(page);
    await expect(page.getByRole("main").getByRole("heading", { level: 3, name: "Members" })).toBeVisible();
    await expect(
      page.getByRole("main").getByRole("listitem").filter({ hasText: "Channels Admin" }),
    ).toBeVisible();
    await expect(
      page.getByRole("main").getByRole("listitem").filter({ hasText: "Bob Browser" }),
    ).toBeVisible();
    await expect(page.getByRole("combobox", { name: "Add a Member" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Leave Channel" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /^Remove / })).toHaveCount(0);

    // Open the public Channel directory from the sidebar.
    await channelsNav(page).getByRole("link", { name: "Browse channels" }).click();
    await expect(page).toHaveURL(`${app.baseUrl}/channels`);
    await expect(page.getByRole("heading", { level: 2, name: "Channel directory" })).toBeVisible();
    await expect(page).toHaveTitle(`Channels · ${workspaceName} · Confab`);

    // Public Channels include #general (joined) and Bob's public Channel (not joined, join affordance).
    const generalRow = channelRows(page).filter({ hasText: "#general" });
    await expect(generalRow).toContainText("Joined");
    await expect(generalRow.getByRole("link", { name: "Open #general" })).toBeVisible();
    await expect(generalRow.getByRole("button", { name: "Join #general" })).toHaveCount(0);
    const bobRoomRow = channelRows(page).filter({ hasText: "#bob-room" });
    await expect(bobRoomRow).toContainText("Not joined");
    await expect(bobRoomRow.getByRole("button", { name: "Join #bob-room" })).toBeVisible();
    await expect(channelsNav(page).getByRole("link", { name: "#bob-room" })).toHaveCount(0);

    // Client-side validation for empty, malformed, and reserved Channel names.
    await page.getByRole("button", { name: "Create Channel" }).click();
    await expect(page.getByText("Channel name is required.")).toBeVisible();
    await expect(page).toHaveURL(`${app.baseUrl}/channels`);
    const slugInput = page.getByLabel("Channel name");
    await slugInput.fill("Bad Slug");
    await page.getByRole("button", { name: "Create Channel" }).click();
    await expect(
      page.getByText("Channel name must be 1-50 lowercase letters, digits, or hyphens."),
    ).toBeVisible();
    await slugInput.fill("general");
    await page.getByRole("button", { name: "Create Channel" }).click();
    await expect(
      page.getByText("The name 'general' is reserved for the default Channel."),
    ).toBeVisible();
    await expect(page).toHaveURL(`${app.baseUrl}/channels`);

    // A valid public Channel is normalized, created, auto-joined, and opened.
    await slugInput.fill("  Project-Updates  ");
    await expect(page.getByRole("radio", { name: /Public/ })).toBeChecked();
    await page.getByRole("button", { name: "Create Channel" }).click();
    await expect(page).toHaveURL(`${app.baseUrl}/channels/project-updates`);
    await expect(
      page.getByRole("main").getByRole("heading", { level: 2, name: "#project-updates" }),
    ).toBeVisible();
    await expect(page.getByRole("main").getByText("Public", { exact: true })).toBeVisible();
    await expect(channelsNav(page).getByRole("link", { name: "#project-updates" })).toBeVisible();
    await expect(page.getByRole("main").getByText("No messages yet")).toBeVisible();
    await openChannelMembers(page);
    await expect(page.getByRole("main").getByRole("heading", { level: 3, name: "Members" })).toBeVisible();
    await expect(
      page.getByRole("main").getByRole("listitem").filter({ hasText: "Channels Admin" }),
    ).toBeVisible();
    await expect(page.getByRole("combobox", { name: "Add a Member" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Leave Channel" })).toBeVisible();

    // Duplicate slugs are rejected by the server with a clear conflict error.
    await channelsNav(page).getByRole("link", { name: "Browse channels" }).click();
    await expect(page).toHaveURL(`${app.baseUrl}/channels`);
    await expect(
      channelRows(page).filter({ hasText: "#project-updates" }),
    ).toContainText("Joined");
    await page.getByLabel("Channel name").fill("PROJECT-UPDATES");
    await page.getByRole("button", { name: "Create Channel" }).click();
    await expect(page.getByText("That Channel name is already in use.")).toBeVisible();
    await expect(page).toHaveURL(`${app.baseUrl}/channels`);
    await expect(channelRows(page).filter({ hasText: "#project-updates" })).toHaveCount(1);

    // Join a public Channel from the directory: joined state and sidebar update.
    await bobRoomRow.getByRole("button", { name: "Join #bob-room" }).click();
    await expect(bobRoomRow.getByRole("link", { name: "Open #bob-room" })).toBeVisible();
    await expect(bobRoomRow).toContainText("Joined");
    await expect(channelsNav(page).getByRole("link", { name: "#bob-room" })).toBeVisible();
    await expect(channelsNav(page).getByRole("link", { name: "#project-updates" })).toBeVisible();

    // Open the joined public Channel and leave it.
    await bobRoomRow.getByRole("link", { name: "Open #bob-room" }).click();
    await expect(page).toHaveURL(`${app.baseUrl}/channels/bob-room`);
    await expect(
      page.getByRole("main").getByRole("heading", { level: 2, name: "#bob-room" }),
    ).toBeVisible();
    await expect(page.getByRole("main").getByText("Public", { exact: true })).toBeVisible();
    await expect(page.getByRole("main").getByText("No messages yet")).toBeVisible();
    await openChannelMembers(page);
    await expect(
      page.getByRole("main").getByRole("listitem").filter({ hasText: "Bob Browser" }),
    ).toBeVisible();
    await expect(
      page.getByRole("main").getByRole("listitem").filter({ hasText: "Channels Admin" }),
    ).toBeVisible();

    await page.getByRole("button", { name: "Leave Channel" }).click();
    await expect(page).toHaveURL(`${app.baseUrl}/channels`);
    await expect(channelsNav(page).getByRole("link", { name: "#bob-room" })).toHaveCount(0);
    const leftBobRow = channelRows(page).filter({ hasText: "#bob-room" });
    await expect(leftBobRow).toContainText("Not joined");
    await expect(leftBobRow.getByRole("button", { name: "Join #bob-room" })).toBeVisible();

    // Direct navigation to a public Channel the Member has not joined shows a join affordance, not its contents.
    await page.goto(`${app.baseUrl}/channels/bob-room`);
    await expect(
      page.getByRole("main").getByRole("heading", { level: 2, name: "#bob-room" }),
    ).toBeVisible();
    await expect(
      page.getByRole("main").getByRole("heading", { level: 3, name: "You are not a member of #bob-room" }),
    ).toBeVisible();
    await expect(page.getByRole("main").getByRole("heading", { name: "Members" })).toHaveCount(0);
    await expect(page.getByRole("main")).not.toContainText("Bob Browser");
    await expect(page.getByRole("main")).not.toContainText("Channels Admin");
    await expect(page.getByRole("main").getByText("No messages yet")).toHaveCount(0);

    // Joining from the Channel view opens the Channel contents and updates the sidebar.
    await page.getByRole("button", { name: "Join #bob-room" }).click();
    await expect(page.getByRole("main").getByText("No messages yet")).toBeVisible();
    await openChannelMembers(page);
    await expect(page.getByRole("main").getByRole("heading", { level: 3, name: "Members" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Leave Channel" })).toBeVisible();
    await expect(
      page.getByRole("main").getByRole("listitem").filter({ hasText: "Bob Browser" }),
    ).toBeVisible();
    await expect(channelsNav(page).getByRole("link", { name: "#bob-room" })).toBeVisible();

    expect(monitor.externalRequests, "SPA must make no third-party requests").toEqual([]);
    expect(monitor.failedRequests, "no requests should fail during Channel flows").toEqual([]);
    expect(monitor.consoleErrors, "no unexpected console errors during Channel flows").toEqual([]);
  });
});

test("manages a private Channel with the MemberPicker, updates sidebars, and denies non-members including Admins", async ({
  browser,
}) => {
  await withApp(async (app) => {
    const workspaceName = "Private Browser Workspace";
    const adminEmail = "private-browser-admin@example.test";
    const adminPassword = uniquePassword("private-browser-admin");
    const setup = await completeFirstRunSetup(app, {
      workspaceName,
      email: adminEmail,
      handle: "private-browser-admin",
      displayName: "Private Admin",
      password: adminPassword,
    });
    expect(setup.response.status).toBe(201);
    const bob = await joinViaInvite(app, setup.client, {
      email: "bob-private-browser@example.test",
      handle: "bob-private-browser",
      displayName: "Bob Private",
      password: uniquePassword("bob-private-browser"),
    });
    const carol = await joinViaInvite(app, setup.client, {
      email: "carol-private-browser@example.test",
      handle: "carol-private-browser",
      displayName: "Carol Private",
      password: uniquePassword("carol-private-browser"),
    });

    // Bob uses a mobile-width viewport for the whole private-Channel management flow.
    const bobContext = await browser.newContext({ viewport: { width: 375, height: 812 } });
    const bobPage = await bobContext.newPage();
    const bobMonitor = monitorPage(bobPage, app, [401]);
    try {
      await signInThroughUi(bobPage, app, bob.email, bob.password);
      expect(await horizontalOverflow(bobPage)).toBeLessThanOrEqual(0);

      // Create a private Channel from the directory.
      await ensureMobileNavOpen(bobPage);
      await channelsNav(bobPage).getByRole("link", { name: "Browse channels" }).click();
      await expect(bobPage).toHaveURL(`${app.baseUrl}/channels`);
      await expect(bobPage.getByRole("heading", { level: 2, name: "Channel directory" })).toBeVisible();
      expect(await horizontalOverflow(bobPage)).toBeLessThanOrEqual(0);
      await bobPage.getByLabel("Channel name").fill("leadership");
      await bobPage.getByRole("radio", { name: /Private/ }).check();
      await expect(bobPage.getByRole("radio", { name: /Private/ })).toBeChecked();
      await bobPage.getByRole("button", { name: "Create Channel" }).click();
      await expect(bobPage).toHaveURL(`${app.baseUrl}/channels/leadership`);
      await expect(
        bobPage.getByRole("main").getByRole("heading", { level: 2, name: "#leadership" }),
      ).toBeVisible();
      await expect(bobPage.getByRole("main").getByText("Private", { exact: true })).toBeVisible();
      await expect(bobPage.getByRole("main").getByText("No messages yet")).toBeVisible();
      expect(await horizontalOverflow(bobPage)).toBeLessThanOrEqual(0);

      // Add Carol through the reusable MemberPicker.
      await openChannelMembers(bobPage);
      await expect(bobPage.getByTestId("channel-members-panel")).toContainText(
        "Any member can remove any other member, including whoever created the Channel.",
      );
      const picker = bobPage.getByRole("combobox", { name: "Add a Member" });
      await expect(picker).toBeVisible();
      await picker.fill("Carol");
      const carolOption = bobPage.getByRole("option", { name: /Carol Private/ });
      await expect(carolOption).toBeVisible();
      await expect(carolOption).toContainText("@carol-private-browser");
      await carolOption.click();
      await expect(bobPage.getByTestId("channel-member-picker-selected")).toContainText(
        "Carol Private",
      );
      expect(await horizontalOverflow(bobPage)).toBeLessThanOrEqual(0);
      await bobPage.getByRole("button", { name: "Add to Channel" }).click();
      await expect(
        bobPage.getByRole("main").getByRole("listitem").filter({ hasText: "Carol Private" }),
      ).toBeVisible();
      await expect(
        bobPage.getByRole("main").getByRole("listitem").filter({ hasText: "Bob Private" }),
      ).toBeVisible();
      await expect(bobPage.getByTestId("channel-member-picker-selected")).toHaveCount(0);
      expect(await horizontalOverflow(bobPage)).toBeLessThanOrEqual(0);

      // The private Channel never appears in the public directory. On a phone the pane
      // covers the navigation button, so close it first.
      await bobPage.getByRole("button", { name: "Close members" }).click();
      await ensureMobileNavOpen(bobPage);
      await channelsNav(bobPage).getByRole("link", { name: "Browse channels" }).click();
      await expect(bobPage).toHaveURL(`${app.baseUrl}/channels`);
      await expect(channelRows(bobPage).filter({ hasText: "#leadership" })).toHaveCount(0);
      await expect(channelRows(bobPage).filter({ hasText: "#general" })).toHaveCount(1);
      expect(await horizontalOverflow(bobPage)).toBeLessThanOrEqual(0);
      await ensureMobileNavOpen(bobPage);
      await channelsNav(bobPage).getByRole("link", { name: "#leadership" }).click();
      await expect(bobPage).toHaveURL(`${app.baseUrl}/channels/leadership`);

      // Carol, a private Channel member, sees it in her sidebar and can open its Members.
      const carolContext = await browser.newContext();
      const carolPage = await carolContext.newPage();
      const carolMonitor = monitorPage(carolPage, app, [401]);
      try {
        await signInThroughUi(carolPage, app, carol.email, carol.password);
        await expect(
          channelsNav(carolPage).getByRole("link", { name: "#leadership" }),
        ).toBeVisible();
        await channelsNav(carolPage).getByRole("link", { name: "#leadership" }).click();
        await expect(carolPage).toHaveURL(`${app.baseUrl}/channels/leadership`);
        await expect(
          carolPage.getByRole("main").getByRole("heading", { level: 2, name: "#leadership" }),
        ).toBeVisible();
        await openChannelMembers(carolPage);
        await expect(
          carolPage.getByRole("main").getByRole("listitem").filter({ hasText: "Bob Private" }),
        ).toBeVisible();
        await expect(
          carolPage.getByRole("main").getByRole("listitem").filter({ hasText: "Carol Private" }),
        ).toBeVisible();
        await expect(carolPage.getByRole("combobox", { name: "Add a Member" })).toBeVisible();
        await expect(
          carolPage.getByRole("button", { name: "Remove Bob Private from #leadership" }),
        ).toBeVisible();

        // The Admin is not a member: no sidebar entry, no directory entry, and direct navigation is denied.
        const adminContext = await browser.newContext();
        const adminPage = await adminContext.newPage();
        const adminMonitor = monitorPage(adminPage, app, [401]);
        try {
          await signInThroughUi(adminPage, app, adminEmail, adminPassword);
          await expect(
            channelsNav(adminPage).getByRole("link", { name: "#leadership" }),
          ).toHaveCount(0);
          await channelsNav(adminPage).getByRole("link", { name: "Browse channels" }).click();
          await expect(adminPage).toHaveURL(`${app.baseUrl}/channels`);
          // Wait for the directory request to finish before navigating away, so
          // the deliberately aborted in-flight fetch is not reported as failed.
          await expect(channelRows(adminPage).filter({ hasText: "#general" })).toHaveCount(1);
          await expect(channelRows(adminPage).filter({ hasText: "#leadership" })).toHaveCount(0);
          await adminPage.goto(`${app.baseUrl}/channels/leadership`);
          await expect(adminPage).toHaveURL(`${app.baseUrl}/channels/leadership`);
          await expect(
            adminPage.getByRole("main").getByRole("heading", { level: 2, name: "Channel unavailable" }),
          ).toBeVisible();
          await expect(adminPage.getByRole("main").getByRole("heading", { name: "Members" })).toHaveCount(0);
          await expect(adminPage.getByRole("main")).not.toContainText("Bob Private");
          await expect(adminPage.getByRole("main")).not.toContainText("Carol Private");
          await expect(adminPage.getByRole("main")).not.toContainText("leadership");
          await expect(
            adminPage.getByRole("main").getByRole("link", { name: "Browse public Channels" }),
          ).toBeVisible();

          // Bob removes Carol; Carol's reload loses the sidebar entry and Channel access immediately.
          await openChannelMembers(bobPage);
          await expect(
            bobPage.getByRole("main").getByRole("listitem").filter({ hasText: "Carol Private" }),
          ).toBeVisible();
          await bobPage
            .getByRole("button", { name: "Remove Carol Private from #leadership" })
            .click();
          await expect(
            bobPage.getByRole("main").getByRole("listitem").filter({ hasText: "Carol Private" }),
          ).toHaveCount(0);
          await expect(
            bobPage.getByRole("main").getByRole("listitem").filter({ hasText: "Bob Private" }),
          ).toBeVisible();

          await carolPage.reload();
          await expect(carolPage).toHaveURL(`${app.baseUrl}/channels/leadership`);
          await expect(
            carolPage.getByRole("main").getByRole("heading", { level: 2, name: "Channel unavailable" }),
          ).toBeVisible();
          await expect(
            channelsNav(carolPage).getByRole("link", { name: "#leadership" }),
          ).toHaveCount(0);
          await expect(carolPage.getByRole("main")).not.toContainText("Bob Private");

          // Bob removes himself through the member list: access ends, the sidebar updates, and the URL is denied.
          await bobPage
            .getByRole("button", { name: "Remove Bob Private from #leadership" })
            .click();
          await expect(bobPage).toHaveURL(`${app.baseUrl}/channels`);
          await expect(
            bobPage.getByRole("heading", { level: 2, name: "Channel directory" }),
          ).toBeVisible();
          await expect(
            channelsNav(bobPage).getByRole("link", { name: "#leadership" }),
          ).toHaveCount(0);
          await expect(channelRows(bobPage).filter({ hasText: "#general" })).toHaveCount(1);
          await expect(channelRows(bobPage).filter({ hasText: "#leadership" })).toHaveCount(0);
          await bobPage.goto(`${app.baseUrl}/channels/leadership`);
          await expect(
            bobPage.getByRole("main").getByRole("heading", { level: 2, name: "Channel unavailable" }),
          ).toBeVisible();
          await expect(bobPage.getByRole("main")).not.toContainText("Bob Private");
          expect(await horizontalOverflow(bobPage)).toBeLessThanOrEqual(0);

          expect(adminMonitor.externalRequests).toEqual([]);
          expect(adminMonitor.failedRequests).toEqual([]);
          expect(adminMonitor.consoleErrors).toEqual([]);
        } finally {
          await adminContext.close();
        }

        expect(carolMonitor.externalRequests).toEqual([]);
        expect(carolMonitor.failedRequests).toEqual([]);
        expect(carolMonitor.consoleErrors).toEqual([]);
      } finally {
        await carolContext.close();
      }

      expect(bobMonitor.externalRequests).toEqual([]);
      expect(bobMonitor.failedRequests).toEqual([]);
      expect(bobMonitor.consoleErrors).toEqual([]);
    } finally {
      await bobContext.close();
    }
  });
});
