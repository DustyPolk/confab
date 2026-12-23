/** Quiet hours and Pause through the real app: whose they are, and that nobody else can see them. */
import { afterAll, beforeAll, expect, it } from "vitest";

import type { AuthSessionResponse } from "../../src/shared/api";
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

const QUIET = "/api/auth/me/quiet-hours";
const PAUSE = "/api/auth/me/pause";
const OWN = "/api/auth/me/alert-settings";
/** One that nothing else in an answer could contain. */
const TIME_ZONE = "Antarctica/Troll";
const quietHours = { start: "22:15", end: "07:45", days: [1, 5], timeZone: TIME_ZONE };
const NONE = { quietHours: null, pausedUntil: null, alertsOnUntil: null };
const soon = () => new Date(Date.now() + 3_600_000).toISOString();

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

it("reaches the Member's own tabs, and nobody else, Admins included", async () => {
  const [bobs, admins] = [await connectRealtime(app, bob), await connectRealtime(app, admin)];
  const until = soon();
  const set = await bob.put(QUIET, { json: quietHours });
  expect([set.status, set.json()]).toEqual([200, { alertSettings: { ...NONE, quietHours } }]);
  const paused = await bob.put(PAUSE, { json: { until } });
  const alertSettings = { ...NONE, quietHours, pausedUntil: until };
  expect([paused.status, paused.json()]).toEqual([200, { alertSettings }]);
  await waitForRealtimeEvent(bobs, "alert-settings.updated", ({ payload }) =>
    payload.alertSettings.pausedUntil === until,
  );
  expect((await bob.get(OWN)).json()).toEqual({ alertSettings });
  expect((await bob.get("/api/opening")).json()).toMatchObject({
    opened: { alertSettings: { alertSettings } },
  });

  // A change of Bob's name reaches the Admin after everything above would have.
  await bob.patch("/api/auth/me", { json: { displayName: "Bobby" } });
  await waitForRealtimeEvent(admins, "user.updated");
  expect(realtimeEventsOfType(admins, "alert-settings.updated")).toEqual([]);
  for (const path of [
    OWN,
    "/api/opening",
    "/api/auth/me",
    "/api/members",
    "/api/admin/members",
    "/api/conversations",
    "/api/custom-statuses",
  ]) {
    const answer = await admin.get(path);
    expect([path, answer.status]).toEqual([path, 200]);
    expect(answer.text).not.toContain(TIME_ZONE);
    expect(answer.text).not.toContain(until);
  }

  expect((await bob.delete(PAUSE)).json()).toMatchObject({ alertSettings: { pausedUntil: null } });
  expect((await bob.delete(QUIET)).json()).toEqual({ alertSettings: NONE });
  await Promise.all([bobs.close(), admins.close()]);
});

it("refuses bad input, someone else's, and people who aren't signed in", async () => {
  for (const [path, json] of [
    [QUIET, {}],
    [QUIET, { ...quietHours, timeZone: "Mars/Olympus" }],
    [QUIET, { ...quietHours, end: quietHours.start }],
    [QUIET, { ...quietHours, userId: bobId }],
    [PAUSE, {}],
    [PAUSE, { until: "2020-01-01T00:00:00.000Z" }],
    [PAUSE, { until: soon(), userId: bobId }],
  ] as const) {
    expect([path, (await admin.put(path, { json })).status]).toEqual([path, 422]);
  }
  const anyone = app.client();
  for (const answer of [
    await anyone.get(OWN),
    await anyone.put(QUIET, { json: quietHours }),
    await anyone.delete(QUIET),
    await anyone.put(PAUSE, { json: { until: soon() } }),
    await anyone.delete(PAUSE),
  ]) {
    expect(answer.status).toBe(401);
  }
  expect((await admin.get(OWN)).json()).toEqual({ alertSettings: NONE });
});
