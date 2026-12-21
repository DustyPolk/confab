export class OnlineFailure extends Error {
  code: string;
  details: Record<string, unknown>;
  constructor(code: string, message: string, details?: Record<string, unknown>);
}
export const LOCKING_FILE_SYSTEMS: readonly string[];
export const SCRATCH_DIRECTORY: string;
export function fileSystemTypeOf(target: string, mountInfoText: string): string | null;
export function objectFileName(bucket: string, key: string): string;
export function inspectDataDirectory(input: { dataDir: string; sqliteDir: string; r2Dir: string; reservedNames: string[] }): string[];
export function takeOnlineSnapshot(input: {
  dataDir: string;
  outDir: string;
  sqliteDir: string;
  r2Dir: string;
  r2Bucket: string;
  reservedNames?: string[];
  knownContractVersions: number[];
  budgetSeconds: number;
  requireLockingFileSystem?: boolean;
  clock?: { wall: () => Date; mono: () => number };
}): any;
export function runChecks(file: string): void;
export function assertLockingFileSystem(type: string | null): void;
