import { describe, expect, it } from "vitest";

import {
  checkStagedLayout,
  describeCatalog,
  idFromTags,
  newestSnapshot,
  formatCatalog,
  printableProblems,
  sanitizeBlock,
  requiredBytes,
  sanitizeText,
  selectSnapshot,
  spaceVerdict,
} from "../../scripts/lib/remote-restore.mjs";

const entry = (id: string | null, time: string | null, tags: string[], hostname: string | null = "confab") => ({ id, time, tags, hostname });
const hex = (char: string) => char.repeat(64);

describe("sanitizeText", () => {
  it("escapes everything but printable ASCII and caps the length", () => {
    expect(sanitizeText("ok \u001b[31mred\u0007 \u202e done\n")).toBe("ok \\u001b[31mred\\u0007 \\u202e done\\u000a");
    expect(sanitizeText("ops/\u{1f469}\u200d\u{1f4bb}")).toBe("ops/\\u{1f469}\\u200d\\u{1f4bb}");
    expect(sanitizeText("x".repeat(500), 10)).toBe(`${"x".repeat(10)}...`);
    expect(printableProblems(Array.from({ length: 12 }, (_, i) => `p${i}`))).toHaveLength(9);
    expect(printableProblems(Array.from({ length: 12 }, (_, i) => `p${i}`)).at(-1)).toBe("and 4 more");
  });
});

describe("sanitizeBlock and formatCatalog", () => {
  it("keeps line breaks, sanitises each line, and caps lines and their length", () => {
    expect(sanitizeBlock("a \u001b[31m b\nsecond\u0007")).toBe("a \\u001b[31m b\nsecond\\u0007");
    expect(sanitizeBlock(Array.from({ length: 50 }, (_, i) => `l${i}`).join("\n"), { maxLines: 3 })).toBe("l0\nl1\nl2\n(47 more lines not shown)");
    expect(sanitizeBlock("x".repeat(400), { maxLine: 5 })).toBe("xxxxx...");
  });

  it("prints one line per snapshot and says what was left out", () => {
    const rows = Array.from({ length: 205 }, (_, i) => ({ id: `nightly-2026-12-${String(i).padStart(2, "0")}`, time: null, resticId: "aaaaaaaa", host: null, resticSnapshot: hex("a") }));
    const text = formatCatalog("NAS", { snapshots: rows, skipped: 2 });
    expect(text.split("\n").filter((line) => line.startsWith("  nightly-"))).toHaveLength(200);
    expect(text).toContain("and 5 more not shown");
    expect(text).toContain("2 entries were skipped");
    expect(formatCatalog("NAS", { snapshots: [], skipped: 0 })).toBe("Destination NAS holds no Confab snapshots.\n");
  });
});

describe("idFromTags", () => {
  it("accepts exactly one well-formed nightly id tag", () => {
    expect(idFromTags(["confab", "confab-id:nightly-2026-12-13"])).toBe("nightly-2026-12-13");
    expect(idFromTags(["confab"])).toBeNull();
    expect(idFromTags(["confab-id:nightly-2026-12-13", "confab-id:nightly-2026-12-12"])).toBeNull();
    for (const bad of ["confab-id:weekly-2026-W50", "confab-id:nightly-2026-12-13/../x", "confab-id:", "confab-id:nightly-26-1-3"]) {
      expect(idFromTags([bad]), bad).toBeNull();
    }
  });
});

describe("describeCatalog", () => {
  it("lists the usable snapshots newest first, and counts, without showing, the rest", () => {
    const { snapshots, skipped } = describeCatalog([
      entry(hex("a"), "2026-12-12T08:00:00Z", ["confab", "confab-id:nightly-2026-12-12"]),
      entry(hex("b"), "2026-12-13T08:00:00Z", ["confab", "confab-id:nightly-2026-12-13"], "evil\u001b[2Jhost"),
      entry(null, "2026-12-14T08:00:00Z", ["confab", "confab-id:nightly-2026-12-14"]),
      entry(hex("c"), "2026-12-14T08:00:00Z", ["confab-id:nightly-2026-12-14"]),
      entry(hex("d"), "2026-12-14T08:00:00Z", ["confab", "confab-id:../../etc"]),
    ]);
    expect(snapshots.map((row) => row.id)).toEqual(["nightly-2026-12-13", "nightly-2026-12-12"]);
    expect(snapshots[0]!.host).toBe("evil\\u001b[2Jhost");
    expect(snapshots[0]!.resticId).toBe("bbbbbbbb");
    expect(skipped).toBe(3);
  });
});

describe("selectSnapshot", () => {
  const tagged = (id: string, time: string | null, restic: string) => entry(hex(restic), time, ["confab", `confab-id:${id}`]);

  it("picks the newest with the requested tag, ties by restic id, and names the others by short id", () => {
    const picked = selectSnapshot(
      [tagged("nightly-2026-12-13", "2026-12-13T07:00:00Z", "b"), tagged("nightly-2026-12-13", "2026-12-13T09:00:00Z", "c"), tagged("nightly-2026-12-13", null, "d"), tagged("nightly-2026-12-12", "2026-12-14T00:00:00Z", "e")],
      "nightly-2026-12-13",
    );
    expect(picked).toEqual({ ok: true, chosen: { resticSnapshot: hex("c"), time: "2026-12-13T09:00:00Z" }, others: ["bbbbbbbb", "dddddddd"] });
    const tie = selectSnapshot([tagged("nightly-2026-12-13", "2026-12-13T07:00:00Z", "f"), tagged("nightly-2026-12-13", "2026-12-13T07:00:00Z", "a")], "nightly-2026-12-13");
    expect(tie.ok && tie.chosen.resticSnapshot).toBe(hex("a"));
  });

  it("finds nothing for an id nobody tagged, for a snapshot without the confab tag, or without a usable restic id", () => {
    for (const entries of [[], [tagged("nightly-2026-12-12", "2026-12-12T00:00:00Z", "a")], [entry(hex("a"), null, ["confab-id:nightly-2026-12-13"])], [entry(null, null, ["confab", "confab-id:nightly-2026-12-13"])]]) {
      expect(selectSnapshot(entries, "nightly-2026-12-13")).toMatchObject({ ok: false, code: "snapshot_not_found" });
    }
  });

  it("refuses a weekly id with the way forward", () => {
    const refused = selectSnapshot([tagged("nightly-2026-12-13", null, "a")], "weekly-2026-W50");
    expect(refused).toMatchObject({ ok: false, code: "weekly_not_uploaded" });
    expect(!refused.ok && refused.message).toContain("--list");
  });

  it("picks the newest usable snapshot for the drill", () => {
    expect(newestSnapshot([tagged("nightly-2026-12-12", "2026-12-12T00:00:00Z", "a"), tagged("nightly-2026-12-13", "2026-12-13T00:00:00Z", "b")])?.id).toBe("nightly-2026-12-13");
    expect(newestSnapshot([])).toBeNull();
  });
});

describe("disk space", () => {
  it("needs the manifest's bytes plus 10 percent, and refuses a total that is not a usable number", () => {
    expect(requiredBytes([{ size: 1000 }, { size: 0 }, { size: 1000 }])).toBe(2200);
    expect(requiredBytes([{ size: Number.MAX_SAFE_INTEGER }, { size: Number.MAX_SAFE_INTEGER }])).toBeNull();
    expect(spaceVerdict({ needed: 2200, free: 2200 })).toEqual({ ok: true });
    expect(spaceVerdict({ needed: 2200, free: 2199 })).toEqual({ ok: false, needed: 2200, free: 2199 });
    expect(spaceVerdict({ needed: null, free: 10 ** 15 }).ok).toBe(false);
  });
});

describe("checkStagedLayout", () => {
  const good = { root: [{ name: "snapshot", type: "dir" as const }], snapshot: [{ name: "manifest.json", type: "file" as const }, { name: "data", type: "dir" as const }, { name: "config", type: "dir" as const }] };

  it("accepts exactly snapshot/ holding manifest.json, data/, and config/", () => {
    expect(checkStagedLayout(good)).toEqual({ ok: true, problems: [] });
  });

  it("reports a wrong download root alone, not as a missing snapshot as well", () => {
    expect(checkStagedLayout({ root: [{ name: "snapshot", type: "other" }], snapshot: [] }).problems).toEqual(["snapshot in the download root is not a directory"]);
  });

  it("refuses an extra, a missing, or a mistyped entry at either level, without naming it", () => {
    const cases = [
      { ...good, root: [...good.root, { name: "evil", type: "file" as const }] },
      { ...good, root: [{ name: "snapshot", type: "other" as const }] },
      { ...good, snapshot: [...good.snapshot, { name: "extra", type: "file" as const }] },
      { ...good, snapshot: good.snapshot.slice(1) },
      { ...good, snapshot: [{ name: "manifest.json", type: "other" as const }, ...good.snapshot.slice(1)] },
      { ...good, snapshot: [good.snapshot[0]!, { name: "data", type: "other" as const }, good.snapshot[2]!] },
      { root: [], snapshot: [] },
    ];
    for (const layout of cases) {
      const checked = checkStagedLayout(layout);
      expect(checked.ok, JSON.stringify(layout)).toBe(false);
      expect(checked.problems.join(" ")).not.toContain("evil");
    }
  });
});
