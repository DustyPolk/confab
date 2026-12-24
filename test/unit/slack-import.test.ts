import { describe, expect, it } from "vitest";

import {
  isImportedMessage,
  isImportedPerson,
  readSlackMessages,
  readSlackPeople,
  slackTimeMs,
  slugFromSlack,
} from "../../src/shared/slack-import";
import { CHANNEL_SLUG_PATTERN } from "../../src/shared/validation";

describe("Slack import", () => {
  it.each([
    ["general", "general"],
    ["Größe_und.mehr", "grosse-und-mehr"],
    ["--team--", "team"],
    ["日本語", "channel"],
    ["x".repeat(80), "x".repeat(50)],
    [`${"x".repeat(49)}-y`, "x".repeat(49)],
  ])("makes a Channel name of %s", (name, slug) => {
    expect(slugFromSlack(name)).toBe(slug);
    expect(slug).toMatch(CHANNEL_SLUG_PATTERN);
  });

  it("reads Slack's times", () => {
    expect(new Date(slackTimeMs("1600000000.123456")).toISOString()).toBe("2020-09-13T12:26:40.123Z");
  });

  it("knows what an import brought by its ID", () => {
    expect([isImportedPerson("imp_1"), isImportedPerson("usr_1")]).toEqual([true, false]);
    expect([isImportedMessage("msg_imp.1.2"), isImportedMessage("msg_important")]).toEqual([true, false]);
  });

  it("says which entry is wrong", () => {
    const person = { key: "U1", name: "Ada", email: null };
    expect(readSlackPeople({ people: [person] })).toEqual({ ok: true, value: [person] });
    expect(readSlackPeople({ people: [person, { ...person, name: "" }] })).toEqual({
      ok: false,
      fields: { people: "Entry 1 is not valid." },
    });
    const message = { ts: "1600000000.000001", threadTs: null, author: "U1", text: "a", editedTs: null, reactions: [] };
    expect(readSlackMessages({ channel: "C1", messages: [message, message] }).ok).toBe(false);
  });
});
