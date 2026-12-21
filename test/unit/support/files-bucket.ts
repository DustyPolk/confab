import type { AttachmentR2Bucket, FilesBucket } from "../../../src/worker/storage/attachments";

/**
 * Passes a stand-in bucket that only deletes to `deleteQueuedObjectKeys`,
 * which takes the `FILES` binding as the Worker holds it (without `delete` in
 * its type) and so expects `put`, `get` and `head` too.
 */
export function asFilesBucket(bucket: Pick<AttachmentR2Bucket, "delete">): FilesBucket {
  return bucket as unknown as FilesBucket;
}
