# 03: Quiet hours on the server

**What to build:** The server knows when a Member doesn't want alerts, and their phone stays quiet.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] A Member can set Quiet hours (start, end, days, time zone), turn them off, pause until a time, and end a pause. During Quiet hours they can turn alerts on until those hours end.
- [ ] One pure function in `src/shared/` answers "are alerts off at this moment?". The server and the app both use it.
- [ ] `planMessagePush` leaves out Members whose alerts are off. It asks when it sends, three seconds after the Message.
- [ ] Direct Mentions, `@channel`, `@here`, and DMs are held back too.
- [ ] Nothing is sent when Quiet hours end.
- [ ] "Send test" in the notification settings still works, and says that alerts are off right now.
- [ ] Only the Member gets these settings, in the opening answer and in an event to their own tabs. A test checks that no list, event, or Admin page shows them to anyone else.
- [ ] A time zone the server doesn't know is refused.
- [ ] Tests of the function cover hours past midnight, the choice of days, both changes of summer time, a start equal to the end (refused), and zones ahead of and behind UTC.
- [ ] The routes have a rate limit and an entry in the tests for S1 and S9.
- [ ] `test/integration/push.test.ts` covers a Member with alerts off beside one with alerts on.

**Notes**

- Check early that `Intl.DateTimeFormat` in the pinned workerd knows time zones by name. If not, stop and ask.
