import { expect, test, type Page } from "@playwright/test";

import {
  addReaction,
  completeFirstRunSetup,
  createChannel,
  editMessage,
  joinViaInvite,
  sendDirectMessage,
  sendMessage,
  sendReply,
  uniquePassword,
  type HttpClient,
} from "../harness";
import {
  monitorPage,
  signInThroughUi,
  waitForRealtimeConnected,
  withApp,
} from "./support";

function timeline(page: Page, slug: string) {
  return page.getByRole("region", { name: `#${slug} Messages` });
}

function messageItems(page: Page, slug: string) {
  return timeline(page, slug).getByRole("list", { name: "Messages" }).getByRole("listitem");
}

function threadRegion(page: Page) {
  return page.getByRole("region", { name: "Thread", exact: true });
}

function threadReplyItems(page: Page) {
  return threadRegion(page).getByRole("list", { name: "Replies" }).getByRole("listitem");
}

async function joinChannelThroughApi(client: HttpClient, channelId: string) {
  const response = await client.post(`/api/channels/${encodeURIComponent(channelId)}/join`);
  expect(response.status).toBe(200);
}

test("jumps to an older Message via ?message=<seq>, highlights it, tracks live tail without scroll-jumping, applies live edits/reactions, pages newer, and returns via Jump to latest", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await withApp(async (app) => {
    const adminEmail = "jump-browser-admin@example.test";
    const adminPassword = uniquePassword("jump-browser-admin");
    const setup = await completeFirstRunSetup(app, {
      workspaceName: "Jump Browser Workspace",
      email: adminEmail,
      handle: "jump-admin",
      displayName: "Jump Admin",
      password: adminPassword,
    });
    expect(setup.response.status).toBe(201);

    const bob = await joinViaInvite(app, setup.client, {
      email: "bob-jump-browser@example.test",
      handle: "bob-jump",
      displayName: "Bob Jump",
      password: uniquePassword("bob-jump"),
    });

    const room = await createChannel(setup.client, {
      slug: "history-room",
      visibility: "public",
    });
    await joinChannelThroughApi(bob.client, room.channel.id);

    // Seed 130 root Messages so seq 10 is deep in history and even after loading
    // one newer 50-message page (51..100), newer messages (101..130) still remain
    // so both "Load newer messages" and "Jump to latest" are exercised cleanly.
    const seededMessages = [];
    for (let i = 1; i <= 130; i += 1) {
      const body =
        i === 10
          ? "Historic milestone #10 @bob-jump"
          : `History entry #${i}`;
      const sent = await sendMessage(setup.client, room.channel.id, { body });
      seededMessages.push(sent.message);
    }
    const targetMsg = seededMessages[9]!; // sequence 10
    expect(targetMsg.sequence).toBe(10);

    const monitor = monitorPage(page, app, [401]);
    await signInThroughUi(page, app, bob.email, bob.password);
    await waitForRealtimeConnected(page);

    // Clicking the older root Mention from /mentions navigates to /channels/history-room?message=10
    // and loads the anchored window centered around sequence 10.
    await page
      .getByRole("navigation", { name: "Mentions" })
      .getByRole("link", { name: "Mentions", exact: true })
      .click();
    await expect(page).toHaveURL(`${app.baseUrl}/mentions`);
    const mentionItem = page
      .getByTestId("mention-item")
      .filter({ hasText: "Historic milestone #10" });
    await expect(mentionItem).toBeVisible();
    await mentionItem.getByTestId("mention-open-link").click();

    await expect(page).toHaveURL(`${app.baseUrl}/channels/history-room?message=10`);
    const targetRow = messageItems(page, "history-room").filter({
      hasText: "Historic milestone #10",
    });
    await expect(targetRow).toBeVisible();
    await expect(targetRow).toHaveAttribute("data-message-sequence", "10");
    await expect(targetRow).toHaveAttribute("data-highlighted", "true");

    // Because newer Messages exist beyond the anchored window (51..130), the
    // "Jump to latest" bar and "Load newer messages" button are visible, and
    // sequence 130 is NOT in the anchored DOM window.
    const jumpBar = page.getByTestId("jump-to-latest-bar");
    await expect(jumpBar).toBeVisible();
    await expect(page.getByTestId("jump-to-latest-copy")).toHaveText("Viewing older messages");
    await expect(page.getByTestId("load-newer-messages")).toBeVisible();
    await expect(
      messageItems(page, "history-room").filter({ hasText: "History entry #130" }),
    ).toHaveCount(0);

    // Live tail Message from Admin arrives while anchored: increments the
    // "Jump to latest" new-message count WITHOUT appending to the anchored DOM.
    await sendMessage(setup.client, room.channel.id, { body: "Brand new live message #131" });
    await expect(page.getByTestId("jump-to-latest-copy")).toHaveText(
      "Viewing older messages · 1 new message",
    );
    await expect(
      messageItems(page, "history-room").filter({ hasText: "Brand new live message #131" }),
    ).toHaveCount(0);

    // Live edit and Reaction on the visible anchored Message STILL apply live!
    await editMessage(setup.client, targetMsg.id, {
      body: "Historic milestone #10 edited @bob-jump",
    });
    await addReaction(setup.client, targetMsg.id, "🎯");
    await expect(targetRow).toContainText("Historic milestone #10 edited @bob-jump");
    await expect(targetRow).toContainText("🎯");

    // Clicking "Load newer messages" loads the next newer slice (51..100) while
    // keeping anchored mode active because 101..131 are still newer.
    await page.getByTestId("load-newer-messages").click();
    await expect(
      messageItems(page, "history-room").filter({ hasText: "History entry #60" }),
    ).toBeVisible();
    await expect(jumpBar).toBeVisible();

    // Clicking "Jump to latest" returns to live tail mode, clears `?message=`,
    // hides the Jump to latest bar, and shows the live newest Message #131.
    await page.getByTestId("jump-to-latest-button").click();
    await expect(page).toHaveURL(`${app.baseUrl}/channels/history-room`);
    await expect(jumpBar).toHaveCount(0);
    await expect(
      messageItems(page, "history-room").filter({ hasText: "Brand new live message #131" }),
    ).toBeVisible();

    // Subsequent live tail Messages append directly again.
    await sendMessage(setup.client, room.channel.id, { body: "Live message #132 after return" });
    await expect(
      messageItems(page, "history-room").filter({ hasText: "Live message #132 after return" }),
    ).toBeVisible();

    expect(monitor.externalRequests).toEqual([]);
    expect(monitor.failedRequests).toEqual([]);
    expect(monitor.consoleErrors).toEqual([]);
  }, {
    env: {
      MESSAGE_SEND_RATE_LIMIT_MAX: "200",
      MESSAGE_SEND_RATE_LIMIT_WINDOW_SECONDS: "60",
    },
  });
});

test("deep-linking ?message=<rootSeq>&thread=<rootId>&reply=<replyId> anchors the timeline, opens the Thread panel, and highlights the targeted Reply (Channel and DM)", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await withApp(async (app) => {
    const adminEmail = "jump-reply-admin@example.test";
    const adminPassword = uniquePassword("jump-reply-admin");
    const setup = await completeFirstRunSetup(app, {
      workspaceName: "Jump Reply Workspace",
      email: adminEmail,
      handle: "jump-reply-admin",
      displayName: "Jump Reply Admin",
      password: adminPassword,
    });
    expect(setup.response.status).toBe(201);

    const bob = await joinViaInvite(app, setup.client, {
      email: "bob-jump-reply@example.test",
      handle: "bob-jump-reply",
      displayName: "Bob Jump Reply",
      password: uniquePassword("bob-jump-reply"),
    });
    const bobUserId = bob.response.json<{ user: { id: string } }>().user.id;

    const room = await createChannel(setup.client, {
      slug: "thread-jump-room",
      visibility: "public",
    });
    await joinChannelThroughApi(bob.client, room.channel.id);

    // Create a root at sequence 1 with 3 replies, followed by 60 more roots so root 1 is deep in history.
    const root1 = await sendMessage(setup.client, room.channel.id, {
      body: "Ancient thread root #1",
    });
    await sendReply(setup.client, room.channel.id, root1.message.id, { body: "Reply one" });
    const targetReply = await sendReply(setup.client, room.channel.id, root1.message.id, {
      body: "Target reply two",
    });
    await sendReply(setup.client, room.channel.id, root1.message.id, { body: "Reply three" });
    for (let i = 1; i <= 60; i += 1) {
      await sendMessage(setup.client, room.channel.id, { body: `Later root #${i}` });
    }

    // Also create a DM with a root and Reply to verify DM ?message=&thread=&reply= deep links.
    const dmRoot = await sendDirectMessage(setup.client, bobUserId, { body: "DM root one" });
    const dmReply = await sendReply(setup.client, dmRoot.conversation.id, dmRoot.message.id, {
      body: "DM targeted reply",
    });

    const monitor = monitorPage(page, app, [401]);
    await signInThroughUi(page, app, bob.email, bob.password);
    await waitForRealtimeConnected(page);

    // Navigate directly to the Channel root + Thread Reply deep link.
    const channelReadSettled = page.waitForResponse(
      (res) =>
        res.request().method() === "POST" &&
        res.url().includes(`/api/conversations/${encodeURIComponent(room.channel.id)}/read`) &&
        res.status() === 200,
    );
    await page.goto(
      `${app.baseUrl}/channels/thread-jump-room?message=${root1.message.sequence}&thread=${encodeURIComponent(root1.message.id)}&reply=${encodeURIComponent(targetReply.message.id)}`,
    );

    // Main timeline anchors around sequence 1 and shows Jump to latest.
    const rootRow = messageItems(page, "thread-jump-room").filter({
      hasText: "Ancient thread root #1",
    });
    await expect(rootRow).toBeVisible();
    await expect(page.getByTestId("jump-to-latest-bar")).toBeVisible();

    // Thread panel opens and highlights the targeted Reply.
    await expect(threadRegion(page)).toBeVisible();
    const highlightedReply = threadReplyItems(page).filter({ hasText: "Target reply two" });
    await expect(highlightedReply).toBeVisible();
    await expect(highlightedReply).toHaveAttribute("data-highlighted", "true");
    await channelReadSettled;

    // Navigate directly to the DM ?message=&thread=&reply= deep link.
    await page.goto(
      `${app.baseUrl}/dm/${encodeURIComponent(dmRoot.conversation.id)}?message=${dmRoot.message.sequence}&thread=${encodeURIComponent(dmRoot.message.id)}&reply=${encodeURIComponent(dmReply.message.id)}`,
    );
    await expect(
      page.getByRole("region", { name: "Messages with Jump Reply Admin" }).getByText("DM root one"),
    ).toBeVisible();
    await expect(threadRegion(page)).toBeVisible();
    const highlightedDmReply = threadReplyItems(page).filter({ hasText: "DM targeted reply" });
    await expect(highlightedDmReply).toBeVisible();
    await expect(highlightedDmReply).toHaveAttribute("data-highlighted", "true");

    expect(monitor.externalRequests).toEqual([]);
    expect(monitor.failedRequests).toEqual([]);
    expect(monitor.consoleErrors).toEqual([]);
  }, {
    env: {
      MESSAGE_SEND_RATE_LIMIT_MAX: "200",
      MESSAGE_SEND_RATE_LIMIT_WINDOW_SECONDS: "60",
    },
  });
});
