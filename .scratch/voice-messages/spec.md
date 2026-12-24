# Voice messages

**Status:** done

A Member records what they want to say, listens to it, and sends it. One pull request, one ticket.

Not part of this: turning speech into text, a drawing of the sound, and calls.

## Decisions

- A Voice message is an Attachment with a length, so access, quota, clean-up, and backups work as for any file.
- The recorder tells the length, because the files that browsers record don't hold it.
- At most 5 minutes, about 2.4 MB.
- The server answers a `Range`, which an iPhone needs to play audio.
- Every audio file gets the player.

## Rules it touches

S2, S4, S9, and S10 in `docs/security-model.md`.
