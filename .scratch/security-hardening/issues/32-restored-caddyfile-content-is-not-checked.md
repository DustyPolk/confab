# 32: A restore writes the snapshot's `docker/Caddyfile` without checking what it says

Status: needs-triage

**Found by:** independent review of `fix/restore-review-issues` (the fixes for issues 23, 26-29). The gap is older than that branch: `main` restores the Caddyfile the same way.

**What happens:** a snapshot carries `docker/Caddyfile`, and `scripts/restore.mjs` writes it back to the repository. The restore checks where Compose mounts the Caddyfile (a read-only bind of the repository's `docker/Caddyfile` at `/etc/caddy/Caddyfile`), but not its content. Caddy runs on the `edge` network, which has egress, and it sees every request in the clear after TLS.

**Scenario:** an attacker who can place a snapshot in the backup directory edits the Caddyfile, for example to `reverse_proxy` some or all requests to a host they control, to copy request bodies or cookies there, or to drop the security headers. The restore succeeds and reports a validated configuration, and Caddy starts with the edited file. Sign-in passwords and session cookies then reach the attacker.

**Why it matters:** issue 23 stopped the restore from writing build inputs for the same reason: the in-memory validation is meant to make a hostile snapshot harmless, and this file is a way around it that does not touch `compose.yaml`.

**Suggested direction (to decide):**

- Stop restoring the Caddyfile and treat it like the build inputs: compare the snapshot's copy with the checkout's and warn with the file name when they differ. An operator who customized it would restore their copy by hand after reading it.
- Or restore it only when it is byte-identical to the checkout's file or to the file at the recorded commit.
- Or parse it (`caddy adapt` in the pinned image, `--network none`) and allow only the directives the repository's Caddyfile uses, with upstreams limited to `workerd:8787`.

**Acceptance:** a test restores a snapshot whose Caddyfile proxies to another host and shows the chosen behaviour (refused, or not written). SECURITY.md's known limits say what the restore trusts in the Caddyfile.
