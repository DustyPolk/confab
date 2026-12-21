import { describe, expect, it } from "vitest";

import { parseDestinations, type Destination } from "../../scripts/lib/destination-config.mjs";
import {
  buildDockerRunArgs,
  classifyFailureText,
  compareSnapshotListing,
  expectedSnapshotFiles,
  failureCodeForRestic,
  MANIFEST_DUMP_LIMIT_BYTES,
  resticCommands,
  resticTime,
  type ResticRunResult,
} from "../../scripts/lib/restic-commands.mjs";

const IMAGE = `restic/restic:0.20.0@sha256:${"a".repeat(64)}`;

function destination(extra: Record<string, string> = {}, base?: Record<string, string>): Destination {
  const parsed = parseDestinations(
    base ?? {
      CONFAB_DESTINATIONS: "OFFSITE",
      CONFAB_DEST_OFFSITE_REPOSITORY: "s3:https://s3.example.com/confab-backups/prod",
      CONFAB_DEST_OFFSITE_PASSWORD_FILE: "/etc/confab/dest-offsite.password",
      CONFAB_DEST_OFFSITE_CREDENTIALS_FILE: "/etc/confab/dest-offsite.credentials",
      ...extra,
    },
    { defaultResticImage: IMAGE },
  );
  if (!parsed.ok) {
    throw new Error(parsed.problems.join("; "));
  }
  return parsed.settings.destinations[0] as Destination;
}

const only = destination;
const nas = () => destination({}, { CONFAB_DESTINATIONS: "NAS", CONFAB_DEST_NAS_REPOSITORY: "/mnt/nas/r", CONFAB_DEST_NAS_PASSWORD_FILE: "/etc/pw" });

function read<T>(command: { reader: () => { line(text: string): void | boolean; value(): T | null } }, lines: string[]): T | null {
  const reader = command.reader();
  for (const line of lines) {
    reader.line(line);
  }
  return reader.value();
}

describe("restic argument lists", () => {
  const identity = {
    projectName: "confab",
    snapshotId: "nightly-2026-12-13",
    schemaVersion: 1,
    mode: "quiesced" as const,
    createdAt: "2026-12-13T03:00:07.123Z",
  };

  it("fixes the host, path, tags, and time of a backup", () => {
    const { args, stage } = resticCommands.backup(only(), identity);
    expect(stage).toBe("backup");
    expect(args.slice(args.indexOf("backup"))).toEqual([
      "backup", "--host", "confab-confab", "--time", "2026-12-13 03:00:07",
      "--tag", "confab", "--tag", "confab-id:nightly-2026-12-13", "--tag", "confab-schema:1", "--tag", "confab-mode:quiesced",
      "/snapshot",
    ]);
    expect(args).toContain("--json");
  });

  it("passes the repository as the container sees it and options as -o", () => {
    const remote = resticCommands.probe(only({ CONFAB_DEST_OFFSITE_OPTIONS: "s3.region=eu-central-003" })).args;
    expect(remote.slice(0, 4)).toEqual(["--repo", "s3:https://s3.example.com/confab-backups/prod", "--password-file", "/run/secrets/restic-password"]);
    expect(remote).toContain("s3.region=eu-central-003");
    expect(resticCommands.init(nas()).args.slice(0, 2)).toEqual(["--repo", "/repo"]);
  });

  it("refuses an identity that could carry an option", () => {
    expect(() => resticCommands.backup(only(), { ...identity, snapshotId: "nightly-2026-12-13 --tag x" })).toThrow();
    expect(() => resticCommands.backup(only(), { ...identity, projectName: "Bad Name" })).toThrow();
    expect(() => resticCommands.backup(only(), { ...identity, createdAt: "never" })).toThrow();
    expect(() => resticCommands.list(only(), { resticSnapshot: "latest --x" })).toThrow();
  });

  it("builds retention flags from the keep counts, and prunes only on the prune weekday", () => {
    const destination = only({ CONFAB_DEST_OFFSITE_KEEP_DAILY: "1", CONFAB_DEST_OFFSITE_KEEP_WEEKLY: "2", CONFAB_DEST_OFFSITE_KEEP_MONTHLY: "3" });
    const { args } = resticCommands.forget(destination, { projectName: "confab", weekday: 3 });
    expect(args.slice(args.indexOf("forget"))).toEqual([
      "forget", "--host", "confab-confab", "--tag", "confab", "--keep-daily", "1", "--keep-weekly", "2", "--keep-monthly", "3",
    ]);
    expect(resticCommands.forget(destination, { projectName: "confab", weekday: 7 }).args).toContain("--prune");
    expect(resticCommands.forget(only({ CONFAB_DEST_OFFSITE_PRUNE_WEEKDAY: "wednesday" }), { projectName: "confab", weekday: 3 }).args).toContain("--prune");
  });

  it("checks a subset of the data by percent", () => {
    expect(resticCommands.check(only({ CONFAB_DEST_OFFSITE_VERIFY_PERCENT: "12" })).args).toContain("--read-data-subset=12%");
  });

  it("converts the creation time to UTC", () => {
    expect(resticTime("2026-12-13T23:59:59.999+02:00")).toBe("2026-12-13 21:59:59");
  });

  it("refuses a creation time that is not a date", () => {
    expect(() => resticTime("never")).toThrow("Invalid snapshot creation time.");
  });
});

describe("docker run line", () => {
  const base = {
    image: IMAGE,
    name: "confab-restic-test",
    uid: 1000,
    gid: 1000,
    cacheDir: "/var/backups/confab/.restic-cache/OFFSITE",
    snapshotDir: "/var/backups/confab/nightly/nightly-2026-12-13",
  };

  it("hardens the container and keeps secrets out of argv", () => {
    const destination = only();
    const args = buildDockerRunArgs(destination, { ...base, resticArgs: resticCommands.probe(destination).args, credentialKeys: ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"] });
    expect(args.join(" ")).toContain("--read-only --cap-drop ALL --security-opt no-new-privileges");
    expect(args).toContain("--tmpfs");
    expect(args.slice(args.indexOf("--user"), args.indexOf("--user") + 2)).toEqual(["--user", "1000:1000"]);
    expect(args.slice(args.indexOf("--network"), args.indexOf("--network") + 2)).toEqual(["--network", "bridge"]);
    expect(args).not.toContain("--env-file");
    expect(args.join(" ")).toContain("-e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY --entrypoint");
    expect(args).toContain("type=bind,source=/etc/confab/dest-offsite.password,target=/run/secrets/restic-password,readonly");
    expect(args).toContain("type=bind,source=/var/backups/confab/nightly/nightly-2026-12-13,target=/snapshot,readonly");
    expect(args.slice(args.indexOf("--pull"), args.indexOf("--pull") + 2)).toEqual(["--pull", "never"]);
    expect(args[args.indexOf("--entrypoint") + 1]).toBe("/usr/bin/restic");
    expect(args[args.indexOf("--entrypoint") + 2]).toBe(IMAGE);
    expect(args.some((arg) => /^[A-Z][A-Z0-9_]*=.{6,}/.test(arg.replace(/^(TZ|HOME)=.*/, "")))).toBe(false);
  });

  it("mounts a gs: repository's service-account key read-only and points restic at it", () => {
    const destination = only({ CONFAB_DEST_OFFSITE_REPOSITORY: "gs:confab-backups:/prod", CONFAB_DEST_OFFSITE_CREDENTIALS_FILE: "", CONFAB_DEST_OFFSITE_GOOGLE_CREDENTIALS_FILE: "/etc/confab/gcs.json" });
    const args = buildDockerRunArgs(destination, { ...base, resticArgs: resticCommands.probe(destination).args });
    expect(args).toContain("type=bind,source=/etc/confab/gcs.json,target=/run/secrets/google-credentials.json,readonly");
    expect(args.join(" ")).toContain("-e GOOGLE_APPLICATION_CREDENTIALS=/run/secrets/google-credentials.json");
    expect(args.indexOf("GOOGLE_APPLICATION_CREDENTIALS=/run/secrets/google-credentials.json")).toBeLessThan(args.indexOf("--entrypoint"));
    expect(buildDockerRunArgs(only(), { ...base, resticArgs: [] }).join(" ")).not.toContain("GOOGLE_APPLICATION_CREDENTIALS");
  });

  it("runs a local repository with no network and the path mounted", () => {
    const destination = nas();
    const args = buildDockerRunArgs(destination, { ...base, resticArgs: resticCommands.init(destination).args });
    expect(args.slice(args.indexOf("--network"), args.indexOf("--network") + 2)).toEqual(["--network", "none"]);
    expect(args).toContain("type=bind,source=/mnt/nas/r,target=/repo");
    expect(args).not.toContain("--env-file");
    expect(args).not.toContain("AWS_ACCESS_KEY_ID");
  });

  it("never joins a Compose network", () => {
    const destination = only();
    const args = buildDockerRunArgs(destination, { ...base, resticArgs: [] });
    expect(args.join(" ")).not.toMatch(/--network (?!bridge|none)/);
  });

  it("refuses a credential name that is not on the allowlist", () => {
    expect(() => buildDockerRunArgs(only(), { ...base, resticArgs: [], credentialKeys: ["LD_PRELOAD"] })).toThrow();
  });

  it("refuses a mount path that could add mount options", () => {
    const destination = only();
    expect(() => buildDockerRunArgs(destination, { ...base, cacheDir: "/x,source=/etc", resticArgs: [] })).toThrow();
    expect(() => buildDockerRunArgs(destination, { ...base, cacheDir: "relative", resticArgs: [] })).toThrow();
  });
});

describe("restic results", () => {
  const result = (overrides: Partial<ResticRunResult>): ResticRunResult => ({
    exitCode: 1,
    stoppedBy: null,
    failureHint: null,
    ...overrides,
  });

  it("maps the exit codes restic 0.20.0 documents and returns", () => {
    expect(failureCodeForRestic(result({ exitCode: 12 }), "probe")).toBe("wrong_password");
    expect(failureCodeForRestic(result({ exitCode: 11 }), "backup")).toBe("repository_locked");
    expect(failureCodeForRestic(result({ exitCode: 10 }), "probe")).toBe("repository_unreachable");
    expect(failureCodeForRestic(result({ exitCode: 10 }), "backup")).toBe("repository_unreachable");
  });

  it("maps a timed-out run by what restic said while retrying", () => {
    expect(failureCodeForRestic(result({ exitCode: null, stoppedBy: "timeout", failureHint: "auth" }), "probe")).toBe("auth_failed");
    expect(failureCodeForRestic(result({ exitCode: null, stoppedBy: "timeout", failureHint: "network" }), "probe")).toBe("repository_unreachable");
    expect(failureCodeForRestic(result({ exitCode: null, stoppedBy: "timeout" }), "probe")).toBe("repository_unreachable");
    expect(failureCodeForRestic(result({ exitCode: null, stoppedBy: "timeout", failureHint: "network" }), "backup")).toBe("repository_unreachable");
  });

  it("maps a failure after the probe by the step that ran", () => {
    expect(failureCodeForRestic(result({ exitCode: 1 }), "backup")).toBe("upload_failed");
    expect(failureCodeForRestic(result({ exitCode: 3 }), "backup")).toBe("upload_failed");
    expect(failureCodeForRestic(result({ exitCode: 1 }), "verify")).toBe("verify_failed");
    expect(failureCodeForRestic(result({ exitCode: 1 }), "retention")).toBe("retention_failed");
    expect(failureCodeForRestic(result({ exitCode: 1 }), "setup")).toBe("unknown");
    expect(failureCodeForRestic(result({ exitCode: 1, failureHint: "auth" }), "backup")).toBe("auth_failed");
  });

  it("maps a step that used up the destination's budget, and a run a signal stopped", () => {
    for (const stage of ["backup", "verify", "retention", "setup"] as const) {
      expect(failureCodeForRestic(result({ exitCode: 130, stoppedBy: "timeout" }), stage)).toBe("budget_exceeded");
      expect(failureCodeForRestic(result({ exitCode: 130, stoppedBy: "signal" }), stage)).toBe("interrupted");
    }
    expect(failureCodeForRestic(result({ exitCode: 130, stoppedBy: "signal", failureHint: "network" }), "probe")).toBe("interrupted");
    expect(failureCodeForRestic(result({ exitCode: null, stoppedBy: "timeout", failureHint: "auth" }), "backup")).toBe("auth_failed");
  });

  it("reads the retry text restic prints for each failure into a hint, and never returns the text", () => {
    expect(classifyFailureText("Stat(<config/>) returned error, retrying after 1s: Stat: The AWS Access Key Id you provided does not exist in our records.")).toBe("auth");
    expect(classifyFailureText("returned error, retrying after 1s: Stat: Get \"http://h:7070/probe/?location=\": dial tcp 1.2.3.4:7070: connect: connection refused")).toBe("network");
    expect(classifyFailureText("retrying after 2s: Stat: The specified bucket does not exist.")).toBe("network");
    expect(classifyFailureText("dial tcp: lookup no-such-host.invalid: no such host")).toBe("network");
    expect(classifyFailureText("something unrelated")).toBeNull();
  });

  it("reads the backup summary, a listing, and the snapshot list into the closed fields", () => {
    const identity = { projectName: "confab", snapshotId: "nightly-2026-12-13", schemaVersion: 1, mode: "quiesced" as const, createdAt: "2026-12-13T03:00:07.123Z" };
    const backup = resticCommands.backup(only(), identity);
    expect(read(backup, [
      JSON.stringify({ message_type: "status", percent_done: 0.5 }),
      JSON.stringify({ message_type: "summary", snapshot_id: "0257e7cc07aa", data_added_packed: 660 }),
      "not json",
      JSON.stringify({ message_type: "summary", snapshot_id: "../../etc", data_added_packed: "x" }),
    ])).toEqual({ resticSnapshot: "0257e7cc07aa", bytes: 660 });
    expect(read(backup, [JSON.stringify({ message_type: "status" }), ""])).toBeNull();
    expect(read(backup, [JSON.stringify({ message_type: "summary", snapshot_id: "0257e7cc07aa" })])).toEqual({ resticSnapshot: "0257e7cc07aa", bytes: null });

    const list = resticCommands.list(only(), { resticSnapshot: "0257e7cc07aa" });
    expect(list.stage).toBe("verify");
    expect(read(list, [
      JSON.stringify({ message_type: "snapshot", struct_type: "snapshot" }),
      JSON.stringify({ struct_type: "node", type: "dir", path: "/snapshot", size: 0 }),
      JSON.stringify({ struct_type: "node", type: "file", path: "/snapshot/manifest.json", size: 12 }),
      JSON.stringify({ struct_type: "node", type: "file", path: "/snapshot/x", size: "1" }),
    ])).toEqual({ files: [{ path: "/snapshot/manifest.json", size: 12 }], special: 0, truncated: false });
    expect(read(list, [JSON.stringify({ struct_type: "node", type: "dir", path: "/snapshot", size: 0 })])).toBeNull();

    const snapshots = resticCommands.snapshots(only());
    const id = "a".repeat(64);
    expect(read(snapshots, [JSON.stringify([{ id, time: "2026-12-13T03:00:07.123456789Z", tags: ["confab", 7] }, { hostname: "x", id: "../x", time: "yesterday" }])])).toEqual([
      { id, time: "2026-12-13T03:00:07.123456789Z", tags: ["confab"], hostname: null },
      { id: null, time: null, tags: [], hostname: "x" },
    ]);
    expect(read(snapshots, ["{}"])).toBeNull();
    expect(read(resticCommands.probe(only()), [])).toBe(true);
  });

  it("compares a listing with the manifest by path and size, reporting counts", () => {
    const manifest = {
      data: { files: [{ path: "confab-Workspace/a.sqlite", size: 10 }] },
      config: { files: [{ storage: "config/env", size: 3 }], renderedCompose: { storage: "config/compose.rendered.json", size: 5 } },
    };
    const expected = expectedSnapshotFiles(manifest, 99);
    const listed = expected.map((file) => ({ path: `/snapshot/${file.path}`, size: file.size }));
    expect(compareSnapshotListing(expected, { files: listed, special: 0, truncated: false })).toEqual({ ok: true, problems: [] });
    const bad = [...listed.slice(1), { path: "/snapshot/evil", size: 1 }, { ...listed[1]!, size: 0 }];
    const compared = compareSnapshotListing(expected, { files: bad, special: 0, truncated: false });
    expect(compared.ok).toBe(false);
    expect(compared.problems).toEqual(["1 file(s) missing", "1 unexpected file(s)", "1 file(s) with a different size", "1 duplicate path(s)"]);
    expect(compared.problems.join(" ")).not.toContain("evil");
  });
});

describe("commands that read a snapshot back", () => {
  it("filters on both tags with one comma-separated --tag, never two --tag options", () => {
    const { args, stage } = resticCommands.catalog(only(), { snapshotId: "nightly-2026-12-13" });
    expect(stage).toBe("fetch");
    expect(args.slice(args.indexOf("snapshots"))).toEqual(["snapshots", "--tag", "confab,confab-id:nightly-2026-12-13"]);
    expect(resticCommands.catalog(only()).args.slice(-3)).toEqual(["snapshots", "--tag", "confab"]);
  });

  it("refuses an id that is not a snapshot id, so it cannot carry an option", () => {
    expect(() => resticCommands.catalog(only(), { snapshotId: "nightly-2026-12-13,x" })).toThrow();
    expect(() => resticCommands.catalog(only(), { snapshotId: "latest" })).toThrow();
    expect(() => resticCommands.dumpManifest(only(), { resticSnapshot: "latest" })).toThrow();
    expect(() => resticCommands.restore(only(), { resticSnapshot: "abcd1234 --target /" })).toThrow();
  });

  it("dumps only the manifest, and restores into the one fixed target", () => {
    const sid = "0257e7cc07aa";
    expect(resticCommands.dumpManifest(only(), { resticSnapshot: sid }).args.slice(-3)).toEqual(["dump", sid, "/snapshot/manifest.json"]);
    expect(resticCommands.restore(only(), { resticSnapshot: sid }).args.slice(-4)).toEqual(["restore", sid, "--target", "/restore"]);
    for (const command of [resticCommands.dumpManifest(only(), { resticSnapshot: sid }), resticCommands.restore(only(), { resticSnapshot: sid }), resticCommands.catalog(only())]) {
      expect(command.stage).toBe("fetch");
    }
  });

  it("reads a manifest up to the size limit and asks for the run to stop past it", () => {
    const dump = resticCommands.dumpManifest(only(), { resticSnapshot: "0257e7cc07aa" });
    expect(read(dump, ["{", '  "id": "nightly-2026-12-13"', "}"])).toBe('{\n  "id": "nightly-2026-12-13"\n}');
    expect(read(dump, [])).toBeNull();
    const reader = dump.reader();
    const chunk = "x".repeat(1024 * 1024 - 2);
    expect(reader.line(chunk)).toBe(true);
    expect(reader.line("yy")).toBe(false);
    expect(reader.value()).toBeNull();
    expect(reader.line("more")).toBe(false);
    expect(MANIFEST_DUMP_LIMIT_BYTES).toBe(1024 * 1024);
  });

  it("counts links and devices in a listing, and flags a listing cut at its limit", () => {
    const list = resticCommands.list(only(), { resticSnapshot: "0257e7cc07aa", maxEntries: 2 });
    const node = (type: string, name: string) => JSON.stringify({ struct_type: "node", type, path: `/snapshot/${name}`, size: 1 });
    expect(read(list, [node("file", "a"), node("symlink", "b"), node("dev", "c"), node("dir", "d")])).toEqual({ files: [{ path: "/snapshot/a", size: 1 }], special: 2, truncated: false });
    expect(read(list, [node("file", "a"), node("file", "b"), node("file", "c")])).toEqual({
      files: [{ path: "/snapshot/a", size: 1 }, { path: "/snapshot/b", size: 1 }],
      special: 0,
      truncated: true,
    });
    const expected = [{ path: "a", size: 1 }];
    expect(compareSnapshotListing(expected, { files: [{ path: "/snapshot/a", size: 1 }], special: 1, truncated: false }).problems).toEqual(["1 entr(ies) that are links or devices"]);
    expect(compareSnapshotListing(expected, { files: [{ path: "/snapshot/a", size: 1 }], special: 0, truncated: true }).problems).toEqual(["more files than the manifest lists"]);
  });

  it("maps a failed download to download_failed, whatever stopped it", () => {
    const result = (overrides: Partial<ResticRunResult>): ResticRunResult => ({ exitCode: 1, stoppedBy: null, failureHint: null, ...overrides });
    expect(failureCodeForRestic(result({}), "fetch")).toBe("download_failed");
    expect(failureCodeForRestic(result({ exitCode: null, stoppedBy: "output_limit" }), "fetch")).toBe("download_failed");
    expect(failureCodeForRestic(result({ exitCode: null, stoppedBy: "timeout" }), "fetch")).toBe("budget_exceeded");
    expect(failureCodeForRestic(result({ exitCode: 12 }), "fetch")).toBe("wrong_password");
  });

  it("mounts the restore target writable at /restore, and nothing else writable but the cache", () => {
    const destination = only();
    const args = buildDockerRunArgs(destination, {
      image: IMAGE, name: "confab-restic-test", uid: 1000, gid: 1000, resticArgs: [],
      cacheDir: "/var/backups/confab/.restic-cache/OFFSITE", restoreDir: "/var/backups/confab/.staging-remote-x",
    });
    expect(args).toContain("type=bind,source=/var/backups/confab/.staging-remote-x,target=/restore");
    expect(args).not.toContain("type=bind,source=/var/backups/confab/.staging-remote-x,target=/restore,readonly");
    expect(args).toContain("--read-only");
    expect(buildDockerRunArgs(destination, { image: IMAGE, name: "n", uid: 1, gid: 1, resticArgs: [], cacheDir: "/c" }).join(" ")).not.toContain("/restore");
  });
});
