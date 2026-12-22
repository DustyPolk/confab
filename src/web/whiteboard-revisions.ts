/**
 * Excalidraw keeps a drawing order in each element's `index`. When two elements
 * share one, as when two Members draw at the same time, it gives one of them a
 * new index and counts that as an edit. Every open editor does so on its own, and
 * such an edit can win over a real one: a deleted shape came back that way.
 * The repair gives the same order everywhere, so nobody needs to hear about it.
 */
type Revisioned = { version: number; versionNonce: number; updated?: number };

/**
 * Runs `repair`, which may renumber elements in place, and gives every element
 * the revision it had before. Elements are matched by identity.
 */
export function withoutNewRevisions<T extends Revisioned, R>(
  elements: readonly T[],
  repair: () => R,
): R {
  const before = elements.map(({ version, versionNonce, updated }) => ({
    version,
    versionNonce,
    ...(updated === undefined ? {} : { updated }),
  }));
  try {
    return repair();
  } finally {
    elements.forEach((element, position) => Object.assign(element, before[position]));
  }
}
