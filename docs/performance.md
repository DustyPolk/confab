# Speed limits

Confab should feel instant. These limits are what "instant" means here. Server capacity is a separate
subject, in [capacity.md](capacity.md): the number of Members one deployment serves must not go down,
but raising it is not a goal.

## The limits

Times are medians, from the action until the first frame that shows the result has been painted.

| Action | Laptop | Slow phone | Laptop, today | Slow phone, today |
| --- | --- | --- | --- | --- |
| Switch to a Conversation opened before | 50 ms | 100 ms | 11 ms | 43 ms |
| Reopen Confab until Messages show | 150 ms | 300 ms | 90 ms | 226 ms |
| Your own Message shows after Enter | next frame | next frame | 17 ms | 44 ms |
| A typed character shows | next frame | next frame | 5 ms | 22 ms |

"Next frame" means within 16 ms on the laptop and 33 ms on the slow phone.

**How it is measured:** headless Chromium against the production build, four Channels of 60 Messages.
"Laptop" adds 50 ms to every request. "Slow phone" adds 100 ms and makes the processor four times
slower. The slow phone is a stand-in, not a real one. Check a real iPhone before you call the phone
limits met.

"Today" is the middle of ten runs on the CI runner (2026-12-22, see [the speed check](#the-speed-check)).
**Every limit is met there except the one for sending.** On the laptop, sending reads 17 ms, which is one
frame at 60 Hz, because the time now includes painting that frame. On the slow phone it reads 44 ms, over
the 33 ms, for the same reason. An earlier measurement gave 7 ms and 32 ms: it stopped just before the
frame was painted. A sent Message shows in the very next frame, and the rest of the time is spent
painting it.

**Where the time goes today**

- Typing writes nothing to storage. A Draft is saved after half a second without a keystroke.
- Reopening shows the Device copy (`src/web/device-copy.ts`) and waits for no answer from the server.
  On the development machine the median went from 176 ms to 141
  and 131 ms on the laptop, and from 734 ms to 453 and 461 ms on the slow phone (one run before, two
  after, 2026-12-22).
- Switching to a Conversation opened before waits for no request: the tab keeps the last 30 in memory
  (`src/web/opened-conversations.ts`). On the development machine that took the laptop from 99 to
  about 40 ms and the slow phone from 331 to 209 and 227 ms (one run before, two after, 2026-12-22).
- A Conversation opens with only the Messages that fit on screen, without their action buttons. The
  rest follows a moment later, before anyone can scroll to it, so find in page and screen readers have
  all of it. Dates are written with a kept formatter (`src/web/date-text.ts`). The development machine
  is about half as fast as a CI runner. Its medians, two runs before and two after, taking turns,
  2026-12-22:

  | Journey | Before | After |
  | --- | --- | --- |
  | Switch, slow phone | 218 and 160 ms | 60 and 70 ms |
  | Reopen, slow phone | 511 and 505 ms | 330 and 299 ms |
  | Switch, laptop | 38 and 33 ms | 16 and 14 ms |
  | Reopen, laptop | 141 and 130 ms | 100 and 98 ms |

  What is left of reopening is asking the server for the page (100 ms of delay), starting the app, and
  the first rendering.
- Screens that Confab doesn't start with, such as the Admin pages, are in `src/web/later-screens.ts`.
  Their code is loaded once the first screen shows. That took the starting JavaScript from 706 to
  588 kB, with no measurable difference in time. Add a new screen there.

## Keeping them

- A change must not make a limit worse. While a limit is unmet, the last measured value is the limit.
- A pull request that adds a request to opening or switching says why.
- Security comes first: see [security-model.md](security-model.md).

## The speed check

`pnpm check:speed` builds Confab, takes every measurement above, and fails when one is over its limit.
CI runs it on every pull request, with a runner for each device. The failure names the journey, the
limit, and the result. The limits are in `test/browser/speed/limits.ts`.

It also counts API requests, in total and in steps that wait for each other before Messages show.
These don't depend on how fast the machine is, so they are exact. A lower count fails too, until the
limit is lowered with it.

| Journey | Requests | Steps |
| --- | --- | --- |
| Reopen Confab until Messages show | 2 | 0 |
| Switch to a Conversation opened before | 0 | 0 |

Times vary from run to run and from machine to machine, so each has an allowance on top of its limit.
The limit is the middle of the medians of the runs, rounded up. The allowance is twice the distance from there to
the slowest run, rounded up to 5 ms.

The limits come from ten runs on the CI runner on 2026-12-22, each on its own runner. All ten pass
with them. On the slow phone, reopening may take up to 316 ms before the check fails, because the
runners differ that much. That is a little over the 300 ms wanted, so watch the median too.

| Journey | Medians of the runs | Limit | Allowance |
| --- | --- | --- | --- |
| Reopen, laptop | 81 to 98 ms | 90 ms | 20 ms |
| Switch, laptop | 9 to 13 ms | 11 ms | 5 ms |
| Send, laptop | 13 to 18 ms | 17 ms | 5 ms |
| Type, laptop | 4 to 6 ms | 5 ms | 5 ms |
| Reopen, slow phone | 207 to 270 ms | 226 ms | 90 ms |
| Switch, slow phone | 34 to 59 ms | 43 ms | 35 ms |
| Send, slow phone | 33 to 63 ms | 44 ms | 40 ms |
| Type, slow phone | 15 to 28 ms | 22 ms | 15 ms |

To set them again after a change that makes Confab faster, or on a new kind of runner:

1. Start the CI workflow by hand on the branch with ten runs, each on its own runner:
   `gh workflow run ci.yml --ref <branch> -f 'speed_runs=[1,2,3,4,5,6,7,8,9,10]'`. The logs of the
   speed jobs have every sample and every median. On your own machine, use
   `pnpm check:speed --repeat-each=10`.
2. Work out the limits and allowances as above. Change `limits.ts` and this page together.
3. Run it ten times again. All ten must pass.
