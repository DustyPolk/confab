/** Finds and restores the place where a Member was reading in a list of Messages. */
import type { ReadingPlace } from "./opened-conversations";

/** The first Message that is at least partly in view; null when there is none. */
export function findPlace(list: HTMLElement): ReadingPlace | null {
  const rows = list.querySelectorAll<HTMLElement>("li.message-item[data-message-sequence]");
  const top = list.getBoundingClientRect().top;
  let low = 0;
  let high = rows.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (rows[middle]!.getBoundingClientRect().bottom > top) {
      high = middle;
    } else {
      low = middle + 1;
    }
  }
  const row = rows[low];
  const messageId = row?.dataset.messageId;
  return row === undefined || messageId === undefined
    ? null
    : {
        messageId,
        sequence: Number(row.dataset.messageSequence),
        offset: row.getBoundingClientRect().top - top,
      };
}

/** Puts the Message back where it was. False when it is not in the list any more. */
export function scrollToPlace(list: HTMLElement, place: ReadingPlace): boolean {
  const row = list.querySelector<HTMLElement>(
    `li.message-item[data-message-id="${CSS.escape(place.messageId)}"]`,
  );
  if (row === null) {
    return false;
  }
  list.scrollTop += row.getBoundingClientRect().top - list.getBoundingClientRect().top - place.offset;
  return true;
}
