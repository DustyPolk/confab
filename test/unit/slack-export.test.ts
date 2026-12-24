import { describe, expect, it } from "vitest";

import { readSlackMessages, type SlackMessage } from "../../src/shared/slack-import";
import { validateReactionEmoji } from "../../src/shared/reactions";
import { inBatches } from "../../src/web/slack-export/batches";
import { emojiOf } from "../../src/web/slack-export/emoji-names";
import { readSlackExport, splitText, type SlackExport } from "../../src/web/slack-export/read-export";
import { slackToMarkdown } from "../../src/web/slack-export/text";
import { openZip } from "../../src/web/slack-export/zip";
import { makeZip, type ZipOptions } from "../harness/zip";

const blob = (files: Record<string, unknown>, options?: ZipOptions): Blob => new Blob([new Uint8Array(makeZip(files, options))]);
const read = (files: Record<string, unknown>): Promise<SlackExport> =>
  readSlackExport(blob(files), () => {}, new AbortController().signal);
const all = async (file: SlackExport, channel: string, after = ""): Promise<SlackMessage[]> => {
  const messages: SlackMessage[] = [];
  for await (const day of file.readMessages(channel, after)) messages.push(...day);
  return messages;
};

describe("a ZIP file", () => {
  it.each<[string, ZipOptions]>([
    ["packed", {}],
    ["stored", { stored: true }],
    ["over 4 GB", { zip64: true }],
    ["with a comment", { comment: "x".repeat(60_000) }],
  ])("is read when it is %s", async (_, options) => {
    const zip = await openZip(blob({ "a.json": "one", "Größe/b.json": "zwei" }, options));
    expect(zip.names).toEqual(["a.json", "Größe/b.json"]);
    expect(await zip.readText("Größe/b.json")).toBe("zwei");
    expect(zip.id).toMatch(/^[0-9a-f]{64}$/);
  });

  it("has an ID of its own, which changes with what is in it", async () => {
    const [one, same, other] = await Promise.all([{ a: "1" }, { a: "1" }, { a: "2" }].map((files) => openZip(blob(files))));
    expect(one!.id).toBe(same!.id);
    expect(one!.id).not.toBe(other!.id);
  });

  it("is refused with a reason when it is cut off, damaged, or something else", async () => {
    const whole = new Uint8Array(makeZip({ "a.json": "text ".repeat(500) }));
    await expect(openZip(new Blob([whole.slice(0, -30)]))).rejects.toThrow("not a ZIP file");
    await expect(openZip(new Blob(["hello"]))).rejects.toThrow("not a ZIP file");
    await expect(openZip(new Blob([whole.slice(20)]))).rejects.toThrow("damaged");
    // Says that it is smaller than it is.
    const lying = whole.slice();
    const entry = lying.length - 22 - 46 - "a.json".length;
    lying.fill(0, entry + 24, entry + 28);
    await expect((await openZip(new Blob([lying]))).readText("a.json")).rejects.toThrow("damaged");
    whole.fill(0xff, 40, 50);
    await expect((await openZip(new Blob([whole]))).readText("a.json")).rejects.toThrow("damaged");
  });
});

describe("Slack's text", () => {
  const names = {
    person: (key: string) => ({ U1: "Ada Lovelace" })[key],
    channel: (key: string) => ({ C1: "general" })[key],
  };
  it.each([
    ["*bold* _it_ ~gone~", "**bold** _it_ ~~gone~~"],
    ["(*a*), *b c*. 2*3*4 and * x *", "(**a**), **b c**. 2\\*3\\*4 and * x *"],
    ["*~both~* ~*both*~ **a**", "**~~both~~** ~~**both**~~ \\*\\*a\\*\\*"],
    ["* one\n* `a*b` <https://a.test/*x*>", "* one\n* `a*b` https://a.test/*x*"],
    ["&lt;b&gt; &amp;amp; Q&amp;A", "<b> &amp; Q&A"],
    ["<@U1> and <@U2|bob> and <@U3>", "@Ada Lovelace and @bob and @unknown"],
    ["<#C1> <#C9|other> <!here> <!subteam^S1|@team> <!date^1^x|today>", "#general #other @here @team today"],
    ["<https://a.test/x?a=1&amp;b=2>", "https://a.test/x?a=1&b=2"],
    ["<https://a.test/(x)|the [site]>", "[the \\[site\\]](https://a.test/%28x%29)"],
    ["<https://a.test|a.test>", "https://a.test"],
    ["<https://a.test>です (<https://a.test/_b_>), <https://a.test>.", "[https://a.test](https://a.test)です (https://a.test/_b_), https://a.test."],
    ["<https://a.test|see https://b.test/?t=xoxe-1-2>", "[see https://b.test/](https://a.test)"],
    ["`https://a.test/?t=xoxe-1-2` ok", "`https://a.test/` ok"],
    ["<!subteam^S1> look", "@group look"],
    ["<mailto:a@b.test|a@b.test> <tel:1|call>", "a@b.test call"],
    ["*<https://a.test|link>*", "**[link](https://a.test)**"],
    ["`a &lt; *b*` *c*", "`a < *b*` **c**"],
    ["see ```let a = 1 &amp; 2;\n*x*``` done", "see \n```\nlet a = 1 & 2;\n*x*\n```\n done"],
    ["• one\n    ◦ two", "- one\n    - two"],
    ["&gt; quote\nnot", "> quote\nnot"],
    ["&gt;*Note* read\n&gt;~old~", ">**Note** read\n>~~old~~"],
    ["a\n&gt;&gt;&gt;b\nc", "a\n> b\n> c"],
    [":+1: :wave::skin-tone-4: :our-logo: 10:30:45", "👍 👋🏽 :our-logo: 10:30:45"],
    ["Really? Yes & no?", "Really? Yes & no?"],
    ["https://files.slack.com/a?t=xoxe-1-2&b=1 https://files.slack.com/a?t=xoxe-1", "https://files.slack.com/a?b=1 https://files.slack.com/a"],
  ])("%s", (source, markdown) => {
    expect(slackToMarkdown(source, names)).toBe(markdown);
  });

  it("stays fast for text that looks like endless formatting", () => {
    const start = performance.now();
    for (const piece of ["*a ", "~", "* ", "`", "```", "<", ":a", "&gt;&gt;&gt;", "\uE0001\uE001", "?t=xoxe-"]) {
      slackToMarkdown(piece.repeat(40_000 / piece.length), names);
    }
    expect(performance.now() - start).toBeLessThan(2_000);
  });

  it("knows Slack's emoji in the form that a Reaction takes", () => {
    for (const name of ["+1", "heart", "flag-us", "hash", "man-woman-boy", "wave::skin-tone-6", "point_up::skin-tone-2", "female-doctor::skin-tone-3"]) {
      expect(validateReactionEmoji(emojiOf(name)!), name).toMatchObject({ ok: true });
    }
    expect(emojiOf("our-logo")).toBeNull();
  });
});

const user = (id: string, name: string, email?: string) => ({ id, name: name.toLowerCase(), profile: { real_name: name, display_name: "", email } });
const files = {
  "channels.json": [
    { id: "C1", name: "general", created: 1500000000, members: ["U1", "U2", "U9"], topic: { value: "All *2*3* &amp; <@U1>" }, purpose: { value: "" } },
    { id: "C2", name: "old", created: 1500000001, is_archived: true, members: [], topic: { value: "" }, purpose: { value: "Why" } },
    { id: "C3", name: "empty", members: [] },
  ],
  "users.json": [user("U1", "Ada", "ada@example.test"), user("U2", "Bob"), user("U3", "Lurker", "l@example.test")],
  "groups.json": [{ id: "G1" }],
  "dms.json": [{ id: "D1" }, { id: "D2" }],
  "general/2020-09-14.json": [
    { type: "message", user: "U2", text: "reply", ts: "1600100000.000100", thread_ts: "1600000000.000100", edited: { user: "U2", ts: "1600100001.000000" } },
  ],
  "general/2020-09-13.json": [
    { type: "message", user: "U2", text: "second", ts: "1600000001.000100", reactions: [{ name: "+1", users: ["U1", "U404"] }, { name: "our-logo", users: ["U1"] }] },
    { type: "message", user: "U1", text: "root", ts: "1600000000.000100", thread_ts: "1600000000.000100" },
    { type: "message", subtype: "channel_join", user: "U3", text: "<@U3> has joined", ts: "1600000002.000100" },
    { type: "message", subtype: "bot_message", bot_id: "B1", username: "Deploys :rocket:", text: "", ts: "1600000003.000100", attachments: [{ title: "Build 7", title_link: "https://ci.test/7", text: "*green*", fields: [{ title: "Time", value: "3 min" }] }] },
    { type: "message", user: "U7", user_profile: { real_name: "Guest" }, text: "", ts: "1600000004.000100", files: [{ name: "a.pdf", permalink: "https://t.slack.com/files/U7/F1/a.pdf", url_private: "https://files.slack.com/F1?t=xoxe-secret" }, { mode: "tombstone" }] },
    { type: "message", user: "U1", text: "x".repeat(10_001), ts: "1600000005.000100" },
    { type: "message", user: "U1", text: "", ts: "1600000006.000100" },
    { nonsense: true },
    null,
  ],
};

describe("a Slack export", () => {
  it("gives its Channels, people, and Messages as the server takes them", async () => {
    const file = await read(files);
    expect(file.leftOut).toEqual({ privateConversations: 3, notices: 1, files: 1 });
    expect(file.channels).toEqual([
      { key: "C1", name: "general", topic: "All *2*3* & @Ada", created: 1500000000, archived: false, members: ["U1"], messages: 7 },
      { key: "C2", name: "old", topic: "Why", created: 1500000001, archived: true, members: [], messages: 0 },
      expect.objectContaining({ key: "C3", topic: null, messages: 0 }),
    ]);
    const messages = await all(file, "C1");
    expect(messages.map(({ author, text }) => [author, text.slice(0, 80)])).toEqual([
      ["U1", "root"],
      ["U2", "second"],
      [expect.stringMatching(/^B1\./), "[Build 7](https://ci.test/7)\n**green**\nTime: 3 min"],
      ["U7", "[a.pdf](https://t.slack.com/files/U7/F1/a.pdf)"],
      ["U1", "x".repeat(80)],
      ["U1", "xxxxx"],
      ["U2", "reply"],
    ]);
    expect(messages[0]!.threadTs).toBeNull();
    expect(messages[1]!.reactions).toEqual([
      { emoji: "👍", people: ["U1"] },
      { emoji: ":our-logo:", people: ["U1"] },
    ]);
    expect(messages.at(-1)).toMatchObject({ threadTs: "1600000000.000100", editedTs: "1600100001.000000" });
    expect(readSlackMessages({ channel: "C1", messages })).toMatchObject({ ok: true });
    expect(JSON.stringify(messages)).not.toContain("xoxe");
    expect(await all(file, "C1", "1600000005.000100")).toHaveLength(2);
    // Those who only joined aren't in it, and nobody is there twice.
    expect(file.people.map(({ name }) => name)).toEqual(["Ada", "Bob", "Deploys 🚀", "Guest"]);
  });

  it("is found in a folder, and refused when it is something else", async () => {
    const packed = Object.fromEntries(Object.entries(files).map(([name, value]) => [`My export/${name}`, value]));
    expect((await read({ ...packed, "__MACOSX/channels.json": "x" })).messages).toBe(7);
    await expect(read({ "a.txt": "a" })).rejects.toThrow("not a Slack export");
    await expect(read({ "channels.json": "{" })).rejects.toThrow("channels.json in the ZIP file can’t be read.");
  });

  it("reads the text of a Message that has only blocks", async () => {
    const section = (...elements: object[]) => ({ type: "rich_text_section", elements });
    const file = await read({
      "channels.json": [{ id: "C1", name: "general" }],
      "users.json": [user("U1", "Ada")],
      "general/2020-09-13.json": [
        {
          type: "message",
          user: "U1",
          text: "",
          ts: "1600000000.000100",
          blocks: [
            { type: "header", text: { type: "plain_text", text: "Build" } },
            {
              type: "rich_text",
              elements: [
                section(
                  { type: "text", text: "Deployed a<b " },
                  { type: "link", url: "https://ci.test/7?a=1&b=2" },
                  { type: "text", text: " by " },
                  { type: "user", user_id: "U1" },
                  { type: "text", text: " in " },
                  { type: "channel", channel_id: "C1" },
                  { type: "text", text: " " },
                  { type: "emoji", name: "tada" },
                ),
                { type: "rich_text_list", elements: [section({ type: "text", text: "one" }), section({ type: "text", text: "two" })] },
              ],
            },
          ],
        },
      ],
    });
    expect((await all(file, "C1"))[0]!.text).toBe("Build\nDeployed a<b https://ci.test/7?a=1&b=2 by @Ada in #general 🎉\none\ntwo");
  });

  it("takes any name, and no token from one", async () => {
    const secret = "https://files.slack.com/a?t=xoxe-1-2";
    const entry = { type: "message", text: "hi <@U1>", ts: "1600000000.000100" };
    const file = await read({
      "channels.json": [{ id: "C1", name: "general" }],
      "users.json": [user("U1", "\uE0000\uE001")],
      "general/2020-09-13.json": [
        { ...entry, user: "U1", attachments: [{ is_share: true, author_name: secret, text: "x" }] },
        { ...entry, subtype: "bot_message", bot_id: "B1", username: secret, ts: "1600000001.000100" },
        { ...entry, user: "U7", user_profile: { real_name: secret }, ts: "1600000002.000100" },
      ],
    });
    const messages = await all(file, "C1");
    expect(messages.map(({ text }) => text)).toEqual(["hi @0\n> https://files.slack.com/a: x", "hi @0", "hi @0"]);
    expect(JSON.stringify([messages, file.people])).not.toContain("xoxe");
  });

  it("cuts long text at a word", () => {
    expect(splitText("aaaa bbbb cccccc", 14)).toEqual(["aaaa bbbb", "cccccc"]);
    expect(splitText("👍".repeat(12), 9)).toEqual(["👍".repeat(5), "👍".repeat(7)]);
  });

  it("goes on with a code block that is cut", () => {
    const code = Array.from({ length: 40 }, (_, index) => `  line ${index}`);
    const parts = splitText(`Look:\n\`\`\`\n${code.join("\n")}\n\`\`\`\n*after*`, 100);
    expect(parts.length).toBeGreaterThan(3);
    expect(parts.every((part) => part.length <= 100 && part.match(/^```$/gm)?.length === 2)).toBe(true);
    expect(parts.join("\n").split("\n").filter((line) => line.startsWith("  line"))).toEqual(code);
    expect(parts.at(-1)).toMatch(/```\n\*after\*$/);
    // The block ends where the text is cut.
    expect(splitText("```\naaaaaaaaaaaaaaaaaaaaaaaa\n```\nbbbbbbbb", 33)).toEqual(["```\naaaaaaaaaaaaaaaaaaaaaaaa\n```", "bbbbbbbb"]);
  });

  it("has forwarded Messages and comments on files, and nothing twice", async () => {
    const entry = { type: "message", user: "U1", text: "look", ts: "1600000000.000100" };
    const share = { is_share: true, from_url: "https://t.slack.com/archives/C1/p1", author_name: "Bob", text: "*one*\ntwo" };
    const file = await read({
      "channels.json": [{ id: "C1", name: "general" }],
      "users.json": [user("U1", "Ada"), user("U2", "Bob")],
      "general/2020-09-13.json": [
        { ...entry, attachments: [share, { from_url: "https://a.test", text: "a preview" }] },
        { type: "message", subtype: "file_comment", text: "nice", comment: { user: "U2" }, ts: "1600000001.000100" },
      ],
      "general/2020-09-14.json": [entry],
    });
    expect((await all(file, "C1")).map(({ author, text }) => [author, text])).toEqual([
      ["U1", "look\n> Bob: **one**\n> two\nhttps://t.slack.com/archives/C1/p1"],
      ["U2", "nice"],
    ]);
    expect(file.messages).toBe(2);
  });

  it("is sent in parts that a request can have", () => {
    expect([...inBatches([1, 2, 3], 2)]).toEqual([[1, 2], [3]]);
    expect([...inBatches(["aaaa", "bbbb", "c"], 10, 10)]).toEqual([["aaaa"], ["bbbb"], ["c"]]);
  });
});
