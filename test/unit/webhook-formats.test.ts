import { describe, expect, it } from "vitest";

import type { Message } from "../../src/shared/api";
import { markdownToText, parseMarkdown } from "../../src/shared/markdown";
import { formatMessageAlert } from "../../src/shared/message-alert";
import { readWebhookMessage } from "../../src/worker/webhook-formats";
import { readGitHubEvent } from "../../src/worker/webhook-formats/github";
import { readSlackPayload } from "../../src/worker/webhook-formats/slack";

const slack = (text: string): string | null => readSlackPayload({ channel: "#ops", text });

describe("plain text from a script", () => {
  it("stays Markdown, with Slack's links rewritten", () => {
    const text = "**Done** in *5* min &amp; `<https://a.example|x>`";
    expect(readSlackPayload({ text })).toBe(text);
    expect(readSlackPayload({ text: "See <https://a.example/x|the log>", source: "cron" })).toBe(
      "See [the log](https://a.example/x)",
    );
    expect(readSlackPayload({ text: "a < b, <b>c</b> > d" })).toBe("a < b, <b>c</b> > d");
  });

  it("needs something to show", () => {
    for (const payload of [{}, { text: " " }, { text: 5 }, { attachments: [] }, { blocks: "x" }]) {
      expect(readSlackPayload(payload), JSON.stringify(payload)).toBeNull();
    }
  });
});

describe("Slack's text", () => {
  it("is read in linear time, whatever fills it", () => {
    const text = (filler: string) => `a${filler.repeat(9_900)}b`;
    const element = (value: string) => ({ type: "text", text: value, style: { bold: true } });
    const richText = (type: string, value: string) => ({
      blocks: [{ type: "rich_text", elements: Array(90).fill({ type, elements: [element(value)] }) }],
    });
    const cases: Record<string, unknown>[] = [
      richText("rich_text_section", text(" ")),
      richText("rich_text_preformatted", text("\n")),
      { attachments: Array(90).fill({ text: `https://${text(".")}` }) },
      { attachments: Array(90).fill({ text: `\`\`\`${text("\n")}\`\`\`` }) },
    ];
    for (const [index, payload] of cases.entries()) {
      const start = performance.now();
      expect(readSlackPayload(payload)).not.toBeNull();
      expect(performance.now() - start, `case ${String(index)}`).toBeLessThan(500);
    }
  });

  it("keeps the spaces around emphasis and the line breaks inside code", () => {
    const elements = [
      { type: "text", text: "  so \n", style: { bold: true } },
      { type: "text", text: "   ", style: { bold: true } },
      { type: "text", text: "end" },
    ];
    const read = (type: string, inside: unknown[]) =>
      readSlackPayload({ blocks: [{ type: "rich_text", elements: [{ type, elements: inside }] }] });
    expect(read("rich_text_section", [{ type: "text", text: "x" }, ...elements])).toBe("x  **so** \n   end");
    expect(read("rich_text_preformatted", [{ type: "text", text: "\n\n a\n\nb \n\n" }])).toBe(
      "```\n a\n\nb \n```",
    );
    expect(slack("see https://a.example/x?).")).toBe("see [https://a.example/x](https://a.example/x)?).");
  });

  it.each([
    ["*bold* _it_ ~gone~", "**bold** _it_ ~~gone~~"],
    ["2*3*4 and * a * and **Firing**", "2*3*4 and * a * and **Firing**"],
    ["a &lt;b&gt; &amp;amp; c", "a <b> &amp; c"],
    ["`*a* &lt;` ```*x*\n<y>```", "`*a* <` \n```\n*x*\n<y>\n```"],
    ["*<https://a.example/?x=1&amp;y=(2)|Log [1]>*", "**[Log \\[1\\]](https://a.example/?x=1&y=%282%29)**"],
    ["at https://a.example/~me/~x, ok", "at [https://a.example/\\~me/\\~x](https://a.example/~me/~x), ok"],
    ["<!channel> <@U1|dana> <#C1|ops> <!date^1^{date}|today>", "@channel \\@dana #ops today"],
    ["<javascript:alert(1)|x>", "<javascript:alert(1)|x>"],
  ])("%s", (source, expected) => {
    expect(slack(source)).toBe(expected);
  });

  it("is cut to what a Message can hold", () => {
    expect(Array.from(slack("é".repeat(20_000))!)).toHaveLength(10_000);
    const attachments = Array.from({ length: 5_000 }, () => ({ text: "x".repeat(100) }));
    expect(Array.from(readSlackPayload({ attachments })!)).toHaveLength(10_000);
  });
});

describe("tools that post to Slack", () => {
  it("shows Alertmanager's attachment", () => {
    expect(
      readSlackPayload({
        channel: "#ops",
        username: "Alertmanager",
        attachments: [
          {
            title: "[FIRING:1] DiskFull (db1)",
            title_link: "https://alerts.example/#/alerts?receiver=ops",
            text: "",
            fallback: "[FIRING:1] DiskFull | https://alerts.example",
            color: "danger",
            fields: [
              { title: "Severity", value: "critical", short: true },
              { title: "Log", value: "one\ntwo" },
            ],
            actions: [{ type: "button", text: "Runbook", url: "https://a.example" }],
          },
        ],
      }),
    ).toBe(
      "**[\\[FIRING:1\\] DiskFull (db1)](https://alerts.example/#/alerts?receiver=ops)**\n" +
        "**Severity:** critical\n**Log:**\none\ntwo",
    );
  });

  it("shows Grafana's default text", () => {
    expect(
      readSlackPayload({
        username: "Grafana",
        attachments: [
          {
            title: "[RESOLVED] CPU",
            title_link: "https://grafana.example/alerting/list",
            text: "**Resolved**\n\nValue: A=1\nLabels:\n - alertname = CPU\nSource: https://grafana.example/a?b=1\n",
            fallback: "[RESOLVED] CPU",
            footer: "Grafana v12",
            image_url: "https://grafana.example/x.png",
          },
        ],
      }),
    ).toBe(
      "**[\\[RESOLVED\\] CPU](https://grafana.example/alerting/list)**\n**Resolved**\n\nValue: A=1\nLabels:\n" +
        " - alertname = CPU\nSource: [https://grafana.example/a?b=1](https://grafana.example/a?b=1)",
    );
  });

  it("shows Uptime Kuma's blocks once, without repeating its text", () => {
    const msg = "[Site] [Down] timeout";
    expect(
      readSlackPayload({
        text: msg,
        username: "Kuma",
        attachments: [
          {
            color: "#e01e5a",
            blocks: [
              { type: "header", text: { type: "plain_text", text: "Site" } },
              { type: "context", elements: [{ type: "mrkdwn", text: "_Production_" }] },
              {
                type: "section",
                fields: [
                  { type: "mrkdwn", text: `*Message*\n${msg}` },
                  { type: "mrkdwn", text: "*Time (UTC)*\n12:00" },
                ],
              },
              { type: "actions", elements: [{ type: "button", url: "https://a.example" }] },
            ],
          },
        ],
      }),
    ).toBe(`**Site**\n\n_Production_\n\n**Message**\n${msg}\n**Time (UTC)**\n12:00`);
  });

  it("shows blocks in place of the text, and rich text with its styles", () => {
    const text = (value: string, style?: object) => ({ type: "text", text: value, style });
    expect(
      readSlackPayload({
        text: "Only for notifications",
        blocks: [
          { type: "divider" },
          {
            type: "rich_text",
            elements: [
              {
                type: "rich_text_section",
                elements: [
                  text("Build "),
                  text("failed ", { bold: true }),
                  text("a_b", { code: true }),
                  text(" *now* "),
                  { type: "link", url: "https://ci.example/1", text: "#1" },
                ],
              },
              {
                type: "rich_text_list",
                style: "ordered",
                elements: [{ elements: [text("one")] }, { elements: [text("two")] }],
              },
              { type: "rich_text_preformatted", elements: [text("x = 1")] },
            ],
          },
        ],
      }),
    ).toBe(
      "Build **failed** `a_b` \\*now\\* [#1](https://ci.example/1)\n1. one\n2. two\n```\nx = 1\n```",
    );
  });
});

const repository = { full_name: "acme/app", html_url: "https://github.com/acme/app" };
const sender = { login: "dependabot[bot]" };
const WHO = "**dependabot\\[bot\\]**";
const WHERE = "in [acme/app](https://github.com/acme/app)";
const pull = { number: 12, title: "Fix *all*", html_url: "https://github.com/acme/app/pull/12" };
const PULL = "[#12 Fix \\*all\\*](https://github.com/acme/app/pull/12)";
const github = (event: string, payload: object) =>
  readGitHubEvent(event, { repository, sender, ...payload });

describe("GitHub's events", () => {
  it("lists the first commits of a push to a branch", () => {
    const commit = (index: number) => ({
      id: `${index}`.repeat(40),
      url: `https://github.com/acme/app/commit/${index}`,
      message: `Change ${index}\n\nWhy`,
    });
    const push = {
      ref: "refs/heads/feature/x",
      compare: "https://github.com/acme/app/compare/a...b",
      commits: [1, 2, 3, 4, 5, 6, 7].map(commit),
    };
    const lines = github("push", push)!.split("\n");
    expect(lines).toHaveLength(7);
    expect(lines[0]).toBe(
      `${WHO} pushed [7 commits](https://github.com/acme/app/compare/a...b) to **feature/x** ${WHERE}`,
    );
    expect(lines[1]).toBe("- [1111111](https://github.com/acme/app/commit/1) Change 1");
    expect(lines[6]).toBe("- and 2 more");
    expect(github("push", { ...push, commits: [commit(1)], forced: true })).toContain(
      "force-pushed [1 commit]",
    );
    for (const quiet of [{ commits: [] }, { deleted: true }, { ref: "refs/tags/v1" }]) {
      expect(github("push", { ...push, ...quiet })).toBeNull();
    }
  });

  it.each([
    ["opened", {}, `opened pull request ${PULL}`],
    ["opened", { draft: true }, `opened draft pull request ${PULL}`],
    ["closed", { merged: true }, `merged pull request ${PULL}`],
    ["closed", { merged: false }, `closed pull request ${PULL}`],
    ["ready_for_review", {}, `marked pull request ${PULL} as ready for review`],
    ["synchronize", {}, null],
  ])("pull request %s %o", (action, extra, did) => {
    expect(github("pull_request", { action, pull_request: { ...pull, ...extra } })).toBe(
      did && `${WHO} ${did} ${WHERE}`,
    );
  });

  it("shows reviews, but not the empty one around a comment on a line", () => {
    const review = (state: string, body: string | null) =>
      github("pull_request_review", {
        action: "submitted",
        pull_request: pull,
        review: { state, body, html_url: "https://github.com/r/1" },
      });
    expect(review("approved", null)).toBe(
      `${WHO} [approved](https://github.com/r/1) pull request ${PULL} ${WHERE}`,
    );
    expect(review("changes_requested", "Please test")).toContain("requested changes on");
    expect(review("commented", "Nice")).toMatch(/\[reviewed\][^]*\n> Nice$/);
    expect(review("commented", null)).toBeNull();
  });

  it("quotes the start of a comment", () => {
    const comment = (event: string, body: string, more: object) =>
      github(event, { action: "created", comment: { body, html_url: "https://github.com/c/1", commit_id: "abcdef0123" }, ...more });
    expect(comment("issue_comment", "Hi\r\n\r\n<!-- bot -->there", { issue: pull })).toBe(
      `${WHO} [commented](https://github.com/c/1) on issue ${PULL} ${WHERE}\n> Hi\n> there`,
    );
    expect(comment("issue_comment", "Hi", { issue: { ...pull, pull_request: {} } })).toContain("on pull request");
    expect(comment("pull_request_review_comment", "Hi", { pull_request: pull })).toContain("on pull request");
    expect(comment("commit_comment", "Hi", {})).toContain("on commit abcdef0 in");
    expect(comment("commit_comment", "line\n".repeat(20), {})!.split("\n")).toHaveLength(8);
    expect(comment("commit_comment", "x".repeat(5_000), {})!.length).toBeLessThan(700);
    expect(github("issue_comment", { action: "edited", comment: { body: "Hi" }, issue: pull })).toBeNull();
  });

  it("shows a release once, and only runs that failed", () => {
    const release = { tag_name: "v1", name: "", html_url: "https://github.com/rel/1" };
    expect(github("release", { action: "published", release })).toBe(
      `${WHO} published release [v1](https://github.com/rel/1) ${WHERE}`,
    );
    expect(github("release", { action: "released", release })).toBeNull();
    const run = (conclusion: string) =>
      github("workflow_run", {
        action: "completed",
        workflow_run: { name: "CI", conclusion, head_branch: "main", html_url: "https://github.com/run/1", head_commit: { message: "Break it\n\nmore" } },
      });
    expect(run("failure")).toBe(
      `${WHO} started [CI](https://github.com/run/1), which **failed** on **main** ${WHERE}\nBreak it`,
    );
    expect(run("success")).toBeNull();
    expect(run("cancelled")).toBeNull();
  });

  it("ignores other events, and survives a payload that is not what GitHub sends", () => {
    for (const event of ["ping", "star", "constructor", "__proto__"]) {
      expect(github(event, {})).toBeNull();
    }
    expect(readGitHubEvent("issues", { action: "opened", issue: 5, sender: null })).toContain("Someone opened issue");
    const long = { number: 1, title: "x", html_url: `https://a.example/${"y".repeat(9_980)}` };
    expect(Array.from(github("issues", { action: "opened", issue: long })!)).toHaveLength(10_000);
  });
});

it("names a GitHub delivery, so that it can't be posted twice", () => {
  const payload = { action: "opened", issue: pull };
  const read = (headers: Record<string, string>) => readWebhookMessage(new Headers(headers), payload);
  expect(read({ "x-github-event": "issues", "x-github-delivery": "72d3162e-cc78" })).toMatchObject({
    kind: "message",
    deliveryId: "github:72d3162e-cc78",
  });
  expect(read({ "x-github-event": "issues", "x-github-delivery": "a b" })).toMatchObject({ deliveryId: null });
  expect(read({ "x-github-event": "star" })).toEqual({ kind: "ignored" });
  expect(read({})).toEqual({ kind: "invalid" });
});

it("alerts with the words of a webhook's Message, not its links", () => {
  const body = github("issue_comment", { action: "created", issue: pull, comment: { body: "- a\n- b" } })!;
  expect(markdownToText("- a\n  - b\n\n```\nc\n```\n> *d* `e`")).toBe("a\nb\nc\nd e");
  expect(parseMarkdown(body)[0]?.type).toBe("paragraph");
  const message = { author: { id: "whk_1", displayName: "GitHub" }, body, rootMessageId: null, attachments: [] };
  const conversation = { id: "c", kind: "channel", channel: { slug: "dev", isGeneral: false }, dm: null } as const;
  expect(formatMessageAlert(conversation, message as unknown as Message)).toEqual({
    title: "#dev",
    body: "GitHub (webhook): dependabot[bot] commented on issue #12 Fix *all* in acme/app a b",
  });
});
