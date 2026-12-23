/**
 * Uses every kind of secret once, on paths that work and paths that fail, then looks for them in all that
 * the server printed and stored. Rules S6 and S12 of docs/security-model.md.
 */
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

import { expect, test } from "@playwright/test";

import { createInvite, createPasswordReset, sendMessage, startApp, uploadPendingAttachment, waitForSetupInfo } from "../harness";
import { buildWorld, evidence, join, NO_RATE_LIMITS, ok } from "./lib";

test("passwords, tokens, keys, and Message text stay out of the log, and secrets out of the data", async () => {
  const app = await startApp({ env: NO_RATE_LIMITS, keepDataDir: true });
  const { setupToken } = await waitForSetupInfo(app);
  const { admin, alice, mallory, secret, generalId } = await buildWorld(app, "world");

  const invite = await createInvite(admin.client, "invited@verify.test");
  const joined = await join(app, admin, "newcomer");
  const reset = await createPasswordReset(admin.client, mallory.id);
  const bot = ok(await alice.client.post("/api/bots", { json: { displayName: "Bot", handle: "canary-bot", password: alice.password } }), 201).json<any>();
  const hook = ok(await alice.client.post(`/api/channels/${secret.channelId}/webhooks`, { json: { name: "Hook" } }), 201).json<any>();
  const hookSecret = new URL(hook.address).pathname.split("/").at(-1)!;
  const wrongPassword = "canary-wrong-password";
  const failed = { text: "canary-failed-text", query: "canaryquery" };
  const text = { message: "canary-message-text", file: "canary-file-name", content: "canary-file-content" };

  const file = await uploadPendingAttachment(alice.client, { filename: `${text.file}.txt`, contentType: "text/plain", bytes: new TextEncoder().encode(text.content) });
  await sendMessage(alice.client, generalId, { body: text.message, attachmentIds: [file.attachment.id] });
  ok(await app.client().post(hook.address, { json: { text: "canary-hook-text" }, origin: null }));
  await app.client().get("/api/bot/channels", { headers: { authorization: `Bearer ${bot.key}` } });
  ok(await alice.client.get(`/api/search?q=${failed.query}`));
  expect((await app.client().post("/api/auth/login", { json: { email: alice.email, password: wrongPassword } })).status).toBe(401);
  // Paths that fail are where secrets slip into a log.
  await alice.client.post(`/api/conversations/${generalId}/messages`, { body: `{"body":"${failed.text}"`, headers: { "content-type": "application/json" } });
  await alice.client.post(`/api/conversations/unknown/messages`, { json: { body: failed.text, clientMessageId: "x" } });
  await app.client().post("/api/invites/accept", { json: { token: invite.token, password: wrongPassword } });
  await app.client().post(`/api/hooks/${hookSecret}`, { body: failed.text, origin: null });
  await app.client().get(`/api/hooks/${hookSecret}`);
  await app.client().get(`/api/auth/me?token=${reset.token}`);

  const secrets: Record<string, string> = {
    "setup token": setupToken,
    "Admin's password": admin.password,
    "Member's password": alice.password,
    "new Member's password": joined.password,
    "wrong password": wrongPassword,
    "Admin's session": admin.client.jar.entries()[0]![1],
    "Member's session": alice.client.jar.entries()[0]![1],
    "invite token": invite.token,
    "reset token": reset.token,
    "bot's key": bot.key,
    "webhook's secret": hookSecret,
  };
  const log = app.logs.combined.text;
  await app.stop();
  evidence("secrets/server.log.txt", log.replaceAll(setupToken, "<setup token>"));

  // First that the search can find something at all.
  expect(log).toContain('"event":"request"');
  const data = await readAll(app.dataDir);
  expect(data.includes(Buffer.from(text.message)), "the Message is in the data").toBe(true);
  expect(data.includes(Buffer.from(text.content)), "the file is in the data").toBe(true);

  // The log shows the setup token once, on purpose, while setup is open.
  const inLog = Object.entries({ ...secrets, ...text, ...failed, hookText: "canary-hook-text" }).filter(([name, value]) => name !== "setup token" && log.includes(value));
  expect(inLog.map(([name]) => name), "found in the log").toEqual([]);
  expect(log.split(setupToken).length - 1, "times that the log shows the setup token").toBeLessThanOrEqual(2);
  const inData = Object.entries(secrets).filter(([, value]) => data.includes(Buffer.from(value)));
  expect(inData.map(([name]) => name), "found in the data directory").toEqual([]);
  console.log(`${Object.keys(secrets).length} secrets looked for in ${log.length} characters of log and ${data.length} bytes of data`);
});

async function readAll(directory: string): Promise<Buffer> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  return Buffer.concat(await Promise.all(entries.filter((entry) => entry.isFile()).map((entry) => readFile(path.join(entry.parentPath, entry.name)))));
}
