# 07: Reopening Confab shows Messages before the server answers

**What to build:** Confab keeps the Device copy described in `docs/security-model.md` and shows it at once on opening. See ADR-0012.

**Blocked by:** 01, 06

**Status:** ready-for-agent

- [ ] Reopening shows the sidebar and the Conversation from the copy, then updates it from the server without the page jumping.
- [ ] Only what the security model allows is kept, within its limits.
- [ ] Each wipe in the security model has a browser test: sign-out, sign-out with no connection, a session ended elsewhere, a different Member, 7 days, and losing access to one Conversation. The tests read the browser's storage, not only the screen.
- [ ] Signing out in one tab wipes the copy, and no other open tab writes it back.
- [ ] "Don't keep Messages on this device" on the sign-in page keeps nothing, and is remembered for that session.
- [ ] With the server out of reach, Confab opens, shows the copy with a "Not connected" notice, and offers nothing that needs the server. When the server is back, it updates by itself.
- [ ] When the server is reachable, the newest build always runs.
- [ ] Without browser storage, or when it is full or damaged, Confab works as it does today.
- [ ] Rule S13 in `docs/security-model.md` has its tests and no gap. The rest of that page and `SECURITY.md` say that the copy exists.
