import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { PINNED_IMAGES } from "../../scripts/lib/backup.mjs";
import { validateComposeConfig } from "../../scripts/lib/compose.mjs";
import { createHarnessProject, scrubComposeEnvironment } from "../../scripts/lib/harness-project.mjs";
import { renderCompose } from "../../scripts/lib/ops.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const REAL_DOCKER = spawnSync("sh", ["-c", "command -v docker"], { encoding: "utf8" }).stdout.trim() || null;
const COMPOSE_AVAILABLE =
  REAL_DOCKER !== null && spawnSync(REAL_DOCKER, ["compose", "version"], { encoding: "utf8" }).status === 0;
const ENV_TEXT = "APP_URL=https://localhost\nENVIRONMENT=production\nCONFAB_DOMAIN=localhost\nCONFAB_ACME_EMAIL=ops@localhost.test\n";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function listTree(dir: string, prefix = ""): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const relative = path.posix.join(prefix, entry.name);
    return entry.isDirectory() ? listTree(path.join(dir, entry.name), relative) : [relative];
  });
}

/** A developer checkout: the repository's files plus everything a harness must never read. */
function developerCheckout() {
  const root = mkTempDir("confab-dev-checkout-");
  for (const relative of ["compose.yaml", "compose.email.yaml", "docker/Caddyfile"]) {
    fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, relative), path.join(root, relative));
  }
  fs.writeFileSync(path.join(root, ".env"), "CONFAB_HTTP_BIND=0.0.0.0\nCOMPOSE_FILE=compose.yaml:compose.override.yaml\n");
  fs.writeFileSync(
    path.join(root, "compose.override.yaml"),
    "services:\n  pwn:\n    image: busybox\n    privileged: true\n",
  );
  return root;
}

function harness(sourceRoot: string, files = ["compose.yaml", "docker/Caddyfile"]) {
  const tmp = mkTempDir("confab-harness-");
  const envFile = path.join(tmp, "production.env");
  fs.writeFileSync(envFile, ENV_TEXT);
  const project = createHarnessProject({
    sourceRoot,
    projectDir: path.join(tmp, "project"),
    projectName: "confab-smoke-test1",
    files,
    envFile,
  });
  return { ...project, envFile };
}

describe("the throwaway Compose project a daemon harness runs in", () => {
  it("holds copies of exactly the files asked for, plus a .env link to the harness's env file", () => {
    const source = developerCheckout();
    const { projectDir, composeFile, envFile } = harness(source);
    expect(composeFile).toBe(path.join(projectDir, "compose.yaml"));
    expect(listTree(projectDir).sort()).toEqual([".env", "compose.yaml", "docker/Caddyfile"]);
    expect(fs.lstatSync(path.join(projectDir, ".env")).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(path.join(projectDir, ".env"))).toBe(envFile);
    for (const relative of ["compose.yaml", "docker/Caddyfile"]) {
      expect(fs.lstatSync(path.join(projectDir, relative)).isFile(), relative).toBe(true);
    }
    expect(fs.readFileSync(path.join(projectDir, "docker/Caddyfile"), "utf8")).toBe(
      fs.readFileSync(path.join(source, "docker/Caddyfile"), "utf8"),
    );
  });

  it("changes only the project name in compose.yaml, so the stack never collides with the developer's", () => {
    const { composeFile } = harness(REPO_ROOT);
    const original = fs.readFileSync(path.join(REPO_ROOT, "compose.yaml"), "utf8").split("\n");
    const copy = fs.readFileSync(composeFile, "utf8").split("\n");
    expect(copy.length).toBe(original.length);
    const changed = copy.flatMap((line, index) => (line === original[index] ? [] : [[original[index], line]]));
    expect(changed).toEqual([["name: confab", "name: confab-smoke-test1"]]);
  });

  it("refuses a compose.yaml without exactly one top-level name line", () => {
    const source = mkTempDir("confab-dev-checkout-");
    fs.writeFileSync(path.join(source, "compose.yaml"), "services: {}\n");
    expect(() => harness(source, ["compose.yaml"])).toThrow(/name:/);
  });

  it("drops every COMPOSE_ setting the shell exported, in any case, and keeps the rest", () => {
    const env: Record<string, string | undefined> = {
      COMPOSE_FILE: "compose.yaml:compose.override.yaml",
      compose_profiles: "debug",
      COMPOSE_PROJECT_NAME: "other",
      PATH: "/usr/bin",
      CONFAB_ENV_FILE: "/tmp/x.env",
    };
    expect(scrubComposeEnvironment(env).sort()).toEqual(["COMPOSE_FILE", "COMPOSE_PROJECT_NAME", "compose_profiles"]);
    expect(env).toEqual({ PATH: "/usr/bin", CONFAB_ENV_FILE: "/tmp/x.env" });
  });

  it.skipIf(!COMPOSE_AVAILABLE)(
    "renders with real Compose to the shipped stack, ignoring the developer's .env, override file, and shell COMPOSE_FILE",
    () => {
      const source = developerCheckout();
      const { projectDir, composeFile, envFile } = harness(source);
      const shellEnv: Record<string, string | undefined> = {
        ...process.env,
        COMPOSE_FILE: path.join(source, "compose.yaml") + ":" + path.join(source, "compose.override.yaml"),
        // The harnesses pass their env file to Compose this way, as compose.yaml reads it.
        CONFAB_ENV_FILE: envFile,
      };
      scrubComposeEnvironment(shellEnv);
      const result = spawnSync(REAL_DOCKER!, ["compose", "--env-file", envFile, "config", "--format", "json"], {
        cwd: projectDir,
        env: shellEnv as NodeJS.ProcessEnv,
        encoding: "utf8",
      });
      expect(result.status, result.stderr).toBe(0);
      const rendered = JSON.parse(result.stdout);
      expect(rendered.name).toBe("confab-smoke-test1");
      expect(Object.keys(rendered.services).sort()).toEqual(["caddy", "workerd"]);
      expect(rendered.services.workerd.build.context).toBe(projectDir);
      expect(rendered.services.workerd.volumes.find((v: any) => v.target === "/etc/confab/production.env").source).toBe(
        envFile,
      );
      expect(rendered.services.caddy.volumes.find((v: any) => v.target === "/etc/caddy/Caddyfile").source).toBe(
        path.join(projectDir, "docker", "Caddyfile"),
      );
      expect(
        validateComposeConfig(rendered, {
          mode: "rendered",
          expectedWorkerdImage: PINNED_IMAGES.app,
          expectedCaddyImage: PINNED_IMAGES.caddy,
          expectedEnvFile: envFile,
          expectedCaddyfile: path.join(projectDir, "docker", "Caddyfile"),
          expectedProjectName: "confab-smoke-test1",
        }),
      ).toEqual({ ok: true, problems: [] });
      // The scripts' own render agrees and passes their .env guard.
      const viaScripts = renderCompose({ composeFile, envFile } as any, {
        projectName: "confab-smoke-test1",
        env: { CONFAB_ENV_FILE: envFile },
      });
      expect(viaScripts.rendered).toEqual(rendered);
    },
  );
});
