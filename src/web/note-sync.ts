/**
 * Keeps one open Note in step with the server.
 *
 * What a Member writes goes out in small Yjs updates. Edits by others arrive as
 * a `note.updated` event that only carries the new version, and the updates
 * since then are fetched. Yjs merges both sides, down to single characters.
 * Free of React and of the editor.
 */
import * as Y from "yjs";

import {
  NOTE_FORMAT,
  decodeUpdate,
  type Note,
  type NoteDetailResponse,
} from "../shared/notes";
import { ContentSync, type ContentSyncOptions } from "./content-sync";
import { applyUpdateKeepingText } from "./note-rescue";
import { ApiRequestError, isChannelArchived } from "./transport";

export interface NoteSyncOptions extends ContentSyncOptions {
  doc: Y.Doc;
  load: (since: number) => Promise<NoteDetailResponse>;
  save: (update: Uint8Array) => Promise<{ note: Note }>;
  /** The server has a newer text format than this tab, which has to be reloaded. */
  onOutdated: () => void;
}

/** The updates of a response. Throws when one is damaged, so nothing is skipped silently. */
export function readUpdates(detail: NoteDetailResponse): Uint8Array[] {
  return detail.updates.map((text) => {
    const update = decodeUpdate(text);
    if (update === null) {
      throw new Error("The server sent a Note update that is not base64.");
    }
    return update;
  });
}

export class NoteSync extends ContentSync {
  /** Updates made here that the server has not confirmed. */
  private pending: Uint8Array[] = [];
  /** Send the whole text next, not only `pending`. */
  private sendAll = false;
  private checkForChanges = false;

  /** `options.doc` already holds the text of `initial`. */
  constructor(
    private readonly options: NoteSyncOptions,
    initial: NoteDetailResponse,
  ) {
    super(options, initial.note.version);
    options.doc.on("update", this.handleUpdate);
  }

  private readonly handleUpdate = (update: Uint8Array, origin: unknown): void => {
    if (origin !== this) {
      this.pending.push(update);
      this.changed();
    }
  };

  /** Call after a lost connection: events may have been missed. */
  reconnected(): void {
    this.checkForChanges = true;
    this.runNow();
  }

  /** Sends what is unsaved now, for when the page may not get another chance. */
  flush(): void {
    if (this.hasUnsavedChanges()) {
      this.runNow();
    }
  }

  hasUnsavedChanges(): boolean {
    return this.pending.length > 0 || this.sendAll;
  }

  protected override halt(): void {
    super.halt();
    this.options.doc.off("update", this.handleUpdate);
  }

  protected sendRemaining(): void {
    if (this.hasUnsavedChanges()) {
      this.options.save(this.unsaved()).catch(() => undefined);
    }
  }

  private unsaved(): Uint8Array {
    if (!this.sendAll) {
      return Y.mergeUpdates(this.pending);
    }
    // A copy, because the editor's document keeps deleted text for its undo history.
    const copy = new Y.Doc();
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(this.options.doc));
    const all = Y.encodeStateAsUpdate(copy);
    copy.destroy();
    return all;
  }

  protected async exchange(): Promise<void> {
    try {
      let refused: unknown = null;
      if (this.hasUnsavedChanges()) {
        try {
          await this.savePending();
        } catch (caught) {
          // An archived Channel still shows what others wrote before.
          if (!isChannelArchived(caught)) {
            throw caught;
          }
          refused = caught;
        }
      }
      if (!this.stopped && (this.checkForChanges || this.announcedVersion > this.version)) {
        await this.catchUp();
      }
      if (refused !== null) {
        throw refused;
      }
    } catch (caught) {
      if (
        caught instanceof ApiRequestError &&
        caught.status === 409 &&
        !isChannelArchived(caught)
      ) {
        this.outdated();
        return;
      }
      throw caught;
    }
    if (!this.stopped) {
      this.options.onStatus({ kind: this.hasUnsavedChanges() ? "saving" : "saved" });
    }
  }

  private async savePending(): Promise<void> {
    this.options.onStatus({ kind: "saving" });
    const update = this.unsaved();
    const sent = this.pending;
    const sentAll = this.sendAll;
    this.pending = [];
    this.sendAll = false;
    try {
      const { note } = await this.options.save(update);
      this.savedAs(note.version);
    } catch (caught) {
      this.pending = [...sent, ...this.pending];
      // A refused change stays refused, even once its text is deleted again.
      // The whole text, without what was deleted, may be accepted.
      this.sendAll =
        sentAll ||
        (caught instanceof ApiRequestError && (caught.status === 413 || caught.status === 422));
      throw caught;
    }
  }

  private async catchUp(): Promise<void> {
    const detail = await this.options.load(this.version);
    if (this.stopped) {
      return;
    }
    if (detail.format !== NOTE_FORMAT) {
      this.outdated();
      return;
    }
    this.checkForChanges = false;
    for (const update of readUpdates(detail)) {
      applyUpdateKeepingText(this.options.doc, update, this);
    }
    if (detail.note.version < this.version) {
      // The server went back to an older state, as after restoring a backup. Give it
      // what it is missing, and read what it stored since.
      this.sendAll = true;
      this.version = 0;
      this.announcedVersion = detail.note.version;
      this.changed();
      return;
    }
    this.version = detail.note.version;
    this.announcedVersion = Math.max(this.announcedVersion, this.version);
  }

  private outdated(): void {
    this.halt();
    this.options.onStatus({ kind: "refused", message: "Reload the page to keep editing." });
    this.options.onOutdated();
  }
}
