/** Members who write in one Note at once, and updates as any program could make them. */
import * as Y from "yjs";

import { append, writeChanges, type Struct } from "../../src/shared/note-changes";

/** Numbers from 0 up to `below`, the same in every run. */
export type Roll = (below: number) => number;

export function dice(seed: number): Roll {
  let state = seed;
  return (below) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return (state >>> 8) % below;
  };
}

/** The same updates in another order. */
export function shuffled<T>(list: readonly T[], roll: Roll): T[] {
  const order = [...list];
  for (let index = order.length - 1; index > 0; index -= 1) {
    const other = roll(index + 1);
    [order[index], order[other]] = [order[other]!, order[index]!];
  }
  return order;
}

/** What Yjs itself makes of `updates`. */
export function load(updates: readonly Uint8Array[]): Y.Doc {
  const doc = new Y.Doc();
  // At once: Yjs tidies formatting after each step, which can leave a different letter bold.
  doc.transact(() => updates.forEach((update) => Y.applyUpdate(doc, update)));
  return doc;
}

const blocksOf = (doc: Y.Doc): Y.XmlFragment => doc.getXmlFragment("text");

/** Everything the editor can see of a Note: what each block is, and each letter with its marks. */
export function contentOf(doc: Y.Doc): unknown {
  return blocksOf(doc).toArray().map((block) => {
    const element = block as Y.XmlElement;
    const letters = element.toArray().flatMap((text) =>
      ((text as Y.XmlText).toDelta() as { insert: string; attributes?: object }[]).flatMap(
        ({ insert, attributes = {} }) => insert.split("").map((letter) => [letter, attributes]),
      ),
    );
    return [element.getAttributes(), letters];
  });
}

/** One change as the editor makes them: typing, formatting, and changing, adding, or removing a block. */
export function edit(doc: Y.Doc, roll: Roll): void {
  const blocks = blocksOf(doc);
  const block = blocks.length === 0 ? null : (blocks.get(roll(blocks.length)) as Y.XmlElement);
  const kind = roll(12);
  if (block === null || kind === 0) {
    const added = new Y.XmlElement("block");
    added.insert(0, [new Y.XmlText("new")]);
    blocks.insert(roll(blocks.length + 1), [added]);
  } else if (kind === 1) {
    blocks.delete(blocks.toArray().indexOf(block), 1);
  } else if (kind === 2) {
    block.setAttribute("type", ["heading1", "bullet", "text"][roll(3)]!);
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
      text.format(at, length, { bold: roll(2) === 0 ? {} : null });
    } else {
      text.insert(at, ["a", "word ", "😀", "é"][roll(4)]!);
    }
  }
}

/** Adds updates of others to a Member's document. */
type Hear = (doc: Y.Doc, updates: readonly Uint8Array[], origin: string) => void;

const hearWithYjs: Hear = (doc, updates, origin) =>
  updates.forEach((update) => Y.applyUpdate(doc, update, origin));

export interface Written {
  /** Every change, in the order in which they were made. */
  updates: Uint8Array[];
  /** What each Member has on the screen. */
  docs: Y.Doc[];
}

/** Three Members who write at once and hear from each other now and then. */
export function writeTogether(
  seed: number,
  edits: number,
  { undo = false, crowds = false, hear = hearWithYjs } = {},
): Written {
  const roll = dice(seed);
  const updates: Uint8Array[] = [];
  const members = [1_001, 1_002, 1_003].map((clientID) => {
    const doc = new Y.Doc();
    doc.clientID = clientID;
    doc.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin !== "others") {
        updates.push(update);
      }
    });
    const history = new Y.UndoManager(blocksOf(doc), { trackedOrigins: new Set(["own"]), captureTimeout: 0 });
    return { doc, history };
  });
  for (let index = 0; index < edits; index += 1) {
    const { doc, history } = members[roll(3)]!;
    const kind = undo ? roll(6) : 5;
    if (kind < 2) {
      history.undo();
    } else if (kind === 2) {
      history.redo();
    } else {
      doc.transact(() => edit(doc, roll), "own");
    }
    if (crowds && index % 40 === 0) {
      updates.push(crowd(1 + 6 * index, CROWD));
    }
    if (roll(6) === 0) {
      hear(doc, [...updates], "others");
    }
  }
  return { updates, docs: members.map(({ doc }) => doc) };
}

export const at = (client: number, clock: number): Y.ID => Y.createID(client, clock);

export interface Place {
  /** The letter that it was written right behind, or right in front of. */
  left?: Y.ID;
  right?: Y.ID;
  /** What it is in, when it has no neighbours: a block, a text, or the whole Note. */
  parent?: Y.ID | "text";
  /** The attribute that it is a value of. */
  key?: string;
}

/** One piece of an update, by any client and at any place. */
export function piece(id: Y.ID, content: Y.Item["content"], { left, right, parent, key }: Place): Y.Item {
  return new Y.Item(
    id, null, left ?? null, null, right ?? null, (parent ?? null) as Y.ID | null, key ?? null, content,
  );
}

export const block = (): Y.ContentType => new Y.ContentType(new Y.XmlElement("block"));
export const text = (): Y.ContentType => new Y.ContentType(new Y.XmlText());
export const letters = (string: string): Y.ContentString => new Y.ContentString(string);
/** What an attribute is set to. */
export const value = (...values: unknown[]): Y.ContentAny => new Y.ContentAny(values);
export const mark = (name: string, value: unknown): Y.ContentFormat =>
  new Y.ContentFormat(name, value as string);

/**
 * Each kind of content that can hold a value, with one in `levels` lists and objects. Yjs
 * can't write these, because it calls itself for each level.
 */
export function nestedValues(levels: number): Y.Item["content"][] {
  const json = '{"a":['.repeat(levels / 2) + "1" + "]}".repeat(levels / 2);
  const writeValue = (encoder: Y.UpdateEncoderV1): void => {
    for (let level = 0; level < levels; level += 2) {
      encoder.writeInfo(118); // An object with one member, named "a".
      encoder.writeLen(1);
      encoder.writeString("a");
      encoder.writeInfo(117); // A list with one value.
      encoder.writeLen(1);
    }
    encoder.writeAny(1);
  };
  const written = (content: Y.Item["content"], write: (encoder: Y.UpdateEncoderV1) => void) =>
    Object.assign(content, { write });
  return [
    written(new Y.ContentAny([1]), (encoder) => {
      encoder.writeLen(1);
      writeValue(encoder);
    }),
    written(new Y.ContentDoc(new Y.Doc()), (encoder) => {
      encoder.writeString("a");
      writeValue(encoder);
    }),
    written(mark("bold", 1), (encoder) => {
      encoder.writeKey("bold");
      encoder.writeString(json);
    }),
    written(new Y.ContentEmbed(1 as never), (encoder) => encoder.writeString(json)),
    written(new Y.ContentJSON([1]), (encoder) => {
      encoder.writeLen(1);
      encoder.writeString(json);
    }),
  ];
}

/** An update with `pieces`, each client's in order, that also deletes so many letters from each of `deleted` on. */
export function updateOf(
  pieces: readonly Struct[],
  deleted: readonly (readonly [Y.ID, number])[] = [],
): Uint8Array {
  const structs = new Map<number, Struct[]>();
  pieces.forEach((struct) => append(structs, struct.id.client, struct));
  const deleteSet = Y.createDeleteSet();
  deleted.forEach(([{ client, clock }, len]) => append(deleteSet.clients, client, { clock, len }));
  // As Yjs does, the highest client first.
  return writeChanges({ structs: new Map([...structs].sort(([a], [b]) => b - a)), deleted: deleteSet });
}

/** A block with an empty text in it, by client 1. */
export const TEXT = at(1, 1);
export const emptyBlock = [piece(at(1, 0), block(), { parent: "text" }), piece(TEXT, text(), { parent: at(1, 0) })];

/** So many clients at one place that the editor sorts all that arrives with them. */
export const CROWD = 200;

/** A letter from each of `clients` editors, from `first` on, all at one place, or all in a new block. */
export function crowd(first: number, clients: number, place?: Place): Uint8Array {
  const own = at(first, 1);
  return updateOf([
    ...(place === undefined
      ? [piece(at(first, 0), block(), { parent: "text" }), piece(own, text(), { parent: at(first, 0) })]
      : []),
    ...Array.from({ length: clients }, (_, index) =>
      piece(at(first + 1 + index, 0), letters("a"), place ?? { parent: own }),
    ),
  ]);
}

/** So many updates like `update`, each with a few wrong bytes, that Yjs can still read. */
export function damaged(update: Uint8Array, count: number, roll: Roll): Uint8Array[] {
  const readable: Uint8Array[] = [];
  while (readable.length < count) {
    const bytes = [...update];
    for (let wrong = 0; wrong <= roll(3); wrong += 1) {
      // The last one is the start of a number that is too high for Yjs to count with.
      const inserted = [[], [roll(256)], [roll(12)], [255, 255, 255, 255, 255, 255, 255, 15]][roll(4)]!;
      bytes.splice(roll(bytes.length), roll(2), ...inserted);
    }
    try {
      Y.decodeUpdate(new Uint8Array(bytes));
      readable.push(new Uint8Array(bytes));
    } catch {
      // The server refuses this one.
    }
  }
  return readable;
}
