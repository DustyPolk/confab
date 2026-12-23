# Custom emoji

**Status:** ready-for-agent

Teams like emoji of their own. Confab takes only Unicode ones. This ships in two pull requests:

1. Adding and removing them, and Reactions (tickets 01 to 03).
2. Custom emoji in Messages (ticket 04).

Not part of this: importing a pack, other names for the same emoji, a new picture for an existing name, custom
emoji in a Custom status, in Notes, Tasks, or names, and a search of all Unicode emoji.

## Words

- **Custom emoji**: a small picture with a name, such as `:party_parrot:`, that everyone in the Workspace can use.

## Decisions

- Any Member can add one. Whoever added it, or an Admin, can remove it.
- A name has 2 to 30 characters: lowercase letters, digits, `_`, and `-`, with at least one letter. It can't
  change. With its colons it fits the 32 characters that a stored Reaction may have.
- A picture is PNG, JPEG, WebP, or GIF, at most 256 KB and 1024 pixels wide and high. The app makes still pictures at most 128 pixels
  wide and high before sending. The server checks the first bytes, never the name or the claimed type. No SVG.
- At most 500 in a Workspace. They count toward the storage quota.
- Messages and Reactions store the name, not the picture. After an emoji is removed, its name shows as text.
  If somebody adds one with that name again, old Messages show the new picture.
- Every Member sees every Custom emoji and who added it. So a name must not give away a private Channel; the
  dialog says that everyone sees it.
- Custom emoji come only from this server, to signed-in Members (rule S11).
- Moving pictures stand still for people who asked their device for less motion.
- Bots can react with them and write them. Alerts, search results, and bots get the name as text.
- The Device copy doesn't change. A Message shown before the server answers has the name for a moment.

## What stands in the way today

- The online snapshot helper refuses a kind of file it doesn't know (`REFERENCE_KINDS` in
  `scripts/online-snapshot-helper.mjs`), so ticket 01 changes the database view and the helper together.
- The comments in `src/shared/reactions.ts` and `src/web/EmojiPicker.tsx` rule Custom emoji out. Update them.

## Rules it touches

S1, S2, S9, S10, and S11.
