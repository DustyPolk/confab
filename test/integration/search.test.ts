import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import type { ApiErrorBody, SearchResponse } from "../../src/shared/api";
import {
  CookieJar,
  addReaction,
  createChannel,
  deleteMessage,
  editMessage,
  sendDirectMessage,
  sendMessage,
  sendReply,
  startApp,
  uploadPendingAttachment,
  type HttpClient,
  type RunningApp,
  type StartAppOptions,
} from "../harness";
import {
  addToChannel,
  inviteMentionMember,
  removeFromChannel,
  setupMentionAdmin,
} from "./mention-fixtures";

async function withApp<T>(
  fn: (app: RunningApp) => Promise<T>,
  options: StartAppOptions = {},
): Promise<T> {
  const app = await startApp(options);
  try {
    return await fn(app);
  } finally {
    await app.stop();
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function searchPath(params: { q?: string | null; before?: string | null; limit?: number | string | null }): string {
  const qs = new URLSearchParams();
  if (params.q !== undefined && params.q !== null) {
    qs.set("q", params.q);
  }
  if (params.before !== undefined && params.before !== null) {
    qs.set("before", params.before);
  }
  if (params.limit !== undefined && params.limit !== null) {
    qs.set("limit", String(params.limit));
  }
  const encoded = qs.toString();
  return encoded.length > 0 ? `/api/search?${encoded}` : "/api/search";
}

async function fetchSearch(
  client: HttpClient,
  params: { q: string; before?: string | null; limit?: number },
): Promise<SearchResponse> {
  const response = await client.get(searchPath(params));
  expect(response.status, response.bodyText).toBe(200);
  return response.json<SearchResponse>();
}

describe("GET /api/search", () => {
  it("requires authentication and validates empty, over-length, and malformed query parameters", async () => {
    await withApp(async (app) => {
      const admin = await setupMentionAdmin(app, "Search Validation", "search-admin");

      const unauth = await app.client().get(searchPath({ q: "hello" }));
      expect(unauth.status).toBe(401);

      for (const badParams of [
        {},
        { q: "" },
        { q: "   " },
        { q: '""' },
        { q: "x".repeat(257) },
      ]) {
        const res = await admin.client.get(searchPath(badParams));
        expect(res.status, JSON.stringify(badParams)).toBe(422);
        const body = res.json<ApiErrorBody>();
        expect(body.error.code).toBe("validation_failed");
        expect(body.error.fields?.q).toBeDefined();
      }

      const badCursorAndLimit = await admin.client.get(
        searchPath({ q: "hello", before: "malformed", limit: "0" }),
      );
      expect(badCursorAndLimit.status).toBe(422);
      const body = badCursorAndLimit.json<ApiErrorBody>();
      expect(body.error.code).toBe("validation_failed");
      expect(body.error.fields?.before).toBeDefined();
      expect(body.error.fields?.limit).toBeDefined();
    });
  });

  it("searches roots, Replies, DMs, and Attachment filenames with prefix, phrase, punctuation safety, plain-text highlights, edits, and Tombstones", async () => {
    await withApp(async (app) => {
      const admin = await setupMentionAdmin(app, "Search Core", "ada-search");
      const bob = await inviteMentionMember(app, admin.client, "bob-search", {
        handle: "bob-search",
        displayName: "Bob Search",
      });
      const ops = await createChannel(admin.client, { slug: "ops-search", visibility: "public" });
      await addToChannel(admin.client, ops.channel.id, bob.user.id);

      const upload = await uploadPendingAttachment(admin.client, {
        filename: "release-runbook-2026.pdf",
        contentType: "application/pdf",
        bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]),
      });

      const root = await sendMessage(admin.client, ops.channel.id, {
        body: 'Kickoff <script>alert("xss")</script> deployment checklist ready',
        attachmentIds: [upload.attachment.id],
      });
      await addReaction(bob.client, root.message.id, "👍");
      await sleep(10);

      const reply = await sendReply(bob.client, ops.channel.id, root.message.id, {
        body: "Deployment staging rollout checklist approved",
      });
      await sleep(10);

      const dm = await sendDirectMessage(admin.client, bob.user.id, {
        body: "DM deployment note for v0.2 C++ foo-bar",
      });

      // Prefix search returns newest-first across DM, Reply, and root with canonical DTOs.
      const prefix = await fetchSearch(bob.client, { q: "depl" });
      expect(prefix.results.map((item) => item.messageId)).toEqual([
        dm.message.id,
        reply.message.id,
        root.message.id,
      ]);
      // DM context carries email-free counterpart (admin).
      expect(prefix.results[0]!.conversation).toEqual({
        id: dm.conversation.id,
        kind: "dm",
        channel: null,
        dm: { counterpart: admin.author },
      });
      expect(JSON.stringify(prefix.results[0]!.conversation)).not.toContain("@example.test");

      // Reply carries parent Thread context including rootSequence for deep linking.
      expect(prefix.results[1]!.thread).toEqual({
        rootMessageId: root.message.id,
        rootSequence: root.message.sequence,
        rootAuthor: admin.author,
        rootExcerpt: 'Kickoff <script>alert("xss")</script> deployment checklist ready',
        rootDeleted: false,
      });

      // Root carries viewer-specific Reactions and plain-text highlight ranges (no HTML injection).
      const rootHit = prefix.results[2]!;
      expect(rootHit.message.reactions).toHaveLength(1);
      expect(rootHit.message.reactions[0]!.reactedByMe).toBe(true);
      expect(rootHit.highlights.bodyExcerpt).toContain('<script>alert("xss")</script>');
      expect(rootHit.highlights.bodyExcerpt).not.toContain("<mark>");
      expect(rootHit.highlights.bodyRanges.length).toBeGreaterThan(0);
      const firstRange = rootHit.highlights.bodyRanges[0]!;
      expect(rootHit.highlights.bodyExcerpt.slice(firstRange.start, firstRange.end).toLowerCase()).toBe(
        "deployment",
      );

      // Quoted exact phrase matches only exact consecutive words.
      const phrase = await fetchSearch(bob.client, { q: '"rollout checklist"' });
      expect(phrase.results.map((item) => item.messageId)).toEqual([reply.message.id]);

      // Attachment filename search matches and returns attachment highlight metadata.
      const attSearch = await fetchSearch(bob.client, { q: "runbook" });
      expect(attSearch.results.map((item) => item.messageId)).toEqual([root.message.id]);
      expect(attSearch.results[0]!.highlights.attachments).toEqual([
        {
          attachmentId: upload.attachment.id,
          filename: "release-runbook-2026.pdf",
          ranges: [{ start: 8, end: 15 }],
        },
      ]);

      // Inline filters: in:#slug, from:@handle, has:attachment, and filter-only queries.
      const inOps = await fetchSearch(bob.client, { q: "in:#ops-search from:@bob-search deployment" });
      expect(inOps.results.map((item) => item.messageId)).toEqual([reply.message.id]);

      const filterOnly = await fetchSearch(bob.client, { q: "in:#ops-search has:attachment" });
      expect(filterOnly.results.map((item) => item.messageId)).toEqual([root.message.id]);
      expect(filterOnly.results[0]!.highlights.bodyRanges).toEqual([]);

      // Arbitrary punctuation & FTS5 operators never error.
      for (const special of ["NEAR", "NOT", "AND OR", "v0.2 C++ foo-bar", 'unbalanced "quote', "***", "body:secret"]) {
        const res = await admin.client.get(searchPath({ q: special }));
        expect(res.status, special).toBe(200);
      }

      // Edit immediately updates Search index while preserving Attachment filename search.
      await editMessage(admin.client, root.message.id, {
        body: "Updated postmortem checklist complete",
      });
      const oldKickoff = await fetchSearch(bob.client, { q: "kickoff" });
      expect(oldKickoff.results).toEqual([]);
      const newPostmortem = await fetchSearch(bob.client, { q: "postmortem" });
      expect(newPostmortem.results.map((item) => item.messageId)).toEqual([root.message.id]);
      const stillMatchesFile = await fetchSearch(bob.client, { q: "release-runbook" });
      expect(stillMatchesFile.results.map((item) => item.messageId)).toEqual([root.message.id]);

      // Tombstone immediately disappears from Search (both body and Attachment filename).
      await deleteMessage(admin.client, root.message.id);
      expect((await fetchSearch(bob.client, { q: "postmortem" })).results).toEqual([]);
      expect((await fetchSearch(bob.client, { q: "release-runbook" })).results).toEqual([]);
      // Its surviving Reply still surfaces with rootDeleted: true!
      const replyAfterRootDelete = await fetchSearch(bob.client, { q: '"rollout checklist"' });
      expect(replyAfterRootDelete.results).toHaveLength(1);
      expect(replyAfterRootDelete.results[0]!.thread?.rootDeleted).toBe(true);
    });
  });

  it("strictly enforces ADR-0003 Conversation membership before pagination with zero existence leakage", async () => {
    await withApp(async (app) => {
      const admin = await setupMentionAdmin(app, "Search Privacy", "priv-admin");
      const bob = await inviteMentionMember(app, admin.client, "priv-bob", {
        handle: "priv-bob",
        displayName: "Priv Bob",
      });
      const carol = await inviteMentionMember(app, admin.client, "priv-carol", {
        handle: "priv-carol",
        displayName: "Priv Carol",
      });

      // Bob creates a private channel (Admin is NOT a member) and a public channel (Admin is NOT joined).
      const secretPriv = await createChannel(bob.client, {
        slug: "vault-private",
        visibility: "private",
      });
      const unjoinedPub = await createChannel(bob.client, {
        slug: "public-unjoined",
        visibility: "public",
      });

      // Create interleaved Messages: 3 accessible to Admin in #general and 4 inaccessible in private/unjoined/DM.
      const g1 = await sendMessage(admin.client, admin.session.generalChannel.id, { body: "canary token one" });
      await sleep(10);
      await sendMessage(bob.client, secretPriv.channel.id, { body: "canary token private vault" });
      await sleep(10);
      await sendMessage(bob.client, unjoinedPub.channel.id, { body: "canary token unjoined pub" });
      await sleep(10);
      const g2 = await sendMessage(bob.client, admin.session.generalChannel.id, { body: "canary token two" });
      await sleep(10);
      await sendDirectMessage(bob.client, carol.user.id, { body: "canary token bob carol dm" });
      await sleep(10);
      const g3 = await sendMessage(admin.client, admin.session.generalChannel.id, { body: "canary token three" });

      // Paginate Admin's results with limit=2: inaccessible rows must NEVER appear or steal page slots.
      const page1 = await fetchSearch(admin.client, { q: "canary", limit: 2 });
      expect(page1.results.map((item) => item.messageId)).toEqual([g3.message.id, g2.message.id]);
      expect(page1.nextCursor).not.toBeNull();

      const page2 = await fetchSearch(admin.client, {
        q: "canary",
        limit: 2,
        before: page1.nextCursor,
      });
      expect(page2.results.map((item) => item.messageId)).toEqual([g1.message.id]);
      expect(page2.nextCursor).toBeNull();

      // Zero-leak filters for private channel, unjoined public channel, nonexistent channel, unknown handle, and conflicting filters.
      for (const query of [
        "in:#vault-private canary",
        "in:#public-unjoined canary",
        "in:#does-not-exist canary",
        "from:@nobody-here canary",
        "in:#general in:#vault-private canary",
      ]) {
        const res = await fetchSearch(admin.client, { q: query });
        expect(res.results, query).toEqual([]);
        expect(res.nextCursor, query).toBeNull();
      }

      // When Admin joins the public channel, its Messages become searchable; when removed, they vanish immediately.
      await addToChannel(bob.client, unjoinedPub.channel.id, admin.user.id);
      const afterJoin = await fetchSearch(admin.client, { q: "in:#public-unjoined canary" });
      expect(afterJoin.results).toHaveLength(1);

      await removeFromChannel(bob.client, unjoinedPub.channel.id, admin.user.id);
      const afterRemove = await fetchSearch(admin.client, { q: "in:#public-unjoined canary" });
      expect(afterRemove.results).toEqual([]);
    });
  });

  it("rate-limits Search per Member via Abuse-Control without cross-talk and persists FTS5 across workerd restarts", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "team-chat-search-restart-"));
    try {
      let bobJar = new CookieJar();
      let messageId = "";
      await withApp(
        async (app) => {
          const admin = await setupMentionAdmin(app, "Search Limit", "limit-admin");
          const bob = await inviteMentionMember(app, admin.client, "limit-bob", {
            handle: "limit-bob",
            displayName: "Limit Bob",
          });
          const sent = await sendMessage(admin.client, admin.session.generalChannel.id, {
            body: "Durable restart beacon message",
          });
          messageId = sent.message.id;

          // Admin hits the 2-query limit on the 3rd request.
          expect((await admin.client.get(searchPath({ q: "beacon" }))).status).toBe(200);
          expect((await admin.client.get(searchPath({ q: "beacon" }))).status).toBe(200);
          const throttled = await admin.client.get(searchPath({ q: "beacon" }));
          expect(throttled.status).toBe(429);
          expect(throttled.json<ApiErrorBody>().error.code).toBe("rate_limited");
          expect(Number(throttled.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);

          // Bob has an independent bucket and is not affected.
          expect((await bob.client.get(searchPath({ q: "beacon" }))).status).toBe(200);

          bobJar = bob.client.jar;
        },
        {
          dataDir,
          env: {
            SEARCH_RATE_LIMIT_MAX: "2",
            SEARCH_RATE_LIMIT_WINDOW_SECONDS: "60",
          },
        },
      );

      // Restart workerd on the same dataDir and verify the FTS5 index survived intact.
      await withApp(
        async (app) => {
          const client = app.client({ jar: bobJar });
          const body = await fetchSearch(client, { q: "beacon" });
          expect(body.results.map((item) => item.messageId)).toEqual([messageId]);
        },
        { dataDir },
      );
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
