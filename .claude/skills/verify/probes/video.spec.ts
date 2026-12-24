/**
 * Videos in Messages: whoever loses the Channel while watching sees and gets nothing more, and a page that calls
 * itself a video never runs.
 */
import { expect, test } from "@playwright/test";

import { attachmentPath, sendMessage, uploadPendingAttachment, videoBytes } from "../harness";
import { signInThroughUi, waitForRealtimeConnected, withApp } from "../browser/support";
import { buildWorld, evidence, NO_RATE_LIMITS, ok } from "./lib";

test("losing the Channel ends a video that plays, and a page is no video", async ({ page }) => {
  await withApp(async (app) => {
    const { alice, mallory, secret } = await buildWorld(app, "mark");
    const channelId = secret.channelId!;
    const members = `/api/channels/${channelId}/members`;
    ok(await alice.client.post(members, { json: { userId: mallory.id } }));
    const send = async (filename: string, bytes: Uint8Array) => {
      const { attachment } = await uploadPendingAttachment(alice.client, { filename, contentType: "video/webm", bytes });
      await sendMessage(alice.client, channelId, { body: "", attachmentIds: [attachment.id] });
      return attachmentPath(attachment.id);
    };
    const dialogs: string[] = [];
    page.on("dialog", (dialog) => {
      dialogs.push(dialog.message());
      void dialog.dismiss();
    });
    await signInThroughUi(page, app, mallory.email, mallory.password);
    await page.goto(app.url("/channels/mark-room"));
    await waitForRealtimeConnected(page);

    await send("page.webm", new TextEncoder().encode("<!doctype html><script>alert('ran')</script>"));
    await expect(page.getByTestId("attachment-video-error")).toContainText("could not be played");
    const path = await send("clip.webm", videoBytes("webm"));
    const video = page.locator('video[aria-label="clip.webm"]');
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.videoWidth)).toBe(48);
    await page.screenshot({ path: evidence("video/channel.png") });

    const handle = (await video.elementHandle())!;
    await video.evaluate((element: HTMLVideoElement) => {
      element.loop = true;
      return element.play();
    });
    await expect.poll(() => handle.evaluate((element) => (element as HTMLVideoElement).currentTime)).toBeGreaterThan(0.2);
    const asPlayer = { headers: { "sec-fetch-dest": "video", range: "bytes=0-99" } };
    ok(await mallory.client.get(path, asPlayer), 206);
    ok(await alice.client.delete(`${members}/${mallory.id}`));
    await expect(page.locator("video")).toHaveCount(0);
    expect(await handle.evaluate((element) => (element as HTMLVideoElement).paused)).toBe(true);
    ok(await mallory.client.get(path, asPlayer), 404);
    expect(dialogs).toEqual([]);
  }, { env: NO_RATE_LIMITS });
});
