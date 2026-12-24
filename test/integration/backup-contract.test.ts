import { createHash } from "node:crypto";
import http from "node:http";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

import type { CustomEmojiResponse } from "../../src/shared/api";
import { R2_DELETE_GRACE_SECONDS } from "../../src/worker/config";
import {
  createChannel,
  deleteMessage,
  minimalPngBytes,
  pollUntil,
  sendMessage,
  startApp,
  uploadPendingAttachment,
  type HttpClient,
  type RunningApp,
} from "../harness";
import { uploadAvatar } from "../harness/avatars";
import { setupAdmin, withApp } from "./attachment-helpers";
import { findDataDirBytes, waitForDataDirBytesGone } from "./data-dir";
import { workspaceSqlitePath } from "./workspace-db";

/** The bucket name in `wrangler.jsonc`. */
const BUCKET = "confab-attachments";

interface Reference {
  object_key: string;
  kind: string;
  required: number;
}

/** What a reader outside the Worker sees in the database file, while workerd runs. */
async function readContract(dataDir: string) {
  const db = new DatabaseSync(await workspaceSqlitePath(dataDir), { readOnly: true });
  try {
    return {
      contract: db.prepare("SELECT version, r2_delete_grace_seconds FROM backup_contract").get() as {
        version: number;
        r2_delete_grace_seconds: number;
      },
      references: db
        .prepare("SELECT object_key, kind, required FROM r2_object_references ORDER BY object_key")
        .all() as unknown as Reference[],
      queued: [
        ...(db.prepare("SELECT object_key FROM attachment_cleanup").all() as Array<{ object_key: string }>),
        ...(db.prepare("SELECT object_key FROM avatar_cleanup").all() as Array<{ object_key: string }>),
      ].map((row) => row.object_key),
    };
  } finally {
    db.close();
  }
}

/**
 * Lists the local R2 bucket from disk, as the app's object keys. Each object is
 * one JSON file that records `<bucket>/<key>`, named by the MD5 of that string.
 */
async function listBucket(dataDir: string): Promise<Map<string, string>> {
  const objectsDir = path.join(dataDir, "r2", "objects");
  const listing = new Map<string, string>();
  for (const name of await readdir(objectsDir).catch(() => [])) {
    const record = JSON.parse(await readFile(path.join(objectsDir, name), "utf8")) as { key: string };
    expect(record.key.startsWith(`${BUCKET}/`), `${name} records the key ${record.key}`).toBe(true);
    expect(name, `object file ${name} is not named by the MD5 of its key`).toBe(
      createHash("md5").update(record.key).digest("hex"),
    );
    listing.set(record.key.slice(BUCKET.length + 1), name);
  }
  return listing;
}

/** Starts an Avatar upload and leaves its body open, so the Worker holds a `pending_avatars` reservation and has written no object. */
function startUnfinishedAvatarUpload(app: RunningApp, cookie: string): http.ClientRequest {
  const url = new URL("/api/auth/me/avatar", app.baseUrl);
  const request = http.request({
    hostname: url.hostname,
    port: Number(url.port),
    path: url.pathname,
    method: "PUT",
    headers: {
      origin: new URL(app.baseUrl).origin,
      cookie,
      "content-type": "image/png",
      "transfer-encoding": "chunked",
    },
  });
  request.on("error", () => undefined);
  request.write(minimalPngBytes().slice(0, 16));
  return request;
}

async function addCustomEmoji(client: HttpClient, name: string): Promise<string> {
  const answer = await client.post(`/api/custom-emoji?name=${name}`, {
    body: minimalPngBytes(),
    headers: { "content-type": "image/png" },
  });
  expect(answer.status).toBe(201);
  return answer.json<CustomEmojiResponse>().customEmoji.id;
}

describe("the backup contract against the bucket", () => {
  it("names every object the bucket holds, for every kind of object the app stores", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "confab-contract-"));
    try {
      await withApp(
        async (app) => {
          const admin = await setupAdmin(app);
          const room = (await createChannel(admin.client, { slug: "contract-room", visibility: "public" })).channel.id;

          // An attached Attachment, a pending one, and one whose Message was deleted (its object waits out the grace).
          const attached = await uploadPendingAttachment(admin.client, { filename: "attached.bin", bytes: new Uint8Array([1, 2, 3]) });
          await sendMessage(admin.client, room, { body: "with a file", attachmentIds: [attached.attachment.id] });
          await uploadPendingAttachment(admin.client, { filename: "pending.bin", bytes: new Uint8Array([4, 5, 6]) });
          const doomed = await uploadPendingAttachment(admin.client, { filename: "doomed.bin", bytes: new Uint8Array([7, 8, 9]) });
          const doomedMessage = await sendMessage(admin.client, room, { body: "to delete", attachmentIds: [doomed.attachment.id] });
          await deleteMessage(admin.client, doomedMessage.message.id);

          // A photo with its preview, and one that was deleted with it.
          for (const doomedPhoto of [false, true]) {
            const { attachment } = await uploadPendingAttachment(admin.client, { filename: "photo.png", contentType: "image/png", bytes: minimalPngBytes() });
            const added = await admin.client.put(`/api/attachments/${attachment.id}/preview`, { body: minimalPngBytes() });
            expect(added.status).toBe(201);
            const { message } = await sendMessage(admin.client, room, { body: "a photo", attachmentIds: [attachment.id] });
            if (doomedPhoto) {
              await deleteMessage(admin.client, message.id);
            }
          }

          // An Avatar, replaced once (the first object waits out the grace), and an Avatar upload that is still in flight.
          await uploadAvatar(admin.client, { bytes: minimalPngBytes(), contentType: "image/png" });
          await uploadAvatar(admin.client, { bytes: minimalPngBytes(), contentType: "image/png" });
          // A Custom emoji, and one that was removed (its object waits out the grace).
          const keptEmoji = await addCustomEmoji(admin.client, "kept");
          const removedEmoji = await addCustomEmoji(admin.client, "removed");
          expect((await admin.client.delete(`/api/custom-emoji/${removedEmoji}`)).status).toBe(200);
          expect(keptEmoji).not.toBe(removedEmoji);
          const inFlight = startUnfinishedAvatarUpload(app, `confab_session=${admin.client.jar.get("confab_session") ?? ""}`);
          try {
            const state = await pollUntil(
              async () => {
                const read = await readContract(dataDir);
                return read.references.some((reference) => reference.kind === "pending_avatar") ? read : undefined;
              },
              { timeoutMs: 10_000, intervalMs: 50, description: "the in-flight Avatar reservation in the database" },
            );

            expect(state.contract).toEqual({ version: 4, r2_delete_grace_seconds: R2_DELETE_GRACE_SECONDS });
            // A pending Attachment whose upload answered 201 is stored, so its object is required too.
            expect(state.references.map(({ kind, required }) => `${kind}:${required}`).sort()).toEqual([
              "attachment:1",
              "attachment:1",
              "attachment:1",
              "attachment_preview:1",
              "avatar:1",
              "custom_emoji:1",
              "pending_avatar:0",
            ]);
            expect(state.queued).toHaveLength(5);

            const bucket = await listBucket(dataDir);
            const referenced = new Set(state.references.map((reference) => reference.object_key));
            const queued = new Set(state.queued);
            // Every object a snapshot must hold exists, as the file the reader computes from the key.
            for (const reference of state.references.filter((row) => row.required === 1)) {
              expect(bucket.has(reference.object_key), `${reference.kind} ${reference.object_key} is not in the bucket`).toBe(true);
            }
            // The pending Attachment's object is written; the in-flight Avatar's is not, and the view marks it optional.
            expect(state.references.filter((row) => !bucket.has(row.object_key)).map((row) => row.kind)).toEqual(["pending_avatar"]);
            // The bucket holds nothing the database neither references nor has queued for deletion.
            for (const key of bucket.keys()) {
              expect(referenced.has(key) || queued.has(key), `${key} is in the bucket but is neither referenced nor queued`).toBe(true);
            }
            // Deleted and replaced objects are still on disk: they wait out the grace.
            for (const key of queued) {
              expect(bucket.has(key), `queued ${key} was deleted inside the grace`).toBe(true);
            }
            expect(bucket.size).toBe(11);
          } finally {
            inFlight.destroy();
          }
        },
        { dataDir },
      );
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("the R2 delete grace in a running app", () => {
  const GRACE_SECONDS = 8;
  const ENV = { ATTACHMENT_R2_DELETE_GRACE_SECONDS: String(GRACE_SECONDS), ATTACHMENT_CLEANUP_SWEEP_SECONDS: "1" };
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it("keeps a deleted Attachment's bytes on disk through the grace, sweeps included, and deletes them after it", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "confab-grace-"));
    const canary = "GRACE_CANARY_DELETED_ATTACHMENT_01";
    try {
      await withApp(
        async (app) => {
          const admin = await setupAdmin(app);
          const room = (await createChannel(admin.client, { slug: "grace-room", visibility: "public" })).channel.id;
          const upload = await uploadPendingAttachment(admin.client, { filename: "grace.txt", bytes: new TextEncoder().encode(canary) });
          const sent = await sendMessage(admin.client, room, { body: "to delete", attachmentIds: [upload.attachment.id] });

          const deleteStartedAt = Date.now();
          await deleteMessage(admin.client, sent.message.id);
          expect((await admin.client.get(`/api/attachments/${upload.attachment.id}`)).status).toBe(404);

          // Several sweeps run at the one-second cadence inside the grace; none may delete the object.
          await sleep((GRACE_SECONDS / 2) * 1000);
          expect(findDataDirBytes(dataDir, canary)).toBe(true);

          await waitForDataDirBytesGone(dataDir, [canary]);
          expect(Date.now() - deleteStartedAt).toBeGreaterThanOrEqual(GRACE_SECONDS * 1000);
        },
        { dataDir, env: ENV },
      );
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 40_000);

  it("keeps a queued deletion across a restart and carries it out once the grace has passed", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "confab-grace-restart-"));
    const canary = "GRACE_CANARY_ACROSS_RESTART_02";
    try {
      const first = await startApp({ dataDir, env: ENV });
      const queuedAt = Date.now();
      try {
        const admin = await setupAdmin(first);
        const room = (await createChannel(admin.client, { slug: "restart-room", visibility: "public" })).channel.id;
        const upload = await uploadPendingAttachment(admin.client, { filename: "restart.txt", bytes: new TextEncoder().encode(canary) });
        const sent = await sendMessage(admin.client, room, { body: "to delete", attachmentIds: [upload.attachment.id] });
        await deleteMessage(admin.client, sent.message.id);
      } finally {
        await first.stop();
      }
      expect(findDataDirBytes(dataDir, canary)).toBe(true);
      await sleep(Math.max(0, queuedAt + (GRACE_SECONDS + 1) * 1000 - Date.now()));

      // Nothing runs while workerd is stopped; the restarted Worker finds the queue row and its alarm.
      const second = await startApp({ dataDir, env: ENV });
      try {
        await waitForDataDirBytesGone(dataDir, [canary]);
      } finally {
        await second.stop();
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 60_000);

  it("keeps an object that a row references again by the end of its grace, and drops its queue row", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "confab-grace-reref-"));
    const canary = "GRACE_CANARY_REREFERENCED_03";
    try {
      let adminId = "";
      const first = await startApp({ dataDir, env: ENV });
      try {
        const admin = await setupAdmin(first);
        adminId = admin.session.user.id;
        const room = (await createChannel(admin.client, { slug: "reref-room", visibility: "public" })).channel.id;
        const upload = await uploadPendingAttachment(admin.client, { filename: "reref.txt", bytes: new TextEncoder().encode(canary) });
        const sent = await sendMessage(admin.client, room, { body: "to delete", attachmentIds: [upload.attachment.id] });
        await deleteMessage(admin.client, sent.message.id);
      } finally {
        await first.stop();
      }

      // Reference the queued object again, as a database restored from before the deletion would.
      const db = new DatabaseSync(await workspaceSqlitePath(dataDir));
      let key: string;
      try {
        key = (db.prepare("SELECT object_key FROM attachment_cleanup").get() as { object_key: string }).object_key;
        const now = new Date().toISOString();
        db.prepare(
          `INSERT INTO attachments (id, uploader_id, object_key, filename, content_type, byte_size, status, created_at, expires_at)
           VALUES ('att_again', ?, ?, 'reref.txt', 'text/plain', 29, 'pending', ?, ?)`,
        ).run(adminId, key, now, new Date(Date.now() + 3_600_000).toISOString());
      } finally {
        db.close();
      }

      const second = await startApp({ dataDir, env: { ...ENV, ATTACHMENT_R2_DELETE_GRACE_SECONDS: "1" } });
      try {
        await pollUntil(
          async () => {
            const check = new DatabaseSync(await workspaceSqlitePath(dataDir), { readOnly: true });
            try {
              return (check.prepare("SELECT count(*) AS n FROM attachment_cleanup").get() as { n: number }).n === 0 || undefined;
            } finally {
              check.close();
            }
          },
          { timeoutMs: 15_000, intervalMs: 100, description: "the queue row of the re-referenced object to be dropped" },
        );
        expect(findDataDirBytes(dataDir, canary)).toBe(true);
        expect((await listBucket(dataDir)).has(key)).toBe(true);
      } finally {
        await second.stop();
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 60_000);

  it("clears a queued key whose object is already gone, so a missing key is not a failure", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "confab-grace-missing-"));
    try {
      const first = await startApp({ dataDir, env: ENV });
      try {
        await setupAdmin(first);
      } finally {
        await first.stop();
      }
      const db = new DatabaseSync(await workspaceSqlitePath(dataDir));
      try {
        db.prepare(
          "INSERT INTO attachment_cleanup (object_key, attachment_id, reason, queued_at) VALUES ('obj_never_stored', 'att_never', 'expired', ?)",
        ).run(new Date(Date.now() - 7 * 3_600_000).toISOString());
      } finally {
        db.close();
      }
      const second = await startApp({ dataDir, env: ENV });
      try {
        await pollUntil(
          async () => {
            const check = new DatabaseSync(await workspaceSqlitePath(dataDir), { readOnly: true });
            try {
              const row = check.prepare("SELECT failures FROM attachment_cleanup WHERE object_key = 'obj_never_stored'").get() as
                | { failures: number }
                | undefined;
              expect(row?.failures ?? 0, "a missing key must not count as a failed delete").toBe(0);
              return row === undefined || undefined;
            } finally {
              check.close();
            }
          },
          { timeoutMs: 15_000, intervalMs: 100, description: "the queue row of the missing object to be cleared" },
        );
      } finally {
        await second.stop();
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 60_000);
});
