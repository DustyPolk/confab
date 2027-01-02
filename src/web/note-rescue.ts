/**
 * Keeps text that would vanish because someone else removed the block around it.
 *
 * Yjs merges edits inside a block, but a block that one Member deletes, or
 * joins to the one above, takes along whatever another Member was writing in it
 * at that moment. An update lists every character that its author deleted, so
 * characters that go without being listed are ones the author never saw. The
 * Member who wrote them puts them back as a block of their own.
 *
 * What counts is the update that removed the block. Later ones can list its text
 * as well, because their authors got it when its block was gone already.
 */
import * as Y from "yjs";

import { BLOCK_NAME, append, readChanges, type Deleted } from "../shared/note-changes";
import { addUpdates, noteBlocks } from "./note-updates";

/** The items in a container, from left to right. */
function* itemsIn(container: Y.Item["content"] | Y.XmlFragment): Generator<Y.Item> {
  const type = container instanceof Y.ContentType ? container.type : container;
  let item = type instanceof Y.AbstractType ? type._start : null;
  for (; item !== null; item = item.right) {
    yield item;
  }
}

/**
 * For each of the first `length` characters that a client wrote, the first of the updates
 * that lists it as deleted. Their number when none does.
 */
function firstToList(deletions: readonly Deleted[], client: number, length: number): Uint32Array {
  const first = new Uint32Array(length).fill(deletions.length);
  // From the last one back, so that the first one stays.
  for (let index = deletions.length - 1; index >= 0; index -= 1) {
    for (const { clock, len } of deletions[index]!.clients.get(client) ?? []) {
      first.fill(index, clock, clock + len);
    }
  }
  return first;
}

/** The part of an item's text that was not listed when its block was removed, nor before that. */
function unseenText({ id, content }: Y.Item, listedBy: Uint32Array, removedBy: number): string {
  const text = content instanceof Y.ContentString ? content.str : "";
  return text
    .split("")
    .filter((_, offset) => listedBy[id.clock + offset]! > removedBy)
    .join("");
}

/**
 * Adds updates from the server with `origin`. Text written in this tab that
 * would be lost comes back in a second change, made as if typed here.
 */
export function addUpdatesKeepingText(
  doc: Y.Doc,
  updates: readonly Uint8Array[],
  origin: unknown,
): void {
  /** Blocks with such text, by the one that they go below. Null for the top. */
  const kept = new Map<Y.Item | null, Y.XmlElement[]>();
  const collect = ({ origin: cause, deleteSet, beforeState }: Y.Transaction): void => {
    if (cause !== origin || !deleteSet.clients.has(doc.clientID)) {
      return;
    }
    const deletions = updates.map((update) => readChanges([update]).deleted);
    const listedBy = firstToList(deletions, doc.clientID, beforeState.get(doc.clientID) ?? 0);
    let above: Y.Item | null = null;
    for (const block of itemsIn(noteBlocks(doc))) {
      if (!block.deleted) {
        above = block;
        continue;
      }
      const own = [...itemsIn(block.content)]
        .flatMap(({ content }) => [...itemsIn(content)])
        .filter(({ id }) => id.client === doc.clientID && Y.isDeleted(deleteSet, id));
      if (own.length === 0) {
        continue;
      }
      const removedBy = deletions.findIndex((deleted) => Y.isDeleted(deleted, block.id));
      const text = own.map((item) => unseenText(item, listedBy, removedBy)).join("");
      if (text.trim() !== "") {
        const added = new Y.XmlElement(BLOCK_NAME);
        added.insert(0, [new Y.XmlText(text)]);
        append(kept, above, added);
      }
    }
  };

  // Runs before Yjs discards the content of what was deleted.
  doc.on("afterTransaction", collect);
  try {
    addUpdates(doc, updates, origin);
  } finally {
    doc.off("afterTransaction", collect);
  }

  if (kept.size > 0) {
    doc.transact(() => {
      kept.forEach((blocks, above) => noteBlocks(doc).insertAfter(above, blocks));
    });
  }
}
