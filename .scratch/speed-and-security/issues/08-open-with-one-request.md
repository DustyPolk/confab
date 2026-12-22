# 08: Opening Confab takes one round trip, not four

**What to build:** Confab gets everything it needs for the first screen in one answer, so a first visit is fast too.

**Blocked by:** 01

**Status:** ready-for-agent

- [ ] Opening a Conversation makes no request that waits for another request's answer.
- [ ] The answer contains only what the caller could already request, under the same access checks. An access test covers a non-member, a non-member Admin, and a deactivated Member.
- [ ] A signed-out visitor, a server that is not set up, and a link to something the Member can't open behave as today.
- [ ] A tab from before the upgrade keeps working.
- [ ] 01's limits for opening are lowered.
