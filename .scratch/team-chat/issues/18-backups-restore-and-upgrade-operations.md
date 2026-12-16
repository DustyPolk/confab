# 18: Backups, restore, and upgrade operations

**What to build:** A self-hoster can run a host-side nightly backup that gracefully stops workerd, copies the whole data directory (SQLite and local R2 together), deployment configuration, and pinned image version, restarts workerd, and retains 7 nightly and 4 weekly snapshots. The restore and upgrade procedures are documented and tested.

**Blocked by:** 02 — Self-hosted production stack and ingress; 13 — Attachments

**Status:** ready-for-agent

- [ ] A host-side backup script and timer/cron instructions perform an off-hours quiesced backup: graceful workerd stop, full data-directory copy (including SQLite and local R2), deployment configuration and image-version capture, restart, and cleanup.
- [ ] Retention prunes to 7 nightly and 4 weekly snapshots; backup failures are visible and do not delete prior good snapshots; the backup destination is separate from the live data volume and documented.
- [ ] A restore procedure restores the selected snapshot, configuration, and pinned version with UID/GID 65532 ownership, starts workerd, and verifies health, sign-in, history, and an Attachment; failed or partial restore cases are documented.
- [ ] An operational restore test drives the real backup script against a running app with Messages and an Attachment, stops workerd through the script, wipes the live data, restores, starts the same pinned version, and verifies state through the public boundary; retention pruning is tested with injected backup dates.
- [ ] Upgrade documentation records the pinned image version, requires a prior backup, covers application schema migrations, verification, and rollback by restoring the previous data directory and image; optional offsite-copy guidance is documented without adding a built-in remote backup dependency.
- [ ] Caddy certificate volumes are excluded or documented as reissuable; Worker name and state-layout stability are documented.
- [ ] No hot copy or filesystem-specific snapshot is required; the expected brief maintenance window is documented.
