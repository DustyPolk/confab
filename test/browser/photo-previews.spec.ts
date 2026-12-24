import { expect, test, type Page } from "@playwright/test";

import { completeFirstRunSetup, uniquePassword } from "../harness";
import { signInThroughUi, waitForRealtimeConnected, withApp } from "./support";

/** 4000 by 3000, red on the left and with detail on the right, and see-through at the top if asked. */
async function chooseLargePicture(page: Page, name: string, type: string, seeThrough = false): Promise<void> {
  await page.getByLabel("Attach files").evaluate(
    async (input: HTMLInputElement, { name, type, seeThrough }) => {
      const canvas = document.createElement("canvas");
      Object.assign(canvas, { width: 4000, height: 3000 });
      const context = canvas.getContext("2d")!;
      context.fillStyle = "rgb(200 40 40)";
      context.fillRect(0, seeThrough ? 1500 : 0, 4000, 3000);
      for (let spot = 0; spot < 4000; spot += 1) {
        context.fillStyle = `hsl(${(spot * 7) % 360} 60% 50%)`;
        context.fillRect(2000 + ((spot * 7919) % 1950), 1500 + ((spot * 6271) % 1450), 50, 50);
      }
      // Grain, so that no engine can pack the file below the size from which a preview is made.
      const grain = context.createImageData(400, 400);
      for (let at = 0; at < grain.data.length; at += 65_536) {
        crypto.getRandomValues(grain.data.subarray(at, at + 65_536));
      }
      grain.data.forEach((_, at) => {
        if (at % 4 === 3) grain.data[at] = 255;
      });
      context.putImageData(grain, 3500, 2500);
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, 0.9));
      const chosen = new DataTransfer();
      // A phone that is held upright saves the photo lying down, with a note to turn it.
      const turn = [0xff, 0xe1, 0, 34, ...new TextEncoder().encode("Exif\0\0MM\0*"), 0, 0, 0, 8, 0, 1, 1, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0, 0, 0, 0, 0];
      const parts = name === "turned.jpg" ? [blob!.slice(0, 2), new Uint8Array(turn), blob!.slice(2)] : [blob!];
      chosen.items.add(new File(parts, name, { type }));
      input.files = chosen.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
    },
    { name, type, seeThrough },
  );
}

test("a large photo is shown from its small preview, in a place that doesn't move, and opens in full", async ({ page }) => {
  await withApp(async (app) => {
    const [email, password] = ["previews@example.test", uniquePassword("previews")];
    await completeFirstRunSetup(app, { email, password });
    await signInThroughUi(page, app, email, password);
    await waitForRealtimeConnected(page);
    await chooseLargePicture(page, "photo.jpg", "image/jpeg");
    await chooseLargePicture(page, "drawing.png", "image/png", true);
    await chooseLargePicture(page, "turned.jpg", "image/jpeg");
    await expect(page.locator('[data-attachment-state="uploaded"]')).toHaveCount(3);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    const images = page.getByTestId("attachment-image");
    await expect(images).toHaveCount(3);
    // Loaded for the first time here, so that only what the reload asks for is counted below.
    for (const index of [0, 1, 2]) {
      await expect(images.nth(index)).toHaveAttribute("data-preview-state", "loaded");
    }

    const asked: string[] = [];
    page.on("request", (request) => {
      if (request.url().includes("/api/attachments/")) {
        asked.push(new URL(request.url()).pathname);
      }
    });
    // Held back, so that the page can be measured before the pictures are there.
    let release = (): void => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route("**/api/attachments/*/preview", async (route) => {
      await held;
      await route.continue();
    });
    await page.reload();
    await expect(images).toHaveCount(3);
    const boxes = () => images.evaluateAll((all) => all.map((one) => {
      const { width, height } = one.getBoundingClientRect();
      return [width, height];
    }));
    const before = await boxes();
    release();
    for (const [index, width] of [747, 747, 420].entries()) {
      await expect(images.nth(index)).toHaveAttribute("data-preview-state", "loaded");
      const picture = images.nth(index).getByTestId("attachment-image-element");
      await expect(picture).toHaveJSProperty("naturalWidth", width);
      await expect(picture).toHaveJSProperty("naturalHeight", 560);
    }
    // Engines round the shape of an empty place and of a picture in it by different fractions of a pixel.
    const moved = (await boxes()).flatMap((box, index) => box.map((side, at) => Math.abs(side - before[index]![at]!)));
    expect(Math.max(...moved)).toBeLessThan(1);
    expect(asked).toHaveLength(3);
    expect(asked.every((path) => path.endsWith("/preview"))).toBe(true);
    // Neither is black where it was see-through, nor another color.
    const corner = (index: number, y: number) =>
      images.nth(index).getByTestId("attachment-image-element").evaluate((image: HTMLImageElement, y) => {
        const canvas = document.createElement("canvas");
        Object.assign(canvas, { width: image.naturalWidth, height: image.naturalHeight });
        const context = canvas.getContext("2d")!;
        context.drawImage(image, 0, 0);
        return [...context.getImageData(100, y, 1, 1).data];
      }, y);
    expect((await corner(1, 50))[3]).toBe(0);
    for (const color of [await corner(0, 50), await corner(1, 500), await corner(2, 50)]) {
      expect(Math.abs(color[0]! - 200) + Math.abs(color[1]! - 40) + Math.abs(color[2]! - 40)).toBeLessThan(20);
      expect(color[3]).toBe(255);
    }

    await images.first().getByRole("button", { name: "View photo.jpg full size" }).click();
    await expect(page.getByRole("dialog").getByRole("img")).toHaveJSProperty("naturalWidth", 4000);
  });
});

test("a photo is sent without a preview when the browser can't make or upload one", async ({ page }) => {
  await withApp(async (app) => {
    const [email, password] = ["previews@example.test", uniquePassword("previews")];
    await completeFirstRunSetup(app, { email, password });
    await signInThroughUi(page, app, email, password);
    await waitForRealtimeConnected(page);
    await page.route("**/api/attachments/*/preview", (route) => route.abort());
    await chooseLargePicture(page, "photo.jpg", "image/jpeg");
    await page.getByLabel("Attach files").setInputFiles({
      name: "broken.jpg",
      mimeType: "image/jpeg",
      buffer: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(200_000)]),
    });
    await expect(page.locator('[data-attachment-state="uploaded"]')).toHaveCount(2);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(page.getByTestId("attachment-image-element").first()).toHaveJSProperty("naturalWidth", 4000);
    await expect(page.getByTestId("attachment-preview-error")).toHaveCount(1);
  });
});

test("a browser that can't write WebP makes a JPEG", async ({ page }) => {
  await page.addInitScript(() => {
    const toBlob = HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.toBlob = function (done, type, quality) {
      toBlob.call(this, done, type === "image/webp" ? "image/png" : type, quality);
    };
  });
  await withApp(async (app) => {
    const [email, password] = ["previews@example.test", uniquePassword("previews")];
    await completeFirstRunSetup(app, { email, password });
    await signInThroughUi(page, app, email, password);
    await waitForRealtimeConnected(page);
    for (const [name, seeThrough, type] of [
      ["photo.jpg", false, "image/jpeg"],
      ["photo.png", false, "image/jpeg"],
      ["drawing.png", true, "image/png"],
    ] as const) {
      const sent = page.waitForRequest((request) => request.url().endsWith("/preview") && request.method() === "PUT");
      await chooseLargePicture(page, name, name.endsWith("jpg") ? "image/jpeg" : "image/png", seeThrough);
      expect((await sent).headers()["content-type"], name).toBe(type);
    }
    await expect(page.locator('[data-attachment-state="uploaded"]')).toHaveCount(3);
  });
});
