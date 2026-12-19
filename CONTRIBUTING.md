# Contributing

Thanks for your interest in Team Chat. This project is in beta, and bug reports, fixes, and small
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
pnpm exec playwright install chromium   # one-time, for pnpm test:e2e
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
pnpm build            # production build of the web app and the Worker
```

Run `pnpm check` before you open a pull request. Add or update tests for behavior you change. The
tests run against the real built bundle under the pinned workerd binary, so avoid mocking SQLite
or HTTP. Set `TEAM_CHAT_SKIP_BUILD=1` to reuse an existing `dist/` while you iterate.

`pnpm smoke:production` and `pnpm test:backup-restore` need Docker and free ports 80 and 443. Run
them if you change deployment, ingress, backup, or restore code.

## Project docs

- [GLOSSARY.md](GLOSSARY.md) defines the domain terms used in code and docs. Use them in new code.
- [docs/adr/](docs/adr/) records architecture decisions.
- [docs/agents/](docs/agents/) describes how issues and triage labels are organized.
- [docs/v1-feature-reference.md](docs/v1-feature-reference.md) is the API and feature reference.

## Issues

Use GitHub issues for bugs and feature requests, and pick the matching template. Include the
version, how you run Team Chat, and steps to reproduce.

The maintainers also keep planning notes as markdown files under `.scratch/<feature-slug>/`, with
a `Status:` line in each file. See [docs/agents/issue-tracker.md](docs/agents/issue-tracker.md) and
[docs/agents/triage-labels.md](docs/agents/triage-labels.md). You do not need to touch these files
to contribute.

## Pull requests

- Keep each pull request small and focused on one change.
- Describe what changed and why, and say how you verified it.
- Make sure `pnpm check` passes, and run the other suites that cover the code you touched.

## Commit style

Commits follow the Conventional Commits pattern, `type(scope): subject`, in the imperative mood,
with the scope optional. Types in use are `feat`, `fix`, `perf`, `refactor`, `test`, `docs`,
`style`, `chore`, and `merge`. Examples from the history:

```text
fix(web): replace light-dark() tokens with plain values and a dark override block
perf(realtime): read fanout state once per publish instead of once per User
docs: correct smoke check counts and add v0.2 test inventory
```

## License

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
