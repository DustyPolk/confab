# 27: An install run from a symlinked directory fails the restore's path checks, and now warns at every backup

Status: done

**Found by:** fourth independent review of `feature/email-deployment`. Established by running `docker compose config` in a real directory with `PWD` set to a symlink to it. The refusal already exists on `main`; the nightly warning is new.

**What happens:** Compose resolves relative paths against `$PWD`. `runCompose` inherits the caller's `PWD`, while Node reports the repository root as the real path, so the env file and Caddyfile bind sources render under the symlink path and the restore's path checks refuse them. The backup's restorability warning now predicts that every night, with a hint ("fix the live configuration") that misleads.

**Direction:** pass `PWD: composeProjectDir(config)` in `runCompose`'s environment. Test with a symlinked project directory.

## Comments

**Fixed on `fix/restore-review-issues`** (commit "fix(compose): run Compose with PWD set to the project directory").

- Reproduced with Compose 5.8.1: in a real directory, `PWD=<link> docker compose config` renders `./f` as `<link>/f`, and `PWD=<real>` as `<real>/f`.
- Every Compose command the scripts run now gets `PWD` set to the directory that holds `compose.yaml` (`composeEnv` in `scripts/lib/ops.mjs`), the same directory it already runs in. The backup's render, and so its restorability warning, goes through the same function.
- Test: `test/unit/restore-process.test.ts`, "accepts an install directory the operator reached through a symbolic link" (real Compose for the render, `PWD` set to a link to the project directory). Before the fix it failed with "services.caddy /etc/caddy/Caddyfile mount must be a read-only bind from the repository Caddyfile (found ... install-link/docker/Caddyfile ...)".

**Follow-up from the review of `fix/restore-review-issues`** (commit "fix(compose): run Compose from the real project directory").

- The first fix set `PWD` to `path.dirname(CONFAB_COMPOSE_FILE)` unresolved, so a `CONFAB_COMPOSE_FILE` given through a link while the scripts ran from the real checkout rendered the link path, and the restore refused it. `composeProjectDir` now returns the real path, so `PWD`, the working directory, and the printed hand-run command (`cd <dir> && ...`) all name the real directory.
- Test: `test/unit/restore-process.test.ts`, "accepts CONFAB_COMPOSE_FILE given through a symbolic link while the scripts run from the real directory" (real Compose for the render). Before the change it failed with "services.caddy /etc/caddy/Caddyfile mount must be a read-only bind from the repository Caddyfile (found ... install-link/docker/Caddyfile ...)". The earlier test with `PWD` set to the link still passes.
