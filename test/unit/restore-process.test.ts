import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  PINNED_IMAGES,
  SNAPSHOT_SCHEMA_VERSION,
  WORKERD_VERSION_LABEL,
} from "../../scripts/lib/backup.mjs";
import {
  composeArgs,
  composeFilesFor,
  renderCompose,
  resolveConfigRestoreTarget,
  runCompose,
} from "../../scripts/lib/ops.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const RESTORE_SCRIPT = path.join(REPO_ROOT, "scripts", "restore.mjs");
const REAL_COMPOSE_YAML = fs.readFileSync(path.join(REPO_ROOT, "compose.yaml"), "utf8");
const REAL_WRANGLER_JSONC = fs.readFileSync(path.join(REPO_ROOT, "wrangler.jsonc"), "utf8");
const REAL_CADDYFILE = fs.readFileSync(path.join(REPO_ROOT, "docker", "Caddyfile"), "utf8");

const tempDirs: string[] = [];

afterEach(() => {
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
    quiescence: {
      workerdWasRunning: true,
      workerdStopped: true,
      stopExitCode: 0,
      stopDurationMs: 100,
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

function runRestore(
  fixture: ReturnType<typeof buildSnapshotFixture>,
  extraEnv: Record<string, string> = {},
) {
  const result = spawnSync(
    process.execPath,
    [RESTORE_SCRIPT, "--snapshot", fixture.snapshotId],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        CONFAB_REPO_ROOT: fixture.fakeRepoRoot,
        CONFAB_BACKUP_DIR: fixture.backupDir,
        CONFAB_COMPOSE_FILE: fixture.composeTarget,
        CONFAB_ENV_FILE: fixture.envTarget,
        ...extraEnv,
      },
      encoding: "utf8",
      timeout: 30_000,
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
  }: { failOnComposeCreate?: boolean; recordEnvModeFile?: string; recordComposeArgsFile?: string } = {},
) {
  const binDir = path.join(fixture.root, "fake-bin");
  fs.mkdirSync(binDir, { recursive: true });
  const renderedPath = path.join(fixture.root, "fake-rendered.json");
  fs.writeFileSync(renderedPath, JSON.stringify(fixture.renderedCompose));
  const dockerPath = path.join(binDir, "docker");

  const script = `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
const cmd = args[0];
const composeArgsRecord = ${JSON.stringify(recordComposeArgsFile ?? null)};
if (composeArgsRecord && cmd === "compose") {
  fs.appendFileSync(composeArgsRecord, JSON.stringify(args) + "\\n");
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
if (cmd === "ps") {
  process.stdout.write("");
  process.exit(0);
}
if (cmd === "compose" && args.includes("config")) {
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

describe("restore.mjs security & rollback process seam", () => {
  it("rejects tampered manifests (unknown name, external non-env/compose, setuid mode, world-readable env) before any disk write", () => {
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
      const res = runRestore(fixture);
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
      const res = runRestore(fixture);
      expect(res.status).not.toBe(0);
      expect(res.output).toMatch(/external/i);
      expect(fs.existsSync(outsideTarget)).toBe(false);
      expect(fs.existsSync(fixture.envTarget)).toBe(false);
    }

    // 3. Setuid/setgid/sticky modes
    for (const mode of ["4755", "2755", "1777"]) {
      const fixture = buildSnapshotFixture({ composeMode: mode });
      fs.writeFileSync(fixture.composeTarget, "# sentinel compose\n");
      const res = runRestore(fixture);
      expect(res.status, `mode ${mode}`).not.toBe(0);
      expect(res.output, `mode ${mode}`).toMatch(/setuid|setgid|sticky|special/i);
      expect(fs.readFileSync(fixture.composeTarget, "utf8")).toBe("# sentinel compose\n");
      expect(fs.existsSync(fixture.envTarget)).toBe(false);
    }

    // 4. World-readable env mode (0644)
    {
      const fixture = buildSnapshotFixture({ envMode: "0644" });
      const res = runRestore(fixture);
      expect(res.status).not.toBe(0);
      expect(res.output).toMatch(/0640|ceiling/i);
      expect(fs.existsSync(fixture.envTarget)).toBe(false);
    }
  });

  it("rejects mismatched canonical repo paths (.git/hooks attack) and unauthorized executable modes before any disk write", () => {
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
      const res = runRestore(fixture);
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
      const res = runRestore(fixture);
      expect(res.status).not.toBe(0);
      expect(res.output).toMatch(/canonical/i);
      expect(fs.existsSync(path.join(fixture.fakeRepoRoot, "scripts", "hijack.mjs"))).toBe(false);
      expect(fs.readFileSync(fixture.composeTarget, "utf8")).toBe("# sentinel compose\n");
    }

    // 3. Unauthorized executable mode (0755) on non-buildScript entry (caddyfile)
    {
      const fixture = buildSnapshotFixture({ caddyfileMode: "0755" });
      fs.writeFileSync(fixture.composeTarget, "# sentinel compose\n");
      const res = runRestore(fixture);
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

  it("rejects unsafe deployment projectName and CONFAB_PROJECT before invoking container tooling or writing files", () => {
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
      const res = runRestore(fixture, { PATH: installSentinelDocker(fixture.root, dockerCalled) });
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
      const res = runRestore(fixture, {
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
      "-f",
      "/tmp/compose.yaml",
      "--env-file",
      "/tmp/production.env",
      "up",
    ]);
  });

  it("validates compose.yaml in memory before writing any file to disk", () => {
    // Tampered raw compose.yaml with privileged: true while compose.rendered.json looks clean
    {
      const tamperedCompose = REAL_COMPOSE_YAML.replace(
        "    read_only: true",
        "    privileged: true\n    read_only: true",
      );
      const fixture = buildSnapshotFixture({ composeYaml: tamperedCompose });
      fs.writeFileSync(fixture.composeTarget, "# sentinel compose\n");
      const res = runRestore(fixture);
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
      const res = runRestore(fixture);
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
      const res = runRestore(fixture);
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
      const res = runRestore(fixture);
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
      const res = runRestore(fixture);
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
      const res = runRestore(fixture);
      expect(res.status).not.toBe(0);
      expect(res.output).toMatch(/networks/i);
      expect(fs.readFileSync(fixture.composeTarget, "utf8")).toBe("# sentinel compose\n");
      expect(fs.existsSync(fixture.envTarget)).toBe(false);
    }
  });

  it("rejects symlink escape inside repository root before writing any file", () => {
    const fixture = buildSnapshotFixture();
    const escapeDir = mkTempDir("confab-symlink-escape-");
    // Replace repo/docker with a symlink pointing outside repoRoot
    fs.symlinkSync(escapeDir, path.join(fixture.fakeRepoRoot, "docker"));
    fs.writeFileSync(fixture.composeTarget, "# sentinel compose\n");

    const res = runRestore(fixture);
    expect(res.status).not.toBe(0);
    expect(res.output).toMatch(/symlink|symbolic link|outside/i);
    expect(fs.existsSync(path.join(escapeDir, "Caddyfile"))).toBe(false);
    expect(fs.readFileSync(fixture.composeTarget, "utf8")).toBe("# sentinel compose\n");
    expect(fs.existsSync(fixture.envTarget)).toBe(false);
  });

  it("deletes newly created config files on rollback, restores overwritten files, and enforces 0640 env permissions", () => {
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

    const res = runRestore(fixture, { PATH: fakePath });
    expect(res.status).not.toBe(0);
    expect(res.output).toMatch(/injected compose create failure/i);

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

  it("ignores untrusted manifest originalPath for env and compose and restores only to operator-supplied CLI/env targets", () => {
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

    const res = runRestore(fixture, { PATH: fakePath });
    expect(res.status).not.toBe(0);
    // Operator's envTarget was written (mode 0640) before failing on compose create and rolled back.
    expect(fs.readFileSync(observedEnvModeFile, "utf8")).toBe("0640");
    // Untrusted originalPath locations were NEVER touched!
    expect(fs.existsSync(untrustedEnvOrig)).toBe(false);
    expect(fs.existsSync(untrustedComposeOrig)).toBe(false);
  });
});

describe("the email override across a restore", () => {
  const SMTP_ENV =
    "APP_URL=https://chat.example.com\nENVIRONMENT=production\nCONFAB_DOMAIN=chat.example.com\n" +
    "CONFAB_ACME_EMAIL=ops@example.com\nSMTP_HOST=smtp.example.com\nMAIL_FROM=ops@example.com\n";
  const WITH_EGRESS = (rendered: Record<string, any>) => {
    rendered.services.workerd.networks = { backend: null, egress: null };
    rendered.networks.egress = {
      driver: "bridge",
      driver_opts: { "com.docker.network.bridge.name": "confab-egress" },
    };
  };

  function composeCalls(file: string): string[][] {
    return fs
      .readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
  }

  function composeFilesOf(call: string[]): string[] {
    return call.flatMap((arg, index) => (call[index - 1] === "-f" ? [arg] : []));
  }

  it("runs every Compose command with compose.email.yaml when the restored env file names it", () => {
    const fixture = buildSnapshotFixture({
      envContent: `${SMTP_ENV}COMPOSE_FILE=compose.yaml:compose.email.yaml\n`,
      mutateRenderedCompose: WITH_EGRESS,
    });
    const callsFile = path.join(fixture.root, "compose-calls.jsonl");
    const res = runRestore(fixture, {
      PATH: installFakeDocker(fixture, { failOnComposeCreate: true, recordComposeArgsFile: callsFile }),
    });
    expect(res.output).toMatch(/injected compose create failure/i);

    const restoredCalls = composeCalls(callsFile).filter((call) => call.includes("config") || call.includes("create"));
    expect(restoredCalls.map((call) => call.find((arg) => arg === "config" || arg === "create"))).toEqual([
      "config",
      "create",
    ]);
    for (const call of restoredCalls) {
      expect(composeFilesOf(call)).toEqual([
        fixture.composeTarget,
        path.join(fixture.fakeRepoRoot, "compose.email.yaml"),
      ]);
    }
    expect(res.output).not.toMatch(/no route to the mail server/);
  });

  it("warns with the exact fix when email is configured but the override is not", () => {
    const fixture = buildSnapshotFixture({ envContent: SMTP_ENV });
    const callsFile = path.join(fixture.root, "compose-calls.jsonl");
    const res = runRestore(fixture, {
      PATH: installFakeDocker(fixture, { failOnComposeCreate: true, recordComposeArgsFile: callsFile }),
    });
    expect(res.output).toMatch(/no route to the mail server/);
    expect(res.output).toContain(`COMPOSE_FILE=compose.yaml:compose.email.yaml`);
    expect(res.output).toContain("docker compose up -d");
    expect(res.output).not.toContain("smtp.example.com");
    const projectCalls = composeCalls(callsFile).filter((call) => call.includes("--env-file"));
    expect(projectCalls.length).toBeGreaterThan(0);
    for (const call of projectCalls) {
      expect(composeFilesOf(call)).toEqual([fixture.composeTarget]);
    }
  });

  it("says nothing about email when email is off", () => {
    const fixture = buildSnapshotFixture();
    const res = runRestore(fixture, { PATH: installFakeDocker(fixture, { failOnComposeCreate: true }) });
    expect(res.output).toMatch(/injected compose create failure/i);
    expect(res.output).not.toMatch(/mail server/);
  });
});

describe("a snapshot from before Caddy lost the env file", () => {
  it("restores it but warns that Caddy gets the whole env file again", () => {
    const oldCompose = REAL_COMPOSE_YAML.replace(
      /    environment:\n      CONFAB_DOMAIN: [^\n]*\n      CONFAB_ACME_EMAIL: [^\n]*\n/,
      "    env_file:\n      - path: ${CONFAB_ENV_FILE:-./env/production.env}\n        required: true\n",
    );
    expect(oldCompose).not.toBe(REAL_COMPOSE_YAML);
    const fixture = buildSnapshotFixture({ composeYaml: oldCompose });
    const res = runRestore(fixture, { PATH: installFakeDocker(fixture, { failOnComposeCreate: true }) });
    expect(res.output).toMatch(/injected compose create failure/i);
    expect(res.output).toMatch(/gives Caddy the whole env file/);
  });

  it("does not warn for the current compose.yaml", () => {
    const fixture = buildSnapshotFixture();
    const res = runRestore(fixture, { PATH: installFakeDocker(fixture, { failOnComposeCreate: true }) });
    expect(res.output).not.toMatch(/gives Caddy the whole env file/);
  });
});

describe("composeFilesFor", () => {
  function configWithEnv(envText: string | null) {
    const dir = mkTempDir("confab-compose-files-");
    const envFile = path.join(dir, "env", "production.env");
    if (envText !== null) {
      fs.mkdirSync(path.dirname(envFile), { recursive: true });
      fs.writeFileSync(envFile, envText);
    }
    return { dir, composeFile: path.join(dir, "compose.yaml"), envFile };
  }

  it("uses compose.yaml alone without COMPOSE_FILE, or without an env file", () => {
    const plain = configWithEnv("APP_URL=https://chat.example.com\n");
    expect(composeFilesFor(plain)).toEqual([plain.composeFile]);
    const missing = configWithEnv(null);
    expect(composeFilesFor(missing)).toEqual([missing.composeFile]);
  });

  it("adds compose.email.yaml in each way an operator might write the line", () => {
    for (const line of [
      "COMPOSE_FILE=compose.yaml:compose.email.yaml",
      'COMPOSE_FILE="compose.yaml:compose.email.yaml"',
      "export COMPOSE_FILE='./compose.yaml:./compose.email.yaml'",
      "COMPOSE_FILE=compose.yaml:compose.email.yaml   # email on",
    ]) {
      const config = configWithEnv(`APP_URL=https://chat.example.com\n${line}\n`);
      expect(composeFilesFor(config), line).toEqual([config.composeFile, path.join(config.dir, "compose.email.yaml")]);
      expect(composeArgs(config, "confab", ["up"]), line).toEqual([
        "compose",
        "-p",
        "confab",
        "-f",
        config.composeFile,
        "-f",
        path.join(config.dir, "compose.email.yaml"),
        "--env-file",
        config.envFile,
        "up",
      ]);
    }
  });

  it("refuses any other file list rather than run a set it cannot validate", () => {
    for (const value of ["compose.yaml:evil.yaml", "compose.email.yaml", "compose.yaml:compose.email.yaml:extra.yaml"]) {
      const config = configWithEnv(`COMPOSE_FILE=${value}\n`);
      expect(() => composeFilesFor(config), value).toThrow(/COMPOSE_FILE/);
    }
  });
});

describe("Compose output that quotes the env file", () => {
  // What Compose 5.8.1 printed, measured, for SMTP_PASSWORD="ab$cdef" and for SMTP_PASSWORD="x${y".
  const UNSET_WARNING =
    'time="2026-12-20T09:38:38-05:00" level=warning msg="The \\"cdef\\" variable is not set. Defaulting to a blank string."';

  function fakeComposeEmitting(stderr: string, status: number) {
    const dir = mkTempDir("confab-compose-stderr-");
    const binDir = path.join(dir, "bin");
    fs.mkdirSync(binDir);
    fs.writeFileSync(
      path.join(binDir, "docker"),
      `#!/usr/bin/env node\nprocess.stderr.write(${JSON.stringify(stderr)});\nprocess.stdout.write(${JSON.stringify(status === 0 ? "{}" : "")});\nprocess.exit(${status});\n`,
      { mode: 0o755 },
    );
    const config = { composeFile: path.join(dir, "compose.yaml"), envFile: path.join(dir, "production.env") };
    fs.writeFileSync(config.envFile, "APP_URL=https://chat.example.com\n");
    return { config, env: { PATH: `${binDir}:${process.env.PATH ?? ""}` } };
  }

  it("keeps an env value out of the error when Compose cannot parse it", () => {
    const { config, env } = fakeComposeEmitting(
      `failed to read ${"/srv/confab/env/production.env"}: Invalid template: "x\${y"\n`,
      1,
    );
    let message = "";
    try {
      renderCompose(config as any, { projectName: "confab", env });
    } catch (error) {
      message = String(error);
    }
    expect(message).toMatch(/Could not render the Compose configuration/);
    expect(message).toMatch(/Invalid template/);
    expect(message).not.toContain("x${y");
  });

  it("keeps the fragment after a $ out of warnings, on success and on failure", () => {
    for (const status of [0, 1]) {
      const { config, env } = fakeComposeEmitting(`${UNSET_WARNING}\nservice "workerd" failed\n`, status);
      const result = runCompose(config as any, "confab", ["up", "-d"], { allowFailure: true, env });
      expect(result.stderr, String(status)).not.toContain("cdef");
      expect(result.stderr, String(status)).toMatch(/variable is not set/);
      expect(result.stderr, String(status)).toContain('service "workerd" failed');
    }
    const { config, env } = fakeComposeEmitting(`${UNSET_WARNING}\n`, 1);
    expect(() => runCompose(config as any, "confab", ["up", "-d"], { env })).toThrow(/^(?![\s\S]*cdef)[\s\S]*variable is not set/);
  });
});
