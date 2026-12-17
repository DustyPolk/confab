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

  it("does not treat headings, lists, or tables as block markup", () => {
    expect(parseMarkdown("# heading\n- item\n| a | b |")).toEqual([
      {
        type: "paragraph",
        children: [{ type: "text", text: "# heading\n- item\n| a | b |" }],
      },
    ]);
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
