import { describe, expect, it } from "vitest";

import { R2_DELETE_GRACE_SECONDS } from "../../src/worker/config";
import {
  addAttachmentPreview,
  beginAttachmentPreview,
  checkPendingAttachmentsForClaim,
  claimPendingAttachments,
  createPendingAttachment,
  discardPendingAttachment,
  expirePendingAttachments,
  markAttachmentStored,
  removeMessageAttachments,
} from "../../src/worker/domain/attachments";
import {
  beginAvatarUpload,
  discardPendingAvatar,
  expirePendingAvatars,
  removeUserAvatar,
  setUserAvatar,
} from "../../src/worker/domain/avatars";
import {
  drainCleanupQueueBatch,
  hasWorkspaceStorageCapacity,
  measureWorkspaceStorage,
} from "../../src/worker/domain/local-r2";
import type { DomainSqlStorage } from "../../src/worker/domain/sql-storage";
import { domainSql } from "./support/migrated-sqlite";
import { NOW, NOW_ISO, openStorageWorkspace } from "./support/storage-workspace";

/**
 * The storage quota bounds the disk a Workspace uses. A deleted object stays
 * on disk for the R2 delete grace, so its bytes move from "referenced" to
 * "queued" when its last reference goes and leave the measure only once the
 * sweep deletes the object.
 */

const ATTACHMENT_LIMITS = {
  pendingTtlSeconds: 60,
  uploadRateLimit: { maxAttempts: 100, windowSeconds: 300 },
  quotas: { maxPendingCount: 20, maxPendingBytes: 1_000_000, maxWorkspaceBytes: 1_000_000 },
} as const;

const AVATAR_LIMITS = {
  pendingTtlSeconds: 60,
  uploadRateLimit: { maxAttempts: 100, windowSeconds: 300 },
  maxPendingCount: 5,
  maxWorkspaceBytes: 1_000_000,
} as const;

function setup() {
  const db = openStorageWorkspace();
  const sql = domainSql(db);
  const measure = () => measureWorkspaceStorage(sql);
  const upload = (id: string, byteSize: number, options: { stored?: boolean; contentType?: string } = {}) => {
    expect(
      createPendingAttachment(
        sql,
        { id, uploaderId: "usr_alice", objectKey: `obj_${id}`, filename: `${id}.bin`, contentType: options.contentType ?? "application/octet-stream", byteSize, voiceDurationMs: null },
        ATTACHMENT_LIMITS,
        NOW,
      ).status,
    ).toBe("created");
    if (options.stored !== false) {
      expect(markAttachmentStored(sql, { attachmentId: id, actingUserId: "usr_alice" })).toEqual({ status: "stored" });
    }
  };
  const setAvatar = (userId: string, avatarId: string, byteSize: number) => {
    expect(
      beginAvatarUpload(sql, { userId, avatarId, objectKey: `avtobj_${avatarId}`, byteSize }, AVATAR_LIMITS, NOW).status,
    ).toBe("reserved");
    expect(
      setUserAvatar(sql, { userId, avatarId, objectKey: `avtobj_${avatarId}`, contentType: "image/png", byteSize }, NOW).status,
    ).toBe("updated");
  };
  const drainAll = async (table: "attachment_cleanup" | "avatar_cleanup") =>
    drainCleanupQueueBatch({
      table,
      transactionSync: (work) => work(sql),
      deleteObjectKeys: async (keys) => ({ deletedKeys: [...keys], failedKeys: [] }),
      nowMs: NOW + 61_000 + R2_DELETE_GRACE_SECONDS * 1000,
      graceSeconds: R2_DELETE_GRACE_SECONDS,
      retryBaseMs: 60_000,
    });
  return { db, sql, measure, upload, setAvatar, drainAll };
}

describe("measureWorkspaceStorage", () => {
  it("keeps a deleted Message's Attachment bytes as queued until the sweep deletes the object", async () => {
    const { sql, measure, upload, drainAll } = setup();
    upload("att_a", 1_200);
    expect(checkPendingAttachmentsForClaim(sql, { uploaderId: "usr_alice", attachmentIds: ["att_a"], nowMs: NOW })).toEqual({ ok: true });
    claimPendingAttachments(sql, { uploaderId: "usr_alice", conversationId: "cnv_general", messageId: "msg_1", attachmentIds: ["att_a"], nowMs: NOW });
    expect(measure()).toEqual({ referencedBytes: 1_200, queuedBytes: 0 });

    removeMessageAttachments(sql, { messageId: "msg_1", at: NOW_ISO });
    expect(measure()).toEqual({ referencedBytes: 0, queuedBytes: 1_200 });

    expect((await drainAll("attachment_cleanup")).deletedKeys).toEqual(["obj_att_a"]);
    expect(measure()).toEqual({ referencedBytes: 0, queuedBytes: 0 });
  });

  it("counts a discarded upload's bytes as queued", () => {
    const { sql, measure, upload } = setup();
    upload("att_b", 700, { stored: false });
    expect(discardPendingAttachment(sql, { attachmentId: "att_b", actingUserId: "usr_alice" }, NOW)).toEqual({ status: "discarded" });
    expect(measure()).toEqual({ referencedBytes: 0, queuedBytes: 700 });
  });

  it("counts an expired pending Attachment's bytes as queued", () => {
    const { sql, measure, upload } = setup();
    upload("att_c", 900);
    expect(expirePendingAttachments(sql, NOW + 61_000)).toBe(1);
    expect(measure()).toEqual({ referencedBytes: 0, queuedBytes: 900 });
  });

  it("counts a replaced or removed Avatar's bytes as queued until the sweep deletes the object", async () => {
    const { sql, measure, setAvatar, drainAll } = setup();
    setAvatar("usr_bob", "avt_1", 300);
    setAvatar("usr_bob", "avt_2", 500);
    expect(measure()).toEqual({ referencedBytes: 500, queuedBytes: 300 });
    expect(removeUserAvatar(sql, { userId: "usr_bob" }, NOW).status).toBe("updated");
    expect(measure()).toEqual({ referencedBytes: 0, queuedBytes: 800 });
    expect((await drainAll("avatar_cleanup")).deletedKeys.sort()).toEqual(["avtobj_avt_1", "avtobj_avt_2"]);
    expect(measure()).toEqual({ referencedBytes: 0, queuedBytes: 0 });
  });

  it("counts an abandoned Avatar upload's bytes as queued only when an object may have been written", () => {
    const { sql, measure } = setup();
    const reserve = (avatarId: string) =>
      expect(beginAvatarUpload(sql, { userId: "usr_bob", avatarId, objectKey: `avtobj_${avatarId}`, byteSize: 400 }, AVATAR_LIMITS, NOW).status).toBe(
        "reserved",
      );
    reserve("avt_unwritten");
    discardPendingAvatar(sql, { avatarId: "avt_unwritten", userId: "usr_bob", objectWritten: false }, NOW);
    expect(measure()).toEqual({ referencedBytes: 0, queuedBytes: 0 });

    reserve("avt_written");
    discardPendingAvatar(sql, { avatarId: "avt_written", userId: "usr_bob", objectWritten: true }, NOW);
    expect(measure()).toEqual({ referencedBytes: 0, queuedBytes: 400 });

    reserve("avt_expired");
    expect(expirePendingAvatars(sql, NOW + 61_000)).toBe(1);
    expect(measure()).toEqual({ referencedBytes: 0, queuedBytes: 800 });

    // An Avatar whose reservation expired while its bytes were written is queued at its real size.
    expect(
      setUserAvatar(sql, { userId: "usr_bob", avatarId: "avt_late", objectKey: "avtobj_late", contentType: "image/png", byteSize: 150 }, NOW).status,
    ).toBe("expired");
    expect(measure()).toEqual({ referencedBytes: 0, queuedBytes: 950 });
  });
});

describe("the preview of a photo", () => {
  const preview = { id: "atp_1", objectKey: "obj_preview", attachmentId: "att_photo", userId: "usr_alice", byteSize: 60 };
  const limits = { pendingTtlSeconds: 60, maxPendingCount: 1, maxWorkspaceBytes: 1_000_000 };
  const picture = { contentType: "image/webp", width: 20, height: 10 };

  it.each([
    ["sent and deleted", (sql: DomainSqlStorage) => {
      claimPendingAttachments(sql, { uploaderId: "usr_alice", conversationId: "cnv_general", messageId: "msg_1", attachmentIds: ["att_photo"], nowMs: NOW });
      removeMessageAttachments(sql, { messageId: "msg_1", at: NOW_ISO });
    }],
    ["removed before it is sent", (sql: DomainSqlStorage) =>
      void discardPendingAttachment(sql, { attachmentId: "att_photo", actingUserId: "usr_alice" }, NOW)],
    ["never sent", (sql: DomainSqlStorage) => void expirePendingAttachments(sql, NOW + 61_000)],
  ])("counts, and goes with a photo that is %s", async (_, end) => {
    const { sql, measure, upload, drainAll } = setup();
    upload("att_photo", 900, { contentType: "image/jpeg" });
    expect(beginAttachmentPreview(sql, preview, limits, NOW).status).toBe("reserved");
    expect(measure()).toEqual({ referencedBytes: 960, queuedBytes: 0 });
    expect(addAttachmentPreview(sql, { ...preview, ...picture }, NOW).status).toBe("added");
    expect(measure()).toEqual({ referencedBytes: 960, queuedBytes: 0 });
    end(sql);
    expect(measure()).toEqual({ referencedBytes: 0, queuedBytes: 960 });
    expect((await drainAll("attachment_cleanup")).deletedKeys.sort()).toEqual(["obj_att_photo", "obj_preview"]);
  });

  it("is deleted when its photo is gone by the time it is stored", () => {
    const { sql, measure, upload } = setup();
    upload("att_photo", 900, { contentType: "image/jpeg" });
    beginAttachmentPreview(sql, preview, limits, NOW);
    discardPendingAttachment(sql, { attachmentId: "att_photo", actingUserId: "usr_alice" }, NOW);
    expect(addAttachmentPreview(sql, { ...preview, ...picture }, NOW)).toEqual({ status: "not_found" });
    expect(measure()).toEqual({ referencedBytes: 0, queuedBytes: 960 });
  });
});

describe("hasWorkspaceStorageCapacity", () => {
  it("refuses an upload that queued bytes push past the quota, and allows it once they are deleted", async () => {
    const { sql, upload, setAvatar, drainAll } = setup();
    upload("att_q", 600);
    discardPendingAttachment(sql, { attachmentId: "att_q", actingUserId: "usr_alice" }, NOW);
    setAvatar("usr_bob", "avt_q1", 200);
    setAvatar("usr_bob", "avt_q2", 100);
    // Referenced 100 (the current Avatar) + queued 600 + 200 = 900.
    expect(hasWorkspaceStorageCapacity(sql, 100, 1_000)).toBe(true);
    expect(hasWorkspaceStorageCapacity(sql, 101, 1_000)).toBe(false);
    // Referenced 100 + queued 200.
    await drainAll("attachment_cleanup");
    expect(hasWorkspaceStorageCapacity(sql, 700, 1_000)).toBe(true);
    expect(hasWorkspaceStorageCapacity(sql, 701, 1_000)).toBe(false);
    // Referenced 100.
    await drainAll("avatar_cleanup");
    expect(hasWorkspaceStorageCapacity(sql, 900, 1_000)).toBe(true);
    expect(hasWorkspaceStorageCapacity(sql, 901, 1_000)).toBe(false);
  });
});

describe("markAttachmentStored", () => {
  it("lets a Message claim an Attachment only after its bytes are recorded as stored", () => {
    const { sql, upload } = setup();
    upload("att_s", 100, { stored: false });
    const check = () => checkPendingAttachmentsForClaim(sql, { uploaderId: "usr_alice", attachmentIds: ["att_s"], nowMs: NOW });
    expect(check()).toEqual({ ok: false, reason: "not_stored" });
    expect(() =>
      claimPendingAttachments(sql, { uploaderId: "usr_alice", conversationId: "cnv_general", messageId: "msg_1", attachmentIds: ["att_s"], nowMs: NOW }),
    ).toThrow();
    expect(markAttachmentStored(sql, { attachmentId: "att_s", actingUserId: "usr_bob" })).toEqual({ status: "not_found" });
    expect(markAttachmentStored(sql, { attachmentId: "att_s", actingUserId: "usr_alice" })).toEqual({ status: "stored" });
    expect(check()).toEqual({ ok: true });
  });

  it("finds nothing to mark once the pending row is gone", () => {
    const { sql, upload } = setup();
    upload("att_gone", 100, { stored: false });
    discardPendingAttachment(sql, { attachmentId: "att_gone", actingUserId: "usr_alice" }, NOW);
    expect(markAttachmentStored(sql, { attachmentId: "att_gone", actingUserId: "usr_alice" })).toEqual({ status: "not_found" });
  });
});
