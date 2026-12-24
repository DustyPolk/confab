/**
 * Merging the stored updates of a Note into one.
 *
 * This only sorts and joins the pieces of text. It never works out their order, as loading
 * them into a `Y.Doc` would, so the work grows with the size of the updates and with nothing else.
 */
import * as Y from "yjs";

type Struct = ReturnType<typeof Y.decodeUpdate>["structs"][number];
type DeletedRanges = ReadonlyArray<{ readonly clock: number; readonly len: number }>;

/** The structs of each client, in order and without overlaps. */
type Structs = ReadonlyMap<number, readonly Struct[]>;

const endOf = ({ id, length }: Struct): number => id.clock + length;

/** The same item without what was in it. Others still find their place by it. */
function emptied({ id, origin, rightOrigin, parent, parentSub, length }: Y.Item): Y.Item {
  return new Y.Item(id, null, origin, null, rightOrigin, parent, parentSub, new Y.ContentDeleted(length));
}

/** Cuts text in two, `length` characters into it. */
function cut(item: Y.Item, length: number): [Y.Item, Y.Item] {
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

/** The parts of `item`, with the deleted ones emptied. `ranges` start with the first that ends after its start. */
function withoutDeleted(item: Y.Item, ranges: DeletedRanges, first: number): Y.Item[] {
  const parts: Y.Item[] = [];
  let rest = item;
  for (let index = first; index < ranges.length; index += 1) {
    const start = ranges[index]!.clock;
    const end = start + ranges[index]!.len;
    if (start >= endOf(rest)) {
      break;
    }
    if (start <= rest.id.clock && end >= endOf(rest)) {
      return [...parts, emptied(rest)];
    }
    // Only text is ever deleted in part.
    if (!(rest.content instanceof Y.ContentString)) {
      break;
    }
    if (start > rest.id.clock) {
      const [kept, after] = cut(rest, start - rest.id.clock);
      parts.push(kept);
      rest = after;
    }
    if (end >= endOf(rest)) {
      return [...parts, emptied(rest)];
    }
    const [deleted, after] = cut(rest, end - rest.id.clock);
    parts.push(emptied(deleted));
    rest = after;
  }
  return [...parts, rest];
}

function find(structs: Structs, { client, clock }: Y.ID): Struct | null {
  const list = structs.get(client) ?? [];
  let low = 0;
  let high = list.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const struct = list[middle]!;
    if (clock < struct.id.clock) {
      high = middle - 1;
    } else if (clock >= endOf(struct)) {
      low = middle + 1;
    } else {
      return struct;
    }
  }
  return null;
}

/**
 * Whether an item is in a block that was deleted. Whoever deletes a block lists what they saw
 * in it, but not what someone else wrote there at that moment.
 *
 * Nothing here calls itself, and an item counts as kept while it is looked at, because an
 * update can claim to be nested without end or in itself.
 */
function findsDeletedAround(structs: Structs, deleted: ReturnType<typeof Y.createDeleteSet>): (item: Y.Item) => boolean {
  /** What holds an item: another item, a `GC` when that is gone, or null for the Note itself. */
  const holders = new Map<Y.Item, Struct | null>();
  const holderOf = (item: Y.Item): Struct | null => {
    const visited: Y.Item[] = [];
    let holder: Struct | null = null;
    for (let current = item; ; ) {
      const known = holders.get(current);
      if (known !== undefined) {
        holder = known;
        break;
      }
      holders.set(current, null);
      visited.push(current);
      const parent: unknown = current.parent;
      if (parent !== null) {
        holder = parent instanceof Y.ID ? find(structs, parent) : null;
        break;
      }
      // Only the first item at a place names its parent. The others name a neighbour.
      const neighbour = current.origin ?? current.rightOrigin;
      const next = neighbour === null ? null : find(structs, neighbour);
      if (!(next instanceof Y.Item)) {
        holder = next;
        break;
      }
      current = next;
    }
    visited.forEach((each) => holders.set(each, holder));
    return holder;
  };

  const answers = new Map<Y.Item, boolean>();
  return (item) => {
    const visited: Y.Item[] = [];
    let answer = false;
    for (let current = item; ; ) {
      const known = answers.get(current);
      if (known !== undefined) {
        answer = known;
        break;
      }
      answers.set(current, false);
      visited.push(current);
      const holder = holderOf(current);
      if (!(holder instanceof Y.Item)) {
        answer = holder instanceof Y.GC;
        break;
      }
      if (Y.isDeleted(deleted, holder.id)) {
        answer = true;
        break;
      }
      current = holder;
    }
    visited.forEach((each) => answers.set(each, answer));
    return answer;
  };
}

/** Adds `next` to the end of `last` when it was written right behind it, as Yjs does in a document. */
function join(last: Struct | undefined, next: Struct): boolean {
  if (last instanceof Y.GC && next instanceof Y.GC && endOf(last) === next.id.clock) {
    last.length += next.length;
    return true;
  }
  if (
    !(last instanceof Y.Item && next instanceof Y.Item) ||
    last.id.client !== next.id.client ||
    endOf(last) !== next.id.clock ||
    !Y.compareIDs(next.origin, last.lastId) ||
    !Y.compareIDs(last.rightOrigin, next.rightOrigin) ||
    !(
      (last.content instanceof Y.ContentString && next.content instanceof Y.ContentString) ||
      (last.content instanceof Y.ContentDeleted && next.content instanceof Y.ContentDeleted)
    )
  ) {
    return false;
  }
  (last.content as Y.ContentString).mergeWith(next.content as Y.ContentString);
  last.length += next.length;
  return true;
}

/** One update that gives the same text as all of `updates`, without the content of deleted text. */
export function mergeNoteUpdates(updates: readonly Uint8Array[]): Uint8Array {
  const { structs, ds } = Y.decodeUpdate(Y.mergeUpdates([...updates]));
  const deleted = Y.mergeDeleteSets([ds]);

  const byClient = new Map<number, Struct[]>();
  for (const struct of structs) {
    const list = byClient.get(struct.id.client);
    if (list === undefined) {
      byClient.set(struct.id.client, [struct]);
    } else {
      list.push(struct);
    }
  }

  const isInDeleted = findsDeletedAround(byClient, deleted);

  // Yjs's own format: for each client its structs in order, then what was deleted.
  const encoder = new Y.UpdateEncoderV1();
  encoder.writeLen(byClient.size);
  for (const [client, list] of byClient) {
    const ranges = deleted.clients.get(client) ?? [];
    let range = 0;
    const merged: Struct[] = [];
    for (const struct of list) {
      while (range < ranges.length && ranges[range]!.clock + ranges[range]!.len <= struct.id.clock) {
        range += 1;
      }
      const parts = !(struct instanceof Y.Item)
        ? [struct]
        : isInDeleted(struct)
          ? [new Y.GC(struct.id, struct.length)]
          : withoutDeleted(struct, ranges, range);
      for (const part of parts) {
        if (!join(merged.at(-1), part)) {
          merged.push(part);
        }
      }
    }
    encoder.writeLen(merged.length);
    encoder.writeClient(client);
    encoder.writeLen(merged[0]!.id.clock);
    merged.forEach((struct) => struct.write(encoder, 0));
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
