# Outbound email: invite emails and self-service password reset

Status: decisions 1 to 5 approved by the owner on 2026-12-19 (recommended options). Phase 0 prototype finished (see PHASE0-RESULTS.md). Phase 1 built (see its section). Phase 2 built on branch `feature/invite-email`.

## Goal

An invited person gets their invite by email, and a Member who forgets their password can reset it
without asking an Admin. A deployment with no mail settings behaves exactly as it does today.

## Out of scope

Email verification of addresses, email notifications for mentions or unread messages, changing a
Member's email, inbound email, magic-link sign-in, and SSO.

## Facts this plan rests on

- ADR 0004 chose "no SMTP in v1". Admins deliver invite and reset links by hand. This plan needs a
  new ADR that supersedes that part.
- `compose.yaml` puts workerd on an `internal: true` network. It has no route to the internet today.
  That is a deliberate hardening and sending mail has to open it.
- workerd's default outbound service allows public addresses only (`workerd.capnp`), so a mail relay
  on a private address is blocked unless the config allows it.
- Cloudflare's docs describe `connect()` from `cloudflare:sockets` with `secureTransport: "starttls"`
  and `startTls()`. They also say the hosted platform blocks port 25. Whether self-hosted workerd
  1.20261214.1, started from `wrangler.jsonc` with `--experimental`, behaves the same is not yet
  tested.
- Reset and invite tokens already exist: single use, stored as SHA-256 hashes, raw token only in the
  URL fragment, generic 404 for every bad token.

## Decisions (recommended option first)

| # | Decision | Recommended | Alternative | Why |
| - | -------- | ----------- | ----------- | --- |
| 1 | Transport | SMTP submission (port 587 STARTTLS or 465 TLS, AUTH) written against workerd TCP sockets | HTTP API adapters (Resend, Postmark, SES) | One implementation works with every provider and with a self-hosted mail server. HTTP adapters mean one integration per vendor. |
| 2 | Network egress | Opt-in Compose override file that adds an egress network to workerd | Always give workerd egress | Deployments that do not use email keep today's no-internet isolation. |
| 3 | Where mail is sent | From the stateless Worker after the Durable Object commits, never inside the Durable Object's transaction | Outbox table with retries from an alarm | No retry queue in the first version. An invite shows the Admin "sent" or "failed, copy the link". A reset can simply be requested again. |
| 4 | Self-service reset lifetime | 1 hour, single use | 7 days like Admin-made links | An emailed link sits in a mailbox, so it should be short lived. |
| 5 | Enabling | On only when `SMTP_HOST` and `MAIL_FROM` are both set. Partial settings stop startup with a clear error | Feature flag | No half-configured state. |

## Phase 0: prototype (throwaway, outside the repository)

Prove or refute, with runs:

1. A Worker in self-hosted workerd can open a TCP socket, speak SMTP, upgrade with STARTTLS, and
   authenticate. Test against a local fake SMTP server and a TLS handshake with a public submission
   server (no account, no mail sent).
2. What the default outbound rules block (loopback, private ranges, port 25) and whether the
   `wrangler.jsonc` launch path can change them.
3. Whether TLS certificate verification can be relied on and how a test server with a self-signed
   certificate can be used.

Exit: transport decision 1 is confirmed, or it flips to HTTP adapters or to a small relay container.
The rest of the plan does not change shape either way because the mail module hides the transport.

## Phase 0 result (run on 2026-12-19, workerd 1.20261214.1, launched like the app)

Decision 1 stands: SMTP over TCP sockets works. Constraints the design must respect:

- The mail host must have a public address and a certificate from a publicly trusted CA. Loopback,
  LAN, VPN, and container-network addresses are refused, and no option trusts a private CA. Changing
  that needs a Cap'n Proto launch config instead of `wrangler.jsonc`. A relay container is therefore
  not an option, and a mail server on a private network is unsupported in this version.
- Ports 587 (STARTTLS) and 465 (TLS) both worked against a public server, with hostname verification
  enforced. Port 25 is not blocked in self-hosted workerd.
- Tests cannot reach a fake SMTP server under the production launch. The SMTP client is unit-tested
  against an in-memory socket, and one harness test runs the mail module under a Cap'n Proto config
  that allows local addresses and trusts a test CA. How the end-to-end flows observe mail is a
  Phase 1 design item.
- Every SMTP step needs its own timer, and `close()` must not be awaited: awaiting it on a connect
  that never completes held a request open for 132 seconds.
- Connection refused, unknown host, and a policy block give the same error text. Errors are reported
  by the step that failed, and the details are in workerd's stderr.
- Work in `waitUntil` is dropped when workerd stops. A reset email requested just before a restart
  can be lost. That is accepted under decision 3 and must be documented.
- `fetch()` to public HTTPS APIs works under the same rules and stays the fallback transport.

## Phase 1: mail module (no user-visible change)

Status: built on branch `feature/mail-module`. ADR 0008 records the decision.

### What was built

- `src/worker/mail/` holds the module. `types.ts` names the shapes:
  - `MailConfig` (host, port, `security: "starttls" | "tls"`, `credentials: {username, password} | null`,
    `from: {address, name | null}`). It only exists when email is on.
  - `OutboundMessage` (to, subject, text, html), one recipient per message.
  - `SendResult`, one union with these kinds: `sent`, `rejected` (step and reply code),
    `unreachable`, `timeout` (step, step or overall limit), `tls_failed` (STARTTLS not offered, refused,
    or handshake failed), `auth_failed` (not offered or rejected, with code), `protocol_error` (step and
    connection closed, malformed reply, or reply too large), `invalid_message` (which field).
  - `Mailer = DisabledMailer | EnabledMailer`. Only `EnabledMailer` has `send`, so a caller must
    branch on `mailer.enabled`. `send` never throws and never retries.
- `message.ts`, `mime.ts`, `address.ts`: the pure message builder. CR, LF, NUL and the other C0
  controls in a subject, display name, or body are rejected, never passed through. An address must be
  one ASCII addr-spec. Non-ASCII subjects and names become RFC 2047 words. Bodies are quoted-printable.
- `smtp.ts`: the SMTP client over `SmtpSocket` (readable, writable, `opened`, `startTls()`, `close()`).
  Every await races a timer, `close()` is never awaited, reads are size bounded, and TLS that was
  requested and not established ends the send before AUTH or MAIL.
- `config.ts`: `resolveMailConfig(env)` returns `{ok: true, config: MailConfig | null}` or a list of
  problems. A problem is a setting name plus an issue code from a closed table, so no setting value
  can reach a log.
- `index.ts`: `mailerFor(env)` is where route handlers get the mailer. `resolution.ts` memoizes the
  validation per isolate. `hasInvalidMailConfiguration(env)` runs at the top of every request in
  `src/worker/index.ts`, logs the problems once, and the Worker answers 503 `configuration_error`
  with no details, so a bad configuration fails every request and the health check.

### Decisions made during the build

- Invalid settings fail requests, not the process. Nothing in workerd runs code with `env` before the
  first request, and the existing settings never failed startup (they fall back to defaults), so there
  was no precedent to copy. The health check fails, and the logs name the settings.
- `SMTP_PORT` defaults to 587 for `starttls` and 465 for `tls`. The brief said 587 for both, which
  would silently misconfigure implicit TLS.
- `MAIL_FROM` takes `addr` or `Display Name <addr>`, so there is no seventh setting.
- `SMTP_HOST` must be a DNS name. An IP address is refused because the connection is made by name and
  the certificate can only be checked against that name.

### How Phases 2 and 3 observe mail

The production launch cannot reach a local fake SMTP server (loopback and private addresses are
refused, and a private CA is not trusted). Options compared:

| | A. Launch the test app under a generated Cap'n Proto config | B. Capture transport compiled into the Worker | C. Assert on the API response only |
| --- | --- | --- | --- |
| What the tests see | The real bytes a real SMTP server received, over real TLS | The message object, before any socket | The invite or reset link the Admin API already returns |
| Production Worker bytes tested | Yes, `dist/worker/index.js` unchanged | No, unless the capture code ships in production | Yes |
| Can it be enabled in production | No. It exists only in test code that builds a config file | Only if something prevents it (see below) | n/a |
| New attack surface | None | A place holding raw invite and reset links, and a way to read them | None |
| Proves mail was sent | Yes, end to end through the module | Partly: skips sockets, TLS, AUTH, MIME | No |
| Cost | A config generator of about 150 lines, one parity test | A capture sink, a read endpoint, a build split | Tiny |
| Risk | The launch differs from `wrangler.jsonc`, so a drift test is needed | The tested bundle differs from the shipped one, or capture ships | Cannot catch a send bug |

Recommendation: **A**. Evidence gathered in Phase 1: the full app boots under a hand-written Cap'n
Proto config with a `bucket` service plus the bundled `/workerd/r2.js` worker for `FILES`, an `assets`
service for `ASSETS` (with `AssetWorker` as the binding entrypoint and `run_worker_first`), and a
`localDisk` for the Durable Object. `/api/health` returned all four checks `ok`, `/`, `/login` and a
hashed asset were served, and the setup token was logged as usual. So the earlier worry that the
config would have to reimplement R2 and assets was wrong for this workerd version.

Why the capture transport (B) lost: it needs a build-time or run-time switch. A run-time switch (an env
setting) cannot be made impossible in production, because anyone can put a setting in
`production.env`. Only a separate test bundle makes it impossible, and then the tests no longer run the
bundle that ships, which breaks this repository's rule that tests run the production-style build. It
also adds a store of raw links and an endpoint to read them. If a capture transport were ever added
anyway, what would have to enforce "not in production" is: it lives only in a second esbuild output
(`dist-test/`), the production build never imports it, and a unit test greps `dist/worker/index.js`
for its marker and fails if found. That is a lot of machinery to avoid writing about 150 lines of
config generation.

How A works, so Phase 2 can start:

- Add `test/harness/capnp-launch.ts`. It reads `wrangler.jsonc` (JSONC), builds a `.capnp` text from
  `main`, `compatibility_date`, `exports` (Durable Objects), `r2_buckets`, and `assets`, and fails
  loudly on any key it does not map. That is the drift guard.
- `startApp({ mail: { host: "localhost", ... } })` switches that app to the generated config with
  `network = (allow = ["public", "local"], tlsOptions = (trustBrowserCas = true, trustedCertificates =
  [<test CA>]))`. Every other test keeps the production launch.
- Embedded paths in a `.capnp` file are resolved relative to the file, not absolute, so the generator
  links `dist` next to the config.
- The fake SMTP server and throwaway CA from Phase 1 (`test/harness/fake-smtp-server.ts`,
  `test-pki.ts`) are reused. The Playwright forgot-password test starts the app the same way and reads
  the mail from the fake server.
- One parity test runs the same requests under both launches and compares status, headers, and body
  shape, so a launch difference shows up as a failure.

Not measured: attachment upload and download through the bundled R2 worker under this config, and
restart with an existing data directory. Phase 2 must run the attachment integration tests under the
capnp launch once before relying on it.

### Verification

Unit tests cover the builder (injection payloads in the subject, display name, and recipient), the SMTP
client against an in-memory server (both security modes, no STARTTLS, bad credentials, rejected
recipient, a stall at every step, dropped connections, garbage and oversized replies), and the
configuration. One integration test runs a Worker containing only the mail module in real workerd and
asserts the exact bytes a real fake SMTP server received over STARTTLS and implicit TLS. Another proves
the app answers identically with and without mail settings and that no credential reaches a log.

## Phase 2: invite emails

- Creating an invite also sends it when email is on. The Admin page shows sent or failed and keeps
  the copy-link control. A resend action issues a fresh link, because raw tokens are not stored.
- "Send test email" on the Admin Workspace page, so an operator can prove the settings.
- Links are built from `APP_URL`, never from the request's Host header.

Status: built on branch `feature/invite-email` (stacked on `feature/mail-module`). No schema change.

- Create returns `delivery` (`not_configured`, `sent`, or `failed` with a typed reason). The DO
  commits first; the SMTP send runs in the Worker afterwards.
- Resend is `POST /api/admin/invites/:inviteId/resend`, pending invites only. One DO transaction
  revokes the old invite and creates the new one.
- `POST /api/admin/email/test` mails the signed-in Admin's own stored address and nothing else.
- `emailEnabled` (one boolean) is on the session response.
- New limits: `adminInviteResend` 10 per 900 s, `adminEmailTest` 5 per 900 s, per Admin.
- Step 0 done: `test/harness/capnp-launch.ts` and `startApp({ mail })`. The Phase 1 "not measured"
  items are now measured: attachments, avatars, restart on one data dir, and WebSockets work under
  it, and one test still goes through the real `--env-file` launch.
- Screenshots: `.scratch/outbound-email/phase2-screenshots/`.

## Phase 3: self-service password reset

- `POST /api/password-resets/request` takes an email. The response is always the same generic 202,
  whether or not the address belongs to an active Member, and the mail is sent after the response so
  timing does not reveal it either.
- Throttled per client IP and per target address, so the endpoint cannot be used to flood a mailbox.
- Requesting again does NOT revoke the earlier link (see "Lockout choice" below; this line was changed from the first draft). Deactivated Members get nothing.
- Completing a reset already ends the Member's other sessions and revokes pending links; a test
  pins that.
- The sign-in page shows "Forgot password?" only when email is on. Otherwise it keeps today's "ask
  an Admin" text.
- No schema change is expected. `password_resets.created_by` is required, and a self-service link
  records the Member themself as its creator. The Admin page must then show "requested by the
  Member" instead of an Admin's name.

### Requirements from the Phase 2 security review

The public reset endpoint must not inherit what the Admin-only Phase 2 routes can afford. No code
for these yet.

- No awaited send in the request path. Respond first, send after the response, and return an
  identical response in every case: address known or unknown, mail configured or not, send ok or
  failed. An Admin's invite request awaits the send and shows the result; this endpoint must not.
- No typed delivery outcome and no distinct status for an unauthenticated caller. Nothing like the
  Admin routes' `delivery` field, and no different status or timing for "mail failed".
- Rate limits per client IP, per recipient address, and global, plus the concurrent-send cap above.
  A per-client-IP limit alone does not stop a botnet from flooding one mailbox or exhausting sockets.
- A per-email cap, so a stranger cannot keep invalidating a Member's reset link by requesting new
  ones (each request revokes the earlier unused link). Limit how often one address can be requested
  and, if needed, keep the earlier link valid until its own expiry.
- The name handling from Phase 2 applies to the reset template: names collapsed to one line,
  HTML-escaped, defanged (`://`, `www.`, `@`, dotted host-like words), and clipped by UTF-16 length
  at a grapheme boundary in the subject. The only link in the email is the one built from
  `APP_URL`. The reset template gets the same hostile-name and maximum-length tests.

### What was built (Phase 3, done)

Status: built, tested, committed on `feature/password-reset-email`. Not pushed.

- Worker: `POST /api/password-resets/request` (`src/worker/routes/password-reset-request.ts`), DO
  methods `throttlePasswordResetRequest` and `requestPasswordReset`
  (`src/worker/domain/password-resets.ts`), `buildPasswordResetEmail`
  (`src/worker/mail/templates.ts`), the concurrent-send gate (`src/worker/mail/send-gate.ts`), six
  new `PASSWORD_RESET_REQUEST_*` settings, and `emailEnabled` on the public `GET /api/setup`.
- SPA: `/forgot-password` page (`ForgotPasswordPage.tsx`), "Forgot password?" on the sign-in page,
  "requested by the Member" (now "requested from the sign-in page") on the Admin Members page, and an updated "link unavailable" note.
- Tests: unit (`password-reset-request`, `mail-send-gate`, template cases, config, rate limit,
  routes), integration in real workerd against the fake SMTP server
  (`test/integration/password-reset-email.test.ts`, 22 tests, including a stalled server and a
  refused connection), and browser specs (`test/browser/password-reset-email.spec.ts`).
- Screenshots: `.scratch/outbound-email/phase3-screenshots/`.

### Decisions made during the build

- **Per-IP limit returns 429.** It is the one limit answered before the 202. It is keyed only on the
  caller's own IP and counts every well-formed request, so the answer says nothing about any
  account. Answering 202 there would tell a Member on a busy network that mail is coming when none
  will be. The page words it as being about the caller ("Too many password reset requests. Try
  again later.").
- **All account-dependent work runs after the response** (`ctx.waitUntil`): the lookup, the
  per-address and global caps, the link, and the send. The alternative, doing equivalent work on
  the unknown path, would need two paths to cost the same forever; moving the work out makes the
  response independent of the account by construction. Before responding the route does only:
  Origin check, body parse and shape check, and the per-IP bucket (one DO call, same for every
  address). A missing or non-string `email` is `422`, bad JSON is `400`, a cross-origin or missing
  Origin is `403`; these depend on the request, not the account. Any string, including a malformed
  address, gets the 202.
- **Lookup first, writes only for an active Member.** The per-address and global caps are consumed
  only after an active Member is found, atomically together (`consumeRateLimits`: if one is spent,
  neither is incremented). Unknown and deactivated addresses write nothing, so probing cannot grow
  the limiter table or spend the global budget.
- **Lockout choice: earlier links live to their own expiry.** A self-service request revokes
  nothing. Revoking would let a stranger who knows an address invalidate the link the Member just
  received, by requesting again. The per-address cap (3 an hour) bounds how many links can be
  pending. Completing any reset now revokes every other pending link for that Member (and all their
  sessions), so leftovers do not outlive a successful reset. An Admin issuing a link still revokes
  older pending ones, as before, and a self-service request never touches an Admin-issued link.
- **Revocation is asymmetric, on purpose.** An Admin issuing a link revokes every pending link for
  the Member, self-service ones included: the Admin is authenticated and means to replace them. A
  self-service request revokes nothing, Admin-issued links included: anyone who knows the address
  can make one, and it must not cancel a link an Admin handed over. Because of this, the Admin
  Members page shows a pending Admin-issued link beside the latest link (`adminIssuedReset` in the
  member list), so a later request from the sign-in page cannot hide it from the Admin.
- **Per-address key** is `sha256("password-reset-request:" + normalized email)`; no address is
  stored in the limiter table.
- **Concurrent sends.** `MAX_CONCURRENT_SENDS = 8`, per isolate, shared by Admin sends and reset
  sends. A reset request first checks that a slot is free, then asks the Durable Object, without
  writing, whether a mail would go out (`checkPasswordResetRequest`: active Member, both caps open).
  Only then does it take a slot, before any write, and hand it to the send. An unknown, deactivated
  or capped address therefore never holds a slot (the review saw a flood of unknown addresses from
  many client IPs make an Admin send report `busy`). With no slot the request is dropped and nothing
  is written (`no_send_capacity`). The write checks everything again, so a check that raced another
  request only costs a released slot. An Admin send with no slot
  reports `{status: "failed", reason: "busy"}`. A send that timed out while connecting holds its
  slot for 130 s, the connect-hold figure from Phase 0 (modeled from that measurement, not
  re-measured). The gate uses timestamps, not timers, because workerd drops timers when the
  creating request ends.
- **Public boolean.** `emailEnabled` on `GET /api/setup`. The SPA already fetches it at boot, and
  it reveals only what the "Forgot password?" link shows anyway. It exposes no mail setting.
- **Defaults.** Per IP 5 per 3600 s (was 10 per 900 s, 40 an hour, more than the Workspace's 30,
  so one IP that knew enough addresses could spend the whole Workspace's mails every hour); per
  address 3 per 3600 s; Workspace 30 per 3600 s. Everyone behind one shared office IP shares the 5:
  a sixth request in the hour gets 429 and the page says to try later; an Admin can still issue a
  link. Behind Caddy `TRUST_PROXY_CLIENT_IP=true` is required, or every visitor shares one bucket. Each is
  overridable by `PASSWORD_RESET_REQUEST_{IP,EMAIL,GLOBAL}_RATE_LIMIT_{MAX,WINDOW_SECONDS}`.
- **Self-service link:** `APP_URL/reset#rst_<token>`, single use, one hour, `created_by` is the
  Member, no schema change.
- **Email off:** the endpoint still answers 202 and does no DO work (logged as `email_off`).
- **Logging:** one `password_reset_request` line carrying only the outcome category.

### Enumeration-resistance evidence (Phase 3)

Identical responses: the integration test sends the same request for an unknown address, a known
Member, a deactivated Member, malformed and hostile strings, email off, an unreachable SMTP server,
a spent per-address cap, and a spent Workspace cap, and asserts the status, body, headers (minus
date and length), and cookies are equal. A failing SMTP login is covered for the Admin routes, not
here.

Timing: 60 alternating requests each, client side, real workerd, loopback (ms):

| Mail server | Known median / p90 / mean | Unknown median / p90 / mean |
| --- | --- | --- |
| healthy | 0.6 / 1.1 / 0.7 | 0.6 / 1.1 / 0.7 |
| accepts, never speaks | 0.5 / 1.0 / 0.6 | 0.5 / 0.7 / 0.6 |
| connection refused | 0.8 / 1.1 / 0.9 | 0.7 / 0.9 / 0.7 |

The numbers are dominated by loopback HTTP plus one DO call. The refused case shows a gap of about
0.1 to 0.2 ms, likely the known path's work after the response delaying the next request; an
awaited send would add whole milliseconds to the healthy case and about 15 s or more to the
stalled case (the Admin path's measured behavior). The test asserts median difference under 5 ms,
mean difference under 10 ms, and p90 under 250 ms, so it fails on any awaited send and does not
flake on noise. This is a local measurement; it does not prove the absence of a subtler remote
timing channel.

The paragraph above is wrong, and a later review measured why. The timing test reused one address,
so the send gate filled and the known path did nothing, and a 5 ms median threshold cannot see a
0.2 ms difference. See "Timing after the independent review" below.

### Timing after the independent review (decision and measurements)

**Finding.** `ctx.waitUntil(work)` starts `work` on the same workerd thread before the 202 is
delivered. For a known Member that work is heavier (a Durable Object lookup, two limiter writes, an
INSERT, the start of an SMTP conversation), and it delays the 202 itself, the caller's next
request, and a request sent at the same moment.

**Options considered.**

- (a) A random wait before any account-dependent work. Chosen.
- (b) Make the unknown path do work of the same shape. Equal Durable Object writes would only cover
  the `capped` class, which already measures near 0.5 (DO-only difference, below). The big signal
  is the SMTP conversation, and the only equal no-op for that is opening one for every unknown
  address. That gives strangers a way to make the server connect to the mail host at will, and it
  would hold send slots for unknown addresses, which item 2 of the review forbids. Rejected.
- (c) Enqueue one account-independent row and process requests in batches from a Durable Object
  alarm at a jittered time. The same work still runs on the same thread, at a moment the caller
  does not know: the timing property is the same as (a). It adds a table, an alarm, and SMTP from
  inside the Durable Object. Its one extra gain, surviving a workerd stop, is not a timing
  property. Rejected for now (inferred, not built).

**Decision rule written before measuring.** The fix must bring the AUC of the probe, the next
request, and a concurrent request into [0.4, 0.6] at n = 100 for healthy, refusing, login-rejecting
and stalled mail servers and for a capped Member. Fixed 50 ms versus random 50-500 ms is decided by
a single well-timed observer sent 50-56 ms after the probe.

**Method.** Real workerd, loopback, one app per mail server state, distinct Members so every known
probe sends (two probes each under the default per-address cap of 3; outcome and send counts are
checked afterwards), samples of all classes shuffled into one sequence, 30-90 ms random pauses.
Observables: `probe`, `next` (sequential, after the probe answers), `concurrent` (started together
with the probe), `timed` (one `GET /api/setup` 50-56 ms after the probe started), `windowSum` (mean
latency of back-to-back `GET /api/setup` for 700 ms after the probe). The stalled server holds each
send's slot for the 15 s greeting timeout, so it runs 24 rounds in waves of at most 8 sends. The
script was a scratch file, `zz-measure-reset-timing.test.ts`, kept outside the repository.

AUC that the class is slower than an unknown address, before → after (random 50-500 ms). 0.5 is no
difference. `n` is per class for probe, next and concurrent; `timed` has 60 per class and
`windowSum` 40. Under no difference the AUC's standard deviation is about 0.04 at n = 100, 0.05 at
60, 0.065 at 40, and 0.08 at 24.
Load average 0.1 to 0.3 for every run; 20-core machine, nothing else heavy running.

| Mail server | Class | n | probe | next | concurrent | timed | windowSum |
| --- | --- | --- | --- | --- | --- | --- | --- |
| healthy | known | 100 | 0.90 → 0.51 | 0.75 → 0.49 | 0.86 → 0.54 | 0.38 → 0.48 | 0.51 → 0.58 |
| healthy | capped | 100 | 0.58 → 0.53 | 0.53 → 0.53 | 0.52 → 0.51 | 0.50 → 0.54 | 0.46 → 0.52 |
| refuses connection | known | 100 | 0.93 → 0.52 | 0.89 → 0.50 | 0.89 → 0.53 | 0.55 → 0.52 | 0.54 → 0.46 |
| refuses connection | capped | 100 | 0.57 → 0.54 | 0.51 → 0.50 | 0.59 → 0.57 | 0.49 → 0.53 | 0.51 → 0.52 |
| rejects login | known | 100 | 0.92 → 0.46 | 0.77 → 0.54 | 0.92 → 0.58 | 0.51 → 0.54 | 0.52 → 0.51 |
| rejects login | capped | 100 | 0.56 → 0.41 | 0.56 → 0.55 | 0.62 → 0.53 | 0.58 → 0.56 | 0.51 → 0.52 |
| accepts, never speaks | known | 24 | 0.80 → 0.49 | 0.70 → 0.45 | 0.83 → 0.59 | - → - | - → - |
| accepts, never speaks | capped | 24 | 0.55 → 0.56 | 0.61 → 0.51 | 0.57 → 0.52 | - → - | - → - |

Every known probe sent (counted: 303 `link_created` and 303 send results per state, all of the
expected kind); for the stalled server 49 of the 51 planned sends started and 2 met a full gate.
Medians before, healthy: known probe 1.07 ms vs unknown 0.83 ms. After: 0.67 vs 0.67.

`windowSum` and `timed` show nothing before the fix either: with the work starting at once there
is nothing left in the window, and a single observer request is too blunt to see 0.2 ms. They are
kept as evidence that the delayed work does not show up as a later bump at this resolution, not as
proof that it cannot.

Fixed 50 ms (the reviewer's verified mitigation), same method:

| Mail server | Class | n | probe | next | concurrent | timed (n=100) |
| --- | --- | --- | --- | --- | --- | --- |
| healthy | known | 100 | 0.47 | 0.50 | 0.51 | 0.56 |
| healthy | capped | 100 | 0.48 | 0.50 | 0.56 | 0.44 |
| refuses connection | known | 100 | 0.48 | 0.51 | 0.56 | 0.56 |
| refuses connection | capped | 100 | 0.48 | 0.47 | 0.49 | 0.45 |

Fixed and random measured the same. A first run with each round of three shuffled on its own did
show the fixed moment: the next sample after a known one, 50 ms later, was slower, which made known
probes look faster (AUC 0.33). That artifact is why the test now shuffles the whole sequence and
randomizes pauses, and it is the evidence that a request aligned with a fixed delay can feel the
work. Random costs nothing a Member notices (mail goes out at most 0.45 s later), so it stays.

**Residual risk.** The account-dependent work, above all the SMTP conversation, still runs on the
same workerd thread, only at a moment the caller does not know. A caller who measures the server
continuously with sub-millisecond precision could in principle find it; this measurement did not.
Per-IP (5 an hour), per-address (3 mails an hour) and Workspace (30 an hour) limits bound how many
tries anyone gets. Loopback only: a real network adds far more noise than the signal measured here.

### Limits and how each is tested

| Limit | Default | Holds | Does not change the response |
| --- | --- | --- | --- |
| per client IP | 5 / 3600 s | request 6 is 429; another IP is unaffected; no mail over the limit | the 429 depends only on the caller's own count |
| per address | 3 / 3600 s | 4th request sends no 4th mail | the 4th answer equals the first |
| Workspace | 30 / 3600 s | requests past the cap send nothing | the answer equals an unlimited one |
| concurrent sends | 8 | with a stalled server only 8 sends start; 6 of 14 log `no_send_capacity`; Admin send reports `busy` | all 14 answers are the same 202 |

### Known limitations and things not verified

- An attacker who knows several real addresses can spend the Workspace cap (30 an hour) and delay
  other Members' mail. Members already holding a link are not affected. Raise the cap for large
  Workspaces; documented in `docs/deployment.md`.
- `password_resets` is append-only (no delete); growth is bounded by the Workspace cap.
- Work in `ctx.waitUntil` is lost if workerd stops first; the Member requests again.
- The 130 s connect hold is modeled from Phase 0, not re-measured. Delivery to a real mailbox and
  behavior against a genuinely blackholed host were not tested; the fake SMTP server cannot be
  reached from the production launch path.
- The page shows an honest error for 429 and network failure (about the caller, never the account).

## Phase 4: deployment, docs, and review

Status: built. Three independent security reviews ran; their fixes are in the review sections below.

- Compose override for egress, env example, `docs/deployment.md`, feature reference, README,
  CHANGELOG, SECURITY.md, and ADR 0008.
- The docs say plainly that a mailbox now protects each account, and that SPF and DKIM are set up at
  the mail provider.
- Independent security review of the whole change before it merges. It adds a public endpoint and
  outbound network access.
- Warn operators that a mail provider's click tracking (link rewriting) must be turned off. It
  rewrites the invite and reset links, which can break the fragment token (the provider's redirect
  drops the `#...` part) or send the token to the provider's tracking host. Open tracking is
  harmless to the link but still tells the provider when a Member read the message.

### What was built (branch `feature/email-deployment`)

Already done in Phases 1 to 3 and only checked: the SMTP settings tables and env example comments,
the feature and API reference for the invite and reset flows, ADR 0008 (it already existed, so it
was extended, not renumbered), and the one-line click tracking warning in `docs/deployment.md`.

Added in Phase 4:

- `compose.email.yaml`, an opt-in override. It adds a non-internal `egress` bridge to workerd
  alone. Before, workerd was only on `backend` (`internal: true`), so it had no route out. After,
  with the override, the container can open outbound TCP and UDP to any address and port the host
  can reach, plus DNS. Docker cannot filter by port, so the docs say the limits are the app (it
  connects only to `SMTP_HOST:SMTP_PORT`), workerd's own refusal of non-public addresses, and an
  optional `DOCKER-USER` rule the operator adds. Nothing is published and Caddy is not attached.
  The default `compose.yaml` still renders workerd on `backend` only.
- Caddy no longer gets `env_file`. Its Caddyfile reads only `CONFAB_DOMAIN` and
  `CONFAB_ACME_EMAIL`, so `compose.yaml` passes exactly those two through `environment`, required
  with `:?`. Compose can only interpolate from `.env` or `--env-file`, so installs need
  `ln -s env/production.env .env` once. `scripts/lib/ops.mjs` now passes `--env-file`. The
  Compose validator in `scripts/lib/compose.mjs` checks the raw `compose.yaml` a restore writes:
  Caddy's `environment` may hold only those two keys, each the `${NAME}` or `${NAME:?message}`
  interpolation of itself. The validator still accepts an older `compose.yaml` whose Caddy has
  `env_file`, so old snapshots stay restorable, and the restore warns when it writes one back. The
  production smoke asserts Caddy's rendered environment is those two keys.
- Docs: a new "Outbound email in production" section in `docs/deployment.md` (mailbox protects
  each account, SPF and DKIM at the provider, click tracking off, open tracking, what the override
  opens, restores drop the override), troubleshooting rows, README, env example, feature reference,
  CHANGELOG, SECURITY.md, and ADR 0008's deployment section.

### Review fixes (same branch)

An independent review of the above found gaps an operator would hit. Fixed:

- The override is now durable. `COMPOSE_FILE=compose.yaml:compose.email.yaml` in the env file is
  read by Compose through `.env`. (The scripts' own parser and `-f` list described here were
  replaced in the second review round below.) A restore brings it back from the
  snapshot's env file, and warns with the fix when `SMTP_HOST` is set but the override is not. The
  restore validator accepts the `egress` network in a rendered configuration only in the exact
  shape the override declares. The upgrade and rollback runbooks need no extra flags.
- The egress bridge's interface is pinned to `confab-egress`, and the docs give a complete
  `DOCKER-USER` rule pair, the `INPUT` rule for traffic to the host itself, and what DNS needs.
  Those rules follow Docker's documentation and were not run against a live stack.
- A `$` in an env value is not harmless: measured, both Compose and workerd expand it, so
  `"ab$cd"` reaches workerd as `ab`, and Compose prints `cd` or, for `"x${y"`, the whole value.
  The docs say to write `\$` inside double quotes. `runCompose` hides those two Compose messages
  before stderr reaches an error or a log.
- The validator refuses `__proto__`, `constructor`, and other prototype-named keys instead of
  crashing or dropping them.

Known limits at that point (fixed below): Compose can quote env values in messages other than the
two that were hidden.

### Second review fixes (same branch)

A second independent review found that the scripts still validated one thing while Compose ran
another. Fixed at the root:

- **One way to choose the file set (H1).** The scripts no longer parse `COMPOSE_FILE` or pass
  `-f`. Every Compose command runs from the directory that holds `compose.yaml`, with
  `--env-file`, so Compose resolves the files itself. The restore validates what Compose renders,
  which also covers a `compose.override.yaml`. Before it writes anything,
  `validateEnvFileForCompose` (`scripts/lib/compose.mjs`) refuses any snapshot env file line that
  mentions `COMPOSE_` or `CONFAB_ENV_FILE`, except a plain `COMPOSE_FILE=` naming one of the two
  lists (optionally `export`ed or quoted), its commented-out form, and `CONFAB_ENV_FILE` naming the
  env file itself. It matches text, not Compose's grammar, so it fails closed. Rejected: widening
  the scripts' parser (the same differential, one syntax later), and parsing with
  `docker compose config --environment` (it loads COMPOSE_FILE first, so it reads the hostile
  files it is meant to vet).
- **`CONFAB_ENV_FILE` (found in this round).** `compose.yaml` mounts `${CONFAB_ENV_FILE}` into
  workerd, and the scripts injected it into every Compose call, so a `CONFAB_ENV_FILE=/etc/shadow`
  line in a restored env file was hidden from the restore's render but used by a later plain
  `docker compose` (measured). The scripts now only make an operator-set value absolute, and the
  env-file check refuses the line.
- **The egress network is tied to the env file (L1).** `validateComposeConfig` takes
  `emailOverride`; in rendered mode `egress` must be present exactly when the env file names
  `compose.email.yaml`.
- **An existing `.env` (M1).** The scripts stop when the project directory has a `.env` that is
  not a link to the env file, with merge steps. The bind settings now belong in the env file. The
  restore warns at the end when there is no `.env` at all.
- **Compose output is withheld (M2).** `runCompose` never returns, throws, or logs Compose's stderr;
  it says how many lines it held back and prints the command to run by hand. Pattern redaction is
  gone.
- **Smaller fixes.** The scripts require the Compose file to be named `compose.yaml` and to exist,
  and `compose.email.yaml` comes from the same directory (L3). The docs say to run Compose from the
  repository directory, because from a subdirectory Compose drops `COMPOSE_FILE` (L2; no cheap
  guard exists, since Compose interpolation cannot see which files were loaded). The env example
  states workerd's measured quoting rules (L4). The DNS note no longer claims Engine 28 needs no
  rule when `dns` is set in `daemon.json` or with `--dns` (L5). A bad `COMPOSE_FILE` is caught
  before any file is written (L6). A snapshot taken on main with `SMTP_*` set, whose Caddy loaded
  the env file, restores again (`SMTP_*` and `MAIL_FROM` added to the rendered Caddy key list).

Measured grammars (Compose 5.8.1, the pinned workerd 1.20261214.1):

- Compose's env-file parser accepts `K: v`, `K:v`, `K : v`, leading spaces, tabs, `\v`, `\f`, a
  no-break space, a BOM, `export K: v`, lowercase, dotted, hyphenated and digit-first keys, and a
  second assignment after a closing quote (`A="x" B=y`). Double-quoted values run across lines,
  so `A="x` followed by `#" COMPOSE_FILE=evil` sets `COMPOSE_FILE`. The last assignment wins
  across forms. It does not take `DOCKER_HOST` or `DOCKER_CONTEXT` from the env file. A lone CR,
  U+2028, and U+0085 do not end a line.
- From a subdirectory Compose finds `compose.yaml` in a parent and reads `.env` there, but ignores
  `COMPOSE_FILE`. `--env-file X` with no `-f` makes Compose read `COMPOSE_FILE` from X, relative to
  the working directory.
- workerd's parser also accepts `K: value`, leading whitespace and `export`, but differs from
  Compose: `A="x" B=y` is one value, an unquoted `#` ends a value even without a space before it,
  and `x-confab:` followed by an indented line is one value. No workerd setting affects which
  containers run, so this differential matters only for the email warning: the scripts now treat
  `SMTP_HOST` as set when any line sets it with `=` or `:`, which can over-warn and never misses a
  form workerd reads.

Known limits: the restore validates the render in the shell it runs in; a `COMPOSE_FILE` or bind
setting exported in another shell later is not checked. Real delivery to a real mailbox, the
firewall rules on a live host, container behaviour (the Docker daemon was not reachable here, so
nothing was started), and the daemon-backed `pnpm test:backup-restore` and `pnpm smoke:production`
were not run.

### Third review fixes (same branch)

A third independent review tried over 20 bypasses of the restore validation and none got through,
so the design above stands. It found two Medium and four Low problems this branch introduced, and
gaps already on main. Fixed:

- **Harnesses (M1).** `pnpm smoke:production` and `pnpm test:backup-restore` failed on any checkout
  with the documented `.env` link, and read a developer's `compose.override.yaml` and exported
  `COMPOSE_FILE`. Both now run in a temporary project directory (`scripts/lib/harness-project.mjs`):
  copies of the files they need, `name:` set to the harness's project, a `.env` link to their own
  env file, and every `COMPOSE_*` variable dropped. The backup-restore test points
  `CONFAB_REPO_ROOT` at the copies. The guard gives a relinking command only for an env file inside
  the project directory.
- **Unrestorable snapshots (M2).** An old-shape `compose.yaml` (Caddy with `env_file`) plus the
  documented `COMPOSE_FILE` line failed the rendered Caddy key list. `COMPOSE_FILE` is on the list,
  and a test fails when `env/production.env.example` documents a key the list rejects. The backup
  runs the restore's three in-memory checks (`validateSnapshotForRestore`) and warns when a restore
  would refuse the snapshot; it still takes it, because the data is worth keeping.
- **Project name (L3).** The validator requires `name:` and, given `expectedProjectName`, that it
  matches. `renderCompose` renders without `-p` and throws when the caller's project differs. The
  restore takes the project from `CONFAB_PROJECT`, else the `compose.yaml` in place, else the
  snapshot.
- **Compose warnings on success (L4).** A success whose stderr holds `level=warning` lines is logged
  with the count and a command. Progress lines do not count.
- **Hand-run command (L5).** Always `docker compose config -q`, with the caller's
  `CONFAB_ENV_FILE` and bind settings, never the command that failed.
- **Rollback (L6).** The pre-flight checks the env file in place before anything stops; the
  rollback's `up`/`down` skip the text check; `startWorkerdContainer` falls back to `docker start`
  when a check refuses to run Compose.
- **Volumes (P1, on main).** Caddy may mount only `caddy-data` at `/data` and `caddy-config` at
  `/config`, workerd only `data` at `/data`, and a volume `name:` must be `<project>_<key>`.
- **Networks (P4).** A network `name:` must be `<project>_<key>`. Whether Docker would have attached
  workerd to another project's network was not observed (no daemon); the pin does not depend on it.

Filed: `.scratch/security-hardening/issues/23-restored-build-inputs-are-not-vetted.md` (P2) and
`24-remove-orphans-under-a-snapshot-chosen-project-name.md` (P3, closed by L3 except when no
readable `compose.yaml` is in place).

Not verified here (no Docker daemon): the two harnesses end to end, the restore and backup against
a live stack, the backup and restore rollback paths against real containers, whether `up` prints
warnings in the same `level=warning` form as `config`, and the P4 attachment behaviour. What was
run: unit tests with fake Docker binaries for each path, and `docker compose config` for the shipped
stack, the email override, and both harnesses' project directories (rendered, then validated).

### First runs against a real Docker daemon (same branch)

`pnpm test:backup-restore`, run by a non-root member of the `docker` group (how an operator runs
backup and restore), failed the same way here and on `main`. Found and fixed:

- **Restored env file unreadable by workerd.** The backup records the env file's mode capped at
  `0640`; the restore set group `65532` only when it ran as root. As the operator, the file kept
  the operator's primary group, workerd exited 1, and the restore rolled back after the data swap.
  Confirmed by reading the file as `65532` in a container before and after a `chown uid:65532`
  from the root helper. The restore now sets each restored file's owner on the temporary copy
  before the rename: the previous owner, and group `65532` for the env file. Root uses `chown`;
  anyone else gets the pinned Caddy image as a root helper (`--network none`, `--cap-drop ALL
  --cap-add CHOWN`, one file mounted). A helper failure stops the restore before anything is
  stopped, with the previous env file in place. Rollbacks restore owners the same way. Rejected:
  requiring root (the docs already support `docker`-group operators, and that account is
  root-equivalent through the socket anyway); a world-readable env file (it holds `SESSION_*` and
  `SMTP_PASSWORD`); a POSIX ACL for user `65532` (needs `setfacl` and ACL support on the host, and
  the backup records only the mode, so a restore would drop it).
- **Docs.** Install said `chown root:65532`, which a non-root operator cannot read for a backup;
  the README set only the mode, which workerd cannot read. Both now make the operator the owner
  with group `65532`. The harness sets its env file up the same way and asserts the owner, group,
  and mode after the restore and after the rollback.
- **New-host rollback left the stack running.** Issue 25's case never reached the rollback (the
  `.env` guard stopped it). As its own phase (stack wiped, env file deleted), it showed that the
  rollback deleted the env file and then ran `docker compose down`, which Compose refuses without
  it. The rollback now runs `down` first and reports a failed `down`.

## Requirements carried into later phases (from the Phase 1 security review)

No code for these yet. Each is a requirement on the phase named.

- Phases 2 and 3: the mail module treats `html` as opaque, so every caller must HTML-escape the
  Workspace name and any display name before putting it in the html body. A test per template.
- Phase 2: "Send test email" needs its own Admin rate-limit policy (attempts per window, like the
  other Admin mutations), so an Admin session cannot be used to flood a mailbox or hold sockets.
- Before Phase 3's public endpoint: a global cap on concurrent sends. An abandoned connect to a
  blackholed host holds a socket for about 130 s, so a burst of reset requests could exhaust the
  isolate's connections.
- Phase 4: stop giving the Caddy container the whole production env file (`compose.yaml`, the
  `env_file` of the Caddy service, about lines 61-63). It would then hold `SMTP_PASSWORD`. Pass it
  only `CONFAB_DOMAIN` and `CONFAB_ACME_EMAIL`.
- Before Phase 2 relies on the Cap'n Proto test launch (option A above): it makes all outbound
  traffic more permissive than production (`allow = ["public", "local"]`, a test CA) and passes
  settings as text bindings, not through the `--env-file` path. Verify its attachment and restart
  behaviour for the full app first, and keep one test that goes through the real `--env-file`.
- Phases 2 and 3 tests: a reset mail is sent after the response, so a test must poll the fake server
  for the message and never assert on it right after the response.
- Settings that contain `#` or leading or trailing spaces must be double-quoted in the env file
  (found in Phase 1; documented, and pinned by `test/integration/mail-config.test.ts`).

## Verification

Each phase lands as its own pull request with the full gate (`pnpm check`, build, integration, e2e).
New tests: header injection, account enumeration by response and by timing, throttling, token reuse,
Host header spoofing, behaviour with email off, and a browser test of the whole forgot-password flow
against the fake server. Real delivery to a real mailbox needs the owner's mail account and is the
one check that cannot run here.

## Risks

- Sockets from self-hosted workerd may not work as documented for the hosted platform (Phase 0).
- Opening egress widens what a compromised Worker could reach. The override keeps it opt-in.
- Self-service reset moves account security to the mailbox. Short lifetime, single use, and
  throttling limit that.
