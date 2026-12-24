export interface Sources {
  /** The text of CHANGELOG.md. */
  changelog: string;
  /** The text of src/worker/app.ts. */
  app: string;
}
export function newFeatures(before: Sources, after: Sources): string[];
export function statedReason(description: string): string | null;
export function verdict(change: { before: Sources; after: Sources; probeDiff: string; description: string }): {
  ok: boolean;
  message: string;
};
