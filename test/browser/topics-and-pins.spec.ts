import { expect, test } from "@playwright/test";

import type { AuthSessionResponse } from "../../src/shared/api";
import {
  completeFirstRunSetup,
  createChannel,
  joinViaInvite,
  sendDirectMessage,
  sendMessage,
  sendReply,
  uniquePassword,
} from "../harness";
import {
  clickMessageAction,
  monitorPage,
  openChannelMembers,
  signInThroughUi,
  waitForRealtimeConnected,
  withApp,
} from "./support";

test("edits and clears Channel topics live across contexts and enforces #general Admin-only controls", async ({
  browser,
}) => {
  await withApp(async (app) => {
    const workspaceName = "Topics Browser Workspace";
    const adminEmail = "topics-admin@example.test";
    const adminPassword = uniquePassword("topics-admin");
    const setup = await completeFirstRunSetup(app, {
      workspaceName,
      email: adminEmail,
      handle: "topics-admin",
      displayName: "Topics Admin",
      password: adminPassword,
    });
    expect(setup.response.status).toBe(201);

    const alice = await joinViaInvite(app, setup.client, {
      email: "topics-alice@example.test",
      handle: "topics-alice",
      displayName: "Alice Topics",
    });
    const opsRoom = await createChannel(alice.client, { slug: "ops-room", visibility: "public" });
    expect(
      (await setup.client.post(`/api/channels/${opsRoom.channel.id}/join`)).status,
    ).toBe(200);

    const adminContext = await browser.newContext();
    const aliceContext = await browser.newContext();
    const adminPage = await adminContext.newPage();
    const alicePage = await aliceContext.newPage();
    const adminMonitor = monitorPage(adminPage, app, [401]);
    const aliceMonitor = monitorPage(alicePage, app, [401]);

    try {
      await signInThroughUi(adminPage, app, adminEmail, adminPassword);
      await signInThroughUi(alicePage, app, alice.email, alice.password);
      await waitForRealtimeConnected(adminPage);
      await waitForRealtimeConnected(alicePage);

      // On #general, Admin sees the Edit Topic control; ordinary Member Alice does not.
      await expect(adminPage.getByTestId("edit-channel-topic-button")).toBeVisible();
      await expect(alicePage.getByTestId("edit-channel-topic-button")).toHaveCount(0);

      // Admin sets #general topic -> Alice sees it live without reloading.
      await adminPage.getByTestId("edit-channel-topic-button").click();
      await expect(adminPage.getByTestId("channel-topic-dialog")).toBeVisible();
      await adminPage
        .getByTestId("channel-topic-dialog")
        .getByLabel("Channel topic")
        .fill("Weekly releases and company news");
      await adminPage.getByTestId("save-channel-topic-button").click();
      await expect(adminPage.getByTestId("channel-topic-dialog")).toHaveCount(0);

      await expect(adminPage.getByTestId("channel-topic")).toHaveText(
        "Weekly releases and company news",
      );
      await expect(alicePage.getByTestId("channel-topic")).toHaveText(
        "Weekly releases and company news",
      );

      // Admin clears #general topic -> both revert to the default subtitle live.
      await adminPage.getByTestId("edit-channel-topic-button").click();
      await adminPage.getByTestId("clear-channel-topic-button").click();
      await expect(adminPage.getByTestId("channel-topic-dialog")).toHaveCount(0);
      await expect(adminPage.getByTestId("channel-topic")).toHaveCount(0);
      await expect(alicePage.getByTestId("channel-topic")).toHaveCount(0);
      await expect(alicePage.getByTestId("channel-default-subtitle")).toContainText(
        `The shared Channel for everyone in ${workspaceName}.`,
      );

      // Ordinary Member Alice can edit a non-#general Channel's topic; Admin sees it live.
      await adminPage
        .getByRole("navigation", { name: "Channels" })
        .getByRole("link", { name: "#ops-room" })
        .click();
      await alicePage
        .getByRole("navigation", { name: "Channels" })
        .getByRole("link", { name: "#ops-room" })
        .click();
      await expect(alicePage.getByTestId("edit-channel-topic-button")).toBeVisible();
      await alicePage.getByTestId("edit-channel-topic-button").click();
      await alicePage
        .getByTestId("channel-topic-dialog")
        .getByLabel("Channel topic")
        .fill("On-call runbooks & triage");
      await alicePage.getByTestId("save-channel-topic-button").click();

      await expect(alicePage.getByTestId("channel-topic")).toHaveText("On-call runbooks & triage");
      await expect(adminPage.getByTestId("channel-topic")).toHaveText("On-call runbooks & triage");

      expect(adminMonitor.externalRequests).toEqual([]);
      expect(adminMonitor.failedRequests).toEqual([]);
      expect(adminMonitor.consoleErrors).toEqual([]);
      expect(aliceMonitor.externalRequests).toEqual([]);
      expect(aliceMonitor.failedRequests).toEqual([]);
      expect(aliceMonitor.consoleErrors).toEqual([]);
    } finally {
      await adminContext.close();
      await aliceContext.close();
    }
  });
});

test("pins and unpins Messages live, enforces right-pane mutual exclusion, jumps to pinned root and Reply, and auto-unpins deleted Messages", async ({
  browser,
}) => {
  await withApp(
    async (app) => {
      const adminEmail = "pins-admin@example.test";
      const adminPassword = uniquePassword("pins-admin");
      const setup = await completeFirstRunSetup(app, {
        workspaceName: "Pins Browser Workspace",
        email: adminEmail,
        handle: "pins-admin",
        displayName: "Pins Admin",
        password: adminPassword,
      });
      expect(setup.response.status).toBe(201);
      const generalId = setup.response.json<AuthSessionResponse>().generalChannel.id;

      const alice = await joinViaInvite(app, setup.client, {
        email: "pins-alice@example.test",
        handle: "pins-alice",
        displayName: "Alice Pins",
      });

      // Seed an older root Message + a Reply, then 60 newer Messages so the older root is off the latest page.
      const oldRoot = await sendMessage(setup.client, generalId, {
        body: "Historical runbook anchor message",
      });
      const oldReply = await sendReply(alice.client, generalId, oldRoot.message.id, {
        body: "Pinned thread reply answer",
      });
      expect(
        (
          await setup.client.post(`/api/conversations/${generalId}/pins`, {
            json: { messageId: oldRoot.message.id },
          })
        ).status,
      ).toBe(201);
      expect(
        (
          await alice.client.post(`/api/conversations/${generalId}/pins`, {
            json: { messageId: oldReply.message.id },
          })
        ).status,
      ).toBe(201);

      for (let i = 1; i <= 55; i += 1) {
        await sendMessage(setup.client, generalId, { body: `Filler message #${i}` });
      }
      const latestMsg = await sendMessage(setup.client, generalId, {
        body: "Fresh message to pin from hover bar",
      });

      const adminContext = await browser.newContext();
      const aliceContext = await browser.newContext();
      const adminPage = await adminContext.newPage();
      const alicePage = await aliceContext.newPage();
      const adminMonitor = monitorPage(adminPage, app, [401]);
      const aliceMonitor = monitorPage(alicePage, app, [401]);

      try {
        await signInThroughUi(adminPage, app, adminEmail, adminPassword);
        await signInThroughUi(alicePage, app, alice.email, alice.password);
        await waitForRealtimeConnected(adminPage);
        await waitForRealtimeConnected(alicePage);

        // Both contexts initially see 2 pinned messages in the header trigger.
        await expect(adminPage.getByTestId("conversation-pins-count")).toHaveText("2");
        await expect(alicePage.getByTestId("conversation-pins-count")).toHaveText("2");

        // Admin pins the latest message via hover action bar -> count updates to 3 live on both contexts.
        const latestRow = adminPage.locator(`[data-message-id="${latestMsg.message.id}"]`);
        await expect(latestRow).toBeVisible();
        await latestRow.hover();
        await latestRow.getByTestId("message-pin-button").click();

        await expect(adminPage.getByTestId("conversation-pins-count")).toHaveText("3");
        await expect(alicePage.getByTestId("conversation-pins-count")).toHaveText("3");
        await expect(latestRow.getByTestId("message-pinned-badge")).toBeVisible();

        // Right-pane mutual exclusion: opening Members, then opening Pins replaces Members with Pins.
        await openChannelMembers(adminPage);
        await expect(adminPage.getByTestId("channel-members-panel")).toBeVisible();
        await adminPage.getByTestId("conversation-pins-toggle").click();
        await expect(adminPage.getByTestId("conversation-pins-panel")).toBeVisible();
        await expect(adminPage.getByTestId("channel-members-panel")).toHaveCount(0);

        // Docked Pins panel lists pinned messages newest-pinned-first.
        const pinItems = adminPage.getByTestId("pin-item");
        await expect(pinItems).toHaveCount(3);
        await expect(pinItems.nth(0)).toContainText("Fresh message to pin from hover bar");
        await expect(pinItems.nth(0)).toContainText("Pinned by Pins Admin");
        await expect(pinItems.nth(1)).toContainText("Pinned thread reply answer");
        await expect(pinItems.nth(1)).toContainText("Pinned by Alice Pins");
        await expect(pinItems.nth(2)).toContainText("Historical runbook anchor message");

        // Click-to-jump on the older pinned root Message anchors the timeline, highlights it, and shows Jump to latest.
        await pinItems.nth(2).getByTestId("pin-jump-button").click();
        await expect(adminPage).toHaveURL(
          new RegExp(`[?&]message=${oldRoot.message.sequence}(?:&|$)`),
        );
        const anchoredRow = adminPage.locator(
          `.message-item[data-message-id="${oldRoot.message.id}"]`,
        );
        await expect(anchoredRow).toBeVisible();
        await expect(adminPage.getByTestId("jump-to-latest-bar")).toBeVisible();

        // Click-to-jump on the pinned Reply opens the Thread panel directly (closing Pins) and displays the Reply.
        await pinItems.nth(1).getByTestId("pin-jump-button").click();
        await expect(adminPage.getByTestId("thread-panel")).toBeVisible();
        await expect(adminPage.getByTestId("conversation-pins-panel")).toHaveCount(0);
        await expect(
          adminPage
            .getByTestId("thread-panel")
            .locator(`[data-message-id="${oldReply.message.id}"]`),
        ).toBeVisible();

        // Alice opens Pins panel and unpins the fresh message -> count drops to 2 live on both contexts.
        await alicePage.getByTestId("conversation-pins-toggle").click();
        await expect(alicePage.getByTestId("conversation-pins-panel")).toBeVisible();
        await alicePage
          .getByTestId("pin-item")
          .filter({ hasText: "Fresh message to pin from hover bar" })
          .getByTestId("pin-unpin-button")
          .click();
        await expect(alicePage.getByTestId("conversation-pins-count")).toHaveText("2");
        await expect(adminPage.getByTestId("conversation-pins-count")).toHaveText("2");

        // Deleting a pinned Reply auto-unpins it live in Alice's open Pins panel!
        const deleteRes = await alice.client.delete(`/api/messages/${oldReply.message.id}`);
        expect(deleteRes.status).toBe(200);
        await expect(alicePage.getByTestId("conversation-pins-count")).toHaveText("1");
        await expect(alicePage.getByTestId("pin-item")).toHaveCount(1);
        await expect(alicePage.getByTestId("pin-item").first()).toContainText(
          "Historical runbook anchor message",
        );

        expect(adminMonitor.externalRequests).toEqual([]);
        expect(adminMonitor.failedRequests).toEqual([]);
        expect(adminMonitor.consoleErrors).toEqual([]);
        expect(aliceMonitor.externalRequests).toEqual([]);
        expect(aliceMonitor.failedRequests).toEqual([]);
        expect(aliceMonitor.consoleErrors).toEqual([]);
      } finally {
        await adminContext.close();
        await aliceContext.close();
      }
    },
    {
      env: {
        MESSAGE_SEND_RATE_LIMIT_MAX: "200",
      },
    },
  );
});

test("shows a pinned Message's new text when it is edited while the Pins load", async ({
  page,
}) => {
  await withApp(async (app) => {
    const email = "pin-edit@example.test";
    const password = uniquePassword("pin-edit");
    const setup = await completeFirstRunSetup(app, {
      workspaceName: "Pin Edit Workspace",
      email,
      handle: "pin-edit",
      displayName: "Pin Editor",
      password,
    });
    expect(setup.response.status).toBe(201);
    // Not the Channel that Confab opens on: the opening answer brings those Pins along.
    const { channel } = await createChannel(setup.client, { slug: "later", visibility: "public" });
    const { message } = await sendMessage(setup.client, channel.id, { body: "Old pinned text" });
    expect(
      (
        await setup.client.post(`/api/conversations/${channel.id}/pins`, {
          json: { messageId: message.id },
        })
      ).status,
    ).toBe(201);

    // The server answers before the edit, and the answer reaches the page after it.
    let answered = (): void => {};
    const pinsAnswered = new Promise<void>((resolve) => (answered = resolve));
    let release = (): void => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    await page.route(`**/api/conversations/${channel.id}/pins`, async (route) => {
      const response = await route.fetch();
      answered();
      await released;
      await route.fulfill({ response });
    });

    await signInThroughUi(page, app, email, password);
    await waitForRealtimeConnected(page);
    await page.getByRole("link", { name: "#later" }).click();
    await pinsAnswered;
    await expect(page.locator(`.message-item[data-message-id="${message.id}"]`)).toContainText(
      "Old pinned text",
    );
    const edited = await setup.client.patch(`/api/messages/${message.id}`, {
      json: { body: "New pinned text" },
    });
    expect(edited.status).toBe(200);
    await expect(page.locator(`.message-item[data-message-id="${message.id}"]`)).toContainText(
      "New pinned text",
    );
    release();

    await page.getByTestId("conversation-pins-toggle").click();
    await expect(page.getByTestId("pin-item")).toHaveCount(1);
    await expect(page.getByTestId("pin-item")).toContainText("New pinned text");
  });
});

test("follows Pins in a DM live", async ({ page }) => {
  await withApp(async (app) => {
    const email = "dm-pins@example.test";
    const password = uniquePassword("dm-pins");
    const setup = await completeFirstRunSetup(app, {
      workspaceName: "DM Pins Workspace",
      email,
      handle: "dm-pins",
      displayName: "DM Pinner",
      password,
    });
    expect(setup.response.status).toBe(201);
    const alice = await joinViaInvite(app, setup.client, {
      email: "dm-pins-alice@example.test",
      handle: "dm-pins-alice",
      displayName: "Alice Pins",
    });
    const { message } = await sendDirectMessage(
      alice.client,
      setup.response.json<AuthSessionResponse>().user.id,
      { body: "Pin me in the DM" },
    );
    const pinsPath = `/api/conversations/${message.conversationId}/pins`;

    await signInThroughUi(page, app, email, password);
    await waitForRealtimeConnected(page);
    await page
      .getByRole("navigation", { name: "Direct messages" })
      .getByRole("link", { name: /Alice Pins/ })
      .click();
    await expect(page.locator(`.message-item[data-message-id="${message.id}"]`)).toBeVisible();
    await expect(page.getByTestId("conversation-pins-count")).toHaveCount(0);

    expect((await alice.client.post(pinsPath, { json: { messageId: message.id } })).status).toBe(
      201,
    );
    await expect(page.getByTestId("conversation-pins-count")).toHaveText("1");
    await page.getByTestId("conversation-pins-toggle").click();
    await expect(page.getByTestId("pin-item")).toContainText("Pin me in the DM");

    expect((await alice.client.delete(`${pinsPath}/${message.id}`)).status).toBe(200);
    await expect(page.getByTestId("pin-item")).toHaveCount(0);
    await expect(page.getByTestId("conversation-pins-count")).toHaveCount(0);
  });
});

test("shows a Message as pinned at once while the Pins load, and why the Pins are refused", async ({
  page,
}) => {
  await withApp(async (app) => {
    const email = "pin-early@example.test";
    const password = uniquePassword("pin-early");
    const setup = await completeFirstRunSetup(app, {
      workspaceName: "Pin Early Workspace",
      email,
      handle: "pin-early",
      displayName: "Early Pinner",
      password,
    });
    expect(setup.response.status).toBe(201);
    // Not the Channel that Confab opens on: the opening answer brings those Pins along.
    const { channel } = await createChannel(setup.client, { slug: "later", visibility: "public" });
    const { message } = await sendMessage(setup.client, channel.id, { body: "Pin me early" });

    let release = (): void => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    await page.route(`**/api/conversations/${channel.id}/pins`, async (route) => {
      if (route.request().method() !== "GET") {
        await route.fallback();
        return;
      }
      await released;
      await route.fulfill({
        status: 403,
        json: { error: { code: "forbidden", message: "You cannot see these Pins." } },
      });
    });

    await signInThroughUi(page, app, email, password);
    await waitForRealtimeConnected(page);
    await page.getByRole("link", { name: "#later" }).click();
    const item = page.locator(`.message-item[data-message-id="${message.id}"]`);
    await clickMessageAction(item, item.getByRole("button", { name: "Pin message" }));
    await expect(page.getByTestId("conversation-pins-count")).toHaveText("1");
    await expect(item.getByRole("button", { name: "Unpin message" })).toBeAttached();

    release();
    await page.getByTestId("conversation-pins-toggle").click();
    await expect(page.getByTestId("conversation-pins-panel").getByRole("alert")).toHaveText(
      "You cannot see these Pins.",
    );
  });
});
