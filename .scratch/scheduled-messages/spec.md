# Scheduled messages

**Status:** done

A Member writes a Message now and Confab sends it at a time they choose. One pull request, two tickets:

1. The server stores Scheduled messages and sends them.
2. The clock in the composer, and the list at `/scheduled`.

Not part of this: files, repeating Messages, a DM that doesn't exist yet, and scheduling by bots.

## Decisions

- The Durable Object's alarm sends them, as their author (ADR-0019).
- Sent once, also after a crash. One that is late because the server was off is sent when it starts.
- One that can't be sent stays on the list with the reason. Nothing tries again by itself.
- Only the author sees it before it is sent.
- "Scheduled" is in the sidebar only while the Member has any.

## Rules it touches

S1, S2, S4, S5, S9, and S12 in `docs/security-model.md`.
