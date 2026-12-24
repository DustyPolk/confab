/**
 * Photos and videos: nobody can find out from one where it was taken, and it still looks the same.
 */
import { devices, expect, test } from "@playwright/test";

import { CAMERA_FILES } from "../harness/camera-files";
import { signInThroughUi, waitForRealtimeConnected, withApp } from "../browser/support";
import { allMessages, buildWorld, evidence, NO_RATE_LIMITS, ok } from "./lib";

test("a photo or video arrives without the place it was taken, and the right way up", async ({ page, browser }) => {
  await withApp(async (app) => {
    const { alice, mallory, generalId } = await buildWorld(app, "mark");
    await signInThroughUi(page, app, alice.email, alice.password);
    await page.goto(app.url("/channels/general"));
    await waitForRealtimeConnected(page);
    await page.getByLabel("Attach files").setInputFiles(CAMERA_FILES);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(page.getByTestId("attachment-image-element")).toHaveCount(3);

    const { attachments } = (await allMessages(mallory.client, generalId)).at(-1)!;
    expect(attachments.map(({ filename }) => filename)).toEqual(CAMERA_FILES.map(({ name }) => name));
    for (const { id, filename, byteSize } of attachments) {
      const bytes = Buffer.from(ok(await mallory.client.get(`/api/attachments/${id}`)).body);
      expect(bytes.length, filename).toBe(byteSize);
      expect(bytes.includes("PLACE"), filename).toBe(false);
    }

    const phone = await (await browser.newContext(devices["Pixel 7"])).newPage();
    await signInThroughUi(phone, app, mallory.email, mallory.password);
    await phone.goto(app.url("/channels/general"));
    const pictures = phone.getByTestId("attachment-image-element");
    await expect(pictures).toHaveCount(3);
    for (const [index, [width, height]] of [[16, 24], [16, 24], [24, 16]].entries()) {
      // Chromium turns a JPEG and a PNG, but never a WebP.
      await expect(pictures.nth(index)).toHaveJSProperty("naturalWidth", width);
      await expect(pictures.nth(index)).toHaveJSProperty("naturalHeight", height);
    }
    await phone.screenshot({ path: evidence("camera-details/phone.png") });
  }, { env: NO_RATE_LIMITS });
});
