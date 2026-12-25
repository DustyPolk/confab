import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

/** More than a full integration run keeps in its data directories at once (about 80 MB). */
const NEEDED_BYTES = 128 * 1024 * 1024;

/**
 * Fails before any test runs when the temporary directory is full. Otherwise workerd starts, and then
 * unrelated tests fail with `SQLITE_IOERR_WRITE`. It writes a file, because the free space that the system
 * reports leaves out the quota that a tmpfs can have for each user.
 */
export async function requireTempSpace(directory: string = tmpdir(), bytes: number = NEEDED_BYTES): Promise<void> {
  const probe = path.join(directory, `confab-space-${process.pid}`);
  try {
    await writeFile(probe, Buffer.alloc(bytes));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOSPC" && code !== "EDQUOT") {
      throw error;
    }
    throw new Error(
      `${directory} has less than ${Math.round(bytes / 1024 / 1024)} MB left for the tests' data (${code}). ` +
        "It is often kept in memory, so what fills it also takes RAM: look for copies of the repository with " +
        `node_modules (du -xsh ${directory}/*). Free some space, or set TMPDIR to a directory on a disk.`,
    );
  } finally {
    await rm(probe, { force: true });
  }
}
