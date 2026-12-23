/** Custom statuses through the real app: whose one can change, and who hears about it. */
import { afterAll, beforeAll, expect, it } from "vitest";

import type { AuthSessionResponse, CustomStatusListResponse } from "../../src/shared/api";
import {
  completeFirstRunSetup,
  connectRealtime,
  joinViaInvite,
  realtimeEventsOfType,
  startApp,
  waitForRealtimeEvent,
  type HttpClient,
  type RunningApp,
} from "../harness";

const PATH = "/api/auth/me/custom-status";
let app: RunningApp;
let admin: HttpClient;
let bob: HttpClient;
let bobId: string;

beforeAll(async () => {
  app = await startApp();
  admin = (await completeFirstRunSetup(app)).client;
  const joined = await joinViaInvite(app, admin);
  bob = joined.client;
  bobId = joined.response.json<AuthSessionResponse>().user.id;
}, 60_000);

afterAll(async () => {
  await app?.stop();
});

const everyones = async (client: HttpClient) =>
  (await client.get("/api/custom-statuses")).json<CustomStatusListResponse>().customStatuses;

it("is set, kept through a change of name, and cleared, for every open tab", async () => {
  const socket = await connectRealtime(app, admin);
  const heard = () =>
    realtimeEventsOfType(socket, "user.updated").map(({ payload }) => payload.user);
  const next = async (count: number) => {
    await waitForRealtimeEvent(socket, "user.updated", () => heard().length >= count);
    return heard().at(-1)!;
  };

  const customStatus = { emoji: "🌴", text: "On vacation", endsAt: new Date(Date.now() + 60_000).toISOString() };
  const set = await bob.put(PATH, { json: customStatus });
  expect([set.status, set.json()]).toEqual([200, { customStatus }]);
  expect(await everyones(admin)).toEqual([{ userId: bobId, customStatus }]);
  expect(await next(1)).toMatchObject({ id: bobId, customStatus });

  expect((await bob.patch("/api/auth/me", { json: { displayName: "Bobby" } })).status).toBe(200);
  expect(await next(2)).toMatchObject({ displayName: "Bobby", customStatus });

  const cleared = await bob.delete(PATH);
  expect([cleared.status, cleared.json()]).toEqual([200, { customStatus: null }]);
  expect(await next(3)).not.toHaveProperty("customStatus");
  expect(await everyones(admin)).toEqual([]);

  // Deactivating takes it away for everyone too, and coming back doesn't bring it back.
  await bob.put(PATH, { json: { text: "Away" } });
  await next(4);
  const change = (status: string) => admin.patch(`/api/admin/members/${bobId}`, { json: { status } });
  expect((await change("deactivated")).status).toBe(200);
  expect(await next(5)).not.toHaveProperty("customStatus");
  expect((await change("active")).status).toBe(200);
  expect(await everyones(admin)).toEqual([]);
  await socket.close();
});

it("refuses bad input, someone else's, and people who aren't signed in", async () => {
  const past = await admin.put(PATH, { json: { text: "x", endsAt: "2020-01-01T00:00:00.000Z" } });
  expect(past.status).toBe(422);
  expect((await admin.put(PATH, { json: { text: "x", userId: bobId } })).status).toBe(422);
  expect((await admin.put(PATH, { json: {} })).status).toBe(422);
  const anyone = app.client();
  for (const answer of [
    await anyone.get("/api/custom-statuses"),
    await anyone.put(PATH, { json: { text: "x" } }),
    await anyone.delete(PATH),
  ]) {
    expect(answer.status).toBe(401);
  }
  expect(await everyones(admin)).toEqual([]);
});
