import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  MAX_WHITEBOARD_ELEMENT_SIZE,
  supersedes,
  type WhiteboardDetailResponse,
  type WhiteboardElement,
} from "../../src/shared/whiteboards";
import { channelWhiteboardsPath, parseAppRoute } from "../../src/shared/routes";
import { ApiRequestError } from "../../src/web/transport";
import { SAVE_INTERVAL_MS, type SyncStatus } from "../../src/web/content-sync";
import { WhiteboardSync, toBatches } from "../../src/web/whiteboard-sync";

function shape(id: string, version = 1, fields: Partial<WhiteboardElement> = {}) {
  return { id, type: "rectangle", version, versionNonce: 5, isDeleted: false, ...fields };
}

/** A server that behaves like the real one, without storage limits. */
class FakeServer {
  version = 1;
  readonly elements = new Map<string, { element: WhiteboardElement; revision: number }>();
  failWith: ApiRequestError | null = null;
  saves = 0;
  loads: Array<number | null> = [];

  detail(elements: WhiteboardElement[]): WhiteboardDetailResponse {
    return {
      whiteboard: { id: "wbd_1", version: this.version } as WhiteboardDetailResponse["whiteboard"],
      elements,
    };
  }

  load(since: number | null): WhiteboardDetailResponse {
    this.loads.push(since);
    const all = [...this.elements.values()];
    return this.detail(
      (since === null
        ? all.filter(({ element }) => !element.isDeleted)
        : all.filter(({ revision }) => revision > since)
      ).map(({ element }) => element),
    );
  }

  save(sent: readonly WhiteboardElement[]) {
    this.saves += 1;
    if (this.failWith !== null) {
      throw this.failWith;
    }
    const newer: WhiteboardElement[] = [];
    const accepted = sent.filter((element) => {
      const current = this.elements.get(element.id)?.element;
      if (current !== undefined && supersedes(current, element)) {
        newer.push(current);
      }
      return current === undefined || supersedes(element, current);
    });
    if (accepted.length > 0) {
      this.version += 1;
      for (const element of accepted) {
        this.elements.set(element.id, { element: { ...element }, revision: this.version });
      }
    }
    return { whiteboard: this.detail([]).whiteboard, newer };
  }
}

function openEditor(server: FakeServer) {
  let scene: WhiteboardElement[] = server.load(null).elements;
  const statuses: SyncStatus[] = [];
  const lost: number[] = [];
  const sync = new WhiteboardSync(
    {
      readScene: () => scene,
      mergeIntoScene: (elements, complete) => {
        const incoming = new Map(elements.map((element) => [element.id, element]));
        const kept = scene
          .filter((element) => !complete || incoming.has(element.id) || complete.keep(element))
          .map((element) => {
            const other = incoming.get(element.id);
            incoming.delete(element.id);
            return other !== undefined && supersedes(other, element) ? other : element;
          });
        scene = [...kept, ...incoming.values()];
      },
      load: async (since) => server.load(since),
      save: async (elements) => server.save(elements),
      onStatus: (status) => statuses.push(status),
      onLost: (error) => lost.push(error.status),
    },
    server.detail(scene),
  );
  return {
    sync,
    statuses,
    lost,
    draw(...elements: WhiteboardElement[]) {
      const ids = new Set(elements.map((element) => element.id));
      scene = [...scene.filter((element) => !ids.has(element.id)), ...elements];
      sync.sceneChanged();
    },
    live: () =>
      scene
        .filter((element) => !element.isDeleted)
        .map((element) => `${element.id}${element.version}`)
        .sort(),
  };
}

const settle = () => vi.advanceTimersByTimeAsync(SAVE_INTERVAL_MS);

describe("WhiteboardSync", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("groups a stroke into few saves and sends nothing when nothing changed", async () => {
    const server = new FakeServer();
    const editor = openEditor(server);
    for (let version = 1; version <= 10; version += 1) {
      editor.draw(shape("a", version));
    }
    await settle();
    expect(server.saves).toBe(1);
    expect(server.elements.get("a")?.element.version).toBe(10);
    editor.sync.sceneChanged();
    await settle();
    expect([server.saves, editor.sync.hasUnsavedChanges()]).toEqual([1, false]);
    // The save was the only change, so there was nothing to fetch.
    expect(server.loads).toEqual([null]);
    // A shape that was drawn and erased between two saves never leaves the browser.
    editor.draw(shape("b", 2, { isDeleted: true }));
    await settle();
    expect(server.saves).toBe(1);
  });

  it("brings two editors to the same drawing", async () => {
    const server = new FakeServer();
    const one = openEditor(server);
    const two = openEditor(server);
    one.draw(shape("a"));
    two.draw(shape("b"));
    await settle();
    one.sync.versionAnnounced(server.version);
    two.sync.versionAnnounced(server.version);
    await settle();
    expect(one.live()).toEqual(["a1", "b1"]);
    expect(two.live()).toEqual(["a1", "b1"]);

    // Both edit one shape at once. The lower nonce wins on both sides.
    one.draw(shape("a", 2, { versionNonce: 1, x: 1 }));
    two.draw(shape("a", 2, { versionNonce: 2, x: 2 }));
    await settle();
    one.sync.versionAnnounced(server.version);
    two.sync.versionAnnounced(server.version);
    await settle();
    expect(server.elements.get("a")?.element.x).toBe(1);
    expect([one.sync.hasUnsavedChanges(), two.sync.hasUnsavedChanges()]).toEqual([false, false]);
  });

  it("saves an edit that the editor makes in place while a save is under way", async () => {
    const server = new FakeServer();
    const editor = openEditor(server);
    const element = shape("a");
    editor.draw(element);
    vi.advanceTimersByTime(SAVE_INTERVAL_MS);
    // The request is out and its answer is not back yet.
    expect(server.saves).toBe(1);
    element.version = 2;
    editor.sync.sceneChanged();
    expect(editor.sync.hasUnsavedChanges()).toBe(true);
    await settle();
    expect(server.elements.get("a")?.element.version).toBe(2);
    expect(editor.sync.hasUnsavedChanges()).toBe(false);
  });

  it("after a lost connection, takes over deletions and keeps what was drawn meanwhile", async () => {
    const server = new FakeServer();
    server.save([shape("old"), shape("gone")]);
    const editor = openEditor(server);
    server.elements.delete("gone");
    server.save([shape("new")]);

    server.failWith = new ApiRequestError(0, "network_error", "offline");
    editor.draw(shape("mine"));
    await settle();
    expect(editor.statuses.at(-1)).toEqual({ kind: "retrying" });
    expect(editor.live()).toEqual(["gone1", "mine1", "old1"]);

    server.failWith = null;
    editor.sync.reconnected();
    await settle();
    expect(editor.live()).toEqual(["mine1", "new1", "old1"]);
    expect(server.elements.has("mine")).toBe(true);
    expect(editor.statuses.at(-1)).toEqual({ kind: "saved" });
  });

  it("retries by itself, but not what the server refuses or after access is lost", async () => {
    const server = new FakeServer();
    const editor = openEditor(server);
    server.failWith = new ApiRequestError(429, "rate_limited", "Slow down.");
    editor.draw(shape("a"));
    await settle();
    server.failWith = null;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(server.elements.has("a")).toBe(true);

    server.failWith = new ApiRequestError(422, "whiteboard_full", "Full.");
    editor.draw(shape("b"));
    await settle();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(server.saves).toBe(3);
    expect(editor.statuses.at(-1)).toEqual({ kind: "refused", message: "Full." });

    server.failWith = new ApiRequestError(404, "whiteboard_not_found", "Gone.");
    editor.draw(shape("c"));
    await settle();
    editor.draw(shape("d"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect([server.saves, editor.lost]).toEqual([4, [404]]);
  });

  it("keeps what an archived Channel refused, and saves it once the Channel is back", async () => {
    const server = new FakeServer();
    const editor = openEditor(server);
    server.failWith = new ApiRequestError(409, "channel_archived", "Archived.");
    editor.draw(shape("a"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(server.saves).toBe(1);
    expect(editor.statuses.at(-1)).toEqual({ kind: "refused", message: "Archived." });
    // What someone else drew just before still arrives.
    server.failWith = null;
    server.save([shape("b")]);
    server.failWith = new ApiRequestError(409, "channel_archived", "Archived.");
    editor.sync.versionAnnounced(server.version);
    await settle();
    expect([...editor.live()].sort()).toEqual(["a1", "b1"]);
    expect(editor.statuses.at(-1)?.kind).toBe("refused");
    server.failWith = null;
    editor.sync.restored();
    await settle();
    expect(server.elements.has("a")).toBe(true);
    expect(editor.statuses.at(-1)).toEqual({ kind: "saved" });
  });

  it("sends the last edits when it is closed", async () => {
    const server = new FakeServer();
    const editor = openEditor(server);
    editor.draw(shape("a"));
    editor.sync.stop();
    await settle();
    expect([server.saves, server.elements.has("a")]).toEqual([1, true]);
  });

  it("splits large drawings by count and by bytes, and sets aside a shape that is too large", () => {
    const many = Array.from({ length: 1_001 }, (_, index) => shape(`s${index}`));
    expect(toBatches(many).batches.map((batch) => batch.length)).toEqual([500, 500, 1]);
    const wide = Array.from({ length: 3 }, (_, index) =>
      shape(`w${index}`, 1, { text: "漢".repeat(200_000) }),
    );
    expect(toBatches(wide).batches.map((batch) => batch.length)).toEqual([1, 1, 1]);
    const huge = shape("h", 1, { text: "x".repeat(MAX_WHITEBOARD_ELEMENT_SIZE) });
    expect(toBatches([huge, shape("a")])).toEqual({ batches: [[shape("a")]], tooLarge: [huge] });
  });
});

describe("Whiteboard paths", () => {
  it("round-trips the list and one Whiteboard", () => {
    expect(parseAppRoute(channelWhiteboardsPath("general"))).toEqual({
      kind: "channel_whiteboards",
      slug: "general",
      whiteboardId: null,
    });
    expect(parseAppRoute(channelWhiteboardsPath("ops", "wbd_1"))).toMatchObject({
      kind: "channel_whiteboards",
      whiteboardId: "wbd_1",
    });
  });
});
