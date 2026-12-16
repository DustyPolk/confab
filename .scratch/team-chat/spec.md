# Team Chat V1 — Self-Hosted Slack-Style Team Chat

Status: ready-for-agent

## Problem Statement

Small teams that want a Slack-style chat today have to choose between hosted SaaS they do not control and self-hosted tools that are heavy to operate or missing core Slack behaviors such as Threads, DMs, file Attachments, and unread tracking. This team wants a self-hosted team chat it can run on its own Linux host, develop locally with Docker, and trust with everyday communication. It also wants to build on the open-source Workers programming model with Durable Objects; celld, the project that originally inspired that plan, has been discontinued and merged into workerd, leaving workerd as the active runtime with an experimental self-hosted Durable Objects capability. The team needs a small, self-contained, low-operations application on that runtime, with no mandatory cloud services, SMTP, external object storage, or external SaaS, and with its data and identity under its own control.

## Solution

Team Chat is a self-hosted, single-Workspace, Slack-style team-chat web application for a small team. It deploys as a small Docker Compose stack on one Linux host: Caddy terminates TLS and proxies traffic to pinned, single-node workerd, which serves the React and Vite SPA, the HTTP API, and a WebSocket event stream. One SQLite-backed Workspace Durable Object owns all Workspace state and real-time fanout; workerd's local R2 binding stores Attachment bytes in the same data directory, so there is no Postgres, MinIO, S3, or other sidecar service.

V1 supports invite-only local accounts with a secure setup flow, one fixed `#general` Channel, public and private Channels, 1:1 DMs, real-time Messages with retained history, Slack-style single-level Threads, Unicode Reactions, structured direct `@handle` mentions, lightweight Markdown, file Attachments up to 25 MB each, edit and delete Tombstones, per-Conversation and per-Thread unread tracking, a Mentions view, and Admin and Member roles. Privacy is explicit: private Channels and DMs are outside Admin reach.

Local development is fully containerized with Docker Compose, Vite HMR, and workerd watch. The same production-style application boundary is used for black-box integration tests and a Chromium Playwright smoke flow. Nightly quiesced backups, `/api/health`, JSON application logs, explicit SQLite schema migrations, and pinned versions keep operations predictable.

V1 deliberately omits search, email or push notifications, presence and typing indicators, audio/video huddles, bots and workflows, external guests, native clients, and multi-Workspace tenancy.

## User Stories

### Setup and Workspace

1. As a first Admin, I want a one-time setup page that requires the setup token printed in startup logs, so that a passer-by cannot claim the Workspace before I do.
2. As a first Admin, I want to supply the Workspace name and my email, handle, display name, and password during setup, so that the Workspace starts with a usable Admin account.
3. As a first Admin, I want the setup token invalidated and the setup route closed once the Workspace exists, so that setup cannot be replayed or hijacked.
4. As a self-hoster, I want the setup token to rotate on restart while no Workspace exists, so that an old unclaimed token does not stay valid indefinitely.
5. As a self-hoster, I want the deployment to serve exactly one Workspace, so that I do not need multi-tenant routing or isolation.
6. As a Member, I want a fixed `#general` Channel that every active Member automatically belongs to and cannot leave, so that there is always a shared Channel for everyone.
7. As a Member, I want `#general` to have a fixed name and never be archived or deleted, so that links and expectations stay stable.
8. As an Admin, I want to change the Workspace name, so that the displayed name can be corrected or updated.
9. As a self-hoster, I want the startup logs to include the setup URL and token when setup is required, so that I can complete first-run setup after deployment.

### Identity, invitations, and roles

10. As a User, I want to sign in with my email and password, so that I can access the Workspace.
11. As a User, I want my session stored server-side and carried in an `HttpOnly; SameSite=Lax` cookie (`Secure` in production), so that client scripts cannot read my session token.
12. As a User, I want my session to last for 30 rolling days and be revoked on logout, password reset, or Membership deactivation, so that stale access ends.
13. As a User, I want to sign out, so that I can end my session on a shared device.
14. As a User, I want to change my display name and password, so that my profile stays accurate and I can rotate credentials.
15. As a User, I want my handle and email to remain fixed after account creation and never be reused, so that identity and `@mentions` stay stable.
16. As a User, I want my password to be at least 12 characters and stored only as a salted hash, so that account takeover is harder.
17. As a User, I want mutations and WebSocket upgrades protected by session validation, SameSite cookies, and Origin checks, so that other sites cannot act as me.
18. As an Admin, I want to create a single-use invite link bound to an email that expires after 7 days, so that I control who joins and leaked links expire.
19. As an Admin, I want to deliver invite and password-reset links out of band, so that the app works without SMTP.
20. As an Admin, I want to revoke a pending invite, so that a link I no longer want cannot be used.
21. As an invitee, I want to open a valid invite, see the bound email and Workspace, and set a handle, display name, and password, so that I can create my User and active Membership.
22. As an invitee, I want a used, revoked, or expired invite to be rejected, so that it cannot be replayed.
23. As an Admin, I want to generate a single-use 7-day password-reset link for a Member, so that they can recover access without email.
24. As an Admin, I want to promote Members to Admin and demote Admins to Member while at least one active Admin remains, so that administration can change hands safely.
25. As an Admin, I want to deactivate and reactivate a Membership, so that offboarding blocks access without deleting the User or their Messages.
26. As an Admin, I want to see each Member's email, role, and status and each pending invite, so that I can manage access.
27. As an unauthenticated visitor, I want all Workspace data APIs and WebSockets rejected, so that nothing leaks before sign-in.
28. As a User, I want deactivation, role changes, logout, and password resets to take effect immediately, so that old permissions do not linger.

### Channels and channel membership

29. As a Member, I want to browse a directory of public Channels, so that I can discover and join conversations.
30. As a Member, I want to create a public or private Channel with a unique lowercase slug name, so that we can organize conversations.
31. As a Member, I want Channel names and visibility to be fixed at creation and Channels to have no rename, archive, or delete lifecycle, so that v1 stays simple.
32. As a Member, I want to join a public Channel and see its full retained history, so that I can catch up on prior discussion.
33. As a new Channel member, I want my read position to start at the newest Message, so that joining does not count old history as Unread.
34. As a Member, I want to leave a Channel I belong to except `#general`, so that I can stop participating.
35. As a Member, I want public Channel content to require Channel membership, so that membership is the access boundary.
36. As a Member, I want private Channels hidden from non-members, so that private discussions stay private.
37. As a member of a private Channel, I want to add other Members and remove Members, so that we manage access ourselves.
38. As a Channel member, I want to see the Channel's Members and manage membership from Channel details, so that I know who belongs.
39. As an Admin, I want to join any public Channel like any Member, so that I can participate and moderate there without a private override.
40. As a self-hoster, I want new active Members to be added to `#general` automatically, so that no one misses shared announcements.

### DMs

41. As a Member, I want to start a 1:1 DM with any other active Member, so that we can talk privately.
42. As a Member, I want an empty DM pane to create nothing and the DM to be created only when I send the first Message, so that no empty Conversation appears for the other person.
43. As a DM participant, I want the DM to remain fixed to its two participants with no self-DM, so that 1:1 semantics stay clear.
44. As a DM participant, I want DMs to support Messages, Threads, Reactions, Attachments, and read state like Channels, so that private Conversations are fully functional.
45. As a DM participant, I want the DM to appear in my sidebar with unread and mention indicators once it exists, so that I can find it.
46. As a DM participant, I want only the two participants to see the DM and its Attachments, so that private Conversations stay private.

### Messages, Threads, edits, and deletions

47. As a Member, I want to send a text Message to a Channel or DM, so that I can communicate in real time.
48. As a Member, I want sends to be optimistic with a client-generated idempotency key and a per-Conversation sequence, so that retries never duplicate Messages and order is consistent.
49. As a Member, I want to send text, Attachments, or both, so that I can share content or files alone.
50. As a Member, I want to see retained history with older Messages paged in, so that I can catch up at my own pace.
51. As a Member, I want any Message to root a single-level Thread, so that discussions can branch without cluttering the main timeline.
52. As a Thread participant, I want Replies in a thread panel and a reply count on the root, so that I can follow side discussions.
53. As a Thread participant, I want Replies to support edits, Reactions, and Attachments, so that they are first-class Messages.
54. As a Member, I want live updates for new Messages, edits, deletions, Reactions, read-state changes, and new Conversations, so that my view stays current without polling.
55. As a Member, I want a dropped WebSocket to reconnect and re-fetch the active Conversation, sidebar unread state, and Mentions, so that I do not miss or duplicate Messages.
56. As a Member using multiple tabs, I want my tabs to stay consistent through the shared session, so that I can use the app in more than one tab.
57. As a Member, I want failed sends and uploads to be visible and retryable without duplicating successful Messages, so that I can trust delivery.
58. As a Message author, I want to edit my own Message, so that I can fix mistakes; edits overwrite content, set an edited marker, and keep no revision history.
59. As a Message author, I want to delete my own Message, so that I can remove content; deletion leaves a content-free Tombstone that preserves ordering and Thread Replies and removes Attachments and Reactions.
60. As a Thread participant, I want deleting a thread root to keep its Replies and deleting a Reply to affect only that Reply, so that Threads do not vanish or reorder.
61. As a Member, I want a Tombstone to be inert with no edits, Reactions, Attachments, or new Replies, so that history stays stable.
62. As an Admin, I want to delete any Message in a public Channel, so that I can moderate public Conversations without gaining extra power in private Channels or DMs.
63. As a Member, I want Messages to enforce the 10,000-character limit, so that payloads stay bounded.
64. As a Member, I want Messages to show author, time, edited state, Thread context, Reactions, and Attachments, so that I can read history accurately.

### Formatting, mentions, and reactions

65. As a Member, I want bold, italic, strikethrough, inline code, fenced code blocks, blockquotes, and links in Messages, so that I can format content.
66. As a Member, I want raw HTML and embeds never rendered, so that malformed or malicious markup cannot execute or break the UI.
67. As a Member, I want to mention a Member by `@handle`, rendered as a chip and stored as a structured reference, so that they are clearly addressed.
68. As a Member, I want direct mentions only and no `@channel`, `@here`, or group mentions, so that mentions stay precise.
69. As a mentioned Member, I want mentions highlighted and collected in a Mentions view with unread state, so that I can find Messages that need attention.
70. As a Member, I want to react to any Message, including Replies, with any Unicode emoji, so that I can respond quickly.
71. As a Member, I want multiple distinct Reactions per Message and to toggle my own off, so that I can express several responses and undo them.
72. As a Member, I want to see Reaction counts and who reacted, so that I understand the response.
73. As a Member, I want Reactions cleared when a Message is deleted, so that Tombstones carry no stale Reactions.

### Read state, unread, and mentions

74. As a Member, I want per-Conversation unread counts excluding my own Messages, so that I can see where new activity is.
75. As a Thread participant, I want unread reply counts for my Threads, so that I can follow Replies without adding them to Channel unread.
76. As a Member, I want opening a Conversation or Thread to advance my read position to the newest Message, so that Unread clears naturally.
77. As a Member, I want read positions stored server-side, so that unread state follows me across tabs and devices and survives reconnects.
78. As a new Channel member, I want past history visible but not counted as Unread, so that joining does not create a backlog.
79. As a Member mentioned in a Conversation or Thread, I want the mention unread until I read the containing Conversation or Thread, so that the Mentions view tracks attention.
80. As a Member, I want unread, mention, and Thread-reply indicators in the sidebar and on thread roots, so that I can navigate to what needs attention.
81. As a Member, I want read-state updates from another tab to arrive over WebSocket, so that unread indicators stay in sync.

### Attachments

82. As a Member, I want to attach up to 10 files to a Message, each up to 25 MB, so that I can share files without leaving chat.
83. As a Member, I want to upload files before sending and reference them by Attachment ID, so that I get per-file progress and retry and can send text or files alone.
84. As a Member, I want unsent uploads to stay invisible to others and expire after 24 hours, so that failed drafts do not leak or accumulate.
85. As a Member, I want image Attachments previewed inline and other files shown as download cards, so that I can consume content quickly.
86. As a Member, I want any file type accepted and downloaded with its original filename and content type, so that I can share arbitrary files.
87. As a Member, I want Attachments downloadable only by Members of the Conversation, so that private files stay private.
88. As a Member, I want uploads and downloads streamed through the app, so that large files do not require presigned URLs or another storage service.
89. As a Member, I want Attachments to work on root Messages and Replies, so that both can share files.
90. As a Member, I want deleting a Message to remove its Attachments, so that deleted content cannot be downloaded later.
91. As a Member, I want over-limit files, too many files, and expired or failed uploads rejected with clear errors, so that I understand the constraints.

### Profiles, privacy, and administration

92. As a Member, I want generated initials Avatars colored by Handle, so that people are recognizable without avatar uploads.
93. As a Member, I want to see display names, Handles, and Avatars on Messages, mentions, and member pickers, so that I can identify people.
94. As a Member, I want emails visible only to the User and Admins, so that email addresses stay private.
95. As a Member, I want a basic member picker searchable by display name or Handle for mentions, DM start, and Channel adds, so that I can select the right person without needing a browsable directory or rich profiles.
96. As a Member, I want private Channels and DMs hidden from Admins who are not participants, so that Admins cannot read or moderate private Conversations.
97. As a Member, I want private Channel membership managed by its members, so that Admins cannot add or remove me from a private Channel unless they are members.
98. As a Member, I want Attachments in private Channels and DMs inaccessible to non-participants, including through direct URLs, so that privacy holds across every surface.
99. As an Admin, I want my moderation authority limited to public Channels, Workspace settings, invites, Memberships, and roles, so that authority boundaries are clear.

### Web client behavior

100. As a Member, I want a Slack-like responsive web interface with setup, sign-in, invite, reset, sidebar, Conversation, Thread panel, Mentions view, profile, and Admin screens, so that the app is usable on desktop and mobile browsers.
101. As a Member, I want clear loading, empty, and error states, so that I always know what is happening.
102. As a Member, I want controls to reflect my permissions, so that I do not attempt actions I cannot take.
103. As a Member, I want optimistic Messages to show pending, sent, or failed states, so that I know whether a Message was delivered.
104. As a Member, I want live updates not to disturb my scroll position or duplicate items, so that I can keep reading while activity arrives.
105. As a Member, I want the SPA to be served by the self-hosted stack without third-party CDNs or external services, so that self-hosting stays self-contained.

### Operations, backups, and development

106. As a self-hoster, I want a fully containerized Docker Compose development stack with workerd watch and Vite HMR, so that I can develop locally without installing Node or workerd on my host.
107. As a developer, I want a multi-stage production build that prebundles the Worker and SPA into a pinned workerd image, so that builds are reproducible and need no build tools at runtime.
108. As a self-hoster, I want the production app to run as a non-root user with a read-only filesystem and a data volume, so that the deployment is hardened.
109. As a self-hoster, I want Caddy to terminate TLS, proxy WebSockets, and compress responses while workerd serves the SPA and API, so that production has one small stack.
110. As a self-hoster, I want `/api/health`, Caddy active health checks, and an optional external uptime probe, so that I can detect an unhealthy app without an in-container Docker healthcheck.
111. As a self-hoster, I want app JSON logs on stdout and Caddy JSON access logs, so that I can diagnose issues while accepting plain-text workerd runtime logs.
112. As a self-hoster, I want a host-side nightly backup script and timer that quiesce workerd, copy the whole data directory and deployment config, restart, and retain 7 nightly and 4 weekly snapshots, so that I can recover from mistakes.
113. As a self-hoster, I want a tested restore procedure and a documented optional offsite copy, so that I can recover on a new host without a built-in cloud dependency.
114. As a self-hoster, I want explicit SQLite schema migrations and a stable Worker name, so that upgrades do not silently lose data.
115. As a self-hoster, I want the app to run without SMTP, Postgres, MinIO, S3, third-party CDNs, or other external services, so that deployment stays self-contained.
116. As a developer, I want black-box integration tests against the real built app, a thin Chromium Playwright smoke flow, and narrow pure-function unit tests, so that I can change the system safely.
117. As a developer, I want the backup and restore flow verified against a real stopped workerd process, so that restores are trustworthy.
118. As a developer, I want development and tests to use the same pinned workerd version and production-like routing as deployment, so that findings are trustworthy.

## Implementation Decisions

### Runtime, topology, and deployment

- **Runtime:** one self-hosted, single-node **workerd** pinned to `1.20261214.1`, launched with `--experimental`, `--data-dir=/data`, and an env file. No celld, no multi-node cluster, no Cloudflare hosted dependency. `--experimental` is required for static assets and local R2 and is treated as a pinned-version risk. The Worker name is fixed and stable (for example, `team-chat`) because Durable Object namespace keys include it.
- **State topology:** one **Workspace Durable Object** with SQLite owns all Workspace state and the WebSocket hub. Attachment bytes live in workerd's local R2 binding under the data directory; Attachment metadata lives in the Workspace DO's SQLite database. No Postgres, MinIO, S3, or other storage service exists in v1.
- **HTTP and SPA routing:** workerd serves the built SPA via experimental static assets with single-page-application fallback, and Worker-first routing for `/api`, `/api/*`, and `/ws`. Hashed client assets get immutable cache headers; HTML gets revalidation. Static Range requests are unsupported; Caddy `encode` provides compression. Caddy does not serve the SPA in v1.
- **Production ingress:** Caddy `2.11.9` publishes ports 80/443, obtains and renews TLS certificates, proxies HTTP and WebSockets to workerd on the private Compose network, applies compression, writes JSON access logs, and actively health-checks `/api/health`. workerd is not published to the host. Local development uses plain HTTP.
- **Production image:** multi-stage build. A Node 26 LTS stage installs dependencies with pnpm, builds the React/Vite SPA, and prebundles the Worker into an ES module. The runtime stage uses `cloudflare/workerd:1.20261214.1` with `no_bundle`, runs as UID/GID 65532, uses a read-only root filesystem, mounts a named `/data` volume and a read-only env file, drops capabilities, and allows a 30-second stop grace period so SIGTERM can drain requests and close SQLite cleanly.
- **Local development:** fully containerized Docker Compose with a separate development image based on Node 26 LTS plus the pinned workerd binary and esbuild. Two services run: workerd serving the Worker in watch mode (native binary as PID 1, source bind-mounted, esbuild available for TypeScript) and Vite serving the SPA with HMR and proxying `/api` and `/ws` to workerd. `node_modules` live in volumes, the app is reached through the Vite port, and no host Node installation is required. The development image is not the production image.
- **Configuration:** public links use an explicit configured application base URL (`APP_URL`), never the request `Host` header. Caddy domain and ACME identity are deployment configuration. The app reads its configuration and secrets from an env file passed to workerd; workerd does not read `.dev.vars` or `.env` automatically. The setup token is the only secret intentionally written to logs, and only while setup is still required.
- **Upgrades and state safety:** workerd does not migrate stored state. The application owns versioned SQLite schema migrations executed when the Workspace DO starts. Upgrades are deliberate: take a backup first, deploy the new pinned image, run migrations, and verify. Single-node deployment has no zero-downtime rolling upgrade; a short restart outage is expected.
- **Experimental surface:** local R2 and static assets are experimental in the pinned workerd. Storage access stays behind one attachment module, the SPA remains a normal built bundle, and the pinned version is re-tested when upgraded.

### Application modules

All server logic lives inside the single Worker and Workspace DO; there are no extra application services. The build is TypeScript end-to-end, with React and Vite in the browser.

- **Edge API and WebSocket handler:** routes `/api/*` and `/ws`, enforces authentication, Origin checks, role and Conversation authorization, request validation, rate limits, pagination, and structured errors; streams Attachments; upgrades authenticated WebSocket connections.
- **Identity and Access:** setup state and setup token, password hashing and verification, sessions, invitations, password resets, Users, Memberships, roles, deactivation, Workspace name, member picker data, and email-visibility rules.
- **Conversations:** Channel creation and directory, public and private Channel membership, `#general`, 1:1 DM creation and participant rules, access checks, Conversation summaries, and read positions.
- **Messaging:** root Messages, Replies, Threads, edit/delete Tombstones, idempotency, per-Conversation sequences, Reaction toggles, direct-Mention extraction and resolution, Mentions view queries, unread and mention calculations, and Message rendering data.
- **Attachments:** pending uploads streamed to local R2, size/count enforcement, metadata and ownership, linking to Messages, expiry cleanup, access-controlled streaming downloads, and removal on Message deletion.
- **Realtime:** one server-push WebSocket stream per browser connection, authenticated by the session cookie, delivering Conversation-scoped events and per-User read-state events; closes revoked sessions; provides no event replay log.
- **Workspace Durable Object:** single writer and transaction boundary for all entities and invariants; assigns sequences; owns migrations; runs alarms for pending Attachment cleanup; hosts hibernatable WebSockets; fans out events after commits.
- **Web client:** SPA screens for setup, sign-in, invite acceptance, password reset, the application shell, Conversation and Thread views, Mentions view, profile, Admin members/invites/workspace settings, channel discovery, and channel member management. Handles optimistic sends, uploads, reconnects, and permission-aware controls.
- **Operations and test harness:** container builds, Compose stacks, Caddy config, health and log wiring, quiesced backup and restore script/timer, and the black-box test harness with real workerd, local R2, cookie jars, WebSocket clients, and Playwright.

### Domain model and persistence

All entities below live in one SQLite database inside the Workspace DO, except Attachment bytes which live in local R2. IDs are opaque and random, timestamps are UTC, and all multi-entity changes happen in one Durable Object transaction.

- **Deployment setup state:** the hash of the current setup token and whether a Workspace exists. While no Workspace exists, startup generates a new random token, stores its hash, and logs the setup URL and token; restarting rotates it. Setup clears the token and is refused once a Workspace exists.
- **Workspace:** the singleton name plus creation metadata. Setup creates the Workspace, the first Admin, and `#general` atomically.
- **User:** unique lowercase email, unique lowercase handle, display name, password hash, and creation time. Email and handle are immutable and never reused because Users are never hard-deleted. Avatar initials and color are derived deterministically from handle and display name; no image is stored.
- **Membership:** the single User-to-Workspace relationship, carrying role (`Admin` or `Member`) and status (`active` or `deactivated`). At least one active Admin must exist at all times; the last active Admin cannot be demoted or deactivated. There are no per-Channel roles. Channel membership is separate from Membership.
- **Session:** a server-side record for an authenticated User with an opaque token hash, creation time, last-used time, rolling 30-day expiry, and revocation time. The raw token exists only in the browser's cookie.
- **Invite:** an email-bound, single-use token hash created by an Admin with a 7-day expiry, plus consumption and revocation metadata. The raw token is shown once when created and is never stored or listed again.
- **Password-reset token:** a single-use token hash for one User, created by an Admin, with a 7-day expiry; consuming it changes the password and revokes all of that User's sessions.
- **Conversation:** the shared identity for a Channel or DM, owning the monotonic sequence counter and the access boundary for Messages, Threads, Reactions, Attachments, read positions, and real-time events.
- **Channel:** a Conversation with a unique lowercase slug name, visibility (`public` or `private`), and a fixed special marker for `#general`. Name and visibility are immutable; there is no owner, topic, description, archive, or delete. `general` is reserved.
- **Channel member:** a Channel-to-User access record. `#general` auto-joins every active Member and forbids joining/leaving through membership actions. Any active Member may join or leave a public Channel. Any member of a Channel may add an active Member to it and remove a Member from it; Admins have no membership override for private Channels they do not belong to. Joining sets the Conversation read position to the newest Message so prior history is not Unread. Removing or leaving drops access but preserves the User's Messages.
- **DM participant:** exactly two active-or-deactivated User records forming one Conversation; the pair is unique and fixed. A DM is created atomically with its first Message via the DM send path; opening an empty pane creates nothing; there is no self-DM, group DM, leave, or hide. Deactivation removes the deactivated User's access while the other participant keeps the history; a deactivated User cannot sign in or send.
- **Message:** belongs to one Conversation, has an author, a monotonically increasing per-Conversation sequence, a body of at most 10,000 characters, an optional thread-root reference, and created/edited/deleted timestamps. A Message with no thread-root reference is a root Message; a Reply has a thread-root reference to a root Message. Replies are one level deep and cannot themselves be replied to. A Message may have empty body only if it has at least one Attachment. Ordering is by sequence; timestamps are informative.
- **Message mention:** a structured link between a Message and a mentioned active Member. Mentions resolve from direct `@handle` occurrences only, only to active Members who have access to the Conversation; other `@handle` text remains plain text and does not notify or join a Thread. Editing a Message reconciles its mention records. Mentions on deleted Messages are removed.
- **Reaction:** a unique (Message, User, Unicode emoji) tuple. Multiple distinct Reactions per User per Message are allowed; a User toggles only their own; counts and reactor identities are derived. Custom emoji are not stored. Reactions on a deleted Message are removed.
- **Conversation read position:** per User per Conversation, the highest sequence marked read, monotonic and capped at the newest Message. Unread counts root Messages after that position and excludes the User's own Messages and Tombstones; Replies do not contribute to Channel/Conversation unread. Joining or being added to a Channel initializes the position at the newest sequence. A newly created DM starts with no Unread for its creator and the first Message counts for the recipient.
- **Thread participant:** per Thread root and User, storing participation and the Thread read position. Participants are the root author, every Reply author, and any Member mentioned in the Thread who has access to the Conversation. Root authors start at the root; Reply authors start at their own Reply; a Member made a participant by a mention starts immediately before the mentioning Message so that Message and later Replies are Unread. Thread unread counts only Replies after the Thread read position, excludes the User's own Replies and Tombstones, and is tracked only for participants. Opening a Thread advances a participant's read position; non-participants can read but have no Thread unread marker until they participate.
- **Attachment:** metadata with opaque ID, uploader, optional Conversation and Message links, R2 object key, original filename, content type, byte size, status (`pending` or `attached`), creation time, and pending expiry. Bytes live only in local R2; SQLite stores no file blobs. Pending Attachments are owned by the uploader and expire after 24 hours; sending a Message claims between zero and ten pending Attachments owned by the sender. Attachments are removed with their Message. Safe raster images (PNG, JPEG, GIF, WebP) may preview inline; all other types, including SVG and HTML, are served as downloads with `Content-Disposition: attachment` and `X-Content-Type-Options: nosniff`.
- **Tombstone:** the state of a Message with a deletion timestamp. It keeps the Message's sequence, Conversation, thread relation, and existing Replies, but exposes no body, Attachments, Mentions, or Reactions, does not count as Unread, and accepts no edits, reactions, attachments, or new Replies.
- **Unread and Mentions views are derived:** never stored as mutable counters that can drift; they are computed from sequences, read positions, Message state, and mention records. The Mentions view returns the requesting Member's direct mentions newest-first with read/unread status derived from the containing Conversation or Thread read position.

### Identity, sessions, invitations, and authorization

- **First-run setup:** while no Workspace exists, workerd generates a setup token, stores only its hash, and logs the setup URL plus token. The setup page requires that token. A successful setup transaction creates the Workspace, the first Admin, and `#general`, consumes the token, closes setup, and signs the Admin in. Restarting before setup rotates the token.
- **Passwords:** minimum 12 characters; stored only as salted password hashes using a strong password KDF available to the Worker (PBKDF2-SHA-256 via Web Crypto or a vetted Workers-compatible Argon2id implementation). Exact KDF parameters are chosen during implementation and recorded during security review; raw passwords never travel beyond HTTPS and are never logged.
- **Sessions:** opaque 256-bit random tokens stored hashed server-side, carried in an `HttpOnly; SameSite=Lax` cookie that is `Secure` in production, with a 30-day rolling expiry. Sign-in, setup completion, and invite acceptance rotate/issue a fresh session. Logout revokes the current session. Password reset, deactivation, and (for other sessions) password change revoke sessions immediately and close WebSockets authenticated by them. Expired, revoked, or deactivated Memberships are rejected on every HTTP request and WebSocket upgrade.
- **CSRF and cross-origin protection:** no cross-origin CORS is enabled; API is same-origin. Every state-changing HTTP request requires a valid active session and an allowed Origin; WebSocket upgrades require a valid session cookie and allowed Origin. SameSite=Lax cookies provide a second layer.
- **Invitations:** Admin-created, email-bound, single-use, 7-day tokens stored hashed. Acceptance creates the User with the invite's email and the chosen handle, display name, and password, creates an active Member Membership, auto-joins `#general`, consumes the invite, and signs the User in. There is no self-signup, email verification, or SMTP. Pending invites can be revoked; used, revoked, and expired invites are rejected.
- **Password resets:** Admins generate single-use 7-day reset tokens for Members and deliver the link manually. Accepting sets a new password, consumes the token, and revokes all sessions.
- **Invite and reset link privacy:** any raw invite or reset token is carried in the URL fragment of the SPA route and sent to the API only in a request body, so it never appears in Caddy or proxy access logs. The API inspects and accepts tokens only over POST.
- **URL and host handling:** `APP_URL` is the sole source of absolute links. The request `Host` header is never used to authorize, construct links, or select a Workspace.
- **Rate limiting:** sign-in, setup, invite/reset inspection and acceptance, and password-change endpoints are throttled to slow credential and token guessing; exact limits are configurable deployment defaults and are not a user-facing setting.
- **Roles and authority:** two Workspace roles, Admin and Member. Admins manage Workspace name, invitations, password resets, Member status and roles, and can delete any Message in a public Channel. Admins can join any public Channel. Admins have no override to read or moderate private Channels or DMs they are not members of, and no ability to add or remove members of a private Channel unless they are members. There is no break-glass access. Every active Member can create Channels, join/leave public Channels, manage Channels they belong to, start DMs, and manage their own Messages.
- **Email visibility:** Admins see Members' emails; a User sees their own email; ordinary Members see only display name, handle, and derived Avatar. Member picker responses never include emails.
- **Access enforcement:** authorization is checked in the Worker before calling the Workspace DO, and the DO re-checks ownership/origin-Conversation invariants on mutation. Inaccessible or nonexistent private Channels, DMs, and Attachments return not-found rather than revealing existence. Attachment downloads, WebSocket subscriptions, Mentions, and all other read paths enforce the same Conversation access rules.
- **Default deny:** unauthenticated or inactive requests cannot read Workspace data, download Attachments, or open WebSockets. Admin-only endpoints are checked server-side, not merely hidden in the UI.

### Conversation, messaging, reading, and real-time rules

- **Channel access:** public Channels are discoverable by any active Member, but reading content, posting, reacting, and downloading Attachments require Channel membership. Joining is self-service; leaving removes access. Private Channels are absent from the directory and return not-found to non-members. `#general` is seeded at setup, auto-joined by every active Member, listed for everyone, cannot be left, and cannot be renamed, archived, or deleted. Any Channel member can add an active Member to the Channel and remove a Member from it; removal takes effect immediately and does not delete Messages. Admins have no special Channel-membership power beyond ordinary membership.
- **Channel creation:** any active Member creates a public or private Channel with a unique lowercase slug; the creator becomes a Channel member. Slugs are 1–50 lowercase letters, digits, or hyphens, are unique case-insensitively, and `general` is reserved. Name and visibility are immutable; there is no rename, archive, delete, topic, description, owner, or Channel role.
- **DM creation and access:** any active Member can start a 1:1 DM with another active Member. The DM Conversation and its first Message are created in one transaction; concurrent first Messages by the two participants resolve to the same unique pair. A DM has exactly two fixed participants; there is no self-DM or group DM. Only participants can read or post; DMs cannot be left, hidden, or closed in v1. A deactivated participant loses access while the other participant keeps readability and history; deactivated Users cannot access or post.
- **Message content and formatting:** Messages store canonical source text up to 10,000 characters. The client renders a lightweight Markdown subset: bold, italic, strikethrough, inline code, fenced code blocks, blockquotes, and links. Raw HTML is never rendered, embeds and link previews are absent, links are restricted to safe schemes, and mention chips are rendered from structured Message mentions rather than raw HTML. Lists, tables, headings, images embedded in body text, and rich-text editing are not part of the subset.
- **Mentions:** direct `@handle` occurrences resolve to structured Message mentions only when the handle belongs to an active Member with access to the Conversation. Mentions of non-members or unknown handles remain plain text and create no notification, Thread participation, or Mentions entry. Editing a Message reconciles mentions. There are no `@channel`, `@here`, or group mentions, and no mention notifications beyond the Mentions view and derived unread indicators.
- **Threads:** any root Message can start a Thread; Replies are Messages with a root reference and cannot themselves be replied to. Replies appear in the thread panel and are excluded from the main timeline, with reply counts and last-reply metadata on the root and unread reply counts for participants. A Reply may contain Mentions, Reactions, Attachments, and edits. Deleting a root keeps its Replies; deleting a Reply affects only that Reply. A Tombstone cannot receive new Replies.
- **Editing and deleting:** only a Message's author may edit it; edits overwrite body and mentions, set an edited marker, keep no revision history, and do not change its sequence. Authors may delete their own Messages anywhere. An Admin may delete any Message in a public Channel, but never in a private Channel or DM they are not a member of. Deletion produces a Tombstone in place: body, Attachments, Mentions, and Reactions are removed, existing Replies remain, sequence and Thread position stay stable, and the Tombstone is inert. There is no edit time limit and no cascade deletion.
- **Idempotent sends:** each send carries a client-generated idempotency key. The server deduplicates by author and key: a retry with the same key and compatible payload returns the original Message/Conversation result rather than creating a duplicate; reusing a key for an incompatible target is rejected. Sequences are assigned monotonically per Conversation inside the DO transaction, shared by roots and Replies.
- **Ordering and history:** main timelines are ordered by Conversation sequence ascending for display and paged newest-first by sequence cursor; Thread Replies are paged by sequence; pagination never skips or duplicates because sequences are stable. History is retained indefinitely; there is no retention expiry and no search in v1.
- **Read positions:** each active Member has a monotonic Conversation read position. Marking read advances it to the requested sequence capped at the newest Message and never moves it backward. Main timeline unread counts root Messages with sequence after the read position, excluding the Member's own Messages and Tombstones. Thread read positions work the same way for participants over Replies. Read positions are server-side and updated only for the requesting Member. Joining or being added to a Channel initializes the read position at the newest sequence; a newly created DM initializes the creator's position at its first Message and leaves the recipient unread.
- **Mentions view and unread mentions:** a direct mention is unread while its containing root Message is after the Conversation read position or its containing Reply is after the participant's Thread read position (and the Message is not a Tombstone). Reading the containing Conversation or Thread clears the mention. The Mentions view returns the Member's direct mentions newest-first with derived unread status; it never exposes Messages from Conversations the Member cannot access, so a mention in a private Channel is created only for Members of that Channel.
- **Unread surfacing:** the sidebar summary reports per-Conversation unread counts and unread mention counts. Thread roots report reply counts and, for participants, unread reply counts. There is no standalone Threads inbox in v1, no mark-unread, no per-Message read receipts, no typing indicators, and no presence.
- **Reactions:** any active Member with access to the Conversation may add any Unicode emoji Reaction to a non-Tombstone Message, including Replies. The same emoji by the same Member is idempotent; multiple distinct emoji are allowed; removing one's React removes only that tuple. Counts and reactor identities are returned. Custom emoji, reaction notifications, and Admin removal of other Members' Reactions are absent. Deleting a Message clears its Reactions.
- **Attachments:** a Member uploads each file separately as a pending Attachment (raw stream, no full-body buffering), then references 0–10 pending Attachment IDs owned by them when sending a Message. A Message may be text-only, Attachment-only, or both. Pending Attachments are inaccessible to other Members and expire after 24 hours, with cleanup through a DO alarm. Claiming is atomic with Message creation. Downloads stream through the Worker and require access to the Attachment's Conversation. Deleting a Message removes its R2 objects and metadata. Limits: 10 Attachments per Message, 25 MB per file, arbitrary file types; safe raster images preview inline, all other types download; no virus scanning, transcoding, thumbnails, or link previews. The same rules apply to root Messages and Replies.
- **Tombstone and Attachment transitions:** claim, edit, delete, reaction, read, and membership operations execute transactionally in the DO. Where R2 deletion or pending cleanup cannot be completed inside the SQL transaction, the DO records the pending cleanup and retries via an alarm so deleted Attachment bytes do not remain downloadable; Attachment downloads always check the current Message/Conversation state.
- **Real-time delivery:** the WebSocket is server-push only; mutations go over HTTP. Events are sent to connections of active Members with current access to the affected Conversation, except read-state events which go only to the affected User's connections. Events are best-effort after commit, have no replay log, and may arrive before or after an HTTP response. Clients use Message IDs, client idempotency keys, and sequences to reconcile; on reconnect they re-fetch state and ignore stale events.
- **Failure behavior:** if a WebSocket drops, the UI reconnects with backoff and re-fetches authentication state, Conversation summaries, the active Conversation and Thread, and Mentions. If a gap or unknown sequence is detected, the affected Conversation or Thread is re-fetched. Failed sends remain retryable with the same idempotency key; failed uploads are retryable and never become visible to others until claimed by a Message.

### HTTP API and WebSocket contracts

The API is same-origin JSON under `/api` unless noted; cookies carry the session. Errors use structured JSON with a machine-readable code and human-readable message. Invalid input is 400/422, unauthenticated 401, forbidden 403, inaccessible-or-missing private/DM resources 404, conflicts such as last-Admin protection or reused idempotency key 409, oversized uploads 413, and throttling 429. No response ever includes password hashes, token hashes, or raw tokens except the one-time creation responses described below.

#### Setup, authentication, invitations, and passwords

| Method and path | Access | Behavior |
| --- | --- | --- |
| `GET /api/setup` | Public | Reports whether setup is still required; reveals no token. |
| `POST /api/setup` | Public while unconfigured | Accepts the setup token, Workspace name, first Admin email/handle/display name/password; atomically creates Workspace, first Admin, and `#general`; consumes the token; starts a session. Refused once configured. |
| `POST /api/auth/login` | Public | Verifies email and password for an active Membership and starts a fresh session. |
| `POST /api/auth/logout` | Active session | Revokes the current session and clears the cookie. |
| `GET /api/auth/me` | Active session | Returns the current User, Membership, role, Workspace, and effective capabilities. |
| `PATCH /api/auth/me` | Active session | Updates the User's display name. |
| `POST /api/auth/me/password` | Active session | Verifies the current password, sets a new one, revokes the User's other sessions, and retains the current session. |
| `POST /api/invites/inspect` | Public | Accepts an invite token in the body and returns validity, bound email, and Workspace name for valid invites. |
| `POST /api/invites/accept` | Public | Accepts an invite token, handle, display name, and password; creates the User and active Member Membership; joins `#general`; consumes the invite; starts a session. |
| `POST /api/password-resets/inspect` | Public | Accepts a reset token in the body and returns validity, email, and Workspace name. |
| `POST /api/password-resets/accept` | Public | Accepts a reset token and new password; changes the password, consumes the token, and revokes all sessions. |

#### Admin and Workspace settings

| Method and path | Access | Behavior |
| --- | --- | --- |
| `GET /api/admin/members` | Admin | Lists all Members with email, role, status, and timestamps. |
| `PATCH /api/admin/members/:userId` | Admin | Changes role and/or active status, enforcing at least one active Admin and preventing last-Admin demotion or deactivation. Deactivation revokes sessions and WebSockets immediately. |
| `GET /api/admin/invites` | Admin | Lists invite metadata and derived status; never returns raw tokens. |
| `POST /api/admin/invites` | Admin | Creates a 7-day single-use invite for an email and returns its one-time URL with the token in the fragment. |
| `DELETE /api/admin/invites/:inviteId` | Admin | Revokes a pending invite. |
| `POST /api/admin/members/:userId/password-resets` | Admin | Creates a 7-day single-use reset link for a Member and returns its one-time URL with the token in the fragment. |
| `PATCH /api/workspace` | Admin | Updates the Workspace name. |
| `GET /api/workspace` | Active Member | Returns the Workspace name and basic Workspace metadata. |
| `GET /api/members` | Active Member | Returns active Members for pickers: ID, handle, display name, and derived Avatar; never emails. |

#### Channels and DMs

| Method and path | Access | Behavior |
| --- | --- | --- |
| `GET /api/channels` | Active Member | Lists public Channels, including `#general`, with joined status; private Channels are never listed. |
| `POST /api/channels` | Active Member | Creates a public or private Channel with a unique slug and auto-joins the creator. |
| `POST /api/channels/:channelId/join` | Active Member | Joins a public Channel and initializes the read position to newest; idempotent. |
| `POST /api/channels/:channelId/leave` | Channel member | Leaves the Channel; forbidden for `#general`; idempotent. |
| `GET /api/channels/:channelId/members` | Channel member | Lists the Channel's active Members. |
| `POST /api/channels/:channelId/members` | Channel member | Adds an active Member; idempotent; initializes their read position to newest; forbidden for `#general` (auto-joined). |
| `DELETE /api/channels/:channelId/members/:userId` | Channel member | Removes the target Member (including self) from the Channel; idempotent; forbidden for `#general`. |
| `GET /api/conversations` | Active Member | Returns the sidebar summaries for joined Channels and existing DMs, with unread counts, unread mention counts, and last-activity metadata. |
| `POST /api/dm/:recipientUserId/messages` | Active Member | Sends to the DM with the recipient, creating the two-participant DM atomically with the first Message; idempotent; rejects self-DM and inactive recipients. |

#### Messages, Threads, Reactions, reads, and Mentions

| Method and path | Access | Behavior |
| --- | --- | --- |
| `GET /api/conversations/:conversationId/messages` | Conversation member | Returns main-timeline root Messages paged newest-first by sequence cursor, with Reply counts, unread Reply counts for participants, Reactions, Attachments, Mentions, edit state, and Tombstones. |
| `POST /api/conversations/:conversationId/messages` | Conversation member | Sends a root Message with body and/or Attachment IDs plus idempotency key; returns the canonical Message. |
| `GET /api/conversations/:conversationId/threads/:rootMessageId` | Conversation member | Returns the root and its Replies paged by sequence, with the requester's Thread participation and unread metadata. |
| `POST /api/conversations/:conversationId/threads/:rootMessageId/replies` | Conversation member | Sends a Reply with body and/or Attachment IDs plus idempotency key; rejects replies to Replies, Tombstoned roots, or roots from another Conversation. |
| `PATCH /api/messages/:messageId` | Message author | Edits body and reconciles Mentions; rejects Tombstones and non-authors. |
| `DELETE /api/messages/:messageId` | Author, or Admin for public-Channel Messages | Creates the Tombstone, removes Attachments, Reactions, and Mentions, and preserves existing Replies; rejects already-deleted Messages. |
| `POST /api/messages/:messageId/reactions` | Conversation member | Adds the acting Member's Reaction for an emoji on a non-Tombstone Message; idempotent; returns the updated Reaction summary. |
| `DELETE /api/messages/:messageId/reactions/:emoji` | Conversation member | Removes the acting Member's Reaction for that emoji; idempotent; returns the updated Reaction summary. |
| `POST /api/conversations/:conversationId/read` | Conversation member | Advances the acting Member's Conversation read position monotonically, capped at the newest sequence; returns updated unread data. |
| `POST /api/conversations/:conversationId/threads/:rootMessageId/read` | Conversation member who is a Thread participant | Advances the acting Member's Thread read position monotonically; no-op for non-participants. |
| `GET /api/mentions` | Active Member | Returns the acting Member's direct Mentions newest-first with read/unread status, Conversation, and Thread context, paged by cursor. |

#### Attachments, health, and WebSocket

| Method and path | Access | Behavior |
| --- | --- | --- |
| `POST /api/attachments` | Active Member | Accepts one raw file stream with original filename and content type metadata; enforces 25 MB; stores an opaque R2 object and pending Attachment metadata; returns the Attachment ID. |
| `GET /api/attachments/:attachmentId` | Member of the Attachment's Conversation | Streams an attached Attachment with its content type and filename; safe raster images may be inline, all other types are downloads; inaccessible or pending Attachments return not-found. |
| `GET /api/health` | Public | Lightweight liveness check of the Worker, Workspace DO, and storage bindings; returns no sensitive details. |
| `GET /ws` | Active session, allowed Origin | Upgrades to the server-push WebSocket; closes when the session is revoked or the Membership is deactivated. |

#### WebSocket events

Events are JSON framed and carry a type and payload. Conversation events include the Conversation ID and sequence where applicable. The server sends only data the connection's User is currently authorized to receive and re-checks access before fanout.

- `message.created`: a root Message or Reply was created; carries the canonical Message, Conversation ID, root ID when applicable, and the sender's client idempotency key.
- `message.updated`: an edited Message, including its updated mentions and content.
- `message.deleted`: a Tombstone's Message ID, Conversation ID, root ID when applicable, and sequence.
- `reaction.updated`: a Message ID and its current Reaction summary.
- `read-state.updated`: sent only to the affected User's connections; carries updated Conversation and Thread read positions and derived unread/mention counts for multi-tab sync.
- `conversation.updated`: sent to affected Members when a DM is created or Channel membership changes; carries a per-User Conversation summary (and removal indication when the Member lost access).

Events are not persisted for replay. A reconnecting client re-fetches state as described below; events received for an older sequence or an unknown Conversation are ignored or trigger a re-fetch. Public-Channel directory changes do not broadcast globally; the directory is refreshed on demand.

### Web client behavior

- **Stack and delivery:** a React + Vite + TypeScript single-page app, built into static assets and served by workerd. All code, fonts, icons, and other assets are bundled or self-hosted; there are no third-party CDNs, analytics, or runtime external requests.
- **Screens:** setup (token entry, Workspace and first Admin form), sign-in, invite acceptance, password reset, and the application shell. The shell contains the Workspace header and Member profile controls, a sidebar with joined Channels, a public Channel directory, DMs, and the Mentions view, plus Admin screens for members, invites, and Workspace settings. Channel details expose Member management; the Conversation view contains the message timeline, composer, reactions, Attachments, and a Thread panel. A profile surface lets the User edit display name and password.
- **Link tokens:** invite and reset links put their raw token in the URL fragment. The SPA reads the fragment, submits it only in API request bodies, and clears it from the address where practical, so tokens do not appear in server access logs.
- **Authorization-aware UI:** controls reflect the acting Member's permissions and state. Non-members see a join affordance for public Channels rather than the contents; Tombstones show no edit/react/reply/attachment actions; private Channels and DMs are absent from non-participants' navigation; Admin-only screens and controls are unavailable to Members. The server remains the authority for every action.
- **Optimistic sending:** a sent Message appears immediately as pending with its client idempotency key. It is reconciled to sent when the HTTP response or a matching `message.created` event arrives, using the Message ID and idempotency key; failed sends show a retry action that reuses the same key. Pending Messages are never duplicated when events arrive before responses or when a retry succeeds.
- **Uploads:** files are validated against the 10-file/25 MB limits before upload and uploaded individually with progress and retry. The composer tracks returned Attachment IDs and sends them with the Message; pending Attachments can be removed from a draft before sending. Abandoned uploads expire server-side after 24 hours.
- **History and scrolling:** main timelines paginate older Messages on scroll; Threads paginate older Replies; live updates append without resetting scroll position when the Member is reading older history, and duplicate IDs are ignored.
- **Read marking and indicators:** when a Conversation or Thread is open and visible, the client advances the relevant read position to the newest loaded Message; marking is idempotent and monotonic. The sidebar shows per-Conversation unread and mention counts; thread roots show reply counts and, for participants, unread reply counts. Read-state events from another tab update the sidebar and thread indicators.
- **Reconnect and multi-tab:** the client opens one WebSocket per tab, reconnects with backoff, and on reconnect re-fetches the current authentication state, Conversation summaries, active Conversation and Thread, and Mentions. It surfaces a reconnecting state and ignores stale or duplicate events. Session revocation or deactivation closes the socket and returns the tab to sign-in.
- **Formatting and mentions:** Message bodies render the Markdown subset in a safe renderer that never interprets raw HTML; links use safe schemes and external links are opened safely; direct Mentions render as chips from structured mention data. The composer offers a Member picker for handles, a Unicode emoji picker for Reactions, and Attachment selection; form submissions surface validation and authorization errors clearly.
- **Responsive and accessible baseline:** the layout works on desktop and mobile browser widths, uses semantic controls and labels, and provides visible focus and disabled states for its main flows. Exact visual design and component library are deferred to the implementation phase.
- **State and offline:** the client keeps only in-memory optimistic state and server-fetched data; there is no offline-first store, service worker, or local message database. Reconnect re-fetches state.

### Operations, quality, and developer workflow

- **Health and monitoring:** `/api/health` is a public, lightweight liveness check of the Worker, Workspace DO, and storage bindings; it exposes no sensitive details. Caddy performs active health checks against it, and an operator may add an external uptime probe. The distroless workerd image has no in-container Docker healthcheck; no probe sidecar is included in v1. There are no built-in metrics or OTLP collector in v1.
- **Logging:** application logs are JSON lines on stdout; Caddy writes JSON access logs; workerd's own startup and runtime logs remain plain text on stdout/stderr. Logs must never contain passwords, session tokens, invite/reset tokens, or Attachment bytes; the setup token is the deliberate exception while setup is required. Logs are captured by the host's Docker logging or journald and rotated there.
- **Backups:** a host-side backup script, invoked by a systemd timer or cron at an off-hours time (default 03:00 host time), gracefully stops the workerd service, copies the entire data directory (SQLite and local R2 together) plus deployment configuration and the pinned image version to a separate local backup location, restarts workerd, and prunes to 7 nightly and 4 weekly snapshots. Workerd's grace period must be sufficient to drain and close SQLite. No hot copy or filesystem-specific snapshot is part of v1, so a short maintenance window with Caddy returning errors is expected. The backup location should be on different storage from the data volume where possible; Caddy certificates can be reissued and are not part of the application backup. The script requires host Docker access.
- **Restore:** an operator stops workerd, restores the selected backup into the data directory and deployment configuration with matching ownership (UID/GID 65532), starts the same pinned workerd version, and verifies `/api/health`, sign-in, history, and an Attachment. The procedure is documented and exercised by an operational test. The data directory is the authoritative state for single-node workerd; restoring only SQLite loses Attachments, and restoring only R2 loses Messages and metadata. Changing the Worker name or workerd state layout invalidates the directory, so upgrades and restores keep both stable.
- **Upgrade procedure:** record the currently pinned image version, take a quiesced backup, deploy the new pinned workerd image and application build, allow application schema migrations to run at DO startup, and verify health, sign-in, history, Attachments, and WebSockets. Roll back by restoring the previous data directory and image; workerd does not migrate stored state backward.
- **Schema migrations:** application-owned, versioned, idempotent SQLite migrations run on Workspace DO startup; every schema change ships with a migration and a test plan. There is no automatic workerd migration or implicit data migration.
- **Developer workflow:** `docker compose` runs the fully containerized development stack; local data lives in a development volume or bind; TypeScript Worker code and Vite SPA hot-reload through workerd watch and Vite HMR; `/api` and `/ws` are proxied from Vite to workerd. The production build is a separate multi-stage image containing the prebundled Worker, built SPA assets, and pinned workerd; production Compose adds Caddy and the persistent data volume. Node 26 LTS in containers and pnpm are the starting toolchain; no host Node is required.
- **Self-contained runtime:** no Postgres, MinIO, S3, SMTP, OIDC provider, third-party CDN, analytics, error-tracking service, or external object store. Caddy auto-HTTPS requires a public DNS name and ports 80/443; a production-like local stack can use HTTP or Caddy's internal CA. `APP_URL` must match the public origin for generated links and cookies.
- **Reliability posture:** single node and single Workspace DO; no HA, failover, or zero-downtime deploy. Durable Object transactions protect message ordering and invariants; R2 and SQLite cleanup are retried via alarms; WebSockets are best-effort and clients resynchronize after drops. Backups are the recovery mechanism for host or data loss.
- **Privacy posture:** no analytics or telemetry leaves the host; emails are private to the User and Admins; private Channels and DMs are outside Admin reach; Attachment access follows Conversation membership; logs avoid message bodies and file contents.

### Limits and defaults

- Workspace name: 1–80 characters.
- Handle: 2–32 lowercase letters, digits, underscores, or hyphens; unique case-insensitively; immutable.
- Display name: 1–80 characters; non-unique; editable.
- Channel slug: 1–50 lowercase letters, digits, or hyphens; unique case-insensitively; `general` reserved; immutable.
- Password: minimum 12 characters, maximum 256 characters; no forced composition rules; stored only as a salted hash.
- Message body: maximum 10,000 characters; empty body allowed only with at least one Attachment.
- Attachments: 10 per Message; 25 MB per file; pending expiry 24 hours; arbitrary file types; safe raster preview types are PNG, JPEG, GIF, and WebP.
- Invite and password-reset links: single-use, 7-day expiry. Setup token: single-use, rotates on restart until claimed.
- Sessions: 30-day rolling expiry; immediate revocation on logout, password reset, or Membership deactivation.
- Pagination: message, Reply, and Mention pages default to 50 items and cap at 100.
- Backup schedule: daily at 03:00 host time by default; retain 7 nightly and 4 weekly snapshots.
- Rate limits for setup, sign-in, password/reset, and token endpoints: configurable deployment defaults; not user-configurable in v1.
- No public API versioning, no third-party API clients, and no admin audit log in v1.

## Testing Decisions

### Approved seams

The repository is greenfield; there are no existing seams or tests. Two seams were agreed with the user:

1. **Primary seam — the running application boundary.** Tests attach to the production-style built app running under the pinned workerd binary with a fresh temporary data directory. Everything behind that boundary — Worker routing, the Workspace DO, SQLite, local R2, and the WebSocket hub — is a black box. Tests interact only through the public HTTP API and WebSocket, the built SPA in a real browser, startup logs for the setup token, and the process/data-directory lifecycle for backup and restore. No direct Durable Object, SQLite, or R2 state access and no storage or network mocks.
2. **Narrow pure-function seam.** Unit tests cover only dependency-free helpers: validation, Markdown and mention parsing, token/ID formatting helpers, expiry comparisons with injected time, and backup-retention math. No storage, network, or component mocks and no lower-level integration seams.

Explicitly not seams: Durable Object internals, SQLite schema, the R2 binding, individual React components, or the Vite dev server. The test target is the built app so static-asset routing, SPA fallback, `--experimental` local R2, and Durable Object behavior are exercised for real.

### What makes a good test

- Tests assert externally observable behavior: HTTP status and JSON contracts, WebSocket events, rendered user-visible UI, downloaded bytes and headers, health responses, and process-restored state. They do not assert internal table layouts, private functions, object counts, or implementation structure.
- Tests use real workerd, real local R2, and real cookies; no in-memory substitutes. This keeps authorization, streaming, headers, routing, and WebSocket behavior honest.
- Each test is isolated and deterministic: a fresh temporary data directory and app process for the suite, with a dedicated fresh app where pristine first-run setup matters; unique handles, emails, and Channel slugs per test; cleanup of processes, ports, and temporary directories afterward. No test depends on execution order or earlier state.
- Setup is real: the harness reads the setup token from startup logs and drives the setup endpoint; no test bypass, pre-seeded database, or hidden test-only endpoint exists.
- Security and privacy are tested as behavior: unauthenticated rejection, CSRF/Origin rejection, role checks, last-Admin protection, private-Channel/DM Admin isolation, Attachment access, session revocation, and WebSocket rejection or closure.
- Edge behavior is tested explicitly: idempotent retries, edits and Tombstones, deleted thread roots, read-position monotonicity, new-member history initialization, mention resolution and unread state, upload limits, expired or foreign Attachment IDs, and inaccessible Conversation IDs that must return not-found.
- Timing is observable, not guessed: tests wait on completion signals or bounded conditions rather than fixed sleeps. Expiry arithmetic is tested in the pure-function seam with injected time; production has no test-only clock. Rate-limit thresholds used by tests come from ordinary deployment configuration, not a bypass.
- Browser tests use accessible roles, labels, or stable test attributes rather than fragile CSS selectors, and assert user-visible outcomes at desktop and mobile viewport widths. They are smoke tests, not a second exhaustive API suite.

### Coverage at the running-application seam

The HTTP and WebSocket integration suite covers the server behavior of:

- **Setup, identity, and access:** setup token required/rotated/invalidated; setup closed afterward; sign-in and session cookie behavior; logout; session and Membership revocation; display-name/password changes; invite creation, delivery URL, acceptance, expiry/revocation/single-use; password reset; Admin/Member promotion and demotion; last-Admin protection; deactivation/reactivation; email privacy; member picker; CSRF and Origin rejection; unauthorized API and WebSocket access.
- **Workspace and profiles:** Workspace naming and Admin-only rename; derived Avatars and display data; no upload or rich-profile endpoint; exact email visibility.
- **Channels:** `#general` auto-membership and immutability; public directory visibility; Channel creation and slug uniqueness; public join/leave; full-history visibility for members; read-position initialization on join; private Channel hiding; member add/remove; owner/rename/archive absence; Admin public-Channel moderation; Admin inability to access private Channels as a non-member.
- **DMs:** creation only with first Message; unique pair for concurrent first Messages; fixed participants; no self-DM; same Message, Thread, Reaction, Attachment, and read behavior as Channels; participant-only access; deactivated participant access behavior.
- **Messages and Threads:** root and Reply creation; optimistic/idempotent retries; sequencing and pagination; 10,000-character boundary; text-only, Attachment-only, and combined Messages; Thread root/reply rules; reply-to-Reply rejection; edits and mention reconciliation; deletes/Tombstones; preserving Replies when a root is deleted; inert Tombstone behavior; author/Admin permissions; history retention.
- **Mentions, formatting, Reactions:** direct-Mention resolution and non-member behavior; Mentions view read/unread status; Markdown rendering without raw HTML; Unicode Reaction add/remove, multiplicity, counts, and clearing on deletion.
- **Read state:** Conversation unread excluding own and Tombstones; Thread unread for participants; join initialization; monotonic read advancement; unread mention derivation; read-state event delivery to another tab/connection; no read receipts.
- **Attachments:** streaming upload and download; metadata and original filename/content type; 25 MB and 10-per-Message limits; pending-only ownership; 24-hour expiry policy; access denial for non-members; claim on send; inline image vs download headers and `nosniff`; removal on Message deletion; Attachment-only Messages; partial-upload and retry behavior.
- **Real-time:** one server-push WebSocket per connection; events to authorized Members only; event ordering/deduplication behavior; reconnect re-fetch via HTTP; stale-event handling; multiple tabs; session revocation closes sockets; no event replay.
- **Health and operations endpoints:** `/api/health` liveness; no sensitive error or token leakage.

### Browser smoke layer

Playwright (Chromium only) drives the built SPA served by workerd through the critical user journey:

1. Read the setup token from startup logs, complete first-run setup, and land in `#general`.
2. Create an invite as Admin, copy the one-time link, and accept it as a second User in a separate browser context.
3. Join or create a Channel, exchange Messages in real time between the two contexts, open a Thread and send a Reply, add a Reaction, and verify unread and Mentions indicators.
4. Upload an image or file, send it, download it, and verify the download.
5. Verify a responsive viewport renders the shell and composer usefully.

The smoke suite does not duplicate exhaustive API coverage, test multiple browsers, or assert pixel-level visual design.

### Pure-function unit layer

Unit tests cover only deterministic, dependency-free helpers:

- validation for email, handle, display name, Channel slug, Workspace name, password length, Message length, and Attachment limits;
- Markdown-subset and `@handle` mention parsing, including rejection/plain-text behavior for unsafe markup and unresolved or non-member handles;
- token, ID, and cursor formatting/validation helpers;
- expiry and retention calculations with injected time (invite/reset/session/pending Attachment/backup retention and pruning);
- read/unread arithmetic helpers with explicit sequence and author inputs.

There are no component-level UI tests and no tests of Durable Object storage internals.

### Operational backup/restore test

At the process boundary, an operational test runs the real backup script against a running app: create Messages and an Attachment, stop workerd gracefully through the script, verify the snapshot contains the data directory and configuration metadata, wipe the live data directory, restore the snapshot, start the same pinned workerd version, and verify sign-in, history, and the Attachment via the public API. It also verifies retention pruning to 7 nightly and 4 weekly snapshots using injected backup dates.

### Harness, isolation, tooling, and prior art

- The test harness builds the production bundle, starts pinned workerd on a random port with a fresh temporary data directory and test configuration, captures stdout/stderr for the setup token, and exposes a cookie-jar HTTP client, a WebSocket client, and utilities for unique identifiers and polling observable conditions.
- API tests and Playwright smoke target the built app served by workerd, not the Vite dev server. Binary integration tests run locally in a test container or against installed pinned workerd; the browser smoke runs in a Playwright-capable container/CI environment.
- Unit/integration tests use Vitest; browser smoke uses Playwright with Chromium. Node 26 LTS and pnpm are the starting toolchain. The repository has no test suite or prior art yet; this spec establishes the first patterns.
- CI is not configured because this repository has no git remote yet. The same test commands must run locally and in a CI runner once the repo is hosted; secrets/tokens come from the test harness's own process, never from production values.

## Out of Scope

### Product features deferred from v1

- Full-text search, search indexing, and search UI (SQLite FTS5 is available for a later feature but unused here).
- Email or push notifications, digests, browser/mobile push, and any notification delivery outside the in-app Mentions view and unread indicators.
- Presence, typing indicators, custom status, per-Message read receipts, mark-unread, Thread follow/unfollow, and a standalone Threads inbox. Thread unread is surfaced on roots and in the Thread panel only.
- Huddles, audio/video calls, screen sharing, and live media.
- Bots, apps, workflows, slash commands, webhooks, incoming/outgoing integrations, and automation.
- External guests, Slack Connect, federation, multi-Workspace or multi-tenant deployments, account switching, and self-signup.
- Native desktop/mobile applications, offline-first local storage, service workers, and background sync.
- Channel rename, archive, delete, topics/descriptions, Channel owners or per-Channel roles, and private-Channel discovery.
- Group DMs, self-DMs, and DM hiding/closing.
- Pinned Messages, bookmarks/saved items, forwarding, scheduling, drafts, translation, rich-text WYSIWYG editing, raw HTML, embeds, link previews, and custom emoji.
- Channel-wide `@channel`, `@here`, or group mentions; mention notifications beyond the Mentions view and unread indicators.
- Avatar uploads, Workspace icons, rich profiles, a browsable member directory, custom themes/branding, and localization.
- Message retention/auto-expiry policies, Workspace export/import, hard User deletion, self-serve account deletion, and Workspace deletion.
- Admin audit logs, break-glass access, private-Channel or DM Admin override, per-Channel moderation roles, and role hierarchy beyond Admin/Member.

### Delivery, operations, and infrastructure deferred from v1

- Multi-node workerd clustering, high availability, Kubernetes, zero-downtime deploys, Postgres, MinIO/S3/external object stores, public/presigned R2 URLs, and CDNs.
- Cloudflare hosted Workers deployment, celld, OIDC/SSO, SMTP, email verification, magic links, and external identity providers.
- In-container Docker healthchecks, healthcheck sidecars, Prometheus/Grafana/OTLP/error-tracking stacks, built-in offsite backups, filesystem snapshots, and hot backups.
- Virus scanning, content moderation scanning, image thumbnails or transcoding, and Attachment versioning.
- A public third-party API, webhooks/SDKs, API versioning, exhaustive cross-browser E2E, and a formal accessibility certification.
- A UI for TLS/domain/ACME configuration; Caddy deployment configuration covers this.

## Further Notes

- **Provenance:** this spec synthesizes eight grilling rounds. The domain vocabulary is recorded in the project glossary, and the hard-to-reverse decisions are recorded in ADR-0001 through ADR-0005: single-node workerd with one Workspace DO; one Workspace per deployment with Users and Memberships; private Conversations outside Admin reach; invite-only local authentication; and local R2 for Attachments. No implementation has started; this spec is the handoff.
- **Working title and licensing:** "Team Chat" is a working title; no license has been chosen; the repository is not initialized as git yet. The issue tracker is local markdown, so `Status: ready-for-agent` is recorded in this file rather than as a remote label.
- **Implementation prerequisites:** the current host user cannot access the Docker socket; local Docker commands will require adding the user to the `docker` group or using `sudo`. Node 26 LTS, pnpm, workerd `1.20261214.1`, and Caddy `2.11.9` are the starting pinned toolchain. Playwright runs Chromium only.
- **UI and product design:** exact visual styling, component library, icon set, and detailed layout have not been designed; the agreed baseline is a familiar Slack-like responsive web interface. Basic semantic labels, focus behavior, and disabled states are expected, but no formal accessibility audit is part of v1.
- **Unresolved implementation details:** password KDF iteration/parameters, rate-limit thresholds, page-size tuning beyond the stated defaults, and UI library selection are intentionally left to implementation and should be recorded if they become hard to change. No other behavior is left unspecified by this spec.
- **Operational cautions:** workerd static assets and local R2 need `--experimental`; the version is pinned. Workerd does not migrate stored state, so the Worker name must remain stable and every schema change needs an explicit application migration. Restores require the same pinned workerd version and matching UID/GID 65532 ownership. Caddy auto-HTTPS needs public DNS and ports 80/443. Set up the first Admin before exposing a fresh deployment publicly; before setup, any restart rotates the setup token in the logs.
- **Backup window:** nightly backups briefly stop workerd while the data directory is copied; schedule them off-hours. Restoring only SQLite loses Attachments, and restoring only R2 loses Messages and metadata. Caddy certificates can be reissued.
- **Future directions (not commitments):** an FTS5 index or search feature, notification delivery, a standalone Threads view, per-Conversation Durable Objects if a hot Channel ever saturates the Workspace DO, or external S3-compatible storage if multi-node clustering matures.
