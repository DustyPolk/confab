import { describe, expect, it } from "vitest";

import {
  deleteQueuedObjectKeys,
  type AttachmentR2Bucket,
} from "../../src/worker/storage/attachments";

describe("queued local-R2 object deletion", () => {
  it("deletes every queued object key and reports the keys that succeeded", async () => {
    const attempts: string[] = [];
    const bucket: Pick<AttachmentR2Bucket, "delete"> = {
      async delete(key) {
        attempts.push(key);
      },
    };

    const result = await deleteQueuedObjectKeys(bucket, ["obj_a", "avtobj_b"]);

    expect(result).toEqual({ deletedKeys: ["obj_a", "avtobj_b"], failedKeys: [] });
    expect(attempts).toEqual(["obj_a", "avtobj_b"]);
  });

  it("retains a failed key for the next alarm sweep and retries until it succeeds", async () => {
    const queue = ["obj_a", "obj_b", "obj_c"];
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
    const first = await deleteQueuedObjectKeys(bucket, queue);
    expect(first).toEqual({ deletedKeys: ["obj_a", "obj_c"], failedKeys: ["obj_b"] });

    // The caller removes only successfully deleted rows; the failed key stays in
    // the cleanup queue for the next sweep.
    const remainingKeys = queue.filter((key) => first.failedKeys.includes(key));
    expect(remainingKeys).toEqual(["obj_b"]);

    // Next alarm sweep retries only the remaining key and clears the queue row.
    const second = await deleteQueuedObjectKeys(bucket, remainingKeys);
    expect(second).toEqual({ deletedKeys: ["obj_b"], failedKeys: [] });
    expect(attempts).toEqual(["obj_a", "obj_b", "obj_c", "obj_b"]);
    expect(remainingKeys.filter((key) => !second.deletedKeys.includes(key))).toEqual([]);
  });

  it("keeps retrying across multiple sweeps when an object remains undeletable", async () => {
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

    let queue = ["obj_stuck"];
    for (let sweep = 0; sweep < 3; sweep += 1) {
      const result = await deleteQueuedObjectKeys(bucket, queue);
      if (sweep < 2) {
        expect(result).toEqual({ deletedKeys: [], failedKeys: ["obj_stuck"] });
        queue = queue.filter((key) => result.failedKeys.includes(key));
      } else {
        expect(result).toEqual({ deletedKeys: ["obj_stuck"], failedKeys: [] });
        queue = queue.filter((key) => !result.deletedKeys.includes(key));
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

    const result = await deleteQueuedObjectKeys(bucket, ["obj_bad", "obj_good"]);
    expect(result).toEqual({ deletedKeys: ["obj_good"], failedKeys: ["obj_bad"] });
  });

  it("handles an empty queue without touching the object store", async () => {
    let called = false;
    const bucket: Pick<AttachmentR2Bucket, "delete"> = {
      async delete() {
        called = true;
      },
    };
    expect(await deleteQueuedObjectKeys(bucket, [])).toEqual({
      deletedKeys: [],
      failedKeys: [],
    });
    expect(called).toBe(false);
  });
});
