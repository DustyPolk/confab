# Issue tracker: Local Markdown and GitHub Issues

This repo has two issue surfaces:

- **`.scratch/`** holds the maintainers' own specs and tickets, as markdown files. Skills publish here.
- **GitHub issues** on `DustyPolk/confab` hold bug reports and feature requests from users. `/triage` reads both.

An item stays on the surface where it was filed. Don't copy it to the other one.

## Local conventions

- One feature per directory: `.scratch/<feature-slug>/`
- The spec is `.scratch/<feature-slug>/spec.md`
- Implementation issues are one file per ticket at `.scratch/<feature-slug>/issues/<NN>-<slug>.md`, numbered from `01`, never a single combined tickets file
- Triage state is recorded as a `Status:` line near the top of each issue file (see `triage-labels.md` for the role strings)
- Comments and conversation history append to the bottom of the file under a `## Comments` heading

## GitHub conventions

- **Refer to an issue**: `#42` is always a GitHub number. Refer to a local ticket by its path.
- **Read an issue**: `gh issue view <number> --json number,title,author,createdAt,body,labels,comments`
- **List open issues**: `gh issue list --state open --limit 200 --json number,title,author,createdAt,labels,comments`
- **Triage state** is a label, using the strings in `triage-labels.md`. Set it with `gh issue edit <number> --add-label "..."` and `--remove-label "..."`. Keep one state label at a time.
- **Category** is the `bug` or `enhancement` label, which the issue templates apply.
- **Comment**: `gh issue comment <number> --body "..."`
- **Close**: comment with the explanation first, then `gh issue close <number>`. A finished issue is closed; there is no `done` label.

Issues and comments are public. Keep private details out of them, and follow `SECURITY.md` for anything that looks like a vulnerability.

If `gh issue` is blocked, use the same operations through `gh api repos/DustyPolk/confab/issues`. That endpoint also returns pull requests, so drop entries that have a `pull_request` key.

**PRs as a request surface: no.** `/triage` reads this flag. Set it to `yes` to have external pull requests triaged like issues.

## When a skill asks what needs triage

Check both surfaces and show them as one list, marking each item as local or GitHub:

- **Local**: files in `.scratch/*/issues/` whose `Status:` is `needs-triage`, or that have no `Status:` line.
- **GitHub**: open issues with the `needs-triage` label, issues with no state label (never triaged, even if they have `bug` or `enhancement`), and `needs-info` issues where the reporter has replied.

## When a skill says "publish to the issue tracker"

Create a new file under `.scratch/<feature-slug>/` (creating the directory if needed). Create a GitHub issue only when the user asks for one. If the work comes from a GitHub issue, put its number in the spec or ticket.

## When a skill says "fetch the relevant ticket"

For a path, read the file. For `#<number>` or a GitHub URL, read the GitHub issue and its comments. For a bare number, use the feature under discussion if there is one; otherwise ask which is meant.

## Wayfinding operations

Used by `/wayfinder`. The **map** is a file with one **child** file per ticket.

- **Map**: `.scratch/<effort>/map.md` (the Notes / Decisions-so-far / Fog body).
- **Child ticket**: `.scratch/<effort>/issues/NN-<slug>.md`, numbered from `01`, with the question in the body. A `Type:` line records the ticket type (`research`/`prototype`/`grilling`/`task`); a `Status:` line records `claimed`/`resolved`.
- **Blocking**: a `Blocked by: NN, NN` line near the top. A ticket is unblocked when every file it lists is `resolved`.
- **Frontier**: scan `.scratch/<effort>/issues/` for files that are open, unblocked, and unclaimed; first by number wins.
- **Claim**: set `Status: claimed` and save before any work.
- **Resolve**: append the answer under an `## Answer` heading, set `Status: resolved`, then append a context pointer (gist + link) to the map's Decisions-so-far in `map.md`.
