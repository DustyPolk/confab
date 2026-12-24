import { expect, test, type Page } from "@playwright/test";

import type { AuthSessionResponse } from "../../src/shared/api";
import { completeFirstRunSetup, sendMessage, uniquePassword, uploadPendingAttachment, videoBytes } from "../harness";
import { signInThroughUi, waitForRealtimeConnected, withApp } from "./support";

const video = (page: Page, filename: string) => page.locator(`video[aria-label="${filename}"]`);
const state = (page: Page, filename: string) =>
  video(page, filename).evaluate((element: HTMLVideoElement) => ({
    paused: element.paused,
    seconds: element.currentTime,
    width: element.videoWidth,
  }));

test("videos play in the Message, one at a time, and one that can't be played can be tried again or downloaded", async ({ page }) => {
  await withApp(async (app) => {
    const email = "admin-video@example.test";
    const password = uniquePassword("admin-video");
    const { client, response } = await completeFirstRunSetup(app, { email, password });
    const { id } = response.json<AuthSessionResponse>().generalChannel;
    const send = async (filename: string, contentType: string, bytes: Uint8Array) => {
      const { attachment } = await uploadPendingAttachment(client, { filename, contentType, bytes });
      const { message } = await sendMessage(client, id, { body: "", attachmentIds: [attachment.id] });
      return { attachmentId: attachment.id, messageId: message.id };
    };
    const old = await send("old.webm", "video/webm", videoBytes("webm"));
    for (let line = 0; line < 30; line += 1) await sendMessage(client, id, { body: `Line ${line}` });
    const one = await send("one.webm", "video/webm", videoBytes("webm"));
    const asked: string[] = [];
    page.on("request", (request) => {
      if (request.url().includes("/api/attachments/")) asked.push(request.url());
    });

    await signInThroughUi(page, app, email, password);
    await page.goto(app.url("/channels/general"));
    await waitForRealtimeConnected(page);
    // The first picture shows before anybody presses play, and nothing moves when it arrives.
    await expect.poll(async () => (await state(page, "one.webm")).width).toBe(48);
    expect((await state(page, "one.webm")).paused).toBe(true);
    const box = (await video(page, "one.webm").boundingBox())!;
    expect(box.width / box.height).toBeCloseTo(4 / 3, 1);
    // What is far up is there, but not asked for.
    await expect(video(page, "old.webm")).toHaveCount(1);
    expect(asked.filter((url) => url.includes(old.attachmentId))).toEqual([]);

    await video(page, "one.webm").click();
    await expect.poll(async () => (await state(page, "one.webm")).seconds).toBeGreaterThan(0.3);
    // Somebody reacts meanwhile, which draws the Message again. The video goes on.
    await video(page, "one.webm").evaluate((element) => {
      element.addEventListener("emptied", () => element.setAttribute("data-restarted", ""));
    });
    expect((await client.post(`/api/messages/${one.messageId}/reactions`, { json: { emoji: "👍" } })).ok).toBe(true);
    await expect(page.locator(`[data-message-id="${one.messageId}"]`)).toContainText("👍");
    expect((await state(page, "one.webm")).paused).toBe(false);
    await expect(video(page, "one.webm")).not.toHaveAttribute("data-restarted");
    await send("two.webm", "video/webm", videoBytes("webm"));
    await expect.poll(async () => (await state(page, "two.webm")).width).toBe(48);
    await video(page, "two.webm").click();
    await expect.poll(async () => (await state(page, "two.webm")).paused).toBe(false);
    await expect.poll(async () => (await state(page, "one.webm")).paused).toBe(true);

    // The connection breaks: it says so, and goes on from the same place.
    await expect.poll(async () => (await state(page, "two.webm")).seconds).toBeGreaterThan(0.8);
    await video(page, "two.webm").evaluate((element) => element.dispatchEvent(new Event("error")));
    const failed = page.getByTestId("attachment-video-error");
    await expect(failed).toContainText("could not be played");
    await failed.getByRole("button", { name: "Try again" }).click();
    await expect.poll(async () => (await state(page, "two.webm")).seconds).toBeGreaterThan(0.7);
    await expect(failed).toHaveCount(0);

    // Not a video at all.
    await send("broken.mp4", "video/mp4", new TextEncoder().encode("<!doctype html><script>alert(1)</script>"));
    await expect(failed.getByRole("alert")).toContainText("could not be played");
    await expect(failed.getByRole("link", { name: "Download broken.mp4" })).toBeVisible();
    await failed.getByRole("button", { name: "Try again" }).click();
    await expect(failed.getByRole("alert")).toBeVisible();
  });
});
