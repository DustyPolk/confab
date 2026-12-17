# 01: Snapshot Restore Policy & Compose Allowlist

**What to build:** Harden backup snapshot validation and host restore so every allowlisted repository config file restores exclusively to its exact canonical target path and permitted file mode, Compose manifests are validated against a positive key allowlist with mandatory container privilege-escalation hardening and explicit proxy port/network rules, and deployment project names match Docker Compose's safe naming pattern.

**Blocked by:** None (can start immediately)

**Status:** done

- [x] A single declarative snapshot config descriptor table maps each allowlisted config name (`env`, `compose`, `caddyfile`, `dockerfile`, `wrangler`, `package`, `lockfile`, `buildScript`) to its scope, exact canonical repository-relative path (for repository-scoped entries), and maximum file mode (`0755` exclusively for `buildScript`, `0644` for all others).
- [x] Snapshot manifest validation and restore target resolution reject any repository-scoped config entry whose recorded path disagrees with the canonical path for its allowlisted name (including attempts to target `.git/hooks/*` or other checkout files), while `env` and `compose` continue resolving solely to the operator-supplied CLI/environment targets.
- [x] Deployment `projectName` is validated against Docker Compose's safe project-name pattern during both manifest validation and restore before invoking container tooling.
- [x] Compose validation enforces a positive allowlist of approved top-level and per-container keys for both the application container and reverse-proxy container, rejecting inline `environment` blocks, unapproved lifecycle/privilege keys, and unexpected proxy `ports` or `networks`.
- [x] Compose validation requires `security_opt` containing `no-new-privileges:true` (or `no-new-privileges`) unconditionally on every container definition (rejecting omitted `security_opt`).
- [x] The existing production Compose file and legitimate backup snapshots continue passing validation and restoring cleanly.
- [x] Unit and temp-directory restore tests prove rejection of mismatched canonical paths, unauthorized executable modes, omitted `security_opt`, injected `environment` overrides, unapproved proxy ports/networks, and unsafe `projectName` values.

## Comments

- Implemented on `ticket/sec-01` (`f05aeaa`), merged into `integration/security-hardening` via `a52d9db`, and deduplicated `assertValidComposeProjectName` in `c266077`.
- Verified with `node --check`, 4/4 `tsc`, 623/623 unit+harness tests, 290/290 integration tests, and 70/70 Playwright E2E tests.
