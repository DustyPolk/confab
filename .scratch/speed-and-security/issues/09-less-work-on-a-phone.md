# 09: Less work for a phone on every screen change

**What to build:** Opening and switching meet the slow phone limits. Most of a switch there is rendering, not the network.

**Blocked by:** 06, 07, 08

**Status:** ready-for-agent

- [ ] A profile of opening and switching on the slow phone setting names what takes the time, and is written in this ticket before anything is changed.
- [ ] Code that the first screen doesn't need, such as the Admin pages, is loaded later, without a visible wait when it is needed.
- [ ] Both slow phone limits are met in the speed check, and it now enforces them.
- [ ] Screen readers, find in page, text selection, and jumping to a Message work as before.
- [ ] The maintainer has tried it on a real iPhone.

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
