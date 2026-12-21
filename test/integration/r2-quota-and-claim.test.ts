import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

import type { ApiErrorBody } from "../../src/shared/api";
import {
  createChannel,
  deleteMessage,
  pollUntil,
  postMessage,
  sendMessage,
  uploadAttachment,
  type RunningApp,
} from "../harness";
import { setupAdmin, withApp } from "./attachment-helpers";
import { workspaceSqlitePath } from "./workspace-db";

/** Reads the Workspace database from outside the Worker while workerd runs. */
async function readDb<T>(dataDir: string, read: (db: DatabaseSync) => T): Promise<T> {
  const db = new DatabaseSync(await workspaceSqlitePath(dataDir), { readOnly: true });
  try {
    return read(db);
  } finally {
    db.close();
  }
}

describe("the Workspace storage quota counts files waiting out the delete grace", () => {
  const GRACE_SECONDS = 4;
  const FILE_BYTES = 2_000;

  it("refuses an upload once stored plus queued bytes reach the quota, and accepts it again after the queue drains", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "confab-quota-grace-"));
    try {
      await withApp(
        async (app) => {
          const admin = await setupAdmin(app);
          const room = (await createChannel(admin.client, { slug: "quota-room", visibility: "public" })).channel.id;
          const file = (round: number) => ({ filename: `f${round}.bin`, bytes: new Uint8Array(FILE_BYTES).fill(round + 1) });

          // Two rounds of upload, send, delete leave 4,000 bytes on disk waiting out the grace.
          for (const round of [0, 1]) {
            const upload = await uploadAttachment(admin.client, file(round));
            expect(upload.status, upload.bodyText).toBe(201);
            const id = upload.json<{ attachment: { id: string } }>().attachment.id;
            const sent = await sendMessage(admin.client, room, { body: `round ${round}`, attachmentIds: [id] });
            await deleteMessage(admin.client, sent.message.id);
          }
          expect(await readDb(dataDir, (db) => db.prepare("SELECT count(*) AS n FROM attachments").get())).toEqual({ n: 0 });

          // 4,000 queued + 2,000 new is past the 5,000-byte quota.
          const refused = await uploadAttachment(admin.client, file(2));
          expect(refused.status, refused.bodyText).toBe(507);
          const body = refused.json<ApiErrorBody>();
          expect(body.error.code).toBe("attachment_quota_exceeded");
          expect(body.error.message).toMatch(/deleted/i);
          // The log tells an Admin what holds the quota and when space comes back.
          const logged = await app.logs.stdout.waitFor(/upload refused: workspace storage quota reached/);
          expect(JSON.parse(logged)).toMatchObject({
            level: "warn",
            upload: "attachment",
            referencedBytes: 0,
            waitingToBeDeletedBytes: 4_000,
            quotaBytes: 5_000,
            nextDeleteAt: expect.any(String),
          });

          // Once the grace has passed and the sweep deleted the queued files, the same upload fits.
          await pollUntil(
            async () =>
              (await readDb(dataDir, (db) => db.prepare("SELECT count(*) AS n FROM attachment_cleanup").get() as { n: number })).n === 0 ||
              undefined,
            { timeoutMs: 20_000, intervalMs: 100, description: "the cleanup queue to drain after the grace" },
          );
          const accepted = await uploadAttachment(admin.client, file(2));
          expect(accepted.status, accepted.bodyText).toBe(201);
        },
        {
          dataDir,
          env: {
            ATTACHMENT_WORKSPACE_MAX_BYTES: "5000",
            ATTACHMENT_R2_DELETE_GRACE_SECONDS: String(GRACE_SECONDS),
            ATTACHMENT_CLEANUP_SWEEP_SECONDS: "1",
          },
        },
      );
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 60_000);
});

/**
 * Starts an Attachment upload that declares `declared` bytes and sends only
 * the first few, so the Worker holds a pending row whose object is not
 * written. Resolves the response status once the request ends.
 */
function startUnfinishedUpload(app: RunningApp, cookie: string, declared: number) {
  const url = new URL("/api/attachments", app.baseUrl);
  let settle: (status: number) => void = () => undefined;
  const status = new Promise<number>((resolve) => {
    settle = resolve;
  });
  const request = http.request(
    {
      hostname: url.hostname,
      port: Number(url.port),
      path: url.pathname,
      method: "POST",
      headers: {
        origin: new URL(app.baseUrl).origin,
        cookie,
        "content-type": "application/octet-stream",
        "content-length": String(declared),
        "x-confab-filename": "early.bin",
      },
    },
    (response) => {
      response.resume();
      response.on("end", () => settle(response.statusCode ?? -1));
    },
  );
  request.on("error", () => settle(-1));
  request.write(new Uint8Array(10).fill(9));
  return { request, status, rest: new Uint8Array(declared - 10).fill(9) };
}

async function pendingAttachmentId(dataDir: string): Promise<string> {
  return pollUntil(
    () =>
      readDb(dataDir, (db) => (db.prepare("SELECT id FROM attachments WHERE status = 'pending'").get() as { id: string } | undefined)?.id),
    { timeoutMs: 10_000, intervalMs: 50, description: "the pending Attachment row of the unfinished upload" },
  );
}

describe("a Message cannot claim an Attachment whose bytes have not landed", () => {
  it("refuses the claim while the upload streams, sends once it answered 201, and queues an aborted upload's object", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "confab-claim-stored-"));
    try {
      await withApp(
        async (app) => {
          const admin = await setupAdmin(app);
          const cookie = `confab_session=${admin.client.jar.get("confab_session") ?? ""}`;
          const room = (await createChannel(admin.client, { slug: "claim-room", visibility: "public" })).channel.id;

          // An upload that finishes after the refused claim.
          const finishing = startUnfinishedUpload(app, cookie, 1_000);
          const finishingId = await pendingAttachmentId(dataDir);
          const early = await postMessage(admin.client, room, { body: "too early", attachmentIds: [finishingId] });
          expect(early.status, early.bodyText).toBe(422);
          expect(early.json<ApiErrorBody>().error.fields?.attachmentIds).toMatch(/finished uploading/i);
          expect(await readDb(dataDir, (db) => db.prepare("SELECT required FROM r2_object_references").all())).toEqual([{ required: 0 }]);
          finishing.request.end(finishing.rest);
          expect(await finishing.status).toBe(201);
          expect(await readDb(dataDir, (db) => db.prepare("SELECT required FROM r2_object_references").all())).toEqual([{ required: 1 }]);
          await sendMessage(admin.client, room, { body: "after the upload", attachmentIds: [finishingId] });
          expect((await admin.client.get(`/api/attachments/${finishingId}`)).status).toBe(200);

          // An upload that is aborted after the refused claim.
          const aborted = startUnfinishedUpload(app, cookie, 1_000);
          const abortedId = await pendingAttachmentId(dataDir);
          const refused = await postMessage(admin.client, room, { body: "too early", attachmentIds: [abortedId] });
          expect(refused.status, refused.bodyText).toBe(422);
          const objectKey = await readDb(
            dataDir,
            (db) => (db.prepare("SELECT object_key FROM attachments WHERE id = ?").get(abortedId) as { object_key: string }).object_key,
          );
          aborted.request.destroy();
          await pollUntil(
            () =>
              readDb(dataDir, (db) => {
                const row = db.prepare("SELECT 1 AS present FROM attachments WHERE id = ?").get(abortedId);
                const queued = db.prepare("SELECT 1 AS present FROM attachment_cleanup WHERE object_key = ?").get(objectKey);
                return (row === undefined && queued !== undefined) || undefined;
              }),
            { timeoutMs: 10_000, intervalMs: 50, description: "the aborted upload's row to go and its object key to be queued" },
          );
          expect(
            await readDb(dataDir, (db) => db.prepare("SELECT count(*) AS n FROM attachments WHERE status = 'attached'").get()),
          ).toEqual({ n: 1 });
        },
        { dataDir },
      );
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("the R2 delete grace setting", () => {
  it("falls back to the default for a value past 7 days, says so in the log, and reports the default to backups", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "confab-grace-invalid-"));
    try {
      await withApp(
        async (app) => {
          const warning = await app.logs.stdout.waitFor(/ATTACHMENT_R2_DELETE_GRACE_SECONDS is not a whole number/);
          expect(JSON.parse(warning)).toMatchObject({ level: "warn", event: "config", graceSeconds: 21_600 });
          await setupAdmin(app);
          expect(
            await readDb(dataDir, (db) => db.prepare("SELECT r2_delete_grace_seconds AS s FROM backup_contract").get()),
          ).toEqual({ s: 21_600 });
        },
        { dataDir, env: { ATTACHMENT_R2_DELETE_GRACE_SECONDS: "10000000000000" } },
      );
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 60_000);
});
