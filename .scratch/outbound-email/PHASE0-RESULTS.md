# Phase 0 results: SMTP over TCP sockets from self-hosted workerd

Throwaway prototype. Nothing here is product code.

Goal: settle the plan's main unknown before writing product code. Can a Worker in self-hosted
workerd 1.20261214.1 (`workerd --version` prints `2026-12-14`, the binary in Confab's
`node_modules`) send mail over SMTP with `cloudflare:sockets`?

Short answer: yes, to a **public** submission server, with the app's launch path unchanged. Under
that launch path a Worker cannot reach loopback, a LAN, a Docker or Podman network, or any
hostname that resolves to a private address. It also cannot trust a custom CA. Only a Cap'n Proto
config can change either one. That rules out the relay container, and it decides how the
integration tests work.

## Setup

- `worker/index.js` is the probe Worker. It has an SMTP client (EHLO, STARTTLS, AUTH PLAIN, MAIL,
  RCPT, DATA, QUIT), a connect probe, a fetch probe, and a `waitUntil` route. The same routes are
  also served from a SQLite Durable Object under `/do/...`.
- `worker/wrangler.jsonc` has the same shape as Confab's: `compatibility_date` `2026-12-01`,
  `no_bundle`, the DO declared through `exports`, and **no `compatibility_flags`**.
- `start.sh` launches it exactly as the app does:
  `workerd serve wrangler.jsonc --experimental --data-dir=... --env-file=... --socket-addr=http=127.0.0.1:18788`.
- `capnp/proto.capnp` runs the same Worker file in the same binary, with `globalOutbound` set to a
  `network` service that has `allow = ["public", "private"]`. It listens on two ports. On :18789
  the network trusts browser CAs only. On :18792 it also trusts the test CA through
  `tlsOptions.trustedCertificates`.
- `fake-smtp.mjs` is a Node fake server. Port 2525 is plaintext with STARTTLS offered, 2465 is
  implicit TLS, and 2526 accepts connections and never answers. It logs each message's exact bytes
  (base64 plus sha256) to `events.jsonl`. Certificates are in `certs/`. `cert.pem` is a
  self-signed CA:TRUE certificate. `leaf.pem` is signed by `ca.pem`, with SANs `fake-smtp.test`,
  `localhost`, and `127.0.0.1`.
- `probes.sh` reruns every probe. Its last output is in `run/probes-output.txt`. The server-side
  error lines quoted below come from `run/workerd*.log`.
- Public traffic went only to smtp.gmail.com (587 and 465) and gmail-smtp-in.l.google.com:25:
  connect, EHLO, STARTTLS, EHLO, QUIT. No AUTH, no credentials, no mail sent. The fetch probes sent
  unauthenticated GETs to api.resend.com and api.postmarkapp.com.

## Results

| # | Question | Verdict | Evidence |
| - | -------- | ------- | -------- |
| 1a | `import { connect } from "cloudflare:sockets"` works under the app's launch path with no flag | VERIFIED | No `compatibility_flags` and no `nodejs_compat`. The Worker loads, and the gmail conversation in 3b ran over it. |
| 1b | Full SMTP conversation (EHLO, AUTH PLAIN, MAIL, RCPT, DATA, QUIT) to the local fake server, and the server receives the exact bytes | VERIFIED under the capnp variant. NOT POSSIBLE under the wrangler launch, because loopback is blocked (row 2a). | The Worker reported `wireBytes 406, wireSha256 f1d59ccb…d7d43903`. The fake server logged `bytes 406, sha256 f1d59ccb…d7d43903`, the same value. The same match held for the LAN address, STARTTLS, implicit TLS, the DO, and `waitUntil` (17 messages in total, every hash equal). The decoded message keeps CRLF, UTF-8 (`café ✓`), and the dot-stuffed line `..a line that starts with a dot`. |
| 2a | Loopback (`127.0.0.1`, `localhost`, `[::1]`, `0.0.0.0`) under the wrangler launch | BLOCKED (VERIFIED) | JS error: `proxy request failed, cannot connect to the specified address`. workerd stderr: `failed: connecting to 127.0.0.1:2525 is not allowed`. The fake server logged no connection. |
| 2b | Private addresses under the wrangler launch: LAN `192.168.5.83`, tailscale CGNAT `100.74.180.70`, and the public DNS name `127.0.0.1.nip.io` | BLOCKED (VERIFIED) | The same JS error, and stderr `connecting to 127.0.0.1.nip.io:2525 is not allowed`. Rules apply to resolved addresses, so a Compose service name that resolves to a 172.x bridge address is blocked too. This host has no docker0 or podman bridge up. The bridge case follows from the private-range rule and was not run against a live container. |
| 2c | Port 25 | NOT BLOCKED (VERIFIED) | The Worker read `220 mx.google.com ESMTP … gsmtp` from gmail-smtp-in.l.google.com:25. Self-hosted workerd does not copy the hosted platform's port 25 ban. Whether the network allows port 25 is up to the ISP or host. |
| 2d | Can the wrangler.jsonc path change the outbound rules? | NO (VERIFIED) | `"outbound"` gives `unknown field 'outbound', expected one of '$schema', 'name', … 'logpush'`. `"services"` fails the same way. `-e internet=127.0.0.1:2525` gives `Config did not define any external service named "internet" to match the override provided on the command line.` A Cap'n Proto config with `network = (allow = ["public", "private"])` as `globalOutbound` does change it (rows 1b and 3a). |
| 3a | STARTTLS to the fake server with a self-signed or private-CA certificate | Fails without trust (VERIFIED). Works only with the capnp `tlsOptions.trustedCertificates` (VERIFIED). No JS option exists. | Without trust, the JS error appears at the first read after `startTls()`: `internal error; reference = <id>`. stderr says `TLS handshake failed: invalid peer certificate: UnknownIssuer` (CA-signed leaf) or `CaUsedAsEndEntity` (self-signed CA:TRUE cert). With `trustedCertificates = [embed "ca.pem"]`, both STARTTLS and implicit TLS completed the full send. `connect()` takes only `secureTransport` and `allowHalfOpen`, and the capnp `TlsOptions` fields are `keypair`, `requireClientCerts`, `trustBrowserCas`, `trustedCertificates`, `minVersion`, `cipherList`. Nothing turns verification off. |
| 3b | STARTTLS to smtp.gmail.com:587 under the wrangler launch | VERIFIED | `220 … ESMTP`, `EHLO` with `250-STARTTLS`, `220 2.0.0 Ready to start TLS`, `startTls()`, `EHLO` again now offering `250-AUTH LOGIN PLAIN XOAUTH2 …`, `221`. Took 390 ms. The same works from the DO (313 ms). |
| 3c | Implicit TLS to smtp.gmail.com:465 with `secureTransport: "on"` | VERIFIED | `220`, `EHLO` offering AUTH, `221`. Took 240 ms. |
| 3d | Certificate hostname verification is enforced | VERIFIED | STARTTLS to gmail's IP fails: stderr `certificate not valid for name "74.125.132.109"; certificate is only valid for DnsName("smtp.gmail.com")`. `startTls({ expectedServerHostname: "example.com" })` fails with `not valid for name "example.com"`. `startTls({ expectedServerHostname: "smtp.gmail.com" })` on the IP succeeds, so the option is honored, although stderr also prints `NOSENTRY startTls called with unsupported expectedServerHostname option`. Implicit TLS by IP fails at `opened` with the generic connect error. `connect()` ignores `expectedServerHostname`: the fake server via a LAN IP with that option still failed with `not valid for name "192.168.5.83"`. |
| 4a | The same code works in the stateless fetch handler and in a Durable Object | VERIFIED | Gmail STARTTLS from the DO under the wrangler launch. A full send from the DO under capnp, with matching hashes. |
| 4b | The send works in `ctx.waitUntil` after the response is returned, and for how long | VERIFIED, with no limit observed up to 95 s | The response came back in 0.4 to 2 ms. The fake server received the messages after 0 ms, 35 s (stateless and DO), and 95 s of sleep. Each hash matched. No cutoff was hit. |
| 4c | Pending `waitUntil` work survives SIGTERM | NO (VERIFIED) | A send queued with an 8 s delay: workerd exited **51 ms** after SIGTERM, and the message never arrived. A restart or deploy silently drops mail that is still queued in `waitUntil`. |
| 5a | Connection refused | VERIFIED | `opened` rejects in about 1 ms with `proxy request failed, cannot connect to the specified address`, the same text as a policy block. Nothing goes to stderr. |
| 5b | Unresolvable hostname | VERIFIED | Fails in about 1 ms with that same text, under both launches. Nothing goes to stderr. |
| 5c | Server that accepts and then never answers | VERIFIED: the Worker can enforce its own timeout | `Promise.race` with a timer fired at 3000 ms. `socket.close()` resolved in 0 ms, and the pending read rejected with `This socket has been closed.` |
| 5d | Host that never completes the TCP handshake (example.com:81, blackholed) | Timeout works. `close()` does NOT abort the connect (VERIFIED). | The timer fired at 3000 ms. Then `await socket.close()` stayed pending for **132.5 s**, until the OS gave up on the connect. The request stayed open for that whole time. With `close()` not awaited, the response returned at about 3 s. The connect attempt keeps running in the background. `connect()` has no AbortSignal option. |
| 6a | `fetch()` to a public HTTPS API (the fallback transport) under the wrangler launch | VERIFIED | `https://api.resend.com/emails` returned 401 `missing_api_key` in 102 ms. `https://api.postmarkapp.com/email` returned 405. No flag was needed. |
| 6b | `fetch()` follows the same outbound rules | VERIFIED | `127.0.0.1`, `localhost`, and `192.168.5.83` give `Network connection failed: connecting to 127.0.0.1:18791 is not allowed`, a clearer message than `connect()` gives. Under the capnp network service, loopback fetch returned 200. |

Not tested: the production container image (`cloudflare/workerd:1.20261214.1`). It ships the same
release, but it runs on Compose's `internal: true` network, which has no route out at all. That
has to change no matter which transport is chosen.

## Recommendation

**Keep transport decision 1: SMTP submission over `cloudflare:sockets`, to a public submission
server (587 STARTTLS or 465 TLS).** It works under the unchanged wrangler.jsonc launch, from the
stateless Worker and from the DO. Certificates are verified against browser CAs, with hostname
checks. Port 25 is not blocked either, although submission should still use 587 or 465. HTTP API
adapters remain a working fallback, because public `fetch()` works under the same launch. The
mail module can hide either one.

**Drop the relay container option.** Under the wrangler launch, a relay on the Compose network
sits on a private address, and workerd refuses it (2a, 2b, 2d). A relay would only work if Confab
moved to a Cap'n Proto config.

Constraints the product design must respect:

1. **A self-hosted mail server on a LAN, a VPN, or the Docker network cannot be reached, and
   neither can one with a private-CA or self-signed certificate.** The SMTP host must have a public
   address and a certificate from a browser-trusted CA. Say this in `docs/deployment.md`, and make
   "Send test email" report it. Supporting private relays later would mean moving Confab's launch
   to a capnp config, which also has to express assets, R2, and the DO. That cost was not measured
   here.
2. **Integration tests cannot reach a fake SMTP server under the production launch path**, because
   loopback is blocked. Suggested split:
   - Write the SMTP client against a Socket-shaped interface (readable and writable Web Streams
     plus `startTls`). Unit-test the protocol and the message bytes against an in-memory fake
     server in Node.
   - Add one small harness test that runs a minimal Worker containing only the mail module under a
     capnp config like `capnp/proto.capnp`, with `allow = ["public", "local"]` and
     `trustedCertificates` set to a test CA. Point it at the Node fake server. This covers real
     workerd sockets, STARTTLS, and the exact bytes, as row 1b did.
   - The browser test of the forgot-password flow cannot assert on a real SMTP delivery under the
     wrangler launch. Either run the app's e2e under a capnp config, or accept a test-only sink
     that skips the socket (weaker). Choosing between them is a Phase 1 decision.
3. **Timeouts.** Race every phase (connect, banner, each reply) against a timer, then call
   `socket.close()` without awaiting it (5d). Never put `await close()` on the timeout path.
4. **Error mapping.** The JS errors cannot tell a policy block, a refused connection, and NXDOMAIN
   apart. All three read `proxy request failed, cannot connect to the specified address`. A TLS
   failure after STARTTLS reads `internal error; reference = <id>`. Map them to
   `unreachable` / `tls_failed` by the phase they occurred in, and tell the operator that the
   details are in workerd's stderr. Policy blocks and TLS reasons are logged there. Refused and
   NXDOMAIN log nothing.
5. **Implicit TLS must connect by hostname.** `connect()` ignores `expectedServerHostname`. For
   STARTTLS, `startTls({ expectedServerHostname })` works but logs an "unsupported" warning, so
   connect by hostname there too.
6. **`waitUntil` sends are lost on SIGTERM** (4c). This fits decision 3 for resets, which a user
   can request again. Invites should await the send so the Admin sees the real result. If lost
   resets become a problem, the alarm-driven outbox from decision 3's alternative is the fix. Note
   that Compose's 30 s grace period does not help here: workerd exits in 51 ms with `waitUntil`
   work still pending.
7. **Egress.** The opt-in Compose override (decision 2) is still required. The current `internal:
   true` network has no route to any SMTP host or HTTP API.
