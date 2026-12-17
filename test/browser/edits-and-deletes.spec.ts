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

function itemById(page: Page, slug: string, messageId: string) {
  return timeline(page, slug).locator(`li[data-message-id="${messageId}"]`);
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

function threadReplyById(page: Page, messageId: string) {
  return threadReplies(page).locator(`li[data-message-id="${messageId}"]`);
}

async function openChannel(page: Page, slug: string): Promise<void> {
  await channelsNav(page).getByRole("link", { name: `#${slug}`, exact: true }).click();
  await expect(
    page.getByRole("main").getByRole("heading", { level: 2, name: `#${slug}` }),
  ).toBeVisible();
}

async function openThreadFromRoot(page: Page, slug: string, rootMessageId: string): Promise<void> {
  const root = itemById(page, slug, rootMessageId);
  const countButton = root.getByTestId("thread-reply-count");
  if ((await countButton.count()) > 0) {
    await countButton.click();
  } else {
    await root.hover();
    await root.getByRole("button", { name: "Reply", exact: true }).click();
  }
  await expect(threadRegion(page)).toBeVisible();
}

interface SeededMember {
  client: HttpClient;
  email: string;
  password: string;
  userId: string;
}

async function seedMember(
  app: RunningApp,
  adminClient: HttpClient,
  label: string,
): Promise<SeededMember> {
  const joined = await joinViaInvite(app, adminClient, {
    email: `${label}@example.test`,
    handle: label,
    displayName: `Member ${label}`,
  });
  return {
    client: joined.client,
    email: joined.email,
    password: joined.password,
    userId: joined.response.json<{ user: { id: string } }>().user.id,
  };
}

async function setupAdmin(
  app: RunningApp,
  adminEmail: string,
  adminPassword: string,
): Promise<{ client: HttpClient; userId: string }> {
  const setup = await completeFirstRunSetup(app, {
    workspaceName: "Edits Browser Workspace",
    email: adminEmail,
    handle: "admin-edits-browser",
    displayName: "Admin Edits Browser",
    password: adminPassword,
  });
  expect(setup.response.status).toBe(201);
  const session = setup.response.json<{ user: { id: string } }>();
  return { client: setup.client, userId: session.user.id };
}

test("edits a Channel Message inline with validation and an edited marker, then deletes it into an inert Tombstone", async ({
  page,
}) => {
  await withApp(async (app) => {
    const adminEmail = "edits-browser-admin@example.test";
    const adminPassword = uniquePassword("edits-browser-admin");
    const admin = await setupAdmin(app, adminEmail, adminPassword);
    const bob = await seedMember(app, admin.client, "bob-edits-browser");
    const room = await createChannel(admin.client, {
      slug: "browser-edits-room",
      visibility: "public",
    });
    expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);
    const adminOwn = await sendMessage(admin.client, room.channel.id, {
      body: "Original admin body",
    });
    const bobMessage = await sendMessage(bob.client, room.channel.id, {
      body: "Bob message for moderation",
    });

    const monitor = monitorPage(page, app, [401]);
    const patchPayloads: unknown[] = [];
    await page.route(/\/api\/messages\/[^/]+$/, async (route) => {
      if (route.request().method() === "PATCH") {
        patchPayloads.push(route.request().postDataJSON());
      }
      await route.continue();
    });

    await signInThroughUi(page, app, adminEmail, adminPassword);
    await waitForRealtimeConnected(page);
    await openChannel(page, "browser-edits-room");

    const ownItem = itemById(page, "browser-edits-room", adminOwn.message.id);
    const bobItem = itemById(page, "browser-edits-room", bobMessage.message.id);
    await expect(ownItem).toContainText("Original admin body");
    // Admins can delete any public-Channel Message but can never edit others' Messages.
    await expect(ownItem.getByRole("button", { name: "Edit", exact: true })).toBeVisible();
    await expect(ownItem.getByRole("button", { name: "Delete", exact: true })).toBeVisible();
    await expect(bobItem.getByRole("button", { name: "Delete", exact: true })).toBeVisible();
    await expect(bobItem.getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);

    // Inline edit: empty and over-10,000-code-point bodies are rejected client-side.
    await ownItem.hover();
    await ownItem.getByRole("button", { name: "Edit", exact: true }).click();
    const editInput = ownItem.getByLabel("Edit message text");
    await expect(editInput).toHaveValue("Original admin body");
    await editInput.fill("");
    await ownItem.getByRole("button", { name: "Save", exact: true }).click();
    await expect(ownItem.getByRole("alert")).toContainText("Enter a message.");
    await editInput.fill("x".repeat(10_001));
    await ownItem.getByRole("button", { name: "Save", exact: true }).click();
    await expect(ownItem.getByRole("alert")).toContainText(
      "Message must be 10,000 characters or fewer.",
    );
    expect(patchPayloads).toHaveLength(0);

    // Cancel discards the draft and restores the original body.
    await ownItem.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(ownItem).toContainText("Original admin body");
    await expect(ownItem.getByLabel("Edit message text")).toHaveCount(0);

    // Saving a valid edit updates the body in place and adds the edited marker with timestamp/title.
    await ownItem.hover();
    await ownItem.getByRole("button", { name: "Edit", exact: true }).click();
    await ownItem.getByLabel("Edit message text").fill("Edited body from browser");
    await ownItem.getByRole("button", { name: "Save", exact: true }).click();
    await expect(ownItem).toContainText("Edited body from browser");
    await expect(ownItem).not.toContainText("Original admin body");
    await expect(ownItem.getByLabel("Edit message text")).toHaveCount(0);
    const marker = ownItem.getByTestId("message-edited");
    await expect(marker).toBeVisible();
    await expect(marker).toContainText(/edited/i);
    await expect(marker).toHaveAttribute("title", /^Edited /);
    await expect(marker.locator("time")).toHaveAttribute("datetime", /.+/);
    await expect.poll(() => patchPayloads.length).toBe(1);
    expect(patchPayloads[0]).toEqual({ body: "Edited body from browser" });
    await expect(ownItem).toHaveCount(1);

    // The edit survives a reload; no revision-history UI exists and the old body is gone.
    await page.reload();
    const reloadedOwn = itemById(page, "browser-edits-room", adminOwn.message.id);
    await expect(reloadedOwn).toContainText("Edited body from browser");
    await expect(reloadedOwn.getByTestId("message-edited")).toBeVisible();
    await expect(timeline(page, "browser-edits-room")).not.toContainText("Original admin body");
    await expect(page.getByText(/history/i)).toHaveCount(0);

    // Delete asks for confirmation inline; Cancel leaves the Message intact.
    await reloadedOwn.hover();
    await reloadedOwn.getByRole("button", { name: "Delete", exact: true }).click();
    await expect(reloadedOwn.getByText("Delete this message?")).toBeVisible();
    await reloadedOwn.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(reloadedOwn).toContainText("Edited body from browser");
    await expect(reloadedOwn.getByText("Delete this message?")).toHaveCount(0);

    // Confirming delete turns the Message into a content-free Tombstone in place with no actions.
    await reloadedOwn.hover();
    await reloadedOwn.getByRole("button", { name: "Delete", exact: true }).click();
    await reloadedOwn.getByRole("button", { name: "Confirm delete", exact: true }).click();
    await expect(reloadedOwn).toHaveAttribute("data-tombstone", "true");
    await expect(reloadedOwn.getByTestId("message-tombstone")).toHaveText(
      "This message was deleted.",
    );
    await expect(reloadedOwn).not.toContainText("Edited body from browser");
    await expect(reloadedOwn.getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);
    await expect(reloadedOwn.getByRole("button", { name: "Delete", exact: true })).toHaveCount(0);
    await expect(reloadedOwn.getByRole("button", { name: "Reply", exact: true })).toHaveCount(0);
    await expect(reloadedOwn.getByTestId("message-edited")).toHaveCount(0);
    // Position is preserved: the Tombstone remains the oldest root above Bob's Message.
    await expect
      .poll(() =>
        messageItems(page, "browser-edits-room").evaluateAll((items) =>
          items.map((item) => item.getAttribute("data-message-id")),
        ),
      )
      .toEqual([adminOwn.message.id, bobMessage.message.id]);

    // Reload confirms the Tombstone persists and stays inert; Bob's Message is untouched.
    await page.reload();
    const persistedTombstone = itemById(page, "browser-edits-room", adminOwn.message.id);
    await expect(persistedTombstone).toHaveAttribute("data-tombstone", "true");
    await expect(persistedTombstone.getByTestId("message-tombstone")).toBeVisible();
    await expect(persistedTombstone.getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);
    await expect(persistedTombstone.getByRole("button", { name: "Delete", exact: true })).toHaveCount(
      0,
    );
    await expect(itemById(page, "browser-edits-room", bobMessage.message.id)).toContainText(
      "Bob message for moderation",
    );

    expect(monitor.externalRequests, "SPA must make no third-party requests").toEqual([]);
    expect(monitor.failedRequests).toEqual([]);
    expect(monitor.consoleErrors).toEqual([]);
  });
});

test("delivers live edits and Tombstones across contexts and re-fetches them after a reconnect", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const dataDir = await mkdtemp(path.join(tmpdir(), "team-chat-edits-reconnect-"));
  let app: RunningApp | undefined;
  let bobContext: BrowserContext | undefined;
  try {
    app = await startApp({ dataDir });
    const port = app.port;
    const adminEmail = "edits-live-admin@example.test";
    const adminPassword = uniquePassword("edits-live-admin");
    const admin = await setupAdmin(app, adminEmail, adminPassword);
    const bob = await seedMember(app, admin.client, "bob-edits-live");
    const room = await createChannel(admin.client, {
      slug: "browser-edits-live",
      visibility: "public",
    });
    expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);

    const root = await sendMessage(admin.client, room.channel.id, {
      body: "Live root before edit",
    });
    const reply = await sendReply(bob.client, room.channel.id, root.message.id, {
      body: "Bob reply before offline",
    });
    const bobLive = await sendMessage(bob.client, room.channel.id, {
      body: "Bob message to delete live",
    });

    const adminContext = await browser.newContext();
    const adminPage = await adminContext.newPage();
    bobContext = await browser.newContext();
    const bobPage = await bobContext.newPage();
    await signInThroughUi(adminPage, app, adminEmail, adminPassword);
    await signInThroughUi(bobPage, app, bob.email, bob.password);
    await waitForRealtimeConnected(adminPage);
    await waitForRealtimeConnected(bobPage);
    await openChannel(adminPage, "browser-edits-live");
    await openChannel(bobPage, "browser-edits-live");

    // Live root edit propagates to the other browser context with its edited marker.
    const adminRoot = itemById(adminPage, "browser-edits-live", root.message.id);
    await expect(adminRoot).toContainText("Live root before edit");
    await adminRoot.hover();
    await adminRoot.getByRole("button", { name: "Edit", exact: true }).click();
    await adminRoot.getByLabel("Edit message text").fill("Root edited live from browser");
    await adminRoot.getByRole("button", { name: "Save", exact: true }).click();
    await expect(adminRoot).toContainText("Root edited live from browser");
    await expect(adminRoot.getByTestId("message-edited")).toBeVisible();

    const bobRoot = itemById(bobPage, "browser-edits-live", root.message.id);
    await expect(bobRoot).toContainText("Root edited live from browser");
    await expect(bobRoot.getByTestId("message-edited")).toBeVisible();
    await expect(bobRoot).not.toContainText("Live root before edit");

    // Bob's own Message shows its controls; deleting it updates the Admin's page live as a Tombstone.
    const adminBobLive = itemById(adminPage, "browser-edits-live", bobLive.message.id);
    const bobOwnLive = itemById(bobPage, "browser-edits-live", bobLive.message.id);
    await expect(bobOwnLive.getByRole("button", { name: "Delete", exact: true })).toBeVisible();
    await expect(bobOwnLive.getByRole("button", { name: "Edit", exact: true })).toBeVisible();
    await expect(adminBobLive.getByRole("button", { name: "Delete", exact: true })).toBeVisible();
    await expect(adminBobLive.getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);
    await bobOwnLive.hover();
    await bobOwnLive.getByRole("button", { name: "Delete", exact: true }).click();
    await bobOwnLive.getByRole("button", { name: "Confirm delete", exact: true }).click();
    await expect(bobOwnLive).toHaveAttribute("data-tombstone", "true");
    await expect(adminBobLive).toHaveAttribute("data-tombstone", "true");
    await expect(adminBobLive.getByTestId("message-tombstone")).toBeVisible();
    await expect(adminBobLive.getByRole("button", { name: "Delete", exact: true })).toHaveCount(0);

    // Bob opens the Thread so reconnect has to re-fetch both the main timeline and the open Thread.
    await openThreadFromRoot(bobPage, "browser-edits-live", root.message.id);
    await expect(threadReplyItems(bobPage)).toHaveCount(1);
    await expect(threadReplyItems(bobPage).filter({ hasText: "Bob reply before offline" })).toHaveCount(1);

    // Force a realistic drop: stop workerd and keep Bob offline while the Admin edits the root
    // and deletes Bob's Reply.
    await app.stop();
    await bobContext.setOffline(true);
    await expect(bobPage.locator(".shell")).toHaveAttribute("data-realtime-status", "reconnecting", {
      timeout: 15_000,
    });
    await expect(bobPage.getByTestId("realtime-status")).toContainText("Reconnecting…");

    app = await startApp({ dataDir, port });
    const adminClient = app.client({ jar: admin.client.jar });
    await editMessage(adminClient, root.message.id, { body: "Root edited while Bob offline" });
    await deleteMessage(adminClient, reply.message.id);

    await bobContext.setOffline(false);
    await expect(bobPage.locator(".shell")).toHaveAttribute("data-realtime-status", "open", {
      timeout: 20_000,
    });

    // Reconnect re-fetches the main timeline: edited root, Tombstone for Bob's deleted Message,
    // and the root's updated live reply count.
    await expect(bobRoot).toContainText("Root edited while Bob offline");
    await expect(bobRoot.getByTestId("message-edited")).toBeVisible();
    await expect(bobRoot).not.toContainText("Root edited live from browser");
    await expect(bobRoot.getByTestId("thread-reply-count")).toHaveCount(0);
    await expect(bobRoot.getByRole("button", { name: "Reply", exact: true })).toBeVisible();
    await expect(itemById(bobPage, "browser-edits-live", bobLive.message.id)).toHaveAttribute(
      "data-tombstone",
      "true",
    );
    await expect(messageItems(bobPage, "browser-edits-live")).toHaveCount(2);

    // The open Thread panel re-fetches: the Reply is now a Tombstone placeholder, the count is zero,
    // and the live root keeps its Reply composer.
    const panel = threadRegion(bobPage);
    await expect(panel.getByTestId("thread-reply-count")).toHaveText("0 replies");
    await expect(threadReplyItems(bobPage)).toHaveCount(1);
    const tombstonedReply = threadReplyItems(bobPage).first();
    await expect(tombstonedReply).toHaveAttribute("data-tombstone", "true");
    await expect(tombstonedReply.getByTestId("message-tombstone")).toBeVisible();
    await expect(tombstonedReply).not.toContainText("Bob reply before offline");
    await expect(threadRootList(bobPage)).toContainText("Root edited while Bob offline");
    await expect(panel.getByLabel("Reply text")).toBeEnabled();

    // Live after reconnect: deleting the root turns it into a Tombstone in both the main timeline
    // and the open Thread, closes the Reply composer, and keeps the Tombstoned Reply readable.
    await deleteMessage(adminClient, root.message.id);
    await expect(bobRoot).toHaveAttribute("data-tombstone", "true");
    await expect(bobRoot.getByTestId("message-tombstone")).toBeVisible();
    await expect(bobRoot.getByRole("button", { name: "Reply", exact: true })).toHaveCount(0);
    await expect(bobRoot.getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);
    await expect(bobRoot.getByRole("button", { name: "Delete", exact: true })).toHaveCount(0);
    // With zero live Replies the root Tombstone still offers a way into the Thread.
    await expect(bobRoot.getByTestId("thread-open-button")).toHaveText("View thread");
    await expect(bobRoot.getByTestId("thread-open-button")).toBeVisible();

    const tombstonedRootInPanel = threadRootList(bobPage).getByRole("listitem");
    await expect(tombstonedRootInPanel).toHaveAttribute("data-tombstone", "true");
    await expect(tombstonedRootInPanel.getByTestId("message-tombstone")).toBeVisible();
    await expect(tombstonedRootInPanel.getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);
    await expect(tombstonedRootInPanel.getByRole("button", { name: "Delete", exact: true })).toHaveCount(0);
    await expect(panel.getByTestId("thread-tombstone-note")).toBeVisible();
    await expect(panel.getByLabel("Reply text")).toHaveCount(0);
    await expect(panel.getByTestId("thread-reply-count")).toHaveText("0 replies");
    await expect(threadReplyItems(bobPage)).toHaveCount(1);
    await expect(threadReplyItems(bobPage).first()).toHaveAttribute("data-tombstone", "true");

    await adminContext.close();
  } finally {
    await bobContext?.close();
    await app?.stop();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("restricts monitoring controls to public-Channel Admins and keeps private Channels and DMs author-only", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  await withApp(async (app) => {
    const adminEmail = "edits-moderation-admin@example.test";
    const adminPassword = uniquePassword("edits-moderation-admin");
    const admin = await setupAdmin(app, adminEmail, adminPassword);
    const bob = await seedMember(app, admin.client, "bob-edits-moderation");

    const publicRoom = await createChannel(admin.client, {
      slug: "browser-moderation-public",
      visibility: "public",
    });
    expect((await bob.client.post(`/api/channels/${publicRoom.channel.id}/join`)).status).toBe(200);
    const bobPublic = await sendMessage(bob.client, publicRoom.channel.id, {
      body: "Bob public browser message",
    });
    const adminPublic = await sendMessage(admin.client, publicRoom.channel.id, {
      body: "Admin public browser message",
    });

    const privateRoom = await createChannel(admin.client, {
      slug: "browser-moderation-private",
      visibility: "private",
    });
    expect(
      (
        await admin.client.post(`/api/channels/${privateRoom.channel.id}/members`, {
          json: { userId: bob.userId },
        })
      ).status,
    ).toBe(200);
    const adminPrivate = await sendMessage(admin.client, privateRoom.channel.id, {
      body: "Admin private browser message",
    });
    const bobPrivate = await sendMessage(bob.client, privateRoom.channel.id, {
      body: "Bob private browser message",
    });

    const adminDm = await sendDirectMessage(admin.client, bob.userId, {
      body: "Admin DM browser message",
    });
    const bobDm = await sendDirectMessage(bob.client, admin.userId, {
      body: "Bob DM browser message",
    });
    expect(bobDm.conversation.id).toBe(adminDm.conversation.id);

    const adminContext = await browser.newContext();
    const adminPage = await adminContext.newPage();
    const bobContext = await browser.newContext();
    const bobPage = await bobContext.newPage();
    const adminMonitor = monitorPage(adminPage, app, [401]);
    const bobMonitor = monitorPage(bobPage, app, [401]);
    await signInThroughUi(adminPage, app, adminEmail, adminPassword);
    await signInThroughUi(bobPage, app, bob.email, bob.password);
    await waitForRealtimeConnected(adminPage);
    await waitForRealtimeConnected(bobPage);

    // Public Channel: Admin sees Delete (no Edit) on Bob's Message; Bob sees controls only on his own.
    await openChannel(adminPage, "browser-moderation-public");
    await openChannel(bobPage, "browser-moderation-public");
    const adminViewBobPublic = itemById(adminPage, "browser-moderation-public", bobPublic.message.id);
    const adminViewOwnPublic = itemById(adminPage, "browser-moderation-public", adminPublic.message.id);
    await expect(adminViewBobPublic.getByRole("button", { name: "Delete", exact: true })).toBeVisible();
    await expect(adminViewBobPublic.getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);
    await expect(adminViewOwnPublic.getByRole("button", { name: "Edit", exact: true })).toBeVisible();
    await expect(adminViewOwnPublic.getByRole("button", { name: "Delete", exact: true })).toBeVisible();

    const bobViewOwnPublic = itemById(bobPage, "browser-moderation-public", bobPublic.message.id);
    const bobViewAdminPublic = itemById(bobPage, "browser-moderation-public", adminPublic.message.id);
    await expect(bobViewOwnPublic.getByRole("button", { name: "Edit", exact: true })).toBeVisible();
    await expect(bobViewOwnPublic.getByRole("button", { name: "Delete", exact: true })).toBeVisible();
    await expect(bobViewAdminPublic.getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);
    await expect(bobViewAdminPublic.getByRole("button", { name: "Delete", exact: true })).toHaveCount(0);

    // Admin deletes Bob's public Message; Bob's page updates live to an inert Tombstone.
    await adminViewBobPublic.hover();
    await adminViewBobPublic.getByRole("button", { name: "Delete", exact: true }).click();
    await adminViewBobPublic.getByRole("button", { name: "Confirm delete", exact: true }).click();
    await expect(adminViewBobPublic).toHaveAttribute("data-tombstone", "true");
    await expect(bobViewOwnPublic).toHaveAttribute("data-tombstone", "true");
    await expect(bobViewOwnPublic.getByTestId("message-tombstone")).toBeVisible();
    await expect(bobViewOwnPublic.getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);
    await expect(bobViewOwnPublic.getByRole("button", { name: "Delete", exact: true })).toHaveCount(0);

    // Private Channel: even as a member, the Admin gets no moderation controls on Bob's Message,
    // and Bob gets no controls on the Admin's Message.
    await openChannel(adminPage, "browser-moderation-private");
    await openChannel(bobPage, "browser-moderation-private");
    const adminViewBobPrivate = itemById(adminPage, "browser-moderation-private", bobPrivate.message.id);
    const adminViewOwnPrivate = itemById(adminPage, "browser-moderation-private", adminPrivate.message.id);
    await expect(adminViewBobPrivate).toContainText("Bob private browser message");
    await expect(adminViewBobPrivate.getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);
    await expect(adminViewBobPrivate.getByRole("button", { name: "Delete", exact: true })).toHaveCount(0);
    await expect(adminViewOwnPrivate.getByRole("button", { name: "Edit", exact: true })).toBeVisible();
    await expect(adminViewOwnPrivate.getByRole("button", { name: "Delete", exact: true })).toBeVisible();

    const bobViewOwnPrivate = itemById(bobPage, "browser-moderation-private", bobPrivate.message.id);
    const bobViewAdminPrivate = itemById(bobPage, "browser-moderation-private", adminPrivate.message.id);
    await expect(bobViewOwnPrivate.getByRole("button", { name: "Edit", exact: true })).toBeVisible();
    await expect(bobViewOwnPrivate.getByRole("button", { name: "Delete", exact: true })).toBeVisible();
    await expect(bobViewAdminPrivate.getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);
    await expect(bobViewAdminPrivate.getByRole("button", { name: "Delete", exact: true })).toHaveCount(0);

    // Author-only edits and deletes still work in a private Channel and propagate live.
    await bobViewOwnPrivate.hover();
    await bobViewOwnPrivate.getByRole("button", { name: "Edit", exact: true }).click();
    await bobViewOwnPrivate.getByLabel("Edit message text").fill("Bob private edited live");
    await bobViewOwnPrivate.getByRole("button", { name: "Save", exact: true }).click();
    await expect(adminViewBobPrivate).toContainText("Bob private edited live");
    await expect(adminViewBobPrivate.getByTestId("message-edited")).toBeVisible();

    await bobViewOwnPrivate.hover();
    await bobViewOwnPrivate.getByRole("button", { name: "Delete", exact: true }).click();
    await bobViewOwnPrivate.getByRole("button", { name: "Confirm delete", exact: true }).click();
    await expect(adminViewBobPrivate).toHaveAttribute("data-tombstone", "true");
    await expect(adminViewOwnPrivate).toContainText("Admin private browser message");
    await expect(adminViewOwnPrivate.getByRole("button", { name: "Delete", exact: true })).toBeVisible();

    // DM: Admin has controls only on the Admin's own Message; Bob likewise; edits propagate live.
    const adminDmLink = directMessagesNav(adminPage).getByRole("link", {
      name: /Member bob-edits-moderation/,
    });
    await adminDmLink.click();
    const adminDmRegion = adminPage.getByRole("region", {
      name: "Messages with Member bob-edits-moderation",
    });
    await expect(adminDmRegion).toBeVisible();
    const bobDmLink = directMessagesNav(bobPage).getByRole("link", {
      name: /Admin Edits Browser/,
    });
    await bobDmLink.click();
    const bobDmRegion = bobPage.getByRole("region", {
      name: "Messages with Admin Edits Browser",
    });
    await expect(bobDmRegion).toBeVisible();

    const adminViewBobDm = adminDmRegion.locator(`li[data-message-id="${bobDm.message.id}"]`);
    const adminViewOwnDm = adminDmRegion.locator(`li[data-message-id="${adminDm.message.id}"]`);
    await expect(adminViewBobDm).toContainText("Bob DM browser message");
    await expect(adminViewBobDm.getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);
    await expect(adminViewBobDm.getByRole("button", { name: "Delete", exact: true })).toHaveCount(0);
    await expect(adminViewOwnDm.getByRole("button", { name: "Edit", exact: true })).toBeVisible();
    await expect(adminViewOwnDm.getByRole("button", { name: "Delete", exact: true })).toBeVisible();

    const bobViewOwnDm = bobDmRegion.locator(`li[data-message-id="${bobDm.message.id}"]`);
    const bobViewAdminDm = bobDmRegion.locator(`li[data-message-id="${adminDm.message.id}"]`);
    await expect(bobViewOwnDm.getByRole("button", { name: "Edit", exact: true })).toBeVisible();
    await expect(bobViewOwnDm.getByRole("button", { name: "Delete", exact: true })).toBeVisible();
    await expect(bobViewAdminDm.getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);
    await expect(bobViewAdminDm.getByRole("button", { name: "Delete", exact: true })).toHaveCount(0);

    await bobViewOwnDm.hover();
    await bobViewOwnDm.getByRole("button", { name: "Edit", exact: true }).click();
    await bobViewOwnDm.getByLabel("Edit message text").fill("Bob DM edited live");
    await bobViewOwnDm.getByRole("button", { name: "Save", exact: true }).click();
    await expect(adminViewBobDm).toContainText("Bob DM edited live");
    await expect(adminViewOwnDm).toContainText("Admin DM browser message");

    expect(adminMonitor.externalRequests).toEqual([]);
    expect(bobMonitor.externalRequests).toEqual([]);
    expect(adminMonitor.consoleErrors).toEqual([]);
    expect(bobMonitor.consoleErrors).toEqual([]);
    await adminContext.close();
    await bobContext.close();
  });
});

test("edits and deletes Replies in the Thread panel and keeps a Tombstoned root's Replies readable with Replies closed", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  await withApp(async (app) => {
    const adminEmail = "edits-thread-admin@example.test";
    const adminPassword = uniquePassword("edits-thread-admin");
    const admin = await setupAdmin(app, adminEmail, adminPassword);
    const bob = await seedMember(app, admin.client, "bob-edits-thread");
    const room = await createChannel(admin.client, {
      slug: "browser-edits-thread",
      visibility: "public",
    });
    expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);

    const root = await sendMessage(admin.client, room.channel.id, {
      body: "Thread root for browser edits",
    });
    const bobReply = await sendReply(bob.client, room.channel.id, root.message.id, {
      body: "Bob reply for thread browser",
    });
    const adminReply = await sendReply(admin.client, room.channel.id, root.message.id, {
      body: "Admin reply for thread browser",
    });
    expect(adminReply.thread.replyCount).toBe(2);

    const adminContext = await browser.newContext();
    const adminPage = await adminContext.newPage();
    const bobContext = await browser.newContext();
    const bobPage = await bobContext.newPage();
    const adminMonitor = monitorPage(adminPage, app, [401]);
    const bobMonitor = monitorPage(bobPage, app, [401]);
    await signInThroughUi(adminPage, app, adminEmail, adminPassword);
    await signInThroughUi(bobPage, app, bob.email, bob.password);
    await waitForRealtimeConnected(adminPage);
    await waitForRealtimeConnected(bobPage);
    await openChannel(adminPage, "browser-edits-thread");
    await openChannel(bobPage, "browser-edits-thread");

    // Both pages open the Thread; two Replies are shown with the root metadata.
    await openThreadFromRoot(adminPage, "browser-edits-thread", root.message.id);
    await openThreadFromRoot(bobPage, "browser-edits-thread", root.message.id);
    for (const page of [adminPage, bobPage]) {
      await expect(threadRegion(page).getByTestId("thread-reply-count")).toHaveText("2 replies");
      await expect(threadReplyItems(page)).toHaveCount(2);
      await expect(threadRootList(page)).toContainText("Thread root for browser edits");
    }

    // Admin edits their own Reply inside the panel; Bob's open panel updates live.
    const adminReplyItem = threadReplyById(adminPage, adminReply.message.id);
    await adminReplyItem.hover();
    await adminReplyItem.getByRole("button", { name: "Edit", exact: true }).click();
    await adminReplyItem.getByLabel("Edit message text").fill("Admin reply edited in thread");
    await adminReplyItem.getByRole("button", { name: "Save", exact: true }).click();
    await expect(adminReplyItem).toContainText("Admin reply edited in thread");
    await expect(adminReplyItem.getByTestId("message-edited")).toBeVisible();
    const bobViewAdminReply = threadReplyById(bobPage, adminReply.message.id);
    await expect(bobViewAdminReply).toContainText("Admin reply edited in thread");
    await expect(bobViewAdminReply.getByTestId("message-edited")).toBeVisible();
    // The Admin cannot edit Bob's Reply, but can delete it as public-Channel moderation.
    const adminViewBobReply = threadReplyById(adminPage, bobReply.message.id);
    await expect(adminViewBobReply.getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);
    await expect(adminViewBobReply.getByRole("button", { name: "Delete", exact: true })).toBeVisible();
    // Bob sees Edit and Delete on their own Reply only.
    const bobOwnReply = threadReplyById(bobPage, bobReply.message.id);
    await expect(bobOwnReply.getByRole("button", { name: "Edit", exact: true })).toBeVisible();
    await expect(bobOwnReply.getByRole("button", { name: "Delete", exact: true })).toBeVisible();
    await expect(bobViewAdminReply.getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);
    await expect(bobViewAdminReply.getByRole("button", { name: "Delete", exact: true })).toHaveCount(0);

    // Bob edits their own Reply; both panels update live.
    await bobOwnReply.hover();
    await bobOwnReply.getByRole("button", { name: "Edit", exact: true }).click();
    await bobOwnReply.getByLabel("Edit message text").fill("Bob reply edited in thread");
    await bobOwnReply.getByRole("button", { name: "Save", exact: true }).click();
    await expect(bobOwnReply).toContainText("Bob reply edited in thread");
    await expect(adminViewBobReply).toContainText("Bob reply edited in thread");
    await expect(adminViewBobReply.getByTestId("message-edited")).toBeVisible();

    // Bob deletes their own Reply: both panels keep it as an inert Tombstone placeholder and the
    // root's live count/last-reply metadata drop to the remaining Reply.
    await bobOwnReply.hover();
    await bobOwnReply.getByRole("button", { name: "Delete", exact: true }).click();
    await bobOwnReply.getByRole("button", { name: "Confirm delete", exact: true }).click();
    for (const page of [adminPage, bobPage]) {
      await expect(threadReplyById(page, bobReply.message.id)).toHaveAttribute("data-tombstone", "true");
      await expect(threadReplyById(page, bobReply.message.id).getByTestId("message-tombstone")).toBeVisible();
      await expect(threadReplyById(page, adminReply.message.id)).toContainText(
        "Admin reply edited in thread",
      );
      await expect(threadReplyItems(page)).toHaveCount(2);
      await expect(threadRegion(page).getByTestId("thread-reply-count")).toHaveText("1 reply");
    }
    const adminMainRoot = itemById(adminPage, "browser-edits-thread", root.message.id);
    await expect(adminMainRoot.getByTestId("thread-reply-count")).toHaveText("1 reply");
    await expect(adminMainRoot.getByTestId("thread-last-reply")).toContainText(
      "Last reply by Admin Edits Browser",
    );

    // The Admin deletes the root from the Thread panel: its Replies stay readable, the composer is
    // replaced by a closed-Replies note, and both main timelines show a root Tombstone.
    const panelRootItem = threadRootList(adminPage).getByRole("listitem");
    await panelRootItem.hover();
    await panelRootItem.getByRole("button", { name: "Delete", exact: true }).click();
    await panelRootItem.getByRole("button", { name: "Confirm delete", exact: true }).click();
    for (const page of [adminPage, bobPage]) {
      const panel = threadRegion(page);
      const rootItemInPanel = threadRootList(page).getByRole("listitem");
      await expect(rootItemInPanel).toHaveAttribute("data-tombstone", "true");
      await expect(rootItemInPanel.getByTestId("message-tombstone")).toBeVisible();
      await expect(rootItemInPanel.getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);
      await expect(rootItemInPanel.getByRole("button", { name: "Delete", exact: true })).toHaveCount(0);
      await expect(panel.getByTestId("thread-tombstone-note")).toBeVisible();
      await expect(panel.getByLabel("Reply text")).toHaveCount(0);
      await expect(panel.getByTestId("thread-reply-count")).toHaveText("1 reply");
      await expect(threadReplyItems(page)).toHaveCount(2);
      await expect(threadReplyById(page, bobReply.message.id)).toHaveAttribute("data-tombstone", "true");
      await expect(threadReplyById(page, adminReply.message.id)).toContainText(
        "Admin reply edited in thread",
      );
    }
    const rootTombstoneInMain = itemById(adminPage, "browser-edits-thread", root.message.id);
    await expect(rootTombstoneInMain).toHaveAttribute("data-tombstone", "true");
    await expect(rootTombstoneInMain.getByTestId("message-tombstone")).toBeVisible();
    await expect(rootTombstoneInMain.getByRole("button", { name: "Reply", exact: true })).toHaveCount(0);
    await expect(rootTombstoneInMain.getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);
    await expect(rootTombstoneInMain.getByRole("button", { name: "Delete", exact: true })).toHaveCount(0);
    await expect(rootTombstoneInMain.getByTestId("thread-reply-count")).toHaveText("1 reply");

    // Deleting the remaining live Reply leaves both Replies as placeholders; the root Tombstone then
    // still offers `View thread` so the placeholders remain readable when all live Replies are gone.
    const adminRemainingReply = threadReplyById(adminPage, adminReply.message.id);
    await adminRemainingReply.hover();
    await adminRemainingReply.getByRole("button", { name: "Delete", exact: true }).click();
    await adminRemainingReply.getByRole("button", { name: "Confirm delete", exact: true }).click();
    for (const page of [adminPage, bobPage]) {
      await expect(threadRegion(page).getByTestId("thread-reply-count")).toHaveText("0 replies");
      await expect(threadReplyItems(page)).toHaveCount(2);
      await expect(threadReplyItems(page).first()).toHaveAttribute("data-tombstone", "true");
      await expect(threadReplyItems(page).last()).toHaveAttribute("data-tombstone", "true");
      await expect(threadRegion(page).getByTestId("thread-tombstone-note")).toBeVisible();
      await expect(threadRegion(page).getByLabel("Reply text")).toHaveCount(0);
    }
    const mainRootAfterAllTombstones = itemById(adminPage, "browser-edits-thread", root.message.id);
    await expect(mainRootAfterAllTombstones.getByTestId("thread-reply-count")).toHaveCount(0);
    const viewThread = mainRootAfterAllTombstones.getByTestId("thread-open-button");
    await expect(viewThread).toHaveText("View thread");
    await expect(viewThread).toBeVisible();

    // Closing and reopening the Thread from the root Tombstone still shows the placeholders, with
    // no Reply composer and no Message actions.
    await threadRegion(adminPage).getByRole("button", { name: "Close thread" }).click();
    await expect(threadRegion(adminPage)).toHaveCount(0);
    await viewThread.click();
    const reopenedPanel = threadRegion(adminPage);
    await expect(reopenedPanel).toBeVisible();
    await expect(threadRootList(adminPage).getByRole("listitem")).toHaveAttribute("data-tombstone", "true");
    await expect(threadReplyItems(adminPage)).toHaveCount(2);
    await expect(reopenedPanel.getByTestId("thread-tombstone-note")).toBeVisible();
    await expect(reopenedPanel.getByLabel("Reply text")).toHaveCount(0);
    await expect(threadRootList(adminPage).getByRole("button", { name: "Reply", exact: true })).toHaveCount(0);

    // Bob's page remains consistent and offers no actions on any Tombstone.
    const bobMainRoot = itemById(bobPage, "browser-edits-thread", root.message.id);
    await expect(bobMainRoot).toHaveAttribute("data-tombstone", "true");
    await expect(bobMainRoot.getByRole("button", { name: "Reply", exact: true })).toHaveCount(0);
    await expect(bobMainRoot.getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);
    await expect(bobMainRoot.getByRole("button", { name: "Delete", exact: true })).toHaveCount(0);
    await expect(threadRegion(bobPage).getByTestId("thread-tombstone-note")).toBeVisible();

    expect(adminMonitor.externalRequests).toEqual([]);
    expect(bobMonitor.externalRequests).toEqual([]);
    expect(adminMonitor.consoleErrors).toEqual([]);
    expect(bobMonitor.consoleErrors).toEqual([]);
    await adminContext.close();
    await bobContext.close();
  });
});
