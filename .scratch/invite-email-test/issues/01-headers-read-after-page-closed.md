# 01: The emailed invite test sometimes fails after its page closed

**What to build:** `test/browser/invite-email.spec.ts` ("Admin invites someone by email…") passes every time.

**Blocked by:** None (can start immediately)

**Status:** ready

It reads each request's headers with `request.allHeaders()` and doesn't handle that call failing. When the page
closes first, the call fails with "Target page, context or browser has been closed", and that fails the test. Seen
once in a full run, then not in 3 more runs.

- [ ] The test waits for the headers it asked for before it closes the page.
