# 24: `--remove-orphans` under a project name the snapshot chooses can remove another project's containers

Status: done

**Found by:** third independent review of the outbound-email deployment change (`feature/email-deployment`). The gap was older than that branch.

**What happened:** the restore took the Compose project name from the snapshot's manifest (`deployment.projectName`) unless `CONFAB_PROJECT` was set, and ran `docker compose -p <name> up -d --force-recreate --remove-orphans` (and `down --remove-orphans` on rollback). A snapshot whose manifest and `compose.yaml` named another project on the same host (say `nextcloud`) would have Compose treat that project's containers as orphans and remove them.

**Fixed by:** the commit "fix(restore): pin the Compose project to the one a plain docker compose uses" on `feature/email-deployment`. The restore now takes the project from `CONFAB_PROJECT`, else from the `name:` of the `compose.yaml` already in place (the operator's file), and the snapshot's `compose.yaml` must name that same project before anything is written. Test: `test/unit/restore-process.test.ts`, "comes from the compose.yaml already in place, not from the snapshot".

**Residual, now closed:** the restore refuses when neither `CONFAB_PROJECT` nor a readable `name:` in the `compose.yaml` in place names the project (test: "is never the snapshot's choice"). The text below describes the behaviour before that.

**Residual (as first left):** when there is no `compose.yaml` at the target, or the strict parser cannot read its `name:`, the restore falls back to the snapshot's recorded name and logs that it did. A fresh repository checkout always has `compose.yaml`, so this needs `CONFAB_COMPOSE_FILE` pointing at a missing file or a hand-edited file the parser refuses. An operator who sets `CONFAB_PROJECT` to another project's name also gets this behaviour, by choice. If the fallback is judged too loose, refuse instead and require `CONFAB_PROJECT` in that case.
