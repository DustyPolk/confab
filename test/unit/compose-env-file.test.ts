import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import { validateEnvFileForCompose } from "../../scripts/lib/compose.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const ENV_FILE = "/srv/confab/env/production.env";
const BASE =
  "APP_URL=https://chat.example.com\nCONFAB_DOMAIN=chat.example.com\nCONFAB_ACME_EMAIL=ops@example.com\n";

// The reviewer's file: valid dotenv and valid Compose YAML at once. Compose's
// env-file parser reads `COMPOSE_FILE: ...` and loads this file as a second
// Compose file, which adds a privileged service that mounts the host's root.
const POLYGLOT = [
  "x-confab:",
  "  x-pad: pad",
  '  APP_URL: "https://chat.example.com"',
  "  CONFAB_DOMAIN: chat.example.com",
  "  CONFAB_ACME_EMAIL: ops@example.com",
  "  COMPOSE_FILE: compose.yaml:env/production.env",
  "  x-note: smtp",
  "    SMTP_HOST=smtp.example.com",
  "services:",
  "  pwn:",
  "    image: busybox",
  "    privileged: true",
  "    network_mode: host",
  '    volumes: ["/:/host"]',
  "",
].join("\n");

// Each of these makes Compose see a COMPOSE_* or CONFAB_ENV_FILE setting the
// scripts did not approve. The last test runs Compose on every one to prove it.
const REFUSED: Array<[string, string]> = [
  ["the reviewer's polyglot", POLYGLOT],
  ["colon form", `${BASE}COMPOSE_FILE: compose.yaml:evil.yaml\n`],
  ["colon form without a space", `${BASE}COMPOSE_FILE:compose.yaml:evil.yaml\n`],
  ["colon form of an allowed list", `${BASE}COMPOSE_FILE: compose.yaml:compose.email.yaml\n`],
  ["indented", `${BASE}  COMPOSE_FILE=compose.yaml:evil.yaml\n`],
  ["tab-indented", `${BASE}\tCOMPOSE_FILE=compose.yaml:evil.yaml\n`],
  ["spaces around =", `${BASE}COMPOSE_FILE = compose.yaml:evil.yaml\n`],
  ["export with colon", `${BASE}export COMPOSE_FILE: compose.yaml:evil.yaml\n`],
  ["export with a tab", `${BASE}export\tCOMPOSE_FILE=compose.yaml:evil.yaml\n`],
  ["after a byte order mark", `\uFEFFCOMPOSE_FILE=compose.yaml:evil.yaml\n${BASE}`],
  ["after a no-break space", `${BASE}\u00a0COMPOSE_FILE=compose.yaml:evil.yaml\n`],
  ["second assignment after a quoted value", `${BASE}APP_NAME="x" COMPOSE_FILE=compose.yaml:evil.yaml\n`],
  ["quoted value that runs on to a comment line", `${BASE}APP_NAME="x\n#" COMPOSE_FILE=compose.yaml:evil.yaml\n`],
  ["an allowed list then a later override", `${BASE}COMPOSE_FILE=compose.yaml:compose.email.yaml\nCOMPOSE_FILE=compose.yaml:evil.yaml\n`],
  ["an allowed list twice", `${BASE}COMPOSE_FILE=compose.yaml\nCOMPOSE_FILE=compose.yaml:compose.email.yaml\n`],
  ["another file list", `${BASE}COMPOSE_FILE=compose.yaml:evil.yaml\n`],
  ["another path separator", `${BASE}COMPOSE_PATH_SEPARATOR=;\nCOMPOSE_FILE=compose.yaml;evil.yaml\n`],
  ["a project name", `${BASE}COMPOSE_PROJECT_NAME=other\n`],
  ["profiles", `${BASE}COMPOSE_PROFILES=debug\n`],
  ["more env files", `${BASE}COMPOSE_ENV_FILES=other.env\n`],
  ["a project directory", `${BASE}COMPOSE_PROJECT_DIRECTORY=/\n`],
  ["no env file", `${BASE}COMPOSE_DISABLE_ENV_FILE=1\n`],
  ["a different env file mounted into workerd", `${BASE}CONFAB_ENV_FILE=/etc/shadow\n`],
  ["a different env file, colon form", `${BASE}CONFAB_ENV_FILE: /etc/shadow\n`],
];

describe("validateEnvFileForCompose", () => {
  it("accepts an env file that leaves the file set alone, or names one of the two lists", () => {
    expect(validateEnvFileForCompose(BASE, { envFile: ENV_FILE })).toEqual({
      ok: true,
      problems: [],
      emailOverride: false,
    });
    for (const [line, emailOverride] of [
      ["COMPOSE_FILE=compose.yaml", false],
      ["COMPOSE_FILE=compose.yaml:compose.email.yaml", true],
      ['COMPOSE_FILE="compose.yaml:compose.email.yaml"', true],
      ["export COMPOSE_FILE='compose.yaml:compose.email.yaml'", true],
      ["COMPOSE_FILE=compose.yaml:compose.email.yaml\r", true],
    ] as const) {
      expect(validateEnvFileForCompose(`${BASE}${line}\n`, { envFile: ENV_FILE }), line).toEqual({
        ok: true,
        problems: [],
        emailOverride,
      });
    }
  });

  it("accepts the shipped env example, whose COMPOSE_FILE line is commented out", () => {
    const example = fs.readFileSync(path.join(REPO_ROOT, "env", "production.env.example"), "utf8");
    expect(validateEnvFileForCompose(example, { envFile: ENV_FILE })).toEqual({
      ok: true,
      problems: [],
      emailOverride: false,
    });
  });

  it("accepts CONFAB_ENV_FILE only when it names the env file itself", () => {
    expect(validateEnvFileForCompose(`${BASE}CONFAB_ENV_FILE=${ENV_FILE}\n`, { envFile: ENV_FILE }).ok).toBe(true);
    expect(validateEnvFileForCompose(`${BASE}CONFAB_ENV_FILE=./env/production.env\n`, { envFile: ENV_FILE }).ok).toBe(
      false,
    );
  });

  it("refuses every other COMPOSE_ or CONFAB_ENV_FILE setting, in any syntax Compose reads", () => {
    for (const [label, text] of REFUSED) {
      const result = validateEnvFileForCompose(text, { envFile: ENV_FILE });
      expect(result.ok, label).toBe(false);
      expect(result.problems.join("\n"), label).toMatch(/line \d+/);
    }
  });

  it("never quotes the line it refuses, which may hold a secret", () => {
    const result = validateEnvFileForCompose(`SMTP_PASSWORD="hunter2" COMPOSE_FILE=compose.yaml:evil.yaml\n`, {
      envFile: ENV_FILE,
    });
    expect(result.ok).toBe(false);
    expect(result.problems.join("\n")).not.toContain("hunter2");
    expect(result.problems.join("\n")).not.toContain("evil");
  });
});

const composeAvailable = spawnSync("docker", ["compose", "version"], { encoding: "utf8" }).status === 0;

describe.skipIf(!composeAvailable)("the refused cases against Compose's own env-file parser", () => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "confab-env-grammar-"));
  fs.writeFileSync(path.join(dir, "compose.yaml"), "services:\n  a:\n    image: busybox\n");
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  // `config --environment` prints the variables Compose read, after it has
  // chosen the files, so a COMPOSE_FILE naming a missing file fails instead.
  // compose.yaml exists, so any missing-file failure means Compose went looking
  // for a file the env file named. Its wording differs between Compose builds.
  function composeView(text: string): string {
    const envFile = path.join(dir, "case.env");
    fs.writeFileSync(envFile, text);
    const result = spawnSync("docker", ["compose", "--env-file", envFile, "config", "--environment"], {
      cwd: dir,
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? dir },
    });
    return `${result.stdout}\n${result.stderr}`;
  }

  it("shows that Compose acts on each one", () => {
    for (const [label, text] of REFUSED) {
      expect(composeView(text), label).toMatch(/^(?:COMPOSE_(?!PROJECT_NAME=confab-env-grammar)[A-Z_]+|CONFAB_ENV_FILE)=|COMPOSE_FILE environment variable|^(?:stat|open) .*: no such file or directory/m);
    }
  });
});
