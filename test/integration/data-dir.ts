import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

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
