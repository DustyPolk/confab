import { afterEach, describe, expect, it } from "vitest";

import {
  attachmentPath,
  completeFirstRunSetup,
  createChannel,
  joinViaInvite,
  minimalWebpBytes,
  sendMessage,
  startApp,
  tinyPngBytes,
  uploadPendingAttachment,
  type HttpClient,
  type RunningApp,
} from "../harness";
import { assertAttachmentSummary } from "../harness/contracts";

let running: RunningApp | null = null;
afterEach(async () => {
  await running?.stop();
  running = null;
});

const photo = { filename: "photo.png", contentType: "image/png", bytes: tinyPngBytes() };
const previewPath = (id: string) => `${attachmentPath(id)}/preview`;
const put = (client: HttpClient, id: string, body: Uint8Array = minimalWebpBytes()) =>
  client.put(previewPath(id), { body, headers: { "content-type": "text/html" } });

describe("Previews of photos", () => {
  it("are kept with the photo, and seen by exactly those who may open it", async () => {
    const app = (running = await startApp());
    const { client: admin } = await completeFirstRunSetup(app);
    const bob = await joinViaInvite(app, admin, { handle: "bob", email: "bob@example.test" });
    const { id: channelId } = (await createChannel(bob.client, { slug: "secret", visibility: "private" })).channel;
    const { attachment } = await uploadPendingAttachment(bob.client, photo);
    expect(attachment).not.toHaveProperty("preview");

    const missing = await admin.get(previewPath("att_unknown"));
    expect(missing.status).toBe(404);
    // Only the uploader can add one, and it can't be seen before the photo is sent.
    expect((await put(admin, attachment.id)).bodyText).toBe(missing.bodyText);
    const added = await put(bob.client, attachment.id);
    expect(added.status, added.bodyText).toBe(201);
    const withPreview = assertAttachmentSummary(added, added.json<{ attachment: unknown }>().attachment);
    expect(withPreview).toEqual({ ...attachment, preview: { width: 1, height: 1 } });
    expect((await bob.client.get(previewPath(attachment.id))).status).toBe(404);
    expect((await put(bob.client, attachment.id)).status).toBe(404);

    const { message } = await sendMessage(bob.client, channelId, { body: "", attachmentIds: [attachment.id] });
    expect(message.attachments).toEqual([withPreview]);
    const seen = await bob.client.get(previewPath(attachment.id));
    expect(seen.status).toBe(200);
    expect(Buffer.from(seen.body).equals(Buffer.from(minimalWebpBytes()))).toBe(true);
    // By its bytes, and not by what the request said.
    expect(seen.headers.get("content-type")).toBe("image/webp");
    expect(seen.headers.get("content-security-policy")).toContain("sandbox");
    expect(seen.headers.get("cache-control")).toBe("private, no-store");
    expect((await bob.client.get(previewPath(attachment.id), { headers: { "sec-fetch-dest": "script" } })).status).toBe(404);
    expect((await admin.get(previewPath(attachment.id))).bodyText).toBe(missing.bodyText);

    // The file itself stays what it was.
    const file = await bob.client.get(attachmentPath(attachment.id));
    expect(Buffer.from(file.body).equals(Buffer.from(photo.bytes))).toBe(true);

    expect((await bob.client.delete(`/api/messages/${message.id}`)).status).toBe(200);
    expect((await bob.client.get(previewPath(attachment.id))).status).toBe(404);
  });

  it("are refused when they are too late, too large, not a picture, or not for a photo", async () => {
    const app = (running = await startApp());
    const { client, generalChannel } = await completeFirstRunSetup(app).then((setup) => ({
      client: setup.client,
      generalChannel: setup.response.json<{ generalChannel: { id: string } }>().generalChannel,
    }));
    const { attachment } = await uploadPendingAttachment(client, photo);
    for (const [body, status, code] of [
      [new Uint8Array(), 400, "empty_attachment_preview"],
      [new Uint8Array(256 * 1024 + 1), 413, "attachment_preview_too_large"],
      [new TextEncoder().encode("<svg onload=alert(1)>"), 422, "invalid_attachment_preview_image"],
    ] as const) {
      const refused = await put(client, attachment.id, body);
      expect([refused.status, refused.json<{ error: { code: string } }>().error.code]).toEqual([status, code]);
    }
    const text = await uploadPendingAttachment(client, { ...photo, filename: "a.txt", contentType: "text/plain" });
    expect((await put(client, text.attachment.id)).status).toBe(404);

    // Two at once: one is kept.
    const answers = await Promise.all([put(client, attachment.id), put(client, attachment.id)]);
    expect(answers.map(({ status }) => status).sort()).toEqual([201, 404]);

    const late = await uploadPendingAttachment(client, photo);
    await sendMessage(client, generalChannel.id, { body: "", attachmentIds: [late.attachment.id] });
    expect((await put(client, late.attachment.id)).status).toBe(404);
  });
});
