/** Custom emoji through the real app: adding, serving, removing, and who hears about it. */
import { randomBytes } from "node:crypto";
import http from "node:http";
import { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";

import { afterAll, beforeAll, expect, it } from "vitest";

import type {
  ApiErrorBody,
  AuthSessionResponse,
  CustomEmoji,
  CustomEmojiListResponse,
  CustomEmojiResponse,
  OpeningResponse,
  SearchResponse,
} from "../../src/shared/api";
import { CUSTOM_EMOJI_MAX_BYTES, CUSTOM_EMOJI_MAX_COUNT } from "../../src/shared/custom-emoji";
import {
  addReaction,
  completeFirstRunSetup,
  connectRealtime,
  gifBytes,
  joinViaInvite,
  minimalPngBytes,
  pollUntil,
  realtimeEventsOfType,
  sendMessage,
  startApp,
  waitForRealtimeEvent,
  type HttpClient,
  type RunningApp,
} from "../harness";
import { findDataDirBytes, SHORT_DELETE_GRACE_ENV, waitForDataDirBytesGone } from "./data-dir";
import { workspaceSqlitePath } from "./workspace-db";

const PATH = "/api/custom-emoji";
let app: RunningApp;
let admin: HttpClient;
let bob: HttpClient;
let carol: HttpClient;
let bobId: string;
let generalId: string;

beforeAll(async () => {
  app = await startApp({
    env: { ...SHORT_DELETE_GRACE_ENV, CUSTOM_EMOJI_WRITE_RATE_LIMIT_MAX: "100" },
  });
  const setup = await completeFirstRunSetup(app);
  admin = setup.client;
  generalId = setup.response.json<AuthSessionResponse>().generalChannel.id;
  const joined = await joinViaInvite(app, admin, { displayName: "Bob" });
  bob = joined.client;
  bobId = joined.response.json<AuthSessionResponse>().user.id;
  carol = (await joinViaInvite(app, admin)).client;
}, 60_000);

afterAll(async () => {
  await app?.stop();
});

const gif = (comment = "") => gifBytes({ comment });
const post = (client: HttpClient, name: string, body: Uint8Array | string = gif()) =>
  client.post(`${PATH}?name=${encodeURIComponent(name)}`, { body, headers: { "content-type": "image/png" } });
const add = async (client: HttpClient, name: string, body = gif()): Promise<CustomEmoji> => {
  const response = await post(client, name, body);
  expect(response.status, response.bodyText).toBe(201);
  return response.json<CustomEmojiResponse>().customEmoji;
};
const list = async (client: HttpClient) =>
  (await client.get(PATH)).json<CustomEmojiListResponse>().customEmoji;

it("is there for everyone at once, served in a sandbox, and gone when removed", async () => {
  const socket = await connectRealtime(app, carol);
  const bytes = gif("EMOJI_CANARY_1");
  const parrot = await add(bob, "party_parrot", bytes);
  expect(parrot).toEqual({
    id: expect.any(String),
    name: "party_parrot",
    addedBy: { id: bobId, displayName: "Bob" },
  });
  expect((await waitForRealtimeEvent(socket, "custom-emoji.added")).payload).toEqual({ customEmoji: parrot });
  expect(await list(carol)).toEqual([parrot]);

  const picture = await carol.get(`${PATH}/${parrot.id}`);
  expect(picture.status).toBe(200);
  expect(new Uint8Array(picture.body)).toEqual(bytes);
  // The bytes decide the type, not what the upload claimed.
  expect(picture.headers.get("content-type")).toBe("image/gif");
  expect(picture.headers.get("content-security-policy")).toContain("sandbox");
  expect(picture.headers.get("x-content-type-options")).toBe("nosniff");
  expect(picture.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
  for (const path of [PATH, `${PATH}/${parrot.id}`]) {
    expect((await app.client().get(path)).status).toBe(401);
  }

  const refused = await carol.delete(`${PATH}/${parrot.id}`);
  expect([refused.status, refused.json<ApiErrorBody>().error.code]).toEqual([
    403,
    "custom_emoji_remove_forbidden",
  ]);
  expect((await admin.delete(`${PATH}/${parrot.id}`)).status).toBe(200);
  expect((await waitForRealtimeEvent(socket, "custom-emoji.removed")).payload).toEqual({ id: parrot.id });
  expect((await carol.get(`${PATH}/${parrot.id}`)).status).toBe(404);
  expect((await bob.delete(`${PATH}/${parrot.id}`)).status).toBe(404);
  await waitForDataDirBytesGone(app.dataDir, ["EMOJI_CANARY_1"]);
});

it("refuses what it can't take, and says why", async () => {
  const code = async (response: Promise<{ status: number; json<T>(): T }>) => {
    const { status, json } = await response.then((answer) => ({
      status: answer.status,
      json: answer.json<ApiErrorBody>(),
    }));
    return [status, json.error.code];
  };
  await add(bob, "taken");
  expect(await code(post(carol, "taken"))).toEqual([409, "custom_emoji_name_taken"]);
  expect(await code(post(bob, "Not a name"))).toEqual([422, "validation_failed"]);
  expect(await code(bob.post(PATH, { body: gif() }))).toEqual([422, "validation_failed"]);
  expect(await code(post(bob, "empty", new Uint8Array()))).toEqual([400, "empty_custom_emoji"]);
  expect(await code(post(bob, "vector", "<svg xmlns='http://www.w3.org/2000/svg'/>"))).toEqual([
    422,
    "invalid_custom_emoji_image",
  ]);
  // Few bytes, and too many pixels for the browsers of everyone who would see it.
  const enormous = minimalPngBytes();
  new DataView(enormous.buffer).setUint32(16, 50_000);
  for (const bytes of [enormous, gifBytes({ width: 1025 }), new TextEncoder().encode("GIF89a")]) {
    const answer = await post(bob, "enormous", bytes);
    expect([answer.status, answer.json<ApiErrorBody>().error]).toEqual([
      422,
      {
        code: "invalid_custom_emoji_image",
        message: "Use a picture that is at most 1024 pixels wide and high.",
      },
    ]);
  }
  const large = new Uint8Array(CUSTOM_EMOJI_MAX_BYTES + 1);
  large.set(minimalPngBytes());
  expect(await code(post(bob, "large", large))).toEqual([413, "custom_emoji_too_large"]);
  // The largest one there may be is taken.
  await add(bob, "largest", large.slice(0, -1));
  expect((await list(bob)).map(({ name }) => name)).toEqual(["largest", "taken"]);
});

it("gives a name to one of two who send it at the same moment", async () => {
  const answers = await Promise.all([post(bob, "race"), post(carol, "race")]);
  expect(answers.map(({ status }) => status).sort()).toEqual([201, 409]);
  expect((await list(bob)).filter(({ name }) => name === "race")).toHaveLength(1);
});

it("refuses a declared size before the body arrives, and keeps nothing of an upload that breaks off", async () => {
  const send = (name: string, length: number, body: Uint8Array) => {
    const request = http.request(`${app.baseUrl}${PATH}?name=${name}`, {
      method: "POST",
      headers: {
        origin: app.baseUrl,
        cookie: bob.jar.headerValue(),
        "content-type": "image/gif",
        "content-length": length,
      },
    });
    request.on("error", () => {});
    request.write(body);
    return request;
  };
  // Never ends its body, so an answer can only have come before it.
  const status = await new Promise((resolve, reject) => {
    const request = send("huge", CUSTOM_EMOJI_MAX_BYTES + 1, gif());
    request.on("error", reject);
    request.on("response", (response) => {
      resolve(response.statusCode);
      request.destroy();
    });
  });
  expect(status).toBe(413);

  const broken = send("broken", 1000, gif("EMOJI_CANARY_2"));
  await pollUntil(async () => (await pendingCount()) === 1 || undefined);
  broken.destroy();
  await pollUntil(async () => (await pendingCount()) === 0 || undefined);
  expect(findDataDirBytes(app.dataDir, "EMOJI_CANARY_2")).toBe(false);
  expect((await list(bob)).some(({ name }) => name === "broken")).toBe(false);
});

it("can be a Reaction while it exists, and shows as its name afterwards", async () => {
  const { message } = await sendMessage(admin, generalId, { body: "Nice" });
  const reactions = `/api/messages/${message.id}/reactions`;
  const unknown = await bob.post(reactions, { json: { emoji: ":wave_hi:" } });
  expect([unknown.status, unknown.json<ApiErrorBody>().error.fields]).toEqual([
    422,
    { emoji: "No Custom emoji has this name." },
  ]);
  const wave = await add(bob, "wave_hi");
  await addReaction(bob, message.id, ":wave_hi:");
  await bob.delete(`${PATH}/${wave.id}`);
  const after = await carol.post(reactions, { json: { emoji: ":wave_hi:" } });
  expect(after.status).toBe(422);
  const own = await bob.delete(`${reactions}/${encodeURIComponent(":wave_hi:")}`);
  expect([own.status, own.json<{ message: { reactions: unknown[] } }>().message.reactions]).toEqual([200, []]);
});

it("comes with the opening answer, which stays small with all 500", async () => {
  const full = await startApp({
    env: { CUSTOM_EMOJI_WRITE_RATE_LIMIT_MAX: "1000" },
  });
  try {
    const { client } = await completeFirstRunSetup(full, { displayName: "Ada Lovelace-Byron" });
    const opening = async () => {
      const text = (await client.get("/api/opening")).bodyText;
      const { opened } = JSON.parse(text) as OpeningResponse;
      return { count: opened!.customEmoji.customEmoji.length, bytes: text.length, sent: gzipSync(text).length };
    };
    const before = await opening();
    for (let index = 0; index < CUSTOM_EMOJI_MAX_COUNT; index += 1) {
      // As long as names may be, and as different as they get.
      await add(client, `e${randomBytes(20).toString("hex").slice(0, 29)}`);
    }
    const after = await opening();
    expect([before.count, after.count]).toEqual([0, CUSTOM_EMOJI_MAX_COUNT]);
    expect(after.bytes - before.bytes).toBeLessThan(100_000);
    expect(after.sent - before.sent).toBeLessThan(35_000);
    expect((await post(client, "one_more")).status).toBe(409);
  } finally {
    await full.stop();
  }
}, 60_000);

it("is text in a Message: as it was typed, and found by its name", async () => {
  await add(bob, "wombat_dance");
  const body = "Friday :wombat_dance: and `:wombat_dance:`";
  const { message } = await sendMessage(bob, generalId, { body });
  expect(message.body).toBe(body);
  for (const query of ["wombat_dance", ":wombat_dance:", "wombat"]) {
    const found = (await carol.get(`/api/search?q=${encodeURIComponent(query)}`)).json<SearchResponse>();
    expect(JSON.stringify(found), query).toContain(message.id);
  }
});

/** How many uploads the server has reserved and not finished. */
async function pendingCount(): Promise<number> {
  const db = new DatabaseSync(await workspaceSqlitePath(app.dataDir), { readOnly: true });
  try {
    return Number(db.prepare("SELECT COUNT(*) AS count FROM pending_avatars").get()!.count);
  } finally {
    db.close();
  }
}
