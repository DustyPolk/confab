# 09: Less work for a phone on every screen change

**What to build:** Opening and switching meet the slow phone limits. Most of a switch there is rendering, not the network.

**Blocked by:** 06, 07, 08

**Status:** done

- [x] A profile of opening and switching on the slow phone setting names what takes the time, and is written in this ticket before anything is changed.
- [x] Code that the first screen doesn't need, such as the Admin pages, is loaded later, without a visible wait when it is needed.
- [x] Both slow phone limits are met in the speed check, and it now enforces them.
- [x] Screen readers, find in page, text selection, and jumping to a Message work as before.
- [x] The maintainer has tried it on a real iPhone.

## Profile, before anything was changed

Chromium traces with the speed check's slow phone settings (100 ms per request, processor four times
slower), on the shared development machine, 2026-12-22. The profiler adds to every time, so read these
as shares. Without it, switching took 130 to 430 ms and reopening 505 to 790 ms there, about twice
what the CI runners need.

**Switching: about 290 ms of work, all of it on the main thread, no request.**

| Work | Time |
| --- | --- |
| Measuring the new list to scroll it to the bottom. This lays out all 60 Messages, though about 20 are in view | 80 ms |
| Rendering in React, of which 30 to 40 ms is `toLocaleTimeString` and `toLocaleString`: every call sets up the browser's date formatting again, twice for each Message | 105 ms |
| Creating the elements. More than half of each Message is its hidden action bar: 8 buttons with their icons | 35 ms, part of the rendering |
| Removing the Messages of the Conversation before | 15 ms |
| Painting, also of what is out of view | 50 ms |

**Reopening: about 500 ms, of which 100 ms is waiting for the page itself.**

| Work | Time |
| --- | --- |
| Asking the server for the page | 115 ms |
| Replacing the old page and reading the new one | 80 ms |
| Starting the app's 706 kB of JavaScript | 20 ms, plus reading it |
| Reading the Device copy | 100 ms, with cleaning up memory |
| First rendering, of which about 45 ms is date formatting | 195 ms |
| Laying out all 60 Messages | 80 ms |
| Painting | 45 ms |
| Rendering every Message a second time, before the time stops: the signed-in Member is handed to the list of known people only after the first rendering, which changes that list | 70 ms |

So the code of the Admin pages costs little time here. What costs time is the work done for each
Message, and doing it for Messages that are out of view.

## What was done

1. A Conversation opens with only the Messages that fit on screen, without their action buttons. The
   others and the buttons follow a moment later, and nothing on screen moves. A Conversation left while
   scrolled up, or opened at a linked Message, still opens whole.
2. The browser's date formatting is set up once and kept, not twice for each Message.
3. The signed-in Member is in the list of known people from the start, so Messages render once.
4. The Admin pages, Search, Mentions, the Channel directory, New message, Projects, Whiteboards, and
   Notes are loaded once the first screen shows. As the profile said, this made no measurable
   difference in time.

Median of the speed check on the shared development machine, about half as fast as a CI runner, two runs
before and two after, taking turns:

| Slow phone | Limit wanted | Before | After |
| --- | --- | --- | --- |
| Switch | 100 ms | 218 and 160 ms | 60 and 70 ms |
| Reopen | 300 ms | 511 and 505 ms | 330 and 299 ms |

On the CI runner the slow phone switches in 43 ms and reopens in 226 ms, the middle of ten runs. The speed
check now holds both to these times, with allowances of 35 and 90 ms. So reopening fails above 316 ms.

The maintainer tried it on a real iPhone on 2026-12-22, before the merge.
