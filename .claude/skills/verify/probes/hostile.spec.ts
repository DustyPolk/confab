/**
 * Malformed input to every route that takes JSON, and to the WebSocket. The server must refuse it with a
 * 4xx answer, log no error, and still work afterwards. Rules S9 and S10 of docs/security-model.md.
 */
import { expect, test } from "@playwright/test";

import { connectRealtime, createChannel, sendMessage, uploadPendingAttachment, waitForRealtimeEvent } from "../harness";
import { signInThroughUi, waitForRealtimeConnected, withApp } from "../browser/support";
import { WRITE_ROUTES } from "../harness/write-routes";
import { allMessages, buildWorld, evidence, messageId, NO_RATE_LIMITS, ok } from "./lib";

const VALUES: readonly unknown[] = [
  null, true, -1, 0, 1e308, "", " ", "\u0000", "\ud800", "\u202e", "a".repeat(100_000), "'; DROP TABLE messages; --",
  "<img src=x onerror=alert(1)>", "../../../etc/passwd", "__proto__", [], [null], {}, { toString: 1 },
];
const DEEP = `${"[".repeat(20_000)}${"]".repeat(20_000)}`;
const WHOLE = ["", "{", "null", "[]", '"text"', "1", "\u0000", DEEP, `{"a":${DEEP}}`, '{"__proto__":{"admin":true}}'];

test("no malformed body makes the server fail", async () => {
  test.setTimeout(300_000);
  await withApp(async (app) => {
    const world = await buildWorld(app, "hostile");
    const { alice, admin, secret, generalId } = world;
    const failures: string[] = [];
    const statuses: Record<string, number> = {};
    let sent = 0;
    for (const [route, spec] of Object.entries(WRITE_ROUTES)) {
      if ("noLimitBecause" in spec || spec.json === undefined || route.includes("/internal/")) continue;
      const [method = "", pattern = ""] = route.split(" ");
      const url = pattern.replace(/:(\w+)/g, (_, name: string) => secret[name] ?? "unknown");
      const { client } = pattern.includes("/admin/") || pattern === "/api/workspace" ? admin : alice;
      const valid = spec.json as Record<string, unknown>;
      const bodies = [
        ...WHOLE,
        ...Object.keys(valid).flatMap((field) => VALUES.map((value) => JSON.stringify({ ...valid, [field]: value }))),
      ];
      for (const body of bodies) {
        sent += 1;
        const response = await client.request(method, url, { body, headers: { "content-type": "application/json", ...spec.headers } });
        statuses[response.status] = (statuses[response.status] ?? 0) + 1;
        if (response.status >= 500) failures.push(`${route} ${body.slice(0, 120)} -> ${response.status} ${response.bodyText.slice(0, 200)}`);
      }
    }
    evidence("hostile/statuses.json", { sent, statuses });
    console.log(`${sent} bodies: ${JSON.stringify(statuses)}`);
    expect(failures.join("\n")).toBe("");
    const errors = app.logs.combined.lines.filter((line) => /"level":"error"|uncaught/i.test(line));
    expect(errors, "errors in the log").toEqual([]);
    await sendMessage(alice.client, generalId, { body: "still works" });
  }, { env: NO_RATE_LIMITS });
});

test("odd query strings and paths are refused, never failed on", async () => {
  await withApp(async (app) => {
    const { alice, secret } = await buildWorld(app, "hostile");
    const list = `/api/conversations/${secret.channelId}/messages`;
    const queries = ['"', "*", "NEAR(", "a AND", "a* OR b:", "%00", "%ff", "%F0%9F%98%80", "%22%22", "-", "a".repeat(5_000)];
    const urls = [
      ...queries.map((q) => `/api/search?q=${q}`),
      ...["limit=-1", "limit=1e9", "limit=x", "before=x", "after=-1", "around=%00", "before=1&after=1"].map((q) => `${list}?${q}`),
      "/api/attachments/..%2f..%2fetc%2fpasswd", "/api/attachments/%00", "/api/%ff", "/api//messages", "/assets/..%2f..%2fworker%2findex.js",
      "/%2e%2e/%2e%2e/wrangler.jsonc",
    ];
    const answers: string[] = [];
    for (const url of urls) {
      const response = await alice.client.get(app.baseUrl + url);
      answers.push(`${response.status} ${url.slice(0, 80)}`);
      expect(response.status, url).toBeLessThan(500);
      expect(response.bodyText, url).not.toMatch(/root:x:|compatibility_date|WorkspaceDurable/);
    }
    evidence("hostile/urls.txt", answers.join("\n"));
  }, { env: NO_RATE_LIMITS });
});

test("the same Message sent ten times at once is stored once", async () => {
  await withApp(async (app) => {
    const { alice, generalId } = await buildWorld(app, "hostile");
    const json = { body: "only once", clientMessageId: messageId() };
    const answers = await Promise.all(Array.from({ length: 10 }, () => alice.client.post(`/api/conversations/${generalId}/messages`, { json })));
    expect(new Set(answers.map((response) => response.json<any>().message.id)).size).toBe(1);
    expect((await allMessages(alice.client, generalId)).filter(({ body }) => body === "only once")).toHaveLength(1);
  }, { env: NO_RATE_LIMITS });
});

test("garbage on the WebSocket does not disturb anyone else's", async () => {
  await withApp(async (app) => {
    const { alice, mallory, generalId } = await buildWorld(app, "hostile");
    const good = await connectRealtime(app, alice.client);
    for (const frame of ["", "{", "null", '{"type":"nope"}', '{"type":"__proto__"}', DEEP, "x".repeat(2_000_000)]) {
      const bad = await connectRealtime(app, mallory.client);
      bad.sendRaw(frame);
      await bad.close();
    }
    const { message } = await sendMessage(alice.client, generalId, { body: "after the garbage" });
    await waitForRealtimeEvent(good, "message.created", (event) => JSON.stringify(event).includes(message.id));
    good.terminate();
    expect(app.isRunning()).toBe(true);
    expect(app.logs.combined.lines.filter((line) => /"level":"error"/.test(line))).toEqual([]);
  }, { env: NO_RATE_LIMITS });
});

test("an uploaded page cannot run as one", async () => {
  await withApp(async (app) => {
    const { alice, generalId } = await buildWorld(app, "hostile");
    for (const [filename, contentType] of [["x.html", "text/html"], ["x.svg", "image/svg+xml"], ["x.png", "text/html"]] as const) {
      const bytes = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
      const { attachment } = await uploadPendingAttachment(alice.client, { filename, contentType, bytes });
      await sendMessage(alice.client, generalId, { body: filename, attachmentIds: [attachment.id] });
      const { headers } = ok(await alice.client.get(`/api/attachments/${attachment.id}`));
      expect(headers.get("x-content-type-options"), filename).toBe("nosniff");
      const contained = /attachment/.test(headers.get("content-disposition") ?? "") || /sandbox/.test(headers.get("content-security-policy") ?? "");
      expect(contained, `${filename} is a download or sandboxed: ${JSON.stringify([...headers])}`).toBe(true);
    }
  }, { env: NO_RATE_LIMITS });
});

test("a Channel full of hostile text opens as fast as one full of plain text", async ({ page }) => {
  // Each made a parser retry from every character. The longest Message is 10,000 characters.
  const long = (piece: string): string => piece.repeat(Math.floor(10_000 / piece.length));
  const rooms = {
    plain: [long("hello world ")],
    hostile: ["-http://[".repeat(555) + ")".repeat(5_005), ...["-http://[", "[a](", "**a ", "~~a ", "<!--", ":ab", "- ", "> "].map(long)],
  };
  await withApp(async (app) => {
    const { admin } = await buildWorld(app, "hostile");
    for (const [slug, texts] of Object.entries(rooms)) {
      const { channel } = await createChannel(admin.client, { slug, visibility: "public" });
      for (let i = 0; i < 45; i += 1) await sendMessage(admin.client, channel.id, { body: texts[i % texts.length]! });
    }
    await signInThroughUi(page, app, admin.email, admin.password);
    await waitForRealtimeConnected(page);
    await page.evaluate(() => {
      const state = window as unknown as { blockedMs: number };
      new PerformanceObserver((entries) => {
        for (const { duration } of entries.getEntries()) state.blockedMs += duration;
      }).observe({ type: "longtask" });
    });
    const blocked: Record<string, number> = {};
    for (const slug of Object.keys(rooms)) {
      await page.evaluate(() => {
        (window as unknown as { blockedMs: number }).blockedMs = 0;
      });
      await page.getByRole("link", { name: new RegExp(slug) }).first().click();
      await expect(page.locator(".message-item")).toHaveCount(45, { timeout: 60_000 });
      await page.waitForTimeout(500);
      blocked[slug] = Math.round(await page.evaluate(() => (window as unknown as { blockedMs: number }).blockedMs));
    }
    evidence("hostile/blocked-ms.json", blocked);
    console.log(`page blocked for ${JSON.stringify(blocked)} ms`);
    expect(blocked.hostile!).toBeLessThan(blocked.plain! + 800);
  }, { env: NO_RATE_LIMITS });
});
