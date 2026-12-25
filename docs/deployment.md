# Production deployment and operations

Confab runs as a small self-hosted Docker Compose stack on one Linux host: pinned
`cloudflare/workerd` serves the built React/Vite SPA, the HTTP API, and the realtime endpoint, and
Caddy terminates TLS and proxies traffic to workerd over a private network. There is no Postgres,
MinIO, S3, CDN, or managed service, and workerd stores all Workspace state (SQLite plus local
R2 Attachment bytes) under one `/data` volume. Outbound email is optional and off by default: it
needs your own SMTP provider and an opt-in Compose override (see
[Outbound email](#outbound-email-in-production)).

This document covers the production image, Compose stack, configuration, TLS, hardening, logging,
health checks, and local verification, including the ticket 06 Admin Members, Workspace settings,
and password-reset workflows, ticket 07 Channels, ticket 08 Channel Messages, ticket 09 1:1 DMs,
and ticket 10 realtime WebSocket delivery and reconnect, ticket 11 Threads and Replies in Channels
and DMs, ticket 12 Message edits, deletes/Tombstones, and public-Channel Admin moderation,
ticket 13 Attachments with local R2 storage, streamed uploads/downloads, and pending cleanup,
ticket 14 Unicode emoji Reactions on Messages and Replies (including authenticated WebSocket and
Attachment verification through Caddy in the production smoke), ticket 15 read state, unread
counts, Thread participation, and live read-state sync, and ticket 16 safe Markdown formatting and
structured direct Mentions (migration 11, renderer safety, Mention resolution/reconciliation,
realtime data, and composer Handle autocomplete; see
[Formatting and mentions in production](#formatting-and-mentions-in-production)), ticket 17 the
Mentions view, unread Mention counts, and mention-based Thread participation (migration 12,
`GET /api/mentions`, `/mentions`, sidebar mention-count badges, Thread deep links, and targeted
read-state fanout; see
[Mentions in production](#mentions-in-production)), and ticket 18
host-side quiesced backups, 7 nightly + 4 weekly retention, restore with rollback, and the upgrade
procedure.

## Quick start

Prerequisites:

- Linux host with Docker Engine and Compose (`docker compose`).
- A public DNS name for the deployment (for automatic HTTPS), with ports **80/tcp** and
  **443/tcp** reachable from the internet. **443/udp** is published for HTTP/3 and is optional.
- The host must be able to pull `ghcr.io/dustypolk/confab` (GitHub's container registry) and
  `caddy:2.11.9` (Docker Hub). Images are published for `linux/amd64` and `linux/arm64`.

```sh
git clone --branch v0.8.3-beta.1 https://github.com/DustyPolk/confab.git
cd confab
scripts/setup.sh chat.example.com you@example.com
docker compose up -d
docker compose ps
docker compose logs -f workerd caddy
curl -fsS https://chat.example.com/api/health
```

That is the whole production stack: `docker compose up -d` pulls the image that `compose.yaml` names,
which is the one of the release you checked out, and starts `workerd` and `caddy`.

`scripts/setup.sh` writes `env/production.env` from the template with your domain and email, gives it
owner you, group `65532` (workerd reads it through that group), and mode `0640`, and links `.env` to
it. It refuses to touch an existing file. To do it by hand:

```sh
cp env/production.env.example env/production.env
# Edit APP_URL, CONFAB_DOMAIN, and CONFAB_ACME_EMAIL; keep APP_URL matching CONFAB_DOMAIN.
sudo chown "$(id -un)":65532 env/production.env && chmod 640 env/production.env
# Compose reads CONFAB_DOMAIN and CONFAB_ACME_EMAIL for Caddy from `.env` (see Configuration).
ln -s env/production.env .env
```

`scripts/setup.sh localhost` sets up a trial on your own computer instead: plain HTTP at
<http://localhost>, not reachable from other machines.

**Building it yourself.** `docker compose up -d --build` builds the image from the checkout and gives
it the same name, so use it to run your own changes. Compose also builds when the image cannot be
pulled. The build needs `node:26.12.1-trixie-slim`, `cloudflare/workerd:1.20261217.1`, and the npm
registry. To go back to the published image, run `docker compose pull workerd` and
`docker compose up -d`.

To send invite and password-reset email, also follow
[Outbound email](#outbound-email-in-production): set the SMTP settings and add
`COMPOSE_FILE=compose.yaml:compose.email.yaml` to `env/production.env`. Without that, workerd has
no route out and email stays off.

To stop without losing data, run `docker compose down`. `docker compose down -v` also deletes the
data volume and is destructive.

Before relying on the deployment, set up and test off-hours backups as described in
[Backups](#backups) and [Restore](#restore); the production smoke and operational backup/restore
test exercise the stack and the recovery path locally.

## Architecture and files

| File | Purpose |
| --- | --- |
| `scripts/setup.sh` | Writes `env/production.env` and the `.env` link for a new install |
| `docker/production.Dockerfile` | Multi-stage production image: Node 26.12.1 build stage + pinned workerd runtime |
| `compose.yaml` | Production stack: hardened workerd + Caddy on private networks |
| `compose.email.yaml` | Opt-in override that gives workerd a route to your SMTP server (see [Outbound email](#outbound-email-in-production)) |
| `docker/Caddyfile` | TLS, HTTP/WebSocket proxy, compression, JSON access logs, active health checks |
| `env/production.env.example` | Required configuration template (copy to gitignored `env/production.env`) |
| `env/backup.env.example` | Host-side backup/restore settings template (copy to `/etc/confab/backup.env`) |
| `scripts/backup.mjs` | Host-side backup: an online snapshot read by a helper container while chat runs, or a stop-and-copy of `/data`; with config + image metadata, commit, promote weekly, prune 7 nightly + 4 weekly |
| `scripts/restore.mjs` | Host-side restore: verify snapshot, restore config + `/data` with UID/GID 65532, start pinned image, verify health, roll back on failure |
| `scripts/test-backup-restore.mjs` | Operational backup/restore test against the real production stack (retention with injected dates, failure/rollback paths) |
| `scripts/lib/backup.mjs` | Pure backup naming, promotion, retention, manifest, JSONC, and Worker state-layout helpers |
| `scripts/lib/ops.mjs` | Shared host operations helpers (Docker/Compose, snapshots, config capture, restore helper, health polling) |
| `deploy/systemd/confab-backup.{service,timer}` | Off-hours systemd timer/service templates for nightly backups |
| `scripts/smoke-production.mjs` | Production-like smoke covering image, stack, TLS, ingress, logs, health, persistence |

Topology:

- **workerd** runs from `ghcr.io/dustypolk/confab:<version>` on the internal `backend` network. It has no host
  ports and, in the default stack, no internet route (`compose.email.yaml` adds one for email). It listens on `:8787` only for Caddy and serves the SPA, `/api/*`,
  and `/ws`.
- **Caddy** `2.11.9` joins `backend` and the public `edge` network, publishes ports 80/443, obtains
  and renews TLS certificates, and proxies every request to `workerd:8787`. Caddy does **not** serve
  the SPA; workerd serves the built SPA and SPA fallback.
- Volumes: `data` (`/data`, Workspace SQLite + local R2), `proxy-data` (`/data`, certificates and
  ACME account state), `proxy-config` (`/config`, Caddy autosave/config state).

## Configuration

`env/production.env` is required. Compose mounts it read-only into workerd at
`/etc/confab/production.env` and passes the same file to workerd with `--env-file`. Caddy does
**not** get the file: it receives only `CONFAB_DOMAIN` and `CONFAB_ACME_EMAIL` as container
environment, so it never holds `SMTP_PASSWORD` or any other secret. Compose fills those two values
in itself, from the project's `.env`, so link that file to the env file once:
`ln -s env/production.env .env` (or pass `docker compose --env-file env/production.env ...` every
time). If neither is done, every `docker compose` command stops with `CONFAB_DOMAIN is not set`.
workerd does not read `.env` or `.dev.vars` automatically.

Run `docker compose` from the repository directory, the one that holds `compose.yaml`. The
backup, restore, smoke, and test scripts run it the same way: from that directory, without `-f`,
so Compose itself chooses the files. They pass `--env-file` where you rely on the `.env` link, and
they stop when a `.env` exists that is not a link to the env file, because then your commands and
theirs would read different settings.

**Upgrading an install that kept its own `.env`.** Earlier docs said to put `CONFAB_HTTP_BIND` and
`CONFAB_HTTPS_BIND` in the shell or in `.env`. If you have a `.env` file, `ln -s` fails with
"File exists", and the scripts stop with an error that names both files. Merge it once:

```sh
cat .env                      # note every setting it holds
editor env/production.env       # add those settings here
rm .env && ln -s env/production.env .env
docker compose up -d
```

**Write each `$` in a value as `\$` inside double quotes.** Compose and workerd both read this file,
and both expand `$` in a value. Measured with Compose 5.8.1 and the pinned workerd:

- `SMTP_PASSWORD="ab$cdef"` reaches workerd as `ab`, so the SMTP login fails. Compose also prints
  `The "cdef" variable is not set` on every command, and `cdef` is part of the password.
- `SMTP_PASSWORD='ab$cdef'` (single quotes) stops the Compose warning, but workerd still reads `ab`.
- `SMTP_PASSWORD="x${y"` makes every `docker compose` command fail with an error that prints the
  whole value.
- `SMTP_PASSWORD="ab\$cdef"` reaches workerd as `ab$cdef`, and Compose prints nothing.

Compose can quote env file text in other messages too, for example an unterminated quote or a
`${name:?message}` in a value. So the backup and restore scripts never show Compose's own output.
When a Compose command fails, or succeeds but prints warnings, they say how many lines they held
back and print a read-only command to run by hand, `docker compose config -q` with the same env
file and bind settings. It changes nothing and prints the same configuration messages. When a
restore fails while the snapshot's files are in place, it puts the previous files back, so its
command renders the snapshot's own copies of `compose.yaml` and the env file instead
(`--project-directory` with `-f` and `--env-file` pointing into the snapshot). A failure
that comes from Docker rather than the configuration, such as a port already in use, does not show
there; `docker compose ps -a` and `docker compose logs` show it. Your own `docker compose` commands
print the text to the terminal, so fix the value rather than ignore the warning.

| Variable | Required | Consumed by | Meaning |
| --- | --- | --- | --- |
| `APP_URL` | yes | workerd app | Public origin used for absolute links (the first-run setup URL and one-time invite and password-reset links) and for the allowed `Origin` of state-changing requests. Must be the exact origin users visit and must match `CONFAB_DOMAIN`. The request `Host` header is never used to build links or authorize requests. |
| `CONFAB_DOMAIN` | yes | Caddy site address | Public DNS name for automatic HTTPS. For local HTTPS testing use `localhost` (Caddy internal CA); for plain HTTP use `http://localhost`. |
| `CONFAB_ACME_EMAIL` | yes | Caddy global `email` | ACME account email. Use a real operations mailbox in production; any syntactically valid address is accepted for local testing. |
| `ENVIRONMENT` | yes | workerd app | `production` in production; marks session cookies `Secure` by default. |
| `SESSION_COOKIE_SECURE` | no | derived | Optional `true`/`false` override for the session cookie `Secure` attribute. Defaults to `Secure` when `ENVIRONMENT=production` or `APP_URL` is `https://`; set `false` only for local HTTP production-like runs. |
| `TRUST_PROXY_CLIENT_IP` | yes in production | workerd app | Set `true`. The Worker then keys unauthenticated rate limits (setup, sign-in, invite and reset links) on the `X-Confab-Client-Ip` header. Without it every client shares one `direct` bucket, so one anonymous client can lock everyone out of sign-in, and workerd logs a startup warning when `ENVIRONMENT=production`. The flag is safe only when workerd is unreachable except through a proxy that overwrites `X-Confab-Client-Ip` on every request, as the shipped Caddy does with `{client_ip}` and the shipped Compose file does by never publishing workerd's port. Running workerd in production without such a proxy is not supported. |
| `SETUP_RATE_LIMIT_MAX` | no | `10` | Optional first-run setup throttling: attempts allowed per window (positive integer). |
| `SETUP_RATE_LIMIT_WINDOW_SECONDS` | no | `900` | Optional first-run setup throttling window length in seconds (positive integer). |
| `SIGN_IN_RATE_LIMIT_MAX` | no | `10` | Optional sign-in throttling: attempts allowed per window (positive integer). A successful sign-in clears the window. |
| `SIGN_IN_RATE_LIMIT_WINDOW_SECONDS` | no | `900` | Optional sign-in throttling window length in seconds (positive integer). |
| `PASSWORD_CHANGE_RATE_LIMIT_MAX` | no | `10` | Optional per-User password-change throttling: attempts allowed per window (positive integer). A successful change clears that User's window. |
| `PASSWORD_CHANGE_RATE_LIMIT_WINDOW_SECONDS` | no | `900` | Optional password-change throttling window length in seconds (positive integer). |
| `TWO_FACTOR_CODE_RATE_LIMIT_MAX` | no | `10` | Optional throttling of wrong authenticator-app codes per User, from all IPs together: attempts allowed per window (positive integer). A right code clears that User's window. Recovery codes don't count. |
| `TWO_FACTOR_CODE_RATE_LIMIT_WINDOW_SECONDS` | no | `3600` | Optional authenticator-app code throttling window length in seconds (positive integer). |
| `TURN_OFF_TWO_FACTOR_FOR` | no | workerd app | The Handle of one Member whose two-factor sign-in the next start turns off, once. See [Turning off someone's two-factor sign-in](#turning-off-someones-two-factor-sign-in). |
| `INVITE_INSPECT_RATE_LIMIT_MAX` | no | `10` | Optional invite inspection throttling per deployment: attempts allowed per window (positive integer). A valid pending invite inspection clears the window. |
| `INVITE_INSPECT_RATE_LIMIT_WINDOW_SECONDS` | no | `900` | Optional invite inspection throttling window length in seconds (positive integer). |
| `INVITE_ACCEPT_RATE_LIMIT_MAX` | no | `10` | Optional invite acceptance throttling per deployment: attempts allowed per window (positive integer). A successful acceptance clears the window. |
| `INVITE_ACCEPT_RATE_LIMIT_WINDOW_SECONDS` | no | `900` | Optional invite acceptance throttling window length in seconds (positive integer). |
| `ADMIN_INVITE_RATE_LIMIT_MAX` | no | `10` | Optional per-Admin invite create/revoke throttling: attempts allowed per window (positive integer). A successful create or revoke clears that Admin's window. |
| `ADMIN_INVITE_RATE_LIMIT_WINDOW_SECONDS` | no | `900` | Optional Admin invite throttling window length in seconds (positive integer). |
| `ADMIN_INVITE_RESEND_RATE_LIMIT_MAX` | no | `10` | Optional per-Admin invite resend throttling: attempts allowed per window (positive integer). Each resend can send an email, so it has a budget apart from create/revoke. Every attempt counts. |
| `ADMIN_INVITE_RESEND_RATE_LIMIT_WINDOW_SECONDS` | no | `900` | Optional Admin invite resend throttling window length in seconds (positive integer). |
| `ADMIN_EMAIL_TEST_RATE_LIMIT_MAX` | no | `5` | Optional per-Admin "Send test email" throttling: attempts allowed per window (positive integer). The message goes only to the Admin's own address. Every attempt counts. |
| `ADMIN_EMAIL_TEST_RATE_LIMIT_WINDOW_SECONDS` | no | `900` | Optional "Send test email" throttling window length in seconds (positive integer). |
| `PASSWORD_RESET_REQUEST_IP_RATE_LIMIT_MAX` | no | `5` | Optional throttling of "Forgot password?" requests per client IP: requests allowed per window (positive integer). The only limit that is visible to the caller: a request over it is answered `429`. |
| `PASSWORD_RESET_REQUEST_IP_RATE_LIMIT_WINDOW_SECONDS` | no | `3600` | Optional window length in seconds for the per-IP request limit. |
| `PASSWORD_RESET_REQUEST_EMAIL_RATE_LIMIT_MAX` | no | `3` | Optional cap on reset mails per target address: mails allowed per window (positive integer). The address is stored only as a hash, and only an address that belongs to an active Member counts. A request over it gets the same answer as any other and sends nothing. |
| `PASSWORD_RESET_REQUEST_EMAIL_RATE_LIMIT_WINDOW_SECONDS` | no | `3600` | Optional window length in seconds for the per-address cap. |
| `PASSWORD_RESET_REQUEST_GLOBAL_RATE_LIMIT_MAX` | no | `30` | Optional cap on reset mails for the whole Workspace: mails allowed per window (positive integer). Only requests that name an active Member count, so probing unknown addresses cannot spend it. A request over it gets the same answer as any other and sends nothing. |
| `PASSWORD_RESET_REQUEST_GLOBAL_RATE_LIMIT_WINDOW_SECONDS` | no | `3600` | Optional window length in seconds for the Workspace-wide cap. |
| `PASSWORD_RESET_INSPECT_RATE_LIMIT_MAX` | no | `10` | Optional password-reset inspection throttling per deployment: attempts allowed per window (positive integer). A valid pending reset inspection clears the window. |
| `PASSWORD_RESET_INSPECT_RATE_LIMIT_WINDOW_SECONDS` | no | `900` | Optional password-reset inspection throttling window length in seconds (positive integer). |
| `PASSWORD_RESET_ACCEPT_RATE_LIMIT_MAX` | no | `10` | Optional password-reset acceptance throttling per deployment: attempts allowed per window (positive integer). A successful acceptance clears the window. |
| `PASSWORD_RESET_ACCEPT_RATE_LIMIT_WINDOW_SECONDS` | no | `900` | Optional password-reset acceptance throttling window length in seconds (positive integer). |
| `ADMIN_MEMBER_RATE_LIMIT_MAX` | no | `10` | Optional per-Admin member-mutation throttling (role/status updates and reset-link creation): attempts allowed per window (positive integer). A successful mutation clears that Admin's window. |
| `ADMIN_MEMBER_RATE_LIMIT_WINDOW_SECONDS` | no | `900` | Optional Admin member-mutation throttling window length in seconds (positive integer). |
| `ADMIN_WORKSPACE_RATE_LIMIT_MAX` | no | `10` | Optional per-Admin Workspace rename throttling: attempts allowed per window (positive integer). Every accepted rename counts; the window is not cleared on success. |
| `ADMIN_WORKSPACE_RATE_LIMIT_WINDOW_SECONDS` | no | `900` | Optional Admin Workspace rename throttling window length in seconds (positive integer). |
| `ATTACHMENT_PENDING_TTL_SECONDS` | no | `86400` | Optional pending Attachment lifetime in seconds. Unclaimed uploads expire after this period (24 hours by default); expired uploads are rejected on claim/download and removed with their local R2 objects by the Workspace DO maintenance alarm. Keep the default in production. |
| `ATTACHMENT_CLEANUP_SWEEP_SECONDS` | no | `60` | Optional Attachment maintenance sweep cadence in seconds. The DO alarm sweeps expired pending uploads on this cadence, and it is also the first delay before a failed R2 object deletion is retried (the delay doubles after each failure, up to an hour). Keep the default in production. |
| `ATTACHMENT_R2_DELETE_GRACE_SECONDS` | no | `21600` | Optional time in seconds that an R2 object stays on disk after its last reference is removed (6 hours by default), so that a backup that is still copying files finds them. A whole number from 1 to 604800 (7 days); any other value logs a `warn` line at startup and the default is used. Files waiting out the grace count toward the storage quota. Keep the default in production; the tests shorten it. The value in force is recorded in the `backup_contract` view. |
| `PUSH_NOTIFICATIONS` | no | workerd app | `true` turns on phone and desktop [push notifications](#push-notifications-in-production). Default off. Needs `compose.email.yaml` for a route out. |
| `PUSH_EXTRA_HOSTS` | no | workerd app | Extra push service hosts to accept, comma separated, as exact `host` or `host:port` values. Only for browsers that use a self-hosted push service. |
| `LINK_PREVIEWS` | no | workerd app | `true` turns on [Link previews](#link-previews-in-production). Default off. Needs `compose.email.yaml` for a route out. |
| `LINK_PREVIEW_EXTRA_HOSTS` | no | workerd app | Extra hosts whose pages Link previews may fetch, comma separated, as exact `host` or `host:port` values. For a public website on another port. Private addresses stay refused. |
| `SMTP_HOST` | no | workerd app | Optional outbound email: DNS name of a public SMTP submission server with a publicly trusted certificate. Email is on only when `SMTP_HOST` and `MAIL_FROM` are both set; one without the other, or any other `SMTP_*` value without both, makes every request, the health check included, answer `503` with code `configuration_error` and no details. The logs name the setting once. With email on, invites are emailed, an Admin can resend one, and the Workspace page can send a test email to the Admin's own address. |
| `SMTP_PORT` | no | workerd app | Submission port. Defaults to `587` for `starttls` and `465` for `tls`. Port `465` with `starttls`, or `587` with `tls`, is a startup error. |
| `SMTP_SECURITY` | no | workerd app | `starttls` (default) or `tls` (implicit TLS). There is no plaintext mode. |
| `SMTP_USERNAME`, `SMTP_PASSWORD` | no | workerd app | SMTP credentials. Set both or neither. They never appear in logs or API responses. Double-quote `SMTP_PASSWORD` in the env file (`SMTP_PASSWORD="p#ss word"`): workerd cuts an unquoted value at `#` and trims surrounding spaces, so the server would reject the shortened password with a 535. Write each `$` as `\$` inside the quotes; see the `$` note above. The password cannot contain `"`, or a backslash before `n`, `"`, or `$` (measured rules in `env/production.env.example`). |
| `MAIL_FROM` | no | workerd app | Sender, as `ops@example.com` or `Confab <ops@example.com>`. Double-quote it when it has a display name (`MAIL_FROM="Confab <ops@example.com>"`). |

Compose-level variables. Put the two bind settings in `env/production.env`: your own `docker
compose` reads them through `.env`, the scripts read them through `--env-file`, and a restore
brings them back with the snapshot. workerd gets them too and ignores them. A value exported in
the shell takes precedence over the file, for that shell only.

| Variable | Default | Where | Meaning |
| --- | --- | --- | --- |
| `CONFAB_ENV_FILE` | `./env/production.env` | shell | Path to the env file mounted into workerd. Point `.env` (or `--env-file`) at the same file so Caddy gets its two values. The env file may set it only to its own absolute path; the restore refuses any other value, because it changes which file workerd mounts |
| `CONFAB_HTTP_BIND` | `0.0.0.0` | `env/production.env` | Host address for published port 80 |
| `CONFAB_HTTPS_BIND` | `0.0.0.0` | `env/production.env` | Host address for published ports 443/tcp and 443/udp |
| `CONFAB_WORKERD_MEMORY` | `2g` | `env/production.env` | The most memory workerd may use, as a number with `m` or `g`. See [Memory and process limits](#memory-and-process-limits) |
| `CONFAB_CADDY_MEMORY` | `1g` | `env/production.env` | The same for Caddy |

The bind-mounted `env/production.env` and `docker/Caddyfile` must be readable by the containers.
Give `env/production.env` mode `0640`, group `65532`, and as owner the account that runs the
backup and restore scripts (`sudo chown "$(id -un)":65532 env/production.env && chmod 640
env/production.env`). `workerd` (UID/GID `65532`) then reads it through its group, nobody else can,
and that account can read it for a backup and edit it without `sudo`. Caddy never reads the file.
Give `docker/Caddyfile` mode `0644`: Caddy runs as UID/GID `65533`, which owns nothing in the checkout. A `permission denied` startup error means the file mode or
group ownership is too restrictive.

### First-run setup in production

On a fresh `/data` volume, workerd logs a `first-run setup required` JSON event to stdout with
`setupUrl` (built from `APP_URL`) and the one-time `setupToken`; the token hash is stored in SQLite
and the raw token is logged only while setup is still required. Open `APP_URL/setup`, paste the
token, and create the Workspace and first Admin there. Restarting workerd before setup completes
rotates the token and invalidates the previous one; once the Workspace exists, setup closes and no
token is logged. Complete setup before exposing a fresh deployment publicly, and prefer reading the
token from the host's `docker compose logs workerd` output rather than sharing logs.

### Sign-in, sessions, and profile in production

After setup, Users sign in at `APP_URL/signin` with their email and password. A successful sign-in
starts a fresh server-side session carried in the session cookie (`__Host-confab_session` on HTTPS deployments, `confab_session` on plain HTTP): `HttpOnly`,
`SameSite=Lax`, `Path=/`, `Max-Age=2592000`, and `Secure` by default in production (see
`SESSION_COOKIE_SECURE` above). Sessions last 30 rolling days from the latest authenticated request, and at
most 90 days from sign-in; an authenticated request (any protected HTTP route or `/ws` upgrade) rolls
the server-side `last_used_at` and expiry forward, at most once an hour and never past the 90 days, which go on through a password change. The browser cookie itself is re-issued/refreshed only by
setup completion, sign-in, invite acceptance, password change, and `GET`/`PATCH /api/auth/me`; the
SPA calls `GET /api/auth/me` on load and on realtime reconnect, so an active browser session keeps a
fresh cookie (30 days, or what is left of the 90) without re-issuing it on every API response. Logout clears the cookie, and
sign-in/invite acceptance replace it with the new session. The raw session token exists only in the
cookie, and only its SHA-256 hash is stored.

- **Sign-out:** `POST /api/auth/logout` revokes the current session, clears the cookie, and makes that
  token unusable immediately. Other sessions for the same User on other devices are unaffected.
- **Profile:** the shell header opens a profile surface where a User can edit their display name
  (1–80 characters) and change their password. Handle and email are fixed and have no edit path.
  Changing the password verifies the current password, installs a new salted PBKDF2 hash, revokes
  the User's other sessions immediately, and retains the current session.
- **Protection:** sign-in, sign-out, profile updates, and password changes are same-origin only and
  require an `Origin` exactly matching `APP_URL` (missing or cross-origin requests receive
  `403 origin_not_allowed`, and no CORS headers are ever sent). Sign-in and password-change endpoints
  are throttled with the fixed-window settings above. Wrong passwords, unknown emails, and
  deactivated Memberships all share one generic sign-in error without revealing which part failed,
  and unknown emails perform the same password-derivation work; a wrong current password is
  rejected without changing credentials or revoking sessions.
- **Sessions on deactivation/reset:** the same server-side session records are revoked immediately
  inside the same Workspace DO transaction when a Membership is deactivated or a password reset is
  accepted (see "Password resets in production" below). Deactivated Members
  cannot sign in or use existing sessions.

`GET /api/health` does not require a session. All Workspace data, profile, and auth endpoints other
than sign-in and the public setup/invite/reset inspection paths require an active session.

### Two-factor sign-in in production

A Member can turn on two-factor sign-in in their profile, on the **Password** tab. Signing in then also
needs a code from an authenticator app, or one of ten recovery codes that Confab shows once. Nothing
has to be set up on the server, but its clock must be right: a code that is more than about 30 seconds
off is refused. Keep NTP on.

A password reset does not turn it off, and an Admin can't. Each backup contains the authenticator
keys, so protect backups like the live database
([ADR-0014](adr/0014-two-factor-sign-in.md)).

### Turning off someone's two-factor sign-in

Only for a Member who lost both their authenticator app and their recovery codes.

1. Make sure that it is really them, in person or on a call. An email or a message in Confab is not
   enough: someone who stole the account would ask the same way.
2. Set their Handle in `env/production.env`: `TURN_OFF_TWO_FACTOR_FOR=ada`. One Handle, with or without
   the `@`. The Members screen shows it.
3. Restart `workerd`: `docker compose up -d --force-recreate workerd`.
4. Check the result: `docker compose logs workerd | grep TURN_OFF_TWO_FACTOR_FOR`.

   | The log says | Meaning |
   | --- | --- |
   | `two-factor sign-in was turned off for the Member in ...` | Done. Every device where they are signed in is told. |
   | `... matches no Member's Handle` | A typo. Nothing changed, and Confab runs normally. Correct it and restart. |
   | `... names a Member whose two-factor sign-in is not on` | Nothing to turn off. Check that it is the right person. |
   | `... was already used and does nothing now` | The setting was left in place. Remove it. |

5. Remove the setting. The Member signs in with their password, and can turn two-factor sign-in on again.

It works once. If you leave it in place, later restarts do nothing, even after the Member turned
two-factor sign-in on again. To use it for the same Member a second time, start `workerd` once without
the setting first.

### Invitations in production

Without email settings Admins invite people out of band; with `SMTP_HOST` and `MAIL_FROM` set the
invite is also emailed. A signed-in Admin opens
`APP_URL/admin/invites` (the `Invites` link under Administration in the shell) and creates an invite
for an email address. Creating an invite returns a one-time link built from `APP_URL`:

```text
https://chat.example.com/invite#inv_<raw token>
```

The raw token is returned only in that creation response, in the URL **fragment**; only its
SHA-256 hash is stored in the Workspace SQLite database, and the Admin invite list never returns raw
tokens, token hashes, or links. Copy the link and deliver it out of band. Each invite is bound to one
normalized email, is single-use, expires 7 days after creation, and can be revoked while pending.
An email that already belongs to a User (active or deactivated) cannot be invited; the Admin can
also revoke a pending invite from the same screen.

- **Invitee flow:** opening `APP_URL/invite#<token>` loads the public SPA route. The page reads the
  raw token from the fragment, clears it from the address bar, and sends it only in the
  `POST /api/invites/inspect` request body. For a valid pending invite it shows the bound email and
  Workspace name, then collects Handle, display name, and password. `POST /api/invites/accept`
  creates the User with the invite's email, an active Member Membership, and membership in
  `#general`, consumes the invite, and signs the new Member in with a fresh session cookie.
- **Email binding and conflicts:** the invitee cannot supply or change the email; a request that
  includes one is rejected with `422 validation_failed` and `fields.email`. Handle uniqueness and
  email uniqueness are rechecked atomically inside the acceptance transaction; conflicts return
  `409 handle_taken`/`email_taken`, and concurrent acceptances resolve to one winner. Handle and
  email remain reserved after account creation and are never reused.
- **Unavailable links:** unknown, malformed, used, revoked, and expired tokens all produce the same
  generic `404 invite_unavailable` for inspection and acceptance, revealing no email or Workspace.
  The invite page shows a single generic “Invite unavailable” state with no bound email or
  Workspace name. There is no self-signup path outside a valid pending invite.
- **Routing and token privacy:** `/invite` and `/admin/invites` are client-side SPA paths served by
  workerd's single-page-application fallback; Worker-first routing remains `/api`, `/api/*`, `/ws`,
  `/ws/*`, and `/assets/*`. Invite tokens are accepted only in POST JSON bodies, never in API paths
  or query strings. Because links put the token in the fragment, browsers never send it to Caddy or
  workerd, so it does not appear in Caddy access-log URIs; request bodies are never logged either.
  A token in a query string is ignored (and query strings are dropped from logs), and `GET` on the
  invite API routes returns `405`.
- **Protection and throttling:** inspection, acceptance, and Admin create/revoke require an `Origin`
  exactly matching `APP_URL`; missing or cross-origin requests receive `403 origin_not_allowed`
  before authentication, throttling, or state changes. Inspection and acceptance are throttled
  per deployment, and Admin create/revoke per Admin, using the `*_RATE_LIMIT_*` settings above;
  exhausted windows return `429 rate_limited` with `Retry-After`, and rejected origins and invalid
  payloads do not consume attempts. Successful inspection/acceptance and successful Admin
  create/revoke clear the relevant window.
- **Acceptance session:** the new Member receives the same session cookie (`__Host-confab_session` on HTTPS, `confab_session` on plain HTTP)
  (`HttpOnly`, `SameSite=Lax`, `Secure` in production, 30 rolling days, 90 at most); any session presented on
  the accepting request is rotated out and any WebSocket authenticated by it is closed with
  `session.revoked`/`4001 session_revoked` (a presented cookie matching no active session closes
  nothing). A successful acceptance returns `201` with the standard session response, with role
  `member` and `capabilities.manageInvites`/`manageMembers`/`manageWorkspace` false.

### Members, roles, and Workspace settings in production

Admins administer Memberships and the Workspace from the `Members`, `Invites`, and `Workspace`
links under **Administration** in the shell; Members never see that section and the API rejects
non-Admins with `403 forbidden`.

- **Members screen:** `APP_URL/admin/members` lists every Member (active and deactivated) with
  Avatar, display name, Handle, email, role, status, joined/updated timestamps, and latest
  password-reset status. Emails are visible only on this Admin surface; picker responses never
  include them. A pending-invitations summary links to the Invitations screen. Non-Admins are
  redirected to `/` and cannot call the Admin API.
- **Roles:** an Admin can promote a Member to Admin or demote an Admin to Member. Changes take
  effect immediately: the next request re-reads the Membership, so a promoted Member's existing
  session can use Admin endpoints and a demoted Admin's next Admin request is rejected. The final
  active Admin cannot be demoted or deactivated; the server returns `409 last_admin`, and the
  Members screen shows the error plus a hint on that row. Promote another active Member first.
- **Deactivation and reactivation:** deactivating a Membership revokes all of that User's sessions
  and any pending password-reset link in the same transaction, blocks sign-in with the generic
  credential error, and removes the Member from picker results. The User, Membership row, authored
  Messages, and attribution are preserved; email and Handle remain reserved forever. Reactivation
  restores sign-in and access, ensures `#general` membership, and requires a fresh sign-in (old
  sessions stay revoked).
- **Workspace rename:** `APP_URL/admin/workspace` renames the single Workspace (1–80 characters).
  The change is validated, persisted, and reflected immediately in the Admin's shell header and
  current session, and in every later session/Workspace read for all Members, including across
  restarts. The Workspace ID, creation time, Channels, and history are unchanged.
- **Member picker and privacy:** the reusable accessible Member picker (`GET /api/members`)
  searches active Members by display name or Handle, shows Avatars and Handles, and never returns
  emails, roles, statuses, or timestamps. It is used on the Members screen to choose who receives a
  reset link and in Channel details to add Members, and is available for later DM and Mention
  flows. There is no browsable member directory or rich profile.
- **Protection and throttling:** Member updates and reset-link creation require an active Admin
  and an `Origin` exactly matching `APP_URL`, and share a per-Admin throttle
  (`ADMIN_MEMBER_RATE_LIMIT_*`, default 10 attempts per 900 seconds, cleared on success). Workspace
  renames require an active Admin and matching `Origin` and use a separate per-Admin throttle
  (`ADMIN_WORKSPACE_RATE_LIMIT_*`, default 10 per 900 seconds); every accepted rename counts
  against the window and it is not cleared on success. Rejected origins and validation errors
  consume no attempts; exhausted windows return `429 rate_limited` with `Retry-After`.

### Channels and Channel membership in production

Every active Member can browse public Channels, create public or private Channels, join and leave
public Channels, and manage membership of Channels they belong to. `#general` is fixed, public,
automatically shared by every active Member, and cannot be joined, left, or otherwise changed
through membership actions. Any member of another Channel can rename, archive, and restore it. Channels
have no delete, owner, or Channel-role controls. Messages and the timeline/composer are described in
[Channel Messages in production](#messages-and-the-channel-timeline-in-production).

- **Directory and creation:** `/channels` is the public Channel directory reached from
  `Browse channels` in the sidebar. `GET /api/channels` lists public Channels only (including
  `#general`, first) with per-Member joined state; private Channels never appear. Any active Member
  can create a Channel there with a unique lowercase slug (1–50 letters, digits, or hyphens;
  `general` reserved; trimmed and lowercased) and Public or Private visibility. The creator is
  auto-joined, visibility is immutable, and unsupported controls are rejected.
  Duplicate slugs return `409 slug_taken`; invalid/reserved input returns per-field `422` errors.
- **Joining and leaving public Channels:** a public Channel the Member has not joined shows a
  `Join #slug` affordance in the directory and on `/channels/:slug` instead of Members or
  contents. Joining and leaving are idempotent and take effect immediately; leaving removes access
  without deleting the User or any Messages. `#general` join/leave returns
  `403 general_channel_fixed`.
- **Channel members:** joined Channel views show a Members section. Any Channel member can add an
  active Member (deactivated Members are rejected with `409 member_not_active`) and remove a
  Member, including themselves. Removed Members lose access immediately: their sidebar drops the
  Channel on reload/next fetch, and their next request for Channel contents or Members receives
  `403 channel_member_required` for a public Channel or `404 channel_not_found` for a private
  Channel. `#general` lists active Members read-only with no add or remove controls.
- **Private Channels and Admin boundaries:** a private Channel is visible only to its members:
  non-members, including Admins, get `404 channel_not_found` for member, join, leave, and future
  content endpoints, byte-identical to an unknown Channel id, and never see it in the directory or
  their sidebar. Admins have no override: an Admin must join a public Channel or be added to a
  private Channel like any Member, and loses access immediately when removed. Channel member lists
  never include emails. Deactivated Members disappear from member lists and lose access; their
  Channel memberships are retained and restored on reactivation.
- **Sidebar:** the sidebar lists the Member's joined Channels (including `#general` and joined
  private Channels) from `GET /api/conversations`, updated immediately after create, join, leave,
  self-removal, successful Message sends, and live `conversation.updated`/`read-state.updated`
  events. The Conversations response carries `lastActivityAt` from the newest root Message (or
  `null` while empty), the derived `unreadCount` (root Messages after the Member's Conversation read
  position excluding own Messages and Tombstones; see
  [Read state and unread counts in production](#read-state-and-unread-counts-in-production)), and
  derived `unreadMentionCount` (root Mentions after the Conversation read position plus Reply
  Mentions after their Thread participant read position, excluding Tombstones). The same response lists the Member's
  existing DMs after joined Channels, newest-activity-first, with email-free counterpart display
  data (`dm.counterpart`); see [Direct messages in production](#direct-messages-in-production).
  Channel ordering stays `#general` first then slugs A–Z. When another Member removes a user, the
  removed Member's sidebar drops the Channel and an open Channel view moves to its join affordance
  (public) or generic denied state (private) live from `conversation.updated`; reload and the next
  fetch remain authoritative if an event is missed. Creation, joins, adds, leaves, and removals
  update the affected Member's sidebar live the same way.
- **Routing and protection:** `/channels` and `/channels/:slug` are client-side SPA paths served by
  workerd's single-page-application fallback; `#general` remains at `/`. The DM routes `/dm/new` and
  `/dm/:conversationId` use the same fallback and Worker-first boundaries. Channel creation,
  join/leave, and member add/remove require an `Origin` exactly matching `APP_URL`; Message and DM
  sends require it too. Unauthenticated and deactivated callers receive `401`. Every endpoint that
  changes something is throttled per Member; `README.md` lists the settings.

### Messages and the Channel timeline in production

Every active Channel member can send root Messages and read retained history from the Channel view;
Messages deliver live over the authenticated `/ws` stream described in
[Realtime WebSocket delivery in production](#realtime-websocket-delivery-in-production). Threads
and Replies are delivered in ticket 11 (see [Threads and Replies in production](#threads-and-replies-in-production));
edits, deletes/Tombstones, and public-Channel Admin moderation are delivered in ticket 12; Unicode
emoji Reactions on roots and Replies are delivered in ticket 14, Attachments on root Messages,
Replies, and DMs are delivered in ticket 13 (see
[Attachments and local R2 in production](#attachments-and-local-r2-in-production)), read
state/unread counts are delivered in ticket 15 (see
[Read state and unread counts in production](#read-state-and-unread-counts-in-production)), and
safe Markdown formatting plus structured direct Mentions are delivered in ticket 16 (see
[Formatting and mentions in production](#formatting-and-mentions-in-production)), and the
Mentions view, unread Mention counts, and mention-based Thread participation are delivered in
ticket 17 (see [Mentions in production](#mentions-in-production)).
The same Message rules, DTO, pagination, idempotency, and shared timeline/composer
apply to DMs delivered in ticket 09 (see
[Direct messages in production](#direct-messages-in-production)). Migration 5 adds the `messages`
table and triggers, migration 7 adds `messages.thread_version`, migration 8 adds Attachment
metadata and pending cleanup, migration 9 adds `messages.reactions_version` and the
`message_reactions` table, migration 10 adds Conversation read positions and Thread participation,
migration 11 adds the `message_mentions` table, and migration 12 adds the Mention ordering index
and mention-created Thread-participant backfill; all run automatically when the Workspace DO
starts on upgrade and are safe on an existing data directory.

- **Sending and idempotency:** `POST /api/conversations/:conversationId/messages` requires an active
  session, a same-origin `Origin`, and Channel membership, and accepts `{ "body", "clientMessageId" }`
  only. Bodies must be non-empty text of at most 10,000 Unicode code points; `clientMessageId` is a
  1–128 character client-generated key (`[A-Za-z0-9._:-]`). The Workspace DO transaction re-checks
  access, assigns the next per-Conversation `sequence`, inserts the Message atomically, and
  resolves/stores structured Mentions from the body for active Members with Conversation access,
  returning `201 { "message": Message }` with empty derived `thread` metadata, the resolved
  `mentions`, and any claimed Attachments. Retrying the same key
  and compatible payload returns the original Message with `200` and its current Thread metadata,
  and consumes no new sequence; reusing a key for a different
  Conversation, body, or root returns `409 client_message_id_conflict`. Concurrent sends serialize in the
  DO, so identical retries create one Message and conflicting payloads have one winner. Bodies and
  client keys are never logged or echoed in errors. The endpoint accepts up to 128 KiB of JSON so a
  fully escaped 10,000-code-point body parses; larger bodies are `413 payload_too_large`.
- **History and access:** `GET /api/conversations/:conversationId/messages` returns root Messages
  only, newest-first as `{ "messages": [Message], "nextCursor": "<sequence>" | null, "latestSequence": number }`; `limit` defaults
  to 50 and caps at 100, and `before=<nextCursor>` pages older Messages by stable sequence with no
  gaps or duplicates. Message authors use the email-free `{ id, handle, displayName, avatar }`
  shape, and each root includes `rootMessageId: null`, derived `thread` (`replyCount`, `lastReplyAt`,
  `lastReplyAuthor`, `version`), `mentions` (structured direct Mentions ordered by Handle; email-free
  `{ id, handle, displayName, avatar }` references), `editedAt`, and `deletedAt`. Tombstoned roots
  stay in place with `body: ""`, `deletedAt` set, and `mentions: []`. Replies never
  appear in this list or affect root ordering; `latestSequence` is the shared Conversation sequence
  counter (Replies consume it) for client gap detection. Public non-members receive
  `403 channel_member_required`; unknown Conversations and private Channels to non-members return
  byte-identical `404 channel_not_found`; DMs to non-participants return that same response and
  Admins have no override. Leaving or being removed drops
  access immediately while Messages remain for remaining Members and for a rejoin; deactivating an
  author blocks their session and sends (`401`) while their Messages stay readable with attribution.
  `#general` is readable and writable by every active Member.
- **Editing, deleting, and moderation:** `PATCH /api/messages/:messageId` (author with current
  Conversation access only; `Origin` required) accepts exactly `{ "body" }` with the same
  non-empty, 10,000-code-point rule as a send, overwrites `body`, sets `editedAt`, keeps no
  revision history, preserves id/sequence/author/Conversation/Thread relation/`createdAt`, and
  returns `200 { "message": Message, "rootThread": ThreadSummary | null }`. The same transaction
  reconciles structured Mention rows from the edited body against current Conversation access
  (adding, removing, replacing, or clearing them). Non-authors including
  Admins get `403 not_message_author`; Tombstones get `409 message_deleted`; an author who lost
  access gets `403 channel_member_required`/`404 channel_not_found`; unknown Messages are
  `404 message_not_found`. `DELETE /api/messages/:messageId` (author with current access, or an
  active Admin for any public-Channel Message whether or not the Admin joined) creates a
  content-free Tombstone in place (`body: ""`, `deletedAt` set, identity/sequence/Thread position
  and existing Replies preserved) and returns `200 { "message": Tombstone, "rootThread":
  ThreadSummary | null }`. Admins have no private-Channel or DM override; in private Channels and
  DMs only the author may delete, and an Admin who is a member/participant gets
  `403 not_message_author` for someone else's Message. Non-member Admins get the byte-identical
  `404 channel_not_found`. A second delete, an edit of a Tombstone, and a new Reply to a Tombstoned
  root are `409 message_deleted` no-ops with no event; a successful edit/delete fans out
  `message.updated`/`message.deleted` to current Conversation members only. Message bodies are
  never logged or echoed in errors. `PATCH`/`DELETE` requests log only safe method/path/status
  metadata. `src/worker/domain/message-relations.ts` is the single hook where ticket 13 removes
  Attachment metadata and queues R2 cleanup, ticket 14 clears Reaction rows, and ticket 16 clears
  (on Tombstone) or reconciles (on edit) structured Mention rows inside the same transaction;
  ticket 17 also creates/releases mention-based Thread participation and records the added/removed
  Mentioned Users there for targeted live read-state updates.
- **Timeline and composer:** joined Channel views show chronological history with author Avatar,
  display name, `@handle`, timestamp, body rendered through the safe Markdown subset with
  structured mention chips (or a content-free Tombstone placeholder), edited marker, and state,
  plus `Load older messages` for cursor pagination and loading/empty/error/`Try again` states. The composer validates non-empty
  text and the 10,000-code-point limit inline, appends an optimistic `Sending…` Message with a
  generated idempotency key while disabling the composer, reconciles to the canonical Message and
  `Sent` on success, and marks failures `Failed to send` with a `Retry` that reuses the same key and
  never duplicates. Sends refresh Conversation summaries so sidebar last-activity times update;
  `401` returns to sign-in and `403`/`404` refreshes Conversations toward the join affordance or
  generic unavailable state. Roots show `Reply` and reply-count buttons plus last-reply metadata,
  which open the inline Thread panel. Incoming `message.created` events reconcile roots into the
  timeline without duplicating optimistic or fetched Messages; `message.updated`/`message.deleted`
  reconcile edited roots and root Tombstones in place; Reply events update root Thread metadata by
  `version` and stay out of the main timeline. Gap detection uses the observed
  Conversation sequence frontier (`latestSequence` plus every observed event, roots and Replies
  alike), so non-contiguous root sequences never false-positive; a real gap or reconnect re-fetches
  the newest page. Author-only inline `Edit`/`Delete` controls (Admins also get `Delete` on public
  Channel Messages, never `Edit`) support client validation, Save/Cancel, edited markers with
  timestamp/title, inline delete confirmation, and content-free inert Tombstones. A Tombstoned
  root keeps its Thread reachable (`View thread` when no live Replies remain) but offers no
  Reply/Edit/Delete/Reaction actions. The shared composer adds `Attach files` with per-file upload
  progress, Retry/Remove, and client-side 10-file/25 MB/empty validation, and Messages render
  inline safe-raster previews and download cards (see
  [Attachments and local R2 in production](#attachments-and-local-r2-in-production)); live
  Messages also render a Reaction bar with emoji-grouped counts, accessible who-reacted names, an
  own-Reaction toggle, and a built-in Unicode emoji picker with grid plus any-emoji free entry (see
  [Reactions in production](#reactions-in-production)). Ticket 15 adds sidebar unread badges
  and root `1 unread reply`/`N unread replies` indicators for
  Thread participants; an open, visible Conversation advances the Member's read position to the
  newest loaded root Message, and opening a Thread marks its Replies read; see
  [Read state and unread counts in production](#read-state-and-unread-counts-in-production). The
  composer also offers accessible Handle autocomplete for active Members with Conversation access,
  and Markdown bodies render chips from structured Mentions; see
  [Formatting and mentions in production](#formatting-and-mentions-in-production). Ticket 17 adds
  per-Conversation mention-count badges, the Mentions navigation indicator, and the `/mentions`
  view; see [Mentions in production](#mentions-in-production).

### Threads and Replies in production

Any root Message in a Channel or DM can root a single-level Thread. Replies are normal Messages with
`rootMessageId` set; a Reply cannot be replied to, and a Reply ID or a root from another
Conversation is rejected like an unknown root. Ticket 11 reuses migration 5's
`messages.root_message_id` column, timeline index (`messages_timeline_covering_idx` since migration 17), and root-reference/immutable
triggers, so it adds no migration, env binding, or persistence; ticket 12 adds migration 7
(`messages.thread_version`) for versioned Thread metadata, ticket 13 adds migration 8
(`attachments` and `attachment_cleanup`) for Attachments, ticket 14 adds migration 9
(`messages.reactions_version` and `message_reactions`) for Reactions, ticket 15 adds migration
10 (`conversation_read_positions` and `thread_participants`) for read state and Thread
participation, ticket 16 adds migration 11 (`message_mentions`) for structured Mentions, and
ticket 17 adds migration 12 (`message_mentions_user_created_idx` and the mention-created
Thread-participant backfill), so the next migration number was 13 then (Migrations 13 to 38 are listed under [Schema migrations](#schema-migrations)). Replies claim 0–10 pending Attachments atomically with the Reply and
may be Attachment-only, with the same ownership, limit, idempotency, and Tombstone rules as root
Messages, and each Reply resolves and carries its own structured `mentions` with the same
active-Member/Conversation-access rules as roots (see
[Formatting and mentions in production](#formatting-and-mentions-in-production)).
Root Mentions and Reply Mentions also create Thread participation for the mentioned Members
immediately before the mentioning Message (reconciled atomically on edits and Tombstones); see
[Mentions in production](#mentions-in-production).
Roots and Replies share the per-Conversation sequence, so sequences are not contiguous; ordering
is always by sequence.

- **Reading a Thread:** `GET /api/conversations/:conversationId/threads/:rootMessageId` requires an
  active Conversation member (Channel member or DM participant). Access outcomes match Message
  reads: public non-members get `403 channel_member_required`, while unknown Conversations, private
  Channels to non-members, and DMs to non-participants (including non-member Admins) get the
  byte-identical `404 channel_not_found`; Admins have no override. The root must be a root Message
  in the addressed Conversation; an unknown root, a Reply ID, and a root from another Conversation
  all return the same `404 thread_not_found`. The response is `{ "root": Message, "replies":
  [Message], "nextCursor": "<sequence>" | null, "replyCount": number, "latestSequence": number }`;
  `root` carries current `thread` metadata (`replyCount`, `lastReplyAt`, `lastReplyAuthor`,
  `version`), `replies` is newest-first (older pages via `before=<nextCursor>`, default 50, cap
  100), each Reply has `rootMessageId` set and `thread: null`, and no emails are included.
  `replyCount` counts non-Tombstone Replies; Tombstoned Replies stay in `replies` as content-free
  placeholders in sequence order, and a Tombstoned root stays readable with its Replies.
- **Sending a Reply:** `POST /api/conversations/:conversationId/threads/:rootMessageId/replies`
  requires a same-origin `Origin` and Conversation membership and accepts `{ "body",
  "clientMessageId", "attachmentIds" }` with root-Message rules (text of at most 10,000 Unicode
  code points and empty/whitespace only with at least one Attachment, 1–128 character key, ordered
  0–10 pending Attachment IDs; a body `rootMessageId` is `422`). The root must be a root
  Message in this Conversation (`404 thread_not_found` otherwise). A Tombstoned root rejects new
  Replies with `409 message_deleted`; a compatible retry of a Reply that already exists still
  returns that Reply. Attachment claim failures return the same `422 validation_failed`
  `fields.attachmentIds` errors as root sends and commit nothing. The DO transaction validates and
  claims Attachments with the Reply, assigns the next shared sequence, stores the Reply, and
  advances the root's `thread.version` atomically, returning `201 { "message": Reply,
  "thread": ThreadSummary }`; a compatible retry (including the ordered Attachment list) returns
  the original Reply with `200` and the root's current Thread summary; reusing a key for another
  Conversation, body, root, or Attachment list returns `409 client_message_id_conflict`. Reply
  bodies and client keys are never logged or echoed.
- **Root metadata and activity:** every root Message (main timeline, Thread root, root/DM send
  responses, DM responses, edit/delete responses, and realtime events) carries `thread: {
  replyCount, lastReplyAt, lastReplyAuthor, version }` derived from non-Tombstone Replies
  (`{ 0, null, null, version }` when none; after every Reply is deleted the version remains
  non-zero); Replies carry `thread: null`. Deleting a Reply can lower `replyCount` and move
  last-reply metadata backwards, so `version` (stored in `messages.thread_version`, migration 7)
  increments on every Reply creation and deletion and clients merge summaries by the higher
  version. A Tombstoned root keeps its Thread and reports the live summary of its non-Tombstone
  Replies. Replies and edits/deletes do not change Conversation `lastActivityAt` and never reorder
  DMs or Channels; sidebar activity remains root-Message activity, and a root Tombstone keeps its
  place and timestamp.
- **Realtime and reconnect:** Reply `message.created`, `message.updated`, and `message.deleted`
  events carry the canonical Message plus the root's current/updated `rootThread` summary; they
  are delivered only to sockets with current Conversation access (including the sender's tabs),
  update the main timeline's root counts/last-reply metadata and any open Thread panel by version,
  and are not re-emitted on idempotent replay or rejected edits/deletes. Deleting a root emits
  `message.deleted` with `rootThread: null` and the current summary on `message.thread`. Reconnect
  re-fetches the newest root page and the open Thread's newest page; a detected Conversation
  sequence gap triggers a resync newest-page fetch. See
  [Realtime WebSocket delivery in production](#realtime-websocket-delivery-in-production).
- **Thread panel UI:** clicking a root's `Reply` or reply-count button opens an inline `Thread`
  region beside the Conversation in both Channel and DM views. It shows the root, the live reply
  count, chronological Replies with Avatar/author/Handle/timestamp/body or Tombstone
  placeholder/state, `Load older replies` cursor pagination with loading/error/retry states,
  empty/initial-loading/error states, and a `Reply text` composer with `Send reply` and the same
  Attachment picker, progress, Retry/Remove, inline previews, and download cards as the main
  composer. Replies are optimistic with same-key `Retry` and reconcile by Message ID/client key;
  authors can edit or
  delete their own Replies (public-Channel Admins may delete any Reply), and a deleted Reply
  stays as a content-free placeholder while root counts/last-reply metadata update from the
  versioned summary. Deleting the root keeps Replies readable and replaces the Reply composer
  with a closed-Replies note; panel roots and Replies have no `Reply` action, and `Close thread`
  returns to the Conversation. `401` returns to sign-in; `403`/`404` refresh Conversations toward
  join/denied/unavailable. No Threads inbox or follow exists; unread Reply indicators for Thread
  participants (including mention-created participants) and `Reply` Mention deep links are
  described under [Read state and unread counts in production](#read-state-and-unread-counts-in-production)
  and [Mentions in production](#mentions-in-production). Panel roots and Replies render the same Reaction bar as the main timeline (counts, who
  reacted, own toggle, built-in Unicode picker with grid plus any-emoji entry), with live
  `reaction.updated` updates for the
  panel's root and Replies; see [Reactions in production](#reactions-in-production). They also
  render the safe Markdown subset and structured mention chips, and the Reply composer offers the
  same Handle autocomplete as the main composer; see
  [Formatting and mentions in production](#formatting-and-mentions-in-production).

### Read state and unread counts in production

Ticket 15 adds server-side read positions and derived unread counts for Channels, DMs, and
Threads; ticket 17 adds derived unread Mention counts, the Mentions view, and mention-based
Thread participation. Unread is computed from sequences, read positions, authorship, Tombstone
state, and Mention rows; no mutable unread counter is stored. Migration 10 adds
`conversation_read_positions` (per User and
Conversation, monotonic and capped at `conversations.last_sequence`) and `thread_participants`
(per Thread root and User, with `source`, `read_sequence`, and monotonic/Thread-capped triggers),
plus indexes and a backfill for existing Channel memberships, existing DM participants, and
existing Thread root/Reply authors; migration 12 adds the Mention ordering index and backfills
mention-created participants from existing T16 Mention rows at the earliest mentioning Message
(skipping Tombstones and preserving existing positions). Both run automatically when the Workspace
DO starts on upgrade and are safe on an existing data directory. No env binding is added.

- **Rules:** Conversation unread counts root Messages after the Member's read position excluding
  their own Messages and Tombstones; Replies never contribute. Joining or being added to a Channel,
  Channel creation auto-join, `#general` auto-join (setup/invite acceptance), and rejoining after
  leaving initialize the position at the newest sequence so prior history is visible but not
  Unread; idempotent joins/adds of existing memberships never reset an advanced position. A newly
  created DM initializes its creator at the first Message and leaves the recipient unread; later
  sends never auto-advance either participant. Deactivation preserves positions; reactivation
  ensures `#general` membership without reinitializing an existing position (so Messages that
  arrived while deactivated stay Unread). Thread participants are root authors (at the root) and
  Reply authors (at their own Reply; earlier Replies are not newly Unread and later Replies are;
  existing participants keep their position and are never moved backward), plus Members mentioned
  in a Thread root or Reply (root mention at root − 1; Reply mention at reply − 1), who become
  participants immediately before the mentioning Message so it and later Replies are Unread while
  earlier Replies are not newly Unread; edits reconcile mention-only participation and Tombstones
  release it unless the Member authored a Message there or has another remaining Mention, while
  root/Reply authors and advanced positions are preserved. Thread
  unread counts Replies of that root after the participant's Thread position excluding own Replies
  and Tombstones, never adds to Conversation unread, and is tracked only for participants;
  non-participants can read a Thread with no indicator and marking read is a no-op. Conversation
  reads do not clear Thread unread, and Thread reads clear only that Thread. Unread Mention counts
  are derived the same way: Conversation `unreadMentionCount` counts root Mentions after the
  Conversation read position plus Reply Mentions after their Thread participant read position,
  and Thread `unreadMentionCount` counts unread Reply Mentions after the Thread read position;
  Tombstones are excluded, own-authored Mentions follow the same position rules, and Mentions never
  inflate root/Reply unread counts. Reading the Conversation clears root Mentions only; reading
  the Thread clears Reply Mentions only.
- **Endpoints:** `POST /api/conversations/:conversationId/read` and `POST
  /api/conversations/:conversationId/threads/:rootMessageId/read` require an active session, a
  same-origin `Origin`, and the same Conversation/Thread access checks as other Conversation
  operations (public non-member `403 channel_member_required`; unknown/private/DM non-participant
  byte-identical `404 channel_not_found`; `404 thread_not_found` for unknown/Reply/foreign roots;
  no Admin override). The body is `{}` (advance to newest) or `{ "sequence": <non-negative safe
  integer> }`; advances are monotonic and capped at the newest Message, older submissions are safe
  `200` no-ops, and only the requesting Member's position changes. Responses are `readState` /
  `threadState` structures with no emails or Message bodies (see the README API table).
- **DTOs and realtime:** `GET /api/conversations` reports derived `unreadCount` and
  `unreadMentionCount`; root Messages on
  every surface carry viewer-specific `threadParticipant` and `unreadReplyCount` (always
  `false`/`0` on Replies); Thread responses add `threadState`; the shared versioned `ThreadSummary`
  is unchanged. `read-state.updated` events are delivered only to the affected User's sockets (all
  tabs): explicit reads notify the requester's tabs; root creation/Tombstone updates other
  Conversation members' unread/frontier; Reply creation/Tombstone updates other Thread
  participants' unread/frontier; Reply Mentions additionally update the mentioned Members'
  Conversation mention counts; edit/delete Mention changes send targeted Conversation and Thread
  states only to the Members whose Mentions changed (including a non-participant Thread state for
  released mention-created participants); and a Thread read that clears Reply Mention unread
  carries both the Thread state and updated Conversation state in one event. Authors are excluded
  (except a self-Mention affecting their own state), non-members and other Users receive nothing,
  and no Message bodies, emails, or another Member's mention counts appear in the payload. Events are best-effort
  with no replay; clients order them by `(latestSequence, readSequence)` so stale events never
  regress newer state, and reconnect re-fetches authoritative summaries, timelines, and Thread
  state. `message.created`, `message.updated`, `message.deleted`, and `reaction.updated` rebuild
  the canonical Message per receiving User for viewer-specific fields.
- **Web client:** sidebar Channels and DMs show unread badges and per-Conversation mention-count
  badges (`@ N`), and the sidebar has a Mentions link with a total unread-mention indicator; root
  Messages show `1 unread reply`/`N unread replies` for participants only.
  While a Conversation or Thread panel is open and the page is visible, a debounced, monotonic
  read marker advances the read position to the newest loaded Message/Reply (on load, live
  Messages/Replies, focus, and visibility return), never marks while hidden or on another view, and
  retries on the next trigger after a failure. Marking read in one tab updates the other tabs via
  `read-state.updated`; read positions are server-side and survive reconnects and restarts.
- **Non-goals:** no mark-unread, per-Message read receipts, typing indicators, presence, Thread
  follow, or standalone Threads inbox.

### Mentions in production

Ticket 17 turns the structured Mention rows from ticket 16 into the Mentions view, per-Conversation
unread Mention counts, and mention-based Thread participation. Migration 12
(`mention_thread_participation`) adds `message_mentions_user_created_idx` on
`(mentioned_user_id, created_at DESC, message_id DESC)` and backfills `thread_participants` rows
(`source: "mention"`) for existing T16 Mention rows at the earliest mentioning Message minus one,
skipping Tombstoned Messages and never moving existing root/Reply-author or advanced positions. It
runs automatically when the Workspace DO starts on upgrade and is safe on an existing data
directory. No env bindings, containers, or configuration changes are added, and no new event type
is introduced.

- **Unread Mention counts:** `GET /api/conversations` and both read endpoints now return real
  `unreadMentionCount` values: root Mentions after the Conversation read position plus Reply
  Mentions after that Thread participant's read position, excluding Tombstones. Thread
  `unreadMentionCount` counts unread Reply Mentions after the Thread read position (root Mentions
  belong to the Conversation; non-participants get 0). Reading the Conversation clears root Mentions
  only; reading the Thread clears Reply Mentions only. Mention unread never inflates
  `unreadCount`/`unreadReplyCount`, and no Member's Mention counts are exposed to another Member.
- **Mention-based Thread participation:** a Member mentioned in a Thread root or Reply in a
  Channel or DM becomes a Thread participant initialized at `mentioningSequence - 1` (0 for an
  early root mention), so the mentioning Message and later Replies are unread while earlier
  Replies are not newly unread; existing participants keep their advanced positions. Sends,
  edits, deletions, and Tombstones create/release mention-only participants atomically in the
  Message transaction: a mention-only participant is released only when they authored no Message
  in the Thread and have no other remaining Mention there; root/Reply authors and Members with
  another Mention keep participating; re-mentioning later initializes again at the new mentioning
  Message; Tombstones carry no Mentions; deleting a root keeps its Replies and surviving
  participants.
- **API:** `GET /api/mentions` requires an active session and returns `{ "mentions": MentionItem[],
  "nextCursor": string | null }` newest-first by Mention creation time, `?limit=` defaulting to 50
  and capping at 100, and `?before=<nextCursor>` paging with a stable `(mentionedAt, messageId)`
  cursor and no gaps or duplicates. Each item carries the canonical viewer-specific `message`
  (Mentions, Attachments, Reactions with `reactedByMe`, Thread metadata), `mentionedAt`,
  `unread`, joined Channel or email-free DM `conversation` context, and Reply `thread` context
  (root ID, email-free author, single-line excerpt, Tombstone state; `null` for root Mentions).
  Only live Mentions in Conversations the acting Member can currently access appear: left/removed
  Channels, inaccessible private Channels, DMs the Member does not participate in (Admins get no
  override), Tombstoned Messages, and deleted Mentions are filtered inside the query before
  `LIMIT`. Edits reconcile Mention rows (unchanged rows keep their creation timestamp); malformed
  cursors/limits return `422 validation_failed`; responses are `no-store` and email-free.
- **Realtime:** no new event type. Existing `message.created`/`message.updated`/`message.deleted`
  events carry the reconciled `mentions` (Tombstones `[]`). `read-state.updated` delivery is
  targeted: root creation/Tombstone includes derived `unreadMentionCount` for current members;
  Reply Mentions send targeted Conversation read-state updates to the mentioned Members; Mention
  changes on edits/deletions send targeted Conversation and Thread read states only to affected
  Members (including a non-participant Thread state when a mention-created participant is
  released); a Thread read that clears Reply Mention unread carries both `conversationReadState`
  and `threadReadState` in one frame. Authors are excluded unless a self-Mention changes their own
  state, and no other Member's mention counts appear in any frame. Reconnect re-fetches
  Conversations and Mentions; no events are replayed.
- **Web UI:** `/mentions` (authenticated shell route, linked from the sidebar `Mentions` entry with
  a total unread-mention indicator) renders loading, empty, error/retry, and `Load older mentions`
  states; author Avatar/display name/Handle; `#slug` or `Direct message with <name>` context;
  `Replying in Thread` root-author/excerpt context for Replies; the Message body through the same
  safe Markdown/mention renderer; timestamps; explicit `Unread`/`Read` state with unread styling;
  Conversation links; and primary open links. Root Mentions open the Conversation
  (`/`, `/channels/:slug`, `/dm/:conversationId`); Reply Mentions open the Conversation with
  `?thread=<rootMessageId>`, which works from client navigation and fresh direct loads and opens
  the Thread panel so both read markers clear the Mention. Per-Conversation mention badges
  (`@ N`) appear in the sidebar for Channels and DMs, update live across tabs, and clear when the
  Conversation or Thread is read. Open Mentions views reload the newest page on Mention-affecting
  Message events/reactions/access loss and reconnect, apply `read-state.updated` monotonic
  read/unread transitions in place, and stay usable at mobile widths. Existing Channel, DM, Thread,
  Attachment, Reaction, edit/delete, read-state, and formatting/autocomplete flows are unchanged.
- **Tests and upgrade verification:** `test/unit/mention-view.test.ts`,
  `test/unit/mention-list-state.test.ts`, and
  `test/unit/mention-participation-migration.test.ts` cover pure Mention helpers and migration 12
  against synthetic schema-11 data; `test/integration/mention-participation.test.ts`,
  `test/integration/mentions-view.test.ts`, and `test/integration/mentions-realtime.test.ts` cover
  participation lifecycle, unread counts/read clearing, the Mentions API/authz/pagination/access
  filtering, live targeted fanout, and restart persistence; `test/browser/mentions.spec.ts` covers
  the Mentions UI, badges, links/deep links, pagination, multi-tab live updates, DM Mentions, and
  reconnect. After upgrading an existing deployment, verify `/api/health` (`storage` ok on schema
  version 12, plus `worker`/`workspace`/`files`), sign-in, an existing Mentions view with backfilled
  participation, sidebar mention counts, and
  `GET /api/mentions` over HTTPS; the production smoke continues to cover health, ingress,
  WebSocket, and restart persistence. Logs never contain Mention bodies, emails, or tokens.

### Reactions in production

Ticket 14 adds Unicode emoji Reactions to non-Tombstone Messages, including Replies, in Channels and
DMs. Migration 9 adds `messages.reactions_version` and the `message_reactions` table (keyed by
`(message_id, user_id, emoji)` with Conversation/Message/User references, indexes, live-Message and
immutable-row triggers); it runs automatically when the Workspace DO starts and is safe on an
existing data directory. No env bindings are added.

- **Emoji rule:** a Reaction emoji must be one Unicode emoji sequence (pictographic base with
  optional U+FE0F/skin-tone modifier, regional-indicator flag pair, keycap, or tag-sequence flag,
  optionally ZWJ-joined; at most 16 code points). Text, shortcodes, multiple adjacent emoji,
  surrounding whitespace, control/invisible characters, and overlong values are rejected with
  `422 validation_failed`; multi-codepoint emoji such as `❤️`, `👍🏽`, `👨‍👩‍👧‍👦`, `🏳️‍🌈`, and `🇺🇸`
  are accepted. Custom emoji, images, shortcodes, and external emoji services/libraries are absent.
  The exact code-point sequence is the key, so `❤` and `❤️` are distinct. The picker's free-entry
  field trims surrounding whitespace before applying the same rule; the API itself never trims.
- **Endpoints:** `POST /api/messages/:messageId/reactions` with exactly `{ "emoji": "…" }` adds the
  acting Member's Reaction; `DELETE /api/messages/:messageId/reactions/:emoji` (URL-encoded emoji
  path segment) removes only the acting Member's own tuple. Both require an active session, a
  same-origin `Origin`, and Conversation membership for the Message's Conversation; both return
  `200 { "message": Message }` whose `reactions` field is the acting Member's updated summary.
  Add/remove are idempotent: re-adding the same tuple or removing an absent own Reaction is a no-op
  that leaves `reactionsVersion` unchanged, and multiple distinct emoji per Member are allowed.
  Members cannot remove others' Reactions and Admins get no removal override; Admin non-members of
  a public Channel get `403 channel_member_required`, and inaccessible private Channels and DMs
  (including for Admins) return the byte-identical `404 channel_not_found`. Tombstoned Messages
  reject both endpoints with `409 message_deleted`; unknown Message IDs are `404 message_not_found`.
  Invalid emoji/body shape is `422` (never echoing the submitted value), malformed paths are
  `404 not_found`, and unsupported methods are `405` with the appropriate `Allow` header.
  Non-members cannot observe Reactions because the unchanged Conversation boundary hides the
  Conversation and its Messages. Reaction request logs carry only safe method/path/status/duration
  metadata; emoji bodies and Message content are never logged.
- **Summaries on every Message:** every Message DTO — timeline pages, Thread root and Replies,
  send/Reply/DM responses, edits, deletes, realtime events, and reconnect fetches — carries
  `reactions` and `reactionsVersion`. `reactions` groups by emoji with `count`, email-free
  `reactors` (`Display Name`/`Handle`/`Avatar`), and viewer-specific `reactedByMe`; groups sort by
  count descending then emoji code point, and reactors by reaction time then User ID so summaries
  are deterministic. Tombstones always carry `reactions: []` and keep their last
  `reactionsVersion`. `DELETE /api/messages/:messageId` clears Reaction rows inside the same
  Tombstone transaction through `removeMessageRelations`.
- **Realtime:** a changed add/remove emits `reaction.updated` with
  `{ conversationId, messageId, sequence, rootMessageId, message }` to sockets of active Members
  with current Conversation access only; `message` is rebuilt per receiving User so `reactedByMe`
  is correct for each socket, and multiple tabs of one User share the payload. No-ops emit no
  event; the Message is re-read after commit so Tombstoned Messages never emit a stale Reaction
  update; deleting a Message emits only `message.deleted` with cleared Reactions. There is no
  replay log; reconnect re-fetches recover missed Reactions. `message.updated` events also rebuild
  the canonical Message per receiving User because Reaction summaries are viewer-specific.
- **UI:** live non-Tombstone Messages in the main timeline and Thread panel render a Reaction bar
  with emoji-grouped chips (count, pressed state for the acting Member, accessible who-reacted
  names and tooltip), own-Reaction toggle (clicking someone else's chip adds the acting Member's
  Reaction, never removes theirs), and an `Add reaction` button opening a built-in Unicode picker
  (fixed bundled grid including multi-codepoint emoji, plus a labelled `Enter any emoji` field with
  an `Add` button/Enter that validates with the shared rule and shows an inline error for invalid
  input; native text; no CDN, custom emoji, images, or search; the API accepts any valid emoji).
  Choosing from the grid or free entry uses the same add/toggle path. The picker focuses its first
  emoji, closes on Escape (restoring focus) or outside click, and fits mobile viewports without
  horizontal overflow, with the free-entry field usable at mobile widths. Pending requests disable
  controls and show `Saving…`; failures show an
  inline alert with `Retry`; Tombstones and optimistic local Messages render no Reaction controls;
  `409 message_deleted` re-fetches so the Tombstone replaces the Message. Non-members never see the
  timeline or Reaction UI. See [Reactions](../README.md#reactions) in the README for the full contract.

### Formatting and mentions in production

Ticket 16 adds a safe Markdown subset and structured direct `@handle` Mentions to Messages in
Channels and DMs, on roots and Replies. Migration 11 adds `message_mentions` (see
[Formatting and structured mentions](../README.md#formatting-and-structured-mentions)); formatting
is rendered in the browser from canonical source text, so no rich-text markup is stored and no
jobs, external services, or env bindings are added. The Mentions view, unread Mention counts, and
mention-based Thread participation are delivered by ticket 17 on top of these records (see
[Mentions in production](#mentions-in-production)).

- **Rendering safety:** the browser renders bold, italic, strikethrough, inline code, fenced code
  blocks, blockquotes, and links through a bundled dependency-free parser and React renderer with
  no `dangerouslySetInnerHTML` and no external scripts or CDNs. Raw HTML-looking tags, comments,
  and declarations are shown as literal text and never interpreted; Markdown image syntax stays
  literal text; no `script`, `img`, `iframe`, `embed`, or `object` element is created from Message
  content. Links are restricted to `http:`, `https:`, and `mailto:` (trimmed, validated, and
  canonicalized for http(s)); unsafe or unsupported schemes such as `javascript:`, `data:`,
  `vbscript:`, `file:`, `blob:`, `about:`, protocol-relative, relative, and scheme-less URLs
  render as plain label text without an anchor. Rendered links use `target="_blank"` and
  `rel="noopener noreferrer nofollow"`. Malformed markup stays readable plain text, and no link
  previews, embeds, or rich-text editing exist. The SPA continues to make no third-party requests.
- **Mention rules and resolution:** only direct `@handle` tokens resolve, and only to active
  Members with current Conversation access — Channel members for Channels and the two active
  participants for DMs (self-mentions resolve for active authors with access). Unknown Handles,
  deactivated Members, non-members, and non-participants never become Mentions and stay plain text.
  `@channel`/`@everyone` and `@here` alert a whole Channel since Migration 33, only in new root Messages of a
  Channel, and never mean a Member who owns that Handle. Handles
  match case-insensitively and normalize to the canonical lowercase Handle; duplicates collapse to
  one record per Message/Member. Boundary and exclusion rules (email-like text, `@@handle`,
  overlong runs, inline code, fenced code, link labels/destinations, raw HTML tags, and
  backslash-escaped `@`) live in `src/shared/markdown.ts` and `src/shared/mentions.ts`, shared by
  the Worker and the browser. Mentions resolve inside the send/DM/Reply Workspace DO transaction,
  edit reconciliation replaces rows atomically from the edited body against current access, and
  Tombstoning deletes them; `message_relations`-based hooks keep all of this in the Message
  transaction. Rows persist if a Member later loses access or is deactivated, and read views must
  re-check current access when exposing Mentions.
- **Message DTO and realtime:** every Message response — timeline pages, Thread root and Replies,
  send/Reply/DM responses, edits, deletes, realtime events, and reconnect fetches — carries
  `mentions` ordered by Handle with email-free `{ id, handle, displayName, avatar }` references;
  Tombstones expose `mentions: []`. `message.created` carries resolved Mentions,
  `message.updated` carries the reconciled list, `message.deleted` carries a Tombstone with
  `mentions: []`, and viewer-specific `reaction.updated` payloads preserve Mentions alongside
  Reactions and Attachments. No new event type is added. Access-checked per-User fanout is
  unchanged, so non-members and DM non-participants never receive Mention data. The strict
  realtime parser validates the mention reference list and rejects email-bearing/extra fields,
  uppercase or reserved Handles, duplicate references, and Tombstones carrying Mentions.
- **UI and autocomplete:** the main timeline and Thread panel render Markdown and structured
  mention chips for Channels and DMs; unknown or non-member Handles remain plain text, optimistic
  local Messages show formatting with plain mention tokens until the canonical response arrives,
  and Tombstones render no body or chips. Channel/DM and Thread Reply composers offer accessible
  Handle autocomplete: typing `@` or `@prefix` opens a labelled `Mention suggestions` listbox of
  active Members with access to the Conversation (Channel members or DM participants, with
  recipient and self for a new DM), sorted by Handle and excluding non-members and deactivated
  Members, with `@channel` and `@here` on top in a Channel's main composer. ArrowUp/ArrowDown move the active option, Enter or Tab selects it,
  Escape closes the menu without changing the draft, and a click selects it; selection inserts
  `@handle ` as plain text while preserving surrounding text and caret position. Enter sends as
  before when no suggestions are open, and edit/delete/Tombstone/Attachment/Retry flows are
  unchanged. The edit form stays a plain-text source editor; hints note that Markdown and
  `@mentions` render on save. Request logs still carry only safe method/path/status metadata and
  never Message bodies or emails.
- **Upgrade and verification:** migration 11 runs automatically on upgrade of an existing data
  directory and is additive; no configuration, env file, or storage-binding change is required.
  Migration 12 (ticket 17) likewise runs automatically and backfills mention-created Thread
  participants from existing Mention rows without moving established positions.
  Unit tests cover the parser, sanitizer, Mention token boundaries, and composer helpers (including
  unsafe schemes, raw HTML/scripts/embeds, code/link/escape exclusions, and reserved tokens);
  running-app integration tests cover Channel/DM/root/Reply resolution, unknown/inactive/
  non-member/reserved/email/boundary cases, Markdown/raw-HTML/unsafe-link source preservation,
  edit reconciliation, Tombstone cleanup, access changes, realtime Mention payloads, reconnect
  recovery, and log/email privacy; Chromium tests cover rendered formatting, DOM safety (no
  injected elements or unsafe hrefs), chips versus plain Handles, inline/live edit reconciliation,
  content-free Tombstones, and autocomplete insertion in Channel, DM, and Thread Reply composers.
  The production smoke continues to exercise Messages and the realtime stream through Caddy with
  the extended Message DTO.

### Direct messages in production

Every active Member can start a 1:1 DM with any other active Member. With up to eight
others it is a [group DM](v1-feature-reference.md#group-dms); the rest of this section is about DMs between
two. A DM's participants are fixed; it has no self-DM, leave, hide, or close, and is created only when its first
Message is sent. Migration 6 adds the `dm_conversations` table and triggers when the Workspace DO
starts; upgrades run it automatically and it is safe on an existing data directory. DMs support
single-level Threads and Replies, Unicode emoji Reactions, safe Markdown formatting, structured
direct Mentions, Attachments on roots and Replies (including Attachment-only first Messages), and
author-only edits/deletes/Tombstones with the same routes, metadata, and live delivery as Channels;
only the two fixed participants can open or reply in a DM Thread, react to its Messages, or be
mentioned (self-mentions included), and only an author may edit or delete a DM Message.
Ticket 11 adds no migration, ticket 12 adds migration 7 (`messages.thread_version`), ticket 13
adds migration 8 for Attachments, ticket 14 adds migration 9 (`messages.reactions_version`
and `message_reactions`), ticket 15 adds migration 10 for read positions and Thread participation,
and ticket 16 adds migration 11 (`message_mentions`), and ticket 17 adds migration 12
(`message_mentions_user_created_idx` and mention-participant backfill); the next migration
number was 13 then (see [Schema migrations](#schema-migrations) for 13 to 38).

- **Creation and sending:** `POST /api/dm/:recipientUserId/messages` requires an active session, a
  same-origin `Origin`, and an active recipient. The body is `{ "body", "clientMessageId",
  "attachmentIds" }` with the same validation, Attachment-claim, and idempotency rules as Channel
  Messages, including Attachment-only first Messages; a body `rootMessageId`, `recipientUserId`,
  and group-DM fields are rejected with `422`. Attachment ownership/state/expiry are validated
  before a new DM Conversation is created, so a rejected claim never leaves an empty DM. In one
  Workspace DO transaction it either creates the fixed participant pair and DM Conversation with
  the sequence-1 first Message (claiming its Attachments atomically) and initializes the creator's
  Conversation read position at that first Message (leaving the recipient unread), or sends into
  the existing DM through the shared Conversation rules without auto-advancing either participant.
  A matching retry (including the ordered Attachment
  list) returns the original Message
  and Conversation (`200`); reusing the key for another target or content is `409
  client_message_id_conflict`. Concurrent first Messages between the same two Members resolve to
  one unique pair/DM. Self-DMs are `422`; unknown recipients are `404 member_not_found`;
  deactivated recipients are `409 member_not_active`. The response is
  `{ "conversation": ConversationSummary, "message": Message }`; no emails are included.
- **Participant-only access:** DM history and sends use the shared Conversation access boundary.
  Only the two fixed participants may read or post; non-participants, including Admins, receive the
  byte-identical `404 channel_not_found` response as an unknown Conversation. DMs never appear in a
  non-participant's sidebar or directory, and `/dm/:conversationId` shows one generic "Direct
  message unavailable" state for non-participants, Admins, and unknown IDs. Edits and deletes
  follow the same boundary: only the author may edit or delete a DM Message, even when an Admin is
  a participant (`403 not_message_author` for the other participant's Message), and non-participant
  Admins get `404 channel_not_found`. DM edits/deletes fan out `message.updated`/`message.deleted`
  only to the two participants' sockets.
- **Deactivation:** a deactivated participant loses sign-in and existing-session access (`401`) and
  cannot be messaged through the DM route (`409 member_not_active`). The active participant keeps
  readability, history, and the sidebar DM entry, and can continue posting through the Conversation
  route. Reactivation restores the same DM pair and retained history; nothing is deleted.
- **Sidebar and UI:** the sidebar shows a `Direct messages` section with existing DMs (counterpart
  Avatar, display name, Handle, and last activity) and a `New message` link. `/dm/new` uses the
  reusable MemberPicker (active Members only, excluding the acting Member) and creates nothing
  until the first Message is sent; sending creates the DM, refreshes Conversations, and navigates
  to `/dm/:conversationId`. The sidebar DM entry shows an unread badge for the recipient (the
  creator starts read at the first Message), which clears when the DM is opened; see
  [Read state and unread counts in production](#read-state-and-unread-counts-in-production).
  The DM view shows the counterpart header and the shared
  `ConversationTimeline` (optimistic sending, same-key Retry, pagination, empty/error states,
  access-loss handling, and the inline Thread panel) with no Members panel or leave control. Replies
  in a DM Thread do not change `lastActivityAt` or DM order; root Thread metadata updates live. The
  other participant's sidebar
  gains the DM live from `conversation.updated` and the first Message from `message.created`; an
  open `/dm/:conversationId` route resolves from the same events, and reload/next fetch remains
  authoritative if an event is missed. See
  [Realtime WebSocket delivery in production](#realtime-websocket-delivery-in-production).
- **Logging and privacy:** DM request logs carry only method, opaque path, status, and duration;
  Message bodies, client keys, and emails never appear in logs or errors. No new environment
  bindings are required.

### Attachments and local R2 in production

Attachments store file bytes in workerd's local R2 through the `FILES` binding (declared in both
`wrangler.jsonc` and `wrangler.dev.jsonc` as `r2_buckets: [{ "binding": "FILES", "bucket_name":
"confab-attachments" }]`). No S3, MinIO, Cloudflare account, or sidecar service is involved.
Bytes live under `<data-dir>/r2/` in the `/data` volume; Attachment metadata lives in the Workspace
DO's SQLite database. Migration 8 adds the `attachments` and `attachment_cleanup` tables,
migration 9 adds Reaction storage, migration 10 adds read-state/Thread-participant tables, and
migration 11 adds Mention storage, and migration 12 adds the Mention ordering index and
mention-participant backfill; all run automatically on upgrade (later migrations are listed
under [Schema migrations](#schema-migrations)).

- **Uploads:** `POST /api/attachments` accepts one raw file stream for an active Member with a
  same-origin `Origin`, a required `Content-Length`, a UTF-8 percent-encoded
  `X-Confab-Filename`, and a `Content-Type` (missing/blank defaults to
  `application/octet-stream`; malformed values `400`). The declared length is bounded at 25 MB
  before reading (`413 attachment_too_large`); the body is piped through a counting
  `TransformStream` into a `FixedLengthStream` and `R2.put` without buffering the whole file. Empty
  (`400 empty_attachment`), unknown-length/incomplete (`400 invalid_upload`), and malformed or
  path-like filename (`400 invalid_filename`) uploads are rejected; Caddy's `request_body` limit
  is 30 MB so 25 MB files plus headers pass through the proxy. Pending metadata is created before
  streaming so interrupted uploads are tracked by expiry cleanup; failed uploads discard metadata
  and queue the R2 key for deletion. The response is `201 { "attachment": { "id", "filename",
  "contentType", "byteSize" }, "expiresAt" }`.
- **Downloads:** `GET /api/attachments/:attachmentId` streams from R2 only for an active Member
  with current access to the Attachment's Conversation (Channel membership or DM participation;
  no Admin override). Pending, expired, deleted, unknown, malformed, and inaccessible Attachments
  all return the same `404 attachment_not_found`. Responses include the stored `Content-Type`,
  original filename (`Content-Disposition` with ASCII fallback and RFC 5987 `filename*`),
  `X-Content-Type-Options: nosniff`, `Cache-Control: private, no-store`, and
  `Content-Security-Policy: default-src 'none'; sandbox`. PNG/JPEG/GIF/WebP preview inline; every
  other type, including SVG and HTML, is an `attachment` download. No public or presigned URLs
  exist, and Caddy proxy logs strip request/response headers so filenames and cookies do not
  appear in access logs. Body/size limits and timeouts are Caddy defaults plus the `request_body`
  cap; no extra proxy tuning is required for 25 MB uploads.
- **Claims, edits, deletes:** root, Reply, and DM sends accept an ordered list of 0–10 pending
  Attachment IDs owned by the sender; validation and claim happen atomically with Message
  creation (and failed claims create no Message or empty DM). Only an Attachment whose bytes are
  stored can be claimed: the upload records that after the R2 write succeeds and before its
  `201`, and a send naming one whose upload has not finished gets `422` with "have not finished
  uploading" (a trigger on `attachments` refuses the claim too, as a second guard). Attachment-only Messages store
  `body: ""`. Message DTOs everywhere (including realtime events) carry `attachments`; Tombstones
  expose `[]`. Edits cannot change Attachments; an empty/whitespace edit is allowed only when the
  Message already has at least one Attachment. Deleting a Message removes its Attachment metadata
  in the same transaction and queues the R2 object keys; the maintenance alarm deletes the bytes
  after the delete grace (6 hours, see
  [Deleted files stay on disk for 6 hours](#deleted-files-stay-on-disk-for-6-hours)). Deleting a
  Message therefore denies downloads immediately, while the bytes wait out the grace.
- **Pending expiry and cleanup alarms:** pending Attachments expire after 24 hours
  (`ATTACHMENT_PENDING_TTL_SECONDS`, default `86400`) and are rejected on claim/download at expiry
  even before metadata removal. The Workspace DO schedules a Durable Object alarm on the
  `ATTACHMENT_CLEANUP_SWEEP_SECONDS` cadence (default `60`) whenever pending or cleanup work
  exists, removes expired metadata and queues object keys in one SQL transaction, deletes queued
  R2 objects once their grace has passed, removes queue rows only for successful deletes, and
  reschedules while work remains. Each alarm deletes at most 100 queued objects. A failed R2 delete
  is retried after one sweep interval, then after twice that, and so on up to an hour, and it
  never holds up the objects behind it; the same path covers failed-upload cleanup, Avatar cleanup,
  and Message-deletion cleanup. Attached files never
  expire and are untouched by sweeps. A sweep failure logs a safe error event and schedules a
  retry; no filenames, keys, or bytes are logged. The DO also ensures an alarm exists on startup
  for persisted work.
- **UI and realtime:** the Channel/DM and Thread composers show per-file upload progress, Retry,
  Remove, and client-side 10-file/25 MB/empty-file errors; Attachment-only drafts are sendable.
  Sent Messages show inline previews for safe raster images (with loading/error fallback) and
  download cards with filename/content type/size for everything else. No new realtime event type
  is added: Message events carry the same `attachments` metadata, delivered only to sockets with
  current Conversation access. Clients reconnect and re-fetch history as before, recovering
  Attachment metadata with the Messages.
- **Health, logging, and backup implications:** `/api/health` reports the Worker, Workspace DO, and
  SQLite checks plus a `files` check that `head`s a sentinel key in the `FILES` binding without
  creating an object; an unavailable object store marks `files` as `error` and the endpoint returns
  structured `503`, alongside upload/download failures and retried cleanup.
  Application logs never include Attachment
  filenames, bytes, request headers, or bodies; request events show only `/api/attachments` and
  `/api/attachments/<opaque id>`. `/data` now contains both `confab-Workspace/` (SQLite) and
  `r2/` (Attachment bytes): backups must copy the whole data directory while workerd is stopped;
  restoring only SQLite loses Attachment bytes and restoring only R2 loses Messages/metadata.
  Keep the Worker name, pinned workerd version, R2 binding name, and state layout stable across
  upgrades and restores. The production smoke uploads/downloads Attachments through Caddy,
  verifies R2 files in `/data`, and re-downloads an Attachment after a workerd restart.

### Deleted files stay on disk for 6 hours

When the last thing that referenced a file goes away (a deleted Message, an expired or abandoned
upload, a replaced or removed Avatar), the app stops serving the file at once but keeps its bytes in
`r2/` for 6 hours before it deletes them. The wait lets a backup that is still copying files, taken
from a database copy made earlier, find every file that copy refers to. What this means for you:

- Nobody can fetch a deleted file during the wait, not its owner and not an Admin: every download
  of it answers `404`. A backup taken during the wait copies its bytes into the snapshot.
- The Workspace storage quota (`ATTACHMENT_WORKSPACE_MAX_BYTES`) counts every byte the Workspace
  holds on disk: referenced files and files waiting to be deleted. So deleting files does not free
  quota at once. On a Workspace near its quota, an upload can be refused (`507`) for up to 6 hours
  after deletions; the error says that deleted files still use space until they are removed, and the
  space comes back as each file's wait ends. Each refusal also writes a `warn` line to the
  `workerd` log, `upload refused: workspace storage quota reached`, with `referencedBytes`,
  `waitingToBeDeletedBytes`, `quotaBytes`, and `nextDeleteAt` (when the next waiting file is
  deleted). The totals waiting to be deleted are in the `r2_queued_bytes` table, one row per queue.
- A file is referenced again during its wait only after a restore or a hand edit of the database
  puts back a row that names it. Then the app keeps the file and drops its queue row.
- The wait survives a restart: the queue is in SQLite, and the Workspace sets the alarm again at
  startup.
- `ATTACHMENT_R2_DELETE_GRACE_SECONDS` sets the wait (1 to 604800 seconds, 7 days). A value outside
  that is not used: the Workspace logs a `warn` line at startup and keeps 6 hours.
- Deleting data for a legal or privacy reason is therefore not instant on disk, and snapshots keep a
  file for as long as their retention keeps the snapshot. Do not take a backup first: that copies
  the file into a snapshot. To remove a file sooner, delete its Message (or the Avatar) in the app,
  then remove its bytes by hand with `workerd` stopped. Find its object key: the queue row in
  `attachment_cleanup` (or `avatar_cleanup`) whose `attachment_id` (or `avatar_id`) is the id in the
  file's download link (`/api/attachments/att_...`, `/api/avatars/avt_...`); if you do not have the
  link, `queued_at` and `reason` narrow it down. Read the row from a copy of the database file
  (`confab-Workspace/<hash>.sqlite` in `/data`, for example with `sqlite3`), and delete the copy
  afterwards. Each object is the file `r2/objects/<md5>`, where `<md5>` is the MD5 of
  `confab-attachments/<object key>`, and the blob files under `r2/blobs/` that it lists. This removes
  both, and nothing else:

  ```sh
  PROJECT=confab
  KEY=obj_...   # the object key from the queue row
  docker compose stop workerd
  docker run --rm --network none --user 0:0 \
    --mount "type=volume,source=${PROJECT}_data,target=/data,volume-nocopy" \
    --entrypoint /bin/sh caddy:2.11.9 -c '
      set -eu
      obj="/data/r2/objects/$(printf "confab-attachments/%s" "$1" | md5sum | cut -d " " -f 1)"
      grep -q "\"key\":\"confab-attachments/$1\"" "$obj"
      for blob in $(grep -o "\[\"[0-9a-f]*\",[0-9]*\]" "$obj" | cut -d "\"" -f 2); do rm -v "/data/r2/blobs/$blob"; done
      rm -v "$obj"' sh "$KEY"
  docker compose start workerd
  ```

  The queue row stays; when its wait ends the sweep finds the object already gone, which counts as
  deleted, and drops the row.
- The `backup_contract` and `r2_object_references` views are what a backup reads from a copy of the
  database (`VACUUM INTO`). `backup_contract` has one row with `version` (4) and
  `r2_delete_grace_seconds`; `r2_object_references` has one row per referenced object key, with its
  `kind` (`attachment`, `attachment_preview`, `avatar`, `custom_emoji`, `link_preview`, or `pending_avatar`) and `required`. `required` is 1 when the
  file exists, so a snapshot must hold it: an Attachment whose upload finished (answered `201`) and
  a set Avatar, a Custom emoji, the preview of a photo, or the picture of a Link preview. It is 0 for an upload that may not have written anything yet: an
  Attachment upload still streaming, and one of the other four in flight (all are
  `pending_avatar`). ADR 0005 has the details.

### Realtime WebSocket delivery in production

Connected browser tabs receive live Message and Conversation updates over one authenticated
same-origin WebSocket per tab at `/ws`. Mutations remain HTTP; the WebSocket is server-push only and
keeps no replay log. Quick reference:

- **Upgrade contract:** `GET /ws` requires the session cookie (`__Host-confab_session` on HTTPS deployments, `confab_session` on plain HTTP) and an `Origin` exactly
  matching `APP_URL`. Non-GET returns `405 method_not_allowed`; a non-upgrade request returns
  `426 upgrade_required`; a missing or foreign `Origin` returns `403 origin_not_allowed` before
  authentication; a missing, invalid, expired, revoked, or deactivated session returns
  `401 unauthenticated`. Every rejection is structured JSON before any upgrade; no CORS headers are
  sent. The Worker validates, then forwards the authenticated upgrade to the Workspace DO, which
  re-validates Origin, method, and session before accepting; identity is never taken from
  client-supplied headers.
- **Mechanism:** the Workspace DO accepts the socket with the hibernatable WebSocket API
  (`ctx.acceptWebSocket`) and tags it with its User and session id. There is no in-memory socket
  registry and no new env binding; ticket 10's sockets, ticket 11's Threads, ticket 12's
  edit/delete fanout, ticket 13's Attachments, ticket 14's Reactions, ticket 15's read state, and
  ticket 16's Mentions need no persistence beyond migrations 7 (`thread_version`), 8
  (`attachments` and `attachment_cleanup`), 9 (`messages.reactions_version` and
  `message_reactions`), 10 (`conversation_read_positions` and `thread_participants`), and 11
  (`message_mentions`), and 12 (`message_mentions_user_created_idx` and mention-participant
  backfill; the next migration number was 13 then). Ticket 13 carries `attachments` on
  every Message event without adding an event type; ticket 14 adds `reaction.updated`; ticket 15
  adds viewer-specific `threadParticipant`/`unreadReplyCount` on Message events and
  `read-state.updated`; ticket 16 carries `mentions` on every Message event without adding an event
  type.
  Sockets survive DO hibernation/eviction; fanout and revocation read identity from the tags, and
  client frames are ignored. Events are best-effort after commit and may arrive before or after the
  HTTP response; clients reconcile by Message ID, client idempotency key, and sequence.
- **Events:** JSON `{ "type", "payload" }` envelopes:
  - `message.created` — root Message or Reply created in a Channel or DM (including a DM's first
    Message through the DM route and Replies through the Thread replies route), carrying the
    canonical Message (including any resolved `mentions`), Conversation ID, sequence,
    `clientMessageId`, `rootMessageId`, and `rootThread`. A root event has `rootMessageId: null`,
    `rootThread: null`, and the root's own `thread` metadata on `message.thread`; a Reply event has
    `message.thread: null`, the root ID in both `rootMessageId` and `message.rootMessageId`, and
    `rootThread` as the root's updated `{ replyCount, lastReplyAt, lastReplyAuthor, version }`
    summary; each Reply carries its own `mentions`. Sent only to sockets of active Members
    with current Conversation access (Channel membership or DM participants), including the
    sender's tabs; non-members, non-participants, Admins without access, removed/deactivated
    Members, and revoked sessions receive nothing. Idempotent replays do not re-emit. The Message
    is rebuilt per receiving User for viewer-specific `reactions` and
    `threadParticipant`/`unreadReplyCount` (the sender's own tabs see their own root/Reply
    perspective).
  - `message.updated` — an edited Message (`PATCH /api/messages/:messageId`) carrying the canonical
    edited Message (with `editedAt` and its reconciled `mentions`), Conversation ID, sequence,
    `rootMessageId`, and `rootThread`
    (`null` for an edited root, the root's current summary for an edited Reply). Rejected edits
    emit nothing; delivery uses the same socket re-authorization as
    `message.created`; edits never change reply counts or `lastActivityAt`. Because Reaction
    summaries (`reactedByMe`) and ticket 15's Thread indicator fields are viewer-specific, the
    canonical Message is rebuilt per receiving User inside the fanout transaction.
  - `message.deleted` — a Tombstoned Message (`DELETE /api/messages/:messageId`) carrying the
    canonical content-free Tombstone (`body: ""`, `deletedAt` set), Conversation ID, sequence,
    `rootMessageId`, and `rootThread`. Deleting a Reply carries the root's updated summary (reply
    count and last-reply metadata can decrease; `version` increments); deleting a root has
    `rootThread: null` and keeps the current summary on `message.thread`. Current Conversation
    members receive it, including when an Admin moderates a public Channel without being a member
    (the non-member Admin's own socket receives nothing); rejected second deletes emit nothing.
    Tombstones carry `body: ""`, `attachments: []`, `mentions: []`, and `reactions: []` with their
    last `reactionsVersion`; Reply Tombstones always carry
    `threadParticipant: false`/`unreadReplyCount: 0`, while a root Tombstone keeps viewer-specific
    participation/unread Reply fields and is rebuilt per receiving User (all tabs of one User share
    one payload).
  - `reaction.updated` — a changed Reaction add or own-Reaction remove on a live Message, carrying
    `{ conversationId, messageId, sequence, rootMessageId, message }` where `message` is the
    canonical Message with the receiving Member's updated Reaction summary (rebuilt per receiving
    User; all tabs of one User share it). Sent only to sockets of active Members with current
    Conversation access; idempotent no-ops emit nothing; Tombstoned Messages never emit a stale
    Reaction update (the Message is re-read after commit); deleting a Message emits only
    `message.deleted`. A Reply Reaction event carries root context and `message.thread: null`.
    Within a live Message the viewer-specific `message` preserves the structured `mentions` and
    `attachments` alongside `reactions`/`reactionsVersion`.
  - `conversation.updated` — per-User `ConversationSummary` (or `conversation: null, removed: true`)
    for DM creation (both participants), Channel creation (the creator's tabs), and Channel
    join/leave/add/remove (the affected Member only). Unaffected Members receive nothing, idempotent
    no-op membership changes emit nothing, and Channel creation is not a global broadcast. No emails
    appear in events.
  - `channel-members.updated` — `{ conversationId }`, sent to the Channel's current members only
    after someone joins, leaves, is added, or is removed, accepts an Invite (`#general`), or is
    deactivated or reactivated (every Channel this affects). It does not say who; a tab with the
    Channel open fetches its member list again.
  - `read-state.updated` — one Member's derived read state, sent **only** to that User's own
    sockets (all tabs; never another User's sockets): explicit Conversation/Thread reads notify the
    requester's tabs; root creation/Tombstone delivers each other current Conversation member's
    updated `conversationReadState` (excluding the author); Reply creation/Tombstone delivers each
    other current Thread participant's updated `threadReadState` (excluding the author);
    ticket 17 targets Conversation/Thread updates to Members whose Mentions changed (including
    non-participant release states), includes `unreadMentionCount` in both states, and carries both
    `conversationReadState` and `threadReadState` when a Thread read clears Reply Mention unread.
    Authors are excluded except when a self-Mention changes their own state; non-members and other
    Users receive nothing. Payload:
    `{ conversationId, conversationReadState: ConversationReadState | null, threadReadState:
    ThreadReadState | null }` with at least one non-null.
    Carries no Message bodies or emails. Clients order by `(latestSequence, readSequence)` so stale
    events or late HTTP responses never regress newer positions/counts.
  - `session.revoked` — best-effort pre-close notice `{ "reason": "session_revoked" |
    "membership_deactivated" }` sent just before the server closes a socket for revoked access.
  clients ignore unknown or malformed frames, and the strict parser rejects malformed known
  payloads (including malformed, non-emoji, email-bearing, or Tombstone Reaction summaries,
  inconsistent Thread indicator flags, malformed/out-of-range read-state payloads, malformed or
  email-bearing Mention lists, reserved/uppercase/duplicate Mention references, and Tombstones
  carrying Mentions).
- **Revocation and close codes:** logout closes the current session's sockets; password change
  closes the User's other sessions' sockets while retaining the changing session; password reset and
  Membership deactivation close all of the User's sockets; signing in while presenting an existing
  session cookie rotates it out and closes its sockets; accepting an invite while presenting an
  existing session cookie rotates that session out and closes its sockets too (a stale cookie that
  matches no active session closes nothing). Revoked sessions and deactivated Members
  cannot reconnect (`401`; deactivated Members also cannot sign in). Close frames carry
  `4001 session_revoked` or `4002 membership_deactivated`. Each affected socket first receives the
  `session.revoked` notice so the UI can re-check auth and return to sign-in immediately; workerd's
  hibernatable WebSocket runtime may complete server-initiated TCP close asynchronously, but fanout
  re-checks session and Membership state before every delivery, so revoked sockets never receive
  later events.
- **Client reconnect and resync:** `src/web/realtime.tsx` opens one WebSocket per tab when the
  authenticated shell mounts (deriving `ws:`/`wss:` from the page origin, so the same code works via
  Vite, workerd, and Caddy), closes it on sign-out/unmount, and retries dropped connections with
  bounded exponential backoff and ±25% jitter (500 ms base, 10 s cap, 10 s handshake timeout). A
  subtle `Reconnecting…` state shows in the header while retrying. On reconnect it re-fetches auth
  state via `GET /api/auth/me` (rolling the session cookie), the shell re-fetches
  `GET /api/conversations` (restoring authoritative unread badges), the active timeline re-fetches
  its newest root page (rebuilding viewer root indicators), and an open Thread panel re-fetches its
  newest Thread page (root + newest Replies + `threadState`), so edits, Tombstones, and read state
  missed while offline are recovered with no event replay; a
  `session.revoked` notice or revocation close re-checks auth and signs out to `/signin`. While a
  Conversation or Thread panel is open and the page is visible, a debounced, monotonic read marker
  advances the read position to the newest loaded Message/Reply on load, live Messages/Replies,
  focus, and visibility return; hidden tabs and other views never mark read, and marking in one tab
  syncs the others through `read-state.updated`. Multiple
  tabs share the session, stay consistent through events, and return to sign-in together when one
  tab signs out or the Member is deactivated.
- **Ingress and logs:** Caddy's `reverse_proxy` proxies the `/ws` upgrade without extra
  configuration; rejected upgrades return the app's JSON `401`/`403`/`426` through Caddy, and
  authenticated upgrades are logged with status `101`. Caddy access/runtime logs keep their
  header-stripping filter, and application logs record only the safe `GET /ws` request event;
  event frames, Message bodies, `session.revoked` details, cookies, tokens, and emails are never
  logged. A Caddy config reload or container restart drops WebSockets; clients reconnect and
  re-fetch state automatically.

### Password resets in production

An Admin opens the Members screen, picks an active Member in the Member picker, and starts a reset.
With email on, the link goes only to the Member's address and the Admin never sees it. A failed send
says so and can be tried again. A Member can also request a link themselves (see
[Self-service password reset by email](#self-service-password-reset-by-email)). A Member who has lost
their mailbox needs the operator. With email off (the default), the Admin gets the link and delivers it
out of band:

```text
https://chat.example.com/reset#rst_<raw token>
```

Every device where the Member is signed in shows who made the link and when, until it is used, cancelled,
or expired. The Member can cancel it there, and an Admin can on the Members screen.

The raw token is only in the link, in the URL **fragment**; only
its SHA-256 hash is stored in the Workspace SQLite database. With email off, the Members screen displays and copies
the link once (after a reload only status metadata remains). Each link is bound to one Member, is
single-use, expires 7 days after creation, and is superseded when a new link is generated for the
same Member; deactivating the Member also revokes pending links. Deactivated Members cannot receive
links (`409 member_deactivated`). The Admin member list exposes only reset metadata and derived
status (`Pending`, `Used`, `Revoked`, `Expired`) and never raw tokens, hashes, or URLs.

- **Reset flow:** opening `APP_URL/reset#<token>` loads the public `/reset` SPA route. The page reads
  the raw token from the fragment, clears it from the address bar, and sends it only in the
  `POST /api/password-resets/inspect` request body. For a valid pending link it shows the bound
  email and Workspace name, then collects and validates the new password (12–256 characters).
  `POST /api/password-resets/accept` installs a new salted PBKDF2 hash, consumes the link, revokes
  every session for the User, and returns `200 { "passwordReset": true }` with no new session; the
  User is sent to `/signin` to sign in with the new password. Old credentials stop working and
  replaying the link fails generically. `/reset` is also allowed for an already signed-in visitor;
  completing their own reset clears their stale session cookie. Another signed-in visitor opening
  the link does not lose their own session.
- **Unavailable links:** unknown, malformed, used, revoked, expired, and deactivated-Member tokens
  all produce the same generic `404 password_reset_unavailable` for inspection and acceptance,
  revealing no email or Workspace. The `/reset` page shows one generic “Reset link unavailable”
  state. Expired/revoked status is derived from timestamps with pure helpers tested with injected
  time; there is no test-only production clock.
- **Privacy and routing:** `/reset`, `/admin/members`, and `/admin/workspace` are client-side SPA
  paths served by workerd's single-page-application fallback; Worker-first routing remains `/api`,
  `/api/*`, `/ws`, `/ws/*`, and `/assets/*`. Reset tokens are accepted only in POST JSON bodies,
  never in API paths or query strings, and travel in URL fragments that browsers never send to
  Caddy or workerd, so they do not appear in Caddy access-log URIs; request bodies are never
  logged. A token in a query string is ignored, and `GET` on the reset API routes returns `405`.
- **Protection and throttling:** inspection, acceptance, and Admin reset-link creation require an
  `Origin` exactly matching `APP_URL`. Inspection and acceptance are throttled per deployment
  (`PASSWORD_RESET_INSPECT_RATE_LIMIT_*` and `PASSWORD_RESET_ACCEPT_RATE_LIMIT_*`, default 10
  attempts per 900 seconds); reset-link creation shares the per-Admin member-mutation throttle.
  Exhausted windows return `429 rate_limited` with `Retry-After`; rejected origins and invalid
  payloads consume no attempts, and rate-limited attempts never invalidate the link. Successful
  inspection and acceptance clear the relevant window.

### Self-service password reset by email

With `SMTP_HOST` and `MAIL_FROM` set, the sign-in page shows "Forgot password?" and a Member can
ask for a reset link by email without an Admin. Without them nothing changes: Admins still deliver
reset links by hand, and the sign-in page says so.

- **Answers reveal nothing.** `POST /api/password-resets/request` answers every request with the
  same `202` and body, whether or not the address belongs to a Member, whether or not the mail was
  sent, and when the per-address or Workspace limit is spent. The only visible limit is the
  caller's own IP (`429`).
- **Timing.** The lookup, the limits, and the send run after the response, and only after a random
  wait of 50 to 500 ms. That work shares one workerd thread with every other request, and for a
  known Member it is heavier (Durable Object writes and an SMTP conversation). Started at once, it
  measurably slowed the `202`, the caller's next request, and a request sent at the same moment
  (AUC 0.75 to 0.93 that a known address is slower than an unknown one, loopback, 100 samples per
  class). After the wait, the same measurement gives 0.41 to 0.59 for healthy, refusing,
  login-rejecting, and stalled mail servers and for a Member over the per-address cap, which is
  what noise alone gives at that sample size. A timing channel is still left: the work runs on the
  same thread at some moment in that window. A second client that sent requests back to back for
  700 ms after the probe, and counted the slow ones, told a known address from an unknown one with
  AUC 0.67 (loopback, healthy mail server, 160 samples per class), which is about 58% correct from
  one probe and 62% from three. The delay it reads is about 0.35 ms, so it needs a caller on the
  same host or LAN. Only the first 3 probes an hour for an address do any work, and each of those
  mails the Member a reset link. The limits below bound how many tries anyone gets: one client IP
  can name at most 5 addresses an hour.
- **Limits** (settings in the table above): `PASSWORD_RESET_REQUEST_IP_RATE_LIMIT_*` per client IP
  (set `TRUST_PROXY_CLIENT_IP=true` behind Caddy, otherwise every visitor shares one IP bucket),
  `PASSWORD_RESET_REQUEST_EMAIL_RATE_LIMIT_*` per address, and
  `PASSWORD_RESET_REQUEST_GLOBAL_RATE_LIMIT_*` for the Workspace. The per-IP default (5 an hour) is
  below the Workspace cap (30 an hour), so one IP cannot spend the Workspace's mails. A caller who
  knows a real address can spend that address's cap (default 3 mails an hour), and callers on
  several IPs who know many addresses can spend the Workspace cap; the Member is not locked out,
  because every link already mailed stays valid for its hour. Raise the Workspace cap for a large
  Workspace. Everyone behind one shared office IP shares the per-IP allowance: a sixth request in
  the hour gets "Too many password reset requests. Try again later.", and an Admin can still issue
  a link by hand. Raise `PASSWORD_RESET_REQUEST_IP_RATE_LIMIT_MAX` if many Members share one IP,
  keeping it below the Workspace cap.
- **Concurrent sends.** At most eight SMTP conversations run at once in the Worker, shared by Admin
  sends and reset requests. A connection that never completes keeps its socket for about 130
  seconds, so a send that gave up while connecting keeps its slot that long. A reset request takes a
  slot only once it knows a mail will go out, so requests for unknown, deactivated, or capped
  addresses never hold one. A request that finds every slot taken is dropped and logged as
  `no_send_capacity`; an Admin send reports `busy`.
- **Lifetime and use.** The emailed link works once and expires after one hour. It is recorded with
  the Member as its creator and the Admin Members screen shows "requested from the sign-in page".
  Completing a reset revokes every other pending link and every session of that Member. An Admin
  issuing a link revokes the Member's pending self-service links; a self-service request never
  revokes an Admin-issued link, and the Members screen keeps showing a pending one.
- **Lost requests.** The send runs after the response and is dropped if workerd stops first. A
  Member who got nothing requests again.
- **Click tracking.** Turn off click tracking (link rewriting) at the mail provider. It can drop the
  `#` fragment that carries the token, or send the token to the provider's tracking host. Open
  tracking does not break the link but tells the provider when a Member read the message. See
  [Outbound email](#outbound-email-in-production).

### Outbound email in production

Email is optional. It is on only when both `SMTP_HOST` and `MAIL_FROM` are set, and the default
stack cannot send it: workerd sits on the internal `backend` network with no route out.

**A mailbox now protects each account.** With email on, anyone who can read a Member's mailbox can
get a one-hour reset link and take the account over. The link is single use and requests are
throttled, but nothing else stands between a mailbox and the account. Members' mail accounts need
the same care as their Confab passwords. With email off, only an Admin can issue a reset link.

To turn email on:

1. Use a mail provider or server that offers SMTP submission on port 587 (STARTTLS) or 465 (TLS),
   on a public DNS name with a certificate from a publicly trusted CA. A mail server on a private
   network, with a private-CA or self-signed certificate, or addressed by IP is not supported, and
   there is no plaintext mode (ADR 0008).
2. Set `SMTP_HOST`, `MAIL_FROM`, and usually `SMTP_USERNAME` and `SMTP_PASSWORD` in
   `env/production.env` (see the table above and the comments in `env/production.env.example`).
   Double-quote the password.
3. Turn the override on for good. Add this line to `env/production.env`, which `.env` links to:

   ```sh
   COMPOSE_FILE=compose.yaml:compose.email.yaml
   ```

   Then recreate the stack from the repository directory:

   ```sh
   docker compose up -d --build
   ```

   Compose reads `COMPOSE_FILE` from `.env`, so every `docker compose` command run from the
   repository directory uses both files, the upgrade and rollback steps included. The backup and
   restore scripts run Compose from that directory without `-f`, so Compose applies the same line
   for them. Confab itself does not read the setting. A `COMPOSE_FILE` exported in your shell
   takes precedence over `.env`.

   - **Run Compose from the repository directory, never a subdirectory.** From a subdirectory
     Compose still finds `compose.yaml` in a parent directory and reads `.env` there, but it
     ignores `COMPOSE_FILE` and silently drops `compose.email.yaml` (measured with Compose 5.8.1).
   - The paths are relative to that directory, so `compose.email.yaml` must sit next to
     `compose.yaml`. With `CONFAB_COMPOSE_FILE` pointing outside the checkout, copy
     `compose.email.yaml` into the same directory. The file there must be named `compose.yaml`.
   - Write the line exactly as shown, on a line of its own (`export` and quotes are accepted).
     The scripts refuse an env file with any other `COMPOSE_` setting, `KEY: value` forms
     included, because Compose reads those forms and the restore checks know only the two file
     lists.
4. Sign in as an Admin and press "Send test email" on the Workspace page. It mails your own address
   and names the SMTP step that failed.

**What the override opens.** `compose.email.yaml` attaches workerd to a second bridge network,
`egress`, that is not internal. workerd keeps `backend`, so Caddy still reaches it. Nothing is
published and Caddy is not attached. The effect is that the workerd container can open outbound
TCP and UDP connections to any address the host can reach, on any port, and resolve DNS names
through Docker's resolver. Docker cannot narrow that by port. What limits it today is the
application (Confab only connects to `SMTP_HOST:SMTP_PORT`) and workerd's default outbound rules,
which refuse loopback, private, and link-local addresses. Neither is a firewall. Without the
override, nothing changes from the default stack.

**Hold the container to the mail server (optional).** A host firewall matches the Linux interface,
not the Docker network name, and Docker would name the bridge `br-<id>`, a name that changes when
the network is recreated. `compose.email.yaml` therefore pins the interface name to
`confab-egress` with the bridge driver option `com.docker.network.bridge.name`. A Linux interface
name has 15 characters or fewer and must be unique on the host, so a second stack on the same host
needs another name in its `compose.email.yaml`.

Docker sends traffic that a container sends off the host through the `filter` table's `FORWARD`
chain, which jumps to `DOCKER-USER` before Docker's own rules. With Docker's default iptables
firewall backend, this pair lets the container reach one provider address on the submission port
and drops everything else it sends through the host (use your provider's address and port in place
of `203.0.113.25` and `587`):

```sh
sudo iptables -I DOCKER-USER 1 -i confab-egress -p tcp -d 203.0.113.25 --dport 587 -j ACCEPT
sudo iptables -I DOCKER-USER 2 -i confab-egress -j DROP
```

- Replies from the provider enter on the host's external interface and leave on `confab-egress`,
  so `-i confab-egress` does not match them and they pass.
- iptables matches addresses, not names. Look up each address of `SMTP_HOST`
  (`dig +short smtp.example.com`) and add an ACCEPT rule for each one above the DROP rule. Check
  again when the provider changes its addresses.
- `DOCKER-USER` sees only forwarded traffic. A connection from the container to an address of the
  host itself, such as its public address or the bridge gateway, goes through `INPUT` instead. To
  drop those too: `sudo iptables -I INPUT 1 -i confab-egress -j DROP`.
- DNS: the container asks Docker's embedded resolver at `127.0.0.11`, inside its own network
  namespace. Where the upstream query leaves from depends on where the nameservers come from:
  - From Docker Engine 28, with the nameservers taken from the host's `/etc/resolv.conf` (the
    default), the resolver sends the upstream query from the host's network namespace. Neither
    rule above blocks it.
  - With `dns` set in `/etc/docker/daemon.json`, or `--dns` on the container, and on engines older
    than 28, the query leaves from the container through `FORWARD`, and the DROP rule blocks it.
    Add ACCEPT rules for UDP and TCP port 53 to each of those nameservers above the DROP rule,
    for example
    `sudo iptables -I DOCKER-USER 1 -i confab-egress -p udp -d 192.0.2.53 --dport 53 -j ACCEPT`
    and the same with `-p tcp`.
- The `egress` network has no IPv6 unless you enable it. If you do, add the same rules with
  `ip6tables`.
- Rules added this way are lost at reboot. Save them with your distribution's tool, for example
  `netfilter-persistent save`.
- Docker's nftables firewall backend (experimental since Docker 29) has no `DOCKER-USER` chain.
  Put the rules in a table of your own with a `forward` hook, as Docker's "Docker with nftables"
  page describes.

Not verified here: these rules follow Docker's documentation (the bridge driver options, "Docker
with iptables", "Docker with nftables", and the Engine 28 release notes) and have not been run
against a live stack. Check them on your host. With the rules in place, "Send test email" must
succeed, `docker run --rm --network confab_egress busybox nc -w 3 203.0.113.25 587` must connect,
and the same command with any other address or port must fail.

**Backups and restores.** The scripts run Compose the way you do, so a backup records the stack as
it runs, and a restore starts it with the override again, because the env file is part of each
snapshot. Before it writes anything, a restore refuses a snapshot env file with any `COMPOSE_`
setting other than one of the two `COMPOSE_FILE` lines. After it writes the files, it renders the
configuration with Compose from the repository directory and checks the result, so a service,
mount, or network that Compose would load from any file (a `compose.override.yaml` included) is
refused. The `egress` network must be there exactly when the env file names
`compose.email.yaml`. A snapshot taken before you added the line restores a stack without the
override. When that restored env file sets `SMTP_HOST`, the restore warns, prints the line to add
and the command to run, and repeats the warning at the end. `compose.email.yaml` itself is not in
the snapshot; it comes from the checkout.

**Set up the mail provider.** Confab cannot do these for you:

- **SPF and DKIM** are set up at the mail provider, as DNS records on the domain in `MAIL_FROM`.
  Without them, invites and reset links land in spam or are rejected. Add a DMARC record too if the
  provider recommends one.
- **Turn off click tracking (link rewriting).** Providers that rewrite links send each click
  through their own tracking host. That can drop the `#` fragment that carries the invite or reset
  token, so the link stops working, or send the token to the provider's tracking host, where the
  provider can read it. Turn it off for the account or the sending domain, and check the received
  message: the link should start with `APP_URL`.
- **Open tracking** does not break the link, but it tells the provider when a Member read the
  message. Turn it off if that matters to you.

**What fails, and what to do.** Nothing is retried or queued. An Admin sees "sent" or "failed", and
can copy the link. A Member whose reset email never arrives requests it again. A reset email
requested just before workerd stops or restarts can be lost. Setting only one of `SMTP_HOST` and
`MAIL_FROM`, or an invalid `SMTP_*` value, makes every request answer `503 configuration_error`
until fixed. See [Troubleshooting](#troubleshooting).

### Push notifications in production

Push notifications reach phones and computers while Confab is closed. They are off by default, and
like email they need a route out of the internal network. To turn them on:

1. Serve Confab over HTTPS on a certificate the devices trust. Browsers allow push nowhere else.
2. Add these lines to `env/production.env`. `compose.email.yaml` is the override that lets workerd
   reach the internet; push uses it too, and email settings are not needed.

   ```sh
   PUSH_NOTIFICATIONS=true
   COMPOSE_FILE=compose.yaml:compose.email.yaml
   ```

3. Recreate the stack from the repository directory: `docker compose up -d`.
4. Each Member turns it on per device, under Notifications in the Account menu (**You** on a phone), and can press
   "Send test". On iPhone and iPad (iOS 16.4 or later) they first open Confab in Safari, tap Share,
   then Add to Home Screen, and sign in to the app that creates.

workerd connects to port 443 of `fcm.googleapis.com` (Chrome and most Android browsers),
`*.push.services.mozilla.com` (Firefox), `*.push.apple.com` (Safari, iPhone, iPad), and
`*.notify.windows.com` (Edge on Windows). Allow those in a host firewall rule on `confab-egress`.
The message is encrypted for the receiving browser, so these services cannot read it (ADR 0011).

Sends are logged as `"event":"push"` with counts and, on failure, the HTTP status of the first one.
`"status":0` means the push service was not reached: check step 2. Nothing is retried. Notifications
stop when the device's session ends, which happens after 30 days without opening Confab, and
90 days after signing in at the latest. The device gets them again after the next sign-in.

### Link previews in production

A Link preview shows the title, text, and picture of the web page that a Message links to. The server
fetches the page, so Link previews are off by default and need a route out of the internal network. To turn them on:

1. Add these lines to `env/production.env`. `compose.email.yaml` is the same override that email and
   push notifications use.

   ```sh
   LINK_PREVIEWS=true
   COMPOSE_FILE=compose.yaml:compose.email.yaml
   ```

2. Recreate the stack from the repository directory: `docker compose up -d`.

Know this before you turn it on ([ADR-0018](adr/0018-the-server-fetches-pages-for-link-previews.md)):

- workerd connects to ports 80 and 443 of any public website that a Member links to. The website sees
  the address of your server, but not who sent the link. Confab refuses IP addresses, other ports, and its own
  address, and workerd refuses private addresses.
- If a host with a public address trusts your server's address, block it with a firewall rule on `confab-egress`.
- Pictures are at most 2 MB each and count toward the storage quota.

Each try is logged as `"event":"link_preview"` with an outcome, and never with the link. `unreachable` for every
link means that workerd has no route out: check step 1. `no_preview` means that the page had nothing to show, or that
Confab may not fetch it. Nothing is retried.

## TLS requirements

- **Automatic HTTPS for a public domain.** Set `CONFAB_DOMAIN=chat.example.com` and
  `APP_URL=https://chat.example.com`. Caddy automatically obtains and renews certificates via ACME.
  The domain must resolve to this host and ports 80/tcp and 443/tcp must be reachable; Caddy uses
  port 80 for HTTP-01 challenges and the automatic HTTP→HTTPS redirect and port 443 for HTTPS
  (including TLS-ALPN challenges). 443/udp enables HTTP/3.
- **HTTPS is the public ingress.** `APP_URL` must use `https://` in production so generated links
  and future `Secure` cookies match the public origin. Plain HTTP requests to port 80 are answered
  with a `308 Permanent Redirect` to the HTTPS origin.
- **ACME identity.** `CONFAB_ACME_EMAIL` is passed to Caddy's global `email` option. DNS,
  firewall, and NAT must allow inbound 80/443 and outbound ACME/OCSP traffic from the `edge` network.
- **Local CA or HTTP equivalent.** No public DNS is needed for verification:
  - With `CONFAB_DOMAIN=localhost` and `APP_URL=https://localhost`, Caddy automatically uses its
    internal CA, serves HTTPS on 443, and redirects HTTP to HTTPS. The root certificate lives in the
    `proxy-data` volume at `/data/caddy/pki/authorities/local/root.crt`; extract it with
    `docker cp` and pass it to `curl --cacert` or install it in a test trust store. Caddy's attempt
    to install its root into the container trust store is disabled (`skip_install_trust`) because the
    root filesystem is read-only; browsers will warn until the root is trusted locally.
  - With `CONFAB_DOMAIN=http://localhost` and `APP_URL=http://localhost`, Caddy serves plain HTTP
    on port 80 with no TLS. `CONFAB_ACME_EMAIL` is still required by the Caddyfile's global
    configuration but no certificate is obtained.
- **Certificates are reissuable and excluded from application backups.** `proxy-data` and
  `proxy-config` hold only Caddy's certificate/ACME state; `data` is the authoritative application
  state. Backing up only `data` is sufficient for data recovery. `scripts/backup.mjs` captures no
  Caddy volume contents and records the Caddy volumes under `config.excludedVolumes` in the
  snapshot manifest; `scripts/restore.mjs` starts Caddy with fresh/reused certificate volumes and
  Caddy reissues certificates (subject to ACME rate limits; a local internal-CA root changes and
  must be re-trusted). See [Backups](#backups) and [Restore](#restore).
- **Caddy configuration reloads are not part of v1.** The admin API is disabled (`admin off`), and
  a Caddy config change or upgrade restarts the container; existing WebSocket connections close and
  clients reconnect.

## Hardening

Production image (`docker/production.Dockerfile`):

- Multi-stage build: `node:26.12.1-trixie-slim` installs dependencies with pnpm 12.29.0 from the
  frozen lockfile, builds `dist/web` (SPA) and prebundles `dist/worker/index.js` with the repository's
  existing `scripts/build.mjs`.
- Runtime stage is `cloudflare/workerd:1.20261217.1` with `no_bundle: true` in the existing
  `wrangler.jsonc`; only `dist/worker/index.js`, `dist/web/`, and `wrangler.jsonc` are copied.
  There is no shell, Node, pnpm, esbuild, or source in the runtime image.
- Runs as UID/GID `65532` with a read-only root filesystem. Only the named `/data` volume is
  writable; configuration is a read-only bind mount at `/etc/confab/production.env`.
- `cap_drop: [ALL]`, `no-new-privileges:true`, no published host ports, and no in-container Docker
  healthcheck (the distroless image has no shell or HTTP client).
- `stop_grace_period: 30s` gives SIGTERM time to drain requests and close SQLite cleanly before
  SIGKILL.
- Only the internal `backend` network is attached, so workerd has no route to the internet or other
  services. The one exception is the opt-in `compose.email.yaml`, which attaches a second,
  non-internal `egress` network (see [Outbound email](#outbound-email-in-production)).

Caddy:

- Receives only `CONFAB_DOMAIN` and `CONFAB_ACME_EMAIL` as environment, never the env file, so a
  compromised Caddy cannot read `SMTP_PASSWORD`.
- Runs as UID/GID `65533`, which is neither root nor workerd's account, with a read-only root
  filesystem (`proxy-data` and `proxy-config` are named volumes), `cap_drop: [ALL]` and nothing added
  back, `no-new-privileges:true`, admin API disabled, and its local trust-store installation disabled.
- Binds ports 80 and 443 without a capability, because `compose.yaml` sets the sysctl
  `net.ipv4.ip_unprivileged_port_start=0`. It applies to Caddy's own network namespace, not the host.
- Publishes only 80/443 (TCP, plus UDP 443 for HTTP/3), bound to all interfaces in production, or to
  `127.0.0.1` for local verification via `CONFAB_HTTP_BIND` / `CONFAB_HTTPS_BIND`.

### Memory and process limits

Each container has a memory limit and may run at most 256 processes and threads, so a fault in one
can't take down the server. The defaults are 2 GiB for workerd and 1 GiB for Caddy. workerd used
1,134 MiB with 2,000 connected Members, the largest deployment in [capacity.md](capacity.md) that met
its target. For a larger team, set `CONFAB_WORKERD_MEMORY` in `env/production.env` to about 0.6 MiB
for each connected Member plus half as much again, then run `docker compose up -d`.

A container that needs more than its limit is killed and started again. `docker inspect --format
'{{.State.OOMKilled}} {{.RestartCount}}' "$(docker compose ps -q workerd)"` shows restarts, and
`docker stats` shows use against the limit. Do not set a limit to `0`: Docker reads that as no limit,
and a backup or restore refuses the configuration.

### Pinned images

`compose.yaml` and the Dockerfiles name every image from a registry by version and by the digest of its
multi-platform index, which covers amd64 and arm64, so a tag that is moved changes nothing here.
Dependabot proposes updates monthly. The one image without a digest is the app's own: its digest
exists only after the release that names it is built, and a published version is never replaced
([ADR-0010](adr/0010-published-release-images.md)).

Container logs are captured by the host's Docker logging driver (or journald) and rotated there.
If you use the default `json-file` driver without host rotation, configure rotation for the Docker
daemon or the services.

## Running behind a CDN or load balancer

The address of an incoming webhook holds its secret in the path (`/api/hooks/<secret>`). Confab and its
Caddyfile mask it in their logs. A CDN, a load balancer, or a Caddyfile of your own keeps its own logs, so
leave paths under `/api/hooks/` out of them, or treat those logs as secret.

By default Caddy treats the direct TCP peer as the client and sends its address to the Worker in
`X-Confab-Client-Ip`, overwriting any value the client supplied. Behind a CDN or load balancer
the peer is the proxy, so every user would share one rate-limit bucket. Tell Caddy which proxies to
trust, and it derives the real client address from `X-Forwarded-For`; the Caddyfile forwards
`{client_ip}`, which equals the peer address when no proxy is trusted.

Add `servers` to the global options block in `docker/Caddyfile`, listing only your proxy's address
ranges (never `0.0.0.0/0`, which lets any client choose its own address):

```caddyfile
{
	servers {
		trusted_proxies static 203.0.113.0/24 2001:db8::/32
		# Needed for proxies that append to the right of X-Forwarded-For
		# (HAProxy, Cloudflare, AWS ALB, CloudFront).
		trusted_proxies_strict
	}
}
```

Use `private_ranges` in place of explicit CIDRs for a load balancer on a private network. If the
proxy sets a different header, add `client_ip_headers` (for example `X-Real-IP`). Requests that
do not arrive from a trusted proxy still resolve to their own peer address.

## Ingress behavior

- Caddy `reverse_proxy` forwards all HTTP traffic and HTTP/1.1 WebSocket upgrades to
  `workerd:8787`. Caddy does not serve the SPA or static files.
- `encode zstd gzip` compresses responses (workerd does not compress static assets itself). Hashed
  `/assets/*` keep their immutable cache headers; `index.html` and SPA fallback revalidate.
- Worker-first routing keeps unknown `/api/*` and `/ws/*` paths as structured JSON, never SPA HTML.
- `request_body { max_size 30MB }` leaves headroom above the 25 MB per-Attachment limit while
  bounding request bodies at the edge.
- Caddy actively probes `GET /api/health` every 5 seconds with a 2 second timeout and expects
  `200`. When workerd is unavailable, Caddy marks the upstream down and returns `503` (fail closed)
  until the health check recovers.
- Caddy's `reverse_proxy` has no default upstream response timeout (`response_header_timeout` and
  `read_timeout` are unset, `dial_timeout` is 3 s), and the Caddyfile sets none, so Caddy itself
  does not cut a slow request short. A request that waits on the mail server is the longest the API
  makes: an Admin's invite, resend or test email waits at most 25 seconds for the send, well under
  Caddy's one-minute `write_idle` default and the idle limits of a CDN or load balancer in front.
  If your own proxy cuts requests sooner than 25 seconds, the invite page says the invite may have
  been created and asks the Admin to check the list before trying again.
- Caddy proxies `/ws` upgrades automatically. The app rejects non-GET (`405`), non-upgrade (`426`),
  foreign-Origin (`403`), and unauthenticated (`401`) requests as structured JSON through the
  proxy; authenticated same-origin upgrades return `101` and receive `message.created` and
  `conversation.updated` events. `pnpm smoke:production` completes first-run setup and verifies an
  authenticated WebSocket handshake plus a live `message.created` event end-to-end through Caddy
  (and inspects Caddy's `101`/`401`/`403` access-log entries).

## Health checks and monitoring

`GET /api/health` is public and lightweight: it checks the Worker, the Workspace Durable Object, and
its SQLite store, and probes the local R2 `FILES` binding with a non-mutating `head` of a sentinel
key, returning `{ "status": "ok", "checks": { "worker": "ok", "workspace": "ok", "storage": "ok",
"files": "ok" } }` with `200`, or structured `503` with `status: "error"` and the failing check
marked `error` when any check fails. It exposes no configuration, paths, token, or error details.

Caddy is the in-stack active prober. There is intentionally no in-container Docker healthcheck
(the workerd image is distroless). For external alerting, point an uptime probe at
`https://<CONFAB_DOMAIN>/api/health` and alert on non-200 or on Caddy's `503` responses. Caddy
runtime and access logs are JSON on the host's Docker logging output.

## Logging

All three streams are JSON except workerd's own runtime lines:

- **Application logs:** JSON lines on workerd **stdout**, written with `console.log` by
  `src/worker/logging.ts`.
  - Request completion: `{"ts":"...","level":"info|warn|error","event":"request","msg":"request completed","method":"GET","path":"/api/health","status":200,"durationMs":1.2}`.
    `status >= 500` logs `error`, `4xx` logs `warn`.
  - Unhandled request errors: `event":"error"`, fixed `msg":"request failed"`, sanitized `errorName`,
    and method/path; the response is a structured `500 internal_error` with no error details.
  - Health-check failures: `event":"error"`, fixed `msg":"health check failed"`, sanitized
    `errorName`, and a safe check label (`workspace` for a DO RPC failure, `files` for an R2 probe
    failure).
- **workerd runtime logs:** plain text on **stderr** (for example `Listening on http://localhost:8787`).
- **Caddy logs:** JSON access logs on stdout and JSON runtime/error logs on stderr.

Safe logging is enforced by construction, not only by convention:

- The application logger accepts only allowlisted metadata (method, pathname, status, duration,
  error class name, safe check label, fixed message). It never accepts request/response headers,
  cookies, query strings, request bodies, error messages, stacks, Attachment bytes, or Message
  content. Paths are reduced to a bounded pathname; query strings and fragments are dropped; error
  messages never reach the log. Passwords, session tokens, invite/reset token bodies, and Message
  bodies therefore cannot be logged by application request/error logging.
- The sole intentional secret exception is the first-run setup URL and token printed to startup
  logs while setup is still required; once setup completes it is never logged again.
- Sign-in, sign-out, profile, and password-change requests are logged only as safe request-completion
  events (method, pathname, status, duration). Email addresses, passwords, current passwords, and
  session tokens never appear in any log stream, including on failed sign-in attempts.
- Invite, invite-inspection, and invite-acceptance requests are logged only as safe request-completion
  events (method, pathname, status, duration). Raw invite tokens, token hashes, invite URLs, invitee
  emails, and passwords never appear in any log stream; the raw token is returned only once in the
  Admin creation response body, which is not logged.
- Password-reset, Admin member-management, and Workspace requests are logged only as safe
  request-completion events (method, pathname, status, duration). Reset paths contain only opaque
  User/Member IDs; raw reset tokens, token hashes, reset URLs, reset emails, passwords, and session
  cookies never appear in any log stream. The raw reset token is returned only once in the Admin
  creation response body, which is not logged.
- Channel API requests are logged only as safe request-completion events (method, pathname,
  status, duration); paths contain only opaque Conversation/User IDs, and Channel creation or
  member-add bodies (slugs, User IDs) are not logged.
- Message read/send requests are logged only as safe request-completion events (method, pathname,
  status, duration); paths contain only the opaque Conversation ID, and Message bodies, client
  idempotency keys, author emails, and query values are never logged. Overlong-body `422`
  responses carry field errors that never echo the submitted text.
- WebSocket traffic logs only the safe request-completion event: `GET /ws` with status `101` for
  authenticated upgrades and `401`/`403`/`426` for rejected upgrades. Pushed event frames, Message
  bodies, `session.revoked` reasons, session cookies, and tokens never appear in any log stream.
- Invite and password-reset tokens are carried in the URL **fragment** and sent only in POST bodies,
  never in query strings or paths, so they do not appear in Caddy access-log URIs. SPA paths such as
  `/invite`, `/reset`, `/channels`, `/channels/:slug`, `/admin/invites`, `/admin/members`, and
  `/admin/workspace` are served by the static-assets fallback without passing the fragment to any
  server.
- Caddy's log filters delete `request>headers` and `resp_headers` from both access and runtime
  logs, so session cookies, `Authorization`, and future `Set-Cookie` headers are not logged even
  when a request fails upstream.

`docker compose logs workerd caddy` merges both container streams; use `docker logs` directly when
you need to distinguish container stdout from stderr.

## Data, persistence, and operations

- `/data` contains `confab-Workspace/` (SQLite state for the single Workspace Durable Object)
  and `r2/` (local R2 Attachment bytes). The named volume is created from the image and is owned
  by `65532:65532`; with the default project name it is `confab_data`. Attachment metadata is
  in SQLite while the bytes are in `r2/`; the two are one state unit and must be backed up and
  restored together. The Workerd R2 binding name (`FILES`) is part of this directory's layout;
  changing it or the Worker name invalidates existing Attachment bytes.
- The Worker name is fixed as `confab` in `wrangler.jsonc`; Durable Object storage keys include
  it, so changing the Worker name or workerd's state layout invalidates existing data.
- workerd never migrates stored state. The application owns versioned SQLite migrations, executed
  when the Workspace DO starts; running an older app against newer data is refused. Migrations 5
  (`messages`), 6 (`dm_conversations`), 7 (`messages.thread_version`), 8 (`attachments` and
  `attachment_cleanup`), 9 (`messages.reactions_version` and `message_reactions`), and 10
  (`conversation_read_positions` and `thread_participants`, with backfill for existing Channel
  memberships, DM participants, and Thread authors) and migration 11 (`message_mentions`) run
  automatically on upgrade of an existing data directory and are idempotent, as does migration 12
  (`message_mentions_user_created_idx` plus mention-created Thread-participant backfill). Migrations
  13 to 38 are listed under [Schema migrations](#schema-migrations).
  Ticket 10's realtime sockets use
  the hibernatable WebSocket API owned by the existing Workspace DO and add no persistence,
  migration, or env binding. Ticket 11's Threads and Replies reuse migration 5's
  `messages.root_message_id`, index, and triggers and likewise add no persistence, migration, or
  env binding. Ticket 12 adds only migration 7's `messages.thread_version` column (existing rows
  default to 0); edit/delete/Tombstone state uses migration 5's existing `edited_at`/`deleted_at`
  columns and triggers, and realtime `message.updated`/`message.deleted` fanout adds no
  persistence. Ticket 13 adds migration 8's Attachment metadata and cleanup queue (plus local R2
  bytes under `r2/`); Attachment rows are metadata-only and never store file bytes in SQLite.
  Ticket 14 adds migration 9's `messages.reactions_version` column (existing rows default to 0)
  and `message_reactions` table with its composite primary key, references, indexes, and
  live-Message/Conversation-match/immutable-row triggers; existing data directories upgrade in
  place, and Reaction deletion inside the Tombstone transaction uses the same SQLite database with
  no additional persistence or env binding. Ticket 15 adds migration 10's
  `conversation_read_positions` and `thread_participants` tables with their indexes,
  monotonic/capped/root-bound triggers, and backfill inserts (existing Channel/DM read positions at
  the newest sequence; existing Thread root authors at the root and Reply authors at their earliest
  own Reply), so prior history is visible but not Unread after upgrade. Ticket 16 adds migration
  11's `message_mentions` table with its composite primary key, references, indexes, and
  live-Message/Conversation-match/active-Member/immutable-row triggers; existing data directories
  upgrade in place with no additional persistence, backfill, or env binding, and Mention rows are
  inserted on send, replaced on edit, and deleted on Tombstone inside the existing Message
  transactions.
- There is no zero-downtime upgrade: a restart briefly stops workerd and Caddy returns `503` for
  health-checked requests until recovery. Take a quiesced backup first: `scripts/backup.mjs` stops
  workerd gracefully (30s Compose grace period), copies the whole `/data` directory once SQLite has
  checkpointed, captures deployment configuration and pinned image metadata, restarts workerd in
  every path, and retains 7 nightly + 4 weekly snapshots. `scripts/restore.mjs` restores the data,
  configuration, and pinned image with `65532:65532` ownership and rolls back on failure. See
  [Backups](#backups), [Restore](#restore), and [Upgrade procedure](#upgrade-procedure).
  `confab_data` is the authoritative state; `proxy-data`/`proxy-config` are reissuable and
  excluded.
- The setup token rotates on restart until the first Admin completes setup; complete first-run
  setup before exposing a fresh deployment publicly.

## Backups

Confab backups are a host-side copy of the entire state directory plus deployment configuration and
pinned image metadata. `scripts/backup.mjs` takes it one of two ways. By default it takes an
[online snapshot](#online-backups): a short-lived helper container reads the live Workspace
databases and copies the stored files they list while chat keeps running. When the online snapshot
cannot be proven safe, or when you choose `CONFAB_BACKUP_MODE=quiesced`, it briefly stops `workerd`,
copies the whole `/data` directory (Workspace SQLite and local R2 Attachment bytes together), and
restarts `workerd` before returning. Either way the snapshot is the same kind of directory, passes
the same checks, and restores with the same `restore.mjs`. Local snapshots stay plain files in
`CONFAB_BACKUP_DIR`. To also keep an encrypted copy off this host, list
[backup destinations](#backup-destinations); the chat server itself never gets a route out or a
bucket key.

The host-side operations scripts are plain Node.js ESM files that use only Node built-ins plus the
host's `docker` and `docker compose` CLIs:

```sh
node scripts/backup.mjs
node scripts/restore.mjs --list
```

Host prerequisites for `scripts/backup.mjs` and `scripts/restore.mjs`:

- Docker Engine with Compose, and permissions to use the Docker socket (run as root, or as an
  operator in the `docker` group). The scripts stop/start the Compose `workerd` service, copy
  `/data` with `docker cp`, and use a short-lived root helper container on the pinned Caddy image to
  restore `/data` ownership. An operator who is not root cannot give a file group `65532`, so the
  restore uses the same helper (no network, only `CAP_CHOWN`, only that one file mounted) to give
  the restored env file group `65532` and to put back each file's previous owner on a rollback.
- The account that runs the scripts must be able to read the env file: own it as the Configuration
  section says, or run the scripts as root.
- For the online snapshot, Docker Engine 26 or newer (the helper mounts only the SQLite directory of
  the data volume writable, with `volume-subpath`). An older Docker makes each run fall back to
  stop-and-copy and say so; set `CONFAB_BACKUP_MODE=quiesced` to stop trying.
- Node.js 26 LTS on the host (the repository's pinned minimum). No `pnpm install` is required for
  the operations scripts because they import only `node:*` built-ins and sibling `.mjs` files;
  `pnpm backup`, `pnpm restore`, and `pnpm test:backup-restore` are convenience wrappers.
- A repository checkout containing `compose.yaml`, the env file (`CONFAB_ENV_FILE`, default
  `env/production.env`), `docker/Caddyfile`, `docker/production.Dockerfile`, `wrangler.jsonc`, and
  `package.json`/`pnpm-lock.yaml`/`scripts/build.mjs`. A snapshot records the build inputs and the
  Git commit so a restore can tell you whether the checkout still matches them.
- A backup destination path on the host (`CONFAB_BACKUP_DIR`, default `/var/backups/confab`)
  separate from the live data volume; see [Destination and permissions](#destination-and-permissions).

### What a backup captures

`scripts/backup.mjs` runs these steps. Steps 2 to 4 are the stop-and-copy method; an online run
replaces them with the [helper's snapshot](#online-backups) and never stops `workerd`:

1. **Preflight** (no service disruption): verifies the Compose/env/wrangler configuration, renders
   Compose, resolves the Compose project and `workerd` container, inspects the live `/data` mount,
   refuses a backup destination inside or containing the live data volume, captures image metadata
   and deployment configuration, and validates the Worker state layout. `CONFAB_PROJECT`, when set,
   must equal the project a plain `docker compose` uses. It also runs the restore's checks of
   `compose.yaml`, the env file, and the rendered configuration, and warns, naming each problem,
   when a restore would refuse this snapshot. The snapshot is still taken.
2. **Graceful stop:** `docker compose stop workerd` (SIGTERM, using the Compose
   `stop_grace_period` of 30s) stops the service and the script verifies the container exited with
   code `0`. A non-zero exit (for example `137`
   after `SIGKILL`) aborts the backup: the data directory is not considered quiesced and prior
   snapshots are untouched. If `workerd` was already stopped before the run, the script copies the
   quiescent data and leaves the service stopped; a previous non-zero exit code (unclean shutdown)
   makes the backup refuse until the service has been started and stopped gracefully.
3. **Full data copy:** `docker cp <workerd>:/data/.` copies the entire `/data` directory, including
   `confab-Workspace/` (SQLite metadata and Workspace DO database), `r2/` (local R2 objects,
   blobs, and lock files), and `cache/`.
4. **Immediate restart in every path:** `workerd` is started again immediately after the copy
   attempt, whether the copy succeeded or failed, before the snapshot is validated or committed.
   When `CONFAB_HEALTH_URL` is set, the script waits for `/api/health` to return `200`; otherwise
   it verifies the container is running. A stop/copy/validation/commit failure, or a signal
   (`SIGINT`, `SIGTERM`, `SIGHUP`, `SIGQUIT`), restarts `workerd`, removes partial staging, and
   exits non-zero. A stop that was cut short (for example by `systemctl stop`, whose SIGTERM also
   reaches the `docker compose stop` client) can leave `workerd` still shutting down; the script
   then waits up to the grace period plus 10 seconds for it to exit before it starts it, and checks
   health afterwards. The
   maintenance window is therefore the stop + copy + restart time; see
   [Maintenance window](#maintenance-window-and-failure-behavior).
5. **Quiescence checks:** the copied data must contain no `*.sqlite-wal` or `*.sqlite-shm` files,
   must contain at least one SQLite database under `confab-Workspace/`, and must contain local R2
   files under `r2/`. One pair is left out of the copy first, and the journal names it: an empty
   `<db>.sqlite-wal` beside its database in `confab-Workspace/`, with that database's `-shm`. The
   [online helper](#why-this-is-safe-to-run-beside-workerd) leaves that pair beside a database
   `workerd` had closed, and an empty log holds no data. A `-wal` that holds anything still fails
   the backup. The manifest records SQLite/R2 counts and the graceful stop exit code.
6. **Manifest and atomic commit:** every data and configuration file is hashed (SHA-256) into
   `manifest.json`. The snapshot is built in a hidden `.staging-*` directory and renamed into place
   atomically; replacing an existing same-date snapshot only happens after the new snapshot is
   complete (the prior snapshot is displaced only during the atomic swap).
7. **Weekly promotion and retention:** a Sunday backup is also promoted to an independent weekly
   snapshot, then the backup directory is pruned to 7 nightly + 4 weekly snapshots. Pruning runs only
   after the new nightly and any weekly promotion are complete.

In addition to `/data`, the snapshot records:

| Captured item | Details |
| --- | --- |
| Deployment configuration files | `compose.yaml`, the env file (`CONFAB_ENV_FILE`), `docker/Caddyfile`, `docker/production.Dockerfile`, `wrangler.jsonc`, `package.json`, `pnpm-lock.yaml`, and `scripts/build.mjs` (when present). Repo-relative files are stored under `config/files/<repo path>`; an env/compose file outside the repo is stored under `config/files/<name>` and its absolute path is recorded. File modes are recorded and restored. A restore writes back only `compose.yaml`, the env file, and `docker/Caddyfile`; it compares the build inputs (the Dockerfile, `wrangler.jsonc`, `package.json`, `pnpm-lock.yaml`, `scripts/build.mjs`) with the checkout's. |
| Rendered Compose | `config/compose.rendered.json` from `docker compose config --format json`, recording the resolved services, images, mounts, ports, project name, and excluded volumes. Metadata only; it is not restored as a source file. |
| Pinned image metadata | The production image ref and exact image ID (`image.app`), pinned `workerd` version and base image ref/ID (`image.pinned.workerd`, `image.workerdBase`), Caddy version and image ref/ID (`image.pinned.caddy`, `image.caddy`), Node build image tag, the Git commit/branch/dirty state when available, and `package.json` version. |
| Worker state layout | Worker name `confab`, Durable Object class `Workspace` with `sqlite` storage, SQLite directory `confab-Workspace/`, local R2 binding `FILES`, bucket `confab-attachments`, and R2 directory `r2/`. Restore checks that the snapshot's `wrangler.jsonc` records the same layout as the manifest. |
| Capture | How the snapshot was taken (`capture.mode`). For `quiesced`: whether `workerd` was running, graceful stop exit code/duration, maintenance window duration, and WAL/SHM counts. For `online`: the contract version, the R2 delete grace in the snapshot and read again after the copy, when the copy started and ended and how long it took, the budget, the databases that passed `integrity_check`, and the object counts. A version 1 manifest, written by an earlier release, has `quiescence` instead and is still read. |
| Deployment metadata | Compose project name, original compose/env paths, services, `/data` mount type/volume or bind source, Compose-level environment variables that affect paths (`CONFAB_ENV_FILE`, `CONFAB_HTTP_BIND`, `CONFAB_HTTPS_BIND`), and the excluded Caddy volumes. |

**Explicitly excluded and reissuable:** the Caddy certificate/ACME/autosave volumes (`proxy-data`,
`proxy-config`) are **not** backed up. Their names are recorded in `config.excludedVolumes` and
`deployment.excludedVolumes` so the exclusion is auditable. Caddy reissues certificates after a
restore or on a new host (subject to ACME rate limits); when using Caddy's internal CA locally the
root certificate changes and clients must re-trust it. Docker container images themselves are not
copied into snapshots; the exact image ID is recorded and restore requires that pinned image to be
available locally (or rebuilt from the recorded commit with the same pinned `workerd` version).

### Snapshot layout and naming

```text
<CONFAB_BACKUP_DIR>/
  nightly/
    nightly-YYYY-MM-DD/
      manifest.json
      data/                       # complete /data copy (SQLite + local R2 + cache)
      config/
        compose.rendered.json
        files/...                 # deployment configuration capture
  weekly/
    weekly-YYYY-Www/
      manifest.json
      data/                       # complete data copy (hard-linked or copied)
      config/...
```

`CONFAB_BACKUP_DIR` defaults to `/var/backups/confab`. The backup directory is created with
mode `0700`; it contains private chat data and deployment configuration. A warning is logged if an
existing destination is accessible to group or other users.

- **Nightly id:** `nightly-YYYY-MM-DD`, where the backup date is the host-local calendar date at run
  time. Use `CONFAB_BACKUP_DATE=YYYY-MM-DD` (or `scripts/backup.mjs --date YYYY-MM-DD`) to inject
  a deterministic date for tests or manual runs. Dates are validated as real calendar dates.
- **Weekly id:** `weekly-YYYY-Www`, where `YYYY-Www` is the ISO-8601 week of the promoted nightly's
  backup date. The weekly directory sits under `weekly/`.
- **Manifest:** `manifest.json` has `schemaVersion: 2`, `complete: true`, `kind`, `id`, `backupDate`,
  `weekday` (ISO Monday=1..Sunday=7), `week`, `createdAt`, `promotedFrom`/`promotedAt`, `tool`,
  `deployment`, `worker`, `image`, `capture`, `data` (top-level entries, file count/total bytes,
  per-file `path`/`size`/`sha256`), `config` (per-file `name`/`originalPath`/`scope`/`storage`/
  `size`/`sha256`/`mode`, rendered Compose, excluded volumes), and `retention`. Invalid or
  unrecognized directories under `nightly/` or `weekly/` are never counted for retention and are
  never pruned automatically; the script logs a warning so an operator can inspect them. A
  version 1 manifest, written by an earlier release, is still read.

### Weekly promotion rules

- **Promotion day:** Sunday by default (ISO weekday 7). Change it with
  `CONFAB_WEEKLY_PROMOTION_WEEKDAY` (ISO number `1`-`7` or a name such as `sunday`, `mon`).
- After a nightly snapshot commits, if its backup date falls on the promotion weekday, the script
  creates `weekly/weekly-YYYY-Www` for that date's ISO week. The weekly snapshot is a complete,
  independently restorable snapshot: its manifest has `kind: "weekly"`, `id`, `promotedFrom:
  "nightly-YYYY-MM-DD"`, `promotedAt`, `createdAt` (promotion time), and the same data/config/image/
  Worker metadata.
- Data and configuration files in the weekly snapshot are hard-linked to the promoted nightly's
  files when the backup filesystem supports hard links (no extra data bytes), falling back to full
  copies otherwise. Deleting the source nightly during retention never affects the weekly snapshot.
- If no backup runs successfully on the promotion weekday (or weekly promotion fails), no weekly
  snapshot is created for that week and prior weekly snapshots remain untouched. Choose a promotion
  weekday that matches your schedule; a failed weekly promotion exits non-zero after committing the
  nightly, and retention pruning is skipped for that run.

### Retention pruning

After each successful backup and any weekly promotion, the script discovers complete snapshots from
their manifests and applies:

- **Nightly:** keep the newest **7** snapshots by backup date; prune older ones oldest-first.
- **Weekly:** keep the newest **4** snapshots by ISO week; prune older ones oldest-first.
- `CONFAB_RETENTION_NIGHTLY` / `CONFAB_RETENTION_WEEKLY` override the counts (defaults
  `7`/`4`). The new nightly (and its weekly promotion) is always protected from pruning.

A Sunday snapshot normally counts as both a nightly and that week's weekly, so the retained set is
generally 7 nightly directories plus 3-4 older weekly directories. Weekly snapshots promote from a
nightly, so a weekly whose source nightly has been pruned remains restorable (this is verified by
`pnpm test:backup-restore`: `weekly-2026-W47` remains after `nightly-2026-11-22` is pruned).

Retention is conservative on failure:

- A failed backup (stop, copy, quiescence, manifest, commit, promotion, or prune) exits non-zero;
  no pruning happens before the new snapshot is fully committed, so prior good snapshots are never
  deleted by a failed run.
- Unrecognized or invalid snapshot directories are excluded from retention counts and never deleted
  automatically; their presence is reported as a warning.
- Stale `.staging-*` and `.replaced-*` directories from an interrupted run are removed after the
  operation lock is acquired. An exclusive `.backup.lock` in the backup directory prevents
  concurrent backup/restore runs; a stale backup or restore lock after a crash must be removed by an operator after
  confirming no backup/restore is running.

### Destination and permissions

- **Separate from live data:** `CONFAB_BACKUP_DIR` must not be the live `/data` volume or a path
  inside it, and must not contain the live data volume; the script refuses both cases before
  stopping `workerd`. Prefer a different filesystem, disk, or host for host-loss protection. The
  script warns if the destination is inside Docker's storage (`/var/lib/docker`).
- **Size:** the backup destination needs space for up to 7 nightly and 4 weekly snapshots. Hard
  links keep weekly snapshots close to the size of one data directory where supported; if hard
  links are unavailable, budget roughly 11 copies of `/data`. `/data` size is dominated by
  Attachment bytes.
- **Permissions:** snapshots contain all Workspace data (including private Channels and DMs) and
  deployment configuration. Keep `CONFAB_BACKUP_DIR` mode `0700` owned by the backup/restore
  operator (root for the systemd unit). A backup run tightens an existing backup directory to mode `0700`. `CONFAB_ENV_FILE` must remain readable by `workerd`
  (UID/GID `65532`) without world access: mode `0640`, group `65532`, owned by the account that runs
  the scripts (see Configuration). A restore keeps that ownership.
- **No repository storage:** never point the backup directory at the repository checkout or Docker
  build context.

### Scheduling

Run the backup daily at **03:00 host time** by default, off-hours for your team. A systemd service
and timer are provided under `deploy/systemd/`:

```sh
sudo install -d -m 0700 -o root -g root /var/backups/confab
sudo install -d -m 0755 /etc/confab
sudo install -m 0600 env/backup.env.example /etc/confab/backup.env
sudo editor /etc/confab/backup.env        # set CONFAB_BACKUP_DIR, CONFAB_HEALTH_URL, etc.
sudo install -m 0644 deploy/systemd/confab-backup.service /etc/systemd/system/
sudo install -m 0644 deploy/systemd/confab-backup.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now confab-backup.timer
sudo systemctl start confab-backup.service    # run once now to verify
journalctl -u confab-backup.service -n 100
```

With [backup destinations](#backup-destinations) the same run also uploads and verifies each
snapshot after `workerd` is back up, one destination at a time, each within its
`CONFAB_DEST_<ID>_BUDGET_MINUTES` (default 60). `TimeoutStartSec` in the service must cover the
longest the run can take, which is the sum of these limits:

| Part | Limit | Default |
| --- | --- | --- |
| Waiting for a [restore drill](#restore-drill) that holds the lock to give way | fixed | 5 min |
| The online attempt (`CONFAB_BACKUP_MODE=online`): checking and pulling the helper image, then the helper's budget and a 2 minute margin | 11 minutes, `CONFAB_BACKUP_ONLINE_BUDGET_SECONDS`, 2 minutes | 73 min |
| Stopping `workerd`, when the run falls back or `CONFAB_BACKUP_MODE=quiesced` | the Compose `stop_grace_period` plus 30 seconds | 1 min |
| Copying `/data`, in the same cases | `CONFAB_COPY_TIMEOUT_SECONDS` | 60 min |
| Restarting `workerd` | `CONFAB_HEALTH_TIMEOUT_SECONDS` (15 seconds without a health URL) | 1 min |
| Preflight, hashing the copy, commit, pruning, ping | no limit of their own; allow a margin | 10 min |
| Posting the [status to the Workspace](#backup-status-for-admins) (only with a token): checking and pulling the helper image, which an online attempt that fell back or was skipped can leave to it, then the post | 11 minutes, 20 seconds | 12 min |
| Checking and pulling the restic image (only with destinations) | 1 minute plus 10 minutes | 11 min |
| Uploads | the sum of every destination's budget | 60 min each |

With the defaults that is 161 minutes (173 with a status token) plus 60 minutes per destination: 281
minutes (293) for two destinations. The two methods are counted together because an online run that fails at its limit
falls back to the other in the same run; a night that needs the fallback after a full online budget
is rare, but the unit must survive it. The shipped `TimeoutStartSec=6h` (360 minutes) fits three
destinations at the default budget and not four. Raise it when you add a destination or raise a budget, for example for the
first upload of a large Workspace over a slow link. At the start of each run under systemd, the
script reads the unit's `TimeoutStartSec` and logs a warning that names these numbers when it is too
short. When `TimeoutStartSec` runs out, systemd sends SIGTERM: the run stops the running upload,
records that destination and every later one as `interrupted` in `status.json`, releases its lock,
and exits. During the uploads that takes seconds. If the signal lands while `workerd` is being
stopped, the run first waits for that stop to finish, then restarts `workerd` and waits for it to
answer, and only then ends. The bound is the Compose `stop_grace_period` plus 10 seconds, 5 seconds
to start `workerd`, `CONFAB_HEALTH_TIMEOUT_SECONDS` (15 seconds without a health URL), 20
seconds to post the status when [a status token is set](#backup-status-for-admins), and 10
seconds for the ping: 135 seconds with the defaults and a token (115 without), inside the unit's
`TimeoutStopSec=150s`. A
longer grace period or health timeout can push it past `TimeoutStopSec`, and then systemd's SIGKILL
can leave `workerd` stopped and the lock behind. The script reads the unit's `TimeoutStopSec` at the
start of each run under systemd and logs a warning that names these numbers when it is too short;
raise `TimeoutStopSec` or lower the grace period or the health timeout. A destination that never
gets its turn therefore shows `interrupted`, not its last success.

The timer starts one run a day. If a run is still going when the timer fires again (possible only
when `TimeoutStartSec` and the budgets add up to more than a day), systemd does not start another
run, so that day has no new snapshot. The script warns when its limits add up to more than a day.

Edit the unit paths (`/opt/confab`, `/usr/bin/node`) if the checkout or Node 26 binary live
elsewhere. `OnCalendar=*-*-* 03:00:00` with `Persistent=true` runs a missed backup after host
downtime. Backups still run when Docker is up; if `docker` is unavailable the service fails
visibly and no snapshots are pruned.

Equivalent cron entry (if you prefer cron, e.g. `/etc/cron.d/confab-backup`, mode `0644`):

```cron
SHELL=/bin/sh
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
0 3 * * * root cd /opt/confab && sh -c '. /etc/confab/backup.env; exec /usr/bin/node scripts/backup.mjs' >>/var/log/confab-backup.log 2>&1
```

`/etc/confab/backup.env` is shell-compatible `KEY=value`; see `env/backup.env.example`. Ensure
the cron log is rotated (or use systemd/journald, which captures the same stdout/stderr). The
backup date is the host-local date at run time, so the 03:00 schedule determines both the snapshot
name and which day is promoted to weekly. For a manual run:

```sh
sudo sh -c '. /etc/confab/backup.env; exec node scripts/backup.mjs'
# or from the repository with a minimal environment:
sudo CONFAB_BACKUP_DIR=/var/backups/confab \
  CONFAB_HEALTH_URL=https://chat.example.com/api/health \
  node scripts/backup.mjs
```

`CONFAB_HEALTH_URL` is optional; set it to the public `/api/health` URL so the script verifies
the app came back after the restart. For local Caddy internal-CA deployments, also set
`CONFAB_HEALTH_CA` to Caddy's root certificate.

### Online backups

`CONFAB_BACKUP_MODE` chooses the method. `online` is the default and `quiesced` is the stop-and-copy
method that every earlier release used. `node scripts/backup.mjs --mode quiesced` overrides the
setting for one run. Online is the default because the nightly run then needs no outage, and
because every doubt falls back to the old method in the same run: an operator who changes nothing
gets a snapshot at least as good as before. Choose `quiesced` when you want the stop, or when your
Docker is older than 26.

| Setting | Default | Meaning |
| --- | --- | --- |
| `CONFAB_BACKUP_MODE` | `online` | `online` or `quiesced`. |
| `CONFAB_BACKUP_ONLINE_FALLBACK` | `quiesced` | What an online run that cannot proceed does: `quiesced` takes the snapshot the old way in the same run, `fail` fails the run and touches nothing. |
| `CONFAB_BACKUP_ONLINE_BUDGET_SECONDS` | `3600` | The most the online copy may take. The effective limit is the smaller of this and half the R2 delete grace, in whole seconds rounded down. |
| `CONFAB_SNAPSHOT_HELPER_IMAGE` | `node:26.12.1-trixie-slim`, by digest | The helper's image. The default is one of the pinned images; the run pulls it once if the host lacks it. |

A value that is not recognised never stops the nightly run. The run says so and uses the
stop-and-copy method.

#### What an online run does

1. Under the backup lock, it reads the restore state of `/data`. Only `idle` and `leftover` (a
   finished restore's leftovers, which a snapshot does not copy) take the online path. Any other
   state (`split`, `partial`, `swapped`, `legacy`, `undoing`, `unknown`) or a stopped `workerd` uses
   the stop-and-copy path, whose rules for an interrupted restore
   ([Interrupted or partial restore](#interrupted-or-partial-restore)) are unchanged. The journal
   names the reason. A restore never runs at the same time: it takes the same lock.
2. It records the `workerd` container's id, start time, and restart count, and starts the helper:
   a container named `confab-online-snapshot-<random>` and labelled like every data helper
   (`org.confab.data-helper`), with no network, no capabilities, `no-new-privileges`, a read-only
   root file system, a limit of 64 processes, and the account `workerd` runs as (`65532:65532`).
   It mounts `/data` read-only, the Worker's SQLite directory (`confab-Workspace/`) writable, and
   the staging directory. Nothing else is writable, so it cannot change an R2 file, and it is
   removed with `docker rm -f` on a timeout or a signal.
3. In the helper, every database in `confab-Workspace/` must be in WAL mode and the data directory
   must hold only what the helper knows (see [What makes it fall back](#what-makes-it-fall-back)).
   It then runs `VACUUM INTO` on each database from a read-only connection. Each is one read
   transaction, so each output is one transaction-consistent state.
4. From the copy of the Workspace database (never from the live one) it reads `backup_contract`
   and `r2_object_references`, and refuses a contract version it does not know. It copies exactly
   the objects that view lists: the metadata file named by the md5 of `confab-attachments/<key>` and
   every blob that file names, checking the key inside the file and each blob's size. A missing
   `required = 1` object fails the snapshot (`reference_missing`, naming the Attachment). A missing
   `required = 0` object, a pending Avatar or an upload still streaming, is counted and left out. An
   Attachment attached before the contract Migration that has no file is a warning, as in a
   stop-and-copy backup.
5. It takes the time again, reads the grace from the live database, and requires the time from the
   first `VACUUM INTO` to the end of the file copy to be under the smaller of the grace in the
   snapshot and the grace now, and under the budget (at most half the grace). Then it runs
   `PRAGMA integrity_check` and `PRAGMA foreign_key_check` on every copy.
6. The host checks that `workerd` is the same container run it saw before (same id, start time,
   and restart count, still running). If it restarted, the snapshot is refused: a restart can
   change the grace, and the Worker rewrites it at every start. Then the host hashes every file in
   the staging tree and checks it as part of the online attempt: the tree must pass the
   stop-and-copy checks (no `-wal` or `-shm`, a database, R2 files), match the file count, bytes,
   and databases the helper reported, and give a `capture` that `validateManifest` accepts (a copy
   no longer than its budget and shorter than its grace). A failure is `online_check_failed` and
   falls back like any online failure. Then it writes the manifest and commits as for any
   snapshot. The manifest's `capture` records `mode: "online"`, the contract version, both graces,
   the times the copy started and ended, the budget, the databases checked, and the object counts.

Files in `r2/` that no row of the snapshot references (an upload that finished after the databases
were read, or a deleted file waiting out its [grace](#deleted-files-stay-on-disk-for-6-hours)) are
not copied. A restore of the snapshot has no row for them, so nothing is lost. The helper counts
them in the journal. `metadata.sqlite`, workerd's own alarm table, is copied a moment after the
Workspace database; it holds only the schedule of the Workspace's maintenance alarm, which the
Worker sets again at every start, so the skew is harmless.

#### Why this is safe to run beside workerd

These are the documented facts the design rests on, and what was measured here.

- **WAL readers do not block writers.** The SQLite documentation on write-ahead logging
  (<https://sqlite.org/wal.html>) says readers do not block writers and a writer does not block
  readers, and that all processes using a WAL database must be on the same host. `workerd` stores
  each Durable Object's data as `<id>.sqlite`, with `-wal` and `-shm` files while it runs, in the
  directory named by its `localDisk` storage setting
  (<https://github.com/cloudflare/workerd/blob/main/src/workerd/server/workerd.capnp>, marked
  experimental). The 4 KB main file is not a database copy: the data sits in the log, so a file copy
  of a running `/data` is wrong, and the helper never makes one.
- **`VACUUM INTO` is a consistent snapshot.** <https://sqlite.org/lang_vacuum.html> describes it as
  transactional, a consistent snapshot of the original database, written to a new file and synced
  when `synchronous` is `NORMAL` or `FULL`.
- **The reader holds back checkpoints, not writes.** A long read transaction stops a checkpoint
  from finishing and the log from being reset, so the log grows while the copy runs. It does not
  block `workerd`'s writes. The copy of a Workspace database takes seconds, not hours: the test
  below measured 79 to 109 ms for the whole copy of about 20 MB of data and files.
- **Locks.** SQLite on Unix uses POSIX advisory locks, and the WAL index is shared memory in the
  `-shm` file, locked with the same kind of lock. Both work between containers that share a local
  file system: the helper and `workerd` use the same files through the same kernel. They fail on
  network file systems and some FUSE mounts, so the helper reads `/proc/self/mountinfo` and accepts
  only `ext2`, `ext3`, `ext4`, `xfs`, `btrfs`, `tmpfs`, `zfs`, `f2fs`, and `overlay`. Anything else
  is `online_impossible`.
- **The reader must write the `-shm` file.** A read-only mount of the volume does not work: SQLite
  must update the wal-index while it reads. Measured here (SQLite 3.54, Node 26.12.1): a database
  opened read-only on a read-only mount fails with `unable to open database file` while
  `workerd`'s log is non-empty, and `readonly_shm=1` did not help. Since 3.22.0 SQLite can open a
  read-only WAL database only if the `-shm` and `-wal` files exist or can be created, or the database
  is `immutable`, and `immutable=1` would ignore the log and read the 4 KB main file only. So the
  helper mounts `/data` read-only and only the SQLite directory writable (a second mount with
  `volume-subpath`, Docker 26 or newer). What it writes there is SQLite's own side files and
  nothing else: its connections are read-only, so it cannot change a table, and it never runs a
  checkpoint. While `workerd` has a database open, that is the `-shm` file's contents, the
  wal-index that every WAL reader updates. When `workerd` has closed a database (it evicts a
  Durable Object that nothing has reached for about 10 seconds, and SQLite then deletes the `-wal`
  and `-shm`), the read-only connection creates an empty `-wal` and a `-shm` and cannot delete them
  when it closes. `workerd`'s stop does not remove them either: it removes only the files of
  databases it has open. They stay until `workerd` next opens and closes that database, they hold
  no data, and the stop-and-copy method leaves an empty `-wal` and its `-shm` out of its copy (see
  [What a backup captures](#what-a-backup-captures)). Caddy's health probe reaches the Durable
  Object every 5 seconds, so on the shipped stack this happens only while Caddy is down. One rarer
  case leaves a `-wal` that is not empty: if `workerd` writes to a database and then closes it while
  the helper is still reading it, `workerd` cannot checkpoint on that close and the `-wal` keeps its
  committed frames. The live data is intact and `workerd` folds the log in when it next opens that
  database, but until then the stop-and-copy method refuses the copy (`copy_failed`), because a
  non-empty `-wal` is never left out. A write to
  anything under `r2/` or to a top-level name fails with a read-only file system error.
- **Rollback-journal databases.** A reader of a database that is not in WAL mode takes locks that
  block the writer, so the helper checks `PRAGMA journal_mode` on every database first and refuses
  any that is not `wal`.

#### What makes it fall back

Each of these is recorded in `status.json` as `local.onlineFallback` with its code (see
[Failure codes](#failure-codes)), and with `CONFAB_BACKUP_ONLINE_FALLBACK=quiesced` the same run
takes the stop-and-copy snapshot. With `fail` the run fails with the code, no snapshot is committed,
and `workerd` was never touched.

| Cause | Code |
| --- | --- |
| A restore state other than `idle` or `leftover`; Docker older than 26; the helper image missing and not pullable; a data directory the helper does not know (a top-level entry other than the two directories and an empty `cache/`, a file in the SQLite directory that is not a database or its `-wal` or `-shm`, a symlink, a `cache/` holding files); a file system that cannot share locks; a database not in WAL mode; no `backup_contract`, or a version this script does not know; object metadata that does not name the key its file name was computed from (workerd's local R2 layout changed); `workerd` restarted or replaced during the copy; a signal is not a fallback, it is `interrupted` | `online_impossible` |
| The copy took longer than the budget, than half the grace, or than either grace reading | `online_budget_exceeded` |
| A required object missing or of the wrong size | `reference_missing` |
| `integrity_check` or `foreign_key_check` failed on a copy; the staging tree fails the snapshot checks or differs from the helper's report; the capture is one `validateManifest` would refuse | `online_check_failed` |

A fallback that follows a failed online attempt removes the partial staging tree first. Nothing
online leaves `workerd` stopped (the online path never stops it), a helper container, a staging
directory, or the lock: the run removes the helper by name on a timeout, a signal, or an exit it
did not expect, the next run removes any helper a killed run left behind, and stale staging is
cleaned as for any run. A SIGKILL to the backup process can leave the helper container running for
the rest of its budget; it exits on its own, and a run that finds it still running records
`online_impossible` and falls back, since two helpers must not read at once. The ownership of the staging tree is given to the helper's account for the run and
given back afterwards, with a root helper holding only `CAP_CHOWN` if the account that runs the
backup is not root.

#### What the test proves

`pnpm test:backup-online` (a CI job beside `backup-restore`) starts the production stack with a
30 second delete grace, so deleted Attachments really leave the disk during the test. Four signed-in
workers send Messages in two Channels, upload and attach Attachments, delete Messages that carry
them, and change the Avatar, continuously. It takes online snapshots under that load and checks each:
no failed request, `integrity_check` and `foreign_key_check`, gapless Message sequences, each
worker's Messages a prefix of what it sent, and every required object byte for byte against what
the workers uploaded. It then restores each snapshot into a fresh stack with the unchanged
`restore.mjs` and reads it through the public API: sign-in, the Messages, every stored Attachment's
bytes, the Avatar's bytes. Before the load it checks the [status post](#backup-status-for-admins): a
backup with a token shows its snapshot id on the Admin route, a wrong token leaves the run
successful, a failed run that cannot write `status.json` shows as failed and still does after a
restore drill that passes, and SIGTERM while the post waits on a paused `workerd` leaves no container. It also runs the guards against the real stack: no helper image (a
fallback, and a failure with `fail`), `workerd` restarted during the copy, SIGTERM and SIGINT while
the helper runs, a helper report that does not match the staging tree (a fallback, and a failure
with `fail`), a stop-and-copy fallback that fails too on a non-empty `-wal` (`status.json` keeps the
online code), a required file missing from the volume, and, with Caddy stopped so that `workerd`
evicts the idle Durable Object, a helper read of the closed database followed by a stop-and-copy
fallback that leaves the helper's empty `-wal` and `-shm` out and commits. After each, `workerd` is running, no
helper container exists, and no staging directory or lock is left. What it does not prove: a file
system other than the host's, a Docker older than 26, and a copy that outlasts the grace (the helper's
unit tests drive that with a clock).

### Maintenance window and failure behavior

The stop-and-copy method (`CONFAB_BACKUP_MODE=quiesced`, or the fallback of an online run) stops
`workerd` for the duration of the stop, copy, and restart. An online snapshot has no outage at all. The outage is typically well under a few seconds for a small deployment, and grows
with `/data` size and disk speed (Attachments dominate). During that window Caddy's active health
check marks the upstream down and returns `503`; WebSocket clients reconnect after recovery.
Schedule backups off-hours and expect this brief maintenance window. The copy is a plain filesystem
copy while stopped, so no filesystem-specific snapshot support is required.

Failures are visible: the script logs to stdout/stderr, exits non-zero, and systemd/cron records the
failure. On any failure:

- `workerd` is restarted if this run stopped it (including copy failures and interrupts).
- Partial staging directories are removed and the operation lock is released.
- Prior snapshots are never pruned or deleted.
- If the nightly committed and a later weekly promotion or prune failed, the new nightly remains
  complete, the uploads to any destinations still run, and the error is reported (`unknown` in
  `status.json`); the next successful run retries promotion/pruning.

If the backup process or host is killed abruptly (`SIGKILL`, power loss) while `workerd` is
stopped, the script cannot run its cleanup/restart path: `workerd` may remain stopped, and a stale
`.backup.lock` and `.staging-*` directory may remain. Start the stack (`docker compose up -d`),
confirm `/api/health`, remove the stale lock once you have confirmed no backup is running, and
rerun; stale staging is cleaned automatically. Prior snapshots are still intact.

### Backup status for Admins

Admins can see the last backup on the Workspace settings page, under **Backups**: the last success,
snapshot id, size and last attempt of the local snapshot and of each destination, when a destination
was last verified, the last restore drill, failures and run problems in words, a warning when the
last local success is more than 36 hours old (or more than 5 minutes ahead of the server's clock), and a note when a run had to stop chat to take its
snapshot. With no backup destination it says that backups are kept on this server only. Members do
not see the section.

`workerd` cannot read host files, so the host pushes: a backup run or a restore drill posts the
status it records in `status.json` to `workerd` over the private `backend` network. It posts what
this run recorded, not the file, so when `status.json` cannot be written (a full disk, for example)
Admins still see this run's outcome and never an earlier one as if it were new. A drill knows the
last run only from that file, so its post says that it is a drill, and the Worker adds the drill's
outcome to the report it holds unless the file's run is the later one. A run that fails before it
takes the backup lock (no Docker, no `workerd` container, another run holding the lock) records and
posts nothing, and the page shows the last report growing old. To set it up:

1. Make a token on the host, readable only by the account that runs the backup:

   ```sh
   sudo install -d -m 0755 /etc/confab
   sudo sh -c 'umask 077; openssl rand -hex 32 > /etc/confab/backup-status.token'
   ```

2. Put its SHA-256 in `env/production.env`. The token itself never goes in that file:

   ```sh
   sudo sh -c 'printf %s "$(cat /etc/confab/backup-status.token)" | sha256sum'
   ```

   ```sh
   BACKUP_STATUS_TOKEN_SHA256=<the 64 hex characters>
   ```

3. Restart `workerd` so it reads the setting: `docker compose up -d --force-recreate workerd`.
4. Tell the scripts where the token is, in `/etc/confab/backup.env`:

   ```sh
   CONFAB_BACKUP_STATUS_TOKEN_FILE=/etc/confab/backup-status.token
   ```

5. Run a backup. Its log says `The backup status was posted to the Workspace.`, or why not.

The token file must be a regular file (not a symbolic link), mode `0600` or `0400`, owned by the
account that runs the backup, and hold 32 to 512 characters with no spaces. The post runs in a
throwaway container of the snapshot helper image (`CONFAB_SNAPSHOT_HELPER_IMAGE`), on the
project's `backend` network only, with a read-only root filesystem, no capabilities, and two
read-only mounts: the token file and the script that posts. The status goes in on its standard input.
It does not mount `/data`. The script on the host never reads the token, so it is not in an argument, an environment
variable, or a log. The container is removed after 10 seconds if it has not finished, and a signal
to the run does not leave it behind. **A post that fails is logged and changes neither the run's
exit status nor its snapshot.** The next run posts again. A run whose status the scripts themselves
refuse, which would be a bug in them, is neither recorded nor posted: it exits non-zero and sends the
`/fail` ping, and a snapshot it committed is kept.

The route the host posts to, `POST /api/internal/backup-status`, is not reachable from outside:

- The shipped `docker/Caddyfile` answers 404 for everything under `/api/internal/`, before it
  proxies. It proxies only a well-formed path, and answers 404 for a target with an empty, `.` or `..`
  segment, a segment that starts with `..`, an encoded dot, slash or backslash (`%2e`, `%2f`, `%5c`),
  or no path at all (`x:http://localhost/...`). Confab has no such path and no browser sends one from it.
- The Worker refuses any request with `X-Confab-Client-Ip`, which Caddy sets on all it forwards.
- The Worker refuses any request without the token, and has no such route at all while
  `BACKUP_STATUS_TOKEN_SHA256` is unset.

**If you use your own proxy or Caddyfile**, do both of these:

1. **Set `X-Confab-Client-Ip` to the client's address on every request you forward**, replacing any
   value the client sent. This is what tells the Worker that a request came from outside. Do not only
   remove the header: a request without it looks like one from the private network, and then the
   token is the only guard. Rate limits need the header too (`TRUST_PROXY_CLIENT_IP`).
2. Refuse `/api/internal/` and every target that is not a well-formed path, as the shipped Caddyfile
   does (`@malformed`). Do not rely on a rule that names the path alone. A proxy and the Worker can
   read one target differently: Caddy reads `/a%2fb/../api/internal/backup-status` as
   `/a/api/internal/backup-status` and finds no path in
   `x:http://localhost/api/internal/backup-status`, and the Worker reads both as the route.

Every refusal is the same 404 an unknown route gives, so a failed post says only "404". Check that
the hash matches the token, that `workerd` was recreated after you set it, that no more than 30
posts with the token arrived in the last hour (`BACKUP_STATUS_RATE_LIMIT_MAX`), and that the scripts
and the running image are the same version of Confab: the Worker takes only the `status.json`
version it knows, so after an upgrade run the image that matches the checkout (pull it, or rebuild it if you
build your own). Requests without the token are not counted against that limit.

The Workspace keeps one report, the last one posted, in its database. While
`BACKUP_STATUS_TOKEN_SHA256` is unset the page does not show it. A restored database carries the
report that was in it when the snapshot was taken, so after a restore the page shows that old report,
with its old times, until the next backup or drill posts.

A status on a page helps only someone who looks. To be told when backups stop, set
`CONFAB_BACKUP_PING_URL` ([Notice a backup that did not run](#notice-a-backup-that-did-not-run)).

### Backup destinations

A backup destination is a second place for each snapshot: an S3-compatible bucket (AWS S3,
Backblaze B2 through its S3 API, Wasabi, Cloudflare R2, MinIO), Backblaze B2 natively, Azure Blob
Storage, Google Cloud Storage, a [restic REST server](https://github.com/restic/rest-server), or a
local path such as a mounted NAS. After the local nightly commits, the backup script uploads it to
every destination you list, encrypted, checks the upload, and applies that destination's retention.
With no destination set (the default), nothing changes: backups stay local and plain.

The chat server is not involved. `workerd` keeps no route to the internet and never sees a bucket
key or the repository password. The host script runs [restic](https://restic.net) in a short-lived
container (the image is pinned by digest in `PINNED_IMAGES.restic`, restic 0.20.0). The container
runs as the account that runs the backup, with a read-only filesystem, no Linux capabilities, and
`no-new-privileges`. It mounts only the committed snapshot (read-only), its cache, the password file
(read-only), and, for a local destination, the repository path. A remote destination uses Docker's
default bridge, so its traffic leaves through the host's NAT like any container's; a local path runs
with no network. It never joins the Compose network. See
[ADR 0009](adr/0009-restic-backup-destinations.md).

A destination is also where a restore comes from when the host or the local snapshots are gone:
see [Restore from a destination](#restore-from-a-destination), and [Restore drill](#restore-drill),
a weekly check that the newest snapshot in a destination restores.

#### Set up a destination

1. **Create the bucket** at your provider, empty and private. Create a key limited to that bucket
   that can list, read, write, and delete in it. restic deletes its own lock files and, during
   pruning, old data, so a key without delete permission fails. Turn on the provider's
   versioning or object lock with a lifecycle rule if you want a deleted backup to stay
   recoverable for a few days; this is recommended and has **not** been tested with restic's lock
   files (a key that cannot delete may break uploads). For a local path, mount the NAS and create the
   directory; it must be writable by the account that runs the backup and must not be inside the
   live data volume, the repository checkout, or `CONFAB_BACKUP_DIR`.
2. **Write the credentials file** (not needed for a local path): plain `KEY=value` lines, no
   quotes, mode `0600`, owned by the account that runs the backup, not a symlink. For S3:

   ```sh
   sudo install -d -m 0700 /etc/confab
   sudo install -m 0600 /dev/null /etc/confab/dest-offsite.credentials
   sudo editor /etc/confab/dest-offsite.credentials
   # AWS_ACCESS_KEY_ID=...
   # AWS_SECRET_ACCESS_KEY=...
   ```

   Only these keys are accepted: `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`,
   `AWS_DEFAULT_REGION`, `B2_ACCOUNT_ID`, `B2_ACCOUNT_KEY`, `AZURE_ACCOUNT_NAME`,
   `AZURE_ACCOUNT_KEY`, `AZURE_ACCOUNT_SAS`, `AZURE_ENDPOINT_SUFFIX`, `GOOGLE_PROJECT_ID`,
   `RESTIC_REST_USERNAME`, `RESTIC_REST_PASSWORD`. Any other key, or any line that is not
   `KEY=value`, keeps that destination from uploading (`config_invalid`) and names the line number (never the key or the value, so a pasted
   `<key id>=<secret>` line does not put the key id in the journal). That keeps this file from setting
   restic's own options.

   For Google Cloud Storage (`gs:`), put `GOOGLE_PROJECT_ID=<project>` in the credentials file and
   name a service-account key (the JSON file from the Google Cloud console) in
   `CONFAB_DEST_<ID>_GOOGLE_CREDENTIALS_FILE`. That file gets the same checks as the others (mode
   `0600` or `0400`, owned by the runner, not a symlink, and it must be a JSON object). It is mounted
   read-only into the restic container, and `GOOGLE_APPLICATION_CREDENTIALS` points at it. Short-lived
   access tokens (`GOOGLE_ACCESS_TOKEN`, about an hour) are not accepted, because a nightly run cannot
   renew them.
3. **Add the destination** to `/etc/confab/backup.env` (every setting is in
   `env/backup.env.example`):

   ```sh
   CONFAB_DESTINATIONS=OFFSITE
   CONFAB_DEST_OFFSITE_REPOSITORY=s3:https://s3.eu-central-003.backblazeb2.com/confab-backups/prod
   CONFAB_DEST_OFFSITE_PASSWORD_FILE=/etc/confab/dest-offsite.password
   CONFAB_DEST_OFFSITE_CREDENTIALS_FILE=/etc/confab/dest-offsite.credentials
   ```

   The repository value takes `s3:`, `b2:`, `azure:`, `gs:`, `rest:`, or an absolute path, with no
   keys in it. `sftp:` and `rclone:` are not supported. Use `https://` endpoints: the content is
   encrypted either way, but TLS hides the sizes and timing from the network. A `rest:http://`
   repository with a credentials file is refused unless its host is `localhost`, a loopback address,
   or a private IPv4 address (10/8, 172.16/12, 192.168/16), because the REST server's basic auth would
   cross the network in clear text.

   **One repository per install.** Every snapshot an install uploads carries the restic host
   `confab-<Compose project>`, and retention works per host. Two installs with the same project name
   (the default is `confab`) that share a repository would prune each other's snapshots.
4. **Create the repository, once**:

   ```sh
   sudo sh -c '. /etc/confab/backup.env; exec node scripts/backup-init-destination.mjs OFFSITE'
   # or: pnpm backup:init-destination OFFSITE
   ```

   Init needs the production stack running, as the backup does: it finds the live data volume
   through the `workerd` container and refuses a local repository inside it, by real path (a symlink
   does not get around this). If the password file does not exist, this creates it with a random
   256-bit password (mode `0600`) and prints where it is, never the password. If init fails after
   `restic init` started, the new password file is kept, because the repository may already exist with
   it; rerun init and it reuses the file. Init does nothing to a repository that already opens. It
   refuses a location that holds snapshots that are not Confab's, and one that holds another
   install's snapshots (another restic host) unless you add `--allow-other-install`. Use that flag
   only when it is the same install under a new Compose project name.
5. **Keep an offline copy of the password file** before the next backup. See below.
6. **Run a backup** (`sudo systemctl start confab-backup.service`) and read the journal: each
   destination reports `uploaded and verified`, or a failure code.

#### The password file, and what losing it means

Every file in the repository is encrypted and authenticated with keys derived from the password
(restic: AES-256 and Poly1305-AES, the keys wrapped with scrypt). **If you lose the password file,
every snapshot in that destination is unreadable, by you, by restic, and by anyone else. There is no
recovery.** Losing this host and the password together is the case a destination exists for, so a copy
kept only on the host is not a copy. Store one in a password manager or a printed copy in a safe,
and check that you can read it.

The password is as sensitive as `env/production.env`. A snapshot holds the env file (session
secrets, and `SMTP_PASSWORD` if set), and whoever has the password and the bucket can read every
Message, including private Channels and direct messages, and can plant a snapshot with any
database contents. Do not email it or keep it next to the bucket key.

Whoever holds only a bucket key, without the password, cannot read any content and cannot plant a
snapshot restic accepts. They can see how much data there is and when it changes, delete or overwrite
every object (destroying the backups), or upload junk and raise your bill.

#### What each run does

The local snapshot commits, local retention prunes the older local snapshots (the new nightly and
weekly are protected), and then the uploads begin. If the pinned restic image is not on the host, the
run pulls it first, so a first pull never counts against a probe. If the image cannot be pulled,
every destination fails with `image_unavailable`. Then, for each destination in the order listed,
within its time budget (`CONFAB_DEST_<ID>_BUDGET_MINUTES`, default 60, for all its steps together):

1. **Probe** the repository with a cheap read. This proves the network path, the keys, and the
   password. restic retries an unreachable host, a refused key, or a missing bucket for 15 minutes,
   so this first probe is cut off after 45 seconds and the failure is classified from restic's retry
   messages.
2. **Back up** the snapshot directory as one restic snapshot with a fixed host (`confab-<project>`)
   and path (`/snapshot`), the time of the local snapshot, and the tags `confab`,
   `confab-id:<nightly id>`, `confab-schema:<n>`, and `confab-mode:quiesced` or `confab-mode:online`. restic deduplicates, so
   after the first upload a night adds only changed blocks. Weekly snapshots are not uploaded
   separately; they are the same content as that night's nightly.
3. **Verify**: list the uploaded snapshot and compare it with the manifest by path and size, then
   read back `CONFAB_DEST_<ID>_VERIFY_PERCENT` percent of the repository's data
   (`restic check --read-data-subset`, default 5, 0 turns the read-back off). A plain
   `restic check` misses a corrupt pack. The read-back finds one only if that night's random sample
   includes it: at 5%, any given pack is read on about one night in twenty, so damage is found over
   weeks, not on the night it happens. Use 100 for certainty on a small repository. Each run
   downloads about that share of the repository, which an egress-priced provider bills (at 5% of a
   100 GB repository, about 5 GB a night). `lastVerifiedAt` in `status.json` is set only when the
   read-back ran and passed, so at 0 it never advances.
4. **Retention**: `restic forget` with the destination's `KEEP_DAILY`, `KEEP_WEEKLY`, and
   `KEEP_MONTHLY` counts (default 7, 4, and 6) over the `confab` snapshots of this host, and, on the
   `PRUNE_WEEKDAY` (default Sunday), `--prune` to delete unreferenced data. Each night is one restic
   snapshot, so keep-daily 7 keeps the last seven nights. A destination's retention is independent
   of the local retention and of the other destinations.

A failure at any step is recorded for that destination, the others still run, the local snapshot
stays committed, and the run exits non-zero. A step that would run past the budget is stopped, and
that destination fails with `budget_exceeded`.

SIGINT, SIGTERM, SIGHUP, or SIGQUIT (Ctrl-C, `systemctl stop`, the unit's start timeout, a dropped
SSH session, or a closed terminal) stops the run. During the uploads it stops at once: the running
restic container gets SIGTERM, and is removed by name if it is still there 10 seconds later; that
destination and every later one are recorded as `interrupted`. During the local snapshot the stop,
the copy, and the restart are blocking `docker` calls, so the run stops when the current call
returns: at once when the same signal also ended that call (systemd signals every process of the
unit, and a hangup signals the whole process group), otherwise when it finishes (the copy can take
up to `CONFAB_COPY_TIMEOUT_SECONDS`). It then restarts `workerd` if this run stopped it, removes the
partial staging directory, and records the local snapshot as `interrupted`. Either way the backup
lock is released, the `/fail` ping is sent, and the exit status is 128 plus the signal number (129
SIGHUP, 130 SIGINT, 131 SIGQUIT, 143 SIGTERM). A closed terminal or pipe does not stop the run: log
lines that cannot be written are dropped. Only SIGKILL (for example after `TimeoutStopSec`) can leave
the lock behind; see the troubleshooting row for the lock. The next run retries (restic skips what it
already stored). restic's own output is never shown, because a remote repository controls it; the
log has a failure code and a fixed hint.

#### Failure codes

| Code | Meaning and fix |
| --- | --- |
| `config_invalid` | A destination setting or a secret file is wrong. The message names the setting and the file's role, never a value. The local snapshot is still taken. A problem in one destination's own settings or files (a password file at mode `0644`, a changed owner, a Google key file that is not JSON) skips only that destination; the others upload. A problem that belongs to no one destination (an unknown `CONFAB_DEST_` variable, a bad `CONFAB_DESTINATIONS` list, a bad `CONFAB_RESTIC_IMAGE`) skips every destination, and each one it can name is recorded as `config_invalid`. |
| `repository_unreachable` | The repository could not be reached or opened: wrong endpoint or bucket name, no route, DNS failure, a refused connection, a local directory that is missing, or a location that is not initialised (run `pnpm backup:init-destination <ID>`). Check from the host with `docker run --rm restic/restic ...`, or `curl` the endpoint. |
| `auth_failed` | The provider refused the keys: wrong or expired key, or a key without access to that bucket. Fix the credentials file. |
| `wrong_password` | The password file does not open this repository (restic exit 12). Restore the right file; do not run init again. |
| `repository_locked` | Another restic run holds the repository's lock (exit 11), for example a run still going or one that was killed. A lock from a killed run expires on its own after about 30 minutes. A restic container left running (`docker ps`) is not Confab's to stop; a stale lock can be removed with `restic unlock` from your own restic. |
| `upload_failed` | restic did not finish the upload (a network drop, a full bucket, a quota, or a partial read of the snapshot). The next run retries. |
| `verify_failed` | The upload does not match the manifest, or the read-back found a damaged pack. The data in that destination is suspect. Run `restic check --read-data` with your own restic and password; `restic repair packs` is the documented repair. The local snapshot is unaffected. |
| `retention_failed` | The snapshot uploaded and verified, but `forget` or `prune` failed. Old snapshots stay until a later run succeeds. |
| `download_failed` | Only `restore.mjs --from` and `backup-verify.mjs` report this (a backup never records it; a drill records it under `drills`): restic could not read the snapshot back, or its manifest was over the 1 MiB limit. The repository may be damaged (run `restic check --read-data` with your own restic) or the network dropped. Nothing live was changed. |
| `snapshot_not_found` | Restore and drill only: the destination holds no Confab snapshot, or not the one asked for. Check that backups upload there. |
| `manifest_invalid` | Restore and drill only: the snapshot's manifest in the destination is not valid JSON or does not pass the checks a local manifest passes (for example a string with a control character). Nothing was downloaded. Treat the repository as tampered with until you know why. |
| `not_enough_space` | Restore and drill only: the backup directory has less free space than the snapshot needs plus 10%. Nothing was downloaded. |
| `listing_mismatch` | Restore and drill only: the files restic lists for the snapshot differ from its manifest. Nothing was downloaded. Treat the repository as tampered with. |
| `staging_invalid` | Restore and drill only: the download does not have the layout restic should have written, or its manifest is not the one the listing step read. |
| `snapshot_invalid` | Restore and drill only: the download failed a check a restore makes (a checksum, the Worker layout, the configuration, the Compose files). The journal names it. |
| `budget_exceeded` | The destination used up its `CONFAB_DEST_<ID>_BUDGET_MINUTES` (default 60). The next run continues where restic stopped. For a first upload of a large Workspace, raise the budget and `TimeoutStartSec` together (see [Scheduling](#scheduling)). |
| `image_unavailable` | The pinned restic image is not on the host and could not be pulled. Check the host's access to Docker Hub, or `docker pull` the image named in the journal. |
| `interrupted` | A signal stopped the run (`systemctl stop`, the unit's start timeout, or Ctrl-C). The next run retries. |
| `online_impossible` | Local only. The online snapshot cannot be taken safely here, or cannot be proven safe, and the message says which (see [What makes it fall back](#what-makes-it-fall-back)). With `CONFAB_BACKUP_ONLINE_FALLBACK=quiesced` the same run takes the stop-and-copy snapshot and the entry stays `ok` with `onlineFallback` set; with `fail` the run fails. |
| `online_budget_exceeded` | Local only. The online copy took longer than `CONFAB_BACKUP_ONLINE_BUDGET_SECONDS`, half the R2 delete grace, or the grace. Raise the budget and the grace together, or use `CONFAB_BACKUP_MODE=quiesced`. |
| `reference_missing` | Local only. A file the database says exists is not on disk. The message names the Attachment. This is damage to live data (restore the file, or find out why it went), not something a different snapshot method repairs. |
| `online_check_failed` | Local only. `integrity_check` or `foreign_key_check` failed on the copy of a database, or the staging directory failed the snapshot checks or did not match the helper's report. Take a stop-and-copy snapshot and look at the live database. |
| `stop_failed`, `copy_failed`, `commit_failed` | The local snapshot failed at that step (local only): the stop, the copy or its checks, or the commit; see the journal. |
| `safety_copy_pending` | Local only. An interrupted restore left a safety copy that waits for your decision ([Interrupted or partial restore](#interrupted-or-partial-restore)). When `/data` is complete (phase `swapped`, an empty safety copy, or a copy an older version left), the nightly snapshot holds `/data` without the restore's directories, is committed and uploaded, and the local entry names it as `savedSnapshot`; the run still exits non-zero every night until you resolve it: `--discard-safety-copy` or `--roll-back-to-safety-copy`, or, for a copy an older version left, the steps in [A safety copy this version cannot read](#a-safety-copy-this-version-cannot-read). In phase `aside`, `partial` or `undoing` `/data` is incomplete and nothing is committed. |
| `unknown` | Anything else, including a local step after the commit (weekly promotion or local pruning); see the journal. A local failure after the commit still lets the uploads run, because the nightly is complete. |

`<CONFAB_BACKUP_DIR>/status.json` (mode `0600`) is what the last run left. `pnpm backup:status` (or
`node scripts/backup-status.mjs` on a host without pnpm, as the account that runs the backup, with
`CONFAB_BACKUP_DIR` set) prints it in words. Its `schemaVersion` is 2. Version 2 added `run`, the
problems that belong to the whole run and to no one entry, and `local.savedSnapshot`:

| `run.problems` code | Meaning |
| --- | --- |
| `ping_url_invalid` | `CONFAB_BACKUP_PING_URL` is not a usable URL, so no ping was sent. |
| `settings_invalid` | A backup setting is not valid: `CONFAB_BACKUP_MODE`, `_ONLINE_FALLBACK`, `_ONLINE_BUDGET_SECONDS` or `_SNAPSHOT_HELPER_IMAGE`, or a destination setting that belongs to no one destination (the list, `CONFAB_RESTIC_IMAGE`, an unknown `CONFAB_DEST_` variable), which stops every upload. The journal names it. One destination's own bad setting is its entry's `config_invalid`, not a run problem. |

A run writes its own time to every entry it attempts, so **a destination entry whose
`lastAttemptAt` is not the file's `updatedAt` was not attempted in the latest run**, whatever its
`lastOutcome` says: the settings could not name it, or the local snapshot failed before the uploads.
Its history is kept. The file holds at most 16 destinations and 16 drills; a run or drill that has to
leave some out logs which, and an older file keeps the latest ones. A version 1 file from an
earlier release is read and its history carried forward. An earlier release cannot read a version 2
file, and starts a new history if you go back to it.

The file records, for the local snapshot and each
destination, the last attempt, its outcome, the failure code, the last success, the snapshot id, the
size added, and the duration. It never holds restic's messages or a path. A failure keeps the last
success's time, so a destination that has stopped working is visible as a growing gap. The local entry also has `onlineFallback`: `null` when the run needed no fallback, and otherwise the code of the online failure that made it fall back to stop-and-copy, or that failed it. When the stop-and-copy that followed fails too, `failureCode` names that failure and `onlineFallback` still names the online one. A monitor can alert on it to notice a host that has quietly stopped taking online snapshots.

An entry's `snapshotId` and `bytes` always belong to the success at its `lastSuccessAt`. When a local
step after the commit fails (weekly promotion or local pruning, or a restore's safety copy that
waits), the local entry is `failed` and its `savedSnapshot` holds the `savedAt`, `snapshotId` and
`bytes` of the snapshot that run committed. It stays until a run succeeds, and is `null` otherwise.
Version 1 put that id beside the earlier success's time, so when a version 1 file's local entry is
`failed`, its id and size are not carried over.

`lastVerifiedAt` in a destination entry is the last nightly read-back that passed (see Verify
above). The [restore drill](#restore-drill) has its own record, `drills`, keyed by destination ID,
absent until a drill has run there:

```json
"drills": {
  "OFFSITE": {
    "lastRunAt": "2026-12-20T05:00:41.512Z",
    "lastOutcome": "failed",
    "failureCode": "download_failed",
    "lastPassedAt": "2026-12-13T05:00:38.009Z",
    "lastPassedSnapshotId": "nightly-2026-12-13"
  }
}
```

`lastOutcome` is `ok` or `failed`; `failureCode` is `null` or one of the codes above. A failure keeps
the last pass's time and snapshot, so a monitor can alert on `lastOutcome` or on `lastPassedAt`
growing old (a drill that keeps giving way to backups records nothing, which shows only as an old
`lastPassedAt`). The drill writes this record under the backup lock and changes nothing else: not
`updatedAt` (which stays the last backup's) and not `lastVerifiedAt`. A backup keeps the record of
every destination it still lists.

#### Notice a backup that did not run

Set `CONFAB_BACKUP_PING_URL` to a dead-man's-switch URL (for example from healthchecks.io). The run
sends a `GET` to it when the local backup and every destination succeeded, and to `<URL>/fail` after
any other run that got as far as reading its settings: a preflight failure, invalid destination
settings, a local or destination failure, or a signal that arrives once the run holds its lock. A
signal during the preflight, before the lock and the signal handlers exist, ends the run with no
ping and no `status.json` (nothing was stopped or held). A run that fails before it can read
`CONFAB_BACKUP_PING_URL` sends nothing too; the service that holds the URL notices the silence, as
it does when no run happens at all. A URL that is not an `http` or `https` URL (for example one typed
without `https://`) cannot be pinged: the run logs a warning, still takes the snapshot and uploads,
and exits non-zero. A ping that gets a non-2xx answer is logged as a warning. The URL is never
logged.

#### Restore from a destination

Use this when the host is lost or the local snapshots are gone. It needs only that destination's
settings: the repository location, the repository password file, and the credentials file. Nothing
else from the old host, and no other destination's settings (a typo in another destination's
variables does not stop it).

```sh
# What the destination holds, newest first. Takes no lock and writes nothing but restic's cache.
node scripts/restore.mjs --from OFFSITE --list

# Download one snapshot, check it, and restore it.
sudo node scripts/restore.mjs --from OFFSITE --snapshot nightly-2026-12-13
```

`--from <ID>` takes the destination ID from `CONFAB_DESTINATIONS`, set in the shell's environment
or `/etc/confab/backup.env` exactly as for the backup. Only `nightly-...` ids are in a destination:
weekly snapshots are never uploaded, so `--snapshot weekly-...` is refused with that explanation;
restore the nightly snapshot from that week. When several snapshots carry the same id (a re-upload
of the same date), the newest is used and the others are mentioned.

What the script does, in order, under the backup lock (so a backup cannot start meanwhile):

1. Reads that destination's settings and checks its secret files, and pulls the pinned restic image
   if the host lacks it. Without a running stack it forbids a local repository inside Docker's
   storage directory (where the data volume will be) as well as the checkout and the backup
   directory.
2. Probes the repository, then finds the snapshot by its `confab-id` tag.
3. Reads **only the manifest** (at most 1 MiB) and validates it against the id you asked for. The
   manifest must name that same id; a snapshot whose tag and manifest disagree is refused.
4. Checks that `CONFAB_BACKUP_DIR` has room for the manifest's total bytes plus 10%.
5. Lists the snapshot and compares it with the manifest: a file the manifest does not list, a
   symbolic link, a device, a different size, or a missing file refuses it, before anything is
   downloaded.
6. Downloads into a staging directory under `CONFAB_BACKUP_DIR` (`.staging-remote-...`). A restic
   exit status other than 0 is a failure even if files were written, with one exception. As root
   (under sudo) with every capability dropped, restic cannot give restored files their recorded
   owner and exits 1. A run whose only errors are those is accepted; the staged copy's owner does not
   matter, because the restore sets `/data`'s owner itself. Every read passes `--no-lock`, so a
   listing or a download takes no repository lock. The steps above trust the manifest's sizes and
   the repository's own listing, so the download is also measured every 2 seconds while it runs. If
   its disk use passes the checked total plus two allocation units a file and 16,384 more, it is
   stopped and refused (`staging_invalid`). The allocation unit is the larger of the filesystem's
   block size and the disk space a new one-byte file takes in the staging directory, which the
   restore measures before the download. With 4 KiB blocks that is 8 KiB a file and 64 MiB. On ext4
   with 64 KiB bigalloc clusters it is 128 KiB a file and 1 GiB, so a Workspace of many small
   Attachments still fits.
7. Checks the staging directory's exact layout (`snapshot/` holding `manifest.json`, `data/`, and
   `config/`, and nothing else), then runs the **same restore** as `--snapshot` on it: manifest,
   every file's size and SHA-256, the Worker layout, the configuration targets and modes, the
   Compose files, then the image checks and the restore itself, with its rollback.

Whoever holds the repository password can write any snapshot into it, so nothing in a snapshot is
trusted: every refusal comes before any live change, names no path or text from the repository, and
removes the staging directory. A refusal says `no live state was changed`.

Time and space: the download is bounded by the destination's `CONFAB_DEST_<ID>_BUDGET_MINUTES`
(default 60), probe included. The staging copy and then the restored data volume both need room:
the free space check covers the staging copy only, so also leave room for the data volume.

Signals: SIGINT, SIGTERM, SIGHUP, and SIGQUIT stop the download at once, kill and remove the restic
container, remove the staging directory, release the lock, and exit with 128 plus the signal number.
A signal that arrives after the restore has started its live changes waits for them to finish or
roll back first; then either the restore's own rollback ran or nothing live was touched.

**On a new host**, with only the repository password and the credentials:

1. Install Docker with Compose and Node.js 26 LTS, and check out the repository at the commit the
   snapshot records (`image.git.commit` in its manifest; `--list` does not show it, so use the
   release you were running).
2. Make the pinned app image available: `docker build`/`docker compose build workerd` at that
   commit, or `docker load` an image saved earlier, and `docker pull` the Caddy image the
   manifest records as `image.pinned.caddyImage`. The script does
   not build images; it refuses with the exact missing image before it changes anything.
3. Put the password file and the credentials file back (modes `0600`, owned by the account that
   runs the restore), and set only that destination: `CONFAB_DESTINATIONS=OFFSITE` and its
   `CONFAB_DEST_OFFSITE_REPOSITORY`, `_PASSWORD_FILE`, and `_CREDENTIALS_FILE`.
4. Run `node scripts/restore.mjs --from OFFSITE --list`, then the restore. `CONFAB_BACKUP_DIR` need
   not exist yet. The rest is as in [Restore on a new host](#restore-on-a-new-host), steps 4 and 5.

If the repository password is lost, the snapshots are unreadable: there is no recovery.

If the scripts cannot run at all, restic itself can fetch a snapshot, and the normal restore then
checks it as any local one. Download with your own restic (exit status 0 is required: on any error
restic can leave damaged files behind, so discard the directory):

```sh
restic -r s3:https://... --password-file /etc/confab/dest-offsite.password \
  restore latest --tag confab-id:nightly-2026-12-13 --target /var/backups/confab/.fetch
mv /var/backups/confab/.fetch/snapshot /var/backups/confab/nightly/nightly-2026-12-13
sudo node scripts/restore.mjs --snapshot nightly-2026-12-13
```

#### Restore drill

A backup nobody has restored is a hope. `pnpm backup:verify -- --destination OFFSITE`
(`node scripts/backup-verify.mjs --destination OFFSITE`) downloads the **newest** snapshot in that
destination, runs it through everything `restore.mjs` checks before it changes anything (steps 1 to
7 above, up to and including the integrity and configuration validation), removes it, and records
the outcome under `drills` in `status.json` (see [Failure codes](#failure-codes)). It stops no
container, writes no configuration, and does not touch `/data`. If there is no `status.json` yet (no
backup has run), it says so and records nothing. It holds the backup lock while it runs.

The backup always wins. A backup or restore that finds a running drill holding the lock asks it to
give way (by touching `.drill-yield-request` in the backup directory) and waits up to 5 minutes. The
drill checks for the request every second during the download and before each file of the checksum
pass, so it stops within seconds, or once the file it is hashing is done (a few seconds per GB). It
removes its staging directory, releases the lock, records nothing, says it gave way, and exits 75.
A drill that starts while a backup or restore runs exits 75 at once. The unit has
`SuccessExitStatus=75`, so giving way does not fail it or trigger `OnFailure=`. This design keeps
the drill on the backup lock, rather than giving it a lock of its own, because a backup and a drill
share the staging area (a backup's cleanup removes every `.staging-*`), the restic cache, the disk
space the space check counts, and `status.json`. A missed drill can run next week; a missed nightly
cannot be made up.

`confab-backup-verify.timer` runs it on Sundays at 05:00 (after the 03:00 backup).
Install the two units as the header of `deploy/systemd/confab-backup-verify.service` says and
set `CONFAB_VERIFY_DESTINATION=OFFSITE` in `/etc/confab/backup.env`; to drill several destinations,
copy the units under other names. Both timers are `Persistent=`, so after downtime both fire at
boot. The drill unit's `After=confab-backup.service` makes the backup run first. The drill uses the same time budget as the
upload (`CONFAB_DEST_<ID>_BUDGET_MINUTES`), plus a checksum pass over the downloaded files that has
no limit of its own.

A failed drill exits non-zero, so the unit fails (`systemctl status`, `journalctl -u
confab-backup-verify.service`, `OnFailure=`), and records `lastOutcome: "failed"` with its failure
code under `drills`. A drill stopped by a signal (`systemctl stop`, the unit's start timeout)
records `interrupted`. A destination whose newest snapshot is older than the one the last backup
recorded uploading there is reported as a possible rollback, but is not a failure.

| Exit status | Meaning |
| --- | --- |
| 0 | The drill passed and was recorded. |
| 75 | The drill gave way to a backup or restore; nothing was recorded. Not a failure. |
| 128 + signal | A signal stopped it (130 SIGINT, 143 SIGTERM); recorded as `interrupted`. |
| 1 | The drill failed; the failure code is in the journal and under `drills`. |

What a passing drill proves: the password and credentials open the repository today, the newest
snapshot downloads completely and exactly (every byte read, every file matching its recorded size
and checksum, nothing extra), its manifest and configuration pass every check a restore makes, and
the staging disk space exists. What it does **not** prove: that the pinned app image can be built or
loaded on a new host; that the data volume has room; that Docker starts the restored stack; that
the restore's data swap, restart, and rollback work (only `pnpm test:backup-restore` runs those);
that the snapshot holds what you expect (a valid snapshot of an empty or wrong Workspace passes);
that the *latest* data is in the destination, beyond the rollback warning; or anything about DNS,
TLS, or the host.

#### What the CI test proves, and what it does not

`pnpm test:backup-remote` runs real restic in the pinned container against a pinned S3-compatible
test server (versitygw) and a local path. It proves initialisation (including the refusal of
another install's repository), upload, the listing check, deduplication, retention, detection of a
corrupted pack, and the failure codes above. It sends SIGTERM to a run that is uploading to a hung
destination (a paused server that accepts connections and never answers) after stopping the restic
process too (SIGSTOP), so only the run's own removal by name can clear its container, then checks the exit status 143,
that the container is gone, that the lock is gone, the `interrupted` record, an intact local
snapshot, and that the next run succeeds. It sends SIGHUP to a run's whole process group with its
stdout and stderr closed, as a dropped SSH session does, and checks the same with exit status 129. It
cuts a `docker stop` short while a container takes 3 seconds to stop and checks that the restart
waits for it and leaves it running. It also checks that no secret appears in
the test's log lines, the output of its child runs, the `status.json` those runs wrote, or the
`docker run` argv of any restic run it started. Init and the upload are driven through the same
loader and functions the scripts use; only the lookup of a running Compose stack is replaced. It does
**not** prove that AWS S3,
Backblaze B2, Cloudflare R2, Wasabi, Azure, or Google Cloud Storage accept restic with these
settings (restic documents each; none was run here), that bucket versioning or object lock works
with restic, how the container's egress behaves under your host firewall, or how long a large
Workspace takes over your link. Try a destination with a throwaway bucket and the first backup
before relying on it.

## Restore

`scripts/restore.mjs` restores a selected snapshot's **whole** data directory, deployment
configuration, and pinned image version, sets `/data` ownership to `65532:65532`, starts the stack
with the same pinned version, and verifies health when a health URL is configured. It can also
list snapshots and rolls back on failure. With `--from <ID>` it takes the snapshot from a backup
destination instead of the local backup directory ([Restore from a destination](#restore-from-a-destination)).
It is exercised end-to-end by `pnpm test:backup-restore`.

### Prerequisites

- Docker + Compose access and Node.js 26 LTS on the host (same as backups). The scripts need no
  `pnpm install`.
- The snapshot's recorded **pinned app image** available locally under the image ref in the
  snapshot (`ghcr.io/dustypolk/confab:<version>`; `confab:production` for 0.2.0-beta.2 and earlier), matching the recorded image ID (`manifest.json` →
  `image.app.id`). A published image that is no longer on the host can be pulled again
  (`docker pull <image.app.ref>`). If a local build overwrote the name, retag the recorded image
  (`docker tag <recorded-image-id> <image.app.ref>`) or load a saved image; the manifest also
  records the Git commit and pinned `workerd` version for rebuilding.
- The Caddy image the snapshot records (`image.pinned.caddyImage`) present locally. It is also used as the
  short-lived restore helper container (`CONFAB_HELPER_IMAGE` overrides the helper image for a
  custom stack).
- Write access to the configuration targets: the env file and Compose file (`CONFAB_ENV_FILE`,
  `CONFAB_COMPOSE_FILE`), plus `docker/Caddyfile`. On a new host, run restore from a checkout at
  the recorded commit (`manifest.json` → `image.git.commit`).
- The restore never writes the build inputs (`docker/production.Dockerfile`, `wrangler.jsonc`,
  `package.json`, `pnpm-lock.yaml`, `scripts/build.mjs`), because `docker compose up -d --build`
  builds the image from them. It compares the snapshot's copies with the checkout's and, when they
  differ or the checkout is at another commit, prints the names of the differing files (never their
  content) and the commit to check out: `git -C <repo> checkout <commit>`. The restored stack runs
  the snapshot's image until you rebuild; review that commit before you do.
- The Compose project name. The restore uses `CONFAB_PROJECT` when set, else the `name:` in the
  `compose.yaml` already in place (`confab`). It never takes the name recorded in the snapshot:
  when it can read neither, it stops and asks for `CONFAB_PROJECT`. The snapshot's `compose.yaml`
  must name the same project, or the restore stops before writing anything, so a later plain
  `docker compose up -d` acts on the stack the restore filled and not on a second one with an
  empty data volume. The refusal names both projects. The snapshot's name comes from the
  snapshot, which anyone who can write to the backup directory can edit, so it may name another
  stack on this host, and the restore offers no command that acts on it. Restore into it only
  when `docker compose ls -a` lists it with this checkout's `compose.yaml` in the CONFIG FILES
  column (an install started with `-p <name>`, for example). Another app's stack passes a check
  of the name alone. Before it changes anything, the restore also stops when the project has a
  container that Compose did not create from this checkout's directory (the container's
  `com.docker.compose.project.working_dir` label), or a container without that label. Then
  stop the current project with
  `docker compose -p <current> down` (without `-v`), since both would publish the same ports,
  and rerun the restore with `CONFAB_PROJECT=<that name>`. The current project's data volume is
  left behind. Compose-level binds
  (`CONFAB_HTTP_BIND`, `CONFAB_HTTPS_BIND`) come from the restored env file, or from the shell
  when exported there.
- No `.env` in the repository directory other than a link to the env file. The restore stops
  before writing anything when one exists (see [Configuration](#configuration)).
- Optional: `CONFAB_HEALTH_URL` (and `CONFAB_HEALTH_CA` for a local internal CA) to wait for
  `/api/health` and fail/roll back when it never returns `200`.

### Listing snapshots

```sh
sudo env CONFAB_BACKUP_DIR=/var/backups/confab node scripts/restore.mjs --list
```

The listing prints kind, snapshot id, backup date, ISO week, file count/bytes, pinned workerd
version, creation time, and weekly promotion source. Corrupt/unrecognized snapshot directories are
reported as warnings and excluded. Choose the `nightly-YYYY-MM-DD` or `weekly-YYYY-Www` id to
restore.

### Restore procedure

In-place restore on the running host:

```sh
sudo env CONFAB_BACKUP_DIR=/var/backups/confab \
  CONFAB_HEALTH_URL=https://chat.example.com/api/health \
  node scripts/restore.mjs --snapshot nightly-2026-12-13
```

`CONFAB_RESTORE_SNAPSHOT=<id>` can replace `--snapshot`; a positional id is also accepted.
`--allow-image-mismatch` (or `CONFAB_ALLOW_IMAGE_MISMATCH=1`) accepts a locally rebuilt image
whose ID differs from the recorded image **only if** its `org.confab.workerd-version` label
matches the snapshot's pinned `workerd` version; it is intended for new-host recovery after
rebuilding the recorded commit, not for rolling back an upgrade. Use the exact recorded image when
available.

`scripts/restore.mjs` then performs:

1. **Full preflight verification (no live changes):** validates the manifest, verifies the exact
   set and SHA-256 of every data file, configuration file, and rendered Compose file, checks the
   snapshot's `wrangler.jsonc` against the manifest Worker state layout, and confirms the snapshot
   data contains `confab-Workspace/` and `r2/`. It checks that the recorded pinned app image ID
   and Caddy image are present locally and that the helper image exists. With an existing
   `workerd` container, it checks that the file system that holds `/data` has room for the
   snapshot beside the current data, which stays until the restore is verified: the snapshot's
   bytes, two blocks a file, and 16,384 blocks (64 MiB with 4 KiB blocks) to spare. The refusal
   gives both figures. Any failure exits non-zero without stopping `workerd` or touching `/data`.
2. **Configuration restore:** validates allowlisted configuration names, non-special bounded file
   modes (`0640` max for `env`, `0644` max for config files, `0755` max for `buildScript`),
   strict repository containment (no symlink escape), and the full two-service `compose.yaml`
   structure in memory before writing any file. That structure pins each named volume to its own
   service (Caddy mounts only `proxy-data` and `proxy-config`, workerd only `data`), requires
   Caddy's non-root account and both containers' memory and process limits, leaves volume
   and network names to Compose, and requires `name:` to be the Compose project the restore acts on.
   It also checks the env file in place now and stops when the scripts would refuse it, because a
   rollback restarts the stack with that file. Saves current configuration files in memory, then
   restores the snapshot's env file and Compose file to operator-supplied `CONFAB_ENV_FILE` /
   `CONFAB_COMPOSE_FILE` targets and `docker/Caddyfile` to its contained repository path. The build
   inputs are only compared with the checkout's, never written. Restored Compose is rendered and
   validated (`workerd`/Caddy image refs match the snapshot). Every restored file keeps the
   owner it had. The env file gets the snapshot's mode (at most `0640`) and group `65532`, set
   before the file is moved into place, through the root helper when the restore does not run as
   root; if that fails, the restore stops here with the previous env file in place and nothing
   stopped. Before writing anything, the restore refuses a snapshot whose env file mode would leave
   the file unreadable to `workerd`.
3. **Data mount check:** if a `workerd` container exists, the restored Compose `/data` mount must
   match it; a changed volume mapping is refused. If no container exists (for example after
   `docker compose down -v`, or on a new host), `docker compose create workerd` provisions the
   Compose network, data volume, and a stopped container using the restored configuration.
4. **Graceful stop:** an existing running `workerd` is stopped with `SIGTERM` and Compose's grace
   period; exit code `0` is required before `/data` is touched.
5. **Whole data replacement with ownership:** a short-lived root helper container
   (`--network none`, mounting the data volume and the snapshot read-only) moves the current
   `/data` entries to the hidden `.confab-restore-old` safety directory inside the volume, copies
   the entire snapshot `data/` directory in, and runs `chown -R 65532:65532 /data` plus
   `chmod -R u+rwX /data`, recording each phase in `/data/.confab-restore-phase` first. A
   `.confab-restore-old` or `.confab-restore-done` directory inside the snapshot (an older backup
   copied one) is not restored. If the copy or chown fails, the helper
   rolls the previous data back before returning non-zero, and the script runs the rollback again
   in case the helper was stopped halfway (each helper has a real timeout: 1 hour for the swap).
   A copy that runs out of space is rolled back too: the rollback first deletes the incomplete
   copy of the snapshot, which frees the space its own marker needs, then moves the previous data
   back.
   A pre-existing safety directory stops the restore before anything live changes; with an
   existing `workerd` container this is checked before configuration is written or `workerd` is
   stopped (see [Interrupted or partial restore](#interrupted-or-partial-restore)).
6. **Start the same pinned version:** `docker compose up -d --force-recreate --remove-orphans`
   recreates the stack from the restored configuration and image, with `compose.email.yaml` as
   well when the restored env file names it in `COMPOSE_FILE` (Caddy certificate volumes are
   reused if present or created fresh). The running `workerd` container's image ID must equal the
   snapshot's recorded image ID.
7. **Health verification and cleanup:** when `CONFAB_HEALTH_URL` is set, the script waits for
   `200`; without it, it verifies the container is running and stays running briefly. The helper
   removes `.confab-restore-old`, then the script inspects `/data` and verifies the root and all
   entries are owned by `65532:65532`, the safety directory is gone, and the Worker state
   directories are present.

Restoring only SQLite loses Attachment bytes, and restoring only `r2/` loses Messages and metadata:
the data directory is one state unit and is always restored in full. Sessions created after the
snapshot are not present after restore; Users sign in again with the restored credentials.

### Verify the restore

After a successful restore (and whenever verifying a drill), confirm through the public boundary:

1. **Health:** `curl -fsS "$APP_URL/api/health"` returns `200` with
   `{"status":"ok","checks":{"worker":"ok","workspace":"ok","storage":"ok","files":"ok"}}`. Caddy's
   active health check recovers to `200`.
2. **Sign-in:** open `$APP_URL/signin` (or `POST /api/auth/login`) with a restored account and
   confirm the Workspace name, sidebar, and role. `GET /api/auth/me` returns the account.
3. **History:** open `#general` and other Channels/DMs; older Messages page in, Threads and Replies
   open, and edits/Tombstones are as expected.
4. **Attachment:** download an Attachment from before the backup and confirm the original filename,
   content type, and bytes (for example compare `sha256sum` with the original file).
5. **Realtime:** reload the SPA; the header clears `Reconnecting…` and live Messages arrive over
   `/ws`.
6. **Configuration and image:** `docker compose ps` shows the pinned `workerd` image ID recorded in
   the snapshot manifest and Caddy `2.11.9`; the env file matches the snapshot.

`pnpm test:backup-restore` automates health, sign-in, history, Thread Reply, Attachment bytes,
ownership, configuration, and pinned-image checks against the real stack.

### Restore on a new host

1. Prepare the host: Docker + Compose, Node.js 26 LTS, the repository checkout at the snapshot's
   recorded Git commit (or compatible code; see `image.git.commit` in `manifest.json`), and the
   snapshot copy containing `manifest.json`, `data/`, and `config/` together. Link `.env` to the
   env file (`ln -s env/production.env .env`) so your own `docker compose` commands read the
   restored settings, `COMPOSE_FILE` included.
2. Make the pinned images available: pull the recorded release (`docker pull <image.app.ref>`),
   transfer the recorded image (`docker save` / `docker load`), or build the recorded commit with
   `docker compose build workerd` and compare the image's `org.confab.workerd-version` label and
   commit; pull the Caddy image it records (`docker pull <image.pinned.caddyImage>`).
3. Place the snapshot under the new host's `CONFAB_BACKUP_DIR` (`nightly/nightly-YYYY-MM-DD/`
   or `weekly/weekly-YYYY-Www/`).
4. Run restore with the desired Compose project name and, if the env file lives somewhere other
   than the default, `CONFAB_ENV_FILE`/`CONFAB_COMPOSE_FILE`. Restore writes the snapshot's
   env file and Compose file to those targets, creates the project's network/volume, restores
   `/data` with `65532:65532` ownership, and starts the stack. If the rebuilt image ID differs from
   the recorded ID and the pinned `workerd` version label matches, use `--allow-image-mismatch` or
   `CONFAB_ALLOW_IMAGE_MISMATCH=1`.
5. Point DNS/ports at the host, let Caddy issue certificates fresh (Caddy volumes were excluded),
   and complete the verification steps above.

### Failed and partial restore cases

| Case | Behavior and recovery |
| --- | --- |
| Snapshot missing, corrupted, partial, or manifest inconsistent | Rejected during preflight checksum/layout verification before any live change; exit non-zero. Choose another nightly/weekly snapshot; never hand-edit a snapshot to "fix" a checksum. |
| Recorded pinned image absent or ID mismatch | Rejected before any live change. Pull the recorded version, retag the recorded image (`docker tag <recorded-id> <image.app.ref>`), load the saved image, or rebuild the recorded commit and use `--allow-image-mismatch` only when the `workerd` version label matches. |
| Pinned Caddy image or helper image absent | Rejected before any live change; pull the image the message names or set `CONFAB_HELPER_IMAGE`. |
| Restored Compose mounts a different `/data` volume than the existing container | Rejected before stopping `workerd`; previous config is restored. Use the original Compose project/volume mapping or remove the old container. |
| Not enough free space for the snapshot beside the current data | Rejected before configuration is written or `workerd` is stopped; the message gives the free and needed bytes. Free space on the file system that holds `/data` and rerun. The figure counts every file of the snapshot and a margin, so it can refuse a restore that would fit. If you are sure it fits, for example in a disaster recovery, rerun with `--skip-free-space-check`: a copy that runs out of space is rolled back like any failed copy (the next row). |
| `workerd` fails to stop gracefully | Aborts before data replacement, restores previous configuration, restarts the previous container, exits non-zero. Check `docker compose logs workerd`; a SIGKILL exit (`137`) means the data was not quiesced. |
| Copy or `chown` failure inside the restore helper (a full disk included), or the helper timing out | Helper rolls the previous data back from `.confab-restore-old`; the script runs the data rollback again (a stopped helper may have left the swap half done), restores previous configuration and the previous stack; exits non-zero. Check disk space and volume permissions. |
| Start or health check fails after data replacement | Full rollback: the restored stack is stopped, the restored data is moved aside, the previous data is moved back from `.confab-restore-old`, previous configuration is restored, and the previous stack is started again; exit non-zero. The snapshot remains intact for another attempt. |
| The data rollback itself fails (for example, the disk filled up after the restore's space check, leaving no room even for the rollback's marker) | The previous configuration is restored, but chat is left stopped on purpose, because `/data` does not hold the previous data and chat would serve and change it. The error says what `/data` and `.confab-restore-old` hold, and why the rollback stopped. The restored data is never deleted to make room. The restore records that it left chat stopped in `.restore-left-chat-stopped` in the backup directory. Free space, then run `node scripts/restore.mjs --roll-back-to-safety-copy`: it continues where the rollback stopped, then brings the stack up again from the configuration in place (as `docker compose up -d --force-recreate` does, because the stopped `workerd` container was made from the snapshot's configuration) and waits for health. Do not run `docker compose start workerd` before that: it would start that container on the data you are rolling back. If the restore could not write the record (it says so), the command leaves `workerd` stopped; then run `docker compose up -d --force-recreate`. Before the restore changes any configuration file it saves the previous ones in `.restore-previous-config-<time>-<pid>` in the backup directory (mode `0700`; `index.json` lists where each file belongs) and removes that directory once they are back or the restore succeeded. If a roll-back could not put them back, the message names the directory: put them back from it, then run the command. A directory a crashed restore or a failed roll-back left is named in a warning at the start of each restore and each nightly backup; remove it once the configuration in place is confirmed. A restore that succeeds removes the ones older than a day. |
| Failure on a new host with no previous container | The helper rolls `/data` back to its prior (empty) contents, newly created configuration files are deleted, the containers, networks and volumes the restore created are removed (nothing that existed before, such as a Caddy running on its own, which is started again), and the snapshot remains intact. Fix the cause and rerun restore. |
| Interrupted restore (process killed, host crash) | `/data/.confab-restore-old` holds all or part of the data from before that restore, `/data/.confab-restore-phase` says which, and configuration may be the snapshot's version. Restores refuse while the safety copy exists; the nightly backup commits `/data` without it (unless `/data` is incomplete) and exits non-zero with `safety_copy_pending`. Run `--roll-back-to-safety-copy`, or `--discard-safety-copy` when the phase is `swapped` ([below](#interrupted-or-partial-restore)); the snapshot is intact. |
| Restore stops with "Could not write the restored env file ... with group 65532" | The helper container could not run against the env file (for example, the Docker daemon cannot see that path). Nothing was stopped and the previous env file is in place. Run the restore as root, or fix what the helper's error names, and rerun. |
| Restore refuses a snapshot env file mode before writing anything | The snapshot's env file mode gives group `65532` no read access, so `workerd` could not read the restored file. Restore a snapshot taken with the env file at mode `0640`. |
| Caddy certificates missing after restore | Expected: `proxy-data`/`proxy-config` are excluded. Caddy reissues certificates; internal-CA roots change and clients must re-trust. ACME rate limits still apply. |
| Wrong or incomplete manual data copy | Restoring only SQLite or only `r2/` loses Messages/metadata or Attachment bytes. Re-run the restore script against the full snapshot; ownership must be `65532:65532` and the Worker name/state layout must be unchanged. |

#### Interrupted or partial restore

The restore helper moves the previous `/data` contents, one entry at a time, into
`/data/.confab-restore-old`, copies the snapshot in, and records each phase in
`/data/.confab-restore-phase` before it starts it. After health verification it renames the safety
copy to `.confab-restore-done` (that rename commits the restore) and removes both. A restore killed
in between (SIGKILL, the OOM killer, a host crash) leaves the safety copy, and usually
`.backup.lock` too (see the lock row in [Troubleshooting](#troubleshooting)). The phase says what
each side holds:

| Phase in `.confab-restore-phase` | `/data` holds | `.confab-restore-old` holds | `--roll-back-to-safety-copy` | `--discard-safety-copy` |
| --- | --- | --- | --- | --- |
| `aside` | part of the data from before the restore | the rest of it | moves the rest back; deletes nothing | refuses |
| `partial` | an incomplete copy of the snapshot | all of the data from before the restore | deletes the incomplete copy, then puts that data back | refuses |
| `swapped` | the snapshot's data, never verified, and anything chat wrote since | all of the data from before the restore | moves the current data aside into `.confab-restore-done`, puts that data back, then deletes the current data | deletes the safety copy |
| `undoing` (a roll-back from `swapped` stopped) | the current data, or part of it (the rest is in `.confab-restore-done`) | all of the data from before the restore | finishes moving the current data aside, puts that data back, then deletes the current data | refuses |
| none (an older version left the copy) | unknown | all or part of the previous data | refuses | refuses |

Nothing decides automatically what happens next: chat may have run on the unverified data since,
for example after someone ran `docker compose up -d`, and putting the previous data back would
discard what was written there. So, while the safety copy exists:

- `scripts/restore.mjs --snapshot <id>` and `--from` refuse before changing anything;
- `scripts/backup.mjs` commits a snapshot of `/data` as it is, without `.confab-restore-old`,
  `.confab-restore-done` or the phase marker, and uploads it, then exits non-zero with
  `safety_copy_pending`, so the nightly unit's failure and the `/fail` ping show the decision is
  waiting. In phase `aside`, `partial` or `undoing`, `/data` is incomplete, so it commits nothing
  (except in phase `aside` with an empty safety copy: that restore stopped before it moved
  anything, so `/data` is complete). If `workerd` is stopped with a non-zero exit code, the backup
  says to resolve the safety copy first and never to start `workerd` on incomplete data.

The refusal names the data volume, says what each side holds, and names the command or commands
that apply. In phase `swapped`, decide which data to keep (sign in and look at recent Messages if
chat ran). Then run the command from the checkout, with the same environment as a restore
(`/etc/confab/backup.env`):

```sh
# Phase swapped only: keep the current /data and delete the safety copy.
# workerd is not touched.
node scripts/restore.mjs --discard-safety-copy

# Any phase: put the data from before the restore back. If workerd runs, it is
# stopped (an unclean exit is accepted: its data is being replaced), the data is
# moved back, and workerd is started again; with CONFAB_HEALTH_URL set, the
# command waits for health. A stopped workerd stays stopped, unless a restore's
# own rollback stopped it and could not finish (see the table above): then the
# stack is brought up again. If only starting workerd again fails, the error
# says the data is back; run the command again and it starts workerd.
# In phase aside, partial or undoing it refuses when workerd runs, or started
# after the restore stopped (see "Chat was started on an incomplete volume").
node scripts/restore.mjs --roll-back-to-safety-copy
```

Both take the backup lock and need the `workerd` container to exist (`docker compose create
workerd` on a host where it does not). Neither can stop halfway: a signal is noted, the command
runs to its end, and it exits with 128 plus the signal number. Each command checks the phase first
and refuses, changing nothing, when it would lose data. Every step can run again: if a roll-back
fails or is killed, run it again and it continues where it stopped. If it fails after it stopped
`workerd`, `workerd` stays stopped until the roll-back succeeds, because `/data` may be partly
moved. A move never overwrites: if `/data` and the safety copy both hold an entry of the same name
(for example because chat ran on part of the data), the roll-back stops and names the entry, so you
can decide which to keep ([Chat was started on an incomplete volume](#chat-was-started-on-an-incomplete-volume)).
In phase `partial` a roll-back deletes the incomplete copy before it writes anything, so it needs
no free space beyond its phase marker. From phase `swapped` it writes two markers and makes
`.confab-restore-done` before it moves anything, which needs about three blocks of the file system
that holds `/data`; with less, it stops having moved nothing, and the error says how much is free.
Neither command touches configuration: after
`--roll-back-to-safety-copy`, configuration may still be the snapshot's; restore your previous
files if they differ. Then run the restore again if you still want it. To look at the volume
without changing it:

```sh
PROJECT=confab
docker run --rm --user 0:0 --network none \
  --mount "type=volume,source=${PROJECT}_data,target=/data,volume-nocopy" \
  --entrypoint /bin/sh caddy:2.11.9 -c 'cat /data/.confab-restore-phase; ls -la /data /data/.confab-restore-old'
```

##### Chat was started on an incomplete volume

The restore and both commands never start `workerd` on `/data` in phase `aside`, `partial` or
`undoing`. If someone started it anyway (for example with `docker compose up -d`), it served
incomplete data and may have written to it. In phase `partial` the roll-back would delete what
`/data` holds outside the restore's names, which now includes what chat wrote. In phase `aside` or
`undoing` chat also recreated directories that the safety copy or `.confab-restore-done` still
holds, so the roll-back would stop with "Both /data and /data/.confab-restore-old hold NAME;
nothing was moved over it" (or `.confab-restore-done`). So in these phases
`--roll-back-to-safety-copy` refuses, changing nothing, while `workerd` runs, and once it is stopped
if it was started after the restore stopped (after the restore last wrote `.confab-restore-phase`).

Keep a copy of everything first. Run each block from the checkout, and run the next block only if
the one before printed its last line. `KEEP` is a directory you choose, outside the volume, that
you can write and that has room for a copy of the whole volume.

```sh
# 1. Stop workerd and copy the whole volume aside, as it is now.
PROJECT=confab
KEEP=/srv/confab-kept
(
  set -eu
  mkdir -p "$KEEP/written-on-incomplete-data"
  docker compose stop workerd
  docker run --rm --network none \
    --mount "type=volume,source=${PROJECT}_data,target=/data,readonly,volume-nocopy" \
    --entrypoint tar caddy:2.11.9 -C /data -cf - . > "$KEEP/confab-data-before-roll-back.tar"
  echo "step 1 done: $KEEP/confab-data-before-roll-back.tar"
)
```

```sh
# 2. Phase aside or undoing only, for each entry the roll-back names (here NAME): move it out of
#    /data. It was created after the restore stopped; the copy of it you need is in the safety copy.
docker run --rm --network none --user 0:0 \
  --mount "type=volume,source=${PROJECT}_data,target=/data,volume-nocopy" \
  -v "$KEEP/written-on-incomplete-data:/out" \
  --entrypoint /bin/sh caddy:2.11.9 -c 'mv /data/NAME /out/' && echo "step 2 done: NAME"
```

```sh
# 3. Run the roll-back, saying that what chat wrote on the incomplete data may go from /data.
#    In phase aside or undoing, repeat step 2 for each name it stops on.
node scripts/restore.mjs --roll-back-to-safety-copy --discard-writes-to-incomplete-data
```

The roll-back then puts the data from before the restore back. It starts nothing unless a restore's
own roll-back left the record `.restore-left-chat-stopped` in the backup directory. That happens
when the restore's roll-back could not put the data back and left chat stopped; the record is still
there if you then started `workerd` by hand. With the record, the roll-back also brings the stack up
again from the configuration in place, as `docker compose up -d --force-recreate --remove-orphans`
does, and waits for health. That configuration is the previous one, unless the restore said it could
not put it back: then put it back before you run the roll-back. Without the record, `workerd` stays
stopped. Its configuration may still be the snapshot's, and `docker compose up -d` may have made the
`workerd` container from it: put your previous configuration files back if they differ, then start
chat with `docker compose up -d --force-recreate`. What chat wrote on the incomplete data is in the
tar file and in `$KEEP/written-on-incomplete-data`; nothing merges it back.

##### A safety copy this version cannot read

A restore by an older version (0.2.0-beta.2 or earlier) left `.confab-restore-old` without a phase
marker. That version moved entries one at a time and deleted the copy without a rename, so the copy
may hold all of the previous data, part of it (the rest still in `/data`), or what an interrupted
clean-up had not yet deleted. A restore killed while it copied the snapshot in also left `/data`
with part of the snapshot only: chat may start on it and fail only when someone opens an
Attachment whose file was not copied. Neither command acts on such a copy. Before you change
anything, copy the volume aside (step 1 above). Then look at the volume with the command in
[Interrupted or partial restore](#interrupted-or-partial-restore), and check `/data` against the
manifest of the snapshot that restore restored (its output named it):

```sh
PROJECT=confab
SNAPSHOT=/var/backups/confab/nightly/nightly-2026-12-13   # the snapshot that restore restored
docker run --rm --network none \
  --mount "type=volume,source=${PROJECT}_data,target=/data,readonly,volume-nocopy" \
  --entrypoint /bin/sh caddy:2.11.9 \
  -c 'cd /data && find . -path "./.confab-restore-*" -prune -o -type f -print | while IFS= read -r f; do printf "%s %s\n" "$(stat -c %s "$f")" "$(sha256sum "$f")"; done' \
  > /tmp/confab-data.sha256
node -e '
const fs = require("fs");
const files = JSON.parse(fs.readFileSync(process.argv[1] + "/manifest.json", "utf8")).data.files;
const have = new Map(fs.readFileSync(process.argv[2], "utf8").split("\n").filter(Boolean)
  .map((line) => /^(\d+) ([0-9a-f]{64})  (.*)$/.exec(line))
  .map((m) => [m[3].replace(/^\.\//, ""), { size: Number(m[1]), sha256: m[2] }]));
let bad = 0;
for (const file of files.filter((f) => !f.path.startsWith(".confab-restore"))) {
  const got = have.get(file.path);
  if (got === undefined) { bad += 1; console.log("missing:", file.path); }
  else if (got.size < file.size) { bad += 1; console.log("incomplete:", file.path, got.size, "of", file.size, "bytes"); }
  else if (got.sha256 === file.sha256) continue;
  else if (file.path.endsWith(".sqlite")) console.log("changed:", file.path);
  else { bad += 1; console.log("wrong content:", file.path); }
}
console.log(bad === 0 ? "every file of the snapshot is in /data, none of them shorter than in the snapshot"
  : bad + " file(s) of the snapshot are missing from /data, shorter there, or hold other content: /data is not complete");
' "$SNAPSHOT" /tmp/confab-data.sha256
```

A `missing:`, `incomplete:` or `wrong content:` line means the restore stopped before it copied
that file whole: every file but a SQLite database, the Attachments under `r2/` included, never
changes after it is written. A `changed:` line is printed only for a SQLite file (`.sqlite`) that
is at least the snapshot's size. It is acceptable only if chat ran on `/data` since that restore
(the `workerd` container's `docker inspect -f '{{.State.StartedAt}}'` is later than the restore).
If chat did not run, a `changed:` line means the restore stopped while it copied that database.
If chat did run, the check cannot prove that the database was copied whole before chat wrote to
it: keep the copy of the volume you made until you have used chat and trust it.

- If the check prints `every file of the snapshot is in /data, none of them shorter than in the
  snapshot`, and every `changed:` line is acceptable as above, `/data` holds the snapshot's whole
  data directory, and the copy is the previous data or a partly deleted copy of it. To keep
  `/data`, delete the copy by hand: add `rm -rf /data/.confab-restore-old` to the command that
  looks at the volume.
- If `/data` lacks entries that the copy holds, and no entry is in both, the restore stopped while
  moving data aside. Stop `workerd` (`docker compose stop workerd`), move the copy's entries back
  with `mv /data/.confab-restore-old/* /data/.confab-restore-old/.[!.]* /data/` (the second
  pattern can match nothing; that is fine), remove the empty directory, and start `workerd`.
- In any other case, keep both, and keep the copy of the volume you made.

## Upgrade procedure

Upgrades are deliberate. This is a single-node, single-Durable-Object deployment with no
zero-downtime rolling upgrade or automatic rollback: a restart briefly stops `workerd` (Caddy
returns `503` and WebSockets reconnect), and the application owns all schema migrations.

### Pinned versions and stability requirements

| Component | Pinned value | Recorded in |
| --- | --- | --- |
| workerd runtime | `cloudflare/workerd:1.20261217.1`, by digest (image label `org.confab.workerd-version=1.20261217.1`) | `docker/production.Dockerfile`, `wrangler.jsonc`/`package.json`, image label, snapshot `image.pinned.workerd` |
| Caddy ingress | `caddy:2.11.9`, by digest | `compose.yaml`, snapshot `image.pinned.caddy` |
| Build stage Node | `node:26.12.1-trixie-slim`, by digest | `docker/production.Dockerfile`, snapshot `image.pinned.nodeBuildImage` |
| Application image | `ghcr.io/dustypolk/confab:<version>`; a published version is never replaced | snapshot `image.app.id` and `image.app.ref` |
| Worker name / state layout | Worker `confab`; Durable Object `Workspace` (`storage: sqlite`) in `confab-Workspace/`; local R2 binding `FILES` in `r2/` | `wrangler.jsonc`, snapshot `worker` |
| SQLite migrations | Application-owned, versioned, idempotent; run on Workspace DO startup. V1 ships migrations 1–12: tickets 01–13 use migrations 1–8 (migration 8 is `attachments`/`attachment_cleanup`); ticket 14 adds migration 9 (`messages.reactions_version`/`message_reactions`); ticket 15 adds migration 10 (`conversation_read_positions`/`thread_participants`, with backfill); ticket 16 adds migration 11 (`message_mentions`); ticket 17 adds migration 12 (`message_mentions_user_created_idx` plus mention-created Thread-participant backfill). Migrations 13 to 32 followed and are listed under [Schema migrations](#schema-migrations). Later changes append migrations, listed in `src/worker/migrations.ts` at the commit being deployed. | `src/worker/migrations.ts`, this document |

Keep the Worker name, `Workspace` Durable Object class, SQLite storage layout, local R2 binding
(`FILES`), and `/data` path stable across upgrades and restores. workerd does not migrate stored
state, and Durable Object storage keys include the Worker name; changing any of these invalidates
existing data. `--experimental` is required for static assets and local R2 in the pinned workerd
version; re-test both when considering a workerd upgrade.

### Before upgrading

1. **Record the current version:** `git describe --tags`. Each release's image has its own name, so
   the old image stays on the host beside the new one; do not run `docker image prune -a` until you
   are sure you will not roll back. **If you build the image yourself,** or run 0.2.0-beta.2 or
   earlier (image `confab:production`), save the old image first, because a rebuild takes over its
   name: `docker save <image> | gzip > confab-previous.tar.gz`.
2. **Take a quiesced pre-upgrade backup and verify it:** run `scripts/backup.mjs` (or start the
   `confab-backup.service`), confirm exit `0`, health `200`, and a complete `nightly` snapshot
   with a valid manifest for today. Copy it offsite if you have an offsite process. Record the
   snapshot id (for example `nightly-2026-12-13`) as the rollback target.
3. **Read the upgrade notes** of the new release, and of every release you skip, in
   [CHANGELOG.md](../CHANGELOG.md). For more detail, inspect the diff of `docker/production.Dockerfile`,
   `docker/Caddyfile`, `compose.yaml`, `env/production.env.example`, and `src/worker/migrations.ts`
   for new environment variables, pinned image changes, and schema migrations. Schedule a short
   off-hours maintenance window and tell Members.

Do not upgrade without a recent verified backup and a preserved previous image.

### Upgrade steps

Run every `docker compose` command from the repository directory. With email on,
`COMPOSE_FILE` in `env/production.env`, read through `.env`, keeps `compose.email.yaml` in these
commands without extra flags.

1. **Check out the new release:** `git fetch --tags && git checkout v<new version>`, and add any
   setting the upgrade notes require to `env/production.env`. Git keeps that file, and stops if you
   edited `compose.yaml` or `docker/Caddyfile`, so your changes are never lost silently.
2. **Download the new image** while chat still runs: `docker compose pull workerd caddy`. If you
   build it yourself, run `docker compose build workerd` instead.

   **Only when you upgrade from 0.4.0-beta.1 or earlier:** Caddy ran as root there and kept its
   certificates in `confab_caddy-data`. It now runs without root and keeps them in
   `confab_proxy-data`. Copy them over once, before the next step:

   ```sh
   docker compose run --rm --no-deps --user 0:0 --cap-add CHOWN --cap-add DAC_OVERRIDE \
     -v confab_caddy-data:/from:ro --entrypoint sh caddy \
     -c 'cp -a /from/caddy/. /data/caddy/ && chown -R 65533:65533 /data/caddy'
   ```

   The command only reads the old volume. If you skip it, Caddy asks for new certificates at its first
   start, which takes a few seconds and counts toward the certificate authority's rate limit. Going
   back to the older release, or restoring a snapshot taken with it, uses the old volumes as they
   were. When you no longer need that, remove them: `docker volume rm confab_caddy-data
   confab_caddy-config`.
3. **Deploy and run migrations:** `docker compose up -d` recreates `workerd` with the new
   image and configuration. On Workspace DO startup, the application's versioned SQLite migrations
   run automatically inside the DO transaction; there is no separate migration command, and no
   automatic workerd state migration. Migrations are idempotent and refuse to run against a schema
   newer than the code ("downgrade refusal").
4. **Wait for health:** `curl -fsS "$APP_URL/api/health"` returns `200`. Check
   `docker compose logs workerd caddy` for migration and startup errors.
5. **Verify the application:** sign in, confirm Workspace and Member data, Channel/DM history,
   Threads/Replies, rendered Markdown and mention chips (including autocomplete), Attachments
   (download an old one and upload a new one), realtime WebSocket updates, TLS, and JSON logs. If Caddy or workerd changed, re-check static asset caching,
   compression, `/ws` proxying, and active health checks. With email on, press "Send test email" on
   the Workspace page to confirm workerd still reaches the mail server.
6. **Take a post-upgrade backup** after verification so the new state/config/image are captured,
   and confirm the retention set includes the pre-upgrade snapshot.

### Upgrading from a Team Chat install (0.2.0-beta.1)

Before its rename, this project was Team Chat; the commit tagged `v0.2.0-beta.1` is one of those
builds. An install whose `compose.yaml` says `name: team-chat` keeps its data under three names
this release changed: the Compose project (`team-chat` to `confab`), the Worker (`team-chat` to
`confab`, which names the Workspace's directory and its file in `/data`), and the local R2 bucket
(`team-chat-attachments` to `confab-attachments`, which starts every Attachment and Avatar key).
The [Upgrade steps](#upgrade-steps) above would start this release on a new, empty `confab_data`
volume that shows the first-run setup page, and leave `team-chat_data` as it was. Moving the
volume or editing `name:` alone is not enough: workerd would still not find the Workspace or the
Attachments. Use these steps instead. They were tested with the `v0.2.0-beta.1` image and this
release's image: a Message and its Attachment written before the move read back after it.

Run every command from the repository directory, as root or as an operator in the `docker` group.

1. With the old release still checked out and running, take a backup with that release's scripts,
   as its docs describe, and keep its image: `docker tag team-chat:production team-chat:previous`.
2. Stop the old stack and keep its volumes: `docker compose down` (without `-v`).
3. Check out this release. Add a `CONFAB_*` copy of every `TEAM_CHAT_*` line in
   `env/production.env`, and link `.env`:

   ```sh
   sh scripts/migrate-team-chat-env.sh copy env/production.env
   ln -s env/production.env .env
   ```

   The script edits the file in place, so it keeps its owner, group, and mode. It skips a
   `CONFAB_*` name the file already sets, so running it again changes nothing. If the file
   belongs to root, as the 0.2.0-beta.1 install steps set it, run the script with `sudo`. If the
   repository already has a `.env`, `ln` stops: copy the settings you still need from it into
   `env/production.env`, then `rm .env` and run `ln` again.

   Check the bind settings. 0.2.0-beta.1 read `TEAM_CHAT_HTTP_BIND` and `TEAM_CHAT_HTTPS_BIND`
   only from the shell or `.env`, so a line in `env/production.env` did nothing. Through the
   `.env` link, the copied `CONFAB_HTTP_BIND` and `CONFAB_HTTPS_BIND` now set the host addresses
   for ports 80 and 443. The script says so when it copies one.

   Keep the `TEAM_CHAT_*` lines until step 8: the old release's Caddyfile and `compose.yaml` read
   `TEAM_CHAT_DOMAIN`, `TEAM_CHAT_ACME_EMAIL`, and the bind settings, so going back needs them, and
   this release ignores them. The same rename applies to settings kept outside the env file, such
   as `TEAM_CHAT_ENV_FILE` and the backup and restore settings (`TEAM_CHAT_BACKUP_DIR`, for
   example): set the `CONFAB_*` name wherever you set the old one. The systemd units are now
   `confab-backup.service` and `confab-backup.timer`: install them as [Scheduling](#scheduling)
   shows, then `systemctl disable --now team-chat-backup.timer`.
4. Build the image and create the new project's volumes and containers without starting them:
   `docker compose build && docker compose create`.
5. Copy the data into the new volume. The script only reads the old volume:

   ```sh
   docker run --rm --network none \
     -v team-chat_data:/from:ro -v confab_data:/to \
     -v "$PWD/scripts/migrate-team-chat-data.sh:/migrate.sh:ro" \
     caddy:2.11.9 sh -c 'sh /migrate.sh /from /to && chown -R 65532:65532 /to'
   ```

   On success it prints where the Workspace file now is. It stops without copying anything when
   `confab_data` is not empty, for example after a plain upgrade has already started this release,
   and when `team-chat_data` already holds a `confab-Workspace` directory. It does its work in
   `confab_data/.team-chat-migration` and moves the Workspace into place last, so a run that stops
   partway leaves no Workspace for workerd to start on. After any refusal or failure on
   `confab_data`, run `docker compose down`, `docker volume rm confab_data`, and
   `docker compose create`, then run it again. That deletes only the new volume and anything
   created in it.
6. Optional: keep Caddy's certificates rather than have Caddy reissue them:

   ```sh
   docker compose run --rm --no-deps --user 0:0 --cap-add CHOWN --cap-add DAC_OVERRIDE \
     -v team-chat_caddy-data:/from:ro --entrypoint sh caddy \
     -c 'cp -a /from/caddy/. /data/caddy/ && chown -R 65533:65533 /data/caddy'
   ```

7. Start the stack with `docker compose up -d`, then check it as steps 4 and 5 of
   [Upgrade steps](#upgrade-steps) say: sign in, open Channel history, and download an Attachment
   from before the upgrade. Everyone signs in again, because the session cookie was renamed.
8. Take a backup with this release's scripts. When you no longer need to go back, remove the old
   volumes, `docker volume rm team-chat_data team-chat_caddy-data team-chat_caddy-config`, and the
   old settings, `sh scripts/migrate-team-chat-env.sh remove env/production.env`. Do not use
   `sed -i` here: it writes a new file, which a non-root operator cannot give group `65532`, so
   workerd could no longer read it after its next restart.

To go back before step 8:

1. Stop this release: `docker compose down` (without `-v`).
2. Check out the old release. The env file still holds its `TEAM_CHAT_*` settings, and the `.env`
   link can stay.
3. Start it with `docker compose up -d`. Its volume is unchanged, and its image is still
   `team-chat:production` (or `team-chat:previous`).
4. If you installed the new systemd units, run `systemctl disable --now confab-backup.timer` and
   `systemctl enable --now team-chat-backup.timer`.

A Team Chat stack run under another project name (`-p` or `TEAM_CHAT_PROJECT`) keeps its data in
`<name>_data`; `docker volume ls` lists it. Use that volume in step 5. Snapshots taken by a Team
Chat install restore only with that release's scripts. This release's restore refuses them before
it writes anything and points here.

### Schema migrations

- Migrations are application-owned, ordered, and idempotent SQL executed in a single transaction
  when the Workspace DO starts; the `schema_migrations` table records applied versions. Every schema
  change ships with a migration and test plan.
- workerd never migrates stored state itself. The pinned workerd version and state layout must stay
  compatible with the data directory; the application refuses a data directory whose schema version
  is newer than the running code.
- Migration 8 is the attachment migration delivered by tickets 01–13, migration 9 (ticket 14)
  adds Reactions, ticket 15 adds migration 10 for read positions and Thread participation with
  backfill for existing Channel memberships, DM participants, and Thread authors, and ticket 16
  adds migration 11 (`message_mentions`) for structured Message Mentions, and ticket 17 adds
  migration 12 (`message_mentions_user_created_idx` and the mention-created Thread-participant
  backfill). V1 shipped migrations 1–12. Migrations 13 to 38 are in the table below, and the next
  free migration number is **39**; later changes append migrations 39+. Confirm the new commit's
  migration numbers and tests before deploying.

  | Migration | Name | What it does |
  | --- | --- | --- |
  | 13 | `user_avatars` | Adds the User Avatar columns to `users` (Avatar bytes live in local R2). |
  | 14 | `pending_avatars` | Adds the `pending_avatars` reservation table for in-flight Avatar uploads. |
  | 15 | `abuse_control_and_reaction_cap` | Adds an indexed expiry to rate-limit buckets and caps distinct Reaction emoji per Message. |
  | 16 | `v02_search_topics_pins_notifications` | Adds the first in-database full-text Search index, Channel topics, Pins, and per-Conversation notification preferences. |
  | 17 | `unread_count_indexes` | Replaces the Message timeline index with covering indexes for unread counts. |
  | 18 | `search_index_order_keys` | Replaces the Search index; the maintenance alarm rebuilds it after the upgrade (below). |
  | 19 | `thread_read_cap_indexed` | Rewrites the Thread read-position cap triggers to use indexes. |
  | 20 | `live_root_index` | Adds an index of live root Messages for unread counts. |
  | 21 | `mention_positions` | Stores each Mention's Thread root and sequence, so unread Mention counts walk only new Mentions. |
  | 22 | `deactivated_members_leave_private_channels` | Removes already-deactivated Members from private Channels. |
  | 23 | `backup_contract_and_r2_delete_grace` | Adds the `backup_contract` and `r2_object_references` views and the R2 delete grace (below). |
  | 24 | `projects_and_tasks` | Adds the empty `projects` and `tasks` tables for Channel Projects. |
  | 25 | `whiteboards` | Adds the empty `whiteboards` and `whiteboard_elements` tables for Channel Whiteboards. |
  | 26 | `push_subscriptions` | Adds the empty `push_server_key` and `push_subscriptions` tables for push notifications. |
  | 27 | `project_charts` | Adds a `charts` column to `projects`; every existing Project gets three charts. |
  | 28 | `backup_status` | Adds the empty `backup_status` table, which keeps the last [backup status](#backup-status-for-admins) the host posted. |
  | 29 | `notes` | Adds the empty `notes` and `note_updates` tables for Channel Notes. |
  | 30 | `session_devices_and_maximum_age` | Adds browser and system name columns to `sessions`, and ends each session 90 days after its sign-in. |
  | 31 | `session_device_copy_choice` | Adds a column to `sessions` that says whether the device may keep a copy of recent Messages; existing sessions may. |
  | 32 | `two_factor_sign_in` | Adds the empty tables for [two-factor sign-in](#two-factor-sign-in-in-production) and a column on `sessions` for which of its notices a device has dismissed. It is off for everyone. |
  | 33 | `channel_mentions` | Adds columns to `message_mentions` and `messages` for `@channel` and `@here`. Existing Messages alert nobody anew. |
  | 34 | `channel_rename_and_archive` | Lets a Channel's name change, adds `channel_previous_slugs` for its old names, and `channels.archived_at`. No Channel changes. |
  | 35 | `group_direct_messages` | Adds the empty tables `group_dms` and `group_dm_participants`, and the view `dm_participants` over all DMs. Existing DMs stay as they are. |
  | 36 | `incoming_webhooks` | Adds the empty table `webhooks`. Each webhook also gets a row in `users`, without a Membership, as the author of its Messages. |
  | 37 | `bots` | Adds the empty table `bots`, and triggers that keep each bot with its maker. Each bot also gets a row in `users` and a Membership. |
  | 38 | `bot_reads` | Adds a column to `bots` for what each one reads. Bots that exist read only what mentions them and their Threads. |
  | 39 | `task_messages` | Adds the empty table for the Message a Task was made from. |
  | 40 | `later_list` | Adds the empty table for each Member's Later list. |
  | 41 | `reminders` | Adds what a Reminder on the Later list needs. |
  | 42 | `threads_by_newest_reply` | Records the newest Reply of each Thread, for the Threads view. |
  | 43 | `mark_unread` | Lets read positions move back. |
  | 44 | `custom_statuses` | Adds the empty table for Custom statuses. |
  | 45 | `alert_settings` | Adds the empty table for Quiet hours and pauses. |
  | 46 | `custom_emoji` | Adds the empty table `custom_emoji`, a trigger that refuses a Reaction with one that doesn't exist, and the kind `custom_emoji` in `r2_object_references`. `backup_contract` goes to version 2 (below). |
  | 47 | `link_previews` | Adds the empty table for Link previews, a counter on `messages`, and the kind `link_preview` in `r2_object_references`. `backup_contract` goes to version 3 (below). |
  | 48 | `scheduled_messages` | Adds the empty table for Scheduled messages. |
  | 49 | `favorite_conversations` | Adds the empty table for each Member's Favorites. |
  | 50 | `voice_messages` | Adds a column to `attachments` for the length of a Voice message. Files that exist have none. |
  | 51 | `polls` | Adds the empty tables for Polls and their votes. |
  | 52 | `slack_import` | Adds the empty tables for Slack imports and two indexes on `messages`. The triggers that refuse to delete Messages, Channels, and people now let an import that is being removed delete what it brought. |
  | 53 | `attachment_previews` | Adds columns to `attachments` for the preview of a photo, and the kind `attachment_preview` in `r2_object_references`. `backup_contract` goes to version 4 (below). Files that exist have no preview. |

- Migrations 46 (`custom_emoji`), 47 (`link_previews`), and 53 (`attachment_previews`) need the backup scripts of the same version. Older ones
  can't take an online backup of the migrated database. They warn "Upgrade the backup scripts" and stop chat for
  each backup instead, or fail with `CONFAB_BACKUP_ONLINE_FALLBACK=fail`. The new scripts read
  `backup_contract` versions 1 to 4, so they can be updated first.

- Migration 23 (`backup_contract_and_r2_delete_grace`) prepares online backups. It adds two views
  that a backup reads from a copy of the database, `backup_contract` (the contract version, `1` until Migration 46,
  and the R2 delete grace in seconds) and `r2_object_references` (the key of every R2 object that
  an Attachment, a User Avatar, or a pending Avatar upload references, and whether a snapshot must
  hold it), a one-row table that records the grace in force, and, on the two small queue tables of
  objects waiting to be deleted, columns with constant defaults (`failures`, `retry_at`, and each
  object's `byte_size`), an index, and triggers that keep the per-queue byte totals in a new
  `r2_queued_bytes` table, which the storage quota now adds. On `attachments` it adds `stored` (1 once
  an upload's bytes are written) with a constant default and a trigger that lets only a stored
  Attachment be attached. Attachments attached before the upgrade read as stored; pending ones are
  marked not stored, because the upgrade's restart may have cut their upload off, so a Message cannot
  claim them and they must be uploaded again. That update reads only pending rows, through their
  index. Rows queued before the upgrade record 0 bytes: their sizes were removed with the rows that
  held them. It rewrites no table and reads no row of the large ones but those pending rows. Timed on a 750 MB database (the load-test seed's
  Workspace of 1,000 Members, grown to 1,000,000 Messages, with 100,000 queued deletions), it
  took 16 ms (measured before `stored`, `byte_size` and `r2_queued_bytes` were added; those add no
  table rewrite or scan). It also changes when deleted files leave the disk and makes the storage
  quota count them: see
  [Deleted files stay on disk for 6 hours](#deleted-files-stay-on-disk-for-6-hours).
- Migration 18 (`search_index_order_keys`) replaces the Search index, so that a Search reads
  only Messages the caller can see and stops after one page. It adds `messages.search_key`,
  replaces the `message_search_fts` table with the `message_search_index` FTS5 table, and keeps
  `message_search_fts` as a view over it. The migration itself changes only the schema. In local
  measurements in workerd, a Workspace upgraded through Migration 18 answered its first request
  0.25 seconds after start with 60,000 Messages of 10,000 characters, and 0.29 seconds with
  1,000,000 short Messages.
- The index is then rebuilt from the `messages` table, newest Messages first, by the maintenance
  alarm, never during startup. Each alarm runs one unit and commits it when the alarm ends: the
  unit stops after about 25 ms of work, 1 MiB of Message text and file names, or 10,000 Messages,
  whichever comes first, and always indexes at least one Message. The next alarm starts at once.
  Everything except Search works during the rebuild. A request waits for about one unit: in local
  measurements, requests during a rebuild took 28 to 35 ms at the median, and the slowest request
  of a run took 53 to 67 ms, 67 ms with the machine at a load average of 4.4. These are typical
  figures, not a bound. Search was back 9 seconds after start with 1,000,000 short Messages, 17
  seconds with 200,000 Messages of 1,000 characters, and 49 seconds with 60,000 Messages of
  10,000 characters. Until the rebuild finishes, `GET /api/search` answers `503` with code
  `search_rebuilding` and `Retry-After: 60`, and the Search page shows "Search is unavailable
  while its index is rebuilt after an upgrade. Try again in a few minutes." The Workspace logs
  progress every 10 seconds and when the rebuild ends, for example
  `{"level":"info","event":"search","msg":"search index rebuild progress","done":27068,"total":60000}`
  and `{"level":"info","event":"search","msg":"search index rebuild finished",...}`. `done` counts
  the Messages walked so far; Messages sent during the rebuild can take it past `total`.
- A crash or restart during the rebuild keeps every committed unit and continues after the last
  one. Only the unit that was running is lost. In a local test, killing workerd with `SIGKILL`
  10 seconds into the rebuild of 60,000 Messages of 10,000 characters kept 13,914 indexed
  Messages, and the restart continued from there. There is no size limit and no preflight check:
  a larger Workspace takes longer to become searchable, not to start.
- What the operator sees if Migration 18 goes wrong:
  - **A migration statement fails** (for example, the disk is full): the migration rolls back and
    the data stays at Migration 17. The Workspace logs
    `{"level":"error","event":"error","msg":"workspace startup failed",...}` on every start, health
    checks answer `503`, and requests fail. Fix the cause and restart, or roll back (below).
  - **A rebuild unit fails:** the unit rolls back and the Workspace logs
    `{"level":"error","event":"search","msg":"search index rebuild failed","errorName":"Error","attempt":1,"retryInMs":1000,"afterMessageId":"msg_...","nextMessageId":"msg_..."}`.
    `afterMessageId` is the last Message the rebuild indexed and `nextMessageId` the first one of
    the failed unit. The unit is retried after 1 second, then 2, 4, and so on up to 5 minutes, and
    a restart retries it at once. Search keeps answering `503 search_rebuilding`; everything else
    keeps working.
  - **Some Messages cannot be indexed:** a Message whose `created_at` SQLite cannot read, or the
    1,025th Message in one millisecond, is stored and delivered but text Search cannot find it.
    Search with only filters (`in:`, `from:`, `has:attachment`) still returns it. Once the rebuild
    finishes, and at every later start, the Workspace logs
    `{"level":"warn","event":"search","msg":"messages not searchable","count":N}`. Messages dated
    before 1970 or after 2248-09-26 are searchable and sort correctly.
- Back up before upgrading: an upgrade runs migrations in place and there are no down migrations.
  Rollback therefore restores the pre-upgrade data directory and the previous pinned image, not
  merely the old image against migrated data. After Migration 18 in particular, an earlier image
  refuses the data directory (its schema version is newer than that code), so rolling back always
  needs the pre-upgrade snapshot.

### Rollback

Rollback restores the pre-upgrade snapshot (data directory, deployment configuration, and pinned
image) and starts the previous version:

1. **Ensure the previous image is available:** `docker image ls` should still list the old version;
   if not, pull it again. If you build the image yourself and its name now points at the new build,
   retag the recorded old image ID (`docker tag <recorded-old-image-id> <image.app.ref>`)
   or load the saved image (`docker load < confab-previous.tar.gz`). Restore refuses to start
   when the image ID does not match the snapshot.
2. **Restore the pre-upgrade snapshot:**

   ```sh
   sudo env CONFAB_BACKUP_DIR=/var/backups/confab \
     CONFAB_HEALTH_URL=https://chat.example.com/api/health \
     node scripts/restore.mjs --snapshot <pre-upgrade-snapshot-id>
   ```

   Restore verifies the snapshot, restores the old configuration and whole `/data` directory with
   `65532:65532` ownership, starts the previous pinned image, and verifies health. Do not restore
   only the image or only the config: old code must run against the old schema and state directory.
3. **Verify the rollback:** repeat health, sign-in, history, Attachment, and WebSocket checks, and
   with email on, "Send test email". If the restore warned that workerd has no route to the mail
   server, add the line it printed and run `docker compose up -d`. Take a backup of the
   rolled-back state if desired.
4. **Data written after the pre-upgrade backup is lost** when rolling back to it. If the failed
   upgrade produced important data, take a separate backup of that state first (`scripts/backup.mjs`
   captures it under its own date; or copy the failed volume) before restoring the older snapshot.
   Restore's rollback-on-failure preserves the pre-restore data automatically, but a *successful*
   restore removes the previous `/data` after health verification.

If the restore script cannot run, the manual equivalent is: stop `workerd`, copy the snapshot's
`data/` into the `/data` volume and `chown -R 65532:65532 /data`, copy the snapshot's configuration
files back, make sure the old image is present under the name that `compose.yaml` uses, and run `docker compose up -d` from
the repository directory, where it reads `COMPOSE_FILE` from the restored env file — but
prefer `scripts/restore.mjs`, which verifies checksums, ownership, configuration, and health and
rolls back on failure.

### Release verification checklist

Before deploying a new commit, run the local checks on a test host. The latest V1 release evidence
and known deferred items are recorded in [docs/release-notes.md](release-notes.md).

```sh
pnpm install --frozen-lockfile
pnpm exec playwright install chromium webkit   # one-time per host
pnpm typecheck
pnpm test
pnpm test:e2e                # all browser specs, including test/browser/release-smoke.spec.ts
pnpm smoke:production        # 13-check production image + Caddy stack smoke (free loopback 80/443)
pnpm test:backup-restore     # real backup/restore/retention/failure drill (free loopback 80/443)
```

- `pnpm typecheck` covers the Worker, web client, Node/test, and browser-test TypeScript projects.
- `pnpm test` runs the pure-function unit tests, harness self-tests, and running-app integration
  tests against the built app under the pinned workerd binary.
- `pnpm test:e2e` runs every Chromium spec against the built SPA served by workerd, including the
  cross-feature `release-smoke.spec.ts` journey (setup, invite, Channel, live Messages, Thread,
  Reaction, Mention/Mentions, Attachment, mobile width, DM/home deep links, and reconnect).
- `pnpm smoke:production` builds and runs the real production image with Caddy on loopback 80/443
  and verifies image/container hardening, TLS/ingress, WebSockets, JSON logs, Attachments,
  cross-feature chat, active health checks, and failover/persistence.
- `pnpm test:backup-restore` drives the real quiesced backup/restore scripts against the production
  stack on loopback 80/443, including retention pruning, rollback, corrupt/pinned-image preflight
  rejection, and restoration of Messages, Thread Reply, Attachment, read state, Reactions,
  Mentions, and mention-based Thread participation (migrations 9–12 data).
- Both run Compose in a temporary project directory of their own, which holds copies of the files
  they need, a `compose.yaml` whose `name:` is the test's project, and a `.env` link to the test's
  env file. They drop every `COMPOSE_*` variable from their environment first. Your checkout's
  `.env`, `compose.override.yaml`, and exported `COMPOSE_FILE` therefore never change what they
  start, and a restore in the drill writes only into those copies.
- Run the two Docker suites **sequentially** with free loopback 80/443; both build/tag
  the app image under the name in `compose.yaml` and create uniquely named Compose projects. Do not run them concurrently
  with another worktree's smoke or backup/restore run. Confirm no `confab-smoke-*` or
  `confab-backup-test-*` containers, volumes, or networks remain afterwards.

See [Verification](#verification) for details, including the operational backup/restore test.

## Verification

### Automated production-like smoke

```sh
pnpm smoke:production
```

The smoke (`scripts/smoke-production.mjs`) requires Docker and free loopback ports 80/443. It uses a
unique Compose project `confab-smoke-*`, builds the real production image, runs workerd and Caddy
with `CONFAB_DOMAIN=localhost` (Caddy internal CA) bound to `127.0.0.1`, and runs thirteen checks:

1. Production image: pinned workerd version, non-root user `65532:65532`, runtime command/args, and
   that `/bin/sh`, Node, and pnpm are absent from the runtime image.
2. Compose configuration and container state (two checks, compose configuration and container
   hardening): only `caddy` and `workerd`; workerd non-root,
   read-only rootfs, `cap_drop: ALL`, no host ports, read-only env file, named `/data` volume, 30s
   stop grace period, private internal `backend` network; Caddy `2.11.9` read-only, non-root,
   with no capabilities and loopback-published 80/443; memory and process limits on both; `/data` owned by `65532:65532`.
3. TLS and ingress: HTTPS health with Caddy's internal CA (TLS 1.3, Caddy issuer), HTTP→HTTPS 308,
   SPA and SPA fallback served by workerd through Caddy, hashed assets with immutable caching and
   gzip + zstd compression, Worker-first JSON 404s, and `/ws` rejection through Caddy
   (unauthenticated `401`, foreign Origin `403`, structured JSON); the health body includes
   `worker`/`workspace`/`storage`/`files` all `ok`.
4. Authenticated realtime through Caddy: reads the setup token from workerd logs, completes
   first-run setup through HTTPS, opens a WebSocket to `wss://localhost/ws` with the session cookie
   and `Origin`, posts a Message to `#general`, and asserts the pushed `message.created` event
   (conversation, sequence, client idempotency key, Message body/author, no email), then confirms
   Caddy's access logs record the closed `/ws` upgrade as `101`.
5. The internal backup status route is not reachable through Caddy: with a valid token and body,
   every spelling of `/api/internal/backup-status` that a server might resolve to it, sent literally
   (dot segments, encoded separators, absolute-form and opaque targets), gets Caddy's own
   `404` (no `Via` header, which every proxied response has) and nothing is stored, while the same
   post from the `backend` network is stored.
6. Attachments through Caddy: uploads a PNG and an HTML file as streamed `POST /api/attachments`
   requests, claims both on a Message, verifies inline PNG and `attachment`-disposition HTML
   downloads with `nosniff`, exact byte round-trips through local R2, unauthenticated download
   `401`, foreign-Origin upload `403`, and no Attachment filename/body canaries in logs.
7. Cross-feature chat through Caddy: creates an Admin invite, accepts it as a second Member
   (auto-joined to `#general`), and opens an authenticated WebSocket for that Member. An Admin root
   Message carries Markdown, raw HTML source, and a direct `@handle` Mention; the smoke verifies the
   verbatim source, structured Mention resolution, and live `message.created`. It then adds and
   removes a Reaction (viewer-specific counts, who-reacted, `reaction.updated`), reads the
   Conversation (`read-state.updated` and Mention clearing), adds a Thread Reply Mention
   (mention-based Thread participation, unread Reply, live Reply event), reads the Thread (combined
   Thread/Conversation read state), and verifies a private Channel created by Admin is absent from
   the second Member's directory and returns `404` for non-member Message reads.
8. User Avatar upload/download through Caddy: an authenticated Member fetches the Avatar with
   exact bytes, immutable private caching, `nosniff`, the sandbox CSP, and Caddy security headers;
   an unauthenticated fetch returns `401`.
9. v0.2 daily-driver features through Caddy: the ephemeral online Presence snapshot on `/ws`
   connect, a `#general` Channel topic update with a live `conversation.updated` event, full-text
   Search (Message body, Attachment filename, Tombstone exclusion, private-Channel isolation), a
   Conversation Pin with a live `pin.updated` event, and a muted Notification preference with its
   live update event.
10. Caddy JSON access/runtime logs: JSON-only, TLS metadata, statuses/duration, no request/response
   headers, and no canary cookies, `Authorization` headers, or bodies in any log, including
   Attachment upload/download entries.
11. Application logs: JSON request events on stdout with expected levels and fields (including
   `/ws` `401`/`403`/`101` and Attachment upload/download), plain-text workerd runtime line on
   stderr, no canary secrets or Attachment filenames/bytes, and periodic Caddy active health-check
   requests observed at the configured ~5s interval with no client traffic.
12. Failover and persistence: graceful `docker compose stop workerd` (SIGTERM, exit 0), Caddy
   returning `503` after its health check fails and recording it, workerd restart with health
   recovering to `200`, Workspace SQLite files and local R2 Attachment files persisting in `/data`
   across the restart, and the seeded Attachment still streaming successfully after the restart.

The smoke tears down its containers, volumes, networks, and temporary files before exiting and
verifies no labeled resources remain. Set `SMOKE_KEEP=1` to leave the stack running for debugging
and print its env file, CA path, and teardown command.

### Operational backup/restore test

```sh
pnpm test:backup-restore
```

The operational test (`scripts/test-backup-restore.mjs`) drives the real `scripts/backup.mjs` and
`scripts/restore.mjs` against a real production-like stack. Like the production smoke it requires
Docker + Compose and free loopback ports 80/443, uses a unique Compose project
`confab-backup-test-*`, builds the pinned production image (set `BACKUP_TEST_SKIP_BUILD=1` to
reuse an image already built), and runs the stack with Caddy on plain HTTP at
`http://127.0.0.1` (no public DNS or TLS needed). While you work on one phase, name it in
`BACKUP_TEST_ONLY` (for example `BACKUP_TEST_ONLY=crash-matrix`; an unknown name lists them all): the
test then takes one snapshot, restores it, and runs only that phase. Run it without
`BACKUP_TEST_ONLY` before you call the change done. The full test verifies:

1. **Seeded state through the public boundary:** first-run setup; an Admin invite accepted by a
   second Member (auto-joined to `#general`) with a fresh session; two root Messages in `#general`
   (the second claiming an uploaded Attachment); a Thread Reply; and, in a second public Channel
   joined by both Members, two roots, a Reaction on the first root, a partial read position for the
   second Member (first root read, second unread), and a Thread Reply Mention on the first root
   that creates a Mention and mention-based Thread participation with one unread Reply. This seeds
   the migration 9–12 data (Reactions, read positions, Mentions, and mention-created Thread
   participants) that must survive backup and restore, isolated from `#general` rollback markers.
2. **Destination separation:** a backup destination inside the live `/data` volume is refused
   before `workerd` is stopped; health and the service are untouched.
3. **Already-stopped workerd:** after a clean `docker compose stop workerd`, a backup for
   `2026-11-14` copies the quiescent data, records `workerdWasRunning: false`, leaves `workerd`
   stopped (no unsolicited restart), and commits a valid snapshot; the test then restarts the
   stack and returns to health `200`.
4. **Copy-failure safety:** a `docker cp` failure injected through a PATH wrapper makes the backup
   exit non-zero and report the error; `workerd` is restarted, health returns to `200`, partial
   staging/lock artifacts are removed, no snapshot is created for that date, and prior snapshots
   are neither modified nor pruned. The failure date is then retried successfully.
5. **Retention with injected backup dates:** 12 successful backups with `CONFAB_BACKUP_DATE`
   (the already-stopped `2026-11-14` snapshot plus five Sundays and six other days,
   `2026-11-15` through `2026-12-13`) end with exactly 7 nightly snapshots
   (`2026-12-07`..`2026-12-13`) and 4 weekly snapshots (`W47`..`W50`); `nightly-2026-11-14/15/22/29`,
   `nightly-2026-12-06`, and `weekly-2026-W46` are pruned, while `weekly-2026-W47` remains
   restorable after its source `nightly-2026-11-22` is pruned. Every retained snapshot passes full
   manifest/data/config SHA-256 verification and records the pinned image ID, Worker layout, and
   excluded Caddy volumes.
6. **Restore after wiping live data:** the env file is drifted and the entire stack/volume is
   removed with `docker compose down -v`; `scripts/restore.mjs` restores `nightly-2026-12-13` from
   the snapshot, replaces the drifted env file, leaves repository configuration byte-identical,
   reports `/data` entries owned `65532:65532`, starts the same recorded image ID, and passes
   health, fresh sign-in, Workspace identity, `#general` history, Thread Reply, Attachment
   byte/header checks, and (as the second Member) restored read state, Reaction summaries and
   who-reacted, unread Mentions with Thread context, and mention-based Thread participation
   through Caddy.
7. **Failed-restore rollback:** a new live Message and a drifted env file are created, then a
   restore with an unreachable health URL fails after data replacement. The script exits non-zero
   and rolls back: the pre-restore data (including the live Message, Attachment, and the second
   Member's read-state/Mention/Thread state), the drifted env file, and the previous stack are
   restored; health, ownership, and seeded state are verified.
8. **Preflight rejection:** a snapshot copy with a corrupted data byte is rejected on checksum
   verification, and a snapshot copy recording a different pinned image ID is rejected on image
   mismatch; both exit non-zero without changing live state, health, or history.

9. **Restore from a destination:** snapshots are built from copies of the real snapshot, each
   uploaded to its own local-path repository: a file the manifest does not list, a symlink in
   `data/`, a wrong checksum in the manifest, a `confab-id` tag naming another id than the
   manifest, a manifest claiming more bytes than the disk has free, terminal escapes and bidi controls in
   manifest strings, and a corrupted pack. Each
   makes `restore.mjs --from` and `backup-verify.mjs` exit non-zero before any live change, with no
   staging directory, lock, or restic container left, nothing from the repository repeated, and
   the drill's failure recorded under `drills` with its code and nothing else in `status.json`
   changed. The drill on the NAS destination passes, records only its `drills` entry, and leaves
   workerd and the configuration untouched. A backup started while a drill downloads waits for the
   drill to give way and succeeds; the drill exits 75, records nothing, and leaves nothing behind. SIGINT, SIGTERM, SIGHUP,
   and SIGQUIT during a download (a shim holds the restic restore) stop a restore and a drill with
   exit 128 plus the signal and nothing left behind. Last, with the stack, local snapshots,
   `status.json`, and backup directory wiped, `restore.mjs --from NAS` lists, refuses a weekly id
   with the way forward, and restores `nightly-2026-12-13`; health, sign-in, history, Attachment
   bytes, and `/data` ownership are checked as in step 6.

The test tears down its containers, volumes, networks, and temporary directories before exiting
and verifies no labeled Compose resources remain. Set `BACKUP_TEST_KEEP=1` to leave the stack,
env file, and backup directory for debugging, and print the teardown command. With a cached image
the run takes roughly 30-50 seconds; the first production image build adds build time. The
test exercises no direct SQLite, R2, or schema inspection: migrations 9–12 data is verified only
through the public API and Caddy after restore and rollback.

### Backup destination test

```sh
pnpm test:backup-remote
```

`scripts/test-backup-remote.mjs` needs only a Docker daemon (no Compose stack, no free ports, no
cloud account). It starts a pinned S3-compatible test server (versitygw, by digest) on Docker's
default bridge and runs the real restic container through `scripts/backup-init-destination.mjs` and
the upload code against it and against a local path. It checks that init creates the repository and
a `0600` password file without printing it, is idempotent, and refuses a repository with foreign
snapshots; that a fixture snapshot uploads, lists, and verifies, that a second upload adds far less
(deduplication), and that retention keeps two restic snapshots under the defaults and one under
keep-daily 1; that a corrupted pack on either destination is `verify_failed`; that a wrong
password, refused keys, a refused connection, a stopped server, a missing local directory, and a
held lock give `wrong_password`, `auth_failed`, `repository_unreachable`, and `repository_locked`;
that a failed destination leaves the local snapshot unchanged; and that no secret appears in a log
line or `status.json`. It takes about three minutes, removes its containers, and removes images it
pulled. `pnpm test:backup-restore` also runs a real backup with a local-path destination.

### Local HTTPS verification by hand

```sh
# env/production.env for a local internal-CA run:
#   APP_URL=https://localhost
#   ENVIRONMENT=production
#   CONFAB_DOMAIN=localhost
#   CONFAB_ACME_EMAIL=ops@localhost.test

CONFAB_HTTP_BIND=127.0.0.1 CONFAB_HTTPS_BIND=127.0.0.1 docker compose up -d --build

docker cp "$(docker compose ps -q caddy):/data/caddy/pki/authorities/local/root.crt" /tmp/caddy-root.crt
curl --cacert /tmp/caddy-root.crt -fsS https://localhost/api/health
curl --cacert /tmp/caddy-root.crt -I -H 'Accept-Encoding: gzip' https://localhost/assets/<hashed>.js
curl -I http://localhost/          # 308 to https://localhost/
```

For plain HTTP instead, set `CONFAB_DOMAIN=http://localhost` and `APP_URL=http://localhost` (keep
a syntactically valid `CONFAB_ACME_EMAIL`) and request `http://localhost/api/health`.

### Related checks

- `pnpm typecheck`, `pnpm test`, `pnpm test:e2e` cover the app, built SPA, health endpoint
  (including the R2 `files` check), browser
  smoke, and application JSON logging (including stdout/stderr separation and secret-free request
  logs), plus ticket 06's Admin Members, roles/status, Workspace rename, Member picker, and
  password-reset coverage and ticket 07/08 Channel and Message coverage at the running-app and
  Chromium browser seams (send/list authorization, idempotent retries and key conflicts,
  ordering/concurrency, sequence-cursor pagination, the 10,000-code-point boundary, Message
  preservation and attribution, sidebar last activity, optimistic pending/failed/retry states, and
  reload persistence), plus ticket 09 DM coverage at the same seams (first-Message creation,
  unique pair under concurrent first sends, self/group/unknown/deactivated recipient rejections,
  existing-DM sends, participant-only reads/sends with byte-identical non-participant and Admin
  not-found responses, participant deactivation and reactivation, DM pagination/10,000-code-point
  rules/sidebar metadata/restart persistence, the New message picker and empty-compose no-op,
  second-context refresh visibility, and non-participant direct-route denial), plus ticket 11 Thread
  coverage at the same seams (Thread read/send authorization and root validation, Reply
  idempotency/conflicts/concurrency, non-contiguous sequence pagination, root reply counts and
  last-reply metadata, live Reply fanout and reconnect refetch, and the Thread panel UI including
  pagination, optimistic Reply retry, live updates, empty/error states, and DM Threads), plus
  ticket 12 edit/delete/Tombstone and moderation coverage at the same seams (author edits/deletes,
  non-author and Admin-edit denials, public-Channel Admin moderation versus private-Channel/DM
  author-only rules, edit validation/10,000-code-point bounds, Tombstone inertness and preserved
  Replies/Thread metadata, versioned reply-count/last-reply updates, `message.updated`/
  `message.deleted` fanout and reconnect persistence, no body logging, and Chromium edit/delete/
  Tombstone/Thread-panel flows), plus ticket 13 Attachment coverage at the same seams (streamed
  upload/download, 25 MB and 10-file boundaries, malformed/empty/over-length uploads, arbitrary
  types and MIME/disposition/nosniff behavior, pending ownership and short-TTL alarm expiry/cleanup,
  atomic claims, concurrency, replay/conflicts, Attachment-only roots/Replies/DMs, empty-edit
  rules, Tombstone and Admin-moderation deletion cleanup, Conversation/Admin/deactivation access
  matrix, realtime Attachment metadata and non-member isolation, log hygiene, and Chromium upload
  progress/retry/remove, inline preview, download card, size/count errors, Thread/DM Attachments,
  deletion, and access flows), plus ticket 14 Reaction coverage at the same seams (emoji
  validation for astral/multi-codepoint and rejected values, picker free-entry trim/validation,
  root and Reply Reactions in Channels
  and DMs, idempotency/multiplicity/own-only removal and no Admin removal, the full access matrix
  with byte-identical not-found responses, Tombstone rejection and clearing on delete, duplicate
  and deterministic summaries, `reaction.updated` per-viewer fanout/isolation/no-op suppression
  and reconnect refetch, viewer-specific `message.updated`, logging privacy, and Chromium
  picker/free-entry-any-emoji/toggle/counts/who-reacted/Tombstone/non-member/Admin/retry/reconnect
  flows), plus ticket 15
  read-state coverage at the same seams (derived Conversation unread excluding own Messages,
  Tombstones, and Replies; monotonic/capped read advances with older submissions as no-ops;
  join/add/create/`#general`/DM initialization and reactivation behavior; Thread participation,
  root/Reply initial positions, viewer-specific root indicators, Thread unread excluding own/
  Tombstones and not inflating Conversation unread; read-endpoint authorization/validation;
  per-User `read-state.updated` delivery to all tabs only, multi-tab sync, reconnect refetch, and
  restart persistence; in-memory migration-10 backfill evidence; and Chromium unread badges,
  badge clearing on open, multi-tab/cross-view sync, participant-only Thread-root indicators,
  hidden-page no-mark/visibility-return marking, join-history-as-read, and DM creator/recipient
  unread flows), plus ticket 16
  formatting and Mention coverage at the same seams (Markdown subset parsing and unsafe-scheme/
  raw-HTML/image/iframe/script rejection with sanitizer unit tests, Mention token boundaries,
  email/code/link/escape/overlong/reserved exclusions and composer helpers, Channel/DM/root/Reply
  Mention resolution for active Members with Conversation access versus unknown/inactive/non-member/
  reserved/email/boundary cases, duplicate/case-insensitive/self resolution, edit reconciliation
  against access changes, Tombstone cleanup and inertness, realtime Mention payloads on
  create/edit/reaction/delete with reconnect refetch, email-free and log privacy, strict realtime
  Mention validation and timeline reconciliation, and Chromium rendered-format, DOM-safety,
  mention-chip-versus-plain-Handle, inline/live-edit reconciliation, Tombstone, and Channel/DM/
  Thread Reply autocomplete insertion flows).
- `pnpm dev:check` and `compose.dev.yaml` remain the containerized development stack.
- Ticket 18's backup/restore coverage: `test/unit/backup.test.ts` covers pure backup-date/ISO-week
  math, snapshot ids, weekly promotion planning, 7/4 retention pruning, path safety, JSONC
  parsing, Worker state-layout extraction, manifest validation, and weekly manifest promotion;
  `pnpm test:backup-restore` covers the real quiesced backup, retention with injected dates,
  copy-failure safety, destination separation, full restore after wiping live data, pinned-image
  enforcement, corrupt-snapshot rejection, and failed-restore rollback described above.
- Ticket 19's cross-feature release coverage: `test/browser/release-smoke.spec.ts` runs three
  Chromium tests against the built SPA served by workerd: (1) the complete V1 journey in two
  browser contexts — first-run setup from the startup-log setup token, Admin invite creation and
  second-context acceptance, public Channel creation/join, live Messages, Thread/Reply with root
  metadata, Reaction add/remove with counts/who-reacted, composer-autocomplete `@handle` Mention
  with Markdown rendering, unread/mention sidebar indicators, the Mentions view with Conversation
  and `?thread=` deep links, image/file Attachment upload/download (preview, filenames, exact
  bytes), private-Channel non-member isolation, and a mobile-width shell/composer check with no
  horizontal overflow; (2) DM parity and Thread deep links on `/dm/:conversationId` and `/` —
  DM/`#general` Reply Mentions, read/unread clearing, shareable/reloadable `?thread=` URLs,
  closing clearing the query, and browser Back/Forward restoring Thread state; and (3) reconnect
  reconciliation after a forced offline drop — another session's read, an edit, a delete, a
  Reaction, a root Mention, and a Reply Mention are all reflected after reconnect with correct
  unread/mention/Thread indicators. Existing focused suites cover DM parity (Messages, Threads,
  Reactions, Attachments, Mentions, read state, edits/deletes, privacy), privacy boundaries,
  reconnect after edits/deletes/reactions/threads/messages/mentions, and Attachment access; the
  release audit and any fixes are recorded in [docs/release-notes.md](release-notes.md).
  `pnpm smoke:production` adds the cross-feature chat check through Caddy described above, and
  `pnpm test:backup-restore` additionally verifies restoration of the migration 9–12 data.

## Troubleshooting

| Symptom | Likely cause and fix |
| --- | --- |
| `open /etc/caddy/Caddyfile: permission denied` | Host file mode is too restrictive for Caddy with all capabilities dropped. `chmod 644 docker/Caddyfile`. |
| workerd exits immediately with an env-file error | `env/production.env` missing, unreadable by UID/GID `65532`, or `CONFAB_*` missing. Copy the template and set `sudo chown "$(id -un)":65532 env/production.env && chmod 640 env/production.env`. |
| Every `docker compose` command stops with `CONFAB_DOMAIN is not set` | Compose gives Caddy its two settings from `.env`, which does not exist. Run `ln -s env/production.env .env`, or pass `--env-file env/production.env`. |
| "Send test email" fails with `unreachable` or `timeout`, or invites say the email failed | workerd has no route out. Add `COMPOSE_FILE=compose.yaml:compose.email.yaml` to `env/production.env` and run `docker compose up -d` from the repository directory. Check that `SMTP_HOST` is a public DNS name, that a host firewall rule on `confab-egress` allows its address and port, and `docker compose logs workerd`. |
| "Send test email" fails at the login step though the password is right | A `$` in the password. workerd expands it, as Compose does. Write each `$` as `\$` inside double quotes; see [Configuration](#configuration). |
| A backup or restore stops with `... has Compose settings the scripts refuse` or `... the restore refuses` | The env file sets a `COMPOSE_` setting, or `CONFAB_ENV_FILE`, on the line named. The only one allowed is a line of its own reading `COMPOSE_FILE=compose.yaml` or `COMPOSE_FILE=compose.yaml:compose.email.yaml`; `CONFAB_ENV_FILE` may only name the env file itself. Fix or remove the line. |
| A backup or restore stops with `.env exists but is not a link to the env file` | The repository has its own `.env`, so your `docker compose` and the scripts would read different settings. Merge it as [Configuration](#configuration) describes. |
| A script says Compose's output "is not shown" | Compose can quote env file text, so the scripts hold its output back. Run the command the message prints to see it. |
| Invite or reset links in received email do not open the right page | The provider rewrote the links (click tracking). Turn click tracking off at the provider. |
| Caddy does not get a certificate | Domain does not resolve to the host, ports 80/443 are blocked, or `CONFAB_DOMAIN` does not match `APP_URL`. Check `docker compose logs caddy` and DNS. |
| Caddy returns `503` | Its active health check against `/api/health` is failing; workerd logs show application errors. During startup or a workerd restart a brief 503 window is expected. |
| Ports 80/443 already in use | Stop the conflicting service, or use `CONFAB_HTTP_BIND`/`CONFAB_HTTPS_BIND` for a loopback/local run. `pnpm smoke:production` and `pnpm test:backup-restore` require free loopback 80/443. |
| Caddy/browser warns about the certificate locally | Caddy's internal CA root is not trusted on the client. Extract `root.crt` from `proxy-data` or use the `--cacert`/`SSL_CERT_FILE` mechanism. |
| State looks reset | Ensure the `data` volume is still mounted at `/data` and the Worker name/config is unchanged; `docker compose down -v` deletes the volume. |
| Backup exits with “Another backup, restore, or restore drill appears to be running” | The exclusive `.backup.lock` in `CONFAB_BACKUP_DIR` is held by a running backup, restore or drill, or was left by a crash or a SIGKILL (SIGINT, SIGTERM, SIGHUP, and SIGQUIT release it). The message names the lock's process id. Check `systemctl status confab-backup.service confab-backup-verify.service` and `ps -o pid,lstart,args -p <pid>`. If neither shows `scripts/backup.mjs`, `scripts/restore.mjs` or `scripts/backup-verify.mjs` running, remove the lock file and rerun; if it was a restore, read [Interrupted or partial restore](#interrupted-or-partial-restore) first. A killed backup's or restore's lock is never removed automatically: live state may be mid-change. A killed drill's lock is taken over by the next backup, restore or drill: the lock records the holder's boot id and process start time, so a reused process id or a reboot is recognised, and a drill changes no live state. Runs taking it over at once go one at a time (through `.backup.lock.takeover-*`, removed afterwards), and a lock that a live run holds is never moved or removed. |
| Backup host crashed or was killed while `workerd` was stopped | Start the stack (`docker compose up -d`), confirm `/api/health`, remove the stale `.backup.lock` after confirming no backup is running, and rerun. Stale `.staging-*` artifacts are cleaned on the next run; prior snapshots remain intact. |
| Backup says workerd is not running and its previous exit code was non-zero | The service is already stopped from an unclean shutdown (for example SIGKILL), so the data directory cannot be assumed quiescent. Start the stack, confirm health, and rerun the backup so it can stop workerd gracefully; prior snapshots are untouched. |
| Backup fails with “Backup destination … is inside the live data volume” | `CONFAB_BACKUP_DIR` is inside (or contains) the `/data` volume mount. Point it at a separate host path such as `/var/backups/confab`; the backup refuses before stopping workerd. |
| Backup fails with “workerd did not stop gracefully” or SQLite WAL/SHM remaining | The container exited non-zero or did not checkpoint cleanly (for example a SIGKILL after the 30s grace period). The backup stops before committing; prior snapshots are untouched and workerd was restarted. Check `docker compose logs workerd`, then rerun. |
| Backup fails with “Failed to copy /data” | `docker cp` failed (for example destination disk full or permission error). Workerd was restarted and prior snapshots were not pruned; free space/fix permissions and rerun. Stale staging is cleaned on the next run. |
| A backup exits non-zero after "committed, but N of M destination(s) failed" | The local snapshot is complete. The failure code per destination is in the log and in `status.json`; see [Failure codes](#failure-codes). The next run retries. |
| A backup exits non-zero after "Destination X does not upload this run" or "The backup destination settings are invalid" | A `CONFAB_DESTINATIONS` or `CONFAB_DEST_<ID>_*` setting, a password file, or a credentials file is wrong. The message names the setting or the file's role, and for a credentials file the line number (for example "the credentials file: line 3 names a key that is not allowed"), never a value. The local snapshot was still taken. The first message skips only that destination; the second, for a problem that belongs to no one destination, skips them all. Fix it; the next run uploads again. |
| Weekly snapshot missing for a week | The nightly for the promotion weekday did not run successfully, or weekly promotion failed (reported non-zero after committing that night's nightly). Prior weeklies remain; check the backup log and run a manual backup. Choose a promotion weekday your schedule reliably hits (`CONFAB_WEEKLY_PROMOTION_WEEKDAY`). |
| Backup directory contains unrecognized/invalid snapshot directories | They are warned about, excluded from retention counts, and never deleted automatically. Inspect the manifest/paths (for example a partial manual copy) before removing them; valid snapshots are unaffected. |
| Restore fails with “Snapshot … failed integrity verification” | The snapshot is corrupt or partial (missing/extra file, size or SHA-256 mismatch, or manifest inconsistency). Nothing live was changed. Pick another nightly/weekly snapshot; do not edit snapshots to bypass checksums. |
| Restore fails with “does not match the snapshot's recorded pinned image” | The image name in the snapshot is missing on this host or points at another image ID (for example a local build took over the name). Pull the recorded version, retag the recorded image (`docker tag <recorded-id> <image.app.ref>`) or load the saved image; rebuild from the recorded commit and use `--allow-image-mismatch` only when the pinned `workerd` version label matches. |
| Restore fails with “Could not render the Compose configuration” or a mount mismatch | The restored Compose/env files are inconsistent with the existing stack, or `CONFAB_ENV_FILE`/`CONFAB_COMPOSE_FILE` point at the wrong place. Restore previous configuration was attempted; check those paths and the Compose project name (`CONFAB_PROJECT`), then retry. |
| Restore or backup fails with “An interrupted restore left .confab-restore-old in the data volume …” (backup: `safety_copy_pending`) | A previous restore was interrupted; the message says what `/data` and `/data/.confab-restore-old` each hold and which command applies. Follow [Interrupted or partial restore](#interrupted-or-partial-restore), then rerun what failed. A backup that reports this still committed tonight's snapshot unless the message says `/data` is not complete. |
| Restore health check times out and rolls back | The restored service did not become healthy in `CONFAB_HEALTH_TIMEOUT_SECONDS` (for example APP_URL/Origin misconfiguration, migration error, or unreadable env file). The script restores the previous data/config/stack when there was one. Check `docker compose logs workerd` and the restore output, fix the cause, and retry; the snapshot is intact. |
| Restore reports `/data` entries not owned by `65532:65532` | A manual copy or helper image problem left wrong ownership; workerd can fail to read/write state. Rerun restore (it chowns recursively) or run the same helper `chown -R 65532:65532 /data` against the volume. |
| Caddy issues new certificates or serves an untrusted certificate after restore | Expected: `proxy-data`/`proxy-config` are excluded from backups and reissuable. Public ACME certificates are reissued (mind ACME rate limits); local internal-CA roots change, so re-extract/trust `proxy-data`'s `root.crt`. |
| Restore/backup script fails with a Docker permission error | The operations host user lacks Docker socket access. Run as root, add the user to the `docker` group, or use `sudo`; the scripts require host Docker access. |
| An invite link shows “Invite unavailable” | The link is malformed, was already used, was revoked, or is older than 7 days. Create a new invite from `/admin/invites` and deliver it out of band. |
| A Member cannot see the Invites, Members, or Workspace screens | `/admin/invites`, `/admin/members`, and `/admin/workspace` (and their APIs) are Admin-only; the server rejects non-Admins with `403 forbidden` and the SPA redirects them to `/`. Promote the Membership from `/admin/members`. |
| An Admin invite link is not shown after reload | With email on, the link goes only to the Member and is never shown. With email off, it is returned only by the creation response and is never stored or listed again; create a new invite if the link was lost. |
| “At least one active Admin must remain in the Workspace” | The last active Admin cannot be demoted or deactivated. Promote another Member to Admin from `/admin/members` first; deactivated Admins do not count as active. |
| A Member cannot sign in | Check `/admin/members`: a Deactivated Membership is blocked with the generic credential error. Reactivate the Member; their next sign-in starts a fresh session. |
| A reset link shows “Reset link unavailable” | The link is malformed, was already used, was superseded by a newer Admin-issued link for that Member, was cancelled by the Member or an Admin, was revoked by deactivation or by the Member completing another reset, or is too old (1 hour for a link the Member requested by email, 7 days for an Admin-issued one). Start a new reset from `/admin/members`, or, with email on, the Member can request one from the sign-in page. |
| A Member says the reset email did not arrive | Check the logs for `password_reset_request` lines: `link_created` followed by a `mail` line with a failure `result` points at the mail settings (use "Send test email"); `rate_limited` means that address already had its mails for the hour (the earlier ones still work); `no_active_member` means the address is not an active Member's (the page never says so); `no_send_capacity` means a burst filled the send slots. A request made just before a restart can be lost. |
| A password-reset link is not shown after reload | The raw token and one-time link are returned only by the creation response and are never stored or listed again; generate a new link (which revokes the previous pending one) if the link was lost. |
| A private Channel is missing from a Member's sidebar or `/channels` | Private Channels are hidden from the public directory and from non-members. A Channel member must add the Member from the Channel's Members section; the added Member sees it in their sidebar on their next load. |
| “You cannot open this Channel” on `/channels/:slug` | The Channel does not exist, or it is a private Channel the signed-in Member does not belong to (including Admins). Browse public Channels at `/channels`, or ask a Channel member to add them. |
| “Membership of #general is automatic and cannot be changed.” | `#general` is shared by every active Member and cannot be joined, left, or edited through membership actions; this is expected. |
| A Channel slug is rejected as already in use | Slugs are globally unique case-insensitively across public and private Channels. Choose another slug, or rename the Channel that has it (an archived Channel keeps its slug, so restore it first); a private Channel's slug is still reserved even though the Channel is not listed. |
| A removed Member's sidebar still shows the Channel, or a new DM is missing from the sidebar | Removal and DM creation are pushed live as `conversation.updated` events; if the event is missed (for example during a connection drop), reloading or the next Conversations refresh removes/adds it. Removal drops access immediately at the API regardless. |
| The header shows “Reconnecting…” | The WebSocket dropped (network change, workerd/Caddy restart) and the tab is retrying with bounded backoff. On reconnect the client re-fetches auth, Conversations, and active history; if the session was revoked or the Membership deactivated it returns to sign-in instead. Check `docker compose logs workerd caddy` if retries persist. |
| A tab returns to sign-in unexpectedly | Logout, a password change from another session, a password reset, Membership deactivation, or session rotation (sign-in or invite acceptance presenting that session's cookie) revokes the session and closes its WebSockets. Sign in again with the current credentials (or ask an Admin to reactivate a deactivated Membership). |
| A Member's open Channel view moves to the join affordance or “Channel unavailable” while reading | Another Member removed them from the Channel, or they left. `conversation.updated` removed the Channel from their sidebar and the view moved to its access-lost state. |
| “Direct message unavailable” on `/dm/:conversationId` | The DM does not exist, or the signed-in Member is not one of its two participants (Admins have no override). The same generic state appears for unknown and inaccessible IDs. Start a new DM from `New message`; an existing DM appears in the sidebar for its participants. |
| A DM send to a Member fails with “Deactivated Members cannot be messaged” | The recipient’s Membership is deactivated and the DM route requires an active recipient. Reactivate the Member from `/admin/members`; an active participant can still read and post in an already-existing DM through its Conversation view. |
| A Message shows “Failed to send” | The send request failed (for example a network drop or an expected server error). The Message is still local to the tab; click `Retry` to resend it with the same idempotency key. Retrying after a lost response returns the original Message instead of duplicating it. |
| A Message is rejected as empty or over 10,000 characters | Text-only Messages must be non-empty; empty/whitespace bodies are valid only when at least one Attachment is included. Message bodies are limited to 10,000 Unicode code points; shorten the text or attach a file. |
| A send returns `409 client_message_id_conflict` | The client reused an idempotency key for a different Conversation, body, root, or ordered Attachment list. The app generates a fresh key per send; retries reuse their original key and Attachment IDs/order. Reload and compose a new Message if a stale client caused the conflict. |
| An Attachment upload is rejected | Common causes: file larger than 25 MB (`413 attachment_too_large`), empty file (`400 empty_attachment`), missing/unknown length (`400 invalid_upload`, the upload must send `Content-Length`), or a missing/malformed `X-Confab-Filename`/`Content-Type` (`400 invalid_filename`/`invalid_content_type`). The composer validates count (10), size, and empty files before uploading and shows the server message otherwise. |
| An Attachment shows “expired” or “unavailable” when sending | Pending uploads expire after 24 hours (`ATTACHMENT_PENDING_TTL_SECONDS`) or were already claimed by another Message; expired metadata is removed by the maintenance alarm (`ATTACHMENT_CLEANUP_SWEEP_SECONDS`). Remove the failed Attachment and upload the file again. |
| An Attachment download returns `404 attachment_not_found` | The Attachment is pending, expired, deleted with its Message, unknown, or belongs to a Conversation the signed-in Member cannot currently access (private Channels and DMs are outside Admin reach; leaving/removal/deactivation revokes access immediately). One generic not-found is returned for every case so existence never leaks. |
| Attachment bytes are missing after a restore or data move | Attachment metadata is in Workspace SQLite and bytes are in `<data-dir>/r2/`; restore the entire `/data` directory (both `confab-Workspace/` and `r2/`) with matching ownership and the same pinned workerd version, Worker name, and `FILES` binding. Restoring only SQLite or only R2 loses one half. |
| A Message shows a pending/failed Attachment preview or card | Pending Attachments are not downloadable before the Message is sent, so optimistic local Messages render non-clickable cards; after the send reconciles, safe raster images preview inline and other files become download cards. A preview failure falls back to a download card. |
| Edits or deletes return `403 not_message_author` | Only the Message author may edit, and only the author (except an Admin moderating a public Channel) may delete. Admins never get edit access to others' Messages and have no delete override in private Channels or DMs. Ask the author to edit/delete, or use Workspace-level administration for abuse. |
| Edit, delete, or a new Reply returns `409 message_deleted` | The target Message is already a Tombstone. Tombstones are inert: they cannot be edited, deleted again, or replied to, and the UI hides those actions. `View thread` on a Tombstoned root still lets you read existing Replies. |
| An edit or delete in a private Channel or DM returns `404 channel_not_found` | The caller is not a member/participant of that Conversation. Private Channels and DMs are outside Admin reach; a non-member Admin gets the same byte-identical not-found response as an unknown Conversation. |
| An edit or delete shows “Could not…” or a permission error inline | The request failed (removed from the Conversation, Message deleted elsewhere, validation, or network). The inline error shows the server message. Reload or wait for the live update if another Member changed the Message; `401` returns to sign-in. |
| A Tombstoned root shows “View thread” instead of a reply count | Its live Replies have all been deleted, but Tombstone placeholders remain in the Thread. `View thread` still opens the Thread read-only; no Reply composer is offered. |
| History stops at the newest page | Use `Load older messages` at the top of the timeline; history is paged 50 at a time by sequence cursor and has no retention limit. |
| Older Thread Replies are missing | Use `Load older replies` at the top of the Thread panel; Replies are paged 50 at a time by sequence cursor. A dropped WebSocket or the header's `Reconnecting…` state triggers an automatic newest-page re-fetch of the open Thread and main timeline. |
| A Reply shows “Failed to send” | The Reply request failed (network drop or server error). The Reply stays local to the tab; click `Retry` to resend it with the same idempotency key. A retry after a lost response returns the original Reply and current root Thread metadata. |
| A Thread root or Reply link returns `404 thread_not_found` | The ID is not a root Message in that Conversation (unknown, a Reply, or from another Conversation) or the Conversation is inaccessible. Replies are single-level: open the root and use the Thread panel instead of replying to a Reply. |
| A Reaction add or remove returns `409 message_deleted` | The Message was deleted (it is a Tombstone). Tombstones are inert: Reactions are cleared on deletion and rejected afterwards; the UI re-fetches so the Tombstone replaces the Message and controls disappear. |
| A Reaction is rejected with `422 validation_failed` | The value is not one valid Unicode emoji sequence (for example text, a shortcode, multiple adjacent emoji, surrounding whitespace, an invisible/control character, or an overlong chain). Choose a single Unicode emoji; any valid emoji is accepted, not only the built-in picker grid, and the picker's field trims surrounding whitespace before validating. A Custom emoji is `:name:`, and one with that name must exist: "No Custom emoji has this name." means that it was removed or never added. |
| A Member cannot remove someone else's Reaction, or an Admin cannot remove another Member's Reaction | Reactions are own-only by design: every Member toggles only their own `(Message, Member, emoji)` tuple, and Admins have no reaction-removal override in any Conversation. A Member can remove only the Reaction they added. |
| A `@handle` in a Message stays plain text instead of becoming a chip | Mentions resolve only for active Members who currently have access to the Conversation: Channel members for Channels, the two active participants for DMs. Unknown, deactivated, non-member, and non-participant tokens stay plain text; so do `@channel`/`@here`/`@everyone` in Threads and DMs, when added by an edit, and when nobody was there to alert; email-like text, tokens inside code spans/fences/links/HTML tags, overlong runs, and `\@handle` are also not Mentions. Add the Member to the Channel (or check they are active) and edit the Message if needed; the author must save an edit to reconcile. |
| Raw HTML, scripts, iframes, or images appear as literal text in a Message | This is the intended safe behavior: Messages render a Markdown subset and never interpret raw HTML, embeds, images, or iframes. Bold, italic, strikethrough, inline/fenced code, blockquotes, and safe `http:`/`https:`/`mailto:` links render; unsafe schemes such as `javascript:` and `data:` show only their label text. |
| A link in a Message is not clickable | Only `http:`, `https:`, and `mailto:` destinations render as links; scheme-less, relative, protocol-relative, and unsafe-scheme URLs stay plain text. Use a full safe URL in `[label](url)` syntax. |
| Handle autocomplete does not list a Member | Suggestions include only active Members with access to the current Conversation (Channel members, DM participants, or recipient plus self for a new DM) and exclude a Member whose Handle is `channel`, `here`, or `everyone`. Refresh or re-open the Channel after membership changes; the active-Member directory is loaded when the Conversation view opens. |
| Editing a Message removed or added a mention chip incorrectly | Edits reconcile Mentions from the saved body against current Conversation access. If a Member was removed from the Channel or deactivated, their Handle becomes plain text after the next edit; re-add or reactivate them and edit again to restore the Mention. |

## Deferred to later tickets

- Standalone Threads inbox/follow, mark-unread, per-Message read receipts, typing/presence,
  group mentions, and mention notifications outside the Mentions view/derived
  indicators remain out of v1. Tickets 01–19 are complete (V1), including Channel Messages and the
  timeline/composer (tickets 08–16), Attachments on local R2 with streamed uploads/downloads,
  pending expiry/cleanup alarms, atomic claim, previews/download cards, and deletion cleanup,
  Unicode emoji Reactions on non-Tombstone Messages and Replies (migration 9:
  `messages.reactions_version` and `message_reactions`, viewer-aware deterministic summaries,
  `reaction.updated` per-viewer fanout, picker/Reaction bar), read state and unread counts
  (migration 10: `conversation_read_positions` and `thread_participants` with backfill;
  monotonic/capped read endpoints; derived `unreadCount` and `unreadMentionCount`;
  viewer-specific `threadParticipant`/`unreadReplyCount` and `threadState`; per-User and targeted
  `read-state.updated` fanout; sidebar unread/mention badges and participant-only Thread-root unread
  indicators; visibility-gated, debounced, monotonic auto-read marking across tabs, reconnects, and
  restarts), safe Markdown formatting and structured direct Mentions (migration 11:
  `message_mentions`; parser/sanitizer and renderer safety; active-Member/Conversation-access
  resolution on send/edit/Reply/DM; reconciliation and Tombstone cleanup; `mentions` on every
  Message DTO and realtime event; composer Handle autocomplete), and the ticket 17 Mentions view
  (migration 12: `message_mentions_user_created_idx` and mention-participant backfill;
  mention-created Thread participation initialized immediately before the mentioning Message and
  reconciled on edits/deletes/Tombstones; `GET /api/mentions` with SQL access/Tombstone filtering,
  stable cursor paging, Conversation/Thread context, canonical viewer-specific Messages, and
  derived unread state; combined Thread+Conversation and targeted read-state updates; `/mentions`
  UI with badges, links, `?thread=` deep links, pagination, live edits/deletes, reconnect, and
  responsive layout). The Conversations response fills `lastActivityAt` from the newest root
  Message row for Channels and DMs (Replies, edits, and deletes do not change it) and reports
  derived `unreadCount` and `unreadMentionCount`. Thread metadata (`replyCount`, `lastReplyAt`,
  `lastReplyAuthor`, `version`) is derived from non-Tombstone Replies with a monotonic
  `messages.thread_version` (migration 7), so deleting a Reply updates counts/last-reply metadata
  and clients merge by version; the shared summary stays viewer-neutral while read state and
  participation live in separate fields and `threadState`. Tombstones are inert for edits, second
  deletes, new Replies, Attachment claims, Reactions, and Mentions, and
  `src/worker/domain/message-relations.ts` is the single hook where Attachments, Reactions, and
  Mentions (plus mention-based Thread participation) are cleaned up inside the Tombstone
  transaction. DMs have no group, self, hide, leave, or close behavior. V1 shipped migrations 1–12;
  later ones are listed under [Schema migrations](#schema-migrations).
- Ticket 19's release verification is complete: the cross-feature Chromium journey
  (`test/browser/release-smoke.spec.ts`), the production smoke (`pnpm smoke:production`; ten checks at the V1 release, twelve since v0.2),
  and the operational backup/restore drill (`pnpm test:backup-restore`, including migration 9–12
  data) passed on the release tree. The post-V1 code-review follow-up is also verified on the final
  merged V1 integration tree (`4a45fa1`, tree identical to the `review/v1-fixes` tip
  `5c442d4`): 60 Vitest files / 769 tests, 67 Chromium tests, the V1 ten-check smoke, and the
  backup/restore drill all passed, covering invite-acceptance socket rotation, the R2 `files` health
  check, arbitrary-Unicode emoji picker entry, and the documentation/ADR reconciliation. Exact
  commands, results, test counts, pinned versions, cross-feature audit/fixes, review follow-ups,
  accepted test-seam exceptions, and the known deferred/out-of-scope list are recorded in
  [docs/release-notes.md](release-notes.md). The deferred list above remains out of V1; no
  out-of-scope capability was added.
