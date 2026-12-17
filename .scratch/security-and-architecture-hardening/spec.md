# Team Chat V1.1 — Security Hardening, Architectural Deepening & Codebase Cleanup

Status: ready-for-agent

## Problem Statement

Team Chat V1 has a sound core—strong password hashing, hashed random tokens, strict Markdown AST rendering, isolated local R2 Attachments, and private Conversation isolation—but a post-V1 security and architecture review uncovered high-severity denial-of-service, brute-force, privilege-escalation, and privacy-oracle gaps alongside shallow, duplicated modules that spread security and state invariants across dozens of call sites.

Specifically, self-hosters and Workspace Members face concrete operational and security risks:

- **Workspace-wide lockout and brute-force bypass:** unauthenticated sign-in, setup, Invite, and password-reset endpoints share single global rate-limit buckets that reset on any successful check. Ten failed requests from an unauthenticated attacker lock every legitimate User out of signing in for 15 minutes, while an attacker with any Member credentials (or any legitimate teammate signing in) resets the global counter and permits unlimited password guessing against an Admin.
- **Unauthenticated memory exhaustion:** the JSON body reader only rejects oversized payloads up front when a `Content-Length` header is present. Chunked requests without `Content-Length` are buffered up to Caddy's 30 MB edge limit into Worker heap memory before authentication or rate limiting runs, letting a small burst of concurrent requests exhaust the single-node `workerd` process.
- **Root-level host compromise during snapshot restore:** the snapshot restore script runs as `root` and accepts arbitrary external absolute paths, 4-digit setuid/setgid octal modes, and arbitrary Docker Compose container definitions from an unsigned snapshot manifest. It writes files to disk before validating the restored Compose and runtime settings, and rollback leaves newly created files behind.
- **Missing browser defense-in-depth headers:** Caddy and static-asset responses omit `Strict-Transport-Security`, `X-Frame-Options`, SPA `Content-Security-Policy`, global `X-Content-Type-Options`, and `Referrer-Policy`.
- **Private Conversation Message existence oracle:** Message edit/delete and Reaction routes return different `404` error codes for a nonexistent Message (`message_not_found`) versus an existing Message inside a private Channel or DM the caller cannot access (`channel_not_found`), leaking existence across ADR-0003's privacy seam.
- **Single-node resource exhaustion by an authenticated Member:** any active Member can fill the shared `/data` volume (halting SQLite writes and backups) through uncapped 25 MB Attachment uploads, saturate the single Workspace Durable Object event loop by opening hundreds of concurrent `/ws` sockets (triggering uncached per-socket SQL queries across multiple post-commit fanout passes), or stall transactions with quadratic inline Markdown scans and ~400 N+1 SQL hydration queries per 100-Message page.
- **Structural shallowness and drift:** HTTP Origin checks, canonical error responses, rate-limit resolvers, Message/Reply/DM ingestion, realtime fanout targeting, Invite/password-reset lifecycles, SPA routes, and the 1,000+ line Web Conversation and Thread timelines are duplicated across shallow modules. Unused pure-JS "shadow specification" functions duplicate SQL Unread queries with zero production callers, leaving unit tests disconnected from real behavior, while dead helpers, duplicate logging, and a 384 KB monolithic README add maintenance drag.

## Solution

This effort hardens Team Chat's security posture and deepens its architecture in one coordinated pass without changing the single-node `workerd` + Workspace Durable Object + Caddy topology (ADR-0001 through ADR-0005) or breaking V1 product behavior:

1. **Deepen the Worker HTTP request and response seam and add Caddy edge headers:** stream-cap JSON bodies incrementally so chunked oversized requests abort immediately, enforce Origin centrally on all non-safe HTTP methods, collapse duplicated auth/error mappers into one canonical HTTP module that emits byte-identical `404` responses for unknown and inaccessible private/DM Messages, and ship strict HSTS, framing, `nosniff`, referrer, and CSP headers across Caddy and static assets.
2. **Partition rate limiting and prune lifecycle state:** replace global unauthenticated buckets with composite buckets keyed by Caddy-overwritten trusted client IP and (for sign-in) normalized target email, resetting only the matching key on success; collapse 10 repetitive config resolvers into a typed policy table; add Channel-creation rate limiting and current-session token rotation on password change; and sweep expired sessions and rate-limit rows in the Workspace Durable Object maintenance alarm.
3. **Lock down snapshot restore behind a verified allowlist seam:** validate allowlisted config entry names, masked non-setuid file modes, and strict two-container Compose structure in memory before touching disk, delete newly created files on rollback, restrict restored env-file permissions to `0640`, and deduplicate production smoke helpers onto the shared operational helpers module.
4. **Deepen the Realtime Hub:** enforce a per-User WebSocket connection cap, move Mention and Read-position recipient targeting out of the Workspace Durable Object into the Realtime Hub, and collapse 5 duplicated loops and 2–3 post-commit passes into a single memoized snapshot fanout pass per mutation.
5. **Unify Message ingestion, batched hydration, linear-time Markdown, and Attachment quotas:** enforce Attachment upload throttling, per-User pending upload caps, and Workspace-wide Attachment byte quotas; bound inline Markdown scanning to linear time; unify root, Reply, and DM Message insertion; eliminate N+1 Attachment and Thread-summary SQL queries via batched lookups; and consolidate local R2 transport primitives behind one Attachment storage module.
6. **Deepen the Web client and remove dead/shadow code:** unify the duplicated Conversation and Thread stream/composer logic into one deep Web Message-stream module, delete the shallow Channel timeline pass-through, merge Invite and password-reset token link stacks (surfacing `createdBy` on pending reset summaries for peer Admin visibility), consolidate SPA routes and click guards, delete unused shadow-spec Unread functions and dead helpers, unify Workspace logging, share API response types with integration tests, and trim the monolithic README into focused operational docs.

## User Stories

### HTTP request safety, edge headers, and private Conversation opacity

1. As a self-hoster, I want oversized chunked JSON requests rejected immediately while streaming with `413` before buffering into memory, so that unauthenticated attackers cannot crash `workerd` with out-of-memory floods.
2. As a self-hoster, I want every non-safe HTTP method (`POST`, `PATCH`, `PUT`, `DELETE`) automatically verified against the allowed `Origin` at one central Worker seam, so that no existing or future route can accidentally omit CSRF protection.
3. As a Member, I want every SPA page and HTTP response to carry strict `X-Frame-Options`, `X-Content-Type-Options`, `Referrer-Policy`, and `Content-Security-Policy` headers (and `Strict-Transport-Security` over HTTPS), so that my session and Workspace actions are protected against clickjacking, MIME sniffing, protocol downgrade, and script injection.
4. As a Member, I want Attachment downloads to retain their stricter `Content-Security-Policy: default-src 'none'; sandbox` header even after global Caddy/SPA security headers are added, so that untrusted Attachment downloads remain fully sandboxed.
5. As a Member in a private Channel or DM, I want Message edit, Message delete, Reaction add, and Reaction remove endpoints to return the exact same `404` response for an inaccessible private Conversation Message ID as for a nonexistent Message ID, so that outsiders and non-member Admins cannot probe whether a Message exists in a private Conversation.
6. As a maintainer, I want route parsing, session/Admin authentication, Origin checks, and canonical domain-to-HTTP error mapping to live in one deep HTTP module, so that changing a security header or privacy response updates every route at once.

### Partitioned rate limiting, session hygiene, and lifecycle pruning

7. As a User, I want unauthenticated sign-in, setup, Invite, and password-reset rate limits partitioned by trusted client IP (and by normalized target email for sign-in), so that ten bad requests from an attacker cannot lock the entire Workspace out of signing in.
8. As an Admin, I want a successful sign-in or token inspection to reset only the matching `(client IP, target email)` or matching client-IP bucket rather than a global bucket, so that an attacker cannot bypass brute-force throttling by signing in as their own Member or waiting for a teammate to sign in.
9. As a self-hoster, I want Caddy to overwrite any client-supplied forwarded-IP header with the real peer address before proxying to `workerd`, so that external clients cannot spoof IP headers to evade per-IP rate limits.
10. As a User changing my password, I want my current session token rotated to a fresh cookie while all my other sessions are revoked, so that any previously observed session token stops working immediately.
11. As a self-hoster, I want Channel creation rate-limited per Member, so that a compromised Member cannot rapidly probe private Channel slugs or spam immutable Channels.
12. As a self-hoster, I want expired and revoked session rows and expired rate-limit bucket rows pruned automatically during Workspace Durable Object maintenance alarms, so that SQLite storage does not grow without bound.
13. As a self-hoster, I want all existing rate-limit environment variable names and defaults preserved while backed by one typed policy table, so that operational configuration stays backward-compatible and consistent.

### Verified snapshot restore and operational script hygiene

14. As a self-hoster running snapshot restore as `root`, I want the restore workflow to allowlist only known deployment configuration entries and reject arbitrary external paths, so that a tampered backup manifest cannot overwrite arbitrary host files such as cron jobs or SSH keys.
15. As a self-hoster, I want restored configuration file modes stripped of setuid, setgid, and sticky bits and bounded to safe non-executable or owner/group-restricted permissions, so that a tampered manifest cannot plant privileged binaries on the host.
16. As a self-hoster, I want the restored Docker Compose file validated in memory before any files are written to disk—ensuring only the expected `workerd` and `caddy` containers exist without `privileged` escalation, unexpected capabilities, or arbitrary host bind mounts—so that a tampered snapshot cannot launch malicious containers.
17. As a self-hoster, I want restore rollback to delete any newly created configuration files in addition to restoring pre-existing ones, so that a failed restore leaves no attacker-dropped or orphaned files behind.
18. As a self-hoster, I want production environment files recommended and checked at restrictive permissions (`0640` with appropriate group ownership rather than world-readable `0644`), so that future deployment secrets are not exposed to unprivileged local users.
19. As a maintainer, I want the production smoke script to reuse the shared operational helpers module instead of duplicating Docker, Compose, polling, HTTP, and pinned-image helpers, so that operational drift stops occurring across scripts.

### Realtime Hub quotas and single-pass fanout

20. As a self-hoster, I want concurrent `/ws` connections capped per User, so that a single Member cannot exhaust memory or CPU by opening hundreds of idle WebSockets.
21. As a Member using multiple tabs or devices, I want excess WebSocket upgrades handled predictably (either evicting the oldest socket for that User or rejecting with a clear rate-limit/capacity status and clean client behavior), so that normal multi-tab usage keeps working smoothly while runaway socket floods are blocked.
22. As a self-hoster, I want every realtime fanout to check session validity and Conversation access at most once per unique session and User within a single post-commit transaction—delivering Message and Read-position frames together—so that active Conversations do not saturate the single Workspace Durable Object event loop.
23. As a maintainer, I want Mention, self-Mention, Thread-participation, and socket-tag delivery rules encapsulated inside the Realtime Hub rather than scattered across the Workspace Durable Object, so that realtime delivery behavior has full locality.

### Message ingestion, hydration performance, Markdown safety, and Attachment quotas

24. As a self-hoster, I want Attachment uploads governed by a per-Member upload rate limit, a per-Member cap on unclaimed pending Attachments (count and bytes), and a configurable Workspace-wide total Attachment byte quota, so that one Member cannot fill the shared `/data` volume and halt SQLite writes or nightly backups.
25. As a Member whose upload exceeds the pending cap, upload rate limit, or Workspace quota, I want a clear structured error response (`429` or `413`/`507` as appropriate) without leaving orphaned R2 objects behind, so that I understand why the upload was rejected and disk space stays clean.
26. As a Member sending or reading a 10,000-code-point Message containing adversarial unclosed Markdown delimiters (such as repeated `<!--`, `*`, or `[`), I want Markdown and Mention parsing to run in linear time `O(N)`, so that neither the Workspace Durable Object nor viewer browsers freeze.
27. As a Member loading a Conversation timeline or Thread, I want Attachments and Thread summaries hydrated via batched SQL queries rather than per-Message N+1 queries, so that 100-Message pages load with minimal Workspace Durable Object latency.
28. As a maintainer, I want root Message, Reply, and first-DM Message creation to share one atomic ingestion implementation and one batched SQLite `IN`-clause helper, so that idempotency, Attachment claiming, Mention resolution, and Thread participation stay identical everywhere.
29. As a maintainer, I want all local R2 operations (`put`, `get`, `delete`, `head` health probe, and queued cleanup retry) routed through one Attachment storage module, so that ADR-0005's single-module storage containment holds in practice without adding premature multi-backend indirection.

### Web Message stream, one-time token links, routes, and cleanup

30. As a Member reading and posting in Channels, DMs, and Threads, I want optimistic sending, retries, editing, deleting, Reactions, sequence-gap resync, reconnect recovery, Attachment drafts, `@handle` autocomplete, and Read-position advancement to behave identically across timelines and Thread panels, so that race-condition fixes apply everywhere at once.
31. As an Admin managing Members, I want each active pending password-reset summary to show which Admin (`createdBy`) generated it, so that peer Admins can detect unauthorized reset-link creation that could otherwise be abused to access another Member's private Conversations.
32. As a User opening an Invite or password-reset link, I want token extraction, immediate address-bar fragment scrubbing, `hashchange` handling, and inspection error states handled by one shared token-link lifecycle, so that token-handling security is identical across both flows.
33. As a Member clicking internal links with modifier keys (Cmd/Ctrl/Shift/Alt or middle-click), I want every SPA navigation link to share one route parser and click-guard helper, so that browser-native new-tab behavior works consistently on every page.
34. As a maintainer, I want unused shadow-spec Unread functions, dead helpers, unused imports, duplicate Workspace logging (which skipped safe error-name sanitization), hand-mirrored integration test API types, and internal-only test exports removed, so that tests cross real module interfaces and the codebase stays lean and navigable.
35. As a self-hoster and maintainer, I want the monolithic README trimmed so top-level orientation and runbooks are fast to scan while detailed historical release notes and test inventories live in dedicated documentation, so that finding operational guidance takes seconds rather than wading through hundreds of kilobytes.

## Implementation Decisions

### 1. Worker HTTP Request & Response Module and Caddy Edge Headers

- **Deep HTTP module:** Consolidate method verification, streaming JSON body reading, central non-safe-method Origin enforcement, session and Admin authentication guards, typed URL segment decoding (fixing the inconsistent manual decoding on Admin Invite revocation), Workspace Durable Object lookup, and canonical domain-status-to-HTTP error mapping into one deep Worker HTTP module. Individual route modules shrink to narrow declarative handlers (request validation, Workspace call, and success payload shaping).
- **Streaming byte-capped JSON reading:** Replace the buffered `request.text()` read in the JSON body reader with an incremental stream reader over `request.body.getReader()` that counts UTF-8 bytes chunk by chunk and cancels the stream with `413 payload_too_large` immediately once `totalBytes > maxBytes` (while keeping the fast `Content-Length` pre-check and `allowEmpty` support). Apply this uniformly across all JSON routes, including all unauthenticated setup, login, Invite, and password-reset endpoints.
- **Central Origin guard:** Enforce the existing allowed-Origin check centrally in the API dispatcher for every request whose HTTP method is not `GET`, `HEAD`, or `OPTIONS` before any route handler runs (while keeping the `/ws` WebSocket upgrade Origin check at the upgrade seam). Remove the 22 per-route manual Origin calls.
- **Opaque private-Conversation Message errors (ADR-0003):** Standardize Message-scoped and Reaction-scoped domain/HTTP error mapping so that both an unknown Message ID and an existing Message ID belonging to an inaccessible private Channel or DM map to a single byte-identical `404` response (`{ "error": { "code": "message_not_found", "message": "Message not found." } }`). Public Channel non-members on accessible public Channels retain `403 channel_member_required` only where public Channel discoverability applies (or if policy prefers complete Message-ID opacity for unjoined public Channels too, preserve consistency with existing public-Channel contracts while guaranteeing zero distinction between nonexistent and inaccessible private/DM Messages).
- **Security headers at Caddy and Worker seams:**
  - In Caddy production ingress, attach baseline security headers to all responses: `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Permissions-Policy` disabling unneeded sensitive browser features (camera, microphone, geolocation, payment, usb), and `Strict-Transport-Security: max-age=31536000; includeSubDomains` on HTTPS responses.
  - Attach a strict SPA `Content-Security-Policy` (`default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; font-src 'self'; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'`) on HTML/SPA responses (ensuring Avatar data URIs or inline previews used by the SPA continue to work without `'unsafe-inline'` scripts). Use Caddy deferred/conditional header rules (`?Content-Security-Policy` or route-scoped matchers) so `/api/attachments/*` downloads always keep their stricter Worker-set `Content-Security-Policy: default-src 'none'; sandbox` header without duplication or weakening.
  - Also set `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and `X-Frame-Options: DENY` on Worker JSON and static-asset responses so direct `workerd` deployments (including integration tests and local dev) enforce baseline headers even without Caddy.

### 2. Partitioned Rate Limiting, Policy Table, Session Rotation, and Maintenance Pruning

- **Trusted client IP forwarding seam:** Configure Caddy ingress to overwrite a dedicated trusted client-IP header (such as `X-Team-Chat-Client-Ip` set to Caddy's verified `{remote_host}`) on every proxied request, stripping any client-supplied value at the edge. Introduce an explicit opt-in Worker configuration flag (enabled in production Compose behind Caddy, configurable in integration tests, and defaulting safely when running directly without a trusted proxy) so Worker code only trusts that header when configured to run behind the reverse proxy; otherwise it falls back to a safe non-spoofable default key.
- **Partitioned rate-limit buckets:**
  - Replace static global bucket strings for unauthenticated endpoints with composite bucket keys:
    - Setup (`POST /api/setup`): keyed by `(setup, clientIp)`.
    - Sign-in (`POST /api/auth/login`): dual-bucket check—throttle BOTH `(sign_in_ip, clientIp)` AND `(sign_in_email, normalizedEmail)` (using a higher IP ceiling than per-email so a NAT office does not trip on normal team sign-ins, while a single target email cannot be brute-forced across IPs and one IP cannot spray across emails). On successful sign-in, reset ONLY the `(sign_in_email, normalizedEmail)` bucket (or a `(sign_in_ip_email, clientIp, normalizedEmail)` bucket)—never reset the global or IP-wide bucket.
    - Invite inspect/accept and password-reset inspect/accept: keyed by `(endpoint, clientIp)`. Do not reset the IP bucket on valid inspection (or bound reset strictly to token-scoped success where it cannot clear failed-guess budgets for other tokens).
    - Add a per-Member Channel-creation rate limit (`channel_create:<userId>`) to curb noisy private-slug probing and immutable Channel spam.
    - Add a per-Member Attachment-upload rate limit (`attachment_upload:<userId>`).
- **Typed policy table and consolidated rate-limit module:** Replace the 10 pairs of default constants and 10 copy-pasted resolver functions in Worker configuration with a single typed policy table mapping each policy name to its env var keys and defaults, resolved by one `resolveRateLimit(env, policy)` function. Have the Worker `Env` type extend `ConfigEnv` instead of duplicating fields. Fold the pure fixed-window math helper into the rate-limit module as an internal detail (exposed only where pure-function unit testing needs the policy/window interface). Keep all existing V1 environment variable names 100% backward-compatible.
- **Session rotation on password change:** Update `POST /api/auth/me/password` so that after verifying the current password and updating the hash, it issues a fresh session ID and 256-bit token, sets a new `Set-Cookie` header on the HTTP response, revokes all prior sessions for that User (including the old current session), and updates/closes any stale WebSocket connections bound to the old session cleanly.
- **Maintenance pruning:** Extend the Workspace Durable Object maintenance alarm (which currently runs pending Attachment expiry and R2 cleanup) to also prune expired or revoked `sessions` rows (past a small grace window if needed for in-flight revocation visibility) and expired `rate_limit_buckets` rows, keeping SQLite tables bounded over long-running deployments.

### 3. Verified Snapshot Restore Seam and Operational Script Sharing

- **Restore configuration allowlist seam:** Introduce a dedicated in-memory restore-verification module used by snapshot validation and restore before any host file is touched:
  - Allowlist `manifest.config.files[].name` strictly to the known deployment config set (`compose`, `env`, `caddyfile`, `dockerfile`, `wrangler`, `package`, `lockfile`, `buildScript`). Reject unknown entry names.
  - Disallow arbitrary `scope: "external"` target paths from the manifest. Only `env` and `compose` may resolve outside the repository root, and only to the operator-supplied CLI/environment paths (`TEAM_CHAT_ENV_FILE`, `TEAM_CHAT_COMPOSE_FILE`), never to an untrusted `entry.originalPath` recorded in the manifest. All other allowlisted entries must resolve strictly within the repository root via canonical path containment checks (rejecting symlinks and traversal).
  - Mask and validate octal file modes: reject any 4-digit mode containing setuid, setgid, or sticky bits (`mode & 0o7000 !== 0`), and enforce safe maximum permissions (at most `0644` for config files, `0640` for `env`, and `0755` only if an allowlisted build script requires execute permission).
- **In-memory Compose verification before disk writes:** Parse and validate the restored Compose content *in memory* before writing any config file to disk. Verify that:
  - Only the expected `workerd` and `caddy` Compose entries exist (no extra containers).
  - Neither container sets `privileged: true`, host network/PID/IPC namespaces, unexpected Linux capabilities, or unapproved host bind mounts.
  - Pinned image references (`workerd` and `caddy`) match the supported versions and constraints.
- **Complete rollback and env permissions:** Track newly created config paths during restore so rollback removes files that did not previously exist (`!previous.existed`) in addition to restoring backups of overwritten files. Update restore/deployment guidance and permission checks to prefer `0640` (with non-world-readable group access for UID/GID 65532 where needed) for the production environment file.
- **Operational script deduplication:** Refactor the production smoke script to import shared command execution, Compose invocation, polling, HTTP/HTTPS fetching, container inspection, and pinned-image constants from the shared operational helpers module instead of maintaining private copies.

### 4. Deepened Realtime Hub (Single-Pass Memoized Fanout & Socket Quotas)

- **Per-User WebSocket quota:** Enforce a configurable maximum concurrent WebSocket limit per User (default e.g. `16` sockets per User) inside WebSocket upgrade acceptance. When a User opens a connection at or above the limit, either evict the User's oldest socket cleanly with a dedicated close code or reject the upgrade with `429` (evicting oldest idle socket or rejecting with `429` must be deterministic and documented; prefer evicting the oldest socket up to a burst limit OR rejecting with `429`—decision: reject excess upgrades beyond the per-User cap with `429 rate_limited` and a clear error code, while setting the default cap to `16` per User so legitimate multi-tab/multi-device use never hits it while abusive connection loops are bounded cleanly without thrashing active tabs).
- **Single-pass memoized fanout engine:** Replace the 5 duplicated socket-iteration loops in the Realtime Hub with one internal `deliverToSockets` engine executed inside a **single** post-commit `transactionSync` per mutation. Within that transaction, memoize:
  - session and Membership revocation checks per `(sessionId, userId)` (so 16 sockets on the same session execute 1 SQL check, not 16), and
  - `checkConversationAccess` per `(conversationId, userId)`.
- **High-level domain event publishers:** Move Mention, self-Mention, Thread-participation, and Read-position recipient targeting out of the Workspace Durable Object into high-level Realtime Hub publisher functions (`publishMessageCreated`, `publishMessageEdited`, `publishMessageDeleted`, `publishReplyCreated`, `publishReactionUpdated`, `publishConversationUpdated`, `publishReadStateUpdated`). Each publisher emits both Conversation/Message frames and affected-User `read-state.updated` frames in that single memoized snapshot pass instead of 2–3 separate transactions.
- **Internalize socket tags:** Absorb the tiny socket-tag serialization module into the Realtime Hub as an internal implementation detail.

### 5. Unified Message Ingestion, Batched Hydration, Linear-Time Markdown, and Attachment Quotas

- **Attachment storage quotas and upload throttling:**
  - Enforce three configurable guards in Attachment upload and pending metadata creation:
    1. Per-Member upload rate limit (via the unified rate-limit policy table).
    2. Per-Member pending (unclaimed) Attachment cap (default e.g. max `20` pending Attachments and `250 MB` pending bytes per User).
    3. Workspace-wide total Attachment byte quota across pending + claimed Attachments (configurable via environment variable, e.g. default `5 GB`, checked atomically inside `createPendingAttachment` from SQLite metadata).
  - Check pending and Workspace quotas before streaming bytes into R2 (and enforce atomically on reservation/commit inside SQLite so concurrent uploads cannot race past the quota, cleaning up any R2 object immediately if final reservation fails). Return structured `429` for upload rate limits and `413` / `507` (`attachment_quota_exceeded` / `pending_attachment_limit_exceeded`) for quota breaches.
- **Single Attachment storage containment module (ADR-0005):** Consolidate the four local R2 transport operations (`put` known-length stream, `get` stream + header metadata, `delete` object + queued cleanup retry loop, and non-mutating `_health/probe` `head`) into one Attachment storage module invoked by both the Attachment HTTP route and the Workspace Durable Object alarm/health probe. Keep it concrete to the local R2 binding (no speculative multi-backend port—one adapter is a hypothetical seam). Update the ADR-0005 Addendum to reflect single-module containment.
- **Unified Message ingestion:** Merge the duplicated atomic insertion logic across `sendMessage`, `sendReply`, and `sendDirectMessage` into one internal `insertMessageInConversation` implementation accepting an optional `rootMessageId`. Eliminate the double idempotency and double pending-Attachment checks currently performed by `sendDirectMessage` before delegating to `sendMessage`. Collapse the duplicated root/Reply send validation into one internal validator parameterized by root-ID error text.
- **Batched hydration and SQLite batch helper:**
  - Add batched `listAttachmentsByMessage` and batched `readThreadSummaries` queries to Message hydration so rendering a 100-Message page executes a small constant number of batched queries instead of ~400 N+1 queries.
  - Extract one internal SQLite `IN`-clause chunking helper (respecting the Durable Object's 100-bind-parameter ceiling with 50-item chunks) and replace all 10 hand-rolled batching loops across the domain modules.
- **Linear-time Markdown and Mention scanning:** Refactor inline Markdown scanning (`tryMatchHtml`, `tryParseLink`, `findClosingEmphasis`) to avoid `source.slice(start)` allocations inside loops (using sticky/indexed matching) and track failed closing-delimiter searches during an inline pass so unclosed delimiters (`<!--`, `[`, `*`, `_`, `` ` ``, `~`) never rescan the remainder of the string repeatedly. Guarantee `O(N)` worst-case time on 10,000-code-point inputs in both the Workspace Durable Object (`extractMentionHandles`) and browser rendering.

### 6. Deepened Web Message Stream & Composer Module

- **Delete shallow pass-through:** Remove the single-caller `ChannelTimeline` pass-through module and pass the 4 Channel-specific properties directly from the Channel page.
- **Deep Message stream & composer module:** Extract the ~600+ lines duplicated between the Conversation timeline and the Thread panel into one deep Web Message-stream module (controller hook + shared composer + older-history pagination control) parameterized by scope (`conversation` or `thread`). Behind one narrow interface, encapsulate:
  - cursor pagination (`loadOlder`),
  - optimistic send, retry, and client idempotency reconciliation,
  - edit, delete, and Reaction mutations (including `409 message_deleted` refetch and `401`/`403`/`404` handling),
  - realtime event dispatch, `observedSequence` gap-resync, and reconnect reload,
  - Read-position advancement scheduling, and
  - composer keyboard handling (`Enter`/`Shift+Enter`), Attachment drafts, and `@handle` Mention autocomplete.
- Keep pure timeline and Thread state reducers internal to this module's implementation; Conversation and Thread views supply only their scope-specific fetch/send/mark-read adapters and header chrome.

### 7. Mention & Read-Position Consolidation and Shadow-Spec Removal

- **Delete unused shadow-spec functions:** Remove the 6 zero-caller pure-JS Unread calculation functions from the shared read-state module (`countUnreadConversationMessages`, `countUnreadThreadReplies`, `countUnreadConversationMentionsForViewer`, `countUnreadThreadMentionsForViewer`, `initialRootParticipantReadSequence`, `initialReplyParticipantReadSequence`) that duplicate real SQL queries in the Worker read-state domain.
- **Consolidate Mention participation:** Absorb the small Mention-participation module into the Mention/Read-state domain so Mention extraction, Thread participation updates, and Unread derivation stay local rather than bouncing across 6 files.
- **Tighten internal exports:** Unexport internal-only SQL helpers across the Read-state, Mention, Member, Setup, and Workspace domain modules so callers and tests interact only with each module's public interface.

### 8. Unified One-Time Token Link Module, Admin Reset Visibility, and Shared SPA Route Registry

- **Unified one-time token link module:** Merge the character-for-character duplicated Invite and password-reset token lifecycle helpers (`7`-day expiry, status derivation `used | revoked | expired | pending`, pending check), URL fragment builders/parsers, token input validators, and Web fragment-capture / address-bar-scrubbing / `hashchange` inspection hook into one deep one-time-token module shared by both flows.
- **Admin password-reset issuer visibility (ADR-0003 / ADR-0004 mitigation):** Expose the already-persisted `createdBy` User reference (ID and Handle/Display name, or Admin user ID matching existing Invite summary conventions) on active `PasswordResetSummary` payloads returned by `GET /api/admin/members` and `POST /api/admin/members/:userId/password-resets`, and render it in the Admin Members UI so peer Admins can immediately see who issued any active password-reset link.
- **Unified SPA route registry and link guard:** Consolidate the 6 scattered route definition modules into one shared SPA routes module providing all route constants, path builders, and a single discriminated-union `parseAppRoute(pathname, search)` parser consumed by both the top-level app router and navigation shell. Add one shared SPA link / modified-click helper and replace all 5 copy-pasted `isModifiedClick` checks.

### 9. Codebase Cleanup, Logging Consolidation, Type Deduplication, and Docs Hygiene

- **Dead code removal:** Delete the unused `PasswordResetRow` and `toPasswordResetSummary` definitions in the password-resets domain module, the unused `REALTIME_CLOSE_CODES` import in the Workspace Durable Object, the unused `fetchWorkspace` function in the Web HTTP client, and the unused `normalizeChannelSlug` export.
- **Unified safe Worker logging:** Route Workspace Durable Object startup, setup, and maintenance logs through the central allowlist-only Worker logging module (fixing the duplicate logger that bypassed the `SAFE_ERROR_NAME` regex guard).
- **Deduplicate integration API types:** Replace the 407-line hand-mirrored integration test response type definitions with imports from the shared API response types module (keeping only test-specific client/harness types in the test harness).
- **Tighten internal test exports:** Unexport internal-only helpers in the logging and password-hashing modules once unit tests exercise their public interfaces (`withRequestLogging`, `hashPassword`/`verifyPassword`).
- **Trim monolithic README:** Keep the root README focused on quick-start, architecture overview, configuration, and day-to-day commands, moving verbose V1 ticket-by-ticket specs and exhaustive test inventories into dedicated docs pages.

### 10. Updated HTTP & Operational Contract Summary

All existing V1 HTTP and WebSocket routes remain backward-compatible, with these targeted security and contract refinements:

- **All non-safe `/api/*` routes:** Enforce allowed `Origin` centrally; reject oversized chunked JSON bodies while streaming with `413 payload_too_large`.
- **`PATCH /api/messages/:messageId`, `DELETE /api/messages/:messageId`, `POST /api/messages/:messageId/reactions`, `DELETE /api/messages/:messageId/reactions/:emoji`:** Return byte-identical `404 message_not_found` for both nonexistent Message IDs and Messages in inaccessible private Channels or DMs.
- **`POST /api/auth/login`, `/api/setup`, `/api/invites/{inspect,accept}`, `/api/password-resets/{inspect,accept}`:** Partition rate-limit buckets by trusted client IP (and target email for sign-in); never reset cross-account or global buckets on success.
- **`POST /api/auth/me/password`:** Rotate the current session cookie to a newly minted session while revoking all prior sessions (including the previous current session).
- **`POST /api/channels`:** Enforce per-Member Channel-creation rate limit (`429 rate_limited`).
- **`POST /api/attachments`:** Enforce per-Member upload rate limit (`429 rate_limited`), per-Member pending cap, and Workspace total byte quota (`413` / `507` with explicit error codes).
- **`GET /ws`:** Enforce per-User concurrent socket cap (`429 rate_limited` when exceeded).
- **`GET /api/admin/members` & `POST /api/admin/members/:userId/password-resets`:** Include `createdBy` metadata on pending password-reset summaries.
- **All HTTP responses (Caddy + Worker):** Include baseline security headers (`X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, HSTS on HTTPS, strict SPA CSP on HTML, preserved `default-src 'none'; sandbox` on `/api/attachments/*`).

## Testing Decisions

### Approved Seams

No new test seams are introduced. All verification runs through the repository's three existing seams, while tightening the pure-function unit seam by removing shadow-spec and internal-export tests:

1. **Primary seam — Running built application under pinned `workerd` (HTTP, WebSocket, and Chromium Playwright smoke):**
   - Drives the production-built bundle against a fresh temporary data directory with real SQLite, real local R2, real cookies, and real WebSockets.
   - Verifies:
     - Streaming `413` rejection on chunked JSON bodies exceeding `maxBytes` without full buffering (tested on unauthenticated sign-in and authenticated mutation routes).
     - Central Origin rejection across all non-safe HTTP methods and `/ws`.
     - Byte-identical `404 message_not_found` responses across Message edit/delete and Reaction add/remove for nonexistent IDs vs. inaccessible private Channel and DM Message IDs (tested as both ordinary Member and non-member Admin).
     - Baseline security headers on JSON, SPA HTML, static assets, and stricter `sandbox` CSP preserved on Attachment downloads.
     - Partitioned rate limits with trusted client-IP forwarding: 10 failed sign-ins from IP A / email A do not lock out IP B / email B; 9 failed guesses against Admin + valid sign-in as Member do NOT reset Admin's brute-force budget; valid Invite/reset inspect does not clear unrelated failed guesses; Channel-creation rate limit enforces `429`.
     - Password change rotates the session cookie (old cookie becomes invalid immediately; new cookie succeeds; other sessions and stale WebSockets close).
     - Per-User WebSocket cap rejects connections past the configured cap with `429` without disrupting existing active sockets; single-pass fanout delivers Message, Edit, Delete, Reply, Mention, and Read-position events accurately across multiple tabs of the same User and across Conversation members with zero unauthorized leaks.
     - Attachment upload rate limit, per-User pending count/byte cap, and Workspace total byte quota reject over-quota uploads cleanly without leaking R2 objects; deleting/expiring Attachments frees quota.
     - Unified root/Reply/DM send and batched hydration preserve full idempotency, Attachment claiming, Thread summary counts/latest reply, and Mention/Unread semantics; adversarial 10,000-code-point unclosed-delimiter Messages succeed promptly within normal latency.
     - Maintenance alarm prunes expired/revoked sessions and expired rate-limit buckets without affecting active sessions or active windows.
     - `GET /api/admin/members` and `POST /api/admin/members/:userId/password-resets` expose `createdBy` on pending reset summaries.
   - **Browser smoke (Playwright, Chromium):** exercises the unified Web Message stream and composer across Channels, DMs, and Threads (send, optimistic retry, edit, delete, Reaction, `@handle` Mention, Attachment upload/download, Read-position update), verifies unified SPA routing and modifier-click link behavior, verifies Invite and password-reset fragment scrubbing, and confirms Admin Members UI renders reset issuer visibility and clean console output under the new SPA CSP.

2. **Operational ingress & restore seam — Docker Compose Caddy + `workerd` production smoke and backup/restore process tests:**
   - Exercises real Caddy in front of `workerd` to confirm HSTS (on HTTPS), `X-Frame-Options`, `X-Content-Type-Options`, `Referrer-Policy`, SPA CSP, preserved Attachment `sandbox` CSP, and edge overwriting of spoofed client-IP headers.
   - Runs the real snapshot restore workflow against crafted tampered snapshots to prove:
     - unknown `config.files[].name` entries are rejected before any disk write;
     - `scope: "external"` entries targeting arbitrary host paths (e.g., outside operator-configured env/compose targets) are rejected before any disk write;
     - 4-digit setuid/setgid modes (`4755`, `2755`, `1777`) are rejected before any disk write;
     - tampered Compose definitions containing an extra container, `privileged: true`, or unapproved host mounts are rejected in memory before writing any file;
     - induced restore failure after writing a new config file deletes the newly created file during rollback;
     - restored production environment file permissions respect the hardened non-world-readable mode.

3. **Narrow pure-function seam (tightened) — Vitest unit tests on dependency-free modules:**
   - Covers:
     - typed rate-limit policy table resolution and fixed-window boundary math;
     - adversarial worst-case linear-time Markdown and `@handle` Mention parsing (asserting bounded runtime on 10,000-code-point repeated-delimiter payloads and unchanged safe AST output);
     - unified one-time token link expiry/status derivation and URL fragment parsing;
     - unified SPA route parsing and building across all routes and thread query parameters;
     - restore manifest allowlist, mode-bit rejection, and Compose structural validation rules.
   - **Replace, don't layer:** delete the unit tests covering the 6 deleted shadow-spec Unread functions (real Unread SQL behavior is already covered through the running-application integration suite), and update logging and password unit tests to cross only public module interfaces (`withRequestLogging`, `hashPassword`, `verifyPassword`) rather than private helpers.

### What Makes a Good Test

- Tests assert externally observable behavior across the highest applicable seam—HTTP status codes, response bodies and headers, WebSocket frames and close codes, rendered DOM state in Chromium, and filesystem/process state during restore—never internal SQLite table shapes, private helper internals, or mock call counts.
- Security fixes include explicit regression tests reproducing the exact attack vector before/after: chunked body > limit without `Content-Length`, cross-IP and reset-on-success sign-in bypass, private Message ID probing across edit/delete/reactions, excess WebSocket connections, Attachment quota exhaustion, adversarial quadratic Markdown payloads, and tampered restore manifests.
- Refactoring and deepening candidates (HTTP pipeline, Realtime Hub, Message hydration, Web Message stream, one-time token links, SPA routes) must pass the entire existing V1 unit, integration, browser, and operational backup/restore suites unchanged (except where tests explicitly targeted removed shadow-spec functions or tightened private exports, and where private Message `404` oracle responses are intentionally unified).

### Prior Art

- The existing integration test suite (cookie-jar HTTP client, WebSocket client, real pinned `workerd` process harness, temporary data directories, setup-token log capture) provides the exact pattern for all new HTTP, rate-limit, quota, header, and realtime security tests.
- The existing Playwright browser smoke suite provides the exact pattern for verifying the unified Web Message stream, SPA CSP compatibility, and Invite/reset fragment flows.
- The existing backup/restore operational test script and production smoke script provide the exact pattern for testing Caddy ingress headers, trusted IP forwarding, and tampered-snapshot rejection.
- The existing Vitest pure-function unit suite provides the exact pattern for testing policy tables, Markdown parsing, token lifecycles, route parsing, and backup/restore manifest validation.

## Out of Scope

- **Full standalone Admin audit log subsystem:** V1 explicitly defers a general-purpose Admin audit log. Surfacing the already-stored `createdBy` field on active password-reset summaries addresses immediate peer-Admin visibility without adding a new audit-log schema or UI page.
- **Cryptographic signing / KMS for backup manifests:** authenticating off-host backup manifests with asymmetric keys or external KMS is deferred; hardening restore via strict config allowlisting, safe mode masking, and in-memory Compose validation prevents arbitrary host writes and container injection even against tampered manifests without adding key-management operations.
- **Multi-node or external rate-limit / object storage backends:** rate limiting stays in Workspace Durable Object SQLite and Attachment bytes stay in workerd local R2 (ADR-0001 and ADR-0005). No Redis, external S3, or speculative multi-backend storage adapter interface is introduced.
- **Changes to the Reaction `DELETE` URL route shape:** moving the emoji out of the `DELETE /api/messages/:messageId/reactions/:emoji` path into a request body is deferred to avoid breaking V1 HTTP clients; the minor log-hygiene observation is documented instead.
- **New end-user chat features:** search, notifications, presence/typing, group DMs, Channel rename/archive/delete, custom emoji, OIDC/SSO, or SMTP remain out of scope per V1.

## Further Notes

- **ADR alignment:**
  - **ADR-0001 (single-node `workerd` + Workspace DO):** directly reinforced by eliminating N+1 hydration queries, capping per-User WebSockets, collapsing multi-pass realtime fanout into a single memoized pass, and bounding inline Markdown parsing to linear time.
  - **ADR-0003 (private Conversations outside Admin reach):** directly reinforced by closing the private Message/Reaction `404` existence oracle and surfacing `createdBy` on Admin-issued password resets (note the inherent trust-model tension with ADR-0004: any Admin who can mint a reset link can still take over a Member's User; `createdBy` visibility and session revocation make such abuse detectable rather than silent).
  - **ADR-0004 (invite-only local auth & server-side sessions):** directly reinforced by partitioned IP/email rate limiting, central Origin enforcement, and session rotation on password change.
  - **ADR-0005 (local R2 for Attachments):** consolidating all R2 transport operations into one Attachment storage module brings the implementation back in line with ADR-0005's original single-module containment intent; update the ADR-0005 Addendum accordingly once implemented.
- **Recommended implementation order (verifiable waves):**
  1. **Wave 1 — High-severity security fixes & HTTP/rate-limit/restore deepening:** Worker HTTP request/response seam + Caddy headers + chunked streaming cap + Message `404` opacity; partitioned rate limiting + policy table + session rotation + alarm pruning; hardened snapshot restore allowlist seam + operational script deduplication.
  2. **Wave 2 — Single-node DoS protection & backend deepening:** Realtime Hub per-User socket cap + single-pass memoized fanout; Message ingestion unification + batched hydration + linear-time Markdown + Attachment quotas & single R2 containment module.
  3. **Wave 3 — Web deepening & codebase hygiene:** Web Message stream/composer unification + `ChannelTimeline` deletion; Mention/Read-state consolidation + shadow-spec deletion; unified one-time token links (with reset `createdBy`) + SPA route registry; dead-code removal, unified safe Worker logging, shared integration API types, and README trimming.
- **Existing V1 integration test note:** check any existing integration tests that asserted `channel_not_found` on Message edit/delete/reaction for an inaccessible private Conversation and update them to assert the hardened byte-identical `message_not_found` contract.
