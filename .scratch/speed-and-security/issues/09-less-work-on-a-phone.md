# 09: Less work for a phone on every screen change

**What to build:** Opening and switching meet the slow phone limits. Most of a switch there is rendering, not the network.

**Blocked by:** 06, 07, 08

**Status:** ready-for-agent

- [ ] A profile of opening and switching on the slow phone setting names what takes the time, and is written in this ticket before anything is changed.
- [ ] Code that the first screen doesn't need, such as the Admin pages, is loaded later, without a visible wait when it is needed.
- [ ] Both slow phone limits are met in the speed check, and it now enforces them.
- [ ] Screen readers, find in page, text selection, and jumping to a Message work as before.
- [ ] The maintainer has tried it on a real iPhone.
