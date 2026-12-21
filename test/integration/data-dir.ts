import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { pollUntil } from "../harness";

/** Returns all regular file paths under a directory. */
export function listDataDirFiles(rootDir: string): string[] {
  const files: string[] = [];
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) {
      continue;
    }
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const entryPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(entryPath);
      } else if (entry.isFile()) {
        files.push(entryPath);
      }
    }
  }
  return files;
}

/**
 * Searches every file under a stopped app's data directory for a raw secret.
 * Used by black-box tests to prove that tokens and passwords are never stored
 * in plaintext; it reads bytes only and does not inspect SQLite structure.
 */
export function findDataDirBytes(dataDir: string, needle: string): boolean {
  const target = Buffer.from(needle, "utf8");
  if (target.length === 0) {
    throw new Error("Refusing to search the data directory for an empty string.");
  }
  return listDataDirFiles(dataDir).some((file) => readFileSync(file).includes(target));
}

/**
 * Waits until none of `needles` is left in a running app's data directory.
 * Deleted objects leave the disk once their R2 delete grace has passed, so a
 * test that expects bytes to go sets `ATTACHMENT_R2_DELETE_GRACE_SECONDS` to a few
 * seconds and waits here instead of reading the directory at once.
 */
export async function waitForDataDirBytesGone(
  dataDir: string,
  needles: readonly string[],
  timeoutMs = 15_000,
): Promise<void> {
  await pollUntil(() => needles.every((needle) => !findDataDirBytes(dataDir, needle)) || undefined, {
    timeoutMs,
    intervalMs: 100,
    description: "deleted objects to leave the data directory after their grace",
  });
}

/** Environment for a test that waits for deleted objects to leave the disk: a one-second grace and sweep. */
export const SHORT_DELETE_GRACE_ENV = {
  ATTACHMENT_R2_DELETE_GRACE_SECONDS: "1",
  ATTACHMENT_CLEANUP_SWEEP_SECONDS: "1",
} as const;
