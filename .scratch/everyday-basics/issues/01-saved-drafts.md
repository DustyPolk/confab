# 01: Saved drafts

**What to build:** Text that was written but not sent is still there after switching Conversations or reloading.

**Blocked by:** None (can start immediately)

**Status:** done

- [x] Each Conversation and each Thread keeps its own Draft. Going back to it shows the text again.
- [x] Sending or emptying the composer removes the Draft.
- [x] The sidebar shows a pencil next to a Conversation, other than the open one, whose composer has a Draft.
- [x] Drafts survive a reload and a Confab update.
- [x] Drafts are part of the Device copy (rule S13): wiped at sign-out, at session end, when another Member signs in, and after 7 days without the server.
- [x] Losing access to a Conversation wipes its Drafts, those of its Threads included.
- [x] With "Don't keep Messages on this device", Drafts last only while the tab is open.
- [x] Typing stays within the limit in `docs/performance.md`: nothing is written to storage while typing.
- [x] It works on a phone.

Not included: attached files that were not sent, and a first Message to someone without a DM yet.
