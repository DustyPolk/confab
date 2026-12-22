/**
 * Keeps one open Whiteboard in step with the server.
 *
 * Local edits go out in small batches while the Member draws. Edits by others
 * arrive as a `whiteboard.updated` event that only carries the new version, and
 * the changed elements are then fetched. Both directions work per element, so
 * two Members can draw at the same time. Free of React and Excalidraw.
 */
import {
  MAX_WHITEBOARD_ELEMENT_SIZE,
  MAX_WHITEBOARD_SAVE_BYTES,
  MAX_WHITEBOARD_SAVE_ELEMENTS,
  type SaveWhiteboardElementsResponse,
  type WhiteboardDetailResponse,
  type WhiteboardElement,
} from "../shared/whiteboards";
import { ApiRequestError } from "./transport";

/** Pause between two saves while someone draws. */
export const SAVE_INTERVAL_MS = 400;
const FIRST_RETRY_MS = 2_000;
const LAST_RETRY_MS = 30_000;
/** Room for `{"elements":[]}` around the elements of one request. */
const BATCH_BYTES = MAX_WHITEBOARD_SAVE_BYTES - 1_024;

export type SyncStatus =
  | { kind: "saved" }
  | { kind: "saving" }
  /** The last attempt failed in a way that may pass, and will be repeated. */
  | { kind: "retrying" }
  /** The server will not take this drawing as it is. */
  | { kind: "refused"; message: string };

export interface WhiteboardSyncOptions {
  /** Every element in the editor, deleted ones included. */
  readScene: () => readonly WhiteboardElement[];
  /**
   * Merges elements from the server into the editor. `complete` means that they
   * are the whole Whiteboard, and `keep` says which other elements stay.
   */
  mergeIntoScene: (
    elements: readonly WhiteboardElement[],
    complete: { keep: (element: WhiteboardElement) => boolean } | null,
  ) => void;
  load: (since: number | null) => Promise<WhiteboardDetailResponse>;
  save: (elements: readonly WhiteboardElement[]) => Promise<SaveWhiteboardElementsResponse>;
  onStatus: (status: SyncStatus) => void;
  /** The session ended, or the Whiteboard is gone or closed to this Member. */
  onLost: (error: ApiRequestError) => void;
}

type Revision = Pick<WhiteboardElement, "version" | "versionNonce">;

/** Splits elements into requests that respect the server's limits. */
export function toBatches(elements: readonly WhiteboardElement[]): {
  batches: WhiteboardElement[][];
  tooLarge: WhiteboardElement[];
} {
  const encoder = new TextEncoder();
  const batches: WhiteboardElement[][] = [];
  const tooLarge: WhiteboardElement[] = [];
  let bytes = Infinity;
  for (const element of elements) {
    const json = JSON.stringify(element);
    if (json.length > MAX_WHITEBOARD_ELEMENT_SIZE) {
      tooLarge.push(element);
      continue;
    }
    const size = encoder.encode(json).length + 1;
    if (bytes + size > BATCH_BYTES || batches.at(-1)!.length >= MAX_WHITEBOARD_SAVE_ELEMENTS) {
      batches.push([]);
      bytes = 0;
    }
    batches.at(-1)!.push(element);
    bytes += size;
  }
  return { batches, tooLarge };
}

export class WhiteboardSync {
  /** What the server is known to hold, per element. */
  private readonly stored = new Map<string, Revision>();
  /** The Whiteboard version that the editor has caught up with. */
  private version: number;
  private announcedVersion: number;
  private reloadAll = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private again = false;
  private stopped = false;
  private retryMs = FIRST_RETRY_MS;

  constructor(
    private readonly options: WhiteboardSyncOptions,
    initial: WhiteboardDetailResponse,
  ) {
    this.version = initial.whiteboard.version;
    this.announcedVersion = this.version;
    this.remember(initial.elements);
  }

  /** Call on every change in the editor. Cheap when nothing was drawn. */
  sceneChanged(): void {
    this.schedule(SAVE_INTERVAL_MS);
  }

  /** Call when an event announces a version of this Whiteboard. */
  versionAnnounced(version: number): void {
    this.announcedVersion = Math.max(this.announcedVersion, version);
    if (this.announcedVersion > this.version) {
      this.runNow();
    }
  }

  /** Call after a lost connection: events may have been missed. */
  reconnected(): void {
    this.reloadAll = true;
    this.runNow();
  }

  /** Whether the editor holds edits that the server has not confirmed. */
  hasUnsavedChanges(): boolean {
    return this.unsaved().length > 0;
  }

  /** Sends what is left and stops. */
  stop(): void {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    this.clearTimer();
    for (const batch of toBatches(this.unsaved()).batches) {
      this.options.save(batch).catch(() => undefined);
    }
  }

  private remember(elements: readonly (Revision & Pick<WhiteboardElement, "id">)[]): void {
    for (const { id, version, versionNonce } of elements) {
      this.stored.set(id, { version, versionNonce });
    }
  }

  private isUnsaved(element: WhiteboardElement): boolean {
    const stored = this.stored.get(element.id);
    return stored === undefined
      ? !element.isDeleted
      : stored.version !== element.version || stored.versionNonce !== element.versionNonce;
  }

  private unsaved(): WhiteboardElement[] {
    return this.options.readScene().filter((element) => this.isUnsaved(element));
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private schedule(delayMs: number): void {
    if (this.stopped || this.timer !== null) {
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.run();
    }, delayMs);
  }

  private runNow(): void {
    this.clearTimer();
    void this.run();
  }

  /** One exchange at a time, so answers cannot overtake each other. */
  private async run(): Promise<void> {
    if (this.stopped) {
      return;
    }
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = true;
    this.again = false;
    let retry = false;
    try {
      await this.exchange();
      this.retryMs = FIRST_RETRY_MS;
    } catch (caught) {
      retry = this.handleFailure(caught);
    }
    this.running = false;
    if (retry) {
      this.clearTimer();
      this.schedule(this.retryMs);
      this.retryMs = Math.min(this.retryMs * 2, LAST_RETRY_MS);
    } else if (this.again) {
      this.schedule(0);
    }
  }

  private async exchange(): Promise<void> {
    const { batches, tooLarge } = toBatches(this.unsaved());
    if (batches.length > 0) {
      this.options.onStatus({ kind: "saving" });
    }
    for (const batch of batches) {
      // The editor changes elements in place, also while this request is out, so
      // note what was sent. Otherwise a newer edit would count as saved.
      const sent = batch.map(({ id, version, versionNonce }) => ({ id, version, versionNonce }));
      const { whiteboard, newer } = await this.options.save(batch);
      if (this.stopped) {
        return;
      }
      this.remember(sent);
      this.remember(newer);
      if (newer.length > 0) {
        this.options.mergeIntoScene(newer, null);
      }
      this.announcedVersion = Math.max(this.announcedVersion, whiteboard.version);
      // One step ahead is this save. A larger step means others drew as well.
      if (whiteboard.version === this.version + 1) {
        this.version = whiteboard.version;
      }
    }
    if (this.reloadAll || this.announcedVersion > this.version) {
      await this.catchUp();
    }
    this.options.onStatus(
      tooLarge.length > 0
        ? { kind: "refused", message: "One shape is too large to save." }
        : { kind: "saved" },
    );
  }

  private async catchUp(): Promise<void> {
    const all = this.reloadAll;
    this.reloadAll = false;
    let detail: WhiteboardDetailResponse;
    try {
      detail = await this.options.load(all ? null : this.version);
    } catch (caught) {
      this.reloadAll ||= all;
      throw caught;
    }
    if (this.stopped) {
      return;
    }
    // Decided before `remember`, while `stored` still means "seen earlier": an
    // element that was stored, has no edit here, and is missing was deleted.
    const unsavedIds = new Set(this.unsaved().map((element) => element.id));
    this.options.mergeIntoScene(
      detail.elements,
      all ? { keep: (element) => element.isDeleted || unsavedIds.has(element.id) } : null,
    );
    this.remember(detail.elements);
    this.version = Math.max(this.version, detail.whiteboard.version);
    this.announcedVersion = Math.max(this.announcedVersion, this.version);
  }

  /** Returns whether to try again. */
  private handleFailure(caught: unknown): boolean {
    if (this.stopped) {
      return false;
    }
    if (caught instanceof ApiRequestError) {
      if ([401, 403, 404].includes(caught.status)) {
        this.stopped = true;
        this.clearTimer();
        this.options.onLost(caught);
        return false;
      }
      if (caught.status === 413 || caught.status === 422) {
        this.options.onStatus({
          kind: "refused",
          message: Object.values(caught.fields ?? {})[0] ?? caught.message,
        });
        return false;
      }
    } else {
      console.error("Whiteboard sync failed.", caught);
    }
    this.options.onStatus({ kind: "retrying" });
    return true;
  }
}
