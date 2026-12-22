import type { BackupLock } from "./backup-run.mjs";
import type { BackupStatus } from "./backup-status.mjs";
import type { Destination } from "./destination-config.mjs";
import type { Logger, ResticSession } from "./restic.mjs";

export const GAVE_WAY: { readonly ok: false; readonly code: "gave_way"; readonly message: string };

export function watchForYieldRequest(backupDir: string): { signal: AbortSignal; requested: () => boolean; stop: () => void };

export function drill(options: {
  config: { backupDir: string; repoRoot: string };
  destination: Destination;
  openSession: (restoreDir: string) => ResticSession;
  signal: AbortSignal;
  logger: Logger;
}): Promise<{ ok: true; value: string } | { ok: false; code: string; message: string }>;

export function settleDrill(options: {
  lock: BackupLock;
  value: { ok: true; value: string } | { ok: false; code: string; message: string };
  backupDir: string;
  id: string;
  logger: Logger;
  post: (facts: { status: BackupStatus; drill: string }) => Promise<unknown>;
}): Promise<void>;
