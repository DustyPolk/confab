import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  completeFirstRunSetup,
  joinViaInvite,
  pollUntil,
  startApp,
  type HttpClient,
  type RunningApp,
  type StartAppOptions,
} from "../harness";
import type {
  AddChannelMemberResponse,
  ApiErrorBody,
  AuthSessionResponse,
  ChannelDirectoryResponse,
  ChannelMemberListResponse,
  ChannelSummary,
  ConversationListResponse,
  CreateChannelResponse,
  JoinChannelResponse,
  LeaveChannelResponse,
  MemberDirectoryEntry,
  MemberDirectoryResponse,
  RemoveChannelMemberResponse,
} from "../../src/shared/api";

const ADMIN_INPUT = {
  workspaceName: "Channels Workspace",
  email: "admin@example.test",
  handle: "admin",
  displayName: "Admin User",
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

interface AdminSession {
  client: HttpClient;
  session: AuthSessionResponse;
}

async function setupAdmin(
  app: RunningApp,
  input: Partial<typeof ADMIN_INPUT> = {},
): Promise<AdminSession> {
  const setup = await completeFirstRunSetup(app, { ...ADMIN_INPUT, ...input });
  expect(setup.response.status).toBe(201);
  return { client: setup.client, session: setup.response.json<AuthSessionResponse>() };
}

/** Reads the active-Member picker directory once so tests can compare email-free entries. */
async function readMemberEntries(client: HttpClient): Promise<MemberDirectoryEntry[]> {
  const response = await client.get("/api/members");
  expect(response.status).toBe(200);
  return response.json<MemberDirectoryResponse>().members;
}

function entryFor(entries: readonly MemberDirectoryEntry[], session: AuthSessionResponse): MemberDirectoryEntry {
  const entry = entries.find((candidate) => candidate.id === session.user.id);
  if (entry === undefined) {
    throw new Error(`Member entry not found for @${session.user.handle}`);
  }
  return entry;
}

async function conversationIds(client: HttpClient): Promise<string[]> {
  const response = await client.get("/api/conversations");
  expect(response.status).toBe(200);
  return response.json<ConversationListResponse>().conversations.map((conversation) => conversation.id);
}

describe("Public Channel directory", () => {
  it("lists public Channels including #general with joined status and rejects unauthenticated callers", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await joinViaInvite(app, admin.client, {
        email: "alice-directory@example.test",
        handle: "alice-directory",
        displayName: "Alice Directory",
      });
      const aliceSession = alice.response.json<AuthSessionResponse>();

      const response = await admin.client.get("/api/channels");
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("application/json");
      expect(response.headers.get("cache-control")).toBe("no-store");
      const body = response.json<ChannelDirectoryResponse>();
      expect(Object.keys(body)).toEqual(["channels"]);
      expect(body.channels).toEqual([
        {
          id: admin.session.generalChannel.id,
          slug: "general",
          visibility: "public",
          isGeneral: true,
          joined: true,
          topic: null,
          archivedAt: null,
          previousSlugs: [],
        },
      ]);
      const general = body.channels[0];
      expect(general).toEqual(admin.session.generalChannel);
      expect(Object.keys(general ?? {}).sort()).toEqual([
        "archivedAt",
        "id",
        "isGeneral",
        "joined",
        "previousSlugs",
        "slug",
        "topic",
        "visibility",
      ]);

      // Every active Member sees the same public directory and joined state.
      const memberResponse = await alice.client.get("/api/channels");
      expect(memberResponse.status).toBe(200);
      expect(memberResponse.json<ChannelDirectoryResponse>()).toEqual(body);
      expect(aliceSession.generalChannel.joined).toBe(true);

      // Unauthenticated and deactivated callers are rejected before any data is read.
      const anonymous = app.client();
      const unauthenticated = await anonymous.get("/api/channels");
      expect(unauthenticated.status).toBe(401);
      expect(unauthenticated.json<ApiErrorBody>().error.code).toBe("unauthenticated");
      expect(unauthenticated.bodyText).not.toContain("general");

      const aliceId = aliceSession.user.id;
      const deactivate = await admin.client.patch(`/api/admin/members/${aliceId}`, {
        json: { status: "deactivated" },
      });
      expect(deactivate.status).toBe(200);
      const deactivated = await alice.client.get("/api/channels");
      expect(deactivated.status).toBe(401);
      expect(deactivated.bodyText).not.toContain("general");

      for (const method of ["PUT", "PATCH", "DELETE"] as const) {
        const wrongMethod = await admin.client.request(method, "/api/channels", { json: {} });
        expect(wrongMethod.status, method).toBe(405);
        expect(wrongMethod.headers.get("allow"), method).toBe("GET, POST");
        expect(wrongMethod.json<ApiErrorBody>().error.code, method).toBe("method_not_allowed");
      }
    });
  });
});

describe("Channel creation", () => {
  it("lets any active Member create public and private Channels with normalized unique slugs and auto-joins the creator", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await joinViaInvite(app, admin.client, {
        email: "alice-channels@example.test",
        handle: "alice-channels",
        displayName: "Alice Channels",
      });
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-channels@example.test",
        handle: "bob-channels",
        displayName: "Bob Channels",
      });
      const aliceSession = alice.response.json<AuthSessionResponse>();
      const bobSession = bob.response.json<AuthSessionResponse>();

      // An Admin creates like any Member; slug is trimmed and lowercased.
      const publicCreate = await admin.client.post("/api/channels", {
        json: { slug: "  Project-News  ", visibility: "public" },
      });
      expect(publicCreate.status).toBe(201);
      expect(publicCreate.headers.get("content-type")).toContain("application/json");
      expect(publicCreate.headers.get("cache-control")).toBe("no-store");
      const publicBody = publicCreate.json<CreateChannelResponse>();
      expect(Object.keys(publicBody)).toEqual(["channel"]);
      expect(Object.keys(publicBody.channel).sort()).toEqual([
        "archivedAt",
        "id",
        "isGeneral",
        "joined",
        "previousSlugs",
        "slug",
        "topic",
        "visibility",
      ]);
      expect(publicBody.channel.id).toMatch(/^cnv_[A-Za-z0-9_-]{16}$/);
      expect(publicBody.channel).toEqual({
        id: publicBody.channel.id,
        slug: "project-news",
        visibility: "public",
        isGeneral: false,
        joined: true,
        topic: null,
        archivedAt: null,
        previousSlugs: [],
      } satisfies ChannelSummary);

      // A second public Channel by an ordinary Member sorts by slug after #general.
      const alphaCreate = await alice.client.post("/api/channels", {
        json: { slug: "alpha", visibility: "public" },
      });
      expect(alphaCreate.status).toBe(201);
      const alpha = alphaCreate.json<CreateChannelResponse>().channel;
      expect(alpha.slug).toBe("alpha");
      expect(alpha.joined).toBe(true);

      // A private Channel is created by a Member and auto-joins only its creator.
      const privateCreate = await bob.client.post("/api/channels", {
        json: { slug: "Leadership", visibility: "private" },
      });
      expect(privateCreate.status).toBe(201);
      const privateChannel = privateCreate.json<CreateChannelResponse>().channel;
      expect(privateChannel).toEqual({
        id: privateChannel.id,
        slug: "leadership",
        visibility: "private",
        isGeneral: false,
        joined: true,
        topic: null,
        archivedAt: null,
        previousSlugs: [],
      });

      // The public directory lists public Channels only, with per-Member joined state.
      const adminDirectory = await admin.client.get("/api/channels");
      expect(adminDirectory.status).toBe(200);
      expect(adminDirectory.json<ChannelDirectoryResponse>().channels).toEqual([
        admin.session.generalChannel,
        { ...alpha, joined: false },
        { ...publicBody.channel, joined: true },
      ]);
      expect(adminDirectory.bodyText).not.toContain("leadership");

      const aliceDirectory = await alice.client.get("/api/channels");
      const aliceChannels = aliceDirectory.json<ChannelDirectoryResponse>().channels;
      expect(aliceChannels).toEqual([
        aliceSession.generalChannel,
        { ...alpha, joined: true },
        { ...publicBody.channel, joined: false },
      ]);
      expect(aliceDirectory.bodyText).not.toContain("leadership");

      const bobDirectory = await bob.client.get("/api/channels");
      expect(bobDirectory.json<ChannelDirectoryResponse>().channels).toEqual([
        bobSession.generalChannel,
        { ...alpha, joined: false },
        { ...publicBody.channel, joined: false },
      ]);
      expect(bobDirectory.bodyText).not.toContain("leadership");

      // Boundary slugs: one character and the 50-character maximum are accepted.
      const shortest = await alice.client.post("/api/channels", {
        json: { slug: "q", visibility: "public" },
      });
      expect(shortest.status).toBe(201);
      expect(shortest.json<CreateChannelResponse>().channel.slug).toBe("q");
      const longestSlug = "z".repeat(50);
      const longest = await alice.client.post("/api/channels", {
        json: { slug: longestSlug, visibility: "public" },
      });
      expect(longest.status).toBe(201);
      expect(longest.json<CreateChannelResponse>().channel.slug).toBe(longestSlug);
    });
  });

  it("rejects reserved, invalid, and duplicate slugs and unsupported Channel controls without creating anything", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await joinViaInvite(app, admin.client, {
        email: "alice-validation@example.test",
        handle: "alice-validation",
        displayName: "Alice Validation",
      });
      const created = await admin.client.post("/api/channels", {
        json: { slug: "existing-room", visibility: "public" },
      });
      expect(created.status).toBe(201);
      const existingId = created.json<CreateChannelResponse>().channel.id;
      const privateCreated = await alice.client.post("/api/channels", {
        json: { slug: "hidden-room", visibility: "private" },
      });
      expect(privateCreated.status).toBe(201);

      const before = (await admin.client.get("/api/channels")).json<ChannelDirectoryResponse>();

      // Reserved `general` (case-insensitively) is a validation failure.
      for (const slug of ["general", "GENERAL", "  General  "]) {
        const response = await admin.client.post("/api/channels", {
          json: { slug, visibility: "public" },
        });
        expect(response.status, slug).toBe(422);
        const body = response.json<ApiErrorBody>();
        expect(body.error.code, slug).toBe("validation_failed");
        expect(Object.keys(body.error.fields ?? {}), slug).toEqual(["slug"]);
        expect(body.error.fields?.slug, slug).toMatch(/reserved/i);
      }

      // Malformed, empty, overlong, and non-string slugs are rejected.
      for (const slug of [
        "",
        "   ",
        "has space",
        "under_score",
        "dot.name",
        "emoji-🙂",
        "x".repeat(51),
        42,
        null,
        undefined,
      ]) {
        const response = await admin.client.post("/api/channels", {
          json: { slug, visibility: "public" },
        });
        expect(response.status, String(slug)).toBe(422);
        const body = response.json<ApiErrorBody>();
        expect(body.error.code, String(slug)).toBe("validation_failed");
        expect(Object.keys(body.error.fields ?? {}), String(slug)).toEqual(["slug"]);
      }

      // Duplicate slugs are a conflict, case-insensitively, across visibility.
      for (const [client, slug] of [
        [admin.client, "existing-room"],
        [alice.client, "EXISTING-ROOM"],
        [admin.client, "hidden-room"],
        [alice.client, "Hidden-Room"],
      ] as const) {
        const response = await client.post("/api/channels", {
          json: { slug, visibility: "public" },
        });
        expect(response.status, slug).toBe(409);
        const body = response.json<ApiErrorBody>();
        expect(body.error.code, slug).toBe("slug_taken");
        expect(body.error.fields?.slug, slug).toMatch(/already in use/i);
        expect(Object.keys(body.error.fields ?? {}), slug).toEqual(["slug"]);
        expect(response.bodyText, slug).not.toContain(existingId);
      }

      // Visibility is required and must be public or private.
      for (const visibility of [undefined, "", "secret", "PUBLIC", 42, null]) {
        const response = await admin.client.post("/api/channels", {
          json: { slug: "valid-but-visibility", visibility },
        });
        expect(response.status, String(visibility)).toBe(422);
        const body = response.json<ApiErrorBody>();
        expect(Object.keys(body.error.fields ?? {}), String(visibility)).toEqual(["visibility"]);
      }

      // Unsupported Channel controls are rejected explicitly, never silently applied.
      const unsupported = await admin.client.post("/api/channels", {
        json: {
          slug: "with-controls",
          visibility: "public",
          name: "Friendly Name",
          isGeneral: true,
          topic: "A topic",
          description: "A description",
          ownerId: "usr_attacker",
          owner: "@attacker",
          archived: true,
        },
      });
      expect(unsupported.status).toBe(422);
      const unsupportedBody = unsupported.json<ApiErrorBody>();
      expect(Object.keys(unsupportedBody.error.fields ?? {}).sort()).toEqual([
        "archived",
        "description",
        "isGeneral",
        "name",
        "owner",
        "ownerId",
        "topic",
      ]);
      expect(unsupported.bodyText).not.toContain("with-controls");
      expect(unsupported.bodyText).not.toContain("usr_attacker");

      // Nothing was created by any rejected request.
      expect((await admin.client.get("/api/channels")).json<ChannelDirectoryResponse>()).toEqual(before);
      expect(before.channels.map((channel) => channel.slug)).toEqual(["general", "existing-room"]);

      // Malformed JSON and oversized bodies are rejected before any creation.
      const malformed = await admin.client.post("/api/channels", {
        body: "not json",
        headers: { "content-type": "application/json" },
      });
      expect(malformed.status).toBe(400);
      expect(malformed.json<ApiErrorBody>().error.code).toBe("invalid_json");
      const oversized = await admin.client.post("/api/channels", {
        body: JSON.stringify({ slug: "x".repeat(20_000), visibility: "public" }),
        headers: { "content-type": "application/json" },
      });
      expect(oversized.status).toBe(413);
      expect(oversized.json<ApiErrorBody>().error.code).toBe("payload_too_large");

      // A Channel can't be deleted, or changed as a whole: item routes do not exist.
      for (const [method, path] of [
        ["PATCH", `/api/channels/${existingId}`],
        ["DELETE", `/api/channels/${existingId}`],
        ["PUT", `/api/channels/${existingId}`],
      ] as const) {
        const response = await admin.client.request(method, path, { json: { slug: "renamed" } });
        expect(response.status, `${method} ${path}`).toBe(404);
        expect(response.json<ApiErrorBody>().error.code, `${method} ${path}`).toBe("not_found");
      }
      expect((await admin.client.get("/api/channels")).json<ChannelDirectoryResponse>()).toEqual(before);
    });
  });

  it("requires an active session and a same-origin Origin for Channel creation", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await joinViaInvite(app, admin.client, {
        email: "alice-origin@example.test",
        handle: "alice-origin",
        displayName: "Alice Origin",
      });
      const before = (await admin.client.get("/api/channels")).json<ChannelDirectoryResponse>();

      const anonymous = app.client();
      const unauthenticated = await anonymous.post("/api/channels", {
        json: { slug: "anonymous-room", visibility: "public" },
      });
      expect(unauthenticated.status).toBe(401);
      expect(unauthenticated.json<ApiErrorBody>().error.code).toBe("unauthenticated");

      for (const [label, origin] of [
        ["missing", null],
        ["cross-origin", "http://evil.example"],
        ["opaque", "null"],
        ["wrong-port", `${app.baseUrl}:1`],
      ] as const) {
        const response = await admin.client.post("/api/channels", {
          json: { slug: "origin-room", visibility: "public" },
          origin,
        });
        expect(response.status, label).toBe(403);
        expect(response.json<ApiErrorBody>().error.code, label).toBe("origin_not_allowed");
        expect(response.headers.get("access-control-allow-origin"), label).toBeNull();
      }
      // Origin is rejected before authentication.
      const anonNoOrigin = await anonymous.post("/api/channels", {
        json: { slug: "origin-room", visibility: "public" },
        origin: null,
      });
      expect(anonNoOrigin.status).toBe(403);
      expect(anonNoOrigin.json<ApiErrorBody>().error.code).toBe("origin_not_allowed");

      // Deactivated Members cannot create Channels with an existing session.
      const aliceId = alice.response.json<AuthSessionResponse>().user.id;
      expect(
        (
          await admin.client.patch(`/api/admin/members/${aliceId}`, {
            json: { status: "deactivated" },
          })
        ).status,
      ).toBe(200);
      const deactivated = await alice.client.post("/api/channels", {
        json: { slug: "deactivated-room", visibility: "public" },
      });
      expect(deactivated.status).toBe(401);

      expect((await admin.client.get("/api/channels")).json<ChannelDirectoryResponse>()).toEqual(before);
      expect(app.logs.combined.text).not.toContain("evil.example");
    });
  });

  it("throttles Channel creation per Member without clearing on success or affecting other Members", async () => {
    await withApp(
      async (app) => {
        const admin = await setupAdmin(app);
        const alice = await joinViaInvite(app, admin.client, {
          email: "alice-throttle-ch@example.test",
          handle: "alice-throttle-ch",
          displayName: "Alice Throttle",
        });
        const bob = await joinViaInvite(app, admin.client, {
          email: "bob-throttle-ch@example.test",
          handle: "bob-throttle-ch",
          displayName: "Bob Throttle",
        });

        // Create a private Channel as Bob so Alice can also exercise slug probing.
        expect(
          (
            await bob.client.post("/api/channels", {
              json: { slug: "secret-probe", visibility: "private" },
            })
          ).status,
        ).toBe(201);

        // Origin rejections and validation errors do not consume Alice's budget.
        expect(
          (
            await alice.client.post("/api/channels", {
              json: { slug: "valid-room", visibility: "public" },
              origin: "http://evil.example",
            })
          ).status,
        ).toBe(403);
        expect(
          (
            await alice.client.post("/api/channels", {
              json: { slug: "general", visibility: "public" },
            })
          ).status,
        ).toBe(422);

        // Both successful creation (201) and slug-taken probes (409) count against Alice's 2-attempt budget.
        expect(
          (
            await alice.client.post("/api/channels", {
              json: { slug: "alice-room-1", visibility: "public" },
            })
          ).status,
        ).toBe(201);
        expect(
          (
            await alice.client.post("/api/channels", {
              json: { slug: "secret-probe", visibility: "public" },
            })
          ).status,
        ).toBe(409);

        // Alice's 3rd attempt in the window is throttled with 429 rate_limited.
        const limited = await alice.client.post("/api/channels", {
          json: { slug: "alice-room-2", visibility: "public" },
        });
        expect(limited.status).toBe(429);
        expect(limited.headers.get("cache-control")).toBe("no-store");
        expect(limited.json<ApiErrorBody>().error.code).toBe("rate_limited");
        const retryAfter = Number(limited.headers.get("retry-after"));
        expect(Number.isInteger(retryAfter)).toBe(true);
        expect(retryAfter).toBeGreaterThanOrEqual(1);
        expect(retryAfter).toBeLessThanOrEqual(2);

        // Bob is unaffected by Alice's per-Member bucket.
        expect(
          (
            await bob.client.post("/api/channels", {
              json: { slug: "bob-room-2", visibility: "public" },
            })
          ).status,
        ).toBe(201);

        // Once the window expires, Alice can create Channels again.
        const recovered = await pollUntil(
          async () => {
            const response = await alice.client.post("/api/channels", {
              json: { slug: "alice-room-2", visibility: "public" },
            });
            return response.status === 429 ? false : response;
          },
          {
            timeoutMs: 5_000,
            intervalMs: 50,
            description: "Alice's Channel creation throttle window to reset",
          },
        );
        if (recovered === false) {
          throw new Error("Alice's Channel creation throttle did not reset in time.");
        }
        expect(recovered.status).toBe(201);
      },
      {
        env: {
          CHANNEL_CREATE_RATE_LIMIT_MAX: "2",
          CHANNEL_CREATE_RATE_LIMIT_WINDOW_SECONDS: "1",
        },
      },
    );
  });
});

describe("Conversation summaries for the sidebar", () => {
  it("lists the acting Member's joined Channels including #general and private Channels, never Channels they left or never joined", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await joinViaInvite(app, admin.client, {
        email: "alice-sidebar@example.test",
        handle: "alice-sidebar",
        displayName: "Alice Sidebar",
      });
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-sidebar@example.test",
        handle: "bob-sidebar",
        displayName: "Bob Sidebar",
      });
      const aliceSession = alice.response.json<AuthSessionResponse>();

      const publicCreate = await admin.client.post("/api/channels", {
        json: { slug: "project-news", visibility: "public" },
      });
      expect(publicCreate.status).toBe(201);
      const projectNews = publicCreate.json<CreateChannelResponse>().channel;
      const privateCreate = await admin.client.post("/api/channels", {
        json: { slug: "leadership", visibility: "private" },
      });
      expect(privateCreate.status).toBe(201);
      const leadership = privateCreate.json<CreateChannelResponse>().channel;
      const alphaCreate = await alice.client.post("/api/channels", {
        json: { slug: "alpha", visibility: "public" },
      });
      expect(alphaCreate.status).toBe(201);
      const alpha = alphaCreate.json<CreateChannelResponse>().channel;

      const adminResponse = await admin.client.get("/api/conversations");
      expect(adminResponse.status).toBe(200);
      expect(adminResponse.headers.get("content-type")).toContain("application/json");
      expect(adminResponse.headers.get("cache-control")).toBe("no-store");
      const adminBody = adminResponse.json<ConversationListResponse>();
      expect(Object.keys(adminBody)).toEqual(["conversations"]);
      // #general first, then joined Channels by slug; private Channels appear only in members' sidebars.
      expect(adminBody.conversations).toEqual([
        {
          id: admin.session.generalChannel.id,
          kind: "channel",
          channel: admin.session.generalChannel,
          dm: null,
          lastActivityAt: null,
          unreadCount: 0,
          unreadMentionCount: 0,
          unreadThreadReplyCount: 0,
          unreadThreads: [],
          notificationPreference: "mentions",
          favoritedAt: null,
        },
        {
          id: leadership.id,
          kind: "channel",
          channel: leadership,
          dm: null,
          lastActivityAt: null,
          unreadCount: 0,
          unreadMentionCount: 0,
          unreadThreadReplyCount: 0,
          unreadThreads: [],
          notificationPreference: "mentions",
          favoritedAt: null,
        },
        {
          id: projectNews.id,
          kind: "channel",
          channel: projectNews,
          dm: null,
          lastActivityAt: null,
          unreadCount: 0,
          unreadMentionCount: 0,
          unreadThreadReplyCount: 0,
          unreadThreads: [],
          notificationPreference: "mentions",
          favoritedAt: null,
        },
      ]);
      expect(Object.keys(adminBody.conversations[0] ?? {}).sort()).toEqual([
        "channel",
        "dm",
        "favoritedAt",
        "id",
        "kind",
        "lastActivityAt",
        "notificationPreference",
        "unreadCount",
        "unreadMentionCount",
        "unreadThreadReplyCount",
        "unreadThreads",
      ]);
      expect(adminBody.conversations[1]?.channel?.joined).toBe(true);
      expect(adminResponse.bodyText).not.toContain(ADMIN_INPUT.email);
      expect(adminResponse.bodyText).not.toContain("alice-sidebar@example.test");

      // Alice sees only Channels she belongs to; the Admin's private Channel is absent.
      const aliceResponse = await alice.client.get("/api/conversations");
      expect(aliceResponse.status).toBe(200);
      expect(aliceResponse.json<ConversationListResponse>().conversations).toEqual([
        {
          id: aliceSession.generalChannel.id,
          kind: "channel",
          channel: aliceSession.generalChannel,
          dm: null,
          lastActivityAt: null,
          unreadCount: 0,
          unreadMentionCount: 0,
          unreadThreadReplyCount: 0,
          unreadThreads: [],
          notificationPreference: "mentions",
          favoritedAt: null,
        },
        {
          id: alpha.id,
          kind: "channel",
          channel: alpha,
          dm: null,
          lastActivityAt: null,
          unreadCount: 0,
          unreadMentionCount: 0,
          unreadThreadReplyCount: 0,
          unreadThreads: [],
          notificationPreference: "mentions",
          favoritedAt: null,
        },
      ]);
      expect(aliceResponse.bodyText).not.toContain("leadership");
      expect(aliceResponse.bodyText).not.toContain("project-news");
      expect(aliceResponse.bodyText).not.toContain(ADMIN_INPUT.email);

      // Bob belongs only to #general.
      const bobResponse = await bob.client.get("/api/conversations");
      expect(bobResponse.status).toBe(200);
      expect(bobResponse.json<ConversationListResponse>().conversations).toEqual([
        {
          id: bob.response.json<AuthSessionResponse>().generalChannel.id,
          kind: "channel",
          channel: bob.response.json<AuthSessionResponse>().generalChannel,
          dm: null,
          lastActivityAt: null,
          unreadCount: 0,
          unreadMentionCount: 0,
          unreadThreadReplyCount: 0,
          unreadThreads: [],
          notificationPreference: "mentions",
          favoritedAt: null,
        },
      ]);

      // Unauthenticated and deactivated callers receive 401; only GET is supported.
      const anonymous = app.client();
      const unauthenticated = await anonymous.get("/api/conversations");
      expect(unauthenticated.status).toBe(401);
      expect(unauthenticated.json<ApiErrorBody>().error.code).toBe("unauthenticated");
      expect(unauthenticated.bodyText).not.toContain("general");

      const aliceId = aliceSession.user.id;
      expect(
        (
          await admin.client.patch(`/api/admin/members/${aliceId}`, {
            json: { status: "deactivated" },
          })
        ).status,
      ).toBe(200);
      expect((await alice.client.get("/api/conversations")).status).toBe(401);

      for (const method of ["POST", "PUT", "PATCH", "DELETE"] as const) {
        const wrongMethod = await admin.client.request(method, "/api/conversations", { json: {} });
        expect(wrongMethod.status, method).toBe(405);
        expect(wrongMethod.headers.get("allow"), method).toBe("GET");
        expect(wrongMethod.json<ApiErrorBody>().error.code, method).toBe("method_not_allowed");
      }
    });
  });
});

describe("Joining and leaving public Channels", () => {
  it("lets any active Member join and leave a public Channel, is idempotent, and reflects the change in the directory and sidebar", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await joinViaInvite(app, admin.client, {
        email: "alice-join@example.test",
        handle: "alice-join",
        displayName: "Alice Join",
      });
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-join@example.test",
        handle: "bob-join",
        displayName: "Bob Join",
      });
      const aliceSession = alice.response.json<AuthSessionResponse>();

      const created = await admin.client.post("/api/channels", {
        json: { slug: "project-news", visibility: "public" },
      });
      expect(created.status).toBe(201);
      const channel = created.json<CreateChannelResponse>().channel;

      // A public Channel the Member has not joined shows as not joined and is absent from their sidebar.
      const aliceDirectoryBefore = (await alice.client.get("/api/channels")).json<ChannelDirectoryResponse>();
      expect(aliceDirectoryBefore.channels.find((entry) => entry.id === channel.id)?.joined).toBe(false);
      expect(
        (await alice.client.get("/api/conversations")).json<ConversationListResponse>().conversations
          .map((conversation) => conversation.id),
      ).toEqual([aliceSession.generalChannel.id]);

      // Alice joins the public Channel.
      const join = await alice.client.post(`/api/channels/${channel.id}/join`);
      expect(join.status).toBe(200);
      expect(join.headers.get("cache-control")).toBe("no-store");
      const joinBody = join.json<JoinChannelResponse>();
      expect(Object.keys(joinBody)).toEqual(["channel"]);
      expect(joinBody.channel).toEqual({ ...channel, joined: true });

      // Joining again is idempotent: no duplicate membership or sidebar entry.
      const joinAgain = await alice.client.post(`/api/channels/${channel.id}/join`);
      expect(joinAgain.status).toBe(200);
      expect(joinAgain.json<JoinChannelResponse>().channel).toEqual({ ...channel, joined: true });
      expect(
        (await alice.client.get("/api/conversations")).json<ConversationListResponse>().conversations
          .map((conversation) => conversation.id),
      ).toEqual([aliceSession.generalChannel.id, channel.id]);

      // Directory state reflects membership for each Member.
      const aliceDirectory = (await alice.client.get("/api/channels")).json<ChannelDirectoryResponse>();
      expect(aliceDirectory.channels.find((entry) => entry.id === channel.id)?.joined).toBe(true);
      const bobDirectory = (await bob.client.get("/api/channels")).json<ChannelDirectoryResponse>();
      expect(bobDirectory.channels.find((entry) => entry.id === channel.id)?.joined).toBe(false);

      // Any active Member (including an Admin) can join a public Channel; another Member's join does not affect Alice.
      const adminJoin = await admin.client.post(`/api/channels/${channel.id}/join`);
      expect(adminJoin.status).toBe(200);
      const bobJoin = await bob.client.post(`/api/channels/${channel.id}/join`);
      expect(bobJoin.status).toBe(200);
      expect(bobJoin.json<JoinChannelResponse>().channel).toEqual({ ...channel, joined: true });
      expect(
        (await admin.client.get("/api/conversations")).json<ConversationListResponse>().conversations
          .map((conversation) => conversation.id),
      ).toEqual([admin.session.generalChannel.id, channel.id]);

      // Alice leaves: access ends and the Channel disappears from her directory joined state and sidebar.
      const leave = await alice.client.post(`/api/channels/${channel.id}/leave`);
      expect(leave.status).toBe(200);
      expect(leave.headers.get("cache-control")).toBe("no-store");
      const leaveBody = leave.json<LeaveChannelResponse>();
      expect(Object.keys(leaveBody)).toEqual(["channel"]);
      expect(leaveBody.channel).toEqual({ ...channel, joined: false });
      expect(
        (await alice.client.get("/api/conversations")).json<ConversationListResponse>().conversations
          .map((conversation) => conversation.id),
      ).toEqual([aliceSession.generalChannel.id]);
      const aliceDirectoryAfter = (await alice.client.get("/api/channels")).json<ChannelDirectoryResponse>();
      expect(aliceDirectoryAfter.channels.find((entry) => entry.id === channel.id)?.joined).toBe(false);

      // Other Members keep their access.
      expect(
        (await admin.client.get("/api/conversations")).json<ConversationListResponse>().conversations
          .map((conversation) => conversation.id),
      ).toEqual([admin.session.generalChannel.id, channel.id]);
      expect(
        (await bob.client.get("/api/conversations")).json<ConversationListResponse>().conversations
          .map((conversation) => conversation.id),
      ).toEqual([bob.response.json<AuthSessionResponse>().generalChannel.id, channel.id]);

      // Leaving again (and leaving a public Channel never joined) is an idempotent no-op.
      const leaveAgain = await alice.client.post(`/api/channels/${channel.id}/leave`);
      expect(leaveAgain.status).toBe(200);
      expect(leaveAgain.json<LeaveChannelResponse>().channel).toEqual({ ...channel, joined: false });
      const bobLeave = await bob.client.post(`/api/channels/${channel.id}/leave`);
      expect(bobLeave.status).toBe(200);
      expect(bobLeave.json<LeaveChannelResponse>().channel).toEqual({ ...channel, joined: false });
      const neverJoined = await bob.client.post(`/api/channels/${channel.id}/leave`);
      expect(neverJoined.status).toBe(200);
      expect(neverJoined.json<LeaveChannelResponse>().channel).toEqual({ ...channel, joined: false });

      // A Member who left can join a public Channel again.
      const rejoin = await alice.client.post(`/api/channels/${channel.id}/join`);
      expect(rejoin.status).toBe(200);
      expect(rejoin.json<JoinChannelResponse>().channel).toEqual({ ...channel, joined: true });
    });
  });

  it("refuses #general and non-member private joins, hides private Channels, and requires Origin and an active session", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await joinViaInvite(app, admin.client, {
        email: "alice-private@example.test",
        handle: "alice-private",
        displayName: "Alice Private",
      });
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-private@example.test",
        handle: "bob-private",
        displayName: "Bob Private",
      });
      const aliceSession = alice.response.json<AuthSessionResponse>();
      const bobSession = bob.response.json<AuthSessionResponse>();
      const generalId = admin.session.generalChannel.id;

      const publicCreate = await alice.client.post("/api/channels", {
        json: { slug: "open-room", visibility: "public" },
      });
      expect(publicCreate.status).toBe(201);
      const openRoom = publicCreate.json<CreateChannelResponse>().channel;
      const privateCreate = await alice.client.post("/api/channels", {
        json: { slug: "alice-private-room", visibility: "private" },
      });
      expect(privateCreate.status).toBe(201);
      const privateRoom = privateCreate.json<CreateChannelResponse>().channel;

      // #general join and leave are always refused, and membership is unchanged.
      for (const [client, label] of [
        [admin.client, "admin"],
        [alice.client, "admin-member"],
        [bob.client, "member"],
      ] as const) {
        const generalJoin = await client.post(`/api/channels/${generalId}/join`);
        expect(generalJoin.status, `${label} join`).toBe(403);
        expect(generalJoin.json<ApiErrorBody>().error.code, `${label} join`).toBe(
          "general_channel_fixed",
        );
        const generalLeave = await client.post(`/api/channels/${generalId}/leave`);
        expect(generalLeave.status, `${label} leave`).toBe(403);
        expect(generalLeave.json<ApiErrorBody>().error.code, `${label} leave`).toBe(
          "general_channel_fixed",
        );
      }
      expect(
        (await alice.client.get("/api/conversations")).json<ConversationListResponse>().conversations
          .map((conversation) => conversation.id),
      ).toContain(generalId);
      const generalRow = (await alice.client.get("/api/channels")).json<ChannelDirectoryResponse>()
        .channels.find((entry) => entry.id === generalId);
      expect(generalRow?.joined).toBe(true);

      // Unknown Channel ids return 404 not_found.
      const unknownId = "cnv_does_not_exist";
      const unknownJoin = await alice.client.post(`/api/channels/${unknownId}/join`);
      const unknownLeave = await alice.client.post(`/api/channels/${unknownId}/leave`);
      expect(unknownJoin.status).toBe(404);
      expect(unknownLeave.status).toBe(404);
      expect(unknownJoin.json<ApiErrorBody>().error.code).toBe("channel_not_found");
      expect(unknownLeave.json<ApiErrorBody>().error.code).toBe("channel_not_found");

      // A non-member cannot join a private Channel; the failure is byte-identical to an unknown Channel.
      const privateJoinByBob = await bob.client.post(`/api/channels/${privateRoom.id}/join`);
      const privateJoinByAdmin = await admin.client.post(`/api/channels/${privateRoom.id}/join`);
      expect(privateJoinByBob.status).toBe(404);
      expect(privateJoinByAdmin.status).toBe(404);
      expect(privateJoinByBob.bodyText).toBe(unknownJoin.bodyText);
      expect(privateJoinByAdmin.bodyText).toBe(unknownJoin.bodyText);
      expect(
        (await bob.client.get("/api/conversations")).json<ConversationListResponse>().conversations
          .map((conversation) => conversation.id),
      ).toEqual([bobSession.generalChannel.id]);
      expect(
        (await admin.client.get("/api/conversations")).json<ConversationListResponse>().conversations
          .map((conversation) => conversation.id),
      ).toEqual([admin.session.generalChannel.id]);

      // Leaving a private Channel as a non-member is also indistinguishable from an unknown Channel.
      const privateLeaveByBob = await bob.client.post(`/api/channels/${privateRoom.id}/leave`);
      expect(privateLeaveByBob.status).toBe(404);
      expect(privateLeaveByBob.bodyText).toBe(unknownLeave.bodyText);
      const privateLeaveByAdmin = await admin.client.post(`/api/channels/${privateRoom.id}/leave`);
      expect(privateLeaveByAdmin.status).toBe(404);
      expect(privateLeaveByAdmin.bodyText).toBe(unknownLeave.bodyText);

      // An existing private Channel member gets an idempotent no-op from join.
      const memberJoin = await alice.client.post(`/api/channels/${privateRoom.id}/join`);
      expect(memberJoin.status).toBe(200);
      expect(memberJoin.json<JoinChannelResponse>().channel).toEqual({ ...privateRoom, joined: true });

      // Admins join public Channels like any Member but have no private-Channel override.
      const adminJoinPublic = await admin.client.post(`/api/channels/${openRoom.id}/join`);
      expect(adminJoinPublic.status).toBe(200);
      expect(adminJoinPublic.json<JoinChannelResponse>().channel).toEqual({ ...openRoom, joined: true });
      expect(
        (await admin.client.get("/api/conversations")).json<ConversationListResponse>().conversations
          .map((conversation) => conversation.id),
      ).toEqual([admin.session.generalChannel.id, openRoom.id]);

      // Alice leaves her private Channel: membership and sidebar access end, and she can no longer rejoin it.
      const aliceLeavePrivate = await alice.client.post(`/api/channels/${privateRoom.id}/leave`);
      expect(aliceLeavePrivate.status).toBe(200);
      expect(aliceLeavePrivate.json<LeaveChannelResponse>().channel).toEqual({
        ...privateRoom,
        joined: false,
      });
      expect(
        (await alice.client.get("/api/conversations")).json<ConversationListResponse>().conversations
          .map((conversation) => conversation.id),
      ).toEqual([aliceSession.generalChannel.id, openRoom.id]);
      const aliceRejoinPrivate = await alice.client.post(`/api/channels/${privateRoom.id}/join`);
      expect(aliceRejoinPrivate.status).toBe(404);
      expect(aliceRejoinPrivate.json<ApiErrorBody>().error.code).toBe("channel_not_found");

      // Origin is required on mutations, and is checked before authentication.
      const aliceDirectoryBefore = (await alice.client.get("/api/channels")).json<ChannelDirectoryResponse>();
      for (const origin of [null, "http://evil.example", "null", `${app.baseUrl}:1`]) {
        const joinRejected = await alice.client.post(`/api/channels/${openRoom.id}/join`, {
          origin,
        });
        expect(joinRejected.status, `join origin ${String(origin)}`).toBe(403);
        expect(joinRejected.json<ApiErrorBody>().error.code, `join origin ${String(origin)}`).toBe(
          "origin_not_allowed",
        );
        expect(joinRejected.headers.get("access-control-allow-origin")).toBeNull();
        const leaveRejected = await alice.client.post(`/api/channels/${openRoom.id}/leave`, {
          origin,
        });
        expect(leaveRejected.status, `leave origin ${String(origin)}`).toBe(403);
        expect(leaveRejected.json<ApiErrorBody>().error.code, `leave origin ${String(origin)}`).toBe(
          "origin_not_allowed",
        );
      }
      expect((await alice.client.get("/api/channels")).json<ChannelDirectoryResponse>()).toEqual(
        aliceDirectoryBefore,
      );

      const anonymous = app.client();
      const anonJoin = await anonymous.post(`/api/channels/${openRoom.id}/join`);
      expect(anonJoin.status).toBe(401);
      expect(anonJoin.json<ApiErrorBody>().error.code).toBe("unauthenticated");
      const anonLeave = await anonymous.post(`/api/channels/${openRoom.id}/leave`);
      expect(anonLeave.status).toBe(401);
      const anonNoOrigin = await anonymous.post(`/api/channels/${openRoom.id}/join`, {
        origin: null,
      });
      expect(anonNoOrigin.status).toBe(403);
      expect(anonNoOrigin.json<ApiErrorBody>().error.code).toBe("origin_not_allowed");

      // A deactivated Member's existing session cannot join or leave.
      const bobId = bobSession.user.id;
      expect(
        (
          await admin.client.patch(`/api/admin/members/${bobId}`, {
            json: { status: "deactivated" },
          })
        ).status,
      ).toBe(200);
      expect((await bob.client.post(`/api/channels/${openRoom.id}/join`)).status).toBe(401);
      expect((await bob.client.post(`/api/channels/${openRoom.id}/leave`)).status).toBe(401);

      // Only POST is accepted for join and leave.
      for (const action of ["join", "leave"]) {
        const wrongMethod = await alice.client.get(`/api/channels/${openRoom.id}/${action}`);
        expect(wrongMethod.status, action).toBe(405);
        expect(wrongMethod.headers.get("allow"), action).toBe("POST");
        expect(wrongMethod.json<ApiErrorBody>().error.code, action).toBe("method_not_allowed");
      }
      expect(app.logs.combined.text).not.toContain("evil.example");
    });
  });
});

describe("Channel Members", () => {
  it("lists active Members to Channel members and lets any member add or remove Members, including themselves", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await joinViaInvite(app, admin.client, {
        email: "alice-members@example.test",
        handle: "alice-member",
        displayName: "Alice Member",
      });
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-members@example.test",
        handle: "bob-member",
        displayName: "Bob Member",
      });
      const carol = await joinViaInvite(app, admin.client, {
        email: "carol-members@example.test",
        handle: "carol-member",
        displayName: "Carol Member",
      });
      const dave = await joinViaInvite(app, admin.client, {
        email: "dave-members@example.test",
        handle: "dave-member",
        displayName: "Dave Member",
      });
      const eve = await joinViaInvite(app, admin.client, {
        email: "eve-members@example.test",
        handle: "eve-member",
        displayName: "Eve Member",
      });
      const adminId = admin.session.user.id;
      const aliceSession = alice.response.json<AuthSessionResponse>();
      const bobSession = bob.response.json<AuthSessionResponse>();
      const carolSession = carol.response.json<AuthSessionResponse>();
      const daveSession = dave.response.json<AuthSessionResponse>();
      const eveSession = eve.response.json<AuthSessionResponse>();
      const emails = [
        ADMIN_INPUT.email,
        "alice-members@example.test",
        "bob-members@example.test",
        "carol-members@example.test",
        "dave-members@example.test",
        "eve-members@example.test",
      ];

      const entries = await readMemberEntries(admin.client);
      const adminEntry = entryFor(entries, admin.session);
      const aliceEntry = entryFor(entries, aliceSession);
      const bobEntry = entryFor(entries, bobSession);
      const carolEntry = entryFor(entries, carolSession);
      const daveEntry = entryFor(entries, daveSession);
      const eveEntry = entryFor(entries, eveSession);

      const created = await alice.client.post("/api/channels", {
        json: { slug: "project-news", visibility: "public" },
      });
      expect(created.status).toBe(201);
      const channel = created.json<CreateChannelResponse>().channel;
      const bobJoin = await bob.client.post(`/api/channels/${channel.id}/join`);
      expect(bobJoin.status).toBe(200);

      // Channel members can list active Members with ID, Handle, display name, and Avatar but never emails.
      const aliceList = await alice.client.get(`/api/channels/${channel.id}/members`);
      expect(aliceList.status).toBe(200);
      expect(aliceList.headers.get("cache-control")).toBe("no-store");
      const aliceListBody = aliceList.json<ChannelMemberListResponse>();
      expect(Object.keys(aliceListBody)).toEqual(["members"]);
      expect(aliceListBody.members).toEqual([aliceEntry, bobEntry]);
      for (const entry of aliceListBody.members) {
        expect(Object.keys(entry).sort()).toEqual(["avatar", "displayName", "handle", "id"]);
      }
      for (const email of emails) {
        expect(aliceList.bodyText).not.toContain(email);
      }
      const bobList = await bob.client.get(`/api/channels/${channel.id}/members`);
      expect(bobList.status).toBe(200);
      expect(bobList.json<ChannelMemberListResponse>()).toEqual(aliceListBody);

      // Non-members of a public Channel cannot see its Members or manage membership.
      for (const [client, label] of [
        [admin.client, "admin"],
        [carol.client, "carol"],
      ] as const) {
        const deniedList = await client.get(`/api/channels/${channel.id}/members`);
        expect(deniedList.status, `${label} list`).toBe(403);
        const deniedBody = deniedList.json<ApiErrorBody>();
        expect(deniedBody.error.code, `${label} list`).toBe("channel_member_required");
        expect(deniedList.bodyText, `${label} list`).not.toContain("Alice Member");
        const deniedAdd = await client.post(`/api/channels/${channel.id}/members`, {
          json: { userId: carolSession.user.id },
        });
        expect(deniedAdd.status, `${label} add`).toBe(403);
        expect(deniedAdd.json<ApiErrorBody>().error.code, `${label} add`).toBe(
          "channel_member_required",
        );
        const deniedRemove = await client.delete(
          `/api/channels/${channel.id}/members/${bobSession.user.id}`,
        );
        expect(deniedRemove.status, `${label} remove`).toBe(403);
        expect(deniedRemove.json<ApiErrorBody>().error.code, `${label} remove`).toBe(
          "channel_member_required",
        );
      }
      expect((await alice.client.get(`/api/channels/${channel.id}/members`)).json<ChannelMemberListResponse>().members).toEqual([
        aliceEntry,
        bobEntry,
      ]);

      // Any Channel member can add an active Member; adding is idempotent.
      const addCarol = await alice.client.post(`/api/channels/${channel.id}/members`, {
        json: { userId: carolSession.user.id },
      });
      expect(addCarol.status).toBe(200);
      expect(addCarol.headers.get("cache-control")).toBe("no-store");
      const addCarolBody = addCarol.json<AddChannelMemberResponse>();
      expect(Object.keys(addCarolBody)).toEqual(["member"]);
      expect(addCarolBody.member).toEqual(carolEntry);
      expect(await conversationIds(carol.client)).toEqual([
        carolSession.generalChannel.id,
        channel.id,
      ]);
      const addCarolAgain = await alice.client.post(`/api/channels/${channel.id}/members`, {
        json: { userId: carolSession.user.id },
      });
      expect(addCarolAgain.status).toBe(200);
      expect(addCarolAgain.json<AddChannelMemberResponse>().member).toEqual(carolEntry);
      expect(
        (await alice.client.get(`/api/channels/${channel.id}/members`)).json<ChannelMemberListResponse>()
          .members,
      ).toEqual([aliceEntry, bobEntry, carolEntry]);

      // An ordinary Member can add an Admin, who gains access only as an ordinary Channel member.
      const bobAddsAdmin = await bob.client.post(`/api/channels/${channel.id}/members`, {
        json: { userId: adminId },
      });
      expect(bobAddsAdmin.status).toBe(200);
      expect(bobAddsAdmin.json<AddChannelMemberResponse>().member).toEqual(adminEntry);
      expect(await conversationIds(admin.client)).toEqual([
        admin.session.generalChannel.id,
        channel.id,
      ]);
      const adminList = await admin.client.get(`/api/channels/${channel.id}/members`);
      expect(adminList.status).toBe(200);
      expect(adminList.json<ChannelMemberListResponse>().members).toEqual([
        adminEntry,
        aliceEntry,
        bobEntry,
        carolEntry,
      ]);

      // Deactivated Members cannot be added; unknown targets are not found.
      expect(
        (
          await admin.client.patch(`/api/admin/members/${daveSession.user.id}`, {
            json: { status: "deactivated" },
          })
        ).status,
      ).toBe(200);
      const addDeactivated = await alice.client.post(`/api/channels/${channel.id}/members`, {
        json: { userId: daveSession.user.id },
      });
      expect(addDeactivated.status).toBe(409);
      expect(addDeactivated.json<ApiErrorBody>().error.code).toBe("member_not_active");
      const addUnknown = await alice.client.post(`/api/channels/${channel.id}/members`, {
        json: { userId: "usr_missing_member" },
      });
      expect(addUnknown.status).toBe(404);
      expect(addUnknown.json<ApiErrorBody>().error.code).toBe("member_not_found");
      expect(
        (await alice.client.get(`/api/channels/${channel.id}/members`)).json<ChannelMemberListResponse>()
          .members,
      ).toEqual([adminEntry, aliceEntry, bobEntry, carolEntry]);

      // Adding validates the target input and never echoes submitted values.
      for (const [payload, expectedFields] of [
        [{}, ["userId"]],
        [{ userId: "" }, ["userId"]],
        [{ userId: 42 }, ["userId"]],
        [{ userId: "", role: "owner" }, ["role", "userId"]],
        [{ userId: eveSession.user.id, role: "owner" }, ["role"]],
      ] as const) {
        const invalid = await alice.client.post(`/api/channels/${channel.id}/members`, {
          json: payload,
        });
        expect(invalid.status, JSON.stringify(payload)).toBe(422);
        const body = invalid.json<ApiErrorBody>();
        expect(body.error.code, JSON.stringify(payload)).toBe("validation_failed");
        expect(Object.keys(body.error.fields ?? {}).sort(), JSON.stringify(payload)).toEqual([
          ...expectedFields,
        ]);
        expect(invalid.bodyText, JSON.stringify(payload)).not.toContain("owner");
      }
      const malformed = await alice.client.post(`/api/channels/${channel.id}/members`, {
        body: "not json",
        headers: { "content-type": "application/json" },
      });
      expect(malformed.status).toBe(400);
      const oversized = await alice.client.post(`/api/channels/${channel.id}/members`, {
        body: JSON.stringify({ userId: "x".repeat(20_000) }),
        headers: { "content-type": "application/json" },
      });
      expect(oversized.status).toBe(413);
      expect(
        (await alice.client.get(`/api/channels/${channel.id}/members`)).json<ChannelMemberListResponse>()
          .members,
      ).toEqual([adminEntry, aliceEntry, bobEntry, carolEntry]);

      // Removing a Member immediately drops their access while other Members keep theirs.
      const removeBob = await alice.client.delete(
        `/api/channels/${channel.id}/members/${bobSession.user.id}`,
      );
      expect(removeBob.status).toBe(200);
      expect(removeBob.headers.get("cache-control")).toBe("no-store");
      const removeBobBody = removeBob.json<RemoveChannelMemberResponse>();
      expect(Object.keys(removeBobBody)).toEqual(["removed"]);
      expect(removeBobBody.removed).toBe(true);
      expect(
        (await alice.client.get(`/api/channels/${channel.id}/members`)).json<ChannelMemberListResponse>()
          .members,
      ).toEqual([adminEntry, aliceEntry, carolEntry]);
      expect(await conversationIds(bob.client)).toEqual([bobSession.generalChannel.id]);
      expect((await bob.client.get(`/api/channels/${channel.id}/members`)).status).toBe(403);
      expect(
        (await bob.client.post(`/api/channels/${channel.id}/members`, {
          json: { userId: carolSession.user.id },
        })).status,
      ).toBe(403);
      expect(
        (await bob.client.delete(`/api/channels/${channel.id}/members/${aliceSession.user.id}`)).status,
      ).toBe(403);
      const bobDirectory = (await bob.client.get("/api/channels")).json<ChannelDirectoryResponse>();
      expect(bobDirectory.channels.find((entry) => entry.id === channel.id)?.joined).toBe(false);

      // Removing is idempotent for existing Users and rejects unknown Users.
      const removeBobAgain = await alice.client.delete(
        `/api/channels/${channel.id}/members/${bobSession.user.id}`,
      );
      expect(removeBobAgain.status).toBe(200);
      expect(removeBobAgain.json<RemoveChannelMemberResponse>().removed).toBe(false);
      const removeNeverMember = await alice.client.delete(
        `/api/channels/${channel.id}/members/${eveSession.user.id}`,
      );
      expect(removeNeverMember.status).toBe(200);
      expect(removeNeverMember.json<RemoveChannelMemberResponse>().removed).toBe(false);
      const removeUnknown = await alice.client.delete(
        `/api/channels/${channel.id}/members/usr_missing_member`,
      );
      expect(removeUnknown.status).toBe(404);
      expect(removeUnknown.json<ApiErrorBody>().error.code).toBe("member_not_found");

      // A Member can remove themselves; their sidebar and access update immediately.
      const carolSelfRemove = await carol.client.delete(
        `/api/channels/${channel.id}/members/${carolSession.user.id}`,
      );
      expect(carolSelfRemove.status).toBe(200);
      expect(carolSelfRemove.json<RemoveChannelMemberResponse>().removed).toBe(true);
      expect(await conversationIds(carol.client)).toEqual([carolSession.generalChannel.id]);
      expect((await carol.client.get(`/api/channels/${channel.id}/members`)).status).toBe(403);
      expect(
        (await alice.client.get(`/api/channels/${channel.id}/members`)).json<ChannelMemberListResponse>()
          .members,
      ).toEqual([adminEntry, aliceEntry]);

      // An Admin in the Channel is just a Member: they can remove themselves like anyone else.
      const adminSelfRemove = await admin.client.delete(
        `/api/channels/${channel.id}/members/${adminId}`,
      );
      expect(adminSelfRemove.status).toBe(200);
      expect(adminSelfRemove.json<RemoveChannelMemberResponse>().removed).toBe(true);
      expect(await conversationIds(admin.client)).toEqual([admin.session.generalChannel.id]);
      expect((await admin.client.get(`/api/channels/${channel.id}/members`)).status).toBe(403);
      expect(
        (await alice.client.get(`/api/channels/${channel.id}/members`)).json<ChannelMemberListResponse>()
          .members,
      ).toEqual([aliceEntry]);

      // No channel-member response ever contains an email address.
      for (const response of [aliceList, bobList, addCarol, adminList]) {
        for (const email of emails) {
          expect(response.bodyText).not.toContain(email);
        }
      }

      // Collection supports GET/POST; item supports DELETE only.
      for (const method of ["PUT", "PATCH", "DELETE"] as const) {
        const wrong = await alice.client.request(
          method,
          `/api/channels/${channel.id}/members`,
          { json: {} },
        );
        expect(wrong.status, method).toBe(405);
        expect(wrong.headers.get("allow"), method).toBe("GET, POST");
      }
      for (const method of ["GET", "POST", "PATCH", "PUT"] as const) {
        const wrong = await alice.client.request(
          method,
          `/api/channels/${channel.id}/members/${eveSession.user.id}`,
          method === "GET" ? {} : { json: {} },
        );
        expect(wrong.status, method).toBe(405);
        expect(wrong.headers.get("allow"), method).toBe("DELETE");
      }
    });
  });

  it("hides private Channel membership and member lists from non-members including Admins, and refuses #general membership changes", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await joinViaInvite(app, admin.client, {
        email: "alice-hidden@example.test",
        handle: "alice-hidden",
        displayName: "Alice Hidden",
      });
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-hidden@example.test",
        handle: "bob-hidden",
        displayName: "Bob Hidden",
      });
      const adminId = admin.session.user.id;
      const aliceSession = alice.response.json<AuthSessionResponse>();
      const bobSession = bob.response.json<AuthSessionResponse>();
      const bobEmail = "bob-hidden@example.test";
      const bobPassword = bob.password;
      const entries = await readMemberEntries(admin.client);
      const adminEntry = entryFor(entries, admin.session);
      const aliceEntry = entryFor(entries, aliceSession);
      const bobEntry = entryFor(entries, bobSession);

      const created = await alice.client.post("/api/channels", {
        json: { slug: "leadership", visibility: "private" },
      });
      expect(created.status).toBe(201);
      const privateChannel = created.json<CreateChannelResponse>().channel;
      expect(privateChannel.visibility).toBe("private");

      // Unknown and private-Channel member requests are byte-identical for non-members.
      const unknownGet = await admin.client.get(`/api/channels/cnv_unknown/members`);
      expect(unknownGet.status).toBe(404);
      expect(unknownGet.json<ApiErrorBody>().error.code).toBe("channel_not_found");
      const unknownPost = await admin.client.post(`/api/channels/cnv_unknown/members`, {
        json: { userId: adminId },
      });
      expect(unknownPost.status).toBe(404);
      const unknownDelete = await admin.client.delete(
        `/api/channels/cnv_unknown/members/${aliceSession.user.id}`,
      );
      expect(unknownDelete.status).toBe(404);

      for (const [client, label] of [
        [admin.client, "admin"],
        [bob.client, "bob"],
      ] as const) {
        const deniedGet = await client.get(`/api/channels/${privateChannel.id}/members`);
        expect(deniedGet.status, `${label} get`).toBe(404);
        expect(deniedGet.bodyText, `${label} get`).toBe(unknownGet.bodyText);
        expect(deniedGet.bodyText, `${label} get`).not.toContain("Alice Hidden");
        expect(deniedGet.bodyText, `${label} get`).not.toContain("leadership");

        const deniedAddSelf = await client.post(`/api/channels/${privateChannel.id}/members`, {
          json: { userId: client === admin.client ? adminId : bobSession.user.id },
        });
        expect(deniedAddSelf.status, `${label} add self`).toBe(404);
        expect(deniedAddSelf.bodyText, `${label} add self`).toBe(unknownPost.bodyText);

        const deniedAddOther = await client.post(`/api/channels/${privateChannel.id}/members`, {
          json: { userId: aliceSession.user.id },
        });
        expect(deniedAddOther.status, `${label} add other`).toBe(404);

        const deniedRemove = await client.delete(
          `/api/channels/${privateChannel.id}/members/${aliceSession.user.id}`,
        );
        expect(deniedRemove.status, `${label} remove`).toBe(404);
        expect(deniedRemove.bodyText, `${label} remove`).toBe(unknownDelete.bodyText);

        const deniedLeave = await client.post(`/api/channels/${privateChannel.id}/leave`);
        expect(deniedLeave.status, `${label} leave`).toBe(404);
        const deniedJoin = await client.post(`/api/channels/${privateChannel.id}/join`);
        expect(deniedJoin.status, `${label} join`).toBe(404);
      }
      // Non-members (including an Admin) cannot discover or list the private Channel.
      expect(await conversationIds(admin.client)).toEqual([admin.session.generalChannel.id]);
      expect(await conversationIds(bob.client)).toEqual([bobSession.generalChannel.id]);
      const adminDirectory = (await admin.client.get("/api/channels")).json<ChannelDirectoryResponse>();
      expect(adminDirectory.channels.map((entry) => entry.slug)).toEqual(["general"]);
      expect(await conversationIds(alice.client)).toEqual([
        aliceSession.generalChannel.id,
        privateChannel.id,
      ]);
      expect(
        (await alice.client.get(`/api/channels/${privateChannel.id}/members`)).json<ChannelMemberListResponse>()
          .members,
      ).toEqual([aliceEntry]);

      // A private Channel member can add another active Member, who then gains access.
      const aliceAddsBob = await alice.client.post(`/api/channels/${privateChannel.id}/members`, {
        json: { userId: bobSession.user.id },
      });
      expect(aliceAddsBob.status).toBe(200);
      expect(aliceAddsBob.json<AddChannelMemberResponse>().member).toEqual(bobEntry);
      expect(await conversationIds(bob.client)).toEqual([
        bobSession.generalChannel.id,
        privateChannel.id,
      ]);
      expect(
        (await bob.client.get(`/api/channels/${privateChannel.id}/members`)).json<ChannelMemberListResponse>()
          .members,
      ).toEqual([aliceEntry, bobEntry]);

      // Bob (an ordinary member of the private Channel) can add an Admin; access comes from membership, not Admin role.
      const bobAddsAdmin = await bob.client.post(`/api/channels/${privateChannel.id}/members`, {
        json: { userId: adminId },
      });
      expect(bobAddsAdmin.status).toBe(200);
      expect(bobAddsAdmin.json<AddChannelMemberResponse>().member).toEqual(adminEntry);
      expect(await conversationIds(admin.client)).toEqual([
        admin.session.generalChannel.id,
        privateChannel.id,
      ]);
      expect(
        (await admin.client.get(`/api/channels/${privateChannel.id}/members`)).json<ChannelMemberListResponse>()
          .members,
      ).toEqual([adminEntry, aliceEntry, bobEntry]);

      // Removing the Admin from the private Channel immediately removes their access; there is no override.
      const removeAdmin = await alice.client.delete(
        `/api/channels/${privateChannel.id}/members/${adminId}`,
      );
      expect(removeAdmin.status).toBe(200);
      expect(removeAdmin.json<RemoveChannelMemberResponse>().removed).toBe(true);
      expect(await conversationIds(admin.client)).toEqual([admin.session.generalChannel.id]);
      const adminAfterRemoval = await admin.client.get(
        `/api/channels/${privateChannel.id}/members`,
      );
      expect(adminAfterRemoval.status).toBe(404);
      expect(adminAfterRemoval.bodyText).toBe(unknownGet.bodyText);
      const adminDirectoryAfter = (await admin.client.get("/api/channels")).json<ChannelDirectoryResponse>();
      expect(adminDirectoryAfter.channels.map((entry) => entry.slug)).toEqual(["general"]);

      // Removing an ordinary Member drops access immediately; they cannot re-enter or manage the Channel.
      const removeBob = await alice.client.delete(
        `/api/channels/${privateChannel.id}/members/${bobSession.user.id}`,
      );
      expect(removeBob.status).toBe(200);
      expect(removeBob.json<RemoveChannelMemberResponse>().removed).toBe(true);
      expect(await conversationIds(bob.client)).toEqual([bobSession.generalChannel.id]);
      expect((await bob.client.get(`/api/channels/${privateChannel.id}/members`)).status).toBe(404);
      expect(
        (await bob.client.post(`/api/channels/${privateChannel.id}/members`, {
          json: { userId: bobSession.user.id },
        })).status,
      ).toBe(404);
      expect(
        (await bob.client.delete(`/api/channels/${privateChannel.id}/members/${aliceSession.user.id}`))
          .status,
      ).toBe(404);
      expect((await bob.client.post(`/api/channels/${privateChannel.id}/join`)).status).toBe(404);
      expect(
        (await alice.client.get(`/api/channels/${privateChannel.id}/members`)).json<ChannelMemberListResponse>()
          .members,
      ).toEqual([aliceEntry]);

      // Deactivation removes a Member from private Channels; reactivation does not restore the seat.
      expect(
        (
          await alice.client.post(`/api/channels/${privateChannel.id}/members`, {
            json: { userId: bobSession.user.id },
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await admin.client.patch(`/api/admin/members/${bobSession.user.id}`, {
            json: { status: "deactivated" },
          })
        ).status,
      ).toBe(200);
      expect(
        (await alice.client.get(`/api/channels/${privateChannel.id}/members`)).json<ChannelMemberListResponse>()
          .members,
      ).toEqual([aliceEntry]);
      expect((await bob.client.get(`/api/channels/${privateChannel.id}/members`)).status).toBe(401);
      expect(
        (
          await admin.client.patch(`/api/admin/members/${bobSession.user.id}`, {
            json: { status: "active" },
          })
        ).status,
      ).toBe(200);
      const bobLogin = await app.client().post("/api/auth/login", {
        json: { email: bobEmail, password: bobPassword },
      });
      expect(bobLogin.status).toBe(200);
      const bobNewClient = app.client();
      bobNewClient.jar.store(bobLogin.setCookies);
      expect(await conversationIds(bobNewClient)).toEqual([bobSession.generalChannel.id]);
      expect((await bobNewClient.get(`/api/channels/${privateChannel.id}/members`)).status).toBe(404);
      expect(
        (
          await alice.client.post(`/api/channels/${privateChannel.id}/members`, {
            json: { userId: bobSession.user.id },
          })
        ).status,
      ).toBe(200);
      expect(await conversationIds(bobNewClient)).toEqual([
        bobSession.generalChannel.id,
        privateChannel.id,
      ]);
      expect(
        (await bobNewClient.get(`/api/channels/${privateChannel.id}/members`)).json<ChannelMemberListResponse>()
          .members,
      ).toEqual([aliceEntry, bobEntry]);
      expect(
        (
          await alice.client.delete(
            `/api/channels/${privateChannel.id}/members/${bobSession.user.id}`,
          )
        ).status,
      ).toBe(200);

      // #general membership is automatic: active Members are listed, and add/remove are refused.
      const generalId = admin.session.generalChannel.id;
      const generalList = await admin.client.get(`/api/channels/${generalId}/members`);
      expect(generalList.status).toBe(200);
      expect(generalList.json<ChannelMemberListResponse>().members).toEqual([
        adminEntry,
        aliceEntry,
        bobEntry,
      ]);
      for (const response of await Promise.all([
        admin.client.post(`/api/channels/${generalId}/members`, { json: { userId: aliceSession.user.id } }),
        alice.client.post(`/api/channels/${generalId}/members`, { json: { userId: bobSession.user.id } }),
        admin.client.delete(`/api/channels/${generalId}/members/${aliceSession.user.id}`),
        alice.client.delete(`/api/channels/${generalId}/members/${aliceSession.user.id}`),
      ])) {
        expect(response.status).toBe(403);
        expect(response.json<ApiErrorBody>().error.code).toBe("general_channel_fixed");
      }
      expect(await conversationIds(alice.client)).toEqual([
        aliceSession.generalChannel.id,
        privateChannel.id,
      ]);
      expect(
        (await admin.client.get(`/api/channels/${generalId}/members`)).json<ChannelMemberListResponse>()
          .members,
      ).toEqual([adminEntry, aliceEntry, bobEntry]);
    });
  });

  it("requires an active session and same-origin Origin for Channel member mutations and validates member paths", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await joinViaInvite(app, admin.client, {
        email: "alice-member-auth@example.test",
        handle: "alice-member-auth",
        displayName: "Alice Member Auth",
      });
      const bob = await joinViaInvite(app, admin.client, {
        email: "bob-member-auth@example.test",
        handle: "bob-member-auth",
        displayName: "Bob Member Auth",
      });
      const carol = await joinViaInvite(app, admin.client, {
        email: "carol-member-auth@example.test",
        handle: "carol-member-auth",
        displayName: "Carol Member Auth",
      });
      const aliceSession = alice.response.json<AuthSessionResponse>();
      const bobSession = bob.response.json<AuthSessionResponse>();
      const carolSession = carol.response.json<AuthSessionResponse>();

      const created = await alice.client.post("/api/channels", {
        json: { slug: "member-bounds", visibility: "public" },
      });
      expect(created.status).toBe(201);
      const channel = created.json<CreateChannelResponse>().channel;
      expect((await bob.client.post(`/api/channels/${channel.id}/join`)).status).toBe(200);

      // GET needs no Origin; unauthenticated callers get 401 even for unknown ids.
      expect((await alice.client.get(`/api/channels/${channel.id}/members`)).status).toBe(200);
      const anonymous = app.client();
      for (const path of [
        `/api/channels/${channel.id}/members`,
        `/api/channels/cnv_unknown/members`,
      ]) {
        const unauthenticated = await anonymous.get(path);
        expect(unauthenticated.status, path).toBe(401);
        expect(unauthenticated.json<ApiErrorBody>().error.code, path).toBe("unauthenticated");
      }

      // Origin is required on member mutations and checked before authentication.
      for (const origin of [null, "http://evil.example", "null", `${app.baseUrl}:1`]) {
        const rejectedAdd = await bob.client.post(`/api/channels/${channel.id}/members`, {
          json: { userId: carolSession.user.id },
          origin,
        });
        expect(rejectedAdd.status, `add origin ${String(origin)}`).toBe(403);
        expect(rejectedAdd.json<ApiErrorBody>().error.code, `add origin ${String(origin)}`).toBe(
          "origin_not_allowed",
        );
        expect(rejectedAdd.headers.get("access-control-allow-origin")).toBeNull();
        const rejectedRemove = await bob.client.delete(
          `/api/channels/${channel.id}/members/${aliceSession.user.id}`,
          { origin },
        );
        expect(rejectedRemove.status, `remove origin ${String(origin)}`).toBe(403);
        expect(rejectedRemove.json<ApiErrorBody>().error.code, `remove origin ${String(origin)}`).toBe(
          "origin_not_allowed",
        );
      }
      expect(
        (await alice.client.get(`/api/channels/${channel.id}/members`)).json<ChannelMemberListResponse>()
          .members.map((entry) => entry.handle),
      ).toEqual(["alice-member-auth", "bob-member-auth"]);
      const anonNoOrigin = await anonymous.post(`/api/channels/${channel.id}/members`, {
        json: { userId: carolSession.user.id },
        origin: null,
      });
      expect(anonNoOrigin.status).toBe(403);
      expect(anonNoOrigin.json<ApiErrorBody>().error.code).toBe("origin_not_allowed");
      expect(
        (
          await anonymous.post(`/api/channels/${channel.id}/members`, {
            json: { userId: carolSession.user.id },
          })
        ).status,
      ).toBe(401);
      expect(
        (await anonymous.delete(`/api/channels/${channel.id}/members/${bobSession.user.id}`)).status,
      ).toBe(401);

      // Empty and malformed bodies on add.
      const emptyBody = await bob.client.post(`/api/channels/${channel.id}/members`, {
        json: {},
      });
      expect(emptyBody.status).toBe(422);
      expect(Object.keys(emptyBody.json<ApiErrorBody>().error.fields ?? {})).toEqual(["userId"]);
      const notJson = await bob.client.post(`/api/channels/${channel.id}/members`, {
        body: "{",
        headers: { "content-type": "application/json" },
      });
      expect(notJson.status).toBe(400);

      // Unknown Channel ids are not found for member reads and mutations.
      for (const response of await Promise.all([
        bob.client.get(`/api/channels/cnv_unknown/members`),
        bob.client.post(`/api/channels/cnv_unknown/members`, {
          json: { userId: carolSession.user.id },
        }),
        bob.client.delete(`/api/channels/cnv_unknown/members/${carolSession.user.id}`),
      ])) {
        expect(response.status).toBe(404);
        expect(response.json<ApiErrorBody>().error.code).toBe("channel_not_found");
      }

      // Malformed member paths never reach a handler.
      for (const path of [
        `/api/channels/${channel.id}/members/`,
        `/api/channels/${channel.id}/members/${bobSession.user.id}/extra`,
        `/api/channels/%E0%A4%A/members`,
        `/api/channels/${channel.id}/members/%E0%A4%A`,
        `/api/channels/${channel.id}/members/a%2Fb`,
        `/api/channels/${channel.id}/members/${bobSession.user.id}/`,
      ]) {
        const response = await bob.client.get(path);
        expect(response.status, path).toBe(404);
        expect(response.json<ApiErrorBody>().error.code, path).toBe("not_found");
      }
      for (const path of [
        "/api/channels/",
        "/api/conversations/",
        "/api/channels/%E0%A4%A/join",
        "/api/channels/%E0%A4%A/leave",
        `/api/channels/${channel.id}/join/`,
        `/api/channels/${channel.id}/leave/extra`,
      ]) {
        const response =
          path === "/api/conversations/"
            ? await bob.client.get(path)
            : await bob.client.post(path);
        expect(response.status, path).toBe(404);
        expect(response.json<ApiErrorBody>().error.code, path).toBe("not_found");
      }

      // A deactivated Member's existing session loses member endpoints immediately.
      const adminId = admin.session.user.id;
      expect(
        (
          await admin.client.patch(`/api/admin/members/${aliceSession.user.id}`, {
            json: { status: "deactivated" },
          })
        ).status,
      ).toBe(200);
      expect((await alice.client.get(`/api/channels/${channel.id}/members`)).status).toBe(401);
      expect(
        (
          await alice.client.post(`/api/channels/${channel.id}/members`, {
            json: { userId: adminId },
          })
        ).status,
      ).toBe(401);
      expect(
        (
          await alice.client.delete(
            `/api/channels/${channel.id}/members/${bobSession.user.id}`,
          )
        ).status,
      ).toBe(401);

      // Collection supports GET/POST; item supports DELETE only, before auth or Origin checks.
      for (const method of ["PUT", "PATCH", "DELETE"] as const) {
        const wrong = await anonymous.request(method, `/api/channels/${channel.id}/members`, {
          json: {},
          origin: null,
        });
        expect(wrong.status, method).toBe(405);
        expect(wrong.headers.get("allow"), method).toBe("GET, POST");
      }
      for (const method of ["GET", "POST", "PATCH", "PUT"] as const) {
        const wrong = await anonymous.request(
          method,
          `/api/channels/${channel.id}/members/${bobSession.user.id}`,
          method === "GET" ? { origin: null } : { json: {}, origin: null },
        );
        expect(wrong.status, method).toBe(405);
        expect(wrong.headers.get("allow"), method).toBe("DELETE");
      }
      expect(app.logs.combined.text).not.toContain("evil.example");
    });
  });
});

describe("Channel persistence and concurrency", () => {
  it("persists Channels, memberships, and removals across restarts and resolves concurrent duplicate creates with one winner", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "confab-channels-"));
    try {
      const first = await startApp({ dataDir });
      let adminPassword = "";
      let alice: { email: string; password: string };
      let bob: { email: string; password: string };
      let directoryBefore: ChannelDirectoryResponse;
      let adminConversationsBefore: string[];
      let aliceConversationsBefore: string[];
      let bobConversationsBefore: string[];
      let publicChannelId = "";
      let privateChannelId = "";
      let projectMembersBefore: ChannelMemberListResponse;
      try {
        const setup = await completeFirstRunSetup(first, ADMIN_INPUT);
        expect(setup.response.status).toBe(201);
        adminPassword = ADMIN_INPUT.password;
        const admin = setup.client;
        const aliceJoined = await joinViaInvite(first, admin, {
          email: "alice-restart@example.test",
          handle: "alice-restart",
          displayName: "Alice Restart",
        });
        const bobJoined = await joinViaInvite(first, admin, {
          email: "bob-restart@example.test",
          handle: "bob-restart",
          displayName: "Bob Restart",
        });
        alice = { email: aliceJoined.email, password: aliceJoined.password };
        bob = { email: bobJoined.email, password: bobJoined.password };

        const publicCreate = await admin.post("/api/channels", {
          json: { slug: "project-news", visibility: "public" },
        });
        expect(publicCreate.status).toBe(201);
        publicChannelId = publicCreate.json<CreateChannelResponse>().channel.id;
        const privateCreate = await bobJoined.client.post("/api/channels", {
          json: { slug: "leadership", visibility: "private" },
        });
        expect(privateCreate.status).toBe(201);
        privateChannelId = privateCreate.json<CreateChannelResponse>().channel.id;
        expect((await aliceJoined.client.post(`/api/channels/${publicChannelId}/join`)).status).toBe(200);
        expect(
          (
            await bobJoined.client.post(`/api/channels/${privateChannelId}/members`, {
              json: { userId: aliceJoined.response.json<AuthSessionResponse>().user.id },
            })
          ).status,
        ).toBe(200);
        expect(
          (
            await bobJoined.client.delete(
              `/api/channels/${privateChannelId}/members/${aliceJoined.response.json<AuthSessionResponse>().user.id}`,
            )
          ).status,
        ).toBe(200);

        // Concurrent creates of the same slug serialize in the DO: exactly one wins.
        const raceSlug = "race-room";
        const [adminRace, aliceRace] = await Promise.all([
          admin.post("/api/channels", { json: { slug: raceSlug, visibility: "public" } }),
          aliceJoined.client.post("/api/channels", { json: { slug: raceSlug, visibility: "public" } }),
        ]);
        expect([adminRace.status, aliceRace.status].sort()).toEqual([201, 409]);
        const loser = adminRace.status === 409 ? adminRace : aliceRace;
        expect(loser.json<ApiErrorBody>().error.code).toBe("slug_taken");
        const raceDirectory = (await admin.get("/api/channels")).json<ChannelDirectoryResponse>();
        expect(raceDirectory.channels.filter((entry) => entry.slug === raceSlug)).toHaveLength(1);

        directoryBefore = (await admin.get("/api/channels")).json<ChannelDirectoryResponse>();
        adminConversationsBefore = await conversationIds(admin);
        aliceConversationsBefore = await conversationIds(aliceJoined.client);
        bobConversationsBefore = await conversationIds(bobJoined.client);
        projectMembersBefore = (await admin.get(`/api/channels/${publicChannelId}/members`)).json<ChannelMemberListResponse>();
        expect(projectMembersBefore.members.map((entry) => entry.handle)).toEqual([
          "admin",
          "alice-restart",
        ]);
        expect(
          (await aliceJoined.client.get(`/api/channels/${privateChannelId}/members`)).status,
        ).toBe(404);
      } finally {
        await first.stop();
      }

      const second = await startApp({ dataDir });
      try {
        const adminClient = second.client();
        const adminLogin = await adminClient.post("/api/auth/login", {
          json: { email: ADMIN_INPUT.email, password: adminPassword },
        });
        expect(adminLogin.status).toBe(200);
        const aliceClient = second.client();
        expect(
          (
            await aliceClient.post("/api/auth/login", {
              json: { email: alice.email, password: alice.password },
            })
          ).status,
        ).toBe(200);
        const bobClient = second.client();
        expect(
          (
            await bobClient.post("/api/auth/login", {
              json: { email: bob.email, password: bob.password },
            })
          ).status,
        ).toBe(200);

        // Directory, sidebar membership, and member lists survive the restart unchanged.
        expect((await adminClient.get("/api/channels")).json<ChannelDirectoryResponse>()).toEqual(
          directoryBefore,
        );
        expect(await conversationIds(adminClient)).toEqual(adminConversationsBefore);
        expect(await conversationIds(aliceClient)).toEqual(aliceConversationsBefore);
        expect(await conversationIds(bobClient)).toEqual(bobConversationsBefore);
        expect(
          (await adminClient.get(`/api/channels/${publicChannelId}/members`)).json<ChannelMemberListResponse>(),
        ).toEqual(projectMembersBefore);
        expect(
          (await bobClient.get(`/api/channels/${privateChannelId}/members`)).json<ChannelMemberListResponse>()
            .members.map((entry) => entry.handle),
        ).toEqual(["bob-restart"]);
        expect((await adminClient.get(`/api/channels/${privateChannelId}/members`)).status).toBe(404);
        expect((await aliceClient.get(`/api/channels/${privateChannelId}/members`)).status).toBe(404);

        // Slug uniqueness persists across restarts, including against private Channels.
        const duplicatePublic = await adminClient.post("/api/channels", {
          json: { slug: "PROJECT-NEWS", visibility: "public" },
        });
        expect(duplicatePublic.status).toBe(409);
        expect(duplicatePublic.json<ApiErrorBody>().error.code).toBe("slug_taken");
        const duplicatePrivate = await adminClient.post("/api/channels", {
          json: { slug: "leadership", visibility: "public" },
        });
        expect(duplicatePrivate.status).toBe(409);
        expect(duplicatePrivate.json<ApiErrorBody>().error.code).toBe("slug_taken");
        const fresh = await adminClient.post("/api/channels", {
          json: { slug: "after-restart", visibility: "public" },
        });
        expect(fresh.status).toBe(201);
        const freshChannel = fresh.json<CreateChannelResponse>().channel;
        expect(freshChannel.joined).toBe(true);
        expect((await adminClient.get(`/api/channels/${freshChannel.id}/members`)).json<ChannelMemberListResponse>().members.map((entry) => entry.handle)).toEqual(["admin"]);

        // #general remains automatic for active Members and excludes deactivated Members.
        const bobId = (await bobClient.get("/api/auth/me")).json<AuthSessionResponse>().user.id;
        expect(
          (await adminClient.patch(`/api/admin/members/${bobId}`, { json: { status: "deactivated" } })).status,
        ).toBe(200);
        const adminGeneral = (await adminClient.get(`/api/channels/${(adminLogin.json<AuthSessionResponse>()).generalChannel.id}/members`)).json<ChannelMemberListResponse>();
        expect(adminGeneral.members.map((entry) => entry.handle)).toEqual(["admin", "alice-restart"]);
        expect(
          (await adminClient.patch(`/api/admin/members/${bobId}`, { json: { status: "active" } })).status,
        ).toBe(200);
        expect(
          (await adminClient.get(`/api/channels/${(adminLogin.json<AuthSessionResponse>()).generalChannel.id}/members`)).json<ChannelMemberListResponse>()
            .members.map((entry) => entry.handle),
        ).toEqual(["admin", "alice-restart", "bob-restart"]);
      } finally {
        await second.stop();
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
