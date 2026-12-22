/**
 * The access rules that every kind of Channel content shares. A new kind needs
 * one entry in `KINDS`; what only one kind does belongs in its own test file.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";

import type { ApiErrorBody, AuthSessionResponse, ChannelVisibility } from "../../src/shared/api";
import { NOTE_FORMAT, encodeUpdate } from "../../src/shared/notes";
import {
  completeFirstRunSetup,
  createChannel,
  joinViaInvite,
  sendDirectMessage,
  startApp,
  type HttpClient,
  type HttpResponse,
  type RunningApp,
} from "../harness";

interface Kind {
  /** The glossary term, as it appears in texts. */
  readonly noun: string;
  /** Names it in routes (`/api/notes`), response fields, and error codes. */
  readonly key: string;
  readonly limitPerChannel: number;
  readonly throttleEnv: string;
  /** One valid change to its contents. */
  readonly edit: { readonly path: string; readonly status: number; readonly json: unknown };
}

const KINDS: readonly Kind[] = [
  {
    noun: "Project",
    key: "project",
    limitPerChannel: 50,
    throttleEnv: "PROJECT_WRITE_RATE_LIMIT_MAX",
    edit: { path: "tasks", status: 201, json: { title: "Task" } },
  },
  {
    noun: "Whiteboard",
    key: "whiteboard",
    limitPerChannel: 50,
    throttleEnv: "WHITEBOARD_WRITE_RATE_LIMIT_MAX",
    edit: {
      path: "elements",
      status: 200,
      json: {
        elements: [
          {
            id: "a",
            type: "rectangle",
            x: 0,
            y: 0,
            width: 10,
            height: 10,
            version: 1,
            versionNonce: 1,
            isDeleted: false,
          },
        ],
      },
    },
  },
  {
    noun: "Note",
    key: "note",
    limitPerChannel: 200,
    throttleEnv: "NOTE_WRITE_RATE_LIMIT_MAX",
    edit: { path: "updates", status: 200, json: { format: NOTE_FORMAT, update: typedText() } },
  },
];

function typedText(): string {
  const doc = new Y.Doc();
  doc.getText("text").insert(0, "Hello");
  return encodeUpdate(Y.encodeStateAsUpdate(doc));
}

/** Every request a kind answers. */
function requestsFor({ key, edit }: Kind) {
  const inChannel = (channelId: string) => `/api/channels/${channelId}/${key}s`;
  const path = (id: string) => `/api/${key}s/${id}`;
  return {
    list: (as: HttpClient, channelId: string) => as.get(inChannel(channelId)),
    create: (as: HttpClient, channelId: string, name = "Plan") =>
      as.post(inChannel(channelId), { json: { name } }),
    open: (as: HttpClient, id: string) => as.get(path(id)),
    rename: (as: HttpClient, id: string, name = "Renamed") =>
      as.patch(path(id), { json: { name } }),
    edit: (as: HttpClient, id: string) => as.post(`${path(id)}/${edit.path}`, { json: edit.json }),
    remove: (as: HttpClient, id: string) => as.delete(path(id)),
  };
}

/** Every refusal a kind gives, as a Member's client sees it. */
function refusalsFor({ noun, key, limitPerChannel }: Kind) {
  return {
    notFound: [404, `${key}_not_found`, `${noun} not found.`],
    deleteForbidden: [
      403,
      `${key}_delete_forbidden`,
      `Only the Member who created this ${noun}, or an Admin in a public Channel, can delete it.`,
    ],
    limitReached: [
      422,
      `${key}_limit_reached`,
      `A Channel can have at most ${limitPerChannel} ${noun}s.`,
    ],
    throttled: [429, "rate_limited", `Too many ${noun} changes. Try again shortly.`],
  };
}

const CHANNEL_NOT_FOUND = [404, "channel_not_found", "Channel not found."];
const MEMBER_REQUIRED = [
  403,
  "channel_member_required",
  "You must be a member of this Channel to do that.",
];
const SIGNED_OUT = [401, "unauthenticated", "Sign in to continue."];

function refusal(response: HttpResponse): unknown[] {
  const { error } = response.json<Partial<ApiErrorBody>>();
  return [response.status, error?.code, error?.message];
}

/** The parts of an answer that could give away that something exists. */
function answer({ status, headers, bodyText }: HttpResponse) {
  return { status, bodyText, headers: [...headers.keys()].sort() };
}

interface Person {
  readonly client: HttpClient;
  readonly id: string;
}

async function startWorkspace(env: Record<string, string>) {
  const app = await startApp({
    env: {
      ADMIN_INVITE_RATE_LIMIT_MAX: "500",
      INVITE_ACCEPT_RATE_LIMIT_MAX: "500",
      ADMIN_MEMBER_RATE_LIMIT_MAX: "500",
      CHANNEL_CREATE_RATE_LIMIT_MAX: "500",
      ...env,
    },
  });
  const { client, response } = await completeFirstRunSetup(app);
  const admin: Person = { client, id: response.json<AuthSessionResponse>().user.id };
  return { app, admin };
}

function throttleEnv(max: number): Record<string, string> {
  return Object.fromEntries(KINDS.map((kind) => [kind.throttleEnv, String(max)]));
}

async function newMember(app: RunningApp, admin: Person): Promise<Person> {
  const joined = await joinViaInvite(app, admin.client);
  return { client: joined.client, id: joined.response.json<AuthSessionResponse>().user.id };
}

/** A new Channel that `creator` made, with `others` added to it. */
async function newChannel(
  creator: Person,
  visibility: ChannelVisibility,
  ...others: Person[]
): Promise<string> {
  const { channel } = await createChannel(creator.client, { visibility });
  for (const { id } of others) {
    await addToChannel(creator, channel.id, id);
  }
  return channel.id;
}

async function addToChannel(by: Person, channelId: string, userId: string): Promise<void> {
  const response = await by.client.post(`/api/channels/${channelId}/members`, { json: { userId } });
  expect(response.status).toBe(200);
}

async function leaveChannel(who: Person, channelId: string): Promise<void> {
  expect((await who.client.post(`/api/channels/${channelId}/leave`)).status).toBe(200);
}

async function deactivate(admin: Person, userId: string): Promise<void> {
  const response = await admin.client.patch(`/api/admin/members/${userId}`, {
    json: { status: "deactivated" },
  });
  expect(response.status).toBe(200);
}

/** Creates one item and returns its id. */
async function newItem(kind: Kind, by: Person, channelId: string): Promise<string> {
  const response = await requestsFor(kind).create(by.client, channelId);
  expect(response.status).toBe(201);
  return response.json<Record<string, { id: string }>>()[kind.key]!.id;
}

async function listedNames(kind: Kind, by: Person, channelId: string): Promise<string[]> {
  const response = await requestsFor(kind).list(by.client, channelId);
  expect(response.status).toBe(200);
  return response
    .json<Record<string, { name: string }[]>>()
    [`${kind.key}s`]!.map((item) => item.name);
}

describe("Channel content access", () => {
  let app: RunningApp;
  let admin: Person;
  /** Creates the Channels and content below. */
  let creator: Person;
  /** An ordinary Member who belongs to the Channels below. */
  let member: Person;
  /** An ordinary Member who does not. */
  let outsider: Person;

  beforeAll(async () => {
    ({ app, admin } = await startWorkspace(throttleEnv(5_000)));
    creator = await newMember(app, admin);
    member = await newMember(app, admin);
    outsider = await newMember(app, admin);
  });
  afterAll(() => app?.stop());

  describe.each(KINDS)("$noun", (kind) => {
    const { list, create, open, rename, edit, remove } = requestsFor(kind);
    const refusals = refusalsFor(kind);

    describe.each(["public", "private"] as const)("in a %s Channel", (visibility) => {
      it("can be listed, created, opened, renamed, and edited by every Channel member", async () => {
        const channelId = await newChannel(creator, visibility, member, admin);
        const byCreator = await newItem(kind, creator, channelId);

        for (const { client, id } of [member, admin]) {
          const created = await create(client, channelId, "Mine");
          expect(created.status).toBe(201);
          expect(created.json<Record<string, unknown>>()[kind.key]).toMatchObject({
            conversationId: channelId,
            name: "Mine",
            createdBy: { id },
          });
          const renamed = await rename(client, byCreator, `Renamed by ${id}`);
          expect(renamed.status).toBe(200);
          expect((await edit(client, byCreator)).status).toBe(kind.edit.status);
          const opened = await open(client, byCreator);
          expect(opened.status).toBe(200);
          expect(opened.json<Record<string, unknown>>()[kind.key]).toMatchObject({
            id: byCreator,
            name: `Renamed by ${id}`,
            createdBy: { id: creator.id },
          });
        }
        expect((await listedNames(kind, member, channelId)).sort()).toEqual([
          "Mine",
          "Mine",
          `Renamed by ${admin.id}`,
        ]);
      });

      it("can be deleted by its creator, and not by another member", async () => {
        const channelId = await newChannel(creator, visibility, member);
        const id = await newItem(kind, creator, channelId);

        expect(refusal(await remove(member.client, id))).toEqual(refusals.deleteForbidden);
        expect((await open(member.client, id)).status).toBe(200);

        const deleted = await remove(creator.client, id);
        expect([deleted.status, deleted.json()]).toEqual([200, { [`${kind.key}Id`]: id }]);
        expect(refusal(await open(member.client, id))).toEqual(refusals.notFound);
        expect(refusal(await remove(creator.client, id))).toEqual(refusals.notFound);
        expect(await listedNames(kind, member, channelId)).toEqual([]);
      });

      it("can be deleted by any member while its creator is out of the Channel", async () => {
        const channelId = await newChannel(creator, visibility, member);
        const first = await newItem(kind, creator, channelId);
        const second = await newItem(kind, creator, channelId);

        await leaveChannel(creator, channelId);
        expect((await remove(member.client, first)).status).toBe(200);
        // Having made it does not help the creator from outside.
        expect(refusal(await remove(creator.client, second))).toEqual(
          visibility === "public" ? MEMBER_REQUIRED : refusals.notFound,
        );

        await addToChannel(member, channelId, creator.id);
        expect(refusal(await remove(member.client, second))).toEqual(refusals.deleteForbidden);
        expect((await remove(creator.client, second)).status).toBe(200);
      });

      it("can be deleted by any member once its creator is deactivated", async () => {
        const leaver = await newMember(app, admin);
        const channelId = await newChannel(creator, visibility, member, leaver);
        const id = await newItem(kind, leaver, channelId);
        expect(refusal(await remove(member.client, id))).toEqual(refusals.deleteForbidden);

        await deactivate(admin, leaver.id);
        expect((await remove(member.client, id)).status).toBe(200);
      });
    });

    it("can be deleted by an Admin who is a member of its public Channel", async () => {
      const channelId = await newChannel(creator, "public", admin);
      const id = await newItem(kind, creator, channelId);
      expect((await remove(admin.client, id)).status).toBe(200);
      expect(refusal(await open(creator.client, id))).toEqual(refusals.notFound);
    });

    it("gives an Admin in a private Channel no more than any other member", async () => {
      const channelId = await newChannel(creator, "private", admin);
      const id = await newItem(kind, creator, channelId);
      expect(refusal(await remove(admin.client, id))).toEqual(refusals.deleteForbidden);
      expect((await open(creator.client, id)).status).toBe(200);
    });

    it("asks a non-member to join a public Channel, Admins included", async () => {
      const channelId = await newChannel(creator, "public");
      const id = await newItem(kind, creator, channelId);

      for (const { client } of [outsider, admin]) {
        for (const response of [
          await list(client, channelId),
          await create(client, channelId),
          await open(client, id),
          await rename(client, id),
          await edit(client, id),
          await remove(client, id),
        ]) {
          expect(refusal(response)).toEqual(MEMBER_REQUIRED);
        }
      }
      expect(await listedNames(kind, creator, channelId)).toEqual(["Plan"]);
    });

    it("answers for a private Channel exactly as if nothing were there, Admins included", async () => {
      const channelId = await newChannel(creator, "private");
      const id = await newItem(kind, creator, channelId);

      for (const { client } of [outsider, admin]) {
        for (const request of [list, create]) {
          const hidden = await request(client, channelId);
          expect(refusal(hidden)).toEqual(CHANNEL_NOT_FOUND);
          expect(answer(hidden)).toEqual(answer(await request(client, "missing")));
        }
        for (const request of [open, rename, edit, remove]) {
          const hidden = await request(client, id);
          expect(refusal(hidden)).toEqual(refusals.notFound);
          expect(answer(hidden)).toEqual(answer(await request(client, "missing")));
        }
      }
      expect(await listedNames(kind, creator, channelId)).toEqual(["Plan"]);
    });

    it("does not exist in a DM", async () => {
      const dm = await sendDirectMessage(creator.client, member.id, { body: "Hi" });
      for (const request of [list, create]) {
        expect(refusal(await request(creator.client, dm.conversation.id))).toEqual(
          CHANNEL_NOT_FOUND,
        );
      }
    });

    it("has a limit per Channel, which only its members can learn about", async () => {
      const channelId = await newChannel(creator, "public", member);
      const id = await newItem(kind, creator, channelId);
      for (let count = 1; count < kind.limitPerChannel; count += 1) {
        await newItem(kind, creator, channelId);
      }

      expect(refusal(await create(creator.client, channelId))).toEqual(refusals.limitReached);
      expect(refusal(await create(member.client, channelId))).toEqual(refusals.limitReached);
      expect(refusal(await create(outsider.client, channelId))).toEqual(MEMBER_REQUIRED);
      expect(await listedNames(kind, creator, channelId)).toHaveLength(kind.limitPerChannel);

      // Another Channel has its own limit, and deleting one makes room.
      await newItem(kind, creator, await newChannel(creator, "public"));
      expect((await remove(creator.client, id)).status).toBe(200);
      await newItem(kind, member, channelId);
      expect(refusal(await create(member.client, channelId))).toEqual(refusals.limitReached);
    });
  });
});

describe("Channel content write throttle", () => {
  let app: RunningApp;
  let admin: Person;
  let other: Person;

  beforeAll(async () => {
    ({ app, admin } = await startWorkspace(throttleEnv(4)));
    other = await newMember(app, admin);
  });
  afterAll(() => app?.stop());

  it.each(KINDS)("comes after Membership and before everything else for a $noun", async (kind) => {
    const { list, create, open, rename, edit, remove } = requestsFor(kind);
    const refusals = refusalsFor(kind);
    const writer = await newMember(app, admin);
    const channelId = await newChannel(writer, "public", other);
    const hiddenChannelId = await newChannel(other, "private");
    const othersItem = await newItem(kind, other, channelId);
    const hiddenItem = await newItem(kind, other, hiddenChannelId);

    // A request that is not valid does not count. The other four do, refused or not.
    expect((await create(writer.client, channelId, " ")).status).toBe(422);
    const own = await newItem(kind, writer, channelId);
    expect((await edit(writer.client, own)).status).toBe(kind.edit.status);
    expect(refusal(await rename(writer.client, "missing"))).toEqual(refusals.notFound);
    expect(refusal(await remove(writer.client, othersItem))).toEqual(refusals.deleteForbidden);

    // Now it hides whether the target exists, is open to them, or may be deleted.
    for (const response of [
      await create(writer.client, channelId),
      await rename(writer.client, own),
      await edit(writer.client, own),
      await remove(writer.client, own),
      await remove(writer.client, othersItem),
      await create(writer.client, hiddenChannelId),
      await rename(writer.client, hiddenItem),
      await edit(writer.client, hiddenItem),
      await remove(writer.client, hiddenItem),
      await create(writer.client, "missing"),
      await rename(writer.client, "missing"),
      await edit(writer.client, "missing"),
      await remove(writer.client, "missing"),
    ]) {
      expect(refusal(response)).toEqual(refusals.throttled);
      const retryAfter = Number(response.headers.get("retry-after"));
      expect(retryAfter).toBeGreaterThanOrEqual(1);
      expect(retryAfter).toBeLessThanOrEqual(60);
    }

    // Reading goes on, and nothing that was refused took effect.
    expect(await listedNames(kind, writer, channelId)).toEqual(["Plan", "Plan"]);
    expect((await open(writer.client, own)).status).toBe(200);
    expect(refusal(await open(writer.client, hiddenItem))).toEqual(refusals.notFound);

    // Each Member has their own throttle, and each kind has its own.
    expect((await rename(other.client, own)).status).toBe(200);
    for (const otherKind of KINDS.filter((candidate) => candidate !== kind)) {
      await newItem(otherKind, writer, channelId);
    }

    // Without an active Membership, not even the throttle answers.
    await deactivate(admin, writer.id);
    for (const response of [
      await list(writer.client, channelId),
      await create(writer.client, channelId),
      await open(writer.client, own),
      await rename(writer.client, own),
      await edit(writer.client, own),
      await remove(writer.client, own),
    ]) {
      expect(refusal(response)).toEqual(SIGNED_OUT);
    }
  });
});
