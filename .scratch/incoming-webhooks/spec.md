# Incoming webhooks

**Status:** in progress

Tools outside Confab can post into a Channel. It ships in two pull requests:

1. Webhooks for scripts (tickets 01 to 03).
2. Slack's message format and GitHub's events (tickets 04 and 05).

Not part of this: bots, outgoing webhooks, and importing from Slack.

## Decisions

- The secret is in the address, for webhooks only ([ADR-0015](../../docs/adr/0015-webhook-secret-in-the-address.md)).
- Any member of a Channel can add, replace, and delete its webhooks, and delete what they post.
- A webhook stops when whoever made its address may no longer post in the Channel.
- A webhook alerts nobody by `@`.
