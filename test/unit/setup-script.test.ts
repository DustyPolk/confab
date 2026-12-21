import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

/** A checkout with only what setup.sh reads, and a chgrp and sudo that record their call or fail. */
function checkout({ groupChangeWorks = true } = {}) {
  const root = fs.mkdtempSync(path.join(tmpdir(), "confab-setup-"));
  tempDirs.push(root);
  for (const dir of ["scripts", "env", "bin"]) {
    fs.mkdirSync(path.join(root, dir));
  }
  fs.copyFileSync(path.join(REPO_ROOT, "scripts/setup.sh"), path.join(root, "scripts/setup.sh"));
  fs.copyFileSync(path.join(REPO_ROOT, "env/production.env.example"), path.join(root, "env/production.env.example"));
  const body = groupChangeWorks ? `echo "$1" >> "${root}/chgrp.log"` : "exit 1";
  for (const command of ["chgrp", "sudo"]) {
    fs.writeFileSync(path.join(root, "bin", command), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  }
  const run = (...args: string[]) => {
    const env = { ...process.env, PATH: `${root}/bin:${process.env.PATH}` };
    delete (env as Record<string, string | undefined>).SUDO_UID;
    const result = spawnSync("sh", [path.join(root, "scripts/setup.sh"), ...args], { cwd: tmpdir(), env, encoding: "utf8" });
    return { status: result.status, output: `${result.stdout}${result.stderr}` };
  };
  return { root, envFile: path.join(root, "env/production.env"), run };
}

/** The settings in force: the last uncommented line for each key. */
function settings(file: string): Record<string, string> {
  return Object.fromEntries(
    fs.readFileSync(file, "utf8").split("\n").filter((line) => /^[A-Z_]+=/.test(line)).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );
}

describe("scripts/setup.sh", () => {
  it("writes a server's configuration, readable by the server's group only, and links .env to it", () => {
    const { root, envFile, run } = checkout();
    const result = run("chat.acme.test", "ops+chat@acme.test");
    expect(result.status, result.output).toBe(0);
    expect(settings(envFile)).toEqual({
      APP_URL: "https://chat.acme.test",
      CONFAB_DOMAIN: "chat.acme.test",
      CONFAB_ACME_EMAIL: "ops+chat@acme.test",
      ENVIRONMENT: "production",
      TRUST_PROXY_CLIENT_IP: "true",
    });
    expect(fs.statSync(envFile).mode & 0o777).toBe(0o640);
    expect(fs.readFileSync(path.join(root, "chgrp.log"), "utf8")).toBe("65532\n");
    expect(fs.readlinkSync(path.join(root, ".env"))).toBe("env/production.env");
    expect(result.output).toContain("https://chat.acme.test/setup");
  });

  it("sets up a local trial on plain HTTP that other machines cannot reach", () => {
    const { envFile, run } = checkout();
    expect(run("localhost").status).toBe(0);
    expect(settings(envFile)).toMatchObject({
      APP_URL: "http://localhost",
      CONFAB_DOMAIN: "http://localhost",
      SESSION_COOKIE_SECURE: "false",
      CONFAB_HTTP_BIND: "127.0.0.1",
      CONFAB_HTTPS_BIND: "127.0.0.1",
    });
  });

  it.each([["env/production.env"], [".env"]])("changes nothing when %s exists", (existing) => {
    const { root, run } = checkout();
    fs.writeFileSync(path.join(root, existing), "KEEP=me\n");
    const result = run("chat.acme.test", "ops@acme.test");
    expect(result.status).toBe(1);
    expect(result.output).toContain("already exists");
    expect(fs.readFileSync(path.join(root, existing), "utf8")).toBe("KEEP=me\n");
    expect(fs.readdirSync(path.join(root, "env")).sort()).toEqual(existing === ".env" ? ["production.env.example"] : ["production.env", "production.env.example"]);
  });

  it.each([
    ["https://chat.acme.test", "ops@acme.test"],
    ["chat.acme.test:8443", "ops@acme.test"],
    ["chat", "ops@acme.test"],
    ["chat.acme.test\nX=1", "ops@acme.test"],
    ["chat.acme.test", "ops"],
    ["chat.acme.test", "ops@acme.test|e id"],
    ["chat.acme.test"],
    [],
  ])("refuses %j %j", (...args) => {
    const { root, run } = checkout();
    expect(run(...args.filter((arg) => arg !== undefined)).status).not.toBe(0);
    expect(fs.readdirSync(path.join(root, "env"))).toEqual(["production.env.example"]);
  });

  it("leaves nothing behind when the server cannot be given access", () => {
    const { root, run } = checkout({ groupChangeWorks: false });
    const result = run("chat.acme.test", "ops@acme.test");
    expect(result.status).toBe(1);
    expect(result.output).toContain("nothing was changed");
    expect(fs.readdirSync(path.join(root, "env"))).toEqual(["production.env.example"]);
    expect(fs.existsSync(path.join(root, ".env"))).toBe(false);
  });
});
