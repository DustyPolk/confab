/** Voice messages: what is heard is what was recorded, and losing the Channel ends both recording and listening. */
import { devices, expect, test, type Page } from "@playwright/test";

import { signInThroughUi, waitForRealtimeConnected, withApp } from "../browser/support";
import { allMessages, buildWorld, evidence, NO_RATE_LIMITS, ok, sha256 } from "./lib";

test.use({
  launchOptions: { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] },
  permissions: ["microphone"],
});

const recorder = (page: Page) => page.getByRole("group", { name: "Voice message", exact: true });

test("what is heard is what was recorded, for as long as the listener has access", async ({ page, browser }) => {
  await withApp(async (app) => {
    const { alice, mallory, secret } = await buildWorld(app, "mark");
    const channelId = secret.channelId!;
    const members = `/api/channels/${channelId}/members`;
    ok(await alice.client.post(members, { json: { userId: mallory.id } }));
    // The browser doesn't tell a test which file it uploads.
    await page.addInitScript(() => {
      const send = XMLHttpRequest.prototype.send;
      XMLHttpRequest.prototype.send = function (body) {
        if (body instanceof Blob) Object.assign(window, { uploaded: body });
        send.call(this, body);
      };
    });
    await signInThroughUi(page, app, alice.email, alice.password);
    await page.goto(app.url("/channels/mark-room"));
    await waitForRealtimeConnected(page);

    await page.getByRole("button", { name: "Record voice message" }).click();
    await expect(recorder(page)).toContainText("0:02");
    await recorder(page).getByRole("button", { name: "Done" }).click();
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(page.getByTestId("attachment-audio")).toBeVisible();
    const attachment = (await allMessages(mallory.client, channelId)).at(-1)!.attachments[0]!;
    expect(attachment.voiceDurationMs).toBeGreaterThanOrEqual(2000);
    expect(attachment.voiceDurationMs).toBeLessThan(4000);
    const recorded = Uint8Array.from(
      await page.evaluate(async () => [...new Uint8Array(await (window as unknown as { uploaded: Blob }).uploaded.arrayBuffer())]),
    );

    const phone = await (await browser.newContext(devices["Pixel 7"])).newPage();
    await signInThroughUi(phone, app, mallory.email, mallory.password);
    await phone.goto(app.url("/channels/mark-room"));
    const audio = phone.getByTestId("attachment-audio");
    await audio.getByRole("button", { name: "Play" }).tap();
    const heard = () => audio.getByRole("slider", { name: "Position" }).inputValue().then(Number);
    await expect.poll(heard).toBeGreaterThan(1000);
    await phone.screenshot({ path: evidence("voice/phone.png") });
    // It ends by itself and can be played again.
    await expect.poll(heard).toBe(0);
    await expect(audio.getByRole("button", { name: "Play" })).toBeVisible();

    const path = `/api/attachments/${attachment.id}`;
    const part = { headers: { range: "bytes=100-" } };
    expect(sha256(ok(await mallory.client.get(path)).body)).toBe(sha256(recorded));
    expect(sha256(ok(await mallory.client.get(path, part), 206).body)).toBe(sha256(recorded.subarray(100)));
    ok(await alice.client.delete(`${members}/${mallory.id}`));
    await expect(audio).toHaveCount(0);
    for (const options of [{}, part]) ok(await mallory.client.get(path, options), 404);
  }, { env: NO_RATE_LIMITS });
});

test("losing the Channel turns the microphone off, and nothing is uploaded", async ({ page }) => {
  await withApp(async (app) => {
    const { alice, mallory, secret } = await buildWorld(app, "mark");
    const members = `/api/channels/${secret.channelId}/members`;
    ok(await alice.client.post(members, { json: { userId: mallory.id } }));
    await page.addInitScript(() => {
      const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = async (constraints) => {
        const stream = await real(constraints);
        Object.assign(window, { microphone: stream.getTracks()[0] });
        return stream;
      };
    });
    const uploads: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST" && request.url().endsWith("/api/attachments")) uploads.push(request.url());
    });
    const microphone = () => page.evaluate(() => (window as unknown as { microphone: MediaStreamTrack }).microphone.readyState);

    await signInThroughUi(page, app, mallory.email, mallory.password);
    await page.goto(app.url("/channels/mark-room"));
    await waitForRealtimeConnected(page);
    await page.getByRole("button", { name: "Record voice message" }).click();
    await expect(recorder(page)).toContainText("0:01");
    expect(await microphone()).toBe("live");
    ok(await alice.client.delete(`${members}/${mallory.id}`));
    await expect(recorder(page)).toHaveCount(0);
    await expect.poll(microphone).toBe("ended");
    expect(uploads).toEqual([]);
  }, { env: NO_RATE_LIMITS });
});
