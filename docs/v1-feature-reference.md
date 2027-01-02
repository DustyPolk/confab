# Confab Feature & API Reference (V1 through v0.2)

Detailed HTTP API contracts, realtime event payloads, feature rules, schema migrations (1–16), and
the V1 ticket-by-ticket delivery record. For quick-start, architecture, security hardening summary,
configuration, and day-to-day commands, see the root [README.md](../README.md).

> **Note on V1.1 hardening updates:** V1.1 preserves backward-compatible V1 product behavior while
> adding central non-safe-method Origin enforcement, streaming JSON body caps, Caddy + Worker
> baseline security headers, byte-identical `404 message_not_found` for inaccessible private
> Channel/DM Messages on edit/delete/reaction routes, partitioned client-IP/target-email rate
> limits, current-session rotation on password change, per-Member Channel-creation and
> Attachment-upload limits and quotas, per-User `/ws` socket caps, `createdBy` on pending
> password-reset summaries, and allowlisted in-memory snapshot restore verification. See
> [README.md](../README.md#security-hardening) and [docs/deployment.md](deployment.md).

> **Note on Beta release readiness updates:** Beta readiness adds uploaded static raster User
> Avatars (`PUT /api/auth/me/avatar`, `DELETE /api/auth/me/avatar`, `GET /api/avatars/:avatarId`),
> schema migrations **13** (`user_avatars`) and **14** (`pending_avatars`), the email-free
> `user.updated` realtime event with live client identity projection, per-Member Avatar upload rate
> limiting and pending reservation TTL configuration (`AVATAR_UPLOAD_RATE_LIMIT_MAX`,
> `AVATAR_UPLOAD_RATE_LIMIT_WINDOW_SECONDS`, `AVATAR_PENDING_TTL_SECONDS`), the Slack-inspired UI
> overhaul with tabbed profile modal and square Avatar cropper, and the idempotent `pnpm seed:dev`
> local Workspace seeder built on `scripts/lib/stack-client.mjs`.

> **Note on `v0.1.0-beta.2` (Migration 15) and `v0.2` (Migration 16):** See
> [Security hardening (v0.1.0-beta.2, Migration 15)](#security-hardening-v010-beta2-migration-15),
> [Full-text Search and anchored jump-to-message (v0.2)](#full-text-search-and-anchored-jump-to-message-v02),
> [Notification preferences, Conversation muting, and browser alerts (v0.2)](#notification-preferences-conversation-muting-and-browser-alerts-v02),
> [Ephemeral online Presence (v0.2)](#ephemeral-online-presence-v02),
> [Channel topics and Conversation Pins (v0.2)](#channel-topics-and-conversation-pins-v02),
> [Composer media QoL and image Lightbox (v0.2)](#composer-media-qol-and-image-lightbox-v02), and
> [Schema migrations (1–16)](#schema-migrations-116) below.

## Setup, session, and profile API

The API is same-origin JSON under `/api`. Errors are structured as
`{ "error": { "code": "machine_code", "message": "Human readable message", "fields"?: { … } } }`.
Invalid input is `422` (`validation_failed` with per-field messages) or `400` (`invalid_json`);
missing/invalid sessions are `401` (`unauthenticated`); disallowed origins are `403`
(`origin_not_allowed`); wrong or stale setup tokens are `403` (`invalid_setup_token`); bad sign-in
credentials are `401` (`invalid_credentials`, generic for wrong password, unknown email, and
deactivated Membership); a wrong current password on password change is `403`
(`invalid_current_password`); unavailable invites (unknown, malformed, used, revoked, or expired
tokens) are a single generic `404` (`invite_unavailable`) that leaks no email or Workspace;
unavailable password-reset links (unknown, malformed, used, revoked, expired, or belonging to a
deactivated Member) are a single generic `404` (`password_reset_unavailable`) that leaks no email or
Workspace; non-Admin access to Admin endpoints is `403` (`forbidden`); closed setup, taken invite
emails/Handles, non-pending invite revocation, last-active-Admin protection (`last_admin`), and
reset links for deactivated Members (`member_deactivated`) are `409`; unknown Member targets are
`404` (`member_not_found`); throttling is `429` (`rate_limited`) with `Retry-After`; oversized JSON
bodies are `413`. Channel operations add `404 channel_not_found` (unknown Channel, or a private
Channel to a non-member), `403 channel_member_required` (a public Channel the caller has not
joined), `403 general_channel_fixed` (`#general` membership is automatic), `409 slug_taken`
(duplicate Channel slug), and `409 member_not_active` (adding a deactivated Member to a Channel);
unknown Member targets remain `404 member_not_found`. Message operations reuse the same
Conversation access outcomes (`403 channel_member_required` for a public Channel non-member;
byte-identical `404 channel_not_found` for unknown Conversations, private Channels to non-members,
and DMs to non-participants including Admins) and add `409 client_message_id_conflict` (reusing an
idempotency key for a different target or content); Message bodies over 10,000 code points and
empty text are `422 validation_failed`. Thread reads and Reply sends reuse the same Conversation
access outcomes and add `404 thread_not_found`, returned identically when the root ID is unknown, is
a Reply rather than a root, or belongs to another Conversation (the root is addressed by the route,
so supplying `rootMessageId` in a Reply body is a `422 validation_failed` field error); Reply
validation and `client_message_id_conflict` reuse the root Message rules. Conversation and Thread
read routes reuse the same Conversation access outcomes and Thread-root validation (`404
thread_not_found` for an unknown root, a Reply ID, or a root from another Conversation); their body
is `{}` or `{ "sequence": <non-negative safe integer> }` (every other field is a `422
validation_failed` field error), and non-POST methods are `405 method_not_allowed` with `Allow:
POST`. Edit and delete routes add
`403 not_message_author` (non-author edit, or non-author delete where the caller is not a
public-Channel Admin), `404 message_not_found` (unknown Message ID), and `409 message_deleted`
(Tombstoned edit, second delete, or new Reply to a Tombstoned root); a Tombstoned root remains
readable through the Thread route. DM sends additionally reject a self-DM, a body
`recipientUserId`, and group-DM request fields with `422 validation_failed`
(`fields.recipientUserId` or the offending group field), an unknown recipient with
`404 member_not_found`, and a deactivated recipient with `409 member_not_active`. No CORS headers
are ever sent.

| Method and path | Access | Behavior |
| --- | --- | --- |
| `GET /api/opening?at=<address>` | Public | Everything the web app needs to open, in one answer. Always `200` with `setupRequired`, `emailEnabled`, and `opened`. `opened` is `null` without an active session. Otherwise it holds `session` (as `GET /api/auth/me`), `conversations` (as `GET /api/conversations`), `laterIds` (as `GET /api/later/ids`), `customStatuses` (as `GET /api/custom-statuses`), `alertSettings` (as `GET /api/auth/me/alert-settings`), `customEmoji` (as `GET /api/custom-emoji`), `scheduledMessageCounts` (as `GET /api/scheduled-messages/counts`), `mark` for the first WebSocket, `keepsDeviceCopy` (whether this session may keep Messages on the device), and `twoFactor` (as `GET /api/auth/me/two-factor`). When `at` is the address of a Channel or DM (path and query string), `channels` holds `GET /api/channels` (only for a Channel the caller is not in), and `conversation` holds its `id`, newest or `?message=` page of `messages`, `members` (for a DM, `GET /api/members`), `pins`, and the `?thread=` Thread. Each part has the body and the access rules of the route it saves a request to, read in one transaction. `conversation` is `null` for one the caller is not in, exactly as for one that does not exist. Refreshes the rolling session cookie. |
| `GET /api/setup` | Public | Reports `{ "setupRequired": boolean, "emailEnabled": boolean }`; `emailEnabled` is the one fact the sign-in page needs to offer "Forgot password?". Reveals no token, mail setting, or Workspace/user data. |
| `POST /api/setup` | Public while unconfigured | Requires a same-origin `Origin`; is throttled; accepts `setupToken`, `workspaceName`, `email`, `handle`, `displayName`, `password`; creates the Workspace, Admin, session, and `#general` atomically; returns `201` with the session state and `Set-Cookie`. |
| `POST /api/auth/login` | Public | Requires a same-origin `Origin`; is throttled; accepts `email`, `password`, an optional `code` (from the authenticator app, or a recovery code), and an optional `keepsDeviceCopy` (`false` when the device must keep nothing; default `true`); verifies the password for an active Membership and starts a fresh session; returns the session state with `Set-Cookie`. Wrong password, unknown email, and deactivated Membership all return the same generic `401 invalid_credentials` with no cookie. With the right password, a Member who uses two-factor sign-in gets `401 two_factor_required` without a `code` and `401 two_factor_wrong_code` for a wrong or used one, also with no cookie. Wrong app codes are throttled per User (`TWO_FACTOR_CODE_RATE_LIMIT_*`, `10 / 3600s`). |
| `GET /api/auth/me/two-factor` | Active session | Returns `{ "on", "recoveryCodesLeft", "notices": [{ "id", "kind", "at" }] }`. `notices` are what this session has not dismissed yet; `kind` is `turned_on`, `turned_off`, `turned_off_by_operator`, or `recovery_code_used`. Never the key or a code. |
| `POST /api/auth/me/two-factor` | Active session | Accepts `password` and returns a new `{ "secret" }` for the authenticator app. Nothing is on yet. `403 invalid_current_password`, `409 two_factor_already_on`. This and `/off` share the password-change throttle. |
| `POST /api/auth/me/two-factor/confirm` | Active session | Accepts a `code` from the app, turns two-factor sign-in on, and returns the ten `{ "recoveryCodes" }`, this once. `403 two_factor_wrong_code`, `409 two_factor_setup_expired`. Throttled like sign-in codes while a set-up is waiting, and otherwise with the profile-update throttle. |
| `POST /api/auth/me/two-factor/off` | Active session | Accepts `password` and `code` (an app or recovery code) and turns it off. `403 invalid_current_password` or `two_factor_wrong_code`, `409 two_factor_not_on`. |
| `POST /api/auth/me/two-factor/notices` | Active session | Accepts `lastSeenId` and dismisses this session's notices up to it. Shares the profile-update throttle. |
| `POST /api/auth/logout` | Active session | Requires a same-origin `Origin`; revokes the current session, clears the session cookie (`Max-Age=0`, keeping `HttpOnly`, `SameSite=Lax`, and `Secure` where applicable), and returns `{ "loggedOut": true }`. Other sessions for the same User stay valid. |
| `GET /api/auth/me` | Active session | Returns the signed-in User, Membership (role/status), Workspace, joined `#general` Channel summary, effective capabilities, and `adminReset`: `null` or the pending reset link an Admin made for the caller, as in `GET /api/auth/me/admin-reset`. Refreshes the rolling session cookie. |
| `PATCH /api/auth/me` | Active session | Requires a same-origin `Origin`; updates `displayName` (1–80 characters); rejects `email`, `handle`, and `password` attempts with per-field `422` errors; broadcasts `user.updated`; returns the refreshed session state and re-issues the rolling cookie. |
| `PUT /api/auth/me/avatar` | Active session | Requires a same-origin `Origin`; accepts raw PNG, JPEG, or WebP bytes up to 5 MiB and at most 1024 pixels wide and high by its own header (`400 empty_avatar`, `413 avatar_too_large`, `422 invalid_avatar_image` based on magic bytes rather than `Content-Type`; the app sends 512 by 512). Atomically checks per-Member upload throttling (`AVATAR_UPLOAD_RATE_LIMIT_MAX`, default `60`, and `AVATAR_UPLOAD_RATE_LIMIT_WINDOW_SECONDS`, default `900`; `429 rate_limited` + `Retry-After`) and inserts a `pending_avatars` reservation (`AVATAR_PENDING_TTL_SECONDS`, default `900`) before writing to local R2 `FILES`. On commit, activates the new versioned Avatar, queues any superseded object key in `avatar_cleanup`, broadcasts `user.updated`, and returns `200` with the refreshed session state and rolling cookie. |
| `DELETE /api/auth/me/avatar` | Active session | Requires a same-origin `Origin`; clears the signed-in User's uploaded Avatar back to the generated initials fallback, queues the removed R2 object key in `avatar_cleanup`, broadcasts `user.updated`, and returns `200` with the refreshed session state and rolling cookie. |
| `GET /api/avatars/:avatarId` | Active session | Streams an uploaded User Avatar from local R2 `FILES` to any authenticated active Member (`401 unauthenticated` for anonymous or deactivated callers) with stored `Content-Type`, `Cache-Control: private, max-age=31536000, immutable`, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox`, and `Content-Disposition: inline`. Deactivated Users' Avatars remain downloadable by active Members for historical attribution; unknown, pending, or removed Avatar IDs return `404 avatar_not_found`. |
| `POST /api/auth/me/password` | Active session | Requires a same-origin `Origin`; is throttled per User; validates `currentPassword` and `newPassword` (12–256 characters), verifies the current password, installs a new salted hash, revokes the User's other sessions, renews the current session with a new token (it keeps its sign-in time, so its 90 days go on, and whether it may keep Messages on the device), and returns `{ "passwordChanged": true }`. |
| `POST /api/invites/inspect` | Public | Requires a same-origin `Origin` and is throttled; accepts `token` only in the JSON body; returns `{ "valid": true, "email", "workspaceName", "expiresAt" }` for a valid pending invite, and the generic `404 invite_unavailable` for every other token. |
| `GET /api/auth/sessions` | Active session | Returns the acting Member's own live sessions, the current one first and then the most recently used: `{ "sessions": [{ "id", "browser", "system", "createdAt", "lastUsedAt", "current" }] }`. `browser` and `system` are names such as `Firefox` and `Windows`, or `null` when not recognized; `lastUsedAt` can be up to an hour behind. |
| `DELETE /api/auth/sessions/:sessionId` | Active session | Requires a same-origin `Origin`; is throttled per Member (`SESSION_END_RATE_LIMIT_*`, `60 / 900s`); ends one of the acting Member's own sessions, closes its WebSockets, stops its push notifications, and returns `{ "ended": true }`. Ending the current session also clears its cookie. Another Member's session and an unknown one both return `404 session_not_found`. |
| `POST /api/invites/accept` | Public | Requires a same-origin `Origin` and is throttled; accepts `token`, `handle`, `displayName`, and `password` in the body (never an email); creates the User with the invite's bound email, an active Member Membership, `#general` membership, and a fresh session (rotating out and closing the WebSockets of any session cookie presented on the request); consumes the invite; returns `201` with the session state and `Set-Cookie`. |
| `GET /api/admin/invites` | Admin | Lists invite metadata and derived status (`pending`, `used`, `revoked`, `expired`) newest-first; never returns raw tokens, token hashes, or invite URLs. |
| `POST /api/admin/invites` | Admin | Requires a same-origin `Origin` and is throttled per Admin; accepts `email`, rejects emails already belonging to a User (`409 email_taken`), and returns `201` with invite metadata, the one-time `inviteUrl` whose raw token is in the URL fragment, and `delivery` (below). |
| `POST /api/admin/invites/:inviteId/resend` | Admin | Requires a same-origin `Origin` and has its own per-Admin throttle (`adminInviteResend`, `10 / 900s`). Replaces a pending invite in one DO transaction: the old invite is revoked and a fresh invite for the same email is created (new 7-day expiry, `created_by` is the acting Admin), so two concurrent resends leave exactly one pending invite. Returns `201 { "invite", "revokedInvite", "inviteUrl", "delivery" }`. `403 forbidden` for a non-Admin, `404 invite_not_found` for unknown ids, `409 invite_not_pending` for used, revoked, or expired invites, `409 email_taken` if a User now owns the email, `429` when throttled (checked before the invite is looked up, so every attempt counts), `500 configuration_error` when `APP_URL` cannot build an invite link (nothing is changed). Works with email off (`delivery` is `not_configured`; the Admin copies the new link). |
| `POST /api/admin/email/test` | Admin | Requires a same-origin `Origin`, has its own per-Admin throttle (`adminEmailTest`, `5 / 900s`), and accepts no input: the recipient is always the signed-in Admin's own stored email, never a request field. Returns `200 { "recipient", "delivery" }`, `403 forbidden` for a non-Admin, `409 email_not_configured` when email is off (checked first, so it does not use the throttle), or `429` when throttled. |
| `DELETE /api/admin/invites/:inviteId` | Admin | Requires a same-origin `Origin` and is throttled per Admin; revokes a pending invite (`409 invite_not_pending` for used, revoked, or expired invites; `404 invite_not_found` for unknown ids) and returns the updated metadata. |
| `GET /api/workspace` | Active session | Returns `{ "workspace": { "id", "name", "createdAt" } }`; unauthenticated and deactivated callers receive `401`. |
| `PATCH /api/workspace` | Admin | Requires a same-origin `Origin` and is throttled per Admin; accepts `name` (1–80 characters, trimmed) and returns the updated Workspace summary. Persists across restart and is reflected in every later session/Workspace read. |
| `GET /api/members` | Active session | Returns active Members only for pickers: `{ "members": [{ "id", "handle", "displayName", "avatar" }] }`, sorted by display name then Handle. Never includes emails, roles, status, or timestamps. |
| `GET /api/admin/members` | Admin | Lists every Member (active and deactivated) oldest-first with `id`, `email`, `handle`, `displayName`, `avatar`, `role`, `status`, `createdAt`, `joinedAt`, `updatedAt`, and latest `passwordReset` metadata (or `null`). Never returns raw tokens, token hashes, or reset URLs. |
| `PATCH /api/admin/members/:userId` | Admin | Requires a same-origin `Origin` and is throttled per Admin; changes `role` (`admin`/`member`) and/or `status` (`active`/`deactivated`). Enforces at least one active Admin (`409 last_admin`), revokes all sessions and pending reset links on deactivation in the same transaction, ensures `#general` membership on reactivation, and returns the updated Member summary. Identity fields and passwords are rejected with per-field `422` errors. |
| `POST /api/admin/members/:userId/password-resets` | Admin | Requires a same-origin `Origin` and shares the per-Admin member-mutation throttle; creates a single-use 7-day reset link for an active Member, revoking any older pending link, and returns `201` with reset metadata, `delivery`, and `resetUrl`. With email on the link is emailed to the Member and `resetUrl` is `null`, whether or not the send worked; with email off `resetUrl` is the one-time link, its raw token (`rst_…`) in the URL fragment. Rejects deactivated Members with `409 member_deactivated`. |
| `DELETE /api/admin/members/:userId/password-resets/:resetId` | Admin | Requires a same-origin `Origin` and shares the per-Admin member-mutation throttle; cancels a pending reset link and returns `{ "member" }`. `404 password_reset_not_found` for an unknown one, `409 password_reset_not_pending` for one that is no longer pending. |
| `GET /api/auth/me/admin-reset` | Active session | Returns `{ "reset": null }` or the pending reset link an Admin made for the caller: `{ "reset": { "id", "createdBy", "createdAt", "expiresAt" } }`. Never the link itself. |
| `DELETE /api/auth/me/admin-reset/:resetId` | Active session | Requires a same-origin `Origin` and is throttled per Member (`ADMIN_RESET_CANCEL_RATE_LIMIT_*`, `20 / 900s`); cancels that link. Any other id is `404 password_reset_not_found`. |
| `GET /api/custom-statuses` | Active session | Everyone's Custom status that counts now: `{ "customStatuses": [{ "userId", "customStatus": { "emoji", "text", "endsAt" } }] }`. See [Custom status](#custom-status). |
| `PUT /api/auth/me/custom-status`, `DELETE /api/auth/me/custom-status` | Active session | Sets or clears the caller's own. See [Custom status](#custom-status). |
| `GET /api/custom-emoji`, `POST /api/custom-emoji`, `GET` and `DELETE /api/custom-emoji/:emojiId` | Active session | Lists, adds, serves, and removes Custom emoji. See [Custom emoji](#custom-emoji). |
| `GET /api/auth/me/alert-settings` | Active session | The caller's own Quiet hours and Pause. See [Quiet hours and Pause](#quiet-hours-and-pause). |
| `PUT /api/auth/me/quiet-hours`, `DELETE /api/auth/me/quiet-hours` | Active session | Sets or removes the caller's own Quiet hours. |
| `PUT /api/auth/me/pause`, `DELETE /api/auth/me/pause` | Active session | Pauses the caller's alerts, or turns them on again, also during Quiet hours. |
| `GET /api/channels` | Active session | Lists public Channels including `#general` with `{ "id", "slug", "visibility", "isGeneral", "joined", "topic", "archivedAt", "previousSlugs" }`, ordered `#general` first then slug. Private Channels are never listed. |
| `POST /api/channels` | Active session | Requires a same-origin `Origin`; accepts `slug` (1–50 lowercase letters, digits, or hyphens, trimmed and lowercased) and `visibility` (`public`/`private`), rejects reserved `general`, duplicates (`409 slug_taken`), and unsupported fields; atomically creates the Channel and the creator's membership and returns `201 { "channel": { … } }`. |
| `PATCH /api/channels/:channelId/name` | Channel member | Renames a Channel. See [Renaming and archiving](#renaming-and-archiving). |
| `POST /api/channels/:channelId/archive`, `POST /api/channels/:channelId/restore` | Channel member | Makes a Channel read-only, or brings it back. See [Renaming and archiving](#renaming-and-archiving). |
| `POST /api/channels/:channelId/join` | Active session | Joins a public Channel idempotently; refuses `#general` (`403 general_channel_fixed`); non-members of a private Channel get `404 channel_not_found`; returns the Channel summary with `joined: true`. |
| `POST /api/channels/:channelId/leave` | Active session | Leaves a Channel idempotently and drops access immediately; refuses `#general`; non-members of a private Channel get `404 channel_not_found`; returns the Channel summary with `joined: false`. |
| `GET /api/channels/:channelId/members` | Channel member | Lists the Channel's active Members as `{ "members": [{ "id", "handle", "displayName", "avatar" }] }` (never emails). Non-members of a public Channel get `403 channel_member_required`; non-members of a private Channel get `404 channel_not_found`. |
| `POST /api/channels/:channelId/members` | Channel member | Requires a same-origin `Origin`; accepts `{ "userId" }` for an active Member, is idempotent, refuses `#general`, and returns `{ "member": { … } }`. Deactivated targets are `409 member_not_active`; unknown targets are `404 member_not_found`. |
| `DELETE /api/channels/:channelId/members/:userId` | Channel member | Requires a same-origin `Origin`; removes a Member (including self) immediately and idempotently, refuses `#general`, and returns `{ "removed": boolean }`. Unknown target Users are `404 member_not_found`. |
| `GET /api/conversations/:conversationId/messages` | Conversation member (Channel member or DM participant) | Returns main-timeline root Messages only, newest-first by sequence cursor: `{ "messages": [Message], "nextCursor": "<sequence>" | null, "latestSequence": number }`. `limit` defaults to 50 and is capped at 100; `before=<nextCursor>` pages older roots. Each root Message includes author (`id`, `handle`, `displayName`, derived `avatar`), `body` (`""` on a Tombstone or Attachment-only Message), `attachments` (ordered `{ id, filename, contentType, byteSize }` metadata; `[]` on a Tombstone), `sequence`, `clientMessageId`, `rootMessageId: null`, derived `thread` metadata (`replyCount`, `lastReplyAt`, `lastReplyAuthor`, and monotonic `version`; `replyCount`/last-reply derive from non-Tombstone Replies and are empty when there are none), `editedAt`, `deletedAt` (non-null on a Tombstone), and viewer-specific Thread fields
`threadParticipant` (true only when the requesting Member participates in the root's Thread) and
`unreadReplyCount` (non-Tombstone Replies by others after the Member's Thread read position; `0` for
non-participants, with both fields always `false`/`0` on Replies). Tombstoned roots stay in position in timeline order. Replies never appear and never affect root ordering. `latestSequence` is the Conversation sequence counter at snapshot time (Replies share it) for client gap detection. Never includes emails; no Admin override. DMs are readable only by their two fixed participants; non-participants (including Admins) receive the byte-identical `404 channel_not_found` response as an unknown Conversation. |
| `POST /api/conversations/:conversationId/messages` | Conversation member (Channel member or DM participant) | Requires a same-origin `Origin`; accepts `{ "body", "clientMessageId", "attachmentIds" }`, where `attachmentIds` is an optional ordered list of 0–10 unique pending Attachment IDs owned by the sender. The body is text of at most 10,000 Unicode code points and may be empty or whitespace-only only when at least one Attachment is referenced (Attachment-only Messages store `body: ""`); supplying `rootMessageId` is rejected (`422`) because Replies use the Thread replies route. One Workspace DO transaction validates and claims every referenced pending Attachment (ownership, pending/expired state, 10-per-Message cap), assigns the next per-Conversation sequence, inserts the Message, and links the Attachments in display order atomically; claim failures return `422 validation_failed` with `fields.attachmentIds` (too many, unavailable/invalid/foreign, already-claimed, expired, or not finished uploading, for an Attachment whose upload has not answered `201`) and commit nothing. Returns `201 { "message": Message }` (root carrying current, initially empty `thread` metadata and its `attachments`). A matching retry (same Conversation, canonical body, root, and ordered Attachment list) returns the original Message with `200` and its current Thread metadata without consuming a sequence or re-claiming; reusing a key for a different Conversation/body/root/Attachment list returns `409 client_message_id_conflict`. For DMs, only the two participants may post; non-participants receive the same byte-identical `404 channel_not_found` as an unknown Conversation. |
| `GET /api/conversations/:conversationId/threads/:rootMessageId` | Conversation member (Channel member or DM participant) | Returns the Thread root and one newest-first page of its Replies by Conversation sequence: `{ "root": Message, "replies": [Message], "nextCursor": "<sequence>" | null, "replyCount": number, "latestSequence": number, "threadState": ThreadReadState }`. `root` is a root Message with current `thread` metadata (`replyCount`, `lastReplyAt`, `lastReplyAuthor`, `version`), its `attachments`, and viewer-specific `threadParticipant`/`unreadReplyCount`; `threadState` carries the requesting Member's Thread participation, read position, Thread sequence frontier, and derived unread Reply/mention counts (`participant: false`, `readSequence: null`, `unreadReplyCount: 0` for non-participants); each Reply is a normal Message with `rootMessageId` set, `thread: null`, and its own `attachments`, and a Tombstoned Reply stays in `replies` as a content-free placeholder. `replyCount` counts only non-Tombstone Replies. `limit` defaults to 50 and is capped at 100; `before=<nextCursor>` pages older Replies (Tombstoned ones included) with no gaps or duplicates even though Reply sequences are non-contiguous. The root must be a root Message in this Conversation; an unknown root, a Reply ID, or a root from another Conversation all return the same `404 thread_not_found`. A Tombstoned root is still readable with its Replies. Conversation access follows Message rules (`403 channel_member_required`, byte-identical `404 channel_not_found`, no Admin override); never includes emails. |
| `POST /api/conversations/:conversationId/threads/:rootMessageId/replies` | Conversation member (Channel member or DM participant) | Requires a same-origin `Origin`; accepts `{ "body", "clientMessageId", "attachmentIds" }` with the same body, ordered 0–10 pending Attachment ID, and 1–128 character key rules as root Messages (including Attachment-only Replies); a body `rootMessageId` is rejected (`422`). The root must be a root Message in this Conversation (`404 thread_not_found` for an unknown root, a Reply, or a root from another Conversation). A Tombstoned root keeps its Thread readable but rejects new Replies with `409 message_deleted`; an idempotent replay of a Reply that already exists still returns that Reply. Attachment claim failures return the same `422 validation_failed` `fields.attachmentIds` errors as root sends and commit nothing. Validates/claims Attachments atomically with the Reply, assigns the next shared per-Conversation sequence, advances the root's `thread.version`, and returns `201 { "message": Reply, "thread": ThreadSummary }`, where `message` is the canonical Reply (`rootMessageId` set, `thread: null`) and `thread` is the root's current metadata. A compatible retry returns the original Reply plus current root metadata with `200`; reusing a key for another Conversation, body, root, or ordered Attachment list (including a root key reused for a Reply or vice versa) returns `409 client_message_id_conflict`. Conversation access outcomes match Message sends; bodies and client keys are never logged or echoed in errors. |
| `POST /api/conversations/:conversationId/read` | Conversation member (Channel member or DM participant) | Requires a same-origin `Origin`; advances the acting Member's Conversation read position monotonically, capped at the newest Message (`conversations.last_sequence`). The body is `{}` (advance to the newest Message) or `{ "sequence": <non-negative safe integer> }`, with an optional `seenRevision` (see [Mark unread](#mark-unread)); older or already-read submissions are safe no-ops, and every other field is rejected with `422 validation_failed`. Conversation access follows Message rules (`403 channel_member_required`, byte-identical `404 channel_not_found`, no Admin override). Returns `200 { "readState": { "conversationId", "readSequence", "readRevision", "markedUnread", "latestSequence", "unreadCount", "unreadMentionCount" } }` where `unreadMentionCount` counts root Mentions after the read position plus Reply Mentions after their Thread participant read positions. Reading the Conversation clears root Mentions only (Reply Mentions and Thread unread Replies remain until the Thread is read). Only the requesting Member's position changes, no emails or Message bodies appear, and the Member's other tabs receive `read-state.updated`. |
| `POST /api/conversations/:conversationId/threads/:rootMessageId/read` | Conversation member; Thread participants advance, non-participants no-op | Requires a same-origin `Origin`; advances the acting Member's Thread read position monotonically, capped at the Thread's newest Message (newest Reply, or the root when there are no Replies). The body rules match Conversation reads. Conversation access and Thread-root validation follow Thread reads (`404 thread_not_found` for an unknown root, a Reply ID, or a root from another Conversation; `403 channel_member_required`; byte-identical `404 channel_not_found`). Participants receive `200 { "threadState": { "conversationId", "rootMessageId", "participant", "readSequence", "readRevision", "markedUnread", "latestSequence", "unreadReplyCount", "unreadMentionCount" } }` where `unreadMentionCount` counts Reply Mentions after the Thread read position (root Mentions belong to the Conversation); their other tabs receive `read-state.updated`, and when the Thread read also clears Reply Mention unread from the Conversation count that event carries both `conversationReadState` and `threadReadState`. A Conversation member who is not a Thread participant gets `participant: false`, `readSequence: null`, `unreadReplyCount: 0`, `unreadMentionCount: 0`, and no state change (or event). Reading a Thread clears Reply Mentions only; root Mentions stay unread until the Conversation is read. No other Member's state changes. |
| `POST /api/conversations/:conversationId/unread` | Conversation member (Channel member or DM participant) | Marks a root Message by someone else, and everything after it, unread again: `{ "messageId" }`, answered like `…/read`. See [Mark unread](#mark-unread). |
| `POST /api/conversations/:conversationId/threads/:rootMessageId/unread` | Thread participant | The same for a Reply, answered like `…/threads/:rootMessageId/read`. |
| `GET /api/threads` | Active session | The Threads that the acting Member takes part in: `{ "threads": [{ "conversation", "root", "newestReply", "firstUnreadReplyId" }], "nextCursor" }`, 50 at a time and at most 100 (`?limit=`). `?unread=true` keeps only those with unread Replies, `?before=<nextCursor>` gives the next page, and anything else in them answers `422 validation_failed`. See [Threads view](#threads-view). |
| `GET /api/later` | Active session | The acting Member's Later list: `{ "entries": [{ "savedAt", "reminder", "conversation", "thread", "message" }], "nextCursor" }`, 50 at a time. See [Later list](#later-list). |
| `GET /api/later/ids` | Active session | `{ "messageIds": string[], "reminders": [{ "messageId", "at", "due" }] }`: the Messages on that list that the caller can open now, and their Reminders. |
| `PUT /api/later/:messageId` | Active session | Saves a Message for later, and sets, changes, or removes its Reminder. |
| `DELETE /api/later/:messageId` | Active session | Takes a Message off the list. |
| `GET /api/scheduled-messages` | Active session | The acting Member's own Scheduled messages, those that could not be sent first, then the next one first. See [Scheduled messages](#scheduled-messages) for all six routes. |
| `PUT /api/conversations/:conversationId/favorite` | Whoever can open the Conversation | Adds the Conversation to the acting Member's own Favorites, or takes it off. See [Favorites](#favorites). |
| `GET /api/mentions` | Active session | Returns the acting Member's direct Mentions newest-first: `{ "mentions": [{ "messageId", "mentionedAt", "unread", "conversation": { "id", "kind", "channel": ChannelSummary | null, "dm": DirectMessageSummary | null }, "thread": { "rootMessageId", "rootAuthor", "rootExcerpt", "rootDeleted" } | null, "message": Message }], "nextCursor": string | null }`. `?limit=` defaults to 50 and caps at 100; `?before=<nextCursor>` pages older Mentions with a stable `(mentionedAt, messageId)` cursor and no gaps or duplicates. Items are ordered by Mention creation time (Message send or the edit that added the Mention) descending; `mentionedAt` is that instant. Each `message` is the canonical viewer-specific Message DTO (Mentions, Attachments, Reactions with `reactedByMe`, Thread metadata, Tombstone state as applicable); `conversation` carries the joined Channel summary or email-free DM counterpart; `thread` is present only for Reply Mentions (root ID, email-free author, single-line body excerpt, Tombstone state) and `null` for root Mentions. `unread` is derived from read positions: root Mentions are unread while the Message is after the Conversation read position; Reply Mentions while the Message is after the Thread participant read position. Only live Mentions in Conversations the acting Member can currently access appear: left or removed Channels, inaccessible private Channels, DMs the Member does not participate in (Admins get no override), Tombstoned Messages, and deleted Mentions are filtered before paging and never leak existence, bodies, counts, or emails. Malformed cursors or limits return `422 validation_failed`; responses are `no-store`. |
| `PATCH /api/messages/:messageId` | Message author with current Conversation access | Requires a same-origin `Origin`; accepts exactly `{ "body" }` (text of at most 10,000 Unicode code points; every other field, including `attachmentIds`, is rejected with per-field `422` errors). A body may be empty or whitespace-only (canonicalized to `""`) only when the Message already has at least one Attachment; text-only Messages reject it with `422 validation_failed` `fields.body` ("Enter a message."). Overwrites the body, sets `editedAt`, keeps no revision history, and preserves id, sequence, author, Conversation, Thread relation, Attachments, `createdAt`, and `clientMessageId`. Non-authors — including Admins — get `403 not_message_author`; Tombstones get `409 message_deleted`; an author who lost Conversation access gets `403 channel_member_required` (public Channel) or `404 channel_not_found` (private Channel/DM); an unknown Message is `404 message_not_found`; inaccessible private Channels/DMs are `404 channel_not_found` and Admins have no override. Returns `200 { "message": Message, "rootThread": ThreadSummary | null }`: `message` is the canonical edited Message and `rootThread` is the root's current Thread summary for an edited Reply (`null` for a root). Message bodies are never logged or echoed. |
| `DELETE /api/messages/:messageId` | Message author with current Conversation access, or Admin for a public-Channel Message | Requires a same-origin `Origin`; creates a content-free Tombstone in place (`body: ""`, `attachments: []`, `deletedAt` set; id, sequence, author, Conversation, Thread relation, `createdAt`, Thread position, and existing Replies preserved). In the same transaction it removes the Message's Attachment metadata and queues the R2 object keys for deletion, so deleted Attachments can no longer be downloaded by anyone (`404`); the maintenance alarm deletes each object once it has waited out the R2 delete grace (6 hours by default) and retries a failed delete later. Until then the bytes stay on disk, count toward the Workspace storage quota, and are in any backup taken meanwhile. Authors may delete their own Messages where they still have Conversation access. An active Admin may delete any Message in a public Channel, whether or not they joined it; private Channels and DMs are author-only even for Admin members/participants, and non-member Admins get `404 channel_not_found` with no override. Deleting a Tombstone is rejected with `409 message_deleted` and changes nothing (no second event). Returns `200 { "message": Tombstone, "rootThread": ThreadSummary | null }`; deleting a Reply advances `rootThread` (reply count and last-reply metadata can decrease; `version` increases), while deleting a root keeps its Thread and carries the current summary on `message.thread`. Message bodies are never logged or echoed. |
| `POST /api/dm/:recipientUserId/messages` | Active session | Requires a same-origin `Origin`; sends to the 1:1 DM with an active recipient using the same `{ "body", "clientMessageId", "attachmentIds" }` body, Attachment-claim, limits, and idempotency rules as a root Message send, including Attachment-only first Messages (`rootMessageId` and group-DM fields are rejected with `422`; Replies use the Conversation Thread route). Attachment ownership/state/expiry are validated before the DM Conversation is created, so a rejected claim never leaves an empty DM; claim failures return the same `422 validation_failed` `fields.attachmentIds` errors. If no DM exists for the pair, atomically creates the fixed two-participant DM Conversation and its sequence-1 first Message; otherwise sends through the same Conversation rules. Returns `201 { "conversation", "message" }` for a new Message or a first Message that creates the DM and `200` for a matching idempotent retry; reusing a key for a different target/content/ordered Attachment list returns `409 client_message_id_conflict`. Self-DMs are `422 validation_failed` (`fields.recipientUserId`); unknown recipients are `404 member_not_found`; deactivated recipients are `409 member_not_active`. |
| `POST /api/group-dms/messages` | Active session | Requires a same-origin `Origin`; sends to the group DM with 2 to 8 other Members, creating it with its first Message. See [Group DMs](#group-dms). |
| `GET /api/conversations` | Active session | Returns sidebar summaries for joined Channels (including `#general` and joined private Channels) followed by existing DMs newest-activity-first: `{ "conversations": [{ "id", "kind", "channel", "dm", "lastActivityAt", "unreadCount", "unreadMentionCount" }] }`. Channel entries keep `#general` first then slugs A–Z and carry `dm: null`; DM entries carry `channel: null` and `dm: { "counterpart": { "id", "handle", "displayName", "avatar" } }`, or `dm: { "counterpart": null, "group": [ … ] }` for a [group DM](#group-dms) (email-free, from the acting Member's perspective). DMs appear only after their first Message. `lastActivityAt` is the newest root Message row's timestamp (or `null`); Replies do not change it, and edits or deletions neither change it nor reorder DMs (a root Tombstone stays in place). `unreadCount` is derived from the acting Member's Conversation read position, Message authorship, and Tombstone state: root Messages after the position that the Member did not author and that are not Tombstones (Replies never contribute), counted up to 100: a value below 100 is exact and 100 means "100 or more"; joining or being added to a Channel, Channel creation auto-join, `#general` auto-join/invite acceptance, and a newly created DM's creator initialize the position at the newest sequence (a newly created DM leaves the recipient unread). `unreadMentionCount` is the acting Member's derived unread direct-Mention count for that Conversation: root Mentions after the Conversation read position plus Reply Mentions after their Thread participant read position, excluding Tombstones (mentions never inflate `unreadCount`). Both counts are recomputed on every read; inaccessible Conversations never appear and no Member's counts leak to another. |
| `POST /api/password-resets/request` | Public | Requires a same-origin `Origin`; accepts `{ "email" }`. Every request that is well formed and under its caller's own IP limit gets the same `202 { "accepted": true }`, whether the address is unknown, a known active Member, deactivated, or malformed, whether email is on or off, whether the mail was sent or failed, and whether the per-address or Workspace limit is spent. The only other answers are `429 rate_limited` with `Retry-After` for the caller's own IP limit (keyed on the caller only, so it says nothing about any account), `422` for a body with no text `email`, and `400` for a body that is not JSON. Nothing that depends on the address runs before the answer: the lookup, the limits, the link, and the send run after it (`ctx.waitUntil`). A known active Member gets a one-hour, single-use link by email; no other address gets anything. |
| `POST /api/password-resets/inspect` | Public | Requires a same-origin `Origin` and is throttled per deployment; accepts `token` only in the JSON body and returns `{ "valid": true, "email", "workspaceName", "expiresAt" }` for a valid pending link, or the generic `404 password_reset_unavailable` for every other state. |
| `POST /api/password-resets/accept` | Public | Requires a same-origin `Origin` and is throttled per deployment; accepts `token` and `password` in the body (rejecting `email`, `handle`, or `displayName`), validates the password policy, installs a new salted hash, consumes the link, revokes every session for the User, and returns `{ "passwordReset": true }`. Starts no session; a stale cookie belonging to the reset User is cleared. |
| `POST /api/attachments` | Active session | Requires a same-origin `Origin`. Accepts one raw file stream as the request body with a required `Content-Length` (bounded at 25 MB before reading and counted while streamed to local R2 through a known-length stream, never buffered whole), a required UTF-8 percent-encoded `X-Confab-Filename` header, and a `Content-Type` (any valid media type; missing/blank defaults to `application/octet-stream`). Rejects unauthenticated (`401`), cross-origin (`403`), missing/invalid length (`400 invalid_upload`), empty (`400 empty_attachment`), over 25 MB (`413 attachment_too_large`), missing/malformed/path-like filename (`400 invalid_filename`), malformed Content-Type (`400 invalid_content_type`), incomplete/malformed streams (`400 invalid_upload`), and non-POST methods (`405`). Stores uploader-owned pending Attachment metadata with the configured pending expiry (default 24 hours) and an opaque random R2 object key (never the filename) before the bytes, records that the bytes are stored once the R2 write succeeded, and only then returns `201 { "attachment": { "id", "filename", "contentType", "byteSize", "voiceDurationMs"? }, "expiresAt" }`; a Message can claim the Attachment only from then on. An upload whose pending row expired while it streamed returns `409 attachment_upload_expired`. An upload the Workspace storage quota refuses returns `507 attachment_quota_exceeded`; the quota counts files deleted in the last 6 hours (the R2 delete grace) until they are removed, and the message says so. Pending Attachments are invisible to other Members and not downloadable; failed uploads are discarded and queued for R2 cleanup. Filenames, bodies, and file bytes are never logged. |
| `GET /api/attachments/:attachmentId` | Active Member with current access to the Attachment's Conversation | Streams one attached Attachment's bytes from local R2 with its stored `Content-Type`, original filename (`Content-Disposition` ASCII fallback plus RFC 5987 `filename*`), `Content-Length`, `X-Content-Type-Options: nosniff`, `Cache-Control: private, no-store`, and a sandboxing CSP. PNG/JPEG/GIF/WebP (safe raster images only) use `inline` disposition; every other type, including SVG and HTML, uses `attachment` disposition. Requires an active session (`401` on missing/revoked/deactivated) and current Channel membership or DM participation; non-members, non-participant Admins, removed/left Members, pending/expired/deleted/unknown Attachments, and malformed IDs receive one byte-identical `404 attachment_not_found`, so nothing about existence or storage leaks. A request whose `Sec-Fetch-Dest` is not `audio`, `document`, `empty`, or `image` gets the same `404`, so an upload cannot run as a script. One `Range` of bytes is answered with `206`, or `416 range_not_satisfiable` when the file has no such part; see [Voice messages](#voice-messages). There are no public or presigned URLs. Non-GET methods are `405`. |
| `PUT /api/attachments/:attachmentId/preview` | The uploader, before the photo is sent | The body is a PNG, JPEG, or WebP picture of at most 256 KB and 1024 pixels a side, by its own bytes. Returns `201 { "attachment" }` with `preview: { "width", "height" }`. A photo can get one preview. Anything else, such as a photo that is sent or somebody else's, answers `404 attachment_not_found`. Limited by `attachmentPreviewUpload` (`60 / 900s`). |
| `GET /api/attachments/:attachmentId/preview` | As for the file | The small picture, with the same access check, headers, and `404` as the file. |
| `GET /api/health` | Public | Lightweight liveness check of the Worker, Workspace DO, SQLite storage, and the local R2 `FILES` binding (a non-mutating `head` probe of a sentinel key that never creates an object); returns `200 { "status": "ok", "checks": { "worker": "ok", "workspace": "ok", "storage": "ok", "files": "ok" } }` only when all four checks pass, or structured `503` with `status: "error"` and the failing check marked `error`. No sensitive details. |
| `GET /ws` | Active session, allowed `Origin` | Upgrades to the server-push realtime WebSocket. Non-GET is `405 method_not_allowed`; a non-upgrade request is `426 upgrade_required`; a missing or disallowed `Origin` is `403 origin_not_allowed` (checked before authentication); missing, invalid, revoked, or deactivated sessions are `401 unauthenticated`. All rejections are structured JSON before any upgrade. See [Realtime WebSocket events and reconnect](#realtime-websocket-events-and-reconnect). |

`POST /api/setup`, `POST /api/auth/login`, `GET /api/auth/me`, `PATCH /api/auth/me`, and
`POST /api/invites/accept` share this session response shape (`emailEnabled` is a single boolean: it
is `true` only when `SMTP_HOST` and `MAIL_FROM` are configured, and no mail setting is ever returned):

```json
{
  "user": {
    "id": "usr_…",
    "email": "ada@example.test",
    "handle": "ada-lovelace",
    "displayName": "Ada Lovelace",
    "avatar": { "initials": "AL", "color": "#0f766e", "imageUrl": null },
    "createdAt": "2026-12-16T17:00:00.000Z"
  },
  "membership": { "role": "admin", "status": "active", "createdAt": "…" },
  "workspace": { "id": "wsp_…", "name": "Acme Engineering", "createdAt": "…" },
  "generalChannel": {
    "id": "cnv_…",
    "slug": "general",
    "visibility": "public",
    "isGeneral": true,
    "joined": true
  },
  "emailEnabled": false,
  "capabilities": {
    "manageWorkspace": true,
    "manageInvites": true,
    "manageMembers": true,
    "moderatePublicChannels": true,
    "createChannels": true,
    "joinPublicChannels": true,
    "startDirectMessages": true,
    "manageOwnProfile": true
  }
}
```

Behavior and session-response notes:

- Role values are lowercase JSON enums `"admin"` and `"member"`; Membership status is `"active"` or
  `"deactivated"`. Channel visibility is `"public"` or `"private"`. Timestamps are UTC ISO 8601.
- A Channel's ID is its Conversation ID (`cnv_…`).
- `generalChannel` remains in the session response for the fixed `#general` Channel. The shell now
  renders the sidebar's joined Channels from `GET /api/conversations` and uses `generalChannel` as
  the immediate `#general` link while those summaries load.
- `PATCH /api/auth/me` accepts only the display name. Handle and email are immutable identity: sending
  `email` or `handle` (or `password`) is rejected with a `422 validation_failed` field error instead
  of being silently ignored, and no update is applied. Successful updates return the refreshed
  session state, including the re-derived Avatar initials.
- `POST /api/auth/me/password` requires the current password; a wrong current password returns
  `403 invalid_current_password` with `fields.currentPassword` and changes nothing. A successful
  change revokes every other session for that User while retaining the current one, and old
  credentials stop working for new sign-ins.
- `POST /api/auth/logout` requires an active session (`401 unauthenticated` otherwise) and a
  same-origin `Origin`. The revoked token is rejected on all later authenticated requests, while
  other devices' sessions for the same User continue to work.
- Unauthenticated visitors to protected client routes are directed to `/signin`; `/signin` routes to
  `/setup` on an unconfigured deployment and to the shell when already signed in. `/invite` is
  public before sign-in (but setup still comes first on an unconfigured deployment), `/reset` is
  public and is also available to signed-in visitors so they can complete a reset, and
  `/admin/invites`, `/admin/members`, and `/admin/workspace` are reachable only for Admins with the
  matching capability. Signed-in Members can also open `/channels` (the public Channel directory)
  and `/channels/:slug` (one Channel, with `#general` also served at `/`); unauthenticated visitors
  to Channel routes are sent to `/signin`.

## Invitation API and flow

Invitations are Admin-created, email-bound, single-use links that expire after 7 days. There is no
self-signup. With email off an Admin copies the one-time link and shares it out of band; with email
on (`SMTP_HOST` and `MAIL_FROM`) the invite is also emailed, and the Admin can still copy the link.

- **Creating an invite:** `POST /api/admin/invites` with `{ "email": "…" }` validates and normalizes
  the email, rejects an email that already belongs to any User (active or deactivated) with
  `409 email_taken`, and returns `201`:

  ```json
  {
    "invite": {
      "id": "inv_…",
      "email": "new.member@example.test",
      "status": "pending",
      "createdBy": { "id": "usr_…", "handle": "ada", "displayName": "Ada Lovelace" },
      "createdAt": "2026-12-16T17:00:00.000Z",
      "expiresAt": "2026-12-23T17:00:00.000Z",
      "usedAt": null,
      "usedBy": null,
      "revokedAt": null
    },
    "inviteUrl": "http://localhost:5173/invite#inv_…",
    "delivery": { "status": "not_configured" }
  }
  ```

  `delivery` is always present. `not_configured` means email is off; `{ "status": "sent" }` means
  the mail server accepted the message; `{ "status": "failed", "reason": "…" }` means the invite
  exists and its link is valid but the email was not sent. Reasons are `auth_failed`, `tls_failed`,
  `unreachable`, `timeout`, `recipient_rejected`, `server_rejected`, `temporary_failure` (a
  temporary `4xx` refusal at any step; try again later), `protocol_error`, `invalid_message`, `busy` (Confab
  is already sending as many emails as it allows at once; nothing was sent), and
  `internal_error`; the API never returns a mail server's reply text, a
  response code, or any setting. The SMTP conversation runs in the Worker after the Workspace DO
  has committed the invite, so a failed or slow send never rolls the invite back and never holds
  the DO. The send waits at most 25 seconds, so the create response never outlasts a proxy. The
  subject is `You are invited to join <Workspace name> on Confab` and the body names the Workspace
  and the inviting Admin and carries the link with the 7-day expiry. Names are collapsed to one
  line, HTML-escaped, and defanged (`://`, `www.`, `@`, and dotted host-like words are written in
  brackets, as in `evil[.]example`), so a name cannot add a link or an address; the only link is
  the one built from `APP_URL`. A name in the subject is clipped to 100 UTF-16 units at a
  character boundary. Every send attempt (success or failure)
  is logged as `{ event: "mail", purpose, result }` with no address, link, or body.

  `inviteUrl` is built from `APP_URL` (never the request `Host`) and is the only place the raw token
  ever appears. Only the SHA-256 hash of the token is stored. `GET /api/admin/invites` lists
  metadata and derived status newest-first and never returns raw tokens, token hashes, or links.
  `DELETE /api/admin/invites/:inviteId` revokes a pending invite; used, revoked, and expired invites
  cannot be revoked (`409 invite_not_pending`).
  `POST /api/admin/invites/:inviteId/resend` is described in the route table; the old link stops
  working the moment the new one exists.
  Creating multiple pending invites for the same email is allowed; once one is accepted, the email
  belongs to that User and other pending invites for it fail at acceptance with `409 email_taken`
  (and can be revoked) until they expire.
- **Inspecting an invite:** `POST /api/invites/inspect` accepts `{ "token": "inv_…" }` only in the
  body. A valid pending invite returns `{ "valid": true, "email", "workspaceName", "expiresAt" }`;
  unknown, malformed, used, revoked, and expired tokens all return the identical
  `404 { "error": { "code": "invite_unavailable", "message": "This invite link is invalid or has expired." } }`
  with no email or Workspace name. A token in a query string is ignored, `GET` returns `405`, and
  the response starts no session.
- **Accepting an invite:** `POST /api/invites/accept` accepts `token`, `handle`, `displayName`, and
  `password`. The email is bound by the invite: submitting `email` is rejected with
  `422 validation_failed` and `fields.email`. Handle, display name, and password use the shared
  account rules (12–256 character password); validation errors never echo submitted secrets. The
  route follows Origin → parse/validate → throttle → KDF → DO transaction. The acceptance
  transaction re-checks the pending invite, bound email, and Handle atomically, then creates the
  User with the bound email, an active `member` Membership, `#general` membership, and a fresh
  session (rotating out any session cookie presented on the request), consumes the invite, and
  clears the acceptance throttle window. Any WebSocket authenticated by the rotated-out session is
  closed with `session.revoked` and `4001 session_revoked`; a presented cookie matching no active
  session revokes and closes nothing. It returns `201` with the session response (role `member`,
  Admin capabilities false) and `Set-Cookie`.
- **Conflicts and single use:** a taken Handle or email returns `409 handle_taken` or
  `409 email_taken` with a per-field message and leaves the invite pending and usable; concurrent
  acceptances of one invite produce one `201` and one generic `404 invite_unavailable`; concurrent
  acceptances that race for the same Handle or bound email produce one `201` and one `409`. Used,
  revoked, and forged invitations create no User, Membership, or session. Handle and email remain
  reserved forever after creation.
- **Thresholds and expiry:** invite status is derived from timestamps (`used` > `revoked` > `expired`
  > `pending`) using pure expiry helpers with injected time. A valid invite has
  `expiresAt = createdAt + 7 days`; production has no test-only clock, so expiry arithmetic is
  tested in the pure-function seam and integration tests reject used and revoked invites.
- **Client flow:** `/invite` reads the raw token from `window.location.hash`, clears the fragment
  from the address bar, inspects the invite, and shows the bound email and Workspace name before
  collecting Handle, display name, and password. Used, revoked, expired, forged, and missing tokens
  all show the same “Invite unavailable” state with no bound email or Workspace. On success the new
  Member is taken to the authenticated shell. `/admin/invites` (linked from the shell's
  Administration section for Admins, hidden for Members) creates invites, shows and copies the
  one-time link once, lists invite statuses, and revokes pending invites. When
  `emailEnabled` is true the page says the invite was emailed (or that sending failed, why, and
  to copy the link), and pending invites also offer Resend; `/admin/workspace` gains an Email
  section with "Send test email" (to the Admin's own address, with a hint for each failure
  reason). With email off neither page offers anything about email.

## Member administration, roles, and Workspace settings

Admins manage Memberships and the Workspace from the Administration section of the shell
(`Members`, `Invites`, and `Workspace` links for Admins; hidden from Members). The API is the
authority: every Admin endpoint re-checks authority in the Worker and again inside the Workspace DO
transaction.

- **Listing Members:** `GET /api/admin/members` is Admin-only and returns every Member (active and
  deactivated), oldest Membership first, with `id`, `email`, `handle`, `displayName`, derived
  `avatar`, `role`, `status`, `createdAt` (User), `joinedAt`/`updatedAt` (Membership), and the
  latest `passwordReset` metadata (`id`, `userId`, derived `status`, `createdAt`, `expiresAt`,
  `usedAt`, `revokedAt`) or `null`. It never returns raw reset tokens, token hashes, reset URLs, or
  password material. This is the only email-bearing member surface: Members receive `403 forbidden`
  with no member data or emails, and unauthenticated callers `401`.
- **Promote and demote:** `PATCH /api/admin/members/:userId` with `{ "role": "admin" | "member" }`.
  Role changes take effect immediately for authorization: every request re-reads the Membership, so
  a promoted Member's existing session can use Admin endpoints on its next request and a demoted
  Admin's next Admin request receives `403 forbidden` (their session remains a valid Member
  session). The Admin UI refreshes the session for self-changes and returns a demoted Admin to the
  Member shell.
- **Last active Admin protection:** the final active Admin cannot be demoted or deactivated
  (`409 last_admin`, “At least one active Admin must remain in the Workspace.”), including
  combined role+status updates. The count is re-checked inside the DO transaction, so concurrent
  updates serialize. A deactivated Admin does not count as active and may be demoted while another
  active Admin remains. The Members screen keeps the action buttons enabled and shows the server's
  clear error plus a hint on the last active Admin's row.
- **Deactivation and reactivation:** `PATCH /api/admin/members/:userId` with
  `{ "status": "deactivated" }` revokes every session for the User and every pending password-reset
  link in the same DO transaction (reusing `revokeSessionsForUser`), so access ends immediately and
  the User cannot sign in (`401 invalid_credentials`, identical to wrong credentials). The User,
  Membership row, authored Messages, and attribution are preserved; handle and email stay reserved
  and are never reused. The Member disappears from picker results and the Members screen marks the
  Membership Deactivated. Reactivation (`{ "status": "active" }`) restores sign-in and access,
  ensures `#general` membership, and keeps old revoked sessions revoked; the User signs in fresh.
  The Members screen shows Deactivate/Reactivate controls and reflects the new status immediately.
- **Workspace rename:** `GET /api/workspace` returns the Workspace for any active Member.
  `PATCH /api/workspace` with `{ "name": "…" }` is Admin-only, validates the 1–80 character name
  (trimmed, no control characters), and persists the change; the fixed `id` and `createdAt` are
  unchanged. The response is the updated Workspace summary, the Admin UI updates the shell header
  and current session immediately, and every later session/Workspace read (including other
  Members') returns the new name across restarts. Channels and history are unaffected.
- **Member picker data:** `GET /api/members` is available to any active Member and returns active
  Members only, sorted case-insensitively by display name then Handle, with exactly `id`, `handle`,
  `displayName`, and derived `avatar` — never emails, roles, status, or timestamps. Deactivated
  Members are excluded; reactivation restores them. The response includes the requesting Member;
  callers may filter themselves out (for example for DM start). The reusable accessible
  `MemberPicker` component (`src/web/MemberPicker.tsx`, combobox + listbox with keyboard support,
  Avatar, display-name/Handle search, no emails) is used by the Admin Members reset-link flow,
  Channel member adds, and the New message recipient picker; composer Mention autocomplete reuses
  the same active-Member and Conversation-access rules with its own inline suggestion listbox
  (see [Formatting and structured mentions](#formatting-and-structured-mentions)).
- **Admin UI:** `/admin/members` lists active and deactivated Members with Avatar, display name,
  Handle, email, role, status, timestamps, reset-link status, and action buttons; includes the
  MemberPicker reset-link generator (one-time link display and clipboard copy), last-Admin hints and
  errors, and a pending-invitations summary linking to `/admin/invites`. `/admin/workspace` renames
  the Workspace. Both routes (and `/admin/invites`) are allowlisted in `App.tsx` and `AppShell.tsx`
  only when the matching capability is present; non-Admins are redirected to `/` and the API rejects
  them.

## Backup status for Admins

The Workspace settings page has a **Backups** section, for Admins only, that shows what the host's
backup script last posted (`docs/deployment.md`, "Backup status for Admins"; Migration 28 keeps one
record, replaced by each post).

| Route | Who | Behaviour |
| --- | --- | --- |
| `GET /api/admin/backup-status` | Admin | `200 { "report": { "receivedAt", "status" } \| null, "now" }`. `status` is `status.json` version 2; `now` is the server's time, which the page measures ages from. `report` is `null` while `BACKUP_STATUS_TOKEN_SHA256` is unset, even when one is stored. `401` signed out, `403 forbidden` for a non-Admin. |
| `POST /api/internal/backup-status` | The host, with the token | `204` and the record is stored. The body is `{ "drill", "status" }`, at most 16 KiB: `status` is `status.json` version 2, and `drill` is `null` for a backup run or the ID of the destination a restore drill ran for. A run's post replaces the record. A drill's adds that drill to it, and replaces it only when its `status.updatedAt` is later than the stored one's and not in the future. It exists only with `BACKUP_STATUS_TOKEN_SHA256`, refuses a request with `X-Confab-Client-Ip`, and answers every refusal, any other method included, with the same 404 as an unknown route. Throttled (`backupStatus`, `30 / 3600s`, counting only requests with the token). Caddy answers 404 for `/api/internal/*` and for a target that is not a well-formed path. |

The section shows "No backup has reported yet" until a post arrives. It then sums the report up
(failures first, then a last local success older than 36 hours, run problems, destinations the
latest run did not attempt, and a stop-and-copy fallback) and lists the local snapshot and each
destination with its last success and snapshot id, size, last attempt, last verification, and last
restore drill. Failure codes are shown in plain words. A snapshot saved by a run that then failed is
shown apart from the last success. An open page loads the report again every 5 minutes while it is
visible and when the tab is shown or focused again, and measures ages on the server's time; when it
cannot, it says so and keeps what it showed.

## Channels and Channel membership

Channels are named Conversations with a unique lowercase slug and immutable visibility. Any member can
rename, archive, and restore one (see [Renaming and archiving](#renaming-and-archiving)); there is no
delete, owner, or Channel-role control. `#general` is
fixed, public, automatically shared by every active Member, and cannot be joined or left through
membership actions. Migration 2 already provided `conversations`, `channels` (unique `general`
singleton, immutable and no-delete triggers), and `channel_members` (with a trigger blocking deletion
of `#general` membership), so ticket 07 adds **no schema migration**; ticket 08 supplies migration
5 for Channel Messages (see [Channel Messages](#channel-messages)) and ticket 09 supplies migration
6 for DMs (see [Direct messages](#direct-messages)); ticket 15 supplies migration 10 for
Conversation read positions and Thread participation (see [Read state and unread counts](#read-state-and-unread-counts)).

- **Public directory:** `GET /api/channels` is available to any active Member and returns
  `{ "channels": [{ "id", "slug", "visibility", "isGeneral", "joined", "topic", "archivedAt",
  "previousSlugs" }] }`, ordered `#general`
  first and then slugs A–Z, with `joined` computed for the caller. Only `public` Channels appear:
  private Channels are never listed, even for their members (joined private Channels appear in the
  caller's Conversations instead). Unauthenticated and deactivated callers receive `401`.
- **Creation:** `POST /api/channels` is available to any active Member (Admins create like anyone
  else) and requires a same-origin `Origin`. The body has `slug` and `visibility` only. Slugs are
  trimmed and lowercased, must be 1–50 lowercase letters, digits, or hyphens, and `general` is
  reserved; slugs are globally unique case-insensitively across public and private Channels.
  Invalid or reserved input returns `422 validation_failed` with `fields.slug`/`fields.visibility`;
  a duplicate slug returns `409 slug_taken` with `fields.slug`; both change nothing. Attempts to
  supply `name`, `isGeneral`, `topic`, `description`, `owner`/`ownerId`, or `archived` are rejected
  explicitly with per-field `422` errors. The Workspace DO transaction creates the Conversation,
  the Channel, the creator's `channel_members` row, and the creator's Conversation read position
  (at the newest sequence, `0` for a new Channel) atomically, and returns
  `201 { "channel": { … } }` with `joined: true`. There are no item `PATCH`/`DELETE`
  routes; unknown item paths return `404 not_found`.
- **Joining and leaving public Channels:** `POST /api/channels/:channelId/join` joins a public
  Channel and is idempotent; repeating it returns the same `200 { "channel": { … "joined": true } }`
  without duplicating membership. Existing members of a private Channel get the same idempotent
  no-op, while non-members get the byte-identical `404 channel_not_found` response as an unknown
  Channel id, so private Channels are never revealed. `POST /api/channels/:channelId/leave` removes
  the caller's membership and returns the summary with `joined: false`; leaving is idempotent for
  public Channels (a caller who never joined or already left receives the same 200 response with no
  write), while non-members of a private Channel receive `404 channel_not_found`. Leaving removes
  access immediately and never deletes Messages, which remain readable by the Members who stay and
  by the Member if they rejoin. `#general` join and leave always return
  `403 general_channel_fixed`. Admins join public Channels like any Member and
  receive no private-Channel override. A newly created membership initializes the Member's
  Conversation read position at the newest Message sequence, so retained history is visible but not
  Unread; an idempotent join of an existing membership never resets an advanced position. Leaving
  keeps the read-position row, and rejoining re-initializes it at the newest sequence (monotonic,
  because the Conversation frontier never decreases); Thread read positions are not reset by
  rejoining.
- **Channel members:** `GET /api/channels/:channelId/members` is readable only by Channel members
  and returns the Channel's **active** Members sorted case-insensitively by display name then
  Handle, using the same email-free entry shape as the picker: `{ "id", "handle", "displayName",
  "avatar" }`. Deactivated Members are excluded from the list. Non-members of a public Channel get
  `403 channel_member_required`; non-members of a private Channel get `404 channel_not_found`
  (byte-identical to an unknown Channel). `POST /api/channels/:channelId/members` with
  `{ "userId" }` adds any active Member; any Channel member may add (including an Admin as an
  ordinary target), adding is idempotent, and the response is `{ "member": { … } }`. Unknown target
  Users are `404 member_not_found`; deactivated targets are `409 member_not_active`; a supplied
  `role` field is rejected with `422` (`Channels have no per-Channel roles`).
  Adding a Member who is not already in the Channel initializes their Conversation read position at
  the newest sequence (prior history is visible but not Unread); adding an existing Member is
  idempotent and never resets their position. `DELETE /api/channels/:channelId/members/:userId`
  removes a Member, including the acting Member themselves, for any Channel member; it returns
  `{ "removed": boolean }` (`false` when the existing User was already not a member), rejects
  unknown Users with `404 member_not_found`, and takes effect immediately. Removal leaves the User,
  Membership, and authored Messages intact. Both
  mutations require a same-origin `Origin`. `#general` membership changes always return
  `403 general_channel_fixed`; its member list is read-only and managed automatically.
- **Privacy and Admin boundary:** Channel membership is the access boundary. Private Channel
  metadata, membership, member lists, and Messages are invisible and inaccessible to non-members,
  including Admins; non-members receive `404 channel_not_found` for member, join, leave, and Message
  endpoints, matching an unknown Channel id byte-for-byte. Admins have no membership override: an
  Admin must be added to a private Channel or join a public Channel like any other Member, and
  loses access immediately when removed. A deactivated Member's existing session receives `401` on
  all Channel endpoints; their `channel_members` rows are retained, so reactivation restores
  Channel access while deactivated Members remain absent from member lists.
  Public-Channel moderation is the one deliberate exception: an active Admin may delete any Message
  in a public Channel without joining it, but that grants no read access before joining and no
  edit or delete authority in private Channels or DMs they do not belong to (and no Admin override
  of author-only rules there).
- **Sidebar Conversations:** `GET /api/conversations` returns `{ "conversations": [{ "id", "kind":
  "channel", "channel": { … }, "dm": null, "lastActivityAt", "unreadCount", "unreadMentionCount" }] }`
  for the acting Member's joined Channels, including `#general` and private Channels they belong
  to, in `#general`-first then slug order, followed by existing DMs newest-activity-first (see
  [Direct messages](#direct-messages)). Channels the Member is not in are absent and no emails
  appear. `lastActivityAt` is the newest root Message row's `createdAt`, or `null` while a Channel
  has no Messages; Channel ordering stays `#general` first then slugs A–Z (activity does not
  reorder Channels), and editing or deleting a root does not change it (a Tombstone row keeps its
  place and timestamp). `unreadCount` is derived from the acting Member's Conversation read
  position: root Messages after that position that the Member did not author and that are not
  Tombstones; Replies never contribute and the count is never stored as a mutable counter. The
  count stops at 100 (`UNREAD_COUNT_CAP`): a value below 100 is exact, and 100 means "100 or
  more", which badges show as `99+`.
  `unreadMentionCount` uses the same Conversation read position for root Mentions plus the
  Member's Thread participant read position for Reply Mentions, excluding Tombstones; Mentions
  never inflate `unreadCount`.
- **Client flow:** the sidebar shows the Member's joined Channels from `GET /api/conversations`
  (`#general` first) with each active Channel's last-activity time, a `Browse channels` link, and
  the Direct messages section described under [Direct messages](#direct-messages), plus the
  separate Administration navigation; `#general` opens at `/` and other Channels at
  `/channels/:slug`. `/channels` is the public directory: it lists public Channels with joined
  state, `Open` links for joined Channels and `Join #slug` buttons for others, and a create form
  (Channel name/slug plus Public/Private visibility) with inline validation, reserved/duplicate
  errors, and a clear conflict message on `409`. Joined Channel views show the Channel name,
  visibility badge, a `Leave Channel` control (except `#general`), the Message timeline and
  composer, and a Members section. `#general` lists active Members read-only with no add or remove
  controls; other Channels let any member add an active Member through the reusable `MemberPicker`
  (which excludes current members) and remove Members, including themselves through the same row
  control. Public Channels the Member has not joined show a join affordance instead of Members or
  content; unknown and inaccessible private Channel routes show one generic “Channel unavailable”
  state without echoing the slug, member names, or contents. The sidebar updates immediately after
  create, join, leave, self-removal, and successful Message sends (which refresh Conversation
  summaries); when another Member removes a user, that user's sidebar and open Channel/join or
  denied view update live from the `conversation.updated` removal event (with the next fetch or
  reload still authoritative if the event is missed). Channel views use only active-Member
  ID/Handle/display name/Avatar data and never show emails. No rename, archive, delete, topic,
  description, owner, or Channel-role UI exists, and private Channels are never discoverable from
  the directory.

## Channel Messages

Channel Messages are root Messages in a Channel Conversation. Ticket 08 covers text-only root
Messages; the same Message rules, DTO, idempotency, pagination, edits, deletes/Tombstones, and
shared timeline/composer apply to DMs delivered in ticket 09 (see
[Direct messages](#direct-messages)) and to Threads and Replies delivered in ticket 11 (see
[Threads and Replies](#threads-and-replies)); ticket 13 adds Attachment metadata, atomic claim,
and lifecycle handling to all of them (see [Attachments](#attachments)), ticket 14 adds
Unicode Reactions (see [Reactions](#reactions)), ticket 15 adds read state and unread counts (see
[Read state and unread counts](#read-state-and-unread-counts)), and ticket 16 adds safe Markdown
rendering and structured direct Mentions (see
[Formatting and structured mentions](#formatting-and-structured-mentions)); ticket 17 adds the
Mentions view, unread Mention counts, and mention-based Thread participation (see
[Mentions view, unread mentions, and mention-based Thread participation](#mentions-view-unread-mentions-and-mention-based-thread-participation)); live delivery for all
of them is described in
[Realtime WebSocket events and reconnect](#realtime-websocket-events-and-reconnect). Migration 5 appends
`messages` (see **Migrations** under
[Runtime configuration and routing](#runtime-configuration-and-routing)):
`id`, `conversation_id`, `author_id`, `sequence`, `body`, `client_message_id`,
`root_message_id` (null for roots), `created_at`, `edited_at`, and `deleted_at`, with
`UNIQUE (conversation_id, sequence)` and `UNIQUE (author_id, client_message_id)`. Nullable
`root_message_id`/`edited_at`/`deleted_at` columns, indexes, and triggers reserve the Thread,
edit, and Tombstone shapes without rewriting this migration; triggers keep Message identity and
ordering fields immutable, forbid hard deletion, enforce that a root reference is a root in the same
Conversation, and keep `conversations.last_sequence` monotonic. Ticket 09 supplies migration 6 for
DM participants; ticket 10 adds realtime sockets and ticket 11 adds Threads/Replies using the
existing `root_message_id` column, indexes, and triggers, so neither adds a migration. Ticket 12
adds migration **7** (`messages.thread_version`, the monotonic Thread metadata revision used for
versioned client reconciliation), ticket 13 adds migration **8** (`attachments` and
`attachment_cleanup`; see [Attachments](#attachments)), ticket 14 adds migration **9**
(`messages.reactions_version` and the `message_reactions` table; see [Reactions](#reactions)),
ticket 15 adds migration **10** (`conversation_read_positions` and `thread_participants`; see
[Read state and unread counts](#read-state-and-unread-counts)), and ticket 16 adds migration **11**
(`message_mentions`; see [Formatting and structured mentions](#formatting-and-structured-mentions)),
ticket 17 adds migration **12** (`message_mentions_user_created_idx` and the mention-created
Thread-participant backfill; see
[Mentions view, unread mentions, and mention-based Thread participation](#mentions-view-unread-mentions-and-mention-based-thread-participation)),
so the next migration number is **13**.

- **Sending (`POST /api/conversations/:conversationId/messages`):** requires an active session, a
  same-origin `Origin`, and Conversation membership (Channel membership; `#general` for active
  Members; DM participants for DM Conversations, though a DM is first created through its own send
  route). The JSON body is exactly `{ "body", "clientMessageId", "attachmentIds" }` (the last is
  optional). `body` must be text of at most 10,000 Unicode code points, counted with `Array.from`
  to match SQLite `length()`; leading/trailing whitespace and newlines are preserved as canonical
  source text. A body may be empty or whitespace-only only when `attachmentIds` contains at least
  one pending Attachment (Attachment-only sends store `body: ""`); text-only sends still require
  non-empty text. `clientMessageId` is an opaque client-generated key of 1–128 characters from
  `[A-Za-z0-9._:-]`. `attachmentIds` is an ordered list of 0–10 unique pending Attachment IDs owned
  by the sender. Supplying `rootMessageId` is rejected explicitly (`422`) rather than silently
  creating a root; Replies are sent through the Thread replies route below. The Workspace DO
  transaction re-checks active Membership and Conversation access, validates and claims every
  referenced pending Attachment (returning `422 validation_failed` `fields.attachmentIds` and
  committing nothing on failure), assigns the next `conversations.last_sequence`, inserts the
  Message with its author, links the Attachments in display order, and resolves and stores
  structured Mentions from the body for active Members with Conversation access (see
  [Formatting and structured mentions](#formatting-and-structured-mentions)). It returns `201 {
  "message": Message }` with empty derived `thread` metadata, the claimed `attachments`, and the
  resolved `mentions`. Message bodies,
  Attachment filenames/bytes, and client keys are never logged or echoed in errors. The JSON body
  limit for this endpoint is 128 KiB so even a fully `\uXXXX`-escaped 10,000-code-point body parses;
  larger payloads are `413 payload_too_large`.
- **Idempotency:** `(author_id, client_message_id)` is unique across Conversations for an author.
  Retrying the same key with the same Conversation, canonical body, root (null here), and ordered
  Attachment list returns the original canonical Message with `200` and consumes no new sequence or
  re-claims nothing; a retry after other Messages or Replies have been sent still returns the
  original Message, carrying its current derived `thread` metadata and Attachments. Reusing a key
  for a different body, target Conversation, thread root, or Attachment set/order returns
  `409 client_message_id_conflict` with no content echoed and no sequence
  consumed. Another Member may independently use the same key; keys are per author. Concurrent
  sends serialize in one DO transaction, so racing identical retries create exactly one Message
  (one `201`, the rest `200`), and racing conflicting payloads yield one `201` and one `409`.
  `msg_…` IDs are 96-bit random values generated by the Worker and are not derived from client keys.
- **Listing (`GET /api/conversations/:conversationId/messages`):** only Conversation members may
  read; public non-members get `403 channel_member_required`, while unknown Conversations and private
  Channels or DMs to non-participants (including Admins) return the byte-identical
  `404 channel_not_found` response; Admins have no override. Responses return root Messages
  **newest-first** by `sequence` as `{ "messages":
  [Message], "nextCursor": "<sequence>" | null, "latestSequence": number }`; the UI reverses them
  for chronological display. Because Replies consume the shared Conversation sequence, root
  sequences are not contiguous; `latestSequence` is the Conversation sequence counter at snapshot
  time and lets clients detect missed events without assuming `newestRoot + 1`.
  `limit` defaults to 50 and values above 100 are capped at 100; `before=<cursor>` returns root
  Messages with `sequence` strictly less than the cursor, so stable sequence pagination never skips
  or duplicates even if new Messages arrive between pages. The cursor is the oldest returned
  Message's sequence and is `null` when no older Messages exist; malformed/non-positive `before` or
  `limit` values return `422 validation_failed`. Each Message carries `id`, `conversationId`,
  `sequence`, `author` (`id`, `handle`, `displayName`, and derived `avatar`; never email), `body`
  (`""` on a Tombstone or Attachment-only Message), `attachments` (ordered `{ id, filename,
  contentType, byteSize }` metadata; `[]` on a Tombstone), `mentions` (structured direct Mentions
  ordered by Handle ascending with email-free `{ id, handle, displayName, avatar }` references;
  `[]` on a Tombstone), `clientMessageId`, `rootMessageId: null`,
  `thread` (`replyCount`,
  `lastReplyAt`, `lastReplyAuthor`, and `version`; counts/last-reply derive from non-Tombstone
  Replies and are zero/null when there are none), `createdAt`, `editedAt`, and `deletedAt` (non-null
  on a Tombstone). A root Tombstone keeps its row and position. Replies never appear in this list
  and never affect root ordering. Ticket 13 extends this DTO with `attachments` (ordered `{ id,
  filename, contentType, byteSize }` metadata; see [Attachments](#attachments)); ticket 14 extends
  it with `reactions` (the requesting Member's Reaction summary groups) and `reactionsVersion` (see
  [Reactions](#reactions)); ticket 15 extends it with viewer-specific `threadParticipant` and
  `unreadReplyCount` for root Messages (always `false`/`0` on Replies; see
  [Read state and unread counts](#read-state-and-unread-counts)); ticket 16 extends it with
  `mentions` (see [Formatting and structured mentions](#formatting-and-structured-mentions)).
  Timestamps are informative; ordering is always by sequence.
- **Editing (`PATCH /api/messages/:messageId`):** only a Message's author may edit it, and only
  while they still have Conversation access; Admins cannot edit other Members' Messages even in
  public Channels. The JSON body is exactly `{ "body" }` of at most 10,000 Unicode code points
  (`422 validation_failed` with field errors; every other field, including `attachmentIds`, is
  rejected explicitly rather than ignored). Empty or whitespace-only edits are canonicalized to
  `""` and allowed only when the Message already has at least one Attachment; text-only Messages
  reject them with `422 validation_failed` `fields.body` ("Enter a message."). One Workspace DO
  transaction re-checks access, author, and Tombstone state, overwrites `body`, and sets
  `edited_at` to now; no revision history is stored, and id, sequence, author, Conversation, Thread
  relation, Attachments, `created_at`, and `client_message_id` stay unchanged. There is no edit time limit. A successful edit returns
  `200 { "message": Message, "rootThread": ThreadSummary | null }` and fans out `message.updated`;
  non-authors (including Admins) get `403 not_message_author`, Tombstones get `409 message_deleted`,
  unknown Messages get `404 message_not_found`, an author who lost access gets
  `403 channel_member_required`/`404 channel_not_found`, and private Channels/DMs to non-members
  remain byte-identical `404 channel_not_found` with no Admin override. Message bodies are never
  logged or echoed in errors. `src/worker/domain/message-relations.ts` reconciles structured
  Mentions from the edited body inside the same transaction (adding, removing, replacing, or
  clearing Mention rows against current Conversation access; see
  [Formatting and structured mentions](#formatting-and-structured-mentions)).
- **Deleting and Tombstones (`DELETE /api/messages/:messageId`):** authors may delete their own
  Messages in Channels/DMs they can access; an active Admin may delete any Message in a public
  Channel (whether or not they joined it), but Admins get no override in private Channels or DMs —
  there, only the author may delete, even when the Admin is a member/participant. Non-author
  Members get `403 not_message_author`; non-member Admins in private Channels/DMs get the
  byte-identical `404 channel_not_found`; already-deleted Messages get `409 message_deleted` with
  no state change or second event (a delete retry is rejected, not silently idempotent). One
  Workspace DO transaction clears `body` to `""`, sets `deleted_at`, leaves id, sequence, author,
  Conversation, Thread relation, `created_at`, and existing Replies untouched (any prior
  `edited_at` metadata stays on the row but is never rendered on a Tombstone), and runs the
  relation-cleanup hook (`removeMessageRelations` in `src/worker/domain/message-relations.ts`):
  ticket 13 removes Attachment metadata and queues R2 object keys for deletion in the same
  transaction, the DO attempts the object deletes immediately after commit and retries failures
  through its maintenance alarm (so deleted Attachments cannot be downloaded), ticket 14 clears
  the Message's Reaction rows (leaving `reactionsVersion` at its last value), and ticket 16 deletes
  the Message's structured Mention rows. The response is `200 { "message": Tombstone, "rootThread":
  ThreadSummary | null }`.
  A root Tombstone stays in the main timeline/Thread and keeps its Thread readable with existing
  Replies, but accepts no new Replies (`409 message_deleted` on the replies route), edits, or
  second deletes; deleting a Reply affects only that Reply, keeps it as a placeholder in Thread
  page order, and updates the root's live reply count and last-reply metadata (deleting a Reply
  can decrease the count and move last-reply back to an earlier Reply). Sidebar `lastActivityAt`
  and DM ordering are unchanged by edits and deletes. Tombstones reject Attachment claims and
  Reactions with `409 message_deleted`, expose `attachments: []`, `reactions: []`, and
  `mentions: []`, and are excluded from Unread (see
  [Read state and unread counts](#read-state-and-unread-counts)). Tombstone bodies are never stored
  or returned, and bodies are never logged.
- **Preservation and attribution:** leaving or being removed from a Channel drops access immediately
  (public non-member `403 channel_member_required`; private non-member `404 channel_not_found`) but
  never deletes Messages: remaining Members keep the full history with the author's ID, Handle,
  display name, and Avatar, and a Member who rejoins sees the retained history. Removing an Admin
  from a private Channel has the same effect; Admins gain no private-Channel access. Deactivating a
  Membership revokes sessions and blocks posting (`401`), while that author's Messages remain
  readable with attribution and are never hard-deleted; reactivation restores access and posting.
  `#general` Messages are readable and writable by every active Member.
- **Conversation summaries:** `GET /api/conversations` fills `lastActivityAt` from the newest root
  Message's `createdAt` for each joined Channel (null while empty) and each DM, keeps the
  established Channel summary shape and `#general`-first then slug ordering, reports the derived
  `unreadCount` (root Messages after the Member's read position, excluding own Messages and
  Tombstones) and derived `unreadMentionCount` (root Mentions after the read position plus Reply
  Mentions after their Thread participant read position; see [Read state and unread counts](#read-state-and-unread-counts)),
  and the sidebar renders a per-Conversation mention count badge when it is non-zero. Successful sends refresh the sidebar so the new
  activity appears; live `message.created` events advance the sidebar's last-activity time and
  `read-state.updated` events update the unread counts (see
  [Realtime WebSocket events and reconnect](#realtime-websocket-events-and-reconnect)). **Replies do
  not change `lastActivityAt` and never reorder DMs or Channels**: sidebar activity stays
  root-Message activity, while Thread activity is surfaced on roots through their Thread metadata
  and, for participants, the unread Reply indicator.
- **Timeline and composer UI:** `src/web/ConversationTimeline.tsx` provides the shared Channel and
  DM timeline and composer; `src/web/ChannelTimeline.tsx` adapts a Channel to it. Initial history
  loads in chronological order; `Load older messages` pages older
  Messages by `nextCursor` with a visible loading state, and initial/older load failures show an
  error with `Try again`. Each Message shows the author's Avatar, display name, `@handle`, a
  timestamp, body rendered through the safe Markdown subset and structured mention chips (see
  [Formatting and structured mentions](#formatting-and-structured-mentions)), and a state label
  (`Sending…`, `Sent`, or `Failed to send`). The composer validates non-empty text and the
  10,000-code-point limit inline and creates optimistic pending Messages with a generated
  idempotency key while disabling the composer during the request. Success reconciles the pending
  item to the canonical Message by idempotency key and Message ID (never duplicating it) and
  refreshes Conversation summaries; failure keeps the failed item with `Retry`, which resends the
  same key and body. `401` triggers the existing sign-out flow; `403`/`404` refresh Conversations and
  move the view to its join affordance or generic unavailable state. Enter sends and Shift+Enter
  inserts a newline. Empty Channels keep the `No messages yet` state. Each root shows a `Reply`
  affordance; when Replies exist it also shows a `1 reply`/`N replies` button and `Last reply by
  <name> (@handle)` metadata, both of which open the Thread panel. Live `message.created`,
  `message.updated`, and `message.deleted` events reconcile roots into the timeline by Message ID
  and client idempotency key: edits update body and `editedAt` in place, and Tombstones replace
  content in place while keeping sequence/position. Reply events update the matching root's Thread
  metadata by `version` (so a deleted Reply lowers the count) and never enter the main timeline.
  Gap detection compares an event's Conversation sequence with the observed frontier
  (`latestSequence` from the newest page plus every observed event, roots and Replies alike), so
  non-contiguous root sequences never look like gaps; a real gap, a stale partial page, or a
  reconnect re-fetches the newest page (replacing a stale loaded window on a detected gap), and a
  `conversation.updated` removal moves the view to its access-lost state; see
  [Realtime WebSocket events and reconnect](#realtime-websocket-events-and-reconnect).
  Author-only `Edit` and `Delete` controls appear on live Messages; Admins additionally get
  `Delete` on any public-Channel Message, never `Edit`. `Edit` opens an inline textarea with
  Save/Cancel, client-side validation, and an inline error; a saved edit shows an `Edited` marker
  with a timestamp and tooltip. `Delete` asks for inline confirmation and then renders a
  content-free `This message was deleted.` Tombstone (`data-tombstone="true"`) with no
  Edit/Delete/Reply actions. A Tombstoned root with live Replies keeps its reply-count/last-reply
  controls, and with no live Replies offers `View thread`, so existing Replies stay reachable.
  Attachment selection, upload progress/retry/remove, inline safe-raster previews, download cards,
  and Attachment-only sending are part of ticket 13 (see [Attachments](#attachments)); live
  Messages also show the Reaction bar (chips with counts and who reacted, own toggle, built-in
  Unicode picker) described under [Reactions](#reactions). Ticket 15 adds sidebar unread badges
  and root `1 unread reply`/`N unread replies` indicators for
  Thread participants, and while a Conversation is open and visible the timeline advances the
  Member's Conversation read position to the newest loaded root Message; see
  [Read state and unread counts](#read-state-and-unread-counts). The composer offers Handle
  autocomplete against active Members with Conversation access (see
  [Formatting and structured mentions](#formatting-and-structured-mentions)); the edit form stays
  a plain-text source editor. The Mentions view is described under
  [Mentions view, unread mentions, and mention-based Thread participation](#mentions-view-unread-mentions-and-mention-based-thread-participation).
  There is no edit history UI, and the composer is
  not a rich-text editor.
  DMs use the same timeline
  states, edits, Tombstones, same-key Retry, pagination, empty/error handling, and Thread panel;
  see [Direct messages](#direct-messages) and [Threads and Replies](#threads-and-replies).

## Threads and Replies

Any root Message in a Channel or DM can root a single-level Thread. Replies are normal Messages
with `rootMessageId` set to that root; Replies cannot themselves be replied to, and a Reply ID or a
root from another Conversation is rejected identically to an unknown root. Threads reuse migration
5's `messages.root_message_id`, the timeline index (`messages_timeline_covering_idx` since migration 17), same-Conversation root-reference trigger,
and immutable identity/ordering triggers; ticket 11 adds no migration, ticket 12 adds migration
**7** (`messages.thread_version`) for versioned Thread metadata, ticket 13 adds migration **8**
(`attachments` and `attachment_cleanup`) for Attachments, ticket 14 adds migration **9**
(`messages.reactions_version` and `message_reactions`) for Reactions, ticket 15 adds migration
**10** (`conversation_read_positions` and `thread_participants`) for read state, and ticket 16 adds
migration **11** (`message_mentions`) for structured Mentions, and ticket 17 adds migration **12**
(`message_mentions_user_created_idx` and mention-created Thread-participant backfill), so the next
migration number is **13**. Replies claim 0–10 pending Attachments atomically with the Reply insert and may be
Attachment-only, with the same ownership, limit, idempotency, and Tombstone rules as root Messages
(see [Attachments](#attachments)). Each Reply resolves and carries its own structured `mentions` with
the same active-Member/Conversation-access rules as roots (see
[Formatting and structured mentions](#formatting-and-structured-mentions)); Reply participation
and read positions follow the read-state rules, and a Reply Mention creates Thread participation
for the mentioned Member immediately before the mentioning Reply. Root and Reply sequences are shared per Conversation, so root
and Reply sequences are
not contiguous; ordering is always by Conversation sequence and timestamps are informative.

- **Reading a Thread (`GET /api/conversations/:conversationId/threads/:rootMessageId`):** requires an
  active Conversation member (Channel membership or DM participant). Access outcomes match Message
  reads: public Channel non-members get `403 channel_member_required`; unknown Conversations,
  private Channels to non-members, and DMs to non-participants (including non-member Admins) get the
  byte-identical `404 channel_not_found`; Admin has no override. The root must exist in the addressed
  Conversation and be a root (`root_message_id IS NULL`); an unknown ID, a Reply ID, and a root from
  another Conversation all return the same `404 thread_not_found` with no content echoed. The
  response is `{ "root": Message, "replies": [Message], "nextCursor": "<sequence>" | null,
  "replyCount": number, "latestSequence": number, "threadState": ThreadReadState }`: `root` carries
  current `thread` metadata and viewer-specific `threadParticipant`/`unreadReplyCount`,
  `replies` is a newest-first page (the UI reverses pages for chronological display), each Reply has
  `rootMessageId` set and `thread: null`, `limit` defaults to 50 and caps at 100, and
  `before=<nextCursor>` pages older Replies (Tombstoned ones included) by stable sequence with no
  gaps or duplicates even when Reply sequences skip (roots and other Replies consume sequences).
  `replyCount` is the number of non-Tombstone Replies; `latestSequence` is the Conversation
  sequence frontier at snapshot time. `threadState` is the requesting Member's Thread read state
  (`participant`, `readSequence` or `null`, `latestSequence` = newest Reply or the root,
  `unreadReplyCount`, and `unreadMentionCount` = unread Reply Mentions in this Thread for a
  participant; root Mentions belong to the Conversation and non-participants get `0`). A Tombstoned root is still
  readable with its existing Replies, and Tombstoned Replies remain readable content-free
  placeholders. Root and Replies each carry their own `mentions`, and Tombstoned Replies expose
  `mentions: []`. Responses never include emails.
- **Sending a Reply (`POST /api/conversations/:conversationId/threads/:rootMessageId/replies`):**
  requires a same-origin `Origin` and Conversation membership. The JSON body is exactly `{ "body",
  "clientMessageId", "attachmentIds" }` with root-Message rules: text of at most 10,000 Unicode
  code points (empty/whitespace-only allowed only with at least one Attachment; raw source
  preserved), a 1–128 character key from `[A-Za-z0-9._:-]`, and an ordered list of 0–10 pending
  Attachment IDs owned by the sender; a body `rootMessageId` is rejected per-field (`422`). The
  root must be a root Message in this Conversation, otherwise `404 thread_not_found`.
  A Tombstoned root keeps its Thread readable but rejects new Replies with `409 message_deleted`;
  an idempotent replay of a Reply that already exists still returns that Reply. Attachment claim
  failures return the same `422 validation_failed` `fields.attachmentIds` errors as root sends and
  commit nothing. One Workspace DO transaction re-checks access and root validity, validates and
  claims all referenced pending Attachments, assigns the next shared per-Conversation sequence,
  inserts the Reply, and increments the root's `thread.version`; a new Reply returns
  `201 { "message": Reply, "thread": ThreadSummary }` where `thread` is the root's updated summary
  (`replyCount`, `lastReplyAt`, `lastReplyAuthor`, `version`). A matching retry (same author, key,
  Conversation, canonical body, root, and ordered Attachment list) returns the original Reply with
  `200` and the root's current Thread summary without consuming a sequence; reusing a key for
  another Conversation, body, root, or Attachment set/order — including a key first used for a root
  or a Reply to another root — returns `409 client_message_id_conflict`.
  Concurrent Replies serialize in the DO with distinct monotonic sequences, racing identical
  retries create exactly one Reply, and racing conflicting payloads yield one `201` and one `409`.
  Reply bodies and client keys are never logged or echoed in errors. A Reply author becomes a
  Thread participant initialized at their own Reply sequence (see below).
- **Root Thread metadata:** root Messages everywhere (main timeline, Thread root, root send
  responses, DM responses, edit/delete responses, and realtime events) carry a derived `thread`
  object: `replyCount`, `lastReplyAt`, `lastReplyAuthor` (`{ id, handle, displayName, avatar }`,
  never email), and `version`. **Tombstoned Replies are excluded from `replyCount` and from
  last-reply metadata**: the "last" Reply is the highest-sequence non-Tombstone Reply, so when
  there are no live Replies the summary is `{ "replyCount": 0, "lastReplyAt": null,
  "lastReplyAuthor": null, "version": n }` (version remains non-zero after deletions). Replies
  carry `thread: null`. A Tombstoned root keeps its Thread and Replies and keeps reporting the live
  summary of its non-Tombstone Replies. `version` is the root's monotonic Thread revision, stored in
  `messages.thread_version` (migration 7) and incremented by every Reply creation and deletion in
  the same DO transaction. Because deleting a Reply can lower `replyCount` and move last-reply
  metadata backwards, `mergeThreadSummaries` orders summaries by the higher `version` (ties prefer
  the incoming summary) instead of assuming counts only increase, so stale fetches, late HTTP
  responses, and duplicate or out-of-order events can never regress live metadata. `ThreadSummary`
  stays viewer-neutral and version-ordered: ticket 15 puts viewer-specific Thread participation and
  unread Reply counts in separate top-level Message fields and `ThreadResponse.threadState`, never
  inside the shared summary. Later tickets that change Thread metadata itself must advance the same
  version.
- **Thread participation and unread:** migration 10 adds `thread_participants`
  (`root_message_id`, `conversation_id`, `user_id`, `source` in `root_author`/`reply_author`/
  `mention`, `read_sequence`, `joined_at`, `updated_at`; primary key `(root_message_id, user_id)`)
  with root-target, identity-immutable, monotonic-read-position, and Thread-capped triggers, plus
  indexes by User and Conversation. Participants are root authors, Reply authors, and Members
  mentioned in the Thread (root or Reply), with mention-created rows using `source: "mention"`.
  A root author starts at the root sequence; a Reply
  author starts at their own Reply sequence, so Replies before their first Reply are not newly
  Unread and later Replies are; an existing participant (for example a root author who later
  Replies) keeps their current position, never moves backward, and is never reset to the newer
  Reply. Reply authors with multiple Replies keep their first Reply position. A mention-created
  participant starts at `mentioningSequence - 1` (`mentionParticipantReadSequence`, 0 for a root
  mention) so the mentioning Message and later Replies count as Unread while earlier Replies are
  not newly Unread; an existing participant who is mentioned keeps their advanced position. A
  mention in a root creates participation at `rootSequence - 1`; a mention in a Reply creates
  participation at `replySequence - 1`; both work in Channels and DMs. Thread unread counts non-Tombstone Replies of that root after the participant's
  `read_sequence` that the participant did not author; it never counts the root or other Threads and
  never adds to Conversation unread. Non-participants can read a Thread (`threadState.participant:
  false`, `readSequence: null`, `unreadReplyCount: 0`, root `threadParticipant: false`,
  `unreadReplyCount: 0`) but have no Thread unread indicator, and marking their Thread read is a
  no-op. `POST /api/conversations/:conversationId/threads/:rootMessageId/read` advances a
  participant's position monotonically, capped at the Thread's newest Reply (or the root when there
  are none); older inputs are safe no-ops and non-participants get a `200` no-op state without a
  write or event. Thread reads do not clear Conversation unread and Conversation reads do not clear
  unrelated Thread unread. Reading a Thread clears Reply Mentions (and its `unreadMentionCount`),
  while root Mentions stay unread until the Conversation is read; the resulting
  `read-state.updated` event carries the Thread state and, when the Conversation's
  `unreadMentionCount` changed, the updated Conversation read state too. Migration 10 backfills existing Threads at migration time (root authors
  at the root, Reply authors at their earliest own Reply) so pre-existing Replies are not newly
  Unread; migration 12 backfills mention-created participants from existing T16 Mention rows at the
  earliest mentioning Message without moving existing participants. Tests execute the real
  migration SQL against synthetic schema-9/schema-11 datasets in memory, and running-app tests
  cover new Threads and mention participation.
- **Live delivery and resync:** `message.created`, `message.updated`, and `message.deleted` carry
  `rootThread` alongside `rootMessageId` for Replies; a Reply creation, edit, or deletion updates
  every Conversation member's main timeline and open Thread panel by `version`, even if an event or
  HTTP response arrives out of order. Editing a Reply does not change Thread metadata; deleting a
  Reply lowers the count and moves last-reply metadata as needed, and deleting a root keeps its
  Thread (the root's Tombstone carries the current summary on `message.thread`). Idempotent replay
  sends no second event; rejected edits/deletes emit nothing; non-members, non-participants,
  Admins without access, removed or deactivated Members, and revoked sessions receive nothing.
  Reconnect re-fetches the active Thread's newest page (root + newest Replies) and the main
  timeline's newest root page; a detected Conversation sequence gap triggers a resync newest-page
  fetch, and Thread panels never assume Reply sequences are contiguous. See
  [Realtime WebSocket events and reconnect](#realtime-websocket-events-and-reconnect).
- **Thread panel UI:** clicking a root's `Reply` action or reply-count button opens an inline
  `Thread` region beside the Conversation in both Channel and DM views. The panel shows the root
  (author Avatar/display name/Handle/timestamp/body or Tombstone placeholder), the live reply
  count, Replies in chronological order (Avatar/display name/Handle/timestamp/body or Tombstone
  placeholder/state), `Load older replies` with cursor pagination and loading/error/retry
  handling, empty (`No replies yet`) and initial loading/error states, and a Reply composer
  labeled `Reply text` with `Send reply`. Replies are optimistic (`Sending…` → `Sent`, or
  `Failed to send` with same-key `Retry`), reconcile by Message ID and client idempotency key
  without duplicating, and validate non-empty/10,000-character rules inline. Authors can edit or
  delete their own Replies from the panel, and public-Channel Admins can delete any Reply; a
  deleted Reply becomes a content-free placeholder in place and the root's count/last-reply
  metadata updates from the versioned summary. Deleting the root from the panel keeps existing
  Replies readable, shows the root as a Tombstone, and replaces the Reply composer with a
  closed-Replies note (`thread-tombstone-note`); a Tombstoned root's remaining Replies stay
  readable and countable. Panel roots and Replies have no `Reply` action, so Replies cannot be
  replied to; `Close thread` returns to the Conversation. The panel reports authoritative root
  metadata, root content changes, and authoritative Thread read state back to the main timeline;
  `401` returns to sign-in and `403`/`404` refresh Conversations toward the join/denied or
  unavailable state. Opening a Thread while the page is visible advances the participant's Thread
  read position to the newest loaded Reply (or root), clears the root's unread Reply indicator, and
  reports the state to the main timeline; new Replies while the panel is visible are marked read as
  they arrive, and other tabs sync from `read-state.updated`. There is no Threads inbox or follow;
  mention-based participation is covered under
  [Mentions view, unread mentions, and mention-based Thread participation](#mentions-view-unread-mentions-and-mention-based-thread-participation).
  Panel roots and Replies share the same Reaction bar as the main timeline (counts, who reacted,
  own toggle, built-in Unicode picker with grid plus any-emoji entry); see [Reactions](#reactions). They also render the safe
  Markdown subset and structured mention chips, and the Reply composer offers the same accessible
  Handle autocomplete as the main composer; see
  [Formatting and structured mentions](#formatting-and-structured-mentions).

## Read state and unread counts

Ticket 15 adds server-side read positions and derived unread state for Channels, DMs, and Threads;
ticket 17 adds derived unread Mention counts, the Mentions view, and mention-based Thread
participation. Unread is always computed from sequences, read positions, authorship, Tombstone
state, and Mention rows; no mutable unread counter is stored, so counts cannot drift. There is no
mark-unread, per-Message read receipt, typing indicator, presence, or standalone Threads inbox.
Migration 10 adds `conversation_read_positions` and `thread_participants`, and migration 12 adds
the Mention ordering index plus the mention-participant backfill (see **Migrations** under
[Runtime configuration and routing](#runtime-configuration-and-routing)). The pure arithmetic lives
in `src/shared/read-state.ts` (`countUnreadConversationMessages`, `countUnreadThreadReplies`,
`resolveReadAdvance`, `initialRootParticipantReadSequence`, `initialReplyParticipantReadSequence`,
`mentionParticipantReadSequence`, `isMentionUnread`,
`countUnreadConversationMentionsForViewer`, `countUnreadThreadMentionsForViewer`,
`isNewerReadState`, and unread-count label formatters) and is shared by the Worker, web client, and
unit tests.

- **Storage (migration 10):** `conversation_read_positions` is keyed by
  `(conversation_id, user_id)` and stores the highest read Conversation sequence plus `updated_at`;
  triggers reject backward movement and any value above `conversations.last_sequence`, and an index
  covers `user_id`. A missing row means position `0`. `thread_participants` is keyed by
  `(root_message_id, user_id)` and stores `conversation_id`, `source` (`root_author`,
  `reply_author`, or `mention`), `read_sequence`, `joined_at`, and `updated_at`; triggers require a
  root Message in the same Conversation, keep participation identity immutable, reject backward
  read positions, and cap positions at the Thread's newest Message (Tombstoned Replies still count
  for ordering/capping); indexes cover `user_id` and `(conversation_id, root_message_id)`.
  `source: "mention"` marks mention-created participants; they start at
  `mentionParticipantReadSequence(mentioningSequence)` (immediately before the mentioning Message)
  so that Message and later Replies are Unread and earlier Replies are not newly Unread.
- **Migration backfill:** existing Channel memberships initialize at the Conversation's newest
  sequence (`conversations.last_sequence`, including Replies), so prior Channel history is visible
  but not Unread. Existing DM participants (both sides) likewise start at newest so pre-feature DM
  history is not Unread; DMs created after the migration follow the new-DM rule below. Existing
  Threads are backfilled with root authors at the root sequence and Reply authors at their earliest
  own Reply sequence (existing participants such as a root author who also replied keep the earlier
  position), so pre-existing Replies are not newly Unread and later Replies are. The real migration
  SQL is exercised in memory against a synthetic schema-9 dataset by
  `test/unit/read-state-migration.test.ts`. Migration 12 backfills mention-created Thread
  participants for existing T16 Mention rows: one participant per (Thread root, Member) at the
  earliest mentioning Message's sequence minus one, skipping Tombstoned Messages and leaving any
  existing participant row (root/Reply author or advanced position) untouched; the same migration
  adds `message_mentions_user_created_idx` for newest-first Mentions paging. It is exercised
  against a synthetic schema-11 dataset by `test/unit/mention-participation-migration.test.ts`.
- **Conversation unread:** `unreadCount` for a Member and Conversation is the number of root
  Messages whose sequence is after the Member's Conversation read position, authored by someone
  else, and not Tombstoned. Replies never contribute to Conversation unread, and the count is
  recomputed for every `GET /api/conversations` and read response. `unreadMentionCount` counts the
  Member's unread direct Mentions in that Conversation: root Mentions whose Message is after the
  Conversation read position plus Reply Mentions whose Message is after the participant's Thread
  read position, excluding Tombstones. Authorship is not excluded from Mention unread derivation
  (a self-Mention follows the same position rules), and Mentions never inflate `unreadCount` or
  Thread `unreadReplyCount`; Replies never inflate Conversation unread.
- **Initialization rules:** `#general` auto-join (setup, invite acceptance), Channel creation
  auto-join, joining a public Channel, being added to a Channel, and re-joining a Channel a Member
  previously left all initialize the Member's Conversation read position at the newest sequence so
  prior history is visible but not Unread. An idempotent join/add of an existing membership never
  resets an advanced position, and a newly created Channel starts the creator at `0`. Leaving or
  being removed keeps the read-position row; rejoining re-initializes at the newest sequence
  (monotonic, because the Conversation frontier never decreases); Thread positions are not reset by
  rejoining. A newly created DM initializes its creator at the first Message (sequence 1) and
  leaves the recipient with no position, so that first Message is the recipient's `unreadCount: 1`;
  later sends never auto-advance either participant (opening the DM does). Deactivation preserves
  read positions; reactivation ensures `#general` membership without reinitializing an existing
  position, so Messages that arrived while deactivated remain Unread on return (a missing position
  or a restored membership starts at newest). Membership reactivation is the only case where the
  `#general` read position is "ensured" rather than set to newest.
- **Thread participation and unread:** participants are root authors, Reply authors, and Members
  mentioned in the Thread (root or Reply) with access to the Conversation. A root author starts at the root sequence; a Reply
  author starts at their own Reply sequence (earlier Replies are not newly Unread; later Replies
  are); an existing participant keeps their current position (never moves backward) and is not
  reset when they Reply again. A mention-created participant starts immediately before the
  mentioning Message (`mentioningSequence - 1`, 0 for a root mention); a mention in a root creates
  participation at `rootSequence - 1`, and a mention in a Reply at `replySequence - 1`. Existing
  participants keep advanced positions. `ThreadReadState.unreadMentionCount` counts unread Reply
  Mentions after the participant's Thread read position (root Mentions belong to the Conversation;
  non-participants get 0). Edits reconcile Mention rows and mention-only participation atomically:
  removing a Mention releases a mention-only participant only when they authored no Message in the
  Thread and have no other remaining Mention there; root/Reply authors and Members with another
  Mention keep their participation and advanced positions; re-mentioning later initializes again
  at the new mentioning Message. Tombstoning a Message removes its Mentions and releases
  mention-only participation; a Tombstone carries no Mentions; deleting a root keeps its Replies
  and surviving participants. Thread unread counts non-Tombstone Replies of that root after the
  participant's read position that the participant did not author; the root itself and other
  Threads never count, and Thread unread never adds to Conversation unread. Non-participants can
  read Threads but have no participant row, no read position, no unread Reply count, and no root
  indicator; marking their Thread read is a no-op. Conversation reads do not clear Thread unread,
  and a Thread read clears only that Thread; root Mentions are cleared by reading the Conversation
  only, and Reply Mentions by reading the Thread only. A Tombstoned root keeps its Thread, participants, and
  Replies readable, and its Replies still contribute to participant Thread unread; deleting a Reply
  removes it from Thread unread and lowers the root's versioned reply count.
- **Read endpoints and DTOs:** `POST /api/conversations/:conversationId/read` and
  `POST /api/conversations/:conversationId/threads/:rootMessageId/read` accept `{}` (advance to the
  newest Message) or `{ "sequence": <non-negative safe integer> }`, require a same-origin `Origin`,
  and use the same Conversation/Thread access outcomes as other Message and Thread operations
  (`403 channel_member_required`, byte-identical `404 channel_not_found`, `404 thread_not_found`,
  no Admin override). Advances are monotonic and capped at the newest Message; older or equal
  submissions are safe `200` no-ops; each request changes only the requesting Member's position.
  Conversation reads return `200 { "readState": { "conversationId", "readSequence",
  "readRevision", "markedUnread", "latestSequence", "unreadCount", "unreadMentionCount" } }`; Thread reads return
  `200 { "threadState": { "conversationId", "rootMessageId", "participant", "readSequence",
  "readRevision", "markedUnread", "latestSequence", "unreadReplyCount", "unreadMentionCount" } }` (`participant: false`,
  `readSequence: null`, `unreadReplyCount: 0` for non-participants, with no write or event).
  `GET /api/conversations` reports the derived `unreadCount`; `GET .../threads/:rootMessageId` adds
  `threadState`; every Message DTO carries its structured `mentions`; root Messages on every read/send/edit/delete/realtime surface carry viewer-specific
  `threadParticipant` and `unreadReplyCount` (always `false`/`0` on Replies) while `thread` remains
  the shared versioned `ThreadSummary`. The web client also keeps root indicators in a small
  read-state overlay ordered by `(readRevision, latestSequence, readSequence)`, so an older fetch or event can
  never regress a newer indicator, and replaces it from the fresh page on reconnect/resync.
- **Live updates and web UI:** creating a root Message or root Tombstone fans `read-state.updated`
  out to each other current Conversation member's sockets (all tabs); creating or deleting a Reply
  fans it out to each other current Thread participant's sockets (all tabs); Reply Mentions also
  deliver targeted Conversation read-state updates to the mentioned Members' tabs; edit/delete
  Mention changes deliver targeted Conversation and Thread updates only to the Members whose
  Mentions were added or removed (including a non-participant Thread state so a released
  mention-created participant clears their indicator live); explicit reads notify the requesting
  Member's own tabs, and a Thread read that clears Reply Mention unread carries both the Thread and
  updated Conversation read state in one event. Authors are excluded unless a self-Mention changes
  their own state, and non-participants, non-members, and other Users' sockets never receive
  another Member's mention counts. The sidebar
  shows per-Conversation unread and mention-count badges for Channels and DMs plus a total Mentions
  navigation indicator, updating live and clearing on read; root Messages show a `1 unread reply`/`N
  unread replies` indicator in the main timeline for participants only, updating and clearing live.
  While a Conversation or Thread panel is open and the page is visible, the client advances the
  relevant read position to the newest loaded Message/Reply through a debounced, monotonic marker
  that submits explicit sequences, marks on load/live Messages/focus/visibility return, never marks
  while hidden or on another view, and treats failures as retryable on the next trigger. Marking
  read in one tab syncs the other tabs through `read-state.updated`; reconnect re-fetches
  Conversation summaries (`unreadCount`) and the active timeline/Thread state, and read positions
  survive restarts.
- **Explicit non-goals:** no mark-unread, per-Message read receipts, typing indicators, presence,
  Thread following/unfollowing, standalone Threads inbox, group mentions, or
  mention notifications outside the Mentions view and derived indicators are added.

## Mark unread

`POST /api/conversations/:conversationId/unread` and `POST /api/conversations/:conversationId/threads/:rootMessageId/unread`
move the acting Member's read position back to just before one Message: `{ "messageId" }`. All unread counts follow
from the position. The domain code is `src/worker/domain/mark-unread.ts`.

- **Refused:** a deleted Message (`409 message_deleted`), the Member's own (`409 own_message`), and a Reply in a Thread
  they take no part in (`409 not_thread_participant`). A Conversation they can't open answers like one that doesn't
  exist. It works in an archived Channel, because nothing in the Channel changes. It counts toward
  `READ_MARK_RATE_LIMIT_MAX`.
- **Revisions:** Migration 43 adds `read_revision` and `unread_revision` to `conversation_read_positions` and
  `thread_participants`. The first grows with every change of the position, and says which of two read states is
  newer. The second is the revision at which something was last marked unread. Triggers let a position move back only
  with a new revision, and never for a bot.
- **Late reads:** a "mark read" request says in `seenRevision` which revision its sender knew. One that didn't know of
  the last "mark unread" changes nothing, answers `200` with the current state, and sends no event. So another tab
  can't undo it by accident.
- **Who is told:** only the Member's own connections, with `read-state.updated`. No notification follows, also when a
  push notification for the Message was still waiting.
- **Web app:** "Mark unread" in the Message menu shows at once, and is taken back with a reason if it fails. The open
  Conversation or Thread is then held in every tab: focus, scrolling, and new Messages don't mark it read. Opening it
  again does, and so does sending something there. A "New" line stands above the first unread Message, and
  stays for that visit. The rules are in `src/web/reading.ts`.

## Mentions view, unread mentions, and mention-based Thread participation

Ticket 17 turns the structured Mention rows from ticket 16 into a Mentions view, per-Conversation
unread Mention counts, and mention-based Thread participation, building on ticket 15's read
positions without adding mutable counters. Migration **12** (`mention_thread_participation`) is
additive after migration 11: it adds `message_mentions_user_created_idx` on
`(mentioned_user_id, created_at DESC, message_id DESC)` for newest-first Mentions paging and
backfills `thread_participants` rows (`source: "mention"`) for existing T16 Mention rows at the
earliest mentioning Message's sequence minus one, skipping Tombstoned Messages and never moving
existing root/Reply-author or advanced positions. The next migration number is **13**.

- **Unread Mention counts:** `ConversationSummary.unreadMentionCount`,
  `ConversationReadState.unreadMentionCount`, and the sidebar mention badge derive the acting
  Member's unread direct Mentions in that Conversation: root Mentions whose Message sequence is
  after the Conversation read position, plus Reply Mentions whose Message sequence is after that
  Thread participant's read position, excluding Tombstones. `ThreadReadState.unreadMentionCount`
  counts unread Reply Mentions after the participant's Thread read position (root Mentions belong
  to the Conversation; non-participants get `0`). Reading the Conversation clears root Mentions
  only; reading the Thread clears Reply Mentions only; Mention unread never inflates Conversation
  `unreadCount` or Thread `unreadReplyCount`, and own-authored Mentions follow the same position
  rules as any other Mention. Pure helpers `isMentionUnread`,
  `countUnreadConversationMentionsForViewer`, and `countUnreadThreadMentionsForViewer` in
  `src/shared/read-state.ts` are the executable specification, and the Worker applies the same
  rules in SQL over `message_mentions`, `messages`, `conversation_read_positions`, and
  `thread_participants`.
- **Mention-based Thread participation:** a Member mentioned in a Thread root or Reply (direct
  structured Mention, in a Channel or DM) becomes a Thread participant. New mention-created
  participants start immediately before the mentioning Message
  (`mentionParticipantReadSequence`, 0 for a root mention), so the mentioning Message and later
  Replies are unread while earlier Replies are not newly unread; existing participants keep their
  advanced positions (root/Reply authors stay at their initial positions). Participation is
  registered in the same DO transaction as root/Reply/DM sends and reconciled on edits and
  Tombstones through the `message-relations.ts` seam and
  `src/worker/domain/mention-participation.ts`: adding a Mention creates participation; removing
  it releases only a mention-only participant who authored no Message in that Thread and has no
  other remaining Mention there; root/Reply authors and Members with another Mention keep
  participating; re-mentioning later initializes again at the new mentioning Message. Deleting the
  mentioning Message removes its Mentions and associated unread indicators/participants; a
  Tombstone carries no Mentions; deleting a root keeps its Replies, surviving participants, and
  Thread readability.
- **Mentions API (`GET /api/mentions`):** requires an active session and returns the acting
  Member's direct Mentions newest-first with `{ "mentions": MentionItem[], "nextCursor": string |
  null }`; `?limit=` defaults to 50 and caps at 100 and `?before=<nextCursor>` pages older Mentions
  with a stable `(mentionedAt, messageId)` cursor and no gaps or duplicates. Each `MentionItem`
  carries the canonical viewer-specific `message` (Mentions, Attachments, Reactions with
  `reactedByMe`, Thread metadata), `mentionedAt` (when the Mention row was created by the send or
  the edit that added it), `unread`, Conversation context (`channel: ChannelSummary` with
  `joined: true` for Channels or the `dm` summary for DMs, always email-free), and Thread
  context for Reply Mentions (`rootMessageId`, email-free `rootAuthor`, single-line
  `rootExcerpt`, `rootDeleted`; `null` for root Mentions). Only live Messages in Conversations the
  Member can currently access appear: left/removed Channels, private Channels the Member is not
  in, DMs the Member does not participate in (Admins get no override), Tombstoned Messages, and
  deleted Mentions are filtered inside the query before `LIMIT`, so they never consume page slots,
  reveal existence, or leak bodies/emails. Edits reconcile rows (unchanged Mention rows keep their
  creation timestamp and order); newly added older Mentions derive their read state from current
  read positions. The route lives in `src/worker/routes/mentions.ts`, the domain query in
  `src/worker/domain/mention-view.ts`, and the Workspace DO method is `listMentions`.
- **Live delivery:** Mention counts, participation, and read status update across each affected
  User's tabs through `read-state.updated`; events never carry another Member's mention counts.
  Root creation/Tombstone fanout includes derived `unreadMentionCount` for current members; Reply
  Mentions additionally send targeted Conversation read-state updates to the mentioned Members;
  Root/Reply edit and deletion Mention changes send targeted Conversation and Thread read-state
  updates only to the Members whose Mentions were added or removed (a non-participant Thread state
  clears a released mention-created participant's indicator); a Thread read that clears Reply
  Mention unread includes both the updated Conversation and Thread read state in one event;
  non-mention T15 event behavior is unchanged. Reconnect re-fetches Conversations and Mentions;
  `read-state.updated` events apply to loaded Mentions monotonically (unread → read only).
- **Web UI:** `/mentions` (routed through `App.tsx`/`AppShell.tsx`/`router.ts`, allowlisted for
  authenticated Members) renders the acting Member's Mentions newest-first with loading, empty,
  error/retry, and `Load older mentions` cursor-pagination states. Each item shows the author's
  Avatar/display name/Handle, Conversation context (`#slug` or `Direct message with <name>`),
  Thread context (`Replying in Thread · <root author>: <excerpt>` or the deleted-root note) for
  Replies, the Message body through the same safe Markdown/mention renderer as the timelines,
  Message/mention timestamps, an explicit `Unread`/`Read` state, and unread styling. Root Mentions
  link to their Conversation (`/`, `/channels/:slug`, or `/dm/:conversationId`); Reply Mentions
  deep-link to the Conversation with `?thread=<rootMessageId>`, which opens the Thread panel from
  client navigation or a fresh direct load and advances both read markers to clear the Mention.
  The sidebar renders per-Conversation mention-count badges (`@ N`) for Channels and DMs and a
  total Mentions navigation indicator, updating and clearing live across tabs. Mentions arriving,
  being edited/removed, or being Tombstoned reload the newest page on open Mentions views; live
  Message/Reaction changes for loaded Mentions or their root Thread context also refresh; opening
  a Mention marks the relevant Conversation/Thread read through the normal visibility-gated read
  markers; reconnect re-fetches; and the view stays usable at mobile widths.
- **Tests:** `test/unit/mention-view.test.ts` covers cursor/page-query/excerpt helpers, Mention
  unread derivation/counts, and unread-mention labels; `test/unit/mention-list-state.test.ts`
  covers live read-state application to loaded Mentions;
  `test/unit/mention-participation-migration.test.ts` executes migration 12 against synthetic
  schema-11 data; `test/integration/mention-participation.test.ts` covers root/Reply/Channel/DM
  participation initialization, preserved positions, edit add/remove/re-add, deletion/Tombstone
  cleanup, root deletion behavior, unread mention counts, and Conversation-vs-Thread read clearing;
  `test/integration/mentions-view.test.ts` covers `GET /api/mentions` listing, context, read/unread
  derivation, access filtering, cursor paging, default/cap limits, edit reconciliation, and
  auth/validation; `test/integration/mentions-realtime.test.ts` covers targeted multi-tab
  `read-state.updated` fanout and persistence/reconnect; `test/browser/mentions.spec.ts` covers
  the Mentions view states/links/pagination/badges/live edits/deletes/DM mentions/deep links/
  multi-tab sync/reconnect in Chromium.

## Reactions

Ticket 14 adds emoji Reactions on non-Tombstone Messages, including Replies, in Channels and
DMs. Any active Member with access to the Message's Conversation may add or remove their own
Reaction; multiple distinct emoji per Member are allowed, the same emoji again is idempotent, and
Members can remove only their own `(Message, Member, emoji)` tuple. Reactions produce no
notifications, support no Admin removal of others' Reactions, and are cleared when
their Message is deleted. Migration 9 appends `messages.reactions_version` and the
`message_reactions` table (see **Migrations** under
[Runtime configuration and routing](#runtime-configuration-and-routing)).

- **Storage (migration 9):** `message_reactions` is keyed by the composite primary key
  `(message_id, user_id, emoji)` — one Reaction per `(Message, Member, emoji)` tuple, so uniqueness
  and ownership are structural — and also stores `conversation_id` and `created_at`.
  `message_id`, `conversation_id`, and `user_id` reference `messages`, `conversations`, and
  `users`; indexes cover `(conversation_id, message_id)` and `user_id` (the primary key covers
  Message lookups). Triggers require the Message to be live (`deleted_at IS NULL`) and the
  denormalized `conversation_id` to match the Message's own Conversation, and reject any update to
  a Reaction row (Reactions are only inserted or deleted; removing and re-adding creates a new
  row). `messages.reactions_version` is a monotonic revision embedded in every Message DTO:
  every changed Reaction add or remove increments it in the same Workspace DO transaction as the
  write (rows start at 0), while idempotent no-ops leave it unchanged and a Tombstone keeps its
  last value. `DELETE /api/messages/:messageId` clears the Message's Reaction rows inside the
  same Tombstone transaction via `removeMessageRelations`, so a Tombstone can never expose stale
  Reactions. No env bindings are added.
- **Emoji validation rule:** a Reaction emoji must be exactly one Unicode emoji sequence — a
  pictographic base with optional emoji presentation selector (U+FE0F) and optional skin-tone
  modifier, a regional-indicator flag pair, a keycap sequence (`0-9`, `#`, or `*` plus U+20E3), or
  a tag-sequence flag — optionally joined into one ZWJ (U+200D) sequence, and at most 16 Unicode
  code points. The value is not trimmed or normalized: empty/whitespace-only values, surrounding
  whitespace, control characters, invisible characters other than the allowed joiners/selectors,
  ASCII/arbitrary text, shortcodes, multiple adjacent emoji, malformed sequences, and overlong
  chains are rejected. Real multi-codepoint sequences such as `❤️`, `👍🏽`, `👩‍💻`, `👨‍👩‍👧‍👦`,
  `🏳️‍🌈`, `🇺🇸`, `1️⃣`, and `🤷🏽‍♀️` are accepted. The exact code-point sequence is the storage key, so
  `❤` and `❤️` are distinct Reactions; clients submit the exact emoji returned in summaries. The
  rule lives in `src/shared/reactions.ts` and is shared by the Worker and the web client; no
  external services or third-party emoji libraries are used. The one other value is `:name:` of a
  [Custom emoji](#custom-emoji) that exists. The picker's
  free-entry field trims surrounding whitespace for entry convenience before applying this exact
  rule (`validateReactionEmojiEntry`); the API itself never trims or normalizes.
- **Adding (`POST /api/messages/:messageId/reactions`):** requires an active session, a same-origin
  `Origin`, and Conversation membership (Channel member or DM participant) for the Message's
  Conversation. The JSON body is exactly `{ "emoji": "…" }`; invalid emoji, missing `emoji`, or any
  extra field is `422 validation_failed` with per-field messages that never echo the submitted
  value. One Workspace DO transaction re-checks access, rejects Tombstones with
  `409 message_deleted`, inserts a new `(Message, Member, emoji)` row (bumping
  `reactionsVersion`) or treats an existing tuple as an idempotent no-op, and returns
  `200 { "message": Message }` whose `reactions` field is the acting Member's updated summary. An
  idempotent add emits no realtime event and does not change `reactionsVersion`. Access outcomes
  match Message reads/edits: inaccessible private Channels and DMs (including for Admins) return the
  byte-identical `404 channel_not_found`, public-Channel non-members get
  `403 channel_member_required`, unknown Message IDs get `404 message_not_found`, and deactivated or
  unauthenticated callers get `401`. Admins have no override: a non-member Admin cannot react to a
  public-Channel Message and cannot read or react to private Channels or DMs they are not part of.
  Reaction requests log only safe method/path/status metadata; bodies and Message content are never
  logged or echoed in errors.
- **Removing (`DELETE /api/messages/:messageId/reactions/:emoji`):** the emoji is a URL-encoded
  path segment (`encodeURIComponent(emoji)`); malformed/empty/multi-segment paths are plain
  `404 not_found`, and an invalid decoded emoji is `422 validation_failed` with an `emoji` field
  error. Removal deletes only the acting Member's own `(Message, Member, emoji)` tuple: other
  Members' Reactions for the same emoji stay, Members cannot remove others' Reactions, and Admins
  get no removal override. Removing an absent own Reaction is an idempotent `200` no-op with no
  event and no `reactionsVersion` change. Tombstoned Messages reject removal with
  `409 message_deleted`; access and Origin/session rules match the add endpoint. Responses are
  `200 { "message": Message }` with the acting Member's updated summary. There is no GET endpoint
  for a standalone summary (Reactions are always delivered on Messages); unsupported methods get
  `405 method_not_allowed` with `Allow: POST` on the collection and `Allow: DELETE` on the item.
- **Message DTO and summaries:** every Message surface — main timeline pages, Thread root and
  Replies, send/Reply/DM responses, edit and delete responses, realtime events, reconnect fetches,
  and Tombstones — carries `reactions` and `reactionsVersion`. `reactions` is an array of
  `{ emoji, count, reactors, reactedByMe }` groups for the requesting Member: `count` equals
  `reactors.length`; `reactors` are email-free `{ id, handle, displayName, avatar }` references in
  reaction-creation order (ties broken by User ID); groups are ordered by `count` descending and
  then emoji in Unicode code-point order; `reactedByMe` marks whether the requesting Member is one
  of the reactors. Tombstones always carry `reactions: []` and their last `reactionsVersion`.
  Summaries are deterministic across reads and events. Because `reactedByMe` is viewer-specific,
  the same underlying Reaction state renders differently per Member; `message.updated` and
  `reaction.updated` fanout recomputes the canonical Message per receiving User so no Member sees
  another Member's perspective. The web client merges Reaction summaries by `reactionsVersion`
  (higher revision wins; incoming wins ties) independently of content/Thread versioning, so stale
  fetches and late events never regress a newer summary, while a Tombstone is terminal and always
  clears Reactions.
- **Realtime `reaction.updated`:** a changed add or remove emits one `reaction.updated` event after
  commit with payload `{ conversationId, messageId, sequence, rootMessageId, message }`, where
  `message` is the canonical Message with the receiving Member's Reaction summary. Fanout uses the
  existing per-socket session/Membership/Conversation re-authorization: current members of the
  Conversation (Channel members or DM participants), including all of the acting Member's tabs,
  receive it; non-members, DM non-participants, Admins without access, removed/deactivated Members,
  and revoked sessions receive nothing. No-op adds/removes emit nothing; there is no replay log, and
  reconnecting clients re-fetch history to recover missed changes. Deleting a Message emits only
  `message.deleted` (with `reactions: []`), never a stale `reaction.updated`; a `reaction.updated`
  message is always a live, non-Tombstone Message. See
  [Realtime WebSocket events and reconnect](#realtime-websocket-events-and-reconnect).
- **Reaction UI:** live non-Tombstone Messages in the main timeline, Thread panel, Channels, and
  DMs render a Reaction bar with emoji-grouped chips (emoji plus count), pressed styling and
  `aria-pressed` for the acting Member's own Reactions, and accessible who-reacted text: each
  chip's accessible name lists reactors as `Display Name (@handle)` and says whether the acting
  Member reacted, and its `title` tooltip shows the email-free reactor list. Clicking a chip toggles
  the acting Member's own tuple: it adds their Reaction when absent (including on someone else's
  Reaction, never removing theirs) and removes only their own when present; there is no
  Admin-specific removal control. An `Add reaction` button opens a built-in Unicode emoji picker
  (`src/web/EmojiPicker.tsx`) containing a bundled fixed grid of common Unicode emoji
  (`REACTION_PICKER_EMOJIS`, including multi-codepoint sequences such as `❤️`) rendered as native
  text, plus a small labelled free-entry field (`Find or enter an emoji` with an `Add` button or Enter) so
  any valid Unicode emoji outside the grid is reachable in the browser. Free entry is validated
  with the shared Unicode rule, trims surrounding whitespace from the typed/pasted value, shows a
  clear inline error for invalid input (for example text, multiple emoji, or shortcodes), and then
  calls the same selection path as a grid button; the API still accepts any emoji passing the
  validation rule. Below the grid are the [Custom emoji](#custom-emoji), which the same field finds by name.
  There are no skin-tone variants, no search of Unicode emoji, and no external CDN requests. Choosing an emoji from the grid or free entry adds it, or toggles the
  acting Member's existing Reaction with that emoji off. The picker opens as a labelled dialog,
  focuses its first emoji, closes on Escape (returning focus to the trigger) or an outside click,
  and stays within mobile viewports without horizontal overflow, with the free-entry field usable
  at mobile widths. While a Reaction request is
  pending, chips and the picker trigger are disabled and a `Saving…` status is shown; a failed
  request shows an inline alert and a `Retry` button that repeats the same operation. Tombstones and
  optimistic local entries render no Reaction controls; a Message that becomes a Tombstone while a
  request is in flight unmounts its controls, and a `409 message_deleted` response re-fetches so the
  Tombstone replaces the stale Message. Live `reaction.updated` events update the matching root or
  Reply in place across tabs and contexts (the Thread panel reports changed roots back to the main
  timeline), and reconnect re-fetches recover missed Reactions. Reactions are absent from
  non-members' views entirely because the unchanged Conversation access boundary hides the
  Conversation and its Messages.

## Formatting and structured mentions

Ticket 16 adds a safe Markdown subset and structured direct `@handle` Mentions to Messages in
Channels and DMs, on roots and Replies. Migration 11 stores Mentions (see **Migrations** under
[Runtime configuration and routing](#runtime-configuration-and-routing)); formatting is rendered
client-side from canonical source text and adds no persisted markup, rich-text editing, or
third-party dependencies. No env bindings are added; ticket 15 owns read state, and ticket 17
builds the Mentions view, unread Mention counts, and mention-based Thread participation on these
stored records.

- **Safe Markdown subset:** Message bodies store canonical source text of at most 10,000 Unicode
  code points; the client renders a lightweight subset through a dependency-free parser
  (`src/shared/markdown.ts`) and React renderer (`src/web/MarkdownBody.tsx`) with no
  `dangerouslySetInnerHTML` and no third-party Markdown/HTML libraries. Supported syntax: bold
  (`**text**`, `__text__`), italic (`*text*`, `_text_`), strikethrough (`~~text~~`), inline code
  (`` `code` ``), fenced code blocks (triple backticks or tildes, with an optional safe language
  label), blockquotes (`> `, including nested quotes), bullet lists (`- ` or `* `) and numbered
  lists (`1. `), nested by two or more spaces, and links (`[label](url)` with inline
  formatting in the label, or an `http(s)` address typed as it is, without the punctuation that ends the sentence). Inline formatting nests, backslash escapes ASCII punctuation (including
  `\@`, which suppresses a Mention), and malformed or unclosed markers stay literal; headings,
  tables, and images are not part of the subset and remain readable plain text. A list shows the numbers
  that were typed. A number of more than two digits starts no list ("2026. What a year"), and right
  below other text only `1.` does. Links are
  restricted to `http:`, `https:`, and `mailto:`; destinations are trimmed, validated (no
  whitespace, control characters, or backslashes), and canonicalized for http(s). Unsafe or
  unsupported schemes (`javascript:`, `data:`, `vbscript:`, `file:`, `blob:`, `about:`,
  protocol-relative, relative, or scheme-less URLs) never produce an anchor: the readable label is
  rendered as plain text and the destination is dropped. Rendered links open in a new tab with
  `target="_blank"` and `rel="noopener noreferrer nofollow"`. Raw HTML-looking tags, comments, and
  declarations are emitted as inert literal text tokens and never interpreted; Markdown image
  syntax (`![alt](url)`) stays literal text and never becomes an `<img>` or link. All text and code
  is escaped by React, and the browser renders no injected `script`, `img`, `iframe`, `embed`, or
  `object` elements. There are no embeds or rich-text editing; plain
  text stays readable without any formatting, and malformed markup never throws.
- **Direct Mention rules:** only direct `@handle` tokens resolve, and only to active Members with
  current access to the Conversation — Channel members for Channels and the two active
  participants for DMs. Self-mentions resolve when the author is an active Member with access.
  Unknown Handles, deactivated Members, active non-members of a Channel, and non-DM participants never
  become Mentions and remain plain text. `@channel`, `@here`, and `@everyone` are reserved for
  Channel-wide Mentions (below) and never mean an active Member who owns that Handle. Handles match case-insensitively and
  normalize to their canonical lowercase form; each Member is recorded at most once per Message
  even when the Handle appears repeatedly. Token boundaries: `@` must start the text or follow a
  character other than a Unicode letter, digit, `_`, `-`, `.`, `+`, `@`, or `\`; the maximal
  `[A-Za-z0-9_-]` run after `@` must be 2–32 characters; and the token must end before a character
  other than a Unicode letter, digit, `_`, `-`, or `@`. Emails such as `a@b`,
  `user@handle.example`, and `@handle@example.test`, `@@handle`, and overlong runs therefore never
  match. Mention-like text inside inline code spans, fenced code blocks, link labels and
  destinations, raw HTML tags, and backslash-escaped `@` never produces a Mention. The same
  parser and rules drive composer autocomplete and server resolution.
- **Channel-wide Mentions (migration 33):** in a new root Message of a Channel, `@channel` (or
  `@everyone`) alerts every current member of the Channel except the author, and `@here` alerts
  those of them who have an authorized live connection at that moment. A phone with Confab closed has
  none. `@channel` wins when a body holds both. Whom it alerts is decided in the send transaction, and any
  Member who may post can use it. It counts as a Mention: the badge, the Mentions view, and desktop and
  push notifications, and a muted Channel stays silent. It makes nobody a Thread participant. In Replies and DMs
  the words stay plain text. An edit can end a Channel-wide Mention, by removing the word, but never
  start or widen one; deleting the Message ends it. A new Handle can't be one of the three words
  (setup and Invite acceptance answer `422`); a User who already has one keeps it. In the database,
  `message_mentions.by_handle` and `by_channel` say how each row came about, and
  `messages.channel_mention` holds `channel` or `here` when it alerted somebody, otherwise `NULL`.
- **Storage (migration 11):** `message_mentions` stores `message_id`, `conversation_id` (the
  denormalized Conversation for access checks and Mentions-view queries),
  `mentioned_user_id`, and `created_at`, with composite `PRIMARY KEY (message_id,
  mentioned_user_id)` — one row per Message/Member pair, so duplicates and ownership are
  structural — and `REFERENCES` to `messages`, `conversations`, and `users`. Indexes cover
  `(mentioned_user_id, message_id)`, `(conversation_id, message_id)` for Conversation-scoped reads,
  and (migration 12) `(mentioned_user_id, created_at DESC, message_id DESC)` for the newest-first
  Mentions view. Triggers require the Message to
  be live (`deleted_at IS NULL`), require the denormalized `conversation_id` to match the Message's
  Conversation, require the mentioned User to have an active Membership, and reject updates (rows
  are inserted, replaced, or deleted). Resolution and insertion happen inside the same Workspace
  DO transaction as Message creation; edits replace all rows for the Message atomically through
  `reconcileMessageRelations`; Tombstoning deletes them in the same transaction through
  `removeMessageRelations`, so a Tombstone exposes no Mentions. Resolution happens only at write
  time; rows remain if a Member later loses access or is deactivated, and read views (tickets
  15/17) re-check current access. Attachment-only and empty bodies create no rows. No env bindings
  are added and no derived unread/mention counters are stored.
- **Message DTO and realtime data:** every Message surface carries `mentions`, an array of
  email-free `{ id, handle, displayName, avatar }` references ordered by Handle ascending:
  main-timeline pages, Thread root and Replies, send/Reply/DM responses, edit and delete
  responses, `reaction.updated` payloads, realtime events, and reconnect fetches. Tombstones always
  carry `mentions: []`, and an empty body carries no Mentions. Because Reaction summaries are
  viewer-specific, fanout rebuilds the canonical Message per receiving User, preserving `mentions`,
  `attachments`, and `reactions`/`reactionsVersion` together. No new event type is needed:
  `message.created` carries the resolved Mentions; `message.updated` carries the reconciled
  Mentions of an edited body (and clears them when all Handles were removed); `message.deleted`
  carries a Tombstone with `mentions: []`. `channelMention` is `"channel"`, `"here"`, or `null`: the
  Members it alerted are not listed in `mentions`, and it is always `null` on Replies, DMs, and Tombstones. The strict realtime parser validates the mention list
  shape, rejects email-bearing/extra fields, uppercase or reserved Handles, duplicate references,
  and Tombstones carrying Mentions.
- **Editing reconciliation:** editing a Message re-resolves Mentions from the edited body against
  current Conversation access inside the same transaction: adding a Handle records a Mention,
  removing it deletes the row, replacing it swaps rows, access/deactivation changes are reflected,
  and removing all Handles clears the list. Rejected edits and edits of Tombstones change nothing.
  Deleting a Message removes its Mention rows and returns a Tombstone with `mentions: []`; existing
  Replies keep their own Mentions.
- **Web rendering and composer autocomplete:** `MessageItem` renders live and optimistic bodies
  through `MarkdownBody` in the main timeline and Thread panel for Channels and DMs. Mention tokens
  render as chips (`data-testid="mention-chip"`, `data-mention-handle`, `data-mention-user-id`, and
  a display-name tooltip) only when the token matches a structured Mention on the Message; unknown,
  non-member, and inactive Handles stay plain text. A Channel-wide Mention that alerted somebody
  renders as a chip (`data-testid="channel-mention-chip"`), and as plain text otherwise. Optimistic local Messages render
  Markdown formatting immediately with plain mention tokens until the canonical response arrives.
  The Channel/DM and Thread Reply composers offer accessible Handle autocomplete: typing `@` (or
  `@prefix`) opens a labelled `Mention suggestions` listbox of active Members with access to the
  Conversation — Channel members for Channels, and the two active participants (recipient and self)
  for a new or existing DM — sorted by Handle and filtered by Handle or display name, excluding
  non-members and deactivated Members. In a Channel's main composer `@channel` and `@here` come first
  (`@everyone` once it is typed), but the first person is the active option until one of the words is
  typed in full, so Enter alone doesn't alert everyone. In a Channel with six or more members the composer asks before it sends
  a Channel-wide Mention and says how many people it alerts (`src/web/channel-alert.ts`). ArrowUp/ArrowDown move the active option,
  Enter or Tab selects it, Escape closes the menu without changing the draft, and a mouse click
  selects it. Selecting replaces the typed token with `@handle ` as plain text, preserving
  surrounding text and caret position; Enter still sends when no suggestions are open, and
  pending/retry/Attachment/Tombstone behavior is unchanged. In a list, the key that starts a new line
  (Shift+Enter, or Enter on a touch keyboard) also starts the next item, and ends the list on an
  empty one. The formatting bar has a button for each kind of list. Unsent text is kept as a Draft for
  each Conversation and Thread (`src/web/drafts.ts`) in the Device copy, and a pencil in the sidebar
  marks a Conversation with one. Attachments that were not sent are not kept. The edit form remains a plain-text
  source editor (hints note that Markdown and `@mentions` render on save). Ticket 17 adds the
  Mentions view, unread Mention counts, and mention-based Thread participation (see
  [Mentions view, unread mentions, and mention-based Thread participation](#mentions-view-unread-mentions-and-mention-based-thread-participation)).
- **Tests:** `test/unit/markdown.test.ts` covers the subset, malformed markup, raw HTML/script/
  image/iframe inertness, and safe/unsafe link schemes; `test/unit/mentions.test.ts` covers token
  boundaries, emails, reserved words, code/link/escape exclusions, query detection, candidate
  filtering, and insertion; `test/unit/channel-mentions.test.ts` covers whom a Channel-wide Mention
  alerts, edits, deletion, and Threads, and `test/unit/channel-alert.test.ts` the question before
  sending; `test/unit/realtime.test.ts` and `test/unit/timeline-state.test.ts`
  cover strict Mention event validation and reconciliation; `test/integration/mentions.test.ts`
  covers Channel/DM/root/Reply resolution, unknown/inactive/non-member/reserved/email/boundary
  cases, duplicates, self and case-insensitive resolution, code/link/escape exclusions,
  Markdown/raw-HTML/unsafe-link source preservation (no server-side interpretation),
  attachment-only bodies, edits, access changes, deletion, realtime create/edit/reaction/delete
  events, reconnect fetches, email-free responses, and no body/email logging;
  `test/browser/formatting-and-mentions.spec.ts` covers rendered formatting and DOM safety in
  Chromium, chips versus plain Handles across Channels, DMs, roots, and Replies, live and inline
  edit chip reconciliation, content-free Tombstones, and autocomplete insertion in Channel, DM,
  and Thread Reply composers.

## Direct messages

A DM is a direct, unnamed Conversation between a fixed set of Users, created only when its first
Message is sent. This section is about DMs between two; [Group DMs](#group-dms) says what differs with
more. DMs have no self-DM, leave, hide, or close; the participants are fixed and retained. DMs support single-level Threads and Replies, Unicode Reactions, read
state/unread counts, safe Markdown formatting, and structured direct Mentions with the
same routes, metadata, idempotency, pagination, edits, deletes/Tombstones, Reaction summaries,
and live delivery rules as Channels (see [Threads and Replies](#threads-and-replies),
[Reactions](#reactions), [Read state and unread counts](#read-state-and-unread-counts), and
[Formatting and structured mentions](#formatting-and-structured-mentions)) and Attachments on
roots and Replies, including Attachment-only first
Messages (see [Attachments](#attachments)); only the two fixed participants can open a DM
Thread or reply in it, and only an author may edit or delete a DM Message — Admins who are
participants gain no moderation control over the other participant's Messages, and non-participant
Admins have no access at all. Migration 6 adds `dm_conversations` (see **Migrations** under
[Runtime configuration and routing](#runtime-configuration-and-routing)): one row per DM
Conversation with `conversation_id` primary key, `user_low_id`/`user_high_id` (with
`CHECK (user_low_id < user_high_id)` and `UNIQUE (user_low_id, user_high_id)`, so the unordered
pair is unique and exactly two distinct participants exist), indexes for each participant column,
insert triggers requiring a `kind = 'dm'` Conversation and both existing Users, immutable/no-delete
triggers, and a `messages` insert trigger requiring the participant pair to exist before any
Message is stored in the DM. `conversations.kind = 'dm'` remains the shared Conversation identity
and sequence owner.

- **Creation and send (`POST /api/dm/:recipientUserId/messages`):** requires an active session, a
  same-origin `Origin`, and an active recipient. The JSON body is exactly `{ "body",
  "clientMessageId", "attachmentIds" }` with ticket 08's body, Attachment-ID, and key rules (text of
  at most 10,000 code points and empty/whitespace only with at least one Attachment; 1–128
  character key; ordered 0–10 pending Attachment IDs); a body `recipientUserId` and group-DM fields
  (`recipientUserIds`, `participantIds`, `participantUserIds`, `participants`, `isGroup`, `group`,
  `groupDm`) are rejected with per-field `422` errors, as is a body `rootMessageId`. Self-DMs are
  `422 validation_failed` with `fields.recipientUserId`; unknown recipients are `404
  member_not_found`; deactivated recipients are `409 member_not_active`. Attachment ownership,
  pending state, and expiry are validated before a new DM Conversation is created, so a rejected
  claim never leaves an empty DM; claim failures return `422 validation_failed`
  `fields.attachmentIds`. If no DM exists for the pair, one Workspace DO transaction creates the DM
  Conversation, the fixed participant pair, and the sequence-1 first Message (claiming its
  Attachments atomically with the Message) and initializes the creator's Conversation read
  position at that sequence-1 first Message, leaving the recipient unread (`unreadCount: 1`); if a
  DM already exists, the Message joins it through the shared Conversation rules and never
  auto-advances either participant's read position. The response is
  `201 { "conversation": ConversationSummary, "message": Message }` for a new Message (including
  the first Message that creates the DM) and `200` for a matching idempotent retry; reusing a key
  for a different Conversation, body, target, or ordered Attachment list is `409
  client_message_id_conflict` and creates nothing. Concurrent first Messages between the same two Members serialize in the DO and resolve
  to one unique pair/Conversation; a concurrent identical retry replays the original Message and
  consumes no sequence. The response's Conversation summary uses the acting Member's perspective
  (`dm.counterpart`), contains no emails, and never includes Message bodies beyond the canonical
  `message`.
- **Sending into an existing DM:** `POST /api/conversations/:conversationId/messages` sends root
  Messages for DM participants with the same validation, sequences, idempotency, and pagination
  rules as Channels; a Message sent by either route replays identically through the other. The DM
  route always requires the recipient to be active; the active participant can continue posting in
  an existing DM through the Conversation route when the other participant is deactivated.
- **Participant-only access:** `checkConversationAccess` in
  `src/worker/domain/conversation-access.ts` is the single Conversation access boundary for
  Channels and DMs. DMs allow only their two fixed participants while both are active;
  non-participants, including Admins, receive the byte-identical `404 channel_not_found` response
  as an unknown Conversation for reads, sends, edits, and deletes. Even an Admin who is a DM
  participant cannot edit or delete the other participant's Messages (`403 not_message_author`);
  DMs have no Admin moderation override. No emails appear in Message authors, DM
  summaries, or responses; Message bodies and client keys are never logged or echoed in errors.
  Non-participants cannot see the DM in `GET /api/conversations`, and `/dm/:conversationId` shows
  the same generic unavailable state for non-participants, Admins, and unknown IDs.
- **Deactivation:** a deactivated participant can no longer sign in or use an existing session
  (`401`), and cannot be messaged through the DM send route (`409 member_not_active`). The active
  participant keeps full readability, retained history, and the sidebar entry (with the
  deactivated counterpart's email-free display data), and may keep posting through the
  Conversation route. Reactivation restores the same DM pair and history; DMs and Messages are
  never deleted.
- **Sidebar and summaries:** `GET /api/conversations` returns joined Channels first (unchanged
  `#general`-first then slug order), then the acting Member's existing DMs newest-activity-first
  (ties broken by counterpart Handle, then Conversation ID). Each DM entry has `kind: "dm"`,
  `channel: null`, `dm: { "counterpart": { "id", "handle", "displayName", "avatar" } }`,
  `lastActivityAt` from the newest root Message, derived `unreadCount` (root Messages after the
  Member's read position excluding own Messages and Tombstones), and derived `unreadMentionCount`
  (root Mentions after the read position plus Reply Mentions after their Thread participant read
  position). A newly created DM starts with the creator at the first Message and the recipient
  unread. A DM appears only after its first Message; opening `/dm/new` or selecting a recipient
  creates nothing. Replies in a DM Thread and edits or deletes of DM Messages do not
  change `lastActivityAt` or DM order; the root's Thread metadata updates live instead, and a
  deleted DM Message leaves a Tombstone in place.
- **Client flow:** the sidebar adds a `Direct messages` section listing existing DMs with the
  counterpart's Avatar, display name, Handle, last-activity time, unread badge, and mention-count
  badge, plus a `New message` link to `/dm/new`. `/dm/new` renders the reusable `MemberPicker` (`To`, active Members only, excluding
  the acting Member), and selecting a recipient opens an empty compose view; the first send creates
  the DM, refreshes Conversations, and navigates to `/dm/:conversationId`. `/dm/:conversationId`
  shows the counterpart Avatar/display name/Handle header and the shared `ConversationTimeline`
  (optimistic pending/sent/failed states, same-key Retry, older-Message pagination, author-only
  inline edit/delete controls and Tombstones, empty/error states, access-loss handling, sidebar
  refresh, the read-state auto-marking described under
  [Read state and unread counts](#read-state-and-unread-counts), and the inline Thread panel opened
  from a root); DMs have no Members panel, leave control, or Admin moderation controls. In a DM,
  only the two active participants can be mentioned — a non-participant Handle stays plain text —
  and composer Handle autocomplete offers only the participants (recipient and self for a new DM).
  The other participant's sidebar gains the DM live from `conversation.updated` and
  `message.created` events (their open `/dm/:conversationId` route also resolves once the event
  arrives), with the next Conversations refresh or reload authoritative if an event is missed; see
  [Realtime WebSocket events and reconnect](#realtime-websocket-events-and-reconnect).

### Group DMs

A group DM has 3 to 9 participants and is a DM in every other way: `conversations.kind` is `'dm'`, and it
has the same access rules, Threads, read state, and notifications.

- **Sending (`POST /api/group-dms/messages`):**
  - The body is `{ "recipientUserIds", "body", "clientMessageId", "attachmentIds" }`, with 2 to 8 distinct
    IDs, without the sender's own. It shares the rate limit and the errors of the DM route: `404
    member_not_found`, and `409 member_not_active` if any of them is deactivated.
  - The same people always get the same group, in whatever order they are given. Later Messages can also go
    through the Conversation route.
- **Participants never change.** Nobody can be added or leave, so nobody gets to see what was said before
  them. Triggers in the database refuse a change.
- **Access:** everyone else, Admins included, gets the same `404 channel_not_found` as for an unknown
  Conversation, and the group is absent from their lists, Search, Mentions, live events, and alerts. The
  access rules for every DM read one view, `dm_participants`, which joins the pairs of `dm_conversations`
  with the people of `group_dm_participants` (Migration 35).
- **Deactivation:** the others can carry on as long as one other participant is active. After that, posting
  is refused with `409 dm_participant_not_active`, as in a DM between two.
- **Summary:** `dm` is `{ "counterpart": null, "group": [person, …] }`, with everyone except the acting
  Member, ordered by Handle.
- **Alerts:** every Message alerts the others unless they muted the group. The title is the author's name
  with "(group)" after it.
- **Web app:** a group is named after the people in `group`. Its header has a button that lists them.
- `test/unit/group-dm.test.ts`, `test/integration/group-dms.test.ts`, and
  `test/browser/group-dms.spec.ts` cover them.

## Attachments

A Member can attach up to 10 files per Message, each up to 25 MB, in Channels and DMs, on root
Messages and Replies. Attachment bytes live in workerd's local R2 bucket through the `FILES`
binding under `<data-dir>/r2/`; metadata lives in the Workspace DO's SQLite database. No file bytes
are stored in SQLite, and there are no public or presigned URLs. Ticket 13 adds migration **8**
(`attachments` and `attachment_cleanup`), ticket 14 adds migration **9** (`message_reactions`),
ticket 15 adds migration **10** (`conversation_read_positions` and `thread_participants`),
ticket 16 adds migration **11** (`message_mentions`), and ticket 17 adds migration **12**
(`message_mentions_user_created_idx` and mention-participant backfill), all listed under
**Migrations** in [Runtime configuration and routing](#runtime-configuration-and-routing); the
next migration number is **13**.

- **Upload (`POST /api/attachments`):** requires an active session, a same-origin `Origin`, a
  `Content-Length` header, `X-Confab-Filename` (UTF-8 percent-encoded original filename via
  `encodeURIComponent`), and `Content-Type` (the file media type; omitted/blank defaults to
  `application/octet-stream`, malformed values are rejected). The request body is the raw file
  stream: the Worker checks the declared length against 25 MB before reading, then pipes the
  stream through a counting `TransformStream` into a `FixedLengthStream` into `R2.put` while
  creating pending metadata first. The whole file is never buffered in memory; a short stream
  fails the fixed-length write; an interrupted or failed upload discards the pending metadata and
  queues the object key for cleanup. Over-25-MB declared uploads return `413 attachment_too_large`;
  empty (`Content-Length: 0`) returns `400 empty_attachment`; missing/invalid length or incomplete
  streams return `400 invalid_upload`; missing, malformed, control-character, path-separator, or
  overlong filenames return `400 invalid_filename`; malformed media types return
  `400 invalid_content_type`; unauthenticated calls return `401` and missing/foreign `Origin` calls
  return `403 origin_not_allowed` checked before authentication. Arbitrary file types are accepted.
  The response is `201 { "attachment": { "id", "filename", "contentType", "byteSize" }, "expiresAt" }`;
  Attachment IDs are opaque `att_…` values and R2 object keys are separate opaque `obj_…` values, so
  neither is derived from the filename. Filenames, bodies, and bytes are never logged.
  Uploads use the existing active-session and same-origin protections and are not separately
  throttled in v1 (the spec defines rate limits only for setup, credential, and token endpoints).
- **What a camera adds:** before the upload, the browser takes the place, time, and camera out of
  JPEG, PNG, WebP, HEIC, AVIF, MP4, and MOV files (`src/web/camera-details.ts`), without compressing
  them again. It keeps the color profile and how a photo is turned. Tracks of a video
  that hold data and no picture or sound go too. Subtitles stay, and some drones write their route
  there. So does data in a video that is saved in fragments (`moof`). The server stores what it gets, so files from bots and scripts, and damaged ones, keep everything.
- **Previews of photos:** before a still PNG, JPEG, or WebP photo of more than 100 KB is sent, the browser makes a preview
  that fits into 800 by 560 pixels (`src/web/photo-preview.ts`), as WebP, or as JPEG or PNG where it can't write that.
  Conversations show it, and the lightbox and the download use the file. When making or uploading it fails or takes over
  10 seconds, the photo is sent without one, and is shown itself. That also goes for older photos and those from bots.
- **Pending state and ownership:** an upload is a pending Attachment owned by the uploader. Pending
  Attachments are invisible to other Members, appear in no Message or realtime event, and cannot be
  downloaded (even by their uploader). They expire 24 hours after upload by default
  (`ATTACHMENT_PENDING_TTL_SECONDS`, deployment default `86400`). Claiming checks ownership first:
  unknown IDs, other Members' IDs, and malformed IDs produce one generic "unavailable" error;
  the uploader's own already-attached ID reports "already attached"; the uploader's own past-TTL
  pending ID reports "expired".
- **Claiming on send:** root, Reply, and DM sends accept an ordered `attachmentIds` list of 0–10
  unique pending IDs in the same JSON body as `body` and `clientMessageId`. All referenced
  Attachments are validated before any write and then linked to the new Message (with their 0–9
  display positions) inside the same Workspace DO transaction as the sequence assignment and
  Message insert; any claim failure commits nothing (including no DM Conversation on a DM first
  send). Concurrent sends racing for the same pending Attachment serialize in the DO: exactly one
  Message wins and the other receives the already-claimed `422`. A Message may be text-only,
  Attachment-only (`body: ""`), or both; a whitespace-only body is canonicalized to `""` when at
  least one Attachment is present, while a text-only send still rejects empty/whitespace bodies.
  Repository-level triggers enforce the 10-per-Message cap, live same-Conversation targets, and
  claim-only updates; Attachment metadata, object keys, original filenames, content types, byte
  sizes, and creation/expiry times are immutable after upload.
- **Message DTO and idempotency:** every Message read path (main timelines, Thread roots,
  Replies, DM reads, edit/delete responses, and realtime events) carries
  `attachments: [{ id, filename, contentType, byteSize }]` in display order; Tombstones always
  expose `attachments: []`. Idempotent replay compatibility covers the ordered Attachment list:
  the same author, key, target, canonical body, root, and ordered IDs returns the original Message
  with `200` and does not re-claim; reusing the key with a different body, Attachment set, or
  Attachment order is `409 client_message_id_conflict` and claims nothing. A failed send can be
  retried with the same key and IDs without duplicating the Message.

### Videos

- **Playing:** every Attachment that is MP4, M4V, QuickTime (`.mov`), Ogg, or WebM video gets a player with the browser's own
  controls, which include full screen. On an iPhone it plays inside the Message. Only one video or sound plays at a time, and
  recording a Voice message pauses it.
- **Loading:** when the video comes on screen, the browser asks for enough to show the length and the first picture. How much
  that is, the browser decides. The box has one size, so nothing moves when a video loads.
- **When it can't be played:** the player says so and offers to try again, which goes on from the same place, and the
  download stays. This depends on the browser: iPhones set to "High Efficiency" record HEVC, which not every browser plays.
  Confab does not convert videos.
- **Serving:** as any other download, with `Content-Disposition: attachment` and the sandbox headers. `GET
  /api/attachments/:attachmentId` answers `Range`, and refuses a request for an upload as code, such as a script.

### Voice messages

A Voice message is an Attachment that was recorded in the app. Migration 50 adds `attachments.voice_duration_ms`.

- **Upload:** as any Attachment, with its length in milliseconds in `X-Confab-Voice-Duration`, from 1 to 300,000 (5 minutes).
  The media type must be playable audio. Anything else is `400 invalid_voice_duration`. The length comes from the
  recorder, because browsers don't write it into the file, so it is only as true as the uploader.
- **Everywhere else** its Attachment also has `voiceDurationMs`. Other files don't have that field.
- **Playing:** every Attachment of a playable audio type gets a player with position and speed (1×, 1.5×, 2×): AAC, FLAC,
  MP3, MP4, Ogg, WAV, and WebM. Nothing is loaded before somebody presses play, and only one plays at a time. When it can't be
  played, the player says so and offers to try again, and the download stays. Safari on an iPhone plays only from a server that answers `Range`, so
  `GET /api/attachments/:attachmentId` does. Each part passes the same access check as the whole file.
- **Recording:** the microphone button in the composer, where the browser can record: over HTTPS or on `localhost`. MP4 is
  used where the browser can record it, else WebM or Ogg. The recording ends after 5 minutes, or when the microphone goes away, and
  can be played before it is sent. Opening another Conversation, or losing the composer because the Channel is archived, throws it away.
- **Header:** `Permissions-Policy` allows the microphone to Confab's own pages only. The browser still asks the person.
- An alert for one without text says "Sent a voice message".
- **Edits and deletes:** edits overwrite only `body`; Attachments cannot be added, removed, or
  reordered through `PATCH` (`attachmentIds` and all other fields are rejected per-field). An
  attachment-bearing Message may be edited to an empty/whitespace body (stored as `""`); a
  text-only Message still rejects empty edits with `422 validation_failed` (`fields.body`).
  Tombstones reject edits, deletes, Replies, claims, and reactions; deletion removes Attachment
  metadata in the same transaction and queues the R2 object keys for deletion, attempts the object
  deletes immediately after commit, and retries any failed delete via the maintenance alarm.
  Deleted or pending-claimed Attachments can never be downloaded.
- **Pending expiry, cleanup, and alarms:** the Workspace DO schedules a Durable Object alarm on the
  configured maintenance cadence (`ATTACHMENT_CLEANUP_SWEEP_SECONDS`, default `60`) whenever
  pending Attachments or queued R2 cleanup work exist. Each sweep removes metadata for pending
  Attachments past `expires_at`, adds their object keys to `attachment_cleanup` in the same SQL
  transaction, deletes queued R2 objects, removes queue rows only for successful deletes, and
  reschedules itself while work remains. A failed R2 delete therefore stays queued and is retried
  on the next sweep (within one sweep interval, never waiting for the 24-hour pending TTL); the
  same pattern covers discarded failed uploads and deletion cleanup. The DO also ensures an alarm
  exists on startup for any persisted work. Sweeps never touch `attached` Attachments, so claimed
  files never expire. Integration tests exercise expiry/cleanup through the real alarm with short
  configured TTL/sweep values; the deterministic delete-retry seam
  (`deleteQueuedAttachmentObjects`) is unit-tested for failed-R2 retry semantics.
- **Download (`GET /api/attachments/:attachmentId`):** requires an active session and current
  access to the Attachment's Conversation (Channel membership or fixed DM participation; Admins
  receive no override). Pending, expired, deleted, unknown, malformed, and inaccessible
  Attachments all return the same byte-identical `404 attachment_not_found`; leaving or being
  removed from a Channel, losing DM participation, or Membership deactivation denies immediately.
  Responses stream the exact bytes from R2 with the stored media type, original filename (ASCII
  fallback plus RFC 5987 `filename*`), `Content-Length`, `X-Content-Type-Options: nosniff`,
  `Cache-Control: private, no-store`, and `Content-Security-Policy: default-src 'none'; sandbox`.
  Only PNG, JPEG, GIF, and WebP are served with `Content-Disposition: inline`; all other types —
  including SVG and HTML — are `attachment` downloads. No public URL, presigned link, R2 object
  key, uploader ID, or path is exposed. Non-GET methods return `405`.
- **Realtime:** no new event type is needed. `message.created`, `message.updated`, and
  `message.deleted` carry the canonical Message DTO including `attachments` (empty on Tombstones),
  and existing access-checked fanout means non-members and non-participant Admins never receive
  Attachment IDs or metadata; an Attachment-only Message appears in event payloads exactly as it
  does over HTTP. Reconnecting clients re-fetch history and recover Attachment metadata with the
  Message; no Attachment bytes, object keys, or URLs are ever pushed over the WebSocket.
- **Web client:** the shared Channel/DM composer and Thread Reply composer offer an `Attach files`
  picker (multiple files, arbitrary types). Files are validated client-side before upload against
  the 10-file, 25 MB, empty-file, and filename rules; each file uploads independently through
  `XMLHttpRequest` with real progress, can be retried after a failure, and can be removed (aborting
  an in-flight upload) before sending. Send is disabled while uploads are in flight or failed; an
  Attachment-only draft with no text is sendable, and optimistic Message entries retain their
  Attachment metadata so same-key Retry re-sends the same IDs. Sent Messages render error/loading
  states for inline previews of safe raster images and download cards showing filename, content
  type, and size for other files (audio and video get [players](#videos)); preview failures fall back to a download card. Unsent/pending
  local entries show non-clickable cards. Thread roots, Replies, and DM Messages use the same
  rendering, and deleted Messages show neither previews nor cards.
- **Operations and health:** local R2 bytes and Workspace SQLite state live together under the same
  `/data` volume, so backups and restores must copy the whole directory; restoring only SQLite
  loses Attachment bytes and restoring only R2 loses metadata, and the pinned workerd version,
  Worker name, and R2 binding name must remain stable. `/api/health` reports the Worker, Workspace
  DO, SQLite storage, and R2 `files` checks; the `files` check is a cheap non-mutating `head` of a
  sentinel key (`_health/probe`) that is never created, so Caddy's active checks detect an
  unavailable object store without writing data. Storage policy, limits, validation, object keys,
  metadata, expiry, and the cleanup queue live in `src/shared/attachments.ts` and
  `src/worker/domain/attachments.ts`/`attachment-cleanup.ts`; only the Worker streaming routes
  (`src/worker/routes/attachments.ts`: `put`, `get`, and the DO-unreachable `delete` fallback) and
  the Workspace DO (`src/worker/workspace.ts`: maintenance `delete` and the health `head` probe)
  touch the R2 binding (see the ADR-0005 addendum). Caddy's `request_body` limit is 30 MB (25 MB
  file plus protocol headroom) and request/response headers are stripped from Caddy logs;
  application logs keep only safe request metadata (including the opaque Attachment ID in the
  download path) and a safe retry notice when R2 cleanup fails.

## Realtime WebSocket events and reconnect

Connected clients receive live Message and Conversation updates without polling. The browser opens one
authenticated WebSocket per tab to the same origin, the Workspace Durable Object fans events out
after commits, and reconnecting clients re-fetch authoritative state over HTTP; there is no event
replay log and mutations remain HTTP-only.

- **Endpoint and upgrade checks (`GET /ws`):** same-origin only, authenticated by the existing
  session cookie (`__Host-confab_session` on HTTPS deployments, `confab_session` on plain HTTP). Non-GET methods return `405 method_not_allowed`; a non-upgrade request
  returns `426 upgrade_required`; the `Origin` must serialize exactly `APP_URL`, otherwise
  `403 origin_not_allowed` is returned before authentication; missing, malformed, expired, revoked,
  or deactivated session cookies return `401 unauthenticated`. Every rejection is the standard
  structured JSON error with `cache-control: no-store`, and no CORS headers are ever sent. The Worker
  validates before contacting the DO, forwards the authenticated upgrade to the Workspace DO (the
  same `WORKSPACE_INSTANCE_NAME` instance used for all state), and the DO re-validates Origin,
  method, and the session cookie itself before accepting, so a session revoked between the checks
  cannot upgrade and client-supplied identity headers are never trusted.
- **Hub mechanism:** the Workspace DO accepts each upgrade with `ctx.acceptWebSocket` (the
  hibernatable WebSocket API) and tags the socket with `user:<userId>` and `session:<sessionId>`;
  there is no in-memory socket registry and no new env binding; ticket 10's sockets, ticket 11's
  Threads, ticket 12's edit/delete fanout, ticket 13's Attachments, ticket 14's Reactions, ticket
  15's read state, and ticket 16's Mentions need no persistence beyond migrations 7
  (`thread_version`), 8 (`attachments` and `attachment_cleanup`), 9 (`messages.reactions_version`
  and `message_reactions`), 10 (`conversation_read_positions` and `thread_participants`), and 11
  (`message_mentions`) and 12 (`message_mentions_user_created_idx` and the mention-participant
  backfill; the next migration number is **13**). Sockets survive DO
  hibernation/eviction, and fanout and
  revocation read identity back from the tags. Client frames are ignored (server-push only; a
  malformed or injected frame cannot mutate state or echo events), mutations remain HTTP, and the
  server sends no replay of past events on connect or reconnect.
- **Nothing is missed on opening:** a tab's first WebSocket hands back the `mark` of its
  `GET /api/opening` answer (`/ws?opened=<mark>`). If anything was announced to that Member since,
  or the server can't tell (it restarted, or the mark is too old), the first frame is
  `opening.outdated` with an empty payload, and the web app refreshes as after a reconnect. The DO
  checks this right after it accepts the socket, so each change is either found there or
  delivered live. It keeps the recent announcements in memory only (`src/worker/realtime/recent-changes.ts`),
  and a mark says nothing about activity the Member can't see. A connection without a mark gets no such frame.
- **Event envelope:** every frame is JSON `{ "type": "<event type>", "payload": { … } }`. The
  envelope is extensible: known types are `message.created`, `message.updated`, `message.deleted`,
  `reaction.updated`, `link-preview.updated`, `poll.updated`, `conversation.updated`, `channel-members.updated`, `read-state.updated`,
  `user.updated`, `presence.snapshot`, `presence.updated`, `presence.changed`, `pin.updated`, `project.updated`,
  `task.updated`, `whiteboard.updated`, `note.updated`, `notification-preference.updated`, `favorite.updated`,
  `admin-reset.updated`, `two-factor.updated`, `later.updated`, `scheduled-messages.updated`, `alert-settings.updated`, `custom-emoji.added`, `custom-emoji.removed`, `opening.outdated`, and `session.revoked`; ticket 17
  fills the reserved Mention counts and adds targeted Mention/participation read-state updates
  (Mention data already rides the Message payloads below).
  Ticket 13 adds no new event type: every Message payload carries the canonical Message DTO
  including `attachments` (ordered `{ id, filename, contentType, byteSize }`; `[]` on Tombstones),
  and Attachment-only Messages arrive exactly like text Messages. Ticket 16 likewise adds no new
  event type: every Message payload includes `mentions` (structured direct Mentions; `[]` on
  Tombstones), and edits carry the reconciled list on `message.updated`. Clients ignore unknown or
  malformed frames.
  Events are best-effort after commit, have no replay log, and may arrive before or after the HTTP
  response for the same mutation. Clients reconcile by Message ID, client idempotency key,
  sequence, `editedAt`/`deletedAt`, Thread `version`, Reaction `reactionsVersion`, and read-state
  `(latestSequence, readSequence)` ordering, and ignore stale, duplicate, or unknown-Conversation
  events. The strict parser validates each known payload's routing, Message/Thread consistency,
  viewer-specific Thread flag consistency (`unreadReplyCount > 0` requires participation; Replies
  are `false`/`0`), Reaction summary shape (including rejecting email-bearing or malformed reactor
  references), Mention reference list (including rejecting email-bearing/extra fields, uppercase or
  reserved Handles, duplicate references, and Tombstones carrying Mentions), and read-state
  ordering (participant states require an in-range `readSequence`; non-participants require
  `null`/`0`) and ignores malformed frames.
- **`user.updated`:** broadcast to all active Workspace sockets after a Member updates their
  Display name (`PATCH /api/auth/me`) or uploads/removes an Avatar (`PUT`/`DELETE
  /api/auth/me/avatar`). Carries strictly the four public email-free directory fields
  (`{ "type": "user.updated", "payload": { "user": { "id", "handle", "displayName", "avatar": { "initials", "color", "imageUrl" } } } }`)
  so connected tabs project updated Display names and Avatars live onto Messages, Threads, sidebar
  DMs, Mentions, Reactions, and Admin tables without exposing emails or Membership metadata.
- **`message.created`:** emitted when a root Message or Reply is created in a Channel or DM through
  `POST /api/conversations/:conversationId/messages`, `POST /api/dm/:recipientUserId/messages`
  (including a DM's first Message), or `POST /api/conversations/:conversationId/threads/:rootMessageId/replies`.
  The payload carries the canonical Message plus top-level routing and reconciliation fields,
  including `rootThread`. For a root Message, `rootMessageId` and `rootThread` are `null` and the
  root's own `thread` metadata is on `message.thread`; for a Reply, `rootMessageId` names the root,
  `message.thread` is `null`, `message.rootMessageId` is set, and `rootThread` carries the root's
  updated Thread summary (`replyCount`, `lastReplyAt`, `lastReplyAuthor`, `version`):

  ```json
  {
    "type": "message.created",
    "payload": {
      "conversationId": "cnv_…",
      "sequence": 4,
      "clientMessageId": "…",
      "rootMessageId": null,
      "message": { "id": "msg_…", "conversationId": "cnv_…", "sequence": 4, "author": { "id": "usr_…", "handle": "ada", "displayName": "Ada", "avatar": { "initials": "AL", "color": "#0369a1" } }, "body": "…", "attachments": [], "mentions": [], "clientMessageId": "…", "rootMessageId": null, "thread": { "replyCount": 0, "lastReplyAt": null, "lastReplyAuthor": null, "version": 0 }, "reactions": [], "reactionsVersion": 0, "threadParticipant": true, "unreadReplyCount": 0, "createdAt": "…", "editedAt": null, "deletedAt": null },
      "rootThread": null
    }
  }
  ```

  A Reply event has `"rootMessageId": "msg_root…"`, `"message.rootMessageId": "msg_root…"`,
  `"message.thread": null`, and a `rootThread` such as:

  ```json
  {
    "type": "message.created",
    "payload": {
      "conversationId": "cnv_…",
      "sequence": 5,
      "clientMessageId": "…",
      "rootMessageId": "msg_root…",
      "message": { "id": "msg_reply…", "conversationId": "cnv_…", "sequence": 5, "author": { "id": "usr_…", "handle": "bob", "displayName": "Bob", "avatar": { "initials": "BO", "color": "#0f766e" } }, "body": "…", "attachments": [], "mentions": [], "clientMessageId": "…", "rootMessageId": "msg_root…", "thread": null, "reactions": [], "reactionsVersion": 0, "threadParticipant": false, "unreadReplyCount": 0, "createdAt": "…", "editedAt": null, "deletedAt": null },
      "rootThread": { "replyCount": 1, "lastReplyAt": "…", "lastReplyAuthor": { "id": "usr_…", "handle": "bob", "displayName": "Bob", "avatar": { "initials": "BO", "color": "#0f766e" } }, "version": 1 }
    }
  }
  ```

  `message` is recomputed per receiving User inside the fanout transaction: viewer-specific
  `threadParticipant`/`unreadReplyCount` and the root/Reply fields are correct for that socket's
  Member, while `rootThread` stays the shared versioned summary. Within one DO transaction at
  fanout time the event is sent only to sockets whose session and Membership are still active and
  whose User currently has Conversation access (`checkConversationAccess`: Channel membership, or a
  fixed DM participant). The sender's own sockets receive it too so every tab reconciles;
  non-members, non-participants, Admins without access, removed Members, deactivated Members, and
  revoked sessions receive nothing (stale or unauthorized sockets are closed instead). An idempotent replay returns the original Message over
  HTTP and does not emit a second `message.created`. Reply events go to all sockets of current
  Conversation members (the same access re-check as root Messages); non-members, DM
  non-participants, and non-member Admins receive nothing. Reply events carry `rootThread`; the
  same routing pattern is reused by `message.updated` and `message.deleted`.
- **`message.updated`:** emitted when a Message is edited through `PATCH /api/messages/:messageId`
  (after the edit commits; rejected edits emit nothing). The payload mirrors `message.created`
  without the top-level `clientMessageId` (the Message still carries its own): `{ conversationId,
  sequence, rootMessageId, message, rootThread }`. `message` is the canonical edited Message with
  `editedAt` set and unchanged id, sequence, author, and Thread relation. For an edited root,
  `rootMessageId` and `rootThread` are `null` and `message.thread` carries current Thread metadata;
  for an edited Reply, `rootMessageId`/`message.rootMessageId` name the root, `message.thread` is
  `null`, and `rootThread` is the root's current summary. Fanout uses the same per-socket
  session/Membership/Conversation re-authorization as `message.created`, so only sockets of
  current Conversation members receive it; edits never change reply counts or `lastActivityAt`,
  and the strict parser rejects payloads whose routing contradicts the Message or that are not
  edited non-Tombstones. Ticket 14's `reactions` and `reactionsVersion` and ticket 15's
  `threadParticipant`/`unreadReplyCount` are viewer-specific, so edit fanout recomputes the
  canonical Message for each receiving User inside the fanout transaction (`reactedByMe` and the
  root's participation/unread fields are always correct for that socket's Member; the acting
  author's HTTP response carries their own perspective). Ticket 16 adds reconciled `mentions` to
  the edited Message in the same payload (the strict parser still rejects Tombstones and unedited
  Messages).
- **`message.deleted`:** emitted when a Message is Tombstoned through
  `DELETE /api/messages/:messageId` (after commit; already-deleted Messages return `409` and emit
  nothing). The payload has the same keys as `message.updated`: `{ conversationId, sequence,
  rootMessageId, message, rootThread }`, where `message` is the canonical content-free Tombstone
  (`body: ""`, `deletedAt` set, identity/sequence/Thread relation preserved). Deleting a Reply
  carries the root's updated `rootThread` (reply count and last-reply metadata can decrease;
  `version` increments), and deleting a root keeps its Thread with `rootThread: null` and the
  current summary on `message.thread`. Fanout goes only to sockets whose User currently has
  Conversation access — including when an Admin deletes a public-Channel Message without being a
  member (current members receive the Tombstone; the non-member Admin's own socket does not).
  Reconnect recovery relies on HTTP re-fetch; no edited or deleted event is replayed on reconnect,
  and the strict parser rejects payloads with a non-empty body, missing `deletedAt`, a Tombstone
  that still carries Attachments, Reactions, or Mentions, or inconsistent routing. A Tombstoned
  Reply event looks like:

  ```json
  {
    "type": "message.deleted",
    "payload": {
      "conversationId": "cnv_…",
      "sequence": 5,
      "rootMessageId": "msg_root…",
      "message": { "id": "msg_reply…", "conversationId": "cnv_…", "sequence": 5, "author": { "id": "usr_…", "handle": "bob", "displayName": "Bob", "avatar": { "initials": "BO", "color": "#0f766e" } }, "body": "", "attachments": [], "mentions": [], "clientMessageId": "…", "rootMessageId": "msg_root…", "thread": null, "reactions": [], "reactionsVersion": 1, "threadParticipant": false, "unreadReplyCount": 0, "createdAt": "…", "editedAt": null, "deletedAt": "…" },
      "rootThread": { "replyCount": 0, "lastReplyAt": null, "lastReplyAuthor": null, "version": 2 }
    }
  }
  ```

  A Tombstone's content is viewer-neutral: its `body` is `""`, its `attachments` and `mentions` are
  cleared to `[]` and its `reactions` are cleared to `[]` inside the same deletion transaction, and
  `reactionsVersion` keeps the Message's last revision. A Reply Tombstone's
  `threadParticipant`/`unreadReplyCount` are always `false`/`0`; a root Tombstone keeps
  viewer-specific participation and unread Reply fields (`unreadReplyCount` may be non-zero because
  existing Replies remain readable), so deletion fanout recomputes `message` per receiving User
  (multiple tabs of one User share one payload). The strict parser rejects a `message.deleted` event
  whose Tombstone still carries Attachments, Reactions, or Mentions.
- **`reaction.updated`:** emitted after a changed Reaction add
  (`POST /api/messages/:messageId/reactions`) or own-Reaction remove
  (`DELETE /api/messages/:messageId/reactions/:emoji`) commits. The payload is
  `{ conversationId, messageId, sequence, rootMessageId, message }`: `message` is the canonical
  Message (root or Reply) with the receiving Member's updated Reaction summary, and the top-level
  routing fields mirror it so main timelines and Thread panels can find the Message without
  guessing. Because `reactedByMe` is viewer-specific, fanout builds one payload per receiving User
  inside the re-authorized fanout transaction (all tabs of one User share it); non-members,
  DM non-participants, Admins without access, removed/deactivated Members, and revoked sessions
  receive nothing. The Message is re-read after commit: if it no longer exists or has become a
  Tombstone, nothing is sent, so a stale Reaction can never resurrect Reactions on a deleted
  Message. Idempotent add/remove no-ops emit no event; there is no replay log; a delete emits only
  `message.deleted`; a `reaction.updated` Message is always live (non-Tombstone). Reactions never
  change a Message's sequence, content, author, Thread metadata, `mentions`, or `lastActivityAt`. A Reply
  Reaction event carries `rootMessageId`/`message.rootMessageId` naming the root and
  `message.thread: null`; main timelines ignore it (Replies stay in the Thread panel) while the
  open Thread panel updates the matching Reply. Example:

  ```json
  {
    "type": "reaction.updated",
    "payload": {
      "conversationId": "cnv_…",
      "messageId": "msg_…",
      "sequence": 4,
      "rootMessageId": null,
      "message": { "id": "msg_…", "conversationId": "cnv_…", "sequence": 4, "author": { "id": "usr_…", "handle": "ada", "displayName": "Ada", "avatar": { "initials": "AL", "color": "#0369a1" } }, "body": "…", "attachments": [], "mentions": [], "clientMessageId": "…", "rootMessageId": null, "thread": { "replyCount": 0, "lastReplyAt": null, "lastReplyAuthor": null, "version": 0 }, "reactions": [{ "emoji": "😀", "count": 1, "reactors": [{ "id": "usr_…", "handle": "bob", "displayName": "Bob", "avatar": { "initials": "BO", "color": "#0f766e" } }], "reactedByMe": false }], "reactionsVersion": 1, "threadParticipant": true, "unreadReplyCount": 0, "createdAt": "…", "editedAt": null, "deletedAt": null }
    }
  }
  ```

  The strict parser requires the routing fields to agree with `message` and rejects Tombstones,
  malformed or non-emoji Reaction groups, mismatched counts, duplicate reactors/groups,
  email-bearing reactor references, and malformed Mention lists.
- **`read-state.updated`:** sent **only** to the affected User's own connections (every tab of that
  Member; never another User's sockets) when their derived read state changes or their explicit read
  request succeeds. Emitted cases:
  - an explicit `POST /api/conversations/:conversationId/read` delivers the requesting Member's
    updated Conversation read state to all of their tabs (including safe no-op older submissions);
    an explicit Thread read delivers the updated Thread read state for a participant (a
    non-participant no-op emits nothing); when that Thread read also clears Reply Mention unread
    from the Conversation's derived `unreadMentionCount`, the same frame carries both states;
  - creating a root Message delivers each other current Conversation member's updated Conversation
    read state (new frontier, unread count, and Mention count), excluding the author (the author is
    included only when a self-Mention changes their own count); deleting a root delivers the
    updated state to other current members and targeted Thread states to Members whose Mentions
    were removed;
  - creating a Reply delivers each other current Thread participant's updated Thread read state
    (new Thread frontier, unread Reply count, and Reply Mention count), excluding the author; when
    the Reply mentions Members, those Members also receive their updated Conversation read state
    (and newly mention-created participants are included as Thread participants); deleting a Reply
    delivers the updated state to other participants plus removed-Mention targets (including a
    non-participant state when participation was released) and targeted Conversation Mention counts
    to the Members whose Mentions were removed;
  - editing a Message whose Mentions changed delivers targeted Conversation and Thread read states
    only to the Members whose Mentions were added or removed (including non-participants when a
    mention-only participant was released); posts that do not change Mentions emit only their
    Message event. Non-members, removed Members, excluded authors, and revoked/deactivated sockets
    receive nothing (stale or unauthorized sockets are closed), and no event exposes another
    Member's mention counts.

  The payload is `{ "conversationId", "conversationReadState": ConversationReadState | null,
  "threadReadState": ThreadReadState | null }` with at least one state non-null.
  `ConversationReadState` is `{ "conversationId", "readSequence", "latestSequence", "unreadCount",
  "unreadMentionCount" }`. `ThreadReadState` is `{ "conversationId", "rootMessageId", "participant",
  "readSequence", "latestSequence", "unreadReplyCount", "unreadMentionCount" }`; participants have a
  numeric `readSequence` capped at `latestSequence`, while non-participants have
  `readSequence: null` and `unreadReplyCount: 0`; Mention counts are derived from Mention rows and
  read positions (`unreadMentionCount` is `0` for non-participant Thread states). The
  payload carries no Message bodies or emails, so it is safe for multi-tab sync and sidebar/root
  indicator updates. Events are best-effort after commit with no replay log; clients order them by
  `(latestSequence, readSequence)` and ignore stale or duplicate states; a non-participant Thread
  state at a frontier not older than the known one clears a released mention-created participant's
  root indicator. Example of a Conversation
  read state:

  ```json
  { "type": "read-state.updated", "payload": { "conversationId": "cnv_…", "conversationReadState": { "conversationId": "cnv_…", "readSequence": 3, "latestSequence": 5, "unreadCount": 2, "unreadMentionCount": 0 }, "threadReadState": null } }
  ```

  and a Thread unread state:

  ```json
  { "type": "read-state.updated", "payload": { "conversationId": "cnv_…", "conversationReadState": null, "threadReadState": { "conversationId": "cnv_…", "rootMessageId": "msg_root…", "participant": true, "readSequence": 4, "latestSequence": 5, "unreadReplyCount": 1, "unreadMentionCount": 0 } } }
  ```

  and a combined Thread + Conversation state emitted when reading a Thread clears Reply Mention
  unread from the Conversation's derived count:

  ```json
  { "type": "read-state.updated", "payload": { "conversationId": "cnv_…", "conversationReadState": { "conversationId": "cnv_…", "readSequence": 2, "latestSequence": 5, "unreadCount": 1, "unreadMentionCount": 1 }, "threadReadState": { "conversationId": "cnv_…", "rootMessageId": "msg_root…", "participant": true, "readSequence": 5, "latestSequence": 5, "unreadReplyCount": 0, "unreadMentionCount": 0 } } }
  ```

- **`conversation.updated`:** carries each affected Member's own `ConversationSummary` (the same
  shape returned by `GET /api/conversations`, including per-participant `dm`,
  `lastActivityAt`, and derived `unreadCount`/`unreadMentionCount`; a newly created DM's recipient
  carries `unreadCount: 1`) with an explicit removal indication:

  ```json
  { "type": "conversation.updated", "payload": { "conversationId": "cnv_…", "conversation": { "id": "cnv_…", "kind": "dm", "channel": null, "dm": { "counterpart": { "id": "usr_…", "handle": "bob", "displayName": "Bob", "avatar": { "initials": "BO", "color": "#0369a1" } } }, "lastActivityAt": "…", "unreadCount": 0, "unreadMentionCount": 0 }, "removed": false } }
  ```

  A removal (`"conversation": null, "removed": true`) lets the Member drop the Conversation. Events
  go to all sockets of the affected active Member(s) only: every DM participant on DM creation
  (each receives their own counterpart summary), the creator's tabs on Channel creation, and the
  joining/leaving/added/removed Member on each Channel membership change. Idempotent joins, leaves,
  adds, and removes that change nothing emit nothing; unaffected Members receive no
  `conversation.updated`, and
  Channel creation is not broadcast as a global directory change. No emails appear in any event,
  and Message bodies or event frames are never written to logs.
- **`channel-members.updated`:** sent after commit to every socket of the Channel's current members
  when someone joins, leaves, is added, or is removed, when someone accepts an Invite (`#general`),
  and when a Member is deactivated or reactivated (every Channel this affects, including the private
  Channels that deactivation removes them from). A role change alone sends nothing. It carries only
  the Channel's id, never who changed:

  ```json
  { "type": "channel-members.updated", "payload": { "conversationId": "cnv_…" } }
  ```

  A tab with that Channel open fetches `GET /api/channels/:channelId/members` again. Events close
  together cause one fetch, and one that arrives during a fetch causes one more afterwards. Changes
  that change nothing emit nothing, non-members receive nothing (ADR-0003), including Admins and the
  Member who just left, was removed, or was deactivated, and no Message is posted.
- **Session and access revocation:** every socket is closed when its session is no longer valid:
  logout closes the current session's sockets; password change closes the User's other sessions'
  sockets while retaining the changing session; password reset and Membership deactivation close all
  of the User's sockets; signing in while presenting an existing session cookie rotates that session
  out and closes its sockets; accepting an invite while presenting an existing session cookie
  rotates that session out and closes its sockets too (a presented cookie that matches no active
  session revokes nothing and closes nothing). Deactivation and revocation also block reconnection
  because the next upgrade is `401` and the deactivated Member cannot sign in. Before closing, the
  server sends a best-effort `session.revoked` notice
  `{ "type": "session.revoked", "payload": { "reason": "session_revoked" | "membership_deactivated" } }`
  (no identity or secret material) so the UI can re-check auth and return to sign-in
  immediately. The close frame also carries an application close code and reason:
  - `4001 session_revoked` — logout, other-session password change, password reset, sign-in or
    invite-acceptance rotation, or a stale socket whose session is no longer active.
  - `4002 membership_deactivated` — Membership deactivation or a stale socket whose Membership is
    inactive.

  Fanout re-checks session and Membership state before every delivery, so a revoked or deactivated
  socket stops receiving events even before the close teardown completes. workerd's hibernatable
  WebSocket runtime may complete the server-initiated TCP close asynchronously (the close frame and
  `session.revoked` notice are immediate); clients treat the notice, close code, and the `401` from
  any auth re-check as authoritative, and the server immediately excludes those sockets from fanout.
- **Web client connection and reconnect:** `RealtimeProvider` in `src/web/realtime.tsx` is mounted
  with the authenticated shell and opens exactly one WebSocket per tab to `ws://` or `wss://` on the
  current origin (`/ws`), so it works through the Vite dev proxy, against workerd in tests, and
  through Caddy in production without configuration. It closes cleanly on sign-out and unmount. A
  dropped connection or failed handshake retries with bounded exponential backoff and ±25% jitter
  (500 ms base, 10 s cap, attempt counter reset on open, 10 s handshake timeout), and a subtle
  `Reconnecting…` status appears in the shell header while retrying. A revocation close or
  `session.revoked` notice immediately re-checks `GET /api/auth/me`: a revoked or deactivated session
  returns the tab to `/signin`, while a transient failure keeps retrying. On every successful
  reconnect the provider re-fetches auth state (which also rolls the 30-day session cookie), updates
  the session, and increments `reconnectCount`; the shell then re-fetches Conversation summaries
  (restoring authoritative unread badges) and the active timeline re-fetches its newest root page
  (rebuilding viewer root indicators), and an open Thread panel re-fetches its newest Thread page
  (root + newest Replies + `threadState`); read positions are server-side, so they survive
  reconnects, tab closes, and restarts, and missed `read-state.updated` events are reconciled by
  these fetches rather than replayed. A mounted Mentions view also subscribes to the same signal
  and re-fetches its newest page on reconnect (and on Mention-affecting Message events).
- **Live UI integration:** the shell applies `conversation.updated` directly to the sidebar
  (add/replace/reorder/remove using the per-User summary and the same ordering as
  `GET /api/conversations`), updates `lastActivityAt` and DM ordering from `message.created`, and
  falls back to `refreshConversations` when the sidebar is not yet loaded or an event names an
  unknown Conversation; events that arrive while a sidebar fetch is in flight are replayed on top
  of the fetched result, and a latest-request guard keeps older fetches from overwriting newer
  state. `ConversationTimeline` subscribes for the active Conversation: a matching
  root `message.created` reconciles with optimistic pending/failed entries and fetched pages by
  Message ID and client idempotency key (never duplicating an HTTP response plus WS event);
  `message.updated` and `message.deleted` reconcile edited roots and root Tombstones in place
  (content is merged conservatively: Tombstones are terminal and older edits never overwrite newer
  ones, while stale fetches cannot resurrect a deleted Message). A Reply `message.created`,
  `message.updated`, or `message.deleted` updates the matching root's `thread` metadata by
  `version` from `rootThread` (never adding a Reply to the main timeline; deleting a Reply can
  lower the read count), a detected Conversation sequence gap or reconnect re-fetches the newest
  root page, and a `conversation.updated` removal reports access loss so Channel views move to
  their join affordance or generic denied state. Because Replies
  consume the shared Conversation sequence, root sequences are not contiguous; gap detection uses
  the observed Conversation frontier (`latestSequence` from the newest page plus every observed
  event, roots and Replies alike) instead of `newestRoot + 1`. A detected gap resyncs the loaded
  window to the newest page so no hole is displayed while optimistic entries survive; a stale
  partial page older than newer live entries asks for a follow-up newest-page fetch.
  `ThreadPanel` subscribes to the same stream for its root's Replies: matching Reply events
  reconcile by Message ID and client idempotency key (optimistic replies included); Reply edits
  update body/`editedAt` in place, Reply Tombstones remain as content-free placeholders, and
  `rootThread` updates the panel header, last-reply metadata, and the main timeline's root
  metadata by version. Root edits and root Tombstones update the panel's root (and close the
  Reply composer when the root is deleted); a reconnect or sequence gap re-fetches the newest
  Thread page. Root metadata learned by the panel is version-merged into the main timeline
  (including roots loaded after the event), and root content changes made in the panel are
  reported back immediately. Optimistic sends, same-key Retry, pagination, loading/empty/error
  states, and scroll behavior are preserved. Ticket 14 adds Reaction handling to both
  subscriptions: a `reaction.updated` event for a loaded root reconciles the viewer-specific
  summary in place by `reactionsVersion` (never entering the main timeline as a new Message);
  Reply Reaction events update the open Thread panel's matching Reply and report root changes back
  to the main timeline; Reaction events for a root or Reply newer than the observed frontier
  trigger a re-fetch, and the same Conversation-frontier gap rules apply; a `409 message_deleted`
  response to a Reaction re-fetches so the Tombstone replaces the Message and its controls vanish.
  Reaction summaries are merged independently of content and Thread metadata (higher
  `reactionsVersion` wins; incoming wins ties), so stale fetches and late events never regress a
  newer summary, and a Tombstone is terminal with `reactions: []`. Ticket 15 adds read-state
  handling to both subscriptions and the shell: the sidebar shows per-Conversation unread badges
  from `GET /api/conversations` and applies `read-state.updated` / read responses to
  `unreadCount`/`unreadMentionCount` immediately (driving per-Conversation unread and mention-count
  badges plus the Mentions navigation total); when a Conversation is open and the page is visible, a visibility-gated, debounced,
  monotonic read marker advances the Conversation read position to the newest loaded root Message
  (explicit `sequence`, safe no-op when already read, retry on the next trigger after failure), and
  on load, live Messages while visible, `focus`, or visibility return; a `read-state.updated` event
  for a new root or root Tombstone updates the badge live for other tabs and non-open views. Root
  Messages in the main timeline render a `1 unread reply`/`N unread replies` indicator for Thread
  participants only, driven by the viewer-specific fields and a small read-state overlay merged by
  `(latestSequence, readSequence)` (so `ThreadSummary` stays shared and version-ordered); opening a
  Thread while visible marks its Replies read, clears the indicator in every tab, and keeps new
  Replies read as they arrive while the panel is visible. Hidden tabs and non-open views never mark
  read. Optimistic sends, pagination, Thread panel state, Attachments, Reactions, edits, deletes,
  and reconnect behaviour are preserved. Multiple tabs share the session, stay consistent through
  events and re-fetching (including read-state updates from another tab), and return to sign-in
  together when one tab signs out or the Membership is deactivated. Ticket 17 adds live Mentions
  handling: the shell renders per-Conversation mention counts and the Mentions navigation total
  from the same sidebar summaries; `MentionsPage` reloads its newest page on Mention-affecting
  `message.created`/`message.updated`/`message.deleted` events, Reaction updates for loaded
  Mentions, access-loss events, and reconnect; applies `read-state.updated` (including combined
  Thread + Conversation frames) to loaded items monotonically (unread → read only); and
  `?thread=<rootMessageId>` deep links open the Thread panel from client navigation or fresh
  loads. `applyThreadReadStateToViewerStates` also accepts an authoritative non-participant Thread
  state at a frontier not older than the known one, clearing a released mention-created
  participant's root indicator live while a later re-Mention restores participation.

## Password-reset links and flow

Admins start password resets for active Members. With outbound email on, the link is emailed to the
Member and the Admin never sees it (ADR-0013); with email off, the Admin gets the link and delivers it
out of band. With email on, a Member can also request a link for themself from the sign-in page (see
"Self-service reset by email" below). There is no self-service signup.

- **Creating a reset link:** `POST /api/admin/members/:userId/password-resets` (Admin plus
  same-origin `Origin`, sharing the per-Admin member-mutation throttle) creates a single-use link
  that expires after 7 days for an active Member. With email off the response is `201 { "reset": { … },
  "resetUrl": "<APP_URL>/reset#rst_<token>", "delivery": { "status": "not_configured" } }`. With email
  on `resetUrl` is `null` and `delivery` says whether the mail was sent. The raw 256-bit `rst_…` token appears only in the link's
  fragment and is never stored, listed, or logged; only its SHA-256 hash is kept. Creating a new link revokes
  any older pending link for the same Member; deactivating the
  Member also revokes a pending link. Deactivated Members cannot receive a link
  (`409 member_deactivated`), unknown Members are `404 member_not_found`. `GET /api/admin/members`
  exposes only reset metadata (never raw tokens, hashes, or URLs), with status derived from
  timestamps: `used` > `revoked` > `expired` > `pending`.
- **Warning and cancelling:** while a link that an Admin made is pending, every signed-in device of the
  Member shows who made it and when, from `GET /api/opening` when Confab opens,
  `GET /api/auth/me/admin-reset` after that, and the
  `admin-reset.updated` realtime event, which goes only to that Member's sockets. The Member can cancel
  the link there, and an Admin can on the Members screen.
- **Inspecting a link:** `POST /api/password-resets/inspect` accepts `{ "token": "rst_…" }` only in
  the JSON body. A valid pending link for an active Member returns `200 { "valid": true, "email",
  "workspaceName", "expiresAt" }`; unknown, malformed, used, revoked, expired, deactivated-Member,
  and pre-setup tokens all return one byte-identical generic
  `404 { "error": { "code": "password_reset_unavailable", "message": "This password reset link is
  invalid or has expired." } }` with no email or Workspace. A token in a query string is ignored,
  `GET` returns `405`, and inspection starts no session.
- **Accepting a link:** `POST /api/password-resets/accept` accepts `token` and `password`; supplying
  `email`, `handle`, or `displayName` is rejected with `422 validation_failed` per-field errors
  because a reset only changes the password. The route follows Origin → parse/validate → throttle →
  KDF → DO transaction: the DO consumes the acceptance attempt and checks the pending link and
  active Membership before PBKDF2 work; the final transaction re-checks everything atomically,
  installs a new salted PBKDF2 hash, consumes the link, revokes all of the User's sessions, and
  clears the acceptance window. It returns `200 { "passwordReset": true }` and starts no session;
  the old password stops working, the new one signs in, and replaying the link fails generically.
  Concurrent acceptances resolve to exactly one winner. If the accepting browser still held a
  session cookie belonging to the reset User, the response clears it; another signed-in visitor's
  cookie and session are untouched.
- **Status and expiry:** status is derived from timestamps with pure helpers in
  `src/worker/auth/password-reset.ts` (`computePasswordResetExpiry`,
  `isPasswordResetExpired`, `derivePasswordResetStatus`, `isPasswordResetPending`) using the same
  7-day TTL and precedence as invites. Expiry boundaries are unit-tested with injected time;
  production has no test-only clock. Integration tests cover created `expiresAt = createdAt + 7
  days`, single-use, superseding/revocation, deactivation revocation, forged and used links, and
  all-session revocation.
- **Client flow:** `/reset` reads the raw token from `window.location.hash`, clears the fragment from
  the address bar, inspects the link, and shows the bound email and Workspace name before collecting
  the new password with inline validation. Forged, used, revoked, expired, and missing links all
  show one generic “Reset link unavailable” state with no email or Workspace. On success the User is
  sent to `/signin` with a notice to sign in with the new password; `/reset` is allowed both before
  sign-in and for an already-signed-in visitor (all of that User's sessions are revoked). The Members
  screen emails reset links, or with email off generates and copies them, and displays each
  Member's latest link status (Pending/Used/Revoked/Expired with its timing).

### Self-service reset by email

Only when email is on (`SMTP_HOST` and `MAIL_FROM` set); `GET /api/setup` reports it as
`emailEnabled`, and the sign-in page then shows "Forgot password?" and a `/forgot-password` page.
Without email the sign-in page shows "Forgot your password? Ask an Admin for a reset link." and
`/forgot-password` redirects to sign-in.

- **Request:** `POST /api/password-resets/request`, answered as described in the route table: one
  generic `202` for every outcome, with all account-dependent work done after the response. The
  page shows one neutral confirmation ("If that address belongs to a Member of this Workspace, we
  have sent a link…") for every `202`.
- **Limits:** per client IP (`PASSWORD_RESET_REQUEST_IP_RATE_LIMIT_*`, `5 / 3600s`, the only one
  the caller can see), per target address (`PASSWORD_RESET_REQUEST_EMAIL_RATE_LIMIT_*`,
  `3 / 3600s`, keyed by the SHA-256 of the address), and for the Workspace
  (`PASSWORD_RESET_REQUEST_GLOBAL_RATE_LIMIT_*`, `30 / 3600s`). The address and Workspace limits
  count only requests that name an active Member, so probing unknown addresses writes nothing and
  cannot spend them. Eight SMTP conversations at most run at once, shared with the Admin sends; a
  reset request that finds every slot taken is dropped before it writes anything, and an Admin
  send reports the failure reason `busy`.
- **The link:** `APP_URL/reset#rst_<token>`, single use, valid one hour, recorded with the Member as
  its own creator (`created_by`). A self-service request never revokes an earlier link, so a
  stranger who keeps requesting cannot invalidate a link the Member already has; the per-address
  limit bounds how many are live. Completing any reset revokes every other pending link for the
  Member and every session, as before. An Admin-issued link (7 days) is unaffected by self-service
  requests; an Admin issuing a new link still revokes older ones.
- **The mail:** subject `Reset your password in <Workspace name> on Confab`; the body greets the
  Member by display name, says someone asked and that Confab does not know who, carries the one
  link, and says ignoring it is safe. Names are cleaned, escaped, and defanged like the invite
  mail.
- **Admin view:** the Members screen shows "requested from the sign-in page" instead of "issued by
  …" when the link's creator is the Member (anyone who knows the address can make such a request).
  A self-service request never revokes an Admin-issued link, so when a later request is the latest
  link, the screen also shows a pending Admin-issued link on its own line ("Admin-issued link:"),
  from the member list's `adminIssuedReset` field.
- **Logs:** one line per request with an outcome category (`link_created`, `no_active_member`,
  `rate_limited`, `no_send_capacity`, `invalid_address`, `email_off`, `internal_error`), and the
  mail module's usual `purpose: "password_reset"` result line. Never an address, token, or link.
- **Lost mail:** the send runs in `ctx.waitUntil`, which workerd drops when it stops, so a request
  made just before a restart or deploy can be lost. The Member requests again.

## Security hardening (v0.1.0-beta.2, Migration 15)

`v0.1.0-beta.2` consolidates Abuse-Control policies, session rolling, HTTP headers, local-R2
admission, WebSocket frame discipline, and snapshot restore validation:

- **IPv6 `/64` client IP canonicalization:** when `TRUST_PROXY_CLIENT_IP=true`,
  `canonicalizeClientIp` normalizes IPv4-mapped IPv6 addresses (`::ffff:a.b.c.d`) to dotted-quad
  IPv4 and canonicalizes native IPv6 addresses (full, compressed, bracketed, or zone-qualified) to
  their expanded `/64` network prefix (`<h1:h2:h3:h4>::/64`); unparseable values fall back safely to
  `"direct"`.
- **Dual-IP sign-in isolation & global emergency cap:** `POST /api/auth/login` enforces three
  independent rate-limit buckets: per-`(client IP, email)` (`SIGN_IN_RATE_LIMIT_*`, `10 / 900s`,
  reset only on matching success so failed attempts from another IP never lock out a User's
  legitimate IP), per-IP (`SIGN_IN_IP_RATE_LIMIT_*`, `50 / 900s`, never reset on success), and a
  high-threshold global per-email emergency circuit breaker
  (`SIGN_IN_EMAIL_GLOBAL_RATE_LIMIT_*`, `100 / 900s`, never reset on success).
- **Admin & per-Member mutation throttles:** `adminInvite`, `adminInviteResend`, `adminEmailTest`, `adminMember`, `adminWorkspace`, and
  `channelCreate` enforce `resetOnSuccess: false`. Per-Member throttles guard `messageSend`
  (`120 / 60s`), `messageEdit` (`60 / 60s`), `reactionToggle` (`120 / 60s`), `profileUpdate`
  (`20 / 900s`), `realtimeUpgrade` (`60 / 60s` per User), and `realtimeUpgradeIp` (`60 / 60s` per
  client IP). They also guard `channelMembership` (join, leave, member add and remove, `60 / 60s`),
  `readMark` (Conversation and Thread reads, `1200 / 60s`), `notificationPreference` (`60 / 60s`),
  `messageDelete` (`60 / 60s`), `laterWrite` (`120 / 60s`), `laterRead` (`300 / 60s`), and `pushSubscription` (`60 / 60s`). Removing an Avatar counts against
  `avatarUpload` (`60 / 900s`). Only signing out has no limit. Every policy is declared in `RATE_LIMIT_POLICIES` (`src/worker/config.ts`) and
  documented in `env/production.env.example`.
- **50-distinct-emoji Reaction cap:** enforced in domain logic and by Migration 15's
  `message_reactions_distinct_emoji_limit` trigger (`422 reaction_limit_reached`); additional
  Members reacting with an already-present emoji on a 50-emoji Message remain allowed.
- **Pre-body Avatar admission & unified local-R2 quota:** `PUT /api/auth/me/avatar` checks
  `avatarUpload` throttling, per-Member pending Avatar reservation caps (`AVATAR_PENDING_MAX_COUNT`,
  default `2`), and the unified Workspace-wide local-R2 byte quota
  (`ATTACHMENT_WORKSPACE_MAX_BYTES`, default `5 GiB`, shared across live/pending Attachments and
  active/pending Avatars) before reading request bodies, with bounded DO-alarm cleanup batches.
- **Interval-rolled sessions & single-pass `/ws` upgrade:** `SESSION_ROLL_INTERVAL_MS` (`3600000`,
  1 hour) bounds `sessions.last_used_at` / `expires_at` writes and refreshed `Set-Cookie` headers to
  at most once per hour per active session. `/ws` upgrades authenticate the session, check IP/User
  upgrade rate limits, and enforce `MAX_WEBSOCKETS_PER_USER` (`16`) in one Workspace DO pass.
- **Centralized HTTP security headers & tight CSP:** `src/worker/http-security.ts` applies baseline
  headers (`X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`,
  `Referrer-Policy: no-referrer`, `Permissions-Policy`) across all Worker responses matching
  `docker/Caddyfile`, narrows SPA HTML `Content-Security-Policy` to
  `connect-src 'self' <ws(s)://APP_URL>` `img-src 'self' blob: data:`, and `media-src 'self' blob:`, applies
  `Content-Security-Policy: default-src 'none'; sandbox` to static SVGs as well as Attachment and
  Avatar downloads, and emits `Cache-Control: public, max-age=31536000, immutable` only on HTTP
  `200` `/assets/*` responses.
- **Uniform DO access & `1008` WebSocket frame discipline:** `src/worker/domain/conversation-access.ts`
  centralizes ADR-0003 Conversation access and deactivated-DM posting denials
  (`409 member_not_active`). `/ws` remains strictly server-push: any unsolicited client WebSocket
  frame immediately closes the socket with WebSocket close code `1008`.
- **Snapshot restore canonical paths, `projectName` grammar & Compose allowlist:**
  `scripts/lib/backup.mjs` and `scripts/lib/compose.mjs` verify allowlisted config entry names
  against exact canonical repository paths, validate Compose `projectName` grammar, forbid
  setuid/setgid/sticky/world-writable modes, and validate both `compose.yaml` and rendered Compose
  JSON against a strict two-container (`caddy`, `workerd`) structural allowlist in memory before
  touching disk.

## Full-text Search and anchored jump-to-message (v0.2)

Governed by [ADR-0006](adr/0006-in-do-fts5-message-search.md), full-text Search runs on SQLite FTS5
inside the singleton Workspace Durable Object and is maintained synchronously inside Message create,
edit, and Tombstone transactions.

- **Endpoint:** `GET /api/search?q=<query>&limit=<1..50>&before=<cursor>` (authenticated `member`
  route, rate-limited per Member via `SEARCH_RATE_LIMIT_*`, default `60 / 60s`).
- **Query grammar (`src/shared/search.ts`):**
  - Inline filters (case-insensitive keys): `in:#slug` (or `in:slug`), `from:@handle` (or
    `from:handle`), and `has:attachment`. Filter-only queries (e.g., `in:#general has:attachment`)
    execute directly against `messages` without requiring an FTS5 `MATCH` clause.
  - Free text supports quoted `"exact phrases"` and whitespace-separated prefix terms (length >= 2);
    every token/phrase is safely escaped so arbitrary punctuation or FTS5 operators (`NEAR`, `NOT`,
    `AND`, `:`, `^`, `*`, unbalanced quotes) never fail.
  - Queries longer than 256 characters or containing neither text nor any filter return
    `422 validation_failed`.
- **ADR-0003 privacy & ordering:** SQL joins filter strictly to the caller's joined
  `channel_members` and `dm_conversations` *before* pagination, excluding Tombstones
  (`deleted_at IS NULL`) immediately. Filtering by an unknown or inaccessible Channel or Handle
  returns `200` with `{ query, results: [], nextCursor: null }` (zero existence leakage, including
  for Admins). Results order newest-first by `(created_at DESC, id DESC)` with opaque cursor
  pagination (default limit `25`, max `50`).
- **Response (`SearchResponse`):** `{ query, results: SearchResultItem[], nextCursor }` where each
  item carries `messageId`, `conversation` (`MentionConversationContext`), `thread`
  (`SearchThreadContext | null` including `rootSequence` for Replies), canonical viewer-specific
  `message`, and plain-text `highlights` (matched `attachments` filename highlight ranges — never
  raw HTML). The server sends no body excerpt: the web client builds a one-line, 240-character
  excerpt from the parsed Markdown of `message.body`, centred on the first match, cut on the AST
  so bold, italic, strike, and links stay balanced, and marks matches as React text.
- **Anchored Message windowing (`GET /api/conversations/:conversationId/messages`):**
  - Accepts optional mutually exclusive cursor parameters: `before=<seq>` (older page),
    `after=<seq>` (newer page), or `around=<seq>` (balanced window centered on `<seq>`). Passing
    more than one cursor param returns `422 validation_failed`.
  - Returns `{ messages, nextCursor, hasOlder, hasNewer, nextBeforeCursor, nextAfterCursor, latestSequence }`
    (retaining `nextCursor` mirroring `nextBeforeCursor` for backward compatibility).
- **Web UI (`/search` & anchored timeline):** reachable from the top-bar Search button
  (`Cmd/Ctrl+Shift+F`) and Quick Switcher. Clicking a Search result, Pin, or Mention navigates to
  `/channels/:slug?message=<rootSeq>` (or `&thread=<rootId>&reply=<replyId>` for Replies, and
  equivalently `/dm/:id?...`), loading an anchored window in `ConversationSyncEngine` with a brief
  highlight, bidirectional paging, suppressed live-tail auto-jumping while `hasNewer` is true, and a
  "Jump to latest" pill.

## Notification preferences, Conversation muting, and browser alerts (v0.2)

- **Endpoint:** `PUT /api/conversations/:conversationId/notifications` (authenticated `member`
  route, same-origin CSRF, body `{ "level": "all" | "mentions" | "muted" }`). Requires current
  Conversation access inside the DO transaction; persists to
  `conversation_notification_preferences` and returns `{ conversationId, level }`.
- **Defaults & sidebar projection:** every `ConversationSummary` from `GET /api/conversations` and
  `conversation.updated` carries `notificationPreference: "all" | "mentions" | "muted"`. Absence of
  a stored row resolves to `"all"` for DMs and `"mentions"` for Channels.
- **Realtime sync:** updates emit a targeted `notification-preference.updated` frame
  (`{ type: "notification-preference.updated", payload: { conversationId, level } }`) strictly to
  the acting Member's open WebSockets across tabs.
- **Mute semantics & browser alerts:**
  - `muted` Conversations appear dimmed in the sidebar, hide regular unread counts, silence desktop
    notifications, sound chimes, and tab-title/favicon unread counts, and show only a subtle silent
    `@` badge if directly mentioned.
  - `mentions` Conversations keep sidebar unread counts while triggering desktop alerts, chimes, and
    tab-title/favicon unread counts only for direct Mentions and unread Replies in Threads the
    Member participates in.
  - `all` Conversations alert on every new Message or Reply from another Member.
  - Per-device desktop notification (`window.Notification`, with permission prompt/status in
    `ProfileDialog`) and synthesized two-tone Web Audio chime toggles are stored in `localStorage`
    (zero external media requests, preserving strict CSP). Alerts fire only when the tab is hidden
    or viewing a different Conversation (never for own Messages), and clicking a desktop
    notification focuses the window and navigates to that Conversation or Thread.

## Favorites

The Channels and DMs that a Member keeps at the top of their sidebar. Migration 49 adds `favorite_conversations`.

- **Route:** `PUT /api/conversations/:conversationId/favorite` with `{ "favorite": boolean }` answers
  `{ "conversationId", "favoritedAt" }`. `favoritedAt` is `null` when it is not a Favorite. Adding one again keeps its
  first time, so it keeps its place. A Conversation that the Member can't open answers `404`, as one that doesn't exist does.
- **Private:** nobody else can see a Favorite. `favorite.updated` (the same two fields) goes only to the Member's own
  connections. Every `ConversationSummary` carries `favoritedAt`, so the sidebar needs no extra request.
- **After losing access** the Favorite is not listed. It counts again if the Member comes back.
- **Rate limit:** shared with changing a Notification preference.
- **Web UI:** "Add to favorites" and "Remove from favorites" in the menu of a sidebar row, and a star in the header of a
  Channel or DM. In a Channel on a narrow screen, the button is in the details panel instead. "Favorites" stands above
  "Channels", first added first, and only while the Member has any. A Favorite is not also listed under "Channels" or "Direct
  messages". An archived Channel stays under "Archived". The order can't be changed by hand.

### Push notifications

Off unless `PUSH_NOTIFICATIONS=true` (ADR 0011). All routes are authenticated `member` routes, and a
subscription belongs to the calling session.

- `GET /api/push` returns `{ enabled, publicKey }`; `publicKey` is null when push is off.
- `PUT /api/push/subscription` takes `{ endpoint, keys: { p256dh, auth } }` from the browser's
  `PushSubscription` and replaces the session's device. An endpoint outside the known push services
  answers `422`.
- `DELETE /api/push/subscription` removes the session's device.
- `POST /api/push/test` sends one test notification and returns `{ status: "sent" | "failed" |
  "gone", alertsOff }`. It counts against the Message send limit. It also arrives while
  [Quiet hours or a Pause](#quiet-hours-and-pause) hold other alerts back, and `alertsOff` says whether they do.
- `PUT` and `POST` answer `409 push_not_configured` when push is off.

Three seconds after a Message is created, the devices of the Members it alerts receive a title, up
to 140 characters of the body, and the path to open. Edits, Reactions, and Tasks send nothing. While
push is on in a browser, it replaces that browser's own desktop notifications.

A due [Reminder](#later-list) goes to all devices of its Member at once, sent by the Durable Object's alarm.
The alarm also sends the alerts of a [Scheduled message](#scheduled-messages), as for any other Message.

## Ephemeral online Presence (v0.2)

Governed by [ADR-0007](adr/0007-ephemeral-websocket-presence.md):

- **Zero-storage DO derivation:** active online User IDs are derived solely from the Workspace DO's
  hibernatable WebSocket `user:<id>` tags (filtering out revoked/deactivated sockets), requiring
  zero SQLite tables and zero database writes while keeping `/ws` strictly
  server-push (`1008` closure on client frames).
- **Realtime frames:**
  - `presence.snapshot`: `{ type: "presence.snapshot", payload: { onlineUserIds: string[] } }`
    pushed to each newly accepted `/ws` socket (deduplicated, sorted).
  - `presence.updated`: `{ type: "presence.updated", payload: { userId: string, status: "online" | "offline" } }`
    broadcast to other authorized active sockets when a Member's active socket count crosses
    `0 → 1` (first tab connects) or `1 → 0` (last tab closes, errors, signs out, or Membership is
    deactivated).
  - `presence.changed`: `{ type: "presence.changed", payload: { online: string[], offline: string[] } }`
    replaces several `presence.updated` frames, for sockets opened with `/ws?presence=changes`.
- **Timing:** a change is announced at once, unless another announcement was made in the last 250 ms.
  Then it waits for the rest of those 250 ms and shares the next announcement. Closing a revoked
  socket never waits.
- **Web rendering:** presentation-free `PresenceStore` tracks online Member IDs (resetting cleanly
  on sign-out and refreshing from `presence.snapshot` on reconnect) and renders a green online dot
  on `UserAvatar` in DM sidebar rows, DM headers, `MemberPicker`, and `ChannelMembersPanel` — never
  on deactivated Users.

## Quiet hours and Pause

When Confab doesn't alert a Member. Both belong to the Member, not to a device, and only the Member can see them. Migration
45 adds `alert_settings`, with at most one row for each Member.

- **The settings:** `{ "alertSettings": { "quietHours", "pausedUntil", "alertsOnUntil" } }`, each `null` when unset. Every
  route below returns them.
- **Quiet hours (`PUT /api/auth/me/quiet-hours`, body `{ "start", "end", "days", "timeZone" }`):** `start` and `end` are
  `HH:MM`, and must differ. An end before the start is on the next day, and the hours belong to the day they start on.
  `days` holds 1 to 7 different numbers, 0 for Sunday. `timeZone` is an IANA name that the server knows, such as
  `Europe/Paris`; an offset is refused. `DELETE` removes them.
- **Pause (`PUT /api/auth/me/pause`, body `{ "until" }`):** a UTC instant in the future, at most 31 days ahead.
- **Turning alerts on (`DELETE /api/auth/me/pause`):** ends a Pause. During Quiet hours, `alertsOnUntil` becomes the end of
  those hours, and they don't count until then. New Quiet hours or a new Pause clear it.
- **What they hold back:** push notifications, desktop notifications, and the sound of new Messages, with direct Mentions,
  `@channel`, `@here`, and DMs. Nothing is sent when they end. Unread marks, badges, and the tab title stay as they are.
  [Reminders](#later-list) alert anyway.
- **When it is asked:** `alertsOffUntil` in `src/shared/quiet-hours.ts` answers for the server and the app. The server
  asks when a push goes out, three seconds after the Message. The clocks of the time zone count, so Quiet hours follow
  summer time. A time that the clocks skip counts as much later as they skip, and one that comes twice counts the first time.
- **Privacy:** the settings are in the caller's own routes and `GET /api/opening`, and in `alert-settings.updated`, which
  only the Member's own connections get. No list, other event, or Admin page has them.
- **Rate limit:** the changes share `PROFILE_UPDATE_RATE_LIMIT_*` with the Display name. Bots can't have any.
- **Web app:** "Pause notifications" is in the Member's own menu, and Quiet hours are in the Notifications settings. While
  alerts are off, a crossed-out bell stands by the Member's own name (on a phone, on the You tab), and the menu and the
  settings say until when and offer to turn them on. When the device is in another time zone than the stored one, the
  settings say so and offer to change it. Nothing changes by itself.

## Custom status

What a Member says they are up to: one emoji, one line of plain text, or both. Every Member sees it. It is separate from
Presence, and holds back no alerts. Migration 44 adds `custom_statuses`, with at most one row for each Member.

- **Setting it (`PUT /api/auth/me/custom-status`, body `{ "emoji"?, "text"?, "endsAt"? }`):** the emoji follows the rule
  of Reactions. The text has at most 80 characters after trimming, and no control characters or line breaks. `endsAt` is
  a UTC instant in the future, at most a year ahead, or `null` for no end. Returns `200 { "customStatus" }`, and
  `422 validation_failed` for anything else. Only the caller's own can be changed, and no route names another Member.
- **Clearing it (`DELETE /api/auth/me/custom-status`):** `200 { "customStatus": null }`, also when there was none.
- **Rate limit:** both share `PROFILE_UPDATE_RATE_LIMIT_*` with the Display name.
- **Its end:** nothing runs at that moment. The server leaves an ended one out of every answer and event, and deletes it
  when anybody sets one. The web app takes it off the screen by itself, and looks again when the tab comes back.
- **Who can't have one:** bots and webhooks. Deactivating a Member clears it, and reactivating doesn't bring it back.
  Triggers enforce both.
- **Reaching the app:** all of them come in `GET /api/opening`, so opening Confab takes no extra request, and again from
  `GET /api/custom-statuses` after a reconnect. A change reaches every open tab in `user.updated`, whose `user` has a
  `customStatus` only when there is one. A name or Avatar change carries it too. Messages and Conversation lists don't.
- **Web app:** the emoji stands beside the name in the sidebar's DMs, on Messages and Replies, and in lists of people; 💬
  stands in for a missing one. Screen readers hear "Custom status: …", apart from "online". The text is a tooltip on the
  emoji, and can be read without pointing in a DM's header, a Channel's or group's list of people, and the Members page.
  It is plain text: Markdown, links, and `@` do nothing.

## Custom emoji

A small picture with a name, such as `:party_parrot:`, for everyone in the Workspace. What uses one holds only the text
`:name:`, so a removed one shows as its name, and a new one with that name takes its place everywhere. Migration 46 adds
`custom_emoji`.

| Method and path | Access | Behavior |
| --- | --- | --- |
| `GET /api/custom-emoji` | Active session | `{ "customEmoji": [{ "id", "name", "addedBy": { "id", "displayName" } }] }`, all of them. |
| `POST /api/custom-emoji?name=` | Active session | The body is the picture. Returns `201 { "customEmoji" }`. |
| `GET /api/custom-emoji/:emojiId` | Active session | The picture, with the same sandbox headers as an Avatar. The browser may keep it, because an address never gets another picture. |
| `DELETE /api/custom-emoji/:emojiId` | Whoever added it, or an Admin | Returns `{ "removedId" }`. Others get `403 custom_emoji_remove_forbidden`, and an unknown one is `404 custom_emoji_not_found`. |

- **A name** has 2 to 30 lowercase letters, digits, `_`, and `-`, with at least one letter (`422 validation_failed`). It
  can't change, and belongs to one emoji at a time (`409 custom_emoji_name_taken`), also when two people send it at once.
- **A picture** is a PNG, JPEG, WebP, or GIF by its first bytes (`422 invalid_custom_emoji_image`), and at most 256 KB
  (`413 custom_emoji_too_large`, before the body is read when its size is declared). No SVG. It is at most 1024 pixels wide
  and high by its own header (`422 invalid_custom_emoji_image`), because a small file can hold a picture that takes gigabytes to draw.
- **Limits:** 500 in a Workspace (`409 too_many_custom_emoji`). They count toward the storage quota
  (`507 workspace_storage_quota_exceeded`). Adding and removing share `CUSTOM_EMOJI_WRITE_RATE_LIMIT_*`.
- **Uploads and clean-up** work as for Avatars and share their tables: a reservation before the bytes, which ends by
  itself when an upload breaks off, and a queue that deletes a removed picture after the R2 delete grace. It stops being
  served at once.
- **When a Member is deactivated,** what they added stays. An Admin can remove it. Bots and webhooks can't add or remove any.
- **Reaching the app:** all of them come in `GET /api/opening`: 500 add about 72 KB, or 17 KB compressed. Every open tab gets
  `custom-emoji.added` and `custom-emoji.removed`. The Device copy has none, so a Reaction on it shows the name for a moment.
- **As a Reaction,** `:name:` is accepted while that emoji exists, checked in the same transaction and by a trigger. After
  that its Reactions stay. People can take their own back, but nobody can add another.
- **In a Message,** `:name:` is stored as it was typed, and only the web app turns it into a picture, wherever it shows the
  Message. Alerts, search results, and bots get the text, and searching for the name finds it. It stays text when no emoji has
  that name, in code, in a web address, and when it touches a letter or digit, as in `10:30:45`. The picture's address comes from
  the emoji's ID, never from the Message. Copying gives `:name:`, and so does an edit. A Message of nothing but one to
  three emoji, Unicode ones too, shows them larger.
- **While writing,** `:` and two characters suggest up to 20 names, as `@` does for people. Enter or Tab chooses one.
- **Web app:** "Custom emoji" in the Member's own menu, in the Quick Switcher, and "Add emoji" in the emoji picker lead to
  `/emoji`. Still pictures are drawn again in the browser, at most 128 pixels wide and high, which also leaves out where a
  photo was taken. A moving one is sent as it is, or refused when it is over 256 KB or 1024 pixels. Pictures stand still for people who asked for less
  motion, load only when in view, and show the name while they can't load. The app keeps trying, less and less often.

## Polls

A Poll is a root Message whose text is the question. Migration 51 adds `polls` and `poll_votes`.

| Method and path | Access | Behavior |
| --- | --- | --- |
| `POST /api/conversations/:conversationId/messages` | As for any Message | Makes one with `poll`: `{ options, multiple }`. 2 to 10 different choices, each one line of at most 100 characters, and a `body` of 1 to 300. No Attachments. Sending it again with the same `clientMessageId` and another Poll is `409 client_message_id_conflict`. |
| `PUT /api/messages/:messageId/poll/vote` | Whoever may post in the Conversation | `{ options: [0, 2] }`: all choices of the Member, by their place. It replaces their earlier vote, and `[]` takes it back. More than one without `multiple`, or one that isn't there, is `422`. After closing it is `409 poll_closed`. |
| `POST /api/messages/:messageId/poll/close` | The Message's author | Ends the voting for good. Repeating it changes nothing. Others get `403 not_message_author`. |

- **The Message** of a Poll has `poll`: `{ options: [{ text, voters }], multiple, closedAt, version }`, with the voters in the
  order of their votes. Other Messages, and a Tombstone, don't have the field. `version` orders snapshots as `reactionsVersion` does.
- Votes and closing send `poll.updated`, with the payload of `reaction.updated`, to those who can open the Conversation. They
  count against the Reaction limit, and nobody is alerted. A Message without a Poll answers `404 poll_not_found`.
- **Not possible:** editing one (`409 poll_not_editable`), one in a Thread or as the first direct message, and one by a bot
  or webhook. Search finds the question but not the choices.
- **Deleting the Message** deletes the choices and votes. A vote stays when the Member leaves the Conversation, as their Messages do.
- **Web app:** the chart button in the composer opens the dialog, which starts with the text of the message box. On a phone it is
  behind the formatting button. `@channel` in the question asks first, as for any Message. Voting needs a connection.

## Slack import

Migration 52 adds `slack_imports`, `slack_import_people`, and `slack_import_channels`. An Admin's browser reads the export and
calls these routes one after another (ADR-0020). All are for Admins only and share a limit of 1200 requests per minute.

| Method and path | Behavior |
| --- | --- |
| `GET /api/admin/slack-imports` | `{ imports }`, the newest first, each with its status, its Channels, and the newest Slack time that each has. |
| `POST /api/admin/slack-imports` | `{ source }`, a SHA-256 hash that names the file. The same file finds its import again. `409 slack_import_unfinished` while another one isn't published. |
| `POST …/:importId/people` | `{ people: [{ key, name, email }] }`, at most 200. |
| `POST …/:importId/channels` | `{ channels: [{ key, name, topic, created, archived, members }] }`, at most 50. The people have to be there before. |
| `POST …/:importId/messages` | `{ channel, messages: [{ ts, threadTs, author, text, editedTs, reactions }] }`, at most 200 of one Channel, the oldest first. Those up to the newest that is there are skipped. An unknown author is `422`. |
| `POST …/:importId/publish` | Publishes up to 20 Channels. Ask again until the status is `published`. |
| `DELETE …/:importId` | The first request hides all Channels, and each further one deletes a part. Ask again until `{ done: true }`. `409 slack_import_in_use` once somebody has written, edited, or made something in one. |

- **Status:** `importing`, `publishing`, `published`, or `removing`. A request that doesn't fit it is `409 slack_import_wrong_step`.
- **Before it is published** its Channels are private and have no members, so nobody can find or open them. Their names are taken.
- **People** whose email address a Member has are that Member. The others have an ID that starts with `imp_`, and no Membership.
- **Channels** are always new: `general` becomes `general-slack`. A name that a private Channel has which the Admin
  isn't in counts against `CHANNEL_CREATE_RATE_LIMIT_*`. Once that is reached, more Channels are `429`, whatever their name.
  Members who were in one on Slack join it when it is published.
  One that was archived is archived here.
- **Messages** have an ID that starts with `msg_imp.` and show "From Slack". They keep their dates (none in the future), Threads, and
  Reactions, except those with an emoji that Confab doesn't have. A Reply without its root becomes a Message of the Channel.
- **Quiet:** nothing is unread, mentioned, or alerted. Everybody who has a Channel now gets `conversation.updated`.
- **Web app:** "Import from Slack" on the Admin Workspace page. The browser reads the whole ZIP file once and says what is in it
  and what stays out, then reads it again and sends it. After an interruption, the same file goes on where it stopped. "Publish"
  shows only after this page has sent the file to its end.
- **What the browser changes:** Slack's formatting and emoji names become Markdown and emoji, and references become names. A text
  over 10,000 characters becomes several Messages. A file becomes a link to it on Slack. Slack's download tokens (`xox…`)
  are taken out of all addresses. A forwarded Message becomes a quote with
  its link. Notices such as "Ada joined" and previews of links stay out.

## Link previews

A card under a Message with the title, text, and picture of the first web page that it links to. Off unless
`LINK_PREVIEWS=true` ([ADR-0018](adr/0018-the-server-fetches-pages-for-link-previews.md)). Migration 47 adds `link_previews`.

| Method and path | Access | Behavior |
| --- | --- | --- |
| `GET /api/link-previews/:previewId` | Whoever can open the Conversation | The picture, with the sandbox headers of an Attachment and `Cache-Control: private, no-store`. Anything else is `404 link_preview_not_found`. |
| `DELETE /api/messages/:messageId/link-preview` | The Message's author | Takes the preview off for everyone. Repeating it changes nothing. Others get `403 not_message_author`. Counts against the Message edit limit. |

- **Every Message** has `linkPreview` (`{ id, url, title, description, picture: { width, height } | null }`, or null) and
  `linkPreviewVersion`, which orders snapshots as `reactionsVersion` does. It is null when the Message is sent. Open tabs get
  `link-preview.updated`, with the payload of `reaction.updated`, once the page was fetched and when the preview is removed.
- **When:** after a Member sends or edits a Message, Reply, or DM. Messages of webhooks and bots get none. A link in code
  doesn't count.
- **What the page says:** the title from `og:title`, `twitter:title`, or `<title>` (200 characters), the text from
  `og:description`, `twitter:description`, or `description` (300), and the picture from `og:image` or `twitter:image`. A page
  without a title gets no preview. A link to a picture shows the picture. The card names the host of the link.
- **Limits:** five seconds each for the page and the picture, three redirects, the first 512 KB of a page, and a still picture of at
  most 2 MB and 4096 pixels a side. Eight run at a time. Pictures count toward the storage quota.
- **When the Message changes:** an edit that changes the first link drops the preview and fetches the new one. A removed preview
  doesn't come back while that link stays first. Deleting the Message deletes the preview.

## Renaming and archiving

Both need membership of the Channel, not an Admin: an Admin outside a private Channel gets the same
`404 channel_not_found` as for an unknown one. `#general` refuses both (`403 general_channel_fixed`).
Migration 34 adds what they store.

- **Renaming (`PATCH /api/channels/:channelId/name`, body `{ "slug" }`):**
  - The same rules as at creation, and the same rate limit (`CHANNEL_CREATE_RATE_LIMIT_*`), because both
    can probe which names exist. Returns `200 { channel }`; `409 slug_taken` for a name in use.
  - The old name goes into `channel_previous_slugs`, at most 20 per Channel. A `ChannelSummary` lists
    them as `previousSlugs: [{ "slug", "until" }]`, so only people who can see the Channel learn them. The
    web app finds the Channel for an address: the one with that name now, or else the last to have it.
  - A public Channel that takes a name removes it from the old names of all others. A private Channel
    does not, because that would tell people outside it that it exists.
  - Search's `in:#name` follows an old name in the same way.
  - An open Channel stays open in the web app, with what is being typed, and only its address changes.
- **Archiving (`POST /api/channels/:channelId/archive` and `/restore`):**
  - Rate-limited with topics (`CHANNEL_TOPIC_RATE_LIMIT_*`). Returns `200 { channel }` with `archivedAt`,
    also when nothing changed.
  - Every change in an archived Channel is refused with `409 channel_archived`: Messages, Replies, edits,
    Reactions, Pins, the topic, the name, and everything in Projects, Whiteboards, and Notes. Deleting a
    Message, joining, leaving, adding and removing members, reading, notification settings, and Favorites still work.
  - The web app leaves it out of the sidebar and the unread count, and lists it under "Archived" in
    `/channels`: a public one for everyone, a private one only for its members. Edits to a Note or a
    Whiteboard that were not saved yet stay in the open page and are saved after a restore.
- Both broadcast `conversation.updated` to the Channel's members.
- `test/unit/channel-rename.test.ts`, `test/unit/channel-names.test.ts`,
  `test/integration/channel-archive.test.ts`, and `test/browser/channel-settings.spec.ts` cover them.

## Incoming webhooks

A webhook lets a tool outside Confab post into one Channel. [ADR-0015](adr/0015-webhook-secret-in-the-address.md)
says why its secret is in the address. Migration 36 adds the table `webhooks`.

| Method and path | Access | Behavior |
| --- | --- | --- |
| `POST /api/hooks/:token` | The address itself | Body `{ "text" }`, or what a tool sends to Slack or GitHub sends to a webhook (below), as JSON or in a form's `payload` field. Posts a Message and returns `200` with the plain text `ok`. |
| `GET /api/channels/:channelId/webhooks` | Channel member | Returns `{ webhooks }`, oldest first, without addresses. |
| `POST /api/channels/:channelId/webhooks` | Channel member | Body `{ name }` (1 to 80 characters). Returns `201 { webhook, address }`. At most 10 per Channel (`422 webhook_limit_reached`). |
| `POST /api/webhooks/:webhookId/address` | Channel member | Ends the old address and returns `{ webhook, address }`. |
| `DELETE /api/webhooks/:webhookId` | Channel member | Ends the webhook. Its Messages stay, with their name. |

- A webhook is `{ "id", "conversationId", "name", "createdBy", "createdAt", "stopped" }`. `createdBy` is
  the Member who made its current address. `stopped` is true when they are no longer in the Channel; its
  address then answers `404`, like one that never existed.
- The text is Markdown, as in any Message. What is over 10,000 characters is cut. `@` alerts nobody.
- Limits: 1 MiB per request (`413`), 60 Messages a minute per webhook, and 60 posts a minute per IP address
  to addresses that lead nowhere (`429` with `Retry-After`). An archived Channel answers
  `409 channel_archived`.
- **Slack's format:** a body with `attachments`, `blocks`, `channel`, `username`, `icon_emoji`, `icon_url`, or
  `mrkdwn` is read as Slack's. Confab shows its text, and the title, link, text, and fields of attachments and
  blocks. It leaves out colors, buttons, images, footers, and the name and icon that the tool asks for.
- **GitHub's events:** a request with `X-GitHub-Event` becomes one short Message for pushes to a branch; pull
  requests opened, closed, merged, reopened, or ready for review; reviews; issues opened, closed, or
  reopened; new comments; published releases; and Actions runs that failed. Every other event answers `ok`
  and posts nothing. A delivery that GitHub sends again posts nothing either: its `X-GitHub-Delivery` is the
  Message's client key.
- `src/worker/webhook-formats/` reads both. An alert for a webhook's Message shows its words without links.
- Its Messages have an author ID that starts with `whk_`. They count as unread for everyone, and notify
  like any other. Any member of the Channel can delete them, and nobody can edit them.
- The Content-Type isn't checked, so `curl -d` works without a header.
- `test/unit/webhook-formats.test.ts`, `test/integration/webhooks.test.ts`, and
  `test/browser/webhooks.spec.ts` cover them.

## Bots

A bot is a program outside Confab that takes part in Channels under its own name. [Bots](bots.md) is the
guide to writing one.
[ADR-0016](adr/0016-bots-and-their-keys.md) says how it is tied to its maker. Migration 37 adds the table
`bots`, and migration 38 what each one reads.

| Method and path | Access | Behavior |
| --- | --- | --- |
| `GET /api/bots` | Member | Returns `{ bots }`, the Member's own, oldest first, without keys. Stopped bots are left out. |
| `POST /api/bots` | Member | Body `{ displayName, handle, password, code? }`. Returns `201 { bot, key }`. At most 10 for each Member (`422 bot_limit_reached`). |
| `POST /api/bots/:botId/key` | Its maker | Body `{ password, code? }`. Ends the old key and returns `{ bot, key }`. |
| `PATCH /api/bots/:botId` | Its maker | Body `{ reads }`, `"mentions"` or `"all"`. Returns `{ bot }`. |
| `DELETE /api/bots/:botId` | Its maker | Stops the bot for good. Its Messages stay, and its Handle stays used. |
| `GET /api/admin/bots` | Admin | Returns `{ bots }`, everyone's. It doesn't say which Channels they are in. |
| `DELETE /api/admin/bots/:botId` | Admin | Stops anyone's bot. |
| `GET /api/bot/channels` | A bot's key | Returns `{ channels }`, each `{ id, name }`, without archived ones. |
| `POST /api/bot/updates` | A bot's key | Body `{ after?, wait? }`. Returns `{ messages, cursor }`, what is new for the bot. |
| `GET /api/bot/messages/:messageId/thread` | A bot's key | Returns `{ messages }`, the Thread that Message is in: its root and newest 200 Replies, oldest first. |
| `POST /api/bot/channels/:channelId/messages` | A bot's key | Body `{ text, id? }`. Posts and returns `201 { message }`. |
| `POST /api/bot/messages/:messageId/replies` | A bot's key | Body `{ text, id? }`. Replies in the Thread of that Message. The ID of a Reply leads to the Thread it is in. |
| `POST /api/bot/messages/:messageId/reactions` | A bot's key | Body `{ emoji }`, a Unicode emoji or `:name:` of a [Custom emoji](#custom-emoji). |
| `DELETE /api/bot/messages/:messageId/reactions/:emoji` | A bot's key | Takes the bot's own reaction back. |

- A bot is `{ "id", "handle", "displayName", "avatar", "createdBy", "createdAt", "needsKey", "reads" }`.
  `needsKey` is true after its maker's password changed.
- With `reads` at `"mentions"`, as for a new bot, a bot reads only the Threads it takes part in: ones where it
  was mentioned by its Handle, or wrote. With `"all"` it reads everything in its Channels. In a Channel's list
  of members, `botReads` says which. A Thread it may not read answers `404 message_not_found`.
- Asking for updates: `after` is the `cursor` of an earlier answer, and says that its Messages were handled.
  Without it, the same Messages come again. `cursor` is null when nothing is new. It can also come without
  Messages, after ones that aren't for the bot. Send it back then too, or each request looks through them
  again. An answer holds up to 50 Messages, oldest first in each
  Channel, without the bot's own.
- `wait` is how many seconds to wait for a Message if there is none, from 0 to 10. A bot has one waiting
  request: a newer one ends it.
- A Message that a bot reads is `{ "id", "channelId", "threadId", "author", "text", "createdAt",
  "mentionsBot" }`. `author` is `{ "id", "handle", "displayName", "kind" }`, and `kind` is `"person"`,
  `"webhook"`, or `"bot"`. A program that answers other bots can end up in an endless exchange with one.
- The key goes in `Authorization: Bearer bot_…`. One that is missing, wrong, or ended answers
  `401 bot_key_invalid`. No other route takes a key, and these take no session.
- `code` is needed when the maker has two-factor sign-in on. It is a code from the app or a recovery code.
- `message` is `{ "id", "channelId", "threadId", "createdAt" }`. `threadId` is null outside a Thread.
- `id` is the program's own name for a Message, so that it can safely send again. The same `id` and text
  answers `200` with the first Message and posts nothing. The same `id` with another text, or after the
  Message was deleted, answers `409 client_message_id_conflict`.
- The text is Markdown, up to 10,000 characters. `@` with a Handle mentions people in the Channel. `@channel`
  and `@here` alert nobody.
- Limits for each bot: 60 Messages a minute, and 300 requests a minute for updates and Threads (`429` with
  `Retry-After`).
- Members add and remove a bot with the routes for people, also in `#general`. When its maker isn't in the
  Channel, adding answers `409 bot_maker_not_in_channel`.
- Any member of the Channel can delete a bot's Messages, and nobody can edit them.
- `test/unit/bots-migration.test.ts`, `test/integration/bots.test.ts`, and `test/browser/bots.spec.ts` cover them.

## Channel topics and Conversation Pins (v0.2)

- **Channel topics (`PATCH /api/channels/:channelId/topic`):**
  - Authenticated `member` route, body `{ "topic": string | null }` (trimmed; empty/whitespace string
    normalizes to `null`; max 250 Unicode code points).
  - `#general` requires an active `Admin` Membership (`403 forbidden` for ordinary Members); other
    Channels allow any active Channel member (`403 channel_member_required` for unjoined public
    Channels, `404 channel_not_found` for inaccessible private Channels with zero Admin override per
    ADR-0003).
  - Rate-limited per Member via `CHANNEL_TOPIC_RATE_LIMIT_*` (default `20 / 900s`). Returns
    `200 { channel }` and broadcasts `conversation.updated` with the updated `channel.topic` (also
    included on `GET /api/channels` and `GET /api/conversations`).
- **Conversation Pins:**
  - `GET /api/conversations/:conversationId/pins` — returns `{ pins: ConversationPin[] }` newest-pinned-first
    (`{ message, pinnedBy, pinnedAt, rootSequence }`), access-checked via `checkConversationAccess`
    (ADR-0003).
  - `POST /api/conversations/:conversationId/pins` — body `{ "messageId": string }`, requires
    `checkConversationPostAccess` (deactivated DMs return `409 member_not_active`), rate-limited via
    `PIN_TOGGLE_RATE_LIMIT_*` (default `60 / 60s`), returns `201 { pin, pinCount }` on new Pin and
    `200 { pin, pinCount }` idempotently if already pinned. Rejects Tombstones
    (`409 message_deleted`), Messages in other Conversations (`404 message_not_found`), and more
    than **25 Pins** per Conversation (`422 pin_limit_reached`, backed by Migration 16's trigger).
  - `DELETE /api/conversations/:conversationId/pins/:messageId` — requires
    `checkConversationPostAccess`, rate-limited via `PIN_TOGGLE_RATE_LIMIT_*`, idempotent
    `200 { removed, messageId, pinCount }`.
  - Tombstoning a pinned Message automatically deletes its `conversation_pins` row inside
    `removeMessageRelations` and broadcasts `pin.updated` alongside `message.deleted`.
  - Realtime event: `{ type: "pin.updated", payload: { conversationId, action: "pinned" | "unpinned", messageId, pinCount } }`
    delivered to authorized Conversation members.
  - Web UI: docked `ConversationPinsPanel` in the Conversation header (mutually exclusive with
    `ThreadPanel` and `ChannelMembersPanel`), Pin/Unpin hover action on live Messages, and
    click-to-jump navigation to root Messages or Thread Replies.

## Threads view

The Threads that a Member takes part in, on one page. The domain code is `src/worker/domain/thread-list.ts`.

- **What is in it:** Threads that the Member started, replied in, or was mentioned in, while they have a live Reply. A
  Thread whose root was deleted shows its Tombstone. Threads in archived Channels are in it, because they can be read.
- **Order:** the newest live Reply first, then the root's ID. Sequences count within one Conversation, so they can't
  order Threads of several. Each `thread_participants` row holds the newest live Reply of its Thread
  (`newest_reply_sequence`, `newest_reply_at`, Migration 42), and triggers keep it right when a Reply is sent or
  deleted and when somebody joins the Thread. It is on every participant's row, and not once on the root, so that one
  index gives a Member's Threads in order without reading the Threads of others.
- **Access:** the query checks current access before the page limit, also for an Admin. A Thread out of reach is left
  out, and nothing says that there is one.
- **Unread:** a Thread is unread while it has a live Reply by somebody else after the Member's read position there.
  `root.unreadReplyCount` counts them, and `firstUnreadReplyId` is the first.
- **The badge:** each Conversation summary has `unreadThreads`, the root IDs of its unread Threads, at most 100. They
  come with `GET /api/opening`, so the badge costs no extra request, and are IDs so that the app can follow
  `read-state.updated` without asking. The badge leaves out muted Conversations and archived Channels.
- **Cost:** `THREAD_LIST_RATE_LIMIT_MAX` limits how often a Member reads it. A page for a Member with 5,000 Threads of 10
  Replies each reads about 3,000 rows, not all 55,000 Messages. With the unread filter it also walks past the Threads that
  were read, one index entry each.
- **Web UI:** "Threads" in the sidebar at `/threads`, with "All" and "Unread". Opening an entry leads to the first unread
  Reply, or the newest one. New Replies, edits, deletions, reading elsewhere, and lost access show without a reload, and a
  reconnect loads the list again. The list is not part of the Device copy, but the IDs in `unreadThreads` are.

## Later list

A Member's private list of Messages to come back to. The domain code is `src/worker/domain/later-list.ts`.

- **What can be on it:** any live Message or Reply the Member can read, also in a DM or an archived Channel. An
  entry holds only the Message's ID and when it was saved (`later_entries`, Migration 40), so an edit shows and
  no text is kept twice.
- **Saving (`PUT /api/later/:messageId`):** saving twice changes nothing. A body of `{ "savedAt": <time> }` puts an
  entry back in its old place, which is how "Undo" works; a time in the future counts as now. A Message that was deleted,
  that the Member can't open, or that doesn't exist answers `404 message_not_found`, all three alike.
  The 501st entry answers `422 later_list_full`. Hidden entries count, and the error says so without saying where they are.
- **Access:** the query for both reads checks current access before the page limit. Entries in a Conversation the
  Member lost are left out, and nothing says how many there are. They show again if the Member gets back in.
- **Deletion:** deleting a Message takes it off every list in the same transaction (`removeMessageRelations`).
- **Reminders (`remindAt` in the same `PUT`):** a moment sets or changes the Reminder and also saves the Message,
  `null` removes it, and leaving it out keeps it. A time that has passed or is more than a year ahead answers `422`. Only
  "Undo", which also sends `savedAt`, may give a passed time: the entry comes back as due and alerts nobody.
  `reminder` is `{ "at", "due" }` or `null`. They are columns of `later_entries` (Migration 41).
- **Order:** entries with a due Reminder first, the latest due on top, then the others, the last saved on top.
- **When it comes due:** the Durable Object's alarm marks up to 50 Reminders in one transaction, which also checks access
  and reads whom to alert, and only then sends ([ADR-0017](adr/0017-reminders-sent-from-the-alarm.md)). So an alert
  can be lost, but never comes twice. The alert ignores the Conversation's notification preference. A Member who can't open the
  Message at that moment gets none, and finds the entry marked as due if they get back in. Reminders that came due while
  the server was off are sent when it starts. The domain code is `src/worker/domain/reminders.ts`.
- **Private:** `later.updated` (`{ "messageId", "saved", "reminder", "alert" }`, where `alert` is set only when a Reminder comes due) goes only to the Member's own connections.
  No answer or event tells the author or an Admin. Bots and webhooks have no list.
- **Web UI:** "Save for later" and "Remove from Later" in the Message menu, a mark on saved Messages that only the
  Member sees, and "Later" in the sidebar at `/later`. "Done" leaves "Undo" in the entry's place for 10 seconds.
  "Remind me" is in the same menu and on each entry, with times in the device's time zone. "Later" in the sidebar counts
  the due Reminders. One that comes due shows a note with a link to the Message, and the device's desktop
  notification and sound if they are on. Without notifications on the device, the app says so when a Reminder is set.
  The IDs and Reminders come with `GET /api/opening`, so the marks and the count cost no extra request. The list is not part of the Device copy.

## Scheduled messages

A Message or Reply that Confab sends for its author at a time they chose
([ADR-0019](adr/0019-scheduled-messages-sent-from-the-alarm.md)). Migration 48 adds `scheduled_messages`. The domain
code is `src/worker/domain/scheduled-messages.ts`.

| Route | Access | What it does |
| --- | --- | --- |
| `GET /api/scheduled-messages` | Active session | `{ "scheduledMessages": [{ "id", "conversation", "thread", "body", "sendAt", "createdAt", "failure" }] }`, all of the caller's own. |
| `GET /api/scheduled-messages/counts` | Active session | `{ "waiting", "failed" }`. |
| `POST /api/scheduled-messages` | Whoever may post there | `{ "conversationId", "rootMessageId"?, "body", "sendAt", "clientMessageId" }`. `201` with `{ "scheduledMessage" }`, or `200` for a repeat with the same `clientMessageId`, which takes over the new `sendAt`. Refused as sending now would be. |
| `PATCH /api/scheduled-messages/:scheduledMessageId` | Its author | `{ "body"?, "sendAt"? }`. A new time makes one that could not be sent wait again. |
| `DELETE /api/scheduled-messages/:scheduledMessageId` | Its author | Deletes it. |
| `POST /api/scheduled-messages/:scheduledMessageId/send` | Its author | Sends it now, and answers as sending a Message or a Reply does. |

- **Limits:** text only, in a Channel, DM, or Thread that exists, at most 366 days ahead, and at most 100 for each Member
  (`422 too_many_scheduled_messages`), including those that could not be sent. Bots can't schedule.
- **Somebody else's:** answers `404 scheduled_message_not_found`, as one that doesn't exist does, also to an Admin.
- **When the time comes:** the Durable Object's alarm sends up to 20 in one go, each in a transaction that also deletes
  the Scheduled message. Those for the same time go out in the order in which they were scheduled. It checks access
  again. Mentions, unread counts, push notifications, and Link previews follow as for any Message. The Message has the
  time at which it was sent. An author who was not in the Thread yet starts there at what was the newest Message when
  they scheduled the Reply, so later Replies stay unread for them. Those that came due while the server was off are sent
  when it starts.
- **One that can't be sent** stays with a `failure`: `no_access`, `archived`, `no_recipient` (the other person of a DM is
  deactivated), `thread_deleted`, or `failed`. It is not tried again until its author sends it or gives it a new time.
  `conversation` is `null` while the author can't open the Conversation, so its name is not told.
- **Rate limits:** scheduling and "Send now" count as sending a Message, changing as an edit, and deleting as a deletion.
- **Private:** `scheduled-messages.updated` (the counts) goes only to the Member's own connections.
- **Web UI:** the clock in the composer offers the times of a Reminder or a date and time. On a phone it is with the
  formatting buttons. The Draft stays until the server has stored the Scheduled message. "Scheduled" is in the sidebar, at
  `/scheduled`, only while the Member has any. It counts those that could not be sent, and a note says so when it happens.
  The counts come with `GET /api/opening`. The list is not part of the Device copy.

## Channel Projects and Tasks

A Project is a named list of Tasks in one Channel. Channel membership is the only access boundary,
for reads and writes (ADR-0003): a Project or Task that is unknown and one in a private Channel the
caller cannot see both answer the same `404`, with no Admin override. DMs have no Projects.

| Method and path | Behavior |
| --- | --- |
| `GET /api/channels/:channelId/projects` | Returns `{ projects }`, oldest first, each with `taskCount` and `doneTaskCount`. |
| `POST /api/channels/:channelId/projects` | Body `{ name }` (1 to 100 characters). Returns `201 { project }`. At most 50 Projects per Channel (`422 project_limit_reached`). |
| `GET /api/projects/:projectId` | Returns `{ project, tasks }`. |
| `PATCH /api/projects/:projectId` | Renames the Project. |
| `DELETE /api/projects/:projectId` | Deletes the Project and its Tasks. Allowed for its creator, for an Admin in a public Channel, and for any Channel member once the creator has left the Channel (`403 project_delete_forbidden` otherwise). |
| `POST /api/projects/:projectId/tasks` | Body `title` (1 to 200 characters) and optionally `description` (up to 2,000), `status`, `priority`, `assigneeId`, `dueDate` (`YYYY-MM-DD`), and `messageId`, the Message it is made from. Returns `201 { task, project }`. At most 500 Tasks per Project (`422 task_limit_reached`). |
| `POST /api/projects/:projectId/charts` | Adds a chart. Body exactly `{ type, groupBy, splitBy }` (below). Returns `201 { project }`. At most 12 per Project (`422 chart_limit_reached`). |
| `PATCH /api/projects/:projectId/charts/:chartId` | Replaces the chart's settings, with the same body. `404 chart_not_found` if it was deleted. |
| `DELETE /api/projects/:projectId/charts/:chartId` | Deletes the chart. Any Channel member can. |
| `PATCH /api/tasks/:taskId` | Changes any of those fields, or moves the Task on the board. `409 task_place_changed` if the Task it should land next to has moved away. |
| `DELETE /api/tasks/:taskId` | Deletes the Task. Any Channel member can. |

- `status` is `todo`, `in_progress`, `blocked`, or `done`; `priority` is `none`, `low`, `medium`, or
  `high`. Only a current Channel member can be assigned; an assignee who leaves the Channel stays on
  the Task until someone changes it.
- A Task made from a Message carries `message`: `{ id, sequence, rootMessageId, rootSequence, deleted }`,
  and otherwise null. It must be a live Message or Reply in the Project's own Channel. Any other ID gets
  the same `422 validation_failed`, whether it exists or not. The link holds no text, can't be changed,
  and stays with `deleted: true` when the Message is deleted.
- Charts: every Project carries `charts`, the settings of its charts, and starts with three. A
  `column` or `bar` chart counts Tasks by `groupBy` (`status`, `assignee`, `priority`, or `due`) and
  can split each bar by `splitBy` (`status` or `priority`, but not the one it groups by, or null). A
  `donut` takes `status` or `priority` and no split. A `line` shows all and done Tasks over time, with
  both null. The web client works out the figures from the Tasks. Charts by due date count open Tasks
  only. The line leaves out deleted Tasks and forgets an earlier completion of a reopened one.
- Changes are throttled per Member by `PROJECT_WRITE_RATE_LIMIT_*` (default `120 / 60s`).
- Realtime: `project.updated` and `task.updated` go to the Channel's members only.
- Web: `/channels/:slug/projects` and `/channels/:slug/projects/:projectId`, with
  `?view=board` for the board, `?view=charts` for the charts, and `?task=:taskId` for an open Task. A Task opens as a page beside its Project and saves as it is edited.
  "Create task" in the menu of a Message in a Channel opens a dialog filled in from that Message.
  Cards move with a mouse, or by touch after a short press; on a keyboard, change the status in the
  table or on the Task page instead.

## Channel Whiteboards

A Whiteboard is a named drawing in one Channel, edited in the Excalidraw editor. Access works as for
Projects: Channel membership only, the same `404` for an unknown Whiteboard and a hidden one, no
Admin override, and none in DMs.

| Method and path | Behavior |
| --- | --- |
| `GET /api/channels/:channelId/whiteboards` | Returns `{ whiteboards }`, oldest first, without Elements. |
| `POST /api/channels/:channelId/whiteboards` | Body `{ name }` (1 to 100 characters). Returns `201 { whiteboard }`. At most 50 Whiteboards per Channel (`422 whiteboard_limit_reached`). |
| `GET /api/whiteboards/:whiteboardId` | Returns `{ whiteboard, elements }`. With `?since=<version>`, only the Elements that changed after that version, deleted ones included. |
| `PATCH /api/whiteboards/:whiteboardId` | Renames the Whiteboard. |
| `DELETE /api/whiteboards/:whiteboardId` | Deletes it with everything on it. Allowed for the same Members as deleting a Project (`403 whiteboard_delete_forbidden` otherwise). |
| `POST /api/whiteboards/:whiteboardId/elements` | Body `{ elements }`, up to 500 Elements and 1 MiB. Returns `{ whiteboard, newer }`, where `newer` holds the stored copy of each Element that lost to an edit already saved. |

- Elements are stored one per row as Excalidraw JSON. The server checks the ID, type, version, size,
  and link (`http`, `https`, or `mailto`) and leaves the rest to the editor. Allowed types are
  `rectangle`, `diamond`, `ellipse`, `arrow`, `line`, `freedraw`, `text`, and `frame`.
- Two edits of one Element settle by Excalidraw's rule: the higher `version` wins, then the lower
  `versionNonce`. If two Members change the same shape at the same moment, one edit is lost.
- A deleted Element is kept as a marker for a day so that open editors learn about it. After a lost
  connection the editor reloads the whole Whiteboard instead.
- Limits: 5,000 Elements and 8 MiB per Whiteboard (`422 whiteboard_full`), 256 KiB per Element. A
  full Whiteboard still accepts changes that make it smaller.
- Changes are throttled per Member by `WHITEBOARD_WRITE_RATE_LIMIT_*` (default `300 / 60s`).
- Realtime: `whiteboard.updated` goes to the Channel's members with the name and new version only.
  Whoever has the Whiteboard open then fetches the changed Elements.
- Web: `/channels/:slug/whiteboards` and `/channels/:slug/whiteboards/:whiteboardId`. The editor is
  downloaded only when a Whiteboard is opened, and its fonts are served by Confab, not by a CDN.
- Not supported: images, embedded web pages, other Members' cursors, and the public shape library.
  The canvas background and the shape library stay on one device.

## Channel Notes

A Note is a named page of text in one Channel. Access works as for Projects and Whiteboards: Channel
membership only, the same `404` for an unknown Note and a hidden one, no Admin override, and none in
DMs.

| Method and path | Behavior |
| --- | --- |
| `GET /api/channels/:channelId/notes` | Returns `{ notes }`, oldest first, without their text. |
| `POST /api/channels/:channelId/notes` | Body `{ name }` (1 to 100 characters). Returns `201 { note }`. At most 200 Notes per Channel (`422 note_limit_reached`). |
| `GET /api/notes/:noteId` | Returns `{ note, format, updates }`. With `?since=<version>`, only what was saved after that version. |
| `PATCH /api/notes/:noteId` | Renames the Note. |
| `DELETE /api/notes/:noteId` | Deletes it with its text. Allowed for the same Members as deleting a Project (`403 note_delete_forbidden` otherwise). |
| `POST /api/notes/:noteId/updates` | Body `{ format, update }`. Adds one edit and returns `{ note }`. |

- The text is a [Yjs](https://yjs.dev) document, and `update` is a Yjs update in base64. Updates give
  the same text in whatever order they arrive, so edits to one paragraph merge by character and
  nobody's save overwrites another's. The server checks that an update is well formed and stores it
  without reading the text.
- Every save is a row in `note_updates`. At 200 rows, or when a Note reaches its size limit, the rows
  are merged into one, which also drops the content of deleted text.
- Limit: 1 MiB per Note as stored (`422 note_full`). A full Note still accepts deletions.
- The editor is [Tiptap](https://tiptap.dev). All Blocks are one node type whose kind, indent, and
  check mark are attributes, because changing an attribute does not disturb someone who is typing in
  the Block. When a Member deletes or joins a Block while another writes in it, the new words come
  back as a Block of their own (`src/web/note-rescue.ts`).
- `format` is the version of what a Note can contain (`NOTE_FORMAT`). Reading an update leaves out
  what the reader does not know (`src/shared/note-changes.ts`), so a tab from before an upgrade gets
  `409 note_editor_outdated` and asks for a reload. Raise it with every new node, mark, or attribute,
  and add the new one to that file.
- `src/web/note-updates.ts` adds updates to the editor's document, instead of `Y.applyUpdate`. The
  time grows only with the size of the Note, whoever wrote it. The text is the one that Yjs gives,
  except that it never depends on the order in which updates arrive. With Yjs it can, after someone
  undoes a change.
- Changes are throttled per Member by `NOTE_WRITE_RATE_LIMIT_*` (default `300 / 60s`). A tenth of
  that applies to saves that merge the whole text: one in 200, and every one once a Note is full.
- Realtime: `note.updated` goes to the Channel's members with the name, last editor, and new version
  only. Whoever has the Note open then fetches the new updates.
- Web: `/channels/:slug/notes` and `/channels/:slug/notes/:noteId`. The editor is downloaded only when
  a Note is opened. `/` opens a menu of Block types, Markdown shortcuts work while typing and when
  pasting, and touch screens get a toolbar above the keyboard.
- Not supported: images and files, tables, other Members' cursors, version history, and finding Notes
  through Search.

## Composer media QoL and image Lightbox (v0.2)

- **Clipboard image paste & drag-and-drop uploads:** `src/web/composer-media.ts`,
  `useAttachmentDrafts`, and `MessageComposer` handle `onPaste` (extracting clipboard image `File`
  items and assigning deterministic `pasted-image-YYYYMMDD-HHMMSS.<ext>` filenames when absent) and
  drag-and-drop (`onDragEnter`/`onDragOver`/`onDragLeave`/`onDrop` with a drop-target overlay)
  across Channel, DM, and Thread Reply composers, reusing the existing 25 MB / 10-file Attachment
  validator and `/api/attachments` upload pipeline.
- **Image Lightbox modal (`src/web/ImageLightbox.tsx`):** clicking any loaded inline raster image
  Attachment opens a keyboard-accessible Lightbox modal (`Escape` / backdrop / Close button to
  dismiss, `ArrowLeft`/`ArrowRight` and prev/next controls across all inline images on that
  Message, filename/size caption, and a direct Download link to the authenticated
  `/api/attachments/:id` endpoint with zero CSP changes).

## Right-click context menus (v0.2)

Right-clicking, pressing the ContextMenu key or Shift+F10 on a focused element, or long-pressing
(about 500 ms) a row opens one shared menu. There are no new server endpoints: every action calls
an API or UI flow that already existed, and an action the server would refuse is not offered.

- **Primitive (`src/web/context-menu/`):** `ContextMenuProvider` mounts once in `App.tsx` and
  holds the single open menu in an external store, so opening it re-renders no Message rows. Items
  are `action`, `separator`, or `submenu` entries. Actions may also set `checked` (a radio choice,
  used for Notification preference). The menu opens at the pointer, flips and clamps inside the
  viewport, and opens submenus to the side. On a phone-width viewport a submenu stacks directly
  below (or above) its parent item so the parent stays visible.
- **Closing:** Escape, Tab, a pointer press outside, a wheel or touch-drag outside the menu, a
  scroll key (PageUp, PageDown, Home, End, Space, ArrowUp, ArrowDown) pressed outside the menu,
  window blur, resize, a route change, focus moving outside the menu (for example Ctrl+K opening
  the Quick Switcher), and running an action. A programmatic scroll, such as the timeline following
  a new message, does not close it. Escape in a submenu closes only that submenu and focuses its
  parent item. Focus returns to the element that opened the menu, except when it left for a
  dialog.
- **Accessibility:** `role="menu"`, `menuitem`, `menuitemradio`, and `separator`;
  `aria-haspopup` and `aria-expanded` on submenu parents; roving focus with ArrowUp, ArrowDown,
  Home, and End; ArrowRight and ArrowLeft for submenus; Enter or Space to activate; typeahead by
  first letter (leading emoji and spaces are ignored, so "t" reaches "👍 Thumbs up"); disabled
  items are skipped. Keyboard navigation is the reducer in `menu-state.ts`.
  The menu uses existing design tokens only, adds no colour tokens, and does not animate under
  `prefers-reduced-motion`.
- **Native menu is kept** for inputs, textareas, and contenteditable regions (the composer keeps
  spellcheck and paste), when the right-clicked element overlaps a non-empty text selection, and
  when Shift is held. Tombstones, optimistic (unsent) rows, and unknown targets also keep it. The
  selection test uses the selection as it was when the secondary button went down, because Safari
  on macOS selects the word under the pointer before it fires `contextmenu`; menus opened from the
  keyboard read the live selection.
- **Delegation, not props:** a list container spreads `useContextMenuTargets(resolve)`, which adds
  one `contextmenu`, `keydown`, and touch listener set. The resolver reads `data-*` attributes
  (`data-message-id`, `data-attachment-id`, `data-conversation-id`, `data-context-user-id`, the
  mention chip's `data-mention-user-id`) and builds items with a pure builder from
  `src/web/context-menu/menus/`. `MessageItem` gains no props and no context consumer; the row
  listens for a `confab:message-command` DOM event for Edit, Delete, Pin, Reaction, and Lightbox
  actions because it owns that state. `pnpm bench:timeline` still reports 0 `MessageItem` renders
  per composer keystroke.
- **One place for permissions:** `src/web/message-capabilities.ts` decides whether the viewer may
  react, reply in a Thread, Pin, edit, or delete a Message; the hover action bar and the menu both
  call it. Authors edit and delete their own Messages, and an Admin may also delete in public
  Channels. `src/web/member-capabilities.ts` holds the last-active-Admin rule used by the Members
  page hint and its menu.

| Target | Where | Actions |
| --- | --- | --- |
| Message | timeline, Thread panel, Pins panel, Search, Mentions | Reply in thread, Add reaction (👍 👀 ✅ and More…), Copy text, Copy link to message, Pin or Unpin, Edit (author), Delete (author, or Admin in public Channels; same inline confirmation as the hover bar). Pins, Search, and Mentions offer the subset those views support plus Jump to message. A Tombstone has no Message menu. |
| Link in a Message | Message bodies | Open link in new tab, Copy link address (replaces the Message menu on the link) |
| Attachment | image or file card | Open image (Lightbox, loaded images only), Download, Copy link |
| Channel row | sidebar | Open channel, Mark as read, Add to favorites or Remove from favorites, Notifications (All messages, Mentions only, Muted), Copy link, Leave channel (danger; never for `#general`; a private Channel asks for an inline confirmation first, as the header Leave Channel button does; a 403 or 404 refreshes the sidebar, and a menu error clears on navigation or after five seconds) |
| DM row | sidebar | Open conversation, Mark as read, Add to favorites or Remove from favorites, Notifications, Copy link |
| Member | avatar, author name, mention chip, Channel Members panel | Message (opens the DM, or `/dm/new?to=<userId>` when none exists; not offered for a deactivated Member; a `?to=` never replaces a recipient already picked, and an id with no active Member shows a notice), Copy handle |
| Member card | Admin members page | the above plus Promote to Admin, Demote to Member, Deactivate, Reactivate; the last active Admin is never offered Demote or Deactivate |

Not built because no API or UI flow backs them today: Mark unread from here (read positions only
advance), Channel members and topic shortcuts from a sidebar row (those panels belong to the open
Channel page), and Remove from Channel on member rows.

## Schema migrations (1–16)

- **Migrations:** the Workspace DO creates `schema_migrations`, reads the highest applied version,
  and applies pending migrations from `MIGRATIONS` inside one `transactionSync` when it starts.
  Migration 1 creates `app_meta`; migration 2 creates the identity, session, and Channel
  foundation:
  - `setup_state` — singleton row with the current setup token hash, issue time, and completion
    time. Whether a Workspace exists is derived from `workspace`.
  - `workspace` — singleton row (`singleton = 1`, opaque `id`, name, timestamps).
  - `users` — unique lowercase `email` and `handle`, `display_name`, `password_hash`, timestamps.
    Triggers make `email`/`handle` immutable and forbid hard deletion.
  - `memberships` — one row per User (`user_id` primary key) with `role` in `admin|member` and
    `status` in `active|deactivated`. The at-least-one-active-Admin invariant is enforced in
    application transactions.
  - `sessions` — `id`, `user_id`, unique `token_hash`, `created_at`, `last_used_at`, `expires_at`,
    `revoked_at`, plus indexes for user and expiry.
  - `conversations` — shared identity for Channels/DMs (`kind` in `channel|dm`, monotonic
    `last_sequence` counter, timestamps; id/kind immutable).
  - `channels` — `conversation_id` primary key, unique lowercase slug (1–50 `[a-z0-9-]`),
    `visibility` in `public|private`, `is_general` marker. Constraints require `general` to be the
    single public `#general` Channel; triggers forbid updates and deletes.
  - `channel_members` — `(conversation_id, user_id)` access records; a trigger forbids removing
    `#general` membership.
  - `rate_limit_buckets` — fixed-window throttling state.

  Migration 3 adds invitations:
  - `invites` — `id`, unique lowercase `email`, unique `token_hash`, `created_by` Admin reference,
    `created_at`, `expires_at`, `used_at`/`used_by`, and `revoked_at`/`revoked_by`. Checks pair
    consumption/revocation metadata and forbid an invite being both used and revoked; triggers keep
    identity fields immutable, make used/revoked invites terminal, and forbid deletion. Indexes
    cover email, expiry, and listing order. Status is derived from timestamps rather than stored.

  Migration 4 adds password-reset links:
  - `password_resets` — `id`, `user_id` (the reset's bound User), unique `token_hash`, `created_by`
    Admin reference, `created_at`, `expires_at`, `used_at`, and `revoked_at`/`revoked_by`. Checks
    pair revocation metadata and forbid a link being both used and revoked; triggers keep identity
    fields (including `user_id`) immutable, make used/revoked links terminal, and forbid deletion.
    Indexes cover `user_id`, expiry, and creation. As with invites, status is derived from
    timestamps rather than stored.

  Migration 5 adds Messages:
  - `messages` — `id`, `conversation_id`, `author_id`, monotonic per-Conversation `sequence`
    (`>= 1`), `body` (`length(body) <= 10000` code points), `client_message_id` (1–128
    characters), nullable `root_message_id` (Threads), `created_at`, nullable `edited_at` and
    `deleted_at` (edits and Tombstones), with `UNIQUE (conversation_id, sequence)` and
    `UNIQUE (author_id, client_message_id)` for idempotency. `messages_timeline_covering_idx` covers
    `(conversation_id, root_message_id, sequence, deleted_at, author_id)` for main-timeline and Thread pages
    and the unread counts (migration 17; it replaced migration 5's `messages_timeline_idx`).
    Triggers keep Message identity/ordering fields immutable, forbid hard deletion, require a
    `root_message_id` to reference a root Message in the same Conversation (one-level Threads), and
    keep `conversations.last_sequence` monotonic. Ticket 03's `conversations` table already owned
    the sequence counter; ticket 08 updates it in the same transaction as each Message insert.

  Migration 6 adds fixed 1:1 DM participants:
  - `dm_conversations` — `conversation_id` primary key referencing the DM Conversation, the two
    fixed participants `user_low_id` and `user_high_id` (both Users), and `created_at`.
    `CHECK (user_low_id < user_high_id)` canonicalizes the unordered pair and forbids a self-pair;
    `UNIQUE (user_low_id, user_high_id)` gives each pair at most one DM Conversation, so every DM
    structurally has exactly two distinct participants. Indexes cover each participant column.
    Insert triggers require the Conversation to have `kind = 'dm'` and both Users to exist;
    update and delete triggers make the participant pair immutable and permanent (DMs cannot be
    left, hidden, or closed); a `messages` insert trigger requires the pair to exist before any
    Message is stored in a `kind = 'dm'` Conversation. `conversations.kind = 'dm'` continues to own
    the Message sequence.

  Migration 7 adds the Thread metadata revision:
  - `messages.thread_version` — `INTEGER NOT NULL DEFAULT 0 CHECK (thread_version >= 0)`, added by
    `ALTER TABLE messages ADD COLUMN`. It is the monotonic revision embedded in every root's
    derived `thread.version`: every Reply creation and deletion increments the root's counter in
    the same DO transaction as the Reply write, so clients can order Thread metadata snapshots and
    realtime `rootThread` updates even when deleting a Reply lowers `replyCount`. Existing rows
    start at 0, roots with no Replies remain at 0, and the migration 5 identity-immutable trigger
    does not cover this column, so only this counter may change without touching identity,
    ordering, or content.

  Migration 8 adds Attachments and pending cleanup:
  - `attachments` — `id` primary key, `uploader_id` (User), unique opaque `object_key` (the R2 key,
    never a filename), original `filename` (1–255 characters), `content_type` (1–200 characters),
    `byte_size` (`1..26214400`), `status` (`pending` or `attached`), nullable
    `conversation_id`/`message_id`/`position`/`attached_at`, `created_at`, and `expires_at`. A CHECK
    requires pending rows to have no link/attachment fields and attached rows to have a
    Conversation, Message, position 0–9, and `attached_at`. Indexes cover pending expiry
    (`status, expires_at`), Message/position ordering (plus a unique partial index on
    `(message_id, position)`), and uploader lookup. Triggers keep uploader/object-key/filename/
    content-type/size/timestamps immutable, make attached rows immutable, require a claim to target
    a live Message in the same Conversation, and enforce the 10-Attachments-per-Message cap at the
    storage layer as well as in the domain. Rows are deleted on Message Tombstone or pending
    expiry; the table stores no file bytes.
  - `attachment_cleanup` — `object_key` primary key, `attachment_id`, `reason`
    (`expired`/`message_deleted`/`abandoned`), and `queued_at`, indexed by `queued_at`. R2 objects
    cannot join the SQLite transaction, so object keys are queued in the same transaction that
    removes metadata, deleted immediately when possible, and retried by the Workspace DO alarm on
    failure.

  Migration 9 adds Reaction storage and the Reaction revision:
  - `messages.reactions_version` — `INTEGER NOT NULL DEFAULT 0 CHECK (reactions_version >= 0)`,
    added by `ALTER TABLE messages ADD COLUMN`. It is the monotonic revision embedded in every
    Message's `reactionsVersion`: every changed Reaction add or remove increments it in the same
    DO transaction as the Reaction write, so clients can order Reaction summaries and
    `reaction.updated` events even though a later removal lowers counts; idempotent no-ops leave it
    unchanged, existing rows start at 0, and a Tombstone keeps its last value.
  - `message_reactions` — `message_id`, `conversation_id`, `user_id`, `emoji`, and `created_at`,
    with composite `PRIMARY KEY (message_id, user_id, emoji)` (one Reaction per Message/Member/emoji
    tuple), `REFERENCES` to `messages`, `conversations`, and `users`, a
    `(conversation_id, message_id)` index, and a `user_id` index. Triggers require a live
    (non-Tombstone) Message, require `conversation_id` to match the Message's Conversation, and
    reject updates (Reactions are inserted or deleted, never mutated). `removeMessageRelations`
    deletes a Message's Reaction rows inside the same Tombstone transaction, so deleted Messages
    never retain stale Reactions; the storage-level live-Message trigger is a second guard.

  Migration 10 adds Conversation read positions and Thread participation/read positions:
  - `conversation_read_positions` — `conversation_id`, `user_id`, `read_sequence` (`INTEGER NOT
    NULL DEFAULT 0 CHECK (read_sequence >= 0)`), and `updated_at`, with composite
    `PRIMARY KEY (conversation_id, user_id)` and a `user_id` index. Triggers forbid backward
    movement and any value above `conversations.last_sequence`; a missing row means position `0`.
    Unread counts are derived from this position, Message authorship, and Tombstone state rather
    than stored.
  - `thread_participants` — `root_message_id`, `conversation_id`, `user_id`, `source`
    (`root_author`/`reply_author`/`mention`), `read_sequence`, `joined_at`, and `updated_at`, with
    composite `PRIMARY KEY (root_message_id, user_id)` and indexes on `user_id` and
    `(conversation_id, root_message_id)`. Triggers require a root Message in the same Conversation,
    keep participation identity immutable, forbid backward read positions, and cap positions at the
    Thread's newest Message (root or Reply, Tombstoned Replies included for ordering/capping).
  - Both tables are backfilled in migration 10 from pre-existing state: Channel memberships at
    `conversations.last_sequence`, existing DM participants at newest, root authors at the root
    sequence, and Reply authors at their earliest own Reply (existing participants such as a root
    author who also replied keep the earlier position). The real migration SQL is exercised in
    memory against a synthetic schema-9 dataset by `test/unit/read-state-migration.test.ts`.

  Migration 11 adds structured Message Mentions:
  - `message_mentions` — `message_id`, `conversation_id`, `mentioned_user_id`, and `created_at`,
    with composite `PRIMARY KEY (message_id, mentioned_user_id)` (one Mention per Message/Member
    pair), `REFERENCES` to `messages`, `conversations`, and `users`, indexes on
    `(mentioned_user_id, message_id)` and `(conversation_id, message_id)`, and triggers requiring a
    live Message, a matching Conversation, an active Membership for the mentioned User, and no
    updates. Rows are inserted on send, replaced on edit (`reconcileMessageRelations`), and deleted
    on Tombstone (`removeMessageRelations`). No derived counters are stored.

  Migration 12 adds `message_mentions_user_created_idx` and backfills mention-created Thread
  participants.

  Migration 13 (`user_avatars`) adds uploaded User Avatar metadata and async R2 cleanup:
  - `users.avatar_id`, `avatar_object_key`, `avatar_content_type`, `avatar_byte_size`, and
    `avatar_updated_at` — five nullable columns enforced by insert/update triggers to be either all
    `NULL` or all valid (`image/png`, `image/jpeg`, or `image/webp`; `1..5242880` bytes), with
    unique partial indexes on `avatar_id` and `avatar_object_key`.
  - `avatar_cleanup` — `object_key` primary key, `avatar_id`, `reason`
    (`replaced`/`removed`/`abandoned`), and `queued_at` for async R2 object deletion outside SQLite
    transactions.

  Migration 14 (`pending_avatars`) adds pre-write reservation tracking for in-flight Avatar uploads:
  - `pending_avatars` — `avatar_id` primary key, `user_id`, unique `object_key`, `content_type`,
    `byte_size`, `created_at`, and `expires_at` (configured by `AVATAR_PENDING_TTL_SECONDS`,
    default `900`), indexed by `expires_at` and `user_id`. Every upload records its R2 key before
    writing bytes so crashed or abandoned uploads are swept into `avatar_cleanup` by the Workspace
    DO maintenance alarm.

  Migration 15 (`abuse_control_and_reaction_cap`, `v0.1.0-beta.2`) adds indexed rate-limit expiry
  and the storage-layer Reaction distinct-emoji cap:
  - `rate_limit_buckets.expires_at` (`ALTER TABLE rate_limit_buckets ADD COLUMN expires_at TEXT`)
    plus `rate_limit_buckets_expires_at_idx` so the Workspace DO maintenance alarm prunes expired
    rate-limit buckets in bounded batches instead of full-table scans.
  - `message_reactions_distinct_emoji_limit` `BEFORE INSERT` trigger on `message_reactions`
    enforcing at most **50 distinct Reaction emoji** per Message while still allowing additional
    Members to react with an emoji already present on that Message.

  Migration 16 (`v02_search_topics_pins_notifications`, `v0.2`) adds full-text Search, Channel
  topics, Conversation Pins, and Notification preferences in one atomic upgrade:
  - `message_search_fts` — standalone SQLite FTS5 virtual table (`unicode61` tokenizer,
    `message_id UNINDEXED`, `conversation_id UNINDEXED`, `body`, `attachment_names`), backfilled
    from all existing live (`deleted_at IS NULL`) Messages and their ordered attached Attachment
    filenames, and maintained synchronously on Message create, edit, and Tombstone.
  - `messages_created_id_idx` — index on `messages(created_at DESC, id DESC)` backing newest-first
    Search cursor pagination.
  - `channels.topic` — nullable `TEXT DEFAULT NULL CHECK (topic IS NULL OR (length(topic) BETWEEN 1 AND 250))`;
    replaces `channels_immutable` so only `topic` may be updated while Channel identity columns
    (`conversation_id`, `slug`, `visibility`, `is_general`, `created_at`) remain immutable.
  - `conversation_pins` — `(conversation_id, message_id)` primary key, `pinned_by`, `pinned_at`,
    indexed by `(conversation_id, pinned_at DESC, message_id DESC)`, with triggers enforcing:
    (a) live non-Tombstone Message (`conversation_pins_require_live_message`), (b) matching
    Conversation (`conversation_pins_conversation_matches`), (c) at most **25 Pins** per
    Conversation (`conversation_pins_limit`), and (d) row immutability (`conversation_pins_immutable`).
  - `conversation_notification_preferences` — `(user_id, conversation_id)` primary key,
    `level TEXT NOT NULL CHECK (level IN ('all', 'mentions', 'muted'))`, and `updated_at` (no
    backfill rows needed; missing rows resolve to `'all'` for DMs and `'mentions'` for Channels).

  Migration 18 (`search_index_order_keys`) replaces the Search index so that a Search reads only
  readable matches, one page at a time. The migration changes only the schema; maintenance
  alarms then index existing Messages, newest first, one committed unit per alarm (about 25 ms of
  work, 1 MiB of text, or 10,000 Messages), while `search_index_rebuild` holds a row, and Search
  answers `503 search_rebuilding` until it is empty:
  - `messages.search_key` — immutable, unique, and assigned when a Message is first indexed. It is
    `(8796093022207 − ms) × 1024 + n`, where `ms` is `created_at` in Unix milliseconds clamped to
    0 through 8796093022207 (1970-01-01T00:00:00.000Z through 2248-09-26T15:10:22.207Z) and `n`
    counts earlier-indexed Messages in the same block, so ascending key order is newest first and
    every key is at most 2^53 − 1. Messages outside that range share the block of the nearest
    end; Search sorts a block exactly when a page ends inside it. A Message whose block already
    holds 1,024 keys, or whose `created_at` SQLite cannot read, is stored and delivered but has no
    key and no index entry. It is listed in `search_unindexed_messages` until its Tombstone, so
    Search with only filters still returns it, and the Workspace logs a `messages not searchable`
    warning with their count at startup.
  - `message_search_index` — FTS5 table (`unicode61`) keyed by `search_key`, with columns
    `conversation` (`'c' || hex(conversation_id)`), `body`, and `attachment_names`. Search matches
    the caller's readable Conversations in the `conversation` column, so FTS5 skips everything
    else, and the user's terms only in `body` and `attachment_names`.
  - `message_search_fts` — now a view over the index with `INSTEAD OF` insert and delete triggers,
    so the writers in `src/worker/domain/search-index.ts` are unchanged and an edit or Tombstone
    deletes one index row by key.

  **Operational tooling & `v0.2` configuration:**
  - All Abuse-Control rate limits (`SIGN_IN_EMAIL_GLOBAL_*`, `AVATAR_*`, `MESSAGE_SEND_*`,
    `MESSAGE_EDIT_*`, `REACTION_TOGGLE_*`, `PROFILE_UPDATE_*`, `REALTIME_UPGRADE_*`, `SEARCH_*`,
    `CHANNEL_TOPIC_*`, `PIN_TOGGLE_*`) and unified local-R2 quotas (`AVATAR_PENDING_MAX_COUNT`,
    `AVATAR_PENDING_TTL_SECONDS`, `ATTACHMENT_WORKSPACE_MAX_BYTES`) are declared in
    `src/worker/config.ts` and documented in `env/production.env.example` and
    [README.md](../README.md#configuration-reference).
  - `scripts/lib/stack-client.mjs` exposes typed operational helpers (`searchMessages`,
    `updateChannelTopic`, `listPins`, `pinMessage`, `unpinMessage`, `setNotificationPreference`,
    `deleteMessage`, and `around` on `listMessages`) used by `scripts/smoke-production.mjs`,
    `scripts/test-backup-restore.mjs`, and `scripts/seed-dev.mjs`.

  Later migrations append to `MIGRATIONS` starting at **17**; `LATEST_SCHEMA_VERSION` is **16**,
  and the `schema_migrations` runner, downgrade refusal, and health storage-version check stay
  unchanged. workerd never migrates stored state itself.

## Development status and V1 release

Confab V1 (tickets 01–19) is complete. In scope for tickets 01–19 and done here: containerized Vite HMR + workerd watch development stack,
pinned workerd with fixed Worker name and SQLite Workspace DO, migration runner foundation, built
SPA served by workerd with SPA fallback, `/api/health`, black-box test harness, Vitest and Playwright
configuration with unit/integration/browser tests, multi-stage production image, hardened production
Compose stack with Caddy TLS ingress and active health checks, safe JSON application logging, a
production-like Docker smoke, first-run setup state, startup setup URL/token logging, restart token
rotation, token-gated setup API and page, Workspace/Admin/session/`#general` atomic creation, setup
closure and replay refusal, PBKDF2-SHA-256 password hashing, server-side sessions with rolling
HttpOnly/SameSite cookies, `/api/auth/me`, Origin checks and setup throttling, the
identity/session/Channel schema migration, authenticated shell with sidebar, and its black-box plus
browser tests. Ticket 04 adds email/password sign-in with generic enumeration-safe failures and
fresh sessions, sign-out with session revocation and cookie clearing, `PATCH /api/auth/me` for the
display name with immutable Handle/email, `POST /api/auth/me/password` with current-password
verification and other-session revocation, the real sign-in page, the profile dialog and header
sign-out control, deployment-configurable sign-in and per-User password-change throttling, and the
corresponding unit, black-box integration, and Chromium browser coverage. Ticket 05 adds migration 3
(`invites`, hashed tokens, derived statuses), pure invite lifetime/link/token helpers, Admin invite
create/list/revoke endpoints with one-time URL-fragment links, public invite inspection and
acceptance with email binding, atomic Handle/email rechecks, `#general` auto-join and a fresh Member
session, generic unavailable failures, Origin checks, deployment-configurable inspection,
acceptance, and per-Admin invite throttling, the public `/invite` acceptance page, the Admin-only
`/admin/invites` screen linked from the shell, invite harness helpers, and unit, running-app, and
Chromium browser coverage (including a second browser context, non-Admin denial, generic link
errors, and mobile layouts). Ticket 06 adds migration 4 (`password_resets`, hashed single-use 7-day
tokens with derived statuses), Admin-only Member listing (email, role, status, timestamps,
Avatars, reset metadata), role promotion/demotion with immediate authorization and last-active-Admin
protection, Membership deactivation/reactivation with immediate all-session and pending-reset
revocation and preserved identity, Admin password-reset link generation and public
inspection/acceptance with all-session revocation and generic failures, Workspace rename, the
email-free active-only Member directory and reusable accessible `MemberPicker`, the `/admin/members`
and `/admin/workspace` Admin screens, the public `/reset` page (also usable by signed-in visitors),
deployment-configurable reset/Admin-member/Admin-Workspace throttling, and the corresponding unit,
black-box integration, and Chromium browser coverage. Ticket 07 adds public and private Channels
without a schema change (migration 2 already provides `conversations`, `channels`, and
`channel_members`): the public Channel directory with joined state, Channel
creation with normalized unique lowercase slugs, reserved `general`, immutable visibility, and
unsupported-control rejection, atomic Conversation/Channel/creator membership with auto-join,
idempotent public join and leave, `#general` join/leave/member-change refusals, Channel member
listing (active Members only, email-free), member add/remove including self, immediate access loss
on removal, private Channel hiding with byte-identical not-found responses for non-members
(including Admins), Admin-as-Member boundaries, `GET /api/conversations` sidebar summaries with
future-proof last-activity/unread fields, the `/channels` directory and `/channels/:slug` Channel
views with the reusable MemberPicker, read-only `#general` members, join affordances for public
non-members, generic inaccessible-Channel denial, sidebar updates, and the corresponding unit,
running-app, and Chromium browser coverage. Ticket 08 adds migration 5 (`messages` with
per-Conversation sequences, per-author idempotency keys, future-proof Thread/edit/delete columns,
indexes, and immutability/no-delete/root-reference/monotonic-sequence triggers), Conversation
access resolution shared with future DM/Thread surfaces, `GET`/`POST
/api/conversations/:conversationId/messages` with newest-first sequence-cursor pagination
(default 50, cap 100), `201` creation, `200` idempotent replays, `409` key-reuse conflicts,
concurrent-send serialization, 10,000-code-point body validation, `lastActivityAt` in Conversation
summaries, the `ChannelTimeline` component and composer with optimistic sending, same-key retry,
older-Message pagination, loading/empty/error/retry states, access-loss and revoked-session
handling, sidebar last-activity display and refresh, Message body/client-key-free logging, and the
corresponding unit, running-app, and Chromium browser coverage (including controlled failure/retry
and a 52-Message pagination flow). Ticket 09 adds migration 6 (`dm_conversations` with a fixed,
unique unordered participant pair, exactly-two-participants structure, and immutability/no-delete
triggers), pure DM pair/route/validation helpers, `POST /api/dm/:recipientUserId/messages` for
atomic first-Message DM creation with idempotent retries, key-conflict handling, self/group/inactive
recipient rejection, and concurrent-pair resolution, DM participant-only access through the shared
Conversation access helper (byte-identical not-found for non-participants including Admins and
preserved history across participant deactivation), existing DMs in `GET /api/conversations` with
email-free counterpart data and `lastActivityAt`, the sidebar Direct messages section and New
message picker, the `/dm/new` and `/dm/:conversationId` UI built on the shared
`ConversationTimeline`, and the corresponding unit, running-app, and Chromium browser coverage
(including a second browser context, picker self-exclusion, empty-compose no-op, same-key retry,
and non-participant/Admin denial). Ticket 10 adds the authenticated realtime WebSocket on `/ws`
hosted by the Workspace DO with hibernatable tagged sockets, strict method/upgrade/Origin/session
rejection before upgrade, access-checked `message.created` and per-User `conversation.updated`
fanout after commits (including DM creation and Channel membership changes), best-effort
`session.revoked` notices plus `4001`/`4002` close codes and socket closure for logout, password
change/reset, sign-in rotation, and deactivation, and no event replay log. The SPA keeps one
WebSocket per tab, reconnects with bounded exponential backoff and jitter, re-fetches auth state,
Conversation summaries, and active history, returns to sign-in on revocation, applies live sidebar
updates, and reconciles incoming Messages with optimistic sends and pagination. Dev-stack checks
and the production smoke verify `/ws` proxying, and the smoke completes setup and receives a live
`message.created` event over an authenticated WebSocket through Caddy. Unit, running-app, and
Chromium coverage is included. Ticket 11 adds single-level Threads and Replies in Channels and DMs
without a migration (reusing migration 5's `root_message_id`, index, and triggers): pure Thread
summary/validation helpers, `GET /api/conversations/:conversationId/threads/:rootMessageId` and
`POST …/threads/:rootMessageId/replies` with shared Conversation access, strict root validation
(unknown/Reply/foreign roots all `404 thread_not_found`), shared per-Conversation sequences,
idempotent replay/conflict rules across root-vs-Reply targets, cursor pagination across
non-contiguous Reply sequences, derived root Thread metadata (`replyCount`, `lastReplyAt`,
`lastReplyAuthor`) on main-timeline roots, Thread roots, root send/DM responses, and realtime
events, `latestSequence` on root/Thread list responses, and `rootThread` metadata on live Reply
`message.created` events (no new event type). Replies never appear in main timelines, never change
root ordering, and never update Conversation `lastActivityAt` or DM order. The SPA adds a Reply
affordance and reply-count/last-reply metadata on roots, an inline `Thread` panel with root +
chronological Replies, older-Reply pagination, optimistic Reply send with same-key Retry,
loading/empty/error states, live Replies updating both the panel and root counts, and reconnect
re-fetch; `isNewerSequenceGap`/`mergeFetchedNewestPage` were reworked around the observed
Conversation frontier and non-contiguous root/Reply sequences. Unit, running-app, and Chromium
coverage is included. Ticket 12 adds author-only Message editing (`PATCH
/api/messages/:messageId`, overwriting body/`editedAt` with no history and preserved
identity/sequence/Thread relation), content-free Tombstones (`DELETE /api/messages/:messageId`)
with author-anywhere and public-Channel Admin moderation but no private-Channel or DM Admin
override, migration 7 (`messages.thread_version`), Thread metadata derived from non-Tombstone
Replies with versioned client merging (deleting a Reply can lower `replyCount` and move last-reply
metadata; Tombstoned roots keep their Threads readable), `message.updated`/`message.deleted`
  realtime events with `rootThread` and access-checked fanout, the `message-relations.ts` cleanup
seam for later Attachment/Reaction/Mention tickets, inline edit/delete/Tombstone UI in the main
timeline and Thread panel (edited markers, confirmation, closed Replies for Tombstoned roots,
`View thread` when all live Replies are deleted), and unit, running-app, and Chromium coverage.
Ticket 13 adds Attachments end to end: the `FILES` local R2 binding in both workerd configs,
migration 8 (`attachments` metadata with pending/attached state, opaque object keys, ownership,
Conversation/Message links, 0–9 positions, expiry, and immutability/claim/target/10-cap triggers,
plus `attachment_cleanup` for pending R2 cleanup), streamed `POST /api/attachments` uploads
(25 MB cap, empty/malformed/unknown-length rejection, percent-encoded filename protocol,
arbitrary types, pending metadata created before streaming, discarded failed uploads) and
`GET /api/attachments/:attachmentId` downloads (Conversation-membership access, generic not-found,
original filename/content type, inline PNG/JPEG/GIF/WebP versus attachment disposition with
`nosniff` and CSP for everything else including SVG/HTML, no public/presigned URLs), 24-hour pending
expiry with Workspace DO alarm sweeps and immediate message-deletion R2 cleanup that retries failed
deletes on the next sweep, atomic 0–10 Attachment claim on root/Reply/DM sends (Attachment-only
Messages, ownership/expired/already-claimed/foreign/too-many errors, ordered-list idempotency,
concurrent claim serialization, no empty DM on failed first claim), `attachments` metadata across
all Message DTO reads and realtime events (no new event type; Tombstones expose `[]`), edit rules
(Attachments immutable; empty edits only for attachment-bearing Messages), Attachment
metadata/R2 deletion on Tombstones (including Reply and Admin-moderated deletes), composer upload
progress/retry/remove and client-side count/size/empty validation, inline image previews with
loading/error fallback and download cards in roots/Replies/Threads/DMs, and unit, running-app,
Chromium, and production-smoke coverage (the smoke uploads/downloads through Caddy and verifies
R2 persistence across a workerd restart). `src/worker/domain/message-relations.ts` is the single
hook where ticket 14 clears Reactions and ticket 16 clears/reconciles Mentions inside the
Message transaction. `test/unit/attachment-cleanup.test.ts` covers failed-R2-cleanup retry
deterministically because R2 object state is not asserted directly at the running-app boundary.
Ticket 14 adds Message Reactions: migration 9 (`messages.reactions_version` and
`message_reactions` keyed by `(message_id, user_id, emoji)` with Conversation/Message/User
references, indexes, live-Message and immutable-row triggers), a shared single-emoji Unicode
validation rule (multi-codepoint sequences allowed; custom emoji, images, text, whitespace,
control/invisible characters, and overlong values rejected), `POST
/api/messages/:messageId/reactions` and `DELETE /api/messages/:messageId/reactions/:emoji` with
URL-encoded emoji path decoding for active Conversation members on non-Tombstone roots and
Replies in Channels and DMs (idempotent add/remove, multiple distinct emoji per Member,
own-only removal with no Admin removal, `409 message_deleted` on Tombstones), viewer-aware
deterministic Reaction summaries (`reactions`, `reactionsVersion`) on every Message surface and
rendering path, the viewer-specific `reaction.updated` event with access-checked per-User fanout
and per-viewer `message.updated` rebuilds, Reaction clearing in the Tombstone transaction, and
the built-in Unicode picker (fixed grid plus validated any-emoji free entry) plus permission-aware
Reaction bar in the main timeline and Thread panel (counts, accessible who-reacted names, own
toggle, pending/error/Retry states, inert
Tombstones and optimistic entries, no non-member or Admin-removal controls). Unit, running-app,
and Chromium coverage is included. Ticket 15 adds server-side read state and derived unread counts:
migration 10 (`conversation_read_positions`, `thread_participants`, indexes,
monotonic/capped/root-bound triggers, and backfill for existing Channel memberships, DM
participants, and Thread authors), pure read/unread arithmetic, participant initialization, and
read-state ordering helpers, `POST /api/conversations/:conversationId/read` and `POST
/api/conversations/:conversationId/threads/:rootMessageId/read` (monotonic, capped, older
submissions as safe no-ops, non-participant Thread reads as no-ops), derived `unreadCount` in
`GET /api/conversations`, viewer-specific `threadParticipant`/`unreadReplyCount` on root Messages
and `threadState` on Thread responses without changing the shared versioned `ThreadSummary`,
per-User `read-state.updated` fanout delivered only to the affected User's tabs (Conversation root
creation/Tombstone, Thread Reply creation/Tombstone, and explicit reads; per-viewer Message
recomputation for `message.created`/`message.deleted`/`message.updated`/`reaction.updated`),
sidebar unread badges with a mention-indicator slot, participant-only Thread-root unread Reply
indicators, and visibility-gated, coalesced, monotonic auto-read marking for open Conversations and
Threads (load, live Messages/Replies, focus/visibility return, multi-tab sync, reconnect re-fetch,
and restart persistence). Unit (including in-memory migration-backfill evidence), running-app,
Chromium, and production-smoke coverage is included. Ticket 16 adds safe Markdown formatting and structured direct
Mentions: migration 11 (`message_mentions` keyed by `(message_id, mentioned_user_id)` with
Conversation/Message/User references, indexes, live-Message/Conversation-match/active-Member/
immutable triggers), a dependency-free safe Markdown parser/sanitizer
(`src/shared/markdown.ts`) and React renderer (`src/web/MarkdownBody.tsx`) covering bold, italic,
strikethrough, inline code, fenced code blocks, blockquotes, and `http:`/`https:`/`mailto:` links
with inert raw HTML/scripts/embeds/images/iframes and safe `target`/`rel` on links, shared direct
`@handle` token rules (`src/shared/mentions.ts`) with a 2–32 character Handle boundary, email and
code/link/escape exclusion, reserved `@channel`/`@here`/`@everyone` never resolving even when a
Member owns that Handle, and case-insensitive canonical resolution; Mention resolution inside the
send/DM/Reply transactions only for active Members with current Conversation access, Mention
reconciliation on edit and cleanup on Tombstone through `message-relations.ts`, `mentions` on every
Message DTO and realtime event (Tombstones `[]`; no new event type), composer Handle autocomplete
for Channel, new-DM/existing-DM, and Thread Reply composers (eligible Conversation Members only,
accessible listbox and keyboard/click insertion of plain-text `@handle `), Markdown + chips
rendering across Channels, DMs, roots, and Replies, and unit, running-app, and Chromium coverage.
Ticket 17 completes Mentions: migration 12 (`message_mentions_user_created_idx` plus a backfill of
mention-created Thread participants from existing Mention rows at the earliest mentioning Message,
skipping Tombstones and preserving existing positions), derived unread Mention counts on
`ConversationSummary`/`ConversationReadState`/`ThreadReadState` (root Mentions after the
Conversation read position plus Reply Mentions after the Thread participant read position,
Tombstones excluded, never inflating root/Reply unread counts), mention-based Thread participation
for root and Reply Mentions in Channels and DMs (initialized immediately before the mentioning
Message, reconciled atomically on sends, edits, deletions, and Tombstones through the
`message-relations.ts` seam and `mention-participation.ts`; root/Reply authors, other remaining
Mentions, and advanced positions preserved), `GET /api/mentions` (newest-first by Mention time with
a stable cursor, default 50/cap 100, canonical viewer-specific Messages, joined Channel or
email-free DM Conversation context, Reply Thread context, derived unread state, and SQL-level
current-access/Tombstone filtering before paging), targeted per-User `read-state.updated` fanout for
Mention counts and participation (including combined Conversation + Thread states when a Thread read
clears Reply Mention unread, and non-participant Thread states for released participants),
`/mentions` web view (loading/error/retry/empty, cursor paging, Markdown/mention rendering,
unread/read styling, Conversation links, `?thread=` Reply deep links from navigation or fresh load,
live arrival/edit/delete/reaction reloads, read-state patching, reconnect refetch, responsive
layout), sidebar per-Conversation mention-count badges and a total Mentions navigation indicator,
and unit (including migration-12 in-memory evidence), running-app, and Chromium coverage.

Ticket 18 adds host-side operations for the production stack: `scripts/backup.mjs` performs a
quiesced off-hours backup (graceful `workerd` stop with 30s grace, full `/data` copy including
Workspace SQLite and local R2, deployment configuration and rendered Compose capture, pinned image
ID/workerd/Caddy/Node metadata, git commit, quiescence checks, immediate restart in every path, and
cleanup) with snapshot naming (`nightly/nightly-YYYY-MM-DD`, `weekly/weekly-YYYY-Www`), a
SHA-256-verified manifest, Sunday-to-weekly promotion (hard-linked when supported), injected-date
support (`CONFAB_BACKUP_DATE`/`--date`), and retention to 7 nightly + 4 weekly snapshots.
Failures exit non-zero, restart `workerd`, preserve prior snapshots, and never prune; a destination
inside or containing the live data volume is refused; Caddy certificate volumes are recorded as
excluded/reissuable. `scripts/restore.mjs` lists snapshots, verifies the selected snapshot
completely before touching live state, checks the recorded pinned image (and Caddy/helper images),
restores env/Compose and other configuration to the recorded paths, replaces the whole `/data`
volume with `65532:65532` ownership via a short-lived root helper on the pinned Caddy image (with
transactional rollback of the previous data), starts the same pinned version, waits for health,
verifies ownership and image ID, and rolls back data/configuration/stack on post-replacement
failure; corrupted/partial snapshots and image mismatches are rejected during preflight.
`deploy/systemd/confab-backup.{service,timer}` and `env/backup.env.example` provide the daily
03:00 host-time schedule and settings template (a cron equivalent is documented); the upgrade
runbook records pinned versions, requires a verified prior backup and preserved previous image,
covers application-owned SQLite migrations, verification, rollback by restoring the pre-upgrade
snapshot and pinned image, Worker name/state-layout stability, the brief maintenance window, and
optional offsite-copy guidance without a built-in remote backup dependency. `pnpm test:backup-restore`
drives the real scripts against the production stack: seeded Messages, Thread Reply, and
Attachment; destination refusal; an already-stopped-workerd backup that leaves the service stopped;
injected `docker cp` failure; 12 injected-date backups pruning to exactly 7 nightly + 4 weekly (with
a weekly surviving its pruned source nightly) and all retained
snapshots checksum-verified; `docker compose down -v` followed by a full restore verified through
Caddy for health, sign-in, history, Thread Reply, Attachment bytes, config, ownership, and pinned
image; failed-restore rollback with a post-restore live Message; corrupt-snapshot and pinned-image
mismatch rejection; and complete cleanup. `test/unit/backup.test.ts` covers the pure date/ISO-week/
naming/promotion/retention/manifest/JSONC/Worker-layout logic.

Ticket 19 delivers the cross-feature release pass. `test/browser/release-smoke.spec.ts` adds three
Chromium tests against the built SPA served by workerd: the complete V1 journey in two browser
contexts (setup from the startup-log token, Admin invite creation and second-context acceptance,
public Channel creation/join, live Messages, Thread/Reply and root metadata, Reaction add/remove
with counts/who-reacted, composer-autocomplete `@handle` Mention with Markdown rendering,
unread/mention sidebar badges, the Mentions view with Conversation/Thread deep links and
read/unread clearing, image/file Attachment upload and downloads with exact bytes/filenames,
private-Channel non-member isolation, and a mobile-width shell/composer check with no horizontal
overflow); DM parity and Thread deep links on `/dm/:conversationId` and `/` including closing
clearing the query and Back/Forward restoration; and reconnect reconciliation after a forced
offline drop (another session's read, an edit, a delete, a Reaction, a root Mention, and a Reply
Mention). Closing a Thread now clears the `?thread=` query, opening records it, and the router
restores it on Back/Forward; this fixes stale deep-link state after closing a Thread opened from a
Reply Mention. `pnpm smoke:production` gains a tenth cross-feature check through Caddy
(invite/second Member, Markdown/mention source and structured Mention, live
Message/Reaction/read-state WebSocket events, Reaction counts/who-reacted, Conversation and Thread
read/mention clearing, and private-Channel non-member isolation), and `pnpm test:backup-restore`
now seeds a second Member and a second Channel with a Reaction, partial read position, Reply
Mention, and mention-created Thread participation and verifies all of it after restore and
rollback (migrations 9–12 data). Release evidence, pinned versions, migration state (1–12; next
13), cross-feature audit/fixes, known limitations, and the approved deferred list are recorded in
[docs/release-notes.md](docs/release-notes.md).

Post-release code review produced a bounded follow-up pass, now included on the V1 branch:
invite acceptance closes the WebSocket(s) authenticated by a session it rotates out (with an
integration test); `/api/health` reports the R2 `FILES` binding as a fourth check (`files`) using a
non-mutating sentinel `head` probe; the Reactions picker accepts any valid Unicode emoji through a
labelled free-entry field (with inline validation and Chromium coverage); and README/deployment/ADR
documentation is reconciled with the implemented session-cookie rolling contract, the two R2
transport seams, the accepted test-seam exceptions, and the final V1 verification results.

Deliberately not implemented in V1:

- Standalone Threads inbox/follow, mark-unread, per-Message read receipts, typing/presence,
  group/`@channel`/`@here` mentions, and mention notifications beyond the Mentions view and derived
  indicators remain out of v1. Tickets 01–19 are complete (V1): Channel and DM timelines and Thread
  panels cover roots and Replies with safe Markdown, structured mention chips, live creation, edit,
  Tombstone push, Unicode Reactions, read/unread indicators, and the `/mentions` view; Tombstones
  are inert for edits, deletes, new Replies, Attachment claims, Reactions, and Mentions;
  `src/worker/domain/message-relations.ts` is the single Tombstone hook for Attachments, Reactions,
  and Mentions; read state, unread counts, unread Mention counts, and mention-based Thread
  participation are complete for Channels, DMs, and Threads; and the next migration number is
  **13**.
  DMs have no self, hide, leave, or close behavior; Channels have no rename, archive, delete,
  topic, description, owner, or Channel-role controls, and there is no private-Channel discovery.
  There is no self-signup, no email delivery unless the operator configures SMTP (see [Outbound email in production](deployment.md#outbound-email-in-production)), no hard User deletion, and no browsable member
  directory or rich profiles; the Admin surfaces are Members, Invitations, and Workspace settings,
  and the profile surface covers only the signed-in User's display name and password. The
  MemberPicker is reused by Channel member adds and DM start; Mention autocomplete uses the same
  active-Member/Conversation-access rules and email-free directory data.
- The full V1 deferred/out-of-scope list (search, email/push notifications, presence/typing,
  huddles, bots/workflows, external guests, native clients, multi-workspace tenancy, read receipts,
  mark-unread, and the other deferred product/operations items from the spec) and the release
  verification evidence are recorded in [docs/release-notes.md](docs/release-notes.md).
