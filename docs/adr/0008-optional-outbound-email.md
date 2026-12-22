# Optional outbound email over SMTP submission, sent from the Worker, with no retry queue

Confab can send email through one SMTP submission server (port 587 with STARTTLS, or 465 with implicit TLS, with optional `AUTH`). It is off unless `SMTP_HOST` and `MAIL_FROM` are both set, and a deployment with neither behaves exactly as before. This supersedes the "no SMTP" part of ADR-0004: Admins can still deliver invite and reset links by hand, and deployments without mail settings must. Email exists so an invited person can get their Invite by email and a Member can reset a forgotten password without asking an Admin (later phases wire those in; this decision covers the mail module and its configuration).

The Worker talks SMTP itself over `cloudflare:sockets`, and sends only from the stateless Worker after the Workspace Durable Object has committed, never inside the DO's transaction. A send returns one `SendResult` that says which SMTP step failed and why; callers decide what that means. Nothing is retried or queued: an Admin sees "sent" or "failed, copy the link", and a Member can request a reset again.

## Constraint: a public host and a publicly trusted certificate

Measured against self-hosted workerd 1.20261214.1 launched the way the app launches (`workerd serve wrangler.jsonc --experimental`):

- The mail host must resolve to a public address. Loopback, LAN, VPN, and container-network addresses are refused by workerd's default outbound rules, and the `wrangler.jsonc` launch has no setting that changes that.
- The server certificate must chain to a publicly trusted CA and match the host name. No JavaScript option trusts a private CA or turns verification off. `SMTP_HOST` must therefore be a DNS name, not an IP address, because the connection is made by name.
- A mail server on a private network, with a private-CA or self-signed certificate, is unsupported. Supporting it would mean moving the production launch to a Cap'n Proto config, which would also have to express assets, R2, and the Durable Object.
- There is no plaintext mode. If TLS was requested and cannot be established, nothing is authenticated or sent, and the client never falls back.

Every SMTP step is raced against a timer and `close()` is never awaited, because closing a connect that never completes held a request open for 132 seconds. Refused connections, unknown hosts, and policy blocks are indistinguishable from the Worker, so failures are classified by the SMTP step that failed.

## Deployment: opt-in egress, and no secrets in Caddy

`compose.yaml` keeps workerd on an `internal: true` network. `compose.email.yaml` is an override that attaches workerd to a second, non-internal bridge network, `egress`. It opens outbound TCP and UDP from the workerd container to any address and port the host can reach, because Docker has no per-port egress filter. The application only connects to `SMTP_HOST:SMTP_PORT`, workerd refuses non-public addresses, and the operator can add a host firewall rule. The override pins the bridge's Linux interface name to `confab-egress`, because a firewall matches interfaces and Docker's default `br-<id>` name changes when the network is recreated. The default stack is unchanged.

The file set is recorded once, as `COMPOSE_FILE=compose.yaml:compose.email.yaml` in the env file, and only Compose reads it. Every Compose command, the operator's and the scripts', runs from the directory that holds `compose.yaml` without `-f`; the operator's reads the env file through the `.env` link and the scripts' through `--env-file`, and the scripts stop when a `.env` exists that is not that link. The env file is in every snapshot. Passing `-f compose.email.yaml` by hand was rejected: every command that forgot it, the restore script's and the upgrade runbook's included, put workerd back on the internal network, and email stopped without a signal. Reading the file set from the running container's Compose labels was rejected too: a restore on a new host has no container to read.

An earlier version of this design had the scripts parse `COMPOSE_FILE` themselves and pass `-f`. That was rejected after review: Compose's env-file grammar also accepts `KEY: value`, leading whitespace, a second assignment after a closing quote, and quoted values that run across lines, so a snapshot env file could hide a `COMPOSE_FILE` from the scripts that a later plain `docker compose` would act on, for example one that loads the env file itself as a Compose file. Two checks replace it. The restore renders with Compose's own resolution, in the directory an operator uses, and validates that result; the `egress` network must be present exactly when the env file names `compose.email.yaml`. Before writing anything, it also refuses any line of the snapshot env file that mentions `COMPOSE_` or `CONFAB_ENV_FILE` (which `compose.yaml` mounts into workerd), except a plain `COMPOSE_FILE=` line naming one of the two lists and `CONFAB_ENV_FILE` naming the env file itself. That check matches text rather than parsing, so it fails closed on any syntax it does not know.

Caddy used to load the whole env file. It now receives only `CONFAB_DOMAIN` and `CONFAB_ACME_EMAIL`, the two values its Caddyfile reads, so `SMTP_PASSWORD` never reaches it. Compose interpolates them from the project's `.env`, which the operator links to the env file.

A snapshot taken before the operator added the line restores without the override; when its env file sets `SMTP_HOST`, the restore warns with the line to add. The one-hour self-service reset link, single use, and the rule that email is on only when `SMTP_HOST` and `MAIL_FROM` are both set follow the plan's decisions 4 and 5.

The operator sets up SPF and DKIM at the mail provider and turns click tracking off there. A provider that rewrites links can drop the `#` fragment that carries the token or send the token to its tracking host. Open tracking leaves the link intact but tells the provider when a Member read the message.

## Considered Options

- **HTTP API adapters (Resend, Postmark, SES)** — public `fetch()` works under the same launch and stays the fallback, but it means one integration per vendor. SMTP works with every provider and with a self-hosted server on a public name.
- **A relay container on the Compose network** — rejected: its address is private, so workerd would refuse it.
- **An outbox table drained by the DO alarm, with retries** — durable across restarts, but a second delivery system to build, test, and operate. Deferred; the one-time cost of a lost reset email is a second click.
- **Always give workerd internet egress** — rejected. Compose keeps workerd on an `internal: true` network today. Egress is the opt-in `compose.email.yaml` for deployments that turn email on.

## Consequences

- A mailbox now protects each account once self-service password reset ships. Reset links are short lived and single use, and requests are throttled, but an attacker with the mailbox has the account.
- Work in `ctx.waitUntil` is dropped when workerd stops (measured: 51 ms after SIGTERM). A reset email requested just before a restart or deploy can be lost. This is accepted and documented; invite emails are awaited so the Admin sees the real result.
- Invalid email settings stop the Worker: every request, the health check included, answers `503` with code `configuration_error` and no details, and the logs name the offending settings once (never their values). A deployment is never half configured.
- The public "Forgot password?" endpoint answers every request alike and sends after the response (`ctx.waitUntil`), so it neither confirms an address nor makes response time depend on the mail server. A self-service link lives one hour, never revokes an earlier link, and is limited per client IP, per address, and for the Workspace. Admin sends and reset sends share one cap of eight concurrent SMTP conversations per isolate. See the Phase 3 section of the outbound email plan.
- Credentials live only in the env file and are never logged, returned by the API, or placed in a `SendResult`.
- SPF and DKIM are set up at the mail provider. Confab cannot do that for the operator.
- Tests cannot reach a local fake SMTP server under the production launch. The SMTP client is unit-tested against an in-memory socket, and a Worker containing only the mail module is run in real workerd under a Cap'n Proto config that allows local addresses and trusts a test CA. See the Phase 1 section of the outbound email plan for how the later phases observe mail.

> Partly superseded by [ADR-0013](0013-admins-do-not-see-reset-links-when-email-is-on.md), once built: a password reset link that an Admin starts is never shown to the Admin while email is on. Invite links are unchanged.
