# 25: `pnpm test:backup-restore`: the "rollback deletes newly created env file" case passes without reaching the rollback

Status: needs-triage

**Found by:** fourth independent review of `feature/email-deployment`. Established by calling `ops.assertComposeProjectLayout` with the case's setup.

**What happens:** `scripts/test-backup-restore.mjs` (about lines 1546-1561) runs the restore with `CONFAB_ENV_FILE=<tmp>/fresh-rollback-env.env`. The harness's throwaway project always has `.env` linked to `<tmp>/production.env`, so the restore stops at the `.env` guard before writing anything. Both assertions (non-zero exit, file absent) still pass, and the summary still reports "rollback deletes newly created config files".

**Direction:** point the `.env` link at the fresh path for this case, or assert on the "Removed newly created configuration file" log line. Needs a Docker daemon to confirm.
