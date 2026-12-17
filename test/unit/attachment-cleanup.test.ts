import { describe, expect, it } from "vitest";

import {
  deleteQueuedAttachmentObjects,
  type AttachmentCleanupRow,
  type AttachmentR2Bucket,
} from "../../src/worker/storage/attachments";

function queuedRow(objectKey: string, reason = "expired"): AttachmentCleanupRow {
  return {
    object_key: objectKey,
    attachment_id: `att_${objectKey}`,
    reason,
    queued_at: "2026-12-16T12:00:00.000Z",
  };
}

describe("attachment cleanup object deletion", () => {
  it("deletes every queued object and reports the keys that succeeded", async () => {
    const attempts: string[] = [];
    const bucket: Pick<AttachmentR2Bucket, "delete"> = {
      async delete(key) {
        attempts.push(key);
      },
    };

    const result = await deleteQueuedAttachmentObjects(bucket, [
      queuedRow("obj_a"),
      queuedRow("obj_b", "message_deleted"),
    ]);

    expect(result).toEqual({ deletedKeys: ["obj_a", "obj_b"], failedKeys: [] });
    expect(attempts).toEqual(["obj_a", "obj_b"]);
  });

  it("retains a failed key for the next alarm sweep and retries until it succeeds", async () => {
    const queue = [queuedRow("obj_a"), queuedRow("obj_b"), queuedRow("obj_c")];
    const attempts: string[] = [];
    let failFirstAttemptAtB = true;
    const bucket: Pick<AttachmentR2Bucket, "delete"> = {
      async delete(key) {
        attempts.push(key);
        if (key === "obj_b" && failFirstAttemptAtB) {
          failFirstAttemptAtB = false;
          throw new Error("simulated R2 delete failure");
        }
      },
    };

    // First sweep: obj_b fails, but the other objects are still deleted and the
    // sweep does not throw, so the DO keeps serving requests and schedules a retry.
    const first = await deleteQueuedAttachmentObjects(bucket, queue);
    expect(first).toEqual({ deletedKeys: ["obj_a", "obj_c"], failedKeys: ["obj_b"] });

    // The caller removes only successfully deleted rows; the failed row stays in
    // attachment_cleanup for the next sweep.
    const remainingRows = queue.filter((row) => first.failedKeys.includes(row.object_key));
    expect(remainingRows).toEqual([queuedRow("obj_b")]);

    // Next alarm sweep retries only the remaining key and clears the queue row.
    const second = await deleteQueuedAttachmentObjects(bucket, remainingRows);
    expect(second).toEqual({ deletedKeys: ["obj_b"], failedKeys: [] });
    expect(attempts).toEqual(["obj_a", "obj_b", "obj_c", "obj_b"]);
    expect(remainingRows.filter((row) => !second.deletedKeys.includes(row.object_key))).toEqual([]);
  });

  it("keeps retrying across multiple sweeps when an object remains undeletable", async () => {
    const row = queuedRow("obj_stuck", "message_deleted");
    let failuresRemaining = 2;
    const attempts: string[] = [];
    const bucket: Pick<AttachmentR2Bucket, "delete"> = {
      async delete(key) {
        attempts.push(key);
        if (failuresRemaining > 0) {
          failuresRemaining -= 1;
          throw new Error("still unavailable");
        }
      },
    };

    let queue = [row];
    for (let sweep = 0; sweep < 3; sweep += 1) {
      const result = await deleteQueuedAttachmentObjects(bucket, queue);
      if (sweep < 2) {
        expect(result).toEqual({ deletedKeys: [], failedKeys: ["obj_stuck"] });
        queue = queue.filter((entry) => result.failedKeys.includes(entry.object_key));
      } else {
        expect(result).toEqual({ deletedKeys: ["obj_stuck"], failedKeys: [] });
        queue = queue.filter((entry) => !result.deletedKeys.includes(entry.object_key));
      }
    }
    expect(attempts).toEqual(["obj_stuck", "obj_stuck", "obj_stuck"]);
    expect(queue).toEqual([]);
  });

  it("treats non-Error rejections as failures without aborting the sweep", async () => {
    const bucket: Pick<AttachmentR2Bucket, "delete"> = {
      async delete(key) {
        if (key === "obj_bad") {
          throw "not an Error";
        }
      },
    };

    const result = await deleteQueuedAttachmentObjects(bucket, [
      queuedRow("obj_bad"),
      queuedRow("obj_good"),
    ]);
    expect(result).toEqual({ deletedKeys: ["obj_good"], failedKeys: ["obj_bad"] });
  });

  it("handles an empty queue without touching the object store", async () => {
    let called = false;
    const bucket: Pick<AttachmentR2Bucket, "delete"> = {
      async delete() {
        called = true;
      },
    };
    expect(await deleteQueuedAttachmentObjects(bucket, [])).toEqual({
      deletedKeys: [],
      failedKeys: [],
    });
    expect(called).toBe(false);
  });
});
