import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

/**
 * An R2 object is deleted only by the Workspace Durable Object's maintenance
 * sweep, once its key has waited out the delete grace in a cleanup queue
 * (`drainCleanupQueueBatch` calling `deleteQueuedObjectKeys`). A delete
 * anywhere else could remove an object that a database snapshot still
 * references, and backups taken while chat runs rely on the grace to avoid
 * that. No type or lint rule can say "this call is the only delete" in
 * TypeScript, so this test scans the Worker's source for the ways to delete.
 */

const WORKER_DIR = path.resolve(__dirname, "../../src/worker");

function workerSources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return workerSources(full);
    }
    return entry.name.endsWith(".ts") ? [full] : [];
  });
}

/** The source with comments and string literals' contents blanked, so prose and messages are not scanned. */
function code(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "))
    .replace(/(^|[^:"'`\\])\/\/[^\n]*/g, (match, lead: string) => lead + " ".repeat(match.length - lead.length));
}

const sources = new Map(
  workerSources(WORKER_DIR).map((file) => [path.relative(WORKER_DIR, file), code(readFileSync(file, "utf8"))] as const),
);

function filesMatching(pattern: RegExp): Map<string, number> {
  const found = new Map<string, number>();
  for (const [file, text] of sources) {
    const count = [...text.matchAll(pattern)].length;
    if (count > 0) {
      found.set(file, count);
    }
  }
  return found;
}

const HOW_TO_FIX =
  "An R2 object must not be deleted directly. Queue its key (attachment_cleanup or avatar_cleanup, in the same transaction that removes its last reference); the maintenance sweep deletes it once the delete grace has passed. If this is a Map or Set, add it to the list in this test.";

describe("deleting R2 objects", () => {
  it("has exactly one delete call on a bucket, inside deleteQueuedObjectKeys", () => {
    // `.delete(` is also how a Map or Set removes an entry; those files are listed with their counts.
    expect(Object.fromEntries(filesMatching(/\.delete\s*\(/g)), HOW_TO_FIX).toEqual({
      "mail/send-gate.ts": 2,
      "storage/attachments.ts": 1,
    });
    const storage = sources.get("storage/attachments.ts")!;
    const deleteCall = storage.search(/\.delete\s*\(/);
    const start = storage.indexOf("export async function deleteQueuedObjectKeys");
    expect(start).toBeGreaterThan(-1);
    expect(deleteCall).toBeGreaterThan(start);
    expect(storage.slice(start, deleteCall)).not.toMatch(/\n\}/);
  });

  it("lets only the maintenance sweep call deleteQueuedObjectKeys", () => {
    expect(Object.fromEntries(filesMatching(/\bdeleteQueuedObjectKeys\b/g)), HOW_TO_FIX).toEqual({
      "storage/attachments.ts": 1,
      "workspace.ts": 2,
    });
  });

  it("gives no other function a bucket it may delete from", () => {
    expect(Object.fromEntries(filesMatching(/Pick<[^>]*["']delete["']/g)), HOW_TO_FIX).toEqual({
      "storage/attachments.ts": 1,
    });
  });
});
