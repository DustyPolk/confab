import type { ResticSnapshotEntry } from "./restic-commands.mjs";

export const CONFAB_ID_TAG_PREFIX: "confab-id:";
export const SPACE_MARGIN: number;
export const MAX_PRINTED: number;
export function sanitizeText(value: unknown, max?: number): string;
export function sanitizeBlock(text: unknown, options?: { maxLines?: number; maxLine?: number }): string;
export function printableProblems(problems: readonly string[]): string[];
export function idFromTags(tags: readonly string[]): string | null;
export interface CatalogRow {
  id: string;
  time: string | null;
  resticId: string;
  host: string | null;
  resticSnapshot: string;
}
export function describeCatalog(entries: readonly ResticSnapshotEntry[]): { snapshots: CatalogRow[]; skipped: number };
export type SelectResult =
  | { ok: true; chosen: { resticSnapshot: string; time: string | null }; others: string[] }
  | { ok: false; code: string; message: string };
export function selectSnapshot(entries: readonly ResticSnapshotEntry[], requestedId: string): SelectResult;
export function newestSnapshot(entries: readonly ResticSnapshotEntry[]): CatalogRow | null;
export function requiredBytes(expectedFiles: readonly { size: number }[]): number | null;
export function spaceVerdict(options: { needed: number | null; free: number }): { ok: true } | { ok: false; needed: number | null; free: number };
export interface StagedEntry {
  name: string;
  type: "file" | "dir" | "other";
}
export function checkStagedLayout(options: { root: readonly StagedEntry[]; snapshot: readonly StagedEntry[] }): { ok: boolean; problems: string[] };
export const MAX_LISTED: number;
export function formatCatalog(destinationId: string, catalog: { snapshots: readonly CatalogRow[]; skipped: number }): string;
