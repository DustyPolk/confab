# 05: Tighten the production containers

**What to build:** Caddy runs without root, both containers have memory and process limits, and every image is pinned by digest.

**Blocked by:** None (can start immediately)

**Status:** done

- [x] Caddy runs as a non-root user and still gets certificates and serves ports 80 and 443. An existing install, whose certificate volume belongs to root, upgrades without losing its certificates, or the upgrade notes give the exact step.
- [x] `workerd` and Caddy have memory and process limits. The memory limit leaves room for the largest deployment in `docs/capacity.md` that meets its target, and an operator can change it.
- [x] Images in the Compose files and Dockerfiles are pinned by digest as well as version, for amd64 and arm64, and Dependabot keeps them current. The app's own image is the accepted exception, see Comments.
- [x] A snapshot from before this change still restores, and a restore still refuses settings that weaken a container.
- [x] The production smoke test and the backup and restore suite pass with Docker.
- [x] A test checks these settings. Rule S14 in `docs/security-model.md` names it and has no gap.
- [x] Closes `.scratch/security-hardening/issues/08`, `09`, and `10`.

## Comments

**Decided by the maintainer on 2026-12-22:** the app's own image stays named by version, as the first option below says, and rule S14 names the exception.

`compose.yaml` names the app's own image (`ghcr.io/dustypolk/confab:<version>`) by version only. A release builds that image after the commit that names it, so its digest can't be in that commit today. The options were:

- accept it as an exception and say so in rule S14: only the release job can push the package, and it never replaces a published version; or
- change the release so the image is built and pushed first, and its digest is committed to `compose.yaml` before the tag. The image doesn't contain `compose.yaml`, so this can work.

Every other image in the Compose files and Dockerfiles is pinned by version and digest for amd64 and arm64.

- Caddy runs as `65533:65533` with no capabilities. The sysctl `net.ipv4.ip_unprivileged_port_start=0` lets it bind 80 and 443 in its own network namespace.
- Its state moved to new volumes, `proxy-data` and `proxy-config`. The old ones belong to root, and an older snapshot, whose Caddy is root with no other capability, could not read them after a change of owner. The upgrade notes give the copy step. Tried on a real stack: the certificate and the CA were the same after it, and an old snapshot restored with its old volumes.
- A restore accepts the older `compose.yaml` (with a warning) or the new one with every setting, never a mix.
- Limits: workerd 2 GiB (1,134 MiB used at 2,000 Members), Caddy 1 GiB (about 330 MiB with 2,000 open WebSockets to a stand-in server), 256 processes each.
- Dependabot changes the Compose file and the Dockerfiles, not `PINNED_IMAGES` in `scripts/lib/backup.mjs`. The unit test fails until a person copies the change.
- CI runs the backup suites when these files change. It does not run the production smoke test.
