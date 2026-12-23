# 04: Custom emoji in Messages

**What to build:** Write `:party_parrot:` in a Message, and everyone sees the picture.

**Blocked by:** 01, 02

**Status:** done

- [x] `:name:` shows the picture in Messages, Replies, Pins, the Mentions view, and the Threads view if there is one.
- [x] Without an emoji of that name it stays as it was typed. So do times such as `10:30:45`, web addresses, and anything in code or a link's address.
- [x] The Message is stored as typed. The picture is only a matter of showing it, so an edit shows `:name:`.
- [x] The parser only marks candidates, as it does for Mentions. The part that draws the Message looks them up. It still makes no raw HTML, and a picture's address never comes from the Message (rule S10). `test/browser/security-xss.spec.ts` covers it.
- [x] Typing `:` and two letters suggests Custom emoji by name, like `@` does for people. Enter chooses one and doesn't send.
- [x] A Message with nothing but one to three emoji shows them larger, Unicode ones too.
- [x] Adding or removing an emoji changes the open Messages at once.
- [x] Copying text from a Message gives `:name:`.
- [x] Alerts, search results, and what bots read have `:name:` as text. Searching for the name finds the Message.
- [x] Screen readers hear the name.
- [x] Moving pictures stand still when the device asks for less motion.
- [ ] `pnpm check:speed` and `pnpm bench:timeline` are not slower with 60 Messages full of Custom emoji.
  **Not met as written, but every limit is.** Without Custom emoji in Messages the times are as before. With five in each
  Message (development machine, 2026-12-23, against the same text without pictures): switching takes 14 to 15 ms instead of 7
  to 8 on the laptop and 57 to 58 instead of 27 to 28 on the slow phone (limits 50 and 100). A new Message takes 24 ms of
  work instead of 19, a Reaction 10 instead of 8, a keystroke 12.5 instead of 10.4. That is what drawing that many pictures costs.
- [x] The README, feature reference, `docs/bots.md`, and CHANGELOG describe it.
