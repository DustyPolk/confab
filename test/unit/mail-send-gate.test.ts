import { describe, expect, it } from "vitest";

import { ABANDONED_CONNECT_HOLD_MS, createSendGate, MAX_CONCURRENT_SENDS, sendGate } from "../../src/worker/mail/send-gate";

describe("send gate", () => {
  it("hands out at most `limit` slots and frees one when it is released", () => {
    const gate = createSendGate(2);
    const first = gate.tryAcquire();
    const second = gate.tryAcquire();
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(gate.tryAcquire()).toBeNull();
    expect(gate.hasCapacity()).toBe(false);
    expect(gate.inFlight).toBe(2);

    first?.release();
    expect(gate.hasCapacity()).toBe(true);
    expect(gate.tryAcquire()).not.toBeNull();
    expect(gate.tryAcquire()).toBeNull();
  });

  it("frees a slot once however many times it is released", () => {
    const gate = createSendGate(1);
    const slot = gate.tryAcquire();
    slot?.release();
    slot?.release();
    const next = gate.tryAcquire();
    expect(next).not.toBeNull();
    slot?.release();
    expect(gate.tryAcquire()).toBeNull();
  });

  it("keeps a slot until the delayed release time, with no timer involved", () => {
    let now = 1_000_000;
    const gate = createSendGate(1, () => now);
    const slot = gate.tryAcquire();
    slot?.releaseAfter(ABANDONED_CONNECT_HOLD_MS);
    now += ABANDONED_CONNECT_HOLD_MS - 1;
    expect(gate.tryAcquire()).toBeNull();
    expect(gate.inFlight).toBe(1);
    now += 1;
    expect(gate.hasCapacity()).toBe(true);
    expect(gate.tryAcquire()).not.toBeNull();
  });

  it("holds the isolate-wide gate to a small fixed cap", () => {
    expect(MAX_CONCURRENT_SENDS).toBe(8);
    expect(sendGate.inFlight).toBe(0);
  });
});
