import { expect, test, type Page } from "@playwright/test";

import type { AuthSessionResponse } from "../../src/shared/api";
import {
  completeFirstRunSetup,
  createChannel,
  joinViaInvite,
  uniquePassword,
} from "../harness";
import {
  openPhoneHome,
  horizontalOverflow,
  monitorPage,
  openChannelMembers,
  signInThroughUi,
  withApp,
} from "./support";

// Playwright can miss a page's requests while the service worker takes the page over, and then
// `page.route` doesn't block what a test wants to fail.
test.use({ serviceWorkers: "block" });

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
      await openPhoneHome(bobPage);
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
      await openPhoneHome(bobPage);
      await channelsNav(bobPage).getByRole("link", { name: "Browse channels" }).click();
      await expect(bobPage).toHaveURL(`${app.baseUrl}/channels`);
      await expect(channelRows(bobPage).filter({ hasText: "#leadership" })).toHaveCount(0);
      await expect(channelRows(bobPage).filter({ hasText: "#general" })).toHaveCount(1);
      expect(await horizontalOverflow(bobPage)).toBeLessThanOrEqual(0);
      await openPhoneHome(bobPage);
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

test("a Member added or removed in the Members panel changes the mention suggestions, Assignees, and delete options without a reload", async ({
  page,
}) => {
  await withApp(async (app) => {
    const email = "one-list-admin@example.test";
    const password = uniquePassword("one-list-admin");
    const setup = await completeFirstRunSetup(app, {
      workspaceName: "One List Workspace",
      email,
      handle: "one-list-admin",
      displayName: "List Admin",
      password,
    });
    const bob = await joinViaInvite(app, setup.client, {
      email: "bob-one-list@example.test",
      handle: "bob-list",
      displayName: "Bob List",
    });
    // Private, so the Admin role alone does not offer deletion (ADR-0003).
    const { channel } = await createChannel(setup.client, {
      slug: "one-list",
      visibility: "private",
    });

    await signInThroughUi(page, app, email, password);
    // The first load of the list fails; the rest of the Channel keeps working.
    const membersUrl = `**/api/channels/${channel.id}/members`;
    await page.route(membersUrl, (route) => route.abort());
    await channelsNav(page).getByRole("link", { name: "#one-list" }).click();
    const composer = page.getByLabel("Message text");
    await composer.fill("Still writing");
    await composer.press("Enter");
    await expect(page.getByRole("list", { name: "Messages" })).toContainText("Still writing");
    const panel = await openChannelMembers(page);
    await expect(panel.getByRole("alert")).toBeVisible();
    await page.unroute(membersUrl);
    await panel.getByRole("button", { name: "Try again" }).click();
    await expect(panel.getByRole("listitem")).toHaveCount(1);

    const suggestions = page.getByRole("listbox", { name: "Mention suggestions" });
    const toggle = page.getByTestId("channel-members-toggle");
    const addBob = async (): Promise<void> => {
      await openChannelMembers(page);
      await panel.getByRole("combobox", { name: "Add a Member" }).fill("Bob");
      await panel.getByRole("option", { name: /Bob List/ }).click();
      await panel.getByRole("button", { name: "Add to Channel" }).click();
      await expect(panel.getByRole("listitem").filter({ hasText: "Bob List" })).toBeVisible();
    };

    await composer.fill("@bob");
    await expect(suggestions).toHaveCount(0);
    await addBob();
    await expect(toggle).toHaveAccessibleName("Members (2)");
    await composer.fill("");
    await composer.pressSequentially("@bob");
    await expect(suggestions.getByRole("option")).toContainText("@bob-list");
    await composer.fill("");

    // Bob makes one of each kind of Channel content.
    for (const kind of ["projects", "whiteboards", "notes"]) {
      const made = await bob.client.post(`/api/channels/${channel.id}/${kind}`, {
        json: { name: `Bob's ${kind}` },
      });
      expect(made.status).toBe(201);
    }
    const tabs = page.getByRole("navigation", { name: "#one-list sections" });
    const expectDeleteOffered = async (offered: boolean): Promise<void> => {
      for (const [tab, noun] of [
        ["Projects", "project"],
        ["Whiteboards", "whiteboard"],
        ["Notes", "note"],
      ] as const) {
        await tabs.getByRole("link", { name: tab, exact: true }).click();
        await page.getByRole("link", { name: `Bob's ${noun}s` }).click();
        await expect(page.getByTestId(`${noun}-view`)).toBeVisible();
        await expect(page.getByRole("heading", { name: `Bob's ${noun}s` })).toBeVisible();
        await expect(page.getByRole("button", { name: `Delete ${noun}` })).toHaveCount(
          offered ? 1 : 0,
        );
      }
      await tabs.getByRole("link", { name: "Messages", exact: true }).click();
    };
    await expectDeleteOffered(false);

    await openChannelMembers(page);
    await panel.getByRole("button", { name: "Remove Bob List from #one-list" }).click();
    await expect(toggle).toHaveAccessibleName("Members (1)");
    await composer.pressSequentially("@bob");
    await expect(suggestions).toHaveCount(0);
    await composer.fill("");
    await expectDeleteOffered(true);

    await addBob();
    await expectDeleteOffered(false);

    // Bob can be given a Task.
    await tabs.getByRole("link", { name: "Projects", exact: true }).click();
    await page.getByRole("link", { name: "Bob's projects" }).click();
    await page.getByLabel("Add a task to To do").fill("For Bob");
    await page.keyboard.press("Enter");
    await page.getByRole("button", { name: "Assignee of For Bob" }).click();
    await expect(page.getByRole("option", { name: /Bob List/ })).toBeVisible();
  });
});

test("another Member's open tab follows people being added, removed, joining, and leaving without a reload", async ({
  page,
}) => {
  await withApp(async (app) => {
    const setup = await completeFirstRunSetup(app, {
      workspaceName: "Live List Workspace",
      email: "live-list-admin@example.test",
      handle: "live-list-admin",
      displayName: "Live Admin",
      password: uniquePassword("live-list-admin"),
    });
    const bob = await joinViaInvite(app, setup.client, {
      email: "bob-live-list@example.test",
      handle: "bob-live",
      displayName: "Bob Live",
    });
    const carol = await joinViaInvite(app, setup.client, {
      email: "carol-live-list@example.test",
      handle: "carol-live",
      displayName: "Carol Live",
    });
    const carolId = carol.response.json<AuthSessionResponse>().user.id;
    const { channel } = await createChannel(setup.client, {
      slug: "live-list",
      visibility: "public",
    });
    expect((await bob.client.post(`/api/channels/${channel.id}/join`)).status).toBe(200);

    const monitor = monitorPage(page, app, [401]);
    await signInThroughUi(page, app, bob.email, bob.password);
    await channelsNav(page).getByRole("link", { name: "#live-list" }).click();
    const toggle = page.getByTestId("channel-members-toggle");
    await expect(toggle).toHaveAccessibleName("Members (2)");
    const panel = await openChannelMembers(page);
    const carolRow = panel.getByRole("listitem").filter({ hasText: "Carol Live" });
    await expect(panel.getByRole("listitem")).toHaveCount(2);

    // Someone else adds and removes Carol, then she joins and leaves by herself.
    const members = `/api/channels/${channel.id}/members`;
    expect((await setup.client.post(members, { json: { userId: carolId } })).status).toBe(200);
    await expect(carolRow).toBeVisible();
    await expect(toggle).toHaveAccessibleName("Members (3)");
    const composer = page.getByLabel("Message text");
    await composer.pressSequentially("@carol");
    const suggestions = page.getByRole("listbox", { name: "Mention suggestions" });
    await expect(suggestions.getByRole("option")).toContainText("@carol-live");

    // The suggestions that are open follow the change too.
    expect((await setup.client.delete(`${members}/${carolId}`)).status).toBe(200);
    await expect(suggestions).toHaveCount(0);
    await expect(carolRow).toHaveCount(0);
    await expect(toggle).toHaveAccessibleName("Members (2)");
    await composer.fill("");

    expect((await carol.client.post(`/api/channels/${channel.id}/join`)).status).toBe(200);
    await expect(carolRow).toBeVisible();
    expect((await carol.client.post(`/api/channels/${channel.id}/leave`)).status).toBe(200);
    await expect(carolRow).toHaveCount(0);

    await expect(page.getByRole("main").getByText("No messages yet")).toBeVisible();
    expect(monitor.failedRequests).toEqual([]);
    expect(monitor.consoleErrors).toEqual([]);
  });
});
