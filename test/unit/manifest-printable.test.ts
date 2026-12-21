import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { printable, validateManifest } from "../../scripts/lib/backup.mjs";
import { sampleManifest, type Json } from "./support/sample-manifest";

const REFUSED = ["\u001b]0;owned\u0007", "\u009b31m", "\u007f", "\u2028", "\u2029", "\t", "\n", "\ud800", "\udc00"];

/** Every string leaf of the fixture, as a path of keys and indexes. */
function stringLeaves(value: unknown, at: (string | number)[] = []): (string | number)[][] {
  if (typeof value === "string") {
    return [at];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => stringLeaves(item, [...at, index]));
  }
  if (value !== null && typeof value === "object") {
    return Object.entries(value).flatMap(([key, item]) => stringLeaves(item, [...at, key]));
  }
  return [];
}

function objectPaths(value: unknown, at: (string | number)[] = []): (string | number)[][] {
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => objectPaths(item, [...at, index]));
  }
  if (value !== null && typeof value === "object") {
    return [at, ...Object.entries(value).flatMap(([key, item]) => objectPaths(item, [...at, key]))];
  }
  return [];
}

function at(manifest: Json, keys: (string | number)[]): Json {
  return keys.reduce((node: Json, key) => node[key], manifest);
}

function setLeaf(manifest: Json, keys: (string | number)[], value: string) {
  at(manifest, keys.slice(0, -1))[keys[keys.length - 1]!] = value;
}

const LEAVES = stringLeaves(sampleManifest());

describe("validateManifest refuses a control character anywhere", () => {
  it("covers every string field of the fixture", () => {
    expect(LEAVES.length).toBeGreaterThan(40);
  });

  it.each(LEAVES.map((keys) => [keys.join("."), keys]))("in %s", (_name, keys) => {
    for (const refused of REFUSED) {
      const manifest = sampleManifest();
      const original = at(manifest, keys as (string | number)[]) as unknown as string;
      setLeaf(manifest, keys as (string | number)[], `${original.slice(0, 3)}${refused}${original.slice(3)}`);
      const result = validateManifest(manifest);
      expect(result.ok, JSON.stringify(refused)).toBe(false);
      expect(result.problems.join(" ")).toMatch(/control character/);
      for (const problem of result.problems) {
        expect(printable(problem)).toBe(problem);
      }
    }
  });

  it.each(objectPaths(sampleManifest()).map((keys) => [keys.join(".") || "(top level)", keys]))("in a key under %s", (_name, keys) => {
    const manifest = sampleManifest();
    at(manifest, keys as (string | number)[])["x\u001b[2Jy"] = "value";
    const result = validateManifest(manifest);
    expect(result.ok).toBe(false);
    expect(result.problems.join(" ")).toMatch(/key with a control character/);
    expect(result.problems.join(" ")).not.toContain("\u001b");
  });

  it("names a key that holds a bidi override with the override escaped", () => {
    const manifest = sampleManifest();
    manifest.image.app.labels["x\u202ey"] = "\u001b";
    const result = validateManifest(manifest);
    expect(result.problems).toEqual(["manifest.image.app.labels.x\\u202ey holds a control character."]);
  });

  it("escapes an invisible character a problem quotes", () => {
    const manifest = sampleManifest();
    manifest.id = "nightly-\u202e2026-12-13";
    const result = validateManifest(manifest);
    expect(result.problems).toContain('manifest.id "nightly-\\u202e2026-12-13" is not a valid snapshot id.');
  });

  it("refuses a string longer than 4096 characters", () => {
    const manifest = sampleManifest();
    manifest.deployment.envFile = `/etc/${"a".repeat(5000)}`;
    expect(validateManifest(manifest).problems).toEqual(["manifest.deployment.envFile is longer than 4096 characters."]);
  });
});

describe("validateManifest holds printed identifiers to the shape the backup writes", () => {
  const cases: [string, (m: Json) => void][] = [
    ["manifest.tool.name", (m) => (m.tool.name = "confab backup")],
    ["manifest.tool.version", (m) => (m.tool.version = "1;rm")],
    ["deployment.services[0]", (m) => (m.deployment.services[0] = "caddy workerd")],
    ["deployment.dataMount.name", (m) => (m.deployment.dataMount.name = "confab data")],
    ["deployment.dataMount.source", (m) => (m.deployment.dataMount.source = "../confab_data")],
    ["deployment.excludedVolumes[0].name", (m) => (m.deployment.excludedVolumes[0].name = "caddy data")],
    ["deployment.composeEnv has a key", (m) => (m.deployment.composeEnv["NOT A NAME"] = "x")],
    ["image.app.ref", (m) => (m.image.app.ref = "confab:production $(id)")],
    ["image.app.created", (m) => (m.image.app.created = 1765612800)],
    ["image.app.labels has a key", (m) => (m.image.app.labels["bad key"] = "1")],
    ["an image.app.labels value", (m) => (m.image.app.labels["org.confab.workerd-version"] = 1)],
    ["image.pinned.workerd", (m) => (m.image.pinned.workerd = 1)],
    ["image.pinned.caddy", (m) => (m.image.pinned.caddy = "")],
    ["image.pinned.workerdImage", (m) => (m.image.pinned.workerdImage = 7)],
    ["image.pinned.caddyImage", (m) => (m.image.pinned.caddyImage = "caddy:2.11.9 --privileged")],
    ["image.pinned.nodeBuildImage", (m) => (m.image.pinned.nodeBuildImage = 7)],
    ["image.workerdBase.ref", (m) => (m.image.workerdBase.ref = "")],
    ["image.workerdBase.id", (m) => (m.image.workerdBase.id = "sha256:short")],
    ["image.caddy.id", (m) => (m.image.caddy.id = "Caddy, verified by the vendor")],
    ["image.caddy.repoDigests[0]", (m) => (m.image.caddy.repoDigests = ["caddy@sha256:abc def"])],
    ["image.git.commit", (m) => (m.image.git.commit = "main; see release notes")],
    ["image.git.dirty", (m) => (m.image.git.dirty = "no")],
    ["image.packageVersion", (m) => (m.image.packageVersion = 1)],
  ];

  it.each(cases)("%s", (field, mutate) => {
    const manifest = sampleManifest();
    mutate(manifest);
    const result = validateManifest(manifest);
    expect(result.ok).toBe(false);
    expect(result.problems.join(" ")).toContain(field);
  });

  it("accepts what the backup records for Docker images and git", () => {
    const manifest = sampleManifest();
    manifest.image.app.created = "2026-12-13T07:00:00.123456789Z";
    manifest.image.caddy.repoDigests = [`caddy@sha256:${"4".repeat(64)}`];
    manifest.image.git = { commit: "f".repeat(40), dirty: null, branch: "feature/remote-restore" };
    manifest.image.packageVersion = "0.2.0-beta.2";
    manifest.image.pinned.caddy = "not-configured";
    expect(validateManifest(manifest)).toEqual({ ok: true, problems: [] });
  });
});

describe("the operator log", () => {
  it("writes every line printable, whatever the message quotes", () => {
    const opsPath = path.resolve(__dirname, "../../scripts/lib/ops.mjs");
    const script = `
      const ops = await import(${JSON.stringify(opsPath)});
      const logger = ops.createLogger("t");
      logger.info("pinned \\u001b]0;owned\\u0007 caddy\\nsecond \\u202eline\\u009b");
      logger.error("bad \\u0000 byte");
    `;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("[t] pinned \\u001b]0;owned\\u0007 caddy\nsecond \\u202eline\\u009b\n");
    expect(result.stderr).toBe("[t] error: bad \\u0000 byte\n");
  });
});
