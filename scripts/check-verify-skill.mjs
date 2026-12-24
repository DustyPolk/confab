#!/usr/bin/env node
// Fails when a change adds or changes a feature, and the verify skill gets no test for it.
// Uses only Node built-ins.
//
//   node scripts/check-verify-skill.mjs origin/main   # the commits of this branch
//
// A feature is what the change itself declares as one: a new entry under "Added" or "Changed" in the
// CHANGELOG's Unreleased section, or a new API route. A fix, a refactoring, or a release has neither.
// Where no test makes sense, the pull request's description, given in PR_DESCRIPTION, says why.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PROBES = ".claude/skills/verify/probes";

/** The entries under "Added" and "Changed" that are not released yet, each on one line. */
function unreleasedFeatures(changelog) {
  const entries = [];
  let release = "";
  let section = "";
  for (const line of changelog.split(/\r?\n/)) {
    if (line.startsWith("## ")) [release, section] = [line, ""];
    else if (line.startsWith("### ")) section = line.slice(4).trim();
    else if (!release.startsWith("## [Unreleased]") || !["Added", "Changed"].includes(section)) continue;
    else if (line.startsWith("- ")) entries.push(line.slice(2).trim());
    else if (line.trim() !== "" && entries.length > 0) entries.push(`${entries.pop()} ${line.trim()}`);
  }
  return entries;
}

/** The route table of src/worker/app.ts, as "GET /api/health". */
function routes(source) {
  return [...source.matchAll(/\br\.\w+\(\s*"([A-Z]+)",\s*"([^"]+)"/g)].map(([, method, route]) => `${method} ${route}`);
}

/** What `after` has and `before` does not. Both are `{ changelog, app }`, the text of the two files. */
export function newFeatures(before, after) {
  const added = (list) => list(after).filter((entry) => !list(before).includes(entry));
  return [
    ...added(({ changelog }) => unreleasedFeatures(changelog)).map((entry) => `CHANGELOG: ${entry}`),
    ...added(({ app }) => routes(app)).map((route) => `route: ${route}`),
  ];
}

/** The probes in which `diff` adds an assertion. A test that is only renamed, moved, or deleted adds none. */
function probesWithNewAssertions(diff) {
  const found = new Set();
  let file = "";
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) file = line.slice("+++ b/".length);
    else if (file.endsWith(".spec.ts") && /^\+.*\bexpect\b/.test(line)) found.add(file);
  }
  return [...found];
}

/** The reason on a "Verify skill:" line of a pull request's description, or null. Fewer than three words, or a `<placeholder>`, are no reason. */
export function statedReason(description) {
  const visible = description.replace(/<!--[\s\S]*?(-->|$)/g, "");
  const reason = /^[ \t]*Verify skill:[ \t]*(.+)$/im.exec(visible)?.[1]?.trim() ?? "";
  return reason.split(/\s+/).length >= 3 && !reason.startsWith("<") ? reason : null;
}

/** Whether the change may be merged, and what to print. `probeDiff` is its git diff of the probes. */
export function verdict({ before, after, probeDiff, description }) {
  const features = newFeatures(before, after);
  if (features.length === 0) return { ok: true, message: "No new or changed feature." };
  const probes = probesWithNewAssertions(probeDiff);
  if (probes.length > 0) return { ok: true, message: `The verify skill checks more now: ${probes.join(", ")}` };
  const reason = statedReason(description);
  if (reason !== null) return { ok: true, message: `No test in the verify skill, because: ${reason}` };
  return {
    ok: false,
    message: `This adds or changes a feature, and the verify skill has no new test for it:

${features.map((feature) => `  - ${feature.length > 160 ? `${feature.slice(0, 160)}...` : feature}`).join("\n")}

Do one of these:
  - Keep the best tests that /verify wrote for it in ${PROBES}/. See "Keep what you learned" in
    .claude/skills/verify/SKILL.md.
  - If none makes sense, say why on a line of the pull request's description:
      Verify skill: <the reason, at least three words>`,
  };
}

function git(...args) {
  const result = spawnSync("git", args, { encoding: "utf8", maxBuffer: 1 << 28 });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const base = git("merge-base", process.argv[2] ?? "origin/main", "HEAD").trim();
  const at = (commit) => ({ changelog: git("show", `${commit}:CHANGELOG.md`), app: git("show", `${commit}:src/worker/app.ts`) });
  const { ok, message } = verdict({
    before: at(base),
    after: at("HEAD"),
    probeDiff: git("diff", "--unified=0", "--find-renames", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/", base, "HEAD", "--", PROBES),
    description: process.env.PR_DESCRIPTION ?? "",
  });
  console.log(message);
  process.exitCode = ok ? 0 : 1;
}
