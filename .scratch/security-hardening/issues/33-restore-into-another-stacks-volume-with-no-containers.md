# 33: A restore can fill another stack's `data` volume when that stack has no containers

Status: needs-triage

**Found by:** fixing the second review of `fix/restore-review-issues` (finding 3). That fix covers a stack that still has containers. This is the part it cannot cover.

**What happens:** before it changes anything, `scripts/restore.mjs` now stops when the target Compose project has a container whose `com.docker.compose.project.working_dir` label is not this checkout's directory. A project with no containers passes. Compose labels a volume with its project and volume name (`com.docker.compose.project`, `com.docker.compose.volume`, `com.docker.compose.config-hash`, `com.docker.compose.version`) but not with a directory, so the restore cannot tell whose `<project>_data` volume it is. This was checked with Compose 5.8.1.

**Scenario:** another app on the host runs as Compose project `nextcloud`, with a volume named `data`, and is fully down (`docker compose down` without `-v`). An attacker who can write to the backup directory edits a snapshot's `compose.yaml` to `name: nextcloud`. The restore refuses and names both projects. The operator misreads the refusal and reruns it with `CONFAB_PROJECT=nextcloud`. No `nextcloud` containers exist, so the restore goes on. It creates workerd in `nextcloud`, mounts `nextcloud_data`, moves that app's files into the restore's safety directory, and deletes them once the restore succeeds.

**Why it is low:** it needs the operator to set `CONFAB_PROJECT` to a name the refusal says came from the snapshot, against the docs' check of `docker compose ls -a`. It also needs the other stack to have no containers at all and a volume named `data`.

**Suggested direction (to decide):**

- Refuse a `CONFAB_PROJECT` that differs from the `name:` in the `compose.yaml` in place. The backup already does this. Restoring into a project started with `-p <name>` would then need the operator to edit `name:` first.
- Or, when the project has no containers but `<project>_data` exists, refuse unless the volume holds the Worker's layout (`confab-Workspace/` and `r2/`). A helper container can check this read-only before anything is written.

**Acceptance:** a test sets `CONFAB_PROJECT` to a project with no containers whose `data` volume holds files that are not Confab's, and shows the restore stop before anything is written.
