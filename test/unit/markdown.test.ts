import { describe, expect, it } from "vitest";

import {
  parseMarkdown,
  sanitizeLinkUrl,
  type BlockNode,
  type InlineNode,
} from "../../src/shared/markdown";

function paragraphNodes(source: string): InlineNode[] {
  const blocks = parseMarkdown(source);
  expect(blocks, JSON.stringify(source)).toHaveLength(1);
  const block = blocks[0];
  expect(block?.type, JSON.stringify(source)).toBe("paragraph");
  return block?.type === "paragraph" ? block.children : [];
}

/** Flattens the visible text of inline nodes; code blocks and blocks are handled by callers. */
function inlineText(nodes: readonly InlineNode[]): string {
  return nodes
    .map((node) => {
      switch (node.type) {
        case "text":
        case "html":
        case "code":
          return node.text;
        case "mention":
        case "emoji":
          return node.text;
        case "strong":
        case "em":
        case "strike":
        case "link":
          return inlineText(node.children);
      }
    })
    .join("");
}

function blockText(blocks: readonly BlockNode[]): string {
  return blocks
    .map((block) => {
      switch (block.type) {
        case "paragraph":
          return inlineText(block.children);
        case "code-block":
          return block.code;
        case "blockquote":
          return blockText(block.children);
      }
    })
    .join("\n");
}

function collectLinks(
  nodes: readonly InlineNode[],
): Array<{ url: string; text: string }> {
  const links: Array<{ url: string; text: string }> = [];
  for (const node of nodes) {
    if (node.type === "link") {
      links.push({ url: node.url, text: inlineText(node.children) });
      links.push(...collectLinks(node.children));
    } else if (
      node.type === "strong" ||
      node.type === "em" ||
      node.type === "strike"
    ) {
      links.push(...collectLinks(node.children));
    }
  }
  return links;
}

describe("safe Markdown block parsing", () => {
  it("keeps plain text readable, preserves line breaks, and ignores surrounding blank lines", () => {
    expect(parseMarkdown("")).toEqual([]);
    expect(parseMarkdown("\n\n")).toEqual([]);
    expect(parseMarkdown("Hello world")).toEqual([
      { type: "paragraph", children: [{ type: "text", text: "Hello world" }] },
    ]);
    expect(parseMarkdown("Line one\nLine two")).toEqual([
      { type: "paragraph", children: [{ type: "text", text: "Line one\nLine two" }] },
    ]);
    expect(parseMarkdown("\n\nFirst paragraph\n\nSecond paragraph\n\n")).toEqual([
      { type: "paragraph", children: [{ type: "text", text: "First paragraph" }] },
      { type: "paragraph", children: [{ type: "text", text: "Second paragraph" }] },
    ]);
  });

  it("parses fenced code blocks verbatim with a safe optional language label", () => {
    expect(parseMarkdown("```\nconst a = 1;\n```")).toEqual([
      { type: "code-block", language: null, code: "const a = 1;" },
    ]);
    expect(parseMarkdown("```ts\nconst html = '<b>**not**</b>';\n```")).toEqual([
      { type: "code-block", language: "ts", code: "const html = '<b>**not**</b>';" },
    ]);
    expect(parseMarkdown("```ts title=\"demo\"\ncode\n```")).toEqual([
      { type: "code-block", language: "ts", code: "code" },
    ]);
    // Malformed info strings never become markup or a language label.
    expect(parseMarkdown("```\"><script>alert(1)</script>\ncode\n```")).toEqual([
      { type: "code-block", language: null, code: "code" },
    ]);
    // Tilde fences are supported and may contain backticks.
    expect(parseMarkdown("~~~\n```js\n```\n~~~")).toEqual([
      { type: "code-block", language: null, code: "```js\n```" },
    ]);
    // An unclosed fence treats the remainder as code instead of executing it.
    expect(parseMarkdown("```js\nconst x = 1;\nstill code")).toEqual([
      { type: "code-block", language: "js", code: "const x = 1;\nstill code" },
    ]);
  });

  it("parses fenced code blocks, paragraphs, and quotes together", () => {
    const source = "Intro\n```\n**raw**\n```\nOutro";
    expect(parseMarkdown(source)).toEqual([
      { type: "paragraph", children: [{ type: "text", text: "Intro" }] },
      { type: "code-block", language: null, code: "**raw**" },
      { type: "paragraph", children: [{ type: "text", text: "Outro" }] },
    ]);
  });

  it("parses blockquotes, including multi-line and nested quotes", () => {
    expect(parseMarkdown("> hello\n> world")).toEqual([
      {
        type: "blockquote",
        children: [
          { type: "paragraph", children: [{ type: "text", text: "hello\nworld" }] },
        ],
      },
    ]);
    expect(parseMarkdown("> outer\n>> inner")).toEqual([
      {
        type: "blockquote",
        children: [
          { type: "paragraph", children: [{ type: "text", text: "outer" }] },
          {
            type: "blockquote",
            children: [
              { type: "paragraph", children: [{ type: "text", text: "inner" }] },
            ],
          },
        ],
      },
    ]);
    expect(parseMarkdown("> quoted\n\nplain")).toEqual([
      {
        type: "blockquote",
        children: [{ type: "paragraph", children: [{ type: "text", text: "quoted" }] }],
      },
      { type: "paragraph", children: [{ type: "text", text: "plain" }] },
    ]);
    expect(parseMarkdown("> **bold** quote")).toEqual([
      {
        type: "blockquote",
        children: [
          {
            type: "paragraph",
            children: [
              {
                type: "strong",
                children: [{ type: "text", text: "bold" }],
              },
              { type: "text", text: " quote" },
            ],
          },
        ],
      },
    ]);
    expect(parseMarkdown("> ```\n> code\n> ```")).toEqual([
      {
        type: "blockquote",
        children: [{ type: "code-block", language: null, code: "code" }],
      },
    ]);
  });

  it("does not treat headings or tables as block markup", () => {
    expect(parseMarkdown("# heading\n| a | b |")).toEqual([
      {
        type: "paragraph",
        children: [{ type: "text", text: "# heading\n| a | b |" }],
      },
    ]);
  });
});

/** Blocks as an outline: each list as its first number (or "-") and its items. */
function outline(blocks: readonly BlockNode[]): unknown[] {
  const text = (nodes: readonly InlineNode[]): string =>
    nodes.map((node) => ("text" in node ? node.text : text(node.children))).join("");
  return blocks.map((block) => {
    switch (block.type) {
      case "paragraph":
        return text(block.children);
      case "list":
        return [
          block.ordered ? block.start : "-",
          ...block.items.map(({ children, lists }) =>
            lists.length === 0 ? text(children) : [text(children), ...outline(lists)],
          ),
        ];
      default:
        return block.type;
    }
  });
}

describe("Markdown lists", () => {
  it.each<[string, string, unknown[]]>([
    ["bullets", "- a\n* b", [["-", "a", "b"]]],
    ["numbers", "1. a\n2. b\n3. c", [[1, "a", "b", "c"]]],
    ["a list right below text, and text right below a list", "buy:\n- milk\nthanks", ["buy:", ["-", "milk"], "thanks"]],
    ["bullets inside numbers", "1. a\n  - b\n  - c\n2. d", [[1, ["a", ["-", "b", "c"]], "d"]]],
    ["tabs", "- a\n\t- b\n\t\t- c\n- d", [["-", ["a", ["-", ["b", ["-", "c"]]]], "d"]]],
    ["both kinds inside one item", "- a\n  - b\n  1. c", [["-", ["a", ["-", "b"], [1, "c"]]]]],
    ["more text in an item", "- a\n  more\n- b", [["-", "a\nmore", "b"]]],
    ["an empty item between others", "- a\n-\n- b", [["-", "a", "", "b"]]],
    ["numbers that only repeat 1", "1. a\n1. b\n1. c", [[1, "a", "b", "c"]]],
    ["the number that was typed", "10. December\n24. December", [[10, "December"], [24, "December"]]],
    ["a list that goes on after code", "1. a\n```\nx\n```\n2. b", [[1, "a"], "code-block", [2, "b"]]],
    ["more than 99 items", "99. a\n100. b", [[99, "a", "b"]]],
    ["a year that starts a sentence", "2026. What a year", ["2026. What a year"]],
    ["a year below a list", "1. a\n2026. What a year", [[1, "a"], "2026. What a year"]],
    ["a number that ends a sentence", "It was day\n24. Then", ["It was day\n24. Then"]],
    ["markers without a space or text", "-5 degrees\n1.5 hours\n**bold**\n-\n---", ["-5 degrees\n1.5 hours\nbold\n-\n---"]],
    ["a quoted list", "> - a", ["blockquote"]],
  ])("parses %s", (_name, source, expected) => {
    expect(outline(parseMarkdown(source))).toEqual(expected);
  });

  it("parses formatting, links, and Mentions inside an item", () => {
    const [list] = parseMarkdown("- **a** [b](https://example.test) @ada");
    expect(list?.type === "list" && list.items[0]?.children.map(({ type }) => type)).toEqual([
      "strong",
      "text",
      "link",
      "text",
      "mention",
    ]);
  });

  it("stops nesting at eight levels without losing an item", () => {
    const source = Array.from({ length: 20 }, (_, depth) => `${"  ".repeat(depth)}- ${depth}`).join("\n");
    const flat = JSON.stringify(outline(parseMarkdown(source)));
    for (let depth = 0; depth < 20; depth += 1) {
      expect(flat).toContain(`"${depth}"`);
    }
  });
});

describe("safe Markdown inline parsing", () => {
  it("parses bold, italic, strikethrough, and inline code", () => {
    expect(paragraphNodes("**bold**")).toEqual([
      { type: "strong", children: [{ type: "text", text: "bold" }] },
    ]);
    expect(paragraphNodes("__bold__")).toEqual([
      { type: "strong", children: [{ type: "text", text: "bold" }] },
    ]);
    expect(paragraphNodes("*italic*")).toEqual([
      { type: "em", children: [{ type: "text", text: "italic" }] },
    ]);
    expect(paragraphNodes("_italic_")).toEqual([
      { type: "em", children: [{ type: "text", text: "italic" }] },
    ]);
    expect(paragraphNodes("~~strike~~")).toEqual([
      { type: "strike", children: [{ type: "text", text: "strike" }] },
    ]);
    expect(paragraphNodes("`inline code`")).toEqual([
      { type: "code", text: "inline code" },
    ]);
    expect(paragraphNodes("Hello **bold** and *italic* and `code`")).toEqual([
      { type: "text", text: "Hello " },
      { type: "strong", children: [{ type: "text", text: "bold" }] },
      { type: "text", text: " and " },
      { type: "em", children: [{ type: "text", text: "italic" }] },
      { type: "text", text: " and " },
      { type: "code", text: "code" },
    ]);
  });

  it("supports nested emphasis and code spans that ignore inner markup", () => {
    expect(paragraphNodes("**bold with *italic* inside**")).toEqual([
      {
        type: "strong",
        children: [
          { type: "text", text: "bold with " },
          { type: "em", children: [{ type: "text", text: "italic" }] },
          { type: "text", text: " inside" },
        ],
      },
    ]);
    expect(paragraphNodes("***both***")).toEqual([
      {
        type: "strong",
        children: [{ type: "em", children: [{ type: "text", text: "both" }] }],
      },
    ]);
    expect(paragraphNodes("`**not bold** [x](https://example.com)`")).toEqual([
      { type: "code", text: "**not bold** [x](https://example.com)" },
    ]);
    expect(paragraphNodes("``code with ` tick``")).toEqual([
      { type: "code", text: "code with ` tick" },
    ]);
    expect(paragraphNodes("~~strike **bold**~~")).toEqual([
      {
        type: "strike",
        children: [
          { type: "text", text: "strike " },
          { type: "strong", children: [{ type: "text", text: "bold" }] },
        ],
      },
    ]);
  });

  it("treats intraword underscores and snake_case as plain text", () => {
    expect(paragraphNodes("snake_case_name")).toEqual([
      { type: "text", text: "snake_case_name" },
    ]);
    expect(paragraphNodes("a_b_c")).toEqual([{ type: "text", text: "a_b_c" }]);
    expect(paragraphNodes("foo*bar*baz")).toEqual([
      { type: "text", text: "foo" },
      { type: "em", children: [{ type: "text", text: "bar" }] },
      { type: "text", text: "baz" },
    ]);
  });

  it("handles backslash escapes and malformed markup without throwing", () => {
    expect(paragraphNodes("\\*not italic\\*")).toEqual([
      { type: "text", text: "*not italic*" },
    ]);
    expect(paragraphNodes("\\**not bold**")).toEqual([
      { type: "text", text: "**not bold**" },
    ]);
    expect(paragraphNodes("**unclosed bold")).toEqual([
      { type: "text", text: "**unclosed bold" },
    ]);
    expect(paragraphNodes("*unclosed italic")).toEqual([
      { type: "text", text: "*unclosed italic" },
    ]);
    expect(paragraphNodes("`unclosed code")).toEqual([
      { type: "text", text: "`unclosed code" },
    ]);
    expect(paragraphNodes("~~unclosed strike")).toEqual([
      { type: "text", text: "~~unclosed strike" },
    ]);
    expect(paragraphNodes("** spaced **")).toEqual([
      { type: "text", text: "** spaced **" },
    ]);
    expect(paragraphNodes("[unclosed label](https://example.com")).toEqual([
      { type: "text", text: "[unclosed label](https://example.com" },
    ]);
    expect(paragraphNodes("[](https://example.com)")).toEqual([
      { type: "text", text: "[](https://example.com)" },
    ]);
    expect(paragraphNodes("a < b and c > d")).toEqual([
      { type: "text", text: "a < b and c > d" },
    ]);
  });
});

describe("safe links", () => {
  it("accepts only http, https, and mailto links", () => {
    expect(sanitizeLinkUrl("https://example.com/docs")).toBe("https://example.com/docs");
    expect(sanitizeLinkUrl("http://example.com/docs?q=1#top")).toBe(
      "http://example.com/docs?q=1#top",
    );
    expect(sanitizeLinkUrl("  https://Example.COM/docs  ")).toBe(
      "https://example.com/docs",
    );
    expect(sanitizeLinkUrl("https://example.com")).toBe("https://example.com/");
    expect(sanitizeLinkUrl("mailto:ada@example.test")).toBe("mailto:ada@example.test");
    expect(sanitizeLinkUrl("MAILTO:ada@example.test")).toBe("mailto:ada@example.test");
  });

  it("rejects unsafe, scheme-less, relative, and deceptive URLs", () => {
    const rejected = [
      "javascript:alert(1)",
      "JaVaScRiPt:alert(1)",
      "  javascript:alert(1)  ",
      "java\tscript:alert(1)",
      "java\nscript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "file:///etc/passwd",
      "blob:https://example.com/id",
      "about:blank",
      "//evil.example/path",
      "/relative/path",
      "relative/path",
      "example.com",
      "https://example.com/a b",
      "https://example.com/\u0000",
      "mailto:",
      "mailto:ada@example.test extra",
      "http://",
      "",
      "   ",
      "javascript&#58;alert(1)",
    ];
    for (const raw of rejected) {
      expect(sanitizeLinkUrl(raw), JSON.stringify(raw)).toBeNull();
    }
  });

  it("parses safe links with inline formatting and never emits unsafe link nodes", () => {
    expect(paragraphNodes("[docs](https://example.com/docs)")).toEqual([
      {
        type: "link",
        url: "https://example.com/docs",
        children: [{ type: "text", text: "docs" }],
      },
    ]);
    expect(paragraphNodes("[**bold** label](https://example.com/docs)")).toEqual([
      {
        type: "link",
        url: "https://example.com/docs",
        children: [
          { type: "strong", children: [{ type: "text", text: "bold" }] },
          { type: "text", text: " label" },
        ],
      },
    ]);
    expect(paragraphNodes("see [help](mailto:help@example.test)!")).toEqual([
      { type: "text", text: "see " },
      {
        type: "link",
        url: "mailto:help@example.test",
        children: [{ type: "text", text: "help" }],
      },
      { type: "text", text: "!" },
    ]);

    for (const source of [
      "[click](javascript:alert(1))",
      "[click](data:text/html,<script>alert(1)</script>)",
      "[click](vbscript:msgbox(1))",
      "[click](//evil.example)",
      "[click](relative/path)",
      "[click](https://example.com/a b)",
    ]) {
      const blocks = parseMarkdown(source);
      const nodes = blocks[0]?.type === "paragraph" ? blocks[0].children : [];
      expect(collectLinks(nodes), source).toEqual([]);
      expect(blockText(blocks), source).not.toMatch(/href|javascript:alert/i);
    }
    // An unsafe destination falls back to the readable label only.
    expect(paragraphNodes("[click](javascript:alert(1))")).toEqual([
      { type: "text", text: "click" },
    ]);
    // Malformed destinations stay literal text.
    expect(paragraphNodes("[click](not a url)")).toEqual([
      { type: "text", text: "[click](not a url)" },
    ]);
    // Balanced parentheses in a safe URL are preserved.
    expect(paragraphNodes("[docs](https://example.com/a_(b))")).toEqual([
      {
        type: "link",
        url: "https://example.com/a_(b)",
        children: [{ type: "text", text: "docs" }],
      },
    ]);
  });
});

describe("raw HTML and embeds are never interpreted", () => {
  it("emits raw HTML as inert literal text tokens", () => {
    const blocks = parseMarkdown("<b>bold</b>");
    expect(blocks).toEqual([
      {
        type: "paragraph",
        children: [
          { type: "html", text: "<b>" },
          { type: "text", text: "bold" },
          { type: "html", text: "</b>" },
        ],
      },
    ]);
    expect(blockText(blocks)).toBe("<b>bold</b>");
    expect(collectLinks(blocks[0]?.type === "paragraph" ? blocks[0].children : [])).toEqual([]);
  });

  it("keeps scripts, iframes, and event handlers inert and never parses markup inside tags", () => {
    const script = parseMarkdown('<script>alert("x")</script>');
    expect(script).toEqual([
      {
        type: "paragraph",
        children: [
          { type: "html", text: "<script>" },
          { type: "text", text: 'alert("x")' },
          { type: "html", text: "</script>" },
        ],
      },
    ]);
    const iframe = parseMarkdown('<iframe src="https://evil.example"></iframe>');
    expect(iframe[0]?.type).toBe("paragraph");
    const iframeNodes = iframe[0]?.type === "paragraph" ? iframe[0].children : [];
    expect(iframeNodes.every((node) => node.type === "html" || node.type === "text")).toBe(true);
    expect(inlineText(iframeNodes)).toBe('<iframe src="https://evil.example"></iframe>');

    const img = parseMarkdown('<img src=x onerror="alert(1)">');
    expect(img).toEqual([
      {
        type: "paragraph",
        children: [{ type: "html", text: '<img src=x onerror="alert(1)">' }],
      },
    ]);
    // A mention-like token inside an HTML tag attribute is not a mention candidate.
    const tag = parseMarkdown('<a href="@ada">link</a>');
    expect(tag[0]?.type).toBe("paragraph");
    const tagNodes = tag[0]?.type === "paragraph" ? tag[0].children : [];
    expect(tagNodes.some((node) => node.type === "mention")).toBe(false);
  });

  it("never renders Markdown image syntax as an image or link", () => {
    const source = "look ![alt text](https://evil.example/pixel.png) here";
    const blocks = parseMarkdown(source);
    expect(blocks).toEqual([
      {
        type: "paragraph",
        children: [
          { type: "text", text: "look ![alt text](https://evil.example/pixel.png) here" },
        ],
      },
    ]);
    expect(blockText(blocks)).toBe(source);
    const nodes = blocks[0]?.type === "paragraph" ? blocks[0].children : [];
    expect(collectLinks(nodes)).toEqual([]);
  });

  it("flattens visible text for complex mixed content", () => {
    const source = "**Bold** `<code>` [link](https://example.com/x)\n> quote";
    const blocks = parseMarkdown(source);
    expect(blockText(blocks)).toContain("Bold");
    expect(blockText(blocks)).toContain("<code>");
    expect(blockText(blocks)).toContain("link");
    expect(blockText(blocks)).toContain("quote");
  });
});

describe("linear-time worst-case inline parsing on 10,000-code-point adversarial inputs", () => {
  it("parses repeated unclosed delimiters in linear time without losing literal text", () => {
    const cases: Array<{ name: string; input: string }> = [
      { name: "unclosed HTML comments", input: "<!--".repeat(2_500) },
      { name: "unclosed HTML tags", input: "<a ".repeat(3_333) },
      { name: "unclosed angle brackets with trailing gt", input: "<".repeat(9_999) + ">" },
      { name: "unclosed open brackets", input: "[".repeat(10_000) },
      { name: "nested brackets without destination", input: "[".repeat(5_000) + "]".repeat(5_000) },
      { name: "unclosed link destinations", input: "[a](".repeat(2_500) },
      {
        name: "nested link destinations with whitespace",
        input: "[a](".repeat(2_000) + " " + ")".repeat(2_000),
      },
      { name: "unclosed single asterisks", input: "*a ".repeat(3_333) },
      { name: "unclosed double asterisks", input: "**a ".repeat(2_500) },
      { name: "unclosed triple asterisks", input: "***a ".repeat(2_000) },
      { name: "unclosed single underscores", input: "_a ".repeat(3_333) },
      { name: "unclosed double underscores", input: "__a ".repeat(2_500) },
      { name: "unclosed strikethrough", input: "~~a ".repeat(2_500) },
      {
        name: "unclosed varying backtick runs",
        input: Array.from({ length: 130 }, (_, index) => "`".repeat(index + 1) + " ").join(""),
      },
      { name: "unclosed single backtick before doubles", input: "` " + "``".repeat(4_999) },
      { name: "broken addresses in each other", input: "-http://[".repeat(1_111) },
      { name: "broken addresses in each other, then brackets", input: "-http://[".repeat(555) + ")".repeat(5_000) },
      { name: "broken addresses with spaces", input: "http://[)))) ".repeat(769) },
      { name: "an address, then brackets", input: `https://x.test/${")".repeat(9_900)}` },
    ];

    for (const { name, input } of cases) {
      const start = performance.now();
      const blocks = parseMarkdown(input);
      const elapsedMs = performance.now() - start;

      expect(elapsedMs, `${name} took ${elapsedMs.toFixed(1)}ms`).toBeLessThan(100);
      expect(blocks, name).toHaveLength(1);
      expect(blocks[0]?.type, name).toBe("paragraph");
      expect(blockText(blocks), name).toBe(input);
    }
  });

  it("parses lists in linear time without losing an item", () => {
    const cases: [string, string, number][] = [
      ["one item a line", "- a\n".repeat(2_500), 2_500],
      ["ever deeper items", Array.from({ length: 130 }, (_, depth) => `${" ".repeat(depth)}- a\n`).join(""), 130],
      ["markers in a line", `- ${"- ".repeat(4_999)}a`, 1],
      ["blanks before no item", `- a\n${" ".repeat(9_000)}`, 1],
      ["lists of two kinds in turn", "- a\n1. a\n".repeat(1_100), 2_200],
    ];
    for (const [name, input, items] of cases) {
      const start = performance.now();
      const blocks = parseMarkdown(input);
      expect(performance.now() - start, name).toBeLessThan(100);
      const count = (lists: readonly BlockNode[]): number =>
        lists.reduce(
          (sum, block) =>
            block.type === "list"
              ? sum + block.items.reduce((inner, item) => inner + 1 + count(item.lists), 0)
              : sum,
          0,
        );
      expect(count(blocks), name).toBe(items);
    }
  });

  it("preserves exact link and emphasis semantics alongside unclosed prefixes", () => {
    expect(paragraphNodes("[[a](https://example.com)")).toEqual([
      { type: "text", text: "[" },
      {
        type: "link",
        url: "https://example.com/",
        children: [{ type: "text", text: "a" }],
      },
    ]);
    expect(paragraphNodes("*a *b*")).toEqual([
      { type: "em", children: [{ type: "text", text: "a *b" }] },
    ]);
    expect(paragraphNodes("<!-- unclosed <!--closed-->")).toEqual([
      { type: "html", text: "<!-- unclosed <!--closed-->" },
    ]);
    expect(paragraphNodes("<!-- still unclosed <script>x</script>")).toEqual([
      { type: "text", text: "<!-- still unclosed " },
      { type: "html", text: "<script>" },
      { type: "text", text: "x" },
      { type: "html", text: "</script>" },
    ]);
  });
});

describe("Custom emoji", () => {
  /** The names marked anywhere in the text, in order. */
  const names = (source: string): string[] => {
    const inline = (nodes: readonly InlineNode[]): string[] =>
      nodes.flatMap((node) =>
        node.type === "emoji" ? [node.name] : "children" in node ? inline(node.children) : [],
      );
    return parseMarkdown(source).flatMap((block) => (block.type === "paragraph" ? inline(block.children) : []));
  };

  it.each<[string, string[]]>([
    [":party_parrot:", ["party_parrot"]],
    ["Done :ship-it:, thanks (:a1:)!", ["ship-it", "a1"]],
    [":one::two: :three:", ["one", "two", "three"]],
    ["**bold :one:** _it :two_x:_ ~~:three:~~", ["one", "two_x", "three"]],
    ["[docs :book:](https://example.test/:nope:/)", ["book"]],
    ["see https://example.test/a?b=:nope: then :yes:", ["yes"]],
  ])("are marked in %s", (source, expected) => {
    expect(names(source)).toEqual(expected);
  });

  it.each([
    "10:30:45",
    "at 10:ab:45",
    "16:9:4",
    ":123:",
    "std::ab::cd",
    "a:bc:d",
    ":Party:",
    ":a:",
    `:${"a".repeat(31)}:`,
    ":not closed",
    ": spaced :",
    "\\:escaped:",
    "`:code:`",
    "https://example.test/:path:/x",
    "<b title=\":html:\">",
  ])("are not marked in %s", (source) => {
    expect(names(source)).toEqual([]);
  });

  it("are not marked in a code block, and keep every character of the text", () => {
    expect(parseMarkdown("```\n:code:\n```")).toEqual([{ type: "code-block", language: null, code: ":code:" }]);
    for (const source of [":one::two: x :no", "a :b_c: d:e:f", "::ab::"]) {
      expect(inlineText(paragraphNodes(source))).toBe(source);
    }
  });

  it("stay quick to find in a long Message", () => {
    const started = performance.now();
    parseMarkdown(":ab".repeat(4_000));
    parseMarkdown(":ab:".repeat(3_000));
    parseMarkdown(`https://x.test/${":ab:".repeat(3_000)}`);
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe("a web address typed as it is", () => {
  const links = (source: string): Array<[string, string]> =>
    paragraphNodes(source).flatMap((node) =>
      node.type === "link" ? [[inlineText(node.children), node.url]] : [],
    );

  it.each([
    ["See https://example.com/a_b_c?q=*x*#top, ok", "https://example.com/a_b_c?q=*x*#top"],
    ["(https://example.com/a_(b))", "https://example.com/a_(b)"],
    ["HTTP://example.com/@ada!", "HTTP://example.com/@ada"],
    ['"https://example.com/"', "https://example.com/"],
    ["https://example.com/<b>", "https://example.com/"],
    ["https://example.com/a。次", "https://example.com/a"],
  ])("becomes a link in %s", (source, text) => {
    expect(links(source)).toEqual([[text, new URL(text).href]]);
    expect(inlineText(paragraphNodes(source))).toBe(source);
  });

  it.each(["xhttps://example.com", "https://", "http://[", "ftp://example.com/", "`https://example.com/`", "example.com"])(
    "stays text in %s",
    (source) => {
      expect(links(source)).toEqual([]);
    },
  );

  it("takes what a webhook escaped as part of it", () => {
    expect(links("Log: https://example.com/my\\_build/\\*.")).toEqual([
      ["https://example.com/my_build/", "https://example.com/my_build/"],
    ]);
  });

  it("works inside emphasis, and leaves a link's own label alone", () => {
    expect(paragraphNodes("**https://example.com/**")).toEqual([
      { type: "strong", children: [{ type: "link", url: "https://example.com/", children: [{ type: "text", text: "https://example.com/" }] }] },
    ]);
    expect(links("[https://example.com/](https://evil.example/)")).toEqual([["https://example.com/", "https://evil.example/"]]);
  });

  it("is found after one that isn't valid, but not inside it", () => {
    expect(links("http://[ https://example.com/")).toEqual([["https://example.com/", "https://example.com/"]]);
    expect(links("http://[。https://example.com/")).toEqual([["https://example.com/", "https://example.com/"]]);
    expect(links("http://[https://example.com/")).toEqual([]);
  });
});
