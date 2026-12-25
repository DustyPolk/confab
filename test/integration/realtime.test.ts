import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { isAvatar } from "../../src/shared/avatar";
import {
  acceptInvite,
  acceptPasswordReset,
  completeFirstRunSetup,
  connectRealtime,
  connectWebSocket,
  createChannel,
  createInvite,
  createPasswordReset,
  deleteMessage,
  editMessage,
  fetchThread,
  joinViaInvite,
  minimalPngBytes,
  parseSetCookie,
  patchMessage,
  pollUntil,
  postMessage,
  postReply,
  realtimeEvents,
  realtimeEventsOfType,
  removeAvatar,
  requestDeleteMessage,
  sendDirectMessage,
  sendMessage,
  sendReply,
  startApp,
  uniqueClientMessageId,
  uniquePassword,
  uploadAvatar,
  waitForRealtimeEvent,
  waitForSessionRevoked,
  WebSocketUpgradeError,
  type AppWebSocket,
  type HttpClient,
  type RunningApp,
} from "../harness";
import type {
  AdminMemberListResponse,
  ApiErrorBody,
  AuthSessionResponse,
  ConversationListResponse,
  ConversationSummary,
  InviteListResponse,
  Message,
} from "../../src/shared/api";

const ADMIN_INPUT = {
  workspaceName: "Realtime Workspace",
  email: "admin-realtime@example.test",
  handle: "admin-realtime",
  displayName: "Admin Realtime",
  password: "correct-horse-battery",
} as const;

async function withApp<T>(fn: (app: RunningApp) => Promise<T>): Promise<T> {
  const app = await startApp();
  try {
    return await fn(app);
  } finally {
    await app.stop();
  }
}

interface AdminSession {
  client: HttpClient;
  session: AuthSessionResponse;
}

async function setupAdmin(app: RunningApp): Promise<AdminSession> {
  const setup = await completeFirstRunSetup(app, ADMIN_INPUT);
  expect(setup.response.status).toBe(201);
  return { client: setup.client, session: setup.response.json<AuthSessionResponse>() };
}

async function rejection(promise: Promise<unknown>): Promise<WebSocketUpgradeError> {
  const caught = await promise.then(
    () => null,
    (error: unknown) => error,
  );
  expect(caught).toBeInstanceOf(WebSocketUpgradeError);
  return caught as WebSocketUpgradeError;
}

async function closeAll(sockets: readonly AppWebSocket[]): Promise<void> {
  await Promise.all(sockets.map((socket) => socket.close()));
}

async function readConversationEntry(
  client: HttpClient,
  conversationId: string,
): Promise<ConversationSummary> {
  const response = await client.get("/api/conversations");
  expect(response.status).toBe(200);
  const entry = response.json<ConversationListResponse>().conversations.find(
    (candidate) => candidate.id === conversationId,
  );
  if (entry === undefined) {
    throw new Error(`Conversation ${conversationId} was not in the sidebar response.`);
  }
  return entry;
}

function expectErrorBody(error: WebSocketUpgradeError, status: number, code: string): void {
  expect(error.status).toBe(status);
  expect(error.headers.get("content-type")).toContain("application/json");
  expect(error.headers.get("cache-control")).toBe("no-store");
  const body = JSON.parse(error.body) as ApiErrorBody;
  expect(body.error.code).toBe(code);
}

describe("realtime WebSocket authentication and Origin checks", () => {
  it("rejects missing and invalid session cookies before upgrading", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const missing = await rejection(connectWebSocket(app.baseUrl, "/ws"));
      expectErrorBody(missing, 401, "unauthenticated");

      const invalid = await rejection(
        connectWebSocket(app.baseUrl, "/ws", {
          headers: { cookie: "confab_session=sess_not-a-real-session" },
        }),
      );
      expectErrorBody(invalid, 401, "unauthenticated");

      // A rejected upgrade never disturbs the running app or the admin session.
      expect((await admin.client.get("/api/auth/me")).status).toBe(200);
    });
  });

  it("rejects disallowed or missing Origins before upgrading", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const crossOrigin = await rejection(
        connectWebSocket(app.baseUrl, "/ws", {
          jar: admin.client.jar,
          origin: "https://evil.example",
        }),
      );
      expectErrorBody(crossOrigin, 403, "origin_not_allowed");

      const opaqueOrigin = await rejection(
        connectWebSocket(app.baseUrl, "/ws", {
          jar: admin.client.jar,
          origin: "null",
        }),
      );
      expectErrorBody(opaqueOrigin, 403, "origin_not_allowed");

      const noOrigin = await rejection(
        connectWebSocket(app.baseUrl, "/ws", {
          jar: admin.client.jar,
          origin: null,
        }),
      );
      expectErrorBody(noOrigin, 403, "origin_not_allowed");

      // The same session still works for HTTP after the rejected upgrades.
      expect((await admin.client.get("/api/auth/me")).status).toBe(200);
    });
  });

  it("accepts an authenticated same-origin upgrade, keeps the session rolling, and closes cleanly", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const socket = await connectWebSocket(app.baseUrl, "/ws", { jar: admin.client.jar });
      const initialPresence = await waitForRealtimeEvent(socket, "presence.snapshot");
      expect(initialPresence).toEqual({
        type: "presence.snapshot",
        payload: { onlineUserIds: [admin.session.user.id] },
      });

      // The upgrade authenticates and rolls the session; HTTP stays usable and
      // re-issues the rolling cookie while the socket is open.
      const me = await admin.client.get("/api/auth/me");
      expect(me.status).toBe(200);
      expect(me.headers.get("set-cookie")).toContain("confab_session=");
      expect(me.headers.get("set-cookie")).toContain("Max-Age=2592000");

      await socket.close();
      expect(socket.closeCode).toBe(1000);

      // After a clean close, the same session can authenticate a new connection.
      const reconnected = await connectWebSocket(app.baseUrl, "/ws", { jar: admin.client.jar });
      await reconnected.close();
      expect(reconnected.closeCode).toBe(1000);
    });
  });

  it("closes every socket for revoked sessions (including rotated password-change sessions) and deactivated Members", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-revoke@example.test",
        handle: "bob-revoke",
        displayName: "Bob Revoke",
      });
      const carol = await joinViaInvite(app, admin.client, {
        email: "carol-revoke@example.test",
        handle: "carol-revoke",
        displayName: "Carol Revoke",
      });
      const dave = await joinViaInvite(app, admin.client, {
        email: "dave-revoke@example.test",
        handle: "dave-revoke",
        displayName: "Dave Revoke",
      });
      const erin = await joinViaInvite(app, admin.client, {
        email: "erin-revoke@example.test",
        handle: "erin-revoke",
        displayName: "Erin Revoke",
      });
      const frank = await joinViaInvite(app, admin.client, {
        email: "frank-revoke@example.test",
        handle: "frank-revoke",
        displayName: "Frank Revoke",
      });
      const grace = await joinViaInvite(app, admin.client, {
        email: "grace-revoke@example.test",
        handle: "grace-revoke",
        displayName: "Grace Revoke",
      });
      const daveId = dave.response.json<AuthSessionResponse>().user.id;
      const erinId = erin.response.json<AuthSessionResponse>().user.id;

      // Carol has a second device signed in with a different session.
      const carolOther = app.client();
      expect(
        (
          await carolOther.post("/api/auth/login", {
            json: { email: carol.email, password: carol.password },
          })
        ).status,
      ).toBe(200);

      const bobToken = bob.client.jar.get("confab_session");
      const carolOldToken = carol.client.jar.get("confab_session");
      const carolOtherToken = carolOther.jar.get("confab_session");
      const daveToken = dave.client.jar.get("confab_session");
      const erinToken = erin.client.jar.get("confab_session");
      const frankOldToken = frank.client.jar.get("confab_session");
      for (const token of [
        bobToken,
        carolOldToken,
        carolOtherToken,
        daveToken,
        erinToken,
        frankOldToken,
      ]) {
        expect(typeof token).toBe("string");
      }

      const bobTabA = await connectRealtime(app, bob.client);
      const bobTabB = await connectRealtime(app, bob.client);
      const carolOldSocket = await connectRealtime(app, carol.client);
      const carolOtherSocket = await connectRealtime(app, carolOther);
      const daveSocket = await connectRealtime(app, dave.client);
      const erinSocket = await connectRealtime(app, erin.client);
      const frankOldSocket = await connectWebSocket(app.baseUrl, "/ws", {
        headers: { cookie: `confab_session=${frankOldToken}` },
      });
      const graceSocket = await connectRealtime(app, grace.client);
      const revokedSockets = [
        bobTabA,
        bobTabB,
        carolOtherSocket,
        daveSocket,
        erinSocket,
        frankOldSocket,
      ];
      const closedSockets = [...revokedSockets, carolOldSocket];
      const retainedSockets = [graceSocket];

      // 1. Logout revokes the current session on every tab.
      expect((await bob.client.post("/api/auth/logout")).status).toBe(200);
      // 2. Password change rotates the current session and revokes all prior sessions.
      const newCarolPassword = "carol-new-password-123";
      expect(
        (
          await carol.client.post("/api/auth/me/password", {
            json: { currentPassword: carol.password, newPassword: newCarolPassword },
          })
        ).status,
      ).toBe(200);
      const carolNewToken = carol.client.jar.get("confab_session");
      expect(carolNewToken).toBeTruthy();
      expect(carolNewToken).not.toBe(carolOldToken);
      // 3. Password reset revokes every session for the Member.
      const reset = await createPasswordReset(admin.client, daveId);
      const newDavePassword = "dave-new-password-123";
      expect((await acceptPasswordReset(app.client(), reset.token, newDavePassword)).status).toBe(200);
      // 4. Deactivation revokes every session and blocks the Membership.
      expect(
        (
          await admin.client.patch(`/api/admin/members/${erinId}`, {
            json: { status: "deactivated" },
          })
        ).status,
      ).toBe(200);
      // 5. Signing in while presenting an existing session rotates that session out.
      expect(
        (
          await frank.client.post("/api/auth/login", {
            json: { email: frank.email, password: frank.password },
          })
        ).status,
      ).toBe(200);
      const frankNewToken = frank.client.jar.get("confab_session");
      expect(frankNewToken).toBeTruthy();
      expect(frankNewToken).not.toBe(frankOldToken);

      // Every revoked socket (including Carol's other device) receives a prompt
      // best-effort notice containing no secrets. Carol's active rotated
      // session closes cleanly without `session.revoked` so the browser tab
      // reconnects with its rotated cookie rather than racing an auth check.
      const expectationList: Array<{
        socket: AppWebSocket;
        reason: "session_revoked" | "membership_deactivated";
      }> = [
        { socket: bobTabA, reason: "session_revoked" },
        { socket: bobTabB, reason: "session_revoked" },
        { socket: carolOtherSocket, reason: "session_revoked" },
        { socket: daveSocket, reason: "session_revoked" },
        { socket: erinSocket, reason: "membership_deactivated" },
        { socket: frankOldSocket, reason: "session_revoked" },
      ];
      for (const { socket, reason } of expectationList) {
        const notice = await waitForSessionRevoked(socket, reason);
        expect(notice).toEqual({ type: "session.revoked", payload: { reason } });
        expect(JSON.stringify(notice)).not.toContain("@example.test");
      }
      const carolRotatedClose = await carolOldSocket.closed;
      expect([carolRotatedClose.code, carolRotatedClose.reason]).toEqual([1000, "session_rotated"]);
      expect(realtimeEventsOfType(carolOldSocket, "session.revoked")).toEqual([]);
      expect(realtimeEventsOfType(graceSocket, "session.revoked")).toEqual([]);

      // Retained sessions keep receiving events; revoked and rotated-out sockets receive nothing further.
      const fence = await sendMessage(admin.client, admin.session.generalChannel.id, {
        body: "Fence after revocations",
      });
      for (const socket of retainedSockets) {
        await waitForRealtimeEvent(
          socket,
          "message.created",
          (event) => event.payload.message.id === fence.message.id,
        );
      }
      for (const socket of closedSockets) {
        expect(
          realtimeEventsOfType(socket, "message.created").filter(
            (event) => event.payload.message.id === fence.message.id,
          ),
        ).toEqual([]);
      }

      // Revoked cookies (including Carol's pre-rotation cookie) can never upgrade again;
      // retained and rotated-in sessions can.
      for (const token of [
        bobToken,
        carolOldToken,
        carolOtherToken,
        daveToken,
        erinToken,
        frankOldToken,
      ]) {
        const reconnect = await rejection(
          connectWebSocket(app.baseUrl, "/ws", {
            headers: { cookie: `confab_session=${token}` },
          }),
        );
        expectErrorBody(reconnect, 401, "unauthenticated");
      }
      expect((await carol.client.get("/api/auth/me")).status).toBe(200);
      expect((await grace.client.get("/api/auth/me")).status).toBe(200);
      expect((await frank.client.get("/api/auth/me")).status).toBe(200);
      const carolNewSocket = await connectRealtime(app, carol.client);
      const afterReconnect = await sendMessage(admin.client, admin.session.generalChannel.id, {
        body: "Live event after password-change rotation",
      });
      await waitForRealtimeEvent(
        carolNewSocket,
        "message.created",
        (event) => event.payload.message.id === afterReconnect.message.id,
      );
      const frankNewSocket = await connectRealtime(app, frank.client);
      await closeAll([carolNewSocket, frankNewSocket]);

      // Deactivated Members cannot sign in; changed/reset passwords do not revive old sessions.
      expect(
        (
          await app.client().post("/api/auth/login", {
            json: { email: erin.email, password: erin.password },
          })
        ).status,
      ).toBe(401);
      expect(
        (
          await app.client().post("/api/auth/login", {
            json: { email: dave.email, password: dave.password },
          })
        ).status,
      ).toBe(401);
      const daveNewClient = app.client();
      expect(
        (
          await daveNewClient.post("/api/auth/login", {
            json: { email: dave.email, password: newDavePassword },
          })
        ).status,
      ).toBe(200);
      const daveNewSocket = await connectRealtime(app, daveNewClient);
      expect(
        (
          await app.client().post("/api/auth/login", {
            json: { email: carol.email, password: carol.password },
          })
        ).status,
      ).toBe(401);
      expect(
        (
          await app.client().post("/api/auth/login", {
            json: { email: carol.email, password: newCarolPassword },
          })
        ).status,
      ).toBe(200);
      await closeAll([daveNewSocket]);

      // Reactivating a Member allows a fresh sign-in and a fresh realtime connection.
      expect(
        (
          await admin.client.patch(`/api/admin/members/${erinId}`, {
            json: { status: "active" },
          })
        ).status,
      ).toBe(200);
      const erinNewClient = app.client();
      expect(
        (
          await erinNewClient.post("/api/auth/login", {
            json: { email: erin.email, password: erin.password },
          })
        ).status,
      ).toBe(200);
      const erinNewSocket = await connectRealtime(app, erinNewClient);
      await closeAll([erinNewSocket]);

      // The server closes every revoked socket with the matching application code and reason.
      const closed = await Promise.all(revokedSockets.map((socket) => socket.closed));
      expect(closed.map((entry) => [entry.code, entry.reason])).toEqual([
        [4001, "session_revoked"],
        [4001, "session_revoked"],
        [4001, "session_revoked"],
        [4001, "session_revoked"],
        [4002, "membership_deactivated"],
        [4001, "session_revoked"],
      ]);
      await closeAll(retainedSockets);
    });
  });

  it("closes the rotated-out session's socket when accepting an invite from a signed-in browser", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-invite-rotate@example.test",
        handle: "bob-invite-rotate",
        displayName: "Bob Invite Rotate",
      });
      const bobOldToken = bob.client.jar.get("confab_session");
      expect(typeof bobOldToken).toBe("string");
      const adminSocket = await connectRealtime(app, admin.client);
      const bobOldSocket = await connectRealtime(app, bob.client);

      // Accepting an invite from Bob's signed-in browser creates the invited User
      // and rotates out the session cookie Bob presented on the request.
      const invite = await createInvite(admin.client, "rotated-invitee@example.test");
      const accepted = await acceptInvite(bob.client, invite.token, {
        handle: "rotated-invitee",
        displayName: "Rotated Invitee",
        password: uniquePassword("rotated-invitee"),
      });
      expect(accepted.status).toBe(201);
      const inviteeToken = bob.client.jar.get("confab_session");
      expect(inviteeToken).toMatch(/^sess_[A-Za-z0-9_-]{43}$/);
      expect(inviteeToken).not.toBe(bobOldToken);

      // The socket authenticated by the rotated-out session is closed promptly
      // with the established revocation notice and close code.
      const notice = await waitForSessionRevoked(bobOldSocket, "session_revoked");
      expect(notice).toEqual({ type: "session.revoked", payload: { reason: "session_revoked" } });
      expect(await bobOldSocket.closed).toEqual({ code: 4001, reason: "session_revoked" });

      // The rotated-out cookie can never upgrade again, while the new invitee
      // session works over HTTP and WebSocket and receives later events.
      const reconnect = await rejection(
        connectWebSocket(app.baseUrl, "/ws", {
          headers: { cookie: `confab_session=${bobOldToken}` },
        }),
      );
      expectErrorBody(reconnect, 401, "unauthenticated");
      const me = await bob.client.get("/api/auth/me");
      expect(me.status).toBe(200);
      expect(me.json<AuthSessionResponse>().user.email).toBe("rotated-invitee@example.test");
      expect(me.json<AuthSessionResponse>().membership.role).toBe("member");
      const inviteeSocket = await connectRealtime(app, bob.client);
      const fence = await sendMessage(admin.client, admin.session.generalChannel.id, {
        body: "Fence after invite acceptance rotation",
      });
      await waitForRealtimeEvent(
        inviteeSocket,
        "message.created",
        (event) => event.payload.message.id === fence.message.id,
      );
      expect(realtimeEventsOfType(bobOldSocket, "message.created")).toEqual([]);

      // The invite is consumed and the invited User exists.
      const inviteList = await admin.client.get("/api/admin/invites");
      expect(inviteList.status).toBe(200);
      const consumedInvite = inviteList
        .json<InviteListResponse>()
        .invites.find((candidate) => candidate.email === "rotated-invitee@example.test");
      expect(consumedInvite?.status).toBe("used");
      expect(consumedInvite?.usedBy?.handle).toBe("rotated-invitee");
      const members = await admin.client.get("/api/admin/members");
      expect(members.status).toBe(200);
      expect(
        members
          .json<AdminMemberListResponse>()
          .members.some(
            (member) =>
              member.email === "rotated-invitee@example.test" &&
              member.handle === "rotated-invitee",
          ),
      ).toBe(true);

      // A presented cookie that matches no session revokes nothing: accepting a
      // second invite still succeeds and leaves unrelated sockets connected.
      const staleInvite = await createInvite(admin.client, "stale-cookie-invitee@example.test");
      const staleClient = app.client({
        defaultHeaders: { cookie: "confab_session=sess_not-a-real-session" },
      });
      const staleAccepted = await acceptInvite(staleClient, staleInvite.token, {
        handle: "stale-cookie-invitee",
        displayName: "Stale Cookie Invitee",
        password: uniquePassword("stale-cookie-invitee"),
      });
      expect(staleAccepted.status).toBe(201);
      const afterStale = await sendMessage(admin.client, admin.session.generalChannel.id, {
        body: "Fence after stale-cookie invite acceptance",
      });
      await waitForRealtimeEvent(
        adminSocket,
        "message.created",
        (event) => event.payload.message.id === afterStale.message.id,
      );
      await waitForRealtimeEvent(
        inviteeSocket,
        "message.created",
        (event) => event.payload.message.id === afterStale.message.id,
      );
      await closeAll([inviteeSocket, adminSocket]);
    });
  });
});

describe("realtime delivery semantics", () => {
  it("has no event replay log: a reconnected socket only sees new events, and HTTP re-fetch returns history", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-no-replay@example.test",
        handle: "bob-no-replay",
        displayName: "Bob No Replay",
      });
      const room = await createChannel(admin.client, { slug: "realtime-no-replay", visibility: "public" });
      expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);

      const firstSocket = await connectRealtime(app, bob.client);
      const old = await sendMessage(admin.client, room.channel.id, { body: "Before reconnect" });
      await waitForRealtimeEvent(
        firstSocket,
        "message.created",
        (event) => event.payload.message.id === old.message.id,
      );
      await firstSocket.close();

      const secondSocket = await connectRealtime(app, bob.client);
      try {
        // Nothing is replayed on connect: the first frame is the next committed Message.
        const fresh = await sendMessage(admin.client, room.channel.id, { body: "After reconnect" });
        const event = await waitForRealtimeEvent(secondSocket, "message.created");
        expect(event.payload.message.id).toBe(fresh.message.id);
        expect(
          realtimeEventsOfType(secondSocket, "message.created").map(
            (candidate) => candidate.payload.message.id,
          ),
        ).toEqual([fresh.message.id]);

        // Re-fetching history over HTTP recovers both Messages, which is how clients resync.
        const history = await bob.client.get(`/api/conversations/${room.channel.id}/messages`);
        expect(history.status).toBe(200);
        expect(
          history.json<{ messages: Message[] }>().messages.map((message) => message.id),
        ).toEqual([fresh.message.id, old.message.id]);
      } finally {
        await secondSocket.close();
      }
    });
  });

  it("logs WebSocket upgrades and requests without Message bodies, emails, or session tokens", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const room = await createChannel(admin.client, { slug: "realtime-logging", visibility: "public" });
      const bodyCanary = "REALTIME_LOG_BODY_CANARY_7f3a";
      const token = admin.client.jar.get("confab_session");
      expect(token).toBeTruthy();
      const socket = await connectRealtime(app, admin.client);
      const sent = await sendMessage(admin.client, room.channel.id, { body: bodyCanary });
      await waitForRealtimeEvent(
        socket,
        "message.created",
        (event) => event.payload.message.id === sent.message.id,
      );
      await socket.close();
      // With no sockets left, logout revokes the session without a revocation close.
      expect((await admin.client.post("/api/auth/logout")).status).toBe(200);

      await pollUntil(() => app.logs.stdout.text.includes('"path":"/ws"'), {
        description: "the /ws request log lines on stdout",
      });
      const combined = app.logs.combined.text;
      expect(combined).toContain('"path":"/ws"');
      expect(combined).toContain('"status":101');
      expect(combined).not.toContain(bodyCanary);
      expect(combined).not.toContain(ADMIN_INPUT.email);
      expect(combined).not.toContain(token as string);
      expect(combined).not.toContain("session_revoked");

      // Application logs on stdout remain JSON lines with safe metadata only.
      const appLines = app.logs.stdout.text.split(/\r?\n/).filter((line) => line.trim().length > 0);
      for (const line of appLines) {
        const parsed = JSON.parse(line) as { event?: unknown; ts?: unknown; level?: unknown };
        expect(typeof parsed.event).toBe("string");
        expect(typeof parsed.ts).toBe("string");
        expect(["info", "warn", "error"]).toContain(parsed.level);
      }
    });
  });
});

describe("message.created fanout", () => {
  it("delivers Channel Message events only to current Channel members, including the sender's other tabs", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-channel@example.test",
        handle: "bob-channel",
        displayName: "Bob Channel",
      });
      const carol = await joinViaInvite(app, admin.client, {
        email: "carol-channel@example.test",
        handle: "carol-channel",
        displayName: "Carol Channel",
      });
      const dave = await joinViaInvite(app, admin.client, {
        email: "dave-channel@example.test",
        handle: "dave-channel",
        displayName: "Dave Channel",
      });
      const daveId = dave.response.json<AuthSessionResponse>().user.id;
      const promote = await admin.client.patch(`/api/admin/members/${daveId}`, {
        json: { role: "admin" },
      });
      expect(promote.status).toBe(200);

      const room = await createChannel(admin.client, { slug: "realtime-room", visibility: "public" });
      expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);

      const adminTabA = await connectRealtime(app, admin.client);
      const adminTabB = await connectRealtime(app, admin.client);
      const bobSocket = await connectRealtime(app, bob.client);
      const carolSocket = await connectRealtime(app, carol.client);
      const daveSocket = await connectRealtime(app, dave.client);
      const sockets = [adminTabA, adminTabB, bobSocket, carolSocket, daveSocket];
      try {
        const clientMessageId = uniqueClientMessageId();
        const sent = await sendMessage(admin.client, room.channel.id, {
          body: "Hello live Channel",
          clientMessageId,
        });

        for (const socket of [adminTabA, adminTabB, bobSocket]) {
          const event = await waitForRealtimeEvent(socket, "message.created");
          // Root Messages carry viewer-specific Thread participation: the sender's
          // tabs see their own root, while Bob is not a participant in its Thread.
          const expectedMessage =
            socket === bobSocket ? { ...sent.message, threadParticipant: false } : sent.message;
          expect(event).toEqual({
            type: "message.created",
            payload: {
              conversationId: room.channel.id,
              sequence: sent.message.sequence,
              clientMessageId,
              rootMessageId: null,
              message: expectedMessage,
              rootThread: null,
            },
          });
          expect(Object.keys(event).sort()).toEqual(["payload", "type"]);
          expect(Object.keys(event.payload).sort()).toEqual([
            "clientMessageId",
            "conversationId",
            "message",
            "rootMessageId",
            "rootThread",
            "sequence",
          ]);
        }

        // #general is visible to every active Member, so a Message there proves
        // the non-members' sockets are live and that the Channel event was not sent.
        const fence = await sendMessage(admin.client, admin.session.generalChannel.id, {
          body: "Fence in general",
        });
        for (const socket of [carolSocket, daveSocket]) {
          const event = await waitForRealtimeEvent(socket, "message.created");
          expect(event.payload.conversationId).toBe(admin.session.generalChannel.id);
          expect(event.payload.message.id).toBe(fence.message.id);
          const events = realtimeEventsOfType(socket, "message.created");
          expect(
            events.filter((candidate) => candidate.payload.conversationId === room.channel.id),
          ).toEqual([]);
          expect(JSON.stringify(events)).not.toContain("@example.test");
        }

        // Members receive both events in commit order; no Message bodies appear in error/log paths.
        for (const socket of [adminTabA, adminTabB, bobSocket]) {
          await waitForRealtimeEvent(
            socket,
            "message.created",
            (event) => event.payload.message.id === fence.message.id,
          );
          expect(
            realtimeEventsOfType(socket, "message.created").map(
              (event) => event.payload.conversationId,
            ),
          ).toEqual([room.channel.id, admin.session.generalChannel.id]);
        }
      } finally {
        await closeAll(sockets);
      }
    });
  });

  it("delivers DM Message events to both participants and never to non-participants, including Admins", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-dm-rt@example.test",
        handle: "bob-dm-rt",
        displayName: "Bob DM",
      });
      const carol = await joinViaInvite(app, admin.client, {
        email: "carol-dm-rt@example.test",
        handle: "carol-dm-rt",
        displayName: "Carol DM",
      });
      const bobId = bob.response.json<AuthSessionResponse>().user.id;
      const carolId = carol.response.json<AuthSessionResponse>().user.id;
      expect(
        (
          await admin.client.patch(`/api/admin/members/${carolId}`, {
            json: { role: "admin" },
          })
        ).status,
      ).toBe(200);

      const adminSocket = await connectRealtime(app, admin.client);
      const bobSocket = await connectRealtime(app, bob.client);
      const carolSocket = await connectRealtime(app, carol.client);
      const sockets = [adminSocket, bobSocket, carolSocket];
      try {
        const firstClientMessageId = uniqueClientMessageId();
        const first = await sendDirectMessage(admin.client, bobId, {
          body: "First DM live",
          clientMessageId: firstClientMessageId,
        });

        for (const socket of [adminSocket, bobSocket]) {
          const event = await waitForRealtimeEvent(
            socket,
            "message.created",
            (candidate) => candidate.payload.clientMessageId === firstClientMessageId,
          );
          // The creator's tabs see their own root; the recipient is not a participant.
          const expectedMessage =
            socket === bobSocket ? { ...first.message, threadParticipant: false } : first.message;
          expect(event.payload).toEqual({
            conversationId: first.conversation.id,
            sequence: first.message.sequence,
            clientMessageId: firstClientMessageId,
            rootMessageId: null,
            message: expectedMessage,
            rootThread: null,
          });
        }

        // A Message through the Conversation route reaches both participants too.
        const second = await sendMessage(bob.client, first.conversation.id, {
          body: "Second DM live",
        });
        for (const socket of [adminSocket, bobSocket]) {
          const event = await waitForRealtimeEvent(
            socket,
            "message.created",
            (candidate) => candidate.payload.message.id === second.message.id,
          );
          expect(event.payload.conversationId).toBe(first.conversation.id);
          expect(event.payload.sequence).toBe(2);
        }

        // Fence in #general for the non-participant Admin: never receives DM events.
        const fence = await sendMessage(admin.client, admin.session.generalChannel.id, {
          body: "Fence after DM",
        });
        const carolFence = await waitForRealtimeEvent(carolSocket, "message.created");
        expect(carolFence.payload.message.id).toBe(fence.message.id);
        const carolEvents = realtimeEventsOfType(carolSocket, "message.created");
        expect(
          carolEvents.filter((event) => event.payload.conversationId === first.conversation.id),
        ).toEqual([]);
        expect(JSON.stringify(carolEvents)).not.toContain("First DM live");
        expect((await carol.client.get(`/api/conversations/${first.conversation.id}/messages`)).status).toBe(404);
      } finally {
        await closeAll(sockets);
      }
    });
  });

  it("stops Channel Message events after a Member is removed mid-session", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-removed@example.test",
        handle: "bob-removed",
        displayName: "Bob Removed",
      });
      const bobId = bob.response.json<AuthSessionResponse>().user.id;
      const room = await createChannel(admin.client, { slug: "realtime-remove", visibility: "public" });
      expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);

      const adminSocket = await connectRealtime(app, admin.client);
      const bobSocket = await connectRealtime(app, bob.client);
      const sockets = [adminSocket, bobSocket];
      try {
        const first = await sendMessage(admin.client, room.channel.id, { body: "Before removal" });
        await waitForRealtimeEvent(
          bobSocket,
          "message.created",
          (event) => event.payload.message.id === first.message.id,
        );

        expect((await admin.client.delete(`/api/channels/${room.channel.id}/members/${bobId}`)).status).toBe(200);
        const removal = await waitForRealtimeEvent(
          bobSocket,
          "conversation.updated",
          (event) => event.payload.conversationId === room.channel.id && event.payload.removed,
        );
        expect(removal.payload).toEqual({
          conversationId: room.channel.id,
          conversation: null,
          removed: true,
        });
        const second = await sendMessage(admin.client, room.channel.id, { body: "After removal" });
        await waitForRealtimeEvent(
          adminSocket,
          "message.created",
          (event) => event.payload.message.id === second.message.id,
        );

        // Bob still belongs to #general, so a fence there proves his socket is
        // live and that the removed Channel's second event never arrived.
        const fence = await sendMessage(admin.client, admin.session.generalChannel.id, {
          body: "Fence after removal",
        });
        const bobFence = await waitForRealtimeEvent(
          bobSocket,
          "message.created",
          (event) => event.payload.message.id === fence.message.id,
        );
        expect(bobFence.payload.conversationId).toBe(admin.session.generalChannel.id);
        const bobChannelEvents = realtimeEventsOfType(bobSocket, "message.created").filter(
          (event) => event.payload.conversationId === room.channel.id,
        );
        expect(bobChannelEvents.map((event) => event.payload.message.id)).toEqual([first.message.id]);
      } finally {
        await closeAll(sockets);
      }
    });
  });

  it("emits message.created once for a new Message and not again for an idempotent replay", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-replay@example.test",
        handle: "bob-replay",
        displayName: "Bob Replay",
      });
      const room = await createChannel(admin.client, { slug: "realtime-replay", visibility: "public" });
      expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);

      const adminSocket = await connectRealtime(app, admin.client);
      const bobSocket = await connectRealtime(app, bob.client);
      const sockets = [adminSocket, bobSocket];
      try {
        const clientMessageId = uniqueClientMessageId();
        const sent = await sendMessage(admin.client, room.channel.id, {
          body: "Replay me",
          clientMessageId,
        });
        await waitForRealtimeEvent(
          bobSocket,
          "message.created",
          (event) => event.payload.message.id === sent.message.id,
        );

        const retry = await postMessage(admin.client, room.channel.id, {
          body: "Replay me",
          clientMessageId,
        });
        expect(retry.status).toBe(200);
        expect(retry.json<{ message: Message }>().message.id).toBe(sent.message.id);

        const fence = await sendMessage(admin.client, room.channel.id, { body: "Fence after replay" });
        await waitForRealtimeEvent(
          bobSocket,
          "message.created",
          (event) => event.payload.message.id === fence.message.id,
        );
        await waitForRealtimeEvent(
          adminSocket,
          "message.created",
          (event) => event.payload.message.id === fence.message.id,
        );
        for (const socket of sockets) {
          const events = realtimeEventsOfType(socket, "message.created").filter(
            (event) => event.payload.message.id === sent.message.id,
          );
          expect(events).toHaveLength(1);
        }
      } finally {
        await closeAll(sockets);
      }
    });
  });

  it("is server-push only: unsolicited client text or binary frames close with 1008 Policy Violation without mutating state", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const room = await createChannel(admin.client, { slug: "realtime-push-only", visibility: "public" });
      const observerSocket = await connectRealtime(app, admin.client);
      const jsonSenderSocket = await connectRealtime(app, admin.client);
      const rawTextSenderSocket = await connectRealtime(app, admin.client);
      const binarySenderSocket = await connectRealtime(app, admin.client);
      try {
        const injectedClientMessageId = uniqueClientMessageId();
        jsonSenderSocket.sendJson({
          type: "message.created",
          payload: {
            conversationId: room.channel.id,
            sequence: 1,
            clientMessageId: injectedClientMessageId,
            rootMessageId: null,
            message: {
              id: "msg_injected",
              conversationId: room.channel.id,
              sequence: 1,
              author: {
                id: "usr_injected",
                handle: "injected",
                displayName: "Injected",
                avatar: { initials: "IN", color: "#000000", imageUrl: null },
              },
              body: "Injected over the socket",
              clientMessageId: injectedClientMessageId,
              rootMessageId: null,
              createdAt: new Date().toISOString(),
              editedAt: null,
              deletedAt: null,
            },
          },
        });
        expect(await jsonSenderSocket.closed).toEqual({
          code: 1008,
          reason: "Policy Violation",
        });
        expect(
          realtimeEvents(jsonSenderSocket).filter(
            (entry) => entry.type !== "presence.snapshot" && entry.type !== "presence.updated",
          ),
        ).toEqual([]);

        rawTextSenderSocket.sendRaw("not-json");
        expect(await rawTextSenderSocket.closed).toEqual({
          code: 1008,
          reason: "Policy Violation",
        });
        expect(
          realtimeEvents(rawTextSenderSocket).filter(
            (entry) => entry.type !== "presence.snapshot" && entry.type !== "presence.updated",
          ),
        ).toEqual([]);

        binarySenderSocket.sendRaw(Buffer.from([0xde, 0xad, 0xbe, 0xef]));
        expect(await binarySenderSocket.closed).toEqual({
          code: 1008,
          reason: "Policy Violation",
        });
        expect(
          realtimeEvents(binarySenderSocket).filter(
            (entry) => entry.type !== "presence.snapshot" && entry.type !== "presence.updated",
          ),
        ).toEqual([]);

        // The well-behaved observer socket stays open and receives only HTTP-backed events.
        const real = await sendMessage(admin.client, room.channel.id, { body: "Via HTTP only" });
        const event = await waitForRealtimeEvent(observerSocket, "message.created");
        expect(event.payload.message.id).toBe(real.message.id);
        expect(
          realtimeEvents(observerSocket).filter(
            (entry) => entry.type !== "presence.snapshot" && entry.type !== "presence.updated",
          ),
        ).toEqual([
          {
            type: "message.created",
            payload: {
              conversationId: room.channel.id,
              sequence: 1,
              clientMessageId: real.message.clientMessageId,
              rootMessageId: null,
              message: real.message,
              rootThread: null,
            },
          },
        ]);

        const history = await admin.client.get(`/api/conversations/${room.channel.id}/messages`);
        expect(history.status).toBe(200);
        expect(history.json<{ messages: Message[] }>().messages.map((message) => message.id)).toEqual([
          real.message.id,
        ]);
      } finally {
        await closeAll([
          observerSocket,
          jsonSenderSocket,
          rawTextSenderSocket,
          binarySenderSocket,
        ]);
      }
    });
  });

  it("delivers Reply events with updated root Thread metadata to Conversation members only and never re-emits retries", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-reply-rt@example.test",
        handle: "bob-reply-rt",
        displayName: "Bob Reply RT",
      });
      const carol = await joinViaInvite(app, admin.client, {
        email: "carol-reply-rt@example.test",
        handle: "carol-reply-rt",
        displayName: "Carol Reply RT",
      });
      const room = await createChannel(admin.client, { slug: "realtime-replies", visibility: "public" });
      expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);

      const adminSocket = await connectRealtime(app, admin.client);
      const bobSocket = await connectRealtime(app, bob.client);
      const carolSocket = await connectRealtime(app, carol.client);
      const sockets = [adminSocket, bobSocket, carolSocket];
      try {
        const rootClientKey = uniqueClientMessageId();
        const root = await sendMessage(admin.client, room.channel.id, {
          body: "Root for live replies",
          clientMessageId: rootClientKey,
        });
        for (const socket of [adminSocket, bobSocket]) {
          const event = await waitForRealtimeEvent(
            socket,
            "message.created",
            (candidate) => candidate.payload.message.id === root.message.id,
          );
          expect(event.payload.rootMessageId).toBeNull();
          expect(event.payload.rootThread).toBeNull();
          expect(event.payload.message.thread).toEqual({
            replyCount: 0,
            lastReplyAt: null,
            lastReplyAuthor: null,
            version: 0,
          });
        }

        // Bob's Reply reaches every Conversation member socket with authoritative rootThread metadata.
        const replyKey = uniqueClientMessageId();
        const reply = await sendReply(bob.client, room.channel.id, root.message.id, {
          body: "Live Reply from Bob",
          clientMessageId: replyKey,
        });
        expect(reply.message.sequence).toBe(2);
        const expectedReplyPayload = {
          conversationId: room.channel.id,
          sequence: 2,
          clientMessageId: replyKey,
          rootMessageId: root.message.id,
          message: reply.message,
          rootThread: reply.thread,
        };
        for (const socket of [adminSocket, bobSocket]) {
          const event = await waitForRealtimeEvent(
            socket,
            "message.created",
            (candidate) => candidate.payload.message.id === reply.message.id,
          );
          expect(event).toEqual({ type: "message.created", payload: expectedReplyPayload });
          expect(Object.keys(event.payload).sort()).toEqual([
            "clientMessageId",
            "conversationId",
            "message",
            "rootMessageId",
            "rootThread",
            "sequence",
          ]);
          expect(event.payload.message.rootMessageId).toBe(root.message.id);
          expect(event.payload.message.thread).toBeNull();
          expect(event.payload.rootThread).toEqual({
            replyCount: 1,
            lastReplyAt: reply.message.createdAt,
            lastReplyAuthor: reply.message.author,
            version: 1,
          });
          expect(JSON.stringify(event)).not.toContain("@example.test");
        }

        // A second Reply advances the root metadata for every member socket.
        const adminReply = await sendReply(admin.client, room.channel.id, root.message.id, {
          body: "Live Reply from Admin",
        });
        expect(adminReply.message.sequence).toBe(3);
        for (const socket of [adminSocket, bobSocket]) {
          const event = await waitForRealtimeEvent(
            socket,
            "message.created",
            (candidate) => candidate.payload.message.id === adminReply.message.id,
          );
          expect(event.payload.rootMessageId).toBe(root.message.id);
          expect(event.payload.rootThread).toEqual({
            replyCount: 2,
            lastReplyAt: adminReply.message.createdAt,
            lastReplyAuthor: adminReply.message.author,
            version: 2,
          });
        }

        // An idempotent retry returns the original Reply and emits no second event.
        const retry = await postReply(bob.client, room.channel.id, root.message.id, {
          body: "Live Reply from Bob",
          clientMessageId: replyKey,
        });
        expect(retry.status).toBe(200);
        expect(retry.json<{ message: Message }>().message.id).toBe(reply.message.id);

        // A rejected Reply-to-Reply attempt emits nothing.
        const rejected = await postReply(admin.client, room.channel.id, reply.message.id, {
          body: "SHOULD_NOT_EMIT",
        });
        expect(rejected.status).toBe(404);

        // The Thread read reflects both Replies; main timeline still lists only the root.
        const thread = await fetchThread(admin.client, room.channel.id, root.message.id);
        expect(thread.replyCount).toBe(2);
        expect(thread.root.thread?.replyCount).toBe(2);
        expect(thread.replies.map((entry) => entry.id)).toEqual([
          adminReply.message.id,
          reply.message.id,
        ]);
        const timeline = await admin.client.get(`/api/conversations/${room.channel.id}/messages`);
        expect(timeline.json<{ messages: Message[] }>().messages.map((entry) => entry.id)).toEqual([
          root.message.id,
        ]);

        // Fence in #general proves Carol's socket is live and never received the Channel's events.
        const fence = await sendMessage(admin.client, admin.session.generalChannel.id, {
          body: "Fence after replies",
        });
        const carolFence = await waitForRealtimeEvent(
          carolSocket,
          "message.created",
          (event) => event.payload.message.id === fence.message.id,
        );
        expect(carolFence.payload.conversationId).toBe(admin.session.generalChannel.id);
        const carolEvents = realtimeEventsOfType(carolSocket, "message.created");
        expect(
          carolEvents.filter((event) => event.payload.conversationId === room.channel.id),
        ).toEqual([]);
        expect(JSON.stringify(carolEvents)).not.toContain("Live Reply");

        for (const socket of [adminSocket, bobSocket]) {
          await waitForRealtimeEvent(
            socket,
            "message.created",
            (event) => event.payload.message.id === fence.message.id,
          );
          const roomEvents = realtimeEventsOfType(socket, "message.created").filter(
            (event) => event.payload.conversationId === room.channel.id,
          );
          expect(roomEvents.map((event) => event.payload.message.id)).toEqual([
            root.message.id,
            reply.message.id,
            adminReply.message.id,
          ]);
        }
      } finally {
        await closeAll(sockets);
      }
    });
  });

  it("delivers DM Reply events only to the two participants, never to a non-participant Admin", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-dm-reply-rt@example.test",
        handle: "bob-dm-reply-rt",
        displayName: "Bob DM Reply RT",
      });
      const carol = await joinViaInvite(app, admin.client, {
        email: "carol-dm-reply-rt@example.test",
        handle: "carol-dm-reply-rt",
        displayName: "Carol DM Reply RT",
      });
      const bobId = bob.response.json<AuthSessionResponse>().user.id;
      const carolId = carol.response.json<AuthSessionResponse>().user.id;
      expect(
        (
          await admin.client.patch(`/api/admin/members/${carolId}`, {
            json: { role: "admin" },
          })
        ).status,
      ).toBe(200);

      const adminSocket = await connectRealtime(app, admin.client);
      const bobSocket = await connectRealtime(app, bob.client);
      const carolSocket = await connectRealtime(app, carol.client);
      const sockets = [adminSocket, bobSocket, carolSocket];
      try {
        const root = await sendDirectMessage(admin.client, bobId, { body: "DM root for replies" });
        for (const socket of [adminSocket, bobSocket]) {
          const event = await waitForRealtimeEvent(
            socket,
            "message.created",
            (candidate) => candidate.payload.message.id === root.message.id,
          );
          expect(event.payload.rootMessageId).toBeNull();
          expect(event.payload.rootThread).toBeNull();
        }

        const reply = await sendReply(bob.client, root.conversation.id, root.message.id, {
          body: "DM live reply",
        });
        expect(reply.message.sequence).toBe(2);
        for (const socket of [adminSocket, bobSocket]) {
          const event = await waitForRealtimeEvent(
            socket,
            "message.created",
            (candidate) => candidate.payload.message.id === reply.message.id,
          );
          expect(event.payload).toEqual({
            conversationId: root.conversation.id,
            sequence: 2,
            clientMessageId: reply.message.clientMessageId,
            rootMessageId: root.message.id,
            message: reply.message,
            rootThread: reply.thread,
          });
        }
        expect((await fetchThread(bob.client, root.conversation.id, root.message.id)).replyCount).toBe(1);

        // Fence in #general: the Admin non-participant receives nothing from the DM.
        const fence = await sendMessage(admin.client, admin.session.generalChannel.id, {
          body: "Fence after DM reply",
        });
        const carolFence = await waitForRealtimeEvent(
          carolSocket,
          "message.created",
          (event) => event.payload.message.id === fence.message.id,
        );
        expect(carolFence.payload.conversationId).toBe(admin.session.generalChannel.id);
        const carolEvents = realtimeEventsOfType(carolSocket, "message.created");
        expect(
          carolEvents.filter((event) => event.payload.conversationId === root.conversation.id),
        ).toEqual([]);
        expect(JSON.stringify(carolEvents)).not.toContain("DM live reply");
        expect(
          (await carol.client.get(`/api/conversations/${root.conversation.id}/threads/${root.message.id}`))
            .status,
        ).toBe(404);
      } finally {
        await closeAll(sockets);
      }
    });
  });
});

describe("message.updated and message.deleted fanout", () => {
  const MESSAGE_EVENT_PAYLOAD_KEYS = [
    "conversationId",
    "message",
    "rootMessageId",
    "rootThread",
    "sequence",
  ];

  it("delivers message.updated to current Conversation members only and never re-emits rejected edits", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-edit-rt@example.test",
        handle: "bob-edit-rt",
        displayName: "Bob Edit RT",
      });
      const carol = await joinViaInvite(app, admin.client, {
        email: "carol-edit-rt@example.test",
        handle: "carol-edit-rt",
        displayName: "Carol Edit RT",
      });
      const room = await createChannel(admin.client, { slug: "realtime-edits", visibility: "public" });
      expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);

      const adminSocket = await connectRealtime(app, admin.client);
      const bobSocket = await connectRealtime(app, bob.client);
      const carolSocket = await connectRealtime(app, carol.client);
      const sockets = [adminSocket, bobSocket, carolSocket];
      try {
        const root = await sendMessage(admin.client, room.channel.id, {
          body: "Root for live edits",
        });
        for (const socket of [adminSocket, bobSocket]) {
          await waitForRealtimeEvent(
            socket,
            "message.created",
            (event) => event.payload.message.id === root.message.id,
          );
        }
        const reply = await sendReply(bob.client, room.channel.id, root.message.id, {
          body: "Reply for live edits",
        });
        for (const socket of [adminSocket, bobSocket]) {
          await waitForRealtimeEvent(
            socket,
            "message.created",
            (event) => event.payload.message.id === reply.message.id,
          );
        }

        // Root edit: canonical edited Message, null rootThread, unchanged routing.
        const editedRoot = await editMessage(admin.client, root.message.id, {
          body: "Root edited live",
        });
        const expectedRootEditFor = (socket: AppWebSocket): Record<string, unknown> => ({
          type: "message.updated",
          payload: {
            conversationId: room.channel.id,
            sequence: root.message.sequence,
            rootMessageId: null,
            // Admin (root author) has Bob's Reply (2) unread; Bob participates
            // through his own Reply, so Bob's root shows no Unread Replies.
            message:
              socket === bobSocket
                ? { ...editedRoot.message, unreadReplyCount: 0 }
                : editedRoot.message,
            rootThread: null,
          },
        });
        for (const socket of [adminSocket, bobSocket]) {
          const event = await waitForRealtimeEvent(
            socket,
            "message.updated",
            (candidate) => candidate.payload.message.id === root.message.id,
          );
          expect(event).toEqual(expectedRootEditFor(socket));
          expect(Object.keys(event.payload).sort()).toEqual(MESSAGE_EVENT_PAYLOAD_KEYS);
          expect(event.payload.message.body).toBe("Root edited live");
          expect(event.payload.message.editedAt).not.toBeNull();
          expect(event.payload.message.thread).toEqual({
            replyCount: 1,
            lastReplyAt: reply.message.createdAt,
            lastReplyAuthor: reply.message.author,
            version: 1,
          });
          expect(JSON.stringify(event)).not.toContain("@example.test");
        }

        // Reply edit: carries the root id and the root's current Thread summary.
        const editedReply = await editMessage(bob.client, reply.message.id, {
          body: "Reply edited live",
        });
        const expectedReplyEdit = {
          type: "message.updated",
          payload: {
            conversationId: room.channel.id,
            sequence: reply.message.sequence,
            rootMessageId: root.message.id,
            message: editedReply.message,
            rootThread: reply.thread,
          },
        };
        for (const socket of [adminSocket, bobSocket]) {
          const event = await waitForRealtimeEvent(
            socket,
            "message.updated",
            (candidate) => candidate.payload.message.id === reply.message.id,
          );
          expect(event).toEqual(expectedReplyEdit);
          expect(Object.keys(event.payload).sort()).toEqual(MESSAGE_EVENT_PAYLOAD_KEYS);
          expect(event.payload.message.thread).toBeNull();
          expect(event.payload.message.rootMessageId).toBe(root.message.id);
          expect(event.payload.rootThread).toEqual(reply.thread);
        }

        // Rejected edits from non-authors, Admins, and non-members emit nothing.
        expect((await patchMessage(bob.client, root.message.id, { body: "SHOULD_NOT_EMIT" })).status).toBe(403);
        expect((await patchMessage(admin.client, reply.message.id, { body: "SHOULD_NOT_EMIT" })).status).toBe(403);
        expect(
          (await patchMessage(carol.client, root.message.id, { body: "SHOULD_NOT_EMIT" })).status,
        ).toBe(403);
        const fence = await sendMessage(admin.client, admin.session.generalChannel.id, {
          body: "Fence after rejected edits",
        });
        for (const socket of sockets) {
          await waitForRealtimeEvent(
            socket,
            "message.created",
            (event) => event.payload.message.id === fence.message.id,
          );
        }
        expect(
          realtimeEventsOfType(carolSocket, "message.updated").filter(
            (event) => event.payload.conversationId === room.channel.id,
          ),
        ).toEqual([]);
        expect(JSON.stringify(carolSocket.messages)).not.toContain("Root edited live");
        for (const socket of [adminSocket, bobSocket]) {
          expect(
            realtimeEventsOfType(socket, "message.updated")
              .filter((event) => event.payload.conversationId === room.channel.id)
              .map((event) => event.payload.message.id),
          ).toEqual([root.message.id, reply.message.id]);
        }

        // A removed Member stops receiving edits even on an already-open socket.
        expect(
          (
            await admin.client.delete(
              `/api/channels/${room.channel.id}/members/${bob.response.json<AuthSessionResponse>().user.id}`,
            )
          ).status,
        ).toBe(200);
        const editedAfterRemoval = await editMessage(admin.client, root.message.id, {
          body: "Root edited after Bob removed",
        });
        await waitForRealtimeEvent(
          adminSocket,
          "message.updated",
          (event) =>
            event.payload.message.id === root.message.id &&
            event.payload.message.body === "Root edited after Bob removed",
        );
        const fenceAfterRemoval = await sendMessage(admin.client, admin.session.generalChannel.id, {
          body: "Fence after removal",
        });
        for (const socket of [adminSocket, bobSocket, carolSocket]) {
          await waitForRealtimeEvent(
            socket,
            "message.created",
            (event) => event.payload.message.id === fenceAfterRemoval.message.id,
          );
        }
        expect(
          realtimeEventsOfType(bobSocket, "message.updated").filter(
            (event) => event.payload.message.id === root.message.id,
          ),
        ).toHaveLength(1);
        expect(
          realtimeEventsOfType(bobSocket, "message.updated").some(
            (event) => event.payload.message.body === "Root edited after Bob removed",
          ),
        ).toBe(false);
        expect(
          (await fetchThread(admin.client, room.channel.id, root.message.id)).root.body,
        ).toBe(editedAfterRemoval.message.body);
      } finally {
        await closeAll(sockets);
      }
    });
  });

  it("delivers message.deleted with updated rootThread when Replies are deleted and preserves root Tombstones", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-delete-rt@example.test",
        handle: "bob-delete-rt",
        displayName: "Bob Delete RT",
      });
      const carol = await joinViaInvite(app, admin.client, {
        email: "carol-delete-rt@example.test",
        handle: "carol-delete-rt",
        displayName: "Carol Delete RT",
      });
      const room = await createChannel(admin.client, { slug: "realtime-deletes", visibility: "public" });
      expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);

      const adminSocket = await connectRealtime(app, admin.client);
      const bobSocket = await connectRealtime(app, bob.client);
      const carolSocket = await connectRealtime(app, carol.client);
      const sockets = [adminSocket, bobSocket, carolSocket];
      try {
        const root = await sendMessage(admin.client, room.channel.id, {
          body: "Root before live deletion",
        });
        const replyOne = await sendReply(bob.client, room.channel.id, root.message.id, {
          body: "Reply one before live deletion",
        });
        const replyTwo = await sendReply(admin.client, room.channel.id, root.message.id, {
          body: "Reply two before live deletion",
        });
        for (const socket of [adminSocket, bobSocket]) {
          for (const messageId of [root.message.id, replyOne.message.id, replyTwo.message.id]) {
            await waitForRealtimeEvent(
              socket,
              "message.created",
              (event) => event.payload.message.id === messageId,
            );
          }
        }

        // Deleting the newest Reply lowers replyCount and carries the updated rootThread.
        const deletedReplyTwo = await deleteMessage(admin.client, replyTwo.message.id);
        const expectedRootThreadAfterReplyTwo = {
          replyCount: 1,
          lastReplyAt: replyOne.message.createdAt,
          lastReplyAuthor: replyOne.message.author,
          version: 3,
        };
        const expectedReplyTwoDelete = {
          type: "message.deleted",
          payload: {
            conversationId: room.channel.id,
            sequence: replyTwo.message.sequence,
            rootMessageId: root.message.id,
            message: deletedReplyTwo.message,
            rootThread: expectedRootThreadAfterReplyTwo,
          },
        };
        for (const socket of [adminSocket, bobSocket]) {
          const event = await waitForRealtimeEvent(
            socket,
            "message.deleted",
            (candidate) => candidate.payload.message.id === replyTwo.message.id,
          );
          expect(event).toEqual(expectedReplyTwoDelete);
          expect(Object.keys(event.payload).sort()).toEqual(MESSAGE_EVENT_PAYLOAD_KEYS);
          expect(event.payload.message.body).toBe("");
          expect(event.payload.message.deletedAt).not.toBeNull();
          expect(event.payload.message.sequence).toBe(replyTwo.message.sequence);
          expect(event.payload.message.rootMessageId).toBe(root.message.id);
          expect(event.payload.message.thread).toBeNull();
          expect(JSON.stringify(event)).not.toContain("Reply two before live deletion");
          expect(JSON.stringify(event)).not.toContain("@example.test");
        }

        // Deleting the last Reply yields an empty summary at a higher version.
        const deletedReplyOne = await deleteMessage(bob.client, replyOne.message.id);
        const expectedRootThreadAfterReplyOne = {
          replyCount: 0,
          lastReplyAt: null,
          lastReplyAuthor: null,
          version: 4,
        };
        for (const socket of [adminSocket, bobSocket]) {
          const event = await waitForRealtimeEvent(
            socket,
            "message.deleted",
            (candidate) => candidate.payload.message.id === replyOne.message.id,
          );
          expect(event.payload).toEqual({
            conversationId: room.channel.id,
            sequence: replyOne.message.sequence,
            rootMessageId: root.message.id,
            message: deletedReplyOne.message,
            rootThread: expectedRootThreadAfterReplyOne,
          });
        }

        // Deleting the root keeps its Thread: rootThread is null and the Tombstone carries the current summary.
        const deletedRoot = await deleteMessage(admin.client, root.message.id);
        expect(deletedRoot.message.thread).toEqual(expectedRootThreadAfterReplyOne);
        for (const socket of [adminSocket, bobSocket]) {
          const event = await waitForRealtimeEvent(
            socket,
            "message.deleted",
            (candidate) => candidate.payload.message.id === root.message.id,
          );
          expect(event.payload).toEqual({
            conversationId: room.channel.id,
            sequence: root.message.sequence,
            rootMessageId: null,
            message: deletedRoot.message,
            rootThread: null,
          });
          expect(event.payload.message.thread).toEqual(expectedRootThreadAfterReplyOne);
          expect(event.payload.message.body).toBe("");
        }

        // A rejected second delete emits no event.
        expect((await requestDeleteMessage(admin.client, root.message.id)).status).toBe(409);
        const fence = await sendMessage(admin.client, admin.session.generalChannel.id, {
          body: "Fence after deletes",
        });
        for (const socket of sockets) {
          await waitForRealtimeEvent(
            socket,
            "message.created",
            (event) => event.payload.message.id === fence.message.id,
          );
        }
        expect(
          realtimeEventsOfType(carolSocket, "message.deleted").filter(
            (event) => event.payload.conversationId === room.channel.id,
          ),
        ).toEqual([]);
        expect(JSON.stringify(carolSocket.messages)).not.toContain("Root before live deletion");
        for (const socket of [adminSocket, bobSocket]) {
          expect(
            realtimeEventsOfType(socket, "message.deleted")
              .filter((event) => event.payload.conversationId === room.channel.id)
              .map((event) => event.payload.message.id),
          ).toEqual([replyTwo.message.id, replyOne.message.id, root.message.id]);
        }

        // The Thread remains readable for Conversation members with both Tombstoned Replies and the root Tombstone.
        const thread = await fetchThread(bob.client, room.channel.id, root.message.id);
        expect(thread.root.body).toBe("");
        expect(thread.root.deletedAt).not.toBeNull();
        expect(thread.replies.map((entry) => entry.body)).toEqual(["", ""]);
        expect(thread.replyCount).toBe(0);
      } finally {
        await closeAll(sockets);
      }
    });
  });

  it("isolates DM and private-Channel events to participants and sends public moderation Tombstones only to members", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-isolation-rt@example.test",
        handle: "bob-isolation-rt",
        displayName: "Bob Isolation RT",
      });
      const carol = await joinViaInvite(app, admin.client, {
        email: "carol-isolation-rt@example.test",
        handle: "carol-isolation-rt",
        displayName: "Carol Isolation RT",
      });
      const bobSession = bob.response.json<AuthSessionResponse>();
      const carolSession = carol.response.json<AuthSessionResponse>();
      const adminSocket = await connectRealtime(app, admin.client);
      const bobSocket = await connectRealtime(app, bob.client);
      const carolSocket = await connectRealtime(app, carol.client);
      const sockets = [adminSocket, bobSocket, carolSocket];
      try {
        // DM between Bob and Carol: only the two participants receive edit/delete events.
        const dmRoot = await sendDirectMessage(bob.client, carolSession.user.id, {
          body: "DM root before edits",
        });
        const dmReply = await sendReply(carol.client, dmRoot.conversation.id, dmRoot.message.id, {
          body: "DM reply before edit",
        });
        for (const socket of [bobSocket, carolSocket]) {
          for (const messageId of [dmRoot.message.id, dmReply.message.id]) {
            await waitForRealtimeEvent(
              socket,
              "message.created",
              (event) => event.payload.message.id === messageId,
            );
          }
        }
        const editedDmReply = await editMessage(carol.client, dmReply.message.id, {
          body: "DM reply edited",
        });
        for (const socket of [bobSocket, carolSocket]) {
          const event = await waitForRealtimeEvent(
            socket,
            "message.updated",
            (candidate) => candidate.payload.message.id === dmReply.message.id,
          );
          expect(event.payload.conversationId).toBe(dmRoot.conversation.id);
          expect(event.payload.rootMessageId).toBe(dmRoot.message.id);
          expect(event.payload.message).toEqual(editedDmReply.message);
        }
        const deletedDmRoot = await deleteMessage(bob.client, dmRoot.message.id);
        for (const socket of [bobSocket, carolSocket]) {
          const event = await waitForRealtimeEvent(
            socket,
            "message.deleted",
            (candidate) => candidate.payload.message.id === dmRoot.message.id,
          );
          // Bob (root author) has Carol's Reply unread; Carol participates via
          // her own Reply, so her root Tombstone shows no Unread Replies.
          const expectedMessage =
            socket === carolSocket
              ? { ...deletedDmRoot.message, unreadReplyCount: 0 }
              : deletedDmRoot.message;
          expect(event.payload).toEqual({
            conversationId: dmRoot.conversation.id,
            sequence: dmRoot.message.sequence,
            rootMessageId: null,
            message: expectedMessage,
            rootThread: null,
          });
          expect(event.payload.message.thread).toEqual({
            replyCount: 1,
            lastReplyAt: dmReply.message.createdAt,
            lastReplyAuthor: dmReply.message.author,
            version: 1,
          });
        }
        // Non-participant Admin moderation has no override in the DM and emits nothing.
        expect((await requestDeleteMessage(admin.client, dmReply.message.id)).status).toBe(404);
        expect((await patchMessage(admin.client, dmReply.message.id, { body: "No override" })).status).toBe(404);

        // Private Channel owned by Bob: non-member Admin gets not-found; only Bob's socket sees events.
        const privateRoom = await createChannel(bob.client, {
          slug: "realtime-private-isolation",
          visibility: "private",
        });
        const privateMessage = await sendMessage(bob.client, privateRoom.channel.id, {
          body: "Private live message",
        });
        await waitForRealtimeEvent(
          bobSocket,
          "message.created",
          (event) => event.payload.message.id === privateMessage.message.id,
        );
        expect((await requestDeleteMessage(admin.client, privateMessage.message.id)).status).toBe(404);
        expect((await patchMessage(admin.client, privateMessage.message.id, { body: "No" })).status).toBe(404);
        const privateEdit = await editMessage(bob.client, privateMessage.message.id, {
          body: "Private live message edited",
        });
        await waitForRealtimeEvent(
          bobSocket,
          "message.updated",
          (event) => event.payload.message.id === privateMessage.message.id,
        );
        const privateDelete = await deleteMessage(bob.client, privateMessage.message.id);
        await waitForRealtimeEvent(
          bobSocket,
          "message.deleted",
          (event) => event.payload.message.id === privateMessage.message.id,
        );
        expect(privateEdit.message.body).toBe("Private live message edited");
        expect(privateDelete.message.body).toBe("");

        // Public Channel moderation by a non-member Admin: members' sockets receive the Tombstone, the Admin's socket does not.
        const publicRoom = await createChannel(bob.client, {
          slug: "realtime-admin-moderation",
          visibility: "public",
        });
        const moderated = await sendMessage(bob.client, publicRoom.channel.id, {
          body: "Public message to moderate live",
        });
        await waitForRealtimeEvent(
          bobSocket,
          "message.created",
          (event) => event.payload.message.id === moderated.message.id,
        );
        const adminDelete = await deleteMessage(admin.client, moderated.message.id);
        expect(adminDelete.message.deletedAt).not.toBeNull();
        const moderatedEvent = await waitForRealtimeEvent(
          bobSocket,
          "message.deleted",
          (event) => event.payload.message.id === moderated.message.id,
        );
        // Bob is the root author (a participant), while the moderating Admin was
        // never a member; each viewer receives their own Thread fields.
        expect(moderatedEvent.payload).toEqual({
          conversationId: publicRoom.channel.id,
          sequence: moderated.message.sequence,
          rootMessageId: null,
          message: { ...adminDelete.message, threadParticipant: true },
          rootThread: null,
        });

        // Fence proves all three sockets are live; non-participants saw no DM/private/moderation events.
        const fence = await sendMessage(admin.client, admin.session.generalChannel.id, {
          body: "Fence after isolation checks",
        });
        for (const socket of sockets) {
          await waitForRealtimeEvent(
            socket,
            "message.created",
            (event) => event.payload.message.id === fence.message.id,
          );
        }
        expect(
          realtimeEvents(adminSocket).filter(
            (event) =>
              event.type !== "session.revoked" &&
              event.type !== "conversation.updated" &&
              event.type !== "user.updated" &&
              event.type !== "presence.snapshot" &&
              event.type !== "presence.updated" &&
              event.type !== "presence.changed" &&
              event.type !== "admin-reset.updated" &&
              event.type !== "later.updated" &&
              event.type !== "scheduled-messages.updated" &&
              event.type !== "alert-settings.updated" &&
              event.type !== "custom-emoji.added" &&
              event.type !== "custom-emoji.removed" &&
              event.payload.conversationId !== admin.session.generalChannel.id,
          ),
        ).toEqual([]);
        expect(
          realtimeEvents(adminSocket).filter(
            (event) => event.type === "message.updated" || event.type === "message.deleted",
          ),
        ).toEqual([]);
        expect(
          realtimeEvents(carolSocket).filter(
            (event) =>
              event.type === "message.created" &&
              event.payload.conversationId === publicRoom.channel.id,
          ),
        ).toEqual([]);
        expect(
          realtimeEventsOfType(bobSocket, "message.updated")
            .filter((event) => event.payload.conversationId === privateRoom.channel.id)
            .map((event) => event.payload.message.id),
        ).toEqual([privateMessage.message.id]);
        expect(
          realtimeEventsOfType(carolSocket, "message.deleted").filter(
            (event) => event.payload.conversationId === dmRoot.conversation.id,
          ),
        ).toHaveLength(1);
        expect(JSON.stringify(realtimeEvents(carolSocket))).not.toContain("Private live message");
        expect(JSON.stringify(realtimeEvents(adminSocket))).not.toContain("Public message to moderate live");
        expect(JSON.stringify(realtimeEvents(adminSocket))).not.toContain("DM root before edits");
      } finally {
        await closeAll(sockets);
      }
    });
  });

  it("has no replay for edits and deletions: reconnect plus HTTP re-fetch recovers the current state", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-reconnect-edit@example.test",
        handle: "bob-reconnect-edit",
        displayName: "Bob Reconnect Edit",
      });
      const room = await createChannel(admin.client, { slug: "realtime-edit-reconnect", visibility: "public" });
      expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);

      const firstSocket = await connectRealtime(app, bob.client);
      const root = await sendMessage(admin.client, room.channel.id, {
        body: "Root before edit reconnect",
      });
      const reply = await sendReply(bob.client, room.channel.id, root.message.id, {
        body: "Reply before delete reconnect",
      });
      await waitForRealtimeEvent(
        firstSocket,
        "message.created",
        (event) => event.payload.message.id === root.message.id,
      );
      await waitForRealtimeEvent(
        firstSocket,
        "message.created",
        (event) => event.payload.message.id === reply.message.id,
      );
      await editMessage(bob.client, reply.message.id, { body: "Reply edited while connected" });
      await waitForRealtimeEvent(
        firstSocket,
        "message.updated",
        (event) => event.payload.message.id === reply.message.id,
      );
      await firstSocket.close();

      // While offline: the Reply is deleted and the root is edited; neither event is replayed later.
      await deleteMessage(admin.client, reply.message.id);
      await editMessage(admin.client, root.message.id, { body: "Root edited while Bob was offline" });

      const secondSocket = await connectRealtime(app, bob.client);
      try {
        const fence = await sendMessage(admin.client, admin.session.generalChannel.id, {
          body: "Fence for reconnect edits",
        });
        await waitForRealtimeEvent(
          secondSocket,
          "message.created",
          (event) => event.payload.message.id === fence.message.id,
        );
        expect(
          realtimeEvents(secondSocket).filter(
            (event) =>
              event.type !== "session.revoked" &&
              event.type !== "conversation.updated" &&
              event.type !== "user.updated" &&
              event.type !== "presence.snapshot" &&
              event.type !== "presence.updated" &&
              event.type !== "presence.changed" &&
              event.type !== "admin-reset.updated" &&
              event.type !== "later.updated" &&
              event.type !== "scheduled-messages.updated" &&
              event.type !== "alert-settings.updated" &&
              event.type !== "custom-emoji.added" &&
              event.type !== "custom-emoji.removed" &&
              event.payload.conversationId !== admin.session.generalChannel.id,
          ),
        ).toEqual([]);

        // HTTP re-fetch recovers the edited root and the Tombstoned Reply with current Thread metadata.
        const timeline = await bob.client.get(
          `/api/conversations/${room.channel.id}/messages`,
        );
        expect(timeline.status).toBe(200);
        const timelineMessages = timeline.json<{ messages: Message[] }>().messages;
        expect(timelineMessages).toHaveLength(1);
        expect(timelineMessages[0]?.body).toBe("Root edited while Bob was offline");
        expect(timelineMessages[0]?.editedAt).not.toBeNull();
        expect(timelineMessages[0]?.thread).toEqual({
          replyCount: 0,
          lastReplyAt: null,
          lastReplyAuthor: null,
          version: 2,
        });
        const thread = await fetchThread(bob.client, room.channel.id, root.message.id);
        expect(thread.root.body).toBe("Root edited while Bob was offline");
        expect(thread.replies).toHaveLength(1);
        expect(thread.replies[0]?.deletedAt).not.toBeNull();
        expect(thread.replies[0]?.body).toBe("");
        expect(thread.replyCount).toBe(0);

        // New edits still arrive live after the reconnect.
        const liveRootEdit = await editMessage(admin.client, root.message.id, {
          body: "Root edited after reconnect",
        });
        const liveEvent = await waitForRealtimeEvent(
          secondSocket,
          "message.updated",
          (event) => event.payload.message.id === root.message.id,
        );
        expect(liveEvent.payload.message).toEqual(liveRootEdit.message);
        expect(liveEvent.payload.message.thread).toEqual({
          replyCount: 0,
          lastReplyAt: null,
          lastReplyAuthor: null,
          version: 2,
        });
      } finally {
        await secondSocket.close();
      }
    });
  });
});

describe("conversation.updated fanout", () => {
  it("notifies both DM participants with their own summary on DM creation and no one else", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-dm-events@example.test",
        handle: "bob-dm-events",
        displayName: "Bob DM Events",
      });
      const carol = await joinViaInvite(app, admin.client, {
        email: "carol-dm-events@example.test",
        handle: "carol-dm-events",
        displayName: "Carol DM Events",
      });
      const bobId = bob.response.json<AuthSessionResponse>().user.id;
      const carolId = carol.response.json<AuthSessionResponse>().user.id;
      expect(
        (
          await admin.client.patch(`/api/admin/members/${carolId}`, {
            json: { role: "admin" },
          })
        ).status,
      ).toBe(200);

      const adminTabA = await connectRealtime(app, admin.client);
      const adminTabB = await connectRealtime(app, admin.client);
      const bobSocket = await connectRealtime(app, bob.client);
      const carolSocket = await connectRealtime(app, carol.client);
      const sockets = [adminTabA, adminTabB, bobSocket, carolSocket];
      try {
        const first = await sendDirectMessage(admin.client, bobId, { body: "Conversation event DM" });
        const dmId = first.conversation.id;

        // Both participants (and every tab of each) receive their own per-User summary.
        for (const socket of [adminTabA, adminTabB]) {
          const event = await waitForRealtimeEvent(
            socket,
            "conversation.updated",
            (candidate) => candidate.payload.conversationId === dmId,
          );
          expect(event.payload.removed).toBe(false);
          expect(Object.keys(event.payload).sort()).toEqual(["conversation", "conversationId", "removed"]);
          expect(event.payload.conversation).toEqual(first.conversation);
          expect(event.payload.conversation).toEqual(await readConversationEntry(admin.client, dmId));
          expect(event.payload.conversation?.dm?.counterpart?.id).toBe(bobId);
        }
        const bobEvent = await waitForRealtimeEvent(
          bobSocket,
          "conversation.updated",
          (candidate) => candidate.payload.conversationId === dmId,
        );
        expect(bobEvent.payload.removed).toBe(false);
        expect(bobEvent.payload.conversation).toEqual(await readConversationEntry(bob.client, dmId));
        expect(bobEvent.payload.conversation?.dm?.counterpart?.id).toBe(admin.session.user.id);
        expect(bobEvent.payload.conversation?.lastActivityAt).toBe(first.message.createdAt);
        // The DM creator starts at the first Message; the recipient has it Unread.
        expect(bobEvent.payload.conversation?.unreadCount).toBe(1);
        expect(bobEvent.payload.conversation?.unreadMentionCount).toBe(0);
        expect(JSON.stringify(bobEvent)).not.toContain("@example.test");

        // Both participants also receive message.created for the same first Message.
        await waitForRealtimeEvent(
          bobSocket,
          "message.created",
          (candidate) => candidate.payload.message.id === first.message.id,
        );

        // Non-participant Admin receives no DM events; a #general fence proves the socket is live.
        const fence = await sendMessage(admin.client, admin.session.generalChannel.id, {
          body: "Fence after DM events",
        });
        await waitForRealtimeEvent(
          carolSocket,
          "message.created",
          (candidate) => candidate.payload.message.id === fence.message.id,
        );
        expect(
          realtimeEvents(carolSocket).filter(
            (event) =>
              (event.type === "conversation.updated" && event.payload.conversationId === dmId) ||
              (event.type === "message.created" && event.payload.conversationId === dmId),
          ),
        ).toEqual([]);

        // A later Message in the existing DM emits message.created only, not another Conversation update.
        const second = await sendMessage(bob.client, dmId, { body: "Second DM event check" });
        for (const socket of [adminTabA, adminTabB, bobSocket]) {
          await waitForRealtimeEvent(
            socket,
            "message.created",
            (candidate) => candidate.payload.message.id === second.message.id,
          );
        }
        const fence2 = await sendMessage(admin.client, admin.session.generalChannel.id, {
          body: "Fence after second DM Message",
        });
        for (const socket of [adminTabA, adminTabB, bobSocket]) {
          await waitForRealtimeEvent(
            socket,
            "message.created",
            (candidate) => candidate.payload.message.id === fence2.message.id,
          );
          expect(
            realtimeEventsOfType(socket, "conversation.updated").filter(
              (event) => event.payload.conversationId === dmId,
            ),
          ).toHaveLength(1);
        }
      } finally {
        await closeAll(sockets);
      }
    });
  });

  it("delivers Channel creation, join, add, and removal updates only to affected Members", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-membership@example.test",
        handle: "bob-membership",
        displayName: "Bob Membership",
      });
      const carol = await joinViaInvite(app, admin.client, {
        email: "carol-membership@example.test",
        handle: "carol-membership",
        displayName: "Carol Membership",
      });
      const dave = await joinViaInvite(app, admin.client, {
        email: "dave-membership@example.test",
        handle: "dave-membership",
        displayName: "Dave Membership",
      });
      const bobId = bob.response.json<AuthSessionResponse>().user.id;
      const carolId = carol.response.json<AuthSessionResponse>().user.id;
      const daveId = dave.response.json<AuthSessionResponse>().user.id;
      expect(
        (
          await admin.client.patch(`/api/admin/members/${daveId}`, {
            json: { role: "admin" },
          })
        ).status,
      ).toBe(200);

      const adminTabA = await connectRealtime(app, admin.client);
      const adminTabB = await connectRealtime(app, admin.client);
      const bobSocket = await connectRealtime(app, bob.client);
      const carolSocket = await connectRealtime(app, carol.client);
      const daveSocket = await connectRealtime(app, dave.client);
      const sockets = [adminTabA, adminTabB, bobSocket, carolSocket, daveSocket];
      try {
        // Channel creation is returned to the creator and pushed to the creator's tabs;
        // it is not broadcast as a global directory event.
        const room = await createChannel(admin.client, { slug: "membership-events", visibility: "public" });
        for (const socket of [adminTabA, adminTabB]) {
          const event = await waitForRealtimeEvent(
            socket,
            "conversation.updated",
            (candidate) => candidate.payload.conversationId === room.channel.id,
          );
          expect(event.payload.removed).toBe(false);
          expect(event.payload.conversation).toEqual({
            id: room.channel.id,
            kind: "channel",
            channel: { ...room.channel, joined: true },
            dm: null,
            lastActivityAt: null,
            unreadCount: 0,
            unreadMentionCount: 0,
            unreadThreadReplyCount: 0,
            unreadThreads: [],
            notificationPreference: "mentions",
            favoritedAt: null,
          });
        }

        // Seed a Message so join/update summaries carry lastActivityAt.
        const seed = await sendMessage(admin.client, room.channel.id, { body: "Seed message" });
        for (const socket of [adminTabA, adminTabB]) {
          await waitForRealtimeEvent(
            socket,
            "message.created",
            (candidate) => candidate.payload.message.id === seed.message.id,
          );
        }

        // Joining a public Channel updates only the joining Member's own sidebar.
        expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);
        const bobJoin = await waitForRealtimeEvent(
          bobSocket,
          "conversation.updated",
          (candidate) => candidate.payload.conversationId === room.channel.id,
        );
        expect(bobJoin.payload).toEqual({
          conversationId: room.channel.id,
          conversation: await readConversationEntry(bob.client, room.channel.id),
          removed: false,
        });
        expect(bobJoin.payload.conversation?.channel?.joined).toBe(true);
        expect(bobJoin.payload.conversation?.lastActivityAt).toBe(seed.message.createdAt);

        // Adding another Member notifies only that Member.
        expect(
          (
            await admin.client.post(`/api/channels/${room.channel.id}/members`, {
              json: { userId: carolId },
            })
          ).status,
        ).toBe(200);
        const carolJoin = await waitForRealtimeEvent(
          carolSocket,
          "conversation.updated",
          (candidate) => candidate.payload.conversationId === room.channel.id,
        );
        expect(carolJoin.payload).toEqual({
          conversationId: room.channel.id,
          conversation: await readConversationEntry(carol.client, room.channel.id),
          removed: false,
        });
        expect(carolJoin.payload.conversation?.channel?.joined).toBe(true);

        // Removing a Member tells that Member to drop the Conversation.
        expect(
          (await admin.client.delete(`/api/channels/${room.channel.id}/members/${carolId}`)).status,
        ).toBe(200);
        const carolRemoved = await waitForRealtimeEvent(
          carolSocket,
          "conversation.updated",
          (candidate) => candidate.payload.conversationId === room.channel.id && candidate.payload.removed,
        );
        expect(carolRemoved.payload).toEqual({
          conversationId: room.channel.id,
          conversation: null,
          removed: true,
        });

        // Leaving a Channel also drops it for the leaving Member only.
        expect((await bob.client.post(`/api/channels/${room.channel.id}/leave`)).status).toBe(200);
        const bobRemoved = await waitForRealtimeEvent(
          bobSocket,
          "conversation.updated",
          (candidate) => candidate.payload.conversationId === room.channel.id && candidate.payload.removed,
        );
        expect(bobRemoved.payload).toEqual({
          conversationId: room.channel.id,
          conversation: null,
          removed: true,
        });

        // A private Channel added to a Member reaches that Member; the non-member
        // Admin never receives private Conversation events.
        const privateRoom = await createChannel(admin.client, {
          slug: "membership-private",
          visibility: "private",
        });
        for (const socket of [adminTabA, adminTabB]) {
          await waitForRealtimeEvent(
            socket,
            "conversation.updated",
            (candidate) => candidate.payload.conversationId === privateRoom.channel.id,
          );
        }
        expect(
          (
            await admin.client.post(`/api/channels/${privateRoom.channel.id}/members`, {
              json: { userId: bobId },
            })
          ).status,
        ).toBe(200);
        const bobPrivate = await waitForRealtimeEvent(
          bobSocket,
          "conversation.updated",
          (candidate) => candidate.payload.conversationId === privateRoom.channel.id,
        );
        expect(bobPrivate.payload.removed).toBe(false);
        expect(bobPrivate.payload.conversation?.channel).toEqual({
          ...privateRoom.channel,
          joined: true,
        });
        expect(
          (await admin.client.delete(`/api/channels/${privateRoom.channel.id}/members/${bobId}`)).status,
        ).toBe(200);
        await waitForRealtimeEvent(
          bobSocket,
          "conversation.updated",
          (candidate) => candidate.payload.conversationId === privateRoom.channel.id && candidate.payload.removed,
        );

        // Fence in #general for every socket, then assert exact per-socket event lists.
        const fence = await sendMessage(admin.client, admin.session.generalChannel.id, {
          body: "Fence after membership events",
        });
        for (const socket of [adminTabA, adminTabB, bobSocket, carolSocket, daveSocket]) {
          await waitForRealtimeEvent(
            socket,
            "message.created",
            (candidate) => candidate.payload.message.id === fence.message.id,
          );
        }

        const eventIds = (socket: AppWebSocket): Array<[string, boolean]> =>
          realtimeEventsOfType(socket, "conversation.updated").map((event) => [
            event.payload.conversationId,
            event.payload.removed,
          ]);
        expect(eventIds(adminTabA)).toEqual([
          [room.channel.id, false],
          [privateRoom.channel.id, false],
        ]);
        expect(eventIds(adminTabB)).toEqual([
          [room.channel.id, false],
          [privateRoom.channel.id, false],
        ]);
        expect(eventIds(bobSocket)).toEqual([
          [room.channel.id, false],
          [room.channel.id, true],
          [privateRoom.channel.id, false],
          [privateRoom.channel.id, true],
        ]);
        expect(eventIds(carolSocket)).toEqual([
          [room.channel.id, false],
          [room.channel.id, true],
        ]);
        // Non-member Admin receives neither public membership changes nor private events.
        expect(eventIds(daveSocket)).toEqual([]);
        for (const socket of sockets) {
          const conversationEvents = realtimeEventsOfType(socket, "conversation.updated");
          expect(JSON.stringify(conversationEvents)).not.toContain("@example.test");
        }
      } finally {
        await closeAll(sockets);
      }
    });
  });

  it("does not emit conversation.updated for idempotent membership changes", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-idempotent@example.test",
        handle: "bob-idempotent",
        displayName: "Bob Idempotent",
      });
      const bobId = bob.response.json<AuthSessionResponse>().user.id;
      const room = await createChannel(admin.client, { slug: "idempotent-events", visibility: "public" });

      const bobSocket = await connectRealtime(app, bob.client);
      const adminSocket = await connectRealtime(app, admin.client);
      const sockets = [bobSocket, adminSocket];
      try {
        const fence = async (label: string): Promise<void> => {
          const sent = await sendMessage(admin.client, admin.session.generalChannel.id, {
            body: `Fence ${label}`,
          });
          await waitForRealtimeEvent(
            bobSocket,
            "message.created",
            (candidate) => candidate.payload.message.id === sent.message.id,
          );
          await waitForRealtimeEvent(
            adminSocket,
            "message.created",
            (candidate) => candidate.payload.message.id === sent.message.id,
          );
        };

        // First add emits one event; adding the same Member again emits none.
        expect((await admin.client.post(`/api/channels/${room.channel.id}/members`, { json: { userId: bobId } })).status).toBe(200);
        await waitForRealtimeEvent(
          bobSocket,
          "conversation.updated",
          (candidate) => candidate.payload.conversationId === room.channel.id,
        );
        await fence("after add");
        expect((await admin.client.post(`/api/channels/${room.channel.id}/members`, { json: { userId: bobId } })).status).toBe(200);
        await fence("after duplicate add");

        // First remove emits one removal; removing again is a no-op with no event.
        expect((await admin.client.delete(`/api/channels/${room.channel.id}/members/${bobId}`)).status).toBe(200);
        await waitForRealtimeEvent(
          bobSocket,
          "conversation.updated",
          (candidate) => candidate.payload.conversationId === room.channel.id && candidate.payload.removed,
        );
        await fence("after remove");
        expect((await admin.client.delete(`/api/channels/${room.channel.id}/members/${bobId}`)).status).toBe(200);
        await fence("after duplicate remove");

        // Joining and leaving twice emits only the changes.
        expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);
        await waitForRealtimeEvent(
          bobSocket,
          "conversation.updated",
          (candidate) => candidate.payload.conversationId === room.channel.id && !candidate.payload.removed,
        );
        await fence("after join");
        expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);
        await fence("after duplicate join");
        expect((await bob.client.post(`/api/channels/${room.channel.id}/leave`)).status).toBe(200);
        await waitForRealtimeEvent(
          bobSocket,
          "conversation.updated",
          (candidate) => candidate.payload.conversationId === room.channel.id && candidate.payload.removed,
        );
        await fence("after leave");
        expect((await bob.client.post(`/api/channels/${room.channel.id}/leave`)).status).toBe(200);
        await fence("after duplicate leave");

        expect(realtimeEventsOfType(bobSocket, "conversation.updated")).toHaveLength(4);
        expect(realtimeEventsOfType(adminSocket, "conversation.updated")).toHaveLength(0);
      } finally {
        await closeAll(sockets);
      }
    });
  });
});

describe("channel-members.updated fanout", () => {
  it.each(["public", "private"] as const)(
    "tells only the members of a %s Channel, by its id alone, each time someone joins, leaves, is added, or is removed",
    async (visibility) => {
      await withApp(async (app) => {
        const admin = await setupAdmin(app);
        const invite = (handle: string) =>
          joinViaInvite(app, admin.client, {
            email: `${handle}@example.test`,
            handle,
            displayName: handle,
          });
        const alice = await invite("alice-list");
        const bob = await invite("bob-list");
        const eve = await invite("eve-list");
        const bobId = bob.response.json<AuthSessionResponse>().user.id;
        const { channel } = await createChannel(alice.client, { slug: "live-list", visibility });

        const aliceSocket = await connectRealtime(app, alice.client);
        const bobSocket = await connectRealtime(app, bob.client);
        const eveSocket = await connectRealtime(app, eve.client);
        const adminSocket = await connectRealtime(app, admin.client);
        const sockets = [aliceSocket, bobSocket, eveSocket, adminSocket];
        const seen = new Map(sockets.map((socket) => [socket, 0]));
        /** Everything each socket heard about the Channel since the last call. */
        const heard = async (): Promise<unknown[][]> => {
          const fence = await sendMessage(admin.client, admin.session.generalChannel.id, {
            body: "Fence",
          });
          return Promise.all(
            sockets.map(async (socket) => {
              await waitForRealtimeEvent(
                socket,
                "message.created",
                (event) => event.payload.message.id === fence.message.id,
              );
              const events = realtimeEvents(socket).filter((event) =>
                JSON.stringify(event).includes(channel.id),
              );
              const from = seen.get(socket)!;
              seen.set(socket, events.length);
              return events.slice(from).map((event) =>
                event.type === "conversation.updated"
                  ? { type: event.type, removed: event.payload.removed }
                  : event,
              );
            }),
          );
        };
        const changed = { type: "channel-members.updated", payload: { conversationId: channel.id } };
        const gained = { type: "conversation.updated", removed: false };
        const lost = { type: "conversation.updated", removed: true };
        const nothing = [[], [], [], []];
        const members = `/api/channels/${channel.id}/members`;
        const expectOk = async (response: Promise<{ status: number }>): Promise<void> => {
          expect((await response).status).toBe(200);
        };

        try {
          await expectOk(alice.client.post(members, { json: { userId: bobId } }));
          expect(await heard()).toEqual([[changed], [gained, changed], [], []]);
          await expectOk(alice.client.post(members, { json: { userId: bobId } }));
          expect(await heard()).toEqual(nothing);

          await expectOk(alice.client.delete(`${members}/${bobId}`));
          expect(await heard()).toEqual([[changed], [lost], [], []]);
          await expectOk(alice.client.delete(`${members}/${bobId}`));
          expect(await heard()).toEqual(nothing);

          if (visibility === "public") {
            await expectOk(bob.client.post(`/api/channels/${channel.id}/join`));
            expect(await heard()).toEqual([[changed], [gained, changed], [], []]);
            await expectOk(bob.client.post(`/api/channels/${channel.id}/join`));
            expect(await heard()).toEqual(nothing);
          } else {
            // A private Channel can't be joined, and a refused attempt is not announced.
            expect((await bob.client.post(`/api/channels/${channel.id}/join`)).status).toBe(404);
            expect(await heard()).toEqual(nothing);
            await expectOk(alice.client.post(members, { json: { userId: bobId } }));
            await heard();
          }

          await expectOk(bob.client.post(`/api/channels/${channel.id}/leave`));
          expect(await heard()).toEqual([[changed], [lost], [], []]);
          if (visibility === "public") {
            await expectOk(bob.client.post(`/api/channels/${channel.id}/leave`));
            expect(await heard()).toEqual(nothing);
          }

          const timeline = await alice.client.get(`/api/conversations/${channel.id}/messages`);
          expect(timeline.json<{ messages: Message[] }>().messages).toEqual([]);
        } finally {
          await closeAll(sockets);
        }
      });
    },
  );
});

describe("channel-members.updated from Invites and Member administration", () => {
  /**
   * Returns a function that lists, for each socket, the Channel ids it was told
   * about since the last call. A Message in #general marks the end of each wait.
   */
  function followMemberLists(admin: AdminSession, sockets: readonly AppWebSocket[]) {
    const seen = new Map(sockets.map((socket) => [socket, 0]));
    return async (): Promise<string[][]> => {
      const fence = await sendMessage(admin.client, admin.session.generalChannel.id, {
        body: "Fence",
      });
      return Promise.all(
        sockets.map(async (socket) => {
          await waitForRealtimeEvent(
            socket,
            "message.created",
            (event) => event.payload.message.id === fence.message.id,
          );
          const events = realtimeEventsOfType(socket, "channel-members.updated");
          const from = seen.get(socket)!;
          seen.set(socket, events.length);
          return events.slice(from).map((event) => event.payload.conversationId).sort();
        }),
      );
    };
  }

  it("tells every Member that #general changed when someone accepts an Invite, and nobody when the Invite is refused", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const general = admin.session.generalChannel.id;
      const alice = await joinViaInvite(app, admin.client, { handle: "alice-accept" });
      const sockets = [
        await connectRealtime(app, admin.client),
        await connectRealtime(app, alice.client),
      ];
      const heard = followMemberLists(admin, sockets);

      try {
        const bob = await joinViaInvite(app, admin.client, { handle: "bob-accept" });
        expect(await heard()).toEqual([[general], [general]]);

        const again = await acceptInvite(app.client(), bob.invite.token, {
          handle: "bob-again",
          displayName: "Bob Again",
          password: bob.password,
        });
        expect(again.status).toBe(404);
        expect(await heard()).toEqual([[], []]);
      } finally {
        await closeAll(sockets);
      }
    });
  });

  it("tells the members of every affected Channel, and nobody else about a private one, when a Member is deactivated or reactivated, but not on a role change", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const general = admin.session.generalChannel.id;
      const alice = await joinViaInvite(app, admin.client, { handle: "alice-status" });
      const bob = await joinViaInvite(app, admin.client, { handle: "bob-status" });
      const eve = await joinViaInvite(app, admin.client, { handle: "eve-status" });
      const bobId = bob.response.json<AuthSessionResponse>().user.id;
      // Alice shares a public and a private Channel with Bob. Eve and the Admin are in neither.
      const { channel: open } = await createChannel(alice.client, {
        slug: "status-open",
        visibility: "public",
      });
      const { channel: closed } = await createChannel(alice.client, {
        slug: "status-closed",
        visibility: "private",
      });
      // Bob is not in this one, so nobody hears about it.
      await createChannel(alice.client, { slug: "status-without-bob", visibility: "public" });
      for (const channel of [open, closed]) {
        const added = await alice.client.post(`/api/channels/${channel.id}/members`, {
          json: { userId: bobId },
        });
        expect(added.status).toBe(200);
      }
      const update = async (json: { role?: string; status?: string }): Promise<void> => {
        const response = await admin.client.patch(`/api/admin/members/${bobId}`, { json });
        expect(response.status).toBe(200);
        // The Admin's answer does not say which private Channels Bob was in (ADR-0003).
        expect(response.bodyText).not.toContain(closed.id);
      };

      const sockets = [
        await connectRealtime(app, alice.client),
        await connectRealtime(app, eve.client),
        await connectRealtime(app, admin.client),
      ];
      const bobSocket = await connectRealtime(app, bob.client);
      const heard = followMemberLists(admin, sockets);
      const nothing = [[], [], []];

      try {
        await update({ status: "deactivated" });
        expect(await heard()).toEqual([
          [general, open.id, closed.id].sort(),
          [general],
          [general],
        ]);
        await waitForSessionRevoked(bobSocket, "membership_deactivated");
        await update({ status: "deactivated" });
        expect(await heard()).toEqual(nothing);

        // Reactivation brings back the public Channels, never the private one.
        await update({ status: "active" });
        expect(await heard()).toEqual([[general, open.id].sort(), [general], [general]]);
        await update({ status: "active" });
        expect(await heard()).toEqual(nothing);

        await update({ role: "admin" });
        await update({ role: "member" });
        expect(await heard()).toEqual(nothing);

        // One request can change both, and only the status counts.
        await update({ role: "admin", status: "deactivated" });
        expect(await heard()).toEqual([[general, open.id].sort(), [general], [general]]);

        // Bob's own tab was closed before any of this was sent.
        expect(realtimeEventsOfType(bobSocket, "channel-members.updated")).toEqual([]);
      } finally {
        await closeAll([...sockets, bobSocket]);
      }
    });
  });
});

describe("per-User WebSocket connection quota", () => {
  it("rejects excess upgrades per User with 429 rate_limited without disrupting active tabs or other Users", async () => {
    const app = await startApp({
      env: { MAX_WEBSOCKETS_PER_USER: "2" },
    });
    const sockets: AppWebSocket[] = [];
    try {
      const admin = await setupAdmin(app);
      const bobPassword = uniquePassword("bob-quota");
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-quota@example.test",
        handle: "bob-quota",
        displayName: "Bob Quota",
        password: bobPassword,
      });

      // Sign Bob in from a second browser session to prove the quota is per User,
      // not merely per session.
      const bobSecondClient = app.client();
      const secondSignIn = await bobSecondClient.post("/api/auth/login", {
        json: { email: "bob-quota@example.test", password: bobPassword },
      });
      expect(secondSignIn.status).toBe(200);

      // Bob opens 2 sockets (reaching the configured per-User cap of 2).
      const bobTab1 = await connectRealtime(app, bob.client);
      sockets.push(bobTab1);
      const bobTab2 = await connectRealtime(app, bob.client);
      sockets.push(bobTab2);

      // A 3rd upgrade for Bob on either the same session or a second session fails with 429.
      const sameSessionExcess = await rejection(
        connectWebSocket(app.baseUrl, "/ws", { jar: bob.client.jar }),
      );
      expectErrorBody(sameSessionExcess, 429, "rate_limited");

      const secondSessionExcess = await rejection(
        connectWebSocket(app.baseUrl, "/ws", { jar: bobSecondClient.jar }),
      );
      expectErrorBody(secondSessionExcess, 429, "rate_limited");

      // Another User's quota is independent: Admin can still open up to 2 sockets,
      // and Admin's 3rd upgrade is rejected with 429.
      const adminTab1 = await connectRealtime(app, admin.client);
      sockets.push(adminTab1);
      const adminTab2 = await connectRealtime(app, admin.client);
      sockets.push(adminTab2);
      const adminExcess = await rejection(
        connectWebSocket(app.baseUrl, "/ws", { jar: admin.client.jar }),
      );
      expectErrorBody(adminExcess, 429, "rate_limited");

      // Active sockets are completely unaffected by rejected excess upgrades and
      // continue receiving live Message and Read-position events.
      const firstMessage = await sendMessage(admin.client, admin.session.generalChannel.id, {
        body: "Still live after quota rejection",
      });
      for (const tab of [bobTab1, bobTab2, adminTab1, adminTab2]) {
        await waitForRealtimeEvent(
          tab,
          "message.created",
          (candidate) => candidate.payload.message.id === firstMessage.message.id,
        );
      }
      for (const tab of [bobTab1, bobTab2]) {
        await waitForRealtimeEvent(
          tab,
          "read-state.updated",
          (candidate) =>
            candidate.payload.conversationId === admin.session.generalChannel.id &&
            candidate.payload.conversationReadState?.latestSequence === 1,
        );
      }

      // Closing one of Bob's tabs frees a slot so a replacement connection succeeds
      // once the server processes the close handshake.
      await bobTab1.close();
      const bobTab3 = await pollUntil(
        async () => {
          try {
            return await connectRealtime(app, bobSecondClient);
          } catch (error) {
            if (error instanceof WebSocketUpgradeError && error.status === 429) {
              return null;
            }
            throw error;
          }
        },
        { timeoutMs: 5_000, intervalMs: 25, description: "Bob's freed WebSocket slot" },
      );
      sockets.push(bobTab3);

      // Reaching 2 again rejects a new excess connection cleanly.
      const overCapAgain = await rejection(
        connectWebSocket(app.baseUrl, "/ws", { jar: bob.client.jar }),
      );
      expectErrorBody(overCapAgain, 429, "rate_limited");

      // Both remaining active tabs (across two sessions of Bob) receive new events.
      const secondMessage = await sendMessage(admin.client, admin.session.generalChannel.id, {
        body: "Live on replacement tab",
      });
      for (const tab of [bobTab2, bobTab3]) {
        await waitForRealtimeEvent(
          tab,
          "message.created",
          (candidate) => candidate.payload.message.id === secondMessage.message.id,
        );
      }
    } finally {
      await closeAll(sockets);
      await app.stop();
    }
  });

  it("enforces per-User and per-IP /ws upgrade rate limits with Retry-After and rejects missing cookies at the edge", async () => {
    const app = await startApp({
      env: {
        TRUST_PROXY_CLIENT_IP: "true",
        REALTIME_UPGRADE_RATE_LIMIT_MAX: "2",
        REALTIME_UPGRADE_RATE_LIMIT_WINDOW_SECONDS: "60",
        REALTIME_UPGRADE_IP_RATE_LIMIT_MAX: "2",
        REALTIME_UPGRADE_IP_RATE_LIMIT_WINDOW_SECONDS: "60",
      },
    });
    const sockets: AppWebSocket[] = [];
    try {
      const admin = await setupAdmin(app);
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-ws-rl@example.test",
        handle: "bob-ws-rl",
        displayName: "Bob WS RL",
      });

      // 1. Per-User /ws upgrade throttle applies even when sockets are closed (not concurrent cap).
      const bob1 = await connectRealtime(app, bob.client);
      await bob1.close();
      const bob2 = await connectRealtime(app, bob.client);
      await bob2.close();

      const bobThrottled = await rejection(
        connectWebSocket(app.baseUrl, "/ws", { jar: bob.client.jar }),
      );
      expectErrorBody(bobThrottled, 429, "rate_limited");
      const bobRetryAfter = Number(bobThrottled.headers.get("retry-after"));
      expect(Number.isInteger(bobRetryAfter)).toBe(true);
      expect(bobRetryAfter).toBeGreaterThan(0);
      expect(bobRetryAfter).toBeLessThanOrEqual(60);

      // Admin's per-User upgrade bucket is unaffected.
      const adminSocket = await connectRealtime(app, admin.client);
      sockets.push(adminSocket);

      // 2. Missing-cookie /ws handshakes fail at the Worker edge without consuming the per-IP DO bucket.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const missingCookie = await rejection(
          connectWebSocket(app.baseUrl, "/ws", {
            headers: { "x-confab-client-ip": "2001:db8:abcd:1::1" },
          }),
        );
        expectErrorBody(missingCookie, 401, "unauthenticated");
      }

      // 3. Invalid-cookie /ws handshakes share the IPv6 /64 per-IP throttle bucket.
      const bad1 = await rejection(
        connectWebSocket(app.baseUrl, "/ws", {
          headers: {
            cookie: "confab_session=sess_invalid_1",
            "x-confab-client-ip": "2001:db8:abcd:1::1",
          },
        }),
      );
      expectErrorBody(bad1, 401, "unauthenticated");

      const bad2 = await rejection(
        connectWebSocket(app.baseUrl, "/ws", {
          headers: {
            cookie: "confab_session=sess_invalid_2",
            "x-confab-client-ip": "2001:db8:abcd:1::ffff",
          },
        }),
      );
      expectErrorBody(bad2, 401, "unauthenticated");

      const ipThrottled = await rejection(
        connectWebSocket(app.baseUrl, "/ws", {
          headers: {
            cookie: "confab_session=sess_invalid_3",
            "x-confab-client-ip": "2001:db8:abcd:1:1234::5",
          },
        }),
      );
      expectErrorBody(ipThrottled, 429, "rate_limited");
      const ipRetryAfter = Number(ipThrottled.headers.get("retry-after"));
      expect(Number.isInteger(ipRetryAfter)).toBe(true);
      expect(ipRetryAfter).toBeGreaterThan(0);
      expect(ipRetryAfter).toBeLessThanOrEqual(60);

      // A different IPv6 /64 prefix retains an independent unauthenticated bucket.
      const otherPrefix = await rejection(
        connectWebSocket(app.baseUrl, "/ws", {
          headers: {
            cookie: "confab_session=sess_invalid_4",
            "x-confab-client-ip": "2001:db8:abcd:2::1",
          },
        }),
      );
      expectErrorBody(otherPrefix, 401, "unauthenticated");

      // An authenticated User from the throttled /64 still upgrades cleanly.
      const adminFromSamePrefix = await connectWebSocket(app.baseUrl, "/ws", {
        jar: admin.client.jar,
        headers: { "x-confab-client-ip": "2001:db8:abcd:1::99" },
      });
      sockets.push(adminFromSamePrefix);
    } finally {
      await closeAll(sockets);
      await app.stop();
    }
  });

  it("refreshes Set-Cookie on a rolled /ws 101 upgrade and does not roll sessions on rejected 429 upgrades", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "confab-ws-session-roll-"));
    const findWorkspaceSqlitePath = async (): Promise<string> => {
      const doDir = path.join(dataDir, "confab-Workspace");
      for (const entry of await readdir(doDir)) {
        if (!entry.endsWith(".sqlite")) {
          continue;
        }
        const candidate = path.join(doDir, entry);
        const db = new DatabaseSync(candidate, { readOnly: true });
        try {
          const table = db
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sessions'")
            .get() as { name?: string } | undefined;
          if (table?.name === "sessions") {
            return candidate;
          }
        } finally {
          db.close();
        }
      }
      throw new Error(`No Workspace SQLite database found under ${doDir}`);
    };

    try {
      let token = "";
      let sessionId = "";
      let initialExpiresAt = "";

      // 1. Setup + immediate /ws upgrade inside the 1-hour interval:
      //    no Set-Cookie on 101, and timestamps stay untouched.
      const first = await startApp({ dataDir });
      try {
        const admin = await setupAdmin(first);
        token = admin.client.jar.get("confab_session") ?? "";
        expect(token).toMatch(/^sess_/);

        const initialSocket = await connectWebSocket(first.baseUrl, "/ws", {
          headers: { cookie: `confab_session=${token}` },
        });
        try {
          expect(initialSocket.upgradeHeaders.getSetCookie()).toEqual([]);
        } finally {
          await initialSocket.close();
        }
      } finally {
        await first.stop();
      }

      const sqlitePath = await findWorkspaceSqlitePath();
      const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
      {
        const db = new DatabaseSync(sqlitePath);
        try {
          const row = db
            .prepare("SELECT id, created_at, last_used_at, expires_at FROM sessions")
            .get() as {
            id: string;
            created_at: string;
            last_used_at: string;
            expires_at: string;
          };
          sessionId = row.id;
          initialExpiresAt = row.expires_at;
          expect(row.last_used_at).toBe(row.created_at);

          // Backdate last_used_at past SESSION_ROLL_INTERVAL_MS.
          db.prepare("UPDATE sessions SET last_used_at = ? WHERE id = ?").run(
            twoHoursAgo,
            sessionId,
          );
        } finally {
          db.close();
        }
      }

      // 2. Restart with MAX_WEBSOCKETS_PER_USER=1 and REALTIME_UPGRADE_RATE_LIMIT_MAX=10:
      //    First /ws upgrade rolls the session and emits Set-Cookie on the 101 response.
      //    Follow-up /ws upgrade within the new 1-hour interval emits NO Set-Cookie.
      const second = await startApp({
        dataDir,
        env: {
          MAX_WEBSOCKETS_PER_USER: "1",
          REALTIME_UPGRADE_RATE_LIMIT_MAX: "10",
          REALTIME_UPGRADE_RATE_LIMIT_WINDOW_SECONDS: "60",
        },
      });
      try {
        const rolledSocket = await connectWebSocket(second.baseUrl, "/ws", {
          headers: { cookie: `confab_session=${token}` },
        });
        try {
          const setCookies = rolledSocket.upgradeHeaders.getSetCookie();
          expect(setCookies).toHaveLength(1);
          expect(parseSetCookie(setCookies[0] ?? "")).toMatchObject({
            name: "confab_session",
            value: token,
            path: "/",
            httpOnly: true,
            sameSite: "lax",
            secure: false,
            maxAge: 2_592_000,
          });
        } finally {
          await rolledSocket.close();
        }

        const unrolledSocket = await connectWebSocket(second.baseUrl, "/ws", {
          headers: { cookie: `confab_session=${token}` },
        });
        try {
          expect(unrolledSocket.upgradeHeaders.getSetCookie()).toEqual([]);
        } finally {
          await unrolledSocket.close();
        }
      } finally {
        await second.stop();
      }

      // Confirm SQLite actually rolled forward, then backdate again to verify a
      // rejected 429 /ws upgrade does NOT roll the session.
      let rolledExpiresAt = "";
      {
        const db = new DatabaseSync(sqlitePath);
        try {
          const rolledRow = db
            .prepare("SELECT last_used_at, expires_at FROM sessions WHERE id = ?")
            .get(sessionId) as { last_used_at: string; expires_at: string };
          expect(Date.parse(rolledRow.last_used_at)).toBeGreaterThan(Date.parse(twoHoursAgo));
          expect(Date.parse(rolledRow.expires_at)).toBeGreaterThan(Date.parse(initialExpiresAt));
          rolledExpiresAt = rolledRow.expires_at;

          db.prepare("UPDATE sessions SET last_used_at = ? WHERE id = ?").run(
            twoHoursAgo,
            sessionId,
          );
          // Seed an exhausted per-User upgrade bucket so the next /ws upgrade gets 429.
          const userRow = db
            .prepare("SELECT user_id FROM sessions WHERE id = ?")
            .get(sessionId) as { user_id: string };
          const nowIso = new Date().toISOString();
          const futureIso = new Date(Date.now() + 60_000).toISOString();
          db.prepare(
            `INSERT INTO rate_limit_buckets (bucket, window_started_at, attempts, updated_at, expires_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(bucket) DO UPDATE SET
               window_started_at = excluded.window_started_at,
               attempts = excluded.attempts,
               updated_at = excluded.updated_at,
               expires_at = excluded.expires_at`,
          ).run(`realtime_upgrade:${userRow.user_id}`, nowIso, 1, nowIso, futureIso);
        } finally {
          db.close();
        }
      }

      const third = await startApp({
        dataDir,
        env: {
          REALTIME_UPGRADE_RATE_LIMIT_MAX: "1",
          REALTIME_UPGRADE_RATE_LIMIT_WINDOW_SECONDS: "60",
        },
      });
      try {
        const throttled = await rejection(
          connectWebSocket(third.baseUrl, "/ws", {
            headers: { cookie: `confab_session=${token}` },
          }),
        );
        expectErrorBody(throttled, 429, "rate_limited");
        expect(throttled.headers.getSetCookie()).toEqual([]);
      } finally {
        await third.stop();
      }

      {
        const db = new DatabaseSync(sqlitePath, { readOnly: true });
        try {
          const after429 = db
            .prepare("SELECT last_used_at, expires_at FROM sessions WHERE id = ?")
            .get(sessionId) as { last_used_at: string; expires_at: string };
          expect(after429).toEqual({
            last_used_at: twoHoursAgo,
            expires_at: rolledExpiresAt,
          });
        } finally {
          db.close();
        }
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("realtime user.updated broadcasts", () => {
  it("broadcasts email-free user.updated events for Display name, Avatar upload, and Avatar removal to active tabs and teammates, never to deactivated Users or revoked sessions", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-profile-rt@example.test",
        handle: "bob-profile-rt",
        displayName: "Bob Profile",
      });
      const carol = await joinViaInvite(app, admin.client, {
        email: "carol-profile-rt@example.test",
        handle: "carol-profile-rt",
        displayName: "Carol Deactivated",
      });
      const dave = await joinViaInvite(app, admin.client, {
        email: "dave-profile-rt@example.test",
        handle: "dave-profile-rt",
        displayName: "Dave SignedOut",
      });

      const bobUserId = bob.response.json<AuthSessionResponse>().user.id;
      const carolUserId = carol.response.json<AuthSessionResponse>().user.id;

      const adminSocket = await connectRealtime(app, admin.client);
      const bobTab1 = await connectRealtime(app, bob.client);
      const bobTab2 = await connectRealtime(app, bob.client);
      const carolSocket = await connectRealtime(app, carol.client);
      const daveSocket = await connectRealtime(app, dave.client);

      try {
        // Deactivate Carol and sign Dave out before Bob updates his profile.
        expect(
          (
            await admin.client.patch(`/api/admin/members/${encodeURIComponent(carolUserId)}`, {
              json: { status: "deactivated" },
            })
          ).status,
        ).toBe(200);
        await waitForSessionRevoked(carolSocket, "membership_deactivated");

        expect((await dave.client.post("/api/auth/logout")).status).toBe(200);
        await waitForSessionRevoked(daveSocket, "session_revoked");

        // 1. Bob updates his Display name -> Admin and both of Bob's tabs receive user.updated.
        const renameResponse = await bob.client.patch("/api/auth/me", {
          json: { displayName: "Bob Renamed" },
        });
        expect(renameResponse.status).toBe(200);
        const renamedSession = renameResponse.json<AuthSessionResponse>();

        for (const socket of [adminSocket, bobTab1, bobTab2]) {
          const event = await waitForRealtimeEvent(
            socket,
            "user.updated",
            (candidate) =>
              candidate.payload.user.id === bobUserId &&
              candidate.payload.user.displayName === "Bob Renamed",
          );
          expect(Object.keys(event.payload).sort()).toEqual(["user"]);
          expect(Object.keys(event.payload.user).sort()).toEqual([
            "avatar",
            "displayName",
            "handle",
            "id",
          ]);
          expect(isAvatar(event.payload.user.avatar)).toBe(true);
          expect(event.payload.user).toEqual({
            id: bobUserId,
            handle: "bob-profile-rt",
            displayName: "Bob Renamed",
            avatar: renamedSession.user.avatar,
          });
          // Never leaks email, role, status, or private metadata.
          const raw = JSON.stringify(event);
          expect(raw).not.toContain(bob.email);
          expect(raw).not.toContain("email");
          expect(raw).not.toContain("role");
          expect(raw).not.toContain("status");
        }

        // 2. Bob uploads an Avatar -> all active sockets receive user.updated with the new imageUrl.
        const uploaded = await uploadAvatar(bob.client, {
          bytes: minimalPngBytes(),
          contentType: "image/png",
        });
        const uploadedUrl = uploaded.imageUrl;
        expect(uploadedUrl).toMatch(/^\/api\/avatars\/avt_/);

        for (const socket of [adminSocket, bobTab1, bobTab2]) {
          const event = await waitForRealtimeEvent(
            socket,
            "user.updated",
            (candidate) =>
              candidate.payload.user.id === bobUserId &&
              candidate.payload.user.avatar.imageUrl === uploadedUrl,
          );
          expect(isAvatar(event.payload.user.avatar)).toBe(true);
          expect(event.payload.user.avatar).toEqual(uploaded.avatar);
        }

        // 3. Bob removes his Avatar -> all active sockets receive user.updated with imageUrl: null.
        const removed = await removeAvatar(bob.client);
        expect(removed.avatar.imageUrl).toBeNull();

        for (const socket of [adminSocket, bobTab1, bobTab2]) {
          await waitForRealtimeEvent(
            socket,
            "user.updated",
            (candidate) =>
              candidate.payload.user.id === bobUserId &&
              candidate.payload.user.avatar.imageUrl === null &&
              realtimeEventsOfType(socket, "user.updated").length === 3,
          );
        }

        // 4. An idempotent no-op Avatar removal emits no extra user.updated event.
        await removeAvatar(bob.client);
        // Send a sentinel message so we know the DO has flushed any pending frames.
        const sentinel = await sendMessage(bob.client, admin.session.generalChannel.id, {
          body: "Sentinel after noop avatar delete",
        });
        await waitForRealtimeEvent(
          adminSocket,
          "message.created",
          (candidate) => candidate.payload.message.id === sentinel.message.id,
        );
        expect(realtimeEventsOfType(adminSocket, "user.updated")).toHaveLength(3);

        // 5. Deactivated Carol and signed-out Dave received zero user.updated events.
        expect(realtimeEventsOfType(carolSocket, "user.updated")).toEqual([]);
        expect(realtimeEventsOfType(daveSocket, "user.updated")).toEqual([]);
      } finally {
        await closeAll([adminSocket, bobTab1, bobTab2, carolSocket, daveSocket]);
      }
    });
  });
});

describe("ephemeral online Presence", () => {
  it("pushes immediate presence.snapshot on connect and broadcasts 0->1 online and 1->0 offline transitions across multi-tab close", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-presence@example.test",
        handle: "bob-presence",
        displayName: "Bob Presence",
      });
      const adminId = admin.session.user.id;
      const bobId = bob.response.json<AuthSessionResponse>().user.id;

      const adminSocket = await connectRealtime(app, admin.client);
      const sockets: AppWebSocket[] = [adminSocket];
      try {
        // Admin is the only connected Member -> snapshot includes only Admin.
        const adminSnapshot = await waitForRealtimeEvent(adminSocket, "presence.snapshot");
        expect(adminSnapshot).toEqual({
          type: "presence.snapshot",
          payload: { onlineUserIds: [adminId] },
        });
        expect(realtimeEventsOfType(adminSocket, "presence.updated")).toEqual([]);

        // Bob opens tab 1 (0 -> 1): Bob receives snapshot with both IDs; Admin receives online diff.
        const bobTab1 = await connectRealtime(app, bob.client);
        sockets.push(bobTab1);
        const bobTab1Snapshot = await waitForRealtimeEvent(bobTab1, "presence.snapshot");
        expect(bobTab1Snapshot).toEqual({
          type: "presence.snapshot",
          payload: { onlineUserIds: [adminId, bobId].sort() },
        });
        const bobOnline = await waitForRealtimeEvent(
          adminSocket,
          "presence.updated",
          (event) => event.payload.userId === bobId && event.payload.status === "online",
        );
        expect(bobOnline).toEqual({
          type: "presence.updated",
          payload: { userId: bobId, status: "online" },
        });

        // Bob opens tab 2 (1 -> 2): Bob tab 2 gets snapshot, but NO extra online diff is sent to Admin.
        const bobTab2 = await connectRealtime(app, bob.client);
        sockets.push(bobTab2);
        const bobTab2Snapshot = await waitForRealtimeEvent(bobTab2, "presence.snapshot");
        expect(bobTab2Snapshot).toEqual({
          type: "presence.snapshot",
          payload: { onlineUserIds: [adminId, bobId].sort() },
        });

        // Closing Bob's tab 1 (2 -> 1) leaves Bob online: NO offline diff is emitted.
        await bobTab1.close();
        const fenceWhileOneTabOpen = await sendMessage(admin.client, admin.session.generalChannel.id, {
          body: "Fence while Bob still has tab 2",
        });
        await waitForRealtimeEvent(
          adminSocket,
          "message.created",
          (event) => event.payload.message.id === fenceWhileOneTabOpen.message.id,
        );
        expect(realtimeEventsOfType(adminSocket, "presence.updated")).toEqual([
          { type: "presence.updated", payload: { userId: bobId, status: "online" } },
        ]);

        // Closing Bob's last tab (1 -> 0) broadcasts offline to Admin.
        await bobTab2.close();
        const bobOffline = await waitForRealtimeEvent(
          adminSocket,
          "presence.updated",
          (event) => event.payload.userId === bobId && event.payload.status === "offline",
        );
        expect(bobOffline).toEqual({
          type: "presence.updated",
          payload: { userId: bobId, status: "offline" },
        });
        expect(realtimeEventsOfType(adminSocket, "presence.updated")).toEqual([
          { type: "presence.updated", payload: { userId: bobId, status: "online" } },
          { type: "presence.updated", payload: { userId: bobId, status: "offline" } },
        ]);

        // Unsolicited client frames still close with 1008 Policy Violation and transition the sender offline.
        const bobTab3 = await connectRealtime(app, bob.client);
        sockets.push(bobTab3);
        await waitForRealtimeEvent(
          adminSocket,
          "presence.updated",
          () =>
            realtimeEventsOfType(adminSocket, "presence.updated").filter(
              (event) => event.payload.userId === bobId && event.payload.status === "online",
            ).length === 2,
        );
        bobTab3.sendRaw("client-frame-not-allowed");
        expect(await bobTab3.closed).toEqual({ code: 1008, reason: "Policy Violation" });
        await waitForRealtimeEvent(
          adminSocket,
          "presence.updated",
          () =>
            realtimeEventsOfType(adminSocket, "presence.updated").filter(
              (event) => event.payload.userId === bobId && event.payload.status === "offline",
            ).length === 2,
        );
      } finally {
        await closeAll(sockets);
      }
    });
  });

  it("shares one announcement between changes that follow each other closely, and ends with the right Members online", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const members = [];
      for (const name of ["burst-a", "burst-b", "burst-c", "burst-d", "burst-e", "burst-f"]) {
        members.push(
          await joinViaInvite(app, admin.client, {
            email: `${name}@example.test`,
            handle: name,
            displayName: name,
          }),
        );
      }
      const memberIds = members.map((member) => member.response.json<AuthSessionResponse>().user.id);
      const everyone = [admin.session.user.id, ...memberIds].sort();

      const current = await connectWebSocket(app.baseUrl, "/ws?presence=changes", {
        jar: admin.client.jar,
      });
      const older = await connectRealtime(app, admin.client);
      const sockets: AppWebSocket[] = [current, older];
      const onlineOn = (socket: AppWebSocket): string[] => {
        const online = new Set<string>();
        for (const event of realtimeEvents(socket)) {
          if (event.type === "presence.snapshot") {
            online.clear();
            event.payload.onlineUserIds.forEach((id) => online.add(id));
          } else if (event.type === "presence.updated") {
            online[event.payload.status === "online" ? "add" : "delete"](event.payload.userId);
          } else if (event.type === "presence.changed") {
            event.payload.online.forEach((id) => online.add(id));
            event.payload.offline.forEach((id) => online.delete(id));
          }
        }
        return [...online].sort();
      };
      try {
        const opened = await Promise.all(members.map((member) => connectRealtime(app, member.client)));
        sockets.push(...opened);
        for (const socket of sockets) {
          await expect.poll(() => onlineOn(socket), { timeout: 5_000 }).toEqual(everyone);
        }
        expect(realtimeEventsOfType(current, "presence.changed").length).toBeGreaterThan(0);
        // A tab that did not ask for the shared frame never gets one it can't read.
        expect(realtimeEventsOfType(older, "presence.changed")).toEqual([]);

        await Promise.all(opened.map((socket) => socket.close()));
        for (const socket of [current, older]) {
          await expect.poll(() => onlineOn(socket), { timeout: 5_000 }).toEqual([admin.session.user.id]);
        }
      } finally {
        await closeAll(sockets);
      }
    });
  });

  it("broadcasts offline synchronously on logout, password reset, and Deactivation, and excludes deactivated Users from snapshots", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-pres-revoke@example.test",
        handle: "bob-pres-revoke",
        displayName: "Bob Revoke",
      });
      const carol = await joinViaInvite(app, admin.client, {
        email: "carol-pres-revoke@example.test",
        handle: "carol-pres-revoke",
        displayName: "Carol Revoke",
      });
      const dave = await joinViaInvite(app, admin.client, {
        email: "dave-pres-revoke@example.test",
        handle: "dave-pres-revoke",
        displayName: "Dave Revoke",
      });
      const adminId = admin.session.user.id;
      const bobId = bob.response.json<AuthSessionResponse>().user.id;
      const carolId = carol.response.json<AuthSessionResponse>().user.id;
      const daveId = dave.response.json<AuthSessionResponse>().user.id;

      // Bob also signs in on a second independent device session.
      const bobDevice2 = app.client();
      expect(
        (
          await bobDevice2.post("/api/auth/login", {
            json: { email: bob.email, password: bob.password },
          })
        ).status,
      ).toBe(200);

      const adminSocket = await connectRealtime(app, admin.client);
      const bobDev1Socket = await connectRealtime(app, bob.client);
      const bobDev2Socket = await connectRealtime(app, bobDevice2);
      const carolSocket = await connectRealtime(app, carol.client);
      const daveSocket = await connectRealtime(app, dave.client);
      const sockets: AppWebSocket[] = [
        adminSocket,
        bobDev1Socket,
        bobDev2Socket,
        carolSocket,
        daveSocket,
      ];

      try {
        for (const userId of [bobId, carolId, daveId]) {
          await waitForRealtimeEvent(
            adminSocket,
            "presence.updated",
            (event) => event.payload.userId === userId && event.payload.status === "online",
          );
        }

        // 1. Bob logs out of Device 1 only -> stays online because Device 2 is still connected.
        expect((await bob.client.post("/api/auth/logout")).status).toBe(200);
        await waitForSessionRevoked(bobDev1Socket, "session_revoked");
        const fenceAfterDev1Logout = await sendMessage(admin.client, admin.session.generalChannel.id, {
          body: "Fence after Bob device 1 logout",
        });
        await waitForRealtimeEvent(
          adminSocket,
          "message.created",
          (event) => event.payload.message.id === fenceAfterDev1Logout.message.id,
        );
        expect(
          realtimeEventsOfType(adminSocket, "presence.updated").filter(
            (event) => event.payload.userId === bobId && event.payload.status === "offline",
          ),
        ).toEqual([]);

        // Bob logs out of Device 2 -> 1 -> 0 triggers immediate offline broadcast.
        expect((await bobDevice2.post("/api/auth/logout")).status).toBe(200);
        await waitForSessionRevoked(bobDev2Socket, "session_revoked");
        await waitForRealtimeEvent(
          adminSocket,
          "presence.updated",
          (event) => event.payload.userId === bobId && event.payload.status === "offline",
        );

        // 2. Carol completes a password reset -> revokes all sessions -> offline broadcast.
        const reset = await createPasswordReset(admin.client, carolId);
        expect(
          (await acceptPasswordReset(app.client(), reset.token, uniquePassword("carol-reset")))
            .status,
        ).toBe(200);
        await waitForSessionRevoked(carolSocket, "session_revoked");
        await waitForRealtimeEvent(
          adminSocket,
          "presence.updated",
          (event) => event.payload.userId === carolId && event.payload.status === "offline",
        );

        // 3. Admin deactivates Dave -> revokes all sockets -> immediate offline broadcast.
        expect(
          (
            await admin.client.patch(`/api/admin/members/${daveId}`, {
              json: { status: "deactivated" },
            })
          ).status,
        ).toBe(200);
        await waitForSessionRevoked(daveSocket, "membership_deactivated");
        await waitForRealtimeEvent(
          adminSocket,
          "presence.updated",
          (event) => event.payload.userId === daveId && event.payload.status === "offline",
        );

        // 4. A freshly connecting Member sees only active connected Members in presence.snapshot.
        const adminSecondTab = await connectRealtime(app, admin.client);
        sockets.push(adminSecondTab);
        const freshSnapshot = await waitForRealtimeEvent(adminSecondTab, "presence.snapshot");
        expect(freshSnapshot).toEqual({
          type: "presence.snapshot",
          payload: { onlineUserIds: [adminId] },
        });
        expect(freshSnapshot.payload.onlineUserIds).not.toContain(bobId);
        expect(freshSnapshot.payload.onlineUserIds).not.toContain(carolId);
        expect(freshSnapshot.payload.onlineUserIds).not.toContain(daveId);

        // No email addresses ever appear in Presence events.
        expect(JSON.stringify(realtimeEventsOfType(adminSocket, "presence.updated"))).not.toContain(
          "@example.test",
        );
      } finally {
        await closeAll(sockets);
      }
    });
  });

  it("broadcasts presence.updated (offline) once when a publish passively revokes a User's last expired socket", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "confab-presence-passive-expire-"));
    const findWorkspaceSqlitePath = async (): Promise<string> => {
      const doDir = path.join(dataDir, "confab-Workspace");
      const entries = await readdir(doDir);
      for (const entry of entries) {
        if (!entry.endsWith(".sqlite")) {
          continue;
        }
        const candidate = path.join(doDir, entry);
        const db = new DatabaseSync(candidate, { readOnly: true });
        try {
          const table = db
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sessions'")
            .get() as { name?: string } | undefined;
          if (table?.name === "sessions") {
            return candidate;
          }
        } finally {
          db.close();
        }
      }
      throw new Error(`No Workspace SQLite database found under ${doDir}`);
    };

    try {
      let bobToken = "";
      let bobId = "";
      let generalId = "";

      const first = await startApp({ dataDir });
      try {
        const admin = await setupAdmin(first);
        const bob = await joinViaInvite(first, admin.client, {
          email: "bob-passive-expire@example.test",
          handle: "bob-passive-expire",
          displayName: "Bob Passive Expire",
        });
        bobToken = bob.client.jar.get("confab_session") ?? "";
        bobId = bob.response.json<AuthSessionResponse>().user.id;
        generalId = admin.session.generalChannel.id;
      } finally {
        await first.stop();
      }

      // Shorten Bob's session lifetime so it stays valid long enough to upgrade /ws,
      // then passively expires by wall clock before the next fanout without rolling.
      const sqlitePath = await findWorkspaceSqlitePath();
      const nowMs = Date.now();
      const bobExpiresAtMs = nowMs + 2_500;
      {
        const db = new DatabaseSync(sqlitePath);
        try {
          db.prepare(
            "UPDATE sessions SET last_used_at = ?, expires_at = ? WHERE user_id = ?",
          ).run(new Date(nowMs).toISOString(), new Date(bobExpiresAtMs).toISOString(), bobId);
        } finally {
          db.close();
        }
      }

      // The data directory goes away with this app, so stop() needn't wait for a clean flush.
      const second = await startApp({ dataDir, stopTimeoutMs: 500 });
      try {
        const adminClient = second.client();
        expect(
          (
            await adminClient.post("/api/auth/login", {
              json: { email: ADMIN_INPUT.email, password: ADMIN_INPUT.password },
            })
          ).status,
        ).toBe(200);
        const adminSocket = await connectRealtime(second, adminClient);
        const bobSocket = await connectWebSocket(second.baseUrl, "/ws", {
          headers: { cookie: `confab_session=${bobToken}` },
        });
        const sockets: AppWebSocket[] = [adminSocket, bobSocket];
        try {
          await waitForRealtimeEvent(
            adminSocket,
            "presence.updated",
            (event) => event.payload.userId === bobId && event.payload.status === "online",
          );

          // Wait until Bob's session has passively expired by wall clock.
          await pollUntil(() => Date.now() > bobExpiresAtMs + 100, {
            timeoutMs: 6_000,
            intervalMs: 50,
            description: "Bob's session to passively expire",
          });

          // A #general send has Bob in its audience: it revokes his expired socket
          // and broadcasts presence.updated ("offline") to Admin.
          const trigger = await sendMessage(adminClient, generalId, {
            body: "Trigger passive socket revocation",
          });
          await waitForSessionRevoked(bobSocket, "session_revoked");
          expect(await bobSocket.closed).toEqual({
            code: 4001,
            reason: "session_revoked",
          });
          await waitForRealtimeEvent(
            adminSocket,
            "presence.updated",
            (event) => event.payload.userId === bobId && event.payload.status === "offline",
          );
          await waitForRealtimeEvent(
            adminSocket,
            "message.created",
            (event) => event.payload.message.id === trigger.message.id,
          );

          // Fence after close confirms workerd's webSocketClose did NOT emit a duplicate offline event.
          const fence = await sendMessage(adminClient, generalId, {
            body: "Fence after passive offline broadcast",
          });
          await waitForRealtimeEvent(
            adminSocket,
            "message.created",
            (event) => event.payload.message.id === fence.message.id,
          );
          expect(
            realtimeEventsOfType(adminSocket, "presence.updated").filter(
              (event) => event.payload.userId === bobId && event.payload.status === "offline",
            ),
          ).toHaveLength(1);
        } finally {
          await closeAll(sockets);
        }
      } finally {
        await second.stop();
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 30_000);
});
