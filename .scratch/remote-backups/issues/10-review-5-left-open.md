# Review 5 of issue 08: what was left open

Status: needs-triage

Found while fixing review 5 (`feature/backup-remote-restore`). Not done in that round.

## The validator refuses `null` where the writer emits it

Every version's `validateManifest`, back to v0.1.0-beta.1, refuses `null` for
`image.pinned.nodeBuildImage` and `image.pinned.caddyImage`. The writer emits `null` for the first
when the Dockerfile has no `FROM node:` line and for the second when the Compose file has no Caddy
service. The backup validates its own manifest before commit, so such a host has never committed a
snapshot: there is no existing backup to keep restorable, but the backup fails on a deployment the
docs do not forbid. Decide whether those deployments are supported; if so, accept `null` there.

## A signal sent to the restore's pid alone is answered late

During the live part of a restore, a terminal signal reaches the whole process group and a child
prints one line at once. A signal sent only to node's pid (`kill <pid>`) is noted when the current
synchronous docker step returns: up to the step's timeout (1 hour for the data swap, typically
seconds). Making the live docker calls asynchronous would fix it; that is a larger change.

## A dead backup's or restore's lock could be identified for the operator

The lock now records boot id and process start time, so the lock-held message could say for
certain that a backup's or restore's holder is gone, instead of asking the operator to check with
`ps`. It still must not remove the lock (live state may be mid-change).

## The backup checks for a safety copy only after copying /data

The backup has no helper image of its own, so it finds `.confab-restore-old` in the copy, after
`workerd` was stopped for the usual window, and refuses. Checking first would need the helper image
(or the Docker archive API) in the backup.
