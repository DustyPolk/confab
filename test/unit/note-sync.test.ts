import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";

import { BLOCK_NAME } from "../../src/shared/note-changes";
import { mergeNoteUpdates } from "../../src/shared/note-merge";
import {
  NOTE_FORMAT,
  encodeUpdate,
  type Note,
  type NoteDetailResponse,
} from "../../src/shared/notes";
import { SAVE_INTERVAL_MS, type SyncStatus } from "../../src/web/content-sync";
import { NoteSync } from "../../src/web/note-sync";
import { noteBlocks } from "../../src/web/note-updates";
import { ApiRequestError } from "../../src/web/transport";

/** A server that behaves like the real one, without storage limits. */
class FakeServer {
  version = 1;
  format = NOTE_FORMAT;
  updates: Array<{ revision: number; update: Uint8Array }> = [];
  failWith: ApiRequestError | null = null;
  saves = 0;
  loads: number[] = [];

  detail(since: number): NoteDetailResponse {
    return {
      note: { id: "not_1", version: this.version } as Note,
      format: this.format,
      updates: this.updates
        .filter(({ revision }) => revision > since)
        .map(({ update }) => encodeUpdate(update)),
    };
  }

  load(since: number): NoteDetailResponse {
    this.loads.push(since);
    return this.detail(since);
  }

  save(update: Uint8Array): { note: Note } {
    this.saves += 1;
    if (this.failWith !== null) {
      throw this.failWith;
    }
    this.version += 1;
    this.updates.push({ revision: this.version, update });
    return { note: this.detail(0).note };
  }

  /** What someone who opens the Note now would see. */
  read(): string[] {
    const doc = new Y.Doc();
    this.updates.forEach(({ update }) => Y.applyUpdate(doc, update));
    return texts(doc);
  }
}

function texts(doc: Y.Doc): string[] {
  return noteBlocks(doc)
    .toArray()
    .map((block) => ((block as Y.XmlElement).get(0) as Y.XmlText | undefined)?.toString() ?? "");
}

function openEditor(server: FakeServer) {
  const doc = new Y.Doc();
  server.updates.forEach(({ update }) => Y.applyUpdate(doc, update));
  // As in the editor. It keeps the text that someone erases.
  new Y.UndoManager(noteBlocks(doc));
  const statuses: SyncStatus[] = [];
  const lost: number[] = [];
  let outdated = 0;
  const sync = new NoteSync(
    {
      doc,
      load: async (since) => server.load(since),
      save: async (update) => server.save(update),
      onStatus: (status) => statuses.push(status),
      onLost: (error) => lost.push(error.status),
      onOutdated: () => (outdated += 1),
    },
    server.detail(0),
  );
  const block = (index: number): Y.XmlElement => noteBlocks(doc).get(index) as Y.XmlElement;
  return {
    sync,
    statuses,
    lost,
    outdated: () => outdated,
    read: () => texts(doc),
    add(index: number, text: string) {
      doc.transact(() => {
        const added = new Y.XmlElement(BLOCK_NAME);
        added.insert(0, [new Y.XmlText(text)]);
        noteBlocks(doc).insert(index, [added]);
      });
    },
    type(index: number, offset: number, text: string) {
      (block(index).get(0) as Y.XmlText).insert(offset, text);
    },
    erase(index: number, offset: number, length: number) {
      (block(index).get(0) as Y.XmlText).delete(offset, length);
    },
    remove(index: number) {
      noteBlocks(doc).delete(index, 1);
    },
    /** Backspace at the start of a block, as the editor does it. */
    joinToPrevious(index: number) {
      doc.transact(() => {
        const text = (block(index).get(0) as Y.XmlText).toString();
        const above = block(index - 1).get(0) as Y.XmlText;
        above.insert(above.length, text);
        noteBlocks(doc).delete(index, 1);
      });
    },
  };
}

const settle = () => vi.advanceTimersByTimeAsync(SAVE_INTERVAL_MS);

async function exchange(server: FakeServer, ...editors: Array<ReturnType<typeof openEditor>>) {
  // Twice, because a rescued block is one more change.
  for (let round = 0; round < 3; round += 1) {
    await settle();
    editors.forEach((editor) => editor.sync.versionAnnounced(server.version));
  }
  await settle();
}

/** Makes an editor send all that it has, as it does after a refusal. */
async function sendAll(server: FakeServer, editor: ReturnType<typeof openEditor>) {
  server.failWith = new ApiRequestError(422, "note_too_large", "Too long.");
  editor.type(0, 0, "!");
  await settle();
  server.failWith = null;
  editor.erase(0, 0, 1);
  await settle();
}

describe("NoteSync", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("groups typing into few saves and sends nothing when nothing changed", async () => {
    const server = new FakeServer();
    const editor = openEditor(server);
    editor.add(0, "");
    for (const letter of "hello") {
      editor.type(0, editor.read()[0]!.length, letter);
    }
    await settle();
    expect([server.saves, server.read()]).toEqual([1, ["hello"]]);
    editor.sync.versionAnnounced(server.version);
    await settle();
    // The save was the only change, so there was nothing to fetch.
    expect([server.saves, server.loads]).toEqual([1, []]);
    expect(editor.sync.hasUnsavedChanges()).toBe(false);
    expect(editor.statuses.at(-1)).toEqual({ kind: "saved" });
  });

  it("brings two editors of one paragraph to the same text", async () => {
    const server = new FakeServer();
    const one = openEditor(server);
    one.add(0, "We ship.");
    await settle();
    const two = openEditor(server);
    one.type(0, 0, "Yes! ");
    two.type(0, 8, " On Friday.");
    await exchange(server, one, two);
    expect(one.read()).toEqual(["Yes! We ship. On Friday."]);
    expect(two.read()).toEqual(one.read());
    expect(server.read()).toEqual(one.read());
  });

  it.each([
    ["deletes", (editor: ReturnType<typeof openEditor>) => editor.remove(1), ["a", " new", "c"]],
    [
      "joins",
      (editor: ReturnType<typeof openEditor>) => editor.joinToPrevious(1),
      ["ab", " new", "c"],
    ],
  ])("keeps what someone writes in a block that another %s", async (_name, change, expected) => {
    const server = new FakeServer();
    const one = openEditor(server);
    ["a", "b", "c"].forEach((text, index) => one.add(index, text));
    await settle();
    const two = openEditor(server);
    change(one);
    two.type(1, 1, " new");
    await exchange(server, one, two);
    expect(two.read()).toEqual(expected);
    expect(one.read()).toEqual(expected);
    expect(server.read()).toEqual(expected);
  });

  it("keeps it too when later changes arrive together with the deletion", async () => {
    const server = new FakeServer();
    const one = openEditor(server);
    ["a", "b"].forEach((text, index) => one.add(index, text));
    await settle();
    const two = openEditor(server);
    two.type(1, 1, " new");
    one.remove(1);
    await settle();
    // Lists the new text as deleted. `one` got it when its block was gone already.
    await sendAll(server, one);
    await exchange(server, one, two);
    expect(two.read()).toEqual(["a", " new"]);
    expect(one.read()).toEqual(two.read());
    expect(server.read()).toEqual(two.read());
  });

  it("keeps the order of the blocks that it brings back", async () => {
    const server = new FakeServer();
    const one = openEditor(server);
    ["a", "b", "c"].forEach((text, index) => one.add(index, text));
    await settle();
    const two = openEditor(server);
    one.remove(2);
    await settle();
    one.remove(1);
    await settle();
    two.type(2, 1, " last");
    two.type(1, 1, " first");
    await exchange(server, one, two);
    expect(two.read()).toEqual(["a", " first", " last"]);
    expect(server.read()).toEqual(two.read());
  });

  it("does not bring back text that its writer had saved or erased before the deletion", async () => {
    const server = new FakeServer();
    const one = openEditor(server);
    one.add(0, "a");
    one.add(1, "b");
    await settle();
    const two = openEditor(server);
    two.type(1, 1, " old");
    await exchange(server, one, two);
    expect(one.read()).toEqual(["a", "b old"]);
    two.type(1, 5, " oops");
    two.erase(1, 5, 5);
    one.remove(1);
    await exchange(server, one, two);
    expect([one.read(), two.read(), server.read()]).toEqual([["a"], ["a"], ["a"]]);
  });

  it("does not bring back text that someone else erased before the deletion", async () => {
    const server = new FakeServer();
    const one = openEditor(server);
    ["a", "b"].forEach((text, index) => one.add(index, text));
    await settle();
    const two = openEditor(server);
    two.type(1, 1, " new");
    await exchange(server, one, two);
    one.erase(1, 1, 4);
    await settle();
    one.remove(1);
    await settle();
    await sendAll(server, one);
    await exchange(server, one, two);
    expect([one.read(), two.read(), server.read()]).toEqual([["a"], ["a"], ["a"]]);
  });

  it("keeps writing during a lost connection and catches up after it", async () => {
    const server = new FakeServer();
    const one = openEditor(server);
    one.add(0, "a");
    await settle();
    const two = openEditor(server);
    server.failWith = new ApiRequestError(0, "network_error", "offline");
    two.type(0, 1, " offline");
    await settle();
    expect(two.statuses.at(-1)).toEqual({ kind: "retrying" });
    server.failWith = null;
    one.add(1, "b");
    await settle();
    two.sync.reconnected();
    await settle();
    expect(two.read()).toEqual(["a offline", "b"]);
    expect(server.read()).toEqual(["a offline", "b"]);
    expect(two.statuses.at(-1)).toEqual({ kind: "saved" });
  });

  it("after a refusal, sends the whole text once it is changed again", async () => {
    const server = new FakeServer();
    const editor = openEditor(server);
    editor.add(0, "a");
    await settle();
    server.failWith = new ApiRequestError(422, "note_too_large", "Too long.");
    editor.type(0, 1, " far too long");
    await settle();
    await vi.advanceTimersByTimeAsync(60_000);
    expect([server.saves, editor.statuses.at(-1)]).toEqual([
      2,
      { kind: "refused", message: "Too long." },
    ]);
    server.failWith = null;
    editor.erase(0, 1, 13);
    await settle();
    expect(server.read()).toEqual(["a"]);
    // The text that was refused is not sent, not even as something deleted.
    const sent = server.updates.at(-1)!.update;
    expect(new TextDecoder().decode(sent)).not.toContain("far too long");
    expect(editor.statuses.at(-1)).toEqual({ kind: "saved" });
  });

  it("gives a server that was restored from a backup what it is missing", async () => {
    const server = new FakeServer();
    const editor = openEditor(server);
    editor.add(0, "a");
    await settle();
    editor.add(1, "b");
    await settle();
    server.updates.pop();
    server.version = 2;
    editor.sync.reconnected();
    await exchange(server, editor);
    expect(editor.read()).toEqual(["a", "b"]);
    expect(server.read()).toEqual(["a", "b"]);
  });

  it("reads a merged history as well as single updates", async () => {
    const server = new FakeServer();
    const one = openEditor(server);
    one.add(0, "a");
    await settle();
    const two = openEditor(server);
    one.add(1, "b");
    await settle();
    one.remove(0);
    await settle();
    server.updates = [
      {
        revision: server.version,
        update: mergeNoteUpdates(server.updates.map(({ update }) => update)),
      },
    ];
    await exchange(server, two);
    expect(two.read()).toEqual(["b"]);
  });

  it("keeps what an archived Channel refused, and saves it once the Channel is back", async () => {
    const server = new FakeServer();
    const editor = openEditor(server);
    server.failWith = new ApiRequestError(409, "channel_archived", "Archived.");
    editor.add(0, "a");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(server.saves).toBe(1);
    expect(editor.outdated()).toBe(0);
    expect(editor.statuses.at(-1)).toEqual({ kind: "refused", message: "Archived." });
    expect(editor.sync.hasUnsavedChanges()).toBe(true);
    // Someone else's text from just before still arrives.
    server.failWith = null;
    const other = openEditor(server);
    other.add(0, "b");
    await settle();
    server.failWith = new ApiRequestError(409, "channel_archived", "Archived.");
    editor.sync.versionAnnounced(server.version);
    await settle();
    expect([...editor.read()].sort()).toEqual(["a", "b"]);
    expect(server.read()).toEqual(["b"]);
    expect(editor.statuses.at(-1)?.kind).toBe("refused");
    server.failWith = null;
    editor.sync.restored();
    await settle();
    expect([...server.read()].sort()).toEqual(["a", "b"]);
    expect(editor.statuses.at(-1)).toEqual({ kind: "saved" });
  });

  it("stops when the text format is newer, or access is lost", async () => {
    const server = new FakeServer();
    const saving = openEditor(server);
    const reading = openEditor(server);
    server.failWith = new ApiRequestError(409, "note_editor_outdated", "Reload.");
    saving.add(0, "a");
    await settle();
    expect(saving.outdated()).toBe(1);
    expect(saving.statuses.at(-1)?.kind).toBe("refused");
    server.failWith = null;
    server.format = NOTE_FORMAT + 1;
    reading.sync.versionAnnounced(server.version + 1);
    await settle();
    expect(reading.outdated()).toBe(1);
    saving.add(1, "b");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(server.saves).toBe(1);

    const gone = openEditor(server);
    server.failWith = new ApiRequestError(404, "note_not_found", "Gone.");
    gone.add(0, "c");
    await settle();
    expect(gone.lost).toEqual([404]);
  });

  it("sends the last edits when it is closed", async () => {
    const server = new FakeServer();
    const editor = openEditor(server);
    editor.add(0, "a");
    editor.sync.stop();
    await settle();
    expect([server.saves, server.read()]).toEqual([1, ["a"]]);
  });
});
