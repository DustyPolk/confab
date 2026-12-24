/**
 * Kills the server with SIGKILL while eight people write, several times over the same data. What the server
 * confirmed must be there afterwards, and what it did not confirm must be safe to send again.
 * It shows what a crash of the process does. A power cut, which also loses unsynced disk writes, it does not.
 */
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { expect, test } from "@playwright/test";

import type { AuthSessionResponse } from "../../src/shared/api";
import { attachmentBytes, completeFirstRunSetup, startApp, uploadPendingAttachment, type HttpClient } from "../harness";
import { allMessages, checkDatabase, evidence, messageId, NO_RATE_LIMITS, ok, sha256 } from "./lib";

const ROUNDS = 6;
const WRITERS = 8;
// Uploads that were cut off count as pending for a day.
const ENV = { ...NO_RATE_LIMITS, ATTACHMENT_PENDING_MAX_COUNT: "1000" };

interface Sent {
  body: string;
  clientMessageId: string;
  attachmentIds?: string[];
  /** Set when the server confirmed it. */
  id?: string;
}

test("loses nothing that it confirmed, and stores nothing twice", async () => {
  test.setTimeout(300_000);
  const dataDir = await mkdtemp(path.join(tmpdir(), "crash-"));
  await mkdir(dataDir, { recursive: true });
  const sent: Sent[] = [];
  const files = new Map<string, string>();
  const rounds: unknown[] = [];
  let jar: HttpClient["jar"] | undefined;
  let general = "";

  for (let round = 1; round <= ROUNDS; round += 1) {
    const app = await startApp({ dataDir, env: ENV });
    if (jar === undefined) {
      const setup = await completeFirstRunSetup(app);
      jar = setup.client.jar;
      general = setup.response.json<AuthSessionResponse>().generalChannel.id;
    }
    // The cookie is still good after a crash.
    const client = app.client({ jar });
    const confirmedBefore = sent.filter(({ id }) => id !== undefined).length;
    let running = true;
    let posting = 0;
    const write = async (writer: number): Promise<void> => {
      for (let n = 0; running; n += 1) {
        const message: Sent = { body: `round ${round} writer ${writer} number ${n}`, clientMessageId: messageId() };
        try {
          if (n % 5 === 0) {
            const bytes = attachmentBytes(200_000 + n, round * 31 + writer);
            const { attachment } = await uploadPendingAttachment(client, { filename: `${messageId()}.bin`, bytes });
            files.set(attachment.id, sha256(bytes));
            message.attachmentIds = [attachment.id];
          }
          sent.push(message);
          posting += 1;
          const response = await client
            .post(`/api/conversations/${general}/messages`, { json: message })
            .finally(() => (posting -= 1));
          if (running || response.status === 201) message.id = ok(response, 201).json<any>().message.id;
        } catch (error) {
          if (running) throw error;
          return;
        }
      }
    };
    const writing = Promise.all(Array.from({ length: WRITERS }, (_, writer) => write(writer)));
    await Promise.race([writing, new Promise((resolve) => setTimeout(resolve, 200 + round * 137))]);
    // A busy machine can have every writer uploading at this moment.
    while (posting === 0) await new Promise((resolve) => setImmediate(resolve));
    running = false;
    app.process.kill("SIGKILL");
    await app.exited;
    await writing;
    await app.stop();
    rounds.push({ round, confirmed: sent.filter(({ id }) => id !== undefined).length - confirmedBefore });
  }

  const unconfirmed = sent.filter(({ id }) => id === undefined);
  expect(unconfirmed.length, "requests that were cut off; with none, the kill came at an idle moment").toBeGreaterThan(0);

  const app = await startApp({ dataDir, env: ENV });
  const client = app.client({ jar });
  const byId = new Map((await allMessages(client, general)).map((message) => [message.id, message]));
  const lost = sent.filter(({ id, body }) => id !== undefined && byId.get(id)?.body !== body);
  expect(lost, "confirmed and lost").toEqual([]);

  // What the web app does after a lost connection.
  let alreadyStored = 0;
  for (const message of unconfirmed) {
    const response = await client.post(`/api/conversations/${general}/messages`, { json: message });
    expect([200, 201], response.bodyText).toContain(response.status);
    if (byId.has(response.json<any>().message.id)) alreadyStored += 1;
  }
  const after = await allMessages(client, general);
  const bodies = after.map(({ body }) => body).sort();
  expect(bodies).toEqual(sent.map(({ body }) => body).sort());
  expect(after.map(({ sequence }) => sequence), "sequence numbers without a hole").toEqual(after.map((_, index) => index + 1));

  let checkedFiles = 0;
  for (const { id } of after.flatMap(({ attachments }) => attachments)) {
    expect(sha256(ok(await client.get(`/api/attachments/${id}`)).body), `file ${id}`).toBe(files.get(id));
    checkedFiles += 1;
  }
  expect(checkedFiles).toBeGreaterThan(0);
  await app.stop();
  expect((await checkDatabase(dataDir)).problems).toEqual([]);
  const summary = { rounds, messages: after.length, cutOff: unconfirmed.length, cutOffButStored: alreadyStored, filesCompared: checkedFiles };
  evidence("crash/summary.json", summary);
  console.log(JSON.stringify(summary));
});
