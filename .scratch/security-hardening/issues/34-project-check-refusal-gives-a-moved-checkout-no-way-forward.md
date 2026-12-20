# 34: The restore's project check gives a moved checkout no way forward, and its advice names the wrong label

Status: needs-triage

**Found by:** third independent review of `fix/restore-review-issues`.

**What happens:** `ops.assertProjectIsThisInstall` (`scripts/lib/ops.mjs`) refuses a target project whose containers carry a `com.docker.compose.project.working_dir` label other than this install's project directory. That is the intended behaviour for another stack. Three honest cases also hit it, and the refusal does not help them:

- **A moved or renamed checkout.** The containers were created at the old path. The message says to restore only into a project whose CONFIG FILES is `<new path>/compose.yaml`, and no project shows that path. The way forward is to confirm the old path was this install, then run `docker compose down` (without `-v`) and rerun. The message cannot say only "down, then rerun", because that is also the bypass in issue 33.
- **Containers created with `--project-directory`.** `docker compose ls -a` shows this checkout's `compose.yaml` under CONFIG FILES, yet the restore refuses, because the code compares `working_dir` and the message and `docs/deployment.md` (Restore, Prerequisites) tell the operator to compare CONFIG FILES (the `config_files` label).
- **An install reached through a symbolic link.** The check passes, but the message prints the real path while CONFIG FILES shows the link path.

**Also from the same review, lower priority:**

- `scripts/migrate-team-chat-env.sh remove` truncates the file and then writes it. An interruption between the two leaves the file empty or short. Steps 3 and 8 of the upgrade section do not tell the operator to copy `env/production.env` first.
- The script does not copy or remove `export TEAM_CHAT_*` lines or lines with leading spaces. The 0.2.0-beta.1 template has neither.
- A `TEAM_CHAT_` name from the file is used as a regular expression when checking for an existing `CONFAB_` name.

**Suggested direction (to decide):** compare both labels and say which one differed; print the path Compose recorded as well as the resolved path; add a moved-checkout paragraph to the Restore prerequisites that makes the operator confirm the old path before `docker compose down`.

**Acceptance:** a test for each of the three cases shows a refusal or acceptance whose message matches what `docker compose ls -a` shows the operator.
