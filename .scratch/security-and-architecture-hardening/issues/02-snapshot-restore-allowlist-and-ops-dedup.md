# 02: Verify snapshot restore behind an allowlist seam and deduplicate ops scripts

**What to build:** Lock down the `root`-run snapshot restore workflow so untrusted manifest entries cannot write arbitrary host files, plant setuid/setgid binaries, or launch rogue/privileged Docker Compose containers; ensure rollback deletes newly created files and recommends `0640` permissions for the production environment file; and deduplicate the production smoke script onto the shared operational helpers module.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] Snapshot manifest validation allowlists `config.files[].name` strictly to the known deployment config set (`compose`, `env`, `caddyfile`, `dockerfile`, `wrangler`, `package`, `lockfile`, `buildScript`) and rejects unknown names.
- [ ] Only `env` and `compose` may restore outside the repository root, and only to operator-provided CLI/environment target paths—never to an untrusted `originalPath` from the manifest; all other allowlisted entries enforce strict canonical containment inside the repository root without symlink escape.
- [ ] Restored file modes reject any setuid, setgid, or sticky bits (`mode & 0o7000 !== 0`) and enforce safe permission ceilings (`0644` max for config files, `0640` for the production environment file, `0755` only if an allowlisted script requires execute permission).
- [ ] Restored Compose content is validated completely in memory *before* any file is written to disk: only the expected `workerd` and `caddy` entries are allowed, with no `privileged: true`, no host network/PID/IPC namespaces, no unapproved capabilities or host bind mounts, and valid pinned images.
- [ ] Restore rollback deletes newly created config files (`!previous.existed`) in addition to restoring overwritten ones, and environment file checks/guidance prefer `0640` over world-readable `0644`.
- [ ] The production smoke script reuses shared command, Compose, polling, HTTP/HTTPS, container inspection, and pinned-image helpers from the shared operational helpers module.
- [ ] Pure-function unit tests cover manifest allowlist, mode-bit rejection, and in-memory Compose validation; backup/restore operational tests verify tampered snapshots are rejected before any disk write and rollback deletes newly created files.
