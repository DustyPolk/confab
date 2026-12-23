# 02: The Later list in the app

**What to build:** "Save for later" on any Message, and a view with everything that was saved.

**Blocked by:** 01

**Status:** ready-for-agent

- [ ] "Save for later" is in the menu of a Message and of a Reply. On one that is already on the list it says "Remove from Later".
- [ ] A saved Message has a small mark in the Conversation that only the Member sees.
- [ ] "Later" is in the sidebar, at `/later`. Each entry shows the author, the Conversation, and the text, and opens the Message in place.
- [ ] "Done" takes an entry off the list. "Undo" brings it back to the same place.
- [ ] Changes show at once in other tabs. Edits, deletions, and lost access show too.
- [ ] The IDs on the list load after the first screen, so opening Confab takes no extra request before Messages show. Until then the menu offers "Save for later", which does no harm.
- [ ] The empty list says how to add something.
- [ ] It works on a phone, with the keyboard, and with a screen reader.
- [ ] The view's code loads after the first screen, and `pnpm check:speed` passes.
- [ ] The README, feature reference, glossary, and CHANGELOG describe it.
