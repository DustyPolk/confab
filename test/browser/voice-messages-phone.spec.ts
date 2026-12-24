import { expect, test } from "@playwright/test";

import type { AuthSessionResponse } from "../../src/shared/api";
import { completeFirstRunSetup, sendMessage, uniquePassword, uploadPendingAttachment } from "../harness";
import { horizontalOverflow, signInThroughUi, waitForRealtimeConnected, withApp } from "./support";

/**
 * Voice messages on a phone, in Safari's engine. This build of it doesn't ask for parts of a file, as an iPhone
 * does. The server's answers to that are in `test/integration/voice-messages.test.ts`.
 */

/** One second of a quiet tone, as a WAV file, which every engine can play. */
function wav(): Uint8Array {
  const samples = 8000;
  const file = Buffer.alloc(44 + samples * 2);
  file.write("RIFF", 0);
  file.writeUInt32LE(36 + samples * 2, 4);
  file.write("WAVEfmt ", 8);
  [16, 0x00010001, samples, samples * 2, 0x00100002].forEach((value, index) => file.writeUInt32LE(value, 16 + index * 4));
  file.write("data", 36);
  file.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i += 1) file.writeInt16LE(Math.round(Math.sin(i / 3) * 800), 44 + i * 2);
  return file;
}

test("a voice message plays, and the recorder fits", async ({ page }) => {
  await withApp(async (app) => {
    const email = "phone-voice@example.test";
    const password = uniquePassword("phone-voice");
    const { client, response } = await completeFirstRunSetup(app, { email, password });
    const { id } = response.json<AuthSessionResponse>().generalChannel;
    const { attachment } = await uploadPendingAttachment(client, {
      filename: "Voice message.wav",
      contentType: "audio/wav",
      bytes: wav(),
      headers: { "x-confab-voice-duration": "1000" },
    });
    await sendMessage(client, id, { body: "", attachmentIds: [attachment.id] });
    // This engine has no microphone here, so the page gets one that never answers.
    await page.addInitScript(() => {
      class Recorder {
        static isTypeSupported = () => true;
      }
      Object.assign(window, { MediaRecorder: Recorder });
      Object.defineProperty(navigator, "mediaDevices", { value: { getUserMedia: () => new Promise(() => {}) } });
    });
    await signInThroughUi(page, app, email, password);
    await waitForRealtimeConnected(page);
    await page.goto(app.url("/"));
    const audio = page.getByTestId("attachment-audio");
    await expect(audio).toContainText("0:01");
    await audio.getByRole("button", { name: "Play" }).tap();
    await expect(audio.getByRole("button", { name: "Pause" })).toBeVisible();
    await expect(audio.getByRole("button", { name: "Play" })).toBeVisible();
    await expect(page.getByText("Could not be played")).toHaveCount(0);

    await page.getByRole("button", { name: "Record voice message" }).tap();
    const bar = page.getByRole("group", { name: "Voice message", exact: true }).filter({ hasText: "Waiting" });
    await expect(bar).toBeVisible();
    expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);
    if (process.env.CONFAB_VOICE_SHOTS !== undefined) {
      await page.screenshot({ path: `${process.env.CONFAB_VOICE_SHOTS}/voice-phone.png` });
    }
    await bar.getByRole("button", { name: "Cancel" }).tap();
    await expect(bar).toHaveCount(0);
  });
});
