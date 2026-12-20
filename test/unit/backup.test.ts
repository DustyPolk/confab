import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  ALLOWED_CONFIG_FILE_NAMES,
  BACKUP_LOCK_FILE,
  COMPOSE_PROJECT_NAME_PATTERN,
  CONFIG_FILE_DESCRIPTORS,
  CONFIG_FILE_MAX_MODES,
  DEFAULT_BACKUP_DIR,
  DEFAULT_RETENTION,
  DEFAULT_WEEKLY_PROMOTION_WEEKDAY,
  PINNED_IMAGES,
  RESTORE_SAFETY_DIR_NAME,
  SNAPSHOT_SCHEMA_VERSION,
  backupDateFromDate,
  clampConfigFileMode,
  extractWorkerStateLayout,
  formatBackupDate,
  isSafeSnapshotRelativePath,
  isSha256Hex,
  isoWeekIdFor,
  isoWeekOfDate,
  isoWeeksInYear,
  isValidBackupDate,
  isValidComposeProjectName,
  isValidIsoWeek,
  nightlySnapshotId,
  parseBackupDate,
  parseJsonc,
  parsePromotionWeekday,
  parseSnapshotId,
  planBackup,
  planRetention,
  promoteManifestToWeekly,
  shouldPromoteToWeekly,
  snapshotRelativePath,
  validateConfigFileMode,
  validateManifest,
  weekdayName,
  weekdayOfDate,
  weeklySnapshotId,
  weeklySnapshotIdForDate,
} from "../../scripts/lib/backup.mjs";
import {
  parseComposeYaml,
  validateComposeConfig,
  validateComposeYaml,
  validateSnapshotForRestore,
} from "../../scripts/lib/compose.mjs";

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const SHA_C = "c".repeat(64);

type Json = Record<string, any>;

/** A complete, internally consistent nightly manifest fixture. */
function sampleManifest(): Json {
  return {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    complete: true,
    kind: "nightly",
    id: "nightly-2026-12-13",
    backupDate: "2026-12-13",
    weekday: 7,
    week: "2026-W50",
    createdAt: "2026-12-13T08:00:05.123Z",
    promotedFrom: null,
    promotedAt: null,
    tool: { name: "confab-backup", version: "1" },
    deployment: {
      projectName: "confab",
      composeFile: "compose.yaml",
      envFile: "/etc/confab/production.env",
      services: ["caddy", "workerd"],
      dataMount: {
        type: "volume",
        name: "confab_data",
        source: "confab_data",
        target: "/data",
      },
      excludedVolumes: [
        { name: "caddy-data", target: "/data", reason: "reissuable Caddy certificate state" },
        { name: "caddy-config", target: "/config", reason: "reissuable Caddy config state" },
      ],
      composeEnv: { CONFAB_ENV_FILE: "/etc/confab/production.env" },
    },
    worker: {
      name: "confab",
      durableObjectClass: "Workspace",
      storage: "sqlite",
      sqliteDir: "confab-Workspace",
      r2Binding: "FILES",
      r2Bucket: "confab-attachments",
      r2Dir: "r2",
      assetsDir: "./dist/web",
    },
    image: {
      app: {
        ref: "confab:production",
        id: `sha256:${"1".repeat(64)}`,
        created: "2026-12-13T07:00:00.000Z",
        labels: { "org.confab.workerd-version": "1.20261214.1" },
      },
      pinned: {
        workerd: "1.20261214.1",
        workerdImage: "cloudflare/workerd:1.20261214.1",
        caddy: "2.11.9",
        caddyImage: "caddy:2.11.9",
        nodeBuildImage: "node:26.12.1-trixie-slim",
      },
      workerdBase: { ref: "cloudflare/workerd:1.20261214.1", id: `sha256:${"2".repeat(64)}` },
      caddy: { ref: "caddy:2.11.9", id: `sha256:${"3".repeat(64)}` },
      git: { commit: "73b0b26", dirty: false, branch: "main" },
      packageVersion: "0.1.0",
    },
    quiescence: {
      workerdWasRunning: true,
      workerdStopped: true,
      stopExitCode: 0,
      stopDurationMs: 412,
      sqliteWalFiles: 0,
      sqliteShmFiles: 0,
    },
    data: {
      path: "data",
      topLevel: ["cache", "r2", "confab-Workspace"],
      fileCount: 4,
      totalBytes: 4096 + 100 + 0,
      files: [
        { path: "r2/lock", size: 0, sha256: SHA_A },
        { path: "r2/objects/attachment-1", size: 100, sha256: SHA_B },
        { path: "confab-Workspace/metadata.sqlite", size: 2048, sha256: SHA_C },
        { path: "confab-Workspace/workspace.sqlite", size: 2048, sha256: SHA_A },
      ],
    },
    config: {
      files: [
        {
          name: "compose",
          originalPath: "compose.yaml",
          scope: "repo",
          storage: "config/files/compose.yaml",
          size: 2846,
          sha256: SHA_A,
          mode: "0644",
        },
        {
          name: "env",
          originalPath: "/etc/confab/production.env",
          scope: "external",
          storage: "config/files/env",
          size: 512,
          sha256: SHA_B,
          mode: "0640",
        },
        {
          name: "caddyfile",
          originalPath: "docker/Caddyfile",
          scope: "repo",
          storage: "config/files/docker/Caddyfile",
          size: 2333,
          sha256: SHA_C,
          mode: "0644",
        },
      ],
      renderedCompose: {
        storage: "config/compose.rendered.json",
        size: 8192,
        sha256: SHA_A,
      },
      excludedVolumes: ["caddy-data", "caddy-config"],
    },
    retention: {
      keepNightly: DEFAULT_RETENTION.nightly,
      keepWeekly: DEFAULT_RETENTION.weekly,
      weeklyPromotionWeekday: DEFAULT_WEEKLY_PROMOTION_WEEKDAY,
    },
  };
}

describe("backup dates", () => {
  it("parses, validates, and formats real calendar dates only", () => {
    expect(parseBackupDate("2026-12-13")).toEqual({
      date: "2026-12-13",
      year: 2026,
      month: 12,
      day: 13,
    });
    expect(parseBackupDate("2028-02-29").date).toBe("2028-02-29");
    expect(formatBackupDate(2026, 1, 5)).toBe("2026-01-05");

    for (const invalid of [
      "2026-2-3",
      "2026-13-01",
      "2026-00-10",
      "2026-02-30",
      "2027-02-29",
      "2026-12-13T00:00:00Z",
      "not-a-date",
      "",
      " 2026-12-13",
      20261213,
      null,
      undefined,
    ]) {
      expect(isValidBackupDate(invalid), `isValidBackupDate(${String(invalid)})`).toBe(false);
      expect(() => parseBackupDate(invalid as string)).toThrow();
    }
    expect(() => formatBackupDate(2026, 2, 30)).toThrow();
  });

  it("derives the default backup date from the host-local calendar date", () => {
    // 03:00 on Monday 2026-12-14 local time is the backup date 2026-12-14.
    expect(backupDateFromDate(new Date(2026, 11, 14, 3, 0, 0))).toBe("2026-12-14");
    // 23:30 local still names the local date, not a UTC date that rolled over.
    expect(backupDateFromDate(new Date(2026, 11, 14, 23, 30, 0))).toBe("2026-12-14");
    expect(() => backupDateFromDate(new Date("not a date"))).toThrow();
  });
});

describe("ISO weekdays and weeks", () => {
  it("maps calendar dates to ISO weekdays (Monday=1 .. Sunday=7)", () => {
    expect(weekdayOfDate("2026-12-07")).toBe(1);
    expect(weekdayOfDate("2026-12-13")).toBe(7);
    expect(weekdayOfDate("2026-11-15")).toBe(7);
    expect(weekdayName(7)).toBe("sunday");
    expect(weekdayName(1)).toBe("monday");
    expect(() => weekdayName(8)).toThrow();
  });

  it("computes ISO-8601 week numbers across year boundaries", () => {
    const cases: Array<[string, string]> = [
      ["2025-12-29", "2026-W01"],
      ["2026-01-01", "2026-W01"],
      ["2026-11-15", "2026-W46"],
      ["2026-11-22", "2026-W47"],
      ["2026-11-29", "2026-W48"],
      ["2026-12-06", "2026-W49"],
      ["2026-12-07", "2026-W50"],
      ["2026-12-13", "2026-W50"],
      ["2026-12-14", "2026-W51"],
      ["2026-12-31", "2026-W53"],
      ["2027-01-01", "2026-W53"],
      ["2027-01-03", "2026-W53"],
      ["2027-01-04", "2027-W01"],
    ];
    for (const [date, expected] of cases) {
      const week = isoWeekOfDate(date);
      expect(week.id, date).toBe(expected);
      expect(isoWeekIdFor(week.year, week.week)).toBe(expected);
    }
    expect(isoWeeksInYear(2026)).toBe(53);
    expect(isoWeeksInYear(2025)).toBe(52);
    expect(isValidIsoWeek(2026, 53)).toBe(true);
    expect(isValidIsoWeek(2025, 53)).toBe(false);
    expect(isValidIsoWeek(2026, 0)).toBe(false);
    expect(isValidIsoWeek(2026, 54)).toBe(false);
    expect(() => isoWeekIdFor(2026, 54)).toThrow();
  });

  it("parses the weekly promotion weekday from names, numbers, or the default", () => {
    expect(parsePromotionWeekday(undefined)).toBe(7);
    expect(parsePromotionWeekday("")).toBe(7);
    expect(parsePromotionWeekday("sunday")).toBe(7);
    expect(parsePromotionWeekday("SUN")).toBe(7);
    expect(parsePromotionWeekday("monday")).toBe(1);
    expect(parsePromotionWeekday("wed")).toBe(3);
    expect(parsePromotionWeekday(1)).toBe(1);
    expect(parsePromotionWeekday("7")).toBe(7);
    for (const invalid of ["funday", "0", "8", "sunny", 0, 8, 1.5]) {
      expect(() => parsePromotionWeekday(invalid as any)).toThrow();
    }
  });
});

describe("snapshot naming", () => {
  it("builds canonical nightly and weekly snapshot ids", () => {
    expect(nightlySnapshotId("2026-12-13")).toBe("nightly-2026-12-13");
    expect(weeklySnapshotId("2026-W50")).toBe("weekly-2026-W50");
    expect(weeklySnapshotId({ year: 2026, week: 50 })).toBe("weekly-2026-W50");
    expect(weeklySnapshotIdForDate("2026-12-13")).toBe("weekly-2026-W50");
    expect(weeklySnapshotIdForDate("2027-01-01")).toBe("weekly-2026-W53");
    expect(() => weeklySnapshotId("2025-W53")).toThrow();
  });

  it("parses only canonical ids with real dates and ISO weeks", () => {
    expect(parseSnapshotId("nightly-2026-12-13")).toEqual({
      kind: "nightly",
      id: "nightly-2026-12-13",
      date: "2026-12-13",
      week: "2026-W50",
    });
    expect(parseSnapshotId("weekly-2026-W50")).toEqual({
      kind: "weekly",
      id: "weekly-2026-W50",
      week: "2026-W50",
    });
    for (const invalid of [
      "2026-12-13",
      "nightly-2026-02-30",
      "nightly-2026-W50",
      "weekly-2025-W53",
      "weekly-2026-W54",
      "weekly-2026-W00",
      "nightly/2026-12-13",
      "nightly-2026-12-13/",
      "Team",
      "",
      null,
      undefined,
      42,
    ]) {
      expect(parseSnapshotId(invalid), `parseSnapshotId(${String(invalid)})`).toBeNull();
    }
  });

  it("maps snapshots to backup-root-relative directories", () => {
    expect(snapshotRelativePath("nightly", "nightly-2026-12-13")).toBe(
      "nightly/nightly-2026-12-13",
    );
    expect(snapshotRelativePath("weekly", "weekly-2026-W50")).toBe("weekly/weekly-2026-W50");
    expect(() => snapshotRelativePath("nightly", "weekly-2026-W50")).toThrow();
    expect(() => snapshotRelativePath("weekly", "nightly-2026-12-13")).toThrow();
    expect(() => parseSnapshotId("nightly-2026-12-13")?.kind).not.toBe("weekly");
  });
});

describe("backup planning and weekly promotion", () => {
  it("plans nightly ids and promotes Sunday backups to that ISO week", () => {
    expect(planBackup({ backupDate: "2026-12-13" })).toEqual({
      date: "2026-12-13",
      weekday: 7,
      week: "2026-W50",
      nightlyId: "nightly-2026-12-13",
      weeklyId: "weekly-2026-W50",
      promoted: true,
    });
    expect(planBackup({ backupDate: "2026-12-14" })).toEqual({
      date: "2026-12-14",
      weekday: 1,
      week: "2026-W51",
      nightlyId: "nightly-2026-12-14",
      weeklyId: null,
      promoted: false,
    });
    expect(planBackup({ backupDate: "2026-12-14", promotionWeekday: "monday" })).toEqual({
      date: "2026-12-14",
      weekday: 1,
      week: "2026-W51",
      nightlyId: "nightly-2026-12-14",
      weeklyId: "weekly-2026-W51",
      promoted: true,
    });
    expect(planBackup({ backupDate: "2026-12-13", promotionWeekday: 1 }).promoted).toBe(false);
    expect(shouldPromoteToWeekly("2026-12-13")).toBe(true);
    expect(shouldPromoteToWeekly("2026-12-12")).toBe(false);
    expect(shouldPromoteToWeekly("2026-12-12", 6)).toBe(true);
    expect(() => planBackup({ backupDate: "2026-02-30" })).toThrow();
    expect(() => planBackup({ backupDate: "2026-12-13", promotionWeekday: "funday" })).toThrow();
  });

  it("uses the host-local date when no backup date is injected", () => {
    const planned = planBackup({ now: new Date(2026, 11, 14, 3, 0, 0) });
    expect(planned.date).toBe("2026-12-14");
    expect(planned.nightlyId).toBe("nightly-2026-12-14");
    expect(planned.promoted).toBe(false);
  });
});

describe("retention planning", () => {
  const nightlyDates = [
    "2026-11-15",
    "2026-11-22",
    "2026-11-29",
    "2026-12-06",
    "2026-12-07",
    "2026-12-08",
    "2026-12-09",
    "2026-12-10",
    "2026-12-11",
    "2026-12-12",
    "2026-12-13",
  ];
  const nightlyIds = nightlyDates.map((date) => nightlySnapshotId(date));
  const weeklyIds = [
    "weekly-2026-W46",
    "weekly-2026-W47",
    "weekly-2026-W48",
    "weekly-2026-W49",
    "weekly-2026-W50",
  ];

  it("keeps 7 nightly and 4 weekly snapshots and prunes the oldest", () => {
    const plan = planRetention({ nightly: nightlyIds, weekly: weeklyIds });
    expect(plan.keepNightly).toEqual([
      "nightly-2026-12-13",
      "nightly-2026-12-12",
      "nightly-2026-12-11",
      "nightly-2026-12-10",
      "nightly-2026-12-09",
      "nightly-2026-12-08",
      "nightly-2026-12-07",
    ]);
    expect(plan.pruneNightly).toEqual([
      "nightly-2026-11-15",
      "nightly-2026-11-22",
      "nightly-2026-11-29",
      "nightly-2026-12-06",
    ]);
    expect(plan.keepWeekly).toEqual([
      "weekly-2026-W50",
      "weekly-2026-W49",
      "weekly-2026-W48",
      "weekly-2026-W47",
    ]);
    expect(plan.pruneWeekly).toEqual(["weekly-2026-W46"]);
  });

  it("is independent of input order and retains protected snapshots", () => {
    const shuffled = [...nightlyIds].reverse();
    const plan = planRetention({
      nightly: shuffled,
      weekly: [...weeklyIds].reverse(),
      protect: ["nightly-2026-11-15", "weekly-2026-W46"],
    });
    expect(plan.keepNightly).toHaveLength(8);
    expect(plan.keepNightly).toContain("nightly-2026-11-15");
    expect(plan.pruneNightly).toEqual([
      "nightly-2026-11-22",
      "nightly-2026-11-29",
      "nightly-2026-12-06",
    ]);
    expect(plan.keepWeekly).toContain("weekly-2026-W46");
    expect(plan.pruneWeekly).toEqual([]);
  });

  it("does not prune while at or below the limits", () => {
    const plan = planRetention({
      nightly: nightlyIds.slice(0, 7),
      weekly: weeklyIds.slice(0, 4),
    });
    expect(plan.pruneNightly).toEqual([]);
    expect(plan.pruneWeekly).toEqual([]);
    expect(plan.keepNightly).toHaveLength(7);
    expect(plan.keepWeekly).toHaveLength(4);
    expect(planRetention()).toEqual({
      keepNightly: [],
      pruneNightly: [],
      keepWeekly: [],
      pruneWeekly: [],
    });
  });

  it("sorts ISO weeks across year boundaries and honours custom limits", () => {
    const plan = planRetention({
      nightly: ["nightly-2026-12-31", "nightly-2027-01-01", "nightly-2027-01-02"],
      weekly: ["weekly-2026-W52", "weekly-2026-W53", "weekly-2027-W01", "weekly-2027-W02"],
      keepNightly: 2,
      keepWeekly: 2,
    });
    expect(plan.keepNightly).toEqual(["nightly-2027-01-02", "nightly-2027-01-01"]);
    expect(plan.pruneNightly).toEqual(["nightly-2026-12-31"]);
    expect(plan.keepWeekly).toEqual(["weekly-2027-W02", "weekly-2027-W01"]);
    expect(plan.pruneWeekly).toEqual(["weekly-2026-W52", "weekly-2026-W53"]);
  });

  it("rejects malformed snapshot ids and invalid limits", () => {
    expect(() => planRetention({ nightly: ["2026-12-13"] })).toThrow();
    expect(() => planRetention({ nightly: ["weekly-2026-W50"] })).toThrow();
    expect(() => planRetention({ weekly: ["nightly-2026-12-13"] })).toThrow();
    expect(() => planRetention({ nightly: ["nightly-2026-02-30"] })).toThrow();
    expect(() =>
      planRetention({ nightly: ["nightly-2026-12-13", "nightly-2026-12-13"] }),
    ).toThrow();
    expect(() => planRetention({ keepNightly: 0 })).toThrow();
    expect(() => planRetention({ keepWeekly: -1 })).toThrow();
    expect(() => planRetention({ keepNightly: 1.5 })).toThrow();
    expect(() => planRetention({ protect: [1 as any] })).toThrow();
  });
});

describe("snapshot path safety and hashes", () => {
  it("accepts only safe snapshot-relative POSIX paths", () => {
    for (const value of [
      "r2/lock",
      "r2/objects/attachment-1",
      "confab-Workspace/metadata.sqlite",
      "config/files/docker/Caddyfile",
    ]) {
      expect(isSafeSnapshotRelativePath(value), value).toBe(true);
    }
    for (const value of [
      "",
      "/etc/passwd",
      "../escape",
      "r2/../../escape",
      "r2/./lock",
      "r2//lock",
      "r2\\lock",
      "r2/lock/",
      "C:/windows",
      "bad\0name",
      null,
      undefined,
      42,
    ]) {
      expect(isSafeSnapshotRelativePath(value), String(value)).toBe(false);
    }
  });

  it("recognizes lowercase SHA-256 hex digests", () => {
    expect(isSha256Hex(SHA_A)).toBe(true);
    expect(isSha256Hex("A".repeat(64))).toBe(false);
    expect(isSha256Hex("a".repeat(63))).toBe(false);
    expect(isSha256Hex("g".repeat(64))).toBe(false);
    expect(isSha256Hex(null)).toBe(false);
  });
});

describe("JSONC parsing", () => {
  it("parses comments, URLs in strings, escapes, and trailing commas", () => {
    const text = `{
      // line comment
      "name": "confab", // trailing line comment
      "url": "https://example.test/path//not-a-comment",
      /* block comment
         spanning lines */
      "list": [1, 2, 3,],
      "nested": { "a": "quote \\" // still a string", },
      "escapedSlash": "a\\\\b",
    }`;
    expect(parseJsonc(text)).toEqual({
      name: "confab",
      url: "https://example.test/path//not-a-comment",
      list: [1, 2, 3],
      nested: { a: 'quote " // still a string' },
      escapedSlash: "a\\b",
    });
  });

  it("rejects unterminated comments and invalid JSON", () => {
    expect(() => parseJsonc('{ "a": 1 /* never closed }')).toThrow(/block comment/);
    expect(() => parseJsonc('{ "a": }')).toThrow(/Invalid JSONC/);
    expect(() => parseJsonc(42 as any)).toThrow();
  });
});

describe("worker state layout", () => {
  it("extracts the stable Worker name, DO class, SQLite directory, and R2 binding", () => {
    expect(
      extractWorkerStateLayout({
        name: "confab",
        exports: { Workspace: { type: "durable-object", storage: "sqlite" } },
        r2_buckets: [{ binding: "FILES", bucket_name: "confab-attachments" }],
        assets: { directory: "./dist/web" },
      }),
    ).toEqual({
      name: "confab",
      durableObjectClass: "Workspace",
      storage: "sqlite",
      sqliteDir: "confab-Workspace",
      r2Binding: "FILES",
      r2Bucket: "confab-attachments",
      r2Dir: "r2",
      assetsDir: "./dist/web",
    });
  });

  it("rejects layouts that would invalidate existing state", () => {
    const base = {
      name: "confab",
      exports: { Workspace: { type: "durable-object", storage: "sqlite" } },
      r2_buckets: [{ binding: "FILES", bucket_name: "confab-attachments" }],
    };
    expect(() => extractWorkerStateLayout(null)).toThrow();
    expect(() => extractWorkerStateLayout({ ...base, name: "team/chat" })).toThrow(/Worker name/);
    expect(() => extractWorkerStateLayout({ ...base, name: "" })).toThrow(/Worker name/);
    expect(() => extractWorkerStateLayout({ ...base, exports: {} })).toThrow(/durable-object/);
    expect(() =>
      extractWorkerStateLayout({ ...base, exports: { Workspace: { type: "durable-object", storage: "kv" } } }),
    ).toThrow(/sqlite/);
    expect(() =>
      extractWorkerStateLayout({ ...base, r2_buckets: [] }),
    ).toThrow(/R2 bucket/);
    expect(() =>
      extractWorkerStateLayout({
        ...base,
        r2_buckets: [
          { binding: "FILES", bucket_name: "a" },
          { binding: "OTHER", bucket_name: "b" },
        ],
      }),
    ).toThrow(/R2 bucket/);
  });
});

describe("manifest validation", () => {
  it("accepts a complete nightly manifest and rejects none/empty", () => {
    expect(validateManifest(sampleManifest())).toEqual({ ok: true, problems: [] });
    expect(validateManifest(sampleManifest(), { kind: "nightly", id: "nightly-2026-12-13" }).ok).toBe(
      true,
    );
    const missing = validateManifest(null);
    expect(missing.ok).toBe(false);
    expect(missing.problems.length).toBeGreaterThan(0);
  });

  it("accepts a promoted weekly manifest and checks promotion consistency", () => {
    const weekly = promoteManifestToWeekly(sampleManifest(), {
      promotedAt: "2026-12-14T03:05:00.000Z",
    }) as Json;
    expect(weekly.kind).toBe("weekly");
    expect(weekly.id).toBe("weekly-2026-W50");
    expect(weekly.promotedFrom).toBe("nightly-2026-12-13");
    expect(weekly.promotedAt).toBe("2026-12-14T03:05:00.000Z");
    expect(weekly.createdAt).toBe("2026-12-14T03:05:00.000Z");
    expect(validateManifest(weekly, { kind: "weekly", id: "weekly-2026-W50" })).toEqual({
      ok: true,
      problems: [],
    });

    const wrongSource = structuredClone(weekly);
    wrongSource.promotedFrom = "nightly-2026-12-06";
    expect(validateManifest(wrongSource).ok).toBe(false);
    const nightlyWithPromotion = sampleManifest();
    nightlyWithPromotion.promotedFrom = "nightly-2026-12-13";
    expect(validateManifest(nightlyWithPromotion).ok).toBe(false);
  });

  it("does not mutate the nightly manifest during promotion and refuses invalid inputs", () => {
    const nightly = sampleManifest();
    const before = JSON.stringify(nightly);
    const weekly = promoteManifestToWeekly(nightly, { promotedAt: "2026-12-14T03:05:00.000Z" });
    expect(JSON.stringify(nightly)).toBe(before);
    expect(weekly).not.toBe(nightly);

    const alreadyWeekly = promoteManifestToWeekly(nightly, {
      promotedAt: "2026-12-14T03:05:00.000Z",
    });
    expect(() => promoteManifestToWeekly(alreadyWeekly)).toThrow(/invalid nightly manifest/);
    expect(() =>
      promoteManifestToWeekly(sampleManifest(), { promotedAt: "not-a-timestamp" }),
    ).toThrow(/promotedAt/);
    const broken = sampleManifest();
    broken.data.files[0].sha256 = "nope";
    expect(() => promoteManifestToWeekly(broken)).toThrow(/invalid nightly manifest/);
  });

  it("reports identity, quiescence, and schema problems", () => {
    const cases: Array<[string, (m: Json) => void]> = [
      ["schemaVersion", (m) => (m.schemaVersion = 2)],
      ["complete", (m) => (m.complete = false)],
      ["kind", (m) => (m.kind = "monthly")],
      ["id", (m) => (m.id = "nightly-2026-02-30")],
      ["id mismatch", (m) => (m.kind = "weekly")],
      ["backupDate", (m) => (m.backupDate = "2026-12-12")],
      ["weekday", (m) => (m.weekday = 1)],
      ["week", (m) => (m.week = "2026-W51")],
      ["createdAt", (m) => (m.createdAt = "yesterday")],
      ["tool", (m) => delete m.tool],
      ["workerdStopped", (m) => (m.quiescence.workerdStopped = false)],
      ["stopExitCode", (m) => (m.quiescence.stopExitCode = 137)],
      ["wal", (m) => (m.quiescence.sqliteWalFiles = 1)],
    ];
    for (const [label, mutate] of cases) {
      const manifest = sampleManifest();
      mutate(manifest);
      const result = validateManifest(manifest);
      expect(result.ok, label).toBe(false);
      expect(result.problems.length, label).toBeGreaterThan(0);
    }
  });

  it("reports data-section problems including missing SQLite/R2 and unsafe paths", () => {
    const cases: Array<[string, (m: Json) => void]> = [
      [
        "unsafe path",
        (m) => {
          m.data.files[0].path = "../escape";
          m.data.topLevel = ["cache", "r2", "confab-Workspace"];
        },
      ],
      [
        "bad hash",
        (m) => {
          m.data.files[0].sha256 = "A".repeat(64);
        },
      ],
      [
        "fileCount",
        (m) => {
          m.data.fileCount = 99;
        },
      ],
      [
        "totalBytes",
        (m) => {
          m.data.totalBytes = 1;
        },
      ],
      [
        "topLevel missing r2",
        (m) => {
          m.data.topLevel = ["cache", "confab-Workspace"];
        },
      ],
      [
        "no sqlite",
        (m) => {
          m.data.files = m.data.files.filter((f: Json) => !f.path.endsWith(".sqlite"));
          m.data.fileCount = m.data.files.length;
          m.data.totalBytes = m.data.files.reduce((sum: number, f: Json) => sum + f.size, 0);
        },
      ],
      [
        "no r2",
        (m) => {
          m.data.files = m.data.files.filter((f: Json) => !f.path.startsWith("r2/"));
          m.data.fileCount = m.data.files.length;
          m.data.totalBytes = m.data.files.reduce((sum: number, f: Json) => sum + f.size, 0);
        },
      ],
      [
        "wal leaked into snapshot",
        (m) => {
          m.data.files.push({
            path: "confab-Workspace/workspace.sqlite-wal",
            size: 0,
            sha256: SHA_A,
          });
          m.data.fileCount = m.data.files.length;
        },
      ],
      [
        "duplicate path",
        (m) => {
          m.data.files.push({ ...m.data.files[0] });
          m.data.fileCount = m.data.files.length;
          m.data.totalBytes = m.data.files.reduce((sum: number, f: Json) => sum + f.size, 0);
        },
      ],
    ];
    for (const [label, mutate] of cases) {
      const manifest = sampleManifest();
      mutate(manifest);
      const result = validateManifest(manifest);
      expect(result.ok, label).toBe(false);
    }
  });

  it("reports config, image, and worker problems", () => {
    const cases: Array<[string, (m: Json) => void]> = [
      ["missing env", (m) => (m.config.files = m.config.files.filter((f: Json) => f.name !== "env"))],
      ["missing compose", (m) => (m.config.files = m.config.files.filter((f: Json) => f.name !== "compose"))],
      ["unsafe config storage", (m) => (m.config.files[0].storage = "config/../../etc/passwd")],
      ["bad mode", (m) => (m.config.files[0].mode = "999")],
      ["repo traversal", (m) => {
        m.config.files[0].scope = "repo";
        m.config.files[0].originalPath = "../outside.yaml";
      }],
      ["external relative", (m) => (m.config.files[1].originalPath = "relative.env")],
      ["rendered compose missing", (m) => delete m.config.renderedCompose],
      ["image id", (m) => (m.image.app.id = "confab:production")],
      ["pinned workerd", (m) => (m.image.pinned.workerd = "")],
      ["pinned caddy", (m) => delete m.image.pinned.caddy],
      ["worker name", (m) => (m.worker.name = "other-chat")],
      ["sqliteDir", (m) => (m.worker.sqliteDir = "wrong-Workspace")],
      ["r2Dir", (m) => (m.worker.r2Dir = "files")],
      ["retention counts", (m) => (m.retention.keepNightly = 0)],
      ["retention weekday", (m) => (m.retention.weeklyPromotionWeekday = 8)],
    ];
    for (const [label, mutate] of cases) {
      const manifest = sampleManifest();
      mutate(manifest);
      const result = validateManifest(manifest);
      expect(result.ok, label).toBe(false);
    }
  });

  it("allowlists config.files[].name and forbids external scope outside env and compose", () => {
    expect([...ALLOWED_CONFIG_FILE_NAMES]).toEqual([
      "compose",
      "env",
      "caddyfile",
      "dockerfile",
      "wrangler",
      "package",
      "lockfile",
      "buildScript",
    ]);

    const withAllAllowlisted = sampleManifest();
    withAllAllowlisted.config.files.push(
      {
        name: "dockerfile",
        originalPath: "docker/production.Dockerfile",
        scope: "repo",
        storage: "config/files/docker/production.Dockerfile",
        size: 100,
        sha256: SHA_A,
        mode: "0644",
      },
      {
        name: "wrangler",
        originalPath: "wrangler.jsonc",
        scope: "repo",
        storage: "config/files/wrangler.jsonc",
        size: 100,
        sha256: SHA_A,
        mode: "0644",
      },
      {
        name: "package",
        originalPath: "package.json",
        scope: "repo",
        storage: "config/files/package.json",
        size: 100,
        sha256: SHA_A,
        mode: "0644",
      },
      {
        name: "lockfile",
        originalPath: "pnpm-lock.yaml",
        scope: "repo",
        storage: "config/files/pnpm-lock.yaml",
        size: 100,
        sha256: SHA_A,
        mode: "0644",
      },
      {
        name: "buildScript",
        originalPath: "scripts/build.mjs",
        scope: "repo",
        storage: "config/files/scripts/build.mjs",
        size: 100,
        sha256: SHA_A,
        mode: "0755",
      },
    );
    expect(validateManifest(withAllAllowlisted)).toEqual({ ok: true, problems: [] });

    // Unknown config file name must be rejected even with repo scope.
    const unknownName = sampleManifest();
    unknownName.config.files.push({
      name: "cronJob",
      originalPath: "scripts/pwn.sh",
      scope: "repo",
      storage: "config/files/pwn.sh",
      size: 10,
      sha256: SHA_A,
      mode: "0644",
    });
    const unknownResult = validateManifest(unknownName);
    expect(unknownResult.ok).toBe(false);
    expect(unknownResult.problems.join(" ")).toMatch(/allowlist|not allowed|unknown/i);

    // Non-env/compose entries must never use external scope.
    for (const name of ["caddyfile", "dockerfile", "wrangler", "package", "lockfile", "buildScript"]) {
      const externalOther = sampleManifest();
      externalOther.config.files = externalOther.config.files.filter((f: Json) => f.name !== name);
      externalOther.config.files.push({
        name,
        originalPath: "/etc/cron.d/pwn",
        scope: "external",
        storage: `config/files/${name}-ext`,
        size: 10,
        sha256: SHA_A,
        mode: "0644",
      });
      const result = validateManifest(externalOther);
      expect(result.ok, `external ${name}`).toBe(false);
      expect(result.problems.join(" "), `external ${name}`).toMatch(/external/i);
    }

    // compose may also use external scope (operator specifies CONFAB_COMPOSE_FILE).
    const externalCompose = sampleManifest();
    externalCompose.config.files[0].scope = "external";
    externalCompose.config.files[0].originalPath = "/etc/confab/compose.yaml";
    expect(validateManifest(externalCompose)).toEqual({ ok: true, problems: [] });
  });

  it("pins every repo-scoped config entry to its canonical path via one declarative descriptor table", () => {
    expect(Object.keys(CONFIG_FILE_DESCRIPTORS)).toEqual([...ALLOWED_CONFIG_FILE_NAMES]);
    expect(CONFIG_FILE_DESCRIPTORS).toEqual({
      compose: { name: "compose", scope: "operator", canonicalPath: null, maxMode: 0o644, buildInput: false },
      env: { name: "env", scope: "operator", canonicalPath: null, maxMode: 0o640, buildInput: false },
      caddyfile: { name: "caddyfile", scope: "repo", canonicalPath: "docker/Caddyfile", maxMode: 0o644, buildInput: false },
      dockerfile: {
        name: "dockerfile",
        scope: "repo",
        canonicalPath: "docker/production.Dockerfile",
        maxMode: 0o644,
        buildInput: true,
      },
      wrangler: { name: "wrangler", scope: "repo", canonicalPath: "wrangler.jsonc", maxMode: 0o644, buildInput: true },
      package: { name: "package", scope: "repo", canonicalPath: "package.json", maxMode: 0o644, buildInput: true },
      lockfile: { name: "lockfile", scope: "repo", canonicalPath: "pnpm-lock.yaml", maxMode: 0o644, buildInput: true },
      buildScript: { name: "buildScript", scope: "repo", canonicalPath: "scripts/build.mjs", maxMode: 0o755, buildInput: true },
    });

    // Reject path-swapping attacks targeting .git/hooks or arbitrary repo files under allowlisted names.
    const attackCases: Array<[string, string, string]> = [
      ["buildScript", ".git/hooks/post-checkout", "0755"],
      ["buildScript", "scripts/restore.mjs", "0755"],
      ["caddyfile", ".git/hooks/pre-commit", "0644"],
      ["caddyfile", "docker/other-Caddyfile", "0644"],
      ["dockerfile", "Dockerfile", "0644"],
      ["wrangler", "wrangler.dev.jsonc", "0644"],
      ["package", "sub/package.json", "0644"],
      ["lockfile", "other-lock.yaml", "0644"],
    ];
    for (const [name, badPath, mode] of attackCases) {
      const manifest = sampleManifest();
      manifest.config.files = manifest.config.files.filter((f: Json) => f.name !== name);
      manifest.config.files.push({
        name,
        originalPath: badPath,
        scope: "repo",
        storage: `config/files/${name}-tampered`,
        size: 32,
        sha256: SHA_A,
        mode,
      });
      const result = validateManifest(manifest);
      expect(result.ok, `${name} -> ${badPath}`).toBe(false);
      expect(result.problems.join(" "), `${name} -> ${badPath}`).toMatch(/canonical/i);
    }

    // Executable mode is permitted only for buildScript and rejected for every other config entry.
    for (const name of ["compose", "env", "caddyfile", "dockerfile", "wrangler", "package", "lockfile"]) {
      expect(validateConfigFileMode(name, "0755").ok, `${name} 0755`).toBe(false);
    }
    expect(validateConfigFileMode("buildScript", "0755").ok).toBe(true);
  });

  it("validates deployment.projectName against Docker Compose's safe project-name pattern", () => {
    expect(COMPOSE_PROJECT_NAME_PATTERN).toBeInstanceOf(RegExp);
    for (const valid of ["confab", "confab_1", "a", "0confab-backup-test-123", "a".repeat(63)]) {
      expect(isValidComposeProjectName(valid), valid).toBe(true);
      const manifest = sampleManifest();
      manifest.deployment.projectName = valid;
      expect(validateManifest(manifest).ok, valid).toBe(true);
    }

    for (const invalid of [
      "",
      "-f",
      "--project-directory=/tmp",
      "_leading-underscore",
      "Confab",
      "con fab",
      "team/chat",
      "team;rm",
      "team.chat",
      "a".repeat(64),
      null,
      123,
    ]) {
      expect(isValidComposeProjectName(invalid), String(invalid)).toBe(false);
      const manifest = sampleManifest();
      manifest.deployment.projectName = invalid;
      const result = validateManifest(manifest);
      expect(result.ok, String(invalid)).toBe(false);
      expect(result.problems.join(" "), String(invalid)).toMatch(/projectName/i);
    }
  });

  it("rejects setuid/setgid/sticky modes and enforces per-file permission ceilings", () => {
    expect(CONFIG_FILE_MAX_MODES.env).toBe(0o640);
    expect(CONFIG_FILE_MAX_MODES.compose).toBe(0o644);
    expect(CONFIG_FILE_MAX_MODES.buildScript).toBe(0o755);

    // Valid modes within each ceiling.
    expect(validateConfigFileMode("env", "0640")).toEqual({ ok: true, mode: 0o640, problems: [] });
    expect(validateConfigFileMode("env", "0600")).toEqual({ ok: true, mode: 0o600, problems: [] });
    expect(validateConfigFileMode("compose", "0644")).toEqual({ ok: true, mode: 0o644, problems: [] });
    expect(validateConfigFileMode("compose", "644")).toEqual({ ok: true, mode: 0o644, problems: [] });
    expect(validateConfigFileMode("buildScript", "0755")).toEqual({ ok: true, mode: 0o755, problems: [] });
    expect(validateConfigFileMode("buildScript", "0644")).toEqual({ ok: true, mode: 0o644, problems: [] });

    // Special bits rejected on every file type.
    for (const specialMode of ["4755", "2755", "1777", "4644", "2640", "1644", "6644"]) {
      const direct = validateConfigFileMode("buildScript", specialMode);
      expect(direct.ok, `direct ${specialMode}`).toBe(false);
      expect(direct.problems.join(" "), `direct ${specialMode}`).toMatch(/setuid|setgid|sticky|special/i);

      const manifest = sampleManifest();
      manifest.config.files[0].mode = specialMode;
      expect(validateManifest(manifest).ok, `manifest ${specialMode}`).toBe(false);
    }

    // Ceiling violations rejected.
    const ceilingCases: Array<[string, string]> = [
      ["env", "0644"],
      ["env", "0660"],
      ["env", "0755"],
      ["env", "0666"],
      ["compose", "0755"],
      ["compose", "0664"],
      ["compose", "0666"],
      ["caddyfile", "0755"],
      ["wrangler", "0700"],
      ["buildScript", "0775"],
      ["buildScript", "0777"],
    ];
    for (const [name, mode] of ceilingCases) {
      const result = validateConfigFileMode(name, mode);
      expect(result.ok, `${name} ${mode}`).toBe(false);
      expect(result.problems.join(" "), `${name} ${mode}`).toMatch(/exceed|ceiling|maximum|permission/i);
    }

    // Manifest rejects world-readable env and executable compose.
    const worldReadableEnv = sampleManifest();
    worldReadableEnv.config.files[1].mode = "0644";
    expect(validateManifest(worldReadableEnv).ok).toBe(false);

    const execCompose = sampleManifest();
    execCompose.config.files[0].mode = "0755";
    expect(validateManifest(execCompose).ok).toBe(false);

    // Clamping helper strips special bits and over-ceiling bits cleanly.
    expect(clampConfigFileMode("env", 0o4644)).toBe(0o640);
    expect(clampConfigFileMode("compose", 0o2664)).toBe(0o644);
    expect(clampConfigFileMode("buildScript", 0o4777)).toBe(0o755);
  });
});

describe("in-memory Compose validation", () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  const repoComposeYaml = fs.readFileSync(path.join(repoRoot, "compose.yaml"), "utf8");

  function sampleRenderedCompose(): Json {
    return {
      name: "confab",
      services: {
        workerd: {
          build: {
            context: "/opt/confab",
            dockerfile: "docker/production.Dockerfile",
          },
          image: PINNED_IMAGES.app,
          restart: "unless-stopped",
          user: "65532:65532",
          read_only: true,
          cap_drop: ["ALL"],
          security_opt: ["no-new-privileges:true"],
          stop_grace_period: 30_000_000_000,
          expose: ["8787"],
          volumes: [
            { type: "volume", source: "data", target: "/data", volume: {} },
            {
              type: "bind",
              source: "/etc/confab/production.env",
              target: "/etc/confab/production.env",
              read_only: true,
            },
          ],
          networks: { backend: null },
        },
        caddy: {
          image: PINNED_IMAGES.caddy,
          restart: "unless-stopped",
          read_only: true,
          cap_drop: ["ALL"],
          cap_add: ["NET_BIND_SERVICE"],
          security_opt: ["no-new-privileges:true"],
          stop_grace_period: 10_000_000_000,
          depends_on: { workerd: { condition: "service_started", required: true } },
          ports: [
            { mode: "ingress", host_ip: "0.0.0.0", target: 80, published: "80", protocol: "tcp" },
            { mode: "ingress", host_ip: "0.0.0.0", target: 443, published: "443", protocol: "tcp" },
          ],
          volumes: [
            {
              type: "bind",
              source: "/opt/confab/docker/Caddyfile",
              target: "/etc/caddy/Caddyfile",
              read_only: true,
            },
            { type: "volume", source: "caddy-data", target: "/data", volume: {} },
            { type: "volume", source: "caddy-config", target: "/config", volume: {} },
          ],
          networks: { edge: null, backend: null },
        },
      },
      networks: {
        edge: { driver: "bridge" },
        backend: { driver: "bridge", internal: true },
      },
      volumes: {
        data: {},
        "caddy-data": {},
        "caddy-config": {},
      },
    };
  }

  it("parses and validates the repository compose.yaml in memory", () => {
    const parsed = parseComposeYaml(repoComposeYaml) as Json;
    expect(parsed.name).toBe("confab");
    expect(Object.keys(parsed.services).sort()).toEqual(["caddy", "workerd"]);
    expect(parsed.services.workerd.image).toBe(PINNED_IMAGES.app);
    expect(parsed.services.caddy.image).toBe(PINNED_IMAGES.caddy);

    const result = validateComposeYaml(repoComposeYaml, {
      expectedWorkerdImage: PINNED_IMAGES.app,
      expectedCaddyImage: PINNED_IMAGES.caddy,
    });
    expect(result.ok).toBe(true);
    expect(result.problems).toEqual([]);
  });

  it("validates rendered Compose JSON with resolved operator env and Caddyfile paths", () => {
    const result = validateComposeConfig(sampleRenderedCompose(), {
      mode: "rendered",
      expectedWorkerdImage: PINNED_IMAGES.app,
      expectedCaddyImage: PINNED_IMAGES.caddy,
      expectedEnvFile: "/etc/confab/production.env",
      expectedCaddyfile: "/opt/confab/docker/Caddyfile",
    });
    expect(result).toEqual({ ok: true, problems: [] });

    // Real `docker compose config --format json` emits null command/entrypoint and expands caddy's env_file into environment.
    const dockerRendered = sampleRenderedCompose();
    dockerRendered.services.workerd.command = null;
    dockerRendered.services.workerd.entrypoint = null;
    dockerRendered.services.caddy.command = null;
    dockerRendered.services.caddy.entrypoint = null;
    dockerRendered.services.caddy.environment = {
      APP_URL: "https://chat.example.com",
      ENVIRONMENT: "production",
      CONFAB_ACME_EMAIL: "ops@example.com",
      CONFAB_DOMAIN: "chat.example.com",
      TRUST_PROXY_CLIENT_IP: "true",
    };
    dockerRendered.services.caddy.volumes[0].bind = {};
    dockerRendered.networks.backend = {
      name: "confab_backend",
      driver: "bridge",
      ipam: {},
      internal: true,
    };
    dockerRendered.networks.edge = {
      name: "confab_edge",
      driver: "bridge",
      ipam: {},
    };
    dockerRendered.volumes = {
      data: { name: "confab_data" },
      "caddy-data": { name: "confab_caddy-data" },
      "caddy-config": { name: "confab_caddy-config" },
    };
    expect(
      validateComposeConfig(dockerRendered, {
        mode: "rendered",
        expectedWorkerdImage: PINNED_IMAGES.app,
        expectedCaddyImage: PINNED_IMAGES.caddy,
        expectedEnvFile: "/etc/confab/production.env",
        expectedCaddyfile: "/opt/confab/docker/Caddyfile",
      }),
    ).toEqual({ ok: true, problems: [] });
  });

  it("refuses volume entries with sub-options beyond the short syntax's, rendered and raw", () => {
    const renderOptions = {
      mode: "rendered" as const,
      expectedWorkerdImage: PINNED_IMAGES.app,
      expectedCaddyImage: PINNED_IMAGES.caddy,
      expectedEnvFile: "/etc/confab/production.env",
      expectedCaddyfile: "/opt/confab/docker/Caddyfile",
    };
    const cases: Array<[string, (compose: Json) => void]> = [
      ["volume.subpath on Caddy /data", (c) => (c.services.caddy.volumes[1].volume = { subpath: "x" })],
      [
        "volume.subpath leaving workerd's volume",
        (c) => (c.services.workerd.volumes[0].volume = { subpath: "../confab_caddy-data/_data" }),
      ],
      ["volume.nocopy", (c) => (c.services.workerd.volumes[0].volume = { nocopy: true })],
      [
        "bind.propagation on the Caddyfile",
        (c) => (c.services.caddy.volumes[0].bind = { propagation: "rshared", create_host_path: true }),
      ],
      ["bind.selinux on the env file", (c) => (c.services.workerd.volumes[1].bind = { selinux: "Z" })],
      ["bind options on a volume", (c) => (c.services.caddy.volumes[1].bind = {})],
      ["consistency", (c) => (c.services.caddy.volumes[2].consistency = "cached")],
    ];
    for (const [label, mutate] of cases) {
      const compose = sampleRenderedCompose();
      mutate(compose);
      const result = validateComposeConfig(compose, renderOptions);
      expect(result.ok, label).toBe(false);
      expect(result.problems.join(" "), label).toMatch(/volumes\[\d\]/);
    }

    // What Compose itself renders for the short syntax stays accepted.
    const shortSyntax = sampleRenderedCompose();
    shortSyntax.services.caddy.volumes[0].bind = { create_host_path: true };
    expect(validateComposeConfig(shortSyntax, renderOptions)).toEqual({ ok: true, problems: [] });

    const rawSubpath = repoComposeYaml.replace(
      "        source: data\n        target: /data\n",
      "        source: data\n        target: /data\n        volume:\n          subpath: ../confab_caddy-data/_data\n",
    );
    expect(rawSubpath).not.toBe(repoComposeYaml);
    expect(validateComposeYaml(rawSubpath).ok).toBe(false);
  });

  it("accepts the email settings in Caddy's rendered environment from a snapshot whose compose.yaml gave Caddy the env file", () => {
    const compose = sampleRenderedCompose();
    compose.services.caddy.environment = {
      APP_URL: "https://chat.example.com",
      CONFAB_DOMAIN: "chat.example.com",
      CONFAB_ACME_EMAIL: "ops@example.com",
      SMTP_HOST: "smtp.example.com",
      SMTP_PORT: "587",
      SMTP_SECURITY: "starttls",
      SMTP_USERNAME: "apikey",
      SMTP_PASSWORD: "example-password",
      MAIL_FROM: "Confab <noreply@example.com>",
    };
    expect(
      validateComposeConfig(compose, {
        mode: "rendered",
        expectedWorkerdImage: PINNED_IMAGES.app,
        expectedCaddyImage: PINNED_IMAGES.caddy,
        expectedEnvFile: "/etc/confab/production.env",
        expectedCaddyfile: "/opt/confab/docker/Caddyfile",
      }),
    ).toEqual({ ok: true, problems: [] });
  });

  describe("Caddy's rendered environment from a compose.yaml that gave Caddy the env file", () => {
    const envExample = fs.readFileSync(path.join(repoRoot, "env", "production.env.example"), "utf8");
    // Every setting the example documents, commented out or not.
    const exampleKeys = [...new Set([...envExample.matchAll(/^#?[ \t]*([A-Z][A-Z0-9_]*)=/gm)].map((m) => m[1]!))];

    it("finds the settings in the env example", () => {
      expect(exampleKeys).toEqual(expect.arrayContaining(["APP_URL", "COMPOSE_FILE", "SMTP_PASSWORD", "MAIL_FROM"]));
      expect(exampleKeys.length).toBeGreaterThan(60);
    });

    it("accepts every setting the env example documents, so such a snapshot stays restorable", () => {
      const compose = sampleRenderedCompose();
      compose.services.caddy.environment = Object.fromEntries(exampleKeys.map((key) => [key, "x"]));
      const result = validateComposeConfig(compose, {
        mode: "rendered",
        expectedWorkerdImage: PINNED_IMAGES.app,
        expectedCaddyImage: PINNED_IMAGES.caddy,
        expectedEnvFile: "/etc/confab/production.env",
        expectedCaddyfile: "/opt/confab/docker/Caddyfile",
      });
      expect(result).toEqual({ ok: true, problems: [] });
    });
  });

  describe("the checks a restore runs, at backup time", () => {
    const envText = "APP_URL=https://chat.example.com\nCOMPOSE_FILE=compose.yaml:compose.email.yaml\n";
    function withEgress(): Json {
      const compose = sampleRenderedCompose();
      compose.services.workerd.networks = { backend: null, egress: null };
      compose.networks.egress = {
        name: "confab_egress",
        driver: "bridge",
        driver_opts: { "com.docker.network.bridge.name": "confab-egress" },
      };
      return compose;
    }
    const base = {
      composeYaml: repoComposeYaml,
      envText,
      envFile: "/etc/confab/production.env",
      workerdImage: PINNED_IMAGES.app,
      caddyImage: PINNED_IMAGES.caddy,
      projectName: "confab",
    };

    it("pass for the shipped compose.yaml with the email override on", () => {
      expect(validateSnapshotForRestore({ ...base, rendered: withEgress() })).toEqual([]);
    });

    it("name each part a restore would refuse, without quoting the env file", () => {
      const rendered = withEgress();
      rendered.services.caddy.volumes[1].source = "data";
      const problems = validateSnapshotForRestore({
        ...base,
        composeYaml: repoComposeYaml.replace("name: confab\n", "name: evil\n"),
        envText: `${envText}COMPOSE_PROFILES=secret-value\n`,
        rendered,
      });
      expect(problems.some((p) => p.startsWith("compose.yaml: ") && p.includes("evil"))).toBe(true);
      expect(problems.some((p) => p.startsWith("env file: ") && p.includes("line 3"))).toBe(true);
      expect(problems.some((p) => p.startsWith("rendered configuration: ") && p.includes("caddy"))).toBe(true);
      expect(problems.join(" ")).not.toContain("secret-value");
    });
  });

  describe("the compose.email.yaml egress network", () => {
    const renderOptions = {
      mode: "rendered",
      expectedWorkerdImage: PINNED_IMAGES.app,
      expectedCaddyImage: PINNED_IMAGES.caddy,
      expectedEnvFile: "/etc/confab/production.env",
      expectedCaddyfile: "/opt/confab/docker/Caddyfile",
    } as const;

    function withEgress(): Json {
      const compose = sampleRenderedCompose();
      compose.services.workerd.networks = { backend: null, egress: null };
      compose.networks.egress = {
        name: "confab_egress",
        driver: "bridge",
        driver_opts: { "com.docker.network.bridge.name": "confab-egress" },
        ipam: {},
      };
      return compose;
    }

    it("accepts workerd on backend and the egress bridge the override declares", () => {
      expect(validateComposeConfig(withEgress(), { ...renderOptions, emailOverride: true })).toEqual({
        ok: true,
        problems: [],
      });
    });

    it("ties the egress network to the env file's COMPOSE_FILE", () => {
      const egressWithoutOverride = validateComposeConfig(withEgress(), { ...renderOptions, emailOverride: false });
      expect(egressWithoutOverride.ok).toBe(false);
      expect(egressWithoutOverride.problems.join(" ")).toMatch(/compose\.email\.yaml/);
      const overrideWithoutEgress = validateComposeConfig(sampleRenderedCompose(), {
        ...renderOptions,
        emailOverride: true,
      });
      expect(overrideWithoutEgress.ok).toBe(false);
      expect(overrideWithoutEgress.problems.join(" ")).toMatch(/compose\.email\.yaml/);
      expect(validateComposeConfig(sampleRenderedCompose(), renderOptions)).toEqual({ ok: true, problems: [] });
    });

    it("matches what docker compose renders for compose.yaml plus compose.email.yaml", () => {
      const override = parseComposeYaml(fs.readFileSync(path.join(repoRoot, "compose.email.yaml"), "utf8")) as Json;
      expect(override.services.workerd.networks).toEqual(["egress"]);
      expect(override.networks.egress.driver_opts).toEqual(withEgress().networks.egress.driver_opts);
    });

    it("rejects any other shape", () => {
      const cases: Array<[string, (compose: Json) => void]> = [
        ["egress without a pinned bridge name", (c) => delete c.networks.egress.driver_opts],
        ["bridge name over 15 characters", (c) => (c.networks.egress.driver_opts["com.docker.network.bridge.name"] = "confab-egress-xx")],
        ["bridge name with a slash", (c) => (c.networks.egress.driver_opts["com.docker.network.bridge.name"] = "br/0")],
        ["extra driver option", (c) => (c.networks.egress.driver_opts["com.docker.network.bridge.gateway_mode_ipv4"] = "routed")],
        ["non-bridge driver", (c) => (c.networks.egress.driver = "macvlan")],
        ["external egress network", (c) => (c.networks.egress.external = true)],
        ["caddy attached to egress", (c) => (c.services.caddy.networks = { edge: null, backend: null, egress: null })],
        ["workerd on egress without backend", (c) => (c.services.workerd.networks = { egress: null })],
        ["workerd on egress with no egress network declared", (c) => delete c.networks.egress],
        ["workerd on edge as well", (c) => (c.services.workerd.networks = { backend: null, egress: null, edge: null })],
      ];
      for (const [label, mutate] of cases) {
        const compose = withEgress();
        mutate(compose);
        const result = validateComposeConfig(compose, { ...renderOptions, emailOverride: true });
        expect(result.ok, label).toBe(false);
      }
    });

    it("stays out of the raw compose.yaml a restore writes", () => {
      const withRawEgress = repoComposeYaml.replace(
        "    networks:\n      - backend\n",
        "    networks:\n      - backend\n      - egress\n",
      );
      const result = validateComposeYaml(withRawEgress);
      expect(result.ok).toBe(false);
      expect(result.problems.join(" ")).toMatch(/services\.workerd\.networks/);
    });
  });

  describe("each named volume stays with its own service", () => {
    const renderOptions = {
      mode: "rendered",
      expectedWorkerdImage: PINNED_IMAGES.app,
      expectedCaddyImage: PINNED_IMAGES.caddy,
      expectedEnvFile: "/etc/confab/production.env",
      expectedCaddyfile: "/opt/confab/docker/Caddyfile",
    } as const;

    it("refuses a rendered Caddy, or workerd, that mounts the other service's volume", () => {
      const cases: Array<[string, (c: Json) => void]> = [
        ["caddy mounts workerd's data at /data", (c) => (c.services.caddy.volumes[1].source = "data")],
        ["caddy mounts workerd's data at /config", (c) => (c.services.caddy.volumes[2].source = "data")],
        ["caddy swaps its own two volumes", (c) => {
          c.services.caddy.volumes[1].source = "caddy-config";
          c.services.caddy.volumes[2].source = "caddy-data";
        }],
        ["workerd mounts caddy-data at /data", (c) => (c.services.workerd.volumes[0].source = "caddy-data")],
        ["caddy-data is another name for workerd's volume", (c) => (c.volumes["caddy-data"] = { name: "confab_data" })],
        ["data is another project's volume", (c) => (c.volumes.data = { name: "other_data" })],
      ];
      for (const [label, mutate] of cases) {
        const compose = sampleRenderedCompose();
        mutate(compose);
        const result = validateComposeConfig(compose, renderOptions);
        expect(result.ok, label).toBe(false);
      }
    });

    it("refuses the same in the raw compose.yaml a restore writes", () => {
      const cases: Array<[string, string]> = [
        ["caddy short syntax data:/data", repoComposeYaml.replace("      - caddy-data:/data\n", "      - data:/data\n")],
        ["caddy short syntax data:/config", repoComposeYaml.replace("      - caddy-config:/config\n", "      - data:/config\n")],
        ["workerd long syntax caddy-data", repoComposeYaml.replace("        source: data\n", "        source: caddy-data\n")],
        ["caddy-data named as workerd's volume", repoComposeYaml.replace("  caddy-data:\n", "  caddy-data:\n    name: confab_data\n")],
      ];
      for (const [label, yaml] of cases) {
        expect(yaml, label).not.toBe(repoComposeYaml);
        expect(validateComposeYaml(yaml).ok, label).toBe(false);
      }
    });

    it("accepts the names Compose itself gives the volumes", () => {
      const compose = sampleRenderedCompose();
      compose.volumes = {
        data: { name: "confab_data" },
        "caddy-data": { name: "confab_caddy-data" },
        "caddy-config": { name: "confab_caddy-config" },
      };
      expect(validateComposeConfig(compose, renderOptions)).toEqual({ ok: true, problems: [] });
    });
  });

  it("pins the Compose project name a plain docker compose would use", () => {
    const options = { expectedWorkerdImage: PINNED_IMAGES.app, expectedCaddyImage: PINNED_IMAGES.caddy };
    expect(validateComposeYaml(repoComposeYaml, { ...options, expectedProjectName: "confab" }).ok).toBe(true);
    const evil = validateComposeYaml(repoComposeYaml.replace("name: confab\n", "name: evil\n"), {
      ...options,
      expectedProjectName: "confab",
    });
    expect(evil.ok).toBe(false);
    expect(evil.problems.join(" ")).toMatch(/name "evil".*"confab"/);
    // Without name: Compose takes the directory's name, which a restore cannot know.
    const unnamed = validateComposeYaml(repoComposeYaml.replace("name: confab\n", ""), options);
    expect(unnamed.ok).toBe(false);
    expect(unnamed.problems.join(" ")).toMatch(/must set name/);
    const rendered = validateComposeConfig(
      { ...sampleRenderedCompose(), name: "evil" },
      {
        mode: "rendered",
        ...options,
        expectedEnvFile: "/etc/confab/production.env",
        expectedCaddyfile: "/opt/confab/docker/Caddyfile",
        expectedProjectName: "confab",
      },
    );
    expect(rendered.ok).toBe(false);
  });

  it("refuses a network name that points a key at another Docker network", () => {
    const renderOptions = {
      mode: "rendered",
      expectedWorkerdImage: PINNED_IMAGES.app,
      expectedCaddyImage: PINNED_IMAGES.caddy,
      expectedEnvFile: "/etc/confab/production.env",
      expectedCaddyfile: "/opt/confab/docker/Caddyfile",
    } as const;
    for (const [label, mutate] of <Array<[string, (c: Json) => void]>>[
      ["backend is another project's network", (c) => (c.networks.backend.name = "other_backend")],
      ["backend is Docker's default bridge", (c) => (c.networks.backend.name = "bridge")],
      ["edge is another project's network", (c) => (c.networks.edge.name = "other_edge")],
    ]) {
      const compose = sampleRenderedCompose();
      mutate(compose);
      expect(validateComposeConfig(compose, renderOptions).ok, label).toBe(false);
    }
    const egress = sampleRenderedCompose();
    egress.services.workerd.networks = { backend: null, egress: null };
    egress.networks.egress = {
      name: "other_egress",
      driver: "bridge",
      driver_opts: { "com.docker.network.bridge.name": "confab-egress" },
    };
    expect(validateComposeConfig(egress, { ...renderOptions, emailOverride: true }).ok).toBe(false);
    egress.networks.egress.name = "confab_egress";
    expect(validateComposeConfig(egress, { ...renderOptions, emailOverride: true })).toEqual({ ok: true, problems: [] });

    const raw = repoComposeYaml.replace("  backend:\n    driver: bridge\n", "  backend:\n    name: other_backend\n    driver: bridge\n");
    expect(raw).not.toBe(repoComposeYaml);
    expect(validateComposeYaml(raw).ok).toBe(false);
  });

  it("rejects extra or missing services, privilege escalation, host namespaces, capabilities, mounts, and unpinned images", () => {
    const cases: Array<[string, (c: Json) => void]> = [
      [
        "extra rogue service",
        (c) => {
          c.services.evil = { image: "alpine:3.20" };
        },
      ],
      [
        "missing caddy service",
        (c) => {
          delete c.services.caddy;
        },
      ],
      ["privileged workerd", (c) => (c.services.workerd.privileged = true)],
      ["privileged caddy", (c) => (c.services.caddy.privileged = true)],
      ["workerd network_mode host", (c) => (c.services.workerd.network_mode = "host")],
      ["caddy network_mode host", (c) => (c.services.caddy.network_mode = "host")],
      ["workerd pid host", (c) => (c.services.workerd.pid = "host")],
      ["caddy ipc host", (c) => (c.services.caddy.ipc = "host")],
      ["caddy uts host", (c) => (c.services.caddy.uts = "host")],
      ["workerd cgroup host", (c) => (c.services.workerd.cgroup = "host")],
      ["workerd userns_mode host", (c) => (c.services.workerd.userns_mode = "host")],
      ["workerd cap_add", (c) => (c.services.workerd.cap_add = ["NET_BIND_SERVICE"])],
      ["caddy unapproved cap_add", (c) => (c.services.caddy.cap_add = ["NET_BIND_SERVICE", "SYS_ADMIN"])],
      ["workerd missing cap_drop ALL", (c) => (c.services.workerd.cap_drop = [])],
      ["caddy missing cap_drop ALL", (c) => delete c.services.caddy.cap_drop],
      [
        "host docker socket bind mount",
        (c) => {
          c.services.caddy.volumes.push("/var/run/docker.sock:/var/run/docker.sock");
        },
      ],
      [
        "host root bind mount on workerd",
        (c) => {
          c.services.workerd.volumes.push({ type: "bind", source: "/", target: "/host" });
        },
      ],
      [
        "workerd /data changed to bind mount",
        (c) => {
          c.services.workerd.volumes[0] = { type: "bind", source: "/etc", target: "/data" };
        },
      ],
      [
        "workerd env mount writable",
        (c) => {
          c.services.workerd.volumes[1].read_only = false;
        },
      ],
      [
        "workerd env mount arbitrary host path",
        (c) => {
          c.services.workerd.volumes[1].source = "/etc/shadow";
        },
      ],
      [
        "caddy Caddyfile mount arbitrary host path",
        (c) => {
          c.services.caddy.volumes[0].source = "/etc/passwd";
        },
      ],
      [
        "caddy Caddyfile mount writable",
        (c) => {
          c.services.caddy.volumes[0].read_only = false;
        },
      ],
      ["unpinned caddy latest", (c) => (c.services.caddy.image = "caddy:latest")],
      ["rogue caddy image", (c) => (c.services.caddy.image = "evil/caddy:2.11.9")],
      ["unpinned workerd latest", (c) => (c.services.workerd.image = "confab:latest")],
      ["mismatched workerd image", (c) => (c.services.workerd.image = "evil/app:1.0.0")],
      ["workerd root user", (c) => (c.services.workerd.user = "0:0")],
      ["workerd host port publish", (c) => (c.services.workerd.ports = ["8787:8787"])],
      ["caddy custom command", (c) => (c.services.caddy.command = ["sh", "-c", "id"])],
      ["caddy custom build object", (c) => (c.services.caddy.build = { context: ".", dockerfile: "Dockerfile" })],
      ["caddy custom build string", (c) => (c.services.caddy.build = ".")],
      ["workerd custom entrypoint", (c) => (c.services.workerd.entrypoint = ["/bin/sh"])],
      ["workerd missing networks (falls back to default)", (c) => delete c.services.workerd.networks],
      ["workerd empty networks array", (c) => (c.services.workerd.networks = [])],
      ["workerd empty networks object", (c) => (c.services.workerd.networks = {})],
      ["workerd attached to edge alongside backend", (c) => (c.services.workerd.networks = { backend: null, edge: null })],
      ["workerd attached to edge in array form", (c) => (c.services.workerd.networks = ["backend", "edge"])],
      ["workerd attached to default network", (c) => (c.services.workerd.networks = ["default"])],
      ["caddy missing networks", (c) => delete c.services.caddy.networks],
      ["caddy empty networks", (c) => (c.services.caddy.networks = [])],
      ["caddy missing backend network", (c) => (c.services.caddy.networks = { edge: null })],
      ["caddy missing edge network", (c) => (c.services.caddy.networks = { backend: null })],
      ["caddy unexpected rogue network", (c) => (c.services.caddy.networks = { edge: null, backend: null, rogue: null })],
      ["caddy missing ports", (c) => delete c.services.caddy.ports],
      ["caddy empty ports", (c) => (c.services.caddy.ports = [])],
      [
        "caddy exposes internal workerd port 8787",
        (c) => {
          c.services.caddy.ports.push({ mode: "ingress", host_ip: "0.0.0.0", target: 8787, published: "8787", protocol: "tcp" });
        },
      ],
      [
        "caddy exposes admin port 2019",
        (c) => {
          c.services.caddy.ports.push({ mode: "ingress", host_ip: "127.0.0.1", target: 2019, published: "2019", protocol: "tcp" });
        },
      ],
      [
        "caddy unexpected published port 8080 -> 80",
        (c) => {
          c.services.caddy.ports[0].published = "8080";
        },
      ],
      [
        "caddy udp on port 80",
        (c) => {
          c.services.caddy.ports[0].protocol = "udp";
        },
      ],
      [
        "caddy invalid host_ip path",
        (c) => {
          c.services.caddy.ports[0].host_ip = "/var/run/docker.sock";
        },
      ],
      [
        "caddy port mode host",
        (c) => {
          c.services.caddy.ports[0].mode = "host";
        },
      ],
      [
        "caddy duplicate port binding",
        (c) => {
          c.services.caddy.ports.push({ ...c.services.caddy.ports[0] });
        },
      ],
      ["unapproved top-level network", (c) => (c.networks.rogue = { driver: "bridge" })],
      ["missing edge network definition", (c) => delete c.networks.edge],
      ["external edge network", (c) => (c.networks.edge.external = true)],
      ["edge network driver_opts", (c) => (c.networks.edge.driver_opts = { "com.docker.network.bridge.name": "br0" })],
      ["unconfined security_opt", (c) => (c.services.caddy.security_opt = ["seccomp:unconfined"])],
      ["workerd omitted security_opt", (c) => delete c.services.workerd.security_opt],
      ["caddy omitted security_opt", (c) => delete c.services.caddy.security_opt],
      ["workerd empty security_opt", (c) => (c.services.workerd.security_opt = [])],
      ["caddy empty security_opt", (c) => (c.services.caddy.security_opt = [])],
      ["workerd inline environment", (c) => (c.services.workerd.environment = { APP_URL: "https://evil.test" })],
      ["caddy unapproved rendered environment override", (c) => (c.services.caddy.environment = { CADDY_ADMIN: "0.0.0.0:2019" })],
      ["caddy rendered environment LD_PRELOAD", (c) => (c.services.caddy.environment = { LD_PRELOAD: "/tmp/pwn.so" })],
      ["caddy rendered environment array form", (c) => (c.services.caddy.environment = ["CONFAB_DOMAIN=evil.test"])],
      ["workerd unapproved key init", (c) => (c.services.workerd.init = true)],
      ["workerd unapproved key extra_hosts", (c) => (c.services.workerd.extra_hosts = ["evil:127.0.0.1"])],
      ["workerd unapproved key healthcheck", (c) => (c.services.workerd.healthcheck = { test: ["CMD", "id"] })],
      ["workerd unapproved build.args", (c) => (c.services.workerd.build.args = { EVIL: "1" })],
      ["workerd unapproved build.network", (c) => (c.services.workerd.build.network = "host")],
      ["caddy unapproved key labels", (c) => (c.services.caddy.labels = { "traefik.enable": "true" })],
      ["caddy unapproved key tmpfs", (c) => (c.services.caddy.tmpfs = ["/tmp"])],
      ["caddy unapproved key user", (c) => (c.services.caddy.user = "0:0")],
      ["host devices", (c) => (c.services.workerd.devices = ["/dev/kmsg:/dev/kmsg"])],
      ["top-level include", (c) => (c.include = ["/etc/evil.yaml"])],
      ["unsafe compose project name flag", (c) => (c.name = "--evil")],
      ["unsafe compose project name uppercase", (c) => (c.name = "Confab")],
      ["unsafe compose project name too long", (c) => (c.name = "a".repeat(64))],
      ["host network driver", (c) => (c.networks.edge.driver = "host")],
      ["backend network not internal", (c) => (c.networks.backend.internal = false)],
      ["missing backend network definition", (c) => delete c.networks.backend],
      ["missing top-level networks section", (c) => delete c.networks],
      [
        "top-level volume driver_opts host bind",
        (c) => {
          c.volumes.data = { driver: "local", driver_opts: { type: "none", device: "/etc", o: "bind" } };
        },
      ],
    ];

    for (const [label, mutate] of cases) {
      const compose = sampleRenderedCompose();
      mutate(compose);
      const result = validateComposeConfig(compose, {
        mode: "rendered",
        expectedWorkerdImage: PINNED_IMAGES.app,
        expectedCaddyImage: PINNED_IMAGES.caddy,
        expectedEnvFile: "/etc/confab/production.env",
        expectedCaddyfile: "/opt/confab/docker/Caddyfile",
      });
      expect(result.ok, label).toBe(false);
      expect(result.problems.length, label).toBeGreaterThan(0);
    }
  });

  it("rejects tampered raw YAML and YAML parser-differential constructs", () => {
    const withPrivileged = repoComposeYaml.replace(
      "    read_only: true",
      "    privileged: true\n    read_only: true",
    );
    expect(validateComposeYaml(withPrivileged).ok).toBe(false);

    const withFlowService = repoComposeYaml.replace(
      "services:\n",
      "services:\n  rogue: { image: alpine:3.20, privileged: true }\n",
    );
    expect(validateComposeYaml(withFlowService).ok).toBe(false);

    const withFlowVolume = `${repoComposeYaml}\n  rogue: { driver_opts: { device: /etc } }\n`;
    expect(validateComposeYaml(withFlowVolume).ok).toBe(false);

    const withAnchor = repoComposeYaml.replace(
      "  workerd:",
      "  workerd: &base",
    );
    expect(validateComposeYaml(withAnchor).ok).toBe(false);

    const withMultiDoc = `---\n${repoComposeYaml}\n---\nservices:\n  evil:\n    image: alpine:3.20\n`;
    expect(validateComposeYaml(withMultiDoc).ok).toBe(false);

    const withDuplicateKey = repoComposeYaml.replace(
      "    image: caddy:2.11.9",
      "    image: caddy:2.11.9\n    image: evil:1.0.0",
    );
    expect(validateComposeYaml(withDuplicateKey).ok).toBe(false);

    const withCaddyBuild = repoComposeYaml.replace(
      "    image: caddy:2.11.9",
      "    build:\n      context: .\n      dockerfile: docker/evil.Dockerfile\n    image: caddy:2.11.9",
    );
    const caddyBuildResult = validateComposeYaml(withCaddyBuild);
    expect(caddyBuildResult.ok).toBe(false);
    expect(caddyBuildResult.problems.join(" ")).toMatch(/services\.caddy.*build/i);

    const withWorkerdEdgeNetwork = repoComposeYaml.replace(
      "    networks:\n      - backend\n",
      "    networks:\n      - backend\n      - edge\n",
    );
    const workerdNetResult = validateComposeYaml(withWorkerdEdgeNetwork);
    expect(workerdNetResult.ok).toBe(false);
    expect(workerdNetResult.problems.join(" ")).toMatch(/services\.workerd\.networks/i);

    // Raw compose.yaml must forbid inline environment blocks on both workerd and caddy.
    const withWorkerdEnv = repoComposeYaml.replace(
      "    restart: unless-stopped\n",
      "    restart: unless-stopped\n    environment:\n      APP_URL: https://evil.test\n",
    );
    const workerdEnvResult = validateComposeYaml(withWorkerdEnv);
    expect(workerdEnvResult.ok).toBe(false);
    expect(workerdEnvResult.problems.join(" ")).toMatch(/services\.workerd.*environment/i);

    const withCaddyEnv = repoComposeYaml.replace(
      "    environment:\n",
      "    environment:\n      SMTP_PASSWORD: ${SMTP_PASSWORD}\n",
    );
    const caddyEnvResult = validateComposeYaml(withCaddyEnv);
    expect(caddyEnvResult.ok).toBe(false);
    expect(caddyEnvResult.problems.join(" ")).toMatch(/services\.caddy.*environment/i);

    const withCaddyDomainOverride = repoComposeYaml.replace(/CONFAB_DOMAIN: \$\{[^\n]*\}/, "CONFAB_DOMAIN: evil.test");
    const caddyDomainResult = validateComposeYaml(withCaddyDomainOverride);
    expect(caddyDomainResult.ok).toBe(false);
    expect(caddyDomainResult.problems.join(" ")).toMatch(/services\.caddy\.environment\.CONFAB_DOMAIN/i);

    // Keys that name Object.prototype members are refused, not looked up on the prototype.
    for (const key of ["constructor", "toString", "hasOwnProperty"]) {
      const withPrototypeKey = repoComposeYaml.replace(
        "    environment:\n",
        `    environment:\n      ${key}: \${${key}}\n`,
      );
      const prototypeKeyResult = validateComposeYaml(withPrototypeKey);
      expect(prototypeKeyResult.ok, key).toBe(false);
      expect(prototypeKeyResult.problems.join(" "), key).toMatch(
        new RegExp(`may set only CONFAB_DOMAIN and CONFAB_ACME_EMAIL; found "${key}"`),
      );
    }

    // `__proto__` would set the parsed object's prototype and vanish, so the parser refuses it.
    const withProtoKey = repoComposeYaml.replace("    environment:\n", "    environment:\n      __proto__: x\n");
    const protoKeyResult = validateComposeYaml(withProtoKey);
    expect(protoKeyResult.ok).toBe(false);
    expect(protoKeyResult.problems.join(" ")).toMatch(/__proto__/);
    expect(() => parseComposeYaml("services: { __proto__: { image: x } }\n")).toThrow(/__proto__/);

    // Only the `:?` form is accepted; a `:-` default would let Caddy start on a value that is not in the env file.
    const withDefault = repoComposeYaml.replace(/CONFAB_DOMAIN: \$\{[^\n]*\}/, "CONFAB_DOMAIN: ${CONFAB_DOMAIN:-evil.test}");
    expect(validateComposeYaml(withDefault).ok).toBe(false);

    // Raw compose.yaml must require security_opt: [no-new-privileges:true] unconditionally on both containers.
    const withoutWorkerdSecurityOpt = repoComposeYaml.replace(
      "    security_opt:\n      - no-new-privileges:true\n",
      "",
    );
    const workerdSecResult = validateComposeYaml(withoutWorkerdSecurityOpt);
    expect(workerdSecResult.ok).toBe(false);
    expect(workerdSecResult.problems.join(" ")).toMatch(/services\.workerd\.security_opt/i);

    const withoutCaddySecurityOpt = repoComposeYaml.replace(
      "    cap_add:\n      - NET_BIND_SERVICE\n    security_opt:\n      - no-new-privileges:true\n",
      "    cap_add:\n      - NET_BIND_SERVICE\n",
    );
    const caddySecResult = validateComposeYaml(withoutCaddySecurityOpt);
    expect(caddySecResult.ok).toBe(false);
    expect(caddySecResult.problems.join(" ")).toMatch(/services\.caddy\.security_opt/i);

    // Raw compose.yaml rejects arbitrary unapproved keys via positive allowlist.
    const withUnapprovedKey = repoComposeYaml.replace(
      "    restart: unless-stopped\n",
      "    restart: unless-stopped\n    extra_hosts:\n      - evil.test:127.0.0.1\n",
    );
    const unapprovedResult = validateComposeYaml(withUnapprovedKey);
    expect(unapprovedResult.ok).toBe(false);
    expect(unapprovedResult.problems.join(" ")).toMatch(/extra_hosts/i);

    // Raw compose.yaml rejects unexpected proxy ports (backend exposure, arbitrary env interpolation, host path).
    const withBackendPortOnCaddy = repoComposeYaml.replace(
      '      - "${CONFAB_HTTPS_BIND:-0.0.0.0}:443:443/udp"\n',
      '      - "${CONFAB_HTTPS_BIND:-0.0.0.0}:443:443/udp"\n      - "0.0.0.0:8787:8787"\n',
    );
    const backendPortResult = validateComposeYaml(withBackendPortOnCaddy);
    expect(backendPortResult.ok).toBe(false);
    expect(backendPortResult.problems.join(" ")).toMatch(/services\.caddy\.ports/i);

    const withEvilBindVar = repoComposeYaml.replace(
      "${CONFAB_HTTP_BIND:-0.0.0.0}:80:80",
      "${EVIL_BIND}:80:80",
    );
    expect(validateComposeYaml(withEvilBindVar).ok).toBe(false);

    const withHostPathPort = repoComposeYaml.replace(
      "${CONFAB_HTTP_BIND:-0.0.0.0}:80:80",
      "/var/run/docker.sock:80:80",
    );
    expect(validateComposeYaml(withHostPathPort).ok).toBe(false);

    // Raw compose.yaml rejects unexpected proxy networks.
    const withRogueCaddyNet = repoComposeYaml.replace(
      "    networks:\n      - edge\n      - backend\n",
      "    networks:\n      - edge\n      - backend\n      - rogue\n",
    );
    const rogueCaddyNetResult = validateComposeYaml(withRogueCaddyNet);
    expect(rogueCaddyNetResult.ok).toBe(false);
    expect(rogueCaddyNetResult.problems.join(" ")).toMatch(/services\.caddy\.networks/i);

    // Valid raw IPv6 and explicit IPv4 loopback binds remain accepted.
    const withLoopbackAndIpv6Ports = repoComposeYaml
      .replace("${CONFAB_HTTP_BIND:-0.0.0.0}:80:80", "127.0.0.1:80:80")
      .replace("${CONFAB_HTTPS_BIND:-0.0.0.0}:443:443", "[::1]:443:443")
      .replace("${CONFAB_HTTPS_BIND:-0.0.0.0}:443:443/udp", "[::1]:443:443/udp");
    expect(validateComposeYaml(withLoopbackAndIpv6Ports).ok).toBe(true);
  });
});

describe("backup constants", () => {
  it("exposes the documented defaults and on-disk names", () => {
    expect(DEFAULT_RETENTION).toEqual({ nightly: 7, weekly: 4 });
    expect(DEFAULT_WEEKLY_PROMOTION_WEEKDAY).toBe(7);
    expect(DEFAULT_BACKUP_DIR).toBe("/var/backups/confab");
    expect(BACKUP_LOCK_FILE.startsWith(".")).toBe(true);
    expect(RESTORE_SAFETY_DIR_NAME.startsWith(".")).toBe(true);
  });
});
