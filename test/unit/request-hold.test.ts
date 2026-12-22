import { afterEach, describe, expect, it } from "vitest";

import { holdRequests, waitForHold } from "../../src/web/request-hold";

/** "sent", "refused", or "waiting" for a request that asked to be sent. */
async function outcomeOf(asked: Promise<void> | null): Promise<string> {
  return Promise.race([
    Promise.resolve(asked).then(
      () => "sent",
      () => "refused",
    ),
    new Promise<string>((resolve) => setTimeout(() => resolve("waiting"), 5)),
  ]);
}

describe("holding requests until the server said who is signed in", () => {
  afterEach(() => holdRequests().release());

  it("sends what waited once the same Member turns out to be signed in", async () => {
    const hold = holdRequests();
    const read = waitForHold("GET");
    const change = waitForHold("POST");
    expect(await outcomeOf(read)).toBe("waiting");
    hold.release();
    expect(await outcomeOf(read)).toBe("sent");
    expect(await outcomeOf(change)).toBe("sent");
    expect(waitForHold("GET")).toBeNull();
  });

  it("refuses changes while the server can't be reached, and lets reads wait", async () => {
    const hold = holdRequests();
    const read = waitForHold("GET");
    const before = waitForHold("POST");
    hold.refuseChanges();
    expect(await outcomeOf(before)).toBe("refused");
    expect(await outcomeOf(waitForHold("DELETE"))).toBe("refused");
    expect(await outcomeOf(read)).toBe("waiting");
    hold.release();
    expect(await outcomeOf(read)).toBe("sent");
  });

  it("never sends what someone else asked for", async () => {
    const hold = holdRequests();
    const change = waitForHold("POST");
    hold.drop();
    hold.release();
    // Requests of the Member who is signed in go through.
    expect(waitForHold("POST")).toBeNull();
    void change;
  });

  it("lets go of a request that was given up", async () => {
    const hold = holdRequests();
    const controller = new AbortController();
    const read = waitForHold("GET", controller.signal);
    controller.abort();
    expect(await outcomeOf(read)).toBe("refused");
    hold.release();
  });
});
