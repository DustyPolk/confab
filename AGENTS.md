## Agent skills

### Issue tracker

The maintainers' specs and tickets live as local markdown files under `.scratch/<feature-slug>/`. Bug reports and feature requests from users live in GitHub issues. See `docs/agents/issue-tracker.md`.

### Triage labels

The default five-role triage labels (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context domain docs: one `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.

### Security model and speed limits

Before you add or change a route, access check, sign-in step, stored data, or container, read `docs/security-model.md`. Its numbered rules hold for every change, and security beats speed. Before you change how the web app loads, switches, or renders, read `docs/performance.md`. If a change can't keep a rule or a limit, stop and ask the maintainer.

### CPU and memory

Several sessions often work on one machine at the same time.

- Put worktrees and copies of the repository in `.claude/worktrees/`: `git worktree add`, then `pnpm install --offline`. Never `cp` a checkout to `/tmp`. It is usually kept in memory, and one copy with `node_modules` takes 600 MB of it. Remove the worktree when you are done.
- Run `pnpm check` and the tests for the code you changed. CI runs the full integration and browser suites for every pull request. To review a commit that CI has tested, read that result instead of running them again. Say the same to each sub-agent you start.
- Don't run a Docker drill (`pnpm test:backup-*`, `pnpm smoke:production`) and browser tests at the same time. The drill adds and removes networks, and pages then fail to load with `ERR_NETWORK_CHANGED`.
- Stop every server you started yourself, also when your check failed.
