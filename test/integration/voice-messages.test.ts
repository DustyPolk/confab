import { afterEach, describe, expect, it } from "vitest";

import type { AuthSessionResponse } from "../../src/shared/api";
import {
  attachmentPath,
  completeFirstRunSetup,
  createChannel,
  joinViaInvite,
  sendMessage,
  startApp,
  uploadAttachment,
  uploadPendingAttachment,
  type RunningApp,
} from "../harness";

let running: RunningApp | null = null;
afterEach(async () => {
  await running?.stop();
  running = null;
});

const bytes = Uint8Array.from({ length: 1000 }, (_, index) => index % 251);
const upload = { filename: "Voice message.webm", contentType: "audio/webm;codecs=opus", bytes };
const lasting = (duration: string) => ({ headers: { "x-confab-voice-duration": duration } });

describe("Voice messages", () => {
  it("keep their length, and play from any point for those who can open the Conversation", async () => {
    const app = (running = await startApp());
    const { client: admin } = await completeFirstRunSetup(app);
    const bob = await joinViaInvite(app, admin, { handle: "bob", email: "bob@example.test" });
    const { id: channelId } = (await createChannel(admin, { slug: "secret", visibility: "private" })).channel;

    const { attachment } = await uploadPendingAttachment(admin, { ...upload, ...lasting("4200") });
    expect(attachment).toMatchObject({ filename: "Voice message.webm", voiceDurationMs: 4200 });
    const { message } = await sendMessage(admin, channelId, { body: "", attachmentIds: [attachment.id] });
    expect(message.attachments).toEqual([attachment]);
    const file = await uploadPendingAttachment(admin, upload);
    expect(file.attachment).not.toHaveProperty("voiceDurationMs");

    const path = attachmentPath(attachment.id);
    const get = (range?: string, extra: Record<string, string> = {}) =>
      admin.get(path, { headers: { "sec-fetch-dest": "audio", ...(range === undefined ? {} : { range }), ...extra } });
    const whole = await get();
    expect([whole.status, whole.headers.get("accept-ranges"), whole.body.length]).toEqual([200, "bytes", 1000]);
    for (const [range, from, to] of [
      ["bytes=0-1", 0, 1],
      ["bytes=0-", 0, 999],
      ["bytes=600-5000", 600, 999],
      ["bytes=-10", 990, 999],
      ["bytes=999-999", 999, 999],
    ] as const) {
      const part = await get(range);
      expect(part.status, range).toBe(206);
      expect(part.headers.get("content-range"), range).toBe(`bytes ${from}-${to}/1000`);
      expect(part.headers.get("content-length"), range).toBe(String(to - from + 1));
      expect(part.headers.get("content-security-policy"), range).toContain("sandbox");
      expect(part.headers.get("cache-control"), range).toBe("private, no-store");
      expect(Buffer.from(part.body).equals(Buffer.from(bytes.slice(from, to + 1))), range).toBe(true);
    }
    for (const range of ["bytes=1000-", "bytes=-0"]) {
      const refused = await get(range);
      expect([refused.status, refused.headers.get("content-range")], range).toEqual([416, "bytes */1000"]);
    }
    for (const range of ["bytes=5-2", "bytes=0-1,4-5", "items=0-1", "bytes=-"]) {
      expect((await get(range)).status, range).toBe(200);
    }
    expect((await get("bytes=0-1", { "if-range": '"old"' })).status).toBe(200);

    // A part is as private as the whole, and tells nothing about the size.
    for (const range of ["bytes=0-1", "bytes=5000-"]) {
      const hidden = await bob.client.get(path, { headers: { range } });
      const unknown = await bob.client.get(attachmentPath("att_none"), { headers: { range } });
      expect([hidden.status, hidden.bodyText]).toEqual([404, unknown.bodyText]);
      expect(hidden.headers.get("content-range")).toBeNull();
    }
    expect((bob.response.json<AuthSessionResponse>()).user.handle).toBe("bob");
  });

  it("refuses a length that can't be, and one on a file that isn't audio", async () => {
    const app = (running = await startApp());
    const { client } = await completeFirstRunSetup(app);
    for (const duration of ["0", "-1", "1.5", "300001", "1e3", "long", "99999999999"]) {
      const response = await uploadAttachment(client, { ...upload, ...lasting(duration) });
      expect(response.status, duration).toBe(400);
      expect(response.json(), duration).toMatchObject({ error: { code: "invalid_voice_duration" } });
    }
    expect((await uploadAttachment(client, { ...upload, contentType: "text/html", ...lasting("5") })).status).toBe(400);
    expect((await uploadAttachment(client, { ...upload, ...lasting("300000") })).status).toBe(201);
  });
});
