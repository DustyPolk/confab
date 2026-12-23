import { describe, expect, it } from "vitest";

import type { InlineNode } from "../../src/shared/markdown";
import { parseSearchQuery } from "../../src/shared/search";
import { buildSearchExcerpt } from "../../src/shared/search-excerpt";

const BUDGET = 240;

function termsOf(query: string) {
  const parsed = parseSearchQuery(query);
  if (!parsed.ok) {
    throw new Error("query must parse");
  }
  return parsed.value.terms;
}

function excerpt(body: string, query: string, maxLength = BUDGET): InlineNode[] {
  return buildSearchExcerpt(body, termsOf(query), maxLength);
}

function visible(nodes: readonly InlineNode[]): string {
  return nodes
    .map((node) =>
      node.type === "strong" || node.type === "em" || node.type === "strike" || node.type === "link"
        ? visible(node.children)
        : node.text,
    )
    .join("");
}

/** Wrapper and leaf type names in document order, e.g. ["strong", "text"]. */
function shape(nodes: readonly InlineNode[]): string[] {
  return nodes.flatMap((node) =>
    node.type === "strong" || node.type === "em" || node.type === "strike" || node.type === "link"
      ? [node.type, ...shape(node.children)]
      : [node.type],
  );
}

function expectClean(nodes: readonly InlineNode[], maxLength = BUDGET): void {
  const text = visible(nodes);
  expect(text).not.toContain("**");
  expect(text).not.toContain("`");
  expect(text).not.toContain("](");
  expect(text).not.toMatch(/\s{2}|\n/);
  const stripped = text.replace(/^…/, "").replace(/…$/, "");
  expect(stripped.length).toBeLessThanOrEqual(maxLength);
}

function assertNoEmptyWrappers(nodes: readonly InlineNode[]): void {
  for (const node of nodes) {
    if (node.type === "strong" || node.type === "em" || node.type === "strike" || node.type === "link") {
      expect(node.children.length).toBeGreaterThan(0);
      assertNoEmptyWrappers(node.children);
    }
  }
}

describe("buildSearchExcerpt", () => {
  it("keeps a short body whole as rendered inline nodes without ellipses", () => {
    const nodes = excerpt("Ship **the needle** soon", "needle");
    expect(visible(nodes)).toBe("Ship the needle soon");
    expect(shape(nodes)).toEqual(["text", "strong", "text", "text"]);
  });

  it("keeps bold balanced when the window starts inside it", () => {
    const body = `${"filler ".repeat(30)}**${"bold ".repeat(10)}tail** ${"after ".repeat(5)}needle ${"end ".repeat(60)}`;
    const nodes = excerpt(body, "needle");
    const text = visible(nodes);
    expect(text.startsWith("…")).toBe(true);
    expect(text).toContain("needle");
    expectClean(nodes);
    assertNoEmptyWrappers(nodes);

    const cutStart = excerpt(`**${"word ".repeat(60)}needle** trailing`, "needle");
    expect(shape(cutStart)).toEqual(expect.arrayContaining(["strong"]));
    expect(visible(cutStart).startsWith("…")).toBe(true);
    expect(cutStart[1]!.type).toBe("strong");
    expectClean(cutStart);
  });

  it("keeps bold balanced when the window ends inside it", () => {
    const nodes = excerpt(`needle then **${"bold ".repeat(100)}end** after`, "needle");
    const text = visible(nodes);
    expect(text.endsWith("…")).toBe(true);
    expect(text.startsWith("needle")).toBe(true);
    const wrapper = nodes.find((node) => node.type === "strong");
    expect(wrapper).toBeDefined();
    expect(nodes[nodes.length - 1]).toEqual({ type: "text", text: "…" });
    expectClean(nodes);
    assertNoEmptyWrappers(nodes);
  });

  it("keeps a partial inline code span instead of a stray backtick", () => {
    const nodes = excerpt(`needle \`${"code ".repeat(100)}\` after`, "needle");
    const code = nodes.find((node) => node.type === "code");
    expect(code).toBeDefined();
    expect(code!.type === "code" && code!.text.length > 0).toBe(true);
    expect(visible(nodes).endsWith("…")).toBe(true);
    expectClean(nodes);

    const startCut = excerpt(`\`${"code ".repeat(100)}needle\``, "needle");
    expect(startCut.some((node) => node.type === "code")).toBe(true);
    expectClean(startCut);
  });

  it("keeps a cut link balanced and still safe", () => {
    const nodes = excerpt(`[${"label ".repeat(80)}needle](https://example.com/path) tail`, "needle");
    const link = nodes.find((node) => node.type === "link");
    expect(link).toBeDefined();
    expect(link!.type === "link" && link!.url).toBe("https://example.com/path");
    expectClean(nodes);
    assertNoEmptyWrappers(nodes);

    const endCut = excerpt(`needle [${"label ".repeat(80)}](https://example.com) tail`, "needle");
    expect(endCut.some((node) => node.type === "link")).toBe(true);
    expect(visible(endCut).endsWith("…")).toBe(true);
    expectClean(endCut);
  });

  it("flattens code fences, blockquotes, and lists to one plain line", () => {
    const body = [
      "intro line",
      "",
      "```ts",
      "const a = 1;",
      "const needle = 2;",
      "```",
      "",
      "> quoted **text**",
      "> second quoted line",
      "",
      "- first item",
      "- second item",
      "1. numbered",
    ].join("\n");
    const nodes = excerpt(body, "needle");
    const text = visible(nodes);
    expect(text).toBe(
      "intro line const a = 1; const needle = 2; quoted text second quoted line • first item • second item 1. numbered",
    );
    expect(text).not.toContain(">");
    expect(text).not.toContain("```");
    const code = nodes.find((node) => node.type === "code");
    expect(code).toEqual({ type: "code", text: "const a = 1; const needle = 2;" });
    expect(shape(nodes)).toContain("strong");
  });

  it("centres a match near the end of a long body with an ellipsis at both ends", () => {
    const body = `${"alpha ".repeat(200)}needle ${"omega ".repeat(200)}`;
    const nodes = excerpt(body, "needle");
    const text = visible(nodes);
    expect(text.startsWith("…")).toBe(true);
    expect(text.endsWith("…")).toBe(true);
    const index = text.indexOf("needle");
    expect(index).toBeGreaterThan(40);
    expect(text.length - index).toBeGreaterThan(100);
    expectClean(nodes);
  });

  it("starts at the beginning when nothing matches and never exceeds the budget", () => {
    const body = `${"word ".repeat(400)}`;
    const nodes = excerpt(body, "absent");
    const text = visible(nodes);
    expect(text.startsWith("…")).toBe(false);
    expect(text.endsWith("…")).toBe(true);
    expectClean(nodes);

    for (const maxLength of [1, 5, 40, 240]) {
      const small = excerpt(`**${"bold ".repeat(100)}** \`${"c".repeat(300)}\` needle`, "needle", maxLength);
      expectClean(small, maxLength);
    }
  });

  it("finds the match in visible text, not in Markdown syntax", () => {
    const body = `${"x ".repeat(40)}[needle](https://example.com/needle-needle-needle) ${"y ".repeat(200)}`;
    const text = visible(excerpt(body, "needle"));
    expect(text).toContain("needle");
    expect(text).not.toContain("example.com");
  });

  it("returns nothing for an empty or whitespace-only body", () => {
    expect(excerpt("", "needle")).toEqual([]);
    expect(excerpt("  \n\n ", "needle")).toEqual([]);
  });

  it("shows the source text of a body whose Markdown renders nothing visible", () => {
    expect(excerpt("```", "needle")).toEqual([{ type: "text", text: "```" }]);
    expect(excerpt("~~~~", "needle")).toEqual([{ type: "text", text: "~~~~" }]);
    const backticks = excerpt("`".repeat(10_000), "needle");
    expect(visible(backticks)).toBe(`${"`".repeat(BUDGET)}…`);
  });

  it("shows a Custom emoji as its name, in one piece with the text around it", () => {
    expect(excerpt("so **much :party_parrot: fun**", "parrot")).toEqual([
      { type: "text", text: "so " },
      { type: "strong", children: [{ type: "text", text: "much :party_parrot: fun" }] },
    ]);
  });

  it("keeps mentions whole and never splits an emoji", () => {
    const nodes = excerpt(`${"😀".repeat(200)} @ada ${"😀".repeat(200)}`, "ada");
    const text = visible(nodes);
    expect(text).toContain("@ada");
    expect(text).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/);
  });
});
