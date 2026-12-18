import { readFile } from "node:fs/promises";

import { expect, test, type Locator, type Page } from "@playwright/test";

import { ATTACHMENT_MAX_BYTES } from "../../src/shared/attachments";
import {
  completeFirstRunSetup,
  createChannel,
  joinViaInvite,
  sendDirectMessage,
  sendMessage,
  sendReply,
  uniquePassword,
  uploadPendingAttachment,
  type HttpClient,
  type RunningApp,
} from "../harness";
import { monitorPage, signInThroughUi, withApp } from "./support";

/** Smallest valid 1x1 PNG so the browser preview genuinely loads and decodes. */
const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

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

function draftFor(scope: Locator, filename: string): Locator {
  return scope.locator(
    `[data-testid="attachment-draft"][data-attachment-name="${filename}"]`,
  );
}

async function setupAdminAndChannel(
  app: RunningApp,
  channelSlug: string,
): Promise<{ adminEmail: string; adminPassword: string; channelId: string; adminClient: HttpClient }> {
  const adminEmail = "attachments-browser-admin@example.test";
  const adminPassword = uniquePassword("attachments-browser-admin");
  const setup = await completeFirstRunSetup(app, {
    workspaceName: "Attachments Browser Workspace",
    email: adminEmail,
    handle: "attachments-browser-admin",
    displayName: "Attachments Admin",
    password: adminPassword,
  });
  expect(setup.response.status).toBe(201);
  const room = await createChannel(setup.client, { slug: channelSlug, visibility: "public" });
  return {
    adminEmail,
    adminPassword,
    channelId: room.channel.id,
    adminClient: setup.client,
  };
}

test("shows upload progress, retries a failed upload, removes a pending file, and sends an Attachment-only Message with an inline image preview", async ({
  page,
}) => {
  await withApp(async (app) => {
    const { adminEmail, adminPassword } = await setupAdminAndChannel(app, "browser-attach");

    // The initial session probe (401) and the controlled failed upload (500) are expected.
    const monitor = monitorPage(page, app, [401, 500]);

    let uploadRequests = 0;
    let releaseHeldUpload!: () => void;
    const heldUpload = new Promise<void>((resolve) => {
      releaseHeldUpload = resolve;
    });
    await page.route("**/api/attachments", async (route) => {
      if (route.request().method() !== "POST") {
        await route.continue();
        return;
      }
      uploadRequests += 1;
      if (uploadRequests === 1) {
        await route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({
            error: { code: "internal_error", message: "Internal server error" },
          }),
        });
        return;
      }
      if (uploadRequests === 2) {
        await heldUpload;
        await route.continue();
        return;
      }
      await route.continue();
    });

    await signInThroughUi(page, app, adminEmail, adminPassword);
    await channelsNav(page).getByRole("link", { name: "#browser-attach" }).click();
    const region = timeline(page, "browser-attach");
    const attachInput = region.getByLabel("Attach files");
    await expect(attachInput).toBeVisible();

    // First upload fails: the draft is visible with an error and Retry, and Send is disabled.
    await attachInput.setInputFiles({
      name: "pixel.png",
      mimeType: "image/png",
      buffer: PNG_BYTES,
    });
    const pixelDraft = draftFor(region, "pixel.png");
    await expect(pixelDraft).toHaveAttribute("data-attachment-state", "failed");
    await expect(pixelDraft.getByRole("alert")).toContainText("Internal server error");
    await expect(region.getByRole("button", { name: "Send" })).toBeDisabled();
    expect(uploadRequests).toBe(1);

    // Retry re-uploads the same file; while the request is held, progress UI shows and Send is blocked.
    await pixelDraft.getByRole("button", { name: "Retry pixel.png" }).click();
    await expect(pixelDraft).toHaveAttribute("data-attachment-state", "uploading");
    await expect(pixelDraft.getByTestId("attachment-draft-progress")).toBeVisible();
    await expect(pixelDraft).toContainText("Uploading…");
    await expect(region.getByRole("button", { name: "Uploading…" })).toBeDisabled();
    releaseHeldUpload();
    await expect(pixelDraft).toHaveAttribute("data-attachment-state", "uploaded");
    await expect(pixelDraft).toContainText("Uploaded");
    await expect(region.getByRole("button", { name: "Send" })).toBeEnabled();
    expect(uploadRequests).toBe(2);

    // A second uploaded file can be removed from the draft before sending.
    await attachInput.setInputFiles({
      name: "remove-me.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("remove this pending file"),
    });
    const removeDraft = draftFor(region, "remove-me.txt");
    await expect(removeDraft).toHaveAttribute("data-attachment-state", "uploaded");
    await expect(region.getByTestId("attachment-draft")).toHaveCount(2);
    await removeDraft.getByRole("button", { name: "Remove remove-me.txt" }).click();
    await expect(removeDraft).toHaveCount(0);
    await expect(region.getByTestId("attachment-draft")).toHaveCount(1);

    // Attachment-only send: empty text with one uploaded file is valid.
    await region.getByRole("button", { name: "Send" }).click();
    const item = messageItems(page, "browser-attach").filter({
      has: page.getByRole("img", { name: "Preview of pixel.png" }),
    });
    await expect(item).toHaveCount(1);
    await expect(item).toHaveAttribute("data-message-state", "sent");
    const image = item.getByRole("img", { name: "Preview of pixel.png" });
    await expect(image).toBeVisible();
    await expect(item.getByTestId("attachment-image")).toHaveAttribute("data-preview-state", "loaded");
    await expect(item.getByRole("link", { name: "Download pixel.png" })).toBeVisible();
    // Attachment-only: no empty body paragraph is rendered.
    await expect(item.locator(".message-body")).toHaveCount(0);
    await expect(region.getByTestId("attachment-draft")).toHaveCount(0);
    await expect(region.getByLabel("Message text")).toHaveValue("");

    // The Attachment metadata and bytes persist across a reload (fetched through the API).
    await page.reload();
    const reloadedItem = messageItems(page, "browser-attach").filter({
      has: page.getByRole("img", { name: "Preview of pixel.png" }),
    });
    await expect(reloadedItem).toHaveCount(1);
    await expect(reloadedItem.getByTestId("attachment-image")).toHaveAttribute(
      "data-preview-state",
      "loaded",
    );

    expect(monitor.externalRequests).toEqual([]);
    expect(monitor.consoleErrors).toEqual([]);
    expect(monitor.failedRequests).toEqual([]);
  });
});

test("downloads non-image files as cards and enforces 25 MB, empty-file, and 10-file limits in the composer", async ({
  page,
}) => {
  await withApp(async (app) => {
    const { adminEmail, adminPassword, channelId, adminClient } =
      await setupAdminAndChannel(app, "browser-download");

    // Seed a non-image Attachment Message through the real API.
    const htmlBytes = Buffer.alloc(2048, "a");
    htmlBytes.write("<!doctype html><p>download me</p>", 0);
    const uploaded = await uploadPendingAttachment(adminClient, {
      filename: "page.html",
      contentType: "text/html",
      bytes: htmlBytes,
    });
    const seeded = await sendMessage(adminClient, channelId, {
      body: "Download me",
      attachmentIds: [uploaded.attachment.id],
    });

    const monitor = monitorPage(page, app, [401]);
    await signInThroughUi(page, app, adminEmail, adminPassword);
    await channelsNav(page).getByRole("link", { name: "#browser-download" }).click();
    const region = timeline(page, "browser-download");
    const item = region
      .getByRole("list", { name: "Messages" })
      .getByRole("listitem")
      .filter({ hasText: "Download me" });
    const card = item.getByTestId("attachment-download-card");
    await expect(card).toBeVisible();
    await expect(card).toContainText("page.html");
    await expect(card).toContainText("text/html");
    await expect(card).toContainText("2 KB");

    // Clicking the download card downloads the exact bytes with the original filename.
    const [download] = await Promise.all([page.waitForEvent("download"), card.click()]);
    expect(download.suggestedFilename()).toBe("page.html");
    const downloadedPath = await download.path();
    expect(downloadedPath).not.toBeNull();
    const downloadedBytes = await readFile(downloadedPath ?? "");
    expect(downloadedBytes.equals(htmlBytes)).toBe(true);

    const attachInput = region.getByLabel("Attach files");

    // Oversized file: rejected client-side before any upload request.
    await attachInput.setInputFiles({
      name: "too-big.bin",
      mimeType: "application/octet-stream",
      buffer: Buffer.alloc(ATTACHMENT_MAX_BYTES + 1),
    });
    await expect(region.getByText("Attachments must be 25 MB or smaller.")).toBeVisible();
    await expect(region.getByTestId("attachment-draft")).toHaveCount(0);

    // Empty file: rejected client-side.
    await attachInput.setInputFiles({
      name: "empty.txt",
      mimeType: "text/plain",
      buffer: Buffer.alloc(0),
    });
    await expect(region.getByText("Attachments cannot be empty.")).toBeVisible();
    await expect(region.getByTestId("attachment-draft")).toHaveCount(0);

    // Selecting 11 files accepts the first 10 and reports the count limit.
    const manyFiles = Array.from({ length: 11 }, (_value, index) => ({
      name: `many-${index + 1}.txt`,
      mimeType: "text/plain",
      buffer: Buffer.from(`pending file ${index + 1}`),
    }));
    await attachInput.setInputFiles(manyFiles);
    await expect(region.getByText("You can attach up to 10 files per message.")).toBeVisible();
    await expect(region.getByTestId("attachment-draft")).toHaveCount(10);
    await expect(
      region.locator('[data-testid="attachment-draft"][data-attachment-state="uploaded"]'),
    ).toHaveCount(10, { timeout: 15_000 });
    await expect(region.getByRole("button", { name: "Send" })).toBeEnabled();
    expect(seeded.message.attachments).toHaveLength(1);

    expect(monitor.externalRequests).toEqual([]);
    expect(monitor.consoleErrors).toEqual([]);
    expect(monitor.failedRequests).toEqual([]);
  });
});

test("sends Attachments in Thread Replies and DMs, renders previews/cards there, and removes them on deletion", async ({
  page,
}) => {
  await withApp(async (app) => {
    const adminEmail = "attachments-browser-thread-admin@example.test";
    const adminPassword = uniquePassword("attachments-browser-thread-admin");
    const setup = await completeFirstRunSetup(app, {
      workspaceName: "Attachment Thread Browser Workspace",
      email: adminEmail,
      handle: "attach-thread-admin",
      displayName: "Attach Thread Admin",
      password: adminPassword,
    });
    expect(setup.response.status).toBe(201);
    const bob = await joinViaInvite(app, setup.client, {
      email: "bob-attach-browser@example.test",
      handle: "bob-attach-browser",
      displayName: "Bob Attach",
      password: uniquePassword("bob-attach-browser"),
    });
    const bobId = bob.response.json<{ user: { id: string } }>().user.id;
    const room = await createChannel(setup.client, {
      slug: "browser-thread-attach",
      visibility: "public",
    });
    expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);
    await sendMessage(setup.client, room.channel.id, { body: "Thread root for attachments" });
    const dm = await sendDirectMessage(setup.client, bobId, { body: "DM root message" });

    const monitor = monitorPage(page, app, [401]);
    await signInThroughUi(page, app, adminEmail, adminPassword);

    // --- Thread Reply with an inline image Attachment ---
    await channelsNav(page).getByRole("link", { name: "#browser-thread-attach" }).click();
    const rootItem = messageItems(page, "browser-thread-attach").filter({
      hasText: "Thread root for attachments",
    });
    await rootItem.hover();
    await rootItem.getByRole("button", { name: "Reply", exact: true }).click();
    const threadRegion = page.getByRole("region", { name: "Thread", exact: true });
    await expect(threadRegion).toBeVisible();
    await threadRegion.getByLabel("Attach files").setInputFiles({
      name: "thread.png",
      mimeType: "image/png",
      buffer: PNG_BYTES,
    });
    const threadDraft = draftFor(threadRegion, "thread.png");
    await expect(threadDraft).toHaveAttribute("data-attachment-state", "uploaded");
    await threadRegion.getByRole("button", { name: "Send reply" }).click();
    const replyItem = threadRegion
      .getByRole("list", { name: "Replies" })
      .getByRole("listitem")
      .filter({ has: page.getByRole("img", { name: "Preview of thread.png" }) });
    await expect(replyItem).toHaveCount(1);
    await expect(replyItem.getByTestId("attachment-image")).toHaveAttribute(
      "data-preview-state",
      "loaded",
    );
    // The main timeline root reflects the new Reply count.
    await expect(rootItem.getByTestId("thread-reply-count")).toHaveText("1 reply");

    // --- DM Message with a non-image Attachment card ---
    await directMessagesNav(page).getByRole("link", { name: /Bob Attach/ }).click();
    await expect(page).toHaveURL(`${app.baseUrl}/dm/${dm.conversation.id}`);
    const dmRegion = page.getByRole("region", { name: "Messages with Bob Attach" });
    await expect(dmRegion).toBeVisible();
    await dmRegion.getByLabel("Attach files").setInputFiles({
      name: "dm-notes.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("DM attachment notes"),
    });
    const dmDraft = draftFor(dmRegion, "dm-notes.txt");
    await expect(dmDraft).toHaveAttribute("data-attachment-state", "uploaded");
    await dmRegion.getByLabel("Message text").fill("DM attachment message");
    await dmRegion.getByRole("button", { name: "Send" }).click();

    const dmItems = dmRegion.getByRole("list", { name: "Messages" }).getByRole("listitem");
    await expect(dmItems).toHaveCount(2);
    // The seeded DM root is first; the new Attachment Message is second and is
    // tracked by position so it stays addressable once its body becomes a Tombstone.
    const dmAttachmentItem = dmItems.nth(1);
    await expect(dmAttachmentItem).toContainText("DM attachment message");
    const dmCard = dmAttachmentItem.getByTestId("attachment-download-card");
    await expect(dmCard).toBeVisible();
    await expect(dmCard).toContainText("dm-notes.txt");
    await expect(dmCard).toContainText("text/plain");
    const attachmentHref = await dmCard.getAttribute("href");
    expect(attachmentHref).toMatch(/^\/api\/attachments\/att_[A-Za-z0-9_-]+$/);

    // --- Deleting the Message removes its Attachment metadata and download access ---
    await dmAttachmentItem.hover();
    await dmAttachmentItem.getByTestId("message-delete-button").click();
    await dmAttachmentItem.getByRole("button", { name: "Confirm delete" }).click();
    await expect(dmAttachmentItem).toHaveAttribute("data-tombstone", "true");
    await expect(dmAttachmentItem.getByTestId("attachment-download-card")).toHaveCount(0);
    await expect(dmAttachmentItem.getByRole("img")).toHaveCount(0);

    const denied = await page.request.get(app.url(attachmentHref ?? ""));
    expect(denied.status()).toBe(404);
    expect(((await denied.json()) as { error: { code: string } }).error.code).toBe(
      "attachment_not_found",
    );

    expect(monitor.externalRequests).toEqual([]);
    expect(monitor.consoleErrors).toEqual([]);
    expect(monitor.failedRequests).toEqual([]);
  });
});

test("shows Attachments to current members and denies non-members at the browser/API boundary", async ({
  page,
  browser,
}) => {
  await withApp(async (app) => {
    const adminEmail = "attachments-browser-access-admin@example.test";
    const adminPassword = uniquePassword("attachments-browser-access-admin");
    const setup = await completeFirstRunSetup(app, {
      workspaceName: "Attachment Access Browser Workspace",
      email: adminEmail,
      handle: "attach-access-admin",
      displayName: "Attach Access Admin",
      password: adminPassword,
    });
    expect(setup.response.status).toBe(201);
    const bob = await joinViaInvite(app, setup.client, {
      email: "bob-attach-access@example.test",
      handle: "bob-attach-access",
      displayName: "Bob Access",
      password: uniquePassword("bob-attach-access"),
    });
    const carol = await joinViaInvite(app, setup.client, {
      email: "carol-attach-access@example.test",
      handle: "carol-attach-access",
      displayName: "Carol Access",
      password: uniquePassword("carol-attach-access"),
    });
    const bobId = bob.response.json<{ user: { id: string } }>().user.id;

    // Admin creates a private Channel and adds Bob; Carol is not a member.
    const room = await createChannel(setup.client, {
      slug: "browser-private-attach",
      visibility: "private",
    });
    expect(
      (
        await setup.client.post(`/api/channels/${room.channel.id}/members`, {
          json: { userId: bobId },
        })
      ).status,
    ).toBe(200);
    const uploaded = await uploadPendingAttachment(setup.client, {
      filename: "private-secret.png",
      contentType: "image/png",
      bytes: PNG_BYTES,
    });
    await sendMessage(setup.client, room.channel.id, {
      body: "Private attachment message",
      attachmentIds: [uploaded.attachment.id],
    });

    const monitor = monitorPage(page, app, [401]);
    await signInThroughUi(page, app, adminEmail, adminPassword);
    await channelsNav(page).getByRole("link", { name: "#browser-private-attach" }).click();
    const adminItem = messageItems(page, "browser-private-attach").filter({
      hasText: "Private attachment message",
    });
    await expect(adminItem.getByTestId("attachment-image")).toHaveAttribute(
      "data-preview-state",
      "loaded",
    );

    // A member of the private Channel sees the same preview.
    const bobContext = await browser.newContext();
    const bobPage = await bobContext.newPage();
    await signInThroughUi(bobPage, app, bob.email, bob.password);
    await channelsNav(bobPage).getByRole("link", { name: "#browser-private-attach" }).click();
    const bobItem = messageItems(bobPage, "browser-private-attach").filter({
      hasText: "Private attachment message",
    });
    await expect(bobItem.getByTestId("attachment-image")).toHaveAttribute(
      "data-preview-state",
      "loaded",
    );
    const bobDownload = await bobContext.request.get(
      app.url(`/api/attachments/${uploaded.attachment.id}`),
    );
    expect(bobDownload.status()).toBe(200);
    expect((await bobDownload.body()).equals(PNG_BYTES)).toBe(true);

    // A non-member cannot see the private Channel or download its Attachment.
    const carolContext = await browser.newContext();
    const carolPage = await carolContext.newPage();
    await signInThroughUi(carolPage, app, carol.email, carol.password);
    await expect(
      channelsNav(carolPage).getByRole("link", { name: "#browser-private-attach" }),
    ).toHaveCount(0);
    const denied = await carolContext.request.get(
      app.url(`/api/attachments/${uploaded.attachment.id}`),
    );
    expect(denied.status()).toBe(404);
    expect(((await denied.json()) as { error: { code: string } }).error.code).toBe(
      "attachment_not_found",
    );
    await carolPage.goto(`${app.url("/channels/browser-private-attach")}`);
    await expect(
      carolPage.getByRole("main").getByRole("heading", { name: "Channel unavailable" }),
    ).toBeVisible();
    expect(await carolPage.content()).not.toContain("private-secret.png");

    await Promise.all([bobContext.close(), carolContext.close()]);
    expect(monitor.externalRequests).toEqual([]);
    expect(monitor.consoleErrors).toEqual([]);
    expect(monitor.failedRequests).toEqual([]);
  });
});

async function dispatchClipboardImagePaste(
  target: Locator,
  file: { name: string; mimeType: string; bytes: Buffer },
): Promise<boolean> {
  return target.evaluate(
    (element, payload) => {
      const dt = new DataTransfer();
      dt.items.add(
        new File([new Uint8Array(payload.bytes)], payload.name, { type: payload.mimeType }),
      );
      const event = new ClipboardEvent("paste", {
        clipboardData: dt,
        bubbles: true,
        cancelable: true,
      });
      element.dispatchEvent(event);
      return event.defaultPrevented;
    },
    { name: file.name, mimeType: file.mimeType, bytes: Array.from(file.bytes) },
  );
}

async function dispatchDragFiles(
  target: Locator,
  eventType: "dragenter" | "dragover" | "dragleave" | "drop",
  files: ReadonlyArray<{ name: string; mimeType: string; bytes: Buffer }>,
): Promise<boolean> {
  return target.evaluate(
    (element, payload) => {
      const dt = new DataTransfer();
      for (const file of payload.files) {
        dt.items.add(
          new File([new Uint8Array(file.bytes)], file.name, { type: file.mimeType }),
        );
      }
      const event = new DragEvent(payload.eventType, {
        dataTransfer: dt,
        bubbles: true,
        cancelable: true,
      });
      element.dispatchEvent(event);
      return event.defaultPrevented;
    },
    {
      eventType,
      files: files.map((file) => ({
        name: file.name,
        mimeType: file.mimeType,
        bytes: Array.from(file.bytes),
      })),
    },
  );
}

test("pastes clipboard images and drags/drops files across Channel, DM, and Thread Reply composers", async ({
  page,
}) => {
  await withApp(async (app) => {
    const adminEmail = "composer-media-admin@example.test";
    const adminPassword = uniquePassword("composer-media-admin");
    const setup = await completeFirstRunSetup(app, {
      workspaceName: "Composer Media Workspace",
      email: adminEmail,
      handle: "composer-media-admin",
      displayName: "Composer Media Admin",
      password: adminPassword,
    });
    expect(setup.response.status).toBe(201);
    const bob = await joinViaInvite(app, setup.client, {
      email: "bob-composer-media@example.test",
      handle: "bob-composer-media",
      displayName: "Bob Media",
      password: uniquePassword("bob-composer-media"),
    });
    const bobId = bob.response.json<{ user: { id: string } }>().user.id;
    const room = await createChannel(setup.client, {
      slug: "composer-media",
      visibility: "public",
    });
    await sendMessage(setup.client, room.channel.id, { body: "Root for paste and drop" });
    const dm = await sendDirectMessage(setup.client, bobId, { body: "DM root for media" });

    const monitor = monitorPage(page, app, [401]);
    await signInThroughUi(page, app, adminEmail, adminPassword);
    await channelsNav(page).getByRole("link", { name: "#composer-media" }).click();

    const region = timeline(page, "composer-media");
    const composerInput = region.getByLabel("Message text");
    await expect(composerInput).toBeEnabled();

    // Plain-text paste must remain untouched (not prevented, no attachment drafts).
    const plainTextPrevented = await composerInput.evaluate((element) => {
      const dt = new DataTransfer();
      dt.setData("text/plain", "just plain text");
      const event = new ClipboardEvent("paste", {
        clipboardData: dt,
        bubbles: true,
        cancelable: true,
      });
      element.dispatchEvent(event);
      return event.defaultPrevented;
    });
    expect(plainTextPrevented).toBe(false);
    await expect(region.getByTestId("attachment-draft")).toHaveCount(0);

    // Pasting a generic clipboard image generates a deterministic pasted-image-YYYYMMDD-HHMMSS.png name.
    const imagePastePrevented = await dispatchClipboardImagePaste(composerInput, {
      name: "image.png",
      mimeType: "image/png",
      bytes: PNG_BYTES,
    });
    expect(imagePastePrevented).toBe(true);
    const pastedDraft = region.getByTestId("attachment-draft");
    await expect(pastedDraft).toHaveCount(1);
    await expect(pastedDraft).toHaveAttribute("data-attachment-state", "uploaded");
    const generatedName = await pastedDraft.getAttribute("data-attachment-name");
    expect(generatedName).toMatch(/^pasted-image-\d{8}-\d{6}\.png$/);

    await region.getByRole("button", { name: "Send" }).click();
    const pastedMessage = messageItems(page, "composer-media").filter({
      has: page.getByRole("img", { name: `Preview of ${generatedName}` }),
    });
    await expect(pastedMessage).toHaveCount(1);
    await expect(pastedMessage.getByTestId("attachment-image")).toHaveAttribute(
      "data-preview-state",
      "loaded",
    );

    // Dragging files shows a non-flickering drop overlay across nested children and uploads on drop.
    const composerDock = region.locator(".composer-dock");
    const dropFiles = [
      {
        name: "dropped-spec.txt",
        mimeType: "text/plain",
        bytes: Buffer.from("dropped file payload"),
      },
    ];
    await dispatchDragFiles(composerDock, "dragenter", dropFiles);
    await expect(region.getByTestId("composer-drop-overlay")).toBeVisible();
    // Moving into nested textarea then firing dragleave on outer must keep overlay visible.
    await dispatchDragFiles(composerInput, "dragenter", dropFiles);
    await dispatchDragFiles(composerDock, "dragleave", dropFiles);
    await expect(region.getByTestId("composer-drop-overlay")).toBeVisible();
    // Dropping clears the overlay and uploads through the Attachment pipeline.
    await dispatchDragFiles(composerDock, "drop", dropFiles);
    await expect(region.getByTestId("composer-drop-overlay")).toHaveCount(0);
    const droppedDraft = draftFor(region, "dropped-spec.txt");
    await expect(droppedDraft).toHaveAttribute("data-attachment-state", "uploaded");
    await region.getByRole("button", { name: "Send" }).click();
    await expect(
      messageItems(page, "composer-media").filter({
        has: page.getByRole("link", { name: "Download dropped-spec.txt" }),
      }),
    ).toHaveCount(1);
    await expect(composerInput).toBeEnabled();

    // Dragging an empty file enforces the existing Attachment validation error.
    await dispatchDragFiles(composerDock, "drop", [
      { name: "empty-drop.txt", mimeType: "text/plain", bytes: Buffer.alloc(0) },
    ]);
    await expect(region.getByText("Attachments cannot be empty.")).toBeVisible();
    await expect(region.getByTestId("attachment-draft")).toHaveCount(0);

    // Thread Reply composer supports clipboard image paste and drag-and-drop.
    const rootItem = messageItems(page, "composer-media").filter({
      hasText: "Root for paste and drop",
    });
    await rootItem.hover();
    await rootItem.getByRole("button", { name: "Reply", exact: true }).click();
    const threadRegion = page.getByRole("region", { name: "Thread", exact: true });
    await expect(threadRegion).toBeVisible();
    const threadInput = threadRegion.getByLabel("Reply text");
    await expect(threadInput).toBeEnabled();
    await dispatchClipboardImagePaste(threadInput, {
      name: "",
      mimeType: "image/png",
      bytes: PNG_BYTES,
    });
    const threadPastedDraft = threadRegion.getByTestId("attachment-draft");
    await expect(threadPastedDraft).toHaveCount(1);
    await expect(threadPastedDraft).toHaveAttribute("data-attachment-state", "uploaded");
    const threadGeneratedName = await threadPastedDraft.getAttribute("data-attachment-name");
    expect(threadGeneratedName).toMatch(/^pasted-image-\d{8}-\d{6}\.png$/);

    const threadDock = threadRegion.locator(".composer-dock");
    await dispatchDragFiles(threadDock, "dragenter", [
      { name: "thread-drop.txt", mimeType: "text/plain", bytes: Buffer.from("thread drop") },
    ]);
    await expect(threadRegion.getByTestId("composer-drop-overlay")).toBeVisible();
    await dispatchDragFiles(threadDock, "drop", [
      { name: "thread-drop.txt", mimeType: "text/plain", bytes: Buffer.from("thread drop") },
    ]);
    await expect(threadRegion.getByTestId("composer-drop-overlay")).toHaveCount(0);
    await expect(draftFor(threadRegion, "thread-drop.txt")).toHaveAttribute(
      "data-attachment-state",
      "uploaded",
    );
    await threadRegion.getByRole("button", { name: "Send reply" }).click();
    const threadReply = threadRegion
      .getByRole("list", { name: "Replies" })
      .getByRole("listitem")
      .filter({ hasText: "thread-drop.txt" });
    await expect(threadReply).toHaveCount(1);
    await expect(
      threadReply.getByRole("img", { name: `Preview of ${threadGeneratedName}` }),
    ).toBeVisible();

    // DM composer supports clipboard image paste and drag-and-drop.
    await directMessagesNav(page).getByRole("link", { name: /Bob Media/ }).click();
    await expect(page).toHaveURL(`${app.baseUrl}/dm/${dm.conversation.id}`);
    const dmRegion = page.getByRole("region", { name: "Messages with Bob Media" });
    const dmInput = dmRegion.getByLabel("Message text");
    await expect(dmInput).toBeEnabled();
    await dispatchClipboardImagePaste(dmInput, {
      name: "dm-shot.png",
      mimeType: "image/png",
      bytes: PNG_BYTES,
    });
    await expect(draftFor(dmRegion, "dm-shot.png")).toHaveAttribute(
      "data-attachment-state",
      "uploaded",
    );
    await dispatchDragFiles(dmRegion.locator(".composer-dock"), "drop", [
      { name: "dm-drop.txt", mimeType: "text/plain", bytes: Buffer.from("dm drop") },
    ]);
    await expect(draftFor(dmRegion, "dm-drop.txt")).toHaveAttribute(
      "data-attachment-state",
      "uploaded",
    );
    await dmRegion.getByRole("button", { name: "Send" }).click();
    const dmSent = dmRegion
      .getByRole("list", { name: "Messages" })
      .getByRole("listitem")
      .filter({ hasText: "dm-drop.txt" });
    await expect(dmSent).toHaveCount(1);
    await expect(dmSent.getByRole("img", { name: "Preview of dm-shot.png" })).toBeVisible();

    expect(monitor.externalRequests).toEqual([]);
    expect(monitor.consoleErrors).toEqual([]);
    expect(monitor.failedRequests).toEqual([]);
  });
});

test("opens loaded inline raster image Attachments in a keyboard-accessible ImageLightbox with navigation, download, and focus restoration", async ({
  page,
}) => {
  await withApp(async (app) => {
    const { adminEmail, adminPassword, channelId, adminClient } = await setupAdminAndChannel(
      app,
      "browser-lightbox",
    );

    // Seed a Message with 2 inline raster images + 1 non-image file, plus a Thread Reply with 1 image.
    const firstUpload = await uploadPendingAttachment(adminClient, {
      filename: "first-shot.png",
      contentType: "image/png",
      bytes: PNG_BYTES,
    });
    const noteUpload = await uploadPendingAttachment(adminClient, {
      filename: "notes.txt",
      contentType: "text/plain",
      bytes: Buffer.from("not an image"),
    });
    const secondUpload = await uploadPendingAttachment(adminClient, {
      filename: "second-shot.png",
      contentType: "image/png",
      bytes: PNG_BYTES,
    });
    const seededRoot = await sendMessage(adminClient, channelId, {
      body: "Two screenshots and a note",
      attachmentIds: [
        firstUpload.attachment.id,
        noteUpload.attachment.id,
        secondUpload.attachment.id,
      ],
    });
    const replyUpload = await uploadPendingAttachment(adminClient, {
      filename: "reply-shot.png",
      contentType: "image/png",
      bytes: PNG_BYTES,
    });
    await sendReply(adminClient, channelId, seededRoot.message.id, {
      body: "Single image in thread",
      attachmentIds: [replyUpload.attachment.id],
    });

    const monitor = monitorPage(page, app, [401]);
    await signInThroughUi(page, app, adminEmail, adminPassword);
    await channelsNav(page).getByRole("link", { name: "#browser-lightbox" }).click();

    const region = timeline(page, "browser-lightbox");
    const item = messageItems(page, "browser-lightbox").filter({
      hasText: "Two screenshots and a note",
    });
    await expect(
      item.locator('[data-testid="attachment-image"][data-preview-state="loaded"]'),
    ).toHaveCount(2);

    // Clicking the first loaded inline image opens the Lightbox modal.
    await item.getByRole("img", { name: "Preview of first-shot.png" }).click();
    const lightbox = page.getByTestId("image-lightbox");
    await expect(lightbox).toBeVisible();
    await expect(lightbox).toHaveAttribute("role", "dialog");
    await expect(lightbox).toHaveAttribute("aria-modal", "true");
    await expect(lightbox).toContainText("first-shot.png");
    await expect(lightbox).toContainText("70 B");
    await expect(lightbox).toContainText("1 / 2");

    const lightboxImage = lightbox.getByTestId("image-lightbox-image");
    await expect(lightboxImage).toHaveAttribute(
      "src",
      `/api/attachments/${firstUpload.attachment.id}`,
    );
    await expect
      .poll(async () =>
        lightboxImage.evaluate((img) => (img as HTMLImageElement).naturalWidth),
      )
      .toBeGreaterThan(0);

    // Direct Download link inside the Lightbox downloads exact bytes.
    const downloadLink = lightbox.getByRole("link", { name: "Download first-shot.png" });
    await expect(downloadLink).toHaveAttribute(
      "href",
      `/api/attachments/${firstUpload.attachment.id}`,
    );
    const [download] = await Promise.all([page.waitForEvent("download"), downloadLink.click()]);
    expect(download.suggestedFilename()).toBe("first-shot.png");
    const downloadedPath = await download.path();
    expect(downloadedPath).not.toBeNull();
    expect((await readFile(downloadedPath ?? "")).equals(PNG_BYTES)).toBe(true);

    // ArrowRight / ArrowLeft and Next / Previous buttons navigate only across inline images.
    await page.keyboard.press("ArrowRight");
    await expect(lightbox).toContainText("second-shot.png");
    await expect(lightbox).toContainText("2 / 2");
    await expect(lightboxImage).toHaveAttribute(
      "src",
      `/api/attachments/${secondUpload.attachment.id}`,
    );

    await page.keyboard.press("ArrowLeft");
    await expect(lightbox).toContainText("first-shot.png");
    await expect(lightbox).toContainText("1 / 2");

    await lightbox.getByRole("button", { name: "Next image" }).click();
    await expect(lightbox).toContainText("second-shot.png");
    await lightbox.getByRole("button", { name: "Previous image" }).click();
    await expect(lightbox).toContainText("first-shot.png");

    // Escape closes the Lightbox and restores focus to the image's keyboard trigger.
    await page.keyboard.press("Escape");
    await expect(lightbox).toHaveCount(0);
    const firstTrigger = item.getByRole("button", { name: "View first-shot.png full size" });
    await expect(firstTrigger).toBeFocused();

    // Keyboard activation (Enter) re-opens Lightbox; Close button dismisses and restores focus.
    await page.keyboard.press("Enter");
    await expect(lightbox).toBeVisible();
    await lightbox.getByRole("button", { name: "Close image preview" }).click();
    await expect(lightbox).toHaveCount(0);
    await expect(firstTrigger).toBeFocused();

    // Clicking the backdrop dismisses the Lightbox.
    await item.getByRole("img", { name: "Preview of second-shot.png" }).click();
    await expect(lightbox).toBeVisible();
    await expect(lightbox).toContainText("second-shot.png");
    await page.getByTestId("image-lightbox-backdrop").click({ position: { x: 8, y: 8 } });
    await expect(lightbox).toHaveCount(0);

    // Thread panel inline image opens single-image Lightbox without prev/next controls.
    await item.hover();
    await item.getByRole("button", { name: "Reply", exact: true }).click();
    const threadRegion = page.getByRole("region", { name: "Thread", exact: true });
    await expect(threadRegion).toBeVisible();
    const replyItem = threadRegion
      .getByRole("list", { name: "Replies" })
      .getByRole("listitem")
      .filter({ hasText: "Single image in thread" });
    await expect(replyItem.getByTestId("attachment-image")).toHaveAttribute(
      "data-preview-state",
      "loaded",
    );
    await replyItem.getByRole("img", { name: "Preview of reply-shot.png" }).click();
    await expect(lightbox).toBeVisible();
    await expect(lightbox).toContainText("reply-shot.png");
    await expect(lightbox.getByRole("button", { name: "Previous image" })).toHaveCount(0);
    await expect(lightbox.getByRole("button", { name: "Next image" })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(lightbox).toHaveCount(0);
    await expect(
      replyItem.getByRole("button", { name: "View reply-shot.png full size" }),
    ).toBeFocused();

    await expect(region).toBeVisible();
    expect(monitor.externalRequests).toEqual([]);
    expect(monitor.consoleErrors).toEqual([]);
    expect(monitor.failedRequests).toEqual([]);
  });
});
