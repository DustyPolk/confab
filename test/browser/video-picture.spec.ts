import { expect, test } from "@playwright/test";

import type { AuthSessionResponse } from "../../src/shared/api";
import {
  completeFirstRunSetup,
  createChannel,
  joinViaInvite,
  sendMessage,
  uniquePassword,
  uploadPendingAttachment,
  videoBytes,
} from "../harness";
import { signInThroughUi, waitForRealtimeConnected, withApp } from "./support";

test("a video keeps its first picture while its Message is kept, also when going back to it", async ({ page }) => {
  await withApp(async (app) => {
    const email = "admin-picture@example.test";
    const password = uniquePassword("admin-picture");
    const { client, response } = await completeFirstRunSetup(app, { email, password });
    const { id } = response.json<AuthSessionResponse>().generalChannel;
    const { attachment } = await uploadPendingAttachment(client, {
      filename: "clip.webm",
      contentType: "video/webm",
      bytes: videoBytes("webm"),
    });
    const { message } = await sendMessage(client, id, { body: "", attachmentIds: [attachment.id] });
    await signInThroughUi(page, app, email, password);
    await page.goto(app.url("/channels/general"));
    await waitForRealtimeConnected(page);
    const clip = page.locator('video[aria-label="clip.webm"]');
    /** What the player shows as a picture of the page, which an iPhone also shows while a swipe moves the screen. */
    const picture = () =>
      clip.evaluate(async (element: HTMLVideoElement) => {
        const image = new Image();
        image.src = element.poster;
        await image.decode().catch(() => undefined);
        return { width: image.naturalWidth, height: image.naturalHeight, sought: element.src.includes("#t=") };
      });
    const kept = { width: 48, height: 80, sought: false };
    await expect.poll(picture).toEqual(kept);
    expect(await clip.evaluate((element: HTMLVideoElement) => element.paused)).toBe(true);

    // From here on, no video arrives. Each time, the picture is there with the player.
    await page.route("**/api/attachments/**", () => undefined);
    const tab = (name: string) => page.getByRole("navigation", { name: "#general sections" }).getByRole("link", { name });
    for (const reaction of ["👍", "🎉"]) {
      await tab("Whiteboards").click();
      await expect(clip).toHaveCount(0);
      await page.goBack();
      await expect(clip).toBeVisible();
      expect(await picture()).toEqual(kept);
      // Somebody reacts, so the Message comes again from the server.
      expect((await client.post(`/api/messages/${message.id}/reactions`, { json: { emoji: reaction } })).ok).toBe(true);
      await expect(page.locator(`[data-message-id="${message.id}"]`)).toContainText(reaction);
      expect(await picture()).toEqual(kept);
    }

    // It is only in the memory of this tab.
    await page.reload();
    await expect(clip).toBeVisible();
    expect((await picture()).width).toBe(0);
    await page.unrouteAll();
    await page.reload();
    await expect.poll(picture).toEqual(kept);
    // Playing goes on from the picture to the video.
    await clip.evaluate((element: HTMLVideoElement) => element.play());
    await expect.poll(() => clip.evaluate((element: HTMLVideoElement) => element.currentTime)).toBeGreaterThan(0.3);
  });
});

test("the picture of a video goes with access to it", async ({ page }) => {
  await withApp(async (app) => {
    const adminPassword = uniquePassword("admin-gone");
    const { client: admin } = await completeFirstRunSetup(app, { email: "admin-gone@example.test", password: adminPassword });
    const email = "member-gone@example.test";
    const password = uniquePassword("member-gone");
    const joined = await joinViaInvite(app, admin, { email, password });
    const userId = joined.response.json<AuthSessionResponse>().user.id;
    const { channel } = await createChannel(admin, { slug: "films", visibility: "private" });
    const members = `/api/channels/${channel.id}/members`;
    expect((await admin.post(members, { json: { userId } })).ok).toBe(true);
    const { attachment } = await uploadPendingAttachment(admin, {
      filename: "clip.webm",
      contentType: "video/webm",
      bytes: videoBytes("webm"),
    });
    await sendMessage(admin, channel.id, { body: "", attachmentIds: [attachment.id] });
    await signInThroughUi(page, app, email, password);
    await page.goto(app.url("/channels/films"));
    await waitForRealtimeConnected(page);
    const clip = page.locator('video[aria-label="clip.webm"]');
    await expect(clip).toHaveAttribute("poster", /^data:image/);

    await page.route("**/api/attachments/**", () => undefined);
    expect((await admin.delete(`${members}/${userId}`)).ok).toBe(true);
    await expect(clip).toHaveCount(0);
    expect((await admin.post(members, { json: { userId } })).ok).toBe(true);
    // As a link in the page, so that the tab stays the same.
    await page.evaluate(() => {
      window.history.pushState(null, "", "/channels/films");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await expect(clip).toBeVisible();
    await expect(clip).not.toHaveAttribute("poster");
  });
});

test("a video without a picture stays where somebody moved it", async ({ page }) => {
  await withApp(async (app) => {
    const email = "admin-moved@example.test";
    const password = uniquePassword("admin-moved");
    const { client, response } = await completeFirstRunSetup(app, { email, password });
    const { attachment } = await uploadPendingAttachment(client, {
      filename: "clip.webm",
      contentType: "video/webm",
      bytes: videoBytes("webm"),
    });
    const { id } = response.json<AuthSessionResponse>().generalChannel;
    await sendMessage(client, id, { body: "", attachmentIds: [attachment.id] });
    // As with a video that begins black: there is nothing to keep at the start.
    await page.addInitScript(() => {
      const draw = CanvasRenderingContext2D.prototype.drawImage;
      CanvasRenderingContext2D.prototype.drawImage = function (this: CanvasRenderingContext2D, ...args: unknown[]) {
        if (!(args[0] instanceof HTMLVideoElement) || args[0].currentTime > 0.5) {
          Reflect.apply(draw, this, args);
        }
      };
    });
    await signInThroughUi(page, app, email, password);
    await page.goto(app.url("/channels/general"));
    const clip = page.locator('video[aria-label="clip.webm"]');
    await expect.poll(() => clip.evaluate((element: HTMLVideoElement) => element.readyState)).toBeGreaterThan(1);
    // Until the page had the time to take a picture and to draw itself again.
    const after = await clip.evaluate(async (element: HTMLVideoElement) => {
      const moved = new Promise((resolve) => element.addEventListener("seeked", resolve, { once: true }));
      element.currentTime = 1.5;
      await moved;
      await new Promise((resolve) => setTimeout(resolve, 300));
      return { seconds: element.currentTime, poster: element.poster };
    });
    expect(after.seconds).toBeCloseTo(1.5, 1);
    expect(after.poster).toBe("");
  });
});
