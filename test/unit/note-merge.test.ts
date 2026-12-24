import { describe, expect, it } from "vitest";
import * as Y from "yjs";

import { mergeNoteUpdates } from "../../src/worker/domain/note-merge";

/** Numbers from 0 up to `below`, the same in every run. */
function dice(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return (state >>> 8) % below;
  };
}

function load(updates: readonly Uint8Array[]): Y.Doc {
  const doc = new Y.Doc();
  // At once: Yjs tidies formatting after each step, which can leave a different letter bold.
  doc.transact(() => updates.forEach((update) => Y.applyUpdate(doc, update)));
  return doc;
}

/** Everything the editor can see of a Note, formatting included. */
const contentOf = (doc: Y.Doc): unknown =>
  doc.getXmlFragment("text").toArray().map((block) => {
    const element = block as Y.XmlElement;
    return [element.getAttributes(), element.toArray().map((text) => (text as Y.XmlText).toDelta())];
  });

/** One change as the editor makes them: typing, formatting, and changing, adding, or removing a block. */
function edit(doc: Y.Doc, roll: (below: number) => number): void {
  const blocks = doc.getXmlFragment("text");
  const block = blocks.length === 0 ? null : (blocks.get(roll(blocks.length)) as Y.XmlElement);
  const kind = roll(12);
  if (block === null || kind === 0) {
    const added = new Y.XmlElement("block");
    added.insert(0, [new Y.XmlText("new")]);
    blocks.insert(roll(blocks.length + 1), [added]);
  } else if (kind === 1) {
    blocks.delete(blocks.toArray().indexOf(block), 1);
  } else if (kind === 2) {
    block.setAttribute("kind", ["heading", "list", "text"][roll(3)]!);
  } else {
    const text = block.get(0) as Y.XmlText;
    // Between characters, as the editor does. Yjs breaks an emoji that is cut in half.
    const written = (text.toDelta() as { insert: string }[]).map(({ insert }) => insert).join("");
    const between = (index: number) => (/^[\udc00-\udfff]/.test(written.slice(index)) ? index - 1 : index);
    const at = between(roll(written.length + 1));
    const length = Math.max(0, between(Math.min(at + roll(5), written.length)) - at);
    if (kind < 5) {
      text.delete(at, length);
    } else if (kind === 5) {
      text.format(at, length, { bold: roll(2) === 0 ? true : null });
    } else {
      text.insert(at, ["a", "word ", "😀", "é"][roll(4)]!);
    }
  }
}

/** The updates of three Members who write at once and hear from each other now and then. */
function writeTogether(seed: number, edits: number): Uint8Array[] {
  const roll = dice(seed);
  const updates: Uint8Array[] = [];
  const docs = [1, 2, 3].map((clientID) => {
    const doc = new Y.Doc();
    doc.clientID = clientID;
    doc.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin !== "others") {
        updates.push(update);
      }
    });
    return doc;
  });
  for (let index = 0; index < edits; index += 1) {
    const doc = docs[roll(3)]!;
    doc.transact(() => edit(doc, roll));
    if (roll(6) === 0) {
      updates.slice().forEach((update) => Y.applyUpdate(doc, update, "others"));
    }
  }
  return updates;
}

/** An update that `clients` different editors seem to have made, each with one letter at the start. */
function crowd(first: number, clients: number): Uint8Array {
  const encoder = new Y.UpdateEncoderV1();
  encoder.writeLen(clients);
  for (let client = first; client < first + clients; client += 1) {
    encoder.writeLen(1);
    encoder.writeClient(client);
    encoder.writeLen(0);
    new Y.Item(
      Y.createID(client, 0), null, null, null, null, "text" as unknown as Y.ID, null, new Y.ContentString("a"),
    ).write(encoder, 0);
  }
  encoder.writeLen(0);
  return encoder.toUint8Array();
}

describe("Merging the updates of a Note", () => {
  it("gives the text that the updates give, also for whoever goes on writing", () => {
    for (let seed = 1; seed <= 60; seed += 1) {
      const updates = writeTogether(seed, 120);
      const half = seed % 2 === 0 ? 60 : updates.length;
      // Merged twice, as a Note is that keeps growing.
      const merged = mergeNoteUpdates([mergeNoteUpdates(updates.slice(0, half)), ...updates.slice(half)]);
      const expected = load(updates);
      expect(contentOf(load([merged])), `seed ${String(seed)}`).toEqual(contentOf(expected));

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
    const updates = writeTogether(7, 80);
    const [missing, ...rest] = updates;
    const merged = mergeNoteUpdates(rest);
    expect(contentOf(load([merged, missing!]))).toEqual(contentOf(load(updates)));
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
    const updates = writeTogether(3, 2_000);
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
    mergeNoteUpdates([crowd(1, 40_000), crowd(40_001, 40_000)]);
    mergeNoteUpdates([prepended, crowd(1, 10_000)]);
    expect(performance.now() - start).toBeLessThan(2_000);
  });
});
