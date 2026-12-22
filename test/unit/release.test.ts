import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { PINNED_IMAGES } from "../../scripts/lib/backup.mjs";
import { IMAGE_REPOSITORY, changelogSection, releaseProblems, setVersion, statedVersions } from "../../scripts/release.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const packageVersion = (JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as { version: string }).version;

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function copyOfTree(): string {
  const root = fs.mkdtempSync(path.join(tmpdir(), "confab-release-"));
  tempDirs.push(root);
  for (const file of new Set([...statedVersions(REPO_ROOT).map((place) => place.file), "CHANGELOG.md"])) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, file), path.join(root, file));
  }
  return root;
}

describe("the version stated across the tree", () => {
  it("is the same everywhere, the image that compose.yaml runs included", () => {
    expect(statedVersions(REPO_ROOT).filter((place) => place.version !== packageVersion)).toEqual([]);
    expect(PINNED_IMAGES.app).toBe(`${IMAGE_REPOSITORY}:${packageVersion}`);
  });
});

describe("the pinned workerd version", () => {
  it("is the same in the tests' npm package, the production image, and the backup scripts", () => {
    const read = (file: string) => fs.readFileSync(path.join(REPO_ROOT, file), "utf8");
    const { workerd } = (JSON.parse(read("package.json")) as { devDependencies: { workerd: string } }).devDependencies;
    const dockerfile = read("docker/production.Dockerfile");

    expect(/^FROM cloudflare\/workerd:([^@\s]+)/m.exec(dockerfile)?.[1]).toBe(workerd);
    expect(/org\.confab\.workerd-version="([^"]+)"/.exec(dockerfile)?.[1]).toBe(workerd);
    expect(PINNED_IMAGES.workerdVersion).toBe(workerd);
    expect(PINNED_IMAGES.workerd.split("@")[0]).toBe(`cloudflare/workerd:${workerd}`);
  });
});

describe("preparing a release", () => {
  it("changes every stated version and dates the Unreleased notes", () => {
    const root = copyOfTree();
    const unreleased = changelogSection(fs.readFileSync(path.join(root, "CHANGELOG.md"), "utf8"), "Unreleased");
    setVersion(root, "9.8.7-beta.1", "2030-01-02");

    expect(new Set(statedVersions(root).map((place) => place.version))).toEqual(new Set(["9.8.7-beta.1"]));
    const changelog = fs.readFileSync(path.join(root, "CHANGELOG.md"), "utf8");
    expect(changelog).toContain("## [9.8.7-beta.1] - 2030-01-02\n");
    expect(changelogSection(changelog, "Unreleased")).toBe("");
    expect(changelogSection(changelog, "9.8.7-beta.1")).toBe(unreleased);
    expect(() => setVersion(root, "9.8.7-beta.1", "2030-01-02")).toThrow("already has");
  });

  it("refuses a tag that the tree does not match, and names each file", () => {
    const problems = releaseProblems(REPO_ROOT, "9.8.7").join("\n");
    for (const file of ["package.json", "compose.yaml", "docker/production.Dockerfile", "README.md", "CHANGELOG.md"]) {
      expect(problems).toContain(file);
    }
  });

  it("refuses a release without upgrade notes", () => {
    const root = copyOfTree();
    const file = path.join(root, "CHANGELOG.md");
    fs.writeFileSync(file, "# Changelog\n\n## [Unreleased]\n\n### Fixed\n\n- A bug.\n\n### Upgrade notes\n\n## [0.0.1] - 2020-01-01\n");
    setVersion(root, "9.8.7", "2030-01-02");
    expect(releaseProblems(root, "9.8.7")).toEqual([expect.stringContaining('no "### Upgrade notes"')]);
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("### Upgrade notes\n", "### Upgrade notes\n\n- Nothing to do.\n"));
    expect(releaseProblems(root, "9.8.7")).toEqual([]);
  });
});
