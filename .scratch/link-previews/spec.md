# Link previews

**Status:** done

A Message with a link shows a card with the title, text, and picture of the page. One pull request, two tickets:

1. The server fetches, stores, and serves previews.
2. Web addresses are links, and Messages show the card.

Not part of this: previews in Notes, Tasks, or Slack-format webhooks, more than one card for a Message, playing videos,
and trying again after a failure.

## Decisions

- Off by default. The server fetches the page, so readers never contact the site. This is a written exception to rule S11
  (ADR-0018).
- Pictures are stored in Confab.
- One preview for each Message, of its first link outside code. Messages of webhooks and bots get none.
- The author can remove it for everyone. An edit that keeps the link doesn't bring it back.
- A web address typed as it is becomes a link. Until now only `[label](address)` did, so most links would have had no preview.

## Rules it touches

S1, S2, S4, S9, S10, S11, and S12 in `docs/security-model.md`.
