# 04: The test "opens with one request" fails now and then

**What to build:** Make `test/browser/opening.spec.ts` "every address of a Conversation opens with one request, and misses nothing after it" steady, without loosening what it checks.

**Status:** done

**Evidence:** It failed once on GitHub (pull request 74, job "e2e (3)") at `/dm/…`: after `/api/opening`, the page asked for everything again. The same assertion failed once in 60 runs under load on v0.8.0-beta.1, so no 0.8.1 feature caused it.

**Likely cause:** Not proven. The page loads everything again when something changed between the answer to `/api/opening` and the WebSocket's connection, and that is right. The test opens the next address as soon as the page before it is connected, while that page may still be saving its read mark. The late read mark is such a change.

**Likely fix:** Prove the cause first by holding back the read mark's request. Then let the test wait until the page before has saved it.

- [x] The failure can be caused on purpose.
- [x] 100 runs under load pass, and the check for exactly one request stays.

## Comments

**2026-12-24.** Proven. With the read mark's request held back until the next page opens, that page asks for 12 more things after `/api/opening`; without the hold, for none. The test now marks everything as read before it opens the first address, so no page has a read mark to save. 100 of 100 runs passed with 8 workers.
