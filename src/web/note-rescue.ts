/**
 * Keeps text that would vanish because someone else removed the block around it.
 *
 * Yjs merges edits inside a block, but a block that one Member deletes, or
 * joins to the one above, takes along whatever another Member was writing in it
 * at that moment. An update lists every character that its author deleted, so
 * characters that go without being listed are ones the author never saw. The
 * Member who wrote them puts them back as a block of their own.
 */
import * as Y from "yjs";

/** The document's blocks, as the editor stores them. */
export const NOTE_FIELD = "text";
export const BLOCK_NAME = "block";

export function noteBlocks(doc: Y.Doc): Y.XmlFragment {
  return doc.getXmlFragment(NOTE_FIELD);
}

/** The block that holds `item`, or null when it is not text of a block. */
function blockOf(doc: Y.Doc, item: Y.Item): Y.XmlElement | null {
  const text = item.parent;
  const block = text instanceof Y.XmlText ? text.parent : null;
  return block instanceof Y.XmlElement && block.parent === noteBlocks(doc) ? block : null;
}

/** The part of a deleted item's text that the update's author did not delete. */
function unseenText(item: Y.Item, deletedByAuthor: ReturnType<typeof Y.createDeleteSet>): string {
  if (!(item.content instanceof Y.ContentString)) {
    return "";
  }
  const { client, clock } = item.id;
  return Array.from({ length: item.length }, (_, offset) =>
    Y.isDeleted(deletedByAuthor, Y.createID(client, clock + offset))
      ? ""
      : (item.content as Y.ContentString).str.charAt(offset),
  ).join("");
}

/** Where a block goes that takes the place of `removed`. */
function indexAfter(blocks: Y.XmlFragment, removed: Y.XmlElement): number {
  const order = blocks.toArray();
  for (let left = removed._item?.left ?? null; left !== null; left = left.left) {
    if (!left.deleted && left.content instanceof Y.ContentType) {
      return order.indexOf(left.content.type as Y.XmlElement) + 1;
    }
  }
  return 0;
}

/**
 * Applies an update from the server with `origin`. Text written in this tab
 * that would be lost comes back in a second change, made as if typed here.
 */
export function applyUpdateKeepingText(doc: Y.Doc, update: Uint8Array, origin: unknown): void {
  const lost = new Map<Y.XmlElement, string>();
  const collect = (transaction: Y.Transaction): void => {
    const own = transaction.deleteSet.clients.get(doc.clientID);
    if (transaction.origin !== origin || own === undefined) {
      return;
    }
    const deletedByAuthor = Y.decodeUpdate(update).ds;
    const items = new Map<Y.XmlText, Map<Y.Item, string>>();
    Y.iterateDeletedStructs(transaction, transaction.deleteSet, (struct) => {
      if (!(struct instanceof Y.Item) || struct.id.client !== doc.clientID) {
        return;
      }
      const block = blockOf(doc, struct);
      const text = unseenText(struct, deletedByAuthor);
      if (block?._item?.deleted === true && text !== "") {
        const parent = struct.parent as Y.XmlText;
        items.set(parent, (items.get(parent) ?? new Map<Y.Item, string>()).set(struct, text));
      }
    });
    for (const [parent, texts] of items) {
      // In reading order, which is not the order the characters were typed in.
      let joined = "";
      for (let item = parent._start; item !== null; item = item.right) {
        joined += texts.get(item) ?? "";
      }
      const block = parent.parent as Y.XmlElement;
      lost.set(block, (lost.get(block) ?? "") + joined);
    }
  };

  // Runs before Yjs discards the content of what was deleted.
  doc.on("afterTransaction", collect);
  try {
    Y.applyUpdate(doc, update, origin);
  } finally {
    doc.off("afterTransaction", collect);
  }

  const kept = [...lost].filter(([, text]) => text.trim() !== "");
  if (kept.length > 0) {
    doc.transact(() => {
      const blocks = noteBlocks(doc);
      for (const [removed, text] of kept) {
        const block = new Y.XmlElement(BLOCK_NAME);
        block.insert(0, [new Y.XmlText(text)]);
        blocks.insert(indexAfter(blocks, removed), [block]);
      }
    });
  }
}
