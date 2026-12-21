// Type declarations for scripts/lib/init-destination.mjs.
import type { Destination } from "./destination-config.mjs";
import type { Logger, ResticRunner, ensureResticImage } from "./restic.mjs";

export function initDestination(options: {
  destination: Destination;
  image: string;
  backupDir: string;
  projectName: string;
  allowOtherInstall: boolean;
  logger: Logger;
  run?: ResticRunner;
  ensureImage?: typeof ensureResticImage;
}): Promise<void>;
