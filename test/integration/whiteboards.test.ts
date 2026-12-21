import { describe, expect, it } from "vitest";

import type { ApiErrorBody, AuthSessionResponse } from "../../src/shared/api";
import type {
  SaveWhiteboardElementsResponse,
  Whiteboard,
  WhiteboardDetailResponse,
  WhiteboardListResponse,
  WhiteboardResponse,
} from "../../src/shared/whiteboards";
import {
  completeFirstRunSetup,
  connectRealtime,
  createChannel,
  joinViaInvite,
  realtimeEventsOfType,
  startApp,
  waitForRealtimeEvent,
  type HttpClient,
  type RunningApp,
  type StartAppOptions,
} from "../harness";

const ADMIN_INPUT = {
  workspaceName: "Whiteboards Workspace",
  email: "admin-wbd@example.test",
  handle: "admin-wbd",
  displayName: "Admin Wbd",
  password: "correct-horse-battery",
} as const;

async function withApp<T>(
  fn: (app: RunningApp) => Promise<T>,
  options?: StartAppOptions,
): Promise<T> {
  const app = await startApp(options);
  try {
    return await fn(app);
  } finally {
    await app.stop();
  }
}

async function member(app: RunningApp, admin: HttpClient, name: string) {
  const joined = await joinViaInvite(app, admin, {
    email: `${name}@example.test`,
    handle: name,
    displayName: name,
  });
  return { client: joined.client, id: joined.response.json<AuthSessionResponse>().user.id };
}

async function newWhiteboard(
  client: HttpClient,
  channelId: string,
  name: string,
): Promise<Whiteboard> {
  const response = await client.post(`/api/channels/${channelId}/whiteboards`, { json: { name } });
  expect(response.status).toBe(201);
  return response.json<WhiteboardResponse>().whiteboard;
}

function shape(id: string, fields: Record<string, unknown> = {}) {
  return {
    id,
    type: "rectangle",
    x: 0,
    y: 0,
    width: 10,
    height: 10,
    version: 1,
    versionNonce: 500,
    isDeleted: false,
    ...fields,
  };
}

function save(client: HttpClient, whiteboardId: string, elements: unknown) {
  return client.post(`/api/whiteboards/${whiteboardId}/elements`, { json: { elements } });
}

async function read(client: HttpClient, whiteboardId: string, since?: number) {
  const query = since === undefined ? "" : `?since=${since}`;
  const response = await client.get(`/api/whiteboards/${whiteboardId}${query}`);
  expect(response.status).toBe(200);
  return response.json<WhiteboardDetailResponse>();
}

function code(response: { json<T>(): T }): string {
  return response.json<ApiErrorBody>().error.code;
}

describe("Channel Whiteboards", () => {
  it("merges drawing from two members and announces every change", async () => {
    await withApp(async (app) => {
      const setup = await completeFirstRunSetup(app, ADMIN_INPUT);
      const generalId = setup.response.json<AuthSessionResponse>().generalChannel.id;
      const alice = await member(app, setup.client, "alice");
      const bob = await member(app, setup.client, "bob");
      const socket = await connectRealtime(app, bob.client);
      try {
        const board = await newWhiteboard(alice.client, generalId, "  Launch   plan ");
        expect(board).toMatchObject({ name: "Launch plan", version: 1 });
        expect(board.createdBy.id).toBe(alice.id);

        const first = await save(alice.client, board.id, [
          shape("a", { strokeColor: "#1e1e1e" }),
          shape("b"),
        ]);
        expect(first.status).toBe(200);
        expect(first.json<SaveWhiteboardElementsResponse>()).toMatchObject({
          whiteboard: { version: 2 },
          newer: [],
        });
        const second = await save(bob.client, board.id, [shape("c", { type: "ellipse" })]);
        expect(second.json<SaveWhiteboardElementsResponse>().whiteboard.version).toBe(3);
        await waitForRealtimeEvent(
          socket,
          "whiteboard.updated",
          (event) => event.payload.whiteboard?.version === 3,
        );

        const all = await read(bob.client, board.id);
        expect(all.elements.map((element) => element.id).sort()).toEqual(["a", "b", "c"]);
        expect(all.elements.find((element) => element.id === "a")?.strokeColor).toBe("#1e1e1e");
        expect((await read(alice.client, board.id, 2)).elements.map(({ id }) => id)).toEqual(["c"]);

        // Same shape, same version: the lower nonce wins whichever arrives first.
        await save(alice.client, board.id, [shape("a", { version: 2, versionNonce: 9, x: 1 })]);
        const lost = await save(bob.client, board.id, [
          shape("a", { version: 2, versionNonce: 10, x: 2 }),
        ]);
        expect(lost.json<SaveWhiteboardElementsResponse>()).toMatchObject({
          whiteboard: { version: 4 },
          newer: [{ id: "a", x: 1 }],
        });
        // Sending a stored edit again changes and announces nothing.
        const repeat = await save(alice.client, board.id, [
          shape("a", { version: 2, versionNonce: 9, x: 1 }),
        ]);
        expect(repeat.json<SaveWhiteboardElementsResponse>()).toMatchObject({
          whiteboard: { version: 4 },
          newer: [],
        });

        // A deleted shape leaves the drawing, but an open editor still hears of it.
        await save(alice.client, board.id, [shape("b", { version: 2, isDeleted: true })]);
        const after = await read(bob.client, board.id);
        expect(after.elements.map((element) => element.id).sort()).toEqual(["a", "c"]);
        expect((await read(bob.client, board.id, 4)).elements).toMatchObject([
          { id: "b", isDeleted: true },
        ]);

        const renamed = await bob.client.patch(`/api/whiteboards/${board.id}`, {
          json: { name: "Launch" },
        });
        expect(renamed.json<WhiteboardResponse>().whiteboard).toMatchObject({
          name: "Launch",
          version: 6,
        });

        expect(code(await bob.client.delete(`/api/whiteboards/${board.id}`))).toBe(
          "whiteboard_delete_forbidden",
        );
        expect((await alice.client.delete(`/api/whiteboards/${board.id}`)).status).toBe(200);
        await waitForRealtimeEvent(
          socket,
          "whiteboard.updated",
          (event) => event.payload.whiteboard === null,
        );
        expect(code(await bob.client.get(`/api/whiteboards/${board.id}`))).toBe(
          "whiteboard_not_found",
        );
        const list = await bob.client.get(`/api/channels/${generalId}/whiteboards`);
        expect(list.json<WhiteboardListResponse>().whiteboards).toEqual([]);
      } finally {
        await socket.close();
      }
    });
  });

  it("hides a private Channel's Whiteboards from everyone outside it, Admins included", async () => {
    await withApp(async (app) => {
      const setup = await completeFirstRunSetup(app, ADMIN_INPUT);
      const admin = setup.client;
      const alice = await member(app, admin, "alice");
      const secret = (await createChannel(alice.client, { slug: "secret", visibility: "private" }))
        .channel;
      const adminSocket = await connectRealtime(app, admin);
      try {
        const board = await newWhiteboard(alice.client, secret.id, "Hidden");
        await save(alice.client, board.id, [shape("a")]);
        const attempts = [
          await admin.get(`/api/whiteboards/${board.id}`),
          await save(admin, board.id, [shape("a", { version: 9 })]),
          await admin.patch(`/api/whiteboards/${board.id}`, { json: { name: "Mine" } }),
          await admin.delete(`/api/whiteboards/${board.id}`),
        ];
        for (const response of attempts) {
          expect(response.status).toBe(404);
          expect(code(response)).toBe("whiteboard_not_found");
        }
        expect((await admin.get(`/api/channels/${secret.id}/whiteboards`)).status).toBe(404);
        expect((await admin.get("/api/whiteboards/wbd_unknown")).json()).toEqual(
          attempts[0]!.json(),
        );

        // A public board as a fence: the private one's events would have come first.
        const general = setup.response.json<AuthSessionResponse>().generalChannel.id;
        await newWhiteboard(alice.client, general, "Open");
        await waitForRealtimeEvent(
          adminSocket,
          "whiteboard.updated",
          (event) => event.payload.whiteboard?.name === "Open",
        );
        expect(realtimeEventsOfType(adminSocket, "whiteboard.updated")).toHaveLength(1);
      } finally {
        await adminSocket.close();
      }
    });
  });

  it("refuses unsafe, unsupported, oversized, and too frequent changes", async () => {
    await withApp(
      async (app) => {
        const setup = await completeFirstRunSetup(app, ADMIN_INPUT);
        const admin = setup.client;
        const generalId = setup.response.json<AuthSessionResponse>().generalChannel.id;
        const board = await newWhiteboard(admin, generalId, "Board");
        for (const element of [
          shape("a", { link: "javascript:alert(1)" }),
          shape("a", { type: "image" }),
          shape("a", { type: "embeddable" }),
          shape("a", { version: 0 }),
          shape("a", { x: "0" }),
          shape("../a"),
        ]) {
          expect((await save(admin, board.id, [shape("ok"), element])).status).toBe(422);
        }
        expect((await save(admin, board.id, [shape("a"), shape("a")])).status).toBe(422);
        expect((await save(admin, board.id, [])).status).toBe(422);
        expect(
          code(await save(admin, board.id, [shape("a", { text: "x".repeat(256 * 1024) })])),
        ).toBe("whiteboard_element_too_large");
        expect((await admin.get(`/api/whiteboards/${board.id}?since=x`)).status).toBe(422);
        expect((await read(admin, board.id)).elements).toEqual([]);

        // Creating it was one change; two saves reach the limit of three.
        await save(admin, board.id, [shape("a", { link: "https://example.test/" })]);
        await save(admin, board.id, [shape("b")]);
        const limited = await save(admin, board.id, [shape("c")]);
        expect(limited.status).toBe(429);
      },
      { env: { WHITEBOARD_WRITE_RATE_LIMIT_MAX: "3" } },
    );
  });
});
