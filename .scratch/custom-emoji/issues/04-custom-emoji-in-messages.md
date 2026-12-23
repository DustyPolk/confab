# 04: Custom emoji in Messages

**What to build:** Write `:party_parrot:` in a Message, and everyone sees the picture.

**Blocked by:** 01, 02

**Status:** ready-for-agent

- [ ] `:name:` shows the picture in Messages, Replies, Pins, the Mentions view, and the Threads view if there is one.
- [ ] Without an emoji of that name it stays as it was typed. So do times such as `10:30:45`, web addresses, and anything in code or a link's address.
- [ ] The Message is stored as typed. The picture is only a matter of showing it, so an edit shows `:name:`.
- [ ] The parser only marks candidates, as it does for Mentions. The part that draws the Message looks them up. It still makes no raw HTML, and a picture's address never comes from the Message (rule S10). `test/browser/security-xss.spec.ts` covers it.
- [ ] Typing `:` and two letters suggests Custom emoji by name, like `@` does for people. Enter chooses one and doesn't send.
- [ ] A Message with nothing but one to three emoji shows them larger, Unicode ones too.
- [ ] Adding or removing an emoji changes the open Messages at once.
- [ ] Copying text from a Message gives `:name:`.
- [ ] Alerts, search results, and what bots read have `:name:` as text. Searching for the name finds the Message.
- [ ] Screen readers hear the name.
- [ ] Moving pictures stand still when the device asks for less motion.
- [ ] `pnpm check:speed` and `pnpm bench:timeline` are not slower with 60 Messages full of Custom emoji.
- [ ] The README, feature reference, `docs/bots.md`, and CHANGELOG describe it.
