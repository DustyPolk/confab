import { DEFAULT_RETENTION, DEFAULT_WEEKLY_PROMOTION_WEEKDAY, SNAPSHOT_SCHEMA_VERSION } from "../../../scripts/lib/backup.mjs";

export const SHA_A = "a".repeat(64);
export const SHA_B = "b".repeat(64);
export const SHA_C = "c".repeat(64);

export type Json = Record<string, any>;

/** A complete, internally consistent nightly manifest fixture. */
export function sampleManifest(): Json {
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
    capture: {
      mode: "quiesced",
      workerdWasRunning: true,
      workerdStopped: true,
      stopExitCode: 0,
      stopDurationMs: 412,
      maintenanceWindowMs: 3100,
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

/** The same manifest as a released (version 1) backup wrote it: `quiescence`, no `capture`. */
export function sampleManifestV1(): Json {
  const manifest = sampleManifest();
  manifest.schemaVersion = 1;
  manifest.quiescence = {
    workerdWasRunning: true,
    workerdStopped: true,
    stopExitCode: 0,
    stopDurationMs: 412,
    sqliteWalFiles: 0,
    sqliteShmFiles: 0,
  };
  delete manifest.capture;
  return manifest;
}

/** The sample manifest taken online: the two SQLite files are the databases it checked. */
export function sampleOnlineManifest(): Json {
  const manifest = sampleManifest();
  manifest.capture = {
    mode: "online",
    contractVersion: 1,
    r2DeleteGraceSeconds: 21600,
    liveGraceSecondsAfterCopy: 21600,
    sqliteSnapshotStartedAt: "2026-12-13T08:00:01.000Z",
    r2CopyFinishedAt: "2026-12-13T08:00:04.500Z",
    copyElapsedMs: 3500,
    budgetSeconds: 3600,
    sqliteFiles: [
      { path: "confab-Workspace/metadata.sqlite", integrityCheck: "ok" },
      { path: "confab-Workspace/workspace.sqlite", integrityCheck: "ok" },
    ],
    objects: { required: 1, requiredMissingLegacy: 0, optionalCopied: 0, optionalMissing: 0 },
    sqliteWalFiles: 0,
    sqliteShmFiles: 0,
  };
  return manifest;
}
