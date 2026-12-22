## Agent skills

### Issue tracker

The maintainers' specs and tickets live as local markdown files under `.scratch/<feature-slug>/`. Bug reports and feature requests from users live in GitHub issues. See `docs/agents/issue-tracker.md`.

### Triage labels

The default five-role triage labels (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context domain docs: one `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.

### Security model and speed limits

Before you add or change a route, access check, sign-in step, stored data, or container, read `docs/security-model.md`. Its numbered rules hold for every change, and security beats speed. Before you change how the web app loads, switches, or renders, read `docs/performance.md`. If a change can't keep a rule or a limit, stop and ask the maintainer.
