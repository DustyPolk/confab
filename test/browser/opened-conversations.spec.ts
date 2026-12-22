import { expect, test, type Page } from "@playwright/test";

import {
  completeFirstRunSetup,
  createChannel,
  joinViaInvite,
  sendDirectMessage,
  sendMessage,
  uniquePassword,
  type RunningApp,
} from "../harness";
import {
  controlRealtime,
  holdRealtime,
  signInThroughUi,
  signOutThroughUi,
  waitForRealtimeConnected,
  withApp,
} from "./support";

// What Confab keeps of the Conversations opened in a tab (ticket 06 of speed-and-security).

const email = "opened-admin@example.test";
const password = uniquePassword("opened-admin");

async function workspace(app: RunningApp) {
  const { client } = await completeFirstRunSetup(app, {
    workspaceName: "Opened",
    email,
    handle: "opened-admin",
    displayName: "Opened Admin",
    password,
  });
  const bob = await joinViaInvite(app, client, {
    email: "opened-bob@example.test",
    handle: "opened-bob",
    displayName: "Opened Bob",
    password: uniquePassword("opened-bob"),
  });
  const { channel: room } = await createChannel(bob.client, { slug: "room", visibility: "private" });
  const session = (await (await client.get("/api/auth/me")).json()) as { user: { id: string } };
  const added = await bob.client.post(`/api/channels/${room.id}/members`, {
    json: { userId: session.user.id },
  });
  expect(added.status).toBeLessThan(300);
  for (let i = 1; i <= 40; i += 1) {
    await sendMessage(bob.client, room.id, { body: `room message ${i}.` });
  }
  return { admin: client, adminId: session.user.id, bob, room };
}

const sidebarLink = (page: Page, name: string) =>
  page.getByLabel("Workspace sidebar").getByRole("link", { name });
const row = (page: Page, text: string) => page.locator("li.message-item", { hasText: text });

/** Lists the API requests made while `act` runs, and shortly after. */
async function requestsDuring(page: Page, act: () => Promise<void>): Promise<string[]> {
  const requests: string[] = [];
  const listen = (request: { method(): string; url(): string }): void => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith("/api/")) {
      requests.push(`${request.method()} ${pathname}`);
    }
  };
  page.on("request", listen);
  await act();
  await page.waitForTimeout(500);
  page.off("request", listen);
  return requests;
}

/** The first frame after following a link: what it shows, before any answer could arrive. */
async function firstFrameAfter(page: Page, href: string) {
  return page.evaluate(async (to) => {
    document.querySelector<HTMLAnchorElement>(`.slack-sidebar a[href="${to}"]`)!.click();
    await new Promise((resolve) => requestAnimationFrame(resolve));
    const list = document.querySelector(".timeline-scroll")!;
    const top = list.getBoundingClientRect().top;
    const first = [...list.querySelectorAll("li.message-item")].find(
      (item) => item.getBoundingClientRect().bottom > top,
    );
    return {
      text: list.textContent,
      loading: list.textContent.includes("Loading"),
      firstId: first?.getAttribute("data-message-id") ?? null,
      offset: first === undefined ? 0 : first.getBoundingClientRect().top - top,
      fromBottom: list.scrollHeight - list.scrollTop - list.clientHeight,
    };
  }, href);
}

const scrollPlace = (page: Page) =>
  page.evaluate(() => {
    const list = document.querySelector(".timeline-scroll")!;
    const top = list.getBoundingClientRect().top;
    const first = [...list.querySelectorAll("li.message-item")].find(
      (item) => item.getBoundingClientRect().bottom > top,
    )!;
    return {
      firstId: first.getAttribute("data-message-id"),
      offset: first.getBoundingClientRect().top - top,
    };
  });

test("going back shows the Conversation in the first frame, where it was left, with what is new", async ({
  page,
}) => {
  await withApp(async (app) => {
    const { bob, room, adminId } = await workspace(app);
    const dm = await sendDirectMessage(bob.client, adminId, { body: "hello from a DM." });
    const dmPath = `/dm/${dm.conversation.id}`;
    await signInThroughUi(page, app, email, password);
    await waitForRealtimeConnected(page);
    await sidebarLink(page, "room").click();
    const badge = page.locator(`li[data-conversation-id="${room.id}"] .unread-badge`);
    await expect(badge).toHaveCount(0);
    await expect(row(page, "room message 40.")).toBeInViewport();
    await page.locator(`a[href="${dmPath}"]`).click();
    await expect(row(page, "hello from a DM.")).toBeVisible();

    // At the newest Message: a new one is in view, and is then read.
    await sendMessage(bob.client, room.id, { body: "sent meanwhile." });
    await expect(badge).toHaveText("1");
    const frame = await firstFrameAfter(page, "/channels/room");
    expect(frame.loading).toBe(false);
    expect(frame.text).toContain("sent meanwhile.");
    expect(frame.fromBottom).toBeLessThan(2);
    await expect(badge).toHaveCount(0);

    // Scrolled up: the same Message is at the same height, and nothing is requested.
    await page.locator(".timeline-scroll").evaluate((list) => (list.scrollTop = 333));
    await page.waitForTimeout(100);
    const left = await scrollPlace(page);
    let back = frame;
    const requests = await requestsDuring(page, async () => {
      await firstFrameAfter(page, dmPath);
      await expect(row(page, "hello from a DM.")).toBeVisible();
      back = await firstFrameAfter(page, "/channels/room");
    });
    expect(back.firstId).toBe(left.firstId);
    expect(Math.abs(back.offset - left.offset)).toBeLessThan(2);
    expect(requests).toEqual([]);
    await page.waitForTimeout(200);
    expect(await scrollPlace(page)).toEqual({ firstId: left.firstId, offset: back.offset });
  });
});

test("the Messages above follow the first frame, and nothing on screen moves", async ({ page }) => {
  await withApp(async (app) => {
    await workspace(app);
    await signInThroughUi(page, app, email, password);
    await waitForRealtimeConnected(page);
    await sidebarLink(page, "room").click();
    await expect(row(page, "room message 40.")).toBeInViewport();
    await sidebarLink(page, "general").click();
    await expect(row(page, "room message 40.")).toHaveCount(0);

    // Slower, so that there is a moment between the two.
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
    // The same Messages stay in the same place in every frame, also when scrolled meanwhile.
    for (const scrollBy of [0, -60, -200]) {
      const frames = await page.evaluate(async (by) => {
        document.querySelector<HTMLAnchorElement>('.slack-sidebar a[href="/channels/room"]')!.click();
        const seen: { top: number; count: number }[] = [];
        const look = (): void => {
          const rows = [...document.querySelectorAll("li.message-item")];
          seen.push({ top: Math.round(rows.at(-1)!.getBoundingClientRect().top), count: rows.length });
        };
        const frame = (): Promise<unknown> => new Promise((resolve) => requestAnimationFrame(resolve));
        await frame();
        look();
        if (by !== 0) {
          // Just after the first frame is painted, which is the first moment to scroll.
          await new Promise((resolve) => {
            const channel = new MessageChannel();
            channel.port1.onmessage = resolve;
            channel.port2.postMessage(0);
          });
          const list = document.querySelector(".timeline-scroll")!;
          list.scrollTop += by;
          // The browser sends this in the next frame, which may be too late here.
          list.dispatchEvent(new Event("scroll"));
          seen.length = 0;
          look();
        }
        for (let i = 0; i < 40; i += 1) {
          await frame();
          look();
        }
        return seen;
      }, scrollBy);
      expect(new Set(frames.map(({ top }) => top)).size, JSON.stringify(frames)).toBe(1);
      expect(frames.at(-1)!.count).toBe(40);
      await page.locator(".timeline-scroll").evaluate((list) => (list.scrollTop = list.scrollHeight));
      await page.waitForTimeout(100);
      await sidebarLink(page, "general").click();
      await expect(row(page, "room message 40.")).toHaveCount(0);
    }

    // Find in page and selecting reach every Message, not only what is on screen.
    await sidebarLink(page, "room").click();
    await expect(page.locator("li.message-item")).toHaveCount(40);
    const { found, selected } = await page.evaluate(() => {
      const found = (window as unknown as { find(text: string): boolean }).find("room message 1.");
      getSelection()!.selectAllChildren(document.querySelector(".message-list")!);
      return { found, selected: getSelection()!.toString() };
    });
    expect(found).toBe(true);
    expect(selected).toContain("room message 1.");
    expect(selected).toContain("room message 40.");
    await expect(page.getByRole("listitem").filter({ hasText: "room message 1." })).toHaveCount(1);
  });
});

test("a Conversation that missed Messages while disconnected gets them on going back", async ({
  page,
}) => {
  await withApp(async (app) => {
    const { bob, room } = await workspace(app);
    const connection = await controlRealtime(page);
    await signInThroughUi(page, app, email, password);
    await waitForRealtimeConnected(page);
    await sidebarLink(page, "room").click();
    await expect(row(page, "room message 40.")).toBeInViewport();
    await sidebarLink(page, "general").click();
    await expect(page).toHaveURL(`${app.baseUrl}/`);

    await page.context().setOffline(true);
    const reconnected = connection.reconnect();
    await sendMessage(bob.client, room.id, { body: "sent while away." });
    await page.waitForTimeout(300);
    await page.context().setOffline(false);
    await reconnected;
    const frame = await firstFrameAfter(page, "/channels/room");
    expect(frame.loading).toBe(false);
    expect(frame.text).toContain("room message 40.");
    await expect(row(page, "sent while away.")).toBeInViewport();
  });
});

test("losing access and signing out leave nothing to go back to", async ({ page }) => {
  await withApp(async (app) => {
    const { bob, room, adminId } = await workspace(app);
    await signInThroughUi(page, app, email, password);
    await waitForRealtimeConnected(page);
    await sidebarLink(page, "room").click();
    await expect(row(page, "room message 40.")).toBeVisible();
    await sidebarLink(page, "general").click();
    await expect(page).toHaveURL(`${app.baseUrl}/`);

    const removed = await bob.client.delete(`/api/channels/${room.id}/members/${adminId}`);
    expect(removed.status).toBeLessThan(300);
    await expect(sidebarLink(page, "room")).toHaveCount(0);
    await page.goBack();
    await expect(page.getByRole("heading", { name: "Channel unavailable" })).toBeVisible();
    await expect(row(page, "room message")).toHaveCount(0);

    await signOutThroughUi(page);
    await expect(page).toHaveURL(`${app.baseUrl}/signin`);
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password").fill(password);
    const requests = await requestsDuring(page, async () => {
      await page.getByRole("button", { name: "Sign in" }).click();
      await waitForRealtimeConnected(page);
    });
    expect(requests).toContain("GET /api/opening");
  });
});

test("what happened before the first connection reaches a Conversation already left", async ({ page }) => {
  await withApp(async (app) => {
    const { bob, room, adminId } = await workspace(app);
    const { channel: other } = await createChannel(bob.client, { slug: "other", visibility: "private" });
    const added = await bob.client.post(`/api/channels/${other.id}/members`, {
      json: { userId: adminId },
    });
    expect(added.status).toBeLessThan(300);
    await sendMessage(bob.client, other.id, { body: "other message." });
    await signInThroughUi(page, app, email, password);
    await waitForRealtimeConnected(page);

    const connection = await holdRealtime(page);
    await page.goto(`${app.baseUrl}/channels/room`);
    await connection.requested;
    await expect(row(page, "room message 40.")).toBeInViewport();
    await sidebarLink(page, "other").click();
    await expect(row(page, "other message.")).toBeVisible();
    await sidebarLink(page, "general").click();
    await expect(page).toHaveURL(`${app.baseUrl}/`);

    await sendMessage(bob.client, room.id, { body: "sent before the connection." });
    const removed = await bob.client.delete(`/api/channels/${other.id}/members/${adminId}`);
    expect(removed.status).toBeLessThan(300);
    connection.release();
    await waitForRealtimeConnected(page);
    await expect(sidebarLink(page, "other")).toHaveCount(0);

    const frame = await firstFrameAfter(page, "/channels/room");
    expect(frame.loading).toBe(false);
    expect(frame.text).toContain("room message 40.");
    await expect(row(page, "sent before the connection.")).toBeInViewport();

    // Back past #general to the Channel that access was lost to.
    await page.goBack();
    await page.goBack();
    await expect(page.getByRole("heading", { name: "Channel unavailable" })).toBeVisible();
    await expect(row(page, "other message.")).toHaveCount(0);
  });
});

test("another Member who signs in to the same tab starts with nothing kept", async ({ page }) => {
  await withApp(async (app) => {
    const { admin, bob } = await workspace(app);
    const { channel: secret } = await createChannel(admin, { slug: "secret", visibility: "private" });
    await sendMessage(admin, secret.id, { body: "only for the Admin." });
    await signInThroughUi(page, app, email, password);
    await waitForRealtimeConnected(page);
    await sidebarLink(page, "secret").click();
    await expect(row(page, "only for the Admin.")).toBeVisible();
    await sidebarLink(page, "room").click();
    await expect(row(page, "room message 40.")).toBeVisible();

    await signOutThroughUi(page);
    await expect(page).toHaveURL(`${app.baseUrl}/signin`);
    await page.getByLabel("Email").fill(bob.email);
    await page.getByLabel("Password").fill(bob.password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await waitForRealtimeConnected(page);

    // Bob is in this one too, so it opens, but from the server.
    const requests = await requestsDuring(page, async () => {
      await sidebarLink(page, "room").click();
      await expect(row(page, "room message 40.")).toBeVisible();
    });
    expect(requests.some((request) => request.endsWith("/messages"))).toBe(true);
    await expect(sidebarLink(page, "secret")).toHaveCount(0);
    await page.evaluate(() => {
      history.pushState(null, "", "/channels/secret");
      dispatchEvent(new PopStateEvent("popstate"));
    });
    await expect(page.getByRole("heading", { name: "Channel unavailable" })).toBeVisible();
    await expect(row(page, "only for the Admin.")).toHaveCount(0);
  });
});
