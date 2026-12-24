import { expect, test } from "@playwright/test";

import type { AuthSessionResponse } from "../../src/shared/api";
import { completeFirstRunSetup, sendMessage, uniquePassword, uploadPendingAttachment, videoBytes } from "../harness";
import { horizontalOverflow, signInThroughUi, waitForRealtimeConnected, withApp } from "./support";

/** An iPhone's kind of video, in Safari's engine. How a real iPhone asks for the parts isn't covered. */
test("a video from an iPhone plays in the Message", async ({ page }) => {
  await withApp(async (app) => {
    const email = "phone-video@example.test";
    const password = uniquePassword("phone-video");
    const { client, response } = await completeFirstRunSetup(app, { email, password });
    const { id } = response.json<AuthSessionResponse>().generalChannel;
    const { attachment } = await uploadPendingAttachment(client, {
      filename: "IMG_0001.MOV",
      contentType: "video/quicktime",
      bytes: videoBytes("mov"),
    });
    await sendMessage(client, id, { body: "", attachmentIds: [attachment.id] });
    await signInThroughUi(page, app, email, password);
    await waitForRealtimeConnected(page);
    await page.goto(app.url("/channels/general"));

    const video = page.locator("video");
    const read = (key: "videoWidth" | "currentTime") =>
      video.evaluate((element: HTMLVideoElement, name) => element[name], key);
    await expect.poll(() => read("videoWidth")).toBe(48);
    // Without this an iPhone leaves the Message and fills the screen.
    await expect(video).toHaveAttribute("playsinline", "");
    expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);
    await video.tap();
    await expect.poll(() => read("currentTime")).toBeGreaterThan(0.3);
  });
});
