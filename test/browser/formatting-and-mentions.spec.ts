import { expect, test, type Locator, type Page } from "@playwright/test";

import {
  completeFirstRunSetup,
  createChannel,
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

const ADMIN_EMAIL = "format-browser-admin@example.test";
const ADMIN_HANDLE = "admin-mentions-browser";
const ADMIN_DISPLAY_NAME = "Admin Format Browser";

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

function dmItemById(page: Page, counterpartDisplayName: string, messageId: string) {
  return dmRegion(page, counterpartDisplayName).locator(
    `li[data-message-id="${messageId}"]`,
  );
}

function threadRegion(page: Page) {
  return page.getByRole("region", { name: "Thread", exact: true });
}

function threadItemById(page: Page, messageId: string) {
  return threadRegion(page).locator(`li[data-message-id="${messageId}"]`);
}

function mentionListbox(scope: Page | Locator) {
  return scope.getByRole("listbox", { name: "Mention suggestions" });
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
    await rootItem.hover();
    await rootItem.getByRole("button", { name: "Reply", exact: true }).click();
  }
  await expect(threadRegion(page)).toBeVisible();
}

interface SeededMember {
  client: HttpClient;
  userId: string;
  email: string;
  password: string;
  handle: string;
  displayName: string;
}

async function setupAdmin(app: RunningApp): Promise<{
  client: HttpClient;
  userId: string;
  password: string;
}> {
  const password = uniquePassword("format-browser-admin");
  const setup = await completeFirstRunSetup(app, {
    workspaceName: "Formatting Browser Workspace",
    email: ADMIN_EMAIL,
    handle: ADMIN_HANDLE,
    displayName: ADMIN_DISPLAY_NAME,
    password,
  });
  expect(setup.response.status).toBe(201);
  return {
    client: setup.client,
    userId: setup.response.json<{ user: { id: string } }>().user.id,
    password,
  };
}

async function seedMember(
  app: RunningApp,
  adminClient: HttpClient,
  label: string,
  handle?: string,
): Promise<SeededMember> {
  const memberHandle = handle ?? `${label}-mentions`;
  const displayName = `Member ${label}`;
  const joined = await joinViaInvite(app, adminClient, {
    email: `${label}-browser@example.test`,
    handle: memberHandle,
    displayName,
    password: uniquePassword(label),
  });
  return {
    client: joined.client,
    userId: joined.response.json<{ user: { id: string } }>().user.id,
    email: joined.email,
    password: joined.password,
    handle: memberHandle,
    displayName,
  };
}

test("renders the safe Markdown subset and never injects raw HTML, embeds, images, or unsafe links", async ({
  page,
}) => {
  await withApp(async (app) => {
    const admin = await setupAdmin(app);
    const room = await createChannel(admin.client, { slug: "format-room", visibility: "public" });

    const formatted = await sendMessage(admin.client, room.channel.id, {
      body: [
        "Hello **bold** and *italic* and ~~strike~~ and `inline code`.",
        "",
        "```ts",
        'const html = "<b>not bold</b>";',
        "```",
        "",
        "> quoted line with **strong**",
        "",
        "[docs](https://example.com/docs) and [mail](mailto:help@example.invalid)",
      ].join("\n"),
    });
    const unsafe = await sendMessage(admin.client, room.channel.id, {
      body: [
        '<script>window.__pwned = true</script>',
        '<img src="https://evil.example/pixel.png" onerror="window.__pwned = true">',
        '<iframe src="https://evil.example/embed"></iframe>',
        "[click](javascript:alert(1)) and [data](data:text/html,<script>alert(1)</script>) and [safe](https://example.com/safe)",
        "![image](https://evil.example/pic.png)",
      ].join("\n"),
    });
    const malformed = await sendMessage(admin.client, room.channel.id, {
      body: "**unclosed bold and [broken](https://example.com\nplain text line two",
    });

    const monitor = monitorPage(page, app, [401]);
    await signInThroughUi(page, app, ADMIN_EMAIL, admin.password);
    await waitForRealtimeConnected(page);
    await openChannel(page, "format-room");

    // Formatting renders as semantic elements with readable text.
    const formattedItem = itemById(page, "format-room", formatted.message.id);
    await expect(formattedItem).toBeVisible();
    await expect(formattedItem).toContainText("Hello bold and italic and strike and inline code.");
    await expect(formattedItem.locator("strong").first()).toHaveText("bold");
    await expect(formattedItem.locator("em")).toHaveText("italic");
    await expect(formattedItem.locator("del, s")).toHaveText("strike");
    await expect(formattedItem.getByTestId("markdown-inline-code")).toHaveText("inline code");
    const codeBlock = formattedItem.getByTestId("markdown-code-block");
    await expect(codeBlock).toBeVisible();
    await expect(codeBlock.locator("code")).toHaveText('const html = "<b>not bold</b>";');
    await expect(codeBlock.locator("b")).toHaveCount(0);
    await expect(formattedItem.getByTestId("markdown-blockquote")).toContainText(
      "quoted line with strong",
    );
    await expect(
      formattedItem.getByTestId("markdown-blockquote").locator("strong"),
    ).toHaveText("strong");

    // Safe links open safely; unsafe schemes and unsupported schemes are not links.
    const docsLink = formattedItem.getByRole("link", { name: "docs", exact: true });
    await expect(docsLink).toHaveAttribute("href", "https://example.com/docs");
    await expect(docsLink).toHaveAttribute("target", "_blank");
    await expect(docsLink).toHaveAttribute("rel", /noopener/);
    await expect(docsLink).toHaveAttribute("rel", /noreferrer/);
    const mailLink = formattedItem.getByRole("link", { name: "mail", exact: true });
    await expect(mailLink).toHaveAttribute("href", "mailto:help@example.invalid");

    // Raw HTML, scripts, embeds, images, and iframes appear only as inert text.
    const unsafeItem = itemById(page, "format-room", unsafe.message.id);
    await expect(unsafeItem).toBeVisible();
    await expect(
      unsafeItem.getByTestId("message-body").locator("script, img, iframe, embed, object, svg"),
    ).toHaveCount(0);
    const anchorHrefs = await unsafeItem
      .locator("a")
      .evaluateAll((elements) => elements.map((element) => element.getAttribute("href")));
    expect(anchorHrefs).toEqual(["https://example.com/safe"]);
    const safeLink = unsafeItem.getByRole("link", { name: "safe", exact: true });
    await expect(safeLink).toHaveAttribute("target", "_blank");
    await expect(safeLink).toHaveAttribute("rel", /noopener/);
    await expect(unsafeItem).toContainText('<script>window.__pwned = true</script>');
    await expect(unsafeItem).toContainText(
      '<img src="https://evil.example/pixel.png" onerror="window.__pwned = true">',
    );
    await expect(unsafeItem).toContainText('<iframe src="https://evil.example/embed"></iframe>');
    await expect(unsafeItem).toContainText("![image](https://evil.example/pic.png)");
    await expect(unsafeItem).toContainText("click");
    await expect(unsafeItem).toContainText("data");
    await expect(unsafeItem).not.toContainText("javascript:");
    await expect(unsafeItem).not.toContainText("data:text/html");
    // No injected handler ran and no dangerous element exists anywhere in main.
    expect(
      await page.evaluate(() => {
        const w = window as unknown as { __pwned?: boolean };
        return {
          pwned: w.__pwned === true,
          injectedElements: document.querySelectorAll(
            "main script, main img, main iframe, main embed, main object",
          ).length,
          // The Channel's own Messages and Projects tabs are the only in-app links here.
          dangerousLinks: Array.from(
            document.querySelectorAll("main a:not(nav.channel-tabs > a.channel-tab)"),
          ).filter((anchor) => {
            const href = anchor.getAttribute("href") ?? "";
            return !/^(https?:|mailto:)/i.test(href);
          }).length,
        };
      }),
    ).toEqual({ pwned: false, injectedElements: 0, dangerousLinks: 0 });
    expect(monitor.consoleErrors).toEqual([]);

    // Malformed markup stays readable literal text with no partial formatting.
    const malformedItem = itemById(page, "format-room", malformed.message.id);
    await expect(malformedItem).toContainText("**unclosed bold and [broken](https://example.com");
    await expect(malformedItem).toContainText("plain text line two");
    await expect(malformedItem.locator("strong")).toHaveCount(0);
    await expect(malformedItem.locator("a")).toHaveCount(0);

    // The rendered Markdown does not introduce horizontal overflow on mobile widths.
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(formattedItem).toBeVisible();
    expect(await horizontalOverflow(page)).toBeLessThanOrEqual(1);
    expect(monitor.externalRequests).toEqual([]);
  });
});

test("renders mention chips from structured Mentions and keeps unknown or non-member handles plain in Channels, DMs, and Threads", async ({
  page,
}) => {
  await withApp(async (app) => {
    const admin = await setupAdmin(app);
    const bob = await seedMember(app, admin.client, "bob");
    const carol = await seedMember(app, admin.client, "carol");
    const room = await createChannel(admin.client, { slug: "mention-chips", visibility: "public" });
    expect(
      (await admin.client.post(`/api/channels/${room.channel.id}/members`, {
        json: { userId: bob.userId },
      })).status,
    ).toBe(200);

    const root = await sendMessage(admin.client, room.channel.id, {
      body: "Hello @bob-mentions and @carol-mentions and @unknown-handle",
    });
    const reply = await sendReply(bob.client, room.channel.id, root.message.id, {
      body: "Reply for @admin-mentions-browser and @unknown-handle",
    });
    const dm = await sendDirectMessage(admin.client, bob.userId, {
      body: "DM **hi** @bob-mentions and @carol-mentions",
    });
    const dmReply = await sendReply(admin.client, dm.conversation.id, dm.message.id, {
      body: "DM reply @bob-mentions",
    });

    const monitor = monitorPage(page, app, [401]);
    await signInThroughUi(page, app, ADMIN_EMAIL, admin.password);
    await waitForRealtimeConnected(page);
    await openChannel(page, "mention-chips");

    // Channel root: bob resolves as a chip; non-member carol and unknown stay plain.
    const rootItem = itemById(page, "mention-chips", root.message.id);
    await expect(rootItem).toBeVisible();
    const rootChips = rootItem.getByTestId("mention-chip");
    await expect(rootChips).toHaveCount(1);
    await expect(rootChips).toHaveText("@bob-mentions");
    await expect(rootChips).toHaveAttribute("data-mention-handle", "bob-mentions");
    await expect(rootChips).toHaveAttribute("data-mention-user-id", bob.userId);
    await expect(rootChips).toHaveAttribute("title", new RegExp(bob.displayName));
    await expect(rootItem).toContainText("@carol-mentions");
    await expect(rootItem).toContainText("@unknown-handle");
    await expect(rootItem.locator('[data-mention-handle="carol-mentions"]')).toHaveCount(0);

    // Thread root and Reply render their own structured chips.
    await openThreadFromRoot(page, rootItem);
    const threadRoot = threadItemById(page, root.message.id);
    await expect(threadRoot.getByTestId("mention-chip")).toHaveCount(1);
    await expect(threadRoot.getByTestId("mention-chip")).toHaveText("@bob-mentions");
    const threadReply = threadItemById(page, reply.message.id);
    await expect(threadReply).toBeVisible();
    await expect(threadReply.getByTestId("mention-chip")).toHaveText(
      "@admin-mentions-browser",
    );
    await expect(threadReply).toContainText("@unknown-handle");
    await expect(threadReply.locator('[data-mention-handle="unknown-handle"]')).toHaveCount(0);

    // DM root: formatting and bob's chip work; non-participant carol stays plain.
    await directMessagesNav(page).getByRole("link", { name: /Member bob/ }).click();
    await expect(page).toHaveURL(new RegExp(`/dm/${dm.conversation.id}$`));
    const dmRootItem = dmItemById(page, "Member bob", dm.message.id);
    await expect(dmRootItem).toBeVisible();
    await expect(dmRootItem.locator("strong")).toHaveText("hi");
    const dmChips = dmRootItem.getByTestId("mention-chip");
    await expect(dmChips).toHaveCount(1);
    await expect(dmChips).toHaveText("@bob-mentions");
    await expect(dmChips).toHaveAttribute("data-mention-user-id", bob.userId);
    await expect(dmRootItem).toContainText("@carol-mentions");
    await expect(dmRootItem.locator('[data-mention-handle="carol-mentions"]')).toHaveCount(0);

    // DM Reply renders its own chip inside the Thread panel.
    await openThreadFromRoot(page, dmRootItem);
    const dmThreadReply = threadItemById(page, dmReply.message.id);
    await expect(dmThreadReply).toBeVisible();
    await expect(dmThreadReply.getByTestId("mention-chip")).toHaveText("@bob-mentions");
    expect(monitor.consoleErrors).toEqual([]);
    expect(await horizontalOverflow(page)).toBeLessThanOrEqual(1);
  });
});

test("updates mention chips on inline edit and live events and keeps Tombstones content-free", async ({
  page,
}) => {
  await withApp(async (app) => {
    const admin = await setupAdmin(app);
    const bob = await seedMember(app, admin.client, "bob");
    const room = await createChannel(admin.client, { slug: "mention-edits-browser", visibility: "public" });
    expect(
      (await admin.client.post(`/api/channels/${room.channel.id}/members`, {
        json: { userId: bob.userId },
      })).status,
    ).toBe(200);

    const root = await sendMessage(admin.client, room.channel.id, {
      body: "Edit me @bob-mentions",
    });
    const toDelete = await sendMessage(admin.client, room.channel.id, {
      body: "Delete me @bob-mentions",
    });

    const monitor = monitorPage(page, app, [401]);
    await signInThroughUi(page, app, ADMIN_EMAIL, admin.password);
    await waitForRealtimeConnected(page);
    await openChannel(page, "mention-edits-browser");

    const rootItem = itemById(page, "mention-edits-browser", root.message.id);
    await expect(rootItem).toBeVisible();
    await expect(rootItem.getByTestId("mention-chip")).toHaveText("@bob-mentions");

    // A live edit from another context reconciles the chip from structured data.
    await editMessage(admin.client, root.message.id, {
      body: "Live edited @admin-mentions-browser",
    });
    await expect(rootItem).toContainText("Live edited");
    await expect(rootItem.getByTestId("mention-chip")).toHaveCount(1);
    await expect(rootItem.getByTestId("mention-chip")).toHaveText("@admin-mentions-browser");
    await expect(rootItem.locator('[data-mention-handle="bob-mentions"]')).toHaveCount(0);

    // Inline edit in the browser adds a Mention; chips update from the response.
    await rootItem.hover();
    await rootItem.getByTestId("message-edit-button").click();
    const editForm = rootItem.locator("form.message-edit-form");
    const editTextarea = editForm.getByLabel("Edit message text");
    await editTextarea.fill("Browser edit @bob-mentions and @admin-mentions-browser");
    await editForm.getByRole("button", { name: "Save" }).click();
    await expect(rootItem).toContainText("Browser edit");
    await expect(rootItem.getByTestId("mention-chip")).toHaveCount(2);
    await expect(rootItem.locator('[data-mention-handle="bob-mentions"]')).toHaveText(
      "@bob-mentions",
    );
    await expect(
      rootItem.locator('[data-mention-handle="admin-mentions-browser"]'),
    ).toHaveText("@admin-mentions-browser");
    await expect(rootItem.getByTestId("message-edited")).toBeVisible();

    // A second inline edit removes all Mentions.
    await rootItem.hover();
    await rootItem.getByTestId("message-edit-button").click();
    await editForm.getByLabel("Edit message text").fill("Browser edit with no mentions");
    await editForm.getByRole("button", { name: "Save" }).click();
    await expect(rootItem).toContainText("Browser edit with no mentions");
    await expect(rootItem.getByTestId("mention-chip")).toHaveCount(0);

    // Deleting a Message clears its Mentions and renders a content-free Tombstone.
    const deleteItem = itemById(page, "mention-edits-browser", toDelete.message.id);
    await expect(deleteItem.getByTestId("mention-chip")).toHaveText("@bob-mentions");
    await deleteItem.hover();
    await deleteItem.getByTestId("message-delete-button").click();
    await deleteItem.getByRole("button", { name: "Confirm delete" }).click();
    await expect(deleteItem).toHaveAttribute("data-tombstone", "true");
    await expect(deleteItem.getByTestId("message-tombstone")).toHaveText(
      "This message was deleted.",
    );
    await expect(deleteItem.getByTestId("mention-chip")).toHaveCount(0);
    await expect(
      deleteItem.locator(".message-body--markdown, .markdown-paragraph, .mention-chip"),
    ).toHaveCount(0);
    await expect(deleteItem.getByTestId("message-edit-button")).toHaveCount(0);
    await expect(deleteItem.getByTestId("message-delete-button")).toHaveCount(0);
    await expect(deleteItem.getByTestId("thread-reply-button")).toHaveCount(0);
    // The live edited root keeps its normal edit and delete actions.
    await rootItem.hover();
    await expect(rootItem.getByTestId("message-edit-button")).toBeVisible();
    await expect(rootItem.getByTestId("message-delete-button")).toBeVisible();
    expect(monitor.consoleErrors).toEqual([]);
  });
});

test("offers accessible Handle autocomplete in Channel, DM, and Thread Reply composers and inserts plain-text mentions", async ({
  page,
}) => {
  await withApp(async (app) => {
    const admin = await setupAdmin(app);
    const bob = await seedMember(app, admin.client, "bob");
    await seedMember(app, admin.client, "carol");
    const room = await createChannel(admin.client, { slug: "mention-autocomplete", visibility: "public" });
    for (const userId of [bob.userId]) {
      expect(
        (await admin.client.post(`/api/channels/${room.channel.id}/members`, {
          json: { userId },
        })).status,
      ).toBe(200);
    }

    const monitor = monitorPage(page, app, [401]);
    await signInThroughUi(page, app, ADMIN_EMAIL, admin.password);
    await waitForRealtimeConnected(page);
    await openChannel(page, "mention-autocomplete");

    const channelTextarea = timeline(page, "mention-autocomplete").getByLabel("Message text");
    const channelListbox = mentionListbox(timeline(page, "mention-autocomplete"));

    // Typing "@" lists the words for the whole Channel, then its members, without
    // carol. A member is picked first, so that Enter can't alert everyone by accident.
    await channelTextarea.click();
    await channelTextarea.pressSequentially("Hi @");
    await expect(channelListbox).toBeVisible();
    await expect(channelTextarea).toHaveAttribute("aria-expanded", "true");
    await expect(channelTextarea).toHaveAttribute("aria-controls", "message-mention-listbox");
    const options = channelListbox.getByRole("option");
    await expect(options).toHaveCount(4);
    await expect(options.nth(0)).toContainText("@channel");
    await expect(options.nth(1)).toContainText("@here");
    await expect(options.nth(2)).toContainText("@admin-mentions-browser");
    await expect(options.nth(2)).toHaveAttribute("aria-selected", "true");
    await expect(options.nth(3)).toContainText("@bob-mentions");
    await expect(channelListbox).not.toContainText("@carol-mentions");

    // Keyboard: ArrowDown moves the active option, Enter inserts @handle + space.
    await channelTextarea.press("ArrowDown");
    await expect(options.nth(3)).toHaveAttribute("aria-selected", "true");
    await channelTextarea.press("Enter");
    await expect(channelListbox).toHaveCount(0);
    await expect(channelTextarea).toHaveValue("Hi @bob-mentions ");
    await expect(channelTextarea).toHaveAttribute("aria-expanded", "false");
    await expect(channelTextarea).toBeFocused();

    // Typing more text keeps the inserted Handle as plain text; Enter sends.
    await channelTextarea.pressSequentially("there");
    await channelTextarea.press("Enter");
    const sentItem = timeline(page, "mention-autocomplete")
      .getByRole("list", { name: "Messages" })
      .getByRole("listitem")
      .filter({ hasText: "Hi @bob-mentions there" });
    await expect(sentItem).toBeVisible();
    await expect(sentItem).toHaveAttribute("data-message-state", "sent");
    await expect(sentItem.getByTestId("mention-chip")).toHaveText("@bob-mentions");

    // Escape closes the menu without inserting; no match and non-member queries
    // show no suggestions.
    await channelTextarea.fill("@bo");
    await expect(channelListbox).toBeVisible();
    await channelTextarea.press("Escape");
    await expect(channelListbox).toHaveCount(0);
    await expect(channelTextarea).toHaveValue("@bo");
    await channelTextarea.fill("@ca");
    await expect(channelListbox).toHaveCount(0);
    await channelTextarea.fill("@he");
    await expect(options).toHaveCount(1);
    await expect(options.first()).toContainText("@here");
    await channelTextarea.fill("");

    // New DM composer: only the two DM participants are offered; selecting by
    // click inserts the Handle and sending creates the DM with a chip.
    await directMessagesNav(page).getByRole("link", { name: "New message" }).click();
    await expect(page).toHaveURL(`${app.baseUrl}/dm/new`);
    await page.getByRole("combobox", { name: "To" }).fill("bob");
    await page.getByRole("option", { name: /Member bob/ }).click();
    const newDmRegion = page.getByRole("region", { name: "New message to Member bob" });
    const newDmTextarea = newDmRegion.getByLabel("Message text");
    const newDmListbox = mentionListbox(newDmRegion);
    await newDmTextarea.click();
    await newDmTextarea.pressSequentially("@ca");
    await expect(newDmListbox).toHaveCount(0);
    await newDmTextarea.fill("DM @bo");
    await expect(newDmListbox).toBeVisible();
    const dmOptions = newDmListbox.getByRole("option");
    await expect(dmOptions).toHaveCount(1);
    await dmOptions.first().click();
    await expect(newDmTextarea).toHaveValue("DM @bob-mentions ");
    await newDmTextarea.pressSequentially("hello");
    await newDmRegion.getByRole("button", { name: "Send" }).click();
    await expect(page).toHaveURL((url) => /^\/dm\/cnv_[A-Za-z0-9_-]{16}$/.test(url.pathname));
    const dmItem = dmRegion(page, "Member bob")
      .getByRole("list", { name: "Messages" })
      .getByRole("listitem")
      .filter({ hasText: "DM @bob-mentions hello" });
    await expect(dmItem).toBeVisible();
    await expect(dmItem.getByTestId("mention-chip")).toHaveText("@bob-mentions");

    // Thread Reply composer: suggestions resolve against Channel membership and
    // selecting inserts the Handle into the Reply, which renders as a chip.
    await openChannel(page, "mention-autocomplete");
    await openThreadFromRoot(page, sentItem);
    const replyTextarea = threadRegion(page).getByLabel("Reply text");
    const threadListbox = mentionListbox(threadRegion(page));
    await replyTextarea.click();
    await replyTextarea.pressSequentially("Reply @bo");
    await expect(threadListbox).toBeVisible();
    await expect(threadListbox.getByRole("option")).toHaveCount(1);
    await expect(threadListbox.getByRole("option")).toContainText("@bob-mentions");
    // Escape closes the menu while preserving the plain text.
    await replyTextarea.press("Escape");
    await expect(threadListbox).toHaveCount(0);
    await expect(replyTextarea).toHaveValue("Reply @bo");
    // Re-open and select with Enter; the menu consumes that Enter while closed
    // Enter after later typing sends the Reply.
    await replyTextarea.fill("");
    await replyTextarea.pressSequentially("Reply @bo");
    await expect(threadListbox).toBeVisible();
    await replyTextarea.press("Enter");
    await expect(threadListbox).toHaveCount(0);
    await expect(replyTextarea).toHaveValue("Reply @bob-mentions ");
    await replyTextarea.pressSequentially("ping");
    await replyTextarea.press("Enter");
    const threadReplyItem = threadRegion(page)
      .getByRole("list", { name: "Replies" })
      .getByRole("listitem")
      .filter({ hasText: "Reply @bob-mentions ping" });
    await expect(threadReplyItem).toBeVisible();
    await expect(threadReplyItem.getByTestId("mention-chip")).toHaveText("@bob-mentions");

    // The sent Message source is plain text with the canonical @handle, and the
    // structured Mention persists across a reload.
    await page.reload();
    await openChannel(page, "mention-autocomplete");
    await waitForRealtimeConnected(page);
    const reloaded = timeline(page, "mention-autocomplete")
      .getByRole("list", { name: "Messages" })
      .getByRole("listitem")
      .filter({ hasText: "Hi @bob-mentions there" });
    await expect(reloaded).toBeVisible();
    await expect(reloaded.getByTestId("mention-chip")).toHaveText("@bob-mentions");
    expect(monitor.consoleErrors).toEqual([]);
  });
});

test("asks before alerting a large Channel, and shows the Mention to those it alerted", async ({
  page,
  browser,
}) => {
  await withApp(async (app) => {
    const admin = await setupAdmin(app);
    const members: SeededMember[] = [];
    for (const label of ["bob", "carol", "dora", "emil", "finn"]) {
      members.push(await seedMember(app, admin.client, label));
    }
    const bob = members[0]!;
    const small = await createChannel(admin.client, { slug: "small-room", visibility: "public" });
    await admin.client.post(`/api/channels/${small.channel.id}/members`, { json: { userId: bob.userId } });

    const bobContext = await browser.newContext();
    try {
      const bobPage = await bobContext.newPage();
      await signInThroughUi(bobPage, app, bob.email, bob.password);
      await waitForRealtimeConnected(bobPage);
      // Away from #general, so that nothing there counts as read.
      await openChannel(bobPage, "small-room");
      const bobMentions = bobPage
        .getByRole("navigation", { name: "Mentions" })
        .getByTestId("mentions-nav-badge");

      await signInThroughUi(page, app, ADMIN_EMAIL, admin.password);
      await waitForRealtimeConnected(page);
      await openChannel(page, "general");
      const textarea = timeline(page, "general").getByLabel("Message text");
      const dialog = page.getByRole("alertdialog", { name: "Send with @here?" });
      const messages = timeline(page, "general").getByRole("listitem");

      // Six members: Confab asks, and Cancel keeps the text.
      await textarea.fill("@here lunch?");
      await textarea.press("Enter");
      await expect(dialog).toContainText("This alerts 1 person.");
      await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await expect(textarea).toHaveValue("@here lunch?");
      await expect(textarea).toBeFocused();
      await expect(messages.filter({ hasText: "lunch?" })).toHaveCount(0);

      // The question is only about the text it was asked for.
      await textarea.press("Enter");
      await expect(dialog).toBeVisible();
      await textarea.fill("@channel lunch?");
      await expect(page.getByTestId("channel-mention-dialog")).toHaveCount(0);
      await textarea.fill("@here lunch?");

      await textarea.press("Enter");
      await dialog.getByRole("button", { name: "Send" }).click();
      const sent = messages.filter({ hasText: "lunch?" });
      await expect(sent).toHaveAttribute("data-message-state", "sent");
      await expect(sent.getByTestId("channel-mention-chip")).toHaveText("@here");
      await expect(textarea).toHaveValue("");

      await expect(bobMentions).toHaveAttribute("data-unread-mention-count", "1");
      await bobPage.getByRole("link", { name: /^Mentions/ }).first().click();
      const item = bobPage.getByTestId("mention-item");
      await expect(item).toHaveCount(1);
      await expect(item.getByTestId("channel-mention-chip")).toHaveText("@here");

      await textarea.fill("@everyone dinner?");
      await textarea.press("Enter");
      await expect(page.getByTestId("channel-mention-dialog")).toContainText("This alerts 5 people.");
      await page.getByTestId("channel-mention-dialog").getByRole("button", { name: "Send" }).click();
      await expect(bobPage.getByTestId("mention-item")).toHaveCount(2);

      // In a Thread the word alerts nobody, so it is offered and asked about nowhere.
      await openThreadFromRoot(page, sent);
      const reply = threadRegion(page).getByLabel("Reply text");
      await reply.fill("@chan");
      await expect(mentionListbox(threadRegion(page))).toHaveCount(0);
      await reply.fill("@channel in a thread");
      await reply.press("Enter");
      const replyItem = threadRegion(page).getByRole("listitem").filter({ hasText: "in a thread" });
      await expect(replyItem).toHaveAttribute("data-message-state", "sent");
      await expect(replyItem.getByTestId("channel-mention-chip")).toHaveCount(0);
      await expect(page.getByTestId("channel-mention-dialog")).toHaveCount(0);

      // A small Channel is alerted without a question.
      await openChannel(page, "small-room");
      const smallText = timeline(page, "small-room").getByLabel("Message text");
      await smallText.fill("@channel hi");
      await smallText.press("Enter");
      await expect(
        timeline(page, "small-room").getByRole("listitem").getByTestId("channel-mention-chip"),
      ).toHaveText("@channel");
    } finally {
      await bobContext.close();
    }
  });
});
