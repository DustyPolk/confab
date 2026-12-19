/** DOM-reading gesture helpers; kept apart from gestures.ts so that file stays unit-testable without a DOM. */

const EDITABLE_SELECTOR =
  'input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]';

/** True for elements whose own native context menu must survive (spellcheck, paste). */
export function isEditableTarget(target: Element): boolean {
  return target.closest(EDITABLE_SELECTOR) !== null;
}

/** True when a non-empty text selection overlaps the target element. */
export function selectionOverlaps(target: Element): boolean {
  const selection = window.getSelection();
  if (selection === null || selection.isCollapsed || selection.toString().length === 0) {
    return false;
  }
  return selection.containsNode(target, true);
}
