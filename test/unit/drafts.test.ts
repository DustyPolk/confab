import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDrafts, type Drafts } from "../../src/web/drafts";
import type { SavedDraft } from "../../src/web/saved-copy";

const main = (conversationId: string) => ({ conversationId, threadRootId: null });
const thread = (conversationId: string) => ({ conversationId, threadRootId: "root" });

describe("Drafts", () => {
  let saved: SavedDraft[];
  let drafts: Drafts;

  beforeEach(() => {
    vi.useFakeTimers();
    saved = [];
    drafts = createDrafts({
      saved: [{ ...main("old"), body: "from before" }],
      onSave: (draft) => saved.push(draft),
    });
    drafts.startSaving();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps the text of each Conversation and each Thread apart", () => {
    drafts.set(main("a"), "to all");
    drafts.set(thread("a"), "reply");
    expect(drafts.get(main("a"))).toBe("to all");
    expect(drafts.get(thread("a"))).toBe("reply");
    expect(drafts.get(main("old"))).toBe("from before");
    expect(drafts.get(main("b"))).toBe("");
  });

  it("saves only after a pause in typing, and only what was typed last", () => {
    drafts.set(main("a"), "h");
    vi.advanceTimersByTime(400);
    drafts.set(main("a"), "he");
    vi.advanceTimersByTime(400);
    expect(saved).toEqual([]);
    vi.advanceTimersByTime(100);
    expect(saved).toEqual([{ ...main("a"), body: "he" }]);
  });

  it("removes a Draft at once when it was sent or emptied", () => {
    drafts.set(main("old"), "  \n");
    expect(saved).toEqual([{ ...main("old"), body: "" }]);
    expect(drafts.has("old")).toBe(false);
  });

  it("saves nothing before the server said who is signed in, then what was typed meanwhile", () => {
    const early = createDrafts({ onSave: (draft) => saved.push(draft) });
    early.set(main("a"), "early");
    vi.advanceTimersByTime(1_000);
    expect(saved).toEqual([]);
    early.startSaving();
    expect(saved).toEqual([{ ...main("a"), body: "early" }]);
  });

  it("tells only when a Conversation's own Draft comes or goes", () => {
    const listener = vi.fn();
    drafts.subscribe(listener);
    drafts.set(thread("a"), "reply");
    expect(listener).toHaveBeenCalledTimes(0);
    expect(drafts.has("a")).toBe(false);
    drafts.set(main("a"), "h");
    drafts.set(main("a"), "he");
    expect(listener).toHaveBeenCalledTimes(1);
    drafts.set(main("a"), "");
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("takes over what another tab saved, but not over what was just typed here", () => {
    const listener = vi.fn();
    drafts.subscribe(listener);
    const sentElsewhere = { ...main("old"), body: "" };
    drafts.take(sentElsewhere);
    expect(drafts.has("old")).toBe(false);
    expect(listener).toHaveBeenCalledWith(sentElsewhere);
    drafts.set(main("a"), "typed here");
    drafts.take({ ...main("a"), body: "older" });
    expect(drafts.get(main("a"))).toBe("typed here");
    vi.advanceTimersByTime(1_000);
    expect(saved).toEqual([{ ...main("a"), body: "typed here" }]);
  });

  it("removes what was sent, unless other text was written since", () => {
    const listener = vi.fn();
    drafts.set(thread("a"), "tomorrow");
    drafts.subscribe(listener);
    drafts.clearSent(thread("a"), "tomorrow");
    expect(drafts.get(thread("a"))).toBe("");
    expect(listener).toHaveBeenCalledWith({ ...thread("a"), body: "" });
    drafts.set(thread("a"), "something new");
    drafts.clearSent(thread("a"), "tomorrow");
    expect(drafts.get(thread("a"))).toBe("something new");
  });

  it("forgets an unanswered try to schedule a Draft once that Draft is gone, also when another tab emptied it", () => {
    const tryOf = (clientMessageId: string) =>
      ({ conversationId: "a", rootMessageId: null, body: "again", sendAt: "2030-01-01T09:00:00.000Z", clientMessageId });
    const endings: (() => void)[] = [
      () => drafts.set(main("a"), " "),
      () => drafts.clearSent(main("a"), "again"),
      () => drafts.take({ ...main("a"), body: "" }),
      () => drafts.drop("a"),
    ];
    for (const end of endings) {
      drafts.set(main("a"), "again");
      drafts.save();
      drafts.startTry(main("a"), tryOf("first"));
      expect(drafts.unansweredTry(main("a"))?.clientMessageId).toBe("first");
      expect(drafts.unansweredTry(thread("a"))).toBeUndefined();
      end();
      expect(drafts.unansweredTry(main("a"))).toBeUndefined();
    }

    const [first, second] = [tryOf("first"), tryOf("second")];
    drafts.startTry(main("a"), first);
    drafts.startTry(main("a"), second);
    drafts.endTry(main("a"), first);
    expect(drafts.unansweredTry(main("a"))).toBe(second);
    drafts.endTry(main("a"), second);
    expect(drafts.unansweredTry(main("a"))).toBeUndefined();
  });

  it("lets go of a Conversation that the Member lost, without saving what waited", () => {
    drafts.set(main("a"), "one");
    drafts.set(thread("a"), "two");
    drafts.set(main("b"), "three");
    drafts.drop("a");
    vi.advanceTimersByTime(1_000);
    expect(drafts.get(thread("a"))).toBe("");
    expect(saved).toEqual([{ ...main("b"), body: "three" }]);
    drafts.keepOnly(new Set(["b"]));
    expect(drafts.has("old")).toBe(false);
    expect(drafts.has("b")).toBe(true);
  });
});
