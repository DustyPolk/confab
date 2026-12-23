import { deflateSync } from "node:zlib";

import { expect, test, type Page } from "@playwright/test";

import {
  completeFirstRunSetup,
  joinViaInvite,
  sendDirectMessage,
  sendMessage,
  sendReply,
  putAvatar,
  tinyPngBytes,
  uploadPendingAttachment,
  type RunningApp,
} from "../harness";
import type { AuthSessionResponse } from "../../src/shared/api";
import { signInThroughUi, waitForRealtimeConnected, withApp } from "./support";

const ADMIN_EMAIL = "xss-admin@example.test";
const ADMIN_PASSWORD = "correct-horse-battery";

/** Every payload sets `window.__xss` (or the document title) if it ever runs. */
const HTML_PAYLOADS = [
  `<img src=x onerror="window.__xss='img'">`,
  `<svg onload="window.__xss='svg'"></svg>`,
  `<iframe srcdoc="<script>parent.__xss='iframe'</script>"></iframe>`,
  `<a href="javascript:window.__xss='a'">raw anchor</a>`,
  `"><script>window.__xss='script'</script>`,
  // Only the name of an emoji that exists becomes a picture.
  `:x" onerror="window.__xss='emoji': :../../avatars/x: :xss_no_such_emoji:`,
];

const MARKDOWN_LINK_PAYLOADS = [
  `[js](javascript:window.__xss='md1')`,
  `[js-case](JaVaScRiPt:window.__xss='md2')`,
  `[js-entity](&#106;avascript:window.__xss='md3')`,
  `[js-tab](java\tscript:window.__xss='md4')`,
  `[js-nl](java\nscript:window.__xss='md5')`,
  `[data](data:text/html;base64,PHNjcmlwdD5wYXJlbnQuX194c3M9MTwvc2NyaXB0Pg==)`,
  `[vb](vbscript:msgbox(1))`,
  `[proto-rel](//evil.example/x)`,
  `[file](file:///etc/passwd)`,
  `[nested](https://ok.example/"onmouseover="window.__xss='md6')`,
  `<javascript:window.__xss='auto'>`,
];

/** At most 80 characters: markup, a Markdown link, and a Mention. */
const HOSTILE_STATUS = `<img src=x onerror="__xss='s'">[a](javascript:__xss='t') @xss-admin`;

async function installTripwires(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as { __cspViolations: string[] };
    w.__cspViolations = [];
    document.addEventListener("securitypolicyviolation", (event) => {
      w.__cspViolations.push(`${event.violatedDirective} ${event.blockedURI}`);
    });
  });
}

async function expectNoInjection(page: Page, label: string): Promise<void> {
  const report = await page.evaluate(() => {
    const w = window as unknown as { __xss?: unknown; __cspViolations: string[] };
    const unsafeLinks = Array.from(document.querySelectorAll("a[href]"))
      .map((a) => a.getAttribute("href") ?? "")
      .filter((href) => !/^(https?:|mailto:|\/(?![/\\])|#|\?)/i.test(href));
    const handlerAttrs = Array.from(document.querySelectorAll("*")).flatMap((el) =>
      Array.from(el.attributes)
        .filter((attr) => attr.name.toLowerCase().startsWith("on"))
        .map((attr) => `${el.tagName}[${attr.name}]`),
    );
    return {
      xss: w.__xss ?? null,
      title: document.title,
      cspViolations: w.__cspViolations,
      injectedElements: document.querySelectorAll(
        "img[src='x'], iframe, object, embed, svg[onload], script:not([type='module'])",
      ).length,
      unsafeLinks,
      handlerAttrs,
    };
  });
  expect(report.title, label).not.toContain("pwned");
  expect({ ...report, title: undefined }, label).toEqual({
    xss: null,
    title: undefined,
    cspViolations: [],
    injectedElements: 0,
    unsafeLinks: [],
    handlerAttrs: [],
  });
}

/** A tiny-on-disk PNG whose header claims 40000x40000 pixels (1-bit grayscale). */
function decompressionBombPng(): Uint8Array {
  const width = 40_000;
  const height = 40_000;
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    return c >>> 0;
  });
  const crc32 = (bytes: Uint8Array): number => {
    let c = 0xffffffff;
    for (const byte of bytes) {
      c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Uint8Array): Buffer => {
    const typed = Buffer.concat([Buffer.from(type, "ascii"), Buffer.from(data)]);
    const out = Buffer.alloc(8 + data.length + 4);
    out.writeUInt32BE(data.length, 0);
    typed.copy(out, 4);
    out.writeUInt32BE(crc32(typed), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 1; // bit depth
  ihdr[9] = 0; // grayscale
  const raw = Buffer.alloc((1 + Math.ceil(width / 8)) * height);
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", ihdr),
      chunk("IDAT", deflateSync(raw, { level: 9 })),
      chunk("IEND", new Uint8Array()),
    ]),
  );
}

async function seedHostileWorkspace(app: RunningApp) {
  const setup = await completeFirstRunSetup(app, {
    workspaceName: `<img src=x onerror="window.__xss='workspace'">`,
    email: ADMIN_EMAIL,
    handle: "xss-admin",
    displayName: `<svg onload="window.__xss='admin-name'">`,
    password: ADMIN_PASSWORD,
  });
  const admin = setup.client;
  const session = setup.response.json<AuthSessionResponse>();
  const general = session.generalChannel;

  const member = await joinViaInvite(app, admin, {
    displayName: `"><img src=x onerror="window.__xss='member-name'">`,
  });
  const memberSession = member.response.json<AuthSessionResponse>();

  const topic = await admin.patch(`/api/channels/${general.id}/topic`, {
    json: { topic: `<img src=x onerror="window.__xss='topic'"> [t](javascript:window.__xss='topic-md')` },
  });
  expect(topic.status).toBe(200);

  const htmlFile = await uploadPendingAttachment(admin, {
    filename: `<img src=x onerror="window.__xss='filename'">.html`,
    contentType: "text/html",
    bytes: new TextEncoder().encode("<script>document.title='pwned'</script>"),
  });
  const pngFile = await uploadPendingAttachment(admin, {
    filename: `<svg onload="window.__xss='png-name'">.png`,
    contentType: "image/png",
    bytes: tinyPngBytes(),
  });
  const disguised = await uploadPendingAttachment(admin, {
    filename: "disguised.png",
    contentType: "image/png",
    bytes: new TextEncoder().encode("<html><script>document.title='pwned'</script></html>"),
  });
  const svgFile = await uploadPendingAttachment(admin, {
    filename: "vector.svg",
    contentType: "image/svg+xml",
    bytes: new TextEncoder().encode(
      `<svg xmlns="http://www.w3.org/2000/svg"><script>document.title='pwned'</script></svg>`,
    ),
  });
  const bomb = await uploadPendingAttachment(admin, {
    filename: "bomb.png",
    contentType: "image/png",
    bytes: decompressionBombPng(),
  });

  const root = await sendMessage(admin, general.id, {
    body: [`@${memberSession.user.handle} hello`, ...HTML_PAYLOADS, ...MARKDOWN_LINK_PAYLOADS].join("\n\n"),
    attachmentIds: [htmlFile.attachment.id, pngFile.attachment.id, disguised.attachment.id, svgFile.attachment.id, bomb.attachment.id],
  });
  await sendReply(member.client, general.id, root.message.id, {
    body: `@xss-admin ${HTML_PAYLOADS.join(" ")}`,
  });
  await sendDirectMessage(member.client, session.user.id, {
    body: HTML_PAYLOADS.join("\n"),
  });
  const status = await member.client.put("/api/auth/me/custom-status", { json: { text: HOSTILE_STATUS } });
  expect(status.status).toBe(200);
  // Shown again and again on every screen, so an Avatar like that is not even stored.
  const refused = await putAvatar(member.client, { bytes: decompressionBombPng(), contentType: "image/png" });
  expect(refused.status).toBe(422);

  return {
    general,
    rootMessageId: root.message.id,
    attachments: { html: htmlFile, disguised, svg: svgFile, bomb },
  };
}

test.describe("browser-facing XSS and upload rendering", () => {
  test("renders hostile names, topics, bodies, links, and filenames as inert text on every surface", async ({ page }) => {
    test.setTimeout(90_000);
    await withApp(async (app) => {
      const seeded = await seedHostileWorkspace(app);
      let crashed = false;
      page.on("crash", () => {
        crashed = true;
      });
      await installTripwires(page);
      await signInThroughUi(page, app, ADMIN_EMAIL, ADMIN_PASSWORD);
      await waitForRealtimeConnected(page);

      await page.goto(`${app.baseUrl}/channels/general`);
      const rootItem = page.locator(`li[data-message-id="${seeded.rootMessageId}"]`);
      await expect(rootItem).toContainText(`<img src=x onerror="window.__xss='img'">`);
      await expect(rootItem.getByText("js-case", { exact: true })).toBeVisible();
      const messageLinks = await rootItem
        .getByTestId("message-link")
        .evaluateAll((links) => links.map((link) => link.getAttribute("href")));
      expect(messageLinks).toEqual(["https://ok.example/%22onmouseover=%22window.__xss='md6'"]);
      await expect(page.getByTestId("channel-topic")).toContainText(`<img src=x onerror=`);
      await expect(rootItem.getByTestId("attachment-image").first()).toBeVisible();
      await page.waitForTimeout(1_500);
      await expectNoInjection(page, "channel timeline");

      await page.goto(`${app.baseUrl}/channels/general?thread=${seeded.rootMessageId}`);
      await expect(page.getByRole("region", { name: "Thread", exact: true })).toContainText(
        `<svg onload=`,
      );
      await expectNoInjection(page, "thread panel");

      await page.goto(`${app.baseUrl}/search?q=onerror`);
      await expect(page.getByTestId("search-result-body").first()).toBeVisible();
      await expectNoInjection(page, "search results");

      await page.goto(`${app.baseUrl}/mentions`);
      await page.waitForTimeout(1_000);
      await expectNoInjection(page, "mentions");

      await page.goto(`${app.baseUrl}/admin/members`);
      await expect(page.getByRole("main")).toContainText(`"><img src=x onerror=`);
      await expect(page.getByTestId("custom-status-text")).toHaveText(HOSTILE_STATUS);
      await expect(page.getByTestId("custom-status-text").locator("*")).toHaveCount(0);
      await expectNoInjection(page, "admin members");

      const conversations = await (await page.request.get(`${app.baseUrl}/api/conversations`)).json();
      const dm = conversations.conversations.find(({ kind }: { kind: string }) => kind === "dm");
      await page.goto(`${app.baseUrl}/dm/${dm.id}`);
      await expect(page.getByTestId("custom-status-text")).toHaveText(HOSTILE_STATUS);
      await expect(page.getByTestId("custom-status-text").locator("*")).toHaveCount(0);
      await expectNoInjection(page, "Custom status in a DM");

      // The page survived a 40000x40000 PNG Attachment (1.6 gigapixels).
      expect(crashed).toBe(false);
      expect(await page.evaluate(() => 1 + 1)).toBe(2);
    });
  });

  test("navigating straight to an uploaded HTML, SVG, or HTML-as-PNG file never runs it on the app origin", async ({ page }) => {
    test.setTimeout(60_000);
    await withApp(async (app) => {
      const seeded = await seedHostileWorkspace(app);
      await signInThroughUi(page, app, ADMIN_EMAIL, ADMIN_PASSWORD);

      for (const uploaded of [seeded.attachments.html, seeded.attachments.svg]) {
        const download = page.waitForEvent("download");
        await page
          .goto(`${app.baseUrl}/api/attachments/${uploaded.attachment.id}`)
          .catch((error: Error) => {
            expect(error.message).toContain("Download is starting");
          });
        expect((await download).suggestedFilename()).toMatch(/\.(html|svg)$/);
      }

      await page.goto(`${app.baseUrl}/api/attachments/${seeded.attachments.disguised.attachment.id}`);
      const rendered = await page.evaluate(() => ({
        contentType: document.contentType,
        title: document.title,
        scripts: document.scripts.length,
      }));
      expect(rendered.contentType).toBe("image/png");
      expect(rendered.title).not.toContain("pwned");
      expect(rendered.scripts).toBe(0);
    });
  });
});

test("an uploaded script cannot run in the app", async ({ page }) => {
  await withApp(async (app) => {
    const setup = await completeFirstRunSetup(app, {
      workspaceName: "Upload Scripts",
      email: ADMIN_EMAIL,
      handle: "xss-admin",
      displayName: "XSS Admin",
      password: ADMIN_PASSWORD,
    });
    const me = await setup.client.get("/api/auth/me");
    const channelId = me.json<AuthSessionResponse>().generalChannel.id;
    const { attachment } = await uploadPendingAttachment(setup.client, {
      filename: "payload.js",
      contentType: "text/javascript",
      bytes: new TextEncoder().encode("window.__xss = 'attachment'"),
    });
    await sendMessage(setup.client, channelId, { body: "", attachmentIds: [attachment.id] });
    await signInThroughUi(page, app, ADMIN_EMAIL, ADMIN_PASSWORD);

    const result = await page.evaluate(async (src) => {
      const fetched = (await fetch(src)).status;
      const script = document.createElement("script");
      script.src = src;
      const event = await new Promise<string>((resolve) => {
        script.onload = () => resolve("load");
        script.onerror = () => resolve("error");
        document.head.append(script);
      });
      return { fetched, event, ran: (window as unknown as { __xss?: string }).__xss };
    }, `/api/attachments/${attachment.id}`);
    expect(result).toEqual({ fetched: 200, event: "error", ran: undefined });
  });
});
