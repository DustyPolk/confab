import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { parseDestinations, type Destination } from "../../scripts/lib/destination-config.mjs";
import { diskUsage, probeAllocationUnit, removeStaleRemoteStaging, removeTree, withFetchedSnapshot } from "../../scripts/lib/remote-fetch.mjs";
import type { ResticCommand, ResticRunResult } from "../../scripts/lib/restic-commands.mjs";
import { expectedSnapshotFiles } from "../../scripts/lib/restic-commands.mjs";
import type { ResticSession } from "../../scripts/lib/restic.mjs";
import { drill } from "../../scripts/lib/restore-drill.mjs";
import { SHA_B, sampleManifest, type Json } from "./support/sample-manifest";

const IMAGE = `restic/restic:0.20.0@sha256:${"a".repeat(64)}`;
const ID = "nightly-2026-12-13";
const RESTIC_ID = "a".repeat(64);
const logLines: string[] = [];
const logger = { info: (m: string) => logLines.push(m), warn: (m: string) => logLines.push(m), error: (m: string) => logLines.push(m) };

const manifest = sampleManifest();
const manifestText = JSON.stringify(manifest, null, 2);
/** What a real manifest.json is on disk: the dump drops its trailing newline. */
const manifestBytes = Buffer.byteLength(manifestText) + 1;

function destination(): Destination {
  const parsed = parseDestinations(
    { CONFAB_DESTINATIONS: "OFFSITE", CONFAB_DEST_OFFSITE_REPOSITORY: "/mnt/nas/r", CONFAB_DEST_OFFSITE_PASSWORD_FILE: "/etc/confab/pw" },
    { defaultResticImage: IMAGE },
  );
  if (!parsed.ok) throw new Error(parsed.problems.join("; "));
  return parsed.settings.destinations[0] as Destination;
}

function subcommand(args: readonly string[]): string {
  let index = args.indexOf("--json") + 1;
  while (args[index] === "-o") index += 2;
  if (args[index] === "--no-lock") index += 1;
  return args[index] ?? "";
}

const filesOf = (fixture: Json): { path: string; size: number }[] => expectedSnapshotFiles(fixture as never, Buffer.byteLength(JSON.stringify(fixture, null, 2)) + 1);
const listingOf = (fixture: Json, extra: object[] = []) =>
  [...filesOf(fixture).map((file) => ({ type: "file", path: `/snapshot/${file.path}`, size: file.size })), ...extra].map((node) => JSON.stringify({ struct_type: "node", ...node }));
const goodListing = (extra: object[] = []) => listingOf(manifest, extra);
const goodCatalog = () => [JSON.stringify([{ id: RESTIC_ID, time: "2026-12-13T08:00:05Z", hostname: "confab", tags: ["confab", `confab-id:${ID}`] }])];

type Reply = {
  lines?: string[];
  exitCode?: number;
  stoppedBy?: ResticRunResult["stoppedBy"];
  hang?: boolean;
  takesMs?: number;
  /** Runs when the command does, with the restore directory: how a test makes the download write files. */
  effect?: (restoreDir: string) => void;
  /** What restic writes to stderr, given to a reader that reads it. */
  errorLines?: string[];
};

const RESTORE_SUMMARY = JSON.stringify({ message_type: "summary", total_files: 4, files_restored: 4, total_bytes: 3, bytes_restored: 3 });

/** Stages what a faithful `restic restore` of the manifest would write. */
function writeGoodTree(restoreDir: string, text = manifestText) {
  const root = path.join(restoreDir, "snapshot");
  fs.mkdirSync(path.join(root, "data"), { recursive: true });
  fs.mkdirSync(path.join(root, "config"), { recursive: true });
  fs.writeFileSync(path.join(root, "manifest.json"), `${text}\n`);
}

function harness(replies: Record<string, Reply> = {}, { free = 10 ** 12, signal = null as AbortSignal | null, clock = { now: 1_000_000 }, fixture = manifest } = {}) {
  const calls: { verb: string; args: readonly string[]; mountRestore: boolean }[] = [];
  let restoreDir = "";
  const text = JSON.stringify(fixture, null, 2);
  const defaults: Record<string, Reply> = {
    cat: {},
    snapshots: { lines: goodCatalog() },
    dump: { lines: text.split("\n") },
    ls: { lines: listingOf(fixture) },
    restore: { effect: (dir) => writeGoodTree(dir, text), lines: [RESTORE_SUMMARY] },
  };
  const openSession = (dir: string): ResticSession => {
    restoreDir = dir;
    return {
      destination: destination(),
      run: async (command: ResticCommand<unknown>, options: { mountRestore?: boolean; timeoutMs: number; signal?: AbortSignal | null }) => {
        const verb = subcommand(command.args);
        calls.push({ verb, args: command.args, mountRestore: options.mountRestore === true });
        const reply = { ...defaults[verb], ...replies[verb] };
        clock.now += reply.takesMs ?? 1000;
        const reader = command.reader();
        if (reply.hang === true) {
          reply.effect?.(restoreDir);
          await new Promise((resolve) => options.signal?.addEventListener("abort", resolve, { once: true }));
          return { result: { exitCode: 130, stoppedBy: "signal", failureHint: null }, value: reader.value() };
        }
        reply.effect?.(restoreDir);
        let stoppedBy: ResticRunResult["stoppedBy"] = reply.stoppedBy ?? null;
        for (const line of reply.lines ?? []) {
          if (reader.line(line) === false) {
            stoppedBy = "output_limit";
            break;
          }
        }
        for (const line of reply.errorLines ?? []) {
          (reader as { errorLine?: (text: string) => void }).errorLine?.(line);
        }
        const exitCode = stoppedBy === "output_limit" ? 130 : (reply.exitCode ?? 0);
        return { result: { exitCode, stoppedBy, failureHint: null }, value: reader.value() };
      },
    } as unknown as ResticSession;
  };
  return {
    calls,
    options: (backupDir: string) => ({
      openSession,
      destination: destination(),
      requestedId: ID,
      backupDir,
      signal,
      logger,
      statfs: () => ({ bavail: free, bsize: 1 }),
      now: () => clock.now,
    }),
  };
}

let backupDir = "";
const stagingLeft = () => fs.readdirSync(backupDir).filter((name) => name.startsWith(".staging-"));
beforeEach(() => {
  backupDir = fs.mkdtempSync(path.join(os.tmpdir(), "confab-remote-fetch-"));
  logLines.length = 0;
});
afterEach(() => {
  removeTree(backupDir);
});

async function fetchWith(replies: Record<string, Reply>, extra: { free?: number; signal?: AbortSignal | null } = {}, body: (fetched: { snapshotDir: string }) => Promise<unknown> = async () => "restored") {
  const h = harness(replies, extra);
  const result = await withFetchedSnapshot(h.options(backupDir), body);
  return { result, calls: h.calls.map((call) => call.verb) };
}

describe("withFetchedSnapshot", () => {
  it("probes, looks the snapshot up by both tags, dumps the manifest, lists, downloads, and hands the staged copy over", async () => {
    let seen: { snapshotDir: string; manifestText: string; stagingExisted: boolean } | null = null;
    const h = harness();
    const result = await withFetchedSnapshot(h.options(backupDir), async ({ snapshotDir }) => {
      seen = { snapshotDir, manifestText: fs.readFileSync(path.join(snapshotDir, "manifest.json"), "utf8"), stagingExisted: stagingLeft().length === 1 };
      return "restored";
    });
    expect(result).toEqual({ ok: true, value: "restored" });
    expect(h.calls.map((call) => call.verb)).toEqual(["cat", "snapshots", "dump", "ls", "restore"]);
    expect(h.calls.find((call) => call.verb === "snapshots")!.args.slice(-2)).toEqual(["--tag", `confab,confab-id:${ID}`]);
    expect(h.calls.map((call) => call.mountRestore)).toEqual([false, false, false, false, true]);
    expect(seen!.manifestText).toBe(`${manifestText}\n`);
    expect(seen!.stagingExisted).toBe(true);
    expect(stagingLeft()).toEqual([]);
  });

  it("with no id asked for, takes the newest snapshot in the destination and checks its own manifest id", async () => {
    const older = { id: "b".repeat(64), time: "2026-12-12T07:00:00Z", tags: ["confab", "confab-id:nightly-2026-12-12"] };
    const newer = { id: "c".repeat(64), time: "2026-12-13T09:00:00Z", tags: ["confab", `confab-id:${ID}`] };
    const h = harness({ snapshots: { lines: [JSON.stringify([older, newer])] } });
    let seen = "";
    const result = await withFetchedSnapshot({ ...h.options(backupDir), requestedId: null }, async ({ info }) => ((seen = info.id), "ok"));
    expect(result).toEqual({ ok: true, value: "ok" });
    expect(seen).toBe(ID);
    expect(h.calls.find((call) => call.verb === "snapshots")!.args.slice(-2)).toEqual(["--tag", "confab"]);
    expect(h.calls.find((call) => call.verb === "dump")!.args).toContain("c".repeat(64));
    const none = harness({ snapshots: { lines: ["[]"] } });
    expect(await withFetchedSnapshot({ ...none.options(backupDir), requestedId: null }, async () => "ok")).toMatchObject({ ok: false, code: "snapshot_not_found" });
    const wrongManifest = harness({ snapshots: { lines: [JSON.stringify([older])] } });
    expect(await withFetchedSnapshot({ ...wrongManifest.options(backupDir), requestedId: null }, async () => "ok")).toMatchObject({ ok: false, code: "manifest_invalid" });
    expect(stagingLeft()).toEqual([]);
  });

  it("refuses a weekly id before it runs anything or makes a directory, and says weekly snapshots are not uploaded", async () => {
    const h = harness();
    const result = await withFetchedSnapshot({ ...h.options(backupDir), requestedId: "weekly-2026-W50" }, async () => "restored");
    expect(result).toMatchObject({ ok: false, code: "weekly_not_uploaded" });
    expect(!result.ok && result.message).toContain("never uploaded");
    expect(h.calls).toEqual([]);
    expect(stagingLeft()).toEqual([]);
  });

  it("says so when no snapshot carries the tag, and downloads nothing", async () => {
    const { result, calls } = await fetchWith({ snapshots: { lines: ["[]"] } });
    expect(result).toMatchObject({ ok: false, code: "snapshot_not_found" });
    expect(calls).toEqual(["cat", "snapshots"]);
    expect(stagingLeft()).toEqual([]);
  });

  it("ignores a catalog entry whose tag is not the one asked for, even if restic returned it", async () => {
    const wrong = JSON.stringify([{ id: RESTIC_ID, time: "2026-12-13T08:00:05Z", tags: ["confab", "confab-id:nightly-2026-12-12"] }]);
    const { result, calls } = await fetchWith({ snapshots: { lines: [wrong] } });
    expect(result).toMatchObject({ ok: false, code: "snapshot_not_found" });
    expect(calls).toEqual(["cat", "snapshots"]);
  });

  it("uses the newest of several snapshots with the tag and warns about the rest by short restic id", async () => {
    const older = { id: "b".repeat(64), time: "2026-12-13T07:00:00Z", tags: ["confab", `confab-id:${ID}`] };
    const newer = { id: "c".repeat(64), time: "2026-12-13T09:00:00Z", tags: ["confab", `confab-id:${ID}`] };
    const h = harness({ snapshots: { lines: [JSON.stringify([older, newer])] } });
    await withFetchedSnapshot(h.options(backupDir), async () => "restored");
    expect(h.calls.find((call) => call.verb === "dump")!.args).toContain("c".repeat(64));
    expect(logLines.join("\n")).toContain("1 older snapshot(s)");
    expect(logLines.join("\n")).not.toContain("bbbbbbbb");
  });

  it("refuses a manifest that names a different id than the tag, before the disk check, listing, or download", async () => {
    const other = { ...sampleManifest(), id: "nightly-2026-12-12" };
    const { result, calls } = await fetchWith({ dump: { lines: JSON.stringify(other, null, 2).split("\n") } });
    expect(result).toMatchObject({ ok: false, code: "manifest_invalid" });
    expect(calls).toEqual(["cat", "snapshots", "dump"]);
    expect(stagingLeft()).toEqual([]);
  });

  it("refuses a manifest that is not JSON, and one that is invalid, without printing what is in it", async () => {
    const notJson = await fetchWith({ dump: { lines: ["<html>\u001b[31mnot a manifest"] } });
    expect(notJson.result).toMatchObject({ ok: false, code: "manifest_invalid" });
    const hostile = { ...sampleManifest(), data: { ...sampleManifest().data, files: [{ path: "../\u001b]0;pwned\u0007x", size: 1, sha256: "a".repeat(64) }] } };
    const invalid = await fetchWith({ dump: { lines: JSON.stringify(hostile).split("\n") } });
    expect(invalid.result).toMatchObject({ ok: false, code: "manifest_invalid" });
    const shown = !invalid.result.ok ? invalid.result.message : "";
    expect(shown).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f]/);
    expect(shown).not.toContain("pwned\u0007");
    expect(invalid.calls).toEqual(["cat", "snapshots", "dump"]);
  });

  it("stops reading a manifest past 1 MiB, and downloads nothing", async () => {
    const huge = ["{", ...Array.from({ length: 2000 }, () => `"k": "${"x".repeat(1000)}",`), "}"];
    const { result, calls } = await fetchWith({ dump: { lines: huge } });
    expect(result).toMatchObject({ ok: false, code: "download_failed" });
    expect(calls).toEqual(["cat", "snapshots", "dump"]);
    expect(stagingLeft()).toEqual([]);
  });

  it("refuses a manifest that claims more bytes than the disk has free, before listing or downloading", async () => {
    const total = expectedSnapshotFiles(manifest as never, manifestBytes).reduce((sum: number, file: { size: number }) => sum + file.size, 0);
    const exactlyEnough = Math.ceil(total * 1.1);
    const tight = await fetchWith({}, { free: exactlyEnough - 1 });
    expect(tight.result).toMatchObject({ ok: false, code: "not_enough_space" });
    expect(tight.calls).toEqual(["cat", "snapshots", "dump"]);
    expect(stagingLeft()).toEqual([]);
    const fits = await fetchWith({}, { free: exactlyEnough });
    expect(fits.result).toMatchObject({ ok: true });
  });

  it("refuses a listing with a file the manifest does not list, a link or device, or a different size, before downloading", async () => {
    for (const lines of [
      goodListing([{ type: "file", path: "/snapshot/data/extra", size: 1 }]),
      goodListing([{ type: "symlink", path: "/snapshot/data/link", size: 0 }]),
      goodListing().map((line) => line.replace(/"size":100\b/, '"size":101')),
      goodListing().slice(1),
    ]) {
      const { result, calls } = await fetchWith({ ls: { lines } });
      expect(result, lines.join()).toMatchObject({ ok: false, code: "listing_mismatch" });
      expect(calls).toEqual(["cat", "snapshots", "dump", "ls"]);
      expect(stagingLeft()).toEqual([]);
    }
  });

  it("takes the manifest file's own size from the listing, since the dump drops its line ending, and still checks every other file", async () => {
    const crlf = goodListing().map((line) => line.replace(`"size":${manifestBytes}`, `"size":${manifestBytes + 6}`));
    const accepted = await fetchWith({ ls: { lines: crlf }, restore: { effect: (dir) => writeGoodTree(dir, manifestText) } });
    expect(accepted.result).toMatchObject({ ok: true });
  });

  it("treats a restic download that exits non-zero as a failure, though files were written, and removes them", async () => {
    const { result } = await fetchWith({ restore: { exitCode: 1, effect: (dir) => writeGoodTree(dir) } });
    expect(result).toMatchObject({ ok: false, code: "download_failed" });
    expect(stagingLeft()).toEqual([]);
  });

  it("refuses a staged tree with an extra file, a link, or a missing part, and removes it", async () => {
    const trees: Record<string, (dir: string) => void> = {
      "extra file at the root": (dir) => (writeGoodTree(dir), fs.writeFileSync(path.join(dir, "evil"), "x")),
      "extra file beside the manifest": (dir) => (writeGoodTree(dir), fs.writeFileSync(path.join(dir, "snapshot", "extra"), "x")),
      "data is a link": (dir) => {
        writeGoodTree(dir);
        fs.rmSync(path.join(dir, "snapshot", "data"), { recursive: true });
        fs.symlinkSync("/etc", path.join(dir, "snapshot", "data"));
      },
      "manifest is a link": (dir) => {
        writeGoodTree(dir);
        fs.rmSync(path.join(dir, "snapshot", "manifest.json"));
        fs.symlinkSync("/etc/hostname", path.join(dir, "snapshot", "manifest.json"));
      },
      "no config": (dir) => (writeGoodTree(dir), fs.rmdirSync(path.join(dir, "snapshot", "config"))),
      "nothing written": () => {},
    };
    for (const [name, effect] of Object.entries(trees)) {
      const { result, calls } = await fetchWith({ restore: { effect } });
      expect(result, name).toMatchObject({ ok: false, code: "staging_invalid" });
      expect(calls.at(-1), name).toBe("restore");
      expect(stagingLeft(), name).toEqual([]);
    }
  });

  it("refuses a staged manifest that is not the one the dump returned", async () => {
    const changed = JSON.stringify({ ...sampleManifest(), backupDate: "2026-12-12" }, null, 2);
    const { result } = await fetchWith({ restore: { effect: (dir) => writeGoodTree(dir, changed) } });
    expect(result).toMatchObject({ ok: false, code: "staging_invalid" });
    expect(stagingLeft()).toEqual([]);
  });

  it("stops a step a signal interrupts, runs no later one, and removes the staging", async () => {
    const controller = new AbortController();
    const abort = () => void setImmediate(() => controller.abort("SIGTERM"));
    const { result, calls } = await fetchWith({ restore: { hang: true, effect: abort } }, { signal: controller.signal });
    expect(result).toMatchObject({ ok: false, code: "interrupted" });
    expect(calls.at(-1)).toBe("restore");
    expect(stagingLeft()).toEqual([]);
    const before = await fetchWith({}, { signal: AbortSignal.abort("SIGINT") });
    expect(before.result).toMatchObject({ ok: false, code: "interrupted" });
    expect(before.calls).toEqual([]);
  });

  it("does not hand the staged copy on when a signal arrived as the download finished", async () => {
    const controller = new AbortController();
    let ran = false;
    const { result } = await fetchWith(
      { restore: { effect: (dir) => (writeGoodTree(dir), controller.abort("SIGTERM")) } },
      { signal: controller.signal },
      async () => {
        ran = true;
        return "restored";
      },
    );
    expect(result).toMatchObject({ ok: false, code: "interrupted" });
    expect(ran).toBe(false);
    expect(stagingLeft()).toEqual([]);
  });

  it("stops when the destination's budget is used up, before the step that would run past it", async () => {
    const { result, calls } = await fetchWith({ snapshots: { takesMs: 3_600_000 } });
    expect(result).toMatchObject({ ok: false, code: "budget_exceeded" });
    expect(calls).toEqual(["cat", "snapshots"]);
    expect(stagingLeft()).toEqual([]);
  });

  it("maps a repository that cannot be opened to its own code", async () => {
    const { result, calls } = await fetchWith({ cat: { exitCode: 12 } });
    expect(result).toMatchObject({ ok: false, code: "wrong_password" });
    expect(calls).toEqual(["cat"]);
    expect(stagingLeft()).toEqual([]);
  });

  it("removes the staging when what runs on the staged copy throws", async () => {
    await expect(fetchWith({}, {}, async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(stagingLeft()).toEqual([]);
  });

  describe("a restore run as root with every capability dropped", () => {
    // What restic 0.20.0 printed restoring a uid-1000 snapshot as --user 0:0 --cap-drop ALL.
    const restoreError = (message: string, item = "/snapshot/x") => JSON.stringify({ message_type: "error", error: { message }, during: "restore", item });
    const ownership = (item: string) => restoreError(`lchown /restore${item}: operation not permitted`, item);
    const count = (n: number) => JSON.stringify({ message_type: "exit_error", code: 1, message: `Fatal: There were ${n} errors` });
    const restoreReply = (errorLines: string[]) => ({ exitCode: 1, errorLines, effect: (dir: string) => writeGoodTree(dir), lines: [RESTORE_SUMMARY] });

    it("is a download when every error restic reports is a file it could not chown", async () => {
      const h = harness({ restore: restoreReply([ownership("/snapshot/manifest.json"), ownership("/snapshot/data"), ownership("/snapshot"), ownership("/snapshot/data/r2/objects/résumé 1.pdf"), count(4)]) });
      expect(await withFetchedSnapshot(h.options(backupDir), async () => "ok")).toEqual({ ok: true, value: "ok" });
    });

    it.each([
      ["another error beside them", [ownership("/snapshot"), JSON.stringify({ message_type: "error", error: { message: "write /restore/snapshot/x: no space left on device" }, during: "restore", item: "/snapshot/x" }), count(2)]],
      ["a count that is not theirs", [ownership("/snapshot"), count(2)]],
      ["no final count", [ownership("/snapshot")]],
      ["a line that is not restic's JSON", [ownership("/snapshot"), "panic: runtime error", count(1)]],
      ["an ownership error outside the restore mount", [JSON.stringify({ message_type: "error", error: { message: "lchown /etc/passwd: operation not permitted" }, during: "restore", item: "/etc/passwd" }), count(1)]],
      ["no ownership error at all", [count(0)]],
      ["a newline inside the path", [ownership("/snapshot/a\nb"), count(1)]],
      ["an ownership error and another error on the next line of one message", [restoreError("lchown /restore/snapshot/a: operation not permitted\nwrite /restore/snapshot/b: operation not permitted"), count(1)]],
      ["a control character in the path", [ownership("/snapshot/a\u001b[31mb"), count(1)]],
      ["chmod instead of lchown", [restoreError("chmod /restore/snapshot/x: operation not permitted"), count(1)]],
      ["open instead of lchown", [restoreError("open /restore/snapshot/x: operation not permitted"), count(1)]],
      ["lchown failing for another reason", [restoreError("lchown /restore/snapshot/x: no such file or directory"), count(1)]],
      ["restic's ownership error as plain text", ["lchown /restore/snapshot/x: operation not permitted", count(1)]],
      ["restic's ownership error as a JSON string", [JSON.stringify("lchown /restore/snapshot/x: operation not permitted"), count(1)]],
    ])("is download_failed with %s", async (_name, lines) => {
      const h = harness({ restore: restoreReply(lines as string[]) });
      expect(await withFetchedSnapshot(h.options(backupDir), async () => "ok")).toMatchObject({ ok: false, code: "download_failed" });
      expect(stagingLeft()).toEqual([]);
    });

    it("is download_failed when restic printed no summary", async () => {
      const h = harness({ restore: { ...restoreReply([ownership("/snapshot"), count(1)]), lines: [] } });
      expect(await withFetchedSnapshot(h.options(backupDir), async () => "ok")).toMatchObject({ ok: false, code: "download_failed" });
    });
  });

  describe("a download that writes more than the manifest declares", () => {
    it("is stopped while it runs, refused, and removed", async () => {
      const h = harness({ restore: { hang: true, effect: (dir) => writeGoodTree(dir) } });
      const result = await withFetchedSnapshot({ ...h.options(backupDir), measure: () => 10 ** 15, watchMs: 5 }, async () => "ok");
      expect(result).toMatchObject({ ok: false, code: "staging_invalid" });
      expect((result as { message: string }).message).toMatch(/grew past \d+ bytes on disk/);
      expect(h.calls.at(-1)?.verb).toBe("restore");
      expect(stagingLeft()).toEqual([]);
    });

    it("is refused when it finished past the limit between two measurements", async () => {
      const h = harness();
      let measured = 0;
      const result = await withFetchedSnapshot({ ...h.options(backupDir), measure: () => (measured += 1) * 10 ** 15, watchMs: 60_000 }, async () => "ok");
      expect(result).toMatchObject({ ok: false, code: "staging_invalid" });
      expect(stagingLeft()).toEqual([]);
    });

    // statfs's block size and the probe's allocation unit: ZFS reports its recordsize as the block size; ext4 with 64 KiB bigalloc clusters reports 4 KiB blocks.
    it.each([
      ["ZFS", 131072, 512],
      ["ext4 with bigalloc", 4096, 65536],
    ])("on %s, allows two allocation units a file and 16384 more past the checked total, and not one byte more", async (_fs, bsize, probed) => {
      const files = filesOf(manifest);
      const needed = Math.ceil(files.reduce((sum, file) => sum + file.size, 0) * 1.1);
      const limit = needed + (files.length * 2 + 16384) * Math.max(bsize, probed);
      for (const [used, ok] of [[limit, true], [limit + 1, false]] as const) {
        const h = harness();
        const options = { ...h.options(backupDir), statfs: () => ({ bavail: 10 ** 15, bsize }), allocationUnit: () => probed, measure: () => used, watchMs: 60_000 };
        expect(await withFetchedSnapshot(options, async () => "ok"), `${used} bytes`).toMatchObject(ok ? { ok: true } : { ok: false, code: "staging_invalid" });
      }
    });

    it("passes a genuine Workspace of many small Attachments on 64 KiB clusters, and still stops one far past its declared size", async () => {
      const cluster = 65536;
      const many = sampleManifest();
      const attachments = Array.from({ length: 5000 }, (_, i) => ({ path: `r2/objects/${i % 100}/attachment-${i}`, size: 1024, sha256: SHA_B }));
      many.data.files = [...many.data.files, ...attachments];
      many.data.fileCount = many.data.files.length;
      many.data.totalBytes = many.data.files.reduce((sum: number, file: { size: number }) => sum + file.size, 0);
      const files = filesOf(many).map((file) => `snapshot/${file.path}`);
      const directories = new Set(files.flatMap((file) => file.split("/").slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join("/"))));
      const genuine = (files.length + directories.size + 1) * cluster;
      for (const [used, ok] of [[genuine, true], [genuine + 2 * 1024 ** 3, false]] as const) {
        const h = harness({}, { fixture: many });
        const options = { ...h.options(backupDir), statfs: () => ({ bavail: 10 ** 15, bsize: 4096 }), allocationUnit: () => cluster, measure: () => used, watchMs: 60_000 };
        expect(await withFetchedSnapshot(options, async () => "ok"), `${used} bytes`).toMatchObject(ok ? { ok: true } : { ok: false, code: "staging_invalid" });
      }
    });

    it("probes the allocation unit with a one-byte file it removes again", () => {
      const reference = path.join(backupDir, "reference");
      const fd = fs.openSync(reference, "w");
      fs.writeSync(fd, "x");
      fs.fsyncSync(fd);
      const expected = fs.fstatSync(fd).blocks * 512;
      fs.closeSync(fd);
      expect(expected).toBeGreaterThan(0);
      expect(probeAllocationUnit(backupDir)).toBe(expected);
      expect(fs.readdirSync(backupDir)).toEqual(["reference"]);
    });

    it("measures the disk blocks a tree uses", () => {
      const dir = path.join(backupDir, "measured");
      fs.mkdirSync(path.join(dir, "sub"), { recursive: true });
      fs.writeFileSync(path.join(dir, "sub", "f"), Buffer.alloc(1024 * 1024, 1));
      expect(diskUsage(dir)).toBeGreaterThanOrEqual(1024 * 1024);
      expect(diskUsage(path.join(backupDir, "missing"))).toBe(0);
    });
  });

  it("asks restic for no repository lock on every read, so a prune is never held up", async () => {
    const h = harness();
    await withFetchedSnapshot(h.options(backupDir), async () => "ok");
    for (const call of h.calls) {
      expect(call.args, call.verb).toContain("--no-lock");
    }
  });

  it("removes a staging tree whose directories restic restored with no permissions", async () => {
    const locked = (dir: string) => {
      writeGoodTree(dir);
      fs.mkdirSync(path.join(dir, "snapshot", "data", "locked", "deeper"), { recursive: true });
      fs.writeFileSync(path.join(dir, "snapshot", "data", "locked", "deeper", "f"), "x");
      fs.chmodSync(path.join(dir, "snapshot", "data", "locked", "deeper"), 0o000);
      fs.chmodSync(path.join(dir, "snapshot", "data", "locked"), 0o000);
    };
    const { result } = await fetchWith({ restore: { effect: locked } }, {}, async () => "restored");
    expect(result).toMatchObject({ ok: true });
    expect(stagingLeft()).toEqual([]);
  });
});

describe("removeStaleRemoteStaging", () => {
  it("removes downloads an interrupted run left, locked ones included, and nothing else", () => {
    const stale = path.join(backupDir, ".staging-remote-nightly-2026-12-13-1-x-y");
    fs.mkdirSync(path.join(stale, "snapshot", "data"), { recursive: true });
    fs.chmodSync(path.join(stale, "snapshot", "data"), 0o000);
    const other = path.join(backupDir, ".staging-nightly-2026-12-14-1-x-y");
    fs.mkdirSync(other);
    const keep = path.join(backupDir, "nightly");
    fs.mkdirSync(keep);
    removeStaleRemoteStaging({ backupDir, logger });
    expect(fs.readdirSync(backupDir).sort()).toEqual([".staging-nightly-2026-12-14-1-x-y", "nightly"]);
  });
});

describe("the restore drill's checks", () => {
  it("stop before the next file of the checksum pass once the drill's signal aborts", async () => {
    const stop = new AbortController();
    const writeFiles = (dir: string) => {
      writeGoodTree(dir);
      for (const file of filesOf(manifest)) {
        const target = path.join(dir, "snapshot", file.path);
        if (!fs.existsSync(target)) {
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, Buffer.alloc(file.size));
        }
      }
    };
    const h = harness({ restore: { effect: writeFiles, lines: [RESTORE_SUMMARY] } });
    // A stop signal that arrives once the snapshot is selected, as SIGTERM from systemd would.
    const stopping = { ...logger, info: (m: string) => (logLines.push(m), m.startsWith("Selected ") && stop.abort("SIGTERM")) };
    const result = await drill({
      config: { backupDir, repoRoot: backupDir },
      destination: destination(),
      openSession: h.options(backupDir).openSession,
      signal: stop.signal,
      logger: stopping,
    });
    expect(result).toMatchObject({ ok: false, code: "interrupted" });
    expect((result as { message: string }).message).toContain("Stopped before the check finished");
    expect(stagingLeft()).toEqual([]);
  });
});
