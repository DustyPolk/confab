import { expect, test, type Page } from "@playwright/test";

import {
  completeFirstRunSetup,
  createChannel,
  joinViaInvite,
  sendMessage,
  uniquePassword,
} from "../harness";
import {
  horizontalOverflow,
  monitorPage,
  signInThroughUi,
  waitForRealtimeConnected,
  withApp,
} from "./support";

/** Page sizes in Safari on iPhone Duo, from WebKit's Safari 27.1 notes, and on an iPad. */
const DUO_CLOSED = { width: 382, height: 580 };
const SIZES = [
  DUO_CLOSED,
  { width: 594, height: 368 },
  { width: 669, height: 867 },
  { width: 951, height: 585 },
  { width: 820, height: 1106 },
];

async function expectInside(page: Page, testId: string): Promise<void> {
  const viewport = page.viewportSize()!;
  // A sheet slides in from below on a phone.
  await expect(async () => {
    const box = (await page.getByTestId(testId).boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
    expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
  }).toPass({ timeout: 2_000 });
}

test("chats and runs a board by touch on phones, a foldable, and a tablet", async ({ browser }) => {
  test.setTimeout(60_000);
  await withApp(async (app) => {
    const password = uniquePassword("touch-admin");
    const setup = await completeFirstRunSetup(app, {
      workspaceName: "Touch",
      email: "touch-admin@example.test",
      handle: "dana",
      displayName: "Dana Admin",
      password,
    });
    const alice = await joinViaInvite(app, setup.client, {
      email: "touch-alice@example.test",
      handle: "alice",
      displayName: "Alice Member",
    });
    const { channel } = await createChannel(setup.client, {
      slug: "a-channel-with-a-long-name",
      visibility: "public",
    });
    await alice.client.post(`/api/channels/${channel.id}/join`);
    for (let index = 1; index <= 20; index += 1) {
      await sendMessage(alice.client, channel.id, { body: `Update ${index}` });
    }
    const created = await setup.client.post(`/api/channels/${channel.id}/projects`, {
      json: { name: "Relaunch" },
    });
    const projectId = created.json<{ project: { id: string } }>().project.id;
    for (const title of ["Write copy", "Pick a font"]) {
      await setup.client.post(`/api/projects/${projectId}/tasks`, { json: { title } });
    }

    const context = await browser.newContext({ viewport: DUO_CLOSED, hasTouch: true, isMobile: true });
    // Safari before 27.3 covers the page with the keyboard, so there the app makes the room.
    await context.addInitScript(() => {
      const supports = CSS.supports.bind(CSS) as (property: string, value?: string) => boolean;
      CSS.supports = (property: string, value?: string) =>
        property === "-webkit-touch-callout" ||
        (value === undefined ? supports(property) : supports(property, value));
    });
    const page = await context.newPage();
    const monitor = monitorPage(page, app, [401]);
    try {
      await signInThroughUi(page, app, "touch-admin@example.test", password);
      await page.goto(`${app.baseUrl}/channels/${channel.slug}`);
      await waitForRealtimeConnected(page);
      const messages = page.getByRole("list", { name: "Messages", exact: true });
      const last = messages.getByRole("listitem").filter({ hasText: "Update 20" });

      // Unfolding only resizes the page: the newest Message stays in view at every size.
      for (const size of [...SIZES, DUO_CLOSED]) {
        await page.setViewportSize(size);
        await expect(last).toBeInViewport({ ratio: 1 });
        expect(await horizontalOverflow(page)).toBe(0);
        // A phone keeps this in the Members pane.
        if (size.width > 760) {
          await page.getByTestId("notification-preference-trigger").tap();
          await expectInside(page, "notification-preference-menu");
          await page.getByTestId("notification-preference-trigger").tap();
        }

        // Hover controls would cover every Message here, so one button opens the menu instead.
        await expect(last.getByTestId("message-hover-bar")).toBeHidden();
        await last.getByRole("button", { name: "Message actions" }).tap();
        await expectInside(page, "context-menu");
        await page.getByRole("menuitem", { name: "Add reaction" }).tap();
        await page.getByRole("menuitem", { name: "More…" }).tap();
        await expectInside(page, "reaction-picker");
        await page.keyboard.press("Escape");
        await expect(page.getByTestId("reaction-picker")).toHaveCount(0);
      }

      // What the narrow header leaves out is in the Members pane, which covers the screen.
      await expect(page.getByRole("button", { name: "Leave Channel" })).toHaveCount(0);
      await page.getByTestId("channel-members-toggle").tap();
      expect(await page.getByTestId("channel-members-panel").boundingBox()).toEqual({
        x: 0,
        y: 0,
        ...DUO_CLOSED,
      });
      await expect(page.getByRole("button", { name: "Leave Channel" })).toBeVisible();
      await page.getByRole("button", { name: "Set topic" }).tap();
      await expect(page.getByRole("dialog")).toBeVisible();
      await page.getByRole("button", { name: "Cancel" }).tap();
      await page.getByRole("button", { name: "Close members" }).tap();

      // An on-screen keyboard has no Shift+Enter, so Enter starts a new line and Send sends.
      const composer = page.getByLabel("Message text");
      await composer.tap();
      await expect(composer).toBeFocused();
      await expect(composer).toHaveCSS("opacity", "1");
      await composer.pressSequentially("First line");
      await composer.press("Enter");
      await composer.pressSequentially("second line");
      await expect(composer).toHaveValue("First line\nsecond line");

      // The composer and the header stay above an open keyboard.
      const keyboard = (height: number | null, scrollBy = 0) =>
        page.evaluate(([visible, scroll]) => {
          document.querySelector(".timeline-scroll")?.scrollBy(0, scroll);
          const viewport = window.visualViewport!;
          if (visible === null) {
            Reflect.deleteProperty(viewport, "height");
          } else {
            Object.defineProperty(viewport, "height", { configurable: true, value: visible });
          }
          viewport.dispatchEvent(new Event("resize"));
        }, [height, scrollBy] as const);
      await keyboard(300);
      const dock = (await page.locator(".composer-dock").boundingBox())!;
      expect(dock.y + dock.height).toBeLessThanOrEqual(300);
      await expect(last).toBeInViewport({ ratio: 1 });
      await keyboard(null);
      await expect(page.locator(".shell")).toHaveCSS("height", `${DUO_CLOSED.height}px`);
      // The keyboard can open while the list still has a scroll to report, which must not unpin it.
      await page.evaluate(
        () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
      );
      await keyboard(300, -1);
      await expect(last).toBeInViewport({ ratio: 1 });
      await keyboard(null);
      await expect(page.locator(".shell")).toHaveCSS("height", `${DUO_CLOSED.height}px`);
      await page.getByRole("button", { name: "Send" }).tap();
      await expect(messages.getByRole("listitem").filter({ hasText: "second line" })).toBeVisible();

      // A field further up the page stays in view as well, with the way back above it.
      await page.goto(`${app.baseUrl}/channels/${channel.slug}/projects/${projectId}`);
      const newTask = page.getByRole("textbox", { name: "Add a task to To do" });
      await newTask.tap();
      await expect(newTask).toBeFocused();
      await keyboard(220);
      const field = (await newTask.boundingBox())!;
      expect(field.y + field.height).toBeLessThanOrEqual(220);
      await expect(page.getByRole("link", { name: "All projects" })).toBeInViewport({ ratio: 1 });
      await keyboard(null);

      // Press and hold a card, then drag it; the board scrolls to the next column.
      await page.goto(`${app.baseUrl}/channels/${channel.slug}/projects/${projectId}?view=board`);
      const card = page.getByTestId("task-card").filter({ hasText: "Write copy" });
      const box = (await card.boundingBox())!;
      const start = { x: Math.round(box.x + 40), y: Math.round(box.y + box.height / 2) };
      const cdp = await context.newCDPSession(page);
      const touch = (type: "touchStart" | "touchMove" | "touchEnd", x = 0, y = 0) =>
        cdp.send("Input.dispatchTouchEvent", {
          type,
          touchPoints: type === "touchEnd" ? [] : [{ x, y }],
        });
      const inProgress = page.getByRole("region", { name: "In progress" });
      await touch("touchStart", start.x, start.y);
      await expect(page.locator(".task-card--held")).toBeVisible();
      await touch("touchMove", 300, start.y);
      await touch("touchMove", 374, start.y);
      await expect
        .poll(async () => (await inProgress.boundingBox())!.x, { intervals: [20] })
        .toBeLessThan(150);
      await touch("touchMove", 200, start.y);
      await touch("touchEnd");
      await expect(inProgress.getByTestId("task-card")).toHaveText([/Write copy/]);
      await expect(page.locator(".task-card--held")).toHaveCount(0);
      await expect(page.getByTestId("task-page")).toHaveCount(0);

      // A tap still opens the card, over the whole screen.
      await inProgress.getByTestId("task-card").tap();
      await expect(page.getByTestId("task-page")).toBeVisible();

      // On a phone's side the open whiteboard has no tab row, and its back arrow leads out.
      await page.setViewportSize({ width: 594, height: 368 });
      await page.goto(`${app.baseUrl}/channels/${channel.slug}/whiteboards`);
      await page.getByRole("textbox", { name: "New whiteboard name" }).fill("Sketch");
      await page.keyboard.press("Enter");
      const canvas = page.locator("canvas.interactive");
      await expect(canvas).toBeVisible();
      await expect(page.locator(".channel-tabs")).toBeHidden();
      expect((await canvas.boundingBox())!.height).toBe(368);
      expect(await horizontalOverflow(page)).toBe(0);
      await page.getByRole("link", { name: "All whiteboards" }).tap();
      await expect(page.locator(".channel-tabs")).toBeVisible();
      // The editor still listens for `unload`, which Chrome is phasing out.
      monitor.consoleErrors = monitor.consoleErrors.filter(
        (text) => !text.includes("unload is not allowed"),
      );
      expect(monitor).toEqual({ externalRequests: [], failedRequests: [], consoleErrors: [] });
    } finally {
      await context.close();
    }
  });
});
