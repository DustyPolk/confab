/**
 * Every API route that changes something, searches, or reads the Later list or the Threads view, with a request that its
 * rate limit counts, or the reason it has none (rule S9 in docs/security-model.md).
 *
 * Two tests read this list. `test/unit/worker/route-rate-limits.test.ts` fails when a route is missing
 * from it. `test/integration/route-rate-limits.test.ts` sends each request to the real app with every
 * limit set to 1, and fails unless the route answers 429.
 */
import * as Y from "yjs";

import { NOTE_FORMAT, encodeUpdate } from "../../src/shared/notes";

export type WriteRoute =
  | {
      /** A valid body, sent as JSON. The IDs in it and in the path need not exist. */
      readonly json?: unknown;
      /** Sent instead of `json`, for a route that takes a file. */
      readonly file?: { readonly bytes: Uint8Array; readonly headers: Record<string, string> };
      readonly headers?: Record<string, string>;
      readonly query?: string;
      /** The answers within and over the limit, for a route that must not say that it has one. */
      readonly silent?: { readonly within: number; readonly over: number };
    }
  | { readonly noLimitBecause: string };

/** How to fix a route that the two tests refuse. They print this. */
export const HOW_TO_FIX = `
How to fix it:
1. Give the route a limit. Reuse a policy whose budget fits, or add one:
   - src/worker/config.ts: the two settings in ConfigEnv, and an entry in RATE_LIMIT_POLICIES
   - src/worker/domain/rate-limit.ts: a bucket prefix in POLICY_BUCKET_PREFIX
   - test/unit/config.test.ts: the same values in EXPECTED_POLICIES
   - README.md and env/production.env.example: the two settings
   Count the attempt in the write's transaction before you look anything up (for a signed-in Member,
   wrap the write in "limited" in src/worker/workspace.ts), and answer rate_limited with
   rateLimitedResponse.
2. Add the route to WRITE_ROUTES in test/harness/write-routes.ts, with a body that passes validation:
     "POST /api/things/:thingId": { json: { name: "Plan" } },
   If it can't have a limit, ask the maintainer. Once approved, write why instead, and add the route to
   the exceptions in test/unit/worker/route-rate-limits.test.ts:
     "POST /api/things/:thingId": { noLimitBecause: "..." },
3. Run: pnpm vitest run test/integration/route-rate-limits.test.ts`;

const password = "correct-horse-battery";
const token = "A".repeat(43);
const message = { body: "Hello", clientMessageId: "11111111-1111-4111-8111-111111111111" };
const element = {
  id: "a",
  type: "rectangle",
  x: 0,
  y: 0,
  width: 10,
  height: 10,
  version: 1,
  versionNonce: 1,
  isDeleted: false,
};
const pushSubscription = {
  // Resolves nowhere, so no test contacts a real push service. The app needs it in PUSH_EXTRA_HOSTS.
  endpoint: "https://push.invalid/device",
  keys: { p256dh: `B${"A".repeat(86)}`, auth: "A".repeat(22) },
};
/** The app needs its SHA-256 in BACKUP_STATUS_TOKEN_SHA256. */
export const BACKUP_STATUS_TOKEN = "backup-status-token-0123456789abcdefghij";
const chart = { type: "column", groupBy: "due", splitBy: "priority" };

function typedText(): string {
  const doc = new Y.Doc();
  doc.getText("text").insert(0, "Hello");
  return encodeUpdate(Y.encodeStateAsUpdate(doc));
}

/** Keyed by "METHOD path", as in the route table (`src/worker/app.ts`). Sent in this order. */
export const WRITE_ROUTES: Readonly<Record<string, WriteRoute>> = {
  // Setup, Workspace & Members
  "POST /api/setup": { json: {} },
  "PATCH /api/workspace": { json: { name: "Renamed" } },
  "POST /api/admin/email/test": {},
  "PATCH /api/admin/members/:userId": { json: { role: "member" } },
  "POST /api/admin/members/:userId/password-resets": {},
  "DELETE /api/admin/members/:userId/password-resets/:resetId": {},

  // Auth, Profile & Avatars
  "POST /api/auth/login": { json: { email: "nobody@example.test", password } },
  "POST /api/auth/logout": {
    noLimitBecause: "Signing out must always work, and it ends the session that could repeat it.",
  },
  "PATCH /api/auth/me": { json: { displayName: "Renamed" } },
  "POST /api/auth/me/password": {
    json: { currentPassword: "not-the-password", newPassword: password },
  },
  "POST /api/auth/me/two-factor": { json: { password: "not-the-password" } },
  "POST /api/auth/me/two-factor/confirm": { json: { code: "000000" } },
  "POST /api/auth/me/two-factor/off": { json: { password: "not-the-password", code: "000000" } },
  "POST /api/auth/me/two-factor/notices": { json: { lastSeenId: 1 } },
  "PUT /api/auth/me/avatar": {
    file: { bytes: new Uint8Array([1]), headers: { "content-type": "image/png" } },
  },
  "DELETE /api/auth/me/avatar": {},
  "POST /api/custom-emoji": {
    query: "?name=parrot",
    file: { bytes: new Uint8Array([1]), headers: { "content-type": "image/png" } },
  },
  "DELETE /api/custom-emoji/:emojiId": {},
  "PUT /api/auth/me/custom-status": { json: { text: "At lunch" } },
  "DELETE /api/auth/me/custom-status": {},
  "PUT /api/auth/me/quiet-hours": {
    json: { start: "22:00", end: "07:00", days: [1], timeZone: "Europe/Paris" },
  },
  "DELETE /api/auth/me/quiet-hours": {},
  "PUT /api/auth/me/pause": { json: { until: new Date(Date.now() + 3_600_000).toISOString() } },
  "DELETE /api/auth/me/pause": {},
  "DELETE /api/auth/sessions/:sessionId": {},
  "DELETE /api/auth/me/admin-reset/:resetId": {},

  // Invites & Password Resets
  "POST /api/invites/inspect": { json: { token } },
  "POST /api/invites/accept": { json: { token, handle: "new", displayName: "New", password } },
  "POST /api/password-resets/request": { json: { email: "nobody@example.test" } },
  "POST /api/password-resets/inspect": { json: { token } },
  "POST /api/password-resets/accept": { json: { token, password } },
  "POST /api/admin/invites": { json: { email: "new@example.test" } },
  "POST /api/admin/invites/:inviteId/resend": {},
  "DELETE /api/admin/invites/:inviteId": {},

  // Channels, Conversations & Read State
  "POST /api/channels": { json: { slug: "plans", visibility: "public" } },
  "PATCH /api/channels/:channelId/topic": { json: { topic: "Plans" } },
  "PATCH /api/channels/:channelId/name": { json: { slug: "plans" } },
  "POST /api/channels/:channelId/archive": {},
  "POST /api/channels/:channelId/restore": {},
  "POST /api/channels/:channelId/join": {},
  "POST /api/channels/:channelId/leave": {},
  "POST /api/channels/:channelId/members": { json: { userId: "usr_unknown" } },
  "DELETE /api/channels/:channelId/members/:userId": {},
  "PUT /api/conversations/:conversationId/favorite": { json: { favorite: true } },
  "PUT /api/conversations/:conversationId/notifications": { json: { level: "muted" } },
  "POST /api/conversations/:conversationId/pins": { json: { messageId: "msg_unknown" } },
  "DELETE /api/conversations/:conversationId/pins/:messageId": {},
  "POST /api/conversations/:conversationId/read": { json: {} },
  "POST /api/conversations/:conversationId/threads/:rootMessageId/read": { json: {} },
  "POST /api/conversations/:conversationId/unread": { json: { messageId: "msg_unknown" } },
  "POST /api/conversations/:conversationId/threads/:rootMessageId/unread": {
    json: { messageId: "msg_unknown" },
  },

  // Push notifications: the test notification needs the device registered, so it comes after.
  "PUT /api/push/subscription": { json: pushSubscription },
  "DELETE /api/push/subscription": {},
  "POST /api/push/test": {},

  // Messages, DMs, Threads & Reactions
  "POST /api/conversations/:conversationId/messages": { json: message },
  "POST /api/dm/:recipientUserId/messages": { json: message },
  "POST /api/group-dms/messages": { json: { recipientUserIds: ["usr_a", "usr_b"], ...message } },
  "POST /api/conversations/:conversationId/threads/:rootMessageId/replies": { json: message },
  "PATCH /api/messages/:messageId": { json: { body: "Edited" } },
  "DELETE /api/messages/:messageId": {},
  "DELETE /api/messages/:messageId/link-preview": {},
  "PUT /api/messages/:messageId/poll/vote": { json: { options: [0] } },
  "POST /api/messages/:messageId/poll/close": {},
  "POST /api/messages/:messageId/reactions": { json: { emoji: "👍" } },
  "DELETE /api/messages/:messageId/reactions/:emoji": {},

  // Channel Projects & Tasks
  "POST /api/channels/:channelId/projects": { json: { name: "Plan" } },
  "PATCH /api/projects/:projectId": { json: { name: "Plan" } },
  "DELETE /api/projects/:projectId": {},
  "POST /api/projects/:projectId/tasks": { json: { title: "Task" } },
  "POST /api/projects/:projectId/charts": { json: chart },
  "PATCH /api/projects/:projectId/charts/:chartId": { json: chart },
  "DELETE /api/projects/:projectId/charts/:chartId": {},
  "PATCH /api/tasks/:taskId": { json: { title: "Task" } },
  "DELETE /api/tasks/:taskId": {},

  // Channel Whiteboards
  "POST /api/channels/:channelId/whiteboards": { json: { name: "Plan" } },
  "PATCH /api/whiteboards/:whiteboardId": { json: { name: "Plan" } },
  "DELETE /api/whiteboards/:whiteboardId": {},
  "POST /api/whiteboards/:whiteboardId/elements": { json: { elements: [element] } },

  // Channel Notes
  "POST /api/channels/:channelId/notes": { json: { name: "Plan" } },
  "PATCH /api/notes/:noteId": { json: { name: "Plan" } },
  "DELETE /api/notes/:noteId": {},
  "POST /api/notes/:noteId/updates": {
    json: { format: NOTE_FORMAT, update: typedText() },
  },

  // Slack import
  "POST /api/admin/slack-imports": { json: { source: "0".repeat(64) } },
  "POST /api/admin/slack-imports/:importId/people": {
    json: { people: [{ key: "U1", name: "Ada", email: null }] },
  },
  "POST /api/admin/slack-imports/:importId/channels": {
    json: {
      channels: [
        {
          key: "C1",
          name: "team",
          topic: null,
          created: 1700000000,
          archived: false,
          members: [],
        },
      ],
    },
  },
  "POST /api/admin/slack-imports/:importId/messages": {
    json: {
      channel: "C1",
      messages: [
        {
          ts: "1700000000.000100",
          threadTs: null,
          author: "U1",
          text: "Hello",
          editedTs: null,
          reactions: [],
        },
      ],
    },
  },
  "POST /api/admin/slack-imports/:importId/publish": {},
  "DELETE /api/admin/slack-imports/:importId": {},

  // Incoming webhooks
  "POST /api/channels/:channelId/webhooks": { json: { name: "Backups" } },
  "POST /api/webhooks/:webhookId/address": {},
  "DELETE /api/webhooks/:webhookId": {},
  "POST /api/hooks/:token": { json: { text: "Backup finished" } },

  // Bots
  "POST /api/bots": {
    json: { displayName: "Helper", handle: "limits-helper", password: "not-the-password" },
  },
  "POST /api/bots/:botId/key": { json: { password } },
  "PATCH /api/bots/:botId": { json: { reads: "all" } },
  "DELETE /api/bots/:botId": {},
  "DELETE /api/admin/bots/:botId": {},
  "POST /api/bot/updates": { json: {} },
  "POST /api/bot/channels/:channelId/messages": { json: { text: "Backup finished" } },
  "POST /api/bot/messages/:messageId/replies": { json: { text: "Details" } },
  "POST /api/bot/messages/:messageId/reactions": { json: { emoji: "👍" } },
  "DELETE /api/bot/messages/:messageId/reactions/:emoji": {},

  // Attachments
  "POST /api/attachments": {
    file: {
      bytes: new Uint8Array([1]),
      headers: { "content-type": "text/plain", "x-confab-filename": "a.txt" },
    },
  },
  "PUT /api/attachments/:attachmentId/preview": {
    file: { bytes: new Uint8Array([1]), headers: { "content-type": "image/webp" } },
  },

  // Search
  "GET /api/search": { query: "?q=hello" },

  // Later list. Its reads count too.
  "GET /api/later": {},
  "GET /api/threads": {},
  "GET /api/later/ids": {},
  "PUT /api/later/:messageId": { json: {} },
  "DELETE /api/later/:messageId": {},

  // Scheduled messages. Their reads count too.
  "GET /api/scheduled-messages": {},
  "GET /api/scheduled-messages/counts": {},
  "POST /api/scheduled-messages": {
    json: {
      conversationId: "cnv_unknown",
      rootMessageId: null,
      body: "Hello",
      sendAt: "2027-01-01T09:00:00.000Z",
      clientMessageId: "limits",
    },
  },
  "PATCH /api/scheduled-messages/:scheduledMessageId": { json: { body: "Hello" } },
  "DELETE /api/scheduled-messages/:scheduledMessageId": {},
  "POST /api/scheduled-messages/:scheduledMessageId/send": {},

  // The host's backup status. A refusal looks like a route that doesn't exist.
  "POST /api/internal/backup-status": {
    json: {
      drill: null,
      status: {
        schemaVersion: 2,
        updatedAt: "2026-12-20T03:00:10.000Z",
        run: { problems: [] },
        local: {
          lastAttemptAt: "2026-12-20T03:00:10.000Z",
          lastOutcome: "ok",
          failureCode: null,
          lastSuccessAt: "2026-12-20T03:00:10.000Z",
          snapshotId: "nightly-2026-12-20",
          bytes: 4096,
          durationMs: 900,
          mode: "online",
          outageMs: 0,
          onlineFallback: null,
          savedSnapshot: null,
        },
        destinations: {},
      },
    },
    headers: { authorization: `Bearer ${BACKUP_STATUS_TOKEN}` },
    silent: { within: 204, over: 404 },
  },
};
