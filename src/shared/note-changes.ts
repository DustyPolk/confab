/**
 * The changes that the saved updates of a Note hold: reading them, and writing them again.
 *
 * An update comes from a Member's browser, and Yjs can write much more into one than the
 * editor does. What the editor never writes is left out here, where updates are read, so that
 * neither the server nor the browser of another Member has to expect it anywhere else.
 */
import * as Y from "yjs";

/** The document's blocks, as the editor stores them. */
export const NOTE_FIELD = "text";
export const BLOCK_NAME = "block";
/** What a block can have, and the type of its value. A test compares this with the editor's schema. */
export const BLOCK_ATTRIBUTES: ReadonlyMap<string, string> = new Map([
  ["type", "string"],
  ["indent", "number"],
  ["checked", "boolean"],
]);
/** The marks that text can have, each with the names of its own values. Those are all text. */
export const MARKS: ReadonlyMap<string, readonly string[]> = new Map([
  ["bold", []],
  ["italic", []],
  ["strike", []],
  ["code", []],
  ["link", ["href"]],
]);

/** What Yjs writes in front of a list and in front of an object. */
const LIST = 117;
const OBJECT = 118;

type Content = Y.Item["content"];
export type Struct = ReturnType<typeof Y.decodeUpdate>["structs"][number];
/** What was deleted from each client's text. */
export type Deleted = ReturnType<typeof Y.createDeleteSet>;

/** The structs of each client, in order and without overlaps. */
export type Structs = ReadonlyMap<number, readonly Struct[]>;

export interface NoteChanges {
  structs: Structs;
  deleted: Deleted;
}

export function append<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const values = map.get(key);
  if (values === undefined) {
    map.set(key, [value]);
  } else {
    values.push(value);
  }
}

export const endOf = ({ id, length }: Struct): number => id.clock + length;

/** The same item without what was in it. Others still find their place by it. */
export function emptied({ id, origin, rightOrigin, parent, parentSub, length }: Y.Item): Y.Item {
  return new Y.Item(
    id,
    null,
    origin,
    null,
    rightOrigin,
    parent,
    parentSub,
    new Y.ContentDeleted(length),
  );
}

/** Cuts text in two, `length` characters into it. */
export function cut(item: Y.Item, length: number): [Y.Item, Y.Item] {
  const { id, origin, rightOrigin, parent, parentSub, content } = item;
  const after = content.splice(length);
  return [
    new Y.Item(id, null, origin, null, rightOrigin, parent, parentSub, content),
    new Y.Item(
      Y.createID(id.client, id.clock + length),
      null,
      Y.createID(id.client, id.clock + length - 1),
      null,
      rightOrigin,
      parent,
      parentSub,
      after,
    ),
  ];
}

/** The part of a struct from `clock` on. */
export function from(struct: Struct, clock: number): Struct {
  const { client } = struct.id;
  if (clock <= struct.id.clock) {
    return struct;
  }
  return struct instanceof Y.Item
    ? cut(struct, clock - struct.id.clock)[1]
    : new Y.GC(Y.createID(client, clock), endOf(struct) - clock);
}

/**
 * Reads lists and objects of any depth. Yjs calls itself for each value in them, and how deep
 * that can go is different in each browser, so the server could save what a Member can't open.
 */
class Decoder extends Y.UpdateDecoderV1 {
  /** The editor writes no lists or objects, so nothing that is in them is kept. */
  override readAny(): unknown {
    const { restDecoder } = this;
    const isNested = (): boolean => {
      const type = restDecoder.arr[restDecoder.pos];
      return type === LIST || type === OBJECT;
    };
    if (!isNested()) {
      return super.readAny();
    }
    /** How many values are still to come in each list and object around the next one. */
    const around = [{ isObject: false, left: 1 }];
    for (let last = around[0]; last !== undefined; last = around.at(-1)) {
      if (last.left === 0) {
        around.pop();
        continue;
      }
      last.left -= 1;
      if (last.isObject) {
        this.readString();
      }
      if (isNested()) {
        around.push({ isObject: this.readInfo() === OBJECT, left: this.readLen() });
      } else {
        super.readAny();
      }
    }
    return {};
  }
}

/** A mark as the editor writes it, or null for one that it can't have written. */
function knownMark(mark: Y.ContentFormat): Y.ContentFormat | null {
  const { key, value } = mark;
  const names = MARKS.get(key);
  if (names === undefined) {
    return null;
  }
  if (value === null) {
    return mark; // The text behind it no longer has this mark.
  }
  const values = names.map((name) => [name, (value as Record<string, unknown>)[name]] as const);
  return values.every(([, each]) => typeof each === "string")
    ? new Y.ContentFormat(key, Object.fromEntries(values))
    : null;
}

/** Content as the editor writes it, or null for what it can't have written. */
function knownContent(content: Content): Content | null {
  if (content instanceof Y.ContentFormat) {
    return knownMark(content);
  }
  const type = content instanceof Y.ContentType ? content.type : null;
  const isKnown =
    content instanceof Y.ContentString ||
    content instanceof Y.ContentAny ||
    type instanceof Y.XmlText ||
    (type instanceof Y.XmlElement && type.nodeName === BLOCK_NAME);
  return isKnown ? content : null;
}

/** A struct without what the editor can't have written. */
function known(struct: Struct): Struct[] {
  if (!(struct instanceof Y.Item)) {
    return [struct];
  }
  if (struct.content instanceof Y.ContentAny && struct.length > 1) {
    // Undo can leave several values of an attribute in one item. The last one counts.
    const [before, last] = cut(struct, struct.length - 1);
    return [emptied(before), ...known(last)];
  }
  const content = knownContent(struct.content);
  if (content === null) {
    return [emptied(struct)];
  }
  struct.content = content;
  return [struct];
}

/** Whether these clocks are low enough for Yjs to count with. */
const isCountable = (clock: number, length: number): boolean =>
  Number.isSafeInteger(clock + length);

/** One client's structs by their clocks. What is there twice counts once. `Y.Skip` fills gaps. */
export function inOrder(structs: readonly Struct[]): Struct[] {
  const list = structs.filter(
    (struct) => !(struct instanceof Y.Skip) && isCountable(struct.id.clock, struct.length),
  );
  list.sort((a, b) => a.id.clock - b.id.clock);
  const ordered: Struct[] = [];
  let end = list[0]?.id.clock ?? 0;
  for (const struct of list) {
    const { client, clock } = struct.id;
    if (endOf(struct) <= end) {
      continue;
    }
    if (clock > end) {
      ordered.push(new Y.Skip(Y.createID(client, end), clock - end));
    }
    ordered.push(from(struct, end));
    end = endOf(struct);
  }
  return ordered;
}

/** What `updates` say together. Throws when one of them isn't a Yjs update. */
export function readChanges(updates: readonly Uint8Array[]): NoteChanges {
  const byClient = new Map<number, Struct[]>();
  const deleted = Y.createDeleteSet();
  for (const update of updates) {
    const { structs, ds } = Y.decodeUpdateV2(update, Decoder);
    for (const struct of structs) {
      known(struct).forEach((each) => append(byClient, struct.id.client, each));
    }
    for (const [client, ranges] of ds.clients) {
      for (const range of ranges) {
        if (isCountable(range.clock, range.len)) {
          append(deleted.clients, client, range);
        }
      }
    }
  }
  const structs = new Map<number, Struct[]>();
  // The highest client first: Yjs writes them that way, and counts on it when it merges updates.
  for (const [client, list] of [...byClient].sort(([a], [b]) => b - a)) {
    const ordered = inOrder(list);
    if (ordered.length > 0) {
      structs.set(client, ordered);
    }
  }
  return { structs, deleted: Y.mergeDeleteSets([deleted]) };
}

/** Yjs's own format: for each client its structs in order, then what was deleted. */
export function writeChanges({ structs, deleted }: NoteChanges): Uint8Array {
  const encoder = new Y.UpdateEncoderV1();
  encoder.writeLen(structs.size);
  for (const [client, list] of structs) {
    encoder.writeLen(list.length);
    encoder.writeClient(client);
    encoder.writeLen(list[0]!.id.clock);
    list.forEach((struct) => struct.write(encoder, 0));
  }
  encoder.writeLen(deleted.clients.size);
  for (const [client, ranges] of deleted.clients) {
    encoder.writeLen(client);
    encoder.writeLen(ranges.length);
    for (const { clock, len } of ranges) {
      encoder.writeDsClock(clock);
      encoder.writeDsLen(len);
    }
  }
  return encoder.toUint8Array();
}
