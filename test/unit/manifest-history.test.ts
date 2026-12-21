import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { printable, promoteManifestToWeekly, validateManifest } from "../../scripts/lib/backup.mjs";
import { printableProblems, sanitizeBlock, sanitizeText } from "../../scripts/lib/remote-restore.mjs";
import { sampleManifest, type Json } from "./support/sample-manifest";

const REPO_ROOT = path.resolve(__dirname, "../..");
const ZWNJ_PATH = "/srv/\u067e\u06cc\u06a9\u0631\u0628\u0646\u062f\u06cc\u200c\u0647\u0627/production.env";

function fixture(version: string): Json {
  return JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", `manifest-${version}.json`), "utf8"));
}

// Manifests written by the released scripts/backup.mjs and scripts/lib/ops.mjs
// of each tag, run with a fake `docker image inspect` on a host whose env file
// sits in a directory with a ZWNJ and has a soft hyphen in its name, whose
// checkout is on a branch with an emoji ZWJ sequence, and whose app image has
// no workerd label and an empty creation time (so workerd is the package.json
// caret range). The released validator accepted each before it was written.
describe("manifests a released backup wrote", () => {
  it.each(["v0.2.0-beta.1", "v0.2.0-beta.2"])("%s", (version) => {
    const manifest = fixture(version);
    expect(manifest.deployment.envFile).toContain("\u200c");
    expect(manifest.deployment.envFile).toContain("\u00ad");
    expect(manifest.image.git.branch).toContain("\u200d");
    expect(manifest.image.app.created).toBe("");
    expect(manifest.image.pinned.workerd).toMatch(/^\^/);
    expect(validateManifest(manifest, { kind: "nightly", id: manifest.id })).toEqual({ ok: true, problems: [] });
    expect(validateManifest(promoteManifestToWeekly(manifest, { promotedAt: "2026-12-13T08:00:00.000Z" }))).toEqual({ ok: true, problems: [] });
  });
});

// Every manifest writer from v0.1.0-beta.1 to main builds the same object
// (the `deployment` and `manifest` literals in scripts/backup.mjs and
// collectImageMetadata in scripts/lib/ops.mjs are unchanged); only the tool
// name, the env variable names, and the workerd label name were renamed.
const WRITTEN: [string, (m: Json) => void][] = [
  ["env file path with a ZWNJ", (m) => {
    m.deployment.envFile = ZWNJ_PATH;
    m.deployment.composeEnv.CONFAB_ENV_FILE = ZWNJ_PATH;
    m.config.files.find((file: Json) => file.name === "env").originalPath = ZWNJ_PATH;
  }],
  ["env file path with a soft hyphen", (m) => (m.deployment.envFile = "/etc/con\u00adfab/production.env")],
  ["env file path with a right-to-left mark", (m) => (m.deployment.envFile = "/srv/\u05e7\u05d5\u05e0\u05e4\u05d1\u200f/production.env")],
  ["bind data mount with a ZWNJ", (m) => (m.deployment.dataMount = { type: "bind", name: null, source: ZWNJ_PATH.replace("/production.env", "/data"), target: "/data" })],
  ["branch with an emoji ZWJ sequence", (m) => (m.image.git.branch = "ops/\u{1f469}\u200d\u{1f4bb}")],
  ["detached HEAD", (m) => (m.image.git.branch = "HEAD")],
  ["branch and dirty unknown", (m) => (m.image.git = { commit: "f".repeat(40), dirty: null, branch: null })],
  ["SHA-256 git repository", (m) => (m.image.git.commit = "e".repeat(64))],
  ["no git checkout", (m) => (m.image.git = null)],
  ["app image with an empty creation time", (m) => (m.image.app.created = "")],
  ["app image with no creation time", (m) => (m.image.app.created = null)],
  ["app image with Docker's zero time", (m) => (m.image.app.created = "0001-01-01T00:00:00Z")],
  ...["^1.20261214.1", "~1.20261214.1", ">=1.20261214.1 <2", "workspace:*", "npm:workerd@1.20261214.1"].map(
    (range): [string, (m: Json) => void] => [`workerd ${range} from package.json`, (m) => {
      m.image.app.labels["org.confab.workerd-version"] = range;
      m.image.pinned.workerd = range;
      m.image.pinned.workerdImage = `cloudflare/workerd:${range}`;
    }],
  ),
  ["the label name before the rename", (m) => (m.image.app.labels = { "org.team-chat.workerd-version": "1.20261214.1" })],
  ["Dockerfile FROM lines with build arguments", (m) => {
    m.image.pinned.workerdImage = "cloudflare/workerd:${WORKERD_VERSION}";
    m.image.pinned.nodeBuildImage = "node:${NODE_VERSION}-slim";
  }],
  ["no workerd base image present locally", (m) => (m.image.workerdBase = null)],
  ["no Caddy image present locally", (m) => (m.image.caddy = null)],
  ["no package.json", (m) => (m.image.packageVersion = null)],
  ["package.json version that is not semver", (m) => (m.image.packageVersion = "2026.12 nightly")],
  ["tool and env names before the rename", (m) => {
    m.tool.name = "team-chat-backup";
    m.deployment.composeEnv = { TEAM_CHAT_ENV_FILE: "/etc/team-chat/production.env" };
  }],
  ["a bidi override in a free-form string", (m) => (m.image.git.branch = "fix/\u202eevil")],
];

const REFUSED: [string, (m: Json) => void, RegExp][] = [
  ["a C0 control in the env file path", (m) => (m.deployment.envFile = "/etc/confab/\u001b[2Jproduction.env"), /deployment\.envFile holds a control character/],
  ["a newline in the branch", (m) => (m.image.git.branch = "main\nok"), /image\.git\.branch holds a control character/],
  ["a C1 control in the branch", (m) => (m.image.git.branch = "main\u009b31m"), /image\.git\.branch holds a control character/],
  ["DEL in the package version", (m) => (m.image.packageVersion = "1.0\u007f"), /image\.packageVersion holds a control character/],
  ["a line separator in the workerd version", (m) => (m.image.pinned.workerd = "1.2\u2028"), /image\.pinned\.workerd holds a control character/],
  ["a lone surrogate in the creation time", (m) => (m.image.app.created = "2026\ud800"), /image\.app\.created holds a control character/],
  ["an over-long branch", (m) => (m.image.git.branch = "b".repeat(4097)), /image\.git\.branch is longer than 4096/],
  ["an image id that is not sha256", (m) => (m.image.caddy.id = "sha256:\u200dabc"), /image\.caddy\.id does not have the expected form/],
  ["a git commit that is not hex", (m) => (m.image.git.commit = "73b0b26\u200d"), /image\.git\.commit does not have the expected form/],
  ["an app image ref with an invisible character", (m) => (m.image.app.ref = "confab:\u200bproduction"), /image\.app\.ref does not have the expected form/],
  ["a Caddy image ref with an argument", (m) => (m.image.pinned.caddyImage = "caddy:2.11.9 --privileged"), /image\.pinned\.caddyImage does not have the expected form/],
  ["a tool version a backup never wrote", (m) => (m.tool.version = "1\u200d"), /manifest\.tool\.version does not have the expected form/],
];

describe("validateManifest accepts every form a released backup wrote", () => {
  it.each(WRITTEN)("%s", (_name, mutate) => {
    const manifest = sampleManifest();
    mutate(manifest);
    expect(validateManifest(manifest)).toEqual({ ok: true, problems: [] });
  });
});

describe("validateManifest still refuses what is dangerous to store or use", () => {
  it.each(REFUSED)("%s", (_name, mutate, problem) => {
    const manifest = sampleManifest();
    mutate(manifest);
    const result = validateManifest(manifest);
    expect(result.ok).toBe(false);
    expect(result.problems.join(" ")).toMatch(problem);
  });
});

const HOSTILE = "a\u200db\u202ec\u009bd";
const RAW = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/u;

describe("every print site escapes invisible, bidi and control characters", () => {
  it("printable, sanitizeText, sanitizeBlock and printableProblems", () => {
    expect(printable(HOSTILE)).toBe("a\\u200db\\u202ec\\u009bd");
    expect(sanitizeText(HOSTILE)).toBe("a\\u200db\\u202ec\\u009bd");
    expect(sanitizeBlock(`${HOSTILE}\n${HOSTILE}`)).toBe("a\\u200db\\u202ec\\u009bd\na\\u200db\\u202ec\\u009bd");
    expect(printableProblems([HOSTILE])).toEqual(["a\\u200db\\u202ec\\u009bd"]);
  });

  it("the operator log", () => {
    const script = `
      const ops = await import(${JSON.stringify(path.join(REPO_ROOT, "scripts/lib/ops.mjs"))});
      ops.createLogger("t").warn(${JSON.stringify(HOSTILE)});
    `;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
    expect(result.stderr).toBe("[t] warning: a\\u200db\\u202ec\\u009bd\n");
  });

  it.each(["backup.mjs", "restore.mjs"])("the CONFAB_DEBUG stack trace of %s", (script) => {
    const result = spawnSync(process.execPath, [path.join(REPO_ROOT, "scripts", script), `--${HOSTILE}`], {
      encoding: "utf8",
      env: { ...process.env, CONFAB_DEBUG: "1" },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/^Error: Unknown argument "--a\\u200db\\u202ec\\u009bd"/m);
    expect(RAW.exec(result.stderr)).toBeNull();
  });

  it("restore --list of a snapshot whose workerd version holds a ZWJ and a bidi override", () => {
    const backupDir = fs.mkdtempSync(path.join(tmpdir(), "confab-list-"));
    try {
      const manifest = fixture("v0.2.0-beta.2");
      manifest.image.pinned.workerd = "1.2\u200d\u202eX";
      fs.mkdirSync(path.join(backupDir, "nightly", manifest.id), { recursive: true });
      fs.writeFileSync(path.join(backupDir, "nightly", manifest.id, "manifest.json"), JSON.stringify(manifest));
      const result = spawnSync(process.execPath, [path.join(REPO_ROOT, "scripts/restore.mjs"), "--list"], {
        encoding: "utf8",
        env: { ...process.env, CONFAB_BACKUP_DIR: backupDir },
      });
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("1.2\\u200d\\u202eX");
      expect(RAW.exec(result.stdout + result.stderr)).toBeNull();
    } finally {
      fs.rmSync(backupDir, { recursive: true, force: true });
    }
  });
});
