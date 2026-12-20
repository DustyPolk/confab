# 25: `pnpm test:backup-restore`: the "rollback deletes newly created env file" case passes without reaching the rollback

Status: done

**Found by:** fourth independent review of `feature/email-deployment`. Established by calling `ops.assertComposeProjectLayout` with the case's setup.

**What happens:** `scripts/test-backup-restore.mjs` (about lines 1546-1561) runs the restore with `CONFAB_ENV_FILE=<tmp>/fresh-rollback-env.env`. The harness's throwaway project always has `.env` linked to `<tmp>/production.env`, so the restore stops at the `.env` guard before writing anything. Both assertions (non-zero exit, file absent) still pass, and the summary still reports "rollback deletes newly created config files".

**Direction:** point the `.env` link at the fresh path for this case, or assert on the "Removed newly created configuration file" log line. Needs a Docker daemon to confirm.

**Confirmed and fixed** on `feature/email-deployment`. The case did stop at the `.env` guard. It could not simply be relinked either: run against the live stack with a second env file, the rollback's `up` would have pointed workerd at a file the rollback had just deleted.

The case is now its own last phase, "Verifying a failed restore on a fresh host deletes the env file it created" (`runFreshHostRollbackPhase` in `scripts/test-backup-restore.mjs`). It wipes the stack (`compose down -v`), deletes the env file the `.env` link points at, and runs a restore whose health check fails. It asserts on the output, not only on the end state: the env file was written (mode 0640, the operator's UID, group 65532), the restore failed after the data swap, the rollback logged `Removed newly created configuration file <env file> during rollback.` and "No previous workerd container existed", the env file is gone, and no container of the project is left.

On its first run against a real daemon it failed: the rollback deleted the env file and then ran `docker compose down`, which Compose refuses without the env file, so the restored stack kept running. Fixed in "fix(restore): remove the restored containers before a new-host rollback deletes the env file". Unit test: `test/unit/restore-process.test.ts`, "on a new host, removes the restored containers while Compose can still read the env file it created, then deletes it".
