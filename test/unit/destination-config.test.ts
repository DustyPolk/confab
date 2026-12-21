import { describe, expect, it } from "vitest";

import {
  CREDENTIAL_KEYS,
  checkSecretFileStats,
  parseCredentials,
  parseDestinations,
  parsePingUrl,
  parseRepository,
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

function problemsOf(settings: Record<string, string>): string[] {
  const parsed = parse(settings);
  return parsed.ok ? [] : parsed.problems;
}

function only(extra: Record<string, string> = {}): Destination {
  const parsed = parse(env(extra));
  if (!parsed.ok) {
    throw new Error(parsed.problems.join("; "));
  }
  return parsed.settings.destinations[0] as Destination;
}

describe("parseDestinations", () => {
  it("returns nothing for a deployment with no destinations", () => {
    expect(parse({})).toEqual({ ok: true, settings: { destinations: [], resticImage: IMAGE } });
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
    ["a bad ID", { CONFAB_DESTINATIONS: "off-site" }, "CONFAB_DESTINATIONS has an ID that is not"],
    ["a lowercase ID", { CONFAB_DESTINATIONS: "offsite" }, "CONFAB_DESTINATIONS has an ID that is not"],
    ["an ID longer than 16 characters", { CONFAB_DESTINATIONS: "OFFSITE,ABCDEFGHIJKLMNOPQ" }, "CONFAB_DESTINATIONS has an ID that is not"],
    ["a relative credentials file", { CONFAB_DEST_OFFSITE_CREDENTIALS_FILE: "creds" }, "CONFAB_DEST_OFFSITE_CREDENTIALS_FILE must be an absolute path"],
    ["a password file with a comma", { CONFAB_DEST_OFFSITE_PASSWORD_FILE: "/etc/a,b" }, "CONFAB_DEST_OFFSITE_PASSWORD_FILE must be an absolute path"],
    ["a credentials file for a local path", { CONFAB_DEST_OFFSITE_REPOSITORY: "/mnt/nas/r" }, "a local repository takes no credentials"],
    ["a keep count in exponent form", { CONFAB_DEST_OFFSITE_KEEP_DAILY: "1e1" }, "KEEP_DAILY"],
    ["an s3 option on a b2 repository", { CONFAB_DEST_OFFSITE_REPOSITORY: "b2:my-bucket:confab", CONFAB_DEST_OFFSITE_OPTIONS: "s3.region=x" }, "applies only to s3:"],
    ["an option set twice", { CONFAB_DEST_OFFSITE_OPTIONS: "s3.region=a s3.region=b" }, "sets s3.region twice"],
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
  ])("refuses %s", (_label, extra, needle) => {
    const parsed = parse(env(extra));
    expect(parsed.ok).toBe(false);
    expect(problemsOf(env(extra)).join("\n")).toContain(needle);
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
