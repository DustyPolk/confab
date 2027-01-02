import { describe, expect, it } from "vitest";
import * as Y from "yjs";

import { mergeNoteUpdates } from "../../src/shared/note-merge";
import { isYjsUpdate } from "../../src/worker/domain/notes";
import {
  TEXT,
  at,
  contentOf,
  crowd,
  damaged,
  dice,
  edit,
  emptyBlock,
  letters,
  load,
  nestedValues,
  piece,
  updateOf,
  writeTogether,
} from "../harness/note-writers";

describe("Merging the updates of a Note", () => {
  it("gives the text that the updates give, also for whoever goes on writing", () => {
    for (let seed = 1; seed <= 60; seed += 1) {
      const { updates } = writeTogether(seed, 120);
      const half = seed % 2 === 0 ? 60 : updates.length;
      // Merged twice, as a Note is that keeps growing.
      const merged = mergeNoteUpdates([mergeNoteUpdates(updates.slice(0, half)), ...updates.slice(half)]);
      const expected = load(updates);
      expect(contentOf(load([merged])), `seed ${String(seed)}`).toEqual(contentOf(expected));

      const byYjs = Y.mergeUpdates([mergeNoteUpdates(updates.slice(0, 60)), ...updates.slice(60)]);
      expect(contentOf(load([byYjs])), `seed ${String(seed)}, by Yjs`).toEqual(contentOf(expected));

      const behind = load(updates.slice(0, 30));
      Y.applyUpdate(behind, merged);
      expect(contentOf(behind), `seed ${String(seed)}, behind`).toEqual(contentOf(expected));

      // What a Member writes on top of either one fits the other.
      const [onMerged, onAll] = [load([merged]), load(updates)];
      onMerged.clientID = 9;
      edit(onMerged, dice(seed));
      Y.applyUpdate(onAll, Y.encodeStateAsUpdate(onMerged, Y.encodeStateVector(onAll)));
      expect(contentOf(onAll), `seed ${String(seed)}, later`).toEqual(contentOf(onMerged));
    }
  });

  it("keeps what waits for an update that is not there yet", () => {
    const { updates } = writeTogether(7, 80);
    const [missing, ...rest] = updates;
    const merged = mergeNoteUpdates(rest);
    expect(contentOf(load([merged, missing!]))).toEqual(contentOf(load(updates)));
  });

  it.each([
    ["a gap", new Y.Skip(at(5, 0), 3)],
    ["nothing deleted", new Y.GC(at(5, 0), 0)],
    ["no text", piece(at(5, 0), letters(""), { parent: TEXT })],
    ["a clock that is too high", new Y.GC(at(5, Number.MAX_SAFE_INTEGER), 1)],
  ])("gives the other text when an update holds only %s", (_name, struct) => {
    const merged = mergeNoteUpdates([updateOf([struct]), updateOf(emptyBlock)]);
    expect(contentOf(load([merged]))).toEqual([[{}, []]]);
  });

  it("merges any update that Yjs can read", () => {
    const [first, ...rest] = writeTogether(5, 12).updates;
    for (const update of damaged(mergeNoteUpdates(rest), 2_000, dice(5))) {
      Y.decodeUpdate(mergeNoteUpdates([first!, update]));
    }
  });

  it("merges a value however many others it is in", () => {
    const pieces = nestedValues(100_000).map((content, index) =>
      piece(at(2, index), content, index === 0 ? { parent: TEXT } : { left: at(2, index - 1) }),
    );
    const last = piece(at(2, pieces.length), letters("a"), { left: at(2, pieces.length - 1) });
    const update = updateOf([...emptyBlock, ...pieces, last]);
    expect(isYjsUpdate(update)).toBe(true);
    const merged = mergeNoteUpdates([update]);
    expect(merged.length).toBeLessThan(100);
    expect(contentOf(load([merged]))).toEqual([[{}, [["a", { bold: {} }]]]]);
  });

  it("counts a letter once that arrives in several pieces of text", () => {
    const doc = new Y.Doc();
    const updates: Uint8Array[] = [];
    doc.on("update", (update: Uint8Array) => updates.push(update));
    const text = doc.getText("text");
    [..."abcdef"].forEach((letter) => text.insert(text.length, letter));
    const [start, end] = [updates.slice(0, 4), updates.slice(2)].map(mergeNoteUpdates);
    for (const pieces of [[start!, end!], [end!, start!], [start!, ...updates, end!]]) {
      expect(load([mergeNoteUpdates(pieces)]).getText("text").toString()).toBe("abcdef");
    }
  });

  it("drops what was written in a block while someone else deleted it", () => {
    const first = new Y.Doc();
    const block = new Y.XmlElement("block");
    first.getXmlFragment("text").insert(0, [block]);
    block.insert(0, [new Y.XmlText("shared")]);
    const start = Y.encodeStateAsUpdate(first);
    const other = load([start]);
    ((other.getXmlFragment("text").get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(6, " secret".repeat(500));
    first.getXmlFragment("text").delete(0, 1);
    const updates = [start, Y.encodeStateAsUpdate(other), Y.encodeStateAsUpdate(first)];
    const merged = mergeNoteUpdates(updates);
    expect(merged.length).toBeLessThan(100);
    expect(contentOf(load([merged]))).toEqual([]);
    // The writer still has the text, and can put it back.
    const later = mergeNoteUpdates([merged, Y.encodeStateAsUpdate(other)]);
    expect(later.length).toBeLessThan(100);
  });

  it("takes as little room for deleted blocks as a document does", () => {
    const { updates } = writeTogether(3, 2_000);
    const doc = load(updates);
    const cleared = new Y.Doc();
    Y.applyUpdate(cleared, Y.encodeStateAsUpdate(doc));
    const before = Y.encodeStateVector(cleared);
    cleared.getXmlFragment("text").delete(0, cleared.getXmlFragment("text").length);
    const all = [...updates, Y.encodeStateAsUpdate(cleared, before)];
    const size = Y.encodeStateAsUpdate(load(all)).length;
    expect(mergeNoteUpdates(all).length).toBeLessThan(size * 1.1);
  });

  it("copes with items that claim to be inside each other", () => {
    const encoder = new Y.UpdateEncoderV1();
    const item = (clock: number, origin: Y.ID | null, parent: Y.ID | null) =>
      new Y.Item(
        Y.createID(1, clock), null, origin, null, null, parent, null, new Y.ContentType(new Y.XmlText()),
      ).write(encoder, 0);
    encoder.writeLen(1);
    encoder.writeLen(4);
    encoder.writeClient(1);
    encoder.writeLen(0);
    item(0, null, Y.createID(1, 1));
    item(1, null, Y.createID(1, 0));
    item(2, Y.createID(1, 3), null);
    item(3, Y.createID(1, 2), null);
    encoder.writeLen(0);
    expect(mergeNoteUpdates([encoder.toUint8Array()]).length).toBeGreaterThan(0);
  });

  it("takes about as little room as a document does", () => {
    const doc = new Y.Doc();
    const updates: Uint8Array[] = [];
    doc.on("update", (update: Uint8Array) => updates.push(update));
    const text = doc.getText("text");
    for (let index = 0; index < 2_000; index += 1) {
      text.insert(text.length, "word ");
    }
    text.delete(100, 9_000);
    const merged = mergeNoteUpdates(updates);
    expect(merged.length).toBeLessThan(1_100);
    expect(new TextDecoder().decode(merged)).not.toContain("word ".repeat(210));
    expect(load([merged]).getText("text").toString()).toBe(text.toString());
  });

  it("takes time that grows with the size only, whoever the text is from", () => {
    // Letters that were each put before the last one, so that no two can be joined.
    const doc = new Y.Doc();
    for (let index = 0; index < 20_000; index += 1) {
      doc.getText("text").insert(0, "a");
    }
    const prepended = Y.encodeStateAsUpdate(doc);
    const start = performance.now();
    mergeNoteUpdates([crowd(1, 40_000), crowd(50_000, 40_000)]);
    mergeNoteUpdates([prepended, crowd(1, 10_000)]);
    expect(performance.now() - start).toBeLessThan(2_000);
  });
});
