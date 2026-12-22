import type { BackupLock } from "./backup-run.mjs";
import type { Destination } from "./destination-config.mjs";
import type { Logger, ResticRunner, ResticSession, ensureResticImage } from "./restic.mjs";

export interface RemoteRefusal {
  ok: false;
  code: string;
  message: string;
}

export function runForDestination<T>(
  options: {
    config: { backupDir: string; repoRoot: string; projectOverride: string | null; composeFile: string };
    id: string;
    purpose: string;
    logger: Logger;
    lock?: boolean;
    notice?: string | (() => string);
    settle?: (outcome: { lock: BackupLock; value: T | RemoteRefusal; signal: AbortSignal }) => void | Promise<void>;
    stop?: AbortSignal | null;
    env?: Record<string, string | undefined>;
    deps?: {
      locateRoots?: (config: never) => { dataMount: { hostPath: string } | null; extraRoots: string[] };
      ensureImage?: typeof ensureResticImage;
      run?: ResticRunner;
    };
  },
  body: (context: {
    destination: Destination;
    openSession: (restoreDir: string | null) => ResticSession;
    signal: AbortSignal;
    lock: BackupLock | null;
  }) => Promise<T>,
): Promise<{ value: T | RemoteRefusal; interruptedBy: string | null }>;
