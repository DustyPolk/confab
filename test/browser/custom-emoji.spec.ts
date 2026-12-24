/** Custom emoji: the page that adds and removes them, and reacting with one. */
import { deflateSync } from "node:zlib";

import { devices, expect, test, type Page } from "@playwright/test";

import type { AuthSessionResponse, CustomEmojiResponse } from "../../src/shared/api";
import {
  addReaction,
  completeFirstRunSetup,
  gifBytes,
  joinViaInvite,
  sendMessage,
  uniquePassword,
  type HttpClient,
  type RunningApp,
} from "../harness";
import {
  horizontalOverflow,
  monitorPage,
  openAccountMenu,
  signInThroughUi,
  waitForRealtimeConnected,
  withApp,
} from "./support";

/** Set to a directory to keep pictures of each screen. */
const SHOTS = process.env.CONFAB_EMOJI_SHOTS;
async function shot(page: Page, name: string): Promise<void> {
  if (SHOTS === undefined) {
    return;
  }
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    // The colors fade over.
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${SHOTS}/${name}-${colorScheme}.png`, animations: "disabled" });
  }
  await page.emulateMedia({ colorScheme: null });
}

/** 16 by 16, red and then blue, five times a second. */
const MOVING_GIF = Buffer.from(
  "R0lGODlhEAAQAPAAAP8AAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQAFAAAACwAAAAAEAAQAAACDoSPqcvtD6OctNqLsz4FACH5BAAUAAAALAAAAAAQABAAgAAA/wAAAAIOhI+py+0Po5y02ouzPgUAOw==",
  "base64",
);

/** One color, as large as asked. */
function png(width: number, height: number, [r, g, b] = [232, 92, 51]): Buffer {
  const crcOf = (bytes: Buffer): number => {
    let crc = ~0;
    for (const byte of bytes) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit += 1) {
        crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
      }
    }
    return ~crc >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length);
    body.copy(out, 4);
    out.writeUInt32BE(crcOf(body), body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header.set([8, 2], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, Buffer.from([r!, g!, b!]))]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(Array<Buffer>(height).fill(row)))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const file = (name: string, buffer: Buffer) => ({ name, mimeType: "image/png", buffer });
const dialog = (page: Page) => page.getByTestId("add-emoji-dialog");
const rows = (page: Page) => page.getByTestId("custom-emoji-item");
const row = (page: Page, name: string) => rows(page).filter({ hasText: `:${name}:` });
const choose = (page: Page, name: string, buffer: Buffer) =>
  dialog(page).getByLabel("Picture file").setInputFiles(file(name, buffer));
const message = (page: Page, text: string) => page.locator("li[data-message-id]").filter({ hasText: text });
const picker = (page: Page) => page.getByRole("dialog", { name: "Choose a reaction emoji" });

async function upload(client: HttpClient, name: string, bytes: Buffer): Promise<string> {
  const answer = await client.post(`/api/custom-emoji?name=${name}`, {
    body: new Uint8Array(bytes),
    headers: { "content-type": "image/png" },
  });
  expect(answer.status).toBe(201);
  return answer.json<CustomEmojiResponse>().customEmoji.id;
}

async function setUp(app: RunningApp) {
  const { client: admin, response } = await completeFirstRunSetup(app, { handle: "ada", displayName: "Ada" });
  const generalId = response.json<AuthSessionResponse>().generalChannel.id;
  const bob = { email: "bob-emoji@example.test", password: uniquePassword("bob-emoji") };
  const { client } = await joinViaInvite(app, admin, { ...bob, handle: "bob", displayName: "Bob" });
  const sent = await sendMessage(admin, generalId, { body: "Shipped it" });
  return { admin, bob: { ...bob, client }, generalId, messageId: sent.message.id };
}

async function openPage(page: Page): Promise<void> {
  const item = (await openAccountMenu(page)).getByRole("menuitem", { name: "Custom emoji", exact: true });
  await item.scrollIntoViewIfNeeded();
  await item.click();
  await expect(page.getByRole("heading", { level: 2, name: "Custom emoji" })).toBeVisible();
  await expect(page).toHaveTitle(/Custom emoji · .+ · Confab$/);
}

async function openPicker(page: Page, text: string) {
  await message(page, text).hover();
  await message(page, text).getByTestId("reaction-add-button").click();
  await expect(picker(page)).toBeVisible();
  return picker(page);
}

test("a Member adds an emoji, reacts with it, and removes it again", async ({ page }) => {
  test.setTimeout(60_000);
  await withApp(async (app) => {
    const { admin, bob, generalId, messageId } = await setUp(app);
    await upload(admin, "from_ada", png(20, 20, [40, 120, 220]));
    const problems = monitorPage(page, app, [401, 409]);
    await signInThroughUi(page, app, bob.email, bob.password);
    await waitForRealtimeConnected(page);

    // From the picker to the page.
    await (await openPicker(page, "Shipped it")).getByRole("button", { name: "Add emoji" }).click();
    await expect(page).toHaveURL(`${app.baseUrl}/emoji`);
    await expect(row(page, "from_ada")).toContainText("Added by Ada");
    await expect(page.getByRole("button", { name: "Remove from_ada" })).toHaveCount(0);

    // What is missing or wrong shows beside its field, and nothing chosen is lost.
    await page.getByRole("button", { name: "Add emoji", exact: true }).click();
    await expect(dialog(page)).toContainText("Everyone in the Workspace sees the picture");
    await expect(dialog(page).getByRole("button", { name: "Choose a picture" })).toBeFocused();
    await dialog(page).getByRole("button", { name: "Add emoji" }).click();
    await expect(dialog(page).getByRole("alert")).toHaveText(["Choose a picture.", "Enter a name."]);
    await choose(page, "notes.png", Buffer.from("just text"));
    await expect(dialog(page).getByText("Choose a PNG, JPEG, WebP, or GIF picture.")).toBeVisible();
    await choose(page, "huge.gif", Buffer.concat([MOVING_GIF, Buffer.alloc(256 * 1024)]));
    await expect(dialog(page).getByText("A moving picture can have at most 256 KB.")).toBeVisible();
    await choose(page, "wide.gif", Buffer.from(gifBytes({ width: 1025, frames: [[0, 0, 1, 1], [0, 0, 1, 1]] })));
    await expect(dialog(page).getByText("A moving picture can be at most 1024 pixels")).toBeVisible();
    // A GIF that stands still is drawn again like any other still picture.
    await choose(page, "still.gif", Buffer.concat([gifBytes({ width: 1025 }), Buffer.alloc(256 * 1024)]));
    await expect(dialog(page).getByRole("alert")).toHaveCount(0);
    await choose(page, "Ship It!.png", png(1200, 600));
    await expect(dialog(page).getByRole("alert")).toHaveCount(0);
    const name = dialog(page).getByLabel("Name", { exact: true });
    await expect(name).toHaveValue("ship_it");
    await expect(name).toBeFocused();
    for (const side of ["light", "dark"]) {
      await expect(page.getByTestId(`emoji-preview-${side}`).locator("img")).toBeVisible();
    }
    const box = (await dialog(page).boundingBox())!;
    expect(Math.abs(box.x + box.width / 2 - page.viewportSize()!.width / 2)).toBeLessThan(2);
    await shot(page, "add");
    await name.fill("from_ada");
    await page.keyboard.press("Enter");
    await expect(dialog(page).getByRole("alert")).toHaveText(/exists/);
    await expect(name).toHaveValue("from_ada");
    await expect(dialog(page).getByRole("button", { name: "Choose another" })).toBeVisible();
    await name.fill("ship_it");
    await page.keyboard.press("Enter");
    await expect(dialog(page)).toHaveCount(0);
    await expect(row(page, "ship_it")).toContainText("Added by Bob");
    await expect(rows(page)).toHaveCount(2);

    // It was made smaller before it was sent.
    const size = await row(page, "ship_it").locator("img").evaluate(async (image: HTMLImageElement) => {
      await image.decode();
      return [image.naturalWidth, image.naturalHeight];
    });
    expect(size).toEqual([128, 64]);

    await page.getByLabel("Find by name").fill(":ship");
    await expect(rows(page)).toHaveCount(1);
    await page.getByLabel("Find by name").fill("nothing like it");
    await expect(page.getByText("No Custom emoji has this name.")).toBeVisible();
    await page.getByLabel("Find by name").fill("");
    await shot(page, "page");

    // Found by a part of its name, and shown as a picture.
    await page.getByRole("link", { name: "#general", exact: true }).first().click();
    const open = await openPicker(page, "Shipped it");
    // In sight without scrolling past the Unicode ones.
    await expect(open.getByRole("button", { name: "React with ship_it", exact: true })).toBeInViewport({ ratio: 1 });
    await shot(page, "picker");
    await open.getByLabel("Find or enter an emoji").fill("ship");
    await expect(open.getByTestId("reaction-picker-emoji")).toHaveCount(1);
    await expect(open.getByRole("button", { name: "React with ship_it", exact: true })).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(open).toHaveCount(0);
    const chip = message(page, "Shipped it").getByTestId("reaction-chip");
    await expect(chip).toHaveAccessibleName(/^ship_it reaction, 1 person: Bob/);
    await expect(chip.locator("img")).toBeVisible();
    await addReaction(admin, messageId, ":from_ada:");
    await expect(chip).toHaveCount(2);
    await expect(chip.locator("img")).toHaveCount(2);
    const widthWithPicture = (await chip.first().boundingBox())!.width;
    expect(widthWithPicture).toBeLessThan(60);
    await shot(page, "reactions");

    // Removing asks first. Then the Reaction shows the name, and Bob can take his back.
    await openPage(page);
    await page.getByRole("button", { name: "Remove ship_it" }).click();
    const confirm = page.getByTestId("remove-emoji-dialog");
    await expect(confirm).toContainText("Messages and Reactions will show :ship_it: instead");
    await expect(confirm.getByRole("button", { name: "Cancel" })).toBeFocused();
    await shot(page, "remove");
    await confirm.getByRole("button", { name: "Remove", exact: true }).click();
    await expect(confirm).toHaveCount(0);
    await expect(page.getByRole("heading", { level: 2, name: "Custom emoji" })).toBeFocused();
    await expect(rows(page)).toHaveCount(1);
    await page.getByRole("link", { name: "#general", exact: true }).first().click();
    const own = message(page, "Shipped it").locator('[data-emoji=":ship_it:"]');
    await expect(own).toContainText(":ship_it:");
    await expect(own.locator("img")).toHaveCount(0);
    await own.click();
    await expect(own).toHaveCount(0);

    // An Admin removes one that somebody else's screen shows: at once its name, and no way to add another.
    const list = (await admin.get("/api/custom-emoji")).json<{ customEmoji: { id: string }[] }>();
    expect((await admin.delete(`/api/custom-emoji/${list.customEmoji[0]!.id}`)).status).toBe(200);
    const adas = message(page, "Shipped it").locator('[data-emoji=":from_ada:"]');
    await expect(adas).toContainText(":from_ada:");
    await expect(adas).toBeDisabled();
    await sendMessage(admin, generalId, { body: "Still live" });
    await expect(message(page, "Still live")).toBeVisible();

    expect(problems.externalRequests).toEqual([]);
    expect(problems.consoleErrors).toEqual([]);
  });
});

test("a picture can be dropped or pasted, and a moving one is sent as it is", async ({ page }) => {
  await withApp(async (app) => {
    const { bob } = await setUp(app);
    await signInThroughUi(page, app, bob.email, bob.password);
    await openPage(page);
    await expect(page.getByText("No Custom emoji yet")).toBeVisible();
    await shot(page, "empty");
    await page.getByRole("button", { name: "Add emoji", exact: true }).click();

    /** Hands the window a file, as a drop or a paste does. */
    const hand = (type: "drop" | "paste", filename: string, bytes: Buffer) =>
      page.evaluate(
        ([eventType, name, data]) => {
          const transfer = new DataTransfer();
          transfer.items.add(new File([Uint8Array.from(atob(data!), (c) => c.charCodeAt(0))], name!));
          const init = { bubbles: true, cancelable: true };
          const event =
            eventType === "drop"
              ? new DragEvent("drop", { ...init, dataTransfer: transfer })
              : new ClipboardEvent("paste", { ...init, clipboardData: transfer });
          document.body.dispatchEvent(event);
          return event.defaultPrevented;
        },
        [type, filename, bytes.toString("base64")],
      );
    const name = dialog(page).getByLabel("Name", { exact: true });
    expect(await hand("paste", "image.png", png(30, 30))).toBe(true);
    await expect(page.getByTestId("emoji-preview-light").locator("img")).toBeVisible();
    await expect(name).toHaveValue("");
    expect(await hand("drop", "Blinker.gif", MOVING_GIF)).toBe(true);
    await expect(name).toHaveValue("blinker");
    await page.keyboard.press("Enter");
    await expect(rows(page)).toHaveCount(1);
    const { customEmoji } = (await bob.client.get("/api/custom-emoji")).json<{ customEmoji: { id: string }[] }>();
    const stored = await bob.client.get(`/api/custom-emoji/${customEmoji[0]!.id}`);
    expect(Buffer.from(stored.body)).toEqual(MOVING_GIF);
  });
});

test("a moving picture stands still for less motion, and one that doesn't load shows its name", async ({ page }) => {
  await withApp(async (app) => {
    const { admin, bob, messageId } = await setUp(app);
    await upload(admin, "blinker", MOVING_GIF);
    const brokenId = await upload(admin, "broken", png(9, 9));
    await addReaction(admin, messageId, ":blinker:");
    await addReaction(admin, messageId, ":broken:");
    await page.route(`**/api/custom-emoji/${brokenId}`, (route) => route.abort());
    await page.emulateMedia({ reducedMotion: "reduce" });
    await signInThroughUi(page, app, bob.email, bob.password);

    const chips = message(page, "Shipped it").getByTestId("reaction-chip");
    await expect(chips.nth(1)).toContainText(":broken:");
    const canvas = chips.first().locator("canvas");
    const pixel = () =>
      canvas.evaluate((element: HTMLCanvasElement) =>
        [...element.getContext("2d")!.getImageData(0, 0, 1, 1).data].join(),
      );
    await expect.poll(pixel).toBe("255,0,0,255");
    await expect(chips.first().locator("img")).toBeHidden();
    // Longer than both frames together.
    await page.waitForTimeout(500);
    expect(await pixel()).toBe("255,0,0,255");
    const still = await chips.first().boundingBox();
    // Moving again as soon as the device allows it, in the same place.
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await expect(chips.first().locator("img")).toBeVisible();
    await expect(canvas).toHaveCount(0);
    expect(await chips.first().boundingBox()).toEqual(still);

    // Once it can be loaded it shows, without a reload.
    await page.unroute(`**/api/custom-emoji/${brokenId}`);
    await expect(chips.nth(1).locator("img")).toHaveJSProperty("naturalWidth", 9, { timeout: 20_000 });
    await expect(chips.nth(1)).not.toContainText(":broken:");
  });
});

test("adding one while the list could not be loaded doesn't hide the others", async ({ page }) => {
  await withApp(async (app) => {
    const { admin, bob, messageId } = await setUp(app);
    await upload(admin, "from_ada", png(9, 9));
    await addReaction(admin, messageId, ":from_ada:");
    // The list comes with the opening answer, so both have to fail.
    await page.route(/\/api\/opening/, async (route) => {
      const response = await route.fetch();
      const answer = await response.json();
      delete answer.opened?.customEmoji;
      await route.fulfill({ response, json: answer });
    });
    await page.route("**/api/custom-emoji", (route) => route.fulfill({ status: 500, body: "{}" }));
    await signInThroughUi(page, app, bob.email, bob.password);
    await openPage(page);
    await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
    await page.getByRole("button", { name: "Add emoji", exact: true }).click();
    await choose(page, "mine.png", png(9, 9));
    await expect(dialog(page).getByLabel("Name", { exact: true })).toBeFocused();
    await page.unroute("**/api/custom-emoji");
    await page.keyboard.press("Enter");
    await expect(dialog(page)).toHaveCount(0);
    await expect(row(page, "mine")).toBeVisible();
    await expect(row(page, "from_ada")).toBeVisible();
    await expect(page.getByRole("button", { name: "Try again" })).toHaveCount(0);
  });
});

test("the picker loads only the pictures in view", async ({ page }) => {
  test.setTimeout(60_000);
  await withApp(
    async (app) => {
      const { admin, bob } = await setUp(app);
      for (let index = 0; index < 500; index += 1) {
        await upload(admin, `emoji_${String(index).padStart(3, "0")}`, png(8, 8));
      }
      const asked: string[] = [];
      page.on("request", (request) => {
        if (/\/api\/custom-emoji\/./.test(request.url())) {
          asked.push(request.url());
        }
      });
      await signInThroughUi(page, app, bob.email, bob.password);
      const open = await openPicker(page, "Shipped it");
      const options = open.getByRole("group", { name: "Custom emoji" }).getByRole("button");
      await expect(options).toHaveCount(500);
      await expect(options.first().locator("img")).toBeVisible();
      await expect(options.first().locator("img")).toHaveJSProperty("naturalWidth", 8);
      await page.waitForLoadState("networkidle");
      expect(asked.length).toBeLessThan(60);
      await options.last().scrollIntoViewIfNeeded();
      await expect(options.last().locator("img")).toBeVisible();
      await expect
        .poll(() => options.last().locator("img").evaluate((image: HTMLImageElement) => image.naturalWidth))
        .toBe(8);
      expect(asked.length).toBeLessThan(120);
    },
    { env: { CUSTOM_EMOJI_WRITE_RATE_LIMIT_MAX: "1000" } },
  );
});

test("a phone adds one and reacts with it", async ({ browser }) => {
  test.setTimeout(60_000);
  await withApp(async (app) => {
    const { bob } = await setUp(app);
    const { defaultBrowserType: _, ...iphone } = devices["iPhone 15 Pro"];
    const context = await browser.newContext(iphone);
    const page = await context.newPage();
    await signInThroughUi(page, app, bob.email, bob.password);
    await openPage(page);
    await page.getByRole("button", { name: "Add emoji", exact: true }).click();
    await choose(page, `${"long_name_".repeat(3)}.gif`, MOVING_GIF);
    await expect(dialog(page).getByLabel("Name", { exact: true })).toHaveValue(/^long_name_/);
    expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);
    await shot(page, "phone-add");
    await dialog(page).getByRole("button", { name: "Add emoji" }).click();
    await expect(rows(page)).toHaveCount(1);
    expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);
    await shot(page, "phone-page");

    await page.goto(`${app.baseUrl}/`);
    await message(page, "Shipped it").getByRole("button", { name: "Message actions" }).tap();
    await page.getByRole("menuitem", { name: "Add reaction" }).tap();
    await page.getByRole("menuitem", { name: "More…" }).tap();
    await expect(picker(page)).toBeInViewport({ ratio: 1 });
    await shot(page, "phone-picker");
    await picker(page).getByRole("button", { name: /^React with long_name/ }).click();
    await expect(message(page, "Shipped it").getByTestId("reaction-chip").locator("img")).toBeVisible();
    await shot(page, "phone-reaction");
    await context.close();
  });
});

test("a Message shows the picture for its name, suggests names, and is copied as it was typed", async ({ page, context }) => {
  test.setTimeout(60_000);
  await withApp(async (app) => {
    const { admin, bob, generalId } = await setUp(app);
    await upload(admin, "party_parrot", MOVING_GIF);
    await upload(admin, "parking", png(20, 20));
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const problems = monitorPage(page, app, [401]);
    await signInThroughUi(page, app, bob.email, bob.password);
    await waitForRealtimeConnected(page);
    const emoji = (text: string) => message(page, text).getByTestId("message-emoji");

    // Suggested after two letters. Enter chooses, and only the next one sends.
    const box = page.getByRole("combobox", { name: /^Message/ });
    const list = page.getByRole("listbox", { name: "Emoji suggestions" });
    await box.pressSequentially("Party time :p");
    await expect(list).toHaveCount(0);
    await box.pressSequentially("a");
    const options = list.getByRole("option");
    await expect(options).toHaveText([":parking:", ":party_parrot:"]);
    // The list opened under the resting mouse, which chooses nothing until it moves.
    const second = (await options.nth(1).boundingBox())!;
    await box.press("Backspace");
    await expect(list).toHaveCount(0);
    await page.mouse.move(second.x + 20, second.y + 10);
    await box.pressSequentially("a");
    await expect(options.first()).toHaveAttribute("aria-selected", "true");
    await page.mouse.move(second.x + 24, second.y + 10);
    await expect(options.nth(1)).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("ArrowUp");
    await expect(list.locator("img").first()).toHaveJSProperty("naturalWidth", 20);
    await shot(page, "suggestions");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await expect(box).toHaveValue("Party time :party_parrot: ");
    await expect(message(page, "Party time")).toHaveCount(0);
    await box.pressSequentially("at 10:30:45 `:parking:` :no_such:");
    await page.keyboard.press("Enter");
    await expect(emoji("Party time")).toHaveCount(1);
    await expect(emoji("Party time").locator("img")).toHaveJSProperty("naturalWidth", 16);
    const body = message(page, "Party time").getByTestId("message-body");
    await expect(body).toContainText("at 10:30:45 :parking: :no_such:");
    await expect(body.locator("code")).toHaveText(":parking:");

    // Read out by name, and copied as text, on the same line.
    await expect(body).toMatchAriaSnapshot(`- paragraph: "/Party time :party_parrot: at/"`);
    await body.locator("p").evaluate((paragraph) => getSelection()!.selectAllChildren(paragraph));
    await page.keyboard.press("ControlOrMeta+c");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      "Party time :party_parrot: at 10:30:45 :parking: :no_such:",
    );

    // A line with one is no higher than a line without.
    await sendMessage(admin, generalId, { body: "plain line\n\nline with :parking: in it" });
    const lines = message(page, "plain line").locator("p");
    await expect(lines).toHaveCount(2);
    const heights = await lines.evaluateAll((all) => all.map((line) => line.getBoundingClientRect().height));
    expect(Math.abs(heights[1]! - heights[0]!)).toBeLessThanOrEqual(1);

    // Alone they are large, Unicode ones too, up to three.
    const { message: alone } = await sendMessage(admin, generalId, { body: ":parking: 🎉" });
    const { message: many } = await sendMessage(admin, generalId, { body: "🎉🎉🎉🎉" });
    const { message: unknown } = await sendMessage(admin, generalId, { body: ":no_such: 🎉" });
    const large = (id: string) => page.locator(`li[data-message-id="${id}"]`).getByTestId("large-emoji");
    await expect(large(alone.id)).toBeVisible();
    await expect(page.locator(`li[data-message-id="${unknown.id}"]`)).toBeVisible();
    await expect(large(many.id)).toHaveCount(0);
    await expect(large(unknown.id)).toHaveCount(0);
    await shot(page, "messages");

    // Added and removed by somebody else, it changes the open Messages at once.
    const id = await upload(admin, "no_such", png(20, 20));
    await expect(emoji("Party time")).toHaveCount(2);
    await expect(large(unknown.id).locator("img")).toHaveJSProperty("naturalWidth", 20);
    expect((await admin.delete(`/api/custom-emoji/${id}`)).status).toBe(200);
    await expect(emoji("Party time")).toHaveCount(1);
    await expect(body).toContainText(":no_such:");
    await expect(large(unknown.id)).toHaveCount(0);

    // An edit has the text.
    await message(page, "Party time").hover();
    await message(page, "Party time").getByRole("button", { name: "Edit", exact: true }).click({ timeout: 5_000 });
    await expect(page.getByLabel("Edit message text")).toHaveValue(
      "Party time :party_parrot: at 10:30:45 `:parking:` :no_such:",
    );
    await page.keyboard.press("Escape");
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect(emoji("Party time").locator("canvas")).toHaveCount(1);
    await expect(emoji("Party time").locator("img")).toBeHidden();
    expect(problems.externalRequests).toEqual([]);
    expect(problems.consoleErrors).toEqual([]);
  });
});
