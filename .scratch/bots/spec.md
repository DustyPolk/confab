# Bots

**Status:** in progress

A bot is a program outside Confab that takes part in Channels under a name of its own. It ships in
three pull requests:

1. A bot that can post (tickets 01 to 04).
2. A bot that listens (tickets 05 and 06).
3. An example AI assistant, and a guide (tickets 07 and 08).

Not part of this: DMs with bots, slash commands, buttons, files, edits by bots, and running a bot
inside Confab.

## Decisions

- Any Member can make up to 10 bots. Making one, or a new key, takes the password, and a code when
  two-factor sign-in is on.
- A bot is in a Channel only while its maker is ([ADR-0016](../../docs/adr/0016-bots-and-their-keys.md)).
- Changing or resetting the maker's password ends the keys of their bots. Each needs a new key.
- Stopping a bot is final. So is deactivating its maker. Its Handle stays used, like any Handle.
- Admins see every bot's name and maker and can stop it. They don't see which Channels it is in.
- Anyone in the Channel can delete what a bot posted.
- A bot can mention people, but not `@channel` or `@here`.
- A bot posts at most 60 Messages a minute.
- A new bot reads only Messages that mention it, and the Threads it takes part in. Its maker can
  switch it to every Message in its Channels. The list of members says which.
- A bot asks for new Messages, and waits up to 10 seconds. It gets a Message again until it confirms it.
