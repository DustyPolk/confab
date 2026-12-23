# 01: Custom status on the server

**What to build:** A Member can set and clear a Custom status, and everyone gets it.

**Blocked by:** None (can start immediately)

**Status:** done

- [x] A Member can set, change, and clear their own, with an optional end. Nobody can set one for somebody else.
- [x] The emoji follows `validateReactionEmoji`. The text is one line of plain text, at most 80 characters, without control characters.
- [x] An end in the past or more than a year ahead is refused.
- [x] It comes with the lists of Members and with the people of a DM in the Conversation list, so opening Confab takes no extra request.
- [x] A change reaches every open tab in the Workspace through `user.updated`.
- [x] An ended one is never sent as if it still counted. No timer or alarm runs for it.
- [x] Deactivating a Member clears it.
- [x] Bots and webhooks can't have one.
- [x] The route has a rate limit and an entry in the tests for S1 and S9.
- [x] `pnpm bench:fanout` is not slower: Messages don't carry it.

**Notes**

- Built differently: everyone's come in one list (`GET /api/custom-statuses`), as a part of the answer that opens
  Confab, not on each Member and each person of a DM. It still takes no extra request, and it also covers authors who
  are in no loaded list.
- `user.updated` is checked for exact fields, so a tab from before the upgrade would ignore profile changes until it is reloaded. Check that it recovers after it reconnects.
  - An event about someone without a Custom status looks as before, so an old tab takes it. One about someone with a
    Custom status is ignored. A reconnect loads names again over HTTP.
