# Contributing

Thanks for your interest in Confab. This project is in beta, and bug reports, fixes, and small
focused improvements are welcome.

Please read the [Code of Conduct](CODE_OF_CONDUCT.md) first. Do not report security problems in a
public issue or pull request. Follow [SECURITY.md](SECURITY.md) instead.

## Prerequisites

- Node.js 26 or newer (`engines` in `package.json`; CI uses 26.12.1).
- pnpm 12.29.0, the version pinned in the `packageManager` field. With Corepack or the
  `pnpm/action-setup` action, the pin is picked up automatically.
- Docker Engine with Compose, for the development stack and the production smoke tests.
- Chromium for the browser tests, installed by Playwright (see below).

## Set up

```sh
pnpm install
pnpm exec playwright install chromium webkit   # one-time, for pnpm test:e2e
```

## Run the app

The simplest path is the Docker development stack. It runs workerd in watch mode and Vite with
hot reload on <http://localhost:5173>:

```sh
docker compose -f compose.dev.yaml up --build
docker compose -f compose.dev.yaml logs -f workerd   # shows the first-run setup URL and token
```

To run on the host instead, use two terminals:

```sh
pnpm dev:worker   # workerd with --watch on 127.0.0.1:8787
pnpm dev:web      # Vite dev server on 127.0.0.1:5173 (loopback only; set VITE_HOST=0.0.0.0 to expose it)
```

Fill a fresh Workspace with sample people, channels, and messages. This needs a running stack and
an Admin account created through setup:

```sh
pnpm seed:dev
```

Check that the dev stack is healthy with `pnpm dev:check`. To reset dev state, run
`docker compose -f compose.dev.yaml down -v`.

## Check your change

```sh
pnpm check            # typecheck, color contrast check, and unit tests
pnpm test             # all Vitest tests, including integration tests against the built app
pnpm test:integration # integration tests only
pnpm test:e2e         # Playwright (Chromium) tests against the built app
pnpm check:speed      # times opening, switching, sending, and typing against docs/performance.md
pnpm build            # production build of the web app and the Worker
```

Run `pnpm check` and the tests for the code you changed before you open a pull request. CI runs the
full suite, split across several runners. Add or update tests for behavior you change. The
tests run against the real built bundle under the pinned workerd binary, so avoid mocking SQLite
or HTTP. Set `CONFAB_SKIP_BUILD=1` to reuse an existing `dist/` while you iterate.

`pnpm smoke:production` and `pnpm test:backup-restore` need Docker and free ports 80 and 443. Run
them if you change deployment, ingress, backup, or restore code.

## Project docs

- [GLOSSARY.md](GLOSSARY.md) defines the domain terms used in code and docs. Use them in new code.
- [docs/adr/](docs/adr/) records architecture decisions.
- [docs/security-model.md](docs/security-model.md) holds the security rules every change must keep.
- [docs/performance.md](docs/performance.md) holds the speed limits and how they are checked.
- [docs/agents/](docs/agents/) describes how issues and triage labels are organized.
- [docs/v1-feature-reference.md](docs/v1-feature-reference.md) is the API and feature reference.

## Issues

Use GitHub issues for bugs and feature requests, and pick the matching template. Include the
version, how you run Confab, and steps to reproduce.

The maintainers also keep planning notes as markdown files under `.scratch/<feature-slug>/`, with
a `Status:` line in each file. See [docs/agents/issue-tracker.md](docs/agents/issue-tracker.md) and
[docs/agents/triage-labels.md](docs/agents/triage-labels.md). You do not need to touch these files
to contribute.

## Pull requests

- Keep each pull request small and focused on one change.
- Describe what changed and why, and say how you verified it.
- Keep the rules in [docs/security-model.md](docs/security-model.md) and the limits in
  [docs/performance.md](docs/performance.md). An exception needs the maintainer's approval first.
- Make sure `pnpm check` passes, and run the other suites that cover the code you touched.
- When you add or change a feature, add a test that tries to break it to the verify skill, in
  `.claude/skills/verify/probes/`. A check fails without one. It takes a new entry under "Added" or "Changed" in the
  CHANGELOG, or a new API route, as a feature. If no test makes sense, write `Verify skill: <why not>` on a line of
  its own in the description.

## Commit style

Commits follow the Conventional Commits pattern, `type(scope): subject`, in the imperative mood,
with the scope optional. Types in use are `feat`, `fix`, `perf`, `refactor`, `test`, `docs`,
`style`, `chore`, and `merge`. Examples from the history:

```text
fix(web): replace light-dark() tokens with plain values and a dark override block
perf(realtime): read fanout state once per publish instead of once per User
docs: correct smoke check counts and add v0.2 test inventory
```

## Releases

For maintainers. Pushing a version tag publishes an image that cannot be taken back once someone has
pulled it, so the tag is the last step.

1. Run the whole verify skill once on `main`, with every probe
   ([SKILL.md](.claude/skills/verify/SKILL.md)). Fix the tests that are outdated, and delete those that are slow or
   that another test covers.
2. On a branch, run `node scripts/release.mjs set <version>`. It writes the version everywhere it
   appears and turns the CHANGELOG's Unreleased section into that release.
3. In `CHANGELOG.md`, make sure the release has one `### Upgrade notes` section that says what an
   operator must do, or that nothing is needed. When the minor version changes, update the supported
   versions in `SECURITY.md`. Merge the pull request once its checks pass.
4. Tag the merge commit on `main` and push the tag: `git tag -a v<version> -m "Confab <version>"`,
   then `git push origin v<version>`.

`.github/workflows/release.yml` then checks the tag against the tree and the commit's CI result,
builds the image, installs it once the way the README says, pushes it to
`ghcr.io/dustypolk/confab:<version>` for amd64 and arm64, and creates the GitHub release from the
CHANGELOG section. It runs on version tags only. If it fails partway, re-run it: a version that was
already pushed is never replaced.

The first time only: GitHub creates the package as private. Open the package's settings and change
its visibility to public. GitHub does not allow changing it back.

## License

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
