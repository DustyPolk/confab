import { describe, expect, it } from "vitest";

import type { ChannelVisibility } from "../../src/shared/api";
import {
  MAX_PREVIOUS_CHANNEL_SLUGS,
  addChannelMember,
  createChannel,
  listPublicChannels,
  renameChannel,
  setChannelArchived,
} from "../../src/worker/domain/channels";
import { listConversations } from "../../src/worker/domain/conversations";
import { BIG_LIMIT, T0, createGeneral, createHarness, tx } from "./fanout-harness";

/** Who learns which names of a Channel (rule S4), and which Channel an old name belongs to. */
function setup() {
  const harness = createHarness(3);
  const [admin, alice, bob] = harness.users as [string, string, string];
  const general = createGeneral(harness);
  let clock = T0;
  const tick = () => (clock += 1_000);
  const create = (actingUserId: string, slug: string, visibility: ChannelVisibility = "public") => {
    const channelId = `cnv_${slug}_${tick()}`;
    const result = tx(harness, (sql) =>
      createChannel(sql, { actingUserId, channelId, slug, visibility, ...BIG_LIMIT }, tick()),
    );
    if (result.status !== "created") throw new Error(result.status);
    return { id: channelId, tookSlugFrom: result.tookSlugFrom };
  };
  const rename = (actingUserId: string, channelId: string, slug: string) =>
    tx(harness, (sql) => renameChannel(sql, { actingUserId, channelId, slug }, BIG_LIMIT, tick()));
  /** Every name of a Channel that this Member's app gets, the current one first. */
  const namesFor = (userId: string, channelId: string): string[] | null => {
    const directory = listPublicChannels(harness.sql, { actingUserId: userId });
    const joined = listConversations(harness.sql, { actingUserId: userId });
    if (directory.status !== "ok" || joined.status !== "ok") throw new Error("no access");
    const found = [
      ...directory.channels,
      ...joined.conversations.flatMap(({ channel }) => (channel === null ? [] : [channel])),
    ].filter((channel) => channel.id === channelId);
    const names = found.map(({ slug, previousSlugs }) => [
      slug,
      ...[...previousSlugs].sort((a, b) => b.until.localeCompare(a.until)).map((name) => name.slug),
    ]);
    // Wherever a summary of the Channel is sent, it says the same.
    for (const other of names) expect(other).toEqual(names[0]);
    return names[0] ?? null;
  };
  return { harness, admin, alice, bob, general, create, rename, namesFor };
}

describe("renaming a Channel", () => {
  it("keeps the old names, newest first, and drops one it goes back to", () => {
    const { alice, bob, create, rename, namesFor } = setup();
    const { id } = create(alice, "one");
    expect(rename(alice, id, "two")).toMatchObject({ status: "renamed", changed: true });
    expect(rename(alice, id, "three")).toMatchObject({ status: "renamed", changed: true });
    // Bob hasn't joined, but anyone can open a public Channel.
    expect(namesFor(bob, id)).toEqual(["three", "two", "one"]);
    expect(rename(alice, id, "one")).toMatchObject({ status: "renamed", changed: true });
    expect(namesFor(alice, id)).toEqual(["one", "three", "two"]);
    expect(rename(alice, id, "one")).toMatchObject({ status: "renamed", changed: false });
    expect(namesFor(alice, id)).toEqual(["one", "three", "two"]);
  });

  it("keeps only the newest names", () => {
    const { alice, create, rename, namesFor } = setup();
    const { id } = create(alice, "name-0");
    for (let index = 1; index <= MAX_PREVIOUS_CHANNEL_SLUGS + 2; index += 1) {
      rename(alice, id, `name-${index}`);
    }
    const names = namesFor(alice, id)!;
    expect(names).toHaveLength(MAX_PREVIOUS_CHANNEL_SLUGS + 1);
    expect(names.at(-1)).toBe("name-2");
  });

  it("lets any member rename, and nobody else", () => {
    const { harness, admin, alice, bob, general, create, rename } = setup();
    const room = create(alice, "room").id;
    const secret = create(alice, "secret", "private").id;
    expect(rename(bob, room, "taken-over")).toEqual({ status: "member_required" });
    // An Admin outside a private Channel gets the answer for one that does not exist.
    expect(rename(admin, secret, "taken-over")).toEqual({ status: "not_found" });
    expect(rename(admin, "cnv_none", "taken-over")).toEqual({ status: "not_found" });
    expect(rename(admin, general, "lobby")).toEqual({ status: "general_fixed" });
    expect(() =>
      harness.sql.exec("UPDATE channels SET slug = 'lobby' WHERE is_general = 1"),
    ).toThrow();
    tx(harness, (sql) =>
      addChannelMember(sql, { actingUserId: alice, channelId: secret, targetUserId: bob }),
    );
    expect(rename(bob, secret, "quiet")).toMatchObject({ status: "renamed" });
  });

  it("refuses a name in use, and lets another Channel have an old one", () => {
    const { alice, bob, create, rename, namesFor } = setup();
    const first = create(alice, "first").id;
    create(bob, "second");
    expect(rename(alice, first, "second")).toEqual({ status: "slug_taken" });
    rename(alice, first, "moved");
    const next = create(bob, "first");
    expect(next.tookSlugFrom).toEqual([first]);
    expect(namesFor(alice, first)).toEqual(["moved"]);
    // The same when a Channel gets the name by a rename.
    rename(bob, next.id, "elsewhere");
    expect(rename(alice, first, "first")).toMatchObject({ tookSlugFrom: [next.id] });
    expect(namesFor(alice, next.id)).toEqual(["elsewhere"]);
  });

  it("tells nobody outside a private Channel what it is or was called", () => {
    const { admin, alice, bob, create, rename, namesFor } = setup();
    const open = create(bob, "plans").id;
    rename(bob, open, "roadmap");
    const secret = create(alice, "merger", "private");
    rename(alice, secret.id, "plans");
    // Losing the old name would tell Bob that some Channel he can't see took it.
    expect(namesFor(bob, open)).toEqual(["roadmap", "plans"]);
    expect(namesFor(alice, secret.id)).toEqual(["plans", "merger"]);
    for (const outsider of [admin, bob]) {
      expect(namesFor(outsider, secret.id)).toBeNull();
    }
    expect(create(bob, "merger").tookSlugFrom).toEqual([secret.id]);
  });

  it("shares its throttle with creating Channels, since both can probe for names", () => {
    const { harness, alice, create } = setup();
    const { id } = create(alice, "room");
    const limit = { maxAttempts: 2, windowSeconds: 900 };
    const attempt = (slug: string) =>
      renameChannel(harness.sql, { actingUserId: alice, channelId: id, slug }, limit, T0 + 2_000).status;
    harness.sql.exec("DELETE FROM rate_limit_buckets");
    expect(
      createChannel(
        harness.sql,
        { actingUserId: alice, channelId: "cnv_x", slug: "room", visibility: "public", ...limit },
        T0 + 2_000,
      ).status,
    ).toBe("slug_taken");
    expect(attempt("other")).toBe("renamed");
    expect(attempt("another")).toBe("rate_limited");
  });
});

describe("archiving a Channel", () => {
  it("lets any member archive and restore, and nobody else", () => {
    const { harness, admin, alice, bob, general, create, rename, namesFor } = setup();
    const set = (actingUserId: string, channelId: string, archived: boolean) =>
      tx(harness, (sql) =>
        setChannelArchived(sql, { actingUserId, channelId, archived }, BIG_LIMIT, T0 + 60_000),
      );
    const room = create(alice, "room").id;
    const secret = create(alice, "secret", "private").id;
    expect(set(bob, room, true)).toEqual({ status: "member_required" });
    expect(set(admin, secret, true)).toEqual({ status: "not_found" });
    expect(set(admin, general, true)).toEqual({ status: "general_fixed" });
    expect(set(alice, room, false)).toMatchObject({ status: "ok", changed: false });

    const archivedAt = new Date(T0 + 60_000).toISOString();
    expect(set(alice, room, true)).toMatchObject({
      status: "ok",
      changed: true,
      channel: { slug: "room", archivedAt },
    });
    expect(set(alice, room, true)).toMatchObject({ changed: false, channel: { archivedAt } });
    // It keeps its name, and nobody can change it now.
    expect(rename(alice, room, "other")).toEqual({ status: "archived" });
    expect(namesFor(bob, room)).toEqual(["room"]);
    expect(set(alice, room, false)).toMatchObject({ changed: true, channel: { archivedAt: null } });
    expect(rename(alice, room, "other")).toMatchObject({ status: "renamed" });
  });
});
