/** The web app's rules for Custom emoji: the live list, finding by name, and what is sent as it is. */
import { describe, expect, it } from "vitest";

import type { CustomEmoji } from "../../src/shared/api";
import { buildUserUpdatedEvent, type RealtimeEvent } from "../../src/shared/realtime";
import {
  applyEventToCustomEmoji,
  findCustomEmoji,
  nameFromFile,
  readNameSearch,
  stillPictureSize,
  toCustomEmojiSet,
} from "../../src/web/custom-emoji-state";

const emoji = (name: string, id = `id-${name}`): CustomEmoji => ({
  id,
  name,
  addedBy: { id: "bob", displayName: "Bob" },
});
const event = (type: string, payload: unknown) => ({ type, payload }) as unknown as RealtimeEvent;
const names = (list: readonly CustomEmoji[]) => list.map(({ name }) => name);

describe("the live list", () => {
  const set = toCustomEmojiSet([emoji("wave"), emoji("apple")]);

  it("is in the order of the names, and follows what others add and remove", () => {
    const added = applyEventToCustomEmoji(set, event("custom-emoji.added", { customEmoji: emoji("mango") }));
    expect(names(added.list)).toEqual(["apple", "mango", "wave"]);
    const removed = applyEventToCustomEmoji(added, event("custom-emoji.removed", { id: "id-apple" }));
    expect(names(removed.list)).toEqual(["mango", "wave"]);
    expect(removed.byName.has("apple")).toBe(false);
  });

  it("holds one emoji for each name, and each only once", () => {
    const again = applyEventToCustomEmoji(set, event("custom-emoji.added", { customEmoji: emoji("wave") }));
    expect(names(again.list)).toEqual(["apple", "wave"]);
    const other = applyEventToCustomEmoji(set, event("custom-emoji.added", { customEmoji: emoji("wave", "new") }));
    expect(other.list.map(({ id }) => id)).toEqual(["id-apple", "new"]);
  });

  it("takes over a new display name, and stays the same object when nothing changes", () => {
    const user = { id: "bob", handle: "bob", displayName: "Robert", avatar: { initials: "R", color: "#3c5a92", imageUrl: null } };
    const renamed = applyEventToCustomEmoji(set, buildUserUpdatedEvent(user, null));
    expect(renamed.byName.get("wave")!.addedBy.displayName).toBe("Robert");
    expect(applyEventToCustomEmoji(renamed, buildUserUpdatedEvent(user, null))).toBe(renamed);
    expect(applyEventToCustomEmoji(set, event("custom-emoji.removed", { id: "gone" }))).toBe(set);
  });
});

it("finds by a part of the name, the ones that start with it first", () => {
  const set = toCustomEmojiSet(["big_party", "party_parrot", "party", "wave"].map((name) => emoji(name)));
  expect(names(findCustomEmoji(set, "party"))).toEqual(["party", "party_parrot", "big_party"]);
  expect(findCustomEmoji(set, "")).toHaveLength(4);
  expect(findCustomEmoji(set, "zzz")).toEqual([]);
});

it.each([
  [":Party_Parrot:", "party_parrot"],
  [" party parrot ", "party_parrot"],
  [":par", "par"],
  ["🔥", null],
  ["", null],
  ["what?", null],
])("reads %j in a search field as %j", (typed, search) => {
  expect(readNameSearch(typed)).toBe(search);
});

it.each([
  ["Party Parrot.gif", "party_parrot"],
  ["Crème-Brûlée (1).png", "creme-brulee_1"],
  ["archive.tar.png", "archive_tar"],
  [`${"a".repeat(40)}.png`, "a".repeat(30)],
  ["2024.png", ""],
  ["日本.png", ""],
  [".png", ""],
])("makes a name of the file %j: %j", (file, name) => {
  expect(nameFromFile(file)).toBe(name);
});

it.each([
  [4000, 3000, 128, 96],
  [10, 5000, 1, 128],
  [64, 32, 64, 32],
])("fits a still picture of %i by %i into %i by %i", (width, height, w, h) => {
  expect(stillPictureSize(width, height)).toEqual({ width: w, height: h });
});
