/**
 * Merging the saved updates of a Note into one.
 *
 * This only sorts and joins the pieces of text. It never works out their order, as loading
 * them into a `Y.Doc` would, so the work grows with the size of the updates and with nothing else.
 */
import * as Y from "yjs";

import {
  cut,
  emptied,
  endOf,
  readChanges,
  writeChanges,
  type Deleted,
  type NoteChanges,
  type Struct,
  type Structs,
} from "./note-changes";

type DeletedRanges = NonNullable<ReturnType<Deleted["clients"]["get"]>>;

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
function findsDeletedAround({ structs, deleted }: NoteChanges): (item: Y.Item) => boolean {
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

/** The same changes without the content of deleted text, and with its pieces joined where they fit. */
function tidied(changes: NoteChanges): NoteChanges {
  const { structs, deleted } = changes;
  const isInDeleted = findsDeletedAround(changes);
  const tidy = new Map<number, Struct[]>();
  for (const [client, list] of structs) {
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
    tidy.set(client, merged);
  }
  return { structs: tidy, deleted };
}

/** One update that gives the same text as all of `updates`, without the content of deleted text. */
export function mergeNoteUpdates(updates: readonly Uint8Array[]): Uint8Array {
  return writeChanges(tidied(readChanges(updates)));
}
