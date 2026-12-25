import { expect, test, type CDPSession, type Page } from "@playwright/test";

import { completeFirstRunSetup, createChannel, sendMessage, uniquePassword, type RunningApp } from "../../harness";
import { signInThroughUi, waitForRealtimeConnected, withApp } from "../support";
import { COUNT_LIMITS, TIME_LIMITS, type Device, type Journey } from "./limits";
import { failures, median, type Measurement } from "./verdict";

const CHANNELS = ["one", "two", "three", "four"] as const;
const MESSAGES_PER_CHANNEL = 60;
const SAMPLES: Record<Journey, number> = { reopen: 11, switch: 20, send: 15, type: 31 };
const DEVICES: Record<Device, { latencyMs: number; cpuSlowdown: number }> = {
  laptop: { latencyMs: 50, cpuSlowdown: 1 },
  "slow phone": { latencyMs: 100, cpuSlowdown: 4 },
};
const JOURNEY_NAMES: Record<Journey, string> = {
  reopen: "Reopen Confab until Messages show",
  switch: "Switch to a Conversation opened before",
  send: "Your own Message shows after Enter",
  type: "A typed character shows",
};
/** With nothing else arriving for this long, every request of a step is in. */
const STEP_QUIET_MS = 500;
/** With nothing requested for this long after Messages show, the journey is over. */
const SETTLED_MS = 1_500;

const newestMessage = (slug: string): string => `newest in ${slug}`;

interface SpeedApi {
  /** Resolves with the time of the first painted frame in which a Message with this text is visible. */
  messageShown(text: string): Promise<number>;
  isMessageShown(text: string): boolean;
  switchTo(slug: string, text: string): Promise<number>;
  /** Times the next key press until a painted frame shows its result. */
  armKey(result: { message: string } | { typed: string }): void;
  keyResult(): Promise<number>;
}

declare global {
  interface Window {
    __speed: SpeedApi;
  }
}

/** Runs in the page, so that no message to and from the test is part of a time. */
function installSpeedApi(): void {
  const isMessageShown = (text: string): boolean =>
    [...document.querySelectorAll("li.message-item")].some(
      (row) => row.textContent.includes(text) && row.checkVisibility(),
    );
  // A frame's animation callbacks run just before it is painted, and a posted
  // message is handled just after.
  const painted = (isDone: () => boolean): Promise<number> =>
    new Promise((resolve, reject) => {
      const giveUpAt = performance.now() + 20_000;
      const onFrame = (): void => {
        if (!isDone()) {
          if (performance.now() > giveUpAt) {
            reject(new Error("The result did not show within 20 seconds."));
            return;
          }
          requestAnimationFrame(onFrame);
          return;
        }
        const channel = new MessageChannel();
        channel.port1.onmessage = () => resolve(performance.now());
        channel.port2.postMessage(0);
      };
      requestAnimationFrame(onFrame);
    });
  let keyResult: Promise<number> = Promise.reject(new Error("No key was pressed."));
  keyResult.catch(() => undefined);
  window.__speed = {
    isMessageShown,
    messageShown: (text) => painted(() => isMessageShown(text)),
    async switchTo(slug, text) {
      const link = document.querySelector<HTMLAnchorElement>(`a[href="/channels/${slug}"]`);
      if (link === null) {
        throw new Error(`No link to #${slug}.`);
      }
      const start = performance.now();
      link.click();
      return (await painted(() => isMessageShown(text))) - start;
    },
    armKey(result) {
      const isDone = (): boolean =>
        "message" in result
          ? isMessageShown(result.message)
          : (document.activeElement as HTMLTextAreaElement | null)?.value === result.typed;
      keyResult = new Promise((resolve, reject) => {
        document.addEventListener(
          "keydown",
          (event) => void painted(isDone).then((end) => resolve(end - event.timeStamp), reject),
          { once: true, capture: true },
        );
      });
    },
    keyResult: () => keyResult,
  };
}

async function openChannel(page: Page, app: RunningApp, slug: string): Promise<void> {
  await page.goto(`${app.baseUrl}/channels/${slug}`, { waitUntil: "commit" });
}

/** Lets the work a journey leaves behind finish, so that it isn't part of the next time. */
async function settle(page: Page, quietMs = 400): Promise<void> {
  await waitForRealtimeConnected(page);
  await page.waitForTimeout(quietMs);
}

/** After opening: until the Device copy is saved too, which the next opening shows. */
const settleOpening = (page: Page): Promise<void> => settle(page, 1_200);

async function timeJourneys(
  page: Page,
  cdp: CDPSession,
  app: RunningApp,
  device: Device,
): Promise<Record<Journey, number[]>> {
  const samples: Record<Journey, number[]> = { reopen: [], switch: [], send: [], type: [] };
  const { latencyMs, cpuSlowdown } = DEVICES[device];
  await cdp.send("Network.emulateNetworkConditions", {
    offline: false,
    latency: latencyMs,
    downloadThroughput: -1,
    uploadThroughput: -1,
  });
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpuSlowdown });

  for (let i = 0; i < SAMPLES.reopen; i += 1) {
    await openChannel(page, app, "one");
    samples.reopen.push(await page.evaluate((text) => window.__speed.messageShown(text), newestMessage("one")));
    await settleOpening(page);
  }

  // The first round opens each Channel for the first time, so it doesn't count.
  for (let i = 1; i < CHANNELS.length + SAMPLES.switch; i += 1) {
    const slug = CHANNELS[i % CHANNELS.length]!;
    const time = await page.evaluate(([to, text]) => window.__speed.switchTo(to, text), [
      slug,
      newestMessage(slug),
    ] as const);
    if (i >= CHANNELS.length) {
      samples.switch.push(time);
    }
    await settle(page);
  }

  const composer = page.getByLabel("Message text");
  for (let i = 0; i < SAMPLES.send; i += 1) {
    const message = `sent from the ${device}, number ${i}.`;
    await composer.fill(message);
    await page.evaluate((text) => window.__speed.armKey({ message: text }), message);
    await page.keyboard.press("Enter");
    samples.send.push(await page.evaluate(() => window.__speed.keyResult()));
    await settle(page);
  }

  await composer.focus();
  let typed = "";
  for (let i = 0; i < SAMPLES.type; i += 1) {
    const character = "hello team ".charAt(i % 11);
    typed += character;
    await page.evaluate((text) => window.__speed.armKey({ typed: text }), typed);
    await page.keyboard.press(character);
    samples.type.push(await page.evaluate(() => window.__speed.keyResult()));
    await page.waitForTimeout(50);
  }
  await composer.fill("");
  return samples;
}

/**
 * Counts the API requests of a journey, and the steps before Messages show.
 *
 * Every request is held until no more arrive, and then all are let through
 * together: that is one step. Whatever is requested next was waiting for an
 * answer. So the result is the same on a fast and on a slow machine.
 */
async function countRequests(
  page: Page,
  cdp: CDPSession,
  app: RunningApp,
  shownText: string,
  start: () => Promise<unknown>,
): Promise<{ requests: string[]; steps: number }> {
  const requests: string[] = [];
  let held: string[] = [];
  let lastRequestAt = Date.now();
  const onPaused = (event: { requestId: string; request: { method: string; url: string } }): void => {
    held.push(event.requestId);
    requests.push(`${event.request.method} ${new URL(event.request.url).pathname}`);
    lastRequestAt = Date.now();
  };
  const isShown = (): Promise<boolean> =>
    page.evaluate((text) => window.__speed?.isMessageShown(text) ?? false, shownText).catch(() => false);
  cdp.on("Fetch.requestPaused", onPaused);
  await cdp.send("Fetch.enable", { patterns: [{ urlPattern: `${app.baseUrl}/api/*` }] });
  try {
    await start();
    const deadline = Date.now() + 60_000;
    let steps = 0;
    let shown = false;
    for (;;) {
      if (Date.now() > deadline) {
        throw new Error(`Messages did not show. Requests so far: ${requests.join(", ")}`);
      }
      await page.waitForTimeout(25);
      shown ||= await isShown();
      const quietMs = Date.now() - lastRequestAt;
      if (held.length > 0 && quietMs >= STEP_QUIET_MS) {
        steps += shown ? 0 : 1;
        const release = held;
        held = [];
        await Promise.all(release.map((requestId) => cdp.send("Fetch.continueRequest", { requestId })));
        lastRequestAt = Date.now();
      } else if (held.length === 0 && shown && quietMs >= SETTLED_MS) {
        return { requests, steps };
      }
    }
  } finally {
    cdp.off("Fetch.requestPaused", onPaused);
    await cdp.send("Fetch.disable");
  }
}

// A test for each device, so that CI can give each its own runner.
for (const device of Object.keys(DEVICES) as Device[]) {
  test(`the journeys in docs/performance.md stay within their limits on the ${device}`, async ({ page }) => {
    await withApp(
      async (app) => {
        const password = uniquePassword("speed");
        const { client } = await completeFirstRunSetup(app, {
          workspaceName: "Speed",
          email: "speed@example.test",
          handle: "speed",
          displayName: "Speed",
          password,
        });
        for (const slug of CHANNELS) {
          const { channel } = await createChannel(client, { slug, visibility: "public" });
          for (let i = 1; i < MESSAGES_PER_CHANNEL; i += 1) {
            await sendMessage(client, channel.id, {
              body: `Message **${i}** with \`code\` and a link https://example.com/${i}`,
            });
          }
          await sendMessage(client, channel.id, { body: newestMessage(slug) });
        }

        await page.addInitScript(installSpeedApi);
        const cdp = await page.context().newCDPSession(page);
        await cdp.send("Network.enable");
        await signInThroughUi(page, app, "speed@example.test", password);
        await waitForRealtimeConnected(page);

        const measurements: Measurement[] = [];
        const open = (): Promise<void> => openChannel(page, app, "one");
        await open();
        await page.evaluate((text) => window.__speed.messageShown(text), newestMessage("one"));
        await settleOpening(page);
        const reopen = await countRequests(page, cdp, app, newestMessage("one"), open);
        await page.evaluate(([to, text]) => window.__speed.switchTo(to, text), ["two", newestMessage("two")] as const);
        await settle(page);
        const back = await countRequests(page, cdp, app, newestMessage("one"), () =>
          // Not awaited in the page: Messages may need the requests that are held.
          page.evaluate((text) => void window.__speed.switchTo("one", text), newestMessage("one")),
        );
        for (const [journey, { requests, steps }] of [["reopen", reopen], ["switch", back]] as const) {
          console.log(`${JOURNEY_NAMES[journey]}: ${requests.length} requests, ${steps} steps`);
          console.log(requests.map((request) => `  ${request}`).join("\n"));
          const limit = COUNT_LIMITS[journey];
          measurements.push(
            { name: `${JOURNEY_NAMES[journey]}, requests`, unit: "requests", result: requests.length, limit: limit.requests, allowance: 0 },
            { name: `${JOURNEY_NAMES[journey]}, steps that wait for each other`, unit: "steps", result: steps, limit: limit.steps, allowance: 0 },
          );
        }

        const samples = await timeJourneys(page, cdp, app, device);
        for (const journey of Object.keys(samples) as Journey[]) {
          const result = median(samples[journey]);
          const name = `${JOURNEY_NAMES[journey]}, ${device}`;
          measurements.push({ name, unit: "ms", result, ...TIME_LIMITS[device][journey] });
          console.log(`${name}: median ${result.toFixed(1)} ms of ${samples[journey].map((ms) => ms.toFixed(1)).join(" ")}`);
        }

        expect(failures(measurements).join("\n"), "docs/performance.md explains the limits").toBe("");
      },
      { env: { MESSAGE_SEND_RATE_LIMIT_MAX: "100000" } },
    );
  });
}
