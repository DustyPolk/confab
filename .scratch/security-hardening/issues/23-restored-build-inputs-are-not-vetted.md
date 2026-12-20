# 23: A restore brings back build inputs that `docker compose up -d --build` then builds

Status: needs-triage

**Found by:** third independent review of the outbound-email deployment change (`feature/email-deployment`). The gap is older than that branch.

**What happens:** a snapshot carries `docker/production.Dockerfile`, `package.json`, `pnpm-lock.yaml`, and `scripts/build.mjs`, and `scripts/restore.mjs` writes them back to the repository. The restore validator pins the workerd image *name* (`confab:production`), and the restore starts only an image whose ID matches the snapshot's manifest (unless `CONFAB_ALLOW_IMAGE_MISMATCH` is set). It never looks at what those four files would build. The documented upgrade and recovery steps run `docker compose up -d --build`, which rebuilds `confab:production` from the restored files.

**Scenario:** an attacker who can place a snapshot in the backup directory edits the Dockerfile (for example, `RUN` a download, or `COPY` a modified worker bundle). The restore succeeds and reports a validated configuration. The operator's next `docker compose up -d --build` builds and runs the attacker's image, with the env file (SMTP password included) mounted and the data volume writable.

**Why it matters:** the restore's in-memory validation is meant to make a hostile snapshot harmless. These files are a way around it that does not touch `compose.yaml`.

**Suggested direction (to decide):**

- Stop restoring the build inputs. They are reproducible from git at the recorded commit, which the manifest already stores. The restore would then check, and print, the commit to check out instead.
- Or restore them only when they match the files at the recorded commit in the local checkout (byte comparison), and refuse otherwise.
- Or keep restoring them, but have the restore refuse to finish while they differ from the checkout's, and print the diff summary (names only).

**Acceptance:** a test restores a snapshot whose Dockerfile differs from the checkout's and shows the chosen behaviour (refused, or not written). SECURITY.md's known-limit line about build inputs is updated or removed.
