import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

const deployment = readFileSync(new URL("../../docs/deployment.md", import.meta.url), "utf8");
const headings = new Set(deployment.split("\n").filter((line) => /^#+ /.test(line)).map((line) => line.replace(/^#+ /, "")));
const sources = ["scripts/restore.mjs", "scripts/backup.mjs", "scripts/lib/ops.mjs", "scripts/lib/restore-preflight.mjs"].map((file) => [
  file,
  readFileSync(new URL(`../../${file}`, import.meta.url), "utf8"),
]);

describe("the docs sections the backup and restore messages point to", () => {
  it("each exist under that exact heading in docs/deployment.md", () => {
    const named = sources.flatMap(([file, text]) => [...text!.matchAll(/\\?"([^"\\]+)\\?"(?: under \\?"([^"\\]+)\\?")? in docs\/deployment\.md/g)].flatMap((match) => [match[1], match[2]].filter((name) => name !== undefined).map((name) => `${file}: ${name}`)));
    expect(named.length).toBeGreaterThan(5);
    expect(named.filter((entry) => !headings.has(entry.slice(entry.indexOf(": ") + 2)))).toEqual([]);
  });
});
