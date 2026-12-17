import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { expect, test, type BrowserContext, type Locator, type Page } from "@playwright/test";

import {
  addReaction,
  completeFirstRunSetup,
  createChannel,
  joinViaInvite,
  removeReaction,
  sendDirectMessage,
  sendMessage,
  sendReply,
  startApp,
  uniquePassword,
  type HttpClient,
  type RunningApp,
} from "../harness";
import { monitorPage, signInThroughUi, waitForRealtimeConnected, withApp, horizontalOverflow } from "./support";

const EMOJI = {
  grin: "😀",
  heart: "❤️",
  fire: "🔥",
  thumbsUp: "👍",
} as const;

function channelsNav(page: Page) {
  return page.getByRole("navigation", { name: "Channels" });
}

function directMessagesNav(page: Page) {
  return page.getByRole("navigation", { name: "Direct messages" });
}

function timeline(page: Page, slug: string) {
  return page.getByRole("region", { name: `#${slug} Messages` });
}

function itemById(page: Page, slug: string, messageId: string) {
  return timeline(page, slug).locator(`li[data-message-id="${messageId}"]`);
}

function dmRegion(page: Page, counterpartDisplayName: string) {
  return page.getByRole("region", { name: `Messages with ${counterpartDisplayName}` });
}

function threadRegion(page: Page) {
  return page.getByRole("region", { name: "Thread", exact: true });
}

function threadItemById(page: Page, messageId: string) {
  return threadRegion(page).locator(`li[data-message-id="${messageId}"]`);
}

async function openChannel(page: Page, slug: string): Promise<void> {
  await channelsNav(page).getByRole("link", { name: `#${slug}`, exact: true }).click();
  await expect(
    page.getByRole("main").getByRole("heading", { level: 2, name: `#${slug}` }),
  ).toBeVisible();
}

async function openThreadFromRoot(page: Page, rootItem: Locator): Promise<void> {
  const countButton = rootItem.getByTestId("thread-reply-count");
  if ((await countButton.count()) > 0) {
    await countButton.click();
  } else {
    await rootItem.getByRole("button", { name: "Reply", exact: true }).click();
  }
  await expect(threadRegion(page)).toBeVisible();
}

function chip(item: Locator, emoji: string): Locator {
  return item.locator(`[data-testid="reaction-chip"][data-emoji="${emoji}"]`);
}

function addReactionButton(item: Locator): Locator {
  return item.getByTestId("reaction-add-button");
}

function pickerFor(item: Locator): Locator {
  return item.getByRole("dialog", { name: "Choose a reaction emoji" });
}

async function pickEmoji(item: Locator, emoji: string): Promise<void> {
  await addReactionButton(item).click();
  const picker = pickerFor(item);
  await expect(picker).toBeVisible();
  await picker.getByRole("button", { name: `React with ${emoji}`, exact: true }).click();
  await expect(picker).toHaveCount(0);
}

interface SeededMember {
  client: HttpClient;
  email: string;
  password: string;
  userId: string;
}

async function setupAdmin(
  app: RunningApp,
  adminEmail: string,
  adminPassword: string,
): Promise<{ client: HttpClient; userId: string }> {
  const setup = await completeFirstRunSetup(app, {
    workspaceName: "Reactions Browser Workspace",
    email: adminEmail,
    handle: "admin-reactions-browser",
    displayName: "Admin Reactions Browser",
    password: adminPassword,
  });
  expect(setup.response.status).toBe(201);
  const session = setup.response.json<{ user: { id: string } }>();
  return { client: setup.client, userId: session.user.id };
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
    password: uniquePassword(label),
  });
  return {
    client: joined.client,
    email: joined.email,
    password: joined.password,
    userId: joined.response.json<{ user: { id: string } }>().user.id,
  };
}

test("adds, toggles, and removes Reactions with counts, who-reacted, the built-in picker, and live cross-context updates", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  await withApp(async (app) => {
    const adminEmail = "reactions-browser-admin@example.test";
    const adminPassword = uniquePassword("reactions-browser-admin");
    const admin = await setupAdmin(app, adminEmail, adminPassword);
    const bob = await seedMember(app, admin.client, "bob-reactions-browser");
    const room = await createChannel(admin.client, {
      slug: "browser-reactions-room",
      visibility: "public",
    });
    expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);
    const adminRoot = await sendMessage(admin.client, room.channel.id, {
      body: "Reaction root from Admin",
    });
    const bobRoot = await sendMessage(bob.client, room.channel.id, {
      body: "Reaction root from Bob",
    });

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
    await openChannel(adminPage, "browser-reactions-room");
    await openChannel(bobPage, "browser-reactions-room");

    // New Messages start with no Reaction chips and offer only the Add control.
    for (const item of [
      itemById(adminPage, "browser-reactions-room", adminRoot.message.id),
      itemById(bobPage, "browser-reactions-room", bobRoot.message.id),
    ]) {
      await expect(item.getByTestId("reaction-chip")).toHaveCount(0);
      await expect(addReactionButton(item)).toBeVisible();
    }

    // The built-in picker opens from the Message and Escape closes it, returning focus.
    const adminItem = itemById(adminPage, "browser-reactions-room", adminRoot.message.id);
    await addReactionButton(adminItem).click();
    const picker = pickerFor(adminItem);
    await expect(picker).toBeVisible();
    await expect(picker.getByRole("button", { name: "React with 😀", exact: true })).toBeVisible();
    await adminPage.keyboard.press("Escape");
    await expect(picker).toHaveCount(0);
    await expect(addReactionButton(adminItem)).toBeFocused();

    // Admin adds 😀 from the picker: count 1, pressed, and who-reacted visible accessibly.
    await pickEmoji(adminItem, EMOJI.grin);
    const adminChip = chip(adminItem, EMOJI.grin);
    await expect(adminChip).toBeVisible();
    await expect(adminChip).toHaveAttribute("aria-pressed", "true");
    await expect(adminChip).toHaveAttribute("data-count", "1");
    await expect(adminChip).toHaveAttribute(
      "title",
      "Reacted by Admin Reactions Browser (@admin-reactions-browser)",
    );
    await expect(adminChip).toHaveAccessibleName(
      /😀 reaction, 1 person: Admin Reactions Browser \(@admin-reactions-browser\)\. You reacted\./,
    );

    // Live across contexts: Bob sees it unpressed; clicking the chip adds Bob's own Reaction.
    const bobViewAdminRoot = itemById(bobPage, "browser-reactions-room", adminRoot.message.id);
    const bobGrin = chip(bobViewAdminRoot, EMOJI.grin);
    await expect(bobGrin).toHaveAttribute("data-count", "1");
    await expect(bobGrin).toHaveAttribute("aria-pressed", "false");
    await expect(bobGrin).toHaveAttribute(
      "title",
      "Reacted by Admin Reactions Browser (@admin-reactions-browser)",
    );
    await bobGrin.click();
    await expect(adminChip).toHaveAttribute("data-count", "2");
    await expect(bobGrin).toHaveAttribute("data-count", "2");
    await expect(adminChip).toHaveAttribute("aria-pressed", "true");
    await expect(bobGrin).toHaveAttribute("aria-pressed", "true");
    await expect(adminChip).toHaveAccessibleName(
      /😀 reaction, 2 people: Admin Reactions Browser \(@admin-reactions-browser\), Member bob-reactions-browser \(@bob-reactions-browser\)\. You reacted\./,
    );
    await expect(adminChip).toHaveAttribute(
      "title",
      "Reacted by Admin Reactions Browser (@admin-reactions-browser), Member bob-reactions-browser (@bob-reactions-browser)",
    );
    await expect(bobGrin).toHaveAccessibleName(
      /😀 reaction, 2 people: Admin Reactions Browser \(@admin-reactions-browser\), Member bob-reactions-browser \(@bob-reactions-browser\)\. You reacted\./,
    );

    // Multiple distinct emoji: Bob adds ❤️ (multi-codepoint) from the picker.
    await pickEmoji(bobViewAdminRoot, EMOJI.heart);
    const bobHeart = chip(bobViewAdminRoot, EMOJI.heart);
    await expect(bobHeart).toHaveAttribute("data-count", "1");
    await expect(bobHeart).toHaveAttribute("aria-pressed", "true");
    await expect(adminChip).toHaveAttribute("data-count", "2");
    const adminHeart = chip(adminItem, EMOJI.heart);
    await expect(adminHeart).toHaveAttribute("data-count", "1");
    await expect(adminHeart).toHaveAttribute("aria-pressed", "false");
    await expect(adminItem.locator('[data-testid="reaction-chip"]')).toHaveCount(2);

    // Picking an emoji the Member already used toggles that Reaction off.
    await addReactionButton(bobViewAdminRoot).click();
    const bobPicker = pickerFor(bobViewAdminRoot);
    await expect(bobPicker).toBeVisible();
    const selectedHeart = bobPicker.locator(`[data-testid="reaction-picker-emoji"][data-emoji="${EMOJI.heart}"]`);
    await expect(selectedHeart).toHaveAttribute("aria-pressed", "true");
    await expect(selectedHeart).toHaveAttribute("aria-label", `Remove your ${EMOJI.heart} reaction`);
    await selectedHeart.click();
    await expect(bobPicker).toHaveCount(0);
    await expect(chip(bobViewAdminRoot, EMOJI.heart)).toHaveCount(0);
    await expect(chip(adminItem, EMOJI.heart)).toHaveCount(0);

    // Admin removes their own 😀 by clicking the chip; Bob's 😀 remains.
    await adminChip.click();
    await expect(adminChip).toHaveAttribute("data-count", "1");
    await expect(adminChip).toHaveAttribute("aria-pressed", "false");
    await expect(bobGrin).toHaveAttribute("data-count", "1");
    await expect(bobGrin).toHaveAttribute("aria-pressed", "true");
    await expect(adminChip).toHaveAttribute(
      "title",
      "Reacted by Member bob-reactions-browser (@bob-reactions-browser)",
    );

    // Clicking another Member's chip adds Admin's own Reaction; it never removes theirs.
    await adminChip.click();
    await expect(adminChip).toHaveAttribute("data-count", "2");
    await expect(adminChip).toHaveAttribute("aria-pressed", "true");
    await expect(adminChip).toHaveAttribute(
      "title",
      "Reacted by Member bob-reactions-browser (@bob-reactions-browser), Admin Reactions Browser (@admin-reactions-browser)",
    );
    await expect(bobGrin).toHaveAttribute("data-count", "2");
    await expect(bobGrin).toHaveAttribute("aria-pressed", "true");

    // Reactions persist across a reload for both counts and who-reacted.
    await adminPage.reload();
    const reloadedItem = itemById(adminPage, "browser-reactions-room", adminRoot.message.id);
    const reloadedChip = chip(reloadedItem, EMOJI.grin);
    await expect(reloadedChip).toHaveAttribute("data-count", "2");
    await expect(reloadedChip).toHaveAttribute("aria-pressed", "true");
    await expect(reloadedChip).toHaveAttribute(
      "title",
      "Reacted by Member bob-reactions-browser (@bob-reactions-browser), Admin Reactions Browser (@admin-reactions-browser)",
    );

    // The picker stays inside a mobile viewport without horizontal overflow.
    await adminPage.setViewportSize({ width: 390, height: 844 });
    await expect(reloadedItem).toBeVisible();
    await addReactionButton(reloadedItem).click();
    await expect(pickerFor(reloadedItem)).toBeVisible();
    expect(await horizontalOverflow(adminPage)).toBeLessThanOrEqual(0);
    await adminPage.keyboard.press("Escape");
    await expect(pickerFor(reloadedItem)).toHaveCount(0);

    expect(adminMonitor.externalRequests, "SPA must make no third-party requests").toEqual([]);
    expect(bobMonitor.externalRequests, "SPA must make no third-party requests").toEqual([]);
    expect(adminMonitor.failedRequests).toEqual([]);
    expect(bobMonitor.failedRequests).toEqual([]);
    expect(adminMonitor.consoleErrors).toEqual([]);
    expect(bobMonitor.consoleErrors).toEqual([]);
    await adminContext.close();
    await bobContext.close();
  });
});

test("supports Reactions on DM Messages and Replies in the Thread panel with live updates", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  await withApp(async (app) => {
    const adminEmail = "reactions-dm-admin@example.test";
    const adminPassword = uniquePassword("reactions-dm-admin");
    const admin = await setupAdmin(app, adminEmail, adminPassword);
    const bob = await seedMember(app, admin.client, "bob-reactions-dm");
    const dm = await sendDirectMessage(admin.client, bob.userId, {
      body: "DM root for Reactions",
    });
    const reply = await sendReply(bob.client, dm.conversation.id, dm.message.id, {
      body: "DM Reply for Reactions",
    });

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

    // Open the DM in both contexts.
    await directMessagesNav(adminPage).getByRole("link", { name: /Member bob-reactions-dm/ }).click();
    await expect(dmRegion(adminPage, "Member bob-reactions-dm")).toBeVisible();
    await directMessagesNav(bobPage).getByRole("link", { name: /Admin Reactions Browser/ }).click();
    await expect(dmRegion(bobPage, "Admin Reactions Browser")).toBeVisible();

    const adminRoot = dmRegion(adminPage, "Member bob-reactions-dm").locator(
      `li[data-message-id="${dm.message.id}"]`,
    );
    const bobRoot = dmRegion(bobPage, "Admin Reactions Browser").locator(
      `li[data-message-id="${dm.message.id}"]`,
    );
    await expect(adminRoot).toContainText("DM root for Reactions");
    await expect(bobRoot).toContainText("DM root for Reactions");

    // Admin adds 👍 to the DM root; Bob sees it live.
    await pickEmoji(adminRoot, EMOJI.thumbsUp);
    await expect(chip(adminRoot, EMOJI.thumbsUp)).toHaveAttribute("data-count", "1");
    await expect(chip(adminRoot, EMOJI.thumbsUp)).toHaveAttribute("aria-pressed", "true");
    await expect(chip(bobRoot, EMOJI.thumbsUp)).toHaveAttribute("data-count", "1");
    await expect(chip(bobRoot, EMOJI.thumbsUp)).toHaveAttribute("aria-pressed", "false");

    // Bob opens the Thread and reacts to the Reply with ❤️ from the panel picker.
    await openThreadFromRoot(bobPage, bobRoot);
    const bobPanelReply = threadItemById(bobPage, reply.message.id);
    await expect(bobPanelReply).toContainText("DM Reply for Reactions");
    await pickEmoji(bobPanelReply, EMOJI.heart);
    await expect(chip(bobPanelReply, EMOJI.heart)).toHaveAttribute("data-count", "1");
    await expect(chip(bobPanelReply, EMOJI.heart)).toHaveAttribute("aria-pressed", "true");

    // Admin opens the Thread too: the Reply's Reaction arrives live, independent of the root.
    await openThreadFromRoot(adminPage, adminRoot);
    const adminPanelRoot = threadRegion(adminPage).locator(`li[data-message-id="${dm.message.id}"]`);
    const adminPanelReply = threadItemById(adminPage, reply.message.id);
    await expect(chip(adminPanelRoot, EMOJI.thumbsUp)).toHaveAttribute("data-count", "1");
    await expect(chip(adminPanelRoot, EMOJI.thumbsUp)).toHaveAttribute("aria-pressed", "true");
    await expect(chip(adminPanelReply, EMOJI.heart)).toHaveAttribute("data-count", "1");
    await expect(chip(adminPanelReply, EMOJI.heart)).toHaveAttribute("aria-pressed", "false");
    await expect(adminPanelReply).not.toContainText("👍");
    await expect(adminPanelRoot).not.toContainText("❤️");

    // Admin adds their own ❤️ to the Reply: count 2, viewer-aware flags and who-reacted order.
    await chip(adminPanelReply, EMOJI.heart).click();
    await expect(chip(adminPanelReply, EMOJI.heart)).toHaveAttribute("data-count", "2");
    await expect(chip(adminPanelReply, EMOJI.heart)).toHaveAttribute("aria-pressed", "true");
    await expect(chip(bobPanelReply, EMOJI.heart)).toHaveAttribute("data-count", "2");
    await expect(chip(bobPanelReply, EMOJI.heart)).toHaveAttribute("aria-pressed", "true");
    await expect(chip(adminPanelReply, EMOJI.heart)).toHaveAttribute(
      "title",
      "Reacted by Member bob-reactions-dm (@bob-reactions-dm), Admin Reactions Browser (@admin-reactions-browser)",
    );

    // Bob removes his own ❤️: Admin's stays and Bob's panel reflects the removal live.
    await chip(bobPanelReply, EMOJI.heart).click();
    await expect(chip(bobPanelReply, EMOJI.heart)).toHaveAttribute("data-count", "1");
    await expect(chip(bobPanelReply, EMOJI.heart)).toHaveAttribute("aria-pressed", "false");
    await expect(chip(adminPanelReply, EMOJI.heart)).toHaveAttribute("data-count", "1");
    await expect(chip(adminPanelReply, EMOJI.heart)).toHaveAttribute("aria-pressed", "true");
    await expect(chip(adminPanelReply, EMOJI.heart)).toHaveAttribute(
      "title",
      "Reacted by Admin Reactions Browser (@admin-reactions-browser)",
    );

    // Reloading Bob's page re-fetches the DM and Thread: root 👍 and Reply ❤️ persist.
    await bobPage.reload();
    await expect(dmRegion(bobPage, "Admin Reactions Browser")).toBeVisible();
    const reloadedBobRoot = dmRegion(bobPage, "Admin Reactions Browser").locator(
      `li[data-message-id="${dm.message.id}"]`,
    );
    await expect(chip(reloadedBobRoot, EMOJI.thumbsUp)).toHaveAttribute("data-count", "1");
    await expect(chip(reloadedBobRoot, EMOJI.thumbsUp)).toHaveAttribute("aria-pressed", "false");
    await openThreadFromRoot(bobPage, reloadedBobRoot);
    const reloadedBobReply = threadItemById(bobPage, reply.message.id);
    await expect(chip(reloadedBobReply, EMOJI.heart)).toHaveAttribute("data-count", "1");
    await expect(chip(reloadedBobReply, EMOJI.heart)).toHaveAttribute("aria-pressed", "false");

    expect(adminMonitor.externalRequests).toEqual([]);
    expect(bobMonitor.externalRequests).toEqual([]);
    expect(adminMonitor.failedRequests).toEqual([]);
    expect(bobMonitor.failedRequests).toEqual([]);
    expect(adminMonitor.consoleErrors).toEqual([]);
    expect(bobMonitor.consoleErrors).toEqual([]);
    await adminContext.close();
    await bobContext.close();
  });
});

test("supports any Unicode emoji through the picker's free-entry field with inline validation and mobile layout", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  await withApp(async (app) => {
    const adminEmail = "reactions-any-emoji-admin@example.test";
    const adminPassword = uniquePassword("reactions-any-emoji-admin");
    const admin = await setupAdmin(app, adminEmail, adminPassword);
    const bob = await seedMember(app, admin.client, "bob-reactions-any-emoji");
    const room = await createChannel(admin.client, {
      slug: "browser-reactions-any-emoji",
      visibility: "public",
    });
    expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);
    const root = await sendMessage(admin.client, room.channel.id, {
      body: "Reaction root for arbitrary Unicode emoji",
    });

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
    await openChannel(adminPage, "browser-reactions-any-emoji");
    await openChannel(bobPage, "browser-reactions-any-emoji");

    const adminItem = itemById(adminPage, "browser-reactions-any-emoji", root.message.id);
    const bobItem = itemById(bobPage, "browser-reactions-any-emoji", root.message.id);
    // Neither emoji is in the bundled REACTION_PICKER_EMOJIS grid.
    const unicorn = "🦄";
    const ringedPlanet = "🪐";

    // The picker keeps its grid and adds a labelled free-entry field beside it.
    await addReactionButton(adminItem).click();
    const picker = pickerFor(adminItem);
    await expect(picker).toBeVisible();
    await expect(picker.getByRole("button", { name: "React with 😀", exact: true })).toBeFocused();
    const input = picker.getByLabel("Enter any emoji");
    await expect(input).toBeVisible();
    const addButton = picker.getByRole("button", { name: "Add", exact: true });
    await expect(addButton).toBeVisible();

    // Invalid free entry shows a clear inline error, adds no Reaction, and
    // clears as soon as the input changes.
    await input.fill("not an emoji");
    await addButton.click();
    await expect(picker.getByRole("alert")).toHaveText("Reaction must be a single Unicode emoji.");
    await expect(input).toHaveAttribute("aria-invalid", "true");
    await expect(picker).toBeVisible();
    await expect(adminItem.getByTestId("reaction-chip")).toHaveCount(0);
    await input.fill(`  ${unicorn}  `);
    await expect(picker.getByRole("alert")).toHaveCount(0);
    await expect(input).not.toHaveAttribute("aria-invalid", "true");

    // Enter submits a valid emoji outside the grid (surrounding whitespace is
    // trimmed for entry); the picker closes and the new chip is live.
    await input.press("Enter");
    await expect(picker).toHaveCount(0);
    const adminUnicorn = chip(adminItem, unicorn);
    await expect(adminUnicorn).toHaveAttribute("data-count", "1");
    await expect(adminUnicorn).toHaveAttribute("aria-pressed", "true");
    await expect(adminUnicorn).toHaveAttribute(
      "title",
      "Reacted by Admin Reactions Browser (@admin-reactions-browser)",
    );
    const bobUnicorn = chip(bobItem, unicorn);
    await expect(bobUnicorn).toHaveAttribute("data-count", "1");
    await expect(bobUnicorn).toHaveAttribute("aria-pressed", "false");
    await expect(bobUnicorn).toHaveAccessibleName(
      /🦄 reaction, 1 person: Admin Reactions Browser \(@admin-reactions-browser\)\. Activate to react\./,
    );

    // Bob adds another non-grid emoji with the Add button; both contexts update.
    await addReactionButton(bobItem).click();
    const bobPicker = pickerFor(bobItem);
    await expect(bobPicker).toBeVisible();
    await bobPicker.getByLabel("Enter any emoji").fill(ringedPlanet);
    await bobPicker.getByRole("button", { name: "Add", exact: true }).click();
    await expect(bobPicker).toHaveCount(0);
    const bobPlanet = chip(bobItem, ringedPlanet);
    await expect(bobPlanet).toHaveAttribute("data-count", "1");
    await expect(bobPlanet).toHaveAttribute("aria-pressed", "true");
    const adminPlanet = chip(adminItem, ringedPlanet);
    await expect(adminPlanet).toHaveAttribute("data-count", "1");
    await expect(adminPlanet).toHaveAttribute("aria-pressed", "false");
    await expect(adminPlanet).toHaveAttribute(
      "title",
      "Reacted by Member bob-reactions-any-emoji (@bob-reactions-any-emoji)",
    );
    await expect(adminItem.locator('[data-testid="reaction-chip"]')).toHaveCount(2);

    // Entering an emoji Bob already used toggles his own Reaction off through
    // the same existing add/remove path; Admin's 🦄 is untouched.
    await addReactionButton(bobItem).click();
    const bobTogglePicker = pickerFor(bobItem);
    await expect(bobTogglePicker).toBeVisible();
    await bobTogglePicker.getByLabel("Enter any emoji").fill(ringedPlanet);
    await bobTogglePicker.getByLabel("Enter any emoji").press("Enter");
    await expect(bobTogglePicker).toHaveCount(0);
    await expect(chip(bobItem, ringedPlanet)).toHaveCount(0);
    await expect(chip(adminItem, ringedPlanet)).toHaveCount(0);
    await expect(chip(bobItem, unicorn)).toHaveAttribute("data-count", "1");

    // Escape from the free-entry field still closes the picker and returns focus.
    await addReactionButton(adminItem).click();
    const escapePicker = pickerFor(adminItem);
    await expect(escapePicker).toBeVisible();
    await escapePicker.getByLabel("Enter any emoji").focus();
    await adminPage.keyboard.press("Escape");
    await expect(escapePicker).toHaveCount(0);
    await expect(addReactionButton(adminItem)).toBeFocused();

    // The picker and free-entry field remain usable at a mobile viewport.
    await adminPage.setViewportSize({ width: 390, height: 844 });
    await expect(adminItem).toBeVisible();
    await addReactionButton(adminItem).click();
    const mobilePicker = pickerFor(adminItem);
    await expect(mobilePicker).toBeVisible();
    await expect(mobilePicker.getByLabel("Enter any emoji")).toBeVisible();
    await expect(mobilePicker.getByRole("button", { name: "Add", exact: true })).toBeVisible();
    expect(await horizontalOverflow(adminPage)).toBeLessThanOrEqual(0);
    await mobilePicker.getByLabel("Enter any emoji").fill("🌮");
    await mobilePicker.getByRole("button", { name: "Add", exact: true }).click();
    await expect(mobilePicker).toHaveCount(0);
    await expect(chip(adminItem, "🌮")).toHaveAttribute("data-count", "1");
    await expect(chip(adminItem, "🌮")).toHaveAttribute("aria-pressed", "true");

    expect(adminMonitor.externalRequests, "SPA must make no third-party requests").toEqual([]);
    expect(bobMonitor.externalRequests, "SPA must make no third-party requests").toEqual([]);
    expect(adminMonitor.failedRequests).toEqual([]);
    expect(bobMonitor.failedRequests).toEqual([]);
    expect(adminMonitor.consoleErrors).toEqual([]);
    expect(bobMonitor.consoleErrors).toEqual([]);
    await adminContext.close();
    await bobContext.close();
  });
});

test("keeps Tombstones inert, restricts Reaction controls to Conversation members, and never gives Admins removal of others' Reactions", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  await withApp(async (app) => {
    const adminEmail = "reactions-moderation-admin@example.test";
    const adminPassword = uniquePassword("reactions-moderation-admin");
    const admin = await setupAdmin(app, adminEmail, adminPassword);
    const bob = await seedMember(app, admin.client, "bob-reactions-moderation");
    const carol = await seedMember(app, admin.client, "carol-reactions-moderation");

    const publicRoom = await createChannel(admin.client, {
      slug: "browser-reactions-moderation",
      visibility: "public",
    });
    expect((await bob.client.post(`/api/channels/${publicRoom.channel.id}/join`)).status).toBe(200);
    const adminPublic = await sendMessage(admin.client, publicRoom.channel.id, {
      body: "Admin public reaction message",
    });
    const bobPublic = await sendMessage(bob.client, publicRoom.channel.id, {
      body: "Bob public reaction message",
    });
    await addReaction(bob.client, adminPublic.message.id, EMOJI.grin);
    await addReaction(admin.client, adminPublic.message.id, EMOJI.grin);
    await addReaction(bob.client, adminPublic.message.id, EMOJI.fire);
    await addReaction(bob.client, bobPublic.message.id, EMOJI.thumbsUp);

    const privateRoom = await createChannel(admin.client, {
      slug: "browser-reactions-private",
      visibility: "private",
    });
    const privateRoot = await sendMessage(admin.client, privateRoom.channel.id, {
      body: "Private reaction message",
    });
    await addReaction(admin.client, privateRoot.message.id, EMOJI.grin);

    const dm = await sendDirectMessage(admin.client, bob.userId, {
      body: "DM reaction moderation message",
    });
    await addReaction(bob.client, dm.message.id, EMOJI.grin);

    const adminContext = await browser.newContext();
    const adminPage = await adminContext.newPage();
    const bobContext = await browser.newContext();
    const bobPage = await bobContext.newPage();
    const carolContext = await browser.newContext();
    const carolPage = await carolContext.newPage();
    const adminMonitor = monitorPage(adminPage, app, [401]);
    const bobMonitor = monitorPage(bobPage, app, [401]);
    const carolMonitor = monitorPage(carolPage, app, [401]);
    await signInThroughUi(adminPage, app, adminEmail, adminPassword);
    await signInThroughUi(bobPage, app, bob.email, bob.password);
    await signInThroughUi(carolPage, app, carol.email, carol.password);
    await waitForRealtimeConnected(adminPage);
    await waitForRealtimeConnected(bobPage);
    await waitForRealtimeConnected(carolPage);

    // A public-Channel non-member sees only the join affordance: no Reactions or controls.
    await carolPage.goto(`${app.baseUrl}/channels/browser-reactions-moderation`);
    await expect(
      carolPage
        .getByRole("main")
        .getByRole("heading", { level: 3, name: "You are not a member of #browser-reactions-moderation" }),
    ).toBeVisible();
    await expect(carolPage.getByTestId("reaction-chip")).toHaveCount(0);
    await expect(carolPage.getByTestId("reaction-add-button")).toHaveCount(0);
    await expect(carolPage.getByRole("main").getByRole("list", { name: "Messages" })).toHaveCount(0);
    await expect(carolPage.getByRole("main")).not.toContainText("Admin public reaction message");

    // Admin and Bob open the public Channel; each sees viewer-aware chips and who reacted.
    await openChannel(adminPage, "browser-reactions-moderation");
    await openChannel(bobPage, "browser-reactions-moderation");
    const adminItem = itemById(adminPage, "browser-reactions-moderation", adminPublic.message.id);
    const bobAdminView = itemById(bobPage, "browser-reactions-moderation", adminPublic.message.id);
    await expect(chip(adminItem, EMOJI.grin)).toHaveAttribute("data-count", "2");
    await expect(chip(adminItem, EMOJI.grin)).toHaveAttribute("aria-pressed", "true");
    await expect(chip(adminItem, EMOJI.fire)).toHaveAttribute("data-count", "1");
    await expect(chip(adminItem, EMOJI.fire)).toHaveAttribute("aria-pressed", "false");
    await expect(chip(bobAdminView, EMOJI.grin)).toHaveAttribute("aria-pressed", "true");
    await expect(chip(bobAdminView, EMOJI.fire)).toHaveAttribute("aria-pressed", "true");
    await expect(chip(adminItem, EMOJI.fire)).toHaveAttribute(
      "title",
      "Reacted by Member bob-reactions-moderation (@bob-reactions-moderation)",
    );

    // Admin clicking Bob's 🔥 adds Admin's own Reaction; Bob's is never removed by the Admin.
    await chip(adminItem, EMOJI.fire).click();
    await expect(chip(adminItem, EMOJI.fire)).toHaveAttribute("data-count", "2");
    await expect(chip(adminItem, EMOJI.fire)).toHaveAttribute("aria-pressed", "true");
    await expect(chip(bobAdminView, EMOJI.fire)).toHaveAttribute("data-count", "2");
    await expect(chip(bobAdminView, EMOJI.fire)).toHaveAttribute("aria-pressed", "true");
    await expect(chip(adminItem, EMOJI.fire)).toHaveAttribute(
      "title",
      "Reacted by Member bob-reactions-moderation (@bob-reactions-moderation), Admin Reactions Browser (@admin-reactions-browser)",
    );
    // A second click removes only Admin's own 🔥; Bob's remains.
    await chip(adminItem, EMOJI.fire).click();
    await expect(chip(adminItem, EMOJI.fire)).toHaveAttribute("data-count", "1");
    await expect(chip(adminItem, EMOJI.fire)).toHaveAttribute("aria-pressed", "false");
    await expect(chip(bobAdminView, EMOJI.fire)).toHaveAttribute("data-count", "1");
    await expect(chip(bobAdminView, EMOJI.fire)).toHaveAttribute("aria-pressed", "true");
    await expect(chip(adminItem, EMOJI.fire)).toHaveAttribute(
      "title",
      "Reacted by Member bob-reactions-moderation (@bob-reactions-moderation)",
    );

    // Admin toggles their own 😀 off; Bob's 😀 stays.
    await chip(adminItem, EMOJI.grin).click();
    await expect(chip(adminItem, EMOJI.grin)).toHaveAttribute("data-count", "1");
    await expect(chip(adminItem, EMOJI.grin)).toHaveAttribute("aria-pressed", "false");
    await expect(chip(bobAdminView, EMOJI.grin)).toHaveAttribute("data-count", "1");
    await expect(chip(bobAdminView, EMOJI.grin)).toHaveAttribute("aria-pressed", "true");

    // Bob deletes his own Message: it becomes an inert Tombstone in both contexts,
    // with its 👍 Reaction cleared and no Reaction controls left.
    const bobOwn = itemById(bobPage, "browser-reactions-moderation", bobPublic.message.id);
    const adminBobOwn = itemById(adminPage, "browser-reactions-moderation", bobPublic.message.id);
    await expect(chip(bobOwn, EMOJI.thumbsUp)).toHaveAttribute("data-count", "1");
    await bobOwn.getByRole("button", { name: "Delete", exact: true }).click();
    await bobOwn.getByRole("button", { name: "Confirm delete", exact: true }).click();
    await expect(bobOwn).toHaveAttribute("data-tombstone", "true");
    await expect(adminBobOwn).toHaveAttribute("data-tombstone", "true");
    for (const tombstone of [bobOwn, adminBobOwn]) {
      await expect(tombstone.getByTestId("message-tombstone")).toBeVisible();
      await expect(tombstone.getByTestId("reaction-chip")).toHaveCount(0);
      await expect(tombstone.getByTestId("reaction-add-button")).toHaveCount(0);
      await expect(tombstone.getByTestId("reaction-bar")).toHaveCount(0);
    }
    await adminPage.reload();
    const reloadedTombstone = itemById(adminPage, "browser-reactions-moderation", bobPublic.message.id);
    await expect(reloadedTombstone).toHaveAttribute("data-tombstone", "true");
    await expect(reloadedTombstone.getByTestId("reaction-chip")).toHaveCount(0);
    await expect(reloadedTombstone.getByTestId("reaction-add-button")).toHaveCount(0);
    // The other Message keeps its Reactions after the reload.
    const reloadedAdminItem = itemById(adminPage, "browser-reactions-moderation", adminPublic.message.id);
    await expect(chip(reloadedAdminItem, EMOJI.grin)).toHaveAttribute("data-count", "1");
    await expect(chip(reloadedAdminItem, EMOJI.fire)).toHaveAttribute("data-count", "1");

    // Non-members never see a private Channel or a DM they do not participate in.
    await carolPage.goto(`${app.baseUrl}/channels/browser-reactions-private`);
    await expect(
      carolPage.getByRole("main").getByRole("heading", { level: 2, name: "Channel unavailable" }),
    ).toBeVisible();
    await expect(carolPage.getByTestId("reaction-add-button")).toHaveCount(0);
    await expect(carolPage.getByRole("main")).not.toContainText("Private reaction message");
    await carolPage.goto(`${app.baseUrl}/dm/${dm.conversation.id}`);
    await expect(
      carolPage.getByRole("main").getByRole("heading", { name: "Direct message unavailable" }),
    ).toBeVisible();
    await expect(carolPage.getByTestId("reaction-add-button")).toHaveCount(0);
    await expect(carolPage.getByRole("main")).not.toContainText("DM reaction moderation message");

    expect(adminMonitor.externalRequests).toEqual([]);
    expect(bobMonitor.externalRequests).toEqual([]);
    expect(carolMonitor.externalRequests).toEqual([]);
    expect(adminMonitor.consoleErrors).toEqual([]);
    expect(bobMonitor.consoleErrors).toEqual([]);
    expect(carolMonitor.consoleErrors).toEqual([]);
    await adminContext.close();
    await bobContext.close();
    await carolContext.close();
  });
});

test("surfaces a failed Reaction request with Retry, disables controls while pending, and succeeds on retry", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await withApp(async (app) => {
    const adminEmail = "reactions-retry-admin@example.test";
    const adminPassword = uniquePassword("reactions-retry-admin");
    const admin = await setupAdmin(app, adminEmail, adminPassword);
    const room = await createChannel(admin.client, {
      slug: "browser-reactions-retry",
      visibility: "public",
    });
    const root = await sendMessage(admin.client, room.channel.id, {
      body: "Retryable reaction root",
    });

    const monitor = monitorPage(page, app, [401, 500]);
    let attempts = 0;
    const releaseHolder: { release: (() => void) | null } = { release: null };
    let markSecondStarted: (() => void) | null = null;
    const secondStarted = new Promise<void>((resolve) => {
      markSecondStarted = resolve;
    });
    await page.route("**/api/messages/*/reactions", async (route) => {
      if (route.request().method() !== "POST") {
        await route.continue();
        return;
      }
      attempts += 1;
      if (attempts === 1) {
        await route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({
            error: { code: "internal_error", message: "Reaction service unavailable." },
          }),
        });
        return;
      }
      await new Promise<void>((resolveRelease) => {
        releaseHolder.release = resolveRelease;
        markSecondStarted?.();
      });
      await route.continue();
    });

    await signInThroughUi(page, app, adminEmail, adminPassword);
    await waitForRealtimeConnected(page);
    await openChannel(page, "browser-reactions-retry");
    const item = itemById(page, "browser-reactions-retry", root.message.id);
    await expect(item).toContainText("Retryable reaction root");

    // First attempt fails: no chip is added, an error alert and Retry appear.
    await pickEmoji(item, EMOJI.grin);
    await expect(item.getByRole("alert")).toContainText("Reaction service unavailable.");
    await expect(item.getByTestId("reaction-chip")).toHaveCount(0);
    const retryButton = item.getByTestId("reaction-retry-button");
    await expect(retryButton).toBeVisible();
    await expect(retryButton).toBeEnabled();

    // Retry holds the request open: controls are disabled and a Saving status is shown.
    await retryButton.click();
    await secondStarted;
    await expect(addReactionButton(item)).toBeDisabled();
    await expect(item.getByRole("status")).toContainText("Saving…");
    await expect(item.getByTestId("reaction-chip")).toHaveCount(0);
    releaseHolder.release?.();

    // The retried request succeeds with the same emoji; the error disappears.
    await expect(chip(item, EMOJI.grin)).toHaveAttribute("data-count", "1");
    await expect(chip(item, EMOJI.grin)).toHaveAttribute("aria-pressed", "true");
    await expect(item.getByRole("alert")).toHaveCount(0);
    await expect(item.getByTestId("reaction-retry-button")).toHaveCount(0);
    await expect(addReactionButton(item)).toBeEnabled();
    expect(attempts).toBe(2);

    expect(monitor.externalRequests).toEqual([]);
    expect(monitor.failedRequests).toEqual([]);
    expect(monitor.consoleErrors).toEqual([]);
  });
});

test("re-fetches Reactions after a forced reconnect and continues live updates", async ({ browser }) => {
  test.setTimeout(120_000);
  const dataDir = await mkdtemp(path.join(tmpdir(), "team-chat-reactions-reconnect-"));
  let app: RunningApp | undefined;
  let bobContext: BrowserContext | undefined;
  try {
    app = await startApp({ dataDir });
    const port = app.port;
    const adminEmail = "reactions-reconnect-admin@example.test";
    const adminPassword = uniquePassword("reactions-reconnect-admin");
    const admin = await setupAdmin(app, adminEmail, adminPassword);
    const bob = await seedMember(app, admin.client, "bob-reactions-reconnect");
    const room = await createChannel(admin.client, {
      slug: "browser-reactions-reconnect",
      visibility: "public",
    });
    expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);
    const root = await sendMessage(admin.client, room.channel.id, {
      body: "Reconnect reaction root",
    });
    const reply = await sendReply(bob.client, room.channel.id, root.message.id, {
      body: "Reconnect reaction reply",
    });
    await addReaction(admin.client, root.message.id, EMOJI.thumbsUp);
    await addReaction(bob.client, reply.message.id, EMOJI.heart);

    const adminContext = await browser.newContext();
    const adminPage = await adminContext.newPage();
    bobContext = await browser.newContext();
    const bobPage = await bobContext.newPage();
    await signInThroughUi(adminPage, app, adminEmail, adminPassword);
    await signInThroughUi(bobPage, app, bob.email, bob.password);
    await waitForRealtimeConnected(adminPage);
    await waitForRealtimeConnected(bobPage);
    await openChannel(adminPage, "browser-reactions-reconnect");
    await openChannel(bobPage, "browser-reactions-reconnect");

    const bobRoot = itemById(bobPage, "browser-reactions-reconnect", root.message.id);
    await expect(chip(bobRoot, EMOJI.thumbsUp)).toHaveAttribute("data-count", "1");
    await expect(chip(bobRoot, EMOJI.thumbsUp)).toHaveAttribute("aria-pressed", "false");

    // Bob opens the Thread so reconnect has to re-fetch both the main timeline and the open Thread.
    await openThreadFromRoot(bobPage, bobRoot);
    const bobPanelReply = threadItemById(bobPage, reply.message.id);
    await expect(chip(bobPanelReply, EMOJI.heart)).toHaveAttribute("data-count", "1");
    await expect(chip(bobPanelReply, EMOJI.heart)).toHaveAttribute("aria-pressed", "true");

    // Force a realistic drop: stop workerd and keep Bob offline while the Admin changes Reactions.
    await app.stop();
    await bobContext.setOffline(true);
    await expect(bobPage.locator(".shell")).toHaveAttribute("data-realtime-status", "reconnecting", {
      timeout: 15_000,
    });
    app = await startApp({ dataDir, port });
    const adminClient = app.client({ jar: admin.client.jar });
    await removeReaction(adminClient, root.message.id, EMOJI.thumbsUp);
    await addReaction(adminClient, root.message.id, EMOJI.grin);
    // Bob removes his own ❤️ from another device while his browser tab is offline.
    const bobOfflineClient = app.client({ jar: bob.client.jar });
    await removeReaction(bobOfflineClient, reply.message.id, EMOJI.heart);
    await addReaction(adminClient, reply.message.id, EMOJI.fire);

    await bobContext.setOffline(false);
    await expect(bobPage.locator(".shell")).toHaveAttribute("data-realtime-status", "open", {
      timeout: 20_000,
    });

    // Reconnect re-fetches the main timeline: 👍 is gone and Admin's 😀 appears unpressed for Bob.
    const reconnectedRoot = itemById(bobPage, "browser-reactions-reconnect", root.message.id);
    await expect(chip(reconnectedRoot, EMOJI.grin)).toHaveAttribute("data-count", "1");
    await expect(chip(reconnectedRoot, EMOJI.grin)).toHaveAttribute("aria-pressed", "false");
    await expect(chip(reconnectedRoot, EMOJI.thumbsUp)).toHaveCount(0);

    // The open Thread panel re-fetches: Bob's ❤️ is gone and Admin's 🔥 appears.
    const reconnectedPanelReply = threadItemById(bobPage, reply.message.id);
    await expect(chip(reconnectedPanelReply, EMOJI.fire)).toHaveAttribute("data-count", "1");
    await expect(chip(reconnectedPanelReply, EMOJI.fire)).toHaveAttribute("aria-pressed", "false");
    await expect(chip(reconnectedPanelReply, EMOJI.heart)).toHaveCount(0);
    await expect(threadRegion(bobPage).getByTestId("thread-reply-count")).toHaveText("1 reply");

    // Live after reconnect: Admin adds 👍 and Bob reacts to the Reply in the open panel.
    await addReaction(adminClient, root.message.id, EMOJI.thumbsUp);
    await expect(chip(reconnectedRoot, EMOJI.thumbsUp)).toHaveAttribute("data-count", "1");
    await expect(chip(reconnectedRoot, EMOJI.thumbsUp)).toHaveAttribute("aria-pressed", "false");
    await expect(chip(reconnectedRoot, EMOJI.grin)).toHaveAttribute("data-count", "1");

    await chip(reconnectedPanelReply, EMOJI.fire).click();
    await expect(chip(reconnectedPanelReply, EMOJI.fire)).toHaveAttribute("data-count", "2");
    await expect(chip(reconnectedPanelReply, EMOJI.fire)).toHaveAttribute("aria-pressed", "true");

    // Admin opens the Thread and sees the live two-reactor summary with who-reacted order.
    await openThreadFromRoot(
      adminPage,
      itemById(adminPage, "browser-reactions-reconnect", root.message.id),
    );
    const adminPanelReply = threadItemById(adminPage, reply.message.id);
    await expect(chip(adminPanelReply, EMOJI.fire)).toHaveAttribute("data-count", "2");
    await expect(chip(adminPanelReply, EMOJI.fire)).toHaveAttribute("aria-pressed", "true");
    await expect(chip(adminPanelReply, EMOJI.fire)).toHaveAttribute(
      "title",
      "Reacted by Admin Reactions Browser (@admin-reactions-browser), Member bob-reactions-reconnect (@bob-reactions-reconnect)",
    );
    await adminContext.close();
  } finally {
    await bobContext?.close();
    await app?.stop();
    await rm(dataDir, { recursive: true, force: true });
  }
});
