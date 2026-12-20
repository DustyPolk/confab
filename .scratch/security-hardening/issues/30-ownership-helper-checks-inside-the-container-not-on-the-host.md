# 30: The restore's ownership helper verifies the owner inside its container, not on the host

Status: needs-triage

**Found by:** independent review of the non-root restore fix on `feature/email-deployment`. Established by running `ops.setFileOwner` against the pinned Caddy image.

**What happens:** `ops.setFileOwner` (`scripts/lib/ops.mjs`, about lines 320-331) bind-mounts the file with `-v` and trusts the `stat` the helper prints.

- `-v` creates a missing source as a directory. When the daemon cannot see the host path (a remote `DOCKER_HOST`, an unshared Docker Desktop path), the helper reports success, leaves a stray directory on the daemon side, and the file that lands in place still has the operator's own group, so workerd cannot read it. `docs/deployment.md` (troubleshooting) says the restore stops in this case. It does not.
- Inferred, not run: under rootless Docker the in-container owner maps to sub-IDs on the host, so the check passes and the operator loses ownership of the env file.
- The bind source follows symlinks. A local writer in the env or checkout directory who swaps the temporary file for a symlink between the write and the helper gets its target chowned. A snapshot cannot cause this.
- A `:` in the checkout or `CONFAB_ENV_FILE` path makes every non-root restore fail. It fails before anything is stopped.

**Direction:** use `--mount type=bind,src=...,dst=/target`, which errors on a missing source and accepts `:`; create the temporary file with `wx`; re-stat the host file after the helper and compare uid, gid, and dev/ino with the pre-helper `lstat`.
