#!/usr/bin/env node
// Keeps the version in step everywhere it is written, and checks it before the
// release workflow publishes anything. Uses only Node built-ins.
//
//   node scripts/release.mjs set 0.3.0-beta.1     # prepare a release commit
//   node scripts/release.mjs check v0.3.0-beta.1  # does this tree match the tag?
//   node scripts/release.mjs notes v0.3.0-beta.1  # that release's CHANGELOG section
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const IMAGE_REPOSITORY = "ghcr.io/dustypolk/confab";

const VERSION = String.raw`\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?`;
const VERSION_PATTERN = new RegExp(`^${VERSION}$`);

/** Every place that states the current version; each pattern must match at least once. */
const PLACES = [
  { file: "package.json", pattern: new RegExp(`(?<=^  "version": ")${VERSION}(?=")`, "gm") },
  { file: "compose.yaml", pattern: new RegExp(`(?<=^    image: ${IMAGE_REPOSITORY}:)${VERSION}$`, "gm") },
  { file: "scripts/lib/backup.mjs", pattern: new RegExp(`(?<="${IMAGE_REPOSITORY}:)${VERSION}(?=")`, "g") },
  { file: "docker/production.Dockerfile", pattern: new RegExp(`(?<=org\\.opencontainers\\.image\\.version=")${VERSION}(?=")`, "g") },
  { file: "README.md", pattern: new RegExp(`(?<=beta, \`)${VERSION}(?=\`)`, "g") },
  { file: "README.md", pattern: new RegExp(`(?<=--branch v)${VERSION}`, "g") },
  { file: "docs/deployment.md", pattern: new RegExp(`(?<=--branch v)${VERSION}`, "g") },
];

/** Versions stated in the tree, as `{ file, version }`; a place that states none has version null. */
export function statedVersions(root) {
  return PLACES.flatMap(({ file, pattern }) => {
    const found = fs.readFileSync(path.join(root, file), "utf8").match(pattern) ?? [null];
    return found.map((version) => ({ file, version }));
  });
}

/** The body of one release's CHANGELOG section, or null when there is none. */
export function changelogSection(changelog, version) {
  const lines = changelog.split("\n");
  const start = lines.findIndex((line) => line.startsWith(`## [${version}]`));
  if (start === -1) {
    return null;
  }
  const length = lines.slice(start + 1).findIndex((line) => line.startsWith("## ") || /^\[[^\]]+\]: /.test(line));
  return lines.slice(start + 1, length === -1 ? undefined : start + 1 + length).join("\n").trim();
}

/** Reasons the tree cannot be released as `version`; empty when it can. */
export function releaseProblems(root, version) {
  const problems = statedVersions(root)
    .filter((place) => place.version !== version)
    .map((place) => `${place.file} says ${place.version ?? "no version"}, not ${version}.`);
  const section = changelogSection(fs.readFileSync(path.join(root, "CHANGELOG.md"), "utf8"), version);
  if (section === null) {
    problems.push(`CHANGELOG.md has no "## [${version}]" section.`);
  } else if (!/^### Upgrade notes\n+\S/m.test(section)) {
    problems.push(`CHANGELOG.md's ${version} section has no "### Upgrade notes". Say what an operator must do, or that nothing is needed.`);
  }
  return problems;
}

/** Writes `version` everywhere and turns the CHANGELOG's Unreleased section into that release. */
export function setVersion(root, version, date) {
  const changelogFile = path.join(root, "CHANGELOG.md");
  const changelog = fs.readFileSync(changelogFile, "utf8");
  if (changelogSection(changelog, version) !== null) {
    throw new Error(`CHANGELOG.md already has a ${version} section.`);
  }
  if (!changelog.includes("\n## [Unreleased]\n")) {
    throw new Error('CHANGELOG.md has no "## [Unreleased]" section.');
  }
  const silent = statedVersions(root).filter((place) => place.version === null);
  if (silent.length > 0) {
    throw new Error(`No version found in ${silent.map((place) => place.file).join(", ")}.`);
  }
  for (const { file, pattern } of PLACES) {
    const target = path.join(root, file);
    fs.writeFileSync(target, fs.readFileSync(target, "utf8").replace(pattern, version));
  }
  fs.writeFileSync(changelogFile, changelog.replace("\n## [Unreleased]\n", `\n## [Unreleased]\n\n## [${version}] - ${date}\n`));
}

function main([command, argument]) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const version = argument?.replace(/^v/, "") ?? "";
  if (!["set", "check", "notes"].includes(command) || !VERSION_PATTERN.test(version)) {
    console.error("Usage: node scripts/release.mjs set|check|notes <version>");
    return 2;
  }
  if (command === "set") {
    setVersion(root, version, new Date().toISOString().slice(0, 10));
    console.log(`Set the version to ${version}. Review the diff, and check that CHANGELOG.md has upgrade notes.`);
    return 0;
  }
  if (command === "notes") {
    const section = changelogSection(fs.readFileSync(path.join(root, "CHANGELOG.md"), "utf8"), version);
    if (section === null) {
      console.error(`CHANGELOG.md has no ${version} section.`);
      return 1;
    }
    console.log(section);
    return 0;
  }
  const problems = releaseProblems(root, version);
  for (const problem of problems) {
    console.error(problem);
  }
  return problems.length === 0 ? 0 : 1;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
