# Favorites

**Status:** done

A Member keeps the Channels and DMs they use most in a section at the top of their sidebar. One pull request, one ticket.

Not part of this: ordering by hand, and sections that a Member names.

## Decisions

- Stored on the server, so they are the same on all devices. Only the Member sees them.
- In the order in which they were added. Adding one again doesn't move it.
- A Favorite moves out of "Channels" or "Direct messages" instead of being listed twice.
- They come with the list of Conversations, so opening the app costs no extra request.

## Rules it touches

S1, S2, S4, S5, and S9 in `docs/security-model.md`.
