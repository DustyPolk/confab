/**
 * Composer Attachment draft state: file selection validation, per-file
 * upload progress, retry, removal, and reset on Conversation change.
 *
 * Files are validated against the shared 10-file / 25 MB / non-empty limits
 * before any request is sent; arbitrary file types are accepted. Each accepted
 * file uploads independently via `POST /api/attachments` with progress and can
 * be retried or removed before the Message is sent. Removing a pending file
 * aborts an in-flight upload; unclaimed server-side uploads expire after 24
 * hours. A Message can only be sent when no upload is in flight and no upload
 * has failed; `clear()` drops the draft and its returned Attachment IDs once a
 * send has been started (the optimistic Message keeps its own Attachment list
 * so Retry reuses the same Attachment IDs and idempotency key).
 */
import { useCallback, useEffect, useRef, useState } from "react";

import type { Attachment } from "../shared/api";
import { validateAttachmentCandidate } from "../shared/attachments";
import { ApiRequestError, uploadAttachment } from "./api";

export interface DraftAttachment {
  localId: string;
  filename: string;
  contentType: string;
  byteSize: number;
  state: "uploading" | "uploaded" | "failed";
  /** Upload progress percentage (0-100). */
  progress: number;
  /** Returned pending Attachment metadata once uploaded. */
  attachment: Attachment | null;
  error: string | null;
}

export interface AttachmentDraftController {
  attachments: DraftAttachment[];
  /** Client-side validation error for the latest selection, if any. */
  error: string | null;
  uploading: boolean;
  hasFailed: boolean;
  /** Validates and starts uploading the selected files; returns nothing. */
  addFiles(files: readonly File[]): void;
  retry(localId: string): void;
  remove(localId: string): void;
  /** Drops all draft entries and aborts in-flight uploads (after a send starts). */
  clear(): void;
  clearError(): void;
}

export interface UseAttachmentDraftsOptions {
  /** Changing this key (for example the active Conversation) resets the draft. */
  resetKey: string;
  /** Called when an upload is rejected with 401 so the shell can return to sign-in. */
  onUnauthorized: () => void;
}

function uploadErrorMessage(error: unknown): string {
  if (error instanceof ApiRequestError) {
    return error.message;
  }
  return "Upload failed. Please try again.";
}

export function useAttachmentDrafts(
  options: UseAttachmentDraftsOptions,
): AttachmentDraftController {
  const { resetKey, onUnauthorized } = options;
  const onUnauthorizedRef = useRef(onUnauthorized);
  onUnauthorizedRef.current = onUnauthorized;

  const [attachments, setAttachments] = useState<DraftAttachment[]>([]);
  const [error, setError] = useState<string | null>(null);
  const attachmentsRef = useRef<DraftAttachment[]>([]);
  const filesRef = useRef(new Map<string, File>());
  const uploadsRef = useRef(new Map<string, AbortController>());

  const commitAttachments = useCallback(
    (updater: (previous: DraftAttachment[]) => DraftAttachment[]): void => {
      const next = updater(attachmentsRef.current);
      attachmentsRef.current = next;
      setAttachments(next);
    },
    [],
  );

  const abortAll = useCallback((): void => {
    for (const controller of uploadsRef.current.values()) {
      controller.abort();
    }
    uploadsRef.current.clear();
  }, []);

  const startUpload = useCallback(
    (localId: string, file: File): void => {
      const controller = new AbortController();
      uploadsRef.current.get(localId)?.abort();
      uploadsRef.current.set(localId, controller);
      commitAttachments((previous) =>
        previous.map((entry) =>
          entry.localId === localId
            ? {
                ...entry,
                state: "uploading",
                progress: 0,
                attachment: null,
                error: null,
              }
            : entry,
        ),
      );
      uploadAttachment({
        file,
        signal: controller.signal,
        onProgress: (percent) => {
          if (controller.signal.aborted) {
            return;
          }
          commitAttachments((previous) =>
            previous.map((entry) =>
              entry.localId === localId && entry.state === "uploading"
                ? { ...entry, progress: percent }
                : entry,
            ),
          );
        },
      })
        .then((result) => {
          if (controller.signal.aborted) {
            return;
          }
          commitAttachments((previous) =>
            previous.map((entry) =>
              entry.localId === localId
                ? {
                    ...entry,
                    state: "uploaded",
                    progress: 100,
                    attachment: result.attachment,
                    error: null,
                  }
                : entry,
            ),
          );
        })
        .catch((caught: unknown) => {
          if (controller.signal.aborted) {
            return;
          }
          if (caught instanceof ApiRequestError && caught.status === 401) {
            onUnauthorizedRef.current();
          }
          commitAttachments((previous) =>
            previous.map((entry) =>
              entry.localId === localId
                ? {
                    ...entry,
                    state: "failed",
                    attachment: null,
                    error: uploadErrorMessage(caught),
                  }
                : entry,
            ),
          );
        })
        .finally(() => {
          if (uploadsRef.current.get(localId) === controller) {
            uploadsRef.current.delete(localId);
          }
        });
    },
    [commitAttachments],
  );

  const addFiles = useCallback(
    (files: readonly File[]): void => {
      if (files.length === 0) {
        return;
      }
      let count = attachmentsRef.current.length;
      const accepted: DraftAttachment[] = [];
      const fileByLocalId = new Map<string, File>();
      const errors: string[] = [];

      for (const file of files) {
        const filename = file.name;
        const message = validateAttachmentCandidate(
          { filename, byteSize: file.size },
          count,
        );
        if (message !== null) {
          errors.push(message);
          continue;
        }
        count += 1;
        const localId = crypto.randomUUID();
        fileByLocalId.set(localId, file);
        accepted.push({
          localId,
          filename: filename.trim(),
          contentType: file.type.length > 0 ? file.type : "application/octet-stream",
          byteSize: file.size,
          state: "uploading",
          progress: 0,
          attachment: null,
          error: null,
        });
      }

      if (errors.length > 0) {
        setError([...new Set(errors)].join(" "));
      } else {
        setError(null);
      }

      if (accepted.length === 0) {
        return;
      }
      for (const [localId, file] of fileByLocalId) {
        filesRef.current.set(localId, file);
      }
      commitAttachments((previous) => [...previous, ...accepted]);
      for (const entry of accepted) {
        const file = fileByLocalId.get(entry.localId);
        if (file !== undefined) {
          startUpload(entry.localId, file);
        }
      }
    },
    [commitAttachments, startUpload],
  );

  const retry = useCallback(
    (localId: string): void => {
      const file = filesRef.current.get(localId);
      if (file !== undefined) {
        startUpload(localId, file);
      }
    },
    [startUpload],
  );

  const remove = useCallback(
    (localId: string): void => {
      uploadsRef.current.get(localId)?.abort();
      uploadsRef.current.delete(localId);
      filesRef.current.delete(localId);
      setError(null);
      commitAttachments((previous) => previous.filter((entry) => entry.localId !== localId));
    },
    [commitAttachments],
  );

  const clear = useCallback((): void => {
    abortAll();
    filesRef.current.clear();
    setError(null);
    commitAttachments(() => []);
  }, [abortAll, commitAttachments]);

  const clearError = useCallback((): void => {
    setError(null);
  }, []);

  // Reset the draft whenever the timeline switches Conversation/Thread.
  useEffect(() => {
    abortAll();
    filesRef.current.clear();
    setError(null);
    commitAttachments(() => []);
  }, [resetKey, abortAll, commitAttachments]);

  // Abort in-flight uploads when the composer unmounts.
  useEffect(
    () => () => {
      abortAll();
    },
    [abortAll],
  );

  const uploading = attachments.some((entry) => entry.state === "uploading");
  const hasFailed = attachments.some((entry) => entry.state === "failed");

  return {
    attachments,
    error,
    uploading,
    hasFailed,
    addFiles,
    retry,
    remove,
    clear,
    clearError,
  };
}
