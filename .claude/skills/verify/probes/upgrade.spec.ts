/**
 * Runs the newest release, fills it, and starts this source on the same data, as an operator's upgrade does.
 * Everything that people had must read the same, and going back must be refused and not do damage.
 */
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { expect, test } from "@playwright/test";

import { startApp, type HttpClient } from "../harness";
import { allMessages, buildWorld, checkDatabase, evidence, join, NO_RATE_LIMITS, ok, routes, sha256, type World } from "./lib";

test("an upgrade keeps everything, and a downgrade is refused", async () => {
  const release = (await import(path.join(process.env.VERIFY_BASE!, "test/harness/index.ts"))) as { startApp: typeof startApp; PROJECT_ROOT: string };
  expect(release.PROJECT_ROOT, "the release runs its own build").toContain(process.env.VERIFY_BASE!);
  const dataDir = await mkdtemp(path.join(tmpdir(), "upgrade-"));
  await mkdir(dataDir, { recursive: true });

  const old = await release.startApp({ dataDir, env: NO_RATE_LIMITS });
  const world = await buildWorld(old, "upgrade");
  for (let n = 0; n < 150; n += 1) {
    ok(await world.alice.client.post(`/api/conversations/${world.generalId}/messages`, { json: { body: `history ${n}`, clientMessageId: `upgrade-${n}` } }), 201);
  }
  const before = await everything(world.alice.client, world);
  await old.stop();
  const from = await checkDatabase(dataDir);

  const app = await startApp({ dataDir, env: NO_RATE_LIMITS });
  // The same cookie, so this also shows that nobody is signed out.
  const alice = app.client({ jar: world.alice.client.jar });
  const after = await everything(alice, world);
  const changes = missing(before, after);
  evidence("upgrade/before.json", before);
  evidence("upgrade/after.json", after);
  expect(changes, "in the release's answers and not in this source's").toEqual([]);
  ok(await app.client().post("/api/auth/login", { json: { email: world.alice.email, password: world.alice.password } }));
  await join(app, { ...world.admin, client: app.client({ jar: world.admin.client.jar }) }, "after-upgrade");
  ok(await alice.post(`/api/conversations/${world.generalId}/messages`, { json: { body: "after the upgrade", clientMessageId: "upgrade-after" } }), 201);
  const used = await everything(alice, world);
  expect(app.logs.combined.lines.filter((line) => /"level":"error"/.test(line))).toEqual([]);
  await app.stop();
  const to = await checkDatabase(dataDir);
  expect(to.problems).toEqual([]);

  let back = "same schema, so going back works";
  if (to.schemaVersion > from.schemaVersion) {
    // The answer itself is the release's; what matters is that it does not serve, and does not write.
    const refused = await release.startApp({ dataDir, startupTimeoutMs: 4_000 }).then(async (running) => (await running.stop(), false), () => true);
    expect(refused, "the release started on newer data").toBe(true);
    const again = await startApp({ dataDir, env: NO_RATE_LIMITS });
    expect(missing(used, await everything(again.client({ jar: world.alice.client.jar }), world))).toEqual([]);
    await again.stop();
    back = "refused, and this source still reads everything";
  }
  const summary = { fromSchema: from.schemaVersion, toSchema: to.schemaVersion, answersCompared: Object.keys(before).length, back };
  evidence("upgrade/summary.json", summary);
  console.log(JSON.stringify(summary));
});

/** Every answer that Alice can read, by its address. Only what the release has too is compared. */
async function everything(client: HttpClient, { generalId, secret }: World): Promise<Record<string, unknown>> {
  const found: Record<string, unknown> = {
    general: await allMessages(client, generalId),
    file: sha256(ok(await client.get(`/api/attachments/${secret.attachmentId}`)).body),
    search: ok(await client.get("/api/search?q=history")).json(),
  };
  for (const route of routes()) {
    if (route.auth !== "member" || route.method !== "GET" || /search|attachments|sessions/.test(route.path)) continue;
    const url = route.path.replace(/:(\w+)/g, (whole, name: string) => secret[name] ?? whole);
    if (url.includes(":")) continue;
    const response = await client.get(url);
    if (response.status === 200) found[route.path] = response.json();
  }
  return found;
}

/** Paths whose value in `before` is gone or different in `after`. New fields are fine. */
function missing(before: unknown, after: unknown, at = ""): string[] {
  if (typeof before === "object" && before !== null && typeof after === "object" && after !== null) {
    if (Array.isArray(before) && before.length !== (after as unknown[]).length) return [`${at}: ${before.length} entries became ${(after as unknown[]).length}`];
    return Object.entries(before).flatMap(([key, value]) => missing(value, (after as Record<string, unknown>)[key], `${at}/${key}`));
  }
  return Object.is(before, after) ? [] : [`${at}: ${JSON.stringify(before)} became ${JSON.stringify(after)}`];
}
