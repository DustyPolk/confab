# Each release publishes one container image, and `compose.yaml` names it by version

Installing Confab meant building it: a Node build stage, the npm registry, and several manual steps on the server. Pushing a version tag now builds the image once in GitHub Actions and publishes it as `ghcr.io/dustypolk/confab:<version>`, and the `compose.yaml` of that release names exactly that image. An install is a clone of the release, `scripts/setup.sh`, and `docker compose up -d`.

## Considered Options

- **A `latest` tag, or a version setting in the env file** — `latest` lets a restart run a new schema migration nobody chose, and migrations cannot be undone. A setting would let the image and the checkout's Caddyfile, Compose file, and backup scripts drift apart. The checkout is the version.
- **A separate Compose file for published images** — two production stacks to keep equal, and the restore's allowlist would have to accept both.
- **Building on every push to `main`** — spends Actions minutes on images nobody installs.
- **An installer that downloads files without git** — the backup and restore scripts live in the checkout and record its commit.

## Consequences

- `build:` stays in `compose.yaml`, so `docker compose up -d --build` runs local changes under the same name, and Compose falls back to building when the image cannot be pulled.
- A published version is never replaced. The old image stays on the host after an upgrade, which is what a rollback needs.
- The version is written in several files. `scripts/release.mjs set` changes them together, and a unit test fails when they disagree.
- The build stage runs on the builder's CPU and the runtime stage only copies files, so arm64 costs a few extra seconds and no emulation. A `RUN` in the runtime stage would end that.
- The release job trusts the CI result of the tagged commit instead of running the suites again. It does start the built image and wait for it to be healthy before publishing.
- The app's image is pinned by version tag, not digest: the release that names it is what builds it. The other images are pinned by digest as well (rule S14 in `docs/security-model.md`).
