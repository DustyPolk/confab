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
import { ContentSync, type ContentSyncOptions } from "./content-sync";
import { isChannelArchived } from "./transport";

/** Room for `{"elements":[]}` around the elements of one request. */
const BATCH_BYTES = MAX_WHITEBOARD_SAVE_BYTES - 1_024;

export interface WhiteboardSyncOptions extends ContentSyncOptions {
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

export class WhiteboardSync extends ContentSync {
  /** What the server is known to hold, per element. */
  private readonly stored = new Map<string, Revision>();
  private reloadAll = false;

  constructor(
    private readonly options: WhiteboardSyncOptions,
    initial: WhiteboardDetailResponse,
  ) {
    super(options, initial.whiteboard.version);
    this.remember(initial.elements);
  }

  /** Call on every change in the editor. Cheap when nothing was drawn. */
  sceneChanged(): void {
    this.changed();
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

  protected sendRemaining(): void {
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

  protected async exchange(): Promise<void> {
    const { batches, tooLarge } = toBatches(this.unsaved());
    if (batches.length > 0) {
      this.options.onStatus({ kind: "saving" });
    }
    let refused: unknown = null;
    for (const batch of batches) {
      // The editor changes elements in place, also while this request is out, so
      // note what was sent. Otherwise a newer edit would count as saved.
      const sent = batch.map(({ id, version, versionNonce }) => ({ id, version, versionNonce }));
      let saved: SaveWhiteboardElementsResponse;
      try {
        saved = await this.options.save(batch);
      } catch (caught) {
        // An archived Channel still shows what others drew before.
        if (!isChannelArchived(caught)) {
          throw caught;
        }
        refused = caught;
        break;
      }
      const { whiteboard, newer } = saved;
      if (this.stopped) {
        return;
      }
      this.remember(sent);
      this.remember(newer);
      if (newer.length > 0) {
        this.options.mergeIntoScene(newer, null);
      }
      this.savedAs(whiteboard.version);
    }
    if (this.reloadAll || this.announcedVersion > this.version) {
      await this.catchUp();
    }
    if (refused !== null) {
      throw refused;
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
}
