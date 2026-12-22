# 08: Opening Confab takes one round trip, not four

**What to build:** Confab gets everything it needs for the first screen in one answer, so a first visit is fast too.

**Blocked by:** 01

**Status:** done

- [x] Opening a Conversation makes no request that waits for another request's answer.
- [x] The answer contains only what the caller could already request, under the same access checks. An access test covers a non-member, a non-member Admin, and a deactivated Member.
- [x] A signed-out visitor, a server that is not set up, and a link to something the Member can't open behave as today.
- [x] A tab from before the upgrade keeps working.
- [x] 01's limits for opening are lowered. (The request and step counts. The time limits are set from CI runs, separately.)
