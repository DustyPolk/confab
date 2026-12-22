# 05: Tighten the production containers

**What to build:** Caddy runs without root, both containers have memory and process limits, and every image is pinned by digest.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] Caddy runs as a non-root user and still gets certificates and serves ports 80 and 443. An existing install, whose certificate volume belongs to root, upgrades without losing its certificates, or the upgrade notes give the exact step.
- [ ] `workerd` and Caddy have memory and process limits. The memory limit leaves room for the largest deployment in `docs/capacity.md` that meets its target, and an operator can change it.
- [ ] Images in the Compose files and Dockerfiles are pinned by digest as well as version, for amd64 and arm64, and Dependabot keeps them current.
- [ ] A snapshot from before this change still restores, and a restore still refuses settings that weaken a container.
- [ ] The production smoke test and the backup and restore suite pass with Docker.
- [ ] A test checks these settings. Rule S14 in `docs/security-model.md` names it and has no gap.
- [ ] Closes `.scratch/security-hardening/issues/08`, `09`, and `10`.
