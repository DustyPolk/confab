import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

/**
 * An R2 object is deleted only by the Workspace Durable Object's maintenance
 * sweep, once its key has waited out the delete grace in a cleanup queue
 * (`drainCleanupQueueBatch` calling `deleteQueuedObjectKeys`). A delete
 * anywhere else could remove an object that a database snapshot still
 * references, and backups taken while chat runs rely on the grace to avoid
 * that.
 *
 * The type checker does most of the work: `Env.FILES` is `R2Bucket` without
 * `delete`, so `env.FILES.delete(k)`, `env.FILES["delete"](k)`,
 * `env.FILES.delete.call(...)` and `const { delete: d } = env.FILES` do not
 * compile, and `deleteQueuedObjectKeys` is the one place that casts `delete`
 * back. This scan is the second layer, for what a cast could still reach: it
 * looks for every way to name `delete` on an object in the Worker's source.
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

/** The source with comments blanked, so prose is not scanned. String literals stay, so `["delete"]` is found. */
function code(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "))
    .replace(/(^|[^:"'`\\])\/\/[^\n]*/g, (match, lead: string) => lead + " ".repeat(match.length - lead.length));
}

const sources = new Map(
  workerSources(WORKER_DIR)
    // workerd's generated runtime types, which declare R2Bucket itself.
    .filter((file) => path.basename(file) !== "worker-configuration.d.ts")
    .map((file) => [path.relative(WORKER_DIR, file), code(readFileSync(file, "utf8"))] as const),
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
      "bot-waits.ts": 1,
      "mail/send-gate.ts": 2,
      "realtime/recent-changes.ts": 2,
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

  it("types the bucket binding without delete, and names R2Bucket nowhere else", () => {
    expect(sources.get("env.ts")).toMatch(/\bFILES:\s*Omit<R2Bucket,\s*"delete">;/);
    expect(Object.fromEntries(filesMatching(/\bR2Bucket\b/g)), HOW_TO_FIX).toEqual({ "env.ts": 1 });
  });

  it("names delete as a string only where the bucket type hides it, the one cast restores it, and Message routes say what failed", () => {
    // A string "delete" is how bracket access (`bucket["delete"]`) and `Pick`/`Omit` casts reach the method.
    expect(Object.fromEntries(filesMatching(/["'`]delete["'`]/g)), HOW_TO_FIX).toEqual({
      // The binding's type, and the type that fails to compile if delete comes back.
      "env.ts": 2,
      "routes/messages.ts": 5,
      "storage/attachments.ts": 2,
    });
    const storage = sources.get("storage/attachments.ts")!;
    const cast = storage.search(/as unknown as Pick<AttachmentR2Bucket, "delete">/);
    const start = storage.indexOf("export async function deleteQueuedObjectKeys");
    expect(cast).toBeGreaterThan(start);
    expect(storage.slice(start, cast)).not.toMatch(/\n\}/);
    for (const [file, text] of sources) {
      expect(text, `${file} quotes "delete" inside brackets`).not.toMatch(/\[\s*["'`]delete["'`]\s*\]/);
    }
  });

  it("never reads delete off an object without calling it, or takes it apart into a variable", () => {
    // `.delete.call(...)`, `.delete.apply(...)`, `const d = bucket.delete`, `const { delete: d } = bucket`.
    expect(Object.fromEntries(filesMatching(/\.delete\b(?!\s*\()/g)), HOW_TO_FIX).toEqual({});
    expect(Object.fromEntries(filesMatching(/\bdelete\s*:/g)), HOW_TO_FIX).toEqual({});
  });
});
