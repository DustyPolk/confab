import { spawn } from "node:child_process";
import { mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync, crc32 } from "node:zlib";

import { expect, test, type Locator, type Page } from "@playwright/test";

import { completeFirstRunSetup, uniquePassword, type RunningApp } from "../../test/harness";
import { withApp } from "../../test/browser/support";
import { StackClient } from "../lib/stack-client.mjs";

const OUT_DIR = fileURLToPath(new URL("../../test-results/demo-video", import.meta.url));
const SEED_SCRIPT = fileURLToPath(new URL("../seed-dev.mjs", import.meta.url));
const SAMPLE_PASSWORD = "dev-sample-password-123";
const VIEWPORT = { width: 1280, height: 720 };
const KEY_DELAY_MS = 70;

/** A sunset landscape PNG so the uploaded Attachment looks like a real photo. */
function sunsetPng(width = 960, height = 540): Buffer {
  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height);
  const sun = { x: width * 0.68, y: height * 0.58, r: height * 0.13 };
  for (let y = 0; y < height; y += 1) {
    raw[y * stride] = 0;
    const t = y / height;
    for (let x = 0; x < width; x += 1) {
      let r = 40 + 215 * t ** 0.8;
      let g = 30 + 120 * t ** 1.4;
      let b = 110 + 60 * (1 - t);
      const d = Math.hypot(x - sun.x, y - sun.y);
      if (d < sun.r) {
        r = 255;
        g = 225;
        b = 150;
      } else if (d < sun.r * 2.4) {
        const k = 1 - (d - sun.r) / (sun.r * 1.4);
        r += (255 - r) * k * 0.45;
        g += (190 - g) * k * 0.45;
      }
      const ridge = height * (0.72 + 0.05 * Math.sin(x / 70) + 0.03 * Math.sin(x / 23));
      if (y > ridge) {
        r = 24 + 10 * Math.sin(x / 90);
        g = 22;
        b = 52;
      }
      const o = y * stride + 1 + x * 3;
      raw[o] = Math.min(255, r);
      raw[o + 1] = Math.min(255, g);
      raw[o + 2] = Math.min(255, b);
    }
  }
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function runSeedScript(appUrl: string, adminEmail: string, adminPassword: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SEED_SCRIPT], {
      env: {
        ...process.env,
        APP_URL: appUrl,
        ADMIN_EMAIL: adminEmail,
        ADMIN_PASSWORD: adminPassword,
        SAMPLE_PASSWORD,
      },
      stdio: "ignore",
    });
    child.on("error", reject);
    child.on("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`seed-dev.mjs exited with ${String(code)}`)),
    );
  });
}

async function signInSample(app: RunningApp, handle: string): Promise<StackClient> {
  const client = new StackClient(app.baseUrl);
  await client.signIn({ email: `${handle}@demo.local`, password: SAMPLE_PASSWORD });
  return client;
}

/** Extra history so #engineering reads like a busy channel, plus a word to search for. */
async function seedBusyChannel(app: RunningApp, adminClient: StackClient): Promise<void> {
  const channels = await adminClient.listChannels();
  const engineering = channels.find((c: { slug: string }) => c.slug === "engineering");
  if (engineering === undefined) {
    throw new Error("seed-dev.mjs did not create #engineering");
  }
  const maya = await signInSample(app, "maya");
  const devon = await signInSample(app, "devon");
  const priya = await signInSample(app, "priya");
  const alex = await signInSample(app, "alex");
  const lines: Array<[StackClient, string]> = [
    [alex, "Nightly backups verified: the restore drill finished in 4 minutes on a fresh volume."],
    [maya, "Nice. Can we add that drill to the release checklist?"],
    [priya, "Done, it is step 3 now. Also bumped the Durable Object alarm interval to 30s."],
    [devon, "Reviewing the new composer toolbar today, will leave notes on the PR."],
    [alex, "Heads up: staging deploy is rolling out now, expect a brief reconnect."],
    [maya, "Reconnected fine on my side. Realtime resumed without losing a message."],
  ];
  for (const [i, [client, body]] of lines.entries()) {
    await client.sendMessage(engineering.id, { clientMessageId: `demo-video-eng-${i}`, body });
  }
}

/**
 * seed-dev.mjs gives the Maya DM a single Message, so the DM scene would be empty. Continue the
 * conversation before the recording starts; Maya's seeded opener stays the first Message.
 */
async function seedDmHistory(app: RunningApp, adminClient: StackClient, adminUserId: string): Promise<void> {
  const maya = new StackClient(app.baseUrl);
  const mayaSession = await maya.signIn({ email: "maya@demo.local", password: SAMPLE_PASSWORD });
  const mayaId = mayaSession.user.id as string;
  const lines: Array<[StackClient, string, string]> = [
    [adminClient, mayaId, "Hi Maya, thanks for testing. DMs are working nicely on my end."],
    [maya, adminUserId, "Great. Could you look at the onboarding copy before Friday's demo?"],
    [adminClient, mayaId, "Sure, I will read it this afternoon and leave comments in the doc."],
    [maya, adminUserId, "Perfect. I also moved the weekly demo to 2pm, same room as before."],
    [adminClient, mayaId, "Got it, see you at 2."],
  ];
  for (const [i, [client, to, body]] of lines.entries()) {
    await client.sendDm(to, { clientMessageId: `demo-video-dm-${i}`, body });
  }
}

/** A visible pointer, since Playwright's recorded video does not draw the mouse. */
async function installCursor(page: Page): Promise<void> {
  await page.addInitScript(() => {
    window.addEventListener("DOMContentLoaded", () => {
      const dot = document.createElement("div");
      dot.style.cssText =
        "position:fixed;z-index:2147483647;pointer-events:none;width:18px;height:18px;margin:-9px 0 0 -9px;" +
        "border-radius:50%;background:rgba(255,200,0,.55);border:2px solid #fff;box-shadow:0 0 0 1px rgba(0,0,0,.45),0 2px 6px rgba(0,0,0,.35);" +
        "transition:transform .08s;left:-40px;top:-40px";
      document.documentElement.appendChild(dot);
      window.addEventListener(
        "mousemove",
        (e) => {
          dot.style.left = `${e.clientX}px`;
          dot.style.top = `${e.clientY}px`;
        },
        true,
      );
      window.addEventListener("mousedown", () => (dot.style.transform = "scale(.7)"), true);
      window.addEventListener("mouseup", () => (dot.style.transform = "scale(1)"), true);
    });
  });
}

const beat = (page: Page, ms = 1000): Promise<void> => page.waitForTimeout(ms);

/** Glides the pointer to a locator and clicks it, slowly enough to follow. */
async function glideClick(page: Page, target: Locator): Promise<void> {
  await target.scrollIntoViewIfNeeded();
  const box = await target.boundingBox();
  if (box === null) {
    throw new Error("target has no bounding box");
  }
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 30 });
  await page.waitForTimeout(250);
  await page.mouse.down();
  await page.waitForTimeout(80);
  await page.mouse.up();
}

async function glideHover(page: Page, target: Locator): Promise<void> {
  const box = await target.boundingBox();
  if (box === null) {
    throw new Error("target has no bounding box");
  }
  await page.mouse.move(box.x + box.width * 0.5, box.y + Math.min(box.height / 2, 24), { steps: 30 });
  await page.waitForTimeout(300);
}

async function typeSlowly(target: Locator, text: string): Promise<void> {
  await target.pressSequentially(text, { delay: KEY_DELAY_MS });
}

test("record the README demo video", async ({ browser }) => {
  await mkdir(OUT_DIR, { recursive: true });
  const rawDir = path.join(OUT_DIR, "raw");
  await rm(rawDir, { recursive: true, force: true });

  await withApp(async (app) => {
    const password = uniquePassword("demo-admin");
    const email = "avery@demo.local";
    await completeFirstRunSetup(app, {
      workspaceName: "Confab",
      email,
      handle: "avery",
      displayName: "Avery Stone",
      password,
    });
    await runSeedScript(app.baseUrl, email, password);
    const admin = new StackClient(app.baseUrl);
    const adminSession = await admin.signIn({ email, password });
    await seedBusyChannel(app, admin);
    await seedDmHistory(app, admin, adminSession.user.id as string);
    const devon = await signInSample(app, "devon");
    const engineeringId = (await admin.listChannels()).find(
      (c: { slug: string }) => c.slug === "engineering",
    ).id as string;

    const context = await browser.newContext({
      viewport: VIEWPORT,
      recordVideo: { dir: rawDir, size: VIEWPORT },
    });
    await context.addInitScript(() => window.localStorage.setItem("confab-theme", "light"));
    const page = await context.newPage();
    await installCursor(page);

    // 1. Sign in.
    await page.goto(`${app.baseUrl}/signin`);
    await page.getByLabel("Email").waitFor();
    await beat(page, 1200);
    await glideClick(page, page.getByLabel("Email"));
    await typeSlowly(page.getByLabel("Email"), email);
    await glideClick(page, page.getByLabel("Password"));
    await typeSlowly(page.getByLabel("Password"), password);
    await beat(page, 400);
    await glideClick(page, page.getByRole("button", { name: "Sign in" }));
    await expect(page).toHaveURL(`${app.baseUrl}/`);
    await beat(page, 1500);

    // 2. A busy channel.
    const channelsNav = page.getByRole("navigation", { name: "Channels" });
    await glideClick(page, channelsNav.getByRole("link", { name: "#engineering" }));
    const timeline = page.getByRole("region", { name: "#engineering Messages" });
    const items = timeline.getByRole("list", { name: "Messages" }).getByRole("listitem");
    await expect(items.filter({ hasText: "Heads up: staging deploy" })).toBeVisible();
    await beat(page, 2200);

    // 3. Type and send a message.
    const composer = timeline.getByLabel("Message text");
    await glideClick(page, composer);
    await typeSlowly(composer, "Starting the release candidate build now, ETA 10 minutes.");
    await beat(page, 600);
    await composer.press("Enter");
    await expect(items.filter({ hasText: "release candidate build" })).toBeVisible();
    await beat(page, 1000);

    // 4. A live reply from another User.
    await devon.sendMessage(engineeringId, {
      clientMessageId: "demo-video-live-reply",
      body: "Nice, I will watch the build and smoke test as soon as it lands.",
    });
    const liveItem = items.filter({ hasText: "watch the build" });
    await expect(liveItem).toBeVisible();
    await beat(page, 1500);

    // 5. React to it.
    await glideHover(page, liveItem);
    await glideClick(page, liveItem.getByTestId("reaction-add-button"));
    const picker = liveItem.getByRole("dialog", { name: "Choose a reaction emoji" });
    await expect(picker).toBeVisible();
    await beat(page, 700);
    await glideClick(page, picker.getByRole("button", { name: "React with 🎉", exact: true }));
    await expect(liveItem.getByTestId("reaction-chip")).toBeVisible();
    await beat(page, 1300);

    // 6. Open a thread and reply, mentioning a teammate.
    const archRoot = items.filter({ hasText: "Quick architecture note" });
    await archRoot.scrollIntoViewIfNeeded();
    await beat(page, 600);
    await glideClick(page, archRoot.getByTestId("thread-reply-count"));
    const thread = page.getByRole("region", { name: "Thread", exact: true });
    await expect(thread).toBeVisible();
    await expect(thread.getByRole("list", { name: "Replies" }).getByRole("listitem")).toHaveCount(2);
    await beat(page, 1800);
    const replyInput = thread.getByLabel("Reply text");
    await glideClick(page, replyInput);
    await typeSlowly(replyInput, "Great summary. @ma");
    await expect(page.getByRole("listbox").getByRole("option").first()).toBeVisible();
    await beat(page, 900);
    await replyInput.press("Enter");
    await typeSlowly(replyInput, "can you add this to the runbook?");
    await beat(page, 500);
    await glideClick(page, thread.getByRole("button", { name: "Send reply" }));
    await expect(
      thread.getByRole("list", { name: "Replies" }).getByRole("listitem").filter({ hasText: "runbook" }),
    ).toBeVisible();
    await beat(page, 1800);
    await glideClick(page, thread.getByRole("button", { name: "Close thread" }));
    await beat(page, 600);

    // 7. Upload an image attachment.
    const attachInput = timeline.getByLabel("Attach files");
    await attachInput.setInputFiles({ name: "staging-sunset.png", mimeType: "image/png", buffer: sunsetPng() });
    await beat(page, 1200);
    await glideClick(page, composer);
    await typeSlowly(composer, "Screenshot from the staging dashboard:");
    await beat(page, 500);
    await composer.press("Enter");
    await expect(items.filter({ hasText: "staging dashboard" }).locator("img").first()).toBeVisible();
    await beat(page, 2200);

    // 8. Search for a word and jump to the result.
    await glideClick(page, page.getByTestId("topbar-search-button"));
    const searchInput = page.getByTestId("search-query-input");
    await expect(searchInput).toBeFocused();
    await typeSlowly(searchInput, "backups");
    await beat(page, 400);
    await searchInput.press("Enter");
    const results = page.getByTestId("search-result-item");
    await expect(results.first()).toBeVisible();
    await beat(page, 1800);
    await glideClick(page, results.first().getByTestId("search-result-open"));
    await expect(page.getByRole("region", { name: "#engineering Messages" })).toBeVisible();
    await beat(page, 2200);

    // 9. Open a DM.
    const dmNav = page.getByRole("navigation", { name: "Direct messages" });
    await glideClick(page, dmNav.getByRole("link", { name: /Maya Lin/ }));
    await expect(page.getByText("Just testing out 1:1 DMs")).toBeVisible();
    await expect(page.getByText("see you at 2")).toBeVisible();
    await beat(page, 2200);

    // 10. Switch to the dark theme.
    await glideClick(page, page.getByTestId("account-menu-trigger"));
    const menu = page.getByTestId("account-menu");
    await expect(menu).toBeVisible();
    await beat(page, 700);
    await glideClick(page, menu.getByRole("button", { name: "Dark" }));
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await beat(page, 1800);
    await page.keyboard.press("Escape");
    await glideClick(page, channelsNav.getByRole("link", { name: "#engineering" }));
    await expect(items.filter({ hasText: "release candidate build" })).toBeVisible();
    await beat(page, 4500);

    const video = page.video();
    await context.close();
    if (video === null) {
      throw new Error("video recording was not enabled");
    }
    await rename(await video.path(), path.join(OUT_DIR, "raw.webm"));
  });
});
