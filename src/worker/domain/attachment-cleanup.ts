/**
 * Pending-cleanup execution for Attachment bytes in local R2.
 *
 * R2 cannot participate in the Workspace DO's SQLite transaction, so metadata
 * removal and object-key queueing happen together in SQL, and object deletion
 * runs afterwards. A failed object delete never blocks a Message deletion or
 * loses the obligation: the row stays in `attachment_cleanup` and the next
 * alarm sweep retries it (within one configured sweep interval, never after
 * the 24-hour pending TTL).
 *
 * `deleteQueuedAttachmentObjects` is the deterministic orchestration seam: it
 * attempts every queued key independently, reports which keys were deleted and
 * which failed, and never throws. The DO removes only `deletedKeys` from the
 * queue, so failed keys are retried automatically on the next sweep.
 */
export type AttachmentCleanupRow = {
  object_key: string;
  attachment_id: string;
  reason: string;
  queued_at: string;
};

export interface AttachmentObjectDeleter {
  deleteObject(objectKey: string): Promise<void>;
}

export interface AttachmentCleanupAttemptResult {
  /** Object keys whose R2 delete succeeded; their queue rows may be removed. */
  deletedKeys: string[];
  /** Object keys whose R2 delete failed; their queue rows stay for retry. */
  failedKeys: string[];
}

/**
 * Attempts to delete every queued R2 object. Deletions are attempted one key at
 * a time so one failure never hides or aborts the others, and the function
 * resolves with the keys that succeeded and failed instead of throwing.
 */
export async function deleteQueuedAttachmentObjects(
  rows: readonly AttachmentCleanupRow[],
  deleter: AttachmentObjectDeleter,
): Promise<AttachmentCleanupAttemptResult> {
  const deletedKeys: string[] = [];
  const failedKeys: string[] = [];
  for (const row of rows) {
    try {
      await deleter.deleteObject(row.object_key);
      deletedKeys.push(row.object_key);
    } catch {
      failedKeys.push(row.object_key);
    }
  }
  return { deletedKeys, failedKeys };
}
