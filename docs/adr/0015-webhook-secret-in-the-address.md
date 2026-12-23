# The secret of an incoming webhook is in its address

Scripts and monitoring tools should be able to post into a Channel. The tools that can already post to Slack or Mattermost have one setting for this, an address. They can't send a header. So the address of a webhook has to hold its secret, which rule S6 otherwise forbids: paths end up in logs, browser histories, and `Referer` headers. **For incoming webhooks alone, the secret is in the path: `POST /api/hooks/<secret>`.**

## What limits the risk

- **It can do one thing.** The address adds Messages to one Channel. It can't read, edit, or delete anything, and tells nothing about the Channel, not even its name.
- **Both logs mask it.** The Worker's request log and Caddy's logs write `/api/hooks/***`, also for a mistyped path. A proxy or CDN that an operator puts in front has logs of its own, which Confab can't change (docs/deployment.md says so).
- **Browsers don't open it.** Tools send a POST. Opening the address answers `405`.
- **It is like the other tokens in every other way.** 256 random bits, shown once, stored only as a SHA-256 hash. Any member of the Channel can replace or delete it at once.
- **It ends with the access of whoever made it.** An address works only while the Member who made it may post in the Channel. Otherwise somebody who was removed from a private Channel could keep posting in it. Another member can make a new address, and the webhook then depends on them.
- **Wrong and ended addresses answer alike**, and are limited for each IP address.

## The other rules it touches

- **S1:** the route table has a fourth kind of route, `webhook`. Its handler gets no identity.
- **S8:** tools send no `Origin`, so this kind of route skips that check. The check protects a signed-in browser from other websites. The handler reads no cookie, so there is nothing to protect: another website can only post if it already has the address. Every other route that changes something still checks. A test lists the routes of this kind, so that a new one doesn't slip in.

## Who wrote the Message

Every Message has an author in `users`, so each webhook gets a row there with the name it was given, an address under `webhook.invalid`, and a password hash that no password matches. It has no Membership, and everything that treats someone as a person (signing in, Mentions, lists of people, DMs, adding to a Channel) needs one. A webhook can have any name, also a colleague's. So the app labels everything it posts, in the Channel, Threads, Pins, search, and notifications.

Making the Member who added the webhook the author was the alternative. Then that Member would get no unread mark and no notification for its Messages, and could edit them.

## Considered Options

- **The secret in a header, with a fixed address.** Safer, and works with `curl`, but not with the tools this is for.
- **Both ways.** Two ways to explain, and people would use the address.
- **Only Admins add webhooks.** Any member can already post in the Channel and add others to it, so this protects little.

## Consequences

- Whoever sees the address, in a script or a tool's settings, can post until it is replaced.
- A tool stops working when the Member who made its address leaves the Channel or is deactivated. The list of webhooks says so.
