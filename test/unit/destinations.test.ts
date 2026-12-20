import { describe, expect, it } from "vitest";

import {
  CREDENTIAL_KEYS,
  buildDockerRunArgs,
  buildStatus,
  checkSecretFileStats,
  classifyFailureText,
  compareSnapshotListing,
  expectedSnapshotFiles,
  failureCodeForRestic,
  parseCredentials,
  parseDestinations,
  parseRepository,
  parseResticStdout,
  parseStatus,
  pingUrlFor,
  resticCommands,
  resticTime,
  shouldPrune,
  type Destination,
  type ResticResult,
} from "../../scripts/lib/destinations.mjs";

const IMAGE = `restic/restic:0.20.0@sha256:${"a".repeat(64)}`;

function env(extra: Record<string, string> = {}): Record<string, string> {
  return {
    CONFAB_DESTINATIONS: "OFFSITE",
    CONFAB_DEST_OFFSITE_REPOSITORY: "s3:https://s3.example.com/confab-backups/prod",
    CONFAB_DEST_OFFSITE_PASSWORD_FILE: "/etc/confab/dest-offsite.password",
    CONFAB_DEST_OFFSITE_CREDENTIALS_FILE: "/etc/confab/dest-offsite.credentials",
    ...extra,
  };
}

function only(extra: Record<string, string> = {}): Destination {
  const parsed = parseDestinations(env(extra), { defaultResticImage: IMAGE });
  expect(parsed.problems).toEqual([]);
  return parsed.destinations[0] as Destination;
}

describe("parseDestinations", () => {
  it("returns nothing for a deployment with no destinations", () => {
    expect(parseDestinations({}, { defaultResticImage: IMAGE })).toEqual({
      destinations: [],
      problems: [],
      resticImage: IMAGE,
      pingUrl: null,
    });
  });

  it("applies the documented defaults", () => {
    const destination = only();
    expect(destination).toMatchObject({
      id: "OFFSITE",
      keep: { daily: 7, weekly: 4, monthly: 6 },
      pruneWeekday: 7,
      verifyPercent: 5,
      credentialsFile: "/etc/confab/dest-offsite.credentials",
      repository: { kind: "remote", scheme: "s3" },
    });
  });

  it("accepts a local path and several destinations in order", () => {
    const parsed = parseDestinations(
      env({
        CONFAB_DESTINATIONS: "OFFSITE,NAS",
        CONFAB_DEST_NAS_REPOSITORY: "/mnt/nas/confab-restic",
        CONFAB_DEST_NAS_PASSWORD_FILE: "/etc/confab/dest-nas.password",
        CONFAB_DEST_OFFSITE_OPTIONS: "s3.region=eu-central-003 s3.connections=4",
        CONFAB_DEST_OFFSITE_PRUNE_WEEKDAY: "monday",
      }),
    );
    expect(parsed.problems).toEqual([]);
    expect(parsed.destinations.map((entry) => entry.id)).toEqual(["OFFSITE", "NAS"]);
    expect(parsed.destinations[0]?.options).toEqual([
      { key: "s3.region", value: "eu-central-003" },
      { key: "s3.connections", value: "4" },
    ]);
    expect(parsed.destinations[0]?.pruneWeekday).toBe(1);
    expect(parsed.destinations[1]?.repository).toEqual({ kind: "local", path: "/mnt/nas/confab-restic" });
  });

  it.each([
    ["a missing repository", { CONFAB_DEST_OFFSITE_REPOSITORY: "" }, "CONFAB_DEST_OFFSITE_REPOSITORY"],
    ["a missing password file", { CONFAB_DEST_OFFSITE_PASSWORD_FILE: "" }, "CONFAB_DEST_OFFSITE_PASSWORD_FILE"],
    ["a relative password file", { CONFAB_DEST_OFFSITE_PASSWORD_FILE: "pw" }, "CONFAB_DEST_OFFSITE_PASSWORD_FILE"],
    ["a bad ID", { CONFAB_DESTINATIONS: "off-site" }, "CONFAB_DESTINATIONS"],
    ["a lowercase ID", { CONFAB_DESTINATIONS: "offsite" }, "CONFAB_DESTINATIONS"],
    ["a duplicate ID", { CONFAB_DESTINATIONS: "OFFSITE,OFFSITE" }, "twice"],
    ["a typo in a setting", { CONFAB_DEST_OFFSITE_KEEP_DAILEY: "3" }, "CONFAB_DEST_OFFSITE_KEEP_DAILEY"],
    ["a setting for an unlisted ID", { CONFAB_DEST_OTHER_REPOSITORY: "/x" }, "OTHER is not in CONFAB_DESTINATIONS"],
    ["a keep count that is not a number", { CONFAB_DEST_OFFSITE_KEEP_DAILY: "many" }, "KEEP_DAILY"],
    ["keeping nothing", { CONFAB_DEST_OFFSITE_KEEP_DAILY: "0", CONFAB_DEST_OFFSITE_KEEP_WEEKLY: "0", CONFAB_DEST_OFFSITE_KEEP_MONTHLY: "0" }, "keep nothing"],
    ["a verify percent over 100", { CONFAB_DEST_OFFSITE_VERIFY_PERCENT: "101" }, "VERIFY_PERCENT"],
    ["a bad weekday", { CONFAB_DEST_OFFSITE_PRUNE_WEEKDAY: "someday" }, "PRUNE_WEEKDAY"],
    ["an option that is not allowed", { CONFAB_DEST_OFFSITE_OPTIONS: "s3.endpoint=evil" }, "not allowed"],
    ["an invalid option value", { CONFAB_DEST_OFFSITE_OPTIONS: "s3.connections=99" }, "s3.connections"],
    ["a bad restic image", { CONFAB_RESTIC_IMAGE: "restic/restic:latest" }, "CONFAB_RESTIC_IMAGE"],
    ["a ping URL with a password", { CONFAB_BACKUP_PING_URL: "https://user:pw@ping.example.com/x" }, "CONFAB_BACKUP_PING_URL"],
  ])("refuses %s", (_label, extra, needle) => {
    const parsed = parseDestinations(env(extra));
    expect(parsed.problems.join("\n")).toContain(needle);
    expect(parsed.destinations).toEqual([]);
  });

  it("refuses more than eight destinations", () => {
    const ids = Array.from({ length: 9 }, (_, index) => `D${index}`);
    const settings: Record<string, string> = { CONFAB_DESTINATIONS: ids.join(",") };
    for (const id of ids) {
      settings[`CONFAB_DEST_${id}_REPOSITORY`] = `/mnt/${id.toLowerCase()}`;
      settings[`CONFAB_DEST_${id}_PASSWORD_FILE`] = "/etc/pw";
    }
    expect(parseDestinations(settings).problems.join("\n")).toContain("more than 8");
  });

  it("never repeats a configured value in a problem", () => {
    const secret = "s3:https://AKIAEXAMPLE:topsecret@host/bucket";
    const parsed = parseDestinations(env({ CONFAB_DEST_OFFSITE_REPOSITORY: secret }));
    expect(parsed.problems.join("\n")).not.toContain("topsecret");
    expect(parsed.problems.join("\n")).not.toContain("AKIAEXAMPLE");
  });
});

describe("parseRepository", () => {
  it.each([
    "s3:https://s3.eu-central-003.backblazeb2.com/confab-backups/prod",
    "s3:s3.amazonaws.com/bucket",
    "s3:http://172.17.0.2:7070/probe/repo",
    "b2:my-bucket:confab/prod",
    "azure:container:/confab",
    "gs:my-bucket:/confab",
    "rest:https://backup.example.com:8000/confab/",
    "/mnt/nas/confab-restic",
  ])("accepts %s", (value) => {
    expect(parseRepository(value).spec).toBeDefined();
  });

  it.each([
    ["an sftp repository", "sftp:user@host:/path"],
    ["an rclone repository", "rclone:remote:path"],
    ["a relative path", "backups/confab"],
    ["a file: URL", "file:///mnt/x"],
    ["credentials in the URL", "rest:https://user:pw@host/x"],
    ["a query string", "s3:https://host/bucket?x=1"],
    ["a space", "s3:https://host/my bucket"],
    ["a dot-dot segment", "s3:https://host/a/../b"],
    ["a newline", "s3:https://host/bucket\n--repo=x"],
    ["a leading option", "--insecure-tls"],
    ["a shell metacharacter in a path", "/mnt/nas;rm"],
    ["a comma in a path (mount syntax)", "/mnt/a,b"],
    ["a local path with dot-dot", "/mnt/../etc"],
    ["the filesystem root", "/"],
  ])("refuses %s", (_label, value) => {
    expect(parseRepository(value).problem).toBeDefined();
  });

  it("refuses a local path inside or around a forbidden root", () => {
    const forbiddenRoots = ["/var/lib/docker/volumes/confab_data/_data", "/opt/confab", "/var/backups/confab"];
    for (const value of [
      "/var/lib/docker/volumes/confab_data/_data/repo",
      "/var/lib/docker/volumes/confab_data",
      "/var/lib/docker/whatever",
      "/opt/confab/repo",
      "/opt",
      "/var/backups/confab/sub",
      "/var/backups",
    ]) {
      expect(parseRepository(value, { forbiddenRoots }).problem, value).toBeDefined();
    }
    expect(parseRepository("/mnt/nas/restic", { forbiddenRoots }).spec).toBeDefined();
  });
});

describe("credentials files", () => {
  it("accepts allowlisted KEY=value lines, comments, and blank lines", () => {
    const parsed = parseCredentials("# note\n\nAWS_ACCESS_KEY_ID=abc\nAWS_SECRET_ACCESS_KEY=d/e+f=\r\n");
    expect(parsed.problems).toEqual([]);
    expect(parsed.entries).toEqual([
      ["AWS_ACCESS_KEY_ID", "abc"],
      ["AWS_SECRET_ACCESS_KEY", "d/e+f="],
    ]);
  });

  it("keeps the allowlist closed", () => {
    expect(CREDENTIAL_KEYS).toHaveLength(14);
    for (const key of ["RESTIC_PASSWORD", "RESTIC_REPOSITORY", "RESTIC_PASSWORD_COMMAND", "RESTIC_PASSWORD_FILE", "AWS_ENDPOINT", "HTTPS_PROXY", "SSL_CERT_FILE", "RCLONE_CONFIG", "GOOGLE_APPLICATION_CREDENTIALS", "LD_PRELOAD"]) {
      const parsed = parseCredentials(`${key}=x`);
      expect(parsed.entries).toEqual([]);
      expect(parsed.problems).toEqual([`key ${key} is not allowed`]);
    }
  });

  it("names the key or line and never the value", () => {
    const parsed = parseCredentials(
      ["export AWS_ACCESS_KEY_ID=topsecret1", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN=\"quoted-secret\"", "AWS_DEFAULT_REGION=x", "AWS_DEFAULT_REGION=y", "B2_ACCOUNT_KEY="].join("\n"),
    );
    const text = parsed.problems.join("\n");
    expect(text).not.toMatch(/topsecret1|quoted-secret/);
    expect(parsed.problems).toEqual([
      "line 1 is not a plain KEY=value line",
      "line 2 is not a plain KEY=value line",
      "key AWS_SESSION_TOKEN has an empty value, a control character, or a leading quote (write the value bare)",
      "key AWS_DEFAULT_REGION appears twice",
      "key B2_ACCOUNT_KEY has an empty value, a control character, or a leading quote (write the value bare)",
    ]);
  });

  it("checks a secret file's type, mode, and owner", () => {
    const good = { isFile: true, isSymbolicLink: false, mode: 0o100600, uid: 1000 };
    expect(checkSecretFileStats(good, { uid: 1000 })).toBeNull();
    expect(checkSecretFileStats({ ...good, mode: 0o100400 }, { uid: 1000 })).toBeNull();
    expect(checkSecretFileStats({ ...good, isSymbolicLink: true, isFile: false }, { uid: 1000 })).toMatch(/symbolic/);
    expect(checkSecretFileStats({ ...good, isFile: false }, { uid: 1000 })).toMatch(/regular/);
    for (const mode of [0o100640, 0o100644, 0o100660, 0o100700, 0o100604]) {
      expect(checkSecretFileStats({ ...good, mode }, { uid: 1000 }), mode.toString(8)).toMatch(/must be 0600 or 0400/);
    }
    expect(checkSecretFileStats(good, { uid: 0 })).toMatch(/not owned/);
  });
});

describe("restic argument lists", () => {
  const identity = {
    projectName: "confab",
    snapshotId: "nightly-2026-12-13",
    schemaVersion: 1,
    mode: "quiesced" as const,
    createdAt: "2026-12-13T03:00:07.123Z",
  };

  it("fixes the host, path, tags, and time of a backup", () => {
    const args = resticCommands.backup(only(), identity);
    expect(args.slice(args.indexOf("backup"))).toEqual([
      "backup", "--host", "confab-confab", "--time", "2026-12-13 03:00:07",
      "--tag", "confab", "--tag", "confab-id:nightly-2026-12-13", "--tag", "confab-schema:1", "--tag", "confab-mode:quiesced",
      "/snapshot",
    ]);
    expect(args).toContain("--json");
  });

  it("passes the repository as the container sees it and options as -o", () => {
    const remote = resticCommands.probe(only({ CONFAB_DEST_OFFSITE_OPTIONS: "s3.region=eu-central-003" }));
    expect(remote.slice(0, 4)).toEqual(["--repo", "s3:https://s3.example.com/confab-backups/prod", "--password-file", "/run/secrets/restic-password"]);
    expect(remote).toContain("s3.region=eu-central-003");
    const local = parseDestinations({
      CONFAB_DESTINATIONS: "NAS",
      CONFAB_DEST_NAS_REPOSITORY: "/mnt/nas/r",
      CONFAB_DEST_NAS_PASSWORD_FILE: "/etc/pw",
    }).destinations[0] as Destination;
    expect(resticCommands.init(local).slice(0, 2)).toEqual(["--repo", "/repo"]);
  });

  it("refuses an identity that could carry an option", () => {
    expect(() => resticCommands.backup(only(), { ...identity, snapshotId: "nightly-2026-12-13 --tag x" })).toThrow();
    expect(() => resticCommands.backup(only(), { ...identity, projectName: "Bad Name" })).toThrow();
    expect(() => resticCommands.backup(only(), { ...identity, createdAt: "never" })).toThrow();
    expect(() => resticCommands.list(only(), { resticSnapshot: "latest --x" })).toThrow();
  });

  it("builds retention flags from the keep counts, and prunes only when asked", () => {
    const destination = only({ CONFAB_DEST_OFFSITE_KEEP_DAILY: "1", CONFAB_DEST_OFFSITE_KEEP_WEEKLY: "2", CONFAB_DEST_OFFSITE_KEEP_MONTHLY: "3" });
    const args = resticCommands.forget(destination, { projectName: "confab", prune: false });
    expect(args.slice(args.indexOf("forget"))).toEqual([
      "forget", "--host", "confab-confab", "--tag", "confab", "--keep-daily", "1", "--keep-weekly", "2", "--keep-monthly", "3",
    ]);
    expect(resticCommands.forget(destination, { projectName: "confab", prune: true })).toContain("--prune");
    expect(shouldPrune(destination, 7)).toBe(true);
    expect(shouldPrune(destination, 3)).toBe(false);
  });

  it("checks a subset of the data by percent", () => {
    expect(resticCommands.check(only({ CONFAB_DEST_OFFSITE_VERIFY_PERCENT: "12" }))).toContain("--read-data-subset=12%");
  });

  it("converts the creation time to UTC", () => {
    expect(resticTime("2026-12-13T23:59:59.999+02:00")).toBe("2026-12-13 21:59:59");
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
    const args = buildDockerRunArgs(destination, { ...base, resticArgs: resticCommands.probe(destination), credentialKeys: ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"] });
    expect(args.join(" ")).toContain("--read-only --cap-drop ALL --security-opt no-new-privileges");
    expect(args).toContain("--tmpfs");
    expect(args.slice(args.indexOf("--user"), args.indexOf("--user") + 2)).toEqual(["--user", "1000:1000"]);
    expect(args.slice(args.indexOf("--network"), args.indexOf("--network") + 2)).toEqual(["--network", "bridge"]);
    expect(args).not.toContain("--env-file");
    expect(args.join(" ")).toContain("-e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY --entrypoint");
    expect(args).toContain("type=bind,source=/etc/confab/dest-offsite.password,target=/run/secrets/restic-password,readonly");
    expect(args).toContain("type=bind,source=/var/backups/confab/nightly/nightly-2026-12-13,target=/snapshot,readonly");
    expect(args[args.indexOf("--entrypoint") + 1]).toBe("/usr/bin/restic");
    expect(args[args.indexOf("--entrypoint") + 2]).toBe(IMAGE);
    expect(args.some((arg) => /^[A-Z][A-Z0-9_]*=.{6,}/.test(arg.replace(/^(TZ|HOME)=.*/, "")))).toBe(false);
  });

  it("runs a local repository with no network and the path mounted", () => {
    const destination = parseDestinations({
      CONFAB_DESTINATIONS: "NAS",
      CONFAB_DEST_NAS_REPOSITORY: "/mnt/nas/r",
      CONFAB_DEST_NAS_PASSWORD_FILE: "/etc/pw",
    }).destinations[0] as Destination;
    const args = buildDockerRunArgs(destination, { ...base, resticArgs: resticCommands.init(destination) });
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
  const result = (overrides: Partial<ResticResult>): ResticResult => ({
    exitCode: 1,
    timedOut: false,
    failureHint: null,
    snapshotId: null,
    dataAdded: null,
    files: null,
    snapshotTags: null,
    ...overrides,
  });

  it("maps the exit codes restic 0.20.0 documents and returns", () => {
    expect(failureCodeForRestic(result({ exitCode: 12 }), "probe")).toBe("wrong_password");
    expect(failureCodeForRestic(result({ exitCode: 11 }), "backup")).toBe("repository_locked");
    expect(failureCodeForRestic(result({ exitCode: 10 }), "probe")).toBe("repository_unreachable");
  });

  it("maps a timed-out run by what restic said while retrying", () => {
    expect(failureCodeForRestic(result({ exitCode: null, timedOut: true, failureHint: "auth" }), "probe")).toBe("auth_failed");
    expect(failureCodeForRestic(result({ exitCode: null, timedOut: true, failureHint: "network" }), "probe")).toBe("repository_unreachable");
    expect(failureCodeForRestic(result({ exitCode: null, timedOut: true }), "probe")).toBe("repository_unreachable");
  });

  it("maps a failure after the probe by the step that ran", () => {
    expect(failureCodeForRestic(result({ exitCode: 1 }), "backup")).toBe("upload_failed");
    expect(failureCodeForRestic(result({ exitCode: 3 }), "backup")).toBe("upload_failed");
    expect(failureCodeForRestic(result({ exitCode: 1 }), "verify")).toBe("verify_failed");
    expect(failureCodeForRestic(result({ exitCode: 1 }), "retention")).toBe("retention_failed");
    expect(failureCodeForRestic(result({ exitCode: 1 }), "init")).toBe("upload_failed");
  });

  it("reads the retry text restic prints for each failure into a hint, and never returns the text", () => {
    expect(classifyFailureText("Stat(<config/>) returned error, retrying after 1s: Stat: The AWS Access Key Id you provided does not exist in our records.")).toBe("auth");
    expect(classifyFailureText("returned error, retrying after 1s: Stat: Get \"http://h:7070/probe/?location=\": dial tcp 1.2.3.4:7070: connect: connection refused")).toBe("network");
    expect(classifyFailureText("retrying after 2s: Stat: The specified bucket does not exist.")).toBe("network");
    expect(classifyFailureText("dial tcp: lookup no-such-host.invalid: no such host")).toBe("network");
    expect(classifyFailureText("something unrelated")).toBeNull();
  });

  it("parses the backup summary and a listing into the closed fields", () => {
    const stdout = [
      JSON.stringify({ message_type: "status", percent_done: 0.5 }),
      JSON.stringify({ message_type: "summary", snapshot_id: "0257e7cc07aa", data_added_packed: 660 }),
      "not json",
      JSON.stringify({ message_type: "summary", snapshot_id: "../../etc", data_added_packed: "x" }),
    ].join("\n");
    expect(parseResticStdout(stdout)).toEqual({ snapshotId: "0257e7cc07aa", dataAdded: 660, files: null, snapshotTags: null });
    const listing = [
      JSON.stringify({ message_type: "snapshot", struct_type: "snapshot" }),
      JSON.stringify({ struct_type: "node", type: "dir", path: "/snapshot", size: 0 }),
      JSON.stringify({ struct_type: "node", type: "file", path: "/snapshot/manifest.json", size: 12 }),
      JSON.stringify({ struct_type: "node", type: "file", path: "/snapshot/x", size: "1" }),
    ].join("\n");
    expect(parseResticStdout(listing).files).toEqual([{ path: "/snapshot/manifest.json", size: 12 }]);
  });

  it("compares a listing with the manifest by path and size, reporting counts", () => {
    const manifest = {
      data: { files: [{ path: "confab-Workspace/a.sqlite", size: 10 }] },
      config: { files: [{ storage: "config/env", size: 3 }], renderedCompose: { storage: "config/compose.rendered.json", size: 5 } },
    };
    const expected = expectedSnapshotFiles(manifest, 99);
    const listed = expected.map((file) => ({ path: `/snapshot/${file.path}`, size: file.size }));
    expect(compareSnapshotListing(expected, listed)).toEqual({ ok: true, problems: [] });
    const bad = [...listed.slice(1), { path: "/snapshot/evil", size: 1 }, { ...listed[1]!, size: 0 }];
    const compared = compareSnapshotListing(expected, bad);
    expect(compared.ok).toBe(false);
    expect(compared.problems).toEqual(["1 file(s) missing", "1 unexpected file(s)", "1 file(s) with a different size", "1 duplicate path(s)"]);
    expect(compared.problems.join(" ")).not.toContain("evil");
  });
});

describe("status.json", () => {
  const now = "2026-12-13T03:00:10.000Z";
  const earlier = "2026-12-12T03:00:10.000Z";

  it("records a successful run and round-trips through the parser", () => {
    const status = buildStatus({
      previous: null,
      now,
      local: { outcome: "ok", snapshotId: "nightly-2026-12-13", bytes: 100, durationMs: 5, mode: "quiesced", outageMs: 2000 },
      attempts: [{ id: "OFFSITE", outcome: "ok", snapshotId: "nightly-2026-12-13", bytes: 10, durationMs: 9, resticSnapshot: "abcdef12", verifiedAt: now }],
      configuredIds: ["OFFSITE"],
    });
    expect(status.local).toMatchObject({ lastOutcome: "ok", lastSuccessAt: now, failureCode: null, mode: "quiesced", outageMs: 2000 });
    expect(status.destinations.OFFSITE).toMatchObject({ lastSuccessAt: now, resticSnapshot: "abcdef12", lastVerifiedAt: now });
    expect(parseStatus(JSON.stringify(status))).toEqual(status);
  });

  it("keeps the last success visible through a failure, and an unattempted destination as it was", () => {
    const good = buildStatus({
      previous: null,
      now: earlier,
      local: { outcome: "ok", snapshotId: "nightly-2026-12-12", bytes: 1, durationMs: 1, mode: "quiesced", outageMs: 1 },
      attempts: [{ id: "A", outcome: "ok", snapshotId: "nightly-2026-12-12", bytes: 2, durationMs: 1, resticSnapshot: "11111111" }, { id: "B", outcome: "ok", snapshotId: "nightly-2026-12-12", bytes: 2, durationMs: 1, resticSnapshot: "22222222" }],
      configuredIds: ["A", "B", "GONE"],
    });
    const next = buildStatus({
      previous: good,
      now,
      local: { outcome: "ok", snapshotId: "nightly-2026-12-13", bytes: 1, durationMs: 1, mode: "quiesced", outageMs: 1 },
      attempts: [{ id: "A", outcome: "failed", failureCode: "repository_unreachable", durationMs: 40 }],
      configuredIds: ["A", "B"],
    });
    expect(next.destinations.A).toMatchObject({
      lastAttemptAt: now, lastOutcome: "failed", failureCode: "repository_unreachable", lastSuccessAt: earlier, snapshotId: "nightly-2026-12-12", resticSnapshot: "11111111",
    });
    expect(next.destinations.B).toEqual(good.destinations.B);
    expect(Object.keys(next.destinations)).toEqual(["A", "B"]);
  });

  it("carries a local failure's code and the previous success", () => {
    const first = buildStatus({ previous: null, now: earlier, local: { outcome: "ok", snapshotId: "nightly-2026-12-12", bytes: 5, durationMs: 1, mode: "quiesced", outageMs: 7 }, attempts: [], configuredIds: [] });
    const failed = buildStatus({ previous: first, now, local: { outcome: "failed", failureCode: "copy_failed" }, attempts: [], configuredIds: [] });
    expect(failed.local).toMatchObject({ lastOutcome: "failed", failureCode: "copy_failed", lastSuccessAt: earlier, snapshotId: "nightly-2026-12-12", bytes: 5, outageMs: 7 });
  });

  it("refuses a status.json that is not exactly the shape", () => {
    const good = buildStatus({ previous: null, now, local: { outcome: "ok" }, attempts: [], configuredIds: [] });
    expect(parseStatus(JSON.stringify(good))).not.toBeNull();
    expect(parseStatus("{")).toBeNull();
    expect(parseStatus(JSON.stringify({ ...good, schemaVersion: 2 }))).toBeNull();
    expect(parseStatus(JSON.stringify({ ...good, local: { ...good.local, failureCode: "free text from restic" } }))).toBeNull();
    expect(parseStatus(JSON.stringify({ ...good, destinations: { "bad id": good.local } }))).toBeNull();
  });

  it("builds the ping URL for success and failure", () => {
    expect(pingUrlFor("https://ping.example.com/abc", "ok")).toBe("https://ping.example.com/abc");
    expect(pingUrlFor("https://ping.example.com/abc/?x=1", "failed")).toBe("https://ping.example.com/abc/fail?x=1");
  });
});
