import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = path.join(REPO_ROOT, "scripts", "migrate-team-chat-data.sh");
// The Workspace Durable Object's file names, as workerd 1.20261214.1 derives
// them from the Worker names "team-chat" and "confab" (read off real volumes).
const OLD_ID = "731e744d110c31f9ee8b1c826a98dc7a8979288de6249bae6810315df8701816";
const NEW_ID = "94feddb11cdf167596511ea21b525ab259babe3669a0c3f9f2161627d68c6171";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const md5 = (text: string) => crypto.createHash("md5").update(text).digest("hex");

function r2Object(key: string): string {
  return JSON.stringify({ blobs: [["4bf43d217ccdf8200873fb29cb11968a", 4096]], key, size: 4096 });
}

/** A 0.2.0-beta.1 /data directory laid out as workerd wrote it, and an empty new one. */
function fixture() {
  const root = fs.mkdtempSync(path.join(tmpdir(), "confab-migrate-"));
  tempDirs.push(root);
  const from = path.join(root, "from");
  const to = path.join(root, "to");
  fs.mkdirSync(path.join(from, "team-chat-Workspace"), { recursive: true });
  fs.mkdirSync(path.join(from, "r2", "objects"), { recursive: true });
  fs.mkdirSync(path.join(from, "r2", "blobs"), { recursive: true });
  fs.mkdirSync(to);
  fs.writeFileSync(path.join(from, "team-chat-Workspace", `${OLD_ID}.sqlite`), "workspace");
  fs.writeFileSync(path.join(from, "team-chat-Workspace", `${OLD_ID}.sqlite-wal`), "wal");
  fs.writeFileSync(path.join(from, "team-chat-Workspace", "metadata.sqlite"), "metadata");
  const oldKey = "team-chat-attachments/obj_CscLckkq7Z1bXkDM";
  fs.writeFileSync(path.join(from, "r2", "objects", md5(oldKey)), r2Object(oldKey));
  fs.writeFileSync(path.join(from, "r2", "blobs", "4bf43d217ccdf8200873fb29cb11968a"), "bytes");
  return { from, to, oldKey };
}

function migrate(from: string, to: string, env: NodeJS.ProcessEnv = process.env) {
  const result = spawnSync("sh", [SCRIPT, from, to], { encoding: "utf8", env });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

/** A PATH whose mv fails for a source named `name` and runs the real mv otherwise. */
function pathWithFailingMv(name: string): NodeJS.ProcessEnv {
  const bin = fs.mkdtempSync(path.join(tmpdir(), "confab-migrate-bin-"));
  tempDirs.push(bin);
  const realMv = spawnSync("sh", ["-c", "command -v mv"], { encoding: "utf8" }).stdout.trim();
  fs.writeFileSync(
    path.join(bin, "mv"),
    `#!/bin/sh\ncase "$1" in */${name}) echo "mv: injected failure" >&2; exit 1;; esac\nexec ${realMv} "$@"\n`,
    { mode: 0o755 },
  );
  return { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` };
}

describe("moving 0.2.0-beta.1 data into a Confab data volume", () => {
  it("renames the Workspace directory and file and moves every R2 object to the new bucket, leaving the old data as it was", () => {
    const { from, to, oldKey } = fixture();
    const before = fs.readdirSync(from, { recursive: true }).sort();

    const result = migrate(from, to);

    expect(result.status, result.output).toBe(0);
    expect(fs.readdirSync(path.join(to, "confab-Workspace")).sort()).toEqual(
      [`${NEW_ID}.sqlite`, `${NEW_ID}.sqlite-wal`, "metadata.sqlite"].sort(),
    );
    expect(fs.readFileSync(path.join(to, "confab-Workspace", `${NEW_ID}.sqlite`), "utf8")).toBe("workspace");
    expect(fs.existsSync(path.join(to, "team-chat-Workspace"))).toBe(false);
    const newKey = "confab-attachments/obj_CscLckkq7Z1bXkDM";
    expect(fs.readdirSync(path.join(to, "r2", "objects"))).toEqual([md5(newKey)]);
    expect(JSON.parse(fs.readFileSync(path.join(to, "r2", "objects", md5(newKey)), "utf8"))).toEqual(
      JSON.parse(r2Object(newKey)),
    );
    expect(fs.readFileSync(path.join(to, "r2", "blobs", "4bf43d217ccdf8200873fb29cb11968a"), "utf8")).toBe("bytes");
    expect(result.output).toMatch(/1 R2 objects moved/);
    expect(fs.readdirSync(from, { recursive: true }).sort()).toEqual(before);
    expect(fs.readFileSync(path.join(from, "r2", "objects", md5(oldKey)), "utf8")).toBe(r2Object(oldKey));
  });

  it("copies nothing into a data volume that is not empty", () => {
    const { from, to } = fixture();
    fs.writeFileSync(path.join(to, "leftover"), "");
    const result = migrate(from, to);
    expect(result.status).not.toBe(0);
    expect(result.output).toMatch(/is not empty; nothing was copied/);
    expect(fs.readdirSync(to)).toEqual(["leftover"]);
  });

  it("copies nothing from a directory that already holds a confab-Workspace", () => {
    // mv would nest team-chat-Workspace inside it, and the Workspace file
    // would never reach the name workerd looks for.
    const { from, to } = fixture();
    fs.mkdirSync(path.join(from, "confab-Workspace"));
    const result = migrate(from, to);
    expect(result.status).not.toBe(0);
    expect(result.output).toMatch(/already has a confab-Workspace directory; nothing was copied/);
    expect(fs.readdirSync(to)).toEqual([]);
  });

  it("leaves no Workspace for workerd to start on when it stops partway, and a second run refuses the volume", () => {
    const { from, to } = fixture();
    const oddKey = "team-chat-attachments/obj with space";
    fs.writeFileSync(path.join(from, "r2", "objects", md5(oddKey)), r2Object(oddKey));

    const result = migrate(from, to);

    expect(result.status).not.toBe(0);
    expect(result.output).toMatch(/has characters this script does not handle/);
    expect(fs.existsSync(path.join(to, "confab-Workspace"))).toBe(false);
    expect(fs.existsSync(path.join(to, "r2"))).toBe(false);
    const again = migrate(from, to);
    expect(again.status).not.toBe(0);
    expect(again.output).toMatch(/is not empty; nothing was copied/);
  });

  it("leaves no Workspace for workerd to start on when the R2 directory cannot be moved into place", () => {
    const { from, to } = fixture();

    const result = migrate(from, to, pathWithFailingMv("r2"));

    expect(result.status).not.toBe(0);
    expect(result.output).toMatch(/no Workspace/);
    expect(fs.existsSync(path.join(to, "confab-Workspace"))).toBe(false);
  });

  it("tells the operator to take the stack down before removing the new volume", () => {
    const { from, to } = fixture();
    fs.writeFileSync(path.join(to, "leftover"), "");
    // docker volume rm refuses a volume that a container, even a stopped one, still uses.
    expect(migrate(from, to).output).toMatch(/docker compose down, docker volume rm confab_data, then docker compose create/);
  });

  it("copies nothing from a directory without a Team Chat Workspace", () => {
    const { to } = fixture();
    const empty = fs.mkdtempSync(path.join(tmpdir(), "confab-migrate-empty-"));
    tempDirs.push(empty);
    const result = migrate(empty, to);
    expect(result.status).not.toBe(0);
    expect(result.output).toMatch(/has no Team Chat Workspace/);
    expect(fs.readdirSync(to)).toEqual([]);
  });
});
