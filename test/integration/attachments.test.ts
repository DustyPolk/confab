import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  ATTACHMENT_MAX_BYTES,
  ATTACHMENT_SIZE_ERROR,
  MAX_ATTACHMENTS_PER_MESSAGE,
} from "../../src/shared/attachments";
import {
  attachmentBytes,
  attachmentPath,
  createChannel,
  downloadAttachment,
  pollUntil,
  postMessage,
  sendMessage,
  tinyPngBytes,
  retryEarlyClose,
  uploadAttachment,
  uploadPendingAttachment,
  videoBytes,
  type HttpClient,
  type RunningApp,
} from "../harness";
import {
  expectAttachmentFields,
  expectError,
  joinMember,
  listMessages,
  setupAdmin,
  testBytes,
  withApp,
  type AdminSession,
  type MemberSession,
} from "./attachment-helpers";
import type { ApiErrorBody, UploadAttachmentResponse } from "../../src/shared/api";
import { findDataDirBytes } from "./data-dir";

const ATTACHMENT_KEYS = ["byteSize", "contentType", "filename", "id"];
const UPLOAD_RESPONSE_KEYS = ["attachment", "expiresAt"];

async function createRoom(
  client: HttpClient,
  slug: string,
  visibility: "public" | "private" = "public",
): Promise<string> {
  const room = await createChannel(client, { slug, visibility });
  return room.channel.id;
}

function parseLogEvents(text: string): Array<Record<string, unknown>> {
  return text
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function waitForRequestLog(
  app: RunningApp,
  predicate: (event: Record<string, unknown>) => boolean,
  description: string,
): Promise<Record<string, unknown>> {
  return pollUntil(
    () => parseLogEvents(app.logs.stdout.text).find((event) => event.event === "request" && predicate(event)),
    { timeoutMs: 5_000, intervalMs: 25, description },
  );
}

describe("Attachment upload, pending ownership, and streaming download", () => {
  it("streams an upload into pending metadata, claims it atomically on send, and streams it back byte-for-byte", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await joinMember(app, admin, "alice-stream");
      const bob = await joinMember(app, admin, "bob-stream");
      const room = await createRoom(admin.client, "stream-room");
      expect((await alice.client.post(`/api/channels/${room}/join`)).status).toBe(200);
      expect((await bob.client.post(`/api/channels/${room}/join`)).status).toBe(200);

      const bytes = tinyPngBytes();
      const beforeUpload = Date.now();
      const uploaded = await uploadPendingAttachment(alice.client, {
        filename: "Photo (1).png",
        contentType: "image/png",
        bytes,
      });
      const afterUpload = Date.now();

      // Upload response carries only opaque metadata plus the pending expiry.
      const uploadBody = uploaded.response.json<UploadAttachmentResponse>();
      expect(Object.keys(uploadBody).sort()).toEqual(UPLOAD_RESPONSE_KEYS);
      expect(Object.keys(uploaded.attachment).sort()).toEqual(ATTACHMENT_KEYS);
      expect(uploaded.attachment).toEqual({
        id: uploaded.attachment.id,
        filename: "Photo (1).png",
        contentType: "image/png",
        byteSize: bytes.length,
      });
      expect(uploaded.attachment.id).toMatch(/^att_[A-Za-z0-9_-]+$/);
      expect(uploaded.attachment.id).not.toContain("Photo");
      expect(uploaded.response.headers.get("cache-control")).toBe("no-store");

      // Pending uploads default to a 24-hour expiry.
      const expiresMs = Date.parse(uploaded.expiresAt);
      expect(Number.isNaN(expiresMs)).toBe(false);
      expect(expiresMs).toBeGreaterThanOrEqual(beforeUpload + 24 * 60 * 60 * 1000 - 1_000);
      expect(expiresMs).toBeLessThanOrEqual(afterUpload + 24 * 60 * 60 * 1000 + 1_000);

      // A pending Attachment is invisible to everyone, including its uploader.
      const pendingDownload = await downloadAttachment(alice.client, uploaded.attachment.id);
      expectError(pendingDownload, 404, "attachment_not_found");
      const bobPending = await downloadAttachment(bob.client, uploaded.attachment.id);
      expectError(bobPending, 404, "attachment_not_found");
      expect(bobPending.bodyText).toBe(pendingDownload.bodyText);

      // Pending uploads do not appear in any Message until claimed.
      expect((await listMessages(bob.client, room)).body.messages).toEqual([]);

      // Claiming with the Message links the Attachment and returns canonical metadata.
      const sent = await sendMessage(alice.client, room, {
        body: "Here is the photo",
        attachmentIds: [uploaded.attachment.id],
      });
      expect(sent.message.attachments).toEqual([uploaded.attachment]);
      expect(sent.message.body).toBe("Here is the photo");

      // Any current Channel member can stream it back with the original bytes and headers.
      for (const viewer of [alice.client, bob.client, admin.client]) {
        const downloaded = await downloadAttachment(viewer, uploaded.attachment.id);
        expect(downloaded.status).toBe(200);
        expect(downloaded.body.length).toBe(bytes.length);
        expect(Array.from(downloaded.body)).toEqual(Array.from(bytes));
        expect(downloaded.headers.get("content-type")).toBe("image/png");
        expect(downloaded.headers.get("content-length")).toBe(String(bytes.length));
        expect(downloaded.headers.get("x-content-type-options")).toBe("nosniff");
        expect(downloaded.headers.get("cache-control")).toBe("private, no-store");
        expect(downloaded.headers.get("content-disposition")).toBe(
          `inline; filename="Photo (1).png"; filename*=UTF-8''Photo%20%281%29.png`,
        );
        expect(downloaded.headers.get("content-security-policy")).toBe(
          "default-src 'none'; sandbox",
        );
        expect(downloaded.headers.get("access-control-allow-origin")).toBeNull();
        expect(downloaded.headers.get("location")).toBeNull();
      }

      // The canonical Message read paths carry the same Attachment metadata.
      const timeline = await listMessages(bob.client, room);
      expect(timeline.body.messages).toHaveLength(1);
      expect(timeline.body.messages[0]?.attachments).toEqual([uploaded.attachment]);
    });
  });

  it("keeps pending Attachments uploader-owned and rejects foreign claims without revealing existence", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await joinMember(app, admin, "alice-owner");
      const bob = await joinMember(app, admin, "bob-owner");
      const room = await createRoom(admin.client, "owner-room");
      expect((await alice.client.post(`/api/channels/${room}/join`)).status).toBe(200);
      expect((await bob.client.post(`/api/channels/${room}/join`)).status).toBe(200);

      const aliceFile = await uploadPendingAttachment(alice.client, {
        filename: "alice-secret.txt",
        contentType: "text/plain",
        bytes: testBytes(64, 1),
      });
      const bobFile = await uploadPendingAttachment(bob.client, {
        filename: "bob-secret.txt",
        contentType: "text/plain",
        bytes: testBytes(48, 2),
      });

      // Bob cannot claim Alice's pending Attachment; the rejection is identical to
      // an unknown ID so existence never leaks.
      const foreignClaim = await postMessage(bob.client, room, {
        body: "Steal",
        attachmentIds: [aliceFile.attachment.id],
      });
      const unknownClaim = await postMessage(bob.client, room, {
        body: "Unknown",
        attachmentIds: ["att_unknown000000"],
      });
      expectAttachmentFields(foreignClaim, /unavailable/i);
      expect(foreignClaim.status).toBe(422);
      expect(unknownClaim.status).toBe(422);
      expect(foreignClaim.bodyText).toBe(unknownClaim.bodyText);
      expect(foreignClaim.json<ApiErrorBody>().error.fields?.attachmentIds).toMatch(
        /unavailable/i,
      );

      // Alice cannot claim Bob's pending Attachment either.
      const crossClaim = await postMessage(alice.client, room, {
        body: "Cross",
        attachmentIds: [bobFile.attachment.id],
      });
      expectAttachmentFields(crossClaim, /unavailable/i);

      // Failed claims created no Messages and left both Attachments pending.
      expect((await listMessages(admin.client, room)).body.messages).toEqual([]);

      // Pending download is denied identically to an unknown Attachment for both users.
      const bobDownloadsAlice = await downloadAttachment(bob.client, aliceFile.attachment.id);
      const bobDownloadsUnknown = await downloadAttachment(bob.client, "att_unknown000000");
      const aliceDownloadsPending = await downloadAttachment(alice.client, aliceFile.attachment.id);
      expectError(bobDownloadsAlice, 404, "attachment_not_found");
      expect(bobDownloadsUnknown.status).toBe(404);
      expect(bobDownloadsAlice.bodyText).toBe(bobDownloadsUnknown.bodyText);
      expect(aliceDownloadsPending.bodyText).toBe(bobDownloadsUnknown.bodyText);

      // Each uploader can still claim their own pending Attachment afterwards.
      const aliceSent = await sendMessage(alice.client, room, {
        body: "",
        attachmentIds: [aliceFile.attachment.id],
      });
      expect(aliceSent.message.attachments).toEqual([aliceFile.attachment]);
      const bobSent = await sendMessage(bob.client, room, {
        body: "Mine",
        attachmentIds: [bobFile.attachment.id],
      });
      expect(bobSent.message.attachments).toEqual([bobFile.attachment]);
    });
  });
});

describe("Attachment upload limits, malformed uploads, and protocol enforcement", () => {
  it("rejects unauthenticated, cross-origin, and wrong-method Attachment requests", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const room = await createRoom(admin.client, "auth-room");
      const uploaded = await uploadPendingAttachment(admin.client, {
        filename: "auth.txt",
        contentType: "text/plain",
        bytes: testBytes(20),
      });

      // Uploads are state-changing: Origin is checked before authentication.
      for (const origin of [null, "http://evil.example", "null", `${app.baseUrl}:1`]) {
        const host = await app.client();
        if (origin !== null) {
          const rejected = await uploadAttachment(host, {
            filename: "cross-origin.txt",
            bytes: testBytes(8),
            origin,
          });
          expectError(rejected, 403, "origin_not_allowed");
        }
      }
      const missingOrigin = await app.client().post("/api/attachments", {
        body: testBytes(8),
        origin: null,
        headers: {
          "content-type": "text/plain",
          "x-confab-filename": "no-origin.txt",
        },
      });
      expectError(missingOrigin, 403, "origin_not_allowed");

      const anonymous = await app.client().post("/api/attachments", {
        body: testBytes(8),
        headers: {
          "content-type": "text/plain",
          "x-confab-filename": "anonymous.txt",
        },
      });
      expectError(anonymous, 401, "unauthenticated");

      const anonymousDownload = await downloadAttachment(app.client(), uploaded.attachment.id);
      expectError(anonymousDownload, 401, "unauthenticated");

      // Wrong methods are rejected with Allow headers and never touch storage.
      const getCollection = await admin.client.get("/api/attachments");
      expect(getCollection.status).toBe(405);
      expect(getCollection.headers.get("allow")).toBe("POST");
      expectError(getCollection, 405, "method_not_allowed");

      for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
        const wrong = await admin.client.request(method, `/api/attachments/${uploaded.attachment.id}`);
        expect(wrong.status, method).toBe(405);
        expect(wrong.headers.get("allow"), method).toBe("GET");
        expectError(wrong, 405, "method_not_allowed");
      }

      // The original pending upload is untouched by the rejected attempts.
      const sent = await sendMessage(admin.client, room, {
        body: "Still pending",
        attachmentIds: [uploaded.attachment.id],
      });
      expect(sent.message.attachments).toEqual([uploaded.attachment]);
    });
  });
});

describe("Attachment content types, disposition, and safe previews", () => {
  it("serves safe raster images inline but every other type as a nosniff download with original filename and type", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const bob = await joinMember(app, admin, "bob-types");
      const room = await createRoom(admin.client, "types-room");
      expect((await bob.client.post(`/api/channels/${room}/join`)).status).toBe(200);

      interface Fixture {
        filename: string;
        contentType: string | undefined;
        bytes: Uint8Array;
        inline: boolean;
        expectedDisposition: string;
        expectedContentType: string;
      }

      const fixtures: Fixture[] = [
        {
          filename: "Photo (1).png",
          contentType: "image/png",
          bytes: tinyPngBytes(),
          inline: true,
          expectedDisposition: `inline; filename="Photo (1).png"; filename*=UTF-8''Photo%20%281%29.png`,
          expectedContentType: "image/png",
        },
        {
          filename: "holiday.jpeg",
          contentType: "image/jpeg",
          bytes: testBytes(40, 3),
          inline: true,
          expectedDisposition: `inline; filename="holiday.jpeg"; filename*=UTF-8''holiday.jpeg`,
          expectedContentType: "image/jpeg",
        },
        {
          filename: "anim.gif",
          contentType: "image/gif",
          bytes: testBytes(41, 4),
          inline: true,
          expectedDisposition: `inline; filename="anim.gif"; filename*=UTF-8''anim.gif`,
          expectedContentType: "image/gif",
        },
        {
          filename: "shot.webp",
          contentType: "image/webp",
          bytes: testBytes(42, 5),
          inline: true,
          expectedDisposition: `inline; filename="shot.webp"; filename*=UTF-8''shot.webp`,
          expectedContentType: "image/webp",
        },
        {
          filename: "vector.svg",
          contentType: "image/svg+xml",
          bytes: new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>"),
          inline: false,
          expectedDisposition: `attachment; filename="vector.svg"; filename*=UTF-8''vector.svg`,
          expectedContentType: "image/svg+xml",
        },
        {
          filename: "page.html",
          contentType: "text/html",
          bytes: new TextEncoder().encode("<!doctype html><script>alert('x')</script>"),
          inline: false,
          expectedDisposition: `attachment; filename="page.html"; filename*=UTF-8''page.html`,
          expectedContentType: "text/html",
        },
        {
          filename: "résumé ✅.pdf",
          contentType: "application/pdf",
          bytes: testBytes(43, 6),
          inline: false,
          expectedDisposition: `attachment; filename="r_sum_ _.pdf"; filename*=UTF-8''r%C3%A9sum%C3%A9%20%E2%9C%85.pdf`,
          expectedContentType: "application/pdf",
        },
        {
          filename: "notes.txt",
          contentType: "text/plain; charset=utf-8",
          bytes: new TextEncoder().encode("plain text notes"),
          inline: false,
          expectedDisposition: `attachment; filename="notes.txt"; filename*=UTF-8''notes.txt`,
          expectedContentType: "text/plain; charset=utf-8",
        },
        {
          filename: "archive.zip",
          contentType: "application/zip",
          bytes: testBytes(44, 7),
          inline: false,
          expectedDisposition: `attachment; filename="archive.zip"; filename*=UTF-8''archive.zip`,
          expectedContentType: "application/zip",
        },
        {
          filename: "unknown.bin",
          contentType: undefined,
          bytes: testBytes(45, 8),
          inline: false,
          expectedDisposition: `attachment; filename="unknown.bin"; filename*=UTF-8''unknown.bin`,
          expectedContentType: "application/octet-stream",
        },
      ];
      expect(fixtures).toHaveLength(MAX_ATTACHMENTS_PER_MESSAGE);

      const uploaded = [];
      for (const fixture of fixtures) {
        uploaded.push(
          await uploadPendingAttachment(admin.client, {
            filename: fixture.filename,
            contentType: fixture.contentType,
            bytes: fixture.bytes,
          }),
        );
      }

      // Sending exactly 10 Attachments in one Message preserves display order.
      const sent = await sendMessage(admin.client, room, {
        body: "",
        attachmentIds: uploaded.map((entry) => entry.attachment.id),
      });
      expect(sent.message.body).toBe("");
      expect(sent.message.attachments).toEqual(uploaded.map((entry) => entry.attachment));

      for (let index = 0; index < fixtures.length; index += 1) {
        const fixture = fixtures[index]!;
        const attachment = uploaded[index]!.attachment;
        const downloaded = await downloadAttachment(bob.client, attachment.id);
        expect(downloaded.status, fixture.filename).toBe(200);
        expect(downloaded.headers.get("content-type"), fixture.filename).toBe(
          fixture.expectedContentType,
        );
        expect(downloaded.headers.get("content-disposition"), fixture.filename).toBe(
          fixture.expectedDisposition,
        );
        expect(downloaded.headers.get("x-content-type-options"), fixture.filename).toBe("nosniff");
        expect(downloaded.headers.get("cache-control"), fixture.filename).toBe("private, no-store");
        expect(downloaded.headers.get("content-length"), fixture.filename).toBe(
          String(fixture.bytes.length),
        );
        expect(Array.from(downloaded.body), fixture.filename).toEqual(
          Array.from(fixture.bytes),
        );
        if (fixture.inline) {
          expect(downloaded.headers.get("content-disposition"), fixture.filename).toMatch(
            /^inline; /,
          );
        } else {
          expect(downloaded.headers.get("content-disposition"), fixture.filename).toMatch(
            /^attachment; /,
          );
        }
      }
    });
  });
});

describe("Attachment download paths, denial, and logging hygiene", () => {
  it("gives a video to a player in parts, and never as a script", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const room = await createRoom(admin.client, "video-room");
      const bytes = videoBytes("mov");
      const { attachment } = await uploadPendingAttachment(admin.client, {
        filename: "IMG_0001.MOV",
        contentType: "video/quicktime",
        bytes,
      });
      await sendMessage(admin.client, room, { body: "", attachmentIds: [attachment.id] });
      const get = (destination: string) =>
        admin.client.get(attachmentPath(attachment.id), {
          headers: { "sec-fetch-dest": destination, range: "bytes=0-1" },
        });
      const part = await get("video");
      expect(part.status).toBe(206);
      expect(part.headers.get("content-range")).toBe(`bytes 0-1/${bytes.length}`);
      expect(part.headers.get("content-type")).toBe("video/quicktime");
      expect(part.headers.get("content-disposition")).toMatch(/^attachment; /);
      expect(part.headers.get("content-security-policy")).toContain("sandbox");
      for (const destination of ["script", "worker", "style", "iframe"]) {
        expect((await get(destination)).status, destination).toBe(404);
      }
    });
  });

  it("returns one generic not-found for unknown and malformed Attachment IDs and never logs file bytes or filenames", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const room = await createRoom(admin.client, "denial-room");
      const filenameCanary = "SECRET_FILENAME_CANARY_7a1f.txt";
      const bodyCanary = "SECRET_FILE_BYTES_CANARY_93c2";
      const bytes = new TextEncoder().encode(`${bodyCanary}${"x".repeat(32)}`);

      const uploaded = await uploadPendingAttachment(admin.client, {
        filename: filenameCanary,
        contentType: "text/plain",
        bytes,
      });
      await sendMessage(admin.client, room, {
        body: "Canary message",
        attachmentIds: [uploaded.attachment.id],
      });

      const downloaded = await downloadAttachment(admin.client, uploaded.attachment.id);
      expect(downloaded.status).toBe(200);

      // Unknown, malformed, and missing Attachment IDs return one generic 404.
      const unknown = await downloadAttachment(admin.client, "att_unknown000000");
      expectError(unknown, 404, "attachment_not_found");
      expect(Object.keys(unknown.json<ApiErrorBody>())).toEqual(["error"]);
      expect(unknown.json<ApiErrorBody>().error).toEqual({
        code: "attachment_not_found",
        message: "Attachment not found.",
      });

      for (const path of [
        "/api/attachments/",
        "/api/attachments/att_missing/extra",
        "/api/attachments/%2F",
        "/api/attachments/%E0%A4%A",
        "/api/attachments/att_%2Fslash",
      ]) {
        const response = await admin.client.get(path);
        expect(response.status, path).toBe(404);
        expect(response.headers.get("content-type"), path).toContain("application/json");
      }

      // Logs never contain filenames, file bytes, or Message bodies; only safe
      // method/path/status metadata and the opaque Attachment ID in the path.
      const uploadLog = await waitForRequestLog(
        app,
        (event) => event.method === "POST" && event.path === "/api/attachments" && event.status === 201,
        "the Attachment upload request log",
      );
      expect(uploadLog.level).toBe("info");
      const downloadLog = await waitForRequestLog(
        app,
        (event) =>
          event.method === "GET" &&
          event.path === `/api/attachments/${uploaded.attachment.id}` &&
          event.status === 200,
        "the Attachment download request log",
      );
      expect(downloadLog.level).toBe("info");
      expect(typeof downloadLog.durationMs).toBe("number");

      for (const stream of [app.logs.stdout.text, app.logs.stderr.text, app.logs.combined.text]) {
        expect(stream).not.toContain(filenameCanary);
        expect(stream).not.toContain(bodyCanary);
        expect(stream).not.toContain("Canary message");
        expect(stream).not.toContain("x-confab-filename");
      }
    });
  });
});

describe("Pending Attachment expiry and scheduled cleanup", () => {
  it("rejects expired pending Attachments, sweeps them via the DO alarm, and leaves attached Attachments downloadable", async () => {
    await withApp(
      async (app) => {
        const admin = await setupAdmin(app);
        const room = await createRoom(admin.client, "expiry-room");

        // One Attachment is claimed immediately and must survive the sweep.
        const attachedBytes = testBytes(96, 11);
        const attachedUpload = await uploadPendingAttachment(admin.client, {
          filename: "kept.bin",
          contentType: "application/octet-stream",
          bytes: attachedBytes,
        });
        const sent = await sendMessage(admin.client, room, {
          body: "Kept",
          attachmentIds: [attachedUpload.attachment.id],
        });
        expect(sent.message.attachments).toEqual([attachedUpload.attachment]);

        // One pending Attachment is left unclaimed past the short configured TTL.
        const beforePending = Date.now();
        const pending = await uploadPendingAttachment(admin.client, {
          filename: "expiring.txt",
          contentType: "text/plain",
          bytes: testBytes(24, 12),
        });
        const afterPending = Date.now();
        const expiresMs = Date.parse(pending.expiresAt);
        expect(expiresMs).toBeGreaterThan(beforePending + 800);
        expect(expiresMs).toBeLessThan(afterPending + 1_200);

        // Wait past the 1-second TTL but before the 5-second cleanup sweep alarm.
        await new Promise((resolve) => setTimeout(resolve, 1_250));
        const expiredClaim = await postMessage(admin.client, room, {
          body: "",
          attachmentIds: [pending.attachment.id],
        });
        expectAttachmentFields(
          expiredClaim,
          "One or more Attachments have expired. Upload the file again.",
        );

        // Pending downloads are always denied while a row exists.
        expectError(await downloadAttachment(admin.client, pending.attachment.id), 404, "attachment_not_found");

        // The DO alarm runs the configured sweep and removes expired metadata.
        // Once removed, the same claim reports the Attachment as unavailable.
        const cleanedClaim = await pollUntil(
          async () => {
            const response = await postMessage(admin.client, room, {
              body: "",
              attachmentIds: [pending.attachment.id],
            });
            if (response.status !== 422) {
              return undefined;
            }
            const fields = response.json<ApiErrorBody>().error.fields;
            return fields?.attachmentIds === "One or more Attachments are unavailable."
              ? response
              : undefined;
          },
          {
            timeoutMs: 12_000,
            intervalMs: 100,
            description: "the expired pending Attachment to be removed by the alarm sweep",
          },
        );
        expect(cleanedClaim.status).toBe(422);
        expectError(await downloadAttachment(admin.client, pending.attachment.id), 404, "attachment_not_found");

        // Attached Attachments never expire and survive the sweep.
        const downloaded = await downloadAttachment(admin.client, attachedUpload.attachment.id);
        expect(downloaded.status).toBe(200);
        expect(Array.from(downloaded.body)).toEqual(Array.from(attachedBytes));

        // The Message still carries only its own Attachment; the expired one was never claimed.
        const timeline = await listMessages(admin.client, room);
        expect(timeline.body.messages).toHaveLength(1);
        expect(timeline.body.messages[0]?.attachments).toEqual([attachedUpload.attachment]);
      },
      {
        env: {
          ATTACHMENT_PENDING_TTL_SECONDS: "1",
          ATTACHMENT_CLEANUP_SWEEP_SECONDS: "5",
        },
      },
    );
  }, 25_000);
});
describe("Attachment 25 MB boundary", () => {
  it("accepts exactly 25 MB, rejects 25 MB + 1 with 413, and rejects empty and malformed uploads", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const room = await createRoom(admin.client, "limits-room");

      // Exactly 25 MB is accepted, claimed, and downloadable byte-for-byte.
      const boundaryBytes = attachmentBytes(ATTACHMENT_MAX_BYTES, 7);
      const boundary = await uploadPendingAttachment(admin.client, {
        filename: "exact-25mb.bin",
        contentType: "application/octet-stream",
        bytes: boundaryBytes,
      });
      expect(boundary.attachment.byteSize).toBe(ATTACHMENT_MAX_BYTES);
      const sentBoundary = await sendMessage(admin.client, room, {
        body: "Boundary",
        attachmentIds: [boundary.attachment.id],
      });
      expect(sentBoundary.message.attachments).toEqual([boundary.attachment]);
      const downloadedBoundary = await downloadAttachment(admin.client, boundary.attachment.id);
      expect(downloadedBoundary.status).toBe(200);
      expect(downloadedBoundary.body.length).toBe(ATTACHMENT_MAX_BYTES);
      expect(downloadedBoundary.headers.get("content-length")).toBe(String(ATTACHMENT_MAX_BYTES));
      expect(downloadedBoundary.body[0]).toBe(boundaryBytes[0]);
      expect(downloadedBoundary.body[ATTACHMENT_MAX_BYTES - 1]).toBe(
        boundaryBytes[ATTACHMENT_MAX_BYTES - 1],
      );

      // 25 MB + 1 is rejected before any bytes are stored.
      const tooLarge = await retryEarlyClose(() =>
        uploadAttachment(admin.client, {
          filename: "one-byte-over.bin",
          bytes: attachmentBytes(ATTACHMENT_MAX_BYTES + 1, 9),
        }),
      );
      expectError(tooLarge, 413, "attachment_too_large");
      expect(tooLarge.json<ApiErrorBody>().error.message).toBe(ATTACHMENT_SIZE_ERROR);

      // Empty uploads are rejected.
      const empty = await uploadAttachment(admin.client, {
        filename: "empty.bin",
        bytes: new Uint8Array(0),
      });
      expectError(empty, 400, "empty_attachment");

      // A chunked upload without Content-Length is malformed: R2 writes need a
      // declared length so the stream can be bounded before it is read.
      const chunked = await uploadAttachment(admin.client, {
        filename: "chunked.bin",
        bytes: testBytes(32),
        streamed: true,
      });
      expectError(chunked, 400, "invalid_upload");

      // Missing, malformed, and path-like filenames are rejected without echo.
      const missingFilename = await uploadAttachment(admin.client, {
        filename: "ignored.txt",
        bytes: testBytes(10),
        omitFilename: true,
      });
      expectError(missingFilename, 400, "invalid_filename");

      const malformedFilename = await uploadAttachment(admin.client, {
        filename: "ignored.txt",
        bytes: testBytes(10),
        headers: { "x-confab-filename": "SECRET_BAD_HEADER%ZZ" },
      });
      expectError(malformedFilename, 400, "invalid_filename");
      expect(malformedFilename.bodyText).not.toContain("SECRET_BAD_HEADER");

      const pathFilename = await uploadAttachment(admin.client, {
        filename: "ignored.txt",
        bytes: testBytes(10),
        headers: { "x-confab-filename": "..%2FSECRET_PATH.txt" },
      });
      expectError(pathFilename, 400, "invalid_filename");
      expect(pathFilename.bodyText).not.toContain("SECRET_PATH");

      // Malformed Content-Type is rejected; omitted Content-Type defaults safely.
      const malformedType = await uploadAttachment(admin.client, {
        filename: "bad-type.bin",
        contentType: "not a media type",
        bytes: testBytes(10),
      });
      expectError(malformedType, 400, "invalid_content_type");

      const defaultType = await uploadPendingAttachment(admin.client, {
        filename: "default-type.bin",
        contentType: undefined,
        bytes: testBytes(12),
      });
      expect(defaultType.attachment.contentType).toBe("application/octet-stream");
      const defaultSent = await sendMessage(admin.client, room, {
        body: "Default type",
        attachmentIds: [defaultType.attachment.id],
      });
      expect(defaultSent.message.attachments).toEqual([defaultType.attachment]);
      const defaultDownloaded = await downloadAttachment(admin.client, defaultType.attachment.id);
      expect(defaultDownloaded.headers.get("content-type")).toBe("application/octet-stream");
      expect(defaultDownloaded.headers.get("content-disposition")).toMatch(/^attachment; /);
    });
  });
});

describe("Attachment upload throttling, per-Member pending caps, and Workspace byte quota", () => {
  it("enforces per-Member upload rate limiting (429 rate_limited) without blocking other Members", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "confab-att-rate-"));
    try {
      const acceptedCanary = "ACCEPTED_ATTACHMENT_CANARY_RATE";
      const rejectedCanary = "RATE_LIMITED_ATTACHMENT_CANARY_429";
      await withApp(
        async (app) => {
          const admin = await setupAdmin(app);
          const alice = await joinMember(app, admin, "alice-rate");
          const bob = await joinMember(app, admin, "bob-rate");

          for (let index = 0; index < 3; index += 1) {
            const uploaded = await uploadPendingAttachment(alice.client, {
              filename: `ok-${index}.txt`,
              contentType: "text/plain",
              bytes: testBytes(16, index),
            });
            expect(uploaded.attachment.byteSize).toBe(16);
          }

          const throttled = await uploadAttachment(alice.client, {
            filename: "blocked.txt",
            contentType: "text/plain",
            bytes: new TextEncoder().encode(rejectedCanary),
          });
          expectError(throttled, 429, "rate_limited");
          const retryAfter = Number(throttled.headers.get("retry-after"));
          expect(Number.isInteger(retryAfter) && retryAfter >= 1).toBe(true);

          // Another Member has an independent upload bucket.
          const bobUpload = await uploadPendingAttachment(bob.client, {
            filename: "bob-ok.txt",
            contentType: "text/plain",
            bytes: new TextEncoder().encode(acceptedCanary),
          });
          expect(bobUpload.attachment.byteSize).toBe(acceptedCanary.length);
        },
        {
          dataDir,
          env: {
            ATTACHMENT_UPLOAD_RATE_LIMIT_MAX: "3",
            ATTACHMENT_UPLOAD_RATE_LIMIT_WINDOW_SECONDS: "60",
          },
        },
      );
      expect(findDataDirBytes(dataDir, acceptedCanary)).toBe(true);
      expect(findDataDirBytes(dataDir, rejectedCanary)).toBe(false);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("enforces per-Member pending Attachment count and byte caps and frees them on claim", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "confab-att-cap-"));
    try {
      const acceptedCanary = "ACCEPTED_PENDING_CANARY_BYTES";
      const overBytesCanary = "PENDING_BYTES_CAP_CANARY_413_A";
      const overCountCanary = "PENDING_COUNT_CAP_CANARY";
      await withApp(
        async (app) => {
          const admin = await setupAdmin(app);
          const alice = await joinMember(app, admin, "alice-cap");
          const bob = await joinMember(app, admin, "bob-cap");
          const room = await createRoom(admin.client, "pending-cap-room");
          expect((await alice.client.post(`/api/channels/${room}/join`)).status).toBe(200);
          expect((await bob.client.post(`/api/channels/${room}/join`)).status).toBe(200);

          const first = await uploadPendingAttachment(alice.client, {
            filename: "one.bin",
            contentType: "application/octet-stream",
            bytes: new TextEncoder().encode(acceptedCanary.padEnd(60, "a")),
          });
          // Exceeding pending byte cap (60 + 60 > 100) is rejected with 413.
          const overBytes = await uploadAttachment(alice.client, {
            filename: "too-many-pending-bytes.bin",
            contentType: "application/octet-stream",
            bytes: new TextEncoder().encode(overBytesCanary.padEnd(60, "x")),
          });
          expectError(overBytes, 413, "pending_attachment_limit_exceeded");

          // Reaching exact byte cap (60 + 40 === 100) and count cap (2 === 2) succeeds.
          const second = await uploadPendingAttachment(alice.client, {
            filename: "two.bin",
            contentType: "application/octet-stream",
            bytes: testBytes(40, 2),
          });
          expect(second.attachment.byteSize).toBe(40);

          // Exceeding pending count cap (3 > 2) is rejected even for a tiny upload.
          const overCount = await uploadAttachment(alice.client, {
            filename: "third.txt",
            contentType: "text/plain",
            bytes: new TextEncoder().encode(overCountCanary),
          });
          expectError(overCount, 413, "pending_attachment_limit_exceeded");

          // Bob has his own independent pending caps.
          const bobUpload = await uploadPendingAttachment(bob.client, {
            filename: "bob-one.bin",
            contentType: "application/octet-stream",
            bytes: testBytes(80, 3),
          });
          expect(bobUpload.attachment.byteSize).toBe(80);

          // Claiming Alice's first pending Attachment frees both pending count and pending bytes.
          await sendMessage(alice.client, room, {
            body: "Claim first",
            attachmentIds: [first.attachment.id],
          });
          const afterClaim = await uploadPendingAttachment(alice.client, {
            filename: "after-claim.bin",
            contentType: "application/octet-stream",
            bytes: testBytes(60, 4),
          });
          expect(afterClaim.attachment.byteSize).toBe(60);
        },
        {
          dataDir,
          env: {
            ATTACHMENT_PENDING_MAX_COUNT: "2",
            ATTACHMENT_PENDING_MAX_BYTES: "100",
          },
        },
      );
      expect(findDataDirBytes(dataDir, acceptedCanary)).toBe(true);
      expect(findDataDirBytes(dataDir, overBytesCanary)).toBe(false);
      expect(findDataDirBytes(dataDir, overCountCanary)).toBe(false);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("enforces the Workspace total Attachment byte quota across pending, claimed and queued files and recovers quota once deleted files are removed", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "confab-att-quota-"));
    try {
      const recoveredCanary = "RECOVERED_AFTER_EXPIRY_CANARY";
      const quotaCanary = "WORKSPACE_QUOTA_CANARY_507_REJECTED_PAYLOAD_000000";
      await withApp(
        async (app) => {
          const admin = await setupAdmin(app);
          const alice = await joinMember(app, admin, "alice-quota");
          const bob = await joinMember(app, admin, "bob-quota");
          const room = await createRoom(admin.client, "quota-room");
          expect((await alice.client.post(`/api/channels/${room}/join`)).status).toBe(200);
          expect((await bob.client.post(`/api/channels/${room}/join`)).status).toBe(200);

          // Alice uploads 100 bytes and attaches them (100 attached bytes in Workspace).
          const attached = await uploadPendingAttachment(alice.client, {
            filename: "claimed.bin",
            contentType: "application/octet-stream",
            bytes: testBytes(100, 1),
          });
          const sent = await sendMessage(alice.client, room, {
            body: "Claimed file",
            attachmentIds: [attached.attachment.id],
          });

          // Bob uploads 80 pending bytes (Workspace total = 180 / 200).
          const bobPending = await uploadPendingAttachment(bob.client, {
            filename: "pending.bin",
            contentType: "application/octet-stream",
            bytes: testBytes(80, 2),
          });
          expect(bobPending.attachment.byteSize).toBe(80);

          // Another 50 bytes pushes Workspace total to 230 > 200 -> 507 without writing R2 bytes.
          const overQuota = await uploadAttachment(bob.client, {
            filename: "over-quota.bin",
            contentType: "application/octet-stream",
            bytes: new TextEncoder().encode(quotaCanary),
          });
          expectError(overQuota, 507, "attachment_quota_exceeded");

          // Deleting Alice's Message queues its 100 bytes for deletion; they still count until the
          // delete grace ends and the object is removed, so a 110-byte upload is still refused.
          const deleted = await alice.client.delete(`/api/messages/${sent.message.id}`);
          expect(deleted.status).toBe(200);
          const stillFull = await uploadAttachment(bob.client, {
            filename: "refused-during-grace.bin",
            contentType: "application/octet-stream",
            bytes: testBytes(110, 3),
          });
          expectError(stillFull, 507, "attachment_quota_exceeded");

          // Once the grace has passed and the sweep deleted the queued objects, the 110 bytes fit.
          const afterDelete = await pollUntil(
            async () => {
              const response = await uploadAttachment(bob.client, {
                filename: "fits-after-delete.bin",
                contentType: "application/octet-stream",
                bytes: testBytes(110, 3),
              });
              return response.status === 201 ? response : undefined;
            },
            { timeoutMs: 12_000, intervalMs: 250, description: "the deleted Attachment's bytes to leave the quota after the grace" },
          );
          expect(afterDelete.status).toBe(201);

          // Those 110 bytes count while pending and, after expiry, while they wait out the grace -> 100 more fail with 507.
          const fullAgain = await uploadAttachment(alice.client, {
            filename: "full-again.bin",
            contentType: "application/octet-stream",
            bytes: testBytes(100, 4),
          });
          expectError(fullAgain, 507, "attachment_quota_exceeded");

          // Once pending uploads expire and the maintenance alarm sweeps them, Workspace quota recovers.
          const recovered = await pollUntil(
            async () => {
              const response = await uploadAttachment(alice.client, {
                filename: "recovered-after-expiry.bin",
                contentType: "application/octet-stream",
                bytes: new TextEncoder().encode(recoveredCanary.padEnd(150, "r")),
              });
              return response.status === 201 ? response : undefined;
            },
            {
              timeoutMs: 12_000,
              intervalMs: 250,
              description: "Workspace Attachment byte quota to recover after pending expiry sweep",
            },
          );
          expect(recovered.status).toBe(201);
        },
        {
          dataDir,
          env: {
            ATTACHMENT_WORKSPACE_MAX_BYTES: "200",
            ATTACHMENT_PENDING_TTL_SECONDS: "1",
            ATTACHMENT_CLEANUP_SWEEP_SECONDS: "1",
            ATTACHMENT_R2_DELETE_GRACE_SECONDS: "3",
          },
        },
      );
      expect(findDataDirBytes(dataDir, recoveredCanary)).toBe(true);
      expect(findDataDirBytes(dataDir, quotaCanary)).toBe(false);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 45_000);
});

