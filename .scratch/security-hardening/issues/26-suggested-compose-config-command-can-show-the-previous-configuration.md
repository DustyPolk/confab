# 26: The `docker compose config -q` hint after a failed restore renders the previous configuration

Status: needs-triage

**Found by:** fourth independent review of `feature/email-deployment`. Established by reading `scripts/lib/ops.mjs` (about line 677) and `scripts/restore.mjs` (about line 645).

**What happens:** when a restore fails because of the snapshot's configuration, the rollback has already put the previous files back, so the read-only command the scripts suggest renders the previous configuration and shows nothing. `docs/deployment.md` says the command "prints the same configuration messages".

**Direction:** for failures of the restored render, keep the rejected files in a temporary directory and point the hint there, or say in the hint that the snapshot's files were rolled back.
