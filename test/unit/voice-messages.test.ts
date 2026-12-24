import { describe, expect, it } from "vitest";

import { resolveByteRange, resolveVoiceDuration, VOICE_MESSAGE_MAX_MS } from "../../src/shared/attachments";
import { audioTime } from "../../src/web/audio-time";

describe("voice messages", () => {
  it.each([
    [null, null],
    ["bytes=0-1", { offset: 0, length: 2 }],
    [" bytes=0- ", { offset: 0, length: 100 }],
    ["bytes=99-", { offset: 99, length: 1 }],
    ["bytes=100-", "unsatisfiable"],
    ["bytes=-30", { offset: 70, length: 30 }],
    ["bytes=-300", { offset: 0, length: 100 }],
    ["bytes=-0", "unsatisfiable"],
    ["bytes=50-9999", { offset: 50, length: 50 }],
    ["bytes=5-4", null],
    ["bytes=-", null],
    ["bytes=0-1,5-6", null],
    ["bytes=0-1e2", null],
    ["lines=0-1", null],
  ])("reads the range %s", (header, expected) => {
    expect(resolveByteRange(header, 100)).toEqual(expected);
  });

  it("takes a length only for audio, up to five minutes", () => {
    expect(resolveVoiceDuration(null, "text/plain")).toEqual({ ok: true, value: null });
    expect(resolveVoiceDuration(String(VOICE_MESSAGE_MAX_MS), "audio/mp4")).toEqual({ ok: true, value: VOICE_MESSAGE_MAX_MS });
    expect(resolveVoiceDuration(String(VOICE_MESSAGE_MAX_MS + 1), "audio/mp4").ok).toBe(false);
    expect(resolveVoiceDuration("5", "image/png").ok).toBe(false);
  });

  it("shows a time", () => {
    expect([0, 999, 61_000, 300_000].map(audioTime)).toEqual(["0:00", "0:00", "1:01", "5:00"]);
  });
});
