import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  completeFirstRunSetup,
  connectWebSocket,
  createChannel,
  createPasswordReset,
  joinViaInvite,
  realtimeEventsOfType,
  sendDirectMessage,
  sendMessage,
  sendReply,
  startApp,
  waitForRealtimeEvent,
  type AppWebSocket,
  type HttpClient,
  type RunningApp,
} from "../harness";
import type { AuthSessionResponse, OpeningResponse } from "../../src/shared/api";

/** The one answer that opens Confab: what it holds, for whom, and that nothing after it is missed. */

const PATH = "/api/opening";

interface Actor {
  readonly client: HttpClient;
  readonly id: string;
}

const open = async (client: HttpClient, at?: string): Promise<OpeningResponse> => {
  const response = await client.get(at === undefined ? PATH : `${PATH}?at=${encodeURIComponent(at)}`);
  expect(response.status).toBe(200);
  return response.json<OpeningResponse>();
};
const bodyOf = async (client: HttpClient, path: string): Promise<unknown> => {
  const response = await client.get(path);
  expect(response.status).toBe(200);
  return response.json();
};

it("says that a new server still has to be set up, and nothing else", async () => {
  const app = await startApp();
  try {
    expect(await open(app.client(), "/")).toEqual({ setupRequired: true, emailEnabled: false, opened: null });
  } finally {
    await app.stop();
  }
});

describe("the opening answer", () => {
  let app: RunningApp;
  let admin: Actor;
  let alice: Actor;
  let bob: Actor;
  let generalId: string;
  let secretId: string;
  let publicId: string;
  let dmId: string;
  let rootId: string;
  let rootSequence: number;

  beforeAll(async () => {
    app = await startApp({ env: { ADMIN_MEMBER_RATE_LIMIT_MAX: "100" } });
    const setup = await completeFirstRunSetup(app, {
      workspaceName: "Opening",
      email: "ada-opening@example.test",
      handle: "ada-opening",
      displayName: "Ada Opening",
      password: "correct-horse-battery",
    });
    const session = setup.response.json<AuthSessionResponse>();
    admin = { client: setup.client, id: session.user.id };
    generalId = session.generalChannel.id;
    const join = async (handle: string): Promise<Actor> => {
      const joined = await joinViaInvite(app, admin.client, { handle });
      return { client: joined.client, id: joined.response.json<AuthSessionResponse>().user.id };
    };
    alice = await join("alice-opening");
    bob = await join("bob-opening");
    secretId = (await createChannel(alice.client, { slug: "secret", visibility: "private" })).channel.id;
    publicId = (await createChannel(alice.client, { slug: "open", visibility: "public" })).channel.id;
    const root = (await sendMessage(alice.client, secretId, { body: "zebra plan" })).message;
    rootId = root.id;
    rootSequence = root.sequence;
    await sendReply(alice.client, secretId, rootId, { body: "zebra reply" });
    await sendMessage(alice.client, secretId, { body: "zebra again" });
    expect(
      (await alice.client.post(`/api/conversations/${secretId}/pins`, { json: { messageId: rootId } })).status,
    ).toBe(201);
    expect((await alice.client.put(`/api/later/${rootId}`, { json: {} })).status).toBe(200);
    await sendMessage(alice.client, publicId, { body: "ocelot in the open" });
    dmId = (await sendDirectMessage(alice.client, bob.id, { body: "zebra, only for Bob" })).conversation.id;
  }, 60_000);

  afterAll(async () => {
    await app?.stop();
  });

  it("says for as long as the session lasts that nothing may be kept on the device", async () => {
    const signedInWith = async (choice: object): Promise<boolean | undefined> => {
      const client = app.client();
      const response = await client.post("/api/auth/login", {
        json: { email: "ada-opening@example.test", password: "correct-horse-battery", ...choice },
      });
      expect(response.status).toBe(200);
      await open(client, "/");
      return (await open(client, "/")).opened?.keepsDeviceCopy;
    };
    expect(await signedInWith({ keepsDeviceCopy: false })).toBe(false);
    expect(await signedInWith({ keepsDeviceCopy: true })).toBe(true);
    expect(await signedInWith({})).toBe(true);
    // Anything unclear keeps less, not more.
    expect(await signedInWith({ keepsDeviceCopy: "no" })).toBe(false);
  });

  it.each([false, true])("remembers through a password change that it may keep Messages: %s", async (keepsDeviceCopy) => {
    const password = "correct-horse-battery";
    const joined = await joinViaInvite(app, admin.client, { password });
    const client = app.client();
    const login = await client.post("/api/auth/login", {
      json: { email: joined.email, password, keepsDeviceCopy },
    });
    expect(login.status).toBe(200);
    const changed = await client.post("/api/auth/me/password", {
      json: { currentPassword: password, newPassword: "another-horse-battery" },
    });
    expect(changed.status).toBe(200);
    expect((await open(client, "/")).opened?.keepsDeviceCopy).toBe(keepsDeviceCopy);
  });

  it("holds exactly what the separate requests answer", async () => {
    const at = `/channels/secret?message=${rootSequence}&thread=${rootId}`;
    const { setupRequired, emailEnabled, opened } = await open(alice.client, at);
    expect({ setupRequired, emailEnabled }).toEqual(await bodyOf(alice.client, "/api/setup"));
    expect(opened).toEqual({
      mark: expect.any(String),
      keepsDeviceCopy: true,
      twoFactor: await bodyOf(alice.client, "/api/auth/me/two-factor"),
      session: await bodyOf(alice.client, "/api/auth/me"),
      conversations: await bodyOf(alice.client, "/api/conversations"),
      laterIds: { messageIds: [rootId], reminders: [] },
      scheduledMessageCounts: { waiting: 0, failed: 0 },
      customStatuses: await bodyOf(alice.client, "/api/custom-statuses"),
      alertSettings: await bodyOf(alice.client, "/api/auth/me/alert-settings"),
      customEmoji: await bodyOf(alice.client, "/api/custom-emoji"),
      channels: null,
      conversation: {
        id: secretId,
        messages: await bodyOf(alice.client, `/api/conversations/${secretId}/messages?around=${rootSequence}`),
        members: await bodyOf(alice.client, `/api/channels/${secretId}/members`),
        pins: await bodyOf(alice.client, `/api/conversations/${secretId}/pins`),
        thread: await bodyOf(alice.client, `/api/conversations/${secretId}/threads/${rootId}`),
      },
    });
  });

  it("holds the newest Messages of #general, of a DM, and no Messages for other screens", async () => {
    const home = (await open(alice.client, "/")).opened!;
    expect(home.conversation).toMatchObject({
      id: generalId,
      messages: await bodyOf(alice.client, `/api/conversations/${generalId}/messages`),
      thread: null,
    });
    const dm = (await open(bob.client, `/dm/${dmId}`)).opened!;
    expect(dm.channels).toBeNull();
    expect(dm.conversation).toEqual({
      id: dmId,
      messages: await bodyOf(bob.client, `/api/conversations/${dmId}/messages`),
      members: await bodyOf(bob.client, "/api/members"),
      pins: await bodyOf(bob.client, `/api/conversations/${dmId}/pins`),
      thread: null,
    });
    expect((await open(alice.client, "/channels/secret/notes")).opened!.conversation).toMatchObject({
      id: secretId,
      messages: null,
    });
    for (const at of [undefined, "", "/mentions", "//", "/channels/%", "nonsense?message=x"]) {
      expect((await open(alice.client, at)).opened).toMatchObject({ channels: null, conversation: null });
    }
  });

  it("gives a non-member and a non-member Admin nothing about a private Channel or DM", async () => {
    for (const outsider of [bob, admin]) {
      const unknown = (await open(outsider.client, "/channels/no-such-channel")).opened!;
      const privateChannel = (await open(outsider.client, `/channels/secret?thread=${rootId}`)).opened!;
      expect({ ...privateChannel, mark: "" }).toEqual({ ...unknown, mark: "" });
      expect(privateChannel.conversation).toBeNull();
      expect(JSON.stringify(privateChannel)).not.toMatch(/secret|zebra p|zebra r/);
      // A private Channel's id is no way in through the DM address either.
      expect((await open(outsider.client, `/dm/${secretId}`)).opened!.conversation).toBeNull();

      const publicChannel = (await open(outsider.client, "/channels/open")).opened!;
      expect(publicChannel.conversation).toBeNull();
      expect(JSON.stringify(publicChannel)).not.toContain("ocelot");
      expect(publicChannel.channels).toEqual(await bodyOf(outsider.client, "/api/channels"));
    }
    const dmAsAdmin = (await open(admin.client, `/dm/${dmId}`)).opened!;
    expect({ ...dmAsAdmin, mark: "" }).toEqual({ ...(await open(admin.client, "/dm/cnv_unknown")).opened!, mark: "" });
  });

  it("answers a signed-out visitor, a wrong cookie, and a deactivated Member the same", async () => {
    const signedOut = { setupRequired: false, emailEnabled: false, opened: null };
    expect(await open(app.client(), "/channels/secret")).toEqual(signedOut);

    const joined = await joinViaInvite(app, admin.client, { handle: "carol-opening" });
    const carolId = joined.response.json<AuthSessionResponse>().user.id;
    expect((await open(joined.client, "/")).opened).not.toBeNull();
    const deactivated = await admin.client.patch(`/api/admin/members/${carolId}`, { json: { status: "deactivated" } });
    expect(deactivated.status).toBe(200);
    expect(await open(joined.client, "/")).toEqual(signedOut);
  });

  it("renews the session cookie of a Member and sets none for anyone else", async () => {
    expect((await alice.client.get(PATH)).headers.get("set-cookie")).toContain("HttpOnly");
    expect((await app.client().get(PATH)).headers.get("set-cookie")).toBeNull();
  });
});

describe("what changes between the opening answer and the first WebSocket", () => {
  it("is announced to the Member it concerns, and to nobody else", async () => {
    const app = await startApp();
    const sockets: AppWebSocket[] = [];
    try {
      const setup = await completeFirstRunSetup(app, {
        workspaceName: "Between",
        email: "ada-between@example.test",
        handle: "ada-between",
        displayName: "Ada Between",
        password: "correct-horse-battery",
      });
      const { client: alice, response } = await joinViaInvite(app, setup.client, { handle: "alice-between" });
      const { client: bob } = await joinViaInvite(app, setup.client, { handle: "bob-between" });
      const aliceId = response.json<AuthSessionResponse>().user.id;
      const secret = (await createChannel(setup.client, { slug: "admins", visibility: "private" })).channel;

      /** Opens Confab, lets `between` happen, connects, and returns whether the answer was called outdated. */
      const outdatedAfter = async (client: HttpClient, between: () => Promise<unknown>): Promise<boolean> => {
        const { mark } = (await open(client, "/")).opened!;
        await between();
        const socket = await connectWebSocket(app.baseUrl, `/ws?opened=${encodeURIComponent(mark)}`, {
          jar: client.jar,
        });
        sockets.push(socket);
        // Sent after the notice, so with this one in, the notice would be too.
        await waitForRealtimeEvent(socket, "presence.snapshot");
        return realtimeEventsOfType(socket, "opening.outdated").length === 1;
      };

      expect(await outdatedAfter(alice, async () => {})).toBe(false);
      // An Admin's private Channel is busy: nothing tells Alice so.
      expect(await outdatedAfter(alice, () => sendMessage(setup.client, secret.id, { body: "between us" }))).toBe(false);
      const generalId = response.json<AuthSessionResponse>().generalChannel.id;
      expect(await outdatedAfter(alice, () => sendMessage(setup.client, generalId, { body: "for all" }))).toBe(true);
      expect(await outdatedAfter(alice, () => createPasswordReset(setup.client, aliceId))).toBe(true);
      expect(await outdatedAfter(bob, () => createPasswordReset(setup.client, aliceId))).toBe(false);
      expect((await open(alice, "/")).opened!.session.adminReset).not.toBeNull();

      // A tab from before the upgrade brings no mark and hears nothing new.
      const old = await connectWebSocket(app.baseUrl, "/ws", { jar: alice.jar });
      sockets.push(old);
      await waitForRealtimeEvent(old, "presence.snapshot");
      expect(realtimeEventsOfType(old, "opening.outdated")).toEqual([]);
    } finally {
      sockets.forEach((socket) => socket.close());
      await app.stop();
    }
  }, 60_000);
});
