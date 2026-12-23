import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { expect, test, type BrowserContext, type Locator, type Page } from "@playwright/test";

import {
  addReaction,
  completeFirstRunSetup,
  createChannel,
  deleteMessage,
  editMessage,
  joinViaInvite,
  markConversationRead,
  sendDirectMessage,
  sendMessage,
  sendReply,
  startApp,
  uniquePassword,
  waitForSetupInfo,
  type RunningApp,
} from "../harness";
import {
  expectSignedInIdentity,
  horizontalOverflow,
  monitorPage,
  signInThroughUi,
  waitForRealtimeConnected,
  withApp,
} from "./support";

// As people run it, with the service worker.
test.use({ serviceWorkers: "allow" });

/**
 * Cross-feature release smoke for Confab v1.
 *
 * Unlike the focused per-ticket browser suites, this file walks the complete v1
 * journey through the built SPA served by workerd. It covers first-run setup
 * from startup logs, Admin invite creation and second-context acceptance,
 * public/private Channel boundaries, live Messages, Threads, Reactions,
 * structured Mentions with composer autocomplete, unread/mention indicators,
 * the Mentions view with Conversation/Thread deep links, Attachments, and a
 * responsive mobile check. It uses accessible roles, labels, and documented
 * `data-testid` attributes only — never pixel assertions or cross-browser
 * parity.
 */

/** Smallest valid 1x1 PNG so the inline Attachment preview genuinely decodes. */
const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);
const RELEASE_PNG_BYTES = PNG_BYTES;
const RELEASE_FILE_BYTES = Buffer.from(
  "Confab release attachment: exact bytes must round-trip.\n",
  "utf8",
);

function channelsNav(page: Page): Locator {
  return page.getByRole("navigation", { name: "Channels" });
}

function mentionsNav(page: Page): Locator {
  return page.getByRole("navigation", { name: "Mentions" });
}

function mentionsLink(page: Page): Locator {
  return mentionsNav(page).getByRole("link", { name: "Mentions", exact: true });
}

function timeline(page: Page, slug: string): Locator {
  return page.getByRole("region", { name: `#${slug} Messages` });
}

function messageItems(page: Page, slug: string): Locator {
  return timeline(page, slug).getByRole("list", { name: "Messages" }).getByRole("listitem");
}

function itemById(page: Page, slug: string, messageId: string): Locator {
  return timeline(page, slug).locator(`li[data-message-id="${messageId}"]`);
}

function threadRegion(page: Page): Locator {
  return page.getByRole("region", { name: "Thread", exact: true });
}

function threadReplies(page: Page): Locator {
  return threadRegion(page).getByRole("list", { name: "Replies" }).getByRole("listitem");
}

function mentionItems(page: Page): Locator {
  return page.getByTestId("mention-item");
}

function mentionListbox(scope: Page | Locator): Locator {
  return scope.getByRole("listbox", { name: "Mention suggestions" });
}

function channelSidebarEntry(page: Page, slug: string): Locator {
  return channelsNav(page)
    .getByRole("listitem")
    .filter({ has: page.getByRole("link", { name: `#${slug}`, exact: true }) });
}

function dmSidebarEntry(page: Page, conversationId: string): Locator {
  return page.locator(`li[data-conversation-id="${conversationId}"]`);
}

function reactionChip(item: Locator, emoji: string): Locator {
  return item.locator(`[data-testid="reaction-chip"][data-emoji="${emoji}"]`);
}

async function messageIdOf(item: Locator): Promise<string> {
  const id = await item.getAttribute("data-message-id");
  expect(id, "Message item should carry a data-message-id").not.toBeNull();
  return id ?? "";
}

async function createPublicChannelThroughUi(page: Page, slug: string): Promise<void> {
  await channelsNav(page).getByRole("link", { name: "Browse channels" }).click();
  await expect(page).toHaveURL(/\/channels$/);
  await expect(page.getByRole("heading", { level: 2, name: "Channel directory" })).toBeVisible();
  await page.getByLabel("Channel name").fill(slug);
  await page.getByRole("radio", { name: /Public/ }).check();
  await page.getByRole("button", { name: "Create Channel" }).click();
  await expect(page).toHaveURL(new RegExp(`/channels/${slug}$`));
  await expect(
    page.getByRole("main").getByRole("heading", { level: 2, name: `#${slug}` }),
  ).toBeVisible();
}

function expectNoBrowserErrors(
  monitors: ReadonlyArray<{ name: string; monitor: ReturnType<typeof monitorPage> }>,
): void {
  for (const { name, monitor } of monitors) {
    expect(monitor.externalRequests, `${name} must make no third-party requests`).toEqual([]);
    expect(monitor.failedRequests, `${name} should have no failed requests`).toEqual([]);
    expect(monitor.consoleErrors, `${name} should have no unexpected console errors`).toEqual([]);
  }
}

test("runs the complete v1 journey across two browser contexts: setup, invite, Channel, live Messages, Thread, Reaction, Mentions, Attachments, and mobile width", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  await withApp(async (app) => {
    const workspaceName = "Release Journey Workspace";
    const adminEmail = "release-journey-admin@example.test";
    const adminHandle = "release-journey-admin";
    const adminDisplayName = "Release Journey Admin";
    const adminPassword = uniquePassword("release-journey-admin");
    const bobEmail = "release-journey-bob@example.test";
    const bobHandle = "release-journey-bob";
    const bobDisplayName = "Bob Release Journey";
    const bobPassword = uniquePassword("release-journey-bob");
    const channelSlug = "release-room";
    const privateSlug = "release-private";

    const setupInfo = await waitForSetupInfo(app);

    const adminContext = await browser.newContext();
    const bobContext = await browser.newContext();
    const adminPage = await adminContext.newPage();
    const bobPage = await bobContext.newPage();
    const adminMonitor = monitorPage(adminPage, app, [401]);
    const bobMonitor = monitorPage(bobPage, app, [401]);
    try {
      // 1. First-run setup with the setup token read from startup logs lands in
      //    the authenticated shell.
      await adminPage.goto(app.baseUrl);
      await expect(adminPage).toHaveURL(`${app.baseUrl}/setup`);
      await expect(
        adminPage.getByRole("heading", { level: 1, name: "Set up your Workspace" }),
      ).toBeVisible();
      await adminPage.getByLabel("Setup token").fill(setupInfo.setupToken);
      await adminPage.getByLabel("Workspace name").fill(workspaceName);
      await adminPage.getByLabel("Email").fill(adminEmail);
      await adminPage.getByLabel("Handle").fill(adminHandle);
      await adminPage.getByLabel("Display name").fill(adminDisplayName);
      await adminPage.getByLabel("Password").fill(adminPassword);
      await adminPage.getByRole("button", { name: "Create Workspace" }).click();

      await expect(adminPage).toHaveURL(`${app.baseUrl}/`);
      await expect(
        adminPage.getByRole("heading", { level: 1, name: workspaceName }),
      ).toBeVisible();
      await expectSignedInIdentity(adminPage, adminDisplayName, adminHandle, "Admin");
      await expect(
        adminPage.getByRole("main").getByRole("heading", { level: 2, name: "#general" }),
      ).toBeVisible();
      await waitForRealtimeConnected(adminPage);

      // 2. Admin creates a single-use invite in the browser; the second browser
      //    context accepts it and lands as a Member.
      const adminAdministration = adminPage.getByRole("navigation", { name: "Administration" });
      await adminAdministration.getByRole("link", { name: "Invites" }).click();
      await expect(adminPage).toHaveURL(`${app.baseUrl}/admin/invites`);
      await adminPage.getByLabel("Email").fill(bobEmail);
      await adminPage.getByRole("button", { name: "Create invite" }).click();
      const inviteLink = await adminPage.getByLabel("Invite link").inputValue();
      expect(inviteLink.startsWith(`${app.baseUrl}/invite#inv_`)).toBe(true);

      await bobPage.goto(inviteLink);
      await expect(bobPage).toHaveURL(`${app.baseUrl}/invite`);
      expect(await bobPage.evaluate(() => window.location.hash)).toBe("");
      await expect(
        bobPage.getByRole("heading", { level: 1, name: `Join ${workspaceName}` }),
      ).toBeVisible();
      await expect(bobPage.getByTestId("invite-bound-email")).toHaveText(bobEmail);
      await bobPage.getByLabel("Handle").fill(bobHandle);
      await bobPage.getByLabel("Display name").fill(bobDisplayName);
      await bobPage.getByLabel("Password").fill(bobPassword);
      await bobPage.getByRole("button", { name: "Accept invite" }).click();

      await expect(bobPage).toHaveURL(`${app.baseUrl}/`);
      await expectSignedInIdentity(bobPage, bobDisplayName, bobHandle, "Member");
      await expect(bobPage.getByRole("navigation", { name: "Administration" })).toHaveCount(0);
      await expect(
        bobPage.getByRole("main").getByRole("heading", { level: 2, name: "#general" }),
      ).toBeVisible();
      await waitForRealtimeConnected(bobPage);

      // 3. Admin creates a public Channel; Bob discovers and joins it from the
      //    Channel directory.
      await createPublicChannelThroughUi(adminPage, channelSlug);
      await expect(adminPage.getByRole("main").getByText("Public", { exact: true })).toBeVisible();
      await expect(channelSidebarEntry(adminPage, channelSlug)).toBeVisible();

      await channelsNav(bobPage).getByRole("link", { name: "Browse channels" }).click();
      const directoryRow = bobPage
        .getByRole("region", { name: "Public Channels" })
        .getByRole("listitem")
        .filter({ hasText: `#${channelSlug}` });
      await directoryRow.getByRole("button", { name: `Join #${channelSlug}` }).click();
      await expect(directoryRow.getByRole("link", { name: `Open #${channelSlug}` })).toBeVisible();
      await directoryRow.getByRole("link", { name: `Open #${channelSlug}` }).click();
      await expect(bobPage).toHaveURL(`${app.baseUrl}/channels/${channelSlug}`);
      await expect(timeline(bobPage, channelSlug).getByText("No messages yet")).toBeVisible();

      // 4. Live Messages between the two contexts without reload.
      const adminTimeline = timeline(adminPage, channelSlug);
      await adminTimeline.getByLabel("Message text").fill("Live kickoff from Admin");
      await adminTimeline.getByRole("button", { name: "Send" }).click();
      const adminKickoff = messageItems(adminPage, channelSlug).filter({
        hasText: "Live kickoff from Admin",
      });
      await expect(adminKickoff).toHaveCount(1);
      await expect(adminKickoff).toHaveAttribute("data-message-state", "sent");
      const kickoffId = await messageIdOf(adminKickoff);

      const bobKickoff = messageItems(bobPage, channelSlug).filter({
        hasText: "Live kickoff from Admin",
      });
      await expect(bobKickoff).toHaveCount(1);
      await expect(bobKickoff.getByText(adminDisplayName, { exact: true })).toBeVisible();

      await timeline(bobPage, channelSlug).getByLabel("Message text").fill("Live reply from Bob");
      await timeline(bobPage, channelSlug).getByRole("button", { name: "Send" }).click();
      const adminBobRoot = messageItems(adminPage, channelSlug).filter({
        hasText: "Live reply from Bob",
      });
      await expect(adminBobRoot).toHaveCount(1);
      await expect(adminBobRoot).toHaveAttribute("data-message-state", "sent");
      const bobRootId = await messageIdOf(adminBobRoot);

      // 5. Thread and Reply: opening the Thread, sending a Reply, and root
      //    metadata over the live channel.
      await adminKickoff.hover();
      await adminKickoff.getByRole("button", { name: "Reply", exact: true }).click();
      const adminThread = threadRegion(adminPage);
      await expect(adminThread).toBeVisible();
      await expect(adminThread.getByText("Live kickoff from Admin", { exact: true })).toBeVisible();
      await expect(adminThread.getByText("No replies yet")).toBeVisible();
      await adminThread.getByLabel("Reply text").fill("Thread reply from Admin");
      await adminThread.getByRole("button", { name: "Send reply" }).click();
      const adminThreadReply = threadReplies(adminPage).filter({
        hasText: "Thread reply from Admin",
      });
      await expect(adminThreadReply).toHaveCount(1);
      await expect(adminThreadReply).toHaveAttribute("data-message-state", "sent");
      await expect(adminThread.getByTestId("thread-reply-count")).toHaveText("1 reply");

      const bobKickoffRoot = itemById(bobPage, channelSlug, kickoffId);
      await expect(bobKickoffRoot.getByTestId("thread-reply-count")).toHaveText("1 reply");
      await expect(bobKickoffRoot.getByTestId("thread-last-reply")).toContainText(
        adminDisplayName,
      );
      await bobKickoffRoot.getByTestId("thread-reply-count").click();
      const bobThread = threadRegion(bobPage);
      await expect(bobThread).toBeVisible();
      await expect(bobThread.getByText("Live kickoff from Admin", { exact: true })).toBeVisible();
      await expect(threadReplies(bobPage)).toHaveCount(1);
      await expect(bobThread.getByText("Thread reply from Admin", { exact: true })).toBeVisible();
      // Replies stay out of the main timeline and Replies cannot be replied to.
      await expect(
        messageItems(bobPage, channelSlug).filter({ hasText: "Thread reply from Admin" }),
      ).toHaveCount(0);
      await expect(bobThread.getByRole("button", { name: "Reply", exact: true })).toHaveCount(0);
      // Opening a Thread reflects it in a shareable `?thread=` deep link.
      await expect(bobPage).toHaveURL(
        `${app.baseUrl}/channels/${channelSlug}?thread=${kickoffId}`,
      );
      await bobThread.getByRole("button", { name: "Close thread" }).click();
      await expect(threadRegion(bobPage)).toHaveCount(0);
      await expect(bobPage).toHaveURL(`${app.baseUrl}/channels/${channelSlug}`);

      // 6. Reaction: add, counts/who-reacted, live cross-context sync, and remove.
      const adminBobItem = itemById(adminPage, channelSlug, bobRootId);
      await adminBobItem.hover();
      await adminBobItem.getByTestId("reaction-add-button").click();
      const picker = adminBobItem.getByRole("dialog", { name: "Choose a reaction emoji" });
      await expect(picker).toBeVisible();
      await picker.getByRole("button", { name: "React with 😀", exact: true }).click();
      const adminChip = reactionChip(adminBobItem, "😀");
      await expect(adminChip).toHaveAttribute("data-count", "1");
      await expect(adminChip).toHaveAttribute("aria-pressed", "true");

      const bobBobItem = itemById(bobPage, channelSlug, bobRootId);
      const bobChip = reactionChip(bobBobItem, "😀");
      await expect(bobChip).toHaveAttribute("data-count", "1");
      await expect(bobChip).toHaveAttribute("aria-pressed", "false");
      await expect(bobChip).toHaveAttribute(
        "title",
        `Reacted by ${adminDisplayName} (@${adminHandle})`,
      );
      // Bob adds his own Reaction by clicking the chip: count 2 in both contexts.
      await bobChip.click();
      await expect(adminChip).toHaveAttribute("data-count", "2");
      await expect(bobChip).toHaveAttribute("data-count", "2");
      await expect(adminChip).toHaveAttribute("aria-pressed", "true");
      await expect(bobChip).toHaveAttribute("aria-pressed", "true");
      await expect(adminChip).toHaveAccessibleName(/😀 reaction, 2 people/);
      // Admin removes their own Reaction; Bob's remains with updated who-reacted.
      await adminChip.click();
      await expect(adminChip).toHaveAttribute("data-count", "1");
      await expect(adminChip).toHaveAttribute("aria-pressed", "false");
      await expect(adminChip).toHaveAttribute(
        "title",
        `Reacted by ${bobDisplayName} (@${bobHandle})`,
      );
      await expect(bobChip).toHaveAttribute("data-count", "1");
      await expect(bobChip).toHaveAttribute("aria-pressed", "true");
      await bobChip.click();
      await expect(adminBobItem.getByTestId("reaction-chip")).toHaveCount(0);
      await expect(bobBobItem.getByTestId("reaction-chip")).toHaveCount(0);

      // 7. Private Channel boundary sanity: Bob creates a private Channel that
      //    Admin cannot discover, open, read, or receive Mentions from.
      await channelsNav(bobPage).getByRole("link", { name: "Browse channels" }).click();
      await bobPage.getByLabel("Channel name").fill(privateSlug);
      await bobPage.getByRole("radio", { name: /Private/ }).check();
      await bobPage.getByRole("button", { name: "Create Channel" }).click();
      await expect(bobPage).toHaveURL(`${app.baseUrl}/channels/${privateSlug}`);
      await expect(
        bobPage.getByRole("main").getByRole("heading", { level: 2, name: `#${privateSlug}` }),
      ).toBeVisible();
      await expect(bobPage.getByRole("main").getByText("Private", { exact: true })).toBeVisible();
      await timeline(bobPage, privateSlug)
        .getByLabel("Message text")
        .fill(`Private note for @${adminHandle}`);
      await timeline(bobPage, privateSlug).getByRole("button", { name: "Send" }).click();
      const privateItem = messageItems(bobPage, privateSlug).filter({ hasText: "Private note for" });
      await expect(privateItem).toHaveCount(1);
      // Admin is not a member, so their Handle stays plain text with no Mention chip.
      await expect(privateItem.getByTestId("mention-chip")).toHaveCount(0);
      await expect(privateItem).toContainText(`@${adminHandle}`);

      await expect(
        channelsNav(adminPage).getByRole("link", { name: `#${privateSlug}` }),
      ).toHaveCount(0);
      await adminPage.goto(`${app.baseUrl}/channels/${privateSlug}`);
      await expect(
        adminPage.getByRole("main").getByRole("heading", { name: "Channel unavailable" }),
      ).toBeVisible();
      expect(await adminPage.content()).not.toContain("Private note for");
      await mentionsLink(adminPage).click();
      await expect(adminPage).toHaveURL(`${app.baseUrl}/mentions`);
      await expect(adminPage.getByText("No mentions yet")).toBeVisible();
      await channelsNav(adminPage).getByRole("link", { name: `#${channelSlug}` }).click();
      await expect(adminPage).toHaveURL(`${app.baseUrl}/channels/${channelSlug}`);
      await waitForRealtimeConnected(adminPage);

      // Bob moves to #general so new activity in #release-room is unread.
      await channelsNav(bobPage).getByRole("link", { name: "#general" }).click();
      await expect(
        bobPage.getByRole("main").getByRole("heading", { level: 2, name: "#general" }),
      ).toBeVisible();

      // 8. Direct @handle Mention via composer autocomplete + Markdown, unread
      //    indicators, the Mentions view, and Conversation/Thread deep links.
      const adminRoomTimeline = timeline(adminPage, channelSlug);
      const adminMentionTextarea = adminRoomTimeline.getByLabel("Message text");
      await adminMentionTextarea.click();
      await adminMentionTextarea.pressSequentially("Release check for @bo");
      const channelSuggestions = mentionListbox(adminRoomTimeline);
      await expect(channelSuggestions).toBeVisible();
      await expect(
        channelSuggestions.getByRole("option").filter({ hasText: `@${bobHandle}` }),
      ).toHaveCount(1);
      await channelSuggestions.getByRole("option").filter({ hasText: `@${bobHandle}` }).click();
      await expect(adminMentionTextarea).toHaveValue(`Release check for @${bobHandle} `);
      await adminMentionTextarea.pressSequentially("please review **the release**");
      await adminRoomTimeline.getByRole("button", { name: "Send" }).click();
      const adminMentionRoot = messageItems(adminPage, channelSlug).filter({
        hasText: "Release check for",
      });
      await expect(adminMentionRoot).toHaveCount(1);
      await expect(adminMentionRoot).toHaveAttribute("data-message-state", "sent");
      const mentionRootId = await messageIdOf(adminMentionRoot);
      await expect(adminMentionRoot.getByTestId("mention-chip")).toHaveText(`@${bobHandle}`);
      await expect(adminMentionRoot.locator("strong")).toHaveText("the release");

      const bobRoomEntry = channelSidebarEntry(bobPage, channelSlug);
      await expect(bobRoomEntry.getByTestId("conversation-unread-badge")).toHaveAttribute(
        "data-unread-count",
        "1",
      );
      await expect(bobRoomEntry.getByTestId("conversation-mention-badge")).toHaveAttribute(
        "data-unread-mention-count",
        "1",
      );
      await expect(bobRoomEntry.getByTestId("conversation-mention-badge")).toHaveText("@ 1");
      await expect(mentionsNav(bobPage).getByTestId("mentions-nav-badge")).toHaveAttribute(
        "data-unread-mention-count",
        "1",
      );

      // A Thread Reply Mention makes Bob a Thread participant and arrives live:
      // the root shows one unread reply while the Conversation unread count stays 1.
      await adminKickoff.getByTestId("thread-reply-count").click();
      const adminThreadAgain = threadRegion(adminPage);
      await expect(adminThreadAgain).toBeVisible();
      const adminReplyTextarea = adminThreadAgain.getByLabel("Reply text");
      await adminReplyTextarea.click();
      await adminReplyTextarea.pressSequentially("Thread follow-up for @bo");
      const threadSuggestions = mentionListbox(adminThreadAgain);
      await expect(threadSuggestions).toBeVisible();
      await expect(
        threadSuggestions.getByRole("option").filter({ hasText: `@${bobHandle}` }),
      ).toHaveCount(1);
      // Enter selects the suggestion without sending the Reply.
      await adminReplyTextarea.press("Enter");
      await expect(threadSuggestions).toHaveCount(0);
      await expect(adminReplyTextarea).toHaveValue(`Thread follow-up for @${bobHandle} `);
      await adminReplyTextarea.pressSequentially("please confirm");
      await adminThreadAgain.getByRole("button", { name: "Send reply" }).click();
      const adminMentionReply = threadReplies(adminPage).filter({
        hasText: "Thread follow-up for",
      });
      await expect(adminMentionReply).toHaveCount(1);
      await expect(adminMentionReply).toHaveAttribute("data-message-state", "sent");
      const mentionReplyId = await messageIdOf(adminMentionReply);
      await expect(adminMentionReply.getByTestId("mention-chip")).toHaveText(`@${bobHandle}`);

      await expect(bobRoomEntry.getByTestId("conversation-mention-badge")).toHaveAttribute(
        "data-unread-mention-count",
        "2",
      );
      await expect(bobRoomEntry.getByTestId("conversation-unread-badge")).toHaveAttribute(
        "data-unread-count",
        "1",
      );
      await expect(mentionsNav(bobPage).getByTestId("mentions-nav-badge")).toHaveAttribute(
        "data-unread-mention-count",
        "2",
      );

      // The Mentions view lists direct Mentions newest-first with Context links.
      await mentionsLink(bobPage).click();
      await expect(bobPage).toHaveURL(`${app.baseUrl}/mentions`);
      await expect(
        bobPage.getByRole("main").getByRole("heading", { level: 2, name: "Mentions" }),
      ).toBeVisible();
      await expect(mentionItems(bobPage)).toHaveCount(2);
      const replyMentionItem = bobPage.locator(
        `[data-testid="mention-item"][data-message-id="${mentionReplyId}"]`,
      );
      const rootMentionItem = bobPage.locator(
        `[data-testid="mention-item"][data-message-id="${mentionRootId}"]`,
      );
      await expect(replyMentionItem).toHaveAttribute("data-message-id", mentionReplyId);
      await expect(replyMentionItem).toHaveAttribute("data-unread", "true");
      await expect(replyMentionItem.getByTestId("mention-read-state")).toHaveText("Unread");
      await expect(replyMentionItem.getByTestId("mention-chip")).toHaveText(`@${bobHandle}`);
      await expect(replyMentionItem.getByTestId("mention-conversation-link")).toHaveText(
        `#${channelSlug}`,
      );
      await expect(replyMentionItem.getByTestId("mention-thread-context")).toContainText(
        "Replying in Thread",
      );
      await expect(replyMentionItem.getByTestId("mention-open-link")).toHaveText(
        `Open thread in #${channelSlug}`,
      );
      await expect(rootMentionItem).toHaveAttribute("data-message-id", mentionRootId);
      await expect(rootMentionItem).toHaveAttribute("data-unread", "true");
      await expect(rootMentionItem.getByTestId("mention-chip")).toHaveText(`@${bobHandle}`);
      await expect(rootMentionItem.getByTestId("mention-body").locator("strong")).toHaveText(
        "the release",
      );
      await expect(rootMentionItem.getByTestId("mention-conversation-link")).toHaveText(
        `#${channelSlug}`,
      );
      await expect(rootMentionItem.getByTestId("mention-open-link")).toHaveText(
        `Open in #${channelSlug}`,
      );
      await expect(rootMentionItem.getByTestId("mention-thread-context")).toHaveCount(0);

      // Opening the root Mention's Conversation clears its unread Mention and
      // the Conversation unread badge; the Reply Mention stays unread and the
      // Thread root shows one unread reply.
      await rootMentionItem.getByTestId("mention-open-link").click();
      await expect(bobPage).toHaveURL(
        new RegExp(`^${app.baseUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/channels/${channelSlug}\\?message=\\d+$`),
      );
      const bobMentionRoot = itemById(bobPage, channelSlug, mentionRootId);
      await expect(bobMentionRoot).toBeVisible();
      await expect(bobMentionRoot.getByTestId("mention-chip")).toHaveText(`@${bobHandle}`);
      await expect(bobMentionRoot.locator("strong")).toHaveText("the release");
      await expect(bobRoomEntry.getByTestId("conversation-unread-badge")).toHaveCount(0);
      await expect(bobRoomEntry.getByTestId("conversation-mention-badge")).toHaveAttribute(
        "data-unread-mention-count",
        "1",
      );
      await expect(mentionsNav(bobPage).getByTestId("mentions-nav-badge")).toHaveAttribute(
        "data-unread-mention-count",
        "1",
      );
      const bobKickoffWithMentions = itemById(bobPage, channelSlug, kickoffId);
      await expect(bobKickoffWithMentions.getByTestId("thread-reply-count")).toHaveText(
        "2 replies",
      );
      await expect(bobKickoffWithMentions.getByTestId("thread-unread-indicator")).toHaveText(
        "1 unread reply",
      );

      await mentionsLink(bobPage).click();
      await expect(bobPage).toHaveURL(`${app.baseUrl}/mentions`);
      await expect(mentionItems(bobPage)).toHaveCount(2);
      await expect(rootMentionItem).toHaveAttribute("data-unread", "false");
      await expect(rootMentionItem.getByTestId("mention-read-state")).toHaveText("Read");
      await expect(replyMentionItem).toHaveAttribute("data-unread", "true");

      // Opening the Reply Mention deep-links directly to the Thread, clears the
      // Reply Mention and all badges, and closes with a clean URL.
      await replyMentionItem.getByTestId("mention-open-link").click();
      await expect(bobPage).toHaveURL(
        `${app.baseUrl}/channels/${channelSlug}?thread=${kickoffId}&reply=${mentionReplyId}`,
      );
      const deepLinkedThread = threadRegion(bobPage);
      await expect(deepLinkedThread).toBeVisible();
      await expect(
        deepLinkedThread.getByText("Live kickoff from Admin", { exact: true }),
      ).toBeVisible();
      await expect(threadReplies(bobPage)).toHaveCount(2);
      await expect(
        deepLinkedThread.getByText("Thread follow-up for", { exact: false }),
      ).toBeVisible();
      await expect(bobRoomEntry.getByTestId("conversation-mention-badge")).toHaveCount(0);
      await expect(mentionsNav(bobPage).getByTestId("mentions-nav-badge")).toHaveCount(0);
      await expect(
        itemById(bobPage, channelSlug, kickoffId).getByTestId("thread-unread-indicator"),
      ).toHaveCount(0);
      await deepLinkedThread.getByRole("button", { name: "Close thread" }).click();
      await expect(threadRegion(bobPage)).toHaveCount(0);
      await expect(bobPage).toHaveURL(`${app.baseUrl}/channels/${channelSlug}`);
      await bobPage.reload();
      await expect(
        bobPage.getByRole("main").getByRole("heading", { level: 2, name: `#${channelSlug}` }),
      ).toBeVisible();
      await expect(threadRegion(bobPage)).toHaveCount(0);
      await waitForRealtimeConnected(bobPage);
      await mentionsLink(bobPage).click();
      await expect(mentionItems(bobPage)).toHaveCount(2);
      for (const item of [mentionItems(bobPage).first(), mentionItems(bobPage).last()]) {
        await expect(item).toHaveAttribute("data-unread", "false");
        await expect(item.getByTestId("mention-read-state")).toHaveText("Read");
      }
      await channelsNav(bobPage).getByRole("link", { name: `#${channelSlug}` }).click();
      await expect(bobPage).toHaveURL(`${app.baseUrl}/channels/${channelSlug}`);

      // 9. Attachment upload and download for an image and a non-image file:
      //    inline preview, download cards, original filenames, and exact bytes.
      await timeline(adminPage, channelSlug)
        .getByLabel("Attach files")
        .setInputFiles([
          { name: "release-pixel.png", mimeType: "image/png", buffer: PNG_BYTES },
          { name: "release-notes.txt", mimeType: "text/plain", buffer: RELEASE_FILE_BYTES },
        ]);
      for (const filename of ["release-pixel.png", "release-notes.txt"]) {
        await expect(
          timeline(adminPage, channelSlug).locator(
            `[data-testid="attachment-draft"][data-attachment-name="${filename}"]`,
          ),
        ).toHaveAttribute("data-attachment-state", "uploaded");
      }
      await timeline(adminPage, channelSlug)
        .getByLabel("Message text")
        .fill("Release artifacts attached");
      await timeline(adminPage, channelSlug).getByRole("button", { name: "Send" }).click();

      const artifactItem = messageItems(bobPage, channelSlug).filter({
        hasText: "Release artifacts attached",
      });
      await expect(artifactItem).toHaveCount(1);
      await expect(artifactItem).toHaveAttribute("data-message-state", "sent");
      const imagePreview = artifactItem.getByTestId("attachment-image");
      await expect(imagePreview).toHaveAttribute("data-preview-state", "loaded");
      await expect(
        imagePreview.getByRole("img", { name: "Preview of release-pixel.png" }),
      ).toBeVisible();
      const fileCard = artifactItem.getByTestId("attachment-download-card");
      await expect(fileCard).toContainText("release-notes.txt");

      const [fileDownload] = await Promise.all([
        bobPage.waitForEvent("download"),
        fileCard.click(),
      ]);
      expect(fileDownload.suggestedFilename()).toBe("release-notes.txt");
      const fileDownloadPath = await fileDownload.path();
      expect(fileDownloadPath).not.toBeNull();
      expect((await readFile(fileDownloadPath ?? "")).equals(RELEASE_FILE_BYTES)).toBe(true);

      const [imageDownload] = await Promise.all([
        bobPage.waitForEvent("download"),
        artifactItem.getByRole("link", { name: "Download release-pixel.png" }).click(),
      ]);
      expect(imageDownload.suggestedFilename()).toBe("release-pixel.png");
      const imageDownloadPath = await imageDownload.path();
      expect(imageDownloadPath).not.toBeNull();
      expect((await readFile(imageDownloadPath ?? "")).equals(RELEASE_PNG_BYTES)).toBe(true);

      // 10. Responsive check: mobile width keeps the shell, composer, and live
      //     sending usable with no horizontal overflow.
      await bobPage.setViewportSize({ width: 390, height: 844 });
      await expectSignedInIdentity(bobPage, bobDisplayName, bobHandle, "Member");
      await expect(
        bobPage.getByRole("main").getByRole("heading", { level: 2, name: `#${channelSlug}` }),
      ).toBeVisible();
      const mobileComposer = timeline(bobPage, channelSlug).getByLabel("Message text");
      await expect(mobileComposer).toBeVisible();
      await expect(mobileComposer).toBeEnabled();
      expect(await horizontalOverflow(bobPage), "Channel view should not overflow horizontally").toBeLessThanOrEqual(1);
      await mobileComposer.fill("Mobile composer check from Bob");
      await timeline(bobPage, channelSlug).getByRole("button", { name: "Send" }).click();
      await expect(
        messageItems(bobPage, channelSlug).filter({ hasText: "Mobile composer check from Bob" }),
      ).toHaveCount(1);
      await expect(
        messageItems(adminPage, channelSlug).filter({ hasText: "Mobile composer check from Bob" }),
      ).toHaveCount(1);
      expect(await horizontalOverflow(bobPage), "Channel view should not overflow after sending").toBeLessThanOrEqual(1);

      expectNoBrowserErrors([
        { name: "Admin page", monitor: adminMonitor },
        { name: "Bob page", monitor: bobMonitor },
      ]);
    } finally {
      await Promise.all([adminContext.close(), bobContext.close()]);
    }
  });
});

test("keeps DM parity and Thread deep links working on /dm/:id and / with Mentions, unread state, history, and reload", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  await withApp(async (app) => {
    const workspaceName = "Release DM Deep Link Workspace";
    const adminEmail = "release-dm-admin@example.test";
    const adminPassword = uniquePassword("release-dm-admin");
    const setup = await completeFirstRunSetup(app, {
      workspaceName,
      email: adminEmail,
      handle: "release-dm-admin",
      displayName: "Release DM Admin",
      password: adminPassword,
    });
    expect(setup.response.status).toBe(201);
    const generalId = setup.response.json<{ generalChannel: { id: string } }>().generalChannel.id;
    const bob = await joinViaInvite(app, setup.client, {
      email: "bob-release-dm@example.test",
      handle: "bob-release-dm",
      displayName: "Bob Release DM",
      password: uniquePassword("bob-release-dm"),
    });
    const bobUserId = bob.response.json<{ user: { id: string } }>().user.id;

    // Seed a #general Thread Reply Mention and a DM root + Reply Mention while
    // Bob is away, so both Conversation and Thread unread/mention state exists.
    const generalRoot = await sendMessage(setup.client, generalId, {
      body: "General root for the deep link",
    });
    const generalReply = await sendReply(setup.client, generalId, generalRoot.message.id, {
      body: "General thread ping for @bob-release-dm",
    });
    const dm = await sendDirectMessage(setup.client, bobUserId, {
      body: "DM kickoff for @bob-release-dm",
    });
    const dmReply = await sendReply(setup.client, dm.conversation.id, dm.message.id, {
      body: "DM thread follow-up for @bob-release-dm",
    });
    expect(dmReply.message.id).not.toBe(dm.message.id);

    const bobContext: BrowserContext = await browser.newContext();
    const page = await bobContext.newPage();
    const monitor = monitorPage(page, app, [401]);
    try {
      await signInThroughUi(page, app, bob.email, bob.password);
      await waitForRealtimeConnected(page);
      // Landing on / (home = #general) reads the general root; the Reply Mention
      // stays unread because its Thread was not opened.
      await expect(
        page.getByRole("main").getByRole("heading", { level: 2, name: "#general" }),
      ).toBeVisible();

      const dmEntry = dmSidebarEntry(page, dm.conversation.id);
      await expect(dmEntry.getByTestId("conversation-unread-badge")).toHaveAttribute(
        "data-unread-count",
        "1",
      );
      await expect(dmEntry.getByTestId("conversation-mention-badge")).toHaveAttribute(
        "data-unread-mention-count",
        "2",
      );
      await expect(dmEntry.getByTestId("conversation-mention-badge")).toHaveText("@ 2");
      await expect(mentionsNav(page).getByTestId("mentions-nav-badge")).toHaveAttribute(
        "data-unread-mention-count",
        "3",
      );
      const generalRootItem = messageItems(page, "general").filter({
        hasText: "General root for the deep link",
      });
      await expect(generalRootItem).toHaveCount(1);
      await expect(generalRootItem.getByTestId("thread-reply-count")).toHaveText("1 reply");
      await expect(generalRootItem.getByTestId("thread-unread-indicator")).toHaveText(
        "1 unread reply",
      );

      // The Mentions view lists DM and #general Thread Reply Mentions with
      // Conversation and Thread context.
      await mentionsLink(page).click();
      await expect(page).toHaveURL(`${app.baseUrl}/mentions`);
      await expect(mentionItems(page)).toHaveCount(3);
      const dmReplyItem = page.locator(
        `[data-testid="mention-item"][data-message-id="${dmReply.message.id}"]`,
      );
      const dmRootItem = page.locator(
        `[data-testid="mention-item"][data-message-id="${dm.message.id}"]`,
      );
      const generalReplyItem = page.locator(
        `[data-testid="mention-item"][data-message-id="${generalReply.message.id}"]`,
      );
      await expect(dmReplyItem).toHaveCount(1);
      await expect(dmRootItem).toHaveCount(1);
      await expect(generalReplyItem).toHaveCount(1);
      await expect(dmReplyItem).toHaveAttribute("data-message-id", dmReply.message.id);
      await expect(dmReplyItem).toHaveAttribute("data-unread", "true");
      await expect(dmReplyItem.getByTestId("mention-conversation-link")).toHaveText(
        "Direct message with Release DM Admin",
      );
      await expect(dmReplyItem.getByTestId("mention-open-link")).toHaveText(
        "Open thread in direct message with Release DM Admin",
      );
      await expect(dmReplyItem.getByTestId("mention-thread-context")).toContainText(
        "Replying in Thread",
      );
      await expect(dmRootItem.getByTestId("mention-conversation-link")).toHaveText(
        "Direct message with Release DM Admin",
      );
      await expect(dmRootItem.getByTestId("mention-open-link")).toHaveText(
        "Open in direct message with Release DM Admin",
      );
      await expect(dmRootItem.getByTestId("mention-thread-context")).toHaveCount(0);
      await expect(generalReplyItem.getByTestId("mention-conversation-link")).toHaveText(
        "#general",
      );
      await expect(generalReplyItem.getByTestId("mention-open-link")).toHaveText(
        "Open thread in #general",
      );

      // DM Reply Mention opens the DM Thread deep link and clears both DM
      // Mentions; the #general Reply Mention stays unread.
      await dmReplyItem.getByTestId("mention-open-link").click();
      await expect(page).toHaveURL(
        `${app.baseUrl}/dm/${dm.conversation.id}?thread=${dm.message.id}&reply=${dmReply.message.id}`,
      );
      await expect(
        page.getByRole("main").getByRole("heading", { level: 2, name: "Release DM Admin" }),
      ).toBeVisible();
      const dmThread = threadRegion(page);
      await expect(dmThread).toBeVisible();
      await expect(dmThread.getByText("DM kickoff for @bob-release-dm", { exact: true })).toBeVisible();
      await expect(threadReplies(page)).toHaveCount(1);
      await expect(
        dmThread.getByText("DM thread follow-up for @bob-release-dm", { exact: true }),
      ).toBeVisible();
      await expect(dmEntry.getByTestId("conversation-unread-badge")).toHaveCount(0);
      await expect(dmEntry.getByTestId("conversation-mention-badge")).toHaveCount(0);
      await expect(mentionsNav(page).getByTestId("mentions-nav-badge")).toHaveAttribute(
        "data-unread-mention-count",
        "1",
      );

      // Closing the deep-linked Thread clears the query; reload keeps it closed.
      await dmThread.getByRole("button", { name: "Close thread" }).click();
      await expect(page).toHaveURL(`${app.baseUrl}/dm/${dm.conversation.id}`);
      await expect(threadRegion(page)).toHaveCount(0);
      await page.reload();
      await expect(
        page.getByRole("main").getByRole("heading", { level: 2, name: "Release DM Admin" }),
      ).toBeVisible();
      await expect(threadRegion(page)).toHaveCount(0);
      await waitForRealtimeConnected(page);

      // Opening a Thread normally writes the deep link and browser Back/Forward
      // restores the open/closed Thread context.
      const dmRootItemOnPage = page
        .getByRole("region", { name: "Messages with Release DM Admin" })
        .locator(`li[data-message-id="${dm.message.id}"]`);
      await dmRootItemOnPage.getByTestId("thread-reply-count").click();
      await expect(page).toHaveURL(
        `${app.baseUrl}/dm/${dm.conversation.id}?thread=${dm.message.id}`,
      );
      await expect(threadRegion(page)).toBeVisible();
      await page.goBack();
      await expect(page).toHaveURL(`${app.baseUrl}/dm/${dm.conversation.id}`);
      await expect(threadRegion(page)).toHaveCount(0);
      await page.goForward();
      await expect(page).toHaveURL(
        `${app.baseUrl}/dm/${dm.conversation.id}?thread=${dm.message.id}`,
      );
      await expect(threadRegion(page)).toBeVisible();
      await threadRegion(page).getByRole("button", { name: "Close thread" }).click();
      await expect(page).toHaveURL(`${app.baseUrl}/dm/${dm.conversation.id}`);

      // A fresh direct load of the DM Thread deep link opens the DM and Thread.
      await page.goto(`${app.baseUrl}/dm/${dm.conversation.id}?thread=${dm.message.id}`);
      await expect(
        page.getByRole("main").getByRole("heading", { level: 2, name: "Release DM Admin" }),
      ).toBeVisible();
      await expect(threadRegion(page)).toBeVisible();
      await expect(threadReplies(page)).toHaveCount(1);
      await expect(
        threadRegion(page).getByText("DM thread follow-up for @bob-release-dm", { exact: true }),
      ).toBeVisible();

      // The #general Reply Mention deep-links to the home route (`/?thread=`),
      // opens in #general, and clears the last unread Mention.
      await mentionsLink(page).click();
      await expect(page).toHaveURL(`${app.baseUrl}/mentions`);
      await expect(mentionItems(page)).toHaveCount(3);
      for (const item of [dmReplyItem, dmRootItem]) {
        await expect(item).toHaveAttribute("data-unread", "false");
      }
      await expect(generalReplyItem).toHaveAttribute("data-unread", "true");
      const generalDeepLinkHref = await generalReplyItem
        .getByTestId("mention-open-link")
        .getAttribute("href");
      expect(generalDeepLinkHref).toBe(
        `/?thread=${encodeURIComponent(generalRoot.message.id)}&reply=${encodeURIComponent(generalReply.message.id)}`,
      );
      // The Thread's own read. #general itself was read before, so it may need no request.
      const generalReadDone = page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          response
            .url()
            .endsWith(`/api/conversations/${generalId}/threads/${generalRoot.message.id}/read`),
      );
      await generalReplyItem.getByTestId("mention-open-link").click();
      await expect(page).toHaveURL(
        `${app.baseUrl}/?thread=${generalRoot.message.id}&reply=${generalReply.message.id}`,
      );
      await generalReadDone;
      await expect(
        page.getByRole("main").getByRole("heading", { level: 2, name: "#general" }),
      ).toBeVisible();
      const generalThread = threadRegion(page);
      await expect(generalThread).toBeVisible();
      await expect(
        generalThread.getByText("General root for the deep link", { exact: true }),
      ).toBeVisible();
      await expect(
        generalThread.getByText("General thread ping for @bob-release-dm", { exact: true }),
      ).toBeVisible();
      await expect(mentionsNav(page).getByTestId("mentions-nav-badge")).toHaveCount(0);
      await expect(generalRootItem.getByTestId("thread-unread-indicator")).toHaveCount(0);

      // A fresh load of `/?thread=` keeps the Thread open; closing it clears the
      // query and a reload stays on the Conversation.
      await page.reload();
      await expect(page).toHaveURL(
        `${app.baseUrl}/?thread=${generalRoot.message.id}&reply=${generalReply.message.id}`,
      );
      await expect(threadRegion(page)).toBeVisible();
      await waitForRealtimeConnected(page);
      await threadRegion(page).getByRole("button", { name: "Close thread" }).click();
      await expect(page).toHaveURL(`${app.baseUrl}/`);
      await expect(threadRegion(page)).toHaveCount(0);
      await page.reload();
      await expect(
        page.getByRole("main").getByRole("heading", { level: 2, name: "#general" }),
      ).toBeVisible();
      await expect(threadRegion(page)).toHaveCount(0);
      await mentionsLink(page).click();
      await expect(mentionItems(page)).toHaveCount(3);
      for (const item of [mentionItems(page).first(), mentionItems(page).nth(1), mentionItems(page).last()]) {
        await expect(item).toHaveAttribute("data-unread", "false");
        await expect(item.getByTestId("mention-read-state")).toHaveText("Read");
      }

      expectNoBrowserErrors([{ name: "Bob page", monitor }]);
    } finally {
      await bobContext.close();
    }
  });
});

test("reconciles edits, deletes, Reactions, reads, and Mentions after a reconnect while offline", async ({
  browser,
}) => {
  test.setTimeout(150_000);
  const dataDir = await mkdtemp(path.join(tmpdir(), "confab-release-reconnect-"));
  let app: RunningApp | undefined;
  let bobContext: BrowserContext | undefined;
  try {
    app = await startApp({ dataDir });
    const port = app.port;
    const workspaceName = "Release Reconnect Workspace";
    const adminEmail = "release-reconnect-admin@example.test";
    const adminPassword = uniquePassword("release-reconnect-admin");
    const setup = await completeFirstRunSetup(app, {
      workspaceName,
      email: adminEmail,
      handle: "release-reconnect-admin",
      displayName: "Release Reconnect Admin",
      password: adminPassword,
    });
    expect(setup.response.status).toBe(201);
    const bob = await joinViaInvite(app, setup.client, {
      email: "bob-release-reconnect@example.test",
      handle: "bob-release-reconnect",
      displayName: "Bob Release Reconnect",
      password: uniquePassword("bob-release-reconnect"),
    });
    const room = await createChannel(setup.client, {
      slug: "release-reconnect",
      visibility: "public",
    });
    expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);

    // Pre-offline state: two unread roots in a Channel Bob is not viewing.
    const oldRoot = await sendMessage(setup.client, room.channel.id, {
      body: "Root before offline edit",
    });
    const deletedRoot = await sendMessage(setup.client, room.channel.id, {
      body: "Root deleted while offline",
    });

    bobContext = await browser.newContext();
    const page = await bobContext.newPage();
    const monitor = monitorPage(page, app, [401]);
    await signInThroughUi(page, app, bob.email, bob.password);
    await waitForRealtimeConnected(page);
    await expect(
      page.getByRole("main").getByRole("heading", { level: 2, name: "#general" }),
    ).toBeVisible();
    const roomEntry = page.locator(`li[data-conversation-id="${room.channel.id}"]`);
    await expect(roomEntry.getByTestId("conversation-unread-badge")).toHaveAttribute(
      "data-unread-count",
      "2",
    );

    // Force a realistic drop: stop workerd and keep the browser offline until
    // the new process is up so reconnect attempts cannot succeed early.
    await app.stop();
    await bobContext.setOffline(true);
    await expect(page.locator(".shell")).toHaveAttribute("data-realtime-status", "reconnecting", {
      timeout: 15_000,
    });
    app = await startApp({ dataDir, port });
    const adminClient = app.client({ jar: setup.client.jar });

    // While Bob is offline: a second Bob session reads up to the second root,
    // Admin edits one root, deletes the other, reacts, and mentions Bob in a
    // new root plus a Thread Reply on the edited root.
    const bobClient = app.client();
    const login = await bobClient.post("/api/auth/login", {
      json: { email: bob.email, password: bob.password },
    });
    expect(login.status).toBe(200);
    await markConversationRead(bobClient, room.channel.id, {
      sequence: deletedRoot.message.sequence,
    });
    await editMessage(adminClient, oldRoot.message.id, {
      body: "Root edited while offline",
    });
    await deleteMessage(adminClient, deletedRoot.message.id);
    await addReaction(adminClient, oldRoot.message.id, "😀");
    const missedMention = await sendMessage(adminClient, room.channel.id, {
      body: "Reconnect ping for @bob-release-reconnect",
    });
    const missedReply = await sendReply(adminClient, room.channel.id, oldRoot.message.id, {
      body: "Reconnect reply ping for @bob-release-reconnect",
    });

    await bobContext.setOffline(false);
    await expect(page.locator(".shell")).toHaveAttribute("data-realtime-status", "open", {
      timeout: 20_000,
    });
    // Network noise while the stack was down is expected; assert post-reconnect.
    monitor.failedRequests.length = 0;
    monitor.consoleErrors.length = 0;

    // Reconnect re-fetches Conversation summaries: the read made by the other
    // session is reconciled, the deleted root is not unread, and the missed
    // Mention + Reply Mention counts appear.
    await expect(roomEntry.getByTestId("conversation-unread-badge")).toHaveAttribute(
      "data-unread-count",
      "1",
      { timeout: 15_000 },
    );
    await expect(roomEntry.getByTestId("conversation-mention-badge")).toHaveAttribute(
      "data-unread-mention-count",
      "2",
    );
    await expect(mentionsNav(page).getByTestId("mentions-nav-badge")).toHaveAttribute(
      "data-unread-mention-count",
      "2",
    );

    // The Mentions view shows the missed root and Reply Mentions as unread.
    await mentionsLink(page).click();
    await expect(page).toHaveURL(`${app.baseUrl}/mentions`);
    await expect(mentionItems(page)).toHaveCount(2);
    const replyMentionItem = page.locator(
      `[data-testid="mention-item"][data-message-id="${missedReply.message.id}"]`,
    );
    const rootMentionItem = page.locator(
      `[data-testid="mention-item"][data-message-id="${missedMention.message.id}"]`,
    );
    await expect(replyMentionItem).toHaveCount(1);
    await expect(rootMentionItem).toHaveCount(1);
    await expect(replyMentionItem).toHaveAttribute("data-unread", "true");
    await expect(replyMentionItem.getByTestId("mention-open-link")).toHaveText(
      "Open thread in #release-reconnect",
    );
    await expect(rootMentionItem).toHaveAttribute("data-unread", "true");
    await expect(rootMentionItem.getByTestId("mention-open-link")).toHaveText(
      "Open in #release-reconnect",
    );

    // Opening the root Mention's Conversation fetches the missed edit, delete,
    // Reaction, mention, and Thread indicator in one authoritative timeline.
    await rootMentionItem.getByTestId("mention-open-link").click();
    await expect(page).toHaveURL(
      `${app.baseUrl}/channels/release-reconnect?message=${missedMention.message.sequence}`,
    );
    const oldRootItem = itemById(page, "release-reconnect", oldRoot.message.id);
    await expect(oldRootItem).toBeVisible();
    await expect(oldRootItem).toContainText("Root edited while offline");
    await expect(oldRootItem.getByTestId("message-edited")).toBeVisible();
    await expect(reactionChip(oldRootItem, "😀")).toHaveAttribute("data-count", "1");
    await expect(oldRootItem.getByTestId("thread-reply-count")).toHaveText("1 reply");
    await expect(oldRootItem.getByTestId("thread-unread-indicator")).toHaveText(
      "1 unread reply",
    );
    const deletedRootItem = itemById(page, "release-reconnect", deletedRoot.message.id);
    await expect(deletedRootItem).toHaveAttribute("data-tombstone", "true");
    await expect(deletedRootItem.getByTestId("message-tombstone")).toHaveText(
      "This message was deleted.",
    );
    const missedMentionItem = itemById(page, "release-reconnect", missedMention.message.id);
    await expect(missedMentionItem).toBeVisible();
    await expect(missedMentionItem.getByTestId("mention-chip")).toHaveText(
      "@bob-release-reconnect",
    );
    // Reading the Conversation clears the root Mention + unread badge, leaving
    // the Reply Mention and its Thread unread indicator.
    await expect(roomEntry.getByTestId("conversation-unread-badge")).toHaveCount(0);
    await expect(roomEntry.getByTestId("conversation-mention-badge")).toHaveAttribute(
      "data-unread-mention-count",
      "1",
    );
    await expect(mentionsNav(page).getByTestId("mentions-nav-badge")).toHaveAttribute(
      "data-unread-mention-count",
      "1",
    );

    // The missed Reply Mention deep-links to the Thread and clears all indicators.
    await mentionsLink(page).click();
    await expect(page).toHaveURL(`${app.baseUrl}/mentions`);
    await expect(mentionItems(page)).toHaveCount(2);
    await expect(replyMentionItem).toHaveAttribute("data-unread", "true");
    await replyMentionItem.getByTestId("mention-open-link").click();
    await expect(page).toHaveURL(
      `${app.baseUrl}/channels/release-reconnect?thread=${oldRoot.message.id}&reply=${missedReply.message.id}`,
    );
    await expect(threadRegion(page)).toBeVisible();
    await expect(threadReplies(page)).toHaveCount(1);
    await expect(
      threadRegion(page).getByText("Reconnect reply ping for @bob-release-reconnect", {
        exact: true,
      }),
    ).toBeVisible();
    await expect(roomEntry.getByTestId("conversation-mention-badge")).toHaveCount(0);
    await expect(mentionsNav(page).getByTestId("mentions-nav-badge")).toHaveCount(0);
    await expect(oldRootItem.getByTestId("thread-unread-indicator")).toHaveCount(0);

    expectNoBrowserErrors([{ name: "Bob page", monitor }]);
  } finally {
    await bobContext?.close();
    await app?.stop();
    await rm(dataDir, { recursive: true, force: true });
  }
});
