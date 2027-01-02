/**
 * Malformed input to every route that takes JSON, and to the WebSocket. The server must refuse it with a
 * 4xx answer, log no error, and still work afterwards. Rules S9 and S10 of docs/security-model.md.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";

import { connectRealtime, createChannel, sendMessage, uploadPendingAttachment, waitForRealtimeEvent } from "../harness";
import { signInThroughUi, waitForRealtimeConnected, withApp } from "../browser/support";
import { TEXT, at, crowd, emptyBlock, letters, mark, nestedValues, piece, updateOf, value } from "../harness/note-writers";
import { WRITE_ROUTES } from "../harness/write-routes";
import { allMessages, buildWorld, createNote, evidence, messageId, NO_RATE_LIMITS, ok, saveUpdates } from "./lib";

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

/** For how many ms the page could not answer while `action` ran. */
async function blockedDuring(page: Page, action: () => Promise<unknown>): Promise<number> {
  const blocked = await page.evaluateHandle(() => {
    const sum = { ms: 0 };
    new PerformanceObserver((entries) => {
      for (const { duration } of entries.getEntries()) sum.ms += duration;
    }).observe({ type: "longtask" });
    return sum;
  });
  await action();
  await page.waitForTimeout(500);
  return Math.round(await blocked.evaluate(({ ms }) => ms));
}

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
    const blocked: Record<string, number> = {};
    for (const slug of Object.keys(rooms)) {
      blocked[slug] = await blockedDuring(page, async () => {
        await page.getByRole("link", { name: new RegExp(slug) }).first().click();
        await expect(page.locator(".message-item")).toHaveCount(45, { timeout: 60_000 });
      });
    }
    evidence("hostile/blocked-ms.json", blocked);
    console.log(`page blocked for ${JSON.stringify(blocked)} ms`);
    expect(blocked.hostile!).toBeLessThan(blocked.plain! + 800);
  }, { env: NO_RATE_LIMITS });
});

const noteText = (page: Page): Locator => page.getByRole("textbox", { name: "Note text" });

const shows = (page: Page, count: number): Promise<void> =>
  expect(async () => {
    expect((await noteText(page).textContent())?.length).toBe(count);
  }).toPass({ timeout: 90_000 });

test("a Note by 20,000 writers opens and changes as fast as one by a single writer", async ({ page }) => {
  const LETTERS = 20_000;
  const start = updateOf(emptyBlock);
  // In parts, as they come in when many write at once.
  const crowds = [1, 2, 3, 4, 5, 6, 7, 8].map((part) => crowd(part * LETTERS, LETTERS / 8, { parent: TEXT }));
  const row = updateOf([piece(at(1, 2), letters("a".repeat(LETTERS)), { parent: TEXT })]);
  await withApp(async (app) => {
    const { admin, generalId } = await buildWorld(app, "hostile");
    const single = await createNote(admin.client, generalId, "single", [start, row]);
    await createNote(admin.client, generalId, "crowded", [start, ...crowds]);
    await signInThroughUi(page, app, admin.email, admin.password);
    await waitForRealtimeConnected(page);
    await page.getByRole("link", { name: "Notes", exact: true }).click();
    const open = async (name: string): Promise<void> => {
      await page.getByRole("link", { name }).click();
      await shows(page, LETTERS);
    };

    const opened = await blockedDuring(page, () => open("single"));
    const added = await blockedDuring(page, async () => {
      await saveUpdates(admin.client, single, crowds);
      await shows(page, 2 * LETTERS);
    });
    await page.getByRole("link", { name: "All notes" }).click();
    const crowded = await blockedDuring(page, () => open("crowded"));
    evidence("hostile/note-blocked-ms.json", { opened, added, crowded });
    console.log(`page blocked for ${JSON.stringify({ opened, added, crowded })} ms`);
    expect(Math.max(added, crowded)).toBeLessThan(opened + 1_500);
  }, { env: NO_RATE_LIMITS });
});

test("a Note with what no editor writes opens, takes text at once, and can still be saved", async ({ page }) => {
  const PAIRS = 1_000;
  const SAVES = 205; // So many that the server merges them.
  const large = Object.fromEntries(Array.from({ length: 20_000 }, (_, index) => [`key${index}`, 1]));
  const pairs = Array.from({ length: PAIRS }, () => [mark("bold", {}), letters("a"), mark("bold", null), letters("b")]);
  const contents = [mark("link", { href: 5 }), ...nestedValues(20_000), mark("italic", large), ...pairs.flat()];
  const row = contents.map((content, index) =>
    piece(at(1, 2 + index), content, index === 0 ? { parent: TEXT } : { left: at(1, 1 + index) }),
  );
  const indent = piece(at(2, 0), value({ valueOf: 1, toString: 1 }), { parent: at(1, 0), key: "indent" });
  const later = Array.from({ length: SAVES }, (_, index) =>
    updateOf([piece(at(3, index), letters("c"), { left: index === 0 ? row.at(-1)!.id : at(3, index - 1) })]),
  );
  await withApp(async (app) => {
    const { admin, generalId } = await buildWorld(app, "hostile");
    const noteId = await createNote(admin.client, generalId, "odd", [updateOf([...emptyBlock, ...row]), updateOf([indent])]);
    await signInThroughUi(page, app, admin.email, admin.password);
    await waitForRealtimeConnected(page);
    await page.getByRole("link", { name: "Notes", exact: true }).click();
    await page.getByRole("link", { name: "odd" }).click();
    await shows(page, 2 * PAIRS);
    const typed = await blockedDuring(page, () => noteText(page).pressSequentially("xyz"));
    console.log(`page blocked for ${typed} ms by three letters`);
    expect(typed).toBeLessThan(1_500);
    await saveUpdates(admin.client, noteId, later);
    await shows(page, 2 * PAIRS + 3 + SAVES);
    await expect(page.getByTestId("note-status")).toHaveText("Saved");
    await page.reload();
    await shows(page, 2 * PAIRS + 3 + SAVES);
  }, { env: NO_RATE_LIMITS });
});
