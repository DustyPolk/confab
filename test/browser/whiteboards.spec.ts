import { expect, test, type Page } from "@playwright/test";

import type { AuthSessionResponse } from "../../src/shared/api";
import { completeFirstRunSetup, joinViaInvite, uniquePassword } from "../harness";
import { monitorPage, signInThroughUi, waitForRealtimeConnected, withApp } from "./support";

/** Set to a directory to keep pictures of each screen. */
const SHOTS = process.env.CONFAB_PROJECT_SHOTS;
async function shot(page: Page, name: string): Promise<void> {
  if (SHOTS !== undefined) {
    await page.screenshot({ path: `${SHOTS}/${name}.png` });
  }
}

/** Drags on the drawing surface, in pixels from its center. */
async function drag(page: Page, from: [number, number], to: [number, number]): Promise<void> {
  const box = (await page.locator("canvas.interactive").boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x + from[0], y + from[1]);
  await page.mouse.down();
  await page.mouse.move(x + (from[0] + to[0]) / 2, y + (from[1] + to[1]) / 2, { steps: 4 });
  await page.mouse.move(x + to[0], y + to[1], { steps: 4 });
  await page.mouse.up();
}

test("two members draw on one whiteboard together", async ({ browser }) => {
  await withApp(async (app) => {
    const password = uniquePassword("whiteboards-admin");
    const setup = await completeFirstRunSetup(app, {
      workspaceName: "Whiteboards Browser",
      email: "whiteboards-admin@example.test",
      handle: "dana",
      displayName: "Dana Admin",
      password,
    });
    const alice = await joinViaInvite(app, setup.client, {
      email: "whiteboards-alice@example.test",
      handle: "alice",
      displayName: "Alice Member",
    });

    const adminContext = await browser.newContext({ deviceScaleFactor: 2 });
    const aliceContext = await browser.newContext();
    const admin = await adminContext.newPage();
    const member = await aliceContext.newPage();
    const adminMonitor = monitorPage(admin, app, [401]);
    const memberMonitor = monitorPage(member, app, [401]);

    /** Live elements as the server has them. */
    let id = "";
    type Stored = { type: string; text?: string; version: number };
    const stored = async (): Promise<Stored[]> => {
      const response = await setup.client.get(`/api/whiteboards/${id}`);
      return response.json<{ elements: Stored[] }>().elements;
    };
    const types = async () => (await stored()).map((element) => element.type).sort();
    /** Waits until no more saves arrive. The editor saves every 400 ms while someone draws. */
    const drawingSettled = async (): Promise<void> => {
      let before = "";
      const unchanged = async (): Promise<boolean> => {
        const now = JSON.stringify(await stored());
        const same = now === before;
        before = now;
        return same;
      };
      await expect.poll(unchanged, { intervals: [1_000], timeout: 15_000 }).toBe(true);
    };

    try {
      await signInThroughUi(admin, app, "whiteboards-admin@example.test", password);
      await signInThroughUi(member, app, alice.email, alice.password);
      await waitForRealtimeConnected(admin);
      await waitForRealtimeConnected(member);

      // Alice has the empty list open and sees the whiteboard appear.
      await member.getByRole("link", { name: "Whiteboards", exact: true }).click();
      await expect(member.getByText("No whiteboards in #general yet")).toBeVisible();
      await admin.getByRole("link", { name: "Whiteboards", exact: true }).click();
      await admin.getByRole("textbox", { name: "New whiteboard name" }).fill("Launch plan");
      await admin.keyboard.press("Enter");
      await expect(admin.getByRole("heading", { name: "Launch plan" })).toBeVisible();
      id = new URL(admin.url()).pathname.split("/").at(-1)!;
      await member.getByRole("link", { name: "Launch plan" }).click();
      await expect(member.locator("canvas.interactive")).toBeVisible();
      await expect(admin.locator("canvas.interactive")).toBeVisible();

      // Each draws a shape, and both end up with both.
      await admin.keyboard.press("r");
      await drag(admin, [-250, -80], [-60, 40]);
      await expect.poll(types).toEqual(["rectangle"]);
      await member.keyboard.press("o");
      await drag(member, [60, -80], [250, 40]);
      await expect.poll(types).toEqual(["ellipse", "rectangle"]);
      await expect(member.getByTestId("whiteboard-status")).toHaveText("Saved");

      // Admin selects what Alice drew, which only works if it arrived, and labels it.
      // Half an ellipse is saved while she drags, and a label beside it would not be part of it.
      await drawingSettled();
      await admin.keyboard.press("Escape");
      await admin.keyboard.press("v");
      const box = (await admin.locator("canvas.interactive").boundingBox())!;
      await admin.mouse.dblclick(box.x + box.width / 2 + 155, box.y + box.height / 2 - 20);
      await admin.keyboard.type("Ship it");
      const label = async () => (await stored()).find((element) => element.type === "text");
      // The empty text shape can be saved before the text that was typed into it.
      await expect.poll(async () => (await label())?.text).toBe("Ship it");
      // Leaving the text box counts as one more edit. Deleting the label before that edit
      // arrives makes two edits at the same time, and then either one may win.
      const typedVersion = (await label())!.version;
      const labelReachedAlice = member.waitForResponse(async (response) => {
        if (!response.url().includes(`/api/whiteboards/${id}?since=`)) {
          return false;
        }
        const { elements } = (await response.json()) as { elements: Stored[] };
        return elements.some(({ type, version }) => type === "text" && version > typedVersion);
      });
      await admin.keyboard.press("Escape");
      await expect.poll(types).toEqual(["ellipse", "rectangle", "text"]);
      await shot(admin, "whiteboard");
      await shot(member, "whiteboard-member");

      // Alice erases everything, the label included, so its last edit must be on her screen.
      // Admin's copy follows, so nothing comes back.
      await labelReachedAlice;
      await member.keyboard.press("Escape");
      await member.keyboard.press("ControlOrMeta+a");
      await member.keyboard.press("Delete");
      await expect.poll(types).toEqual([]);

      // Leaving right after a stroke still saves it, and it is there on return.
      await admin.keyboard.press("p");
      await drag(admin, [-100, -50], [100, 80]);
      await admin.getByRole("link", { name: "All whiteboards" }).click();
      await expect.poll(types).toEqual(["freedraw"]);
      await admin.getByRole("link", { name: "Launch plan" }).click();
      await expect(admin.locator("canvas.interactive")).toBeVisible();

      // Alice deletes nothing she did not create; Admin does, and Alice is told.
      await expect(member.getByRole("button", { name: "Delete whiteboard" })).toHaveCount(0);
      await admin.getByRole("button", { name: "Delete whiteboard" }).click();
      await admin.getByRole("button", { name: "Delete whiteboard" }).click();
      await expect(admin.getByText("No whiteboards in #general yet")).toBeVisible();
      await expect(member.getByText("This whiteboard is not available")).toBeVisible();
    } finally {
      await adminContext.close();
      await aliceContext.close();
    }
    for (const monitor of [adminMonitor, memberMonitor]) {
      // The editor still listens for `unload`, which Chrome is phasing out.
      monitor.consoleErrors = monitor.consoleErrors.filter(
        (text) => !text.includes("unload is not allowed"),
      );
      expect(monitor).toEqual({ externalRequests: [], failedRequests: [], consoleErrors: [] });
    }
  });
});

test("shapes that share a place in the drawing order are not saved again by every editor", async ({
  browser,
}) => {
  await withApp(async (app) => {
    const password = uniquePassword("whiteboards-order");
    const setup = await completeFirstRunSetup(app, {
      workspaceName: "Whiteboards Order",
      email: "whiteboards-order@example.test",
      handle: "dana",
      displayName: "Dana Admin",
      password,
    });
    const generalId = setup.response.json<AuthSessionResponse>().generalChannel.id;
    const created = await setup.client.post(`/api/channels/${generalId}/whiteboards`, {
      json: { name: "Launch plan" },
    });
    const { id } = created.json<{ whiteboard: { id: string } }>().whiteboard;

    // What the server holds after two Members each drew their first shape at once.
    const shape = (shapeId: string, x: number) => ({
      id: shapeId,
      type: "rectangle",
      x,
      y: 0,
      width: 80,
      height: 60,
      index: "a0",
      version: 3,
      versionNonce: 1_000,
      isDeleted: false,
    });
    const saved = await setup.client.post(`/api/whiteboards/${id}/elements`, {
      json: { elements: [shape("first", 0), shape("second", 200)] },
    });
    expect(saved.status).toBe(200);
    const versions = async () => {
      const response = await setup.client.get(`/api/whiteboards/${id}`);
      return response
        .json<{ elements: Array<{ id: string; type: string; version: number }> }>()
        .elements.map((element) =>
          element.type === "freedraw" ? "stroke" : `${element.id} ${element.version}`,
        )
        .sort();
    };

    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await signInThroughUi(page, app, "whiteboards-order@example.test", password);
      await waitForRealtimeConnected(page);
      await page.getByRole("link", { name: "Whiteboards", exact: true }).click();
      await page.getByRole("link", { name: "Launch plan" }).click();
      await expect(page.locator("canvas.interactive")).toBeVisible();

      // Only the stroke is new, so only the stroke is saved.
      await page.keyboard.press("p");
      await drag(page, [-100, 120], [100, 160]);
      await expect.poll(versions).toEqual(["first 3", "second 3", "stroke"]);
      await expect(page.getByTestId("whiteboard-status")).toHaveText("Saved");

      // The same holds for a shape that arrives while the Whiteboard is open.
      await setup.client.post(`/api/whiteboards/${id}/elements`, {
        json: { elements: [shape("third", 400)] },
      });
      await page.keyboard.press("p");
      await drag(page, [-100, 180], [100, 200]);
      await expect
        .poll(versions)
        .toEqual(["first 3", "second 3", "stroke", "stroke", "third 3"]);
    } finally {
      await context.close();
    }
  });
});
