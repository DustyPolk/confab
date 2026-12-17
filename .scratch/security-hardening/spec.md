# Security Hardening & Deepening

Status: ready-for-agent

## Problem Statement

A full architectural security review of the self-hosted Workspace revealed six concrete security and availability gaps caused by shallow policy modules and enforcement leaking across callers:

1. **Snapshot restore trusts untrusted manifest paths and loose Compose rules.** Restoring a backup runs with host privileges, yet allowlisted repository config entries accept arbitrary repository-relative target paths (including executable mode for the build script), Compose validation relies on a blocklist that permits omitted privilege-escalation guards or injected runtime environment overrides, and the deployment project name is not pattern-validated.
2. **Abuse controls leak policy into callers and leave denial-of-service gaps.** Unauthenticated callers can globally lock out any User by email across all IP addresses, rotate IPv6 host bits to bypass IP-keyed throttles and bloat the rate-limit table, and trigger unpaginated full-table pruning. Authenticated Admin Invite, password-reset, and Membership endpoints reset their own throttle buckets on success despite writing append-only tables, while Message posting, editing, Reactions, and Display name updates have no throttles and Reactions have no per-Message distinct-emoji cap.
3. **Avatar uploads bypass pre-body admission and unified local-R2 storage quotas.** Uploading an Avatar buffers up to 5 MiB into Worker heap memory before checking rate limits, skips pending-reservation caps and the Workspace-wide local-R2 byte quota enforced for Attachments, and Attachment cleanup sweeps are unbounded unlike Avatar cleanup sweeps.
4. **Every authenticated read amplifies single-Durable-Object writes and `/ws` authenticates twice.** Each authenticated HTTP read performs a synchronous SQLite session write and a five-table maintenance alarm scan, `/ws` runs session authentication and alarm scanning twice without an upgrade throttle, and browser cookie expiry drifts from server-side rolling expiry for long-lived tabs.
5. **HTTP security headers and CSP are split across four sites and overly permissive.** The SPA Content-Security-Policy allows outbound WebSockets to any arbitrary host and allows unused data-URI images, `Permissions-Policy` is omitted outside Caddy, SVG static assets are served without sandbox CSP, and immutable cache headers are applied without confirming an HTTP 200 status.
6. **Workspace Durable Object authorization and WebSocket frame discipline have three seam inconsistencies.** Directory reads skip the in-DO active-Membership re-check enforced by every other Member operation, the server-push-only WebSocket handler silently absorbs arbitrary client frames (allowing hibernation-wake floods), and posting into a DM with a deactivated DM participant is rejected on the DM-by-User route but permitted on the Conversation-by-ID and Reply routes.

## Solution

Deepen six existing architectural seams—without introducing speculative adapters or violating ADRs 0001–0005—so each security invariant lives in one authoritative module and holds uniformly across every caller:

1. **Snapshot Restore Policy & Compose Allowlist**: Pin every allowlisted snapshot config entry to its exact canonical target path and mode, validate the deployment project name against Compose's safe pattern, and replace the Compose key blocklist with a positive allowlist requiring mandatory privilege-escalation hardening and explicit network/port validation.
2. **Workspace Abuse-Control Module**: Centralize throttle policy definitions so IPv6 clients canonicalize to `/64` prefixes, sign-in throttling isolates per-IP+email pairs alongside a high emergency cap rather than enabling single-IP global lockout, state-mutating Admin endpoints do not reset their own buckets on success, bucket pruning runs in indexed bounded batches, Message/Reaction/Display-name mutations are throttled, and Messages enforce a hard cap on distinct Reaction emoji at both domain and SQLite layers.
3. **Unified Local-R2 Upload Admission & Cleanup Quotas**: Gate Avatar uploads through a pre-body admission seam that validates `Content-Length`, rate limits, tight pending-reservation caps, and a combined Workspace local-R2 byte quota (Attachments + active Avatars + pending Avatars) before reading bytes into memory, and drain both Attachment and Avatar cleanup queues with one bounded batch cleanup module.
4. **Interval-Rolled Session Auth & Single-Pass `/ws` Upgrade**: Throttle rolling session SQLite writes and alarm scheduling behind a coarse rolling interval (returning whether the session rolled so HTTP responses consistently refresh `Set-Cookie`), and collapse `/ws` authentication to a single authoritative Workspace DO check with an upgrade throttle.
5. **Centralized HTTP Security Policy & Tight CSP**: Consolidate baseline headers (including `Permissions-Policy`) and response-kind CSP into one HTTP security policy module applied uniformly to API JSON, SPA HTML, SVG assets, error fallbacks, Attachments, and Avatars, tighten `connect-src` to the exact Workspace origin, remove unused `data:` from `img-src`, and gate `immutable` caching on HTTP 200.
6. **Uniform Workspace DO Access & WebSocket Frame Discipline**: Require explicit actor authorization inside the Workspace DO transaction seam for every Member and Admin RPC (closing the directory gap), immediately close any WebSocket that sends unsolicited client frames with `1008 Policy Violation`, and enforce one consistent rule for deactivated DM participants across all posting routes.

## User Stories

### Snapshot Restore Policy & Compose Allowlist

1. As a Workspace operator restoring from a backup snapshot, I want every allowlisted repository config file to restore only to its exact canonical path, so that a tampered snapshot cannot overwrite arbitrary files or hooks in the repository checkout.
2. As a Workspace operator, I want snapshot validation to reject any config entry whose manifest path disagrees with the canonical path for its allowlisted name, so that path-swapping attacks fail before any file is staged or written.
3. As a Workspace operator, I want executable file permissions to be permitted only for the canonical build script target and never for arbitrary repository files, so that restore cannot plant executable files elsewhere in the checkout.
4. As a Workspace operator, I want Compose manifest validation to require `no-new-privileges:true` unconditionally on every container definition, so that omitting `security_opt` cannot silently weaken container hardening.
5. As a Workspace operator, I want Compose manifest validation to enforce a positive allowlist of approved container keys for the application and reverse proxy, so that injected directives such as inline `environment` overrides or unapproved hooks are rejected.
6. As a Workspace operator, I want Compose validation to verify reverse-proxy port and network bindings explicitly, so that a tampered Compose snapshot cannot expose internal backend ports or attach unexpected networks.
7. As a Workspace operator, I want restore to validate the snapshot's deployment project name against Docker Compose's safe naming pattern, so that malformed or flag-like project names are rejected before invoking container tooling.
8. As a Workspace operator, I want existing legitimate backups created by the backup script to continue passing validation and restoring cleanly, so that hardening does not break real recovery workflows.

### Workspace Abuse-Control Module

9. As an Admin or Member, I want failed sign-in attempts from another person's IP address not to lock me out of my own Workspace session from my legitimate IP address, so that an external attacker knowing my email cannot deny me access.
10. As a Workspace operator, I want sign-in throttling to limit brute-force attempts per `(client IP, email)` pair while still enforcing an IP-wide spraying budget and a high emergency per-email circuit breaker, so that both targeted credential stuffing and distributed password spraying are contained without easy single-IP lockout.
11. As a Workspace operator, I want IPv6 client addresses to be normalized to their `/64` network prefix before rate-limit bucketing, so that an attacker with an IPv6 allocation cannot rotate host bits to bypass unauthenticated throttles or flood the rate-limit table.
12. As a Workspace operator, I want rate-limit bucket maintenance pruning to delete expired rows in indexed, bounded batches, so that a burst of distinct rate-limit buckets cannot stall the single Workspace Durable Object event loop during cleanup.
13. As a Workspace operator, I want Admin Invite creation, Invite revocation, password-reset issuance, and Membership updates not to reset their own rate-limit buckets upon success, so that a runaway script or compromised Admin session cannot grow append-only audit tables without bound.
14. As a Workspace operator, I want successful credential-verification flows (such as sign-in and self-service password change) to retain targeted bucket resets where appropriate, encoded declaratively in the abuse-control policy rather than scattered across callers, so that reset semantics cannot drift.
15. As a Workspace operator, I want Message creation, Reply creation, Message editing, Reaction toggling, and Display name updates to be rate-limited per Member, so that a single noisy or abusive Member cannot saturate the single Workspace Durable Object or WebSocket fanout.
16. As a Member, I want normal conversational typing, reacting, and profile editing to remain well below the per-Member rate limits, so that abuse controls never interfere with everyday team chat.
17. As a Member or Workspace operator, I want each Message to accept at most a bounded number of distinct Reaction emoji (while still allowing additional Members to add their Reaction to an already-present emoji), so that no Member can permanently bloat Message payloads and realtime broadcasts with thousands of unique emoji.
18. As a Workspace operator, I want the per-Message distinct Reaction cap to be enforced both by the Reaction domain module (returning a structured client error) and by a SQLite database trigger, so that the invariant holds even across direct storage writes.
19. As a Workspace operator, I want all new rate-limit and Reaction-cap knobs to have sensible defaults and explicit documentation in the production environment template, so that self-hosted deployments can tune limits without reading source code.

### Unified Local-R2 Upload Admission & Cleanup Quotas

20. As a Workspace operator, I want Avatar uploads to reject oversized or rate-limited requests using `Content-Length` and the admission check before reading request bytes into Worker memory, so that a rate-limited Member cannot cause repeated 5 MiB heap allocations.
21. As a Workspace operator, I want Avatar uploads to reject chunked or missing-length uploads that exceed the 5 MiB limit incrementally and to enforce a tight cap on concurrent pending Avatar reservations per Member, so that in-flight uploads cannot accumulate unbounded pending R2 objects.
22. As a Workspace operator, I want active and pending Avatar bytes to count toward the same Workspace-wide local-R2 storage quota as Attachments, so that a Member cannot bypass the single-node disk budget through repeated Avatar uploads.
23. As a Member uploading an Avatar when the Workspace storage quota or pending cap is reached, I want a clear structured error response rather than a generic 500 failure, so that I understand why the upload was rejected.
24. As a Workspace operator, I want both Attachment and Avatar cleanup queues to drain in bounded batches with batched SQLite row deletion, so that a large backlog of expired or Tombstoned objects cannot block a single Durable Object maintenance transaction.
25. As a Workspace operator, I want Avatar rate-limit and pending-TTL environment variables documented in the production environment template, so that operators have full visibility into Avatar storage controls.

### Interval-Rolled Session Auth & Single-Pass WebSocket Upgrade

26. As a Workspace operator, I want authenticated HTTP reads to avoid writing to SQLite or scanning maintenance tables on every request when the session was recently rolled, so that loading a Conversation with many Avatars and Attachments does not serialize dozens of unnecessary Durable Object writes.
27. As a Member who keeps a single Workspace tab open across multiple days, I want my session cookie `Max-Age` to refresh whenever my server-side session expiry rolls forward on any authenticated request, so that my browser cookie never expires early while my server session is still active.
28. As a Workspace operator, I want session revocation, Deactivation, and expiry checks to remain strictly synchronous and immediate on every request even when rolling writes are skipped, so that reducing write amplification never delays cutting off revoked or deactivated Users.
29. As a Workspace operator, I want WebSocket upgrades to perform only one authoritative session check and alarm evaluation inside the Workspace Durable Object, so that each realtime connection does half the Durable Object work.
30. As a Workspace operator, I want WebSocket upgrade attempts to be rate-limited per User (and per client IP for unauthenticated handshakes), so that reconnect loops or floods cannot saturate the Workspace Durable Object.

### Centralized HTTP Security Policy & Tight CSP

31. As a Workspace operator, I want baseline HTTP security headers—including `Permissions-Policy`, `X-Content-Type-Options`, `X-Frame-Options`, and `Referrer-Policy`—to be emitted consistently on every Worker response including static assets and 500 error fallbacks, so that direct `workerd` deployments match Caddy-proxied deployments without header drift.
32. As a Workspace operator, I want the SPA Content-Security-Policy `connect-src` directive to allow WebSocket connections only to the exact configured Workspace origin (`ws:` or `wss:` matching `APP_URL`) rather than arbitrary external hosts, so that CSP meaningfully restricts exfiltration channels.
33. As a Workspace operator, I want `img-src` in the SPA Content-Security-Policy to allow only `'self'` and `blob:` (removing unused `data:`), so that the image policy matches actual application needs.
34. As a Workspace operator, I want Caddy's fallback CSP header to stay aligned with the Worker's tightened CSP directives, so that proxy and application policies never contradict one another.
35. As a Workspace operator, I want SVG static assets served by the Worker to carry a restrictive sandbox Content-Security-Policy, so that navigating directly to an SVG asset cannot execute scripts in the application origin.
36. As a Workspace operator, I want long-lived `immutable` cache headers on hashed static assets to be applied only on HTTP `200` responses, so that error responses (such as `405`) are never marked immutable.

### Uniform Workspace DO Access & WebSocket Frame Discipline

37. As a Workspace operator, I want the Member directory read inside the Workspace Durable Object to require an explicit `actingUserId` and verify an active Membership inside the transaction, so that every Member-scoped Durable Object operation obeys the same defense-in-depth invariant.
38. As a Workspace operator, I want the server-push-only WebSocket handler to immediately close any connection that sends an unsolicited client message frame with close code `1008` (Policy Violation), so that a misbehaving or malicious client cannot repeatedly wake a hibernated Durable Object with frame floods.
39. As a Member who has an existing DM with a User whose Membership was deactivated, I want posting into that DM to behave identically whether I send via the DM-by-User route, the Conversation-by-ID route, or a Thread Reply route—rejecting new Messages and Replies with a clear deactivated-participant error while preserving full read-only history—so that Deactivation semantics are consistent across every DM seam.

## Implementation Decisions

### 1. Snapshot Restore Policy & Compose Allowlist
- Consolidate allowlisted config file metadata into one declarative descriptor table inside the snapshot backup/restore module mapping each allowlisted config name (`env`, `compose`, `caddyfile`, `dockerfile`, `wrangler`, `package`, `lockfile`, `buildScript`) to its scope, exact canonical repository-relative path (for every repository-scoped entry), and maximum permitted file mode (`0o755` exclusively for `buildScript`, `0o644` for all others).
- Reject any snapshot manifest entry whose `originalPath` does not match the canonical path for its allowlisted `name` (while keeping `env` and `compose` pinned exclusively to the operator-supplied CLI/environment targets).
- Validate `manifest.deployment.projectName` against Docker Compose's safe project-name grammar (lowercase ASCII alphanumeric start, followed only by lowercase letters, digits, hyphens, or underscores, bounded length) during both manifest validation and restore execution.
- Convert Compose config validation from a blocklist of forbidden keys to a positive allowlist of approved top-level keys and per-service keys for both the application container and reverse-proxy container:
  - Explicitly disallow inline `environment` blocks (configuration flows solely through the validated `env_file`), lifecycle hooks, privilege escalations, host namespaces, and arbitrary volume mounts.
  - Make `security_opt` containing `no-new-privileges:true` (or `no-new-privileges`) mandatory on both containers rather than optional-if-present.
  - Validate the reverse proxy's `networks` (must join only approved Compose networks) and `ports` (only approved HTTP/HTTPS published ports, rejecting privileged host-path or unexpected port bindings).
  - Verify the existing production Compose file passes the stricter allowlist unchanged so operators need no Compose migration.

### 2. Workspace Abuse-Control Module
- Deepen the rate-limit and configuration modules into a policy-driven Abuse-Control module where every rate-limited action is declared in one policy table specifying its default window, attempt limit, environment-variable names, partition kind (`ip`, `ip_and_email`, `email`, `user`), and explicit `resetOnSuccess` boolean.
- **IPv6 canonicalization**: Inside client-IP resolution, parse IPv6 addresses (including compressed `::`, zone-stripped, and IPv4-mapped `::ffff:a.b.c.d` forms), normalize IPv4-mapped addresses to IPv4, and canonicalize native IPv6 addresses to their expanded `/64` network prefix (`<h1:h2:h3:h4>::/64`) before bucket key generation. Invalid or unparseable client IP headers fall back safely rather than creating unbounded arbitrary keys.
- **Sign-in throttling without single-IP global lockout**:
  - Replace the single low global per-email bucket (`10 / 900s`) with three coordinated checks consumed atomically on sign-in:
    1. Per-IP spraying bucket (`signInIp`, default `50 / 900s`).
    2. Per-`(clientIp, email)` targeted guessing bucket (`signIn`, default `10 / 900s`), reset on successful sign-in for that `(clientIp, email)` pair.
    3. High-threshold global per-email distributed-attack circuit breaker (`signInEmailGlobal`, default `100 / 900s`, configurable via env), preventing distributed credential stuffing across thousands of IPs without allowing a single external IP to lock out a legitimate User's IP.
  - Preserve dummy PBKDF2 work on unknown emails and uniform `401 invalid_credentials` responses.
- **Admin & Member mutation throttles**:
  - Remove `resetRateLimitBucket` on success from Invite creation, Invite revocation, password-reset creation, and Membership updates (`resetOnSuccess: false` in the policy table). Keep `resetOnSuccess: true` strictly on credential-guessing flows (`signIn` per-`(ip, email)` and `passwordChange`).
  - Add per-Member rate-limit policies with generous conversational defaults (all configurable via env and documented in the production env template):
    - Message & Reply creation (`messageSend`, default `120 / 60s`).
    - Message editing (`messageEdit`, default `60 / 60s`).
    - Reaction toggling (`reactionToggle`, default `120 / 60s`).
    - Display name update (`profileUpdate`, default `20 / 900s`).
    - WebSocket upgrade (`realtimeUpgrade` per User default `60 / 60s`, plus per-IP unauthenticated upgrade throttle `realtimeUpgradeIp` default `60 / 60s`).
- **Indexed bounded bucket pruning (Schema Migration 15)**:
  - Add an additive SQLite migration adding `expires_at TEXT` to `rate_limit_buckets` with an index on `expires_at`. Every bucket write stores the computed `expires_at = window_started_at + window_ms`.
  - Backfill or lazily handle pre-migration rows with `expires_at IS NULL` during pruning so existing databases upgrade cleanly without downtime.
  - Bound `pruneExpiredRateLimitBuckets` to a fixed batch size per maintenance sweep (e.g., `LIMIT 500`) and keep the maintenance alarm scheduled when more expired buckets remain.
- **Per-Message distinct Reaction emoji cap (Schema Migration 15)**:
  - Define a canonical shared constant (`MAX_DISTINCT_REACTIONS_PER_MESSAGE = 50`).
  - Enforce the cap in the Reaction domain module when adding an emoji not already present on that Message, returning HTTP `422` with structured error code `reaction_limit_reached`. Adding a Reaction with an emoji already present on the Message (by another Member) remains allowed.
  - Back the cap with a `BEFORE INSERT` SQLite trigger on `message_reactions` in Migration 15 checking distinct emoji count for `NEW.message_id` when `NEW.emoji` is not already present on that Message.

### 3. Unified Local-R2 Upload Admission & Cleanup Quotas
- **Pre-body Avatar admission**:
  - In the Avatar upload route, inspect `Content-Length` before reading the request body: reject missing/non-positive or `> 5 MiB` declared lengths immediately (`400` / `413`), and call `beginAvatarUpload` with the declared/upper-bound byte size *before* buffering request bytes into memory.
  - When `Content-Length` is absent (chunked transfer), enforce admission using `MAX_AVATAR_BYTES` as the conservative quota reservation before streaming into `readBoundedBytes`, then reconcile the exact `byteSize` upon completion (`setUserAvatar`) or release on failure/discard.
  - Keep incremental size enforcement in `readBoundedBytes` and magic-byte validation (`PNG`/`JPEG`/`WebP`) before writing to local R2.
- **Unified Workspace R2 quota & pending-Avatar cap**:
  - Deepen storage quota accounting inside the Workspace DO so Workspace-wide R2 bytes sum live + pending Attachments, active User Avatars (`users.avatar_byte_size`), and `pending_avatars.byte_size` against `ATTACHMENT_WORKSPACE_MAX_BYTES`.
  - Enforce a per-Member concurrent pending-Avatar reservation cap (default `2` in-flight `pending_avatars` rows per Member) inside `beginAvatarUpload`, returning structured HTTP `429` (`too_many_pending_avatars`) or `507` (`workspace_storage_quota_exceeded`) aligned with Attachment quota errors.
- **Unified bounded cleanup queue**:
  - Extract a single shared cleanup-queue SQL helper parameterized by table (`attachment_cleanup`, `avatar_cleanup`) enforcing `LIMIT 100` ordered by `queued_at ASC` and deleting processed rows via batched `IN (...)` queries (`queryInBatches`). Re-arm the maintenance alarm automatically whenever a sweep hits the batch limit.
  - Document `AVATAR_UPLOAD_RATE_LIMIT_MAX`, `AVATAR_UPLOAD_RATE_LIMIT_WINDOW_SECONDS`, `AVATAR_PENDING_TTL_SECONDS`, and new abuse-control env vars in the production environment example.

### 4. Interval-Rolled Session Auth & Single-Pass WebSocket Upgrade
- **Interval-gated session rolling**:
  - Define a rolling write interval (`SESSION_ROLL_INTERVAL_MS`, default `1 hour`) in the session module.
  - Inside `authenticateSession`, always verify `revoked_at IS NULL`, `nowMs < expires_at`, and active `Membership` synchronously. Only execute `UPDATE sessions SET last_used_at = ?, expires_at = ?` and mark `rolled: true` when `nowMs - Date.parse(last_used_at) >= SESSION_ROLL_INTERVAL_MS` (or when `last_used_at` is unparseable).
  - Schedule `ensure_alarm` from `authenticateSession` only when `rolled` is true (an unrolled read executes zero SQLite writes and zero alarm transactions).
  - Return `rolled: boolean` in the authenticated request context; in the central HTTP router's authenticated response path, automatically attach a refreshed `Set-Cookie` header whenever `auth.rolled === true` (unless the handler already set or cleared `Set-Cookie`, such as logout or password rotation). Keep `GET /api/auth/me` refreshing `Set-Cookie` as well when rolled or on explicit session bootstrap if needed, ensuring browser `Max-Age` stays synchronized with the 30-day server expiry within 1 hour.
- **Single-pass `/ws` upgrade**:
  - Have the Worker `/ws` route validate HTTP method (`GET`), `Upgrade: websocket`, exact `Origin`, and session cookie presence (without calling `authenticateSession` first), then forward directly to the Workspace Durable Object's `fetch` handler.
  - Inside `acceptRealtimeUpgrade`, run the single authoritative `authenticateSession` check plus the per-User / per-IP `/ws` upgrade rate limit and concurrent-socket cap (`MAX_WEBSOCKETS_PER_USER`), invoking `ensureMaintenanceAlarm` only when session state or rate-limit buckets changed.

### 5. Centralized HTTP Security Policy & Tight CSP
- Create one HTTP Security Policy module owning:
  - `BASELINE_SECURITY_HEADERS`: `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, and `Permissions-Policy: camera=(), microphone=(), geolocation=(), interest-cohort=()`.
  - `buildSpaContentSecurityPolicy(env)`: derives the exact WebSocket origin (`ws://<host>` or `wss://<host>`) from `resolveAppOrigin(env)` so `connect-src` is `'self' <exact-ws-origin>` instead of bare `ws: wss:`, and tightens `img-src` to `'self' blob:` (removing `data:`).
  - `SVG_SANDBOX_CONTENT_SECURITY_POLICY`: `default-src 'none'; style-src 'unsafe-inline'; sandbox` (or `default-src 'none'; sandbox`) applied whenever a static asset serves `image/svg+xml`.
- Route all Worker responses (API JSON, SPA HTML, static assets, SVG assets, Attachment/Avatar downloads, and 500 error fallbacks in logging) through this module so no path duplicates or drops headers.
- In static-asset serving, apply `Cache-Control: public, max-age=31536000, immutable` strictly when `response.status === 200`; non-200 responses receive `Cache-Control: no-store`.
- Update the Caddy production config fallback `?Content-Security-Policy` to match (`connect-src 'self' wss://{$TEAM_CHAT_DOMAIN}` and `img-src 'self' blob:`) while keeping its deferred `?` precedence so Worker sandbox CSP on Attachments, Avatars, and SVGs is never weakened.

### 6. Uniform Workspace DO Access & WebSocket Frame Discipline
- **Uniform in-DO actor authorization**:
  - Update `listMemberDirectory` to accept `{ actingUserId }` and verify `isActiveMember(sql, actingUserId)` inside its DO transaction, returning a typed `{ status: "forbidden" }` result on inactive/missing Membership so the route translates it to `401`/`403` consistently with every other Member RPC.
  - Audit all Workspace DO RPC methods on the transaction runner so no Member- or Admin-scoped RPC bypasses in-DO Membership/Role re-verification.
- **Strict server-push WebSocket frame handling**:
  - In `Workspace.webSocketMessage(ws, _message)`, close the socket immediately with WebSocket status code `1008` and reason `"Policy Violation"` (since the realtime protocol is strictly server-to-client push and the browser client never transmits frames).
- **Consistent deactivated-DM posting rule**:
  - Extend Conversation write authorization for DMs so sending a new Message (`POST /api/conversations/:conversationId/messages`) or a Thread Reply (`POST /api/messages/:messageId/replies`) into an existing DM checks that the *other* DM participant also holds an active Membership, returning the same `409 dm_participant_not_active` (`member_not_active`) error already returned by `POST /api/dm/:recipientUserId/messages`.
  - Preserve full read access, Reactions, Read position updates, and own-Message editing/deletion? Clarify explicitly: read access and Read position updates remain fully permitted so the active Member can still view and clear Unread state on historical DM Messages, while creating new Messages or Replies to a deactivated DM participant is consistently blocked across all posting routes.

## Testing Decisions

A good test asserts observable external behavior across the highest practical seam—HTTP status codes, structured error codes, response headers, WebSocket close frames, persisted SQLite/R2 state after operations, and host restore outcomes—without coupling to private helper names or internal SQL statement counts except where write-suppression or schema constraints are themselves the invariant being verified.

### Modules Under Test & Seams

1. **Snapshot Restore Policy & Compose Allowlist (Host Script Seam)**
   - Extend the existing backup and restore-process unit/temp-dir suites to verify:
     - Every allowlisted repo config entry restores only to its exact canonical path; mismatched `originalPath` (such as a `.git/hooks/*` target under `buildScript` or `caddyfile`) is rejected before any file write.
     - Compose validation rejects missing `security_opt`, unknown service keys, injected `environment` blocks, unauthorized proxy ports/networks, and unsafe `projectName` values, while accepting the real production Compose config.
   - Prior art: existing backup manifest and temp-directory restore test suites.

2. **Workspace Abuse-Control Module (Live `workerd` HTTP Seam + `node:sqlite` Domain Seam)**
   - Live `workerd` integration tests (with `TRUST_PROXY_CLIENT_IP=true`):
     - Exhausting `signIn` failures from IP A for a Member's email does not block that Member signing in from IP B, while exceeding the global emergency cap throttles distributed attempts.
     - Varying host bits within the same IPv6 `/64` shares one throttle bucket.
     - Repeated successful Admin Invite creations, password resets, and Member updates hit their configured rate limits instead of resetting on success.
     - Message sending, Reply sending, Message editing, Reaction toggling, and Display name updates enforce `429` with `Retry-After`.
     - Adding a 51st distinct emoji to a Message fails with `422 reaction_limit_reached`, while a second Member adding an already-present emoji succeeds.
   - In-process `node:sqlite` + controllable `nowMs` unit tests:
     - IPv6 `/64` canonicalization (compressed, full, IPv4-mapped, invalid inputs), indexed bounded pruning (`LIMIT`) with legacy `NULL` `expires_at` compatibility, Migration 15 schema + `message_reactions_distinct_emoji_limit` trigger enforcement.
   - Prior art: existing rate-limit, auth, invites, reactions, and migrations unit and integration suites.

3. **Unified Local-R2 Upload Admission & Cleanup Quotas (Live `workerd` HTTP Seam + `node:sqlite` Domain Seam)**
   - Live `workerd` integration tests:
     - Rate-limited or oversized (`Content-Length > 5 MiB`) Avatar upload is rejected before body storage, pending-Avatar cap returns structured `429`, and combined Attachment + Avatar bytes enforce the Workspace storage quota (`507`).
     - Alarm-driven cleanup drains both Attachment and Avatar queues reliably.
   - In-process `node:sqlite` unit tests:
     - Unified Workspace quota arithmetic across live/pending Attachments and active/pending Avatars, concurrent pending-Avatar cap, and bounded `LIMIT 100` batch cleanup across both queues.
   - Prior art: existing avatar-lifecycle, attachment-cleanup, and avatars/attachments integration suites.

4. **Interval-Rolled Session Auth & Single-Pass WebSocket Upgrade (Live `workerd` Seam + `node:sqlite` Clock Seam)**
   - In-process `node:sqlite` unit tests with controllable `nowMs`:
     - Repeated `authenticateSession` calls inside `SESSION_ROLL_INTERVAL_MS` keep `last_used_at`/`expires_at` unchanged (`rolled: false`) and schedule no alarm, while still immediately rejecting revoked sessions or deactivated Memberships; calls at or past `SESSION_ROLL_INTERVAL_MS` roll expiry forward (`rolled: true`) and schedule maintenance.
   - Live `workerd` integration tests:
     - Authenticated responses automatically re-issue `Set-Cookie` when rolled, `/ws` authenticates cleanly in one pass, and rapid `/ws` upgrade attempts hit `429 rate_limited`.
   - Prior art: existing session, do-effects, auth, and realtime test suites.

5. **Centralized HTTP Security Policy & Tight CSP (Live `workerd` HTTP Seam + Pure Router Seam)**
   - Live `workerd` integration tests across API JSON, SPA HTML, `/favicon.svg`, hashed assets, 404/405/500 responses, Attachments, and Avatars asserting `Permissions-Policy`, exact-origin `connect-src` (no bare `ws:`/`wss:`), `img-src 'self' blob:` (no `data:`), SVG sandbox CSP, and `200`-only `immutable` caching.
   - Pure router unit tests covering all response kinds plus a config test verifying the Caddy production file's CSP matches the tightened directives.
   - Prior art: existing router, http-hardening, health-and-spa, and logging test suites.

6. **Uniform Workspace DO Access & WebSocket Frame Discipline (Live `workerd` Seam + `node:sqlite` Seam)**
   - In-process `node:sqlite` unit test verifying `listMemberDirectory({ actingUserId })` rejects inactive/deactivated Users inside the DO transaction.
   - Live `workerd` integration tests verifying client-sent text/binary frames on `/ws` trigger immediate `1008` closure, and posting a Message or Reply to a DM with a deactivated DM participant consistently returns `409` across `/api/dm/:userId/messages`, `/api/conversations/:id/messages`, and `/api/messages/:id/replies` while reads and Read position updates remain allowed.
   - Prior art: existing workspace-and-directory, realtime, and dms test suites.

## Out of Scope

- Replacing invite-only local authentication with OIDC/SSO, passkeys, MFA, or SMTP email verification (governed by ADR-0004).
- Sharding the singleton Workspace Durable Object into per-Conversation Durable Objects or adding multi-node HA (governed by ADR-0001).
- Adding Admin read/moderation override for private Channels or DMs (governed by ADR-0003).
- Adding external WAF/CDN infrastructure, virus/malware scanning for uploaded Attachments, or end-to-end encryption.
- Rewriting the frontend Markdown parser or changing Attachment/Avatar binary formats (audited and verified solid).

## Further Notes

- All schema additions are strictly additive in Migration 15 so existing production backups and live SQLite databases upgrade cleanly on boot without manual intervention.
- All six items preserve ADRs 0001–0005 without modification; Candidate 3 strengthens ADR-0005's single-module local-R2 containment invariant, and Candidate 4 directly protects ADR-0001's single-DO serialization model.
- Existing `GLOSSARY.md` domain terms cover every concept in this spec; no glossary changes are required.
