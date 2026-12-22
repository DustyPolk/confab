import { describe, expect, it } from "vitest";
import * as Y from "yjs";

import type { ApiErrorBody, AuthSessionResponse } from "../../src/shared/api";
import {
  MAX_NOTE_SIZE,
  NOTE_FORMAT,
  decodeUpdate,
  encodeUpdate,
  type Note,
  type NoteDetailResponse,
  type NoteListResponse,
  type NoteResponse,
} from "../../src/shared/notes";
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
  workspaceName: "Notes Workspace",
  email: "admin-note@example.test",
  handle: "admin-note",
  displayName: "Admin Note",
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

async function newNote(client: HttpClient, channelId: string, name: string): Promise<Note> {
  const response = await client.post(`/api/channels/${channelId}/notes`, { json: { name } });
  expect(response.status).toBe(201);
  return response.json<NoteResponse>().note;
}

/** The update for typing `text` at `index` in a document that already has `base`. */
function typed(text: string, index = 0, base: Uint8Array[] = []): Uint8Array {
  const doc = new Y.Doc();
  base.forEach((update) => Y.applyUpdate(doc, update));
  const before = Y.encodeStateVector(doc);
  doc.getText("text").insert(index, text);
  return Y.encodeStateAsUpdate(doc, before);
}

function save(client: HttpClient, noteId: string, update: Uint8Array, format = NOTE_FORMAT) {
  return client.post(`/api/notes/${noteId}/updates`, {
    json: { format, update: encodeUpdate(update) },
  });
}

async function read(client: HttpClient, noteId: string, since?: number) {
  const query = since === undefined ? "" : `?since=${since}`;
  const response = await client.get(`/api/notes/${noteId}${query}`);
  expect(response.status).toBe(200);
  const detail = response.json<NoteDetailResponse>();
  return { ...detail, updates: detail.updates.map((update) => decodeUpdate(update)!) };
}

function textOf(updates: Uint8Array[]): string {
  const doc = new Y.Doc();
  updates.forEach((update) => Y.applyUpdate(doc, update));
  return doc.getText("text").toString();
}

function code(response: { json<T>(): T }): string {
  return response.json<ApiErrorBody>().error.code;
}

describe("Channel Notes", () => {
  it("merges writing from two members and announces every change", async () => {
    await withApp(async (app) => {
      const setup = await completeFirstRunSetup(app, ADMIN_INPUT);
      const generalId = setup.response.json<AuthSessionResponse>().generalChannel.id;
      const alice = await member(app, setup.client, "alice");
      const bob = await member(app, setup.client, "bob");
      const socket = await connectRealtime(app, bob.client);
      try {
        const note = await newNote(alice.client, generalId, "  Launch   plan ");
        expect(note).toMatchObject({ name: "Launch plan", version: 1 });
        expect(note.createdBy.id).toBe(alice.id);
        expect(await read(bob.client, note.id)).toMatchObject({ format: NOTE_FORMAT, updates: [] });

        const first = typed("We ship.");
        expect((await save(alice.client, note.id, first)).status).toBe(200);
        // Both saw "We ship." and wrote at the same time.
        await save(alice.client, note.id, typed("Yes! ", 0, [first]));
        const saved = await save(bob.client, note.id, typed(" On Friday.", 8, [first]));
        expect(saved.json<NoteResponse>().note).toMatchObject({
          version: 4,
          updatedBy: { id: bob.id },
        });
        expect(textOf((await read(alice.client, note.id)).updates)).toBe("Yes! We ship. On Friday.");
        expect((await read(alice.client, note.id, 3)).updates).toHaveLength(1);
        const event = await waitForRealtimeEvent(
          socket,
          "note.updated",
          (candidate) => candidate.payload.note?.version === 4,
        );
        expect(JSON.stringify(event)).not.toContain("update\"");

        const renamed = await bob.client.patch(`/api/notes/${note.id}`, {
          json: { name: "Launch" },
        });
        expect(renamed.json<NoteResponse>().note).toMatchObject({ name: "Launch", version: 5 });

        expect(code(await bob.client.delete(`/api/notes/${note.id}`))).toBe(
          "note_delete_forbidden",
        );
        expect((await alice.client.delete(`/api/notes/${note.id}`)).status).toBe(200);
        await waitForRealtimeEvent(
          socket,
          "note.updated",
          (candidate) => candidate.payload.note === null,
        );
        expect(code(await bob.client.get(`/api/notes/${note.id}`))).toBe("note_not_found");
        const list = await bob.client.get(`/api/channels/${generalId}/notes`);
        expect(list.json<NoteListResponse>().notes).toEqual([]);
      } finally {
        await socket.close();
      }
    });
  });

  it("hides a private Channel's Notes from everyone outside it, Admins included", async () => {
    await withApp(async (app) => {
      const setup = await completeFirstRunSetup(app, ADMIN_INPUT);
      const admin = setup.client;
      const alice = await member(app, admin, "alice");
      const secret = (await createChannel(alice.client, { slug: "secret", visibility: "private" }))
        .channel;
      const adminSocket = await connectRealtime(app, admin);
      try {
        const note = await newNote(alice.client, secret.id, "Hidden");
        await save(alice.client, note.id, typed("Secret"));
        const attempts = [
          await admin.get(`/api/notes/${note.id}`),
          await save(admin, note.id, typed("Mine")),
          await admin.patch(`/api/notes/${note.id}`, { json: { name: "Mine" } }),
          await admin.delete(`/api/notes/${note.id}`),
        ];
        for (const response of attempts) {
          expect(response.status).toBe(404);
          expect(code(response)).toBe("note_not_found");
        }
        expect((await admin.get(`/api/channels/${secret.id}/notes`)).status).toBe(404);
        expect((await admin.get("/api/notes/not_unknown")).json()).toEqual(attempts[0]!.json());

        // A public note as a fence: the private one's events would have come first.
        const general = setup.response.json<AuthSessionResponse>().generalChannel.id;
        await newNote(alice.client, general, "Open");
        await waitForRealtimeEvent(
          adminSocket,
          "note.updated",
          (event) => event.payload.note?.name === "Open",
        );
        expect(realtimeEventsOfType(adminSocket, "note.updated")).toHaveLength(1);
      } finally {
        await adminSocket.close();
      }
    });
  });

  it("refuses damaged, outdated, oversized, and too frequent changes", async () => {
    await withApp(
      async (app) => {
        const setup = await completeFirstRunSetup(app, ADMIN_INPUT);
        const admin = setup.client;
        const generalId = setup.response.json<AuthSessionResponse>().generalChannel.id;
        const note = await newNote(admin, generalId, "Note");
        const path = `/api/notes/${note.id}/updates`;
        for (const json of [
          {},
          { format: NOTE_FORMAT, update: "" },
          { format: NOTE_FORMAT, update: "%%%" },
          { format: NOTE_FORMAT, update: encodeUpdate(new Uint8Array([9, 9, 9])) },
          { format: NOTE_FORMAT, update: encodeUpdate(typed("a")), extra: 1 },
        ]) {
          expect((await admin.post(path, { json })).status).toBe(422);
        }
        const outdated = await save(admin, note.id, typed("a"), NOTE_FORMAT + 1);
        expect([outdated.status, code(outdated)]).toEqual([409, "note_editor_outdated"]);
        expect((await admin.get(`/api/notes/${note.id}?since=x`)).status).toBe(422);
        expect((await read(admin, note.id)).updates).toEqual([]);

        // Creating it was one change; two saves reach the limit of three.
        const large = await save(admin, note.id, typed("x".repeat(MAX_NOTE_SIZE)));
        expect([large.status, code(large)]).toEqual([422, "note_full"]);
        expect((await save(admin, note.id, typed("a"))).status).toBe(200);
        expect((await save(admin, note.id, typed("b"))).status).toBe(429);
      },
      { env: { NOTE_WRITE_RATE_LIMIT_MAX: "3" } },
    );
  });
});
