import { expect, test, type Page } from "@playwright/test";

import type { AuthSessionResponse } from "../../src/shared/api";
import { completeFirstRunSetup, createChannel, joinViaInvite, sendDirectMessage, uniquePassword } from "../harness";
import { signInThroughUi, waitForRealtimeConnected, withApp } from "./support";

/** Voice messages, with a browser that makes a sound of its own instead of using a microphone. */

test.use({
  launchOptions: { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] },
  permissions: ["microphone"],
});

const record = (page: Page) => page.getByRole("button", { name: "Record voice message" });
const shots = process.env.CONFAB_VOICE_SHOTS;
const position = (page: Page) =>
  page.getByTestId("attachment-audio").getByRole("slider", { name: "Position" }).inputValue().then(Number);

test("a voice message is recorded, heard before it is sent, and played by the other person", async ({ page, browser }) => {
  await withApp(async (app) => {
    const email = "admin-voice@example.test";
    const password = uniquePassword("admin-voice");
    const { client } = await completeFirstRunSetup(app, { email, password });
    const bobPassword = uniquePassword("bob-voice");
    const bob = await joinViaInvite(app, client, { handle: "bob", email: "bob@example.test", displayName: "Bob", password: bobPassword });
    const { conversation: dm } = await sendDirectMessage(client, bob.response.json<AuthSessionResponse>().user.id, { body: "Hi" });
    await signInThroughUi(page, app, email, password);
    await page.goto(app.url(`/dm/${dm.id}`));
    await waitForRealtimeConnected(page);
    const bar = page.getByRole("group", { name: "Voice message", exact: true });

    // Thrown away.
    await record(page).click();
    await expect(bar).toContainText("Recording");
    await bar.getByRole("button", { name: "Cancel" }).click();
    await expect(bar).toHaveCount(0);
    await expect(page.getByTestId("attachment-draft")).toHaveCount(0);

    await record(page).click();
    await expect(bar).toContainText("0:02 / 5:00");
    await expect(page.getByRole("button", { name: "Send", exact: true })).toBeDisabled();
    if (shots !== undefined) await page.screenshot({ path: `${shots}/voice-recording.png` });
    await bar.getByRole("button", { name: "Done" }).click();
    await expect(page.locator("textarea.composer-textarea")).toBeFocused();
    const draft = page.getByTestId("attachment-draft");
    await expect(draft).toHaveAttribute("data-attachment-state", "uploaded");
    await draft.getByRole("button", { name: "Play" }).click();
    await expect(draft.getByRole("button", { name: "Pause" })).toBeVisible();
    if (shots !== undefined) await page.screenshot({ path: `${shots}/voice-draft.png` });
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(page.getByTestId("attachment-audio")).toContainText("Voice message");

    const theirs = await browser.newContext();
    const other = await theirs.newPage();
    await signInThroughUi(other, app, "bob@example.test", bobPassword);
    const asked: string[] = [];
    other.on("response", (response) => {
      if (response.url().includes("/api/attachments/")) asked.push(String(response.status()));
    });
    await other.goto(app.url(`/dm/${dm.id}`));
    const audio = other.getByTestId("attachment-audio");
    await expect(audio).toContainText("0:02");
    // Nothing is loaded before somebody presses play.
    expect(asked).toEqual([]);
    // A lost connection isn't the end of it.
    await other.route("**/api/attachments/**", (route) => route.abort());
    await audio.getByRole("button", { name: "Play" }).click();
    await expect(audio.getByRole("alert")).toContainText("Could not be played.");
    await other.unroute("**/api/attachments/**");
    await audio.getByRole("button", { name: "Try again" }).click();
    await expect.poll(() => position(other)).toBeGreaterThan(200);
    expect(asked[0]).toBe("206");
    await audio.getByRole("button", { name: "Pause" }).click();

    // From another point, and faster, to the end.
    await audio.getByRole("slider", { name: "Position" }).fill("1500");
    await audio.getByRole("button", { name: "Speed 1×" }).click();
    await expect(audio.getByRole("button", { name: "Speed 1.5×" })).toBeVisible();
    await audio.getByRole("button", { name: "Play" }).click();
    await expect.poll(() => position(other)).toBeGreaterThan(1500);
    await expect(audio.getByRole("button", { name: "Play" })).toBeVisible();
    expect(await position(other)).toBe(0);
    if (shots !== undefined) await other.screenshot({ path: `${shots}/voice-sent.png` });
    await theirs.close();
  });
});

test("without a microphone it says why, and leaving the Conversation ends a recording", async ({ page }) => {
  await withApp(async (app) => {
    const email = "admin-voice2@example.test";
    const password = uniquePassword("admin-voice2");
    const { client } = await completeFirstRunSetup(app, { email, password });
    await page.addInitScript(() => {
      const media = navigator.mediaDevices;
      const real = media.getUserMedia.bind(media);
      let first = true;
      media.getUserMedia = async (constraints) => {
        if (first) {
          first = false;
          throw new DOMException("no", "NotAllowedError");
        }
        const stream = await real(constraints);
        (window as unknown as { track: MediaStreamTrack }).track = stream.getTracks()[0]!;
        return stream;
      };
    });
    await signInThroughUi(page, app, email, password);
    await waitForRealtimeConnected(page);
    await record(page).click();
    await expect(page.getByRole("alert")).toContainText("may not use the microphone");
    await record(page).click();
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(page.getByRole("group", { name: "Voice message", exact: true })).toContainText("0:01");
    // The browser shows no more that the microphone is on.
    const microphoneOff = () =>
      expect.poll(() => page.evaluate(() => (window as unknown as { track: MediaStreamTrack }).track.readyState)).toBe("ended");
    await page.getByRole("link", { name: "Later" }).click();
    await microphoneOff();

    // Also when somebody archives the Channel, which takes the composer away.
    const { channel } = await createChannel(client, { slug: "plans", visibility: "public" });
    await page.goto(app.url("/channels/plans"));
    await waitForRealtimeConnected(page);
    await record(page).click();
    await expect(page.getByRole("alert")).toContainText("may not use");
    const text = page.locator("textarea.composer-textarea");
    await record(page).click();
    await expect(page.getByRole("button", { name: "Done" })).toBeFocused();
    await text.focus();
    expect((await client.post(`/api/channels/${channel.id}/archive`)).ok).toBe(true);
    await expect(text).toHaveCount(0);
    await microphoneOff();
  });
});
