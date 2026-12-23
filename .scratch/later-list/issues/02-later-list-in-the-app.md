# 02: The Later list in the app

**What to build:** "Save for later" on any Message, and a view with everything that was saved.

**Blocked by:** 01

**Status:** done

- [x] "Save for later" is in the menu of a Message and of a Reply. On one that is already on the list it says "Remove from Later".
- [x] A saved Message has a small mark in the Conversation that only the Member sees.
- [x] "Later" is in the sidebar, at `/later`. Each entry shows the author, the Conversation, and the text, and opens the Message in place.
- [x] "Done" takes an entry off the list. "Undo" brings it back to the same place.
- [x] Changes show at once in other tabs. Edits, deletions, and lost access show too.
- [x] The IDs on the list come with the answer that opens Confab, so opening takes no extra request. Until then the menu offers "Save for later", which does no harm.
- [x] The empty list says how to add something.
- [x] It works on a phone, with the keyboard, and with a screen reader.
- [x] The view's code loads after the first screen, and `pnpm check:speed` passes.
- [x] The README, feature reference, glossary, and CHANGELOG describe it.
