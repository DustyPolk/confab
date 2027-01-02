/**
 * Adding saved updates to the document of a Note.
 *
 * `Y.applyUpdate` finds the place of each item by walking past every other item that claims
 * the same place. This sorts those items instead, so the time grows with the size of the Note
 * and with nothing else, whoever wrote the updates.
 *
 * The text is the one that Yjs gives, except that it never depends on the order in which
 * updates arrive. With Yjs it can, after someone undoes a change.
 */
import * as Y from "yjs";

import {
  BLOCK_ATTRIBUTES,
  NOTE_FIELD,
  append,
  cut,
  emptied,
  endOf,
  readChanges,
  type Struct,
} from "../shared/note-changes";
import { mergeNoteUpdates } from "../shared/note-merge";
import { Heap } from "./heap";
import { Waiting } from "./note-waiting";

/** Up to this many, one at a time, as Yjs does it, is faster than one pass over everything. */
const FEW = 16;
/** So many items a call always walks past before it sorts a list. */
const MAX_STEPS = 10_000;

type Store = Y.Doc["store"];
type Stored = Y.Item | Y.GC;
type Container = Y.AbstractType<any>;
/** New items by their list: what is in a container (null), or the values of one attribute. */
type Lists = Map<Container, Map<string | null, Y.Item[]>>;
/** The clocks at which to cut the items of each client. Once sorted, the lowest is the last one. */
type Cuts = Map<number, number[]>;

export function noteBlocks(doc: Y.Doc): Y.XmlFragment {
  return doc.getXmlFragment(NOTE_FIELD);
}

/** Where to cut, so that the neighbours that an item was written between end and start there. */
function cutAround(cuts: Cuts, { origin: left, rightOrigin: right }: Y.Item): void {
  if (left !== null) {
    append(cuts, left.client, left.clock + 1);
  }
  if (right !== null) {
    append(cuts, right.client, right.clock);
  }
}

/**
 * `list` with its items cut in two at each of `clocks`, the lowest of which is the last one.
 * Takes those clocks away, so that a later part of the same list can go on with the others.
 */
function cutAt<T extends Struct>(
  list: readonly T[],
  clocks: number[],
  split: (item: Y.Item, length: number) => [Y.Item, Y.Item],
): Array<T | Y.Item> {
  const parts: Array<T | Y.Item> = [];
  for (const struct of list) {
    const end = endOf(struct);
    let rest: T | Y.Item = struct;
    while ((clocks.at(-1) ?? end) < end) {
      const length = clocks.pop()! - rest.id.clock;
      if (rest instanceof Y.Item && length > 0) {
        const [left, right] = split(rest, length);
        parts.push(left);
        rest = right;
      }
    }
    parts.push(rest);
  }
  return parts;
}

/** Cuts stored items. */
function cutStored(transaction: Y.Transaction, cuts: Cuts): void {
  const { store } = transaction.doc;
  for (const [client, clocks] of cuts) {
    clocks.sort((a, b) => b - a);
    const list = store.clients.get(client);
    if (list === undefined) {
      continue;
    }
    if (clocks.length <= FEW) {
      const state = Y.getState(store, client);
      while ((clocks.at(-1) ?? state) < state) {
        Y.getItemCleanStart(transaction, Y.createID(client, clocks.pop()!));
      }
      continue;
    }
    const parts = cutAt(list, clocks, (item, length) => {
      // Yjs exports its own way to cut an item only as a part of looking one up in a store.
      const pair = [item];
      Y.getItemCleanEnd(
        transaction,
        { clients: new Map([[client, pair]]), pendingStructs: null, pendingDs: null },
        Y.createID(client, item.id.clock + length - 1),
      );
      return pair as [Y.Item, Y.Item];
    });
    store.clients.set(client, parts);
  }
}

/** Whether an item holds what has this id. */
function isIn({ id: { client, clock }, length }: Stored, id: Y.ID): boolean {
  return id.client === client && id.clock >= clock && id.clock < clock + length;
}

/** Whether the editor can show an item where it is. */
function isKnown(doc: Y.Doc, { parent, parentSub, content }: Y.Item): boolean {
  if (parentSub !== null) {
    return (
      content instanceof Y.ContentAny && typeof content.arr[0] === BLOCK_ATTRIBUTES.get(parentSub)
    );
  }
  const type = content instanceof Y.ContentType ? content.type : null;
  if (parent === noteBlocks(doc)) {
    return type instanceof Y.XmlElement;
  }
  if (parent instanceof Y.XmlElement) {
    return type instanceof Y.XmlText;
  }
  return content instanceof Y.ContentString || content instanceof Y.ContentFormat;
}

/** What a new item between `left` and `right` is in, or null when it is nowhere. */
function containerOf(
  doc: Y.Doc,
  item: Y.Item,
  left: Stored | null,
  right: Stored | null,
): Container | null {
  if (left instanceof Y.GC || right instanceof Y.GC) {
    return null;
  }
  const neighbour = left ?? right;
  if (neighbour !== null) {
    const { parent, parentSub } = neighbour;
    const isBetween = right === null || (right.parent === parent && right.parentSub === parentSub);
    item.parentSub = parentSub;
    return isBetween ? (parent as Container) : null;
  }
  if (item.parent instanceof Y.ID) {
    const { content } = Y.getItem(doc.store, item.parent);
    return content instanceof Y.ContentType ? content.type : null;
  }
  return (item.parent as unknown) === NOTE_FIELD ? noteBlocks(doc) : null;
}

/** Gives a new item its neighbours and its container. What is in none becomes a `GC`. */
function settle(doc: Y.Doc, item: Y.Item): Stored {
  const left = item.origin === null ? null : Y.getItem(doc.store, item.origin);
  const right = item.rightOrigin === null ? null : Y.getItem(doc.store, item.rightOrigin);
  const container = containerOf(doc, item, left, right);
  if (container === null) {
    return new Y.GC(item.id, item.length);
  }
  item.parent = container;
  const settled = isKnown(doc, item) ? item : emptied(item);
  settled.left = left;
  settled.right = right;
  return settled;
}

/** How many items a call has walked past to find places, and how many at once. */
interface Walks {
  steps: number;
  longest: number;
}

/**
 * Gives a new item its neighbours, when others are between the two that it was written between.
 * Returns false when sorting the whole list takes less time by now, and when it is one of
 * several values of an attribute, because only the last of those is at hand.
 *
 * Of the items that were written right behind the same one, that of the higher client goes
 * further right. But an item stays left of the one that it was written in front of.
 */
function findPlace(store: Store, item: Y.Item, walks: Walks): boolean {
  const { left, right, parentSub } = item;
  const container = item.parent as Container;
  const isBetween =
    left !== null
      ? left.right === right
      : right !== null
        ? right.left === null
        : (parentSub === null ? container._start : container._map.get(parentSub)) == null;
  if (isBetween) {
    return true;
  }
  if (parentSub !== null) {
    return false;
  }
  const next = left === null ? container._start : left.right;
  let place = left;
  let isPassed = false;
  let steps = 0;
  /** The items walked past, from the first time that one was not written right behind the last. */
  let passed: Set<Stored> | null = null;
  const isBehindPassed = (other: Y.Item): boolean => {
    if (other.origin === null || other === next) {
      return false;
    }
    if (isIn(other.left!, other.origin)) {
      return true;
    }
    if (passed === null) {
      passed = new Set();
      for (let each = next; each !== other; each = each!.right) {
        passed.add(each!);
      }
    }
    return passed.has(Y.getItem(store, other.origin));
  };
  for (let other = next; other !== null; other = other.right) {
    if (Y.compareIDs(other.origin, item.origin)) {
      if (other === right) {
        break;
      }
      isPassed = other.id.client < item.id.client;
    } else if (!isBehindPassed(other)) {
      break;
    }
    steps += 1;
    walks.steps += 1;
    walks.longest = Math.max(walks.longest, steps);
    if (walks.steps > MAX_STEPS + FEW * walks.longest) {
      return false;
    }
    (passed as Set<Stored> | null)?.add(other);
    place = isPassed ? other : place;
  }
  item.left = place;
  item.right = place === null ? container._start : place.right;
  return true;
}

/** Stores structs. Returns the items whose place has to be found by sorting a whole list. */
function store(transaction: Y.Transaction, runs: Struct[][], cuts: Cuts): Lists {
  const { doc } = transaction;
  const unplaced: Lists = new Map();
  const walks: Walks = { steps: 0, longest: 0 };
  for (const run of runs) {
    const { client } = run[0]!.id;
    for (const struct of cutAt(run, cuts.get(client) ?? [], cut)) {
      const settled = struct instanceof Y.Item ? settle(doc, struct) : struct;
      if (!(settled instanceof Y.Item)) {
        settled.integrate(transaction, 0);
        continue;
      }
      const container = settled.parent as Container;
      const lists = unplaced.get(container);
      if (lists?.has(settled.parentSub) !== true && findPlace(doc.store, settled, walks)) {
        settled.integrate(transaction, 0);
      } else {
        append<number, Stored>(doc.store.clients, client, settled);
        settled.content.integrate(transaction, settled);
        unplaced.set(container, lists ?? new Map<string | null, Y.Item[]>());
        append(unplaced.get(container)!, settled.parentSub, settled);
      }
    }
  }
  return unplaced;
}

/**
 * Sorts items that were all written right behind the same one, from right to left.
 *
 * An item that was written right in front of another one of them stays left of it. Of those
 * that can come next, Yjs takes the one of the highest client.
 */
function sortNeighbours(doc: Y.Doc, items: Y.Item[]): Y.Item[] {
  if (items.length === 1) {
    return items;
  }
  const all = new Set<Stored>(items);
  const inFrontOf = new Map<Stored, Y.Item[]>();
  const free = new Heap<Y.Item>(
    ({ id: a }, { id: b }) => a.client > b.client || (a.client === b.client && a.clock < b.clock),
  );
  for (const item of items) {
    const right = item.rightOrigin === null ? null : Y.getItem(doc.store, item.rightOrigin);
    if (right !== null && all.has(right)) {
      append(inFrontOf, right, item);
    } else {
      free.add(item);
    }
  }
  const sorted: Y.Item[] = [];
  for (let item = free.take(); item !== undefined; item = free.take()) {
    sorted.push(item);
    inFrontOf.get(item)?.forEach((each) => free.add(each));
  }
  return sorted;
}

/** Sorts all items of one list the way Yjs does, from left to right. */
function sortList(doc: Y.Doc, items: readonly Y.Item[]): Y.Item[] {
  const behind = new Map<Stored | null, Y.Item[]>();
  for (const item of items) {
    append(behind, item.origin === null ? null : Y.getItem(doc.store, item.origin), item);
  }
  const sorted: Y.Item[] = [];
  const next = sortNeighbours(doc, behind.get(null) ?? []);
  for (let item = next.pop(); item !== undefined; item = next.pop()) {
    sorted.push(item);
    const followers = behind.get(item);
    if (followers !== undefined) {
      sortNeighbours(doc, followers).forEach((each) => next.push(each));
    }
  }
  return sorted;
}

/** The items of a list that already have their place. */
function placed(container: Container, key: string | null): Y.Item[] {
  const items: Y.Item[] = [];
  if (key === null) {
    for (let item = container._start; item !== null; item = item.right) {
      items.push(item);
    }
  } else {
    for (let item = container._map.get(key) ?? null; item !== null; item = item.left) {
      items.push(item);
    }
  }
  return items;
}

/** Puts new items at their places in a list. */
function place(
  transaction: Y.Transaction,
  container: Container,
  key: string | null,
  added: Y.Item[],
): void {
  const { doc, beforeState, changed } = transaction;
  const items = sortList(doc, [...placed(container, key), ...added]);
  items.forEach((item, index) => {
    item.left = items[index - 1] ?? null;
    item.right = items[index + 1] ?? null;
  });
  if (key === null) {
    container._start = items[0] ?? null;
    for (const item of added) {
      container._length += item.countable && !item.deleted ? item.length : 0;
    }
  } else {
    container._map.set(key, items.at(-1)!);
  }
  const holder = container._item;
  const wasThere = ({ id }: Y.Item): boolean => id.clock < (beforeState.get(id.client) ?? 0);
  if (holder === null || (!holder.deleted && wasThere(holder))) {
    changed.set(container, (changed.get(container) ?? new Set()).add(key));
  }
  // Only the last value of an attribute counts, and a deleted container takes along what is in it.
  for (const item of holder?.deleted === true ? added : key === null ? [] : items.slice(0, -1)) {
    item.delete(transaction);
  }
}

/** Joins the neighbours among one client's structs that fit together, in one pass. */
function rejoin(store: Store, client: number): void {
  const joined: Stored[] = [];
  for (const struct of store.clients.get(client)!) {
    const last = joined.at(-1);
    if (
      last === undefined ||
      last.deleted !== struct.deleted ||
      last.constructor !== struct.constructor ||
      !last.mergeWith(struct as Y.Item & Y.GC)
    ) {
      joined.push(struct);
    } else if (struct instanceof Y.Item && struct.parentSub !== null) {
      const values = (struct.parent as Container)._map;
      if (values.get(struct.parentSub) === struct) {
        values.set(struct.parentSub, last as Y.Item);
      }
    }
  }
  store.clients.set(client, joined);
}

/**
 * Tidies up after a change, before Yjs does. Yjs joins what was cut or deleted one struct at a
 * time. It also looks for marks that lost their text, all over again for every piece of deleted
 * text. Those marks change nothing, and whoever deletes text removes its marks already.
 */
function tidyUp(transaction: Y.Transaction): void {
  const { doc, deleteSet, beforeState, afterState } = transaction;
  transaction._needFormattingCleanup = false;

  /** How many structs of each client may fit together with their neighbours now. */
  const counts = new Map<number, number>();
  const count = (client: number, added: number): void => {
    counts.set(client, (counts.get(client) ?? 0) + added);
  };
  Y.iterateDeletedStructs(transaction, deleteSet, (struct) => {
    if (struct instanceof Y.Item && !struct.keep && doc.gcFilter(struct)) {
      struct.gc(doc.store, false);
    }
    count(struct.id.client, 1);
  });
  transaction._mergeStructs.forEach(({ id }) => count(id.client, 1));
  for (const [client, state] of afterState) {
    const before = beforeState.get(client) ?? 0;
    if (state > before) {
      const structs = doc.store.clients.get(client)!;
      count(client, structs.length - Y.findIndexSS(structs, before));
    }
  }
  for (const [client, changed] of counts) {
    if (changed > FEW) {
      rejoin(doc.store, client);
    }
  }
}

/**
 * Leaves one event for a change of many blocks. Yjs works out for each event where its block
 * is, by counting the blocks before it. The editor only asks which ones changed.
 */
function reportAtOnce(transaction: Y.Transaction): void {
  const { doc, changed, changedParentTypes } = transaction;
  changed.forEach((keys, type) => type._callObserver(transaction, keys));
  changedParentTypes.forEach((events) => events.splice(0));
  changed.clear();
  changed.set(noteBlocks(doc) as Container, new Set([null]));
}

/** The stored structs of one client from a clock that one starts at up to another. */
function* between(doc: Y.Doc, client: number, start: number, end: number): Generator<Stored> {
  const structs = doc.store.clients.get(client)!;
  let index = Y.findIndexSS(structs, start);
  for (; index < structs.length && structs[index]!.id.clock < end; index += 1) {
    yield structs[index]!;
  }
}

/** What still waits for something else, for each document. */
const waitingIn = new WeakMap<Y.Doc, Waiting>();

/** Everything in a document, also what still waits, as one update. */
export function everythingIn(doc: Y.Doc): Uint8Array {
  const waiting = waitingIn.get(doc);
  return mergeNoteUpdates([
    Y.encodeStateAsUpdate(doc),
    ...(waiting === undefined ? [] : [waiting.write()]),
  ]);
}

/** Adds updates to a document. What refers to something that isn't there yet waits for it. */
export function addUpdates(doc: Y.Doc, updates: readonly Uint8Array[], origin?: unknown): void {
  // Yjs replaces the container of the blocks the first time it is asked for, so that is now.
  noteBlocks(doc);
  const waiting = waitingIn.get(doc) ?? new Waiting();
  waitingIn.set(doc, waiting);
  const add = (transaction: Y.Transaction): void => {
    const tidy = (ended: Y.Transaction): void => {
      // Another one ends first when this runs while the document reports a change.
      if (ended === transaction) {
        doc.off("afterTransaction", tidy);
        tidyUp(transaction);
      }
    };
    doc.on("afterTransaction", tidy);

    const { runs, deleted } = waiting.take(doc, readChanges(updates));
    const cuts: Cuts = new Map();
    for (const run of runs) {
      for (const struct of run) {
        if (struct instanceof Y.Item) {
          cutAround(cuts, struct);
        }
      }
    }
    for (const [client, ranges] of deleted.clients) {
      for (const { clock, len } of ranges) {
        append(cuts, client, clock);
        append(cuts, client, clock + len);
      }
    }
    cutStored(transaction, cuts);
    const unplaced = store(transaction, runs, cuts);

    const inTheWay: Cuts = new Map();
    unplaced.forEach((lists, container) =>
      lists.forEach((_, key) =>
        placed(container, key).forEach((item) => cutAround(inTheWay, item)),
      ),
    );
    cutStored(transaction, inTheWay);
    unplaced.forEach((lists, container) =>
      lists.forEach((added, key) => place(transaction, container, key, added)),
    );
    for (const [client, ranges] of deleted.clients) {
      for (const { clock, len } of ranges) {
        for (const struct of between(doc, client, clock, clock + len)) {
          struct.delete(transaction);
        }
      }
    }
    if (transaction.changed.size > FEW) {
      reportAtOnce(transaction);
    }
  };
  Y.transact(doc, add, origin, false);
}
