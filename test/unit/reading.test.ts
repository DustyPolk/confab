import { describe, expect, it } from "vitest";

import {
  hear,
  markUnreadFrom,
  mayMarkRead,
  NOTHING_READ,
  openAgain,
  readUpTo,
  sentSomething,
  type HeardReadState,
  type Reading,
} from "../../src/web/reading";

const state = (readRevision: number, readSequence: number, markedUnread = false): HeardReadState => ({
  readRevision,
  readSequence,
  markedUnread,
});

/** Opened, and read up to sequence 5 at revision 3. */
const READ: Reading = { ...hear(NOTHING_READ, state(3, 5)), opening: false };

/** A server that answers each request with the next state, and what it was asked. */
function reader(start: Reading, answers: Array<HeardReadState | (() => HeardReadState)>) {
  const asked: Array<number | null> = [];
  const box = { reading: start };
  return {
    asked,
    box,
    read: (sequence: number) =>
      readUpTo(sequence, {
        get: () => box.reading,
        set: (reading) => (box.reading = reading),
        ask: async (seenRevision) => {
          asked.push(seenRevision);
          const answer = answers.shift()!;
          return typeof answer === "function" ? answer() : answer;
        },
      }),
  };
}

describe("a place the Member has open", () => {
  it("follows newer states and ignores older ones", () => {
    expect(hear(READ, state(4, 7))).toMatchObject({ revision: 4, readSequence: 7, held: false });
    expect(hear(READ, state(2, 9, true))).toBe(READ);
    expect(hear(READ, state(3, 5))).toBe(READ);
  });

  it("is held, with the line in place, from the moment a Message is marked unread", () => {
    const marking = markUnreadFrom(READ, 4);
    expect(marking).toMatchObject({ held: true, marking: true, newAfter: 3, readSequence: 3 });
    expect(marking.visit).not.toBe(READ.visit);
    // A "read" sent just before is answered while the marking is on its way.
    expect(hear(marking, state(4, 6))).toMatchObject({ held: true, newAfter: 3, readSequence: 3 });
    expect(hear(marking, state(4, 3, true))).toMatchObject({ held: true, newAfter: 3, revision: 4 });
  });

  it("is held when another tab marks a Message unread, and let go when another tab reads it", () => {
    const held = hear(READ, state(4, 2, true));
    expect(held).toMatchObject({ held: true, newAfter: 2, opening: false });
    expect(hear(held, state(5, 6))).toMatchObject({ held: false, newAfter: null, readSequence: 6 });
  });

  it("keeps the line for the visit after opening it again, and no longer", () => {
    const again = openAgain(hear(READ, state(4, 2, true)));
    expect(again).toMatchObject({ held: false, opening: true, newAfter: 2 });
    expect(openAgain(again)).toMatchObject({ held: false, newAfter: null });
  });

  it("isn't held by the late answer to a marking when the Member opened it again meanwhile", () => {
    const again = openAgain(markUnreadFrom(READ, 4));
    expect(mayMarkRead(again)).toBe(false);
    const answered = { ...hear(again, state(4, 3, true)), marking: false };
    expect(answered).toMatchObject({ held: false, newAfter: 3, readSequence: 3, revision: 4 });
    expect(mayMarkRead(answered)).toBe(true);
    // Nor does the line come back for someone who sent something.
    expect(hear(sentSomething(markUnreadFrom(READ, 4)), state(4, 3, true))).toMatchObject({
      held: false,
      newAfter: null,
    });
  });

  it("isn't held by what was marked unread before the Member opened it", () => {
    expect(hear(NOTHING_READ, state(4, 2, true), true)).toMatchObject({ held: false, newAfter: 2 });
    expect(hear(NOTHING_READ, state(4, 2, true))).toMatchObject({ held: true });
  });

  it("counts as seen when the Member sends something", () => {
    expect(sentSomething(markUnreadFrom(READ, 4))).toMatchObject({ held: false, newAfter: null });
    expect(sentSomething(READ)).toBe(READ);
  });
});

describe("marking as read", () => {
  it("says the revision it saw, and is done when the server agrees", async () => {
    const server = reader({ ...READ, opening: true }, [state(4, 8)]);
    await server.read(8);
    expect(server.asked).toEqual([3]);
    expect(server.box.reading).toMatchObject({ revision: 4, readSequence: 8, opening: false });
  });

  it("gives up when something was marked unread since", async () => {
    const server = reader(READ, [state(4, 2, true)]);
    await server.read(8);
    expect(server.asked).toEqual([3]);
    expect(server.box.reading).toMatchObject({ held: true, newAfter: 2 });
  });

  it("asks once more when the Member opened it after that", async () => {
    const server = reader(openAgain(READ), [state(4, 2, true), state(5, 8)]);
    await server.read(8);
    expect(server.asked).toEqual([3, 4]);
    expect(server.box.reading).toMatchObject({ held: false, readSequence: 8, newAfter: 2 });
  });

  it("doesn't ask again when a Message was marked unread while it waited", async () => {
    const server = reader(openAgain(READ), [
      () => {
        server.box.reading = markUnreadFrom(server.box.reading, 4);
        return state(4, 2, true);
      },
    ]);
    await server.read(8);
    expect(server.asked).toEqual([3]);
    expect(server.box.reading.held).toBe(true);
  });
});
