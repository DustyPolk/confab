import { existsSync, readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

/** Keeps docs/security-model.md honest: each rule has a test that exists, or an open ticket. */
const root = new URL("../../", import.meta.url);
const model = readFileSync(new URL("docs/security-model.md", root), "utf8");

const rules = model
  .split("\n")
  .filter((line) => /^\| S\d+ \|/.test(line))
  .map((line) => {
    const [id = "", , checkedBy = "", gap = ""] = line
      .split("|")
      .slice(1, -1)
      .map((cell) => cell.trim());
    const paths = (cell: string): string[] => [...cell.matchAll(/`([^`]+)`/g)].map((m) => m[1]!);
    return { id, tests: paths(checkedBy), gaps: paths(gap) };
  });

describe("docs/security-model.md", () => {
  it("numbers its rules S1, S2, and so on, without a hole", () => {
    expect(rules.length).toBeGreaterThan(0);
    expect(rules.map((rule) => rule.id)).toEqual(rules.map((_, index) => `S${index + 1}`));
  });

  it.each(rules)("$id has a test or an open gap, and what it names exists", ({ tests, gaps }) => {
    expect(tests.length + gaps.length).toBeGreaterThan(0);
    for (const path of tests) {
      expect(path).toMatch(/^test\/.+\.(test|spec)\.ts$/);
    }
    for (const path of [...tests, ...gaps]) {
      expect(existsSync(new URL(path, root)), `${path} is missing`).toBe(true);
    }
    for (const path of gaps) {
      const ticket = readFileSync(new URL(path, root), "utf8");
      expect(ticket, `${path} is done, so clear the gap`).not.toMatch(/^\*\*Status:\*\* done/m);
    }
  });
});
