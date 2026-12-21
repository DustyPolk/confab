import type { Destination } from "./destination-config.mjs";
import type { ResticSession } from "./restic.mjs";

export function removeTree(target: string): void;
/** The disk blocks a tree uses, in bytes. */
export function diskUsage(target: string): number;
/** The disk space a new one-byte file takes in `dir`, in bytes: the filesystem's real allocation unit. */
export function probeAllocationUnit(dir: string): number;
export function removeStaleRemoteStaging(options: { backupDir: string; logger: { info(message: string): void } }): void;

export type FetchResult<T> = { ok: true; value: T } | { ok: false; code: string; message: string };

export function withFetchedSnapshot<T>(
  options: {
    openSession: (restoreDir: string) => ResticSession;
    destination: Destination;
    /** The snapshot id to fetch, or null for the newest the destination holds. */
    requestedId: string | null;
    backupDir: string;
    signal?: AbortSignal | null;
    logger: { info(message: string): void; warn(message: string): void; error(message: string): void };
    statfs?: (dir: string) => { bavail: number | bigint; bsize: number | bigint };
    probeTimeoutMs?: number;
    now?: () => number;
    /** How the download's disk use is measured, and how often (tests replace both). */
    measure?: (dir: string) => number;
    /** The staging directory's allocation unit in bytes; the limit counts the larger of it and statfs's block size. */
    allocationUnit?: (dir: string) => number;
    watchMs?: number;
  },
  body: (fetched: { snapshotDir: string; info: { kind: "nightly"; id: string }; manifest: unknown; resticSnapshot: string }) => Promise<T>,
): Promise<FetchResult<T>>;

export function listDestination(options: {
  openSession: (restoreDir: string | null) => ResticSession;
  destination: Destination;
  signal?: AbortSignal | null;
  write: (text: string) => void;
  probeTimeoutMs?: number;
  now?: () => number;
}): Promise<{ ok: true } | { ok: false; code: string; message: string }>;
