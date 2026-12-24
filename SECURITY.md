# Security policy

## Supported versions

Confab is in beta. Only the latest release on the 0.8.x line receives security fixes.

| Version | Supported |
| --- | --- |
| 0.8.x (beta) | Yes |
| Earlier than 0.8 | No |

## Reporting a vulnerability

Please do not open a public issue for a security problem. Report it privately through GitHub:

1. Open the repository's **Security** tab.
2. Choose **Report a vulnerability**.
3. Describe the problem, the version or commit you tested, and the steps to reproduce it.

Useful details: the affected route or component, the account role needed (signed out, Member, or
Admin), and whether the problem needs a specific deployment setting.

Response times are best effort. This is a volunteer-maintained project with no service-level
agreement. The maintainers aim to acknowledge a report within a few days and will keep you updated
in the private advisory thread. Please allow time for a fix before you disclose the problem
publicly. Fixes are released through a GitHub security advisory.

## Security model

The rules that every change must keep, and who Confab defends against, are in
[docs/security-model.md](docs/security-model.md). This section describes how the code keeps them.

Confab is a self-hosted, single-Workspace chat server for a small team. The operator controls
the host, the `APP_URL`, and the deployment configuration. The points below summarize what the code
enforces. The detailed list is in the "Security hardening" section of [README.md](README.md), and the
operator runbook is in [docs/deployment.md](docs/deployment.md).

- **Accounts:** there is no self-signup. The first Admin is created with a one-time setup token
  printed in the startup logs, and setup closes permanently once it is used. Other people join
  through single-use, 7-day Invite links created by an Admin. Admins can start a password reset
  (a 7-day link). With email on the link goes only to the Member's address, and Confab never shows it.
- **Passwords and tokens:** passwords are hashed with salted PBKDF2-HMAC-SHA-256 (600,000
  iterations). Setup, session, Invite, and password-reset tokens are 256-bit random values stored
  only as SHA-256 hashes.
- **Sessions:** server-side sessions in `HttpOnly; SameSite=Lax` cookies, marked `Secure` in
  production. A session ends after 30 days without use, and always 90 days after sign-in. A Member
  can see where they are signed in and end any of those sessions (profile, **Devices**). For that list
  Confab stores the browser's and system's names, such as "Firefox on Windows", and no IP address.
  Changing a password revokes all other sessions and closes their WebSockets.
- **Two-factor sign-in:** a Member can require a code from an authenticator app (TOTP) at sign-in, in
  their profile under **Password**. No reset link and no Admin gets past it. Each code works once, and
  wrong ones are limited to 10 an hour for each account. Recovery codes are stored only as hashes. The
  authenticator key has to be stored readable, so the database and every backup contain it. Someone who
  loses both the app and the recovery codes needs the operator, who turns it off with a server setting
  and a restart ([ADR-0014](docs/adr/0014-two-factor-sign-in.md)).
- **Incoming webhooks:** any member of a Channel can make a secret address that lets a tool post there.
  The address can do nothing else. It is shown once, stored only as a hash, and masked in Confab's and
  Caddy's logs. It stops when the Member who made it leaves the Channel or is deactivated. Anyone who has
  it can post, so treat it like a password
  ([ADR-0015](docs/adr/0015-webhook-secret-in-the-address.md)).
- **Bots:** any Member can make a bot, whose key lets a program read, post, reply, and react in the
  bot's Channels. The server gives it only Messages that mention it and the Threads it takes part in, unless
  its maker lets it read everything. The Members list says which. What the program does with what it reads
  is outside Confab.
  Making one or a new key takes the password, and a code when two-factor sign-in is on. The key is shown
  once and stored only as a hash. A bot is in a Channel only while its maker is. Its key ends when its
  maker's password changes, and the bot stops for good when its maker is deactivated or an Admin stops it.
  Admins see which bots there are, and not which Channels they are in
  ([ADR-0016](docs/adr/0016-bots-and-their-keys.md)).
- **On the device:** the web app keeps the sidebar and recent Messages in the browser's storage, so that
  it opens at once. Signing out wipes them, also without a connection, and so do 7 days without an
  answer from the server. Someone who can use a Member's unlocked browser can read them. On a shared
  computer, choose "Don't keep Messages on this device" when signing in. The exact limits are in
  [the security model](docs/security-model.md#the-device-copy).
- **Rate limiting:** every request that changes something except signing out, search, and WebSocket
  upgrades are rate limited. Limits are configurable through environment bindings.
- **Origin and headers:** every non-safe HTTP method and the `/ws` upgrade must come from the
  configured `APP_URL` origin, except posts to a webhook's address and requests with a bot's key, which use
  no cookie. The Worker and Caddy set `Strict-Transport-Security` (on HTTPS),
  `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and a
  strict `Content-Security-Policy`. Attachment and Avatar downloads are served with
  `Content-Security-Policy: default-src 'none'; sandbox`, and an Attachment is never served to a
  browser that asks for it as a script, stylesheet, or worker.
- **Access control:** private Channels and direct messages are hidden from non-members, including
  Admins. Inaccessible messages return the same `404` as nonexistent ones, and search filters by
  current membership. Deactivating a Member removes them from every private Channel, and
  reactivation does not restore those seats: the Channel's members must add them again. DMs cannot
  be left, so a reactivated Member can read their DM history again. While one participant is
  deactivated, nothing new can be posted to the DM, but the active participant can still edit their
  own Messages and react, and the reactivated Member sees those changes.
- **Content handling:** Markdown is a safe subset. Raw HTML and embeds are never rendered, and
  links are limited to `http:`, `https:`, and `mailto:`. Avatar uploads are validated by file
  signature, not by request headers.
- **Storage:** all state lives in one SQLite-backed Durable Object and a local R2 bucket on the
  host. There is no external database, object store, or telemetry. Application logs are
  allowlist-only JSON and exclude headers, cookies, tokens, passwords, and message bodies. The one
  exception is the first-run setup token, which is logged while setup is still required.
- **Outbound email:** off unless `SMTP_HOST` and `MAIL_FROM` are both set. A mailbox then protects
  each account, because a Member can request a one-hour, single-use reset link by email. The
  request endpoint answers every address alike and is throttled per client IP, per address, and for
  the Workspace. Mail goes only over TLS (no plaintext mode) to a publicly trusted host. The
  default Compose stack gives workerd no route out; the opt-in `compose.email.yaml` adds one (any
  address and port the host can reach; the docs show how to narrow it with a host firewall). The
  shipped `compose.yaml` gives Caddy only `CONFAB_DOMAIN` and `CONFAB_ACME_EMAIL`, not the env file
  or `SMTP_PASSWORD`. Restoring a snapshot taken before that change brings back the older
  `compose.yaml`, whose Caddy loads the whole env file; the restore warns when it does.
- **Restores and the Compose file set:** the scripts run Compose from the repository directory
  without `-f`, so Compose itself chooses the files, as for an operator's own commands. A restore
  validates the configuration Compose renders from the restored files, and before it writes
  anything it refuses a snapshot env file with any `COMPOSE_` setting other than the two
  `COMPOSE_FILE` lines, or a `CONFAB_ENV_FILE` other than the env file itself. The scripts stop
  when the repository has a `.env` that is not a link to the env file. The restore validates the
  render in the shell it runs in: a `COMPOSE_FILE` or bind setting exported in a different shell
  later is the operator's own choice and is not checked. The scripts never show Compose's own
  output, which can quote env file text.
- **Production containers:** the Compose stack runs workerd and Caddy as two different non-root users,
  each with a read-only root filesystem, all Linux capabilities dropped, and memory and process
  limits. Caddy terminates TLS. Images from a registry are pinned by digest,
  except Confab's own, which is named by version (ADR-0010).
- **Backups:** restores verify checksums, allowlisted file names, and a strict Compose structure
  before writing to disk. Each named volume stays with its own service, so Caddy cannot mount
  workerd's data volume, and volume and network names are left to Compose. The restore acts on the
  Compose project named by `CONFAB_PROJECT` or by the `compose.yaml` already in place, and the
  snapshot's `compose.yaml` must name the same one. It stops when that project has a container
  that Compose did not create from this checkout's directory. It cannot check a project with no
  containers, because Compose does not record a directory on a volume.

### Online backups

By default `scripts/backup.mjs` reads the live Workspace databases from outside `workerd` while chat
runs (docs/deployment.md, "Online backups"). The reader is a short-lived helper container on a pinned
image (`node:26.12.1-trixie-slim`, or `CONFAB_SNAPSHOT_HELPER_IMAGE`) with no network, all capabilities
dropped, `no-new-privileges`, a read-only root filesystem, a limit of 64 processes, a name and a label
the script can find it by, and the account `workerd` runs as. It mounts `/data` read-only and only the
Worker's SQLite directory writable, because a WAL reader must update the wal-index (`-shm`); its
database connections are read-only. It writes its snapshot to a staging directory the script owns,
which is owned by the helper's account for the run and handed back afterwards by walking the tree
without following links. Its report is untrusted data: it is parsed into a closed shape, a code that
is not in the table becomes `online_impossible`, its text is stripped of control characters, and the
host compares the staging tree with the report and hashes every file before it commits. The helper
holds no secret, and no secret is in its arguments (its settings are file names and numbers).

| An attacker with... | Can | Cannot |
| --- | --- | --- |
| A compromised Worker (code running in `workerd`) | Write database rows and R2 objects, which a snapshot then holds as it would hold them in a stop-and-copy backup; plant an `-shm` or an `-wal` file the helper reads; make an object's metadata point at a blob name | Make the helper read outside `r2/blobs/` (a blob id must match `^[A-Za-z0-9_-]{1,128}$`), make it copy a file the database does not reference, or make a snapshot pass that the checks refuse: every blob's size is compared with the metadata, the key inside the metadata with the name it was found under, and the copy's `integrity_check` and `foreign_key_check` must pass |
| A hostile helper image (a wrong `CONFAB_SNAPSHOT_HELPER_IMAGE`) | Return any report, and write anything into the staging directory | Reach the network, the Docker socket, or any file but the data volume (read-only except the SQLite directory) and the staging directory. A report that does not match the staging tree, or whose files are not regular files, is refused. Treat the setting as you would the restic image: a pinned name or a digest |
| Control of the backup host account (root or the Docker group) | Everything it can do today | Anything more: the online path adds no listener and no key |

### Backup status

With `BACKUP_STATUS_TOKEN_SHA256` set, the Worker has one more route,
`POST /api/internal/backup-status`, which the host's backup scripts post their status to over the
private Compose network (`docs/deployment.md`, "Backup status for Admins"). A request from outside
meets three guards. Caddy answers 404 for `/api/internal/*`, and proxies nothing but a well-formed
path: one with no empty, `.` or `..` segment and no encoded dot, slash or backslash. A rule that names
the route alone is not enough, because a proxy and the Worker can read one target in two ways:
`/a%2fb/../api/internal/backup-status` is `/a/api/internal/backup-status` to Caddy, and
`x:http://localhost/api/internal/backup-status` has no path at all, and the Worker reads both as the
route. So the Worker also refuses a request that carries `X-Confab-Client-Ip`, which Caddy sets on all it forwards, and one
whose bearer token's SHA-256 does not match, compared in constant time. Every refusal is the unknown route's 404. The Worker stores only
a record of a fixed shape: closed codes, timestamps, counts, destination IDs of 1 to 16 capital
letters and digits, and snapshot ids of fixed forms. No path, repository URL, provider message or
other free text can be in it, and only Admins can read it.

| Attacker has | Can | Cannot |
| --- | --- | --- |
| The status token, and a place on the `backend` network | Post a false status ("all fine", or "failed"), at most 30 times an hour | Read anything, change anything else, or do either through Caddy |
| The token's hash (the production env file) | Learn that status posting is set up | Post: the token cannot be derived from a hash of 256 random bits |
| Neither | Nothing: the route looks like any unknown path, and requests without the token do not count against the throttle | |

The token is only as secret as its file on the host (mode `0600`, owned by the backup account). Use a
random one; the throttle does not slow guesses, which are not counted.

### Backup destinations

With `CONFAB_DESTINATIONS` set, the host's backup script uploads each snapshot, encrypted by restic,
to a bucket or path the operator names. The chat server is not involved: `workerd` keeps no route out
and never holds a bucket key or the repository password. restic runs in a pinned container on
Docker's default bridge (a local path: no network), never on a Compose network, as the account that
runs the backup, with a read-only filesystem, all capabilities dropped, and `no-new-privileges`, and
it mounts only the snapshot (read-only), its cache, the password file (read-only), a `gs:`
destination's service-account key file (read-only), and a local repository. Output from restic and from a remote repository is untrusted: it is parsed into a closed
result, mapped to one of a fixed set of failure codes, and never printed, logged, or written to
`status.json`. The password and bucket keys are never in an argument, a log line, an error message, or
`status.json`. The password file and the credentials file must be regular files (no symlink), mode
`0600` or `0400`, owned by the account that runs the backup; so must a `gs:` destination's
service-account key file, which must also be a JSON object and is mounted read-only. The credentials
file accepts only 13 named keys, and any other line keeps that destination from uploading
(`config_invalid`; the local snapshot and the other destinations still run), naming its line number only
(never the key, which could be a pasted access key id, and never the value). Repository strings and
option values are checked before they reach a command line: no keys or query strings in a
repository, no `sftp:` or `rclone:`, no `rest:http://` with credentials to a public host, and a local
path never inside the live data volume, the checkout, Docker's storage, or the backup directory,
compared by real path. The restic container runs with the uid and gid of the account that runs the
backup. Under the shipped systemd unit that is root (uid 0), with every capability dropped,
`no-new-privileges`, a read-only root filesystem, and only its own mounts.

| An attacker with... | Can | Cannot |
| --- | --- | --- |
| A stolen bucket key, no password | See sizes, counts, and timing; delete or overwrite every object, destroying the backups; upload junk and raise the bill | Read any content, or plant a snapshot restic accepts (restic authenticates every file with password-derived keys) |
| A hostile bucket or provider | The above, plus serve an older but genuine state (hiding recent snapshots) and send malformed responses to restic | Forge or alter content without the password. restic's container has no capabilities, a read-only root filesystem, and only its own mounts (under the shipped root unit it runs as uid 0, so a restic exploit would act as root on those mounts) |
| The repository password and write access to the bucket | Build a snapshot restic accepts with any database contents (their own Admin account, changed passwords) | Make the restore write outside `data/` and the allowlisted configuration, since a snapshot restored from a destination goes through the same checks as a local one, in the same code |
| A hostile bucket answering a restore or the restore drill (`restore.mjs --from`, `backup-verify.mjs`) | Offer many snapshots, an oversized or malformed manifest, a manifest that claims more bytes than the disk has, extra files, symlinks, or devices, a corrupted or truncated pack, a tag that names a different snapshot than its manifest, hostile names and control characters, or a very slow or endless download | Cause a write outside the staging directory, or any live change before every check passes. The manifest is read first (at most 1 MiB) and refused if invalid or if the disk lacks room for its bytes plus 10%; the listing is compared with it before anything is downloaded; the download goes to a staging directory the script owns; a restic exit status other than 0 is a failure; the staged layout, every size, and every SHA-256 are checked; nothing from the repository is printed raw or used as a path; and the download is bounded by the destination's time budget. Staging is removed on every path, including a signal |
| A tampered snapshot (genuine repository, altered content, by anyone holding the password) | Pass restic's checks and change anything the manifest also describes, including the recorded checksums if the manifest was rewritten to match | Pass the local restore checks if the manifest and the files disagree, if the file set is not exact, or if the configuration targets, modes, Compose files, or env settings are outside the allowlist; but the content of a consistent forged snapshot (its own Admin account, its own database) restores, as it would from a local copy. Treat the repository password as the key to your data |
| The host (root or the Docker group) | Read the live data, the password files, and every snapshot | Anything beyond what that access gives today |

A snapshot in a destination contains `env/production.env` (session secrets and any `SMTP_PASSWORD`),
so the repository password is as sensitive as that file. Losing the password makes the destination
unreadable for good; keep an offline copy. Deleted Attachment bytes stay in a destination until
retention removes the snapshots that hold them. Bucket versioning or object lock as protection
against deletion has not been tested with restic's lock files and is a recommendation, not a
verified control. Backups to AWS S3, Backblaze B2, Cloudflare R2, Wasabi, Azure, and Google Cloud
Storage are documented by restic but were not run against those providers in this repository's tests.

### Known limits and operator responsibilities

- This is beta software and has not had an independent security audit.
- It is designed for a single host. There is no clustering, SSO, or verification of email
  addresses. Offsite backup is optional (see Backup destinations below). A restore from a destination
  trusts nothing in the snapshot (see the table), but cannot tell a genuine snapshot from one the
  password holder forged consistently.
- The weekly restore drill checks that the newest snapshot in a destination downloads and passes the
  restore's checks; it does not prove the restore's live steps, the app image, or that the snapshot
  is the data you expect (`docs/deployment.md`, "Restore drill").
- Known, accepted limitation: Channel slugs are unique across public and private Channels, so a
  Member who tries to create a Channel with a guessed slug learns whether a private Channel with
  that slug exists. Every try counts against a limit, by default 10 in 15 minutes.
- Known limitation: a Slack import tells an Admin more. A Channel of the import gets another name when
  a private Channel has its name, also one that the Admin isn't in. An export can list any names, and
  only those that such a Channel has count against the limit above. So an Admin can try any number of
  names, thousands in seconds, and learn up to 10 that exist in 15 minutes. They learn the name, and
  nothing else about the Channel.
- **With email off, an Admin can take over a Member's account with a password reset link.** Somebody has
  to pass the link on, so Confab shows it to the Admin who creates it. An Admin who uses it signs in as
  that Member and can read their private Channels and DMs. Every device where the Member is signed in
  shows who made the link and when, at once and until it is used, cancelled, or expired, and the Member
  can cancel it there. A Member who isn't looking at Confab finds out only afterwards, because using the
  link signs them out everywhere. Two-factor sign-in stops this for each
  Member who turns it on. Give the Admin role only to people you would trust with that, or turn
  email on: the link then goes only to the Member's address
  ([ADR-0013](docs/adr/0013-admins-do-not-see-reset-links-when-email-is-on.md)). A link made while email
  was off, or before the upgrade that added this, keeps working for up to 7 days after email is turned
  on, unless it is cancelled.
- Private Channels have no owner or moderator. Any member can add or remove any other member,
  including whoever created the Channel, and removals are not announced. Because Admins cannot
  reach private Channels, an Admin cannot undo a hostile removal; only a remaining member can add
  the Member back.
- A private Channel whose last member leaves, is removed, or is deactivated keeps its Messages,
  but nobody can open it again. Its Attachments still count toward the Workspace storage quota.
- A deleted file (an Attachment of a deleted Message, an expired or abandoned upload, a replaced or
  removed Avatar) stays on disk in `r2/` for the R2 delete grace, 6 hours by default
  (`ATTACHMENT_R2_DELETE_GRACE_SECONDS`), so a backup still copying files finds every file its
  database copy refers to. During that wait no Member, not even an Admin, can fetch it: every
  download answers `404`. A backup taken during the wait holds its bytes, and keeps them as long as
  retention keeps that snapshot. The bytes also count toward the storage quota until they are
  deleted. To remove a file sooner, follow "Deleted files stay on disk for 6 hours" in
  `docs/deployment.md`.
- Setting up outbound email is the operator's job: SPF and DKIM at the mail provider, click
  tracking (link rewriting) turned off so invite and reset tokens in URL fragments are not dropped
  or sent to the provider, and the security of Members' mailboxes. Open tracking tells the provider
  when a Member read a message. A reset email requested just before workerd stops can be lost.
- A restore never writes the build inputs a snapshot carries (`docker/production.Dockerfile`,
  `wrangler.jsonc`, `package.json`, `pnpm-lock.yaml`, `scripts/build.mjs`): `docker compose up -d
  --build` builds from the checkout, so what the next rebuild runs is what you checked out. The
  restore names the build inputs that differ from the checkout's (names only) and the commit the
  snapshot recorded. Checking out that commit, and reviewing it, is the operator's job.
- The operator is responsible for host security, TLS and DNS, keeping `env/production.env` private,
  protecting the first-run setup token until setup is complete, and keeping Docker and the pinned
  images up to date.
- Reports about a deployment that does not follow [docs/deployment.md](docs/deployment.md)
  (for example, running without Caddy or with `TRUST_PROXY_CLIENT_IP=true` and no trusted proxy)
  may be treated as configuration issues rather than vulnerabilities.
