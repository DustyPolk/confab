# 23: A restore brings back build inputs that `docker compose up -d --build` then builds

Status: done

**Found by:** third independent review of the outbound-email deployment change (`feature/email-deployment`). The gap is older than that branch.

**What happens:** a snapshot carries `docker/production.Dockerfile`, `package.json`, `pnpm-lock.yaml`, and `scripts/build.mjs`, and `scripts/restore.mjs` writes them back to the repository. The restore validator pins the workerd image *name* (`confab:production`), and the restore starts only an image whose ID matches the snapshot's manifest (unless `CONFAB_ALLOW_IMAGE_MISMATCH` is set). It never looks at what those four files would build. The documented upgrade and recovery steps run `docker compose up -d --build`, which rebuilds `confab:production` from the restored files.

**Scenario:** an attacker who can place a snapshot in the backup directory edits the Dockerfile (for example, `RUN` a download, or `COPY` a modified worker bundle). The restore succeeds and reports a validated configuration. The operator's next `docker compose up -d --build` builds and runs the attacker's image, with the env file (SMTP password included) mounted and the data volume writable.

**Why it matters:** the restore's in-memory validation is meant to make a hostile snapshot harmless. These files are a way around it that does not touch `compose.yaml`.

**Suggested direction (to decide):**

- Stop restoring the build inputs. They are reproducible from git at the recorded commit, which the manifest already stores. The restore would then check, and print, the commit to check out instead.
- Or restore them only when they match the files at the recorded commit in the local checkout (byte comparison), and refuse otherwise.
- Or keep restoring them, but have the restore refuse to finish while they differ from the checkout's, and print the diff summary (names only).

**Acceptance:** a test restores a snapshot whose Dockerfile differs from the checkout's and shows the chosen behaviour (refused, or not written). SECURITY.md's known-limit line about build inputs is updated or removed.

## Comments

**Fixed on `fix/restore-review-issues`** (commit "fix(restore): never write the build inputs a snapshot carries").

- Build inputs are every file the snapshot carries that feeds `docker compose up -d --build`: `docker/production.Dockerfile`, `wrangler.jsonc` (copied into the image as its workerd config), `package.json`, `pnpm-lock.yaml`, `scripts/build.mjs`. The other build inputs the Dockerfile copies (`pnpm-workspace.yaml`, `tsconfig*.json`, `vite.config.ts`, `src/`) were never in a snapshot. `CONFIG_FILE_DESCRIPTORS` now marks the five with `buildInput: true`.
- The restore writes only `compose.yaml`, the env file, and `docker/Caddyfile`. It compares each build input's snapshot copy with the checkout's, byte for byte, and the recorded commit (`image.git.commit`) with the checkout's `HEAD`. When either differs it warns, in preflight and again after a successful restore, with the differing file names (never their content), the recorded commit, and `git -C <repo> checkout <commit>`. A commit string that is not hex is not printed.
- New snapshots still carry the build inputs. The restore never writes them, so they cost nothing in safety, and they are the only record of what was built when the snapshot's tree was dirty or the checkout has no `.git`; they also let the restore name the differing files without git. Old snapshots restore unchanged.
- The restored-`wrangler.jsonc` layout check went with the write; the snapshot's `wrangler.jsonc` is still checked against the manifest's Worker layout.
- Test: `test/unit/restore-process.test.ts`, "build inputs a snapshot carries": a snapshot whose Dockerfile runs a download; while the restored configuration is in place the checkout's Dockerfile is unchanged, the output names `docker/production.Dockerfile` and `git -C ... checkout 73b0b26`, and never the hostile content. It failed before the fix (the hostile Dockerfile was on disk at render time).
- SECURITY.md's known-limit line and docs/deployment.md (prerequisites, restore steps, captured-files table) are updated.
