# 27: An install run from a symlinked directory fails the restore's path checks, and now warns at every backup

Status: needs-triage

**Found by:** fourth independent review of `feature/email-deployment`. Established by running `docker compose config` in a real directory with `PWD` set to a symlink to it. The refusal already exists on `main`; the nightly warning is new.

**What happens:** Compose resolves relative paths against `$PWD`. `runCompose` inherits the caller's `PWD`, while Node reports the repository root as the real path, so the env file and Caddyfile bind sources render under the symlink path and the restore's path checks refuse them. The backup's restorability warning now predicts that every night, with a hint ("fix the live configuration") that misleads.

**Direction:** pass `PWD: composeProjectDir(config)` in `runCompose`'s environment. Test with a symlinked project directory.
