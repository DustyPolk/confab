import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { newFeatures, statedReason, verdict } from "../../scripts/check-verify-skill.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (file: string): string => fs.readFileSync(path.join(REPO_ROOT, file), "utf8");

const changelog = (unreleased: string, released = ""): string =>
  `# Changelog\n\n## [Unreleased]\n\n${unreleased}\n\n## [0.1.0] - 2026-01-01\n\n${released}\n`;
const app = 'r.member("GET", "/api/polls", handlePolls),';
const before = { changelog: changelog("### Added\n\n- Polls."), app };
const diff = (file: string, ...lines: string[]): string =>
  [`--- a/.claude/skills/verify/probes/${file}`, `+++ b/.claude/skills/verify/probes/${file}`, "@@ -1 +1 @@", ...lines].join("\n");
const assertion = "+    expect(votes).toHaveLength(1);";

describe("what counts as a new or changed feature", () => {
  it("is a new entry under Added or Changed", () => {
    const after = { app, changelog: changelog("### Added\n\n- Polls.\n- Votes\n  with names.\n\n### Changed\n\n- Louder.") };
    expect(newFeatures(before, after)).toEqual(["CHANGELOG: Votes with names.", "CHANGELOG: Louder."]);
  });

  it("is a new route, also one that is declared over several lines", () => {
    const after = { ...before, app: `${app}\nr.admin(\n  "DELETE",\n  "/api/polls/:pollId",\n  handlePollDelete,\n),` };
    expect(newFeatures(before, after)).toEqual(["route: DELETE /api/polls/:pollId"]);
  });

  it("is not a fix, an upgrade note, or a release of what was there", () => {
    const fix = { app, changelog: changelog("### Upgrade notes\n\n- Back up.\n\n### Added\n\n- Polls.\n\n### Fixed\n\n- A crash.") };
    expect(newFeatures(before, fix)).toEqual([]);
    expect(newFeatures(before, { app, changelog: changelog("", "### Added\n\n- Polls.") })).toEqual([]);
  });

  it("is found in this repo's own files", () => {
    const now = { changelog: read("CHANGELOG.md"), app: read("src/worker/app.ts") };
    const found = newFeatures({ changelog: "", app: "" }, now);
    expect(found).toContain("route: GET /api/health");
    const next = now.changelog.replace("## [Unreleased]\n", "## [Unreleased]\n\n### Added\n\n- Something new.\n");
    expect(newFeatures(now, { ...now, changelog: next })).toEqual(["CHANGELOG: Something new."]);
  });
});

describe("the verdict", () => {
  const change = { before, after: { app, changelog: changelog("### Added\n\n- Polls.\n- Votes.") }, probeDiff: "", description: "" };

  it("refuses a feature without a test, and names it", () => {
    const { ok, message } = verdict(change);
    expect(ok).toBe(false);
    expect(message).toContain("CHANGELOG: Votes.");
  });

  it("accepts a probe that checks more", () => {
    expect(verdict({ ...change, probeDiff: diff("polls.spec.ts", assertion) }).ok).toBe(true);
  });

  it.each([
    ["the probes' helpers", diff("lib.ts", assertion)],
    ["a deleted assertion", diff("polls.spec.ts", assertion.replace("+", "-"))],
    ["a new comment", diff("polls.spec.ts", "+// Votes are counted once.")],
  ])("is not content with %s", (_, probeDiff) => {
    expect(verdict({ ...change, probeDiff }).ok).toBe(false);
  });

  it("does not take its own message for a reason", () => {
    expect(verdict({ ...change, description: verdict(change).message }).ok).toBe(false);
  });

  it("accepts a reason", () => {
    expect(verdict({ ...change, description: "Votes.\r\n\r\nVerify skill: only the wording changed\r\n" }).ok).toBe(true);
  });

  it("asks nothing of a change without a feature", () => {
    expect(verdict({ ...change, after: before }).ok).toBe(true);
  });
});

describe("the reason", () => {
  it.each(["", "Verify skill:", "Verify skill: n/a", "Verify skill:\n\nThe next paragraph of text", "<!-- Verify skill: hidden in a comment -->", "I ran the verify skill: it passed all tests"])(
    "is missing in %j",
    (description) => {
      expect(statedReason(description)).toBeNull();
    },
  );

  it("is missing in the pull request template as it is", () => {
    expect(statedReason(read(".github/pull_request_template.md"))).toBeNull();
  });
});
