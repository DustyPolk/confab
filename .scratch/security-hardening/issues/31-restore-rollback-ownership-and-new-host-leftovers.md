# 31: Restore rollback: ownership is all-or-nothing, a failed `down` still deletes the env file, and the docs changed who owns it

Status: needs-triage

**Found by:** independent review of the non-root restore fix on `feature/email-deployment`. Established by reading and by mutation tests.

- **Rollback of a config file now fails whole when ownership cannot be set** (`scripts/restore.mjs`, about lines 524-527). Before, the old bytes always went back and the chown was best effort. If the helper fails after the data swap, the snapshot's env file can stay in place under the rollback's `up`. When the helper failed during the forward write, the log says the previous configuration could not be restored although the file was never replaced.
- **New host, `docker compose down` fails** (about lines 615-621): the rollback still deletes the env file. Caddy stays up and the operator cannot run `docker compose down` without that file. Keep the env file when `down` failed.
- **No unit test covers rollback ownership.** Dropping `owner` in `restorePreviousConfig` passes all 41 tests in `test/unit/restore-process.test.ts`; only the daemon harness catches it. `installFakeDocker` still uses a plain `node` shebang and would exit 9 on this Node build if a test reached Compose with the env file missing.
- **Docs.** The setup command `sudo chown "$(id -un)":65532` makes the installing login the owner. With the root systemd unit, that login can then read the secrets without sudo, which is weaker than `root:65532`; the docs no longer give the root variant. Installs that followed the old `root:65532` instruction have no upgrade note, and `docs/deployment.md` (about line 124) dropped `sudo editor`, which they need.
- **Already on `main`:** on a new host, a failure after `compose create` and before the data swap leaves the created container and network behind and deletes the env file.
