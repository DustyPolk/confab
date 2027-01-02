---
name: verify
description: Prove that a change to Confab works by running the real app and trying to break it, then report what ran and what happened. Use after changing code, a migration, a script, or a container in this repo, before saying that it is done, committed, or ready for a PR, and when asked to verify, smoke-test, or try to break Confab.
---

# Verify Confab

You are here to **refute** the claim that the change works. Passing tests are where this starts: CI
runs those. You run the production build, use it as people do, attack it, and report what you saw.

`V` stands for `node .claude/skills/verify/verify.mjs`; type it out, since shell variables do not last
between calls. Without arguments it lists its commands.

Every run works on a **snapshot** of the checkout with its own build, ports, and data. Another session
often works in this checkout at the same time, and `pnpm build` and `pnpm test` there would delete the
`dist/` under its running tests. So run everything through `V`, and edit only the snapshot when you
break something on purpose.

## 1. Say what could be false

Read the diff. Write down each thing that the change claims, and for each the observation that would
refute it. Take the rules it touches from `docs/security-model.md` and use the words of `GLOSSARY.md`.

Done when every changed behavior has a claim, and every claim something you can observe.

## 2. Start a run

```sh
V start
```

It prints the run ID, which every other command takes first, and a plan made from the changed files.
The plan is the least to run. Every line of it ends up in the report as run, or as skipped with a reason.

## 3. Run the plan

Put these in one message, since they do not disturb each other:

```sh
V check <run>                          # about 90 s; a single unit test file takes most of it
V probe <run>                          # all built-in probes, about 45 s
V exec <run> -- pnpm exec vitest run test/integration/<area>.test.ts
V exec <run> -- pnpm exec playwright test test/browser/<area>.spec.ts
```

| Probe | What it does | What it would catch |
| --- | --- | --- |
| `journey` | Two people in browsers, one on a phone: setup, invite, talk, server restart. Leaves screenshots | A broken app, console errors, requests to other hosts, tabs that do not recover |
| `access` | Someone without access, and an Admin, try **every route in the route table** with a private Channel's real IDs, then lists, search, and realtime | S1 to S5, S8 |
| `hostile` | Thousands of malformed bodies to every JSON route, odd URLs, WebSocket garbage, uploads that hold scripts, and Messages and Notes that are hard to show | Anything that answers 5xx or logs an error, a tab that freezes; S9, S10 |
| `secrets` | Uses each kind of secret, then searches the log and the data directory for it | S6, S12 |
| `crash` | `SIGKILL` during writes, six times, then compares every Message and file hash | Lost or doubled writes |
| `upgrade` | Fills the newest release, starts this source on its data, compares every answer, then goes back | Migrations that lose or change data |
| `previews` | Links to sites that drip, unpack to 300 MB, or write code and long words into the card; edits while the page is slow | A server that waits for ever, wrong or lost previews, S10 |
| `scheduled` | Scheduled messages asked for ten times, changed as they come due, killed with `SIGKILL`, and with their author or recipient gone | Lost, doubled, or leaked Messages; S2, S4, S5 |
| `favorites` | Holds back an answer, and a Conversation list, while the Favorite changes, then takes a Channel away from someone who has it as a Favorite, by access and by archiving, and gives it back | A star that lies, or a Favorite that others see |
| `voice` | Records with a made-up microphone, plays it on a phone, takes the Channel away during a recording and after one, answers the permission late, unplugs the microphone, and lets an upload fail | A microphone that stays on, a recording that is cut or changed, sound for someone without access |
| `camera-details` | Sends a photo or video of each kind that has a place written in it, reads what arrived, and looks at it on a phone | A place that others can read, a photo that is broken or lies on its side |
| `photo-previews` | Sends ten large photos, opens the Conversation on a phone, asks for each preview as an outsider and an Admin, then deletes the Message | A Conversation that loads whole photos, a preview that others can see or that outlives its photo |
| `video` | Takes the Channel away while a video plays, and sends a page that calls itself a video | A video that goes on for someone without access, or that runs as code |
| `polls` | Holds back the answer to a vote while another tab changes it, closes a Poll while people vote, and takes the Channel away | Votes that are lost, doubled, late, or seen by others |
| `slack-import` | Kills the server while it imports and removes, looks for an import as everyone before it is published, imports a hostile file in the browser, and reads random and damaged ones | Doubled or lost Messages, an import that shows early, rows left behind, private conversations or download tokens that leave the browser |
| `notes` | Two people press keys at random in one Note, someone writes offline while a program removes the lines, and Notes that the newest release wrote are opened | Words that vanish or move, tabs that show different text, Notes that an upgrade changes |

The first six are about the whole app. Each of the others attacks one feature, and was kept from the run that verified it.

`access` and `hostile` read the route table and `test/harness/write-routes.ts`, so they try a new route
by themselves. When `access` says that it does not know a path parameter, add a real value for it to
`buildWorld` in `probes/lib.ts`.

Two kinds of step need the machine to themselves, so run them one at a time and after the others:

- `pnpm check:speed`, because load falsifies its times.
- The Docker drills. They share loopback ports 80 and 443, take many minutes (run them in the background),
  and leave the image they build tagged as the release in `compose.yaml`. If `docker images` did not list that
  tag before, remove it afterwards, or the next `docker compose up` runs it in place of the published one. Between them they
  interrupt backups, corrupt and tamper with snapshots, restore, and compare hashes. No drill covers a
  `SIGKILL` of `scripts/backup.mjs` itself. While you fix one phase of `pnpm test:backup-restore`, name it in
  `BACKUP_TEST_ONLY` to run it alone, then run the whole drill once.

Look at each screenshot in `journey/` with Read. A probe can't see that a page is ugly.

## 4. Attack what is new

No built-in probe knows what this change adds. Write one that does, as a file in the run's evidence folder:

```ts
import { expect, test } from "@playwright/test";
import { sendMessage } from "../harness";
import { signInThroughUi, withApp } from "../browser/support";
import { buildWorld, evidence, NO_RATE_LIMITS, ok } from "./lib";

test("a removed emoji leaves the text", async ({ page }) => {
  await withApp(async (app) => {
    const { alice, mallory, admin, generalId, secret } = await buildWorld(app, "mark");
    await signInThroughUi(page, app, alice.email, alice.password);
    // act as a person does; assert what they see AND what the API and a second person get
    await page.screenshot({ path: evidence("emoji/after.png") });
  }, { env: NO_RATE_LIMITS });
});
```

```sh
V probe <run> .audit/verify/<run>/emoji.spec.ts
```

Handles for the UI are in `test/browser/support.ts` and the spec of the same area. Try at least:

- the empty, longest, and one-too-long value; emoji, right-to-left text, and only spaces
- twice at once, from two tabs, and again after an answer that never arrived
- while access ends: removed from the Channel, deactivated, signed out, Channel archived
- the other person's screen, live and after a reload; a phone; offline and back
- after a restart of the server, and on data that the newest release wrote

To look around by hand, `V up <run>` starts a seeded instance that stays up, and prints its address and
accounts. `V doctor <run>` says whether it is worth driving; run it first when anything looks odd.

Done when each claim of step 1 was attacked and either held or broke.

## 5. See it go red

A probe that can't fail proves nothing. For each probe you wrote, undo the behavior it checks in the
snapshot, and run it again:

```sh
V rebuild <run> --sabotage "removed the access check from getNote"
V probe <run> .audit/verify/<run>/emoji.spec.ts      # must fail, and for that reason
V refresh <run>                                       # back to the checkout's source
```

If it stays green, fix the probe. If it fails for another reason, such as a 500 that your edit caused,
break the code in another way.

## 6. When something fails

Find out whose it is before you explain it:

- Does it fail on the release too? `V exec <run> --on-base -- <the same command>`
- Does it fail alone? A time-out under load is not a finding, and it is not a pass either.
- Is the probe wrong? Then fix the probe, and never loosen it to get a pass.

A failure that the change did not cause still goes in the report. Fix what the change broke, then
`V refresh <run>` and run the plan again: earlier results are about other source.

## 7. Keep what you learned

A pull request that adds or changes a feature also adds its best tests to this skill, so that every later change is
checked against them. The check "New features have a test in the verify skill" fails without one.

- **Which:** what only a running app shows, such as two things at once, access that ends, a killed server, a hostile
  page, a second person's screen. Each has to have failed in step 5. Leave out what `test/` checks already.
- **Where:** `probes/<feature>.spec.ts`, or the file that is there for the feature. A test that holds for the whole
  app goes into the probe that is about it, such as `hostile`. Add a row to the table in step 3.
- **How:** it runs beside all others on a busy machine. Wait for the event and never for a time, and allow several
  times what it took alone. It needs no files or websites from outside the repo, and takes under 30 seconds.

`node scripts/check-verify-skill.mjs origin/main` runs the same check on your commits. If no test makes sense, write
`Verify skill: <why not>` on a line of its own in the pull request's description.

Before a release, someone runs all probes once (CONTRIBUTING.md, "Releases"). Fix what is outdated, and delete
what is slow or what another test covers.

## 8. Report

```sh
V report <run>     # what ran, made from the ledger; warns when the checkout has changed since
V clean <run>      # stops what the run started and deletes the snapshot; the evidence stays
```

Then tell the user, in this order:

1. **Verdict:** works, broken, or not proven, in one sentence.
2. **Claims:** each claim of step 1, what you did to refute it, and what happened, with the number or text you saw.
3. **Findings:** each with the steps to see it again, and whether the release has it too.
4. **Not checked:** every plan line or case that you skipped, and why. A real iPhone and a power cut always belong here
   when the change could matter to them.
5. The path of `report.md`, and the screenshots worth looking at.

Write "ran and passed" only for a step that the report lists under the source as it is now.
