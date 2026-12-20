# 29: Upgrading from 0.2.0-beta.1 changes the Compose project from `team-chat` to `confab`, which starts on an empty volume

Status: needs-triage

**Found by:** fourth independent review of `feature/email-deployment`. Already true on `main`.

**What happens:** 0.2.0-beta.1's `compose.yaml` says `name: team-chat`. `main` says `name: confab`. An upgrade moves the stack to a new project with new, empty volumes, and no upgrade note covers it. The project-name pin on `feature/email-deployment` also removes the old workaround of setting `CONFAB_PROJECT=team-chat` for the scripts. Related: an install that set `CONFAB_PROJECT` to a name other than `compose.yaml`'s (as older docs suggested for stacks run with `-p`) has snapshots the restore now refuses with a message that gives no next step.

**Direction:** write the upgrade note (back up, bring the old project down, restore into the new one, or keep the old name by editing `name:`), and make the refusal message name the two project names and the fix.
