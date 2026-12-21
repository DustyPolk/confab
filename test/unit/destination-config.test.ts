import { describe, expect, it } from "vitest";

import {
  CREDENTIAL_KEYS,
  checkSecretFileStats,
  parseCredentials,
  parseDestinations,
  parsePingUrl,
  parseRepository,
  parseSystemdTimespan,
  startTimeoutWarnings,
  stopBoundMs,
  stopTimeoutWarnings,
  type Destination,
} from "../../scripts/lib/destination-config.mjs";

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

function parse(settings: Record<string, string>) {
  return parseDestinations(settings, { defaultResticImage: IMAGE });
}

/** Every problem, global or one destination's. */
function problemsOf(settings: Record<string, string>): string[] {
  const parsed = parse(settings);
  return parsed.ok ? parsed.rejected.flatMap((entry) => entry.problems) : parsed.problems;
}

function only(extra: Record<string, string> = {}): Destination {
  const parsed = parse(env(extra));
  if (!parsed.ok || parsed.rejected.length > 0) {
    throw new Error(problemsOf(env(extra)).join("; "));
  }
  return parsed.settings.destinations[0] as Destination;
}

describe("parseDestinations", () => {
  it("returns nothing for a deployment with no destinations", () => {
    expect(parse({})).toEqual({ ok: true, settings: { destinations: [], resticImage: IMAGE }, rejected: [], namedIds: [] });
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
    const parsed = parse(
      env({
        CONFAB_DESTINATIONS: "OFFSITE,NAS",
        CONFAB_DEST_NAS_REPOSITORY: "/mnt/nas/confab-restic",
        CONFAB_DEST_NAS_PASSWORD_FILE: "/etc/confab/dest-nas.password",
        CONFAB_DEST_OFFSITE_OPTIONS: "s3.region=eu-central-003 s3.connections=4",
        CONFAB_DEST_OFFSITE_PRUNE_WEEKDAY: "monday",
      }),
    );
    if (!parsed.ok) {
      throw new Error(parsed.problems.join("; "));
    }
    const { destinations } = parsed.settings;
    expect(destinations.map((entry) => entry.id)).toEqual(["OFFSITE", "NAS"]);
    expect(destinations[0]?.options).toEqual([
      { key: "s3.region", value: "eu-central-003" },
      { key: "s3.connections", value: "4" },
    ]);
    expect(destinations[0]?.pruneWeekday).toBe(1);
    expect(destinations[1]?.repository).toEqual({ kind: "local", path: "/mnt/nas/confab-restic" });
  });

  it.each([
    ["a missing repository", { CONFAB_DEST_OFFSITE_REPOSITORY: "" }, "CONFAB_DEST_OFFSITE_REPOSITORY is not set"],
    ["a missing password file", { CONFAB_DEST_OFFSITE_PASSWORD_FILE: "" }, "CONFAB_DEST_OFFSITE_PASSWORD_FILE"],
    ["a relative password file", { CONFAB_DEST_OFFSITE_PASSWORD_FILE: "pw" }, "CONFAB_DEST_OFFSITE_PASSWORD_FILE"],
    ["a relative credentials file", { CONFAB_DEST_OFFSITE_CREDENTIALS_FILE: "creds" }, "CONFAB_DEST_OFFSITE_CREDENTIALS_FILE must be an absolute path"],
    ["a password file with a comma", { CONFAB_DEST_OFFSITE_PASSWORD_FILE: "/etc/a,b" }, "CONFAB_DEST_OFFSITE_PASSWORD_FILE must be an absolute path"],
    ["a credentials file for a local path", { CONFAB_DEST_OFFSITE_REPOSITORY: "/mnt/nas/r" }, "a local repository takes no credentials"],
    ["a keep count in exponent form", { CONFAB_DEST_OFFSITE_KEEP_DAILY: "1e1" }, "KEEP_DAILY"],
    ["an s3 option on a b2 repository", { CONFAB_DEST_OFFSITE_REPOSITORY: "b2:my-bucket:confab", CONFAB_DEST_OFFSITE_OPTIONS: "s3.region=x" }, "applies only to s3:"],
    ["an option set twice", { CONFAB_DEST_OFFSITE_OPTIONS: "s3.region=a s3.region=b" }, "sets s3.region twice"],
    ["a keep count that is not a number", { CONFAB_DEST_OFFSITE_KEEP_DAILY: "many" }, "KEEP_DAILY"],
    ["keeping nothing", { CONFAB_DEST_OFFSITE_KEEP_DAILY: "0", CONFAB_DEST_OFFSITE_KEEP_WEEKLY: "0", CONFAB_DEST_OFFSITE_KEEP_MONTHLY: "0" }, "keep nothing"],
    ["a verify percent over 100", { CONFAB_DEST_OFFSITE_VERIFY_PERCENT: "101" }, "VERIFY_PERCENT"],
    ["a bad weekday", { CONFAB_DEST_OFFSITE_PRUNE_WEEKDAY: "someday" }, "PRUNE_WEEKDAY"],
    ["an option that is not allowed", { CONFAB_DEST_OFFSITE_OPTIONS: "s3.endpoint=evil" }, "not allowed"],
    ["an invalid option value", { CONFAB_DEST_OFFSITE_OPTIONS: "s3.connections=99" }, "s3.connections"],
  ])("rejects that destination alone for %s, and a second destination stays usable", (_label, extra, needle) => {
    const parsed = parse(
      env({ CONFAB_DESTINATIONS: "OFFSITE,NAS", CONFAB_DEST_NAS_REPOSITORY: "/mnt/nas/r", CONFAB_DEST_NAS_PASSWORD_FILE: "/etc/confab/nas.password", ...extra }),
    );
    if (!parsed.ok) {
      throw new Error(`a problem of one destination's own settings became global: ${parsed.problems.join("; ")}`);
    }
    expect(parsed.settings.destinations.map((entry) => entry.id)).toEqual(["NAS"]);
    expect(parsed.rejected.map((entry) => entry.id)).toEqual(["OFFSITE"]);
    expect(parsed.rejected[0]?.problems.join("\n")).toContain(needle);
    expect(parsed.namedIds).toEqual(["OFFSITE", "NAS"]);
  });

  it.each([
    ["a bad ID", { CONFAB_DESTINATIONS: "off-site" }, "CONFAB_DESTINATIONS has an ID that is not", []],
    ["a lowercase ID", { CONFAB_DESTINATIONS: "offsite" }, "CONFAB_DESTINATIONS has an ID that is not", []],
    ["an ID longer than 16 characters", { CONFAB_DESTINATIONS: "OFFSITE,ABCDEFGHIJKLMNOPQ" }, "CONFAB_DESTINATIONS has an ID that is not", ["OFFSITE"]],
    ["a duplicate ID", { CONFAB_DESTINATIONS: "OFFSITE,OFFSITE" }, "twice", ["OFFSITE"]],
    ["a typo in a setting", { CONFAB_DEST_OFFSITE_KEEP_DAILEY: "3" }, "CONFAB_DEST_OFFSITE_KEEP_DAILEY", ["OFFSITE"]],
    ["a setting for an unlisted ID", { CONFAB_DEST_OTHER_REPOSITORY: "/x" }, "OTHER is not in CONFAB_DESTINATIONS", ["OFFSITE"]],
    ["a lowercase ID in a setting name", { CONFAB_DEST_offsite_KEEP_DAILY: "3" }, "CONFAB_DEST_offsite_KEEP_DAILY is not a destination setting", ["OFFSITE"]],
    ["a digit at the end of a setting name", { CONFAB_DEST_OFFSITE_KEEP_DAILY2: "3" }, "CONFAB_DEST_OFFSITE_KEEP_DAILY2 is not a destination setting", ["OFFSITE"]],
    ["a setting name with no ID", { CONFAB_DEST_REPOSITORY: "/x" }, "CONFAB_DEST_REPOSITORY is not a destination setting", ["OFFSITE"]],
    ["a bad restic image", { CONFAB_RESTIC_IMAGE: "restic/restic:latest" }, "CONFAB_RESTIC_IMAGE", ["OFFSITE"]],
  ])("makes the whole set unusable for %s, and names the IDs it can", (_label, extra, needle, namedIds) => {
    const parsed = parse(env(extra));
    if (parsed.ok) {
      throw new Error("a problem that belongs to no one destination left the set usable");
    }
    expect(parsed.problems.join("\n")).toContain(needle);
    expect(parsed.namedIds).toEqual(namedIds);
  });

  it("uses a digest-pinned CONFAB_RESTIC_IMAGE in place of the default", () => {
    const pinned = `registry.example.com/restic/restic:0.20.0@sha256:${"b".repeat(64)}`;
    const parsed = parse(env({ CONFAB_RESTIC_IMAGE: pinned }));
    expect(parsed.ok && parsed.settings.resticImage).toBe(pinned);
  });

  it("refuses more than eight destinations", () => {
    const ids = Array.from({ length: 9 }, (_, index) => `D${index}`);
    const settings: Record<string, string> = { CONFAB_DESTINATIONS: ids.join(",") };
    for (const id of ids) {
      settings[`CONFAB_DEST_${id}_REPOSITORY`] = `/mnt/${id.toLowerCase()}`;
      settings[`CONFAB_DEST_${id}_PASSWORD_FILE`] = "/etc/pw";
    }
    expect(problemsOf(settings).join("\n")).toContain("more than 8");
  });

  it("never repeats a configured value in a problem", () => {
    const secret = "s3:https://AKIAEXAMPLE:topsecret@host/bucket";
    const problems = problemsOf(env({ CONFAB_DEST_OFFSITE_REPOSITORY: secret })).join("\n");
    expect(problems).toContain("CONFAB_DEST_OFFSITE_REPOSITORY");
    expect(problems).not.toContain("topsecret");
    expect(problems).not.toContain("AKIAEXAMPLE");
  });
});

describe("parseDestinations for one destination (a restore or a drill)", () => {
  const two = (extra: Record<string, string> = {}) =>
    env({ CONFAB_DESTINATIONS: "OFFSITE,NAS", CONFAB_DEST_NAS_REPOSITORY: "/mnt/nas/r", CONFAB_DEST_NAS_PASSWORD_FILE: "/etc/confab/nas.password", ...extra });
  const parseOnly = (settings: Record<string, string>, id: string) => parseDestinations(settings, { defaultResticImage: IMAGE, only: id });

  it("reads the one destination and names it alone", () => {
    const parsed = parseOnly(two(), "NAS");
    expect(parsed.ok && parsed.settings.destinations.map((entry) => entry.id)).toEqual(["NAS"]);
    expect(parsed.namedIds).toEqual(["NAS"]);
  });

  it("is not stopped by a problem that belongs to another destination, the list, or an unparsed key", () => {
    const cases: Record<string, string>[] = [
      { CONFAB_DEST_OFFSITE_KEEP_DAILEY: "3" },
      { CONFAB_DEST_OFFSITE_KEEP_DAILY: "many" },
      { CONFAB_DEST_OTHER_REPOSITORY: "/x" },
      { CONFAB_DEST_offsite_KEEP_DAILY: "3" },
      { CONFAB_DESTINATIONS: "OFFSITE,NAS,off-site,NAS" },
    ];
    for (const extra of cases) {
      const parsed = parseOnly(two(extra), "NAS");
      expect(parsed.ok, JSON.stringify(extra)).toBe(true);
      expect(parsed.ok && parsed.rejected, JSON.stringify(extra)).toEqual([]);
      expect(parsed.ok && parsed.settings.destinations.map((entry) => entry.id), JSON.stringify(extra)).toEqual(["NAS"]);
    }
  });

  it("still reports the destination's own problems, and a typo in its own setting names", () => {
    const own = parseOnly(two({ CONFAB_DEST_NAS_KEEP_DAILY: "many" }), "NAS");
    expect(own.ok && own.rejected.map((entry) => entry.id)).toEqual(["NAS"]);
    const typo = parseOnly(two({ CONFAB_DEST_NAS_KEEP_DAILY2: "3" }), "NAS");
    expect(typo.ok).toBe(false);
    expect(!typo.ok && typo.problems.join(" ")).toContain("CONFAB_DEST_NAS_KEEP_DAILY2");
    const unknown = parseOnly(two({ CONFAB_DEST_NAS_KEEP_DAILEY: "3" }), "NAS");
    expect(unknown.ok).toBe(false);
  });

  it("refuses an ID that is not listed, and a bad restic image, which every destination shares", () => {
    const missing = parseOnly(two(), "OTHER");
    expect(!missing.ok && missing.problems).toEqual(["OTHER is not in CONFAB_DESTINATIONS"]);
    const image = parseOnly(two({ CONFAB_RESTIC_IMAGE: "restic/restic:latest" }), "NAS");
    expect(!image.ok && image.problems.join(" ")).toContain("CONFAB_RESTIC_IMAGE");
  });
});

describe("parsePingUrl", () => {
  it("accepts nothing, or an http or https URL without user info", () => {
    expect(parsePingUrl(undefined)).toEqual({ ok: true, url: null });
    expect(parsePingUrl("  ")).toEqual({ ok: true, url: null });
    expect(parsePingUrl("https://hc-ping.com/abc")).toEqual({ ok: true, url: "https://hc-ping.com/abc" });
  });

  it.each(["https://user:pw@ping.example.com/x", "https://user@ping.example.com/x", "ftp://ping.example.com/x", "not a url"])("refuses %s without repeating it", (value) => {
    const parsed = parsePingUrl(value);
    expect(parsed.ok).toBe(false);
    expect(JSON.stringify(parsed)).toContain("CONFAB_BACKUP_PING_URL");
    expect(JSON.stringify(parsed)).not.toContain("pw@");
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

  it("treats a missing value as not set", () => {
    expect(parseRepository(undefined).problem).toBe("is not set");
    expect(parseRepository("  ").problem).toBe("is not set");
  });

  it("refuses the filesystem root however it is written", () => {
    for (const value of ["//", "/.", "/./"]) {
      expect(parseRepository(value).problem, value).toBeDefined();
    }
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

  it("compares real paths, so a link cannot carry the repository into a forbidden root", () => {
    const links: Record<string, string> = { "/mnt/nas": "/var/backups/confab/nas", "/srv/data": "/var/lib/docker/volumes/confab_data/_data" };
    const realPath = (target: string) => {
      const link = Object.keys(links).find((prefix) => target === prefix || target.startsWith(`${prefix}/`));
      return link === undefined ? target : `${links[link]}${target.slice(link.length)}`;
    };
    expect(parseRepository("/mnt/nas/restic", { forbiddenRoots: ["/var/backups/confab"], realPath }).problem).toBeDefined();
    expect(parseRepository("/mnt/other", { forbiddenRoots: ["/srv/data"], realPath }).spec).toBeDefined();
    expect(parseRepository("/mnt/other", { forbiddenRoots: ["/srv/data/sub"], realPath }).spec).toBeDefined();
    expect(parseRepository("/var/lib/docker/volumes/confab_data/_data/x", { forbiddenRoots: ["/srv/data"], realPath }).problem).toBeDefined();
  });
});

describe("time budget", () => {
  it("defaults to 60 minutes and reads whole minutes from 1 to 1440", () => {
    expect(only().budgetMs).toBe(3_600_000);
    expect(only({ CONFAB_DEST_OFFSITE_BUDGET_MINUTES: "1" }).budgetMs).toBe(60_000);
    expect(only({ CONFAB_DEST_OFFSITE_BUDGET_MINUTES: "1440" }).budgetMs).toBe(86_400_000);
  });

  it("refuses anything else and names the setting", () => {
    for (const value of ["0", "1441", "abc", "1.5", "-5"]) {
      expect(problemsOf(env({ CONFAB_DEST_OFFSITE_BUDGET_MINUTES: value })), value).toEqual(["CONFAB_DEST_OFFSITE_BUDGET_MINUTES must be a whole number from 1 to 1440"]);
    }
  });
});

describe("REST server credentials over plain http", () => {
  const rest = (repository: string) => problemsOf(env({ CONFAB_DEST_OFFSITE_REPOSITORY: repository })).join(" ");

  it("is refused for a public host", () => {
    for (const host of ["backup.example.com", "8.8.8.8", "172.32.0.1", "192.169.1.1", "11.0.0.1"]) {
      expect(rest(`rest:http://${host}:8000/confab`), host).toContain("clear text");
    }
  });

  it("is allowed over https, without credentials, and to loopback or a private address", () => {
    for (const host of ["localhost", "127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.20"]) {
      expect(rest(`rest:http://${host}:8000/confab`), host).toBe("");
    }
    expect(rest("rest:https://backup.example.com:8000/confab")).toBe("");
    expect(problemsOf(env({ CONFAB_DEST_OFFSITE_REPOSITORY: "rest:http://backup.example.com:8000/confab", CONFAB_DEST_OFFSITE_CREDENTIALS_FILE: "" }))).toEqual([]);
  });
});

describe("Google service-account key", () => {
  const gs = { CONFAB_DEST_OFFSITE_REPOSITORY: "gs:confab-backups:/prod", CONFAB_DEST_OFFSITE_CREDENTIALS_FILE: "" };

  it("is read for a gs: repository", () => {
    expect(only({ ...gs, CONFAB_DEST_OFFSITE_GOOGLE_CREDENTIALS_FILE: "/etc/confab/gcs.json" }).googleCredentialsFile).toBe("/etc/confab/gcs.json");
    expect(only(gs).googleCredentialsFile).toBeNull();
  });

  it("is refused for any other repository, and must be a mountable absolute path", () => {
    expect(problemsOf(env({ CONFAB_DEST_OFFSITE_GOOGLE_CREDENTIALS_FILE: "/etc/confab/gcs.json" })).join(" ")).toContain("applies only to gs: repositories");
    expect(problemsOf(env({ ...gs, CONFAB_DEST_OFFSITE_GOOGLE_CREDENTIALS_FILE: "gcs.json" })).join(" ")).toContain("must be an absolute path");
    expect(problemsOf(env({ ...gs, CONFAB_DEST_OFFSITE_GOOGLE_CREDENTIALS_FILE: "/etc/a,b.json" })).join(" ")).toContain("must be an absolute path");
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

  it("keeps the allowlist closed and never echoes a key it refuses", () => {
    expect(CREDENTIAL_KEYS).toHaveLength(13);
    for (const key of ["RESTIC_PASSWORD", "RESTIC_REPOSITORY", "RESTIC_PASSWORD_COMMAND", "RESTIC_PASSWORD_FILE", "AWS_ENDPOINT", "HTTPS_PROXY", "SSL_CERT_FILE", "RCLONE_CONFIG", "GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_ACCESS_TOKEN", "LD_PRELOAD"]) {
      const parsed = parseCredentials(`# comment\n${key}=x`);
      expect(parsed.entries).toEqual([]);
      expect(parsed.problems).toHaveLength(1);
      expect(parsed.problems[0]).toMatch(/^line 2 names a key that is not allowed \(allowed: AWS_ACCESS_KEY_ID, /);
      expect(parsed.problems[0]).not.toContain(`${key},`);
    }
  });

  it("does not print an access key id pasted as a key", () => {
    const parsed = parseCredentials("AKIAIOSFODNN7EXAMPLE=wJalrXUtnFEMI");
    expect(parsed.problems.join(" ")).not.toContain("AKIAIOSFODNN7EXAMPLE");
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

describe("TimeoutStartSec against the run's limits", () => {
  it("reads time spans as systemctl show prints them", () => {
    expect(parseSystemdTimespan("4h")).toBe(14_400_000);
    expect(parseSystemdTimespan("1h 30min")).toBe(5_400_000);
    expect(parseSystemdTimespan("2min 30s")).toBe(150_000);
    expect(parseSystemdTimespan("1d 2h")).toBe(93_600_000);
    expect(parseSystemdTimespan("500ms")).toBe(500);
    expect(parseSystemdTimespan("90")).toBe(90_000);
    expect(parseSystemdTimespan("infinity")).toBe(Infinity);
    expect(parseSystemdTimespan("")).toBeNull();
    expect(parseSystemdTimespan("soon")).toBeNull();
    expect(parseSystemdTimespan("4 parsecs")).toBeNull();
  });

  const hour = 3_600_000;
  // The defaults: 72 min local (1 h copy, 30 s grace + 30 s, 60 s health wait, 10 min margin) and 11 min for the image.
  const defaults = { localMs: 72 * 60_000, imageMs: 11 * 60_000 };

  it("is quiet when the unit's timeout covers the local snapshot, the image, and every budget", () => {
    expect(startTimeoutWarnings({ ...defaults, unitTimeoutMs: 4 * hour, budgetsMs: [hour, hour] })).toEqual([]);
    expect(startTimeoutWarnings({ ...defaults, unitTimeoutMs: Infinity, budgetsMs: [hour, hour, hour] })).toEqual([]);
    expect(startTimeoutWarnings({ ...defaults, unitTimeoutMs: null, budgetsMs: [hour, hour, hour] })).toEqual([]);
  });

  it("names the numbers when the unit's timeout is too short for the budgets", () => {
    const [warning, ...rest] = startTimeoutWarnings({ ...defaults, unitTimeoutMs: 4 * hour, budgetsMs: [hour, hour, hour] });
    expect(rest).toEqual([]);
    expect(warning).toContain("TimeoutStartSec is 240 min, less than the 263 min this run may need");
    expect(warning).toContain("72 min for the local snapshot, 11 min to check and pull the restic image, and 180 min of destination budgets (3 destination(s))");
    expect(warning).toContain("recorded as interrupted");
  });

  it("counts the wait for a restore drill to give way the lock", () => {
    const fiveMinutes = 5 * 60_000;
    expect(startTimeoutWarnings({ ...defaults, lockWaitMs: fiveMinutes, unitTimeoutMs: 4 * hour, budgetsMs: [hour, hour] })).toEqual([]);
    const [warning] = startTimeoutWarnings({ ...defaults, lockWaitMs: fiveMinutes, unitTimeoutMs: 203 * 60_000, budgetsMs: [hour, hour] });
    expect(warning).toContain("less than the 208 min this run may need: 5 min waiting for a restore drill to give way, 72 min for the local snapshot");
  });

  it("warns when one run may outlast the daily timer", () => {
    const warnings = startTimeoutWarnings({ ...defaults, unitTimeoutMs: Infinity, budgetsMs: [24 * hour] });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("more than a day");
    // A unit timeout under a day ends the run first, so only the timeout warning applies.
    expect(startTimeoutWarnings({ ...defaults, unitTimeoutMs: 4 * hour, budgetsMs: [24 * hour] }).map((text) => text.slice(0, 16))).toEqual(["TimeoutStartSec "]);
  });
});

describe("TimeoutStopSec against the exit path", () => {
  const defaults = { graceSeconds: 30, healthWaitMs: 60_000, pingMs: 10_000 };

  it("adds the settle wait, the restart, the health wait, and the ping", () => {
    // 30 s grace + 10 s settle + 5 s restart + 60 s health wait + 10 s ping.
    expect(stopBoundMs(defaults)).toBe(115_000);
  });

  it("is quiet when the unit's timeout covers the bound, or is not a systemd unit", () => {
    expect(stopTimeoutWarnings({ ...defaults, unitTimeoutMs: 120_000 })).toEqual([]);
    expect(stopTimeoutWarnings({ ...defaults, unitTimeoutMs: 115_000 })).toEqual([]);
    expect(stopTimeoutWarnings({ ...defaults, unitTimeoutMs: Infinity })).toEqual([]);
    expect(stopTimeoutWarnings({ ...defaults, unitTimeoutMs: null })).toEqual([]);
  });

  it("names the numbers when a longer health wait or grace period no longer fits", () => {
    const [longHealth] = stopTimeoutWarnings({ ...defaults, healthWaitMs: 70_000, unitTimeoutMs: 120_000 });
    expect(longHealth).toContain("TimeoutStopSec is 120 s, less than the 125 s");
    expect(longHealth).toContain("40 s for the stop to finish, 5 s to start workerd, 70 s for it to answer, and 10 s for the ping");
    const [longGrace] = stopTimeoutWarnings({ ...defaults, graceSeconds: 100, unitTimeoutMs: 120_000 });
    expect(longGrace).toContain("less than the 185 s");
  });
});
