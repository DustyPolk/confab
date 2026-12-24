/**
 * Previews of photos: what a Conversation loads, who can see one, and that it goes with its photo.
 */
import { devices, expect, test, type Page } from "@playwright/test";

import { signInThroughUi, waitForRealtimeConnected, withApp } from "../browser/support";
import { allMessages, buildWorld, evidence, NO_RATE_LIMITS, ok } from "./lib";

/** Ten different pictures with detail, 3000 by 2000 pixels, of some hundred KB each. */
async function choosePhotos(page: Page): Promise<void> {
  await page.getByLabel("Attach files").evaluate(async (input: HTMLInputElement) => {
    const chosen = new DataTransfer();
    for (let photo = 0; photo < 10; photo += 1) {
      const canvas = document.createElement("canvas");
      Object.assign(canvas, { width: 3000, height: 2000 });
      const context = canvas.getContext("2d")!;
      for (let spot = 0; spot < 4000; spot += 1) {
        context.fillStyle = `hsl(${(photo * 36 + spot * 7) % 360} 60% ${30 + (spot % 50)}%)`;
        context.fillRect((spot * 7919) % 3000, (spot * 6271) % 2000, 90, 60);
      }
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.95));
      chosen.items.add(new File([blob!], `photo-${photo}.jpg`, { type: "image/jpeg" }));
    }
    input.files = chosen.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

test("ten photos load as small previews, only for who may see them", async ({ page, browser }) => {
  await withApp(async (app) => {
    const { alice, mallory, admin, secret } = await buildWorld(app, "mark");
    await signInThroughUi(page, app, alice.email, alice.password);
    await page.goto(app.url("/channels/mark-room"));
    await waitForRealtimeConnected(page);
    await choosePhotos(page);
    await expect(page.locator('[data-attachment-state="uploaded"]')).toHaveCount(10, { timeout: 60_000 });
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(page.getByTestId("attachment-image")).toHaveCount(11);

    const message = (await allMessages(alice.client, secret.channelId!)).find(({ attachments }) => attachments.length === 10)!;
    const paths = message.attachments.map(({ id }) => `/api/attachments/${id}/preview`);
    let previews = 0;
    for (const [index, path] of paths.entries()) {
      const { byteSize, preview } = message.attachments[index]!;
      expect(preview).toEqual({ width: 800, height: 533 });
      const { length } = ok(await alice.client.get(path)).body;
      expect(length).toBeLessThan(byteSize / 2);
      previews += length;
      for (const outsider of [mallory, admin]) {
        expect((await outsider.client.get(path)).status).toBe(404);
      }
    }
    const full = message.attachments.reduce((sum, { byteSize }) => sum + byteSize, 0);
    console.log(`ten photos: ${full} bytes, their previews: ${previews} bytes`);

    const phone = await (await browser.newContext(devices["Pixel 7"])).newPage();
    const asked: string[] = [];
    phone.on("request", (request) => asked.push(new URL(request.url()).pathname));
    await signInThroughUi(phone, app, alice.email, alice.password);
    await phone.goto(app.url("/channels/mark-room"));
    await expect(phone.getByTestId("attachment-image").last()).toHaveAttribute("data-preview-state", "loaded");
    expect(asked.some((path) => paths.includes(path))).toBe(true);
    for (const { id } of message.attachments) {
      expect(asked).not.toContain(`/api/attachments/${id}`);
    }
    await phone.screenshot({ path: evidence("photo-previews/phone.png") });

    ok(await alice.client.delete(`/api/messages/${message.id}`));
    for (const path of paths) {
      expect((await alice.client.get(path)).status).toBe(404);
    }
  }, { env: NO_RATE_LIMITS });
});
