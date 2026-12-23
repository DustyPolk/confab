# Everyday chat basics

**Status:** in progress

Small things people expect from a team chat that Confab lacks. They ship in four batches, one pull
request each. A batch starts only after the one before it is merged.

1. Saved drafts and Markdown lists (tickets 01 and 02).
2. `@channel` and `@here` (ticket 03).
3. Renaming and archiving a Channel (tickets 04 and 05).
4. Group DMs.

The ticket for batch 4 is written when it starts.

## Decisions

- Unsent Drafts stay on the device, in the Device copy. They never reach the server.
- Any member of a Channel may rename or archive it.
- `@channel` and `@here` work only in a Channel's main Messages, for any member. With six or more
  members, Confab asks first.
- Enter on a computer always sends, also inside a list.
