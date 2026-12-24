/** Slack import: kills the server while it imports and removes, looks for what isn't published yet, and reads a hostile file. */
import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { expect, test, type Page } from "@playwright/test";

import { readSlackChannels, readSlackMessages, readSlackPeople } from "../../src/shared/slack-import";
import { inBatches } from "../../src/web/slack-export/batches";
import { readSlackExport } from "../../src/web/slack-export/read-export";
import { ZipError } from "../../src/web/slack-export/zip";

import { completeFirstRunSetup, connectRealtime, startApp, type HttpClient, type RunningApp } from "../harness";
import { makeZip } from "../harness/zip";
import { signInThroughUi, withApp } from "../browser/support";
import { workspaceSqlitePath } from "../integration/workspace-db";
import { allMessages, buildWorld, checkDatabase, evidence, NO_RATE_LIMITS, ok } from "./lib";

const BASE = "/api/admin/slack-imports";
const COUNT = 3_000;
const people = ["U1", "U2", "U3"].map((key) => ({ key, name: `Old ${key}`, email: null }));
const ts = (n: number): string => `${1_600_000_000 + n}.000000`;
const messages = Array.from({ length: COUNT }, (_, n) => ({
  ts: ts(n),
  threadTs: n % 4 === 0 ? null : ts(n - (n % 4)),
  author: `U${(n % 3) + 1}`,
  text: `mark ${n}`,
  editedTs: null,
  reactions: n % 5 === 0 ? [{ emoji: "👍", people: ["U1", "U2"] }] : [],
}));
const channel = (key: string, name: string) => ({ key, name, topic: "mark topic", created: 1_500_000_000, archived: false, members: [] });
const begin = async (client: HttpClient, source: string): Promise<string> => {
  const { import: started } = ok(await client.post(BASE, { json: { source } })).json<any>();
  const at = `${BASE}/${started.id}`;
  ok(await client.post(`${at}/people`, { json: { people } }));
  ok(await client.post(`${at}/channels`, { json: { channels: [channel("C1", "mark-old")] } }));
  return at;
};

test("a server that is killed again and again neither loses nor doubles anything", async () => {
  test.setTimeout(120_000);
  const dataDir = await mkdtemp(path.join(tmpdir(), "slack-"));
  let jar: HttpClient["jar"] | undefined;
  const open = async (): Promise<{ app: RunningApp; client: HttpClient }> => {
    const app = await startApp({ dataDir, env: NO_RATE_LIMITS });
    jar ??= (await completeFirstRunSetup(app)).client.jar;
    return { app, client: app.client({ jar }) };
  };
  let kills = 0;
  /** Asks until `step` returns true, in a server that is killed after some answers and before the next one. */
  const untilDone = async (every: number, step: (client: HttpClient) => Promise<boolean>): Promise<void> => {
    for (let done = false; !done; ) {
      const { app, client } = await open();
      for (let n = 0; n < every && !done; n += 1) done = await step(client);
      if (!done) {
        const cut = step(client).catch(() => false);
        await new Promise((resolve) => setTimeout(resolve, kills % 12));
        app.process.kill("SIGKILL");
        await app.exited;
        await cut;
        kills += 1;
      }
      await app.stop();
    }
  };

  await untilDone(4, async (client) => {
    // From the start each time, as someone who picks the file again.
    const at = await begin(client, "ab".repeat(32));
    const { imports } = ok(await client.get(BASE)).json<any>();
    const next = messages.filter((message) => message.ts > imports[0].channels[0].lastTs).slice(0, 200);
    if (next.length > 0) ok(await client.post(`${at}/messages`, { json: { channel: "C1", messages: next } }));
    return next.length === 0;
  });
  expect(kills, "the server was killed during the import").toBeGreaterThan(1);

  const { app, client } = await open();
  const at = await begin(client, "ab".repeat(32));
  ok(await client.post(`${at}/publish`));
  const { channels } = ok(await client.get("/api/channels")).json<any>();
  const id = channels.find(({ slug }: { slug: string }) => slug === "mark-old").id;
  ok(await client.post(`/api/channels/${id}/join`));
  const roots = (await allMessages(client, id)).filter(({ rootMessageId }) => rootMessageId === null);
  expect(roots.map(({ body }) => body)).toEqual(messages.filter(({ threadTs }) => threadTs === null).map(({ text }) => text));
  expect(roots.map(({ thread }) => thread?.replyCount), "Replies").toEqual(roots.map(() => 3));
  await app.stop();
  expect((await checkDatabase(dataDir)).problems).toEqual([]);

  const before = kills;
  await untilDone(2, async (removing) => {
    const response = await removing.delete(at);
    return response.status === 404 || ok(response).json<any>().done;
  });
  expect(kills, "the server was killed during the removal").toBeGreaterThan(before);
  expect((await checkDatabase(dataDir)).problems).toEqual([]);
  // Every table, so that one which is added later can't keep something of it.
  const db = new DatabaseSync(await workspaceSqlitePath(dataDir));
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRTUAL%'").all() as Array<{ name: string }>;
  const left = tables.filter(({ name }) => {
    const rows = db.prepare(`SELECT * FROM "${name}"`);
    rows.setReadBigInts(true);
    return rows.all().some((row) => Object.values(row).some((value) => /mark-old|msg_imp|\bimp_|mark \d/.test(String(value)) || value === id));
  });
  db.close();
  expect(left.map(({ name }) => name), "tables with something left").toEqual([]);
  evidence("slack-import/summary.json", { messages: COUNT, kills });
});

test("nobody finds an import before it is published, or while it is removed", async () => {
  await withApp(async (app) => {
    const { admin, alice, mallory } = await buildWorld(app, "other");
    const sockets = await Promise.all([admin, alice, mallory].map(({ client }) => connectRealtime(app, client)));
    const at = await begin(admin.client, "cd".repeat(32));
    ok(await admin.client.post(`${at}/messages`, { json: { channel: "C1", messages: messages.slice(0, 200) } }));
    const read = new DatabaseSync(await workspaceSqlitePath(app.dataDir), { readOnly: true });
    const { conversation_id: id } = read.prepare("SELECT conversation_id FROM slack_import_channels").get() as { conversation_id: string };
    read.close();
    const root = `msg_imp.${id.slice(4)}.${ts(0).replace(".", "")}`;

    const look = async (): Promise<void> => {
      for (const { client, handle } of [admin, alice, mallory]) {
        for (const list of ["/api/channels", "/api/conversations", "/api/threads", "/api/mentions", "/api/later", "/api/members", "/api/search?q=mark"]) {
          expect(ok(await client.get(list)).bodyText, `${list} as ${handle}`).not.toMatch(/mark-old|msg_imp|Old U/);
        }
        for (const [method, url, json] of [
          ["GET", `/api/conversations/${id}/messages`],
          ["GET", `/api/conversations/${id}/threads/${root}`],
          ["POST", `/api/channels/${id}/join`],
          ["POST", `/api/messages/${root}/reactions`, { emoji: "👍" }],
          ["DELETE", `/api/messages/${root}`],
          ["PUT", `/api/later/${root}`, {}],
        ] as const) {
          expect((await client.request(method, url, { json })).status, `${method} ${url} as ${handle}`).toBe(404);
        }
      }
    };
    await look();
    expect(sockets.flatMap(({ messages: frames }) => frames.map(String)).join(), "live events").not.toContain(id);
    ok(await admin.client.post(`${at}/publish`));
    ok(await mallory.client.post(`/api/channels/${id}/join`));
    expect(ok(await mallory.client.get("/api/search?q=mark")).bodyText).toContain("msg_imp");
    ok(await admin.client.delete(at));
    await look();
    for (const socket of sockets) socket.close();
  }, { env: NO_RATE_LIMITS });
});

test("removing an import while a Member writes in it never loses what was accepted", async () => {
  test.setTimeout(60_000);
  await withApp(async (app) => {
    const { admin, mallory } = await buildWorld(app, "other");
    const outcomes: string[] = [];
    for (let round = 0; round < 28; round += 1) {
      const at = await begin(admin.client, round.toString(16).padStart(64, "0"));
      ok(await admin.client.post(`${at}/messages`, { json: { channel: "C1", messages: messages.slice(0, 30) } }));
      const { import: published } = ok(await admin.client.post(`${at}/publish`)).json<any>();
      const { channels } = ok(await mallory.client.get("/api/channels")).json<any>();
      const { id } = channels.find(({ slug }: { slug: string }) => slug === published.channels[0].slug);
      ok(await mallory.client.post(`/api/channels/${id}/join`));
      const say = `kept ${round}`;
      const [url, json] = (
        [
          [`/api/conversations/${id}/messages`, { body: say, clientMessageId: randomUUID() }],
          [`/api/channels/${id}/notes`, { name: say }],
          [`/api/channels/${id}/projects`, { name: say }],
          ["/api/scheduled-messages", { conversationId: id, body: say, sendAt: new Date(Date.now() + 9e6).toISOString(), clientMessageId: randomUUID() }],
        ] as const
      )[round % 4]!;
      // The first four are done before the removal begins; the others race it.
      const writing = mallory.client.post(url, { json });
      if (round < 4) await writing;
      else if (round % 3 > 0) await new Promise((resolve) => setTimeout(resolve, round % 3));
      const [write, removal] = await Promise.all([writing, admin.client.delete(at)]);
      outcomes.push(`${write.status}/${removal.status}`);
      if (write.status < 300) {
        expect(removal.status, `round ${round}`).toBe(409);
        ok(await mallory.client.get(`/api/conversations/${id}/messages`));
      } else {
        expect([write.status, removal.status], `round ${round}`).toEqual([404, 200]);
        for (let done = false; !done; ) {
          const response = await admin.client.delete(at);
          done = response.status === 404 || ok(response).json<any>().done;
        }
      }
    }
    console.log(`write/removal: ${outcomes.join(" ")}`);
    expect(outcomes.slice(0, 4)).toEqual(Array(4).fill("201/409"));
  }, { env: NO_RATE_LIMITS });
});

test("killed while it publishes and hides 90 Channels, nobody sees a half of it for good", async () => {
  test.setTimeout(60_000);
  const dataDir = await mkdtemp(path.join(tmpdir(), "slack-"));
  let app = await startApp({ dataDir, env: NO_RATE_LIMITS });
  const { jar } = (await completeFirstRunSetup(app)).client;
  const client = (): HttpClient => app.client({ jar });
  /** Sends a request, and kills the server before or while it answers. */
  const cut = async (request: Promise<unknown>, afterMs: number): Promise<void> => {
    const ended = request.catch(() => null);
    await new Promise((resolve) => setTimeout(resolve, afterMs));
    app.process.kill("SIGKILL");
    await app.exited;
    await ended;
    await app.stop();
    app = await startApp({ dataDir, env: NO_RATE_LIMITS });
  };
  const visible = async (): Promise<number> => (ok(await client().get("/api/channels")).bodyText.match(/"slug":"wide-/g) ?? []).length;

  const at = await begin(client(), "ef".repeat(32));
  for (const from of [0, 45]) {
    const channels = Array.from({ length: 45 }, (_, i) => channel(`W${from + i}`, `wide-${from + i}`));
    ok(await client().post(`${at}/channels`, { json: { channels } }));
  }
  for (let i = 0; i < 90; i += 1) ok(await client().post(`${at}/messages`, { json: { channel: `W${i}`, messages: messages.slice(0, 12) } }));
  for (let n = 0; n < 4; n += 1) await cut(client().post(`${at}/publish`), n * 3);
  for (let status = ""; status !== "published"; ) status = ok(await client().post(`${at}/publish`)).json<any>().import.status;
  expect(await visible()).toBe(90);

  for (let n = 0; n < 4; n += 1) {
    await cut(client().delete(at), n * 3);
    expect([0, 90], "hidden all at once").toContain(await visible());
  }
  for (let done = false; !done; ) {
    const response = await client().delete(at);
    done = response.status === 404 || ok(response).json<any>().done;
    expect(await visible()).toBe(0);
  }
  await app.stop();
  expect((await checkDatabase(dataDir)).problems).toEqual([]);
});

test("only public Channels leave the browser, without Slack's tokens, and their text can't run", async ({ page }) => {
  test.setTimeout(30_000);
  await withApp(async (app) => {
    const { admin } = await buildWorld(app, "other");
    const note = (text: string, n: number) => ({ type: "message", user: "U1", text, ts: ts(n) });
    const token = "xoxe-123-secrettoken";
    const url = `https://files.slack.com/files-pri/T1-F1/plan.pdf?t=${token}`;
    const file = makeZip({
      "users.json": [
        { id: "U1", profile: { real_name: "<img src=x onerror=alert(1)>" } },
        { id: "U9", profile: { real_name: "Never wrote", email: "never-wrote@example.test" } },
      ],
      "channels.json": [
        { id: "C1", name: "open", created: 1_500_000_000, members: ["U1"] },
        { id: "C3", name: "hidden-one", is_private: true, members: ["U1"] },
      ],
      "groups.json": [{ id: "G1", name: "hidden-group", members: ["U1"] }],
      "dms.json": [{ id: "D1", members: ["U1"] }],
      "open/2020-09-13.json": [
        note("<script>alert(1)</script> <javascript:alert(1)|run> <https://example.test/\"onclick=alert(1)|link>", 0),
        { ...note(`see <${url}|plan ${url}> and \`${url}\``, 1), files: [{ title: "plan", permalink: url, url_private: url }] },
        note("last one", 2),
      ],
      "hidden-one/2020-09-13.json": [note("private words", 0)],
      "hidden-group/2020-09-13.json": [note("private words", 0)],
      "D1/2020-09-13.json": [note("private words", 0)],
    });
    const sent: string[] = [];
    page.on("request", (request) => sent.push(`${request.url()} ${request.postData() ?? ""}`));
    page.on("dialog", (dialog) => sent.push(`DIALOG ${dialog.message()}`));
    await signInThroughUi(page, app, admin.email, admin.password);
    await page.goto(app.url("/admin/workspace"));
    const section = page.getByRole("region", { name: "Import from Slack" });
    await page.getByLabel("Slack export file").setInputFiles({ name: "export.zip", mimeType: "application/zip", buffer: file });
    await section.getByRole("button", { name: "Import", exact: true }).click();
    await section.getByRole("button", { name: "Publish" }).click();
    await expect(section.getByRole("status")).toContainText("Published");
    const { channels } = ok(await admin.client.get("/api/channels")).json<any>();
    const { id } = channels.find(({ slug }: { slug: string }) => slug === "open");
    ok(await admin.client.post(`/api/channels/${id}/join`));
    await page.goto(app.url("/channels/open"));
    const list = page.locator("li[data-message-id]");
    await expect(list.filter({ hasText: "last one" })).toBeVisible();
    await page.screenshot({ path: evidence("slack-import/hostile.png") });
    expect(sent.join("\n"), "the Messages were sent").toContain("last one");
    expect(sent.join("\n")).not.toMatch(/private words|hidden-|never-wrote|xoxe|DIALOG/);
    expect(await list.locator("script, img[src=x], [onclick], a[href^=javascript]").count(), "live markup").toBe(0);
  }, { env: NO_RATE_LIMITS });
});

/** The same on every run, so that a failure can be seen again. */
let seed = 7;
const rnd = (n: number): number => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 8) % n;
const stamp = (n: number, micro = 100): string => `${1_600_000_000 + n}.${String(micro).padStart(6, "0")}`;
const slackMessage = (n: number, text: string, more: object = {}) => ({ type: "message", user: "U1", text, ts: stamp(n), ...more });
const readZip = (buffer: Buffer) => readSlackExport(new Blob([new Uint8Array(buffer)]), () => {}, new AbortController().signal);
const section = (page: Page) => page.getByRole("region", { name: "Import from Slack" });
const choose = (page: Page, buffer: Buffer) =>
  page.getByLabel("Slack export file").setInputFiles({ name: "e.zip", mimeType: "application/zip", buffer });

test("whatever is in an export, the server takes what the browser makes of it", async () => {
  test.setTimeout(60_000);
  const junk: (() => unknown)[] = [
    () => null, () => 5, () => "", () => [], () => ({}), () => true, () => "x".repeat(300), () => "\ud800 lone", () => "\u0000\u0007\u2028",
    () => "```".repeat(5000), () => "👩‍👩‍👧".repeat(9000), () => "a b\n".repeat(9000), () => "```\n" + "code ".repeat(5000), () => "\u200b", () => "\u3164",
    () => "<@U1> <#C1|> <!x> <|> <https://a|> <https://a.test/`b`|`c` *d*>", () => ":+1::skin-tone-9: :__proto__:", () => -1, () => 1e99,
    () => stamp(rnd(500), rnd(999999)), () => "9999999999.999999", () => "U1", () => ["U1", 4, null], () => [{ name: "+1", users: ["U1"] }, { name: "constructor", users: ["U1", "U1"] }],
    () => [{ text: "part", from_url: "https://a.test" }, { is_share: true, text: "q\nq" }, { fields: [{ title: 1 }] }],
  ];
  const any = () => junk[rnd(junk.length)]!();
  const keys = ["user", "text", "subtype", "thread_ts", "edited", "reactions", "files", "attachments", "blocks", "username", "bot_id", "bot_profile", "user_profile", "comment", "hidden"];
  const crashes: string[] = [];
  for (let round = 0; round < 150; round += 1) {
    const day = () => Array.from({ length: 1 + rnd(12) }, () => {
      const m: any = slackMessage(rnd(30), "hi", { ts: stamp(rnd(30), rnd(3) === 0 ? 999_998 + rnd(2) : rnd(5)) });
      for (let k = rnd(4); k > 0; k -= 1) m[keys[rnd(keys.length)]!] = any();
      return m;
    });
    const users = [{ id: "U1", name: "ada" }, { id: "U2", name: any(), profile: { real_name: any(), display_name: any(), email: any() } }, any()];
    const channels = [{ id: "C1", name: "one", created: any(), members: any(), topic: { value: any() }, purpose: any(), is_archived: any() }, { id: "C2", name: any() }, any()];
    const buffer = makeZip({ "users.json": users, "channels.json": channels, "dms.json": JSON.stringify(any()), "one/2020-01-01.json": day(), "one/2020-01-02.json": day(), "C2/2020-01-01.json": rnd(5) ? day() : JSON.stringify(any()) });
    try {
      const file = await readZip(buffer);
      for (const people of inBatches(file.people, 200)) expect(readSlackPeople({ people }), `people ${round}`).toMatchObject({ ok: true });
      const people = new Set(file.people.map(({ key }) => key));
      for (const batch of inBatches(file.channels.map(({ messages: _, ...c }) => c), 50))
        expect(readSlackChannels({ channels: batch }), `channels ${round}`).toMatchObject({ ok: true });
      for (const { key, messages } of file.channels) {
        const list = [];
        for await (const d of file.readMessages(key, "")) list.push(...d);
        expect(list.length).toBe(messages);
        for (const batch of inBatches(list, 200))
          expect(readSlackMessages(JSON.parse(JSON.stringify({ channel: key, messages: batch }))), `messages ${round}`).toMatchObject({ ok: true });
        expect(list.every(({ author }) => people.has(author))).toBe(true);
        // From any place, the rest is the same.
        const at = rnd(list.length + 1);
        const rest = [];
        for await (const d of file.readMessages(key, list[at - 1]?.ts ?? "")) rest.push(...d);
        expect(rest).toEqual(list.slice(at));
      }
    } catch (error: any) {
      if (error.matcherResult) throw error;
      crashes.push(`${round}: ${error.constructor.name} ${String(error.message).slice(0, 90)}`);
    }
  }
  expect(crashes.filter((c) => !c.includes("ZipError"))).toEqual([]);
});

test("a damaged file is refused in words, whatever byte is wrong", async () => {
  test.setTimeout(60_000);
  const good = makeZip({ "users.json": [{ id: "U1", name: "a" }], "channels.json": [{ id: "C1", name: "one" }], "one/2020-01-01.json": Array.from({ length: 50 }, (_, n) => slackMessage(n, `note ${n}`)) }, { zip64: true });
  const plain = makeZip({ "users.json": [{ id: "U1", name: "a" }], "channels.json": [{ id: "C1", name: "one" }], "one/2020-01-01.json": [slackMessage(1, "x")] });
  const seen: Record<string, number> = {};
  for (let round = 0; round < 500; round += 1) {
    const bytes = Buffer.from(round % 2 ? good : plain);
    for (let k = 0; k <= rnd(3); k += 1) bytes[rnd(bytes.length)] = rnd(4) ? rnd(256) : 255;
    let result = "read";
    try { await readZip(rnd(6) ? bytes : bytes.subarray(0, rnd(bytes.length))); }
    catch (error: any) { result = error instanceof ZipError ? "ZipError" : `${error.constructor.name}: ${error.message}`; }
    seen[result] = (seen[result] ?? 0) + 1;
  }
  console.log(JSON.stringify(seen));
  expect(Object.keys(seen).sort()).toEqual(["ZipError", "read"]);
});

test("two tabs that send the same file at once store it once", async ({ page, context }) => {
  test.setTimeout(60_000);
  await withApp(async (app) => {
    const { admin } = await buildWorld(app, "other");
    const zip = (count: number) => makeZip({ "users.json": [{ id: "U1", name: "ada" }], "channels.json": [{ id: "C1", name: "busy" }], "busy/2020-01-01.json": Array.from({ length: count }, (_, n) => slackMessage(n, `note ${n}`)) });
    await signInThroughUi(page, app, admin.email, admin.password);
    await page.goto(app.url("/admin/workspace"));
    const other = await context.newPage();
    await other.goto(app.url("/admin/workspace"));
    const button = (p: Page, name: string) => section(p).getByRole("button", { name, exact: true });
    for (const p of [page, other]) { await choose(p, zip(3000)); await expect(button(p, "Import")).toBeVisible(); }
    await Promise.all([button(page, "Import").click(), button(other, "Import").click()]);
    for (const p of [page, other]) await expect(section(p).getByTestId("slack-import")).toContainText("3,000 messages", { timeout: 30_000 });
    expect(ok(await admin.client.get(BASE)).json<any>().imports.map((i: any) => i.channels[0].messages)).toEqual([3000]);
  }, { env: NO_RATE_LIMITS });
});
