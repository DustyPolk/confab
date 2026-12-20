# 26: The `docker compose config -q` hint after a failed restore renders the previous configuration

Status: done

**Found by:** fourth independent review of `feature/email-deployment`. Established by reading `scripts/lib/ops.mjs` (about line 677) and `scripts/restore.mjs` (about line 645).

**What happens:** when a restore fails because of the snapshot's configuration, the rollback has already put the previous files back, so the read-only command the scripts suggest renders the previous configuration and shows nothing. `docs/deployment.md` says the command "prints the same configuration messages".

**Direction:** for failures of the restored render, keep the rejected files in a temporary directory and point the hint there, or say in the hint that the snapshot's files were rolled back.

## Comments

**Fixed on `fix/restore-review-issues`** (commit "fix(restore): point Compose's hint at the snapshot's copies after a rollback").

- The three Compose commands a restore runs while the snapshot's files are in place (the render of the restored configuration, `create workerd`, and `up`) now carry a different read-only command: `cd <project dir> && docker compose --project-directory <project dir> -f <snapshot>/config/files/compose.yaml [-f <project dir>/compose.email.yaml] --env-file <snapshot>/config/files/env config -q`, with the same `CONFAB_*` bind settings. The snapshot is never changed, so the command keeps rendering what failed after the rollback. Run here with Compose 5.8.1, it renders the same JSON and prints the same warnings as the live command does with those files in place. The rollback's own Compose commands keep the live command, since the previous files are what they use.
- The notice says what it renders: "the snapshot's configuration (the restore puts the previous files back, so this reads the snapshot's copies)". docs/deployment.md says so too.
- Test: `test/unit/restore-process.test.ts`, "after a failed restore, points the read-only command at the snapshot's copies, not the files the rollback put back": the previous `compose.yaml` names another Caddy image; after the failed restore the printed command, run with real Compose, renders the snapshot's Caddy image. Before the fix the command failed with "couldn't find env file", because the rollback had deleted the env file the restore created.
